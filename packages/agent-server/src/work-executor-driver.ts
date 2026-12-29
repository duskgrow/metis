import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type {
  HostCreateSessionRequest,
  HostCreateSessionResponse,
  HostPermissionMode,
  HostSessionArchiveRequest,
  HostSessionCancelRequest,
  HostSessionCancelResponse,
  HostSessionEventsQuery,
  HostSessionEventsResponse,
  HostSessionMutationResponse,
  HostSessionPromptRequest,
  HostSessionPromptResponse,
  MetisSessionEvent,
} from '@metis/protocol'
import type {
  ExecutorEvent,
  ExecutorEventSink,
  ExecutorMessage,
  ExecutorPort,
  ExecutorRole,
  ExecutorRunHandle,
  ExecutorStartRequest,
  McpVerb,
  ModelTier,
  RunId,
  RunKind,
  WorkMcpRole,
} from '@metis/work-core'
import type { SessionEventBus } from './session-event-bus.ts'

/**
 * Structural subset of `MetisHostRuntime` consumed by `MetisHostExecutorDriver`.
 * Works identically across built-in DSH and external ACP engines without importing
 * any `@deepseek-ai/*` or `@agentclientprotocol/*` internals (ADR 0002 / ADR 0008).
 */
export interface MetisHostRuntimeLike {
  createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse>
  sendPrompt(
    req: HostSessionPromptRequest,
    signal?: AbortSignal,
  ): Promise<HostSessionPromptResponse>
  cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse>
  archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse>
  getSessionEvents(
    query: HostSessionEventsQuery,
    signal?: AbortSignal,
    internalOpts?: {
      readonly skipSyntheticSubagentConsume?: boolean
      readonly skipSyntheticConsume?: boolean
    },
  ): Promise<HostSessionEventsResponse>
  getEventBus?(): SessionEventBus | undefined
}

export interface MetisHostExecutorTarget {
  readonly provider: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly writePermissionMode?: HostPermissionMode
}

export interface MetisHostDshSessionPolicy {
  readonly allowedMcpVerbs: readonly McpVerb[]
  readonly allowWorkspaceWrite: boolean
}

export interface MetisHostExecutorDriverOptions {
  readonly id?: string
  readonly hostRuntime: MetisHostRuntimeLike
  readonly metisHome: string
  readonly defaultProvider?: string
  readonly resolveTarget?: (
    tier: ModelTier,
    role: ExecutorRole,
    runKind: RunKind,
  ) => MetisHostExecutorTarget | Promise<MetisHostExecutorTarget>
  readonly resolveRoleId?: (runKind: RunKind, role: ExecutorRole) => string | undefined
  readonly supportedTiers?: readonly ModelTier[]
  readonly fallbackScratchDir?: string
  readonly ensureDir?: (dir: string) => void
  readonly pollWaitMs?: number
  readonly emptyPollBackoffMs?: number
  readonly pollRetryDelayMs?: number
  readonly maxConsecutivePollErrors?: number
  readonly maxAccumulatedTextBytes?: number
  readonly maxSeenToolCallIds?: number
  readonly nowIso?: () => string
  readonly onDshSessionPolicy?: (
    sessionId: string,
    policy: MetisHostDshSessionPolicy | null,
  ) => void
}

const DEFAULT_SUPPORTED_TIERS: readonly ModelTier[] = [
  'cheap_fast',
  'standard',
  'strong_reasoning',
]
const DEFAULT_POLL_WAIT_MS = 25_000
const DEFAULT_EMPTY_POLL_BACKOFF_MS = 10
const DEFAULT_POLL_RETRY_DELAY_MS = 100
const DEFAULT_MAX_CONSECUTIVE_POLL_ERRORS = 3
const DEFAULT_MAX_ACCUMULATED_TEXT_BYTES = 64 * 1024
const DEFAULT_MAX_SEEN_TOOL_CALL_IDS = 1024
const MAX_COMPLETED_TEARDOWN_IDS = 1024

interface ActiveDriverRun {
  readonly runId: RunId
  readonly sessionId: string
  readonly provider: string
  readonly maxContextWatermark: number
  readonly onEvent: ExecutorEventSink
  readonly abortController: AbortController
  readonly seenToolCallIds: Set<string>
  sinceSeq: number
  metaVersion?: string
  accumulatedText: string
  accumulatedTextTruncated: boolean
  watermarkHandoffSent: boolean
  pumpActive: boolean
  stopped: boolean
  disposed: boolean
  stopReason?: 'completed' | 'rotate' | 'park' | 'abort'
  pumpPromise: Promise<void>
}

interface TranslatedPumpEventResult {
  readonly terminal: boolean
  readonly terminalEvent?: ExecutorEvent
}

/**
 * Determine the role passed to the `'metis-work'` stdio MCP server for a Work run.
 * Uses an explicit allowlist for write-capable run kinds:
 * - Only `runKind === 'router'` (with role `'router' | 'classifier'`) maps to `'router'`
 *   when `work_mutate` is explicitly present in `allowedMcpVerbs`.
 * - Only `runKind === 'execute'` (with role `'worker'`) maps to `'execute'`
 *   when `work_mutate` is explicitly present in `allowedMcpVerbs`.
 * - Everything else (`ask`, `audit`, `hygiene`, read-only roles, unknown run kinds, or
 *   missing `work_mutate` verb) fails closed to `'ask'` so `work_mutate` is mechanically
 *   stripped from the MCP schema.
 */
export function resolveWorkMcpRoleForStart(req: ExecutorStartRequest): WorkMcpRole {
  const reqAllowsMutate =
    Array.isArray(req.allowedMcpVerbs) && req.allowedMcpVerbs.includes('work_mutate')
  const bootAllowsMutate =
    !Array.isArray(req.bootContext?.allowedMcpVerbs) ||
    req.bootContext.allowedMcpVerbs.includes('work_mutate')
  if (!reqAllowsMutate || !bootAllowsMutate) {
    return 'ask'
  }
  const runKind = req.bootContext?.runKind
  if (runKind === 'router') {
    return req.role === 'router' || req.role === 'classifier' ? 'router' : 'ask'
  }
  if (runKind === 'execute') {
    return req.role === 'worker' ? 'execute' : 'ask'
  }
  return 'ask'
}

function buildInitialPromptText(req: ExecutorStartRequest): string {
  const initialInput =
    typeof req.initialInput === 'string' && req.initialInput.trim().length > 0
      ? req.initialInput.trim()
      : undefined
  const systemBrief = req.bootContext.systemBrief
  if (!initialInput) return systemBrief
  if (systemBrief.trim().length === 0) return initialInput
  return `${systemBrief}\n\n${initialInput}`
}

function clampUtf8Tail(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= maxBytes) {
    return { text, truncated: false }
  }
  const buf = Buffer.from(text, 'utf8')
  let startByte = buf.length - maxBytes
  while (startByte < buf.length) {
    const byte = buf[startByte]
    if (byte === undefined || (byte & 0xc0) !== 0x80) break
    startByte += 1
  }
  return {
    text: buf.subarray(startByte).toString('utf8'),
    truncated: true,
  }
}

function appendBoundedUtf8Text(
  current: string,
  addition: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (addition.length === 0) return { text: current, truncated: false }
  if (Buffer.byteLength(addition, 'utf8') >= maxBytes) {
    return clampUtf8Tail(addition, maxBytes)
  }
  return clampUtf8Tail(current + addition, maxBytes)
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || error.message.toLowerCase().includes('aborted')
}

function isBenignSessionCleanupError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { readonly code?: unknown }).code
  return code === 'SESSION_NOT_FOUND' || code === 'SESSION_ARCHIVED'
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise<void>((resolveDelay) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolveDelay()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveDelay()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class MetisHostExecutorDriver implements ExecutorPort {
  readonly id: string
  readonly capabilities: ExecutorPort['capabilities']

  private readonly hostRuntime: MetisHostRuntimeLike
  private readonly metisHome: string
  private readonly defaultProvider: string
  private readonly resolveTarget: (
    tier: ModelTier,
    role: ExecutorRole,
    runKind: RunKind,
  ) => MetisHostExecutorTarget | Promise<MetisHostExecutorTarget>
  private readonly resolveRoleId?: (runKind: RunKind, role: ExecutorRole) => string | undefined
  private readonly fallbackScratchDir: string
  private readonly ensureDir: (dir: string) => void
  private readonly pollWaitMs: number
  private readonly emptyPollBackoffMs: number
  private readonly pollRetryDelayMs: number
  private readonly maxConsecutivePollErrors: number
  private readonly maxAccumulatedTextBytes: number
  private readonly maxSeenToolCallIds: number
  private readonly nowIso: () => string
  private readonly onDshSessionPolicy?: (
    sessionId: string,
    policy: MetisHostDshSessionPolicy | null,
  ) => void

  private readonly runs = new Map<string, ActiveDriverRun>()
  private readonly stopPromises = new Map<string, Promise<void>>()
  private readonly completedTearDowns = new Set<string>()

  constructor(options: MetisHostExecutorDriverOptions) {
    this.id = options.id ?? 'metis-host'
    this.hostRuntime = options.hostRuntime
    this.metisHome = options.metisHome
    this.defaultProvider = options.defaultProvider ?? 'dsh'
    this.resolveTarget =
      options.resolveTarget ??
      (() => ({
        provider: this.defaultProvider,
      }))
    this.resolveRoleId = options.resolveRoleId
    this.fallbackScratchDir =
      options.fallbackScratchDir ?? join(options.metisHome, 'work', 'scratch')
    this.ensureDir =
      options.ensureDir ?? ((dir: string) => mkdirSync(dir, { recursive: true }))
    this.pollWaitMs = Math.max(0, Math.trunc(options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS))
    this.emptyPollBackoffMs = Math.max(
      1,
      Math.trunc(options.emptyPollBackoffMs ?? DEFAULT_EMPTY_POLL_BACKOFF_MS),
    )
    this.pollRetryDelayMs = Math.max(
      1,
      Math.trunc(options.pollRetryDelayMs ?? DEFAULT_POLL_RETRY_DELAY_MS),
    )
    this.maxConsecutivePollErrors = Math.max(
      1,
      Math.trunc(options.maxConsecutivePollErrors ?? DEFAULT_MAX_CONSECUTIVE_POLL_ERRORS),
    )
    this.maxAccumulatedTextBytes = Math.max(
      1,
      Math.trunc(options.maxAccumulatedTextBytes ?? DEFAULT_MAX_ACCUMULATED_TEXT_BYTES),
    )
    this.maxSeenToolCallIds = Math.max(
      1,
      Math.trunc(options.maxSeenToolCallIds ?? DEFAULT_MAX_SEEN_TOOL_CALL_IDS),
    )
    this.nowIso = options.nowIso ?? (() => new Date().toISOString())
    this.onDshSessionPolicy = options.onDshSessionPolicy
    this.capabilities = {
      isHuman: false,
      supportsStreaming: true,
      supportsMcp: true,
      supportedTiers: [...(options.supportedTiers ?? DEFAULT_SUPPORTED_TIERS)],
    }
  }

  async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
    const target = await this.resolveTarget(req.modelTier, req.role, req.bootContext.runKind)
    const provider = target.provider || this.defaultProvider
    const requestedIsDsh = !provider.startsWith('acp:')

    const mcpRole = resolveWorkMcpRoleForStart(req)
    // Fail closed for read-only runs targeting DSH without a per-session policy hook:
    // unlike ACP (which spawns an isolated `--role ask` stdio MCP server per session),
    // DSH shares the host-global `metis-work` server and relies on `onDshSessionPolicy`
    // to enforce read-only restrictions.
    if (
      requestedIsDsh &&
      (mcpRole === 'ask' || !req.allowWorkspaceWrite) &&
      !this.onDshSessionPolicy
    ) {
      throw new Error(
        `Cannot start read-only Work run '${req.bootContext.runKind}' on DSH provider '${provider}' without onDshSessionPolicy configured`,
      )
    }

    let cwd: string
    if (req.workspacePath && req.workspacePath.trim().length > 0) {
      cwd = req.workspacePath
    } else {
      cwd = this.fallbackScratchDir
      this.ensureDir(cwd)
    }

    const permissionMode: HostPermissionMode = req.allowWorkspaceWrite
      ? (target.writePermissionMode ?? 'auto-edit')
      : 'plan'

    const title = req.workId
      ? `Work ${req.workId} (${req.bootContext.runKind})`
      : `Work ${req.bootContext.runKind} (${req.runId})`

    const resolvedRoleId = this.resolveRoleId?.(req.bootContext.runKind, req.role)?.trim()

    // Background Work runs receive `metis-work` exclusively via host-side
    // in-process DSH tools (`agent-base`) or ACP `InternalCapabilityBridge` shim
    // — NEVER via raw `@metis/work-core/mcp-stdio` direct-SQLite subprocesses.
    const created = await this.hostRuntime.createSession({
      provider,
      cwd,
      title,
      permissionMode,
      ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
      ...(req.workId ? { workId: req.workId } : {}),
      ...(target.model ? { model: target.model } : {}),
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    })
    const sessionId = created.sessionId
    // The host runtime may route a role-preset run onto a different engine (ACP <-> DSH)
    // than the driver's default provider.
    const createdEngine = created.session?.engineId?.trim()
    const createdProvider = created.session?.provider?.trim()
    const createdProtocol = created.session?.protocol?.trim()
    const effectiveProvider =
      createdEngine && createdEngine.startsWith('acp:')
        ? createdEngine
        : createdProvider && createdProvider.startsWith('acp:')
          ? createdProvider
          : createdProtocol === 'dsh' || createdEngine === 'dsh'
            ? createdProvider || 'dsh'
            : provider
    const isDsh = !effectiveProvider.startsWith('acp:')
    if (
      isDsh &&
      (mcpRole === 'ask' || !req.allowWorkspaceWrite) &&
      !this.onDshSessionPolicy
    ) {
      try {
        await this.hostRuntime.archiveSession({ sessionId, stopActivity: true })
      } catch {
        // Best-effort cleanup before failing closed
      }
      throw new Error(
        `Cannot start read-only Work run '${req.bootContext.runKind}' on DSH provider '${effectiveProvider}' without onDshSessionPolicy configured`,
      )
    }
    this.completedTearDowns.delete(req.runId)

    const run: ActiveDriverRun = {
      runId: req.runId,
      sessionId,
      provider: effectiveProvider,
      maxContextWatermark: req.maxContextWatermark,
      onEvent: req.onEvent,
      abortController: new AbortController(),
      seenToolCallIds: new Set<string>(),
      sinceSeq: 0,
      accumulatedText: '',
      accumulatedTextTruncated: false,
      watermarkHandoffSent: false,
      pumpActive: false,
      stopped: false,
      disposed: false,
      pumpPromise: Promise.resolve(),
    }

    const effectiveAllowedMcpVerbs: readonly McpVerb[] =
      mcpRole === 'ask'
        ? req.allowedMcpVerbs.filter((verb) => verb !== 'work_mutate')
        : [...req.allowedMcpVerbs]
    const initialPromptText = buildInitialPromptText(req)

    try {
      if (isDsh) {
        this.onDshSessionPolicy?.(sessionId, {
          allowedMcpVerbs: effectiveAllowedMcpVerbs,
          allowWorkspaceWrite: req.allowWorkspaceWrite,
        })
      }

      await this.hostRuntime.sendPrompt({
        sessionId,
        text: initialPromptText,
        mode: 'send',
        requestId: `${req.runId}-boot`,
      })

      this.runs.set(req.runId, run)
      await this.safeEmit(run, {
        type: 'started',
        runId: req.runId,
        ts: this.nowIso(),
      })
      this.startPump(run)
    } catch (error) {
      run.stopped = true
      run.abortController.abort()
      this.runs.delete(req.runId)
      if (isDsh) {
        try {
          this.onDshSessionPolicy?.(sessionId, null)
        } catch {
          // Best-effort policy cleanup during partial-init rollback; preserve original error.
        }
      }
      await this.hostRuntime
        .archiveSession({ sessionId, stopActivity: true })
        .catch(() => {})
      throw error
    }

    return {
      runId: req.runId,
      executorId: this.id,
      nativeHandle: sessionId,
    }
  }

  async deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void> {
    const run = this.runs.get(handle.runId)
    if (!run || run.stopped) {
      throw new Error(`Cannot deliver input to inactive or stopped run ${handle.runId}`)
    }

    const isAcp = run.provider.startsWith('acp:')
    if (isAcp && msg.priority === 'interrupt') {
      await this.hostRuntime
        .cancelSession({ sessionId: handle.nativeHandle })
        .catch(() => {})
      if (run.stopped || !this.runs.has(handle.runId)) {
        throw new Error(`Cannot deliver input to inactive or stopped run ${handle.runId}`)
      }
    }

    const mode = isAcp ? 'send' : msg.priority === 'interrupt' ? 'steer' : 'queue'
    await this.hostRuntime.sendPrompt({
      sessionId: handle.nativeHandle,
      text: msg.text,
      mode,
      requestId: `${handle.runId}-msg-${msg.seq}`,
    })

    if (!run.stopped && this.runs.get(handle.runId) === run) {
      await this.safeEmit(run, {
        type: 'input_ack',
        runId: handle.runId,
        seq: msg.seq,
        ts: this.nowIso(),
      })
      if (!run.pumpActive && !run.stopped) {
        this.startPump(run)
      }
    }
  }

  async stop(
    handle: ExecutorRunHandle,
    reason: 'completed' | 'rotate' | 'park' | 'abort',
  ): Promise<void> {
    const existingStop = this.stopPromises.get(handle.runId)
    if (existingStop) {
      return existingStop
    }
    if (this.completedTearDowns.has(handle.runId)) {
      return
    }

    const stopPromise = this.performExplicitStop(handle, reason)
    this.stopPromises.set(handle.runId, stopPromise)
    try {
      await stopPromise
    } finally {
      if (this.stopPromises.get(handle.runId) === stopPromise) {
        this.stopPromises.delete(handle.runId)
      }
    }
  }

  /**
   * Abort all in-flight background event pumps (for clean test/host shutdown).
   */
  dispose(): void {
    for (const run of this.runs.values()) {
      run.stopped = true
      run.disposed = true
      run.abortController.abort()
      run.seenToolCallIds.clear()
      run.accumulatedText = ''
      run.accumulatedTextTruncated = false
      if (!run.provider.startsWith('acp:')) {
        try {
          this.onDshSessionPolicy?.(run.sessionId, null)
        } catch {
          // Ignore policy cleanup errors during dispose.
        }
      }
    }
    this.runs.clear()
  }

  private recordCompletedTeardown(runId: string): void {
    if (this.completedTearDowns.has(runId)) return
    if (this.completedTearDowns.size >= MAX_COMPLETED_TEARDOWN_IDS) {
      const oldest = this.completedTearDowns.values().next().value
      if (oldest !== undefined) {
        this.completedTearDowns.delete(oldest)
      }
    }
    this.completedTearDowns.add(runId)
  }

  private async performExplicitStop(
    handle: ExecutorRunHandle,
    reason: 'completed' | 'rotate' | 'park' | 'abort',
  ): Promise<void> {
    const run = this.runs.get(handle.runId)
    const isDsh = run ? !run.provider.startsWith('acp:') : !this.defaultProvider.startsWith('acp:')
    if (run) {
      run.stopped = true
      run.stopReason = reason
      run.abortController.abort()
      this.runs.delete(handle.runId)
      try {
        await run.pumpPromise
      } catch {
        // Pump teardown errors after explicit stop are expected and ignored.
      }
      run.seenToolCallIds.clear()
      run.accumulatedText = ''
      run.accumulatedTextTruncated = false
    }

    if (isDsh || !run) {
      try {
        this.onDshSessionPolicy?.(handle.nativeHandle, null)
      } catch {
        // Best-effort policy cleanup; still proceed to cancel/archive.
      }
    }

    try {
      await this.hostRuntime.cancelSession({ sessionId: handle.nativeHandle })
    } catch (error) {
      if (!isBenignSessionCleanupError(error) && reason !== 'completed') {
        // Best-effort cancel: still proceed to archiveSession so subprocesses/handles close.
      }
    }

    try {
      await this.hostRuntime.archiveSession({
        sessionId: handle.nativeHandle,
        stopActivity: true,
      })
    } catch (error) {
      if (!isBenignSessionCleanupError(error)) {
        throw error
      }
    }

    this.recordCompletedTeardown(handle.runId)
  }

  private async runTerminalTeardown(run: ActiveDriverRun): Promise<void> {
    const existingStop = this.stopPromises.get(run.runId)
    if (existingStop) {
      await existingStop.catch(() => {})
      return
    }
    if (this.completedTearDowns.has(run.runId)) {
      return
    }

    run.stopped = true
    run.abortController.abort()
    this.runs.delete(run.runId)
    run.seenToolCallIds.clear()
    run.accumulatedText = ''
    run.accumulatedTextTruncated = false

    const teardownPromise = (async (): Promise<void> => {
      if (!run.provider.startsWith('acp:')) {
        try {
          this.onDshSessionPolicy?.(run.sessionId, null)
        } catch {
          // Best-effort policy cleanup in background pump.
        }
      }
      try {
        await this.hostRuntime.archiveSession({
          sessionId: run.sessionId,
          stopActivity: true,
        })
      } catch (error) {
        if (!isBenignSessionCleanupError(error)) {
          // Best-effort terminal cleanup in background pump must never reject.
        }
      }
      this.recordCompletedTeardown(run.runId)
    })()

    this.stopPromises.set(run.runId, teardownPromise)
    try {
      await teardownPromise
    } finally {
      if (this.stopPromises.get(run.runId) === teardownPromise) {
        this.stopPromises.delete(run.runId)
      }
    }
  }

  private async finishTerminalRun(
    run: ActiveDriverRun,
    terminalEvent?: ExecutorEvent,
  ): Promise<void> {
    if (run.stopped || this.stopPromises.has(run.runId)) {
      return
    }
    await this.runTerminalTeardown(run)
    if (terminalEvent && !run.disposed) {
      try {
        await run.onEvent(terminalEvent)
      } catch {
        // Never allow sink errors (e.g. closed SQLite DB during shutdown) to surface
        // as UnhandledPromiseRejection from background event pump.
      }
    }
  }

  private startPump(run: ActiveDriverRun): void {
    if (run.stopped || run.pumpActive) return
    run.pumpActive = true
    run.pumpPromise = this.pumpSessionEvents(run)
      .catch(() => {
        // Defense in depth: background event pump must never cause UnhandledPromiseRejection.
      })
      .finally(() => {
        run.pumpActive = false
      })
  }

  private async safeEmit(run: ActiveDriverRun, event: ExecutorEvent): Promise<void> {
    if (run.stopped) return
    await run.onEvent(event)
  }

  private async emitFromPump(run: ActiveDriverRun, event: ExecutorEvent): Promise<void> {
    if (run.stopped || run.disposed) return
    try {
      await run.onEvent(event)
    } catch {
      // Never allow sink errors in the background pump to trigger UnhandledPromiseRejection
      // or abort terminal session teardown.
    }
  }

  private async pumpSessionEvents(run: ActiveDriverRun): Promise<void> {
    let consecutiveErrors = 0

    try {
      while (!run.stopped && !run.abortController.signal.aborted) {
        const startedAt = Date.now()
        let response: HostSessionEventsResponse
        try {
          response = await this.hostRuntime.getSessionEvents(
            {
              sessionId: run.sessionId,
              sinceSeq: run.sinceSeq,
              waitMs: this.pollWaitMs,
              includeMeta: false,
              ...(run.metaVersion !== undefined ? { metaVersion: run.metaVersion } : {}),
            },
            run.abortController.signal,
            { skipSyntheticSubagentConsume: true, skipSyntheticConsume: true },
          )
          consecutiveErrors = 0
        } catch (error) {
          if (run.stopped || run.abortController.signal.aborted || isAbortError(error)) {
            return
          }
          if (isBenignSessionCleanupError(error)) {
            await this.finishTerminalRun(run)
            return
          }
          consecutiveErrors += 1
          if (consecutiveErrors >= this.maxConsecutivePollErrors) {
            const message = error instanceof Error ? error.message : String(error)
            await this.finishTerminalRun(run, {
              type: 'failed',
              runId: run.runId,
              errorCode: 'EVENT_PUMP_ERROR',
              message,
              retryable: true,
              ts: this.nowIso(),
            })
            return
          }
          await abortableDelay(this.pollRetryDelayMs, run.abortController.signal)
          continue
        }

        if (run.stopped || run.abortController.signal.aborted) {
          return
        }

        if (response.metaVersion !== undefined) {
          run.metaVersion = response.metaVersion
        }

        const prevSeq = run.sinceSeq
        let maxSeenSeq = prevSeq
        if (typeof response.lastSeq === 'number' && Number.isFinite(response.lastSeq)) {
          maxSeenSeq = Math.max(maxSeenSeq, response.lastSeq)
        }

        for (const event of response.events) {
          if (run.stopped || run.abortController.signal.aborted) {
            return
          }
          if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
            if (event.seq <= prevSeq) continue
            maxSeenSeq = Math.max(maxSeenSeq, event.seq)
          }
          let result: TranslatedPumpEventResult
          try {
            result = await this.translateAndEmitEvent(run, event)
          } catch {
            result = { terminal: false }
          }
          if (result.terminal) {
            run.sinceSeq = maxSeenSeq
            await this.finishTerminalRun(run, result.terminalEvent)
            return
          }
        }

        run.sinceSeq = maxSeenSeq

        if (response.state === 'archived' && !response.hasMore) {
          await this.finishTerminalRun(run)
          return
        }

        if (
          response.events.length === 0 &&
          !response.hasMore &&
          !run.stopped &&
          !run.abortController.signal.aborted
        ) {
          const elapsedMs = Date.now() - startedAt
          if (elapsedMs < 50) {
            await abortableDelay(this.emptyPollBackoffMs, run.abortController.signal)
          }
        }
      }
    } catch {
      if (!run.stopped && !run.abortController.signal.aborted) {
        await this.finishTerminalRun(run)
      }
    }
  }

  private async translateAndEmitEvent(
    run: ActiveDriverRun,
    event: MetisSessionEvent,
  ): Promise<TranslatedPumpEventResult> {
    const ts = this.nowIso()

    switch (event.kind) {
      case 'assistant_delta': {
        if (event.text.length > 0) {
          const next = appendBoundedUtf8Text(
            run.accumulatedText,
            event.text,
            this.maxAccumulatedTextBytes,
          )
          run.accumulatedText = next.text
          if (next.truncated) {
            run.accumulatedTextTruncated = true
          }
          await this.emitFromPump(run, {
            type: 'output',
            runId: run.runId,
            text: event.text,
            ts,
          })
        }
        return { terminal: false }
      }

      case 'assistant_message': {
        if (event.text.length > 0 && run.accumulatedText !== event.text) {
          const alreadyCoveredByDeltas =
            run.accumulatedText.length > 0 &&
            (run.accumulatedText.endsWith(event.text) ||
              (run.accumulatedTextTruncated && event.text.endsWith(run.accumulatedText)))
          if (!alreadyCoveredByDeltas) {
            const next = clampUtf8Tail(event.text, this.maxAccumulatedTextBytes)
            run.accumulatedText = next.text
            run.accumulatedTextTruncated = next.truncated
            await this.emitFromPump(run, {
              type: 'output',
              runId: run.runId,
              text: event.text,
              ts,
            })
          }
        }
        return { terminal: false }
      }

      case 'tool_call': {
        if (event.status === 'done' || event.status === 'error') {
          if (!run.seenToolCallIds.has(event.callId)) {
            if (run.seenToolCallIds.size >= this.maxSeenToolCallIds) {
              const oldest = run.seenToolCallIds.values().next().value
              if (oldest !== undefined) {
                run.seenToolCallIds.delete(oldest)
              }
            }
            run.seenToolCallIds.add(event.callId)
            await this.emitFromPump(run, {
              type: 'tool_call',
              runId: run.runId,
              name: event.mcpTool ?? event.name,
              ok: event.status === 'done',
              durationMs:
                typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
                  ? Math.max(0, event.durationMs)
                  : 0,
              ts,
            })
          }
        }
        return { terminal: false }
      }

      case 'usage': {
        const tokensUsed = event.contextUsedTokens ?? event.totalTokens
        const tokensLimit = event.contextWindowTokens
        if (
          typeof tokensUsed === 'number' &&
          Number.isFinite(tokensUsed) &&
          typeof tokensLimit === 'number' &&
          Number.isFinite(tokensLimit) &&
          tokensLimit > 0
        ) {
          const ratio = Math.min(1, Math.max(0, tokensUsed / tokensLimit))
          await this.emitFromPump(run, {
            type: 'watermark',
            runId: run.runId,
            ratio,
            tokensUsed,
            tokensLimit,
            ts,
          })
          if (!run.watermarkHandoffSent && ratio >= run.maxContextWatermark) {
            run.watermarkHandoffSent = true
            await this.emitFromPump(run, {
              type: 'handoff_requested',
              runId: run.runId,
              reason: 'watermark',
              draftSummary: run.accumulatedText.slice(0, 500),
              ts,
            })
          }
        }
        return { terminal: false }
      }

      case 'permission_request': {
        await this.emitFromPump(run, {
          type: 'handoff_requested',
          runId: run.runId,
          reason: 'blocked',
          draftSummary: `Blocked awaiting permission for ${event.toolName ?? event.title ?? event.requestId}`,
          ts,
        })
        return { terminal: false }
      }

      case 'question_request': {
        await this.emitFromPump(run, {
          type: 'handoff_requested',
          runId: run.runId,
          reason: 'blocked',
          draftSummary: `Blocked awaiting response: ${event.title ?? event.message ?? event.prompt ?? event.requestId}`,
          ts,
        })
        return { terminal: false }
      }

      case 'turn_complete': {
        const summary = run.accumulatedText
        run.accumulatedText = ''
        run.accumulatedTextTruncated = false
        if (event.error || event.stopReason === 'error') {
          return {
            terminal: true,
            terminalEvent: {
              type: 'failed',
              runId: run.runId,
              errorCode:
                event.stopReason && event.stopReason !== 'error'
                  ? event.stopReason
                  : 'TURN_ERROR',
              message: event.error ?? 'Turn failed',
              retryable: true,
              ts,
            },
          }
        }
        if (event.stopReason === 'cancelled') {
          return {
            terminal: true,
            ...(run.stopped
              ? {}
              : {
                  terminalEvent: {
                    type: 'failed',
                    runId: run.runId,
                    errorCode: 'CANCELLED',
                    message: 'Session turn was cancelled',
                    retryable: false,
                    ts,
                  } as ExecutorEvent,
                }),
          }
        }
        return {
          terminal: true,
          terminalEvent: {
            type: 'completed',
            runId: run.runId,
            summary,
            ts,
          },
        }
      }

      default: {
        // Defensive handling for any untyped runtime `'error'` event emitted by a driver or mock.
        const raw = event as {
          readonly kind?: string
          readonly error?: string
          readonly message?: string
          readonly code?: string
        }
        if (raw.kind === 'error') {
          return {
            terminal: true,
            terminalEvent: {
              type: 'failed',
              runId: run.runId,
              errorCode:
                typeof raw.code === 'string' && raw.code.length > 0 ? raw.code : 'RUNTIME_ERROR',
              message:
                typeof raw.error === 'string' && raw.error.length > 0
                  ? raw.error
                  : typeof raw.message === 'string' && raw.message.length > 0
                    ? raw.message
                    : 'Runtime error',
              retryable: true,
              ts,
            },
          }
        }
        return { terminal: false }
      }
    }
  }
}

export function createMetisHostExecutorDriver(
  options: MetisHostExecutorDriverOptions,
): MetisHostExecutorDriver {
  return new MetisHostExecutorDriver(options)
}
