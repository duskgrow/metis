import { isTransientRemoteStreamError } from '@metis/dsh-adapter'
import type { MetisNodeHandle, MetisRemoteStream } from '@metis/dsh-adapter'
import type { IpcResult, StreamEvent, SubagentSessionRef } from './ipc-contract.js'

export const DEFAULT_FOLLOW_MAX_MESSAGES = 2000
export const DEFAULT_FIRST_STREAM_FRAME_TIMEOUT_MS = 15_000
export const DEFAULT_RESTORE_FOLLOW_RETRY_DELAYS_MS: readonly number[] = [
  500, 1_500, 3_000, 5_000, 8_000, 12_000, 15_000, 15_000,
]
export const MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION = 12

export interface ReadFirstStreamFrameOptions {
  readonly timeoutMs?: number
}

export interface NodeStreamManagerOptions {
  readonly maxRestoreRetries?: number
  readonly restoreRetryDelaysMs?: readonly number[]
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
  readonly cancel?: (handle: unknown) => void
  readonly random?: () => number
}

function defaultSchedule(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delayMs)
  timer.unref?.()
  return timer
}

function defaultCancel(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export type SessionAddressPayload =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'subagent'
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly mode: 'one-shot' | 'continuable' | 'unknown'
    }

export function normalizeSubagentRef(raw: unknown): SubagentSessionRef | undefined {
  if (!isRecord(raw)) return undefined
  const parentSessionId =
    typeof raw.parentSessionId === 'string' ? raw.parentSessionId.trim() : ''
  if (!parentSessionId) return undefined
  const mode =
    raw.mode === 'one-shot' || raw.mode === 'continuable' || raw.mode === 'unknown'
      ? raw.mode
      : undefined
  return mode !== undefined ? { parentSessionId, mode } : { parentSessionId }
}

export function buildSessionAddress(
  sessionId: string,
  subagent?: SubagentSessionRef,
): SessionAddressPayload {
  const parentSessionId = subagent?.parentSessionId?.trim()
  if (parentSessionId) {
    const mode =
      subagent?.mode === 'one-shot' ||
      subagent?.mode === 'continuable' ||
      subagent?.mode === 'unknown'
        ? subagent.mode
        : 'unknown'
    return {
      kind: 'subagent',
      parentSessionId,
      childSessionId: sessionId,
      mode,
    }
  }
  return { kind: 'session', sessionId }
}

function extractStreamErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' && error.code.trim().length > 0
    ? error.code.trim()
    : undefined
}

function extractStreamErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.trim() || error.name || 'Session follow stream failed'
  if (typeof error === 'string') return error.trim() || 'Session follow stream failed'
  if (isRecord(error) && typeof error.message === 'string') {
    return error.message.trim() || 'Session follow stream failed'
  }
  return String(error)
}

/**
 * Recognize DSH `subagent/unauthorized` ("subagent does not belong to the supplied parent"),
 * which happens when a plain DSH session (such as a Metis-delegated child whose `subagentSource`
 * has not yet been hydrated) is addressed via `{ kind: 'subagent' }`.
 */
export function isDshSubagentParentMismatchError(error: unknown): boolean {
  const code = extractStreamErrorCode(error)
  if (code === 'subagent/unauthorized') return true
  const message = extractStreamErrorMessage(error).toLowerCase()
  return message.includes('subagent does not belong to the supplied parent')
}

/**
 * Recognize DSH's rejection when a genuine DSH-native subagent is addressed as a plain
 * `{ kind: 'session' }` instead of `{ kind: 'subagent' }`.
 */
export function isDshSubagentRequiresParentAddressError(error: unknown): boolean {
  const message = extractStreamErrorMessage(error).toLowerCase()
  return (
    message.includes('subagent sessions require their durable parent address')
    || message.includes('use subagent delivery for this child session')
  )
}

export async function readFirstStreamFrame<T = unknown>(
  stream: MetisRemoteStream<T, unknown>,
  options: ReadFirstStreamFrameOptions = {},
): Promise<T | undefined> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FIRST_STREAM_FRAME_TIMEOUT_MS
  const iterator = stream[Symbol.asyncIterator]()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    const first = await new Promise<IteratorResult<T>>((resolve, reject) => {
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true
          try { stream.dispose() } catch { /* ignore */ }
          const err = new Error(`Stream timed out waiting for first frame after ${String(timeoutMs)}ms`)
          err.name = 'TimeoutError'
          ;(err as { code?: string }).code = 'TIMEOUT'
          reject(err)
        }, timeoutMs)
        timer.unref?.()
      }
      iterator.next().then(resolve, reject)
    })
    return first.done ? undefined : first.value
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (timedOut) {
      // Avoid hanging `finally` if a wedged iterator's `return()` never resolves.
      try { void Promise.resolve(iterator.return?.()).catch(() => undefined) } catch { /* ignore */ }
    } else {
      try { await iterator.return?.() } catch { /* ignore */ }
    }
    try { stream.dispose() } catch { /* ignore */ }
  }
}

function extractChunkPayload(chunk: unknown): {
  kind: 'text' | 'reasoning' | 'tool-call' | 'usage' | 'other'
  text?: string
  tool?: Record<string, unknown>
  usage?: Record<string, unknown>
} {
  if (typeof chunk === 'string') return { kind: 'text', text: chunk }
  if (!isRecord(chunk)) return { kind: 'other' }
  const ctype = typeof chunk.type === 'string' ? chunk.type : ''
  if (ctype === 'reasoning-delta' || ctype === 'thinking-delta') {
    const t = typeof chunk.text === 'string' ? chunk.text : typeof chunk.delta === 'string' ? chunk.delta : ''
    return { kind: 'reasoning', text: t }
  }
  if (ctype === 'text-delta') {
    const t = typeof chunk.text === 'string' ? chunk.text : typeof chunk.delta === 'string' ? chunk.delta : ''
    return { kind: 'text', text: t }
  }
  if (ctype === 'tool-call-delta' || ctype === 'tool-call' || ctype === 'tool_use') {
    return { kind: 'tool-call', tool: chunk }
  }
  if (ctype === 'block-end' && isRecord(chunk.block)) {
    const bt = typeof chunk.block.type === 'string' ? chunk.block.type : ''
    if (bt === 'tool-call' || bt === 'tool_use') return { kind: 'tool-call', tool: chunk.block }
    return { kind: 'other' }
  }
  if (ctype === 'usage' && isRecord(chunk.usage)) {
    return { kind: 'usage', usage: chunk.usage }
  }
  if (ctype === 'block-start' || ctype === 'finish') return { kind: 'other' }
  if (typeof chunk.delta === 'string') return { kind: 'text', text: chunk.delta }
  if (typeof chunk.text === 'string') return { kind: 'text', text: chunk.text }
  if (typeof chunk.content === 'string') return { kind: 'text', text: chunk.content }
  if (isRecord(chunk.delta) && typeof chunk.delta.text === 'string') return { kind: 'text', text: chunk.delta.text }
  return { kind: 'other' }
}

interface AttachedTerminal {
  readonly sessionId: string
  readonly stream: MetisRemoteStream<unknown, unknown>
  seq: number
}

interface TerminalSpec {
  readonly sessionId: string
  readonly cols?: number
  readonly rows?: number
}

interface FollowedSessionState {
  readonly sessionId: string
  readonly subagent?: SubagentSessionRef
  readonly address: SessionAddressPayload
  readonly fallbackFromSubagentError?: {
    readonly message: string
    readonly code?: string
  }
}

interface ActiveJobFollow {
  readonly sessionId: string
  readonly jobId: string
  readonly callId: string
  readonly stream: MetisRemoteStream<unknown, unknown>
}

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeJobOutputChannel(value: unknown): 'stdout' | 'stderr' | 'log' {
  if (value === 'stderr' || value === 'log' || value === 'stdout') return value
  return 'stdout'
}

export class NodeStreamManager {
  private readonly nodeId: string
  private readonly emit: (event: StreamEvent) => void
  private readonly now: () => number
  private readonly maxRestoreRetries: number
  private readonly restoreRetryDelaysMs: readonly number[]
  private readonly schedule: (callback: () => void, delayMs: number) => unknown
  private readonly cancel: (handle: unknown) => void
  private readonly random: () => number
  private readonly sessionFollows = new Map<string, MetisRemoteStream<unknown, unknown>>()
  private readonly projectionFollows = new Map<string, MetisRemoteStream<unknown, unknown>>()
  private readonly jobFollows = new Map<string, ActiveJobFollow>()
  private readonly terminals = new Map<string, AttachedTerminal>()
  private readonly retainedTerminals = new Map<string, MetisRemoteStream<unknown, unknown>>()
  private readonly terminalSpecs = new Map<string, TerminalSpec>()
  private readonly retainedTerminalSpecs = new Map<string, TerminalSpec>()
  private followedSession: FollowedSessionState | undefined
  private followGeneration = 0
  private restoreRetryTimer: unknown
  private restoreRetryAttempt = 0
  private disposed = false

  constructor(
    nodeId: string,
    emit: (event: StreamEvent) => void,
    now: () => number,
    options: NodeStreamManagerOptions = {},
  ) {
    this.nodeId = nodeId
    this.emit = emit
    this.now = now
    this.maxRestoreRetries = Math.max(0, options.maxRestoreRetries ?? DEFAULT_RESTORE_FOLLOW_RETRY_DELAYS_MS.length)
    this.restoreRetryDelaysMs = options.restoreRetryDelaysMs ?? DEFAULT_RESTORE_FOLLOW_RETRY_DELAYS_MS
    this.schedule = options.schedule ?? defaultSchedule
    this.cancel = options.cancel ?? defaultCancel
    this.random = options.random ?? Math.random
  }

  private clearRestoreRetry(): void {
    if (this.restoreRetryTimer !== undefined) {
      this.cancel(this.restoreRetryTimer)
      this.restoreRetryTimer = undefined
    }
  }

  private scheduleSessionFollowRestoreRetry(
    handle: MetisNodeHandle,
    target: FollowedSessionState,
    expectedGeneration: number,
  ): void {
    if (
      this.disposed
      || this.restoreRetryTimer !== undefined
      || this.followGeneration !== expectedGeneration
      || this.followedSession !== target
      || this.restoreRetryAttempt >= this.maxRestoreRetries
    ) {
      return
    }
    const baseDelay =
      this.restoreRetryDelaysMs[
        Math.min(this.restoreRetryAttempt, Math.max(0, this.restoreRetryDelaysMs.length - 1))
      ] ?? 1_500
    const jitter = 0.8 + 0.4 * Math.min(1, Math.max(0, this.random()))
    const delayMs = Math.max(0, Math.round(baseDelay * jitter))
    this.restoreRetryAttempt += 1
    this.restoreRetryTimer = this.schedule(() => {
      this.restoreRetryTimer = undefined
      if (
        this.disposed
        || this.followGeneration !== expectedGeneration
        || this.followedSession !== target
      ) {
        return
      }
      if (handle.getState() === 'disconnected') return
      this.disposeMapEntry(this.sessionFollows)
      this.disposeMapEntry(this.projectionFollows)
      this.disposeJobFollows()
      try {
        this.openSessionFollowStreams(handle, target, expectedGeneration)
      } catch {
        this.scheduleSessionFollowRestoreRetry(handle, target, expectedGeneration)
      }
    }, delayMs)
  }

  followSession(
    handle: MetisNodeHandle,
    sessionId: string,
    subagent?: SubagentSessionRef,
  ): IpcResult<{ readonly following: true; readonly sessionId: string }> {
    this.unfollowSession()
    const normalizedSubagent = normalizeSubagentRef(subagent)
    const address = buildSessionAddress(sessionId, normalizedSubagent)
    const nextState: FollowedSessionState = {
      sessionId,
      ...(normalizedSubagent ? { subagent: normalizedSubagent } : {}),
      address,
    }
    this.followGeneration += 1
    const generation = this.followGeneration
    this.followedSession = nextState
    this.restoreRetryAttempt = 0
    try {
      this.openSessionFollowStreams(handle, nextState, generation)
    } catch (error) {
      this.followedSession = undefined
      throw error
    }
    return { ok: true, data: { following: true, sessionId } }
  }

  private openSessionFollowStreamOnly(
    handle: MetisNodeHandle,
    target: FollowedSessionState,
    generation: number,
  ): void {
    const { sessionId, address } = target
    // Passive follow avoids eagerly acquiring DSH's cross-process session.lock on cold
    // sessions just for viewing; write/interactive RPCs (prompt, selectModel, rename,
    // updateQueue, terminal, userQuestions) activate the session on demand via resolveAgent().
    const stream = handle.openStream('session', 'follow', [
      {
        address,
        activate: false,
        assistantStream: true,
        maxMessages: DEFAULT_FOLLOW_MAX_MESSAGES,
      },
    ])
    this.sessionFollows.set(sessionId, stream)
    void this.pumpSessionFollow(handle, target, generation, stream)
  }

  private openSessionFollowStreams(
    handle: MetisNodeHandle,
    target: FollowedSessionState,
    generation: number,
  ): void {
    const { sessionId } = target
    this.openSessionFollowStreamOnly(handle, target, generation)
    try {
      const projStream = handle.openStream('session', 'observeProjections', [{ sessionId }])
      this.projectionFollows.set(sessionId, projStream)
      void this.pumpProjectionFollow(sessionId, projStream)
    } catch { /* observeProjections unavailable */ }
  }

  private disposeMapEntry(map: Map<string, MetisRemoteStream<unknown, unknown>>, key?: string): void {
    if (key !== undefined) {
      const s = map.get(key)
      if (s) { map.delete(key); try { s.dispose() } catch { /* ignore */ } }
      return
    }
    const active = [...map.values()]
    map.clear()
    for (const s of active) { try { s.dispose() } catch { /* ignore */ } }
  }

  private disposeJobFollow(sessionId: string, jobId: string): void {
    const key = `${sessionId}\0${jobId}`
    const entry = this.jobFollows.get(key)
    if (!entry) return
    this.jobFollows.delete(key)
    try { entry.stream.dispose() } catch { /* ignore */ }
  }

  private disposeJobFollows(sessionId?: string): void {
    if (sessionId === undefined) {
      const active = [...this.jobFollows.values()]
      this.jobFollows.clear()
      for (const entry of active) {
        try { entry.stream.dispose() } catch { /* ignore */ }
      }
      return
    }
    for (const [key, entry] of [...this.jobFollows.entries()]) {
      if (entry.sessionId !== sessionId) continue
      this.jobFollows.delete(key)
      try { entry.stream.dispose() } catch { /* ignore */ }
    }
  }

  unfollowSession(sessionId?: string): IpcResult<{ readonly unfollowed: true }> {
    if (sessionId === undefined) {
      this.followGeneration += 1
      this.clearRestoreRetry()
      this.restoreRetryAttempt = 0
      this.followedSession = undefined
      this.disposeMapEntry(this.sessionFollows)
      this.disposeMapEntry(this.projectionFollows)
      this.disposeJobFollows()
      return { ok: true, data: { unfollowed: true } }
    }
    if (this.followedSession?.sessionId === sessionId) {
      this.followGeneration += 1
      this.clearRestoreRetry()
      this.restoreRetryAttempt = 0
      this.followedSession = undefined
    }
    this.disposeMapEntry(this.sessionFollows, sessionId)
    this.disposeMapEntry(this.projectionFollows, sessionId)
    this.disposeJobFollows(sessionId)
    return { ok: true, data: { unfollowed: true } }
  }

  /** Re-open session follows, terminals, and retentions after a connection generation is restored. */
  handleConnectionRestored(handle: MetisNodeHandle): void {
    if (this.disposed) return
    this.clearRestoreRetry()
    this.restoreRetryAttempt = 0
    this.disposeMapEntry(this.sessionFollows)
    this.disposeMapEntry(this.projectionFollows)
    this.disposeJobFollows()
    if (this.followedSession !== undefined) {
      const target = this.followedSession
      const generation = this.followGeneration
      try {
        this.openSessionFollowStreams(handle, target, generation)
      } catch {
        this.scheduleSessionFollowRestoreRetry(handle, target, generation)
      }
    }
    for (const [terminalId, entry] of [...this.terminals]) {
      this.terminals.delete(terminalId)
      try { entry.stream.dispose() } catch { /* ignore */ }
    }
    for (const [terminalId, spec] of this.terminalSpecs) {
      try {
        this.openTerminalAttach(handle, terminalId, spec)
      } catch { /* retried on the next reconnect */ }
    }
    this.disposeMapEntry(this.retainedTerminals)
    for (const [terminalId, spec] of this.retainedTerminalSpecs) {
      try {
        this.openRetainedStream(handle, terminalId, spec.sessionId)
      } catch { /* retried on the next reconnect */ }
    }
  }

  private async pumpProjectionFollow(sessionId: string, stream: MetisRemoteStream<unknown, unknown>): Promise<void> {
    try {
      for await (const frame of stream) {
        if (this.disposed || this.projectionFollows.get(sessionId) !== stream) break
        if (isRecord(frame) && frame.type === 'projection') {
          this.emit({ nodeId: this.nodeId, sessionId, timestamp: this.now(), type: 'session.projections', payload: frame })
        }
      }
    } catch { /* closed or disposed */ } finally {
      if (this.projectionFollows.get(sessionId) === stream) this.projectionFollows.delete(sessionId)
    }
  }

  private async pumpSessionFollow(
    handle: MetisNodeHandle,
    target: FollowedSessionState,
    generation: number,
    stream: MetisRemoteStream<unknown, unknown>,
  ): Promise<void> {
    const { sessionId } = target
    let endedNormally = false
    try {
      for await (const frame of stream) {
        if (this.disposed || this.sessionFollows.get(sessionId) !== stream) break
        this.restoreRetryAttempt = 0
        this.forwardSessionFrame(handle, sessionId, generation, frame)
      }
      endedNormally = true
    } catch (error) {
      if (this.disposed || this.sessionFollows.get(sessionId) !== stream) return
      if (isTransientRemoteStreamError(error)) {
        // If the handle is still connected when a restored follow stream fails
        // transiently, schedule a bounded jittered retry so the session is never
        // left permanently unfollowed.
        if (handle.getState() === 'connected') {
          this.scheduleSessionFollowRestoreRetry(handle, target, generation)
        }
        return
      }
      const message = extractStreamErrorMessage(error)
      const code = extractStreamErrorCode(error)
      if (
        target.address.kind === 'subagent'
        && !target.fallbackFromSubagentError
        && isDshSubagentParentMismatchError(error)
        && this.followGeneration === generation
        && this.followedSession === target
      ) {
        // Defense-in-depth fallback: Metis-delegated DSH child sessions have ordinary DSH
        // headers (no `origin: 'subagent'`). Retry once as a plain `{ kind: 'session' }`;
        // genuine DSH-native subagents belonging to another parent are still rejected by DSH
        // with `subagent Sessions require their durable parent address`.
        const fallbackTarget: FollowedSessionState = {
          sessionId,
          address: { kind: 'session', sessionId },
          fallbackFromSubagentError: {
            message,
            ...(code ? { code } : {}),
          },
        }
        this.followedSession = fallbackTarget
        this.sessionFollows.delete(sessionId)
        try { stream.dispose() } catch { /* ignore */ }
        try {
          this.openSessionFollowStreamOnly(handle, fallbackTarget, generation)
          return
        } catch (openErr) {
          if (isTransientRemoteStreamError(openErr) || handle.getState() !== 'connected') {
            if (handle.getState() === 'connected') {
              this.scheduleSessionFollowRestoreRetry(handle, fallbackTarget, generation)
            }
            return
          }
          this.followedSession = target
        }
      }
      const effectiveError =
        target.fallbackFromSubagentError && isDshSubagentRequiresParentAddressError(error)
          ? target.fallbackFromSubagentError
          : { message, ...(code ? { code } : {}) }
      this.emit({
        type: 'session.error',
        nodeId: this.nodeId,
        sessionId,
        timestamp: this.now(),
        payload: {
          message: effectiveError.message,
          ...(effectiveError.code ? { code: effectiveError.code } : {}),
          source: 'session.follow',
        },
      })
    } finally {
      const stillCurrentStream = this.sessionFollows.get(sessionId) === stream
      if (stillCurrentStream) {
        this.sessionFollows.delete(sessionId)
        this.disposeJobFollows(sessionId)
      }
      if (
        endedNormally
        && stillCurrentStream
        && !this.disposed
        && this.followGeneration === generation
        && this.followedSession === target
        && handle.getState() === 'connected'
      ) {
        this.scheduleSessionFollowRestoreRetry(handle, target, generation)
      }
    }
  }

  private maybeHandleJobLifecycleEvent(
    handle: MetisNodeHandle,
    sessionId: string,
    generation: number,
    frame: Record<string, unknown>,
  ): void {
    const ev = isRecord(frame.event)
      ? frame.event
      : isRecord(frame.payload)
        ? frame.payload
        : frame
    const evType = typeof ev.type === 'string' ? ev.type : ''
    if (evType !== 'job/registered' && evType !== 'job/settled') return
    const data = isRecord(ev.data) ? ev.data : ev
    const jobId = nonEmptyStr(data.jobId) ?? nonEmptyStr(data.id)
    if (!jobId) return

    if (evType === 'job/settled') {
      this.disposeJobFollow(sessionId, jobId)
      return
    }

    const toolCall = isRecord(data.toolCall) ? data.toolCall : undefined
    const callId =
      (toolCall ? (nonEmptyStr(toolCall.callId) ?? nonEmptyStr(toolCall.rootCallId)) : undefined)
      ?? nonEmptyStr(data.callId)
      ?? nonEmptyStr(data.toolCallId)
    if (!callId) return

    this.startJobFollow(handle, sessionId, generation, jobId, callId)
  }

  private startJobFollow(
    handle: MetisNodeHandle,
    sessionId: string,
    generation: number,
    jobId: string,
    callId: string,
  ): void {
    if (this.disposed || this.followGeneration !== generation) return
    const key = `${sessionId}\0${jobId}`
    if (this.jobFollows.has(key)) return

    let activeForSession = 0
    for (const entry of this.jobFollows.values()) {
      if (entry.sessionId === sessionId) activeForSession += 1
    }
    if (activeForSession >= MAX_ACTIVE_JOB_FOLLOWS_PER_SESSION) return

    let stream: MetisRemoteStream<unknown, unknown>
    try {
      stream = handle.openStream('job', 'follow', [{ sessionId, jobId, from: 0 }])
    } catch {
      // Older DSH servers without `job.follow` simply skip live terminal output.
      return
    }

    if (this.disposed || this.followGeneration !== generation || this.jobFollows.has(key)) {
      try { stream.dispose() } catch { /* ignore */ }
      return
    }

    const entry: ActiveJobFollow = { sessionId, jobId, callId, stream }
    this.jobFollows.set(key, entry)
    void this.pumpJobFollow(key, generation, entry)
  }

  private emitJobOutputChunk(
    sessionId: string,
    callId: string,
    jobId: string,
    channel: 'stdout' | 'stderr' | 'log',
    text: string,
  ): void {
    if (!text) return
    this.emit({
      nodeId: this.nodeId,
      sessionId,
      timestamp: this.now(),
      type: 'conversation.delta',
      payload: {
        deltaKind: 'tool-output',
        callId,
        jobId,
        channel,
        text,
      },
    })
  }

  private async pumpJobFollow(
    key: string,
    generation: number,
    entry: ActiveJobFollow,
  ): Promise<void> {
    const { sessionId, jobId, callId, stream } = entry
    try {
      for await (const frame of stream) {
        if (
          this.disposed
          || this.followGeneration !== generation
          || this.jobFollows.get(key) !== entry
        ) {
          break
        }
        if (!isRecord(frame)) continue
        const frameType = typeof frame.type === 'string' ? frame.type : ''
        if (frameType === 'output') {
          if (Array.isArray(frame.chunks)) {
            let pendingChannel: 'stdout' | 'stderr' | 'log' | undefined
            let pendingText = ''
            for (const chunk of frame.chunks) {
              if (!isRecord(chunk)) continue
              const chunkText =
                typeof chunk.text === 'string'
                  ? chunk.text
                  : typeof chunk.data === 'string'
                    ? chunk.data
                    : ''
              if (!chunkText) continue
              const channel = normalizeJobOutputChannel(chunk.channel)
              if (pendingChannel === undefined) {
                pendingChannel = channel
                pendingText = chunkText
              } else if (pendingChannel === channel) {
                pendingText += chunkText
              } else {
                this.emitJobOutputChunk(sessionId, callId, jobId, pendingChannel, pendingText)
                pendingChannel = channel
                pendingText = chunkText
              }
            }
            if (pendingChannel !== undefined && pendingText) {
              this.emitJobOutputChunk(sessionId, callId, jobId, pendingChannel, pendingText)
            }
          } else {
            const flatText =
              typeof frame.text === 'string'
                ? frame.text
                : typeof frame.data === 'string'
                  ? frame.data
                  : ''
            if (flatText) {
              this.emitJobOutputChunk(
                sessionId,
                callId,
                jobId,
                normalizeJobOutputChannel(frame.channel),
                flatText,
              )
            }
          }
        } else if (frameType === 'status' && isRecord(frame.job)) {
          const st = typeof frame.job.status === 'string' ? frame.job.status : ''
          if (st === 'completed' || st === 'killed' || st === 'failed') {
            break
          }
        } else if (
          frameType === 'end'
          || frameType === 'completed'
          || frameType === 'settled'
          || frameType === 'done'
          || frameType === 'closed'
        ) {
          break
        }
      }
    } catch {
      /* job follow closed, unsupported, or disposed */
    } finally {
      if (this.jobFollows.get(key) === entry) {
        this.jobFollows.delete(key)
      }
      try { stream.dispose() } catch { /* ignore */ }
    }
  }

  private forwardSessionFrame(
    handle: MetisNodeHandle,
    sessionId: string,
    generation: number,
    frame: unknown,
  ): void {
    if (!isRecord(frame)) return
    const base = { nodeId: this.nodeId, sessionId, timestamp: this.now() }
    if (frame.type === 'snapshot') {
      this.emit({ ...base, type: 'session.snapshot', payload: frame })
    } else if (frame.type === 'event') {
      this.emit({ ...base, type: 'session.event', payload: frame })
      this.maybeHandleJobLifecycleEvent(handle, sessionId, generation, frame)
    } else if (frame.type === 'assistant-stream' && isRecord(frame.frame)) {
      const sub = frame.frame
      if (sub.type === 'chunk') {
        const parsed = extractChunkPayload(sub.chunk)
        if (parsed.kind === 'text' && parsed.text) {
          this.emit({ ...base, type: 'conversation.delta', payload: { ...sub, deltaKind: 'text', delta: parsed.text, text: parsed.text } })
        } else if (parsed.kind === 'reasoning' && parsed.text) {
          this.emit({ ...base, type: 'conversation.delta', payload: { ...sub, deltaKind: 'reasoning', reasoningDelta: parsed.text } })
        } else if (parsed.kind === 'tool-call' && parsed.tool) {
          this.emit({ ...base, type: 'conversation.delta', payload: { ...sub, deltaKind: 'tool-call', tool: parsed.tool } })
        } else if (parsed.kind === 'usage' && parsed.usage) {
          this.emit({ ...base, type: 'conversation.delta', payload: { ...sub, deltaKind: 'usage', usage: parsed.usage } })
        }
      } else if (sub.type === 'end') {
        this.emit({ ...base, type: 'assistant.stepEnd', payload: sub })
      }
    }
  }

  private openTerminalAttach(handle: MetisNodeHandle, terminalId: string, spec: TerminalSpec): void {
    const existing = this.terminals.get(terminalId)
    if (existing) { this.terminals.delete(terminalId); try { existing.stream.dispose() } catch { /* ignore */ } }
    const stream = handle.openStream('terminal', 'attach', [spec.sessionId, terminalId])
    const entry: AttachedTerminal = { sessionId: spec.sessionId, stream, seq: 0 }
    this.terminals.set(terminalId, entry)
    if (spec.cols !== undefined && spec.rows !== undefined) {
      entry.seq += 1
      stream.send({ type: 'resize', sequence: entry.seq, cols: spec.cols, rows: spec.rows })
    }
    void this.pumpTerminalAttach(spec.sessionId, terminalId, stream)
  }

  private attachTerminalStream(handle: MetisNodeHandle, sessionId: string, terminalId: string, cols?: number, rows?: number): void {
    const previous = this.terminalSpecs.get(terminalId)
    const nextCols = cols ?? previous?.cols
    const nextRows = rows ?? previous?.rows
    const spec: TerminalSpec = {
      sessionId,
      ...(nextCols !== undefined ? { cols: nextCols } : {}),
      ...(nextRows !== undefined ? { rows: nextRows } : {}),
    }
    this.terminalSpecs.set(terminalId, spec)
    this.openTerminalAttach(handle, terminalId, spec)
  }

  getTerminalSessionId(terminalId: string): string | undefined {
    return (
      this.terminals.get(terminalId)?.sessionId
      ?? this.terminalSpecs.get(terminalId)?.sessionId
      ?? this.retainedTerminalSpecs.get(terminalId)?.sessionId
    )
  }

  async openTerminal(handle: MetisNodeHandle, sessionId: string, id: string, cols: number, rows: number, shellPath?: string, title?: string): Promise<IpcResult<unknown>> {
    const created = await handle.invoke('terminal', 'create', [sessionId, { id, cols, rows, ...(shellPath ? { shellPath } : {}) }])
    const terminalId = isRecord(created) && typeof created.id === 'string' ? created.id : id
    if (title) {
      try { await handle.invoke('terminal', 'rename', [sessionId, terminalId, title]) } catch { /* ignore */ }
    }
    this.attachTerminalStream(handle, sessionId, terminalId)
    return {
      ok: true,
      data: isRecord(created)
        ? { ...created, terminalId, sessionId, ...(title ? { title } : {}) }
        : { id: terminalId, terminalId, sessionId, ...(title ? { title } : {}) },
    }
  }

  attachTerminal(handle: MetisNodeHandle, sessionId: string, terminalId: string, cols?: number, rows?: number): IpcResult<{ readonly id: string; readonly terminalId: string; readonly attached: true }> {
    this.attachTerminalStream(handle, sessionId, terminalId, cols, rows)
    return { ok: true, data: { id: terminalId, terminalId, attached: true } }
  }

  private openRetainedStream(handle: MetisNodeHandle, terminalId: string, sessionId: string): void {
    const existing = this.retainedTerminals.get(terminalId)
    if (existing) { this.retainedTerminals.delete(terminalId); try { existing.dispose() } catch { /* ignore */ } }
    const stream = handle.openStream('terminal', 'retain', [sessionId, terminalId])
    this.retainedTerminals.set(terminalId, stream)
    void this.pumpTerminalRetain(terminalId, stream)
  }

  retainTerminal(handle: MetisNodeHandle, sessionId: string, terminalId: string, retained: boolean): IpcResult<{ readonly terminalId: string; readonly retained: boolean }> {
    if (!retained) {
      this.retainedTerminalSpecs.delete(terminalId)
      this.disposeMapEntry(this.retainedTerminals, terminalId)
      return { ok: true, data: { terminalId, retained: false } }
    }
    this.retainedTerminalSpecs.set(terminalId, { sessionId })
    if (!this.retainedTerminals.has(terminalId)) {
      this.openRetainedStream(handle, terminalId, sessionId)
    }
    return { ok: true, data: { terminalId, retained: true } }
  }

  private async pumpTerminalRetain(terminalId: string, stream: MetisRemoteStream<unknown, unknown>): Promise<void> {
    try {
      for await (const _frame of stream) {
        if (this.disposed || this.retainedTerminals.get(terminalId) !== stream) break
      }
    } catch { /* closed or disposed */ } finally {
      if (this.retainedTerminals.get(terminalId) === stream) this.retainedTerminals.delete(terminalId)
    }
  }

  writeTerminal(terminalId: string, data: string): IpcResult<{ readonly sequence: number }> {
    const entry = this.terminals.get(terminalId)
    if (!entry) return { ok: false, error: `terminal_not_attached:${terminalId}`, code: 'TERMINAL_NOT_FOUND' }
    entry.seq += 1
    entry.stream.send({ type: 'write', sequence: entry.seq, data, typed: true })
    return { ok: true, data: { sequence: entry.seq } }
  }

  resizeTerminal(terminalId: string, cols: number, rows: number): IpcResult<{ readonly sequence: number }> {
    const entry = this.terminals.get(terminalId)
    if (!entry) return { ok: false, error: `terminal_not_attached:${terminalId}`, code: 'TERMINAL_NOT_FOUND' }
    const spec = this.terminalSpecs.get(terminalId)
    if (spec !== undefined) this.terminalSpecs.set(terminalId, { ...spec, cols, rows })
    entry.seq += 1
    entry.stream.send({ type: 'resize', sequence: entry.seq, cols, rows })
    return { ok: true, data: { sequence: entry.seq } }
  }

  async closeTerminal(handle: MetisNodeHandle, sessionId: string | undefined, terminalId: string): Promise<IpcResult<unknown>> {
    const entry = this.terminals.get(terminalId)
    const spec = this.terminalSpecs.get(terminalId)
    const targetSessionId = entry?.sessionId ?? spec?.sessionId ?? sessionId ?? ''
    if (entry) {
      this.terminals.delete(terminalId)
      try { entry.stream.dispose() } catch { /* ignore */ }
    }
    this.terminalSpecs.delete(terminalId)
    this.retainedTerminalSpecs.delete(terminalId)
    this.disposeMapEntry(this.retainedTerminals, terminalId)
    return { ok: true, data: await handle.invoke('terminal', 'close', [targetSessionId, terminalId]) }
  }

  private async pumpTerminalAttach(sessionId: string, terminalId: string, stream: MetisRemoteStream<unknown, unknown>): Promise<void> {
    try {
      for await (const frame of stream) {
        if (this.disposed || this.terminals.get(terminalId)?.stream !== stream) break
        this.forwardTerminalFrame(sessionId, terminalId, frame)
      }
    } catch { /* terminated or disposed */ } finally {
      if (this.terminals.get(terminalId)?.stream === stream) this.terminals.delete(terminalId)
    }
  }

  private forwardTerminalFrame(sessionId: string, terminalId: string, frame: unknown): void {
    if (!isRecord(frame)) return
    const base = { nodeId: this.nodeId, ...(sessionId ? { sessionId } : {}), terminalId, timestamp: this.now() }
    const emitExitIfTerminal = (info: unknown): void => {
      if (isRecord(info) && (info.state === 'exited' || info.state === 'failed')) {
        this.emit({ ...base, type: 'terminal.exit', payload: { terminalId, state: info.state, exitCode: info.exitCode ?? null, error: info.error } })
      }
    }
    if (frame.type === 'snapshot') {
      const data = typeof frame.screen === 'string' ? frame.screen : ''
      this.emit({ ...base, type: 'terminal.data', payload: { terminalId, data, sequence: frame.sequence, snapshot: true, info: frame.info } })
      emitExitIfTerminal(frame.info)
    } else if (frame.type === 'output') {
      this.emit({ ...base, type: 'terminal.data', payload: { terminalId, data: typeof frame.data === 'string' ? frame.data : '', sequence: frame.sequence } })
    } else if (frame.type === 'state') {
      emitExitIfTerminal(frame.info)
    }
  }

  dispose(): void {
    this.disposed = true
    this.followGeneration += 1
    this.clearRestoreRetry()
    this.restoreRetryAttempt = 0
    this.followedSession = undefined
    this.disposeMapEntry(this.sessionFollows)
    this.disposeMapEntry(this.projectionFollows)
    this.disposeJobFollows()
    for (const [, entry] of this.terminals) { try { entry.stream.dispose() } catch { /* ignore */ } }
    this.terminals.clear()
    this.terminalSpecs.clear()
    this.retainedTerminalSpecs.clear()
    this.disposeMapEntry(this.retainedTerminals)
  }
}
