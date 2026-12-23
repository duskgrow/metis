import type {
  HostElicitationFormSchema,
  HostEngineProtocol,
  HostPendingQuestion,
  HostPermissionMode,
  HostPromptDeliveryMode,
  HostSessionConfigOption,
  HostSessionEventsResponse,
  HostSessionState,
  MetisCapabilityId,
  MetisCompactionStatus,
  MetisElicitationAction,
  MetisNoticeSeverity,
  MetisPermissionRequestOption,
  MetisPlanSnapshot,
  MetisQuestionMode,
  MetisSessionArtifact,
  MetisSessionEvent,
  MetisSessionUsage,
  MetisTurnTelemetry,
  ProviderQuotaSnapshot,
  SlashCommandDescriptor,
} from '@metis/protocol'
import type { MetisRuntimeClient } from './runtime-client.js'

export type { MetisSessionUsage } from '@metis/protocol'

export interface SessionEventFeedMetadata {
  readonly protocol?: HostEngineProtocol
  readonly state?: HostSessionState
  readonly permissionMode?: HostPermissionMode
  readonly model?: string
  readonly effort?: string
  readonly title?: string
  readonly plan?: MetisPlanSnapshot | null
  readonly configOptions?: readonly HostSessionConfigOption[]
  readonly pendingQuestions?: readonly HostPendingQuestion[]
  readonly availableCommands?: readonly SlashCommandDescriptor[]
  readonly turnTelemetry?: MetisTurnTelemetry
  readonly quota?: ProviderQuotaSnapshot
  readonly latestCursorId?: string
  readonly artifacts?: readonly MetisSessionArtifact[]
  readonly artifactCount?: number
}

export interface SessionEventBatch {
  readonly sessionId: string
  readonly protocol: HostEngineProtocol
  readonly events: readonly MetisSessionEvent[]
  readonly lastSeq: number
  readonly hasMore: boolean
  readonly truncated: boolean
  readonly metadata: SessionEventFeedMetadata
  readonly metaVersion?: string
}

export type SessionEventBatchListener = (batch: SessionEventBatch) => void

export interface SessionEventFeedOptions {
  readonly sessionId: string
  /** Initial cursor sequence number to fetch after (default: `0`). */
  readonly initialSinceSeq?: number
  /** Polling interval in milliseconds when `start()` is active (default: `500`). */
  readonly pollIntervalMs?: number
  /** Optional maximum number of events requested per poll batch. */
  readonly limit?: number
  /**
   * Optional server-side long-poll wait window in milliseconds. When `> 0`, passes `waitMs`
   * to `getSessionEvents` and immediately re-polls after each response instead of waiting
   * a fixed `pollIntervalMs`.
   */
  readonly waitMs?: number
  /**
   * When `false`, once the feed has hydrated a `metaVersion` from the server it requests
   * `includeMeta: false, metaVersion: lastMetaVersion` so unchanged bulky metadata is omitted.
   */
  readonly includeMeta?: boolean
  /** Initial exponential error backoff delay in milliseconds (default: `500`). */
  readonly initialErrorBackoffMs?: number
  /** Maximum exponential error backoff delay in milliseconds (default: `15_000`). */
  readonly maxErrorBackoffMs?: number
  /** Whether `start()` should also trigger an immediate `pollOnce()` (default: `false`, or `true` when `waitMs > 0`). */
  readonly immediate?: boolean
  /** Injectable interval scheduler for deterministic testing. */
  readonly setInterval?: (callback: () => void, intervalMs: number) => unknown
  /** Injectable interval canceller paired with `setInterval`. */
  readonly clearInterval?: (handle: unknown) => void
  /** Injectable timeout scheduler for deterministic testing (long-poll re-poll, `hasMore` drain, error backoff). */
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown
  /** Injectable timeout canceller paired with `setTimeout`. */
  readonly clearTimeout?: (handle: unknown) => void
  /** Optional hook invoked when a background scheduled poll rejects. */
  readonly onError?: (error: unknown) => void
}

export interface SessionEventFeed {
  readonly sessionId: string
  pollOnce(): Promise<SessionEventBatch>
  start(): void
  stop(): void
  isRunning(): boolean
  getCursor(): number
  resetCursor(sinceSeq?: number): void
  getMetadata(): SessionEventFeedMetadata
  onBatch(listener: SessionEventBatchListener): () => void
}

function commandsEqual(
  a: readonly SlashCommandDescriptor[] | undefined,
  b: readonly SlashCommandDescriptor[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (!left || !right) return false
    if (
      left.name !== right.name ||
      left.description !== right.description ||
      left.source !== right.source ||
      left.executionKind !== right.executionKind ||
      left.inputHint !== right.inputHint ||
      left.acceptsAttachments !== right.acceptsAttachments
    ) {
      return false
    }
    const leftAliases = left.aliases ?? []
    const rightAliases = right.aliases ?? []
    if (leftAliases.length !== rightAliases.length) return false
    for (let j = 0; j < leftAliases.length; j += 1) {
      if (leftAliases[j] !== rightAliases[j]) return false
    }
  }
  return true
}

function plansEqual(
  a: MetisPlanSnapshot | null | undefined,
  b: MetisPlanSnapshot | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.planId !== b.planId || a.title !== b.title || a.updatedAtMs !== b.updatedAtMs) {
    return false
  }
  if (a.entries.length !== b.entries.length) return false
  for (let i = 0; i < a.entries.length; i += 1) {
    const left = a.entries[i]
    const right = b.entries[i]
    if (!left || !right) return false
    if (
      left.id !== right.id ||
      left.content !== right.content ||
      left.priority !== right.priority ||
      left.status !== right.status
    ) {
      return false
    }
  }
  return true
}

function configOptionsEqual(
  a: readonly HostSessionConfigOption[] | undefined,
  b: readonly HostSessionConfigOption[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (!left || !right) return false
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.description !== right.description ||
      left.category !== right.category ||
      left.type !== right.type ||
      left.currentValue !== right.currentValue ||
      left.defaultValue !== right.defaultValue
    ) {
      return false
    }
    const leftOpts = left.options ?? []
    const rightOpts = right.options ?? []
    if (leftOpts.length !== rightOpts.length) return false
    for (let j = 0; j < leftOpts.length; j += 1) {
      const lo = leftOpts[j]
      const ro = rightOpts[j]
      if (
        !lo ||
        !ro ||
        lo.value !== ro.value ||
        lo.name !== ro.name ||
        lo.description !== ro.description ||
        lo.group !== ro.group
      ) {
        return false
      }
    }
  }
  return true
}

function pendingQuestionsEqual(
  a: readonly HostPendingQuestion[] | undefined,
  b: readonly HostPendingQuestion[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (!left || !right) return false
    if (
      left.requestId !== right.requestId ||
      left.sessionId !== right.sessionId ||
      left.mode !== right.mode ||
      left.title !== right.title ||
      left.message !== right.message ||
      left.prompt !== right.prompt ||
      left.url !== right.url ||
      left.awaitingExternal !== right.awaitingExternal ||
      left.source !== right.source
    ) {
      return false
    }
  }
  return true
}

function turnTelemetryEqual(
  a: MetisTurnTelemetry | undefined,
  b: MetisTurnTelemetry | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.tokPerSec === b.tokPerSec &&
    a.ttftMs === b.ttftMs &&
    a.llmMs === b.llmMs &&
    a.toolMs === b.toolMs &&
    a.totalMs === b.totalMs &&
    a.outputTokens === b.outputTokens &&
    a.thinkingMs === b.thinkingMs
  )
}

function quotaSnapshotEqual(
  a: ProviderQuotaSnapshot | undefined,
  b: ProviderQuotaSnapshot | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.sourceKey !== b.sourceKey ||
    a.status !== b.status ||
    a.fetchedAt !== b.fetchedAt ||
    a.capturedAtMs !== b.capturedAtMs ||
    a.errorCode !== b.errorCode ||
    a.refreshing !== b.refreshing ||
    a.pools.length !== b.pools.length
  ) {
    return false
  }
  for (let i = 0; i < a.pools.length; i += 1) {
    const lp = a.pools[i]
    const rp = b.pools[i]
    if (!lp || !rp || lp.poolId !== rp.poolId || lp.state !== rp.state || lp.meters.length !== rp.meters.length) {
      return false
    }
    for (let j = 0; j < lp.meters.length; j += 1) {
      const lm = lp.meters[j]
      const rm = rp.meters[j]
      if (
        !lm ||
        !rm ||
        lm.meterId !== rm.meterId ||
        lm.status !== rm.status ||
        lm.remainingPercent !== rm.remainingPercent ||
        lm.usedPercent !== rm.usedPercent
      ) {
        return false
      }
    }
  }
  return true
}

function artifactsEqual(
  a: readonly MetisSessionArtifact[] | undefined,
  b: readonly MetisSessionArtifact[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (!left || !right) return false
    if (
      left.id !== right.id ||
      left.sessionId !== right.sessionId ||
      left.name !== right.name ||
      left.title !== right.title ||
      left.summary !== right.summary ||
      left.artifactType !== right.artifactType ||
      left.kind !== right.kind ||
      left.relativePath !== right.relativePath ||
      left.mimeType !== right.mimeType ||
      left.bytes !== right.bytes ||
      left.updatedAtMs !== right.updatedAtMs ||
      left.revision !== right.revision ||
      left.source !== right.source ||
      left.originChildSessionId !== right.originChildSessionId ||
      left.originRoleId !== right.originRoleId
    ) {
      return false
    }
  }
  return true
}

function metadataEqual(a: SessionEventFeedMetadata, b: SessionEventFeedMetadata): boolean {
  return (
    a.protocol === b.protocol &&
    a.state === b.state &&
    a.permissionMode === b.permissionMode &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.title === b.title &&
    plansEqual(a.plan, b.plan) &&
    configOptionsEqual(a.configOptions, b.configOptions) &&
    pendingQuestionsEqual(a.pendingQuestions, b.pendingQuestions) &&
    commandsEqual(a.availableCommands, b.availableCommands) &&
    turnTelemetryEqual(a.turnTelemetry, b.turnTelemetry) &&
    quotaSnapshotEqual(a.quota, b.quota) &&
    a.latestCursorId === b.latestCursorId &&
    artifactsEqual(a.artifacts, b.artifacts) &&
    a.artifactCount === b.artifactCount
  )
}

function mergeMetadata(
  previous: SessionEventFeedMetadata,
  events: readonly MetisSessionEvent[],
  response: HostSessionEventsResponse,
): SessionEventFeedMetadata {
  let protocol = previous.protocol
  let state = previous.state
  let permissionMode = previous.permissionMode
  let model = previous.model
  let effort = previous.effort
  let title = previous.title
  let plan = previous.plan
  let configOptions = previous.configOptions
  let pendingQuestions = previous.pendingQuestions
  let availableCommands = previous.availableCommands
  let turnTelemetry = previous.turnTelemetry
  let quota = previous.quota
  let latestCursorId = previous.latestCursorId
  let artifacts = previous.artifacts
  let artifactCount = previous.artifactCount

  for (const event of events) {
    protocol = event.protocol
    if (event.kind === 'state_change') {
      if (event.state !== undefined) state = event.state
      if (event.permissionMode !== undefined) permissionMode = event.permissionMode
      if (event.model !== undefined) model = event.model
      if (event.effort !== undefined) effort = event.effort
      if (event.title !== undefined) title = event.title
      if (event.configOptions !== undefined) configOptions = event.configOptions
    } else if (event.kind === 'plan_update') {
      plan = event.removed === true || event.plan === null ? null : event.plan
    } else if (event.kind === 'question_request') {
      const nextItem: HostPendingQuestion = {
        requestId: event.requestId,
        sessionId: event.sessionId,
        mode: event.mode,
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.message !== undefined ? { message: event.message } : {}),
        ...(event.prompt !== undefined ? { prompt: event.prompt } : {}),
        ...(event.url !== undefined ? { url: event.url } : {}),
        ...(event.schema !== undefined ? { schema: event.schema } : {}),
        ...(event.awaitingExternal !== undefined ? { awaitingExternal: event.awaitingExternal } : {}),
        createdAtMs: event.timestampMs,
        ...(event.source !== undefined ? { source: event.source } : {}),
      }
      const existing = pendingQuestions ?? []
      const idx = existing.findIndex((item) => item.requestId === event.requestId)
      if (idx >= 0) {
        const copy = [...existing]
        copy[idx] = nextItem
        pendingQuestions = copy
      } else {
        pendingQuestions = [...existing, nextItem]
      }
    } else if (event.kind === 'question_resolved') {
      if (pendingQuestions !== undefined) {
        pendingQuestions = pendingQuestions.filter((item) => item.requestId !== event.requestId)
      }
    } else if (event.kind === 'available_commands') {
      availableCommands = event.commands
    } else if (event.kind === 'quota_update') {
      quota = event.quota
    } else if (event.kind === 'cursor_update') {
      latestCursorId = event.cursorId
    } else if (event.kind === 'artifact_update') {
      artifacts = event.artifacts
      artifactCount = event.artifacts.length
    }
  }

  protocol = response.protocol
  if (response.state !== undefined) state = response.state
  if (response.permissionMode !== undefined) permissionMode = response.permissionMode
  if (response.model !== undefined) model = response.model
  if (response.effort !== undefined) effort = response.effort
  if (response.title !== undefined) title = response.title
  if (response.plan !== undefined) plan = response.plan
  if (response.configOptions !== undefined) configOptions = response.configOptions
  if (response.pendingQuestions !== undefined) pendingQuestions = response.pendingQuestions
  if (response.availableCommands !== undefined) availableCommands = response.availableCommands
  if (response.turnTelemetry !== undefined) turnTelemetry = response.turnTelemetry
  if (response.quota !== undefined) quota = response.quota
  if (response.session?.latestCursorId !== undefined) {
    latestCursorId = response.session.latestCursorId
  }
  if (response.artifacts !== undefined) {
    artifacts = response.artifacts
    artifactCount = response.artifactCount ?? response.artifacts.length
  } else if (response.artifactCount !== undefined) {
    artifactCount = response.artifactCount
  } else if (response.session?.artifacts !== undefined) {
    artifacts = response.session.artifacts
    artifactCount = response.session.artifactCount ?? response.session.artifacts.length
  } else if (response.session?.artifactCount !== undefined) {
    artifactCount = response.session.artifactCount
  }

  return {
    ...(protocol !== undefined ? { protocol } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(configOptions !== undefined ? { configOptions } : {}),
    ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
    ...(turnTelemetry !== undefined ? { turnTelemetry } : {}),
    ...(quota !== undefined ? { quota } : {}),
    ...(latestCursorId !== undefined ? { latestCursorId } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
  }
}

/**
 * Create a UI-framework-agnostic session event feed that manages cursor progression,
 * deduplication, truncation signaling, metadata propagation, and injectable polling timers.
 */
export function createSessionEventFeed(
  client: Pick<MetisRuntimeClient, 'getSessionEvents'>,
  options: SessionEventFeedOptions,
): SessionEventFeed {
  const sessionId = options.sessionId.trim()
  if (!sessionId) {
    throw new Error('metis-client: createSessionEventFeed requires a non-empty sessionId')
  }

  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' &&
    Number.isFinite(options.pollIntervalMs) &&
    options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : 500
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : undefined
  const waitMs =
    typeof options.waitMs === 'number' && Number.isFinite(options.waitMs) && options.waitMs > 0
      ? Math.floor(options.waitMs)
      : 0
  const useLongPoll = waitMs > 0
  const omitUnchangedMeta = options.includeMeta === false
  const initialErrorBackoffMs =
    typeof options.initialErrorBackoffMs === 'number' &&
    Number.isFinite(options.initialErrorBackoffMs) &&
    options.initialErrorBackoffMs > 0
      ? Math.floor(options.initialErrorBackoffMs)
      : 500
  const maxErrorBackoffMs =
    typeof options.maxErrorBackoffMs === 'number' &&
    Number.isFinite(options.maxErrorBackoffMs) &&
    options.maxErrorBackoffMs > 0
      ? Math.max(initialErrorBackoffMs, Math.floor(options.maxErrorBackoffMs))
      : Math.max(initialErrorBackoffMs, 15_000)

  const scheduleInterval =
    options.setInterval ?? ((callback: () => void, ms: number) => globalThis.setInterval(callback, ms))
  const cancelInterval =
    options.clearInterval ??
    ((handle: unknown) => {
      globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>)
    })
  const scheduleTimeout =
    options.setTimeout ?? ((callback: () => void, ms: number) => globalThis.setTimeout(callback, ms))
  const cancelTimeout =
    options.clearTimeout ??
    ((handle: unknown) => {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
    })

  let cursor =
    typeof options.initialSinceSeq === 'number' &&
    Number.isFinite(options.initialSinceSeq) &&
    options.initialSinceSeq >= 0
      ? Math.floor(options.initialSinceSeq)
      : 0
  let metadata: SessionEventFeedMetadata = {}
  let lastMetaVersion: string | undefined
  let timerHandle: unknown = null
  let loopTimerHandle: unknown = null
  let drainTimerHandle: unknown = null
  let backoffTimerHandle: unknown = null
  let backingOff = false
  let consecutiveErrors = 0
  let running = false
  let generation = 0
  let inFlight: Promise<SessionEventBatch> | null = null
  let activeController: AbortController | null = null
  const listeners = new Set<SessionEventBatchListener>()

  function clearTimeoutHandle(handle: unknown): void {
    if (handle !== null && handle !== undefined) {
      cancelTimeout(handle)
    }
  }

  function clearAllPendingTimeouts(): void {
    clearTimeoutHandle(loopTimerHandle)
    loopTimerHandle = null
    clearTimeoutHandle(drainTimerHandle)
    drainTimerHandle = null
    clearTimeoutHandle(backoffTimerHandle)
    backoffTimerHandle = null
    backingOff = false
  }

  function abortInFlight(): void {
    const ctrl = activeController
    activeController = null
    ctrl?.abort()
  }

  function computeErrorBackoffMs(): number {
    const raw = initialErrorBackoffMs * 2 ** consecutiveErrors
    return Math.min(maxErrorBackoffMs, Number.isFinite(raw) ? Math.floor(raw) : maxErrorBackoffMs)
  }

  function batchDedupKey(event: MetisSessionEvent): string {
    if (event.kind === 'tool_call') {
      return `${event.seq}:tool_call:${event.callId}`
    }
    if (event.kind === 'quota_update') {
      return `${event.seq}:quota_update:${event.quota.sourceKey}`
    }
    if (event.kind === 'question_request' || event.kind === 'question_resolved') {
      return `${event.seq}:${event.kind}:${event.requestId}`
    }
    if (event.kind === 'compaction_update') {
      return `${event.seq}:compaction_update:${event.compactionId ?? event.status}`
    }
    if (event.kind === 'subagent') {
      return `${event.seq}:subagent:${event.childSessionId}`
    }
    if (event.kind === 'cursor_update') {
      return `${event.seq}:cursor_update:${event.cursorId}`
    }
    if (event.kind === 'artifact_update') {
      const changedSig = event.changedIds?.join(',') ?? ''
      const artifactsSig = event.artifacts.map((artifact) => `${artifact.id}@${artifact.revision}`).join(',')
      return `${event.seq}:artifact_update:${changedSig}:${artifactsSig}`
    }
    return `${event.seq}:${event.kind}`
  }

  async function executePoll(pollGen: number): Promise<SessionEventBatch> {
    const shouldOmitMeta = omitUnchangedMeta && lastMetaVersion !== undefined
    const query = {
      sessionId,
      sinceSeq: cursor,
      ...(limit !== undefined ? { limit } : {}),
      ...(waitMs > 0 ? { waitMs } : {}),
      ...(shouldOmitMeta ? { includeMeta: false, metaVersion: lastMetaVersion } : {}),
    }
    const controller = new AbortController()
    activeController = controller
    let response: HostSessionEventsResponse
    try {
      response = await client.getSessionEvents(query, { signal: controller.signal })
    } finally {
      if (activeController === controller) {
        activeController = null
      }
    }
    if (pollGen !== generation) {
      return {
        sessionId: response.sessionId || sessionId,
        protocol: response.protocol,
        events: [],
        lastSeq: cursor,
        hasMore: false,
        truncated: false,
        metadata,
        ...(lastMetaVersion !== undefined ? { metaVersion: lastMetaVersion } : {}),
      }
    }
    const truncated = response.truncated === true

    const seenKeys = new Set<string>()
    const dedupedEvents: MetisSessionEvent[] = []
    let maxEventSeq = 0

    for (const event of response.events) {
      const dedupKey = batchDedupKey(event)
      if (seenKeys.has(dedupKey)) continue
      if (!truncated && event.seq <= cursor) continue
      seenKeys.add(dedupKey)
      dedupedEvents.push(event)
      if (event.seq > maxEventSeq) maxEventSeq = event.seq
    }

    if (truncated) {
      cursor = Math.max(response.lastSeq, maxEventSeq)
    } else {
      cursor = Math.max(cursor, response.lastSeq, maxEventSeq)
    }

    if (typeof response.metaVersion === 'string' && response.metaVersion.trim().length > 0) {
      lastMetaVersion = response.metaVersion.trim()
    }

    const nextMetadata = mergeMetadata(metadata, dedupedEvents, response)
    const didMetadataChange = !metadataEqual(metadata, nextMetadata)
    metadata = nextMetadata

    const batch: SessionEventBatch = {
      sessionId: response.sessionId || sessionId,
      protocol: response.protocol,
      events: dedupedEvents,
      lastSeq: cursor,
      hasMore: response.hasMore,
      truncated,
      metadata,
      ...(lastMetaVersion !== undefined ? { metaVersion: lastMetaVersion } : {}),
    }

    if (dedupedEvents.length > 0 || truncated || didMetadataChange) {
      for (const listener of [...listeners]) {
        listener(batch)
      }
    }

    return batch
  }

  function pollOnce(): Promise<SessionEventBatch> {
    if (inFlight !== null) {
      return inFlight
    }
    const pollGen = generation
    const pending = executePoll(pollGen).finally(() => {
      if (inFlight === pending) {
        inFlight = null
      }
    })
    inFlight = pending
    return pending
  }

  function scheduleLongPollNext(delayMs: number, expectedGen: number): void {
    clearTimeoutHandle(loopTimerHandle)
    loopTimerHandle = scheduleTimeout(() => {
      loopTimerHandle = null
      if (!running || expectedGen !== generation) return
      runLongPollIteration()
    }, delayMs)
  }

  function runLongPollIteration(): void {
    if (!running) return
    const pollGen = generation
    void pollOnce().then(
      () => {
        if (!running || pollGen !== generation) return
        consecutiveErrors = 0
        scheduleLongPollNext(0, pollGen)
      },
      (error: unknown) => {
        if (!running || pollGen !== generation) return
        try {
          options.onError?.(error)
        } catch {
          // Isolate consumer callback errors from the feed loop.
        }
        if (!running || pollGen !== generation) return
        const delayMs = computeErrorBackoffMs()
        consecutiveErrors += 1
        scheduleLongPollNext(delayMs, pollGen)
      },
    )
  }

  function triggerScheduledPoll(): void {
    if (!running) return
    const pollGen = generation
    void pollOnce().then(
      (batch) => {
        if (!running || pollGen !== generation) return
        consecutiveErrors = 0
        if (backingOff) {
          backingOff = false
          clearTimeoutHandle(backoffTimerHandle)
          backoffTimerHandle = null
        }
        if (batch.hasMore) {
          clearTimeoutHandle(drainTimerHandle)
          drainTimerHandle = scheduleTimeout(() => {
            drainTimerHandle = null
            if (!running || pollGen !== generation) return
            triggerScheduledPoll()
          }, 0)
        }
      },
      (error: unknown) => {
        if (pollGen !== generation || !running) return
        try {
          options.onError?.(error)
        } catch {
          // Isolate consumer callback errors from the feed loop.
        }
        if (pollGen !== generation || !running) return
        const delayMs = computeErrorBackoffMs()
        consecutiveErrors += 1
        backingOff = true
        clearTimeoutHandle(backoffTimerHandle)
        backoffTimerHandle = scheduleTimeout(() => {
          backoffTimerHandle = null
          backingOff = false
          if (!running || pollGen !== generation) return
          triggerScheduledPoll()
        }, delayMs)
      },
    )
  }

  function onIntervalTick(): void {
    if (!running || backingOff || inFlight !== null) return
    triggerScheduledPoll()
  }

  return {
    sessionId,
    pollOnce,

    start(): void {
      if (running) return
      running = true
      consecutiveErrors = 0
      backingOff = false
      if (useLongPoll) {
        if (options.immediate === false) {
          scheduleLongPollNext(pollIntervalMs, generation)
        } else {
          runLongPollIteration()
        }
        return
      }
      timerHandle = scheduleInterval(onIntervalTick, pollIntervalMs)
      if (options.immediate === true) {
        triggerScheduledPoll()
      }
    },

    stop(): void {
      if (!running) return
      running = false
      generation += 1
      inFlight = null
      consecutiveErrors = 0
      abortInFlight()
      clearAllPendingTimeouts()
      const handle = timerHandle
      timerHandle = null
      if (handle !== null) {
        cancelInterval(handle)
      }
    },

    isRunning(): boolean {
      return running
    },

    getCursor(): number {
      return cursor
    },

    resetCursor(sinceSeq = 0): void {
      generation += 1
      inFlight = null
      lastMetaVersion = undefined
      consecutiveErrors = 0
      abortInFlight()
      clearAllPendingTimeouts()
      cursor =
        typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) && sinceSeq >= 0
          ? Math.floor(sinceSeq)
          : 0
      if (running && useLongPoll) {
        scheduleLongPollNext(0, generation)
      }
    },

    getMetadata(): SessionEventFeedMetadata {
      return metadata
    },

    onBatch(listener: SessionEventBatchListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Pure State Reducer for Lightweight Clients (TUI / Mobile / Headless)
// ---------------------------------------------------------------------------

export interface MetisSessionMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly thinking?: string
  readonly mode?: HostPromptDeliveryMode
  readonly reasoningTokens?: number
  readonly turnNumber?: number
  readonly cursorId?: string
  readonly streaming: boolean
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionToolCall {
  readonly callId: string
  readonly name: string
  readonly summary?: string
  readonly brief?: string
  readonly startedAtMs?: number
  readonly status: 'running' | 'done' | 'error'
  readonly inputPreview?: string
  readonly outputPreview?: string
  readonly durationMs?: number
  readonly exitCode?: number
  readonly isSubagent?: boolean
  readonly childSessionId?: string
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionPermissionRequest {
  readonly requestId: string
  readonly toolName?: string
  readonly title?: string
  readonly command?: string
  readonly risk?: 'low' | 'medium' | 'high'
  readonly strict?: boolean
  readonly capability?: MetisCapabilityId
  readonly diffPreview?: string
  readonly options?: readonly MetisPermissionRequestOption[]
  readonly status: 'pending' | 'resolved'
  readonly decision?: string
  readonly note?: string
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionQuestion {
  readonly requestId: string
  readonly sessionId: string
  readonly mode: MetisQuestionMode
  readonly title?: string
  readonly message?: string
  readonly prompt?: string
  readonly url?: string
  readonly schema?: HostElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly source?: 'dsh' | 'acp'
  readonly status: 'pending' | 'resolved' | 'cancelled' | 'declined' | 'completed'
  readonly action?: MetisElicitationAction
  readonly content?: Readonly<Record<string, unknown>>
  readonly note?: string
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionCommandReceipt {
  readonly commandId: string
  readonly name: string
  readonly args?: string
  readonly status: 'running' | 'success' | 'error'
  readonly text?: string
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionNotice {
  readonly label: string
  readonly detail: string
  readonly form?: string
  readonly severity?: MetisNoticeSeverity
  readonly title?: string
  readonly code?: string
  readonly actionUrl?: string
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionCompaction {
  readonly compactionId: string
  readonly status: MetisCompactionStatus
  readonly beforeTokens?: number
  readonly afterTokens?: number
  readonly summary?: string
  readonly errorMessage?: string
  readonly startedAtMs?: number
  readonly completedAtMs?: number
  readonly seq: number
  readonly timestampMs: number
}

export interface MetisSessionSnapshot {
  readonly sessionId?: string
  readonly protocol?: HostEngineProtocol
  readonly lastSeq: number
  readonly state: HostSessionState
  readonly permissionMode?: HostPermissionMode
  readonly model?: string
  readonly effort?: string
  readonly title?: string
  readonly plan: MetisPlanSnapshot | null
  readonly configOptions: readonly HostSessionConfigOption[]
  readonly pendingQuestions: readonly HostPendingQuestion[]
  readonly questions: readonly MetisSessionQuestion[]
  readonly availableCommands: readonly SlashCommandDescriptor[]
  readonly artifacts: readonly MetisSessionArtifact[]
  readonly artifactCount: number
  readonly messages: readonly MetisSessionMessage[]
  readonly toolCalls: readonly MetisSessionToolCall[]
  readonly permissions: readonly MetisSessionPermissionRequest[]
  readonly commandReceipts: readonly MetisSessionCommandReceipt[]
  readonly notices: readonly MetisSessionNotice[]
  readonly compactions: readonly MetisSessionCompaction[]
  readonly activeCompaction: MetisSessionCompaction | null
  readonly usage?: MetisSessionUsage
  readonly turnTelemetry?: MetisTurnTelemetry
  readonly latestQuota?: ProviderQuotaSnapshot
  readonly latestCursorId?: string
  readonly lastStopReason?: string
  readonly lastError?: string
}

/** Create an empty initial session snapshot for `reduceMetisSessionEvents`. */
export function createInitialMetisSessionSnapshot(
  overrides: Partial<MetisSessionSnapshot> = {},
): MetisSessionSnapshot {
  const artifacts = overrides.artifacts ?? []
  return {
    lastSeq: 0,
    state: 'idle',
    plan: null,
    configOptions: [],
    pendingQuestions: [],
    questions: [],
    availableCommands: [],
    artifacts,
    artifactCount: overrides.artifactCount ?? artifacts.length,
    messages: [],
    toolCalls: [],
    permissions: [],
    commandReceipts: [],
    notices: [],
    compactions: [],
    activeCompaction: null,
    ...overrides,
  }
}

function findStreamingAssistantIndex(
  messages: readonly MetisSessionMessage[],
  messageId?: string,
): number {
  if (messageId !== undefined) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (msg && msg.role === 'assistant' && msg.id === messageId) {
        return i
      }
    }
    return -1
  }
  const lastIndex = messages.length - 1
  const last = messages[lastIndex]
  if (last && last.role === 'assistant' && last.streaming) {
    return lastIndex
  }
  return -1
}

function findAssistantFinalizeIndex(
  messages: readonly MetisSessionMessage[],
  id?: string,
): number {
  if (id !== undefined) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (msg && msg.role === 'assistant' && msg.id === id) {
        return i
      }
    }
  }
  const lastIndex = messages.length - 1
  const last = messages[lastIndex]
  if (last && last.role === 'assistant' && last.streaming) {
    return lastIndex
  }
  return -1
}

function settleRunningToolCalls(
  toolCalls: readonly MetisSessionToolCall[],
  terminalStatus: 'done' | 'error',
): readonly MetisSessionToolCall[] {
  if (!toolCalls.some((tool) => tool.status === 'running')) {
    return toolCalls
  }
  return toolCalls.map((tool) =>
    tool.status === 'running' ? { ...tool, status: terminalStatus } : tool,
  )
}

function applySingleSessionEvent(
  snapshot: MetisSessionSnapshot,
  event: MetisSessionEvent,
): MetisSessionSnapshot {
  const basePatch = {
    sessionId: snapshot.sessionId ?? event.sessionId,
    protocol: event.protocol,
    lastSeq: Math.max(snapshot.lastSeq, event.seq),
  }

  switch (event.kind) {
    case 'user_message': {
      const id = event.id ?? `user-${event.seq}`
      if (snapshot.messages.some((msg) => msg.id === id)) {
        return { ...snapshot, ...basePatch }
      }
      const nextMessage: MetisSessionMessage = {
        id,
        role: 'user',
        text: event.text,
        ...(event.mode !== undefined ? { mode: event.mode } : {}),
        streaming: false,
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        messages: [...snapshot.messages, nextMessage],
      }
    }

    case 'assistant_delta': {
      if (event.text.length === 0) {
        return { ...snapshot, ...basePatch }
      }
      const idx = findStreamingAssistantIndex(snapshot.messages, event.messageId)
      if (idx >= 0) {
        const existing = snapshot.messages[idx]!
        const updated: MetisSessionMessage = {
          ...existing,
          text: existing.text + event.text,
          streaming: true,
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        const messages = [...snapshot.messages]
        messages[idx] = updated
        return { ...snapshot, ...basePatch, messages }
      }
      const created: MetisSessionMessage = {
        id: event.messageId ?? `assistant-${event.seq}`,
        role: 'assistant',
        text: event.text,
        streaming: true,
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        messages: [...snapshot.messages, created],
      }
    }

    case 'thinking_delta': {
      if (event.text.length === 0) {
        return { ...snapshot, ...basePatch }
      }
      const idx = findStreamingAssistantIndex(snapshot.messages, event.messageId)
      if (idx >= 0) {
        const existing = snapshot.messages[idx]!
        const updated: MetisSessionMessage = {
          ...existing,
          thinking: (existing.thinking ?? '') + event.text,
          streaming: true,
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        const messages = [...snapshot.messages]
        messages[idx] = updated
        return { ...snapshot, ...basePatch, messages }
      }
      const created: MetisSessionMessage = {
        id: event.messageId ?? `assistant-${event.seq}`,
        role: 'assistant',
        text: '',
        thinking: event.text,
        streaming: true,
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        messages: [...snapshot.messages, created],
      }
    }

    case 'assistant_message': {
      const idx = findAssistantFinalizeIndex(snapshot.messages, event.id)
      if (idx >= 0) {
        const existing = snapshot.messages[idx]!
        const thinking = event.thinking ?? existing.thinking
        const reasoningTokens = event.reasoningTokens ?? existing.reasoningTokens
        const turnNumber = event.turnNumber ?? existing.turnNumber
        const updated: MetisSessionMessage = {
          id: event.id ?? existing.id,
          role: 'assistant',
          text: event.text.length > 0 ? event.text : existing.text,
          ...(thinking !== undefined ? { thinking } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(turnNumber !== undefined ? { turnNumber } : {}),
          ...(existing.cursorId !== undefined ? { cursorId: existing.cursorId } : {}),
          streaming: false,
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        const messages = [...snapshot.messages]
        messages[idx] = updated
        return { ...snapshot, ...basePatch, messages }
      }
      const created: MetisSessionMessage = {
        id: event.id ?? `assistant-${event.seq}`,
        role: 'assistant',
        text: event.text,
        ...(event.thinking !== undefined ? { thinking: event.thinking } : {}),
        ...(event.reasoningTokens !== undefined ? { reasoningTokens: event.reasoningTokens } : {}),
        ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
        streaming: false,
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        messages: [...snapshot.messages, created],
      }
    }

    case 'tool_call': {
      const idx = snapshot.toolCalls.findIndex((tool) => tool.callId === event.callId)
      if (idx >= 0) {
        const existing = snapshot.toolCalls[idx]!
        const summary = event.summary ?? existing.summary
        const brief = event.brief ?? existing.brief
        const startedAtMs = existing.startedAtMs ?? event.startedAtMs
        const inputPreview = event.inputPreview ?? existing.inputPreview
        const outputPreview = event.outputPreview ?? existing.outputPreview
        const durationMs = event.durationMs ?? existing.durationMs
        const exitCode = event.exitCode ?? existing.exitCode
        const isSubagent = event.isSubagent ?? existing.isSubagent
        const childSessionId = event.childSessionId ?? existing.childSessionId
        const updated: MetisSessionToolCall = {
          callId: existing.callId,
          name: event.name || existing.name,
          ...(summary !== undefined ? { summary } : {}),
          ...(brief !== undefined ? { brief } : {}),
          ...(startedAtMs !== undefined ? { startedAtMs } : {}),
          status: event.status,
          ...(inputPreview !== undefined ? { inputPreview } : {}),
          ...(outputPreview !== undefined ? { outputPreview } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(isSubagent !== undefined ? { isSubagent } : {}),
          ...(childSessionId !== undefined ? { childSessionId } : {}),
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        const toolCalls = [...snapshot.toolCalls]
        toolCalls[idx] = updated
        return { ...snapshot, ...basePatch, toolCalls }
      }
      const created: MetisSessionToolCall = {
        callId: event.callId,
        name: event.name,
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
        ...(event.brief !== undefined ? { brief: event.brief } : {}),
        ...(event.startedAtMs !== undefined ? { startedAtMs: event.startedAtMs } : {}),
        status: event.status,
        ...(event.inputPreview !== undefined ? { inputPreview: event.inputPreview } : {}),
        ...(event.outputPreview !== undefined ? { outputPreview: event.outputPreview } : {}),
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
        ...(event.isSubagent !== undefined ? { isSubagent: event.isSubagent } : {}),
        ...(event.childSessionId !== undefined ? { childSessionId: event.childSessionId } : {}),
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        toolCalls: [...snapshot.toolCalls, created],
      }
    }

    case 'permission_request': {
      const idx = snapshot.permissions.findIndex((item) => item.requestId === event.requestId)
      const entry: MetisSessionPermissionRequest = {
        requestId: event.requestId,
        ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.command !== undefined ? { command: event.command } : {}),
        ...(event.risk !== undefined ? { risk: event.risk } : {}),
        ...(event.strict !== undefined ? { strict: event.strict } : {}),
        ...(event.capability !== undefined ? { capability: event.capability } : {}),
        ...(event.diffPreview !== undefined ? { diffPreview: event.diffPreview } : {}),
        ...(event.options !== undefined ? { options: event.options } : {}),
        status: 'pending',
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      if (idx >= 0) {
        const permissions = [...snapshot.permissions]
        permissions[idx] = entry
        return { ...snapshot, ...basePatch, permissions }
      }
      return {
        ...snapshot,
        ...basePatch,
        permissions: [...snapshot.permissions, entry],
      }
    }

    case 'permission_resolved': {
      const idx = snapshot.permissions.findIndex((item) => item.requestId === event.requestId)
      if (idx >= 0) {
        const existing = snapshot.permissions[idx]!
        const updated: MetisSessionPermissionRequest = {
          ...existing,
          status: 'resolved',
          decision: event.decision,
          ...(event.note !== undefined ? { note: event.note } : {}),
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        const permissions = [...snapshot.permissions]
        permissions[idx] = updated
        return { ...snapshot, ...basePatch, permissions }
      }
      const created: MetisSessionPermissionRequest = {
        requestId: event.requestId,
        status: 'resolved',
        decision: event.decision,
        ...(event.note !== undefined ? { note: event.note } : {}),
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        permissions: [...snapshot.permissions, created],
      }
    }

    case 'question_request': {
      const pendingEntry: HostPendingQuestion = {
        requestId: event.requestId,
        sessionId: event.sessionId,
        mode: event.mode,
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.message !== undefined ? { message: event.message } : {}),
        ...(event.prompt !== undefined ? { prompt: event.prompt } : {}),
        ...(event.url !== undefined ? { url: event.url } : {}),
        ...(event.schema !== undefined ? { schema: event.schema } : {}),
        ...(event.awaitingExternal !== undefined ? { awaitingExternal: event.awaitingExternal } : {}),
        createdAtMs: event.timestampMs,
        ...(event.source !== undefined ? { source: event.source } : {}),
      }
      const pendingIdx = snapshot.pendingQuestions.findIndex(
        (item) => item.requestId === event.requestId,
      )
      const pendingQuestions =
        pendingIdx >= 0
          ? snapshot.pendingQuestions.map((item, i) => (i === pendingIdx ? pendingEntry : item))
          : [...snapshot.pendingQuestions, pendingEntry]

      const questionEntry: MetisSessionQuestion = {
        requestId: event.requestId,
        sessionId: event.sessionId,
        mode: event.mode,
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.message !== undefined ? { message: event.message } : {}),
        ...(event.prompt !== undefined ? { prompt: event.prompt } : {}),
        ...(event.url !== undefined ? { url: event.url } : {}),
        ...(event.schema !== undefined ? { schema: event.schema } : {}),
        ...(event.awaitingExternal !== undefined ? { awaitingExternal: event.awaitingExternal } : {}),
        ...(event.source !== undefined ? { source: event.source } : {}),
        status: 'pending',
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      const qIdx = snapshot.questions.findIndex((item) => item.requestId === event.requestId)
      const questions =
        qIdx >= 0
          ? snapshot.questions.map((item, i) => (i === qIdx ? questionEntry : item))
          : [...snapshot.questions, questionEntry]

      return {
        ...snapshot,
        ...basePatch,
        pendingQuestions,
        questions,
      }
    }

    case 'question_resolved': {
      const resolvedStatus: MetisSessionQuestion['status'] =
        event.status ??
        (event.action === 'cancel'
          ? 'cancelled'
          : event.action === 'decline'
            ? 'declined'
            : 'resolved')
      const pendingQuestions = snapshot.pendingQuestions.filter(
        (item) => item.requestId !== event.requestId,
      )
      const qIdx = snapshot.questions.findIndex((item) => item.requestId === event.requestId)
      let questions: MetisSessionQuestion[]
      if (qIdx >= 0) {
        const existing = snapshot.questions[qIdx]!
        const updated: MetisSessionQuestion = {
          ...existing,
          status: resolvedStatus,
          ...(event.action !== undefined ? { action: event.action } : {}),
          ...(event.content !== undefined ? { content: event.content } : {}),
          ...(event.note !== undefined ? { note: event.note } : {}),
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        questions = [...snapshot.questions]
        questions[qIdx] = updated
      } else {
        questions = [
          ...snapshot.questions,
          {
            requestId: event.requestId,
            sessionId: event.sessionId,
            mode: 'choice',
            status: resolvedStatus,
            ...(event.action !== undefined ? { action: event.action } : {}),
            ...(event.content !== undefined ? { content: event.content } : {}),
            ...(event.note !== undefined ? { note: event.note } : {}),
            seq: event.seq,
            timestampMs: event.timestampMs,
          },
        ]
      }
      return {
        ...snapshot,
        ...basePatch,
        pendingQuestions,
        questions,
      }
    }

    case 'command_receipt': {
      const key = event.commandId ?? `cmd-${event.seq}`
      const idx =
        event.commandId !== undefined
          ? snapshot.commandReceipts.findIndex((item) => item.commandId === event.commandId)
          : -1
      if (idx >= 0) {
        const existing = snapshot.commandReceipts[idx]!
        const args = event.args ?? existing.args
        const text = event.text ?? existing.text
        const updated: MetisSessionCommandReceipt = {
          commandId: existing.commandId,
          name: event.name || existing.name,
          ...(args !== undefined ? { args } : {}),
          status: event.status,
          ...(text !== undefined ? { text } : {}),
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        const commandReceipts = [...snapshot.commandReceipts]
        commandReceipts[idx] = updated
        return { ...snapshot, ...basePatch, commandReceipts }
      }
      const created: MetisSessionCommandReceipt = {
        commandId: key,
        name: event.name,
        ...(event.args !== undefined ? { args: event.args } : {}),
        status: event.status,
        ...(event.text !== undefined ? { text: event.text } : {}),
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        commandReceipts: [...snapshot.commandReceipts, created],
      }
    }

    case 'available_commands': {
      return {
        ...snapshot,
        ...basePatch,
        availableCommands: [...event.commands],
      }
    }

    case 'state_change': {
      const clearActiveCompaction =
        event.state === 'archived' || event.state === 'error'
      const toolCalls =
        event.state === 'idle' || event.state === 'error'
          ? settleRunningToolCalls(snapshot.toolCalls, event.state === 'error' ? 'error' : 'done')
          : snapshot.toolCalls
      return {
        ...snapshot,
        ...basePatch,
        ...(toolCalls !== snapshot.toolCalls ? { toolCalls } : {}),
        ...(event.state !== undefined ? { state: event.state } : {}),
        ...(event.permissionMode !== undefined ? { permissionMode: event.permissionMode } : {}),
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.effort !== undefined ? { effort: event.effort } : {}),
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.configOptions !== undefined ? { configOptions: [...event.configOptions] } : {}),
        ...(clearActiveCompaction && snapshot.activeCompaction !== null
          ? { activeCompaction: null }
          : {}),
      }
    }

    case 'usage': {
      const prev = snapshot.usage ?? {}
      const contextUsedTokens = event.contextUsedTokens ?? prev.contextUsedTokens
      const contextWindowTokens = event.contextWindowTokens ?? prev.contextWindowTokens
      const inputTokens = event.inputTokens ?? prev.inputTokens
      const outputTokens = event.outputTokens ?? prev.outputTokens
      const cachedReadTokens = event.cachedReadTokens ?? prev.cachedReadTokens
      const cachedWriteTokens = event.cachedWriteTokens ?? prev.cachedWriteTokens
      const cacheReadTokens = event.cacheReadTokens ?? prev.cacheReadTokens
      const cacheWriteTokens = event.cacheWriteTokens ?? prev.cacheWriteTokens
      const cacheHitPct = event.cacheHitPct ?? prev.cacheHitPct
      const thoughtTokens = event.thoughtTokens ?? prev.thoughtTokens
      const totalTokens = event.totalTokens ?? prev.totalTokens
      const eventCurrency = event.costCurrency?.trim().toUpperCase() || undefined
      const prevCurrency = prev.costCurrency?.trim().toUpperCase() || undefined
      const costCurrency =
        eventCurrency ??
        (event.costUsd !== undefined && prevCurrency !== undefined && prevCurrency !== 'USD'
          ? 'USD'
          : prevCurrency)
      const isNonUsdCurrency = costCurrency !== undefined && costCurrency !== 'USD'
      const costUsd = isNonUsdCurrency ? undefined : (event.costUsd ?? prev.costUsd)
      const tokPerSec = event.tokPerSec ?? prev.tokPerSec
      const ttftMs = event.ttftMs ?? prev.ttftMs
      const llmMs = event.llmMs ?? prev.llmMs
      const toolMs = event.toolMs ?? prev.toolMs
      const durationMs = event.durationMs ?? prev.durationMs
      const stopReason = event.stopReason ?? prev.stopReason
      return {
        ...snapshot,
        ...basePatch,
        usage: {
          ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
          ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
          ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(costCurrency !== undefined ? { costCurrency } : {}),
          ...(tokPerSec !== undefined ? { tokPerSec } : {}),
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(llmMs !== undefined ? { llmMs } : {}),
          ...(toolMs !== undefined ? { toolMs } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(stopReason !== undefined ? { stopReason } : {}),
        },
      }
    }

    case 'turn_complete': {
      const hasStreaming = snapshot.messages.some((msg) => msg.streaming)
      const messages = hasStreaming
        ? snapshot.messages.map((msg) => (msg.streaming ? { ...msg, streaming: false } : msg))
        : snapshot.messages
      const toolCalls = settleRunningToolCalls(
        snapshot.toolCalls,
        event.error !== undefined ? 'error' : 'done',
      )
      const nextState: HostSessionState =
        snapshot.state === 'running' ? (event.error !== undefined ? 'error' : 'idle') : snapshot.state
      const nextSnapshot: MetisSessionSnapshot = {
        ...snapshot,
        ...basePatch,
        state: nextState,
        messages,
        ...(toolCalls !== snapshot.toolCalls ? { toolCalls } : {}),
        ...(snapshot.activeCompaction !== null ? { activeCompaction: null } : {}),
        ...(event.stopReason !== undefined ? { lastStopReason: event.stopReason } : {}),
        ...(event.error !== undefined ? { lastError: event.error } : { lastError: undefined }),
      }
      if (event.error === undefined && nextSnapshot.lastError === undefined) {
        const { lastError: _ignored, ...withoutError } = nextSnapshot
        return withoutError
      }
      return nextSnapshot
    }

    case 'system_notice': {
      const notice: MetisSessionNotice = {
        label: event.label,
        detail: event.detail,
        ...(event.form !== undefined ? { form: event.form } : {}),
        ...(event.severity !== undefined ? { severity: event.severity } : {}),
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.code !== undefined ? { code: event.code } : {}),
        ...(event.actionUrl !== undefined ? { actionUrl: event.actionUrl } : {}),
        seq: event.seq,
        timestampMs: event.timestampMs,
      }
      return {
        ...snapshot,
        ...basePatch,
        notices: [...snapshot.notices, notice],
      }
    }

    case 'compaction_update': {
      const lookupId =
        event.compactionId ??
        (event.status !== 'started' ? snapshot.activeCompaction?.compactionId : undefined)
      const idx =
        lookupId !== undefined
          ? snapshot.compactions.findIndex((item) => item.compactionId === lookupId)
          : -1

      let entry: MetisSessionCompaction
      let compactions: MetisSessionCompaction[]
      if (idx >= 0) {
        const existing = snapshot.compactions[idx]!
        const beforeTokens = event.beforeTokens ?? existing.beforeTokens
        const afterTokens = event.afterTokens ?? existing.afterTokens
        const summary = event.summary ?? existing.summary
        const errorMessage = event.errorMessage ?? existing.errorMessage
        const startedAtMs =
          existing.startedAtMs ?? (event.status === 'started' ? event.timestampMs : undefined)
        const completedAtMs =
          event.status === 'completed' || event.status === 'failed'
            ? event.timestampMs
            : existing.completedAtMs
        entry = {
          compactionId: existing.compactionId,
          status: event.status,
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(errorMessage !== undefined ? { errorMessage } : {}),
          ...(startedAtMs !== undefined ? { startedAtMs } : {}),
          ...(completedAtMs !== undefined ? { completedAtMs } : {}),
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        compactions = [...snapshot.compactions]
        compactions[idx] = entry
      } else {
        const compactionId = event.compactionId ?? `compaction-${event.seq}`
        entry = {
          compactionId,
          status: event.status,
          ...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
          ...(event.afterTokens !== undefined ? { afterTokens: event.afterTokens } : {}),
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
          ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
          ...(event.status === 'started' ? { startedAtMs: event.timestampMs } : {}),
          ...(event.status === 'completed' || event.status === 'failed'
            ? { completedAtMs: event.timestampMs }
            : {}),
          seq: event.seq,
          timestampMs: event.timestampMs,
        }
        compactions = [...snapshot.compactions, entry]
      }

      const activeCompaction =
        event.status === 'started'
          ? entry
          : snapshot.activeCompaction?.compactionId === entry.compactionId
            ? null
            : snapshot.activeCompaction

      return {
        ...snapshot,
        ...basePatch,
        compactions,
        activeCompaction,
      }
    }

    case 'quota_update': {
      return {
        ...snapshot,
        ...basePatch,
        latestQuota: event.quota,
      }
    }
    case 'plan_update': {
      const nextPlan: MetisPlanSnapshot | null =
        event.removed === true || event.plan === null
          ? null
          : event.plan
      return {
        ...snapshot,
        ...basePatch,
        plan: nextPlan,
      }
    }

    case 'subagent': {
      return {
        ...snapshot,
        ...basePatch,
      }
    }

    case 'cursor_update': {
      let targetIdx = -1
      if (event.messageId !== undefined) {
        for (let i = snapshot.messages.length - 1; i >= 0; i -= 1) {
          if (snapshot.messages[i]?.id === event.messageId) {
            targetIdx = i
            break
          }
        }
      } else if (snapshot.messages.length > 0) {
        targetIdx = snapshot.messages.length - 1
      }

      if (targetIdx >= 0) {
        const existing = snapshot.messages[targetIdx]!
        if (existing.cursorId !== event.cursorId) {
          const messages = [...snapshot.messages]
          messages[targetIdx] = { ...existing, cursorId: event.cursorId }
          return {
            ...snapshot,
            ...basePatch,
            latestCursorId: event.cursorId,
            messages,
          }
        }
      }

      return {
        ...snapshot,
        ...basePatch,
        latestCursorId: event.cursorId,
      }
    }

    case 'artifact_update': {
      const artifacts = [...event.artifacts]
      return {
        ...snapshot,
        ...basePatch,
        artifacts,
        artifactCount: artifacts.length,
      }
    }
  }
}

function applyMetadataToSnapshot(
  snapshot: MetisSessionSnapshot,
  metadata: SessionEventFeedMetadata,
): MetisSessionSnapshot {
  const clearActiveCompaction =
    metadata.state === 'archived' || metadata.state === 'error'
  return {
    ...snapshot,
    ...(metadata.protocol !== undefined ? { protocol: metadata.protocol } : {}),
    ...(metadata.state !== undefined ? { state: metadata.state } : {}),
    ...(metadata.permissionMode !== undefined ? { permissionMode: metadata.permissionMode } : {}),
    ...(metadata.model !== undefined ? { model: metadata.model } : {}),
    ...(metadata.effort !== undefined ? { effort: metadata.effort } : {}),
    ...(metadata.title !== undefined ? { title: metadata.title } : {}),
    ...(metadata.plan !== undefined ? { plan: metadata.plan } : {}),
    ...(metadata.configOptions !== undefined
      ? { configOptions: [...metadata.configOptions] }
      : {}),
    ...(metadata.pendingQuestions !== undefined
      ? { pendingQuestions: [...metadata.pendingQuestions] }
      : {}),
    ...(metadata.availableCommands !== undefined
      ? { availableCommands: [...metadata.availableCommands] }
      : {}),
    ...(metadata.turnTelemetry !== undefined ? { turnTelemetry: metadata.turnTelemetry } : {}),
    ...(metadata.quota !== undefined ? { latestQuota: metadata.quota } : {}),
    ...(metadata.latestCursorId !== undefined ? { latestCursorId: metadata.latestCursorId } : {}),
    ...(metadata.artifacts !== undefined
      ? {
          artifacts: [...metadata.artifacts],
          artifactCount: metadata.artifactCount ?? metadata.artifacts.length,
        }
      : metadata.artifactCount !== undefined
        ? { artifactCount: metadata.artifactCount }
        : {}),
    ...(clearActiveCompaction && snapshot.activeCompaction !== null
      ? { activeCompaction: null }
      : {}),
  }
}

/**
 * Pure immutable reducer folding a sequence of `MetisSessionEvent` envelopes
 * (and optional response/feed metadata such as `turnTelemetry` and `quota`)
 * into a structured session snapshot for Desktop, TUI, and Mobile consumers.
 */
export function reduceMetisSessionEvents(
  initialState: MetisSessionSnapshot | undefined,
  events: readonly MetisSessionEvent[],
  metadata?: SessionEventFeedMetadata,
): MetisSessionSnapshot {
  let state = initialState ?? createInitialMetisSessionSnapshot()
  if (events.length === 0 && metadata === undefined) return state
  for (const event of events) {
    state = applySingleSessionEvent(state, event)
  }
  if (metadata !== undefined) {
    state = applyMetadataToSnapshot(state, metadata)
  }
  return state
}
