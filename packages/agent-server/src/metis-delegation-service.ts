import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, parse as parsePath, relative, resolve, sep } from 'node:path'
import { isMetisInternalControlPath } from '@metis/dsh-adapter'
import {
  DEFAULT_METIS_ROLE_ID,
  evaluateMetisPermission,
  isValidRoleId,
  resolveCanonicalRoleId,
  type HostCreateSessionRequest,
  type HostDefaultModelResponse,
  type HostEnginesListResponse,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsResponse,
  type HostSessionEventsResponse,
  type HostSessionOrigin,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionSummary,
  type HostSessionUsageSummary,
  type HostSubagentTimingSummary,
  type MetisOnAskPolicy,
  type MetisSessionArtifact,
} from '@metis/protocol'
import { expandHostCwd } from './host-runtime-env.ts'
import {
  MetisFileArtifactStoreError,
  validateWorkspaceOutputPath,
  type MetisFileArtifactStore,
  type ValidatedWorkspaceOutputPath,
} from './metis-file-artifact-store.ts'
import { resolveCanonicalPath } from './permission-policy.ts'
import { isAuditOrReviewerRole } from './prompt-stack.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type { SessionEventBus } from './session-event-bus.ts'

export const MAX_DELEGATION_JSON_BYTES = 8_704 // 8.5 KiB (under agy's 10,240 B spill cliff)
export const DEFAULT_MAX_DELEGATION_DEPTH = 2
export const DEFAULT_MAX_ACTIVE_CHILDREN = 8
export const DEFAULT_WAIT_TIMEOUT_MS = 120_000
export const MAX_WAIT_TIMEOUT_MS = 300_000
export const MAX_SOFT_WAIT_MS = 120_000
export const DEFAULT_WAKEUP_COALESCE_MS = 1_500
export const DEFAULT_WAKEUP_BUSY_RETRY_MS = 2_000
export const MAX_TRACKED_CHILDREN = 512
const DEFAULT_POLL_WAIT_MS = 5_000
const MIN_WAIT_TIMEOUT_MS = 50
const MAX_ANCESTOR_HOPS = 64
const MAX_WAKEUP_TRANSIENT_RETRIES = 3
const MAX_WAKEUP_CHILD_REPLY_BYTES = 1_600

const ONE_SHOT_SYSTEM_PROMPT_APPEND =
  'This is a single-shot delegated execution. Complete the assigned task autonomously and deliver the final result directly without asking follow-up questions or negotiating.'

export type MetisDelegationToolName =
  | 'agent_spawn'
  | 'agent_send'
  | 'agent_status'
  | 'agent_cancel'

export interface MetisDelegationNativeToolCallContext {
  readonly sessionId: string
  readonly cwd?: string
  readonly signal?: AbortSignal
}

export interface MetisDelegationNativeToolResult {
  readonly result: unknown
  readonly isError?: boolean
}

export interface DelegationWakeupNotificationInput {
  readonly text: string
  readonly displayText: string
  readonly childSessionIds: readonly string[]
  readonly senderSessionId?: string
  readonly onAsyncFailure?: () => void
}

export interface DelegationSystemNoticeInput {
  readonly detail: string
  readonly senderSessionId?: string
}

export interface DelegationSubagentUpdateInput {
  readonly childSessionId: string
  readonly title?: string
  readonly description?: string
  readonly cwd?: string
  readonly state: HostSessionState
  readonly subagentMode?: HostSessionSubagentMode
  readonly roleId?: string
  readonly engine?: string
  readonly model?: string
  readonly effort?: string
  readonly stopReason?: string
  readonly errorMessage?: string
  readonly canCancel?: boolean
  readonly usage?: HostSessionUsageSummary
  readonly subagentTiming?: HostSubagentTimingSummary
  readonly createdAtMs?: number
  readonly elapsedMs?: number
}

export interface DelegationPiggybackUpdates {
  readonly wirePrefixText: string
  readonly displayText: string
  readonly childSessionIds: readonly string[]
  readonly senderSessionId?: string
  readonly rollback?: () => void
}

export interface DelegationHostRuntimeLike {
  createSession(
    request: HostCreateSessionRequest,
  ): Promise<{ readonly session?: HostSessionSummary; readonly sessionId?: string }>
  resolveRoleModelTarget?(
    roleId: string,
  ): Promise<{ readonly provider?: string; readonly model?: string } | undefined>
  getDefaultModelConfig?(): HostDefaultModelResponse
  listEngines?(): Promise<HostEnginesListResponse>
  sendPrompt(sessionId: string, text: string): Promise<void>
  sendWakeupNotification?(
    sessionId: string,
    input: DelegationWakeupNotificationInput,
  ): Promise<void>
  emitSystemNotice?(
    sessionId: string,
    input: DelegationSystemNoticeInput,
  ): Promise<void> | void
  emitSubagentUpdate?(
    parentSessionId: string,
    input: DelegationSubagentUpdateInput,
  ): void
  cancelSession(sessionId: string): Promise<void>
  deleteSession?(sessionId: string): Promise<void>
  getSessionSummary(sessionId: string): Promise<HostSessionSummary | null>
  getSessionEvents(input: {
    readonly sessionId: string
    readonly sinceSeq?: number
    readonly waitMs?: number
  }): Promise<HostSessionEventsResponse>
  listSessionArtifacts?(sessionId: string): Promise<HostSessionArtifactsResponse>
  readSessionArtifact?(
    sessionId: string,
    target: { readonly artifactId?: string; readonly relativePath?: string },
  ): Promise<HostSessionArtifactReadResponse | null>
  emitArtifactUpdate?(sessionId: string, artifacts: readonly MetisSessionArtifact[]): void
  parkSessionTurn?(sessionId: string): () => void
}

export interface DelegationSessionMeta {
  readonly sessionId: string
  readonly roleId: string
  readonly cwd?: string
  readonly engine?: string
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
  readonly workId?: string
}

export interface DelegationSessionMetaStoreLike {
  getSessionMeta(sessionId: string): DelegationSessionMeta | undefined
  listChildSessions(parentSessionId: string): readonly DelegationSessionMeta[]
  recordDelegatedChildMeta?(meta: DelegationSessionMeta): void
  reparentChildren?(fromParentSessionId: string, toParentSessionId: string): number
}

export type DelegationChildLifecycleKind =
  | 'spawned'
  | 'updated'
  | 'completed'
  | 'error'
  | 'cancelled'
  | 'waiting_permission'
  | 'waiting_question'

export interface DelegationChildSnapshot {
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly roleId: string
  readonly roleName?: string
  readonly title?: string
  readonly cwd?: string
  readonly engine?: string
  readonly workId?: string
  readonly status: string
  readonly completed: boolean
  readonly turnEpoch: number
  readonly startedAtMs?: number
  readonly lastActivityMs?: number
  readonly summary?: string
  readonly error?: string
}

export interface DelegationChildLifecycleEvent {
  readonly kind: DelegationChildLifecycleKind
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly roleId: string
  readonly roleName?: string
  readonly title?: string
  readonly cwd?: string
  readonly engine?: string
  readonly workId?: string
  readonly runId?: string
  readonly status: string
  readonly turnEpoch: number
  readonly updatedAtMs: number
  readonly summary?: string
  readonly error?: string
}

export interface ReconciledPersistedChildResult {
  readonly childSessionId: string
  readonly status: 'rehydrated_active' | 'completed' | 'error' | 'cancelled'
  readonly summaryState?: HostSessionState
}

export interface DelegationWorkBindPrepareResult {
  readonly ok: true
  readonly workId?: string
  readonly workContext?: string
  readonly inherited?: boolean
}

export interface DelegationWorkBindErrorResult {
  readonly ok: false
  readonly code: 'INVALID_WORK_ID' | 'WORK_NOT_FOUND'
  readonly error: string
}

export interface DelegationWorkBinderLike {
  /**
   * Validate explicit `work_id` (fail-closed; opens ledger if needed) OR inspect
   * already-open ledger for caller's bound `workId` (zero cold-start SQLite open when omitted).
   */
  prepareSpawnBinding(input: {
    readonly callerSessionId: string
    readonly explicitWorkId?: string
  }): DelegationWorkBindPrepareResult | DelegationWorkBindErrorResult

  /**
   * Atomically create a `running` Run record and bind `childSessionId -> workId`
   * immediately after `hostRuntime.createSession` succeeds.
   */
  commitSpawnBinding(input: {
    readonly childSessionId: string
    readonly callerSessionId: string
    readonly callerRoleId: string
    readonly targetRoleId: string
    readonly title: string
    readonly workId: string
  }): { readonly runId: string }

  /** Roll back binding & mark Run `failed` if initial `sendPrompt` throws before child starts. */
  failSpawnBeforeStart(input: {
    readonly childSessionId: string
    readonly workId: string
    readonly runId: string
    readonly error: string
  }): void

  /** Look up bound `workId` for an existing session without cold-opening SQLite. */
  getBoundWorkIdIfOpen?(sessionId: string): string | undefined
}

export function isActiveDelegationSnapshotStatus(status: string): boolean {
  return (
    status === 'running' ||
    status === 'waiting_permission' ||
    status === 'waiting_question' ||
    status === 'queued' ||
    status === 'pending'
  )
}

export interface MetisDelegationServiceOptions {
  readonly hostRuntime: DelegationHostRuntimeLike
  readonly roleRegistry: MetisRoleRegistry
  readonly sessionMetaStore: DelegationSessionMetaStoreLike
  readonly fileArtifactStore: MetisFileArtifactStore
  readonly eventBus?: SessionEventBus
  readonly now?: () => number
  readonly setTimeout?: (fn: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
  readonly maxJsonBytes?: number
  readonly defaultMaxDepth?: number
  readonly defaultMaxActiveChildren?: number
  readonly defaultWaitTimeoutMs?: number
  readonly maxWaitTimeoutMs?: number
  readonly maxSoftWaitMs?: number
  readonly pollWaitMs?: number
  readonly wakeupCoalesceMs?: number
  readonly wakeupBusyRetryMs?: number
  readonly maxTrackedChildren?: number
  readonly homeDir?: string
  readonly metisHome?: string
  /** Optional provider returning currently registered workspace root paths for cross-workspace delegation whitelisting. */
  readonly listRegisteredWorkspacePaths?: () => readonly string[]
  /** Optional narrow callback bridge for Work OS `work_id` binding & `runs` lifecycle tracking. */
  readonly workBinder?: DelegationWorkBinderLike
}

type ChildCwdPolicy = 'caller_only' | 'registered_workspaces' | 'unrestricted'

type WakeupChildStatus = 'completed' | 'error' | 'waiting_permission' | 'waiting_question'

interface TrackedChildRecord {
  meta: DelegationSessionMeta
  workId?: string
  runId?: string
  readonly outputPath?: string
  readonly callerCwd?: string
  readonly allowOutsideWorkspace: boolean
  copiedToPath?: string
  completed: boolean
  turnEpoch: number
  turnStartedAtMs: number
  turnStartSeq: number
  turnStartActivityMs: number
  sawActiveForTurnEpoch: number
  notifyOnComplete: boolean
  consumedTurnEpoch: number
  notifiedWaitingTurnEpoch: number
  cancelledByCallerTurnEpoch: number
  activeWaiters: number
  armedForWakeup: boolean
  lastEmittedSubagentSignature?: string
  lastEmittedLifecycleSignature?: string
  lastKnownState?: HostSessionState
  lastTitle?: string
  lastSummary?: string
  lastError?: string
  lastActivityMs?: number
}

interface PendingWakeupEntry {
  readonly childSessionId: string
  readonly role: string
  readonly turnEpoch: number
  readonly status: WakeupChildStatus
  readonly updatedAtMs: number
  readonly error?: string
  transientRetries: number
}

interface ParentWakeupState {
  readonly pending: Map<string, PendingWakeupEntry>
  coalesceTimer?: unknown
  retryTimer?: unknown
  flushInFlight: boolean
  autoWakeupPaused: boolean
  pauseReason?: 'user_cancelled'
  readonly passiveNoticeKeys: Set<string>
}

interface CompactArtifactRef {
  readonly id: string
  readonly name: string
  readonly kind: MetisSessionArtifact['kind']
  readonly relativePath: string
  readonly mimeType: string
  readonly bytes: number
  readonly originChildSessionId?: string
  readonly originRoleId?: string
}

interface WaitTurnOutcome {
  readonly status:
    | 'completed'
    | 'error'
    | 'cancelled'
    | 'timed_out'
    | 'running'
    | 'waiting_permission'
    | 'waiting_question'
  readonly reply: string
  readonly stopReason?: string
  readonly error?: string
}

interface Utf8ByteSlice {
  readonly slice: string
  readonly offset: number
  readonly nextOffset: number
  readonly totalBytes: number
  readonly hasMore: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optTrimmedStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function containsNulByte(value: unknown, depth = 0): boolean {
  if (depth > 16) return false
  if (typeof value === 'string') return value.includes('\0')
  if (Array.isArray(value)) return value.some((item) => containsNulByte(item, depth + 1))
  if (isPlainRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0') || containsNulByte(v, depth + 1)) return true
    }
  }
  return false
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isFilesystemRootPath(targetPath: string): boolean {
  const normalized = resolve(targetPath)
  const parsed = parsePath(normalized)
  return normalized === parsed.root
}

function isEqualOrInsideDir(canonicalRoot: string, canonicalTarget: string): boolean {
  const rootCmp = normalizePathForCompare(canonicalRoot)
  const targetCmp = normalizePathForCompare(canonicalTarget)
  if (rootCmp === targetCmp) return true
  const rel = relative(rootCmp, targetCmp)
  if (!rel) return true
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  ) {
    return false
  }
  return true
}

function isActiveSessionState(state: HostSessionState | undefined): boolean {
  return state === 'running' || state === 'approval' || state === 'question'
}

function isRunningOrWaitingState(state: string | undefined): boolean {
  return (
    state === 'running' ||
    state === 'approval' ||
    state === 'question' ||
    state === 'waiting_permission' ||
    state === 'waiting_question'
  )
}

function toCompactArtifactRef(artifact: MetisSessionArtifact): CompactArtifactRef {
  return {
    id: artifact.id,
    name: artifact.name,
    kind: artifact.kind,
    relativePath: artifact.relativePath,
    mimeType: artifact.mimeType,
    bytes: artifact.bytes,
    ...(artifact.originChildSessionId !== undefined
      ? { originChildSessionId: artifact.originChildSessionId }
      : {}),
    ...(artifact.originRoleId !== undefined ? { originRoleId: artifact.originRoleId } : {}),
  }
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function unrefTimerHandle(handle: unknown): void {
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    const fn = (handle as { readonly unref?: () => void }).unref
    if (typeof fn === 'function') fn.call(handle)
  }
}

function mapStateToChildStatus(state: string | undefined): string {
  if (state === 'idle') return 'completed'
  if (state === 'approval' || state === 'waiting_permission') return 'waiting_permission'
  if (state === 'question' || state === 'waiting_question') return 'waiting_question'
  if (state === 'running') return 'running'
  return state ?? 'unknown'
}

function isBlockedWaitingState(state: string | undefined): 'waiting_permission' | 'waiting_question' | undefined {
  if (state === 'approval' || state === 'waiting_permission') return 'waiting_permission'
  if (state === 'question' || state === 'waiting_question') return 'waiting_question'
  return undefined
}

function sliceUtf8ByByteRange(
  value: string,
  requestedOffset: number,
  maxBytes: number,
): Utf8ByteSlice {
  const buf = Buffer.from(value, 'utf8')
  const totalBytes = buf.byteLength
  const clampedOffset = Math.max(0, Math.floor(requestedOffset))
  if (clampedOffset >= totalBytes) {
    return {
      slice: '',
      offset: totalBytes,
      nextOffset: totalBytes,
      totalBytes,
      hasMore: false,
    }
  }
  let start = clampedOffset
  while (start > 0 && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start -= 1
  }
  const budget = Math.max(0, Math.floor(maxBytes))
  if (budget === 0) {
    return {
      slice: '',
      offset: start,
      nextOffset: start,
      totalBytes,
      hasMore: start < totalBytes,
    }
  }
  let end = Math.min(totalBytes, start + budget)
  if (end < totalBytes) {
    while (end > start && ((buf[end] ?? 0) & 0xc0) === 0x80) {
      end -= 1
    }
    // Guarantee forward progress of at least 1 full UTF-8 codepoint when budget > 0
    // (e.g., caller passed limit_bytes < 4 on a multi-byte character).
    if (end === start && start < totalBytes) {
      end = start + 1
      while (end < totalBytes && ((buf[end] ?? 0) & 0xc0) === 0x80) {
        end += 1
      }
    }
  }
  return {
    slice: buf.subarray(start, end).toString('utf8'),
    offset: start,
    nextOffset: end,
    totalBytes,
    hasMore: end < totalBytes,
  }
}

function sanitizeNotificationEmbeddedTags(value: string): string {
  return value.replace(/<\/(system-reminder|METIS_CHILD_NOTIFICATION)\s*>/gi, '&lt;/$1>')
}

function truncateUtf8ToBytes(value: string, maxBytes: number, suffix = '… [truncated]'): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  if (budget === 0) return sliceUtf8ByByteRange(suffix, 0, maxBytes).slice
  const prefix = sliceUtf8ByByteRange(value, 0, budget).slice
  return `${prefix}${suffix}`
}

function extractLastAssistantReply(events: HostSessionEventsResponse['events']): string {
  let lastMessage: string | undefined
  let deltaChunks: string[] = []
  for (const event of events) {
    if (event.kind === 'assistant_message') {
      lastMessage = event.text
      deltaChunks = []
    } else if (event.kind === 'assistant_delta') {
      deltaChunks.push(event.text)
    }
  }
  if (deltaChunks.length > 0) {
    return deltaChunks.join('')
  }
  return lastMessage ?? ''
}

function sleepInterruptible(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<'elapsed' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted')
  return new Promise((resolvePromise) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise('aborted')
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolvePromise('elapsed')
    }, Math.max(1, Math.floor(ms)))
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function raceWithTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<
  | { readonly kind: 'resolved'; readonly value: T }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timed_out' }
> {
  if (signal?.aborted) {
    return Promise.resolve({ kind: 'aborted' })
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({ kind: 'aborted' })
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({ kind: 'timed_out' })
    }, Math.max(1, Math.floor(timeoutMs)))
    timer.unref?.()

    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise({ kind: 'resolved', value })
      },
      (err) => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(err)
      },
    )
  })
}

/**
 * Host-owned cross-engine agent delegation service backing the `agent_spawn`,
 * `agent_send`, `agent_status`, and `agent_cancel` native tools.
 *
 * Security & orchestration invariants:
 * - Resolves caller identity, role, depth, and ownership strictly from host-side metadata.
 * - Enforces `delegation.allow`, `maxDepth`, `maxActiveChildren`, ancestor cycle guards,
 *   workspace-confined `cwd`/`output_path`, and one-shot vs continuable lifecycle boundaries.
 * - Automatically mirrors child artifacts into the parent session's `MetisFileArtifactStore`,
 *   emits parent artifact updates, and caps all tool JSON outputs strictly to `<= 8.5 KiB`.
 */
export class MetisDelegationService {
  private readonly hostRuntime: DelegationHostRuntimeLike
  private readonly roleRegistry: MetisRoleRegistry
  private readonly sessionMetaStore: DelegationSessionMetaStoreLike
  private readonly fileArtifactStore: MetisFileArtifactStore
  private readonly eventBus?: SessionEventBus
  private readonly now: () => number
  private readonly scheduleTimeout: (fn: () => void, ms: number) => unknown
  private readonly cancelTimeout: (handle: unknown) => void
  private readonly maxJsonBytes: number
  private readonly defaultMaxDepth: number
  private readonly defaultMaxActiveChildren: number
  private readonly defaultWaitTimeoutMs: number
  private readonly maxWaitTimeoutMs: number
  private readonly maxSoftWaitMs: number
  private readonly pollWaitMs: number
  private readonly wakeupCoalesceMs: number
  private readonly wakeupBusyRetryMs: number
  private readonly maxTrackedChildren: number
  private readonly homeDir?: string
  private readonly metisHome: string
  private readonly listRegisteredWorkspacePaths?: () => readonly string[]
  private readonly workBinder?: DelegationWorkBinderLike

  private readonly trackedChildren = new Map<string, TrackedChildRecord>()
  private readonly inFlightSpawnsByParent = new Map<string, number>()
  private readonly parentWakeupStates = new Map<string, ParentWakeupState>()
  private readonly childInspectInFlight = new Set<string>()
  private readonly childInspectDirty = new Set<string>()
  private readonly childLifecycleSyncInFlight = new Set<string>()
  private readonly childLifecycleSyncDirty = new Set<string>()
  private readonly childLifecycleListeners = new Set<(event: DelegationChildLifecycleEvent) => void>()
  private readonly detachEventBus?: () => void
  private disposed = false
  private drainPaused = false

  constructor(options: MetisDelegationServiceOptions) {
    this.hostRuntime = options.hostRuntime
    this.roleRegistry = options.roleRegistry
    this.sessionMetaStore = options.sessionMetaStore
    this.fileArtifactStore = options.fileArtifactStore
    this.eventBus = options.eventBus
    this.now = options.now ?? (() => Date.now())
    this.scheduleTimeout =
      options.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms))
    this.cancelTimeout =
      options.clearTimeout ??
      ((handle: unknown) => {
        globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
      })
    this.maxJsonBytes =
      typeof options.maxJsonBytes === 'number' &&
      Number.isFinite(options.maxJsonBytes) &&
      options.maxJsonBytes >= 512
        ? Math.floor(options.maxJsonBytes)
        : MAX_DELEGATION_JSON_BYTES
    this.defaultMaxDepth =
      typeof options.defaultMaxDepth === 'number' && Number.isInteger(options.defaultMaxDepth)
        ? Math.max(0, options.defaultMaxDepth)
        : DEFAULT_MAX_DELEGATION_DEPTH
    this.defaultMaxActiveChildren =
      typeof options.defaultMaxActiveChildren === 'number' &&
      Number.isInteger(options.defaultMaxActiveChildren)
        ? Math.max(1, options.defaultMaxActiveChildren)
        : DEFAULT_MAX_ACTIVE_CHILDREN
    this.maxWaitTimeoutMs =
      typeof options.maxWaitTimeoutMs === 'number' &&
      Number.isFinite(options.maxWaitTimeoutMs) &&
      options.maxWaitTimeoutMs >= MIN_WAIT_TIMEOUT_MS
        ? Math.floor(options.maxWaitTimeoutMs)
        : MAX_WAIT_TIMEOUT_MS
    this.defaultWaitTimeoutMs =
      typeof options.defaultWaitTimeoutMs === 'number' &&
      Number.isFinite(options.defaultWaitTimeoutMs) &&
      options.defaultWaitTimeoutMs >= MIN_WAIT_TIMEOUT_MS
        ? Math.min(Math.floor(options.defaultWaitTimeoutMs), this.maxWaitTimeoutMs)
        : Math.min(DEFAULT_WAIT_TIMEOUT_MS, this.maxWaitTimeoutMs)
    this.maxSoftWaitMs =
      typeof options.maxSoftWaitMs === 'number' &&
      Number.isFinite(options.maxSoftWaitMs) &&
      options.maxSoftWaitMs >= 0
        ? Math.floor(options.maxSoftWaitMs)
        : MAX_SOFT_WAIT_MS
    this.pollWaitMs =
      typeof options.pollWaitMs === 'number' &&
      Number.isFinite(options.pollWaitMs) &&
      options.pollWaitMs >= 10
        ? Math.floor(options.pollWaitMs)
        : DEFAULT_POLL_WAIT_MS
    this.wakeupCoalesceMs =
      typeof options.wakeupCoalesceMs === 'number' &&
      Number.isFinite(options.wakeupCoalesceMs) &&
      options.wakeupCoalesceMs >= 0
        ? Math.floor(options.wakeupCoalesceMs)
        : DEFAULT_WAKEUP_COALESCE_MS
    this.wakeupBusyRetryMs =
      typeof options.wakeupBusyRetryMs === 'number' &&
      Number.isFinite(options.wakeupBusyRetryMs) &&
      options.wakeupBusyRetryMs >= 10
        ? Math.floor(options.wakeupBusyRetryMs)
        : DEFAULT_WAKEUP_BUSY_RETRY_MS
    this.maxTrackedChildren =
      typeof options.maxTrackedChildren === 'number' &&
      Number.isInteger(options.maxTrackedChildren) &&
      options.maxTrackedChildren >= 1
        ? options.maxTrackedChildren
        : MAX_TRACKED_CHILDREN
    this.homeDir = options.homeDir
    this.metisHome =
      typeof options.metisHome === 'string' && options.metisHome.trim().length > 0
        ? options.metisHome.trim()
        : options.fileArtifactStore.metisHome
    this.listRegisteredWorkspacePaths = options.listRegisteredWorkspacePaths
    this.workBinder = options.workBinder

    if (this.eventBus) {
      this.detachEventBus = this.eventBus.subscribe((sid) => {
        this.onSessionBusNotify(sid)
      })
    }
  }

  /**
   * Freeze parent auto-wakeup delivery, new subagent spawning, and post-drain
   * child lifecycle overrides in memory during host graceful shutdown (F15).
   * In-flight delegation Runs stay intact for `parkActiveRunsForDrain` and
   * post-restart `reconcileOrphanDelegationRunsDetailed` parent wakeup.
   */
  pauseForDrain(): void {
    if (this.drainPaused) return
    this.drainPaused = true
    for (const state of this.parentWakeupStates.values()) {
      this.clearParentWakeupTimers(state)
    }
  }

  /**
   * Release event bus subscription and cancel all pending wakeup timers.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.detachEventBus?.()
    for (const state of this.parentWakeupStates.values()) {
      this.clearParentWakeupTimers(state)
      state.pending.clear()
      state.passiveNoticeKeys.clear()
    }
    this.parentWakeupStates.clear()
    this.childInspectInFlight.clear()
    this.childInspectDirty.clear()
    this.childLifecycleSyncInFlight.clear()
    this.childLifecycleSyncDirty.clear()
    this.childLifecycleListeners.clear()
  }

  /**
   * Subscribe to read-only delegated child lifecycle events without polling.
   */
  onChildLifecycleEvent(listener: (event: DelegationChildLifecycleEvent) => void): () => void {
    if (this.disposed) return () => {}
    this.childLifecycleListeners.add(listener)
    return () => {
      this.childLifecycleListeners.delete(listener)
    }
  }

  /**
   * Return a read-only snapshot of delegated children owned by `parentSessionId`,
   * merging live tracked state over persisted metadata.
   *
   * When `includeCompleted === false`, persisted historical children that are not
   * actively tracked in memory are strictly excluded so host restarts never leak
   * completed children into active delegation strips.
   */
  listChildrenForParent(
    parentSessionId: string,
    opts?: { readonly includeCompleted?: boolean },
  ): DelegationChildSnapshot[] {
    const trimmed = optTrimmedStr(parentSessionId)
    if (!trimmed) return []
    const includeCompleted = opts?.includeCompleted !== false
    const byId = new Map<string, DelegationChildSnapshot>()

    if (includeCompleted) {
      for (const meta of this.sessionMetaStore.listChildSessions(trimmed)) {
        const roleName = this.roleRegistry.getRole(meta.roleId)?.name
        const title = optTrimmedStr(meta.subagentLabel) ?? optTrimmedStr(meta.subagentName)
        const workId =
          optTrimmedStr(meta.workId) ?? this.workBinder?.getBoundWorkIdIfOpen?.(meta.sessionId)
        byId.set(meta.sessionId, {
          childSessionId: meta.sessionId,
          parentSessionId: trimmed,
          roleId: meta.roleId,
          ...(roleName ? { roleName } : {}),
          ...(title ? { title } : {}),
          ...(meta.cwd ? { cwd: meta.cwd } : {}),
          ...(meta.engine ? { engine: meta.engine } : {}),
          ...(workId ? { workId } : {}),
          status: 'completed',
          completed: true,
          turnEpoch: 0,
        })
      }
    }

    for (const [childId, record] of this.trackedChildren.entries()) {
      if (record.meta.parentSessionId !== trimmed) continue
      const isCancelled =
        record.turnEpoch > 0 && record.cancelledByCallerTurnEpoch >= record.turnEpoch
      const status = isCancelled
        ? 'cancelled'
        : record.lastKnownState === 'approval'
          ? 'waiting_permission'
          : record.lastKnownState === 'question'
            ? 'waiting_question'
            : record.lastKnownState === 'error'
              ? 'error'
              : record.lastKnownState === 'running'
                ? 'running'
                : record.completed
                  ? 'completed'
                  : 'idle'
      if (!includeCompleted && (record.completed || !isActiveDelegationSnapshotStatus(status))) {
        byId.delete(childId)
        continue
      }
      const roleName = this.roleRegistry.getRole(record.meta.roleId)?.name
      const title =
        optTrimmedStr(record.lastTitle) ??
        optTrimmedStr(record.meta.subagentLabel) ??
        optTrimmedStr(record.meta.subagentName)
      const workId =
        optTrimmedStr(record.workId) ??
        optTrimmedStr(record.meta.workId) ??
        this.workBinder?.getBoundWorkIdIfOpen?.(childId)
      byId.set(childId, {
        childSessionId: childId,
        parentSessionId: trimmed,
        roleId: record.meta.roleId,
        ...(roleName ? { roleName } : {}),
        ...(title ? { title } : {}),
        ...(record.meta.cwd ? { cwd: record.meta.cwd } : {}),
        ...(record.meta.engine ? { engine: record.meta.engine } : {}),
        ...(workId ? { workId } : {}),
        status,
        completed: record.completed,
        turnEpoch: record.turnEpoch,
        startedAtMs: record.turnStartedAtMs,
        ...(record.lastActivityMs !== undefined ? { lastActivityMs: record.lastActivityMs } : {}),
        ...(record.lastSummary ? { summary: record.lastSummary } : {}),
        ...(record.lastError ? { error: record.lastError } : {}),
      })
    }

    return [...byId.values()]
  }

  /**
   * Reconcile persisted child sessions for `parentSessionId` against live engine
   * runtime state after a host restart:
   * - Genuinely active sessions (`running | approval | question`) are rehydrated into
   *   `trackedChildren` so wakeup and active-delegation tracking survive warm restarts.
   * - Idle/error/archived/missing sessions are NEVER inserted into active tracking and
   *   are returned with their terminal status for card and Run cleanup.
   */
  async reconcilePersistedChildrenForParent(
    parentSessionId: string,
    options?: {
      readonly turnEpochByChildId?: ReadonlyMap<string, number>
    },
  ): Promise<readonly ReconciledPersistedChildResult[]> {
    const trimmed = optTrimmedStr(parentSessionId)
    if (!trimmed || this.disposed) return []
    const persisted = this.sessionMetaStore.listChildSessions(trimmed)
    if (persisted.length === 0) return []

    const results = await Promise.all(
      persisted.map(async (meta): Promise<ReconciledPersistedChildResult> => {
        const existing = this.trackedChildren.get(meta.sessionId)
        if (
          existing &&
          !existing.completed &&
          existing.lastKnownState &&
          isActiveSessionState(existing.lastKnownState)
        ) {
          return {
            childSessionId: meta.sessionId,
            status: 'rehydrated_active',
            summaryState: existing.lastKnownState,
          }
        }

        const summary = await this.hostRuntime
          .getSessionSummary(meta.sessionId)
          .catch(() => null)
        if (this.disposed) {
          return {
            childSessionId: meta.sessionId,
            status: 'cancelled',
            ...(summary ? { summaryState: summary.state } : {}),
          }
        }

        if (
          summary &&
          !summary.archived &&
          (summary.state === 'running' ||
            summary.state === 'approval' ||
            summary.state === 'question')
        ) {
          const workId =
            optTrimmedStr(meta.workId) ??
            this.workBinder?.getBoundWorkIdIfOpen?.(meta.sessionId)
          const rawEpoch = options?.turnEpochByChildId?.get(meta.sessionId)
          const turnEpoch =
            typeof rawEpoch === 'number' && Number.isFinite(rawEpoch) && rawEpoch >= 1
              ? Math.trunc(rawEpoch)
              : 1
          const rehydrated: TrackedChildRecord = {
            meta,
            ...(workId ? { workId } : {}),
            allowOutsideWorkspace: false,
            completed: false,
            turnEpoch,
            turnStartedAtMs: summary.createdAtMs ?? summary.lastActivityMs ?? this.now(),
            turnStartSeq: 0,
            turnStartActivityMs: summary.lastActivityMs ?? 0,
            sawActiveForTurnEpoch: turnEpoch,
            notifyOnComplete: true,
            consumedTurnEpoch: 0,
            notifiedWaitingTurnEpoch: 0,
            cancelledByCallerTurnEpoch: 0,
            activeWaiters: 0,
            armedForWakeup: true,
            lastKnownState: summary.state,
            ...(optTrimmedStr(summary.title) ?? optTrimmedStr(meta.subagentLabel)
              ? { lastTitle: optTrimmedStr(summary.title) ?? optTrimmedStr(meta.subagentLabel) }
              : {}),
            lastActivityMs: summary.lastActivityMs ?? this.now(),
          }
          this.trackChildRecord(meta.sessionId, rehydrated)
          return {
            childSessionId: meta.sessionId,
            status: 'rehydrated_active',
            summaryState: summary.state,
          }
        }

        if (summary?.state === 'error') {
          return {
            childSessionId: meta.sessionId,
            status: 'error',
            summaryState: 'error',
          }
        }
        if (
          summary &&
          !summary.archived &&
          summary.state === 'idle' &&
          (summary.lastSeq ?? 0) > 0
        ) {
          return {
            childSessionId: meta.sessionId,
            status: 'completed',
            summaryState: 'idle',
          }
        }
        return {
          childSessionId: meta.sessionId,
          status: 'cancelled',
          ...(summary ? { summaryState: summary.state } : {}),
        }
      }),
    )
    return results
  }

  /**
   * Atomically migrate tracked children, wakeup queues, in-flight spawn counters,
   * and persisted child `parentSessionId` metadata from `fromParentSessionId` to
   * `toParentSessionId` so active children survive chief session rollover and wake
   * up the new backing session instead of the archived one.
   */
  reparentActiveChildren(fromParentSessionId: string, toParentSessionId: string): number {
    const fromParent = optTrimmedStr(fromParentSessionId)
    const toParent = optTrimmedStr(toParentSessionId)
    if (!fromParent || !toParent || fromParent === toParent) return 0

    let trackedMigrated = 0
    for (const record of this.trackedChildren.values()) {
      if (record.meta.parentSessionId !== fromParent) continue
      record.meta = {
        ...record.meta,
        parentSessionId: toParent,
      }
      record.lastEmittedSubagentSignature = undefined
      record.lastEmittedLifecycleSignature = undefined
      trackedMigrated += 1
    }

    const fromSpawnCount = this.inFlightSpawnsByParent.get(fromParent) ?? 0
    if (fromSpawnCount > 0) {
      this.inFlightSpawnsByParent.delete(fromParent)
      this.inFlightSpawnsByParent.set(
        toParent,
        (this.inFlightSpawnsByParent.get(toParent) ?? 0) + fromSpawnCount,
      )
    }

    const fromState = this.parentWakeupStates.get(fromParent)
    let toState: ParentWakeupState | undefined
    if (fromState) {
      this.clearParentWakeupTimers(fromState)
      toState = this.getOrCreateParentWakeupState(toParent)
      if (!toState.autoWakeupPaused && fromState.autoWakeupPaused) {
        toState.autoWakeupPaused = true
        toState.pauseReason = fromState.pauseReason
      }
      for (const noticeKey of fromState.passiveNoticeKeys) {
        toState.passiveNoticeKeys.add(noticeKey)
      }
      for (const [childId, entry] of fromState.pending.entries()) {
        const existing = toState.pending.get(childId)
        if (
          !existing ||
          entry.turnEpoch > existing.turnEpoch ||
          (entry.turnEpoch === existing.turnEpoch && entry.updatedAtMs >= existing.updatedAtMs)
        ) {
          toState.pending.set(childId, entry)
        }
      }
      fromState.pending.clear()
      fromState.passiveNoticeKeys.clear()
      this.parentWakeupStates.delete(fromParent)
    }

    const storeMigrated = this.sessionMetaStore.reparentChildren?.(fromParent, toParent) ?? 0

    if (
      !this.disposed &&
      toState &&
      !toState.autoWakeupPaused &&
      toState.pending.size > 0 &&
      !toState.coalesceTimer &&
      !toState.flushInFlight
    ) {
      this.scheduleParentWakeupFlush(toParent, this.wakeupCoalesceMs)
    }

    return Math.max(trackedMigrated, storeMigrated)
  }

  private emitChildLifecycleListener(event: DelegationChildLifecycleEvent): void {
    if (this.disposed || this.childLifecycleListeners.size === 0) return
    for (const listener of [...this.childLifecycleListeners]) {
      try {
        listener(event)
      } catch {
        // Never allow observer errors to disrupt delegation execution.
      }
    }
  }

  /**
   * Remove delegation tracking state for `sessionId` and any child sessions owned by it.
   */
  forgetSession(sessionId: string): void {
    const trimmed = optTrimmedStr(sessionId)
    if (!trimmed) return
    const asChild = this.trackedChildren.get(trimmed)
    if (asChild?.meta.parentSessionId) {
      this.evictChildFromParentQueue(asChild.meta.parentSessionId, trimmed)
    }
    this.trackedChildren.delete(trimmed)
    this.childLifecycleSyncInFlight.delete(trimmed)
    this.childLifecycleSyncDirty.delete(trimmed)
    for (const [childId, record] of this.trackedChildren) {
      if (record.meta.parentSessionId === trimmed) {
        this.trackedChildren.delete(childId)
        this.childLifecycleSyncInFlight.delete(childId)
        this.childLifecycleSyncDirty.delete(childId)
      }
    }
    const parentState = this.parentWakeupStates.get(trimmed)
    if (parentState) {
      this.clearParentWakeupTimers(parentState)
      parentState.pending.clear()
      parentState.passiveNoticeKeys.clear()
      this.parentWakeupStates.delete(trimmed)
    }
  }

  /**
   * Pause spontaneous auto-wakeups for `parentSessionId` (e.g. when the user cancels
   * the parent session) WITHOUT discarding unconsumed child outcomes. Unconsumed
   * updates stay queued for piggyback delivery on the next human turn and remain
   * inspectable via `agent_status`.
   */
  pauseParentAutoWakeup(
    parentSessionId: string,
    reason: 'user_cancelled' = 'user_cancelled',
  ): void {
    if (this.disposed) return
    const trimmed = optTrimmedStr(parentSessionId)
    if (!trimmed) return
    const hasTrackedChild = [...this.trackedChildren.values()].some(
      (record) => record.meta.parentSessionId === trimmed,
    )
    if (!hasTrackedChild && !this.parentWakeupStates.has(trimmed)) {
      return
    }
    const state = this.getOrCreateParentWakeupState(trimmed)
    state.autoWakeupPaused = true
    state.pauseReason = reason
    this.clearParentWakeupTimers(state)
    if (state.pending.size > 0) {
      void this.emitPassivePausedNotice(trimmed, state)
    }
  }

  /**
   * Called at the start of a human-authored prompt on `parentSessionId`:
   * resumes auto-wakeup eligibility after a user cancel and drains any
   * unconsumed background child outcomes into a compact piggyback block
   * so no paused child results are ever lost.
   */
  async drainPendingUpdatesForHumanTurn(
    parentSessionId: string,
  ): Promise<DelegationPiggybackUpdates | null> {
    if (this.disposed) return null
    const trimmed = optTrimmedStr(parentSessionId)
    if (!trimmed) return null

    const existingState = this.parentWakeupStates.get(trimmed)
    const prevAutoWakeupPaused = existingState?.autoWakeupPaused ?? false
    const prevPauseReason = existingState?.pauseReason
    if (existingState) {
      existingState.autoWakeupPaused = false
      existingState.pauseReason = undefined
      existingState.passiveNoticeKeys.clear()
      this.clearParentWakeupTimers(existingState)
    }

    // Reconcile over a snapshot of tracked children (markChildCompleted mutates Map order).
    const childSnapshot = [...this.trackedChildren.entries()]
    for (const [childId, record] of childSnapshot) {
      if (record.meta.parentSessionId !== trimmed) continue
      if (!record.armedForWakeup || !record.notifyOnComplete) continue
      if (record.consumedTurnEpoch >= record.turnEpoch) continue
      if (record.cancelledByCallerTurnEpoch >= record.turnEpoch) continue
      if (this.parentWakeupStates.get(trimmed)?.pending.has(childId)) continue
      try {
        const summary = await this.hostRuntime.getSessionSummary(childId)
        if (!summary) continue
        const mapped = this.classifyChildSummaryForWakeup(record, summary)
        if (!mapped) continue
        if (mapped === 'completed' || mapped === 'error') {
          this.markChildCompleted(childId, true)
        }
        const targetState = this.getOrCreateParentWakeupState(trimmed)
        targetState.pending.set(childId, {
          childSessionId: childId,
          role: record.meta.roleId,
          turnEpoch: record.turnEpoch,
          status: mapped,
          updatedAtMs: this.now(),
          transientRetries: 0,
        })
      } catch {
        // Best-effort reconciliation; never block a human prompt.
      }
    }

    const activeState = this.parentWakeupStates.get(trimmed)
    if (!activeState || activeState.pending.size === 0) {
      return null
    }

    const entries = this.pruneAndSnapshotPendingEntries(trimmed, activeState)
    if (entries.length === 0) {
      return null
    }

    const formatted = await this.buildWakeupNotificationPayload(trimmed, entries, 'piggyback')
    const previousState = new Map<string, { consumed: number; waiting: number }>()
    for (const entry of entries) {
      const rec = this.trackedChildren.get(entry.childSessionId)
      if (rec) {
        previousState.set(entry.childSessionId, {
          consumed: rec.consumedTurnEpoch,
          waiting: rec.notifiedWaitingTurnEpoch,
        })
      }
    }
    this.markWakeupEntriesDelivered(trimmed, activeState, entries)
    let rolledBack = false
    const rollback = (): void => {
      if (rolledBack || this.disposed) return
      rolledBack = true
      const stateAfter = this.getOrCreateParentWakeupState(trimmed)
      stateAfter.autoWakeupPaused = prevAutoWakeupPaused
      stateAfter.pauseReason = prevPauseReason
      for (const entry of entries) {
        const prev = previousState.get(entry.childSessionId)
        const rec = this.trackedChildren.get(entry.childSessionId)
        if (rec && prev) {
          rec.consumedTurnEpoch = prev.consumed
          rec.notifiedWaitingTurnEpoch = prev.waiting
        }
        stateAfter.pending.set(entry.childSessionId, entry)
      }
    }
    return {
      wirePrefixText: formatted.text,
      displayText: formatted.displayText,
      childSessionIds: formatted.childSessionIds,
      ...(formatted.senderSessionId !== undefined
        ? { senderSessionId: formatted.senderSessionId }
        : {}),
      rollback,
    }
  }

  private getOrCreateParentWakeupState(parentSessionId: string): ParentWakeupState {
    let state = this.parentWakeupStates.get(parentSessionId)
    if (!state) {
      state = {
        pending: new Map(),
        flushInFlight: false,
        autoWakeupPaused: false,
        passiveNoticeKeys: new Set(),
      }
      this.parentWakeupStates.set(parentSessionId, state)
    }
    return state
  }

  private clearParentWakeupTimers(state: ParentWakeupState): void {
    if (state.coalesceTimer !== undefined) {
      const handle = state.coalesceTimer
      state.coalesceTimer = undefined
      this.cancelTimeout(handle)
    }
    if (state.retryTimer !== undefined) {
      const handle = state.retryTimer
      state.retryTimer = undefined
      this.cancelTimeout(handle)
    }
  }

  private evictChildFromParentQueue(parentSessionId: string, childSessionId: string): void {
    const state = this.parentWakeupStates.get(parentSessionId)
    if (!state) return
    state.pending.delete(childSessionId)
    if (state.pending.size === 0) {
      this.clearParentWakeupTimers(state)
    }
  }

  private markChildConsumed(childSessionId: string, turnEpoch?: number): void {
    const record = this.trackedChildren.get(childSessionId)
    if (!record) return
    const targetEpoch = turnEpoch ?? record.turnEpoch
    if (targetEpoch > record.consumedTurnEpoch) {
      record.consumedTurnEpoch = targetEpoch
    }
    if (record.meta.parentSessionId) {
      this.evictChildFromParentQueue(record.meta.parentSessionId, childSessionId)
    }
  }

  private onSessionBusNotify(sessionId: string): void {
    if (this.disposed || this.drainPaused) return
    if (this.trackedChildren.has(sessionId)) {
      void this.syncChildLifecycleFromSummary(sessionId)
      void this.inspectChildForWakeup(sessionId)
    }
    const parentState = this.parentWakeupStates.get(sessionId)
    if (
      parentState &&
      !parentState.autoWakeupPaused &&
      parentState.pending.size > 0 &&
      !parentState.coalesceTimer &&
      !parentState.flushInFlight
    ) {
      if (parentState.retryTimer !== undefined) {
        this.cancelTimeout(parentState.retryTimer)
        parentState.retryTimer = undefined
      }
      this.scheduleParentWakeupFlush(sessionId, this.wakeupCoalesceMs)
    }
  }

  private hasRecordProgressedForTurn(
    record: TrackedChildRecord,
    summary: HostSessionSummary,
  ): boolean {
    if (summary.state === 'running') {
      record.sawActiveForTurnEpoch = record.turnEpoch
      return true
    }
    const activityFloor = Math.max(record.turnStartActivityMs, record.turnStartedAtMs)
    return (
      record.sawActiveForTurnEpoch === record.turnEpoch ||
      (summary.lastSeq ?? 0) > record.turnStartSeq ||
      (summary.lastActivityMs ?? 0) > activityFloor
    )
  }

  private classifyChildSummaryForWakeup(
    record: TrackedChildRecord,
    summary: HostSessionSummary,
  ): WakeupChildStatus | undefined {
    const st = summary.state
    if (st === 'running') {
      record.sawActiveForTurnEpoch = record.turnEpoch
      return undefined
    }
    if (st === 'approval') {
      if (record.notifiedWaitingTurnEpoch >= record.turnEpoch) return undefined
      return 'waiting_permission'
    }
    if (st === 'question') {
      if (record.notifiedWaitingTurnEpoch >= record.turnEpoch) return undefined
      return 'waiting_question'
    }
    if (st === 'error') {
      return 'error'
    }
    if (st === 'idle') {
      if (!this.hasRecordProgressedForTurn(record, summary)) return undefined
      return 'completed'
    }
    return undefined
  }

  private emitChildLifecycleUpdate(
    parentSessionId: string,
    input: DelegationSubagentUpdateInput,
    record?: TrackedChildRecord,
    overrideKind?: DelegationChildLifecycleKind,
  ): void {
    if (this.disposed) return
    if (record) {
      record.lastKnownState = input.state
      if (input.title) record.lastTitle = input.title
      if (input.errorMessage) record.lastError = input.errorMessage
      record.lastActivityMs = this.now()
    }
    const hasRuntimeSink = typeof this.hostRuntime.emitSubagentUpdate === 'function'
    const hasListeners = this.childLifecycleListeners.size > 0
    if (!hasRuntimeSink && !hasListeners) return

    const isCancelled =
      input.stopReason === 'cancelled' ||
      (record !== undefined &&
        record.turnEpoch > 0 &&
        record.cancelledByCallerTurnEpoch >= record.turnEpoch)

    if (hasRuntimeSink) {
      const subagentSig = JSON.stringify([
        input.childSessionId,
        record?.turnEpoch ?? 0,
        input.state,
        input.title ?? '',
        input.description ?? '',
        input.subagentMode ?? '',
        input.model ?? '',
        input.effort ?? '',
        input.stopReason ?? '',
        input.errorMessage ?? '',
        input.canCancel ?? true,
      ])
      if (!record || record.lastEmittedSubagentSignature !== subagentSig) {
        if (record) {
          record.lastEmittedSubagentSignature = subagentSig
        }
        try {
          this.hostRuntime.emitSubagentUpdate!(parentSessionId, input)
        } catch {
          // Best-effort UI lifecycle broadcast; never disrupt delegation execution.
        }
      }
    }
    if (hasListeners) {
      const roleId = input.roleId ?? record?.meta.roleId ?? DEFAULT_METIS_ROLE_ID
      const roleName = this.roleRegistry.getRole(roleId)?.name
      const kind: DelegationChildLifecycleKind =
        overrideKind ??
        (isCancelled
          ? 'cancelled'
          : input.state === 'approval'
            ? 'waiting_permission'
            : input.state === 'question'
              ? 'waiting_question'
              : input.state === 'error'
                ? 'error'
                : input.state === 'idle' && record?.completed
                  ? 'completed'
                  : 'updated')
      const status = isCancelled
        ? 'cancelled'
        : input.state === 'approval'
          ? 'waiting_permission'
          : input.state === 'question'
            ? 'waiting_question'
            : input.state === 'error'
              ? 'error'
              : input.state === 'idle' && record?.completed
                ? 'completed'
                : input.state
      const workId =
        optTrimmedStr(record?.workId) ??
        optTrimmedStr(record?.meta.workId) ??
        this.workBinder?.getBoundWorkIdIfOpen?.(input.childSessionId)
      const lifecycleSig = JSON.stringify([
        input.childSessionId,
        record?.turnEpoch ?? 0,
        kind,
        status,
        input.title ?? '',
        input.errorMessage ?? '',
        workId ?? '',
      ])
      if (!record || record.lastEmittedLifecycleSignature !== lifecycleSig) {
        if (record) {
          record.lastEmittedLifecycleSignature = lifecycleSig
        }
        this.emitChildLifecycleListener({
          kind,
          childSessionId: input.childSessionId,
          parentSessionId,
          roleId,
          ...(roleName ? { roleName } : {}),
          ...(input.title ? { title: input.title } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.engine ? { engine: input.engine } : {}),
          ...(workId ? { workId } : {}),
          ...(record?.runId ? { runId: record.runId } : {}),
          status,
          turnEpoch: record?.turnEpoch ?? 0,
          updatedAtMs: this.now(),
          ...(record?.lastSummary ? { summary: record.lastSummary } : {}),
          ...(input.errorMessage ? { error: input.errorMessage } : {}),
        })
      }
    }
  }

  private emitChildWaitOutcome(
    parentSessionId: string,
    childSessionId: string,
    record: TrackedChildRecord | undefined,
    outcome: WaitTurnOutcome,
    fallbackEngine: string,
  ): void {
    if (outcome.status === 'running') return
    if (record && outcome.status === 'completed' && outcome.reply.trim().length > 0) {
      record.lastSummary = outcome.reply.trim().slice(0, 500)
    }
    const state: HostSessionState =
      outcome.status === 'waiting_permission'
        ? 'approval'
        : outcome.status === 'waiting_question'
          ? 'question'
          : outcome.status === 'error' || outcome.status === 'timed_out'
            ? 'error'
            : 'idle'
    const overrideKind: DelegationChildLifecycleKind =
      outcome.status === 'completed'
        ? 'completed'
        : outcome.status === 'cancelled'
          ? 'cancelled'
          : outcome.status === 'waiting_permission'
            ? 'waiting_permission'
            : outcome.status === 'waiting_question'
              ? 'waiting_question'
              : 'error'
    const stopReason =
      outcome.stopReason ??
      (outcome.status === 'cancelled'
        ? 'cancelled'
        : outcome.status === 'timed_out'
          ? 'timeout'
          : undefined)
    const elapsedMs = record ? Math.max(0, this.now() - record.turnStartedAtMs) : undefined
    this.emitChildLifecycleUpdate(
      parentSessionId,
      {
        childSessionId,
        ...(record?.meta.subagentLabel ? { title: record.meta.subagentLabel } : {}),
        ...(record?.meta.subagentName ?? record?.meta.roleId
          ? { description: record?.meta.subagentName ?? record?.meta.roleId }
          : {}),
        ...(record?.meta.cwd ? { cwd: record.meta.cwd } : {}),
        state,
        ...(record?.meta.subagentMode ? { subagentMode: record.meta.subagentMode } : {}),
        ...(record?.meta.roleId ? { roleId: record.meta.roleId } : {}),
        ...(record?.meta.engine ?? (fallbackEngine !== 'unknown' ? fallbackEngine : undefined)
          ? { engine: record?.meta.engine ?? fallbackEngine }
          : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(outcome.error ? { errorMessage: outcome.error } : {}),
        canCancel: true,
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      },
      record,
      overrideKind,
    )
  }

  private async syncChildLifecycleFromSummary(childSessionId: string): Promise<void> {
    if (this.disposed || this.drainPaused) {
      return
    }
    if (this.childLifecycleSyncInFlight.has(childSessionId)) {
      this.childLifecycleSyncDirty.add(childSessionId)
      return
    }
    this.childLifecycleSyncInFlight.add(childSessionId)
    try {
      while (!this.disposed && !this.drainPaused) {
        this.childLifecycleSyncDirty.delete(childSessionId)
        const record = this.trackedChildren.get(childSessionId)
        if (!record) break
        const parentSessionId = record.meta.parentSessionId
        if (!parentSessionId) break

        const observedTurnEpoch = record.turnEpoch
        let summary: HostSessionSummary | null = null
        try {
          summary = await this.hostRuntime.getSessionSummary(childSessionId)
        } catch {
          summary = null
        }
        if (!summary || this.disposed || this.drainPaused) break

        const latestRecord = this.trackedChildren.get(childSessionId)
        if (
          !latestRecord ||
          latestRecord !== record ||
          latestRecord.turnEpoch !== observedTurnEpoch ||
          !latestRecord.armedForWakeup ||
          latestRecord.cancelledByCallerTurnEpoch >= observedTurnEpoch
        ) {
          break
        }

        if (summary.state === 'idle' && !this.hasRecordProgressedForTurn(latestRecord, summary)) {
          if (!this.childLifecycleSyncDirty.has(childSessionId)) break
          continue
        }

        const parentMeta = this.getSessionMeta(parentSessionId)
        const parentWakeupSuppressed =
          !latestRecord.notifyOnComplete ||
          (parentMeta?.origin === 'subagent' && parentMeta.subagentMode !== 'continuable')

        let overrideKind: DelegationChildLifecycleKind | undefined
        if (
          parentWakeupSuppressed &&
          !latestRecord.completed &&
          summary.state === 'idle' &&
          this.hasRecordProgressedForTurn(latestRecord, summary)
        ) {
          this.markChildCompleted(childSessionId, true)
          overrideKind = 'completed'
        } else if (
          parentWakeupSuppressed &&
          !latestRecord.completed &&
          summary.state === 'error'
        ) {
          this.markChildCompleted(childSessionId, true)
          overrideKind = 'error'
        }

        const title = optTrimmedStr(summary.title) ?? latestRecord.meta.subagentLabel
        const description =
          optTrimmedStr(summary.subagentName) ??
          latestRecord.meta.subagentName ??
          latestRecord.meta.roleId
        const engine =
          optTrimmedStr(summary.engineId) ??
          optTrimmedStr(summary.provider) ??
          latestRecord.meta.engine
        const subagentMode = summary.subagentMode ?? latestRecord.meta.subagentMode
        const elapsedMs =
          summary.state === 'idle' || summary.state === 'error'
            ? Math.max(0, this.now() - latestRecord.turnStartedAtMs)
            : undefined

        this.emitChildLifecycleUpdate(
          parentSessionId,
          {
            childSessionId,
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
            ...(optTrimmedStr(summary.cwd) ?? latestRecord.meta.cwd
              ? { cwd: optTrimmedStr(summary.cwd) ?? latestRecord.meta.cwd }
              : {}),
            state: summary.state,
            ...(subagentMode ? { subagentMode } : {}),
            roleId: latestRecord.meta.roleId,
            ...(engine ? { engine } : {}),
            ...(optTrimmedStr(summary.model) ? { model: optTrimmedStr(summary.model) } : {}),
            ...(optTrimmedStr(summary.effort) ? { effort: optTrimmedStr(summary.effort) } : {}),
            canCancel: summary.subagentCanCancel ?? true,
            ...(summary.usage ? { usage: summary.usage } : {}),
            ...(summary.subagentTiming ? { subagentTiming: summary.subagentTiming } : {}),
            ...(summary.createdAtMs !== undefined
              ? { createdAtMs: summary.createdAtMs }
              : { createdAtMs: latestRecord.turnStartedAtMs }),
            ...(elapsedMs !== undefined ? { elapsedMs } : {}),
          },
          latestRecord,
          overrideKind,
        )

        if (!this.childLifecycleSyncDirty.has(childSessionId)) {
          break
        }
      }
    } finally {
      this.childLifecycleSyncInFlight.delete(childSessionId)
      this.childLifecycleSyncDirty.delete(childSessionId)
    }
  }

  private async inspectChildForWakeup(childSessionId: string): Promise<void> {
    if (this.disposed || this.drainPaused) return
    if (this.childInspectInFlight.has(childSessionId)) {
      this.childInspectDirty.add(childSessionId)
      return
    }
    this.childInspectInFlight.add(childSessionId)
    try {
      while (!this.disposed && !this.drainPaused) {
        this.childInspectDirty.delete(childSessionId)
        const record = this.trackedChildren.get(childSessionId)
        if (!record) break
        const parentSessionId = record.meta.parentSessionId
        if (!parentSessionId) break
        if (
          !record.armedForWakeup ||
          !record.notifyOnComplete ||
          record.consumedTurnEpoch >= record.turnEpoch ||
          record.cancelledByCallerTurnEpoch >= record.turnEpoch ||
          record.activeWaiters > 0
        ) {
          break
        }

        const parentMeta = this.getSessionMeta(parentSessionId)
        if (parentMeta?.origin === 'subagent' && parentMeta.subagentMode !== 'continuable') {
          break
        }

        const observedTurnEpoch = record.turnEpoch
        let summary: HostSessionSummary | null = null
        try {
          summary = await this.hostRuntime.getSessionSummary(childSessionId)
        } catch {
          summary = null
        }
        if (!summary || this.disposed || this.drainPaused) break

        // Re-check after await in case child was consumed, cancelled, or advanced to a new turn.
        const latestRecord = this.trackedChildren.get(childSessionId)
        if (
          !latestRecord ||
          latestRecord !== record ||
          latestRecord.turnEpoch !== observedTurnEpoch ||
          !latestRecord.armedForWakeup ||
          !latestRecord.notifyOnComplete ||
          latestRecord.consumedTurnEpoch >= observedTurnEpoch ||
          latestRecord.cancelledByCallerTurnEpoch >= observedTurnEpoch ||
          latestRecord.activeWaiters > 0
        ) {
          break
        }

        const latestParentSessionId = latestRecord.meta.parentSessionId
        if (!latestParentSessionId) break
        if (latestParentSessionId !== parentSessionId) {
          const latestParentMeta = this.getSessionMeta(latestParentSessionId)
          if (
            latestParentMeta?.origin === 'subagent' &&
            latestParentMeta.subagentMode !== 'continuable'
          ) {
            break
          }
        }

        const wakeupStatus = this.classifyChildSummaryForWakeup(latestRecord, summary)
        if (wakeupStatus) {
          if (wakeupStatus === 'completed' || wakeupStatus === 'error') {
            this.markChildCompleted(childSessionId, true)
            // Eagerly mirror artifacts into the parent store even if auto-wakeup is paused.
            await this.mirrorChildArtifacts({
              parentSessionId: latestParentSessionId,
              childSessionId,
              childRoleId: latestRecord.meta.roleId,
              outputPath: latestRecord.outputPath,
              callerCwd: latestRecord.callerCwd,
              allowOutsideWorkspace: latestRecord.allowOutsideWorkspace,
            }).catch(() => {})
          }

          // Re-check all invariants after async artifact mirroring before enqueueing.
          const afterMirrorRecord = this.trackedChildren.get(childSessionId)
          const finalParentSessionId = afterMirrorRecord?.meta.parentSessionId
          if (
            !this.disposed &&
            !this.drainPaused &&
            afterMirrorRecord === record &&
            finalParentSessionId &&
            afterMirrorRecord.turnEpoch === observedTurnEpoch &&
            afterMirrorRecord.armedForWakeup &&
            afterMirrorRecord.notifyOnComplete &&
            afterMirrorRecord.activeWaiters === 0 &&
            afterMirrorRecord.consumedTurnEpoch < observedTurnEpoch &&
            afterMirrorRecord.cancelledByCallerTurnEpoch < observedTurnEpoch
          ) {
            afterMirrorRecord.lastKnownState =
              wakeupStatus === 'waiting_permission'
                ? 'approval'
                : wakeupStatus === 'waiting_question'
                  ? 'question'
                  : wakeupStatus === 'error'
                    ? 'error'
                    : 'idle'
            afterMirrorRecord.lastActivityMs = this.now()
            const roleName = this.roleRegistry.getRole(afterMirrorRecord.meta.roleId)?.name
            const title =
              optTrimmedStr(summary.title) ??
              optTrimmedStr(afterMirrorRecord.lastTitle) ??
              optTrimmedStr(afterMirrorRecord.meta.subagentLabel)
            if (title) afterMirrorRecord.lastTitle = title
            const workId =
              optTrimmedStr(afterMirrorRecord.workId) ??
              optTrimmedStr(afterMirrorRecord.meta.workId) ??
              this.workBinder?.getBoundWorkIdIfOpen?.(childSessionId)
            this.emitChildLifecycleListener({
              kind: wakeupStatus,
              childSessionId,
              parentSessionId: finalParentSessionId,
              roleId: afterMirrorRecord.meta.roleId,
              ...(roleName ? { roleName } : {}),
              ...(title ? { title } : {}),
              ...(afterMirrorRecord.meta.cwd ? { cwd: afterMirrorRecord.meta.cwd } : {}),
              ...(afterMirrorRecord.meta.engine ? { engine: afterMirrorRecord.meta.engine } : {}),
              ...(workId ? { workId } : {}),
              ...(afterMirrorRecord.runId ? { runId: afterMirrorRecord.runId } : {}),
              status: wakeupStatus,
              turnEpoch: observedTurnEpoch,
              updatedAtMs: this.now(),
              ...(afterMirrorRecord.lastSummary ? { summary: afterMirrorRecord.lastSummary } : {}),
              ...(afterMirrorRecord.lastError ? { error: afterMirrorRecord.lastError } : {}),
            })
            const parentState = this.getOrCreateParentWakeupState(finalParentSessionId)
            parentState.pending.set(childSessionId, {
              childSessionId,
              role: afterMirrorRecord.meta.roleId,
              turnEpoch: observedTurnEpoch,
              status: wakeupStatus,
              updatedAtMs: this.now(),
              transientRetries: 0,
            })
            if (parentState.autoWakeupPaused) {
              await this.emitPassivePausedNotice(finalParentSessionId, parentState)
            } else {
              this.scheduleParentWakeupFlush(finalParentSessionId, this.wakeupCoalesceMs)
            }
          }
        }

        if (!this.childInspectDirty.has(childSessionId)) {
          break
        }
      }
    } finally {
      this.childInspectInFlight.delete(childSessionId)
      this.childInspectDirty.delete(childSessionId)
    }
  }

  private scheduleParentWakeupFlush(parentSessionId: string, delayMs: number): void {
    if (this.disposed || this.drainPaused) return
    const state = this.parentWakeupStates.get(parentSessionId)
    if (!state || state.autoWakeupPaused || state.pending.size === 0) return
    if (state.coalesceTimer !== undefined) return

    const effectiveDelay = Math.max(0, Math.floor(delayMs))
    const handle = this.scheduleTimeout(() => {
      state.coalesceTimer = undefined
      void this.flushParentWakeup(parentSessionId)
    }, effectiveDelay)
    unrefTimerHandle(handle)
    state.coalesceTimer = handle
  }

  private scheduleParentWakeupRetry(parentSessionId: string): void {
    if (this.disposed || this.drainPaused) return
    const state = this.parentWakeupStates.get(parentSessionId)
    if (!state || state.autoWakeupPaused || state.pending.size === 0) return
    if (state.retryTimer !== undefined) return

    const handle = this.scheduleTimeout(() => {
      state.retryTimer = undefined
      void this.flushParentWakeup(parentSessionId)
    }, this.wakeupBusyRetryMs)
    unrefTimerHandle(handle)
    state.retryTimer = handle
  }

  private pruneAndSnapshotPendingEntries(
    parentSessionId: string,
    state: ParentWakeupState,
  ): PendingWakeupEntry[] {
    const valid: PendingWakeupEntry[] = []
    for (const [childId, entry] of [...state.pending.entries()]) {
      const record = this.trackedChildren.get(childId)
      if (
        !record ||
        record.meta.parentSessionId !== parentSessionId ||
        !record.notifyOnComplete ||
        record.consumedTurnEpoch >= entry.turnEpoch ||
        record.cancelledByCallerTurnEpoch >= entry.turnEpoch
      ) {
        state.pending.delete(childId)
        continue
      }
      if (
        (entry.status === 'waiting_permission' || entry.status === 'waiting_question') &&
        record.notifiedWaitingTurnEpoch >= entry.turnEpoch
      ) {
        state.pending.delete(childId)
        continue
      }
      valid.push(entry)
    }
    return valid
  }

  private markWakeupEntriesDelivered(
    parentSessionId: string,
    state: ParentWakeupState,
    entries: readonly PendingWakeupEntry[],
  ): void {
    for (const entry of entries) {
      const record = this.trackedChildren.get(entry.childSessionId)
      if (record && record.meta.parentSessionId === parentSessionId) {
        if (entry.status === 'completed' || entry.status === 'error') {
          if (entry.turnEpoch > record.consumedTurnEpoch) {
            record.consumedTurnEpoch = entry.turnEpoch
          }
        } else if (entry.turnEpoch > record.notifiedWaitingTurnEpoch) {
          record.notifiedWaitingTurnEpoch = entry.turnEpoch
        }
      }
      const cur = state.pending.get(entry.childSessionId)
      if (cur && cur.turnEpoch === entry.turnEpoch && cur.status === entry.status) {
        state.pending.delete(entry.childSessionId)
      }
    }
  }

  private async emitPassivePausedNotice(
    parentSessionId: string,
    state: ParentWakeupState,
  ): Promise<void> {
    if (this.disposed || typeof this.hostRuntime.emitSystemNotice !== 'function') return
    const entries = this.pruneAndSnapshotPendingEntries(parentSessionId, state)
    if (entries.length === 0) return

    const newKeys: string[] = []
    for (const entry of entries) {
      const key = `${entry.childSessionId}:${entry.turnEpoch}:${entry.status}`
      if (!state.passiveNoticeKeys.has(key)) {
        newKeys.push(key)
      }
    }
    if (newKeys.length === 0) return
    for (const key of newKeys) {
      state.passiveNoticeKeys.add(key)
    }

    const reasonText = '会话已由用户停止'
    const summaryLines = entries.map(
      (entry, idx) => `${idx + 1}. [${entry.role}] ${entry.childSessionId} -> ${entry.status}`,
    )
    const detail = [
      `后台有 ${entries.length} 个子代理状态已更新（自动唤醒已暂停：${reasonText}）：`,
      ...summaryLines,
      '结果与产物已保留；你发送下一条消息时会自动同步给助手，也可随时通过 agent_status 查看详情。',
    ].join('\n')

    try {
      await this.hostRuntime.emitSystemNotice(parentSessionId, {
        detail,
        senderSessionId: entries[0]?.childSessionId,
      })
    } catch {
      // Passive notice is best-effort only.
    }
  }

  private async buildWakeupNotificationPayload(
    parentSessionId: string,
    entries: readonly PendingWakeupEntry[],
    deliveryMode: 'wakeup' | 'piggyback',
  ): Promise<DelegationWakeupNotificationInput> {
    const perChildReplyBudget = Math.max(
      256,
      Math.min(
        MAX_WAKEUP_CHILD_REPLY_BYTES,
        Math.floor((this.maxJsonBytes - 1_536) / Math.max(1, entries.length)),
      ),
    )

    const blocks: string[] = []
    const displayLines: string[] = []

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!
      const record = this.trackedChildren.get(entry.childSessionId)
      let replyText = ''
      let artifactsCount = 0
      let copiedToPath: string | undefined = record?.copiedToPath

      if (entry.status === 'completed' || entry.status === 'error') {
        const [eventsResp, mirrored] = await Promise.all([
          this.hostRuntime
            .getSessionEvents({ sessionId: entry.childSessionId, sinceSeq: 0, waitMs: 0 })
            .catch(() => null),
          this.mirrorChildArtifacts({
            parentSessionId,
            childSessionId: entry.childSessionId,
            childRoleId: entry.role,
            outputPath: record?.outputPath,
            callerCwd: record?.callerCwd,
            allowOutsideWorkspace: record?.allowOutsideWorkspace ?? false,
          }).catch(() => ({ artifacts: [] as readonly CompactArtifactRef[], warnings: [] })),
        ])
        replyText = eventsResp ? extractLastAssistantReply(eventsResp.events) : ''
        artifactsCount = mirrored.artifacts.length
        copiedToPath = ('copiedToPath' in mirrored ? mirrored.copiedToPath : undefined) ?? copiedToPath
      }

      const header = `${i + 1}. child_session_id: ${entry.childSessionId} | role: ${entry.role} | status: ${entry.status}${
        artifactsCount > 0 ? ` | artifacts: ${artifactsCount}` : ''
      }${copiedToPath ? ` | copied_to: ${copiedToPath}` : ''}`
      displayLines.push(header)

      const itemLines: string[] = [header]
      if (entry.status === 'waiting_permission' || entry.status === 'waiting_question') {
        itemLines.push(
          `   Action needed: child is blocked on ${entry.status}; inform the human or inspect via agent_status.`,
        )
      } else if (replyText.length > 0) {
        const safeReplyText = sanitizeNotificationEmbeddedTags(replyText)
        const sliced = sliceUtf8ByByteRange(safeReplyText, 0, perChildReplyBudget)
        itemLines.push(
          `   Reply (${sliced.offset}..${sliced.nextOffset}/${sliced.totalBytes} bytes): ${sliced.slice}`,
        )
        if (sliced.hasMore) {
          itemLines.push(
            `   (Truncated; call agent_status({ child_session_id: "${entry.childSessionId}", offset: ${sliced.nextOffset} }) to read the rest.)`,
          )
        }
      } else if (entry.error) {
        itemLines.push(`   Error: ${sanitizeNotificationEmbeddedTags(entry.error)}`)
      }
      blocks.push(itemLines.join('\n'))
    }

    const modeAttr = deliveryMode === 'piggyback' ? ' mode="piggyback"' : ''
    const intro =
      deliveryMode === 'piggyback'
        ? 'Pending background delegated child update(s) delivered alongside this user turn:'
        : 'Background delegated child update(s) received automatically by Metis Host:'
    const guidance =
      deliveryMode === 'piggyback'
        ? 'Incorporate relevant updates above while answering the user message below.'
        : 'Review the child update(s), advance Work/delegation if needed, and report to the human only what requires attention or is ready for review.'

    const openTag = `<METIS_CHILD_NOTIFICATION count="${entries.length}"${modeAttr}>`
    const closeTag = '</METIS_CHILD_NOTIFICATION>'
    const innerRaw = [intro, '', ...blocks, '', guidance].join('\n')
    const envelopeOverhead = Buffer.byteLength(`${openTag}\n\n${closeTag}`, 'utf8')
    const innerBudget = Math.max(64, this.maxJsonBytes - envelopeOverhead)
    const innerSafe = truncateUtf8ToBytes(innerRaw, innerBudget)
    const text = `${openTag}\n${innerSafe}\n${closeTag}`
    const displayHeader =
      deliveryMode === 'piggyback'
        ? `同步了 ${entries.length} 条后台子代理结果：`
        : `收到 ${entries.length} 条后台子代理完成通知：`
    const displayText = truncateUtf8ToBytes(
      [displayHeader, ...displayLines].join('\n'),
      Math.min(4_096, this.maxJsonBytes),
    )

    return {
      text,
      displayText,
      childSessionIds: entries.map((e) => e.childSessionId),
      ...(entries[0]?.childSessionId ? { senderSessionId: entries[0].childSessionId } : {}),
    }
  }

  private async flushParentWakeup(parentSessionId: string): Promise<void> {
    if (this.disposed || this.drainPaused) return
    const state = this.parentWakeupStates.get(parentSessionId)
    if (!state || state.flushInFlight || state.autoWakeupPaused) return
    state.flushInFlight = true

    let needsImmediateReflush = false
    try {
      const entries = this.pruneAndSnapshotPendingEntries(parentSessionId, state)
      if (entries.length === 0) return

      let parentSummary: HostSessionSummary | null = null
      try {
        parentSummary = await this.hostRuntime.getSessionSummary(parentSessionId)
      } catch {
        parentSummary = null
      }

      if (!parentSummary || parentSummary.archived || parentSummary.state === 'error') {
        this.clearParentWakeupTimers(state)
        state.pending.clear()
        return
      }
      if (parentSummary.origin === 'subagent' && parentSummary.subagentMode !== 'continuable') {
        this.clearParentWakeupTimers(state)
        state.pending.clear()
        return
      }
      if (isActiveSessionState(parentSummary.state)) {
        this.scheduleParentWakeupRetry(parentSessionId)
        return
      }

      const payload = await this.buildWakeupNotificationPayload(parentSessionId, entries, 'wakeup')

      // Re-verify exact pending snapshot (including status upgrades and prunes) after async reads.
      if (this.disposed || this.drainPaused || state.autoWakeupPaused) return
      const latestPending = this.pruneAndSnapshotPendingEntries(parentSessionId, state)
      const stillValid = latestPending.filter((cur) =>
        entries.some(
          (snap) =>
            snap.childSessionId === cur.childSessionId &&
            snap.turnEpoch === cur.turnEpoch &&
            snap.status === cur.status,
        ),
      )
      if (stillValid.length === 0) return
      if (stillValid.length !== entries.length) {
        // An entry upgraded status (e.g. waiting_permission -> completed) or was consumed/cancelled
        // mid-build; abort this stale payload so `finally` re-flushes immediately with fresh data.
        needsImmediateReflush = true
        return
      }

      const previousConsumed = new Map<string, { consumed: number; waiting: number }>()
      for (const entry of stillValid) {
        const rec = this.trackedChildren.get(entry.childSessionId)
        if (rec) {
          previousConsumed.set(entry.childSessionId, {
            consumed: rec.consumedTurnEpoch,
            waiting: rec.notifiedWaitingTurnEpoch,
          })
        }
      }

      this.markWakeupEntriesDelivered(parentSessionId, state, stillValid)

      let rolledBack = false
      const rollbackDelivery = (): void => {
        if (rolledBack || this.disposed || this.drainPaused) return
        rolledBack = true
        const parentsToRetry = new Set<string>()
        for (const entry of stillValid) {
          const prev = previousConsumed.get(entry.childSessionId)
          const rec = this.trackedChildren.get(entry.childSessionId)
          if (!rec) continue
          if (prev) {
            rec.consumedTurnEpoch = prev.consumed
            rec.notifiedWaitingTurnEpoch = prev.waiting
          }
          const targetParentId = rec.meta.parentSessionId
          if (!targetParentId) continue
          const targetState = this.getOrCreateParentWakeupState(targetParentId)
          if (entry.transientRetries < MAX_WAKEUP_TRANSIENT_RETRIES) {
            entry.transientRetries += 1
            targetState.pending.set(entry.childSessionId, entry)
            if (!targetState.autoWakeupPaused) {
              parentsToRetry.add(targetParentId)
            }
          }
        }
        if (!this.disposed && !this.drainPaused) {
          for (const retryParentId of parentsToRetry) {
            this.scheduleParentWakeupRetry(retryParentId)
          }
        }
      }

      try {
        if (typeof this.hostRuntime.sendWakeupNotification === 'function') {
          await this.hostRuntime.sendWakeupNotification(parentSessionId, {
            ...payload,
            onAsyncFailure: rollbackDelivery,
          })
        } else {
          await this.hostRuntime.sendPrompt(parentSessionId, payload.text)
        }
      } catch {
        rollbackDelivery()
      }
    } finally {
      state.flushInFlight = false
      // If more children arrived or snapshot changed while flushing, schedule the next pass.
      if (
        !this.disposed &&
        !this.drainPaused &&
        !state.autoWakeupPaused &&
        state.pending.size > 0 &&
        !state.coalesceTimer &&
        !state.retryTimer
      ) {
        this.scheduleParentWakeupFlush(
          parentSessionId,
          needsImmediateReflush ? 0 : this.wakeupCoalesceMs,
        )
      }
    }
  }

  private reserveInFlightSpawn(parentSessionId: string): number {
    const next = (this.inFlightSpawnsByParent.get(parentSessionId) ?? 0) + 1
    this.inFlightSpawnsByParent.set(parentSessionId, next)
    return next
  }

  private releaseInFlightSpawn(parentSessionId: string): void {
    const current = this.inFlightSpawnsByParent.get(parentSessionId) ?? 0
    if (current <= 1) {
      this.inFlightSpawnsByParent.delete(parentSessionId)
    } else {
      this.inFlightSpawnsByParent.set(parentSessionId, current - 1)
    }
  }

  private trackChildRecord(childSessionId: string, record: TrackedChildRecord): void {
    if (this.trackedChildren.has(childSessionId)) {
      this.trackedChildren.delete(childSessionId)
    }
    while (this.trackedChildren.size >= this.maxTrackedChildren) {
      let evictKey: string | undefined
      for (const [key, entry] of this.trackedChildren) {
        if (entry.completed) {
          evictKey = key
          break
        }
      }
      if (evictKey === undefined) {
        evictKey = this.trackedChildren.keys().next().value
      }
      if (evictKey === undefined) break
      this.trackedChildren.delete(evictKey)
    }
    this.trackedChildren.set(childSessionId, record)
  }

  private markChildCompleted(childSessionId: string, completed: boolean): void {
    const existing = this.trackedChildren.get(childSessionId)
    if (!existing) return
    existing.completed = completed
    // Refresh recency order in Map (LRU).
    this.trackedChildren.delete(childSessionId)
    this.trackedChildren.set(childSessionId, existing)
  }

  private getSessionMeta(sessionId: string): DelegationSessionMeta | undefined {
    return (
      this.sessionMetaStore.getSessionMeta(sessionId) ??
      this.trackedChildren.get(sessionId)?.meta
    )
  }

  private async resolveCallerMeta(
    ctx: MetisDelegationNativeToolCallContext,
  ): Promise<
    | { readonly ok: true; readonly meta: DelegationSessionMeta }
    | { readonly ok: false; readonly error: string }
  > {
    const existing = this.getSessionMeta(ctx.sessionId)
    if (existing) {
      return { ok: true, meta: existing }
    }

    let summary: HostSessionSummary | null = null
    try {
      summary = await this.hostRuntime.getSessionSummary(ctx.sessionId)
    } catch {
      summary = null
    }

    if (summary?.origin === 'subagent') {
      const recoveredRoleId = optTrimmedStr(summary.roleId)
      const recoveredDepth = summary.delegationDepth
      if (
        !recoveredRoleId ||
        !isValidRoleId(recoveredRoleId) ||
        typeof recoveredDepth !== 'number' ||
        !Number.isInteger(recoveredDepth) ||
        recoveredDepth < 1
      ) {
        return {
          ok: false,
          error: `Unable to verify delegated subagent metadata (roleId/delegationDepth) for session "${ctx.sessionId}"`,
        }
      }
      const recoveredParentId = optTrimmedStr(summary.parentSessionId)
      const recoveredEngine = optTrimmedStr(summary.engineId) ?? optTrimmedStr(summary.provider)
      const recoveredCwd = optTrimmedStr(summary.cwd) ?? ctx.cwd
      return {
        ok: true,
        meta: {
          sessionId: ctx.sessionId,
          roleId: recoveredRoleId,
          ...(recoveredCwd !== undefined ? { cwd: recoveredCwd } : {}),
          ...(recoveredEngine !== undefined ? { engine: recoveredEngine } : {}),
          origin: 'subagent',
          ...(recoveredParentId !== undefined ? { parentSessionId: recoveredParentId } : {}),
          ...(summary.subagentMode !== undefined ? { subagentMode: summary.subagentMode } : {}),
          ...(summary.subagentLabel !== undefined ? { subagentLabel: summary.subagentLabel } : {}),
          ...(summary.subagentName !== undefined ? { subagentName: summary.subagentName } : {}),
          delegationDepth: recoveredDepth,
        },
      }
    }

    if (summary) {
      const recoveredRoleId = optTrimmedStr(summary.roleId)
      if (recoveredRoleId && !isValidRoleId(recoveredRoleId)) {
        return {
          ok: false,
          error: `Caller session role "${recoveredRoleId}" is invalid`,
        }
      }
      const recoveredParentId = optTrimmedStr(summary.parentSessionId)
      if (
        recoveredParentId !== undefined &&
        (typeof summary.delegationDepth !== 'number' ||
          !Number.isInteger(summary.delegationDepth) ||
          summary.delegationDepth < 1)
      ) {
        return {
          ok: false,
          error: `Unable to verify delegation depth for child session "${ctx.sessionId}"`,
        }
      }
      const recoveredEngine = optTrimmedStr(summary.engineId) ?? optTrimmedStr(summary.provider)
      const recoveredCwd = optTrimmedStr(summary.cwd) ?? ctx.cwd
      return {
        ok: true,
        meta: {
          sessionId: ctx.sessionId,
          roleId: recoveredRoleId ? resolveCanonicalRoleId(recoveredRoleId) : DEFAULT_METIS_ROLE_ID,
          ...(recoveredCwd !== undefined ? { cwd: recoveredCwd } : {}),
          ...(recoveredEngine !== undefined ? { engine: recoveredEngine } : {}),
          ...(summary.origin === 'sidecar' ? { origin: 'sidecar' as const } : {}),
          ...(recoveredParentId !== undefined ? { parentSessionId: recoveredParentId } : {}),
          delegationDepth:
            typeof summary.delegationDepth === 'number' &&
            Number.isInteger(summary.delegationDepth) &&
            summary.delegationDepth >= 0
              ? summary.delegationDepth
              : 0,
        },
      }
    }

    return {
      ok: true,
      meta: {
        sessionId: ctx.sessionId,
        roleId: DEFAULT_METIS_ROLE_ID,
        ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
        delegationDepth: 0,
      },
    }
  }

  private listOwnedChildMetas(parentSessionId: string): DelegationSessionMeta[] {
    const byId = new Map<string, DelegationSessionMeta>()
    for (const item of this.sessionMetaStore.listChildSessions(parentSessionId)) {
      byId.set(item.sessionId, item)
    }
    for (const record of this.trackedChildren.values()) {
      if (record.meta.parentSessionId === parentSessionId && !byId.has(record.meta.sessionId)) {
        byId.set(record.meta.sessionId, record.meta)
      }
    }
    return [...byId.values()]
  }

  private async resolveCallerAncestorDepth(callerMeta: DelegationSessionMeta): Promise<
    | {
        readonly ok: true
        readonly ancestorHops: number
        readonly ancestorMaxDepthCeiling?: number
      }
    | {
        readonly ok: false
        readonly error: string
      }
  > {
    const visited = new Set<string>([callerMeta.sessionId])
    let currentMeta: DelegationSessionMeta | undefined = callerMeta
    let hops = 0
    let ancestorMaxDepthCeiling: number | undefined

    while (hops < MAX_ANCESTOR_HOPS) {
      const parentId = optTrimmedStr(currentMeta?.parentSessionId)
      if (!parentId) {
        return {
          ok: true,
          ancestorHops: hops,
          ...(ancestorMaxDepthCeiling !== undefined ? { ancestorMaxDepthCeiling } : {}),
        }
      }
      if (visited.has(parentId)) {
        return {
          ok: false,
          error: `Delegation parent chain cycle detected involving session "${parentId}"`,
        }
      }
      visited.add(parentId)
      hops += 1

      let parentMeta = this.getSessionMeta(parentId)
      if (!parentMeta) {
        const parentSummary = await this.hostRuntime.getSessionSummary(parentId).catch(() => null)
        if (parentSummary) {
          const parentRoleId = optTrimmedStr(parentSummary.roleId)
          if (parentRoleId && isValidRoleId(parentRoleId)) {
            parentMeta = {
              sessionId: parentId,
              roleId: parentRoleId,
              ...(optTrimmedStr(parentSummary.parentSessionId) !== undefined
                ? { parentSessionId: optTrimmedStr(parentSummary.parentSessionId) }
                : {}),
              ...(parentSummary.origin === 'subagent' ? { origin: 'subagent' } : {}),
              ...(typeof parentSummary.delegationDepth === 'number'
                ? { delegationDepth: parentSummary.delegationDepth }
                : {}),
            }
          }
        }
      }

      if (!parentMeta) {
        return {
          ok: true,
          ancestorHops: hops,
          ...(ancestorMaxDepthCeiling !== undefined ? { ancestorMaxDepthCeiling } : {}),
        }
      }

      const ancestorRole = this.roleRegistry.getRole(parentMeta.roleId)
      const ancestorMaxDepth = ancestorRole
        ? (ancestorRole.delegation?.maxDepth ?? this.defaultMaxDepth)
        : 0
      ancestorMaxDepthCeiling =
        ancestorMaxDepthCeiling === undefined
          ? ancestorMaxDepth
          : Math.min(ancestorMaxDepthCeiling, ancestorMaxDepth)

      currentMeta = parentMeta
    }

    return {
      ok: false,
      error: `Delegation parent chain exceeded maximum traversal bound (${MAX_ANCESTOR_HOPS})`,
    }
  }

  private resolveTimeoutMs(rawTimeout: unknown):
    | { readonly ok: true; readonly timeoutMs: number }
    | { readonly ok: false; readonly error: string } {
    if (rawTimeout === undefined) {
      return { ok: true, timeoutMs: this.defaultWaitTimeoutMs }
    }
    if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
      return {
        ok: false,
        error: 'Invalid timeout_ms: expected a positive finite number',
      }
    }
    const clamped = Math.max(
      MIN_WAIT_TIMEOUT_MS,
      Math.min(this.maxWaitTimeoutMs, Math.floor(rawTimeout)),
    )
    return { ok: true, timeoutMs: clamped }
  }

  private resolveSoftWaitMs(rawWaitMs: unknown):
    | { readonly ok: true; readonly waitMs: number; readonly explicit: boolean }
    | { readonly ok: false; readonly error: string } {
    if (rawWaitMs === undefined) {
      return { ok: true, waitMs: 0, explicit: false }
    }
    if (
      typeof rawWaitMs !== 'number' ||
      !Number.isFinite(rawWaitMs) ||
      !Number.isInteger(rawWaitMs) ||
      rawWaitMs < 0
    ) {
      return {
        ok: false,
        error: 'Invalid wait_ms: expected a non-negative integer',
      }
    }
    return {
      ok: true,
      waitMs: Math.min(this.maxSoftWaitMs, rawWaitMs),
      explicit: true,
    }
  }

  private resolveOffset(rawOffset: unknown):
    | { readonly ok: true; readonly offset?: number }
    | { readonly ok: false; readonly error: string } {
    if (rawOffset === undefined) {
      return { ok: true }
    }
    if (
      typeof rawOffset !== 'number' ||
      !Number.isFinite(rawOffset) ||
      !Number.isInteger(rawOffset) ||
      rawOffset < 0
    ) {
      return {
        ok: false,
        error: 'Invalid offset: expected a non-negative integer',
      }
    }
    return { ok: true, offset: rawOffset }
  }

  private resolveLimitBytes(rawLimitBytes: unknown):
    | { readonly ok: true; readonly limitBytes?: number }
    | { readonly ok: false; readonly error: string } {
    if (rawLimitBytes === undefined) {
      return { ok: true }
    }
    if (
      typeof rawLimitBytes !== 'number' ||
      !Number.isFinite(rawLimitBytes) ||
      !Number.isInteger(rawLimitBytes) ||
      rawLimitBytes < 1
    ) {
      return {
        ok: false,
        error: 'Invalid limit_bytes: expected a positive integer',
      }
    }
    return { ok: true, limitBytes: Math.min(this.maxJsonBytes, rawLimitBytes) }
  }

  private waitForAnySessionChange(
    sessionIds: readonly string[],
    waitMs: number,
    signal: AbortSignal | undefined,
  ): Promise<'notified' | 'timeout' | 'aborted'> {
    if (signal?.aborted) return Promise.resolve('aborted')
    const clampedMs = Math.max(0, Math.floor(waitMs))
    if (clampedMs <= 0 || sessionIds.length === 0) return Promise.resolve('timeout')

    if (!this.eventBus) {
      const pauseMs = Math.min(this.pollWaitMs, clampedMs)
      return sleepInterruptible(pauseMs, signal).then((r) =>
        r === 'aborted' ? 'aborted' : 'timeout',
      )
    }

    const watched = new Set(sessionIds)
    return new Promise<'notified' | 'timeout' | 'aborted'>((resolvePromise) => {
      let settled = false
      let timer: unknown = null
      let detach: (() => void) | undefined

      const cleanup = (): void => {
        if (timer !== null) {
          const handle = timer
          timer = null
          this.cancelTimeout(handle)
        }
        if (detach) {
          const fn = detach
          detach = undefined
          fn()
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const settle = (result: 'notified' | 'timeout' | 'aborted'): void => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise(result)
      }

      const onAbort = (): void => settle('aborted')

      detach = this.eventBus!.subscribe((sid) => {
        if (watched.has(sid)) {
          settle('notified')
        }
      })

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          settle('aborted')
          return
        }
      }

      timer = this.scheduleTimeout(() => {
        timer = null
        settle('timeout')
      }, clampedMs)
      unrefTimerHandle(timer)
    })
  }

  private resolveValidRegisteredWorkspaces(
    canonicalMetisHome: string | undefined,
    canonicalHomeDir: string | undefined,
  ): string[] {
    const rawPaths = this.listRegisteredWorkspacePaths?.() ?? []
    const valid: string[] = []
    const seenCmp = new Set<string>()
    for (const raw of rawPaths) {
      if (typeof raw !== 'string' || raw.includes('\0')) continue
      const trimmed = raw.trim()
      if (!trimmed) continue
      const isTilde = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      if (!isAbsolute(trimmed) && !isTilde) continue
      const expanded = expandHostCwd(trimmed, this.homeDir)
      if (!expanded || expanded.includes('\0') || !isAbsolute(expanded)) continue
      const canonicalWs = resolveCanonicalPath(resolve(expanded))
      if (!canonicalWs) continue
      if (isFilesystemRootPath(canonicalWs)) continue
      if (
        canonicalHomeDir &&
        normalizePathForCompare(canonicalWs) === normalizePathForCompare(canonicalHomeDir)
      ) {
        continue
      }
      if (
        canonicalMetisHome &&
        (isEqualOrInsideDir(canonicalMetisHome, canonicalWs) ||
          isEqualOrInsideDir(canonicalWs, canonicalMetisHome))
      ) {
        continue
      }
      try {
        if (!statSync(canonicalWs).isDirectory()) continue
      } catch {
        continue
      }
      const cmp = normalizePathForCompare(canonicalWs)
      if (seenCmp.has(cmp)) continue
      seenCmp.add(cmp)
      valid.push(canonicalWs)
    }
    return valid
  }

  private resolveChildCwd(
    requestedCwd: string | undefined,
    callerCwd: string | undefined,
    cwdPolicy: ChildCwdPolicy,
  ):
    | { readonly ok: true; readonly cwd?: string }
    | { readonly ok: false; readonly error: string } {
    if (cwdPolicy === 'registered_workspaces') {
      const canonicalMetisHome = resolveCanonicalPath(
        expandHostCwd(this.metisHome, this.homeDir),
      )
      if (!canonicalMetisHome) {
        return {
          ok: false,
          error: `Unable to resolve canonical METIS_HOME "${this.metisHome}" (fail-closed)`,
        }
      }
      const effectiveHomeDir = this.homeDir ?? homedir()
      const canonicalHomeDir =
        resolveCanonicalPath(expandHostCwd(effectiveHomeDir, this.homeDir)) ??
        resolve(effectiveHomeDir)

      // 1. Reject omitted cwd when caller is in an internal control path or inside $METIS_HOME.
      let candidateCwdRaw: string
      if (requestedCwd === undefined) {
        const callerResolved = callerCwd
          ? (resolveCanonicalPath(expandHostCwd(callerCwd, this.homeDir)) ??
            resolve(expandHostCwd(callerCwd, this.homeDir)))
          : undefined
        const inNeutralRoot =
          !callerResolved ||
          isMetisInternalControlPath(callerResolved, this.metisHome) ||
          isEqualOrInsideDir(canonicalMetisHome, callerResolved)
        if (inNeutralRoot) {
          const validWorkspaces = this.resolveValidRegisteredWorkspaces(
            canonicalMetisHome,
            canonicalHomeDir,
          )
          const hint =
            validWorkspaces.length > 0
              ? `Registered workspaces: ${validWorkspaces.join(', ')}`
              : 'No registered workspaces are currently configured.'
          return {
            ok: false,
            error: `Cross-workspace delegation requires an explicit registered cwd when spawning from an internal root. ${hint}`,
          }
        }
        // Non-neutral callerCwd must still pass Steps 2-5 blacklist/whitelist validation.
        candidateCwdRaw = callerCwd!
      } else {
        candidateCwdRaw = requestedCwd
      }

      // 2. Reject empty, NUL-byte, or relative paths.
      if (candidateCwdRaw.includes('\0') || candidateCwdRaw.trim().length === 0) {
        return {
          ok: false,
          error: `Invalid child cwd "${candidateCwdRaw}": path must be non-empty and contain no NUL bytes`,
        }
      }
      const trimmed = candidateCwdRaw.trim()
      const isTilde = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      if (!isAbsolute(trimmed) && !isTilde) {
        return {
          ok: false,
          error: `Cross-workspace delegation requires an absolute or ~-prefixed cwd path (got "${candidateCwdRaw}")`,
        }
      }

      // 3. Resolve canonical realpath (symlink loop fail-closed) and verify directory exists.
      const expanded = expandHostCwd(trimmed, this.homeDir)
      if (!expanded || expanded.includes('\0') || !isAbsolute(expanded)) {
        return {
          ok: false,
          error: `Unable to expand child cwd "${candidateCwdRaw}" to an absolute path`,
        }
      }
      const canonicalChild = resolveCanonicalPath(resolve(expanded))
      if (!canonicalChild) {
        return {
          ok: false,
          error: `Unable to resolve canonical child cwd "${candidateCwdRaw}" (fail-closed)`,
        }
      }
      let isDir = false
      try {
        isDir = statSync(canonicalChild).isDirectory()
      } catch {
        isDir = false
      }
      if (!isDir) {
        return {
          ok: false,
          error: `Requested child cwd "${candidateCwdRaw}" does not exist or is not a directory`,
        }
      }

      // 4. Hard blacklist BEFORE whitelist: filesystem root, $HOME root, and ANY overlap with $METIS_HOME.
      if (isFilesystemRootPath(canonicalChild)) {
        return {
          ok: false,
          error: `Requested child cwd "${candidateCwdRaw}" is forbidden (filesystem root)`,
        }
      }
      if (normalizePathForCompare(canonicalChild) === normalizePathForCompare(canonicalHomeDir)) {
        return {
          ok: false,
          error: `Requested child cwd "${candidateCwdRaw}" is forbidden (user home root)`,
        }
      }
      if (
        isEqualOrInsideDir(canonicalMetisHome, canonicalChild) ||
        isEqualOrInsideDir(canonicalChild, canonicalMetisHome)
      ) {
        return {
          ok: false,
          error: `Requested child cwd "${candidateCwdRaw}" is forbidden (overlaps METIS_HOME "${canonicalMetisHome}")`,
        }
      }

      // 5. Whitelist match against valid registered workspace roots (skipping any inside $METIS_HOME).
      const validWorkspaces = this.resolveValidRegisteredWorkspaces(
        canonicalMetisHome,
        canonicalHomeDir,
      )
      const matched = validWorkspaces.some((wsRoot) =>
        isEqualOrInsideDir(wsRoot, canonicalChild),
      )
      if (!matched) {
        const hint =
          validWorkspaces.length > 0
            ? `Registered workspaces: ${validWorkspaces.join(', ')}`
            : 'No registered workspaces are currently configured.'
        return {
          ok: false,
          error: `Requested child cwd "${candidateCwdRaw}" is outside registered workspaces. ${hint}`,
        }
      }

      return { ok: true, cwd: canonicalChild }
    }

    const allowOutsideWorkspace = cwdPolicy === 'unrestricted'
    if (requestedCwd === undefined) {
      return { ok: true, ...(callerCwd !== undefined ? { cwd: callerCwd } : {}) }
    }

    const expanded = expandHostCwd(requestedCwd, this.homeDir)
    let canonicalCallerCwd: string | undefined
    if (callerCwd !== undefined) {
      canonicalCallerCwd = resolveCanonicalPath(expandHostCwd(callerCwd, this.homeDir))
      if (!canonicalCallerCwd && !allowOutsideWorkspace) {
        return {
          ok: false,
          error: `Unable to resolve caller workspace directory "${callerCwd}"`,
        }
      }
    } else if (!allowOutsideWorkspace) {
      return {
        ok: false,
        error: 'Explicit cwd override requires a caller workspace unless sandbox is unrestricted',
      }
    }

    let candidate: string
    if (isAbsolute(expanded)) {
      candidate = resolve(expanded)
    } else if (canonicalCallerCwd) {
      candidate = resolve(canonicalCallerCwd, expanded)
    } else {
      return {
        ok: false,
        error: 'Relative cwd override requires a caller workspace directory',
      }
    }

    const canonicalChild = resolveCanonicalPath(candidate)
    if (!canonicalChild) {
      return {
        ok: false,
        error: `Unable to resolve canonical child cwd "${requestedCwd}"`,
      }
    }

    if (
      !allowOutsideWorkspace &&
      canonicalCallerCwd &&
      !isEqualOrInsideDir(canonicalCallerCwd, canonicalChild)
    ) {
      return {
        ok: false,
        error: `Requested child cwd "${requestedCwd}" escapes caller workspace "${canonicalCallerCwd}"`,
      }
    }

    return { ok: true, cwd: canonicalChild }
  }

  private async mirrorChildArtifacts(params: {
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly childRoleId?: string
    readonly outputPath?: string
    readonly callerCwd?: string
    readonly allowOutsideWorkspace: boolean
  }): Promise<{
    readonly artifacts: readonly CompactArtifactRef[]
    readonly copiedToPath?: string
    readonly warnings: readonly string[]
  }> {
    if (
      typeof this.hostRuntime.listSessionArtifacts !== 'function' ||
      typeof this.hostRuntime.readSessionArtifact !== 'function'
    ) {
      return { artifacts: [], warnings: [] }
    }

    let listResp: HostSessionArtifactsResponse
    try {
      listResp = await this.hostRuntime.listSessionArtifacts(params.childSessionId)
    } catch (err) {
      return {
        artifacts: [],
        warnings: [
          `Failed to list artifacts for child session "${params.childSessionId}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        ],
      }
    }

    if (!listResp.artifacts || listResp.artifacts.length === 0) {
      return { artifacts: [], warnings: [] }
    }

    const readSource = this.hostRuntime.readSessionArtifact.bind(this.hostRuntime)
    const mirrorRes = await this.fileArtifactStore.mirrorArtifactsFromSession({
      targetSessionId: params.parentSessionId,
      sourceArtifacts: listResp.artifacts,
      readSourceArtifact: async (artifact) => {
        const readResp = await readSource(params.childSessionId, {
          artifactId: artifact.id,
          relativePath: artifact.relativePath,
        })
        return readResp?.content ?? null
      },
      originChildSessionId: params.childSessionId,
      ...(params.childRoleId !== undefined ? { originRoleId: params.childRoleId } : {}),
      ...(params.outputPath !== undefined ? { copyToWorkspaceOutputPath: params.outputPath } : {}),
      ...(params.callerCwd !== undefined ? { workspaceCwd: params.callerCwd } : {}),
      allowOutsideWorkspace: params.allowOutsideWorkspace,
    })

    if (mirrorRes.newlyMirrored.length > 0 && typeof this.hostRuntime.emitArtifactUpdate === 'function') {
      const updatedParentArtifacts = await this.fileArtifactStore.listArtifacts(
        params.parentSessionId,
      )
      this.hostRuntime.emitArtifactUpdate(params.parentSessionId, updatedParentArtifacts)
    }

    const tracked = this.trackedChildren.get(params.childSessionId)
    if (tracked && mirrorRes.copiedToPath) {
      tracked.copiedToPath = mirrorRes.copiedToPath
    }

    return {
      artifacts: mirrorRes.mirrored.map(toCompactArtifactRef),
      ...(mirrorRes.copiedToPath !== undefined ? { copiedToPath: mirrorRes.copiedToPath } : {}),
      warnings: mirrorRes.warnings,
    }
  }

  private async withCallerTurnParked<T>(
    callerSessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const unpark = this.hostRuntime.parkSessionTurn?.(callerSessionId)
    try {
      return await fn()
    } finally {
      unpark?.()
    }
  }

  private async waitForChildTurnCompletion(
    childSessionId: string,
    sinceSeq: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    waitMode: 'hard_wait' | 'soft_wait' = 'hard_wait',
  ): Promise<WaitTurnOutcome> {
    const record = this.trackedChildren.get(childSessionId)
    if (record) {
      record.activeWaiters += 1
    }

    const deadlineMs = this.now() + timeoutMs
    let cursorSeq = sinceSeq
    let lastAssistantMessage: string | undefined
    let assistantDeltaChunks: string[] = []
    let sawTurnRunning = false
    let sawAssistantOutput = false
    let lastObservedState: HostSessionState | undefined

    const currentReply = (): string => {
      if (assistantDeltaChunks.length > 0) return assistantDeltaChunks.join('')
      return lastAssistantMessage ?? ''
    }

    try {
      while (true) {
        if (signal?.aborted) {
          if (waitMode === 'hard_wait') {
            await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
            return {
              status: 'cancelled',
              reply: currentReply(),
              error: `Wait cancelled while waiting for child session "${childSessionId}"`,
            }
          }
          return {
            status: 'running',
            reply: currentReply(),
          }
        }

        const pollStartedAt = this.now()
        const remainingMs = deadlineMs - pollStartedAt
        if (remainingMs <= 0) {
          if (waitMode === 'soft_wait') {
            return {
              status: 'running',
              reply: '',
            }
          }
          await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
          return {
            status: 'timed_out',
            reply: currentReply(),
            error: `Timed out after ${timeoutMs}ms waiting for child session "${childSessionId}"`,
          }
        }

        const prevCursorSeq = cursorSeq
        const waitMs = Math.max(1, Math.min(this.pollWaitMs, remainingMs))
        const raced = await raceWithTimeoutAndAbort(
          this.hostRuntime.getSessionEvents({
            sessionId: childSessionId,
            sinceSeq: cursorSeq,
            waitMs,
          }),
          remainingMs,
          signal,
        )

        if (raced.kind === 'aborted') {
          if (waitMode === 'hard_wait') {
            await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
            return {
              status: 'cancelled',
              reply: currentReply(),
              error: `Wait cancelled while waiting for child session "${childSessionId}"`,
            }
          }
          return {
            status: 'running',
            reply: currentReply(),
          }
        }

        if (raced.kind === 'timed_out') {
          if (waitMode === 'soft_wait') {
            return {
              status: 'running',
              reply: '',
            }
          }
          await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
          return {
            status: 'timed_out',
            reply: currentReply(),
            error: `Timed out after ${timeoutMs}ms waiting for child session "${childSessionId}"`,
          }
        }

        const resp = raced.value
        let turnComplete = false
        let stopReason: string | undefined
        let turnError: string | undefined

        for (const ev of resp.events) {
          if (ev.seq > cursorSeq) {
            cursorSeq = ev.seq
          }
          if (ev.kind === 'assistant_message') {
            lastAssistantMessage = ev.text
            assistantDeltaChunks = []
            sawAssistantOutput = true
          } else if (ev.kind === 'assistant_delta') {
            assistantDeltaChunks.push(ev.text)
            sawAssistantOutput = true
          } else if (ev.kind === 'turn_complete') {
            turnComplete = true
            stopReason = ev.stopReason
            turnError = ev.error
          } else if (ev.kind === 'state_change' && ev.state !== undefined) {
            lastObservedState = ev.state
            if (isRunningOrWaitingState(ev.state)) {
              sawTurnRunning = true
            }
          }
        }

        if (resp.lastSeq > cursorSeq) {
          cursorSeq = resp.lastSeq
        }

        const effectiveState = resp.state ?? lastObservedState
        if (isRunningOrWaitingState(effectiveState)) {
          sawTurnRunning = true
        }

        if (waitMode === 'soft_wait') {
          const blocked = isBlockedWaitingState(effectiveState)
          if (blocked) {
            return {
              status: blocked,
              reply: currentReply(),
            }
          }
        }

        if (turnComplete) {
          const failed = Boolean(turnError) || effectiveState === 'error'
          return {
            status: failed ? 'error' : 'completed',
            reply: currentReply(),
            ...(stopReason !== undefined ? { stopReason } : {}),
            ...(turnError !== undefined ? { error: turnError } : {}),
          }
        }

        if (effectiveState === 'error' || effectiveState === 'archived') {
          return {
            status: 'error',
            reply: currentReply(),
            error: `Child session "${childSessionId}" entered state "${effectiveState}"`,
          }
        }

        if (effectiveState === 'idle' && (sawTurnRunning || sawAssistantOutput) && !resp.hasMore) {
          return {
            status: 'completed',
            reply: currentReply(),
          }
        }

        // Guard against tight microtask spinning when a non-blocking mock returns immediately.
        if (resp.events.length === 0 && cursorSeq === prevCursorSeq && this.now() === pollStartedAt) {
          const pauseMs = Math.min(20, Math.max(1, deadlineMs - this.now()))
          const pauseOutcome = await sleepInterruptible(pauseMs, signal)
          if (pauseOutcome === 'aborted') {
            if (waitMode === 'hard_wait') {
              await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
              return {
                status: 'cancelled',
                reply: currentReply(),
                error: `Wait cancelled while waiting for child session "${childSessionId}"`,
              }
            }
            return {
              status: 'running',
              reply: currentReply(),
            }
          }
        }
      }
    } finally {
      if (record) {
        record.activeWaiters = Math.max(0, record.activeWaiters - 1)
        if (
          record.activeWaiters === 0 &&
          record.armedForWakeup &&
          record.notifyOnComplete &&
          record.consumedTurnEpoch < record.turnEpoch &&
          record.cancelledByCallerTurnEpoch < record.turnEpoch
        ) {
          void this.inspectChildForWakeup(childSessionId)
        }
      }
    }
  }

  private packWaitResponse(input: {
    readonly childSessionId: string
    readonly role: string
    readonly engine: string
    readonly status: WaitTurnOutcome['status'] | string
    readonly mode: 'one_shot' | 'continuable'
    readonly reply: string
    readonly artifacts: readonly CompactArtifactRef[]
    readonly copiedToPath?: string
    readonly stopReason?: string
    readonly error?: string
    readonly warnings: readonly string[]
    readonly extra?: Readonly<Record<string, unknown>>
    readonly offset?: number
    readonly limitBytes?: number
  }): Record<string, unknown> {
    const explicitPagination = input.offset !== undefined || input.limitBytes !== undefined
    const requestedOffset = input.offset ?? 0
    const totalReplyBytes = Buffer.byteLength(input.reply, 'utf8')
    const initialLimit =
      input.limitBytes !== undefined
        ? Math.min(input.limitBytes, this.maxJsonBytes)
        : totalReplyBytes

    let sliceRes = sliceUtf8ByByteRange(input.reply, requestedOffset, initialLimit)
    let reply = sliceRes.slice
    let artifacts = [...input.artifacts]
    let warnings = [...input.warnings]
    let truncated = sliceRes.hasMore
    const suffix = '… [truncated]'
    const suffixBytes = Buffer.byteLength(suffix, 'utf8')

    const build = (): Record<string, unknown> => ({
      child_session_id: input.childSessionId,
      role: input.role,
      engine: input.engine,
      status: input.status,
      mode: input.mode,
      ...(input.stopReason !== undefined ? { stop_reason: input.stopReason } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      reply,
      offset: sliceRes.offset,
      next_offset: sliceRes.nextOffset,
      total_reply_bytes: sliceRes.totalBytes,
      has_more: sliceRes.hasMore,
      artifacts,
      ...(input.copiedToPath !== undefined ? { copied_to_path: input.copiedToPath } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(input.extra ?? {}),
      truncated,
    })

    let payload = build()
    if (jsonBytes(payload) <= this.maxJsonBytes) {
      return payload
    }

    truncated = true
    const withoutReplyOverhead = jsonBytes({ ...build(), reply: '' })
    const rawReplyBudget = Math.max(0, this.maxJsonBytes - withoutReplyOverhead - 32)
    let contentBudget =
      !explicitPagination && rawReplyBudget > suffixBytes
        ? rawReplyBudget - suffixBytes
        : rawReplyBudget
    if (input.limitBytes !== undefined) {
      contentBudget = Math.min(contentBudget, input.limitBytes)
    }

    sliceRes = sliceUtf8ByByteRange(input.reply, requestedOffset, contentBudget)
    reply =
      !explicitPagination && sliceRes.hasMore && rawReplyBudget > suffixBytes
        ? `${sliceRes.slice}${suffix}`
        : sliceRes.slice
    payload = build()

    while (sliceRes.slice.length > 0 && jsonBytes(payload) > this.maxJsonBytes) {
      contentBudget = Math.floor(contentBudget * 0.7)
      sliceRes = sliceUtf8ByByteRange(input.reply, requestedOffset, contentBudget)
      reply =
        !explicitPagination && sliceRes.hasMore && contentBudget > 0
          ? `${sliceRes.slice}${suffix}`
          : sliceRes.slice
      payload = build()
      if (contentBudget <= 4) {
        sliceRes = sliceUtf8ByByteRange(input.reply, requestedOffset, 0)
        reply = ''
        payload = build()
        break
      }
    }

    while (warnings.length > 0 && jsonBytes(payload) > this.maxJsonBytes) {
      warnings.pop()
      payload = build()
    }

    while (artifacts.length > 0 && jsonBytes(payload) > this.maxJsonBytes) {
      artifacts.pop()
      payload = build()
    }

    return payload
  }

  private async handleSpawn(
    ctx: MetisDelegationNativeToolCallContext,
    args: Record<string, unknown>,
  ): Promise<MetisDelegationNativeToolResult> {
    const targetRoleId = optTrimmedStr(args.role)
    if (!targetRoleId || !isValidRoleId(targetRoleId)) {
      return {
        isError: true,
        result: { error: `Invalid or missing target role: ${JSON.stringify(args.role)}` },
      }
    }

    const prompt = optTrimmedStr(args.prompt)
    if (!prompt) {
      return {
        isError: true,
        result: { error: 'Field "prompt" must be a non-empty string' },
      }
    }

    const title = optTrimmedStr(args.title)
    const requestedCwd = optTrimmedStr(args.cwd)
    const outputPath = optTrimmedStr(args.output_path)
    const requestedModel = optTrimmedStr(args.model)

    let requestedWorkId: string | undefined
    if (args.work_id !== undefined) {
      const trimmedWorkId = optTrimmedStr(args.work_id)
      if (!trimmedWorkId) {
        return {
          isError: true,
          result: {
            error: 'Field "work_id" must be a non-empty Work ID string (wrk_...)',
            code: 'INVALID_WORK_ID',
          },
        }
      }
      requestedWorkId = trimmedWorkId
    }

    if (args.wait !== undefined && typeof args.wait !== 'boolean') {
      return { isError: true, result: { error: 'Field "wait" must be a boolean' } }
    }
    const wait = args.wait === true

    const softWaitCheck = this.resolveSoftWaitMs(args.wait_ms)
    if (!softWaitCheck.ok) {
      return { isError: true, result: { error: softWaitCheck.error } }
    }
    if (wait && softWaitCheck.explicit) {
      return {
        isError: true,
        result: {
          error:
            'Specify either "wait: true" (hard timeout) or "wait_ms" (soft non-cancelling wait), not both',
        },
      }
    }
    if (args.wait === false && softWaitCheck.waitMs > 0) {
      return {
        isError: true,
        result: { error: 'Cannot combine "wait: false" with a positive "wait_ms"' },
      }
    }

    if (args.notify_on_complete !== undefined && typeof args.notify_on_complete !== 'boolean') {
      return {
        isError: true,
        result: { error: 'Field "notify_on_complete" must be a boolean' },
      }
    }
    const notifyOnComplete = args.notify_on_complete !== false

    const timeoutCheck = this.resolveTimeoutMs(args.timeout_ms)
    if (!timeoutCheck.ok) {
      return { isError: true, result: { error: timeoutCheck.error } }
    }

    let mode: 'one_shot' | 'continuable' = 'one_shot'
    if (args.mode !== undefined) {
      if (args.mode === 'one_shot' || args.mode === 'continuable') {
        mode = args.mode
      } else {
        return {
          isError: true,
          result: { error: 'Field "mode" must be "one_shot" or "continuable"' },
        }
      }
    }

    // Synchronously reserve an in-flight spawn slot BEFORE any await to close
    // concurrent Promise.all maxChildren TOCTOU races.
    const reservedAfterIncrement = this.reserveInFlightSpawn(ctx.sessionId)
    let childSessionId: string | undefined
    let childEngine = 'unknown'
    let callerCwd: string | undefined
    let allowOutsideWorkspace = false
    let resolvedTargetRoleId = targetRoleId
    let boundWorkId: string | undefined
    let boundRunId: string | undefined

    try {
      // Resolve caller identity strictly from server-owned metadata (never trust args).
      const callerMetaRes = await this.resolveCallerMeta(ctx)
      if (!callerMetaRes.ok) {
        return {
          isError: true,
          result: { error: callerMetaRes.error },
        }
      }
      const callerMeta = callerMetaRes.meta
      if (callerMeta.origin === 'sidecar') {
        return {
          isError: true,
          result: { error: 'Sidecar sessions cannot delegate subagents' },
        }
      }

      const callerRole = this.roleRegistry.getRole(callerMeta.roleId)
      if (!callerRole) {
        return {
          isError: true,
          result: { error: `Caller session role "${callerMeta.roleId}" is unknown` },
        }
      }

      if (!callerRole.capabilities.includes('agents.delegate')) {
        return {
          isError: true,
          result: {
            error: `Role "${callerRole.id}" does not grant capability "agents.delegate"`,
          },
        }
      }

      const canonicalTargetRoleId = resolveCanonicalRoleId(targetRoleId)
      const rawAllowList = callerRole.delegation?.allow ?? []
      const canonicalAllowList = rawAllowList.map((id) =>
        id === '*' ? '*' : resolveCanonicalRoleId(id),
      )
      const explicitlyNamedInAllow = canonicalAllowList.includes(canonicalTargetRoleId)
      const roleAllowedByAllow = canonicalAllowList.includes('*') || explicitlyNamedInAllow
      const rawAllowedSubagents = callerRole.delegation?.allowedSubagents
      const canonicalAllowedSubagents = rawAllowedSubagents?.map((id) =>
        id === '*' ? '*' : resolveCanonicalRoleId(id),
      )
      const roleAllowedBySubagents =
        canonicalAllowedSubagents === undefined ||
        canonicalAllowedSubagents.includes('*') ||
        canonicalAllowedSubagents.includes(canonicalTargetRoleId)
      if (!roleAllowedByAllow || !roleAllowedBySubagents) {
        return {
          isError: true,
          result: {
            error: `Role "${callerRole.id}" is not permitted to delegate to role "${targetRoleId}"`,
          },
        }
      }

      const ancestorCheck = await this.resolveCallerAncestorDepth(callerMeta)
      if (!ancestorCheck.ok) {
        return { isError: true, result: { error: ancestorCheck.error } }
      }

      const callerDepth = Math.max(callerMeta.delegationDepth ?? 0, ancestorCheck.ancestorHops)
      const callerMaxDepth = callerRole.delegation?.maxDepth ?? this.defaultMaxDepth
      const maxDepth =
        ancestorCheck.ancestorMaxDepthCeiling !== undefined
          ? Math.min(callerMaxDepth, ancestorCheck.ancestorMaxDepthCeiling)
          : callerMaxDepth
      const nextDepth = callerDepth + 1
      if (nextDepth > maxDepth) {
        return {
          isError: true,
          result: {
            error: `Delegation depth limit exceeded (requested depth ${nextDepth} > maxDepth ${maxDepth})`,
          },
        }
      }

      const targetRole = this.roleRegistry.getRole(canonicalTargetRoleId)
      if (!targetRole) {
        return {
          isError: true,
          result: { error: `Target role "${targetRoleId}" does not exist` },
        }
      }
      if (targetRole.dispatch?.delegatable === false && !explicitlyNamedInAllow) {
        return {
          isError: true,
          result: {
            error: `Role "${targetRole.id}" is marked non-delegatable and cannot be spawned via wildcard delegation`,
          },
        }
      }
      resolvedTargetRoleId = targetRole.id
      if (targetRole.delegation?.interaction === 'one_shot') {
        mode = 'one_shot'
      }

      // Enforce active children ceiling including synchronous in-flight reservations.
      const maxActiveChildren =
        callerRole.delegation?.maxChildren ?? this.defaultMaxActiveChildren
      if (reservedAfterIncrement > maxActiveChildren) {
        return {
          isError: true,
          result: {
            error: `Active delegated children limit reached (${reservedAfterIncrement - 1}/${maxActiveChildren})`,
          },
        }
      }
      const existingChildren = this.listOwnedChildMetas(ctx.sessionId)
      let activeCount = 0
      if (existingChildren.length > 0) {
        const summaries = await Promise.all(
          existingChildren.map((child) =>
            this.hostRuntime.getSessionSummary(child.sessionId).catch(() => null),
          ),
        )
        for (const summary of summaries) {
          if (summary && !summary.archived && isActiveSessionState(summary.state)) {
            activeCount += 1
          }
        }
      }
      if (activeCount + reservedAfterIncrement > maxActiveChildren) {
        return {
          isError: true,
          result: {
            error: `Active delegated children limit reached (${activeCount}/${maxActiveChildren})`,
          },
        }
      }

      callerCwd = callerMeta.cwd ?? ctx.cwd
      // Step 6: keep read-only sandbox (e.g. chief) strictly allowOutsideWorkspace=false so output_path remains blocked.
      allowOutsideWorkspace = callerRole.permissions.sandbox === 'unrestricted'
      const cwdPolicy: ChildCwdPolicy =
        callerRole.permissions.sandbox === 'unrestricted'
          ? 'unrestricted'
          : callerRole.delegation?.crossWorkspace === 'registered_workspaces'
            ? 'registered_workspaces'
            : 'caller_only'

      const cwdResolution = this.resolveChildCwd(requestedCwd, callerCwd, cwdPolicy)
      if (!cwdResolution.ok) {
        return { isError: true, result: { error: cwdResolution.error } }
      }

      // Validate output_path and caller fs.write permission upfront BEFORE spawning.
      if (outputPath !== undefined) {
        let validated: ValidatedWorkspaceOutputPath
        try {
          validated = validateWorkspaceOutputPath({
            outputPath,
            workspaceCwd: callerCwd,
            allowOutsideWorkspace,
            homeDir: this.homeDir,
            metisHome: this.metisHome,
          })
        } catch (err) {
          const code = err instanceof MetisFileArtifactStoreError ? err.code : 'INVALID_OUTPUT_PATH'
          return {
            isError: true,
            result: {
              error: err instanceof Error ? err.message : String(err),
              code,
            },
          }
        }

        const inWorkspace = validated.relativeToWorkspace !== undefined
        const evalPath = validated.relativeToWorkspace ?? validated.canonicalTarget
        const globalBaseline = this.roleRegistry.getGlobalBaseline()
        const evalResult = evaluateMetisPermission({
          role: callerRole,
          globalBaseline,
          request: {
            capability: 'fs.write',
            path: evalPath,
            inWorkspace,
          },
          ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
        })
        if (evalResult.effectiveDecision !== 'allow') {
          return {
            isError: true,
            result: {
              error:
                evalResult.reason ??
                `Role "${callerRole.id}" is not permitted to write output_path "${outputPath}" (fs.write: ${evalResult.effectiveDecision})`,
              code: 'PERMISSION_DENIED',
            },
          }
        }

        if (inWorkspace) {
          const canonicalBaselineEval = evaluateMetisPermission({
            role: callerRole,
            globalBaseline,
            request: {
              capability: 'fs.write',
              path: validated.canonicalTarget,
              inWorkspace: true,
            },
            ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
          })
          if (
            canonicalBaselineEval.source === 'global_baseline' &&
            canonicalBaselineEval.effectiveDecision !== 'allow'
          ) {
            return {
              isError: true,
              result: {
                error:
                  canonicalBaselineEval.reason ??
                  `output_path "${outputPath}" is blocked by global permission baseline`,
                code: 'PERMISSION_DENIED',
              },
            }
          }
        }
      }

      if (this.workBinder) {
        const workPrep = this.workBinder.prepareSpawnBinding({
          callerSessionId: ctx.sessionId,
          ...(requestedWorkId !== undefined ? { explicitWorkId: requestedWorkId } : {}),
        })
        if (!workPrep.ok) {
          return {
            isError: true,
            result: {
              error: workPrep.error,
              code: workPrep.code,
            },
          }
        }
        boundWorkId = workPrep.workId
      } else if (requestedWorkId !== undefined) {
        return {
          isError: true,
          result: {
            error: `Work OS binding service is unavailable; cannot bind work_id "${requestedWorkId}"`,
            code: 'WORK_NOT_FOUND',
          },
        }
      }

      // D2 structural guard: Work-bound sessions cannot self-delegate to independent
      // review/audit roles (`reviewer` or `runtime.workRole === 'audit'`). Independent
      // acceptance review is triggered by the Work OS reactor upon `stage_ready(review)`.
      const effectiveWorkId =
        boundWorkId ??
        optTrimmedStr(callerMeta.workId) ??
        this.workBinder?.getBoundWorkIdIfOpen?.(ctx.sessionId)
      if (effectiveWorkId && isAuditOrReviewerRole(targetRole)) {
        return {
          isError: true,
          result: {
            error: `Role "${targetRole.id}" is reserved for independent program-driven acceptance review in Work-bound sessions and cannot be spawned via agent_spawn. Complete self-checks and emit work_signal(op="stage_ready", targetStage="review") instead.`,
            code: 'WORK_BOUND_AUDIT_ROLE_FORBIDDEN',
          },
        }
      }

      const rolePreferredModel = optTrimmedStr(targetRole.runtime?.preferredModel ?? undefined)
      const roleEngineAffinity = optTrimmedStr(targetRole.runtime?.engineAffinity ?? undefined)
      const roleEffort = optTrimmedStr(targetRole.runtime?.effort ?? undefined)
      const rawTargetModel = requestedModel ?? rolePreferredModel
      let qualifiedAcpEngine: string | undefined
      let targetModel = rawTargetModel
      if (rawTargetModel && rawTargetModel.toLowerCase().startsWith('acp:')) {
        const slashIdx = rawTargetModel.indexOf('/')
        if (slashIdx > 4) {
          qualifiedAcpEngine = rawTargetModel.slice(0, slashIdx).trim()
          const stripped = rawTargetModel.slice(slashIdx + 1).trim()
          targetModel = stripped && stripped.toLowerCase() !== 'default' ? stripped : undefined
        }
      }
      let targetEngine = qualifiedAcpEngine ?? roleEngineAffinity
      let targetEffort: string | undefined =
        requestedModel !== undefined ? undefined : roleEffort

      // Legacy bare ACP model IDs (e.g. `gemini-4-neon`) carry no provider prefix.
      // Ask the host runtime to resolve them against enabled ACP engine catalogs so
      // a DSH parent does not route the child onto DSH's fallback DeepSeek model.
      if (requestedModel === undefined && typeof this.hostRuntime.resolveRoleModelTarget === 'function') {
        const resolvedTarget = await this.hostRuntime
          .resolveRoleModelTarget(targetRole.id)
          .catch(() => undefined)
        if (resolvedTarget?.provider) {
          targetEngine = resolvedTarget.provider
          if (resolvedTarget.model !== undefined) targetModel = resolvedTarget.model
        }
      }

      // 3-tier priority: explicit > role preset > host default > caller engine fallback
      if (
        requestedModel === undefined &&
        !rolePreferredModel &&
        !roleEngineAffinity &&
        !targetEngine
      ) {
        const hostDefault = this.hostRuntime.getDefaultModelConfig?.()?.defaultModel ?? null
        if (hostDefault) {
          let hostDefaultAvailable = true
          if (typeof this.hostRuntime.listEngines === 'function') {
            try {
              const listed = await this.hostRuntime.listEngines()
              const engines = listed.engines ?? []
              if (hostDefault.provider.toLowerCase().startsWith('acp:')) {
                hostDefaultAvailable = engines.some((engine) => {
                  if (!engine.available || engine.protocol !== 'acp') return false
                  const canonical = engine.engineId.startsWith('acp:')
                    ? engine.engineId
                    : `acp:${engine.engineId}`
                  return canonical.toLowerCase() === hostDefault.provider.toLowerCase()
                })
              } else {
                hostDefaultAvailable = engines.some(
                  (engine) => engine.available && engine.protocol === 'dsh',
                )
              }
            } catch {
              hostDefaultAvailable = false
            }
          }
          if (hostDefaultAvailable) {
            targetEngine = hostDefault.provider
            targetModel = hostDefault.model
            targetEffort = roleEffort ?? optTrimmedStr(hostDefault.effort)
          }
        }
      }

      if (!targetEngine) {
        targetEngine = optTrimmedStr(callerMeta.engine)
      }
      const targetOnAsk: MetisOnAskPolicy = targetRole.permissions.onAsk ?? 'deny'
      const subagentMode: HostSessionSubagentMode =
        mode === 'continuable' ? 'continuable' : 'one-shot'

      const created = await this.hostRuntime.createSession({
        ...(targetEngine !== undefined ? { provider: targetEngine } : {}),
        ...(cwdResolution.cwd !== undefined ? { cwd: cwdResolution.cwd } : {}),
        roleId: targetRole.id,
        onAsk: targetOnAsk,
        ...(targetModel !== undefined ? { model: targetModel } : {}),
        ...(targetEffort !== undefined ? { reasoningEffort: targetEffort } : {}),
        ...(title !== undefined ? { title } : {}),
        origin: 'subagent',
        parentSessionId: ctx.sessionId,
        subagentMode,
        subagentLabel: title ?? targetRole.name,
        subagentName: targetRole.id,
        delegationDepth: nextDepth,
        isDelegatedTurn: true,
        ...(mode === 'one_shot' ? { systemPromptAppend: ONE_SHOT_SYSTEM_PROMPT_APPEND } : {}),
        ...(boundWorkId ? { workId: boundWorkId } : {}),
      })

      childSessionId = optTrimmedStr(created.session?.sessionId ?? created.sessionId)
      if (!childSessionId) {
        return {
          isError: true,
          result: { error: 'Host runtime did not return a child sessionId' },
        }
      }

      childEngine =
        optTrimmedStr(created.session?.engineId) ??
        optTrimmedStr(created.session?.provider) ??
        targetEngine ??
        'unknown'

      if (boundWorkId && this.workBinder) {
        try {
          const committed = this.workBinder.commitSpawnBinding({
            childSessionId,
            callerSessionId: ctx.sessionId,
            callerRoleId: callerRole.id,
            targetRoleId: targetRole.id,
            title: title ?? targetRole.name,
            workId: boundWorkId,
          })
          boundRunId = committed.runId
        } catch (bindErr) {
          await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
          await this.hostRuntime.deleteSession?.(childSessionId).catch(() => {})
          return {
            isError: true,
            result: {
              error: `Failed to bind delegated child "${childSessionId}" to work "${boundWorkId}": ${
                bindErr instanceof Error ? bindErr.message : String(bindErr)
              }`,
            },
          }
        }
      }

      const childMeta: DelegationSessionMeta = {
        sessionId: childSessionId,
        roleId: targetRole.id,
        ...(cwdResolution.cwd !== undefined ? { cwd: cwdResolution.cwd } : {}),
        ...(childEngine !== 'unknown' ? { engine: childEngine } : {}),
        origin: 'subagent',
        parentSessionId: ctx.sessionId,
        subagentMode,
        subagentLabel: title ?? targetRole.name,
        subagentName: targetRole.id,
        delegationDepth: nextDepth,
        ...(boundWorkId ? { workId: boundWorkId } : {}),
      }

      const turnStartedAtMs = this.now()
      const turnStartSeq = created.session?.lastSeq ?? 0
      const turnStartActivityMs = created.session?.lastActivityMs ?? 0
      this.sessionMetaStore.recordDelegatedChildMeta?.(childMeta)
      const childRecord: TrackedChildRecord = {
        meta: childMeta,
        ...(boundWorkId ? { workId: boundWorkId } : {}),
        ...(boundRunId ? { runId: boundRunId } : {}),
        ...(outputPath !== undefined ? { outputPath } : {}),
        ...(callerCwd !== undefined ? { callerCwd } : {}),
        allowOutsideWorkspace,
        completed: false,
        turnEpoch: 1,
        turnStartedAtMs,
        turnStartSeq,
        turnStartActivityMs,
        sawActiveForTurnEpoch: 0,
        notifyOnComplete,
        consumedTurnEpoch: 0,
        notifiedWaitingTurnEpoch: 0,
        cancelledByCallerTurnEpoch: 0,
        activeWaiters: 0,
        armedForWakeup: false,
        lastKnownState: 'running',
      }
      this.trackChildRecord(childSessionId, childRecord)

      try {
        await this.hostRuntime.sendPrompt(childSessionId, prompt)
      } catch (err) {
        this.trackedChildren.delete(childSessionId)
        if (boundWorkId && boundRunId && this.workBinder) {
          try {
            this.workBinder.failSpawnBeforeStart({
              childSessionId,
              workId: boundWorkId,
              runId: boundRunId,
              error: err instanceof Error ? err.message : String(err),
            })
          } catch {
            // Best-effort rollback; preserve sendPrompt error.
          }
        }
        await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
        await this.hostRuntime.deleteSession?.(childSessionId).catch(() => {})
        return {
          isError: true,
          result: {
            error: `Failed to send initial prompt to delegated child "${childSessionId}": ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        }
      }
      childRecord.armedForWakeup = true
      this.emitChildLifecycleUpdate(
        ctx.sessionId,
        {
          childSessionId,
          title: title ?? targetRole.name,
          description: targetRole.id,
          ...(cwdResolution.cwd !== undefined ? { cwd: cwdResolution.cwd } : {}),
          state: 'running',
          subagentMode,
          roleId: targetRole.id,
          ...(childEngine !== 'unknown' ? { engine: childEngine } : {}),
          ...(optTrimmedStr(created.session?.model) ?? targetModel
            ? { model: optTrimmedStr(created.session?.model) ?? targetModel }
            : {}),
          ...(optTrimmedStr(created.session?.effort) ?? targetEffort
            ? { effort: optTrimmedStr(created.session?.effort) ?? targetEffort }
            : {}),
          canCancel: true,
          subagentTiming: created.session?.subagentTiming ?? {
            settledMs: 0,
            active: { since: turnStartedAtMs, through: turnStartedAtMs },
          },
          createdAtMs: created.session?.createdAtMs ?? turnStartedAtMs,
        },
        childRecord,
        'spawned',
      )
    } finally {
      this.releaseInFlightSpawn(ctx.sessionId)
    }

    const spawnedRecord = this.trackedChildren.get(childSessionId)
    const effectiveWait = wait
    const effectiveWaitMs = softWaitCheck.waitMs
    const workReceiptExtra = boundWorkId
      ? {
          work_id: boundWorkId,
          ...(boundRunId ? { run_id: boundRunId } : {}),
        }
      : undefined
    if (!effectiveWait && effectiveWaitMs === 0) {
      void this.inspectChildForWakeup(childSessionId)
      void this.syncChildLifecycleFromSummary(childSessionId)
      return {
        result: {
          child_session_id: childSessionId,
          role: resolvedTargetRoleId,
          engine: childEngine,
          status: 'running',
          mode,
          ...(workReceiptExtra ?? {}),
        },
      }
    }

    if (effectiveWaitMs > 0) {
      const outcome = await this.withCallerTurnParked(ctx.sessionId, () =>
        this.waitForChildTurnCompletion(
          childSessionId,
          0,
          effectiveWaitMs,
          ctx.signal,
          'soft_wait',
        ),
      )
      if (outcome.status === 'running') {
        void this.inspectChildForWakeup(childSessionId)
        void this.syncChildLifecycleFromSummary(childSessionId)
        return {
          result: {
            child_session_id: childSessionId,
            role: resolvedTargetRoleId,
            engine: childEngine,
            status: 'running',
            mode,
            ...(workReceiptExtra ?? {}),
            elapsed_ms: Math.max(0, this.now() - (spawnedRecord?.turnStartedAtMs ?? this.now())),
          },
        }
      }
      if (outcome.status === 'waiting_permission' || outcome.status === 'waiting_question') {
        this.emitChildWaitOutcome(ctx.sessionId, childSessionId, spawnedRecord, outcome, childEngine)
        const payload = this.packWaitResponse({
          childSessionId,
          role: resolvedTargetRoleId,
          engine: childEngine,
          status: outcome.status,
          mode,
          reply: outcome.reply,
          artifacts: [],
          warnings: [],
          extra: {
            ...(workReceiptExtra ?? {}),
            elapsed_ms: Math.max(0, this.now() - (spawnedRecord?.turnStartedAtMs ?? this.now())),
          },
        })
        return { result: payload }
      }

      this.markChildCompleted(childSessionId, true)
      this.markChildConsumed(childSessionId, spawnedRecord?.turnEpoch)
      this.emitChildWaitOutcome(ctx.sessionId, childSessionId, spawnedRecord, outcome, childEngine)

      const mirrored = await this.mirrorChildArtifacts({
        parentSessionId: ctx.sessionId,
        childSessionId,
        childRoleId: resolvedTargetRoleId,
        outputPath,
        callerCwd,
        allowOutsideWorkspace,
      })

      const payload = this.packWaitResponse({
        childSessionId,
        role: resolvedTargetRoleId,
        engine: childEngine,
        status: outcome.status,
        mode,
        reply: outcome.reply,
        artifacts: mirrored.artifacts,
        copiedToPath: mirrored.copiedToPath,
        stopReason: outcome.stopReason,
        error: outcome.error,
        warnings: mirrored.warnings,
        ...(workReceiptExtra ? { extra: workReceiptExtra } : {}),
      })
      return { result: payload }
    }

    const outcome = await this.withCallerTurnParked(ctx.sessionId, () =>
      this.waitForChildTurnCompletion(
        childSessionId,
        0,
        timeoutCheck.timeoutMs,
        ctx.signal,
        'hard_wait',
      ),
    )
    this.markChildCompleted(childSessionId, true)
    this.markChildConsumed(childSessionId, spawnedRecord?.turnEpoch)
    if (
      spawnedRecord &&
      (outcome.status === 'cancelled' || outcome.status === 'timed_out')
    ) {
      spawnedRecord.cancelledByCallerTurnEpoch = spawnedRecord.turnEpoch
    }
    this.emitChildWaitOutcome(ctx.sessionId, childSessionId, spawnedRecord, outcome, childEngine)

    const mirrored = await this.mirrorChildArtifacts({
      parentSessionId: ctx.sessionId,
      childSessionId,
      childRoleId: resolvedTargetRoleId,
      outputPath,
      callerCwd,
      allowOutsideWorkspace,
    })

    const payload = this.packWaitResponse({
      childSessionId,
      role: resolvedTargetRoleId,
      engine: childEngine,
      status: outcome.status,
      mode,
      reply: outcome.reply,
      artifacts: mirrored.artifacts,
      copiedToPath: mirrored.copiedToPath,
      stopReason: outcome.stopReason,
      error: outcome.error,
      warnings: mirrored.warnings,
      ...(workReceiptExtra ? { extra: workReceiptExtra } : {}),
    })

    return {
      result: payload,
      ...(outcome.status === 'cancelled' || outcome.status === 'timed_out'
        ? { isError: true }
        : {}),
    }
  }

  private async handleSend(
    ctx: MetisDelegationNativeToolCallContext,
    args: Record<string, unknown>,
  ): Promise<MetisDelegationNativeToolResult> {
    const childSessionId = optTrimmedStr(args.child_session_id)
    if (!childSessionId) {
      return {
        isError: true,
        result: { error: 'Field "child_session_id" must be a non-empty string' },
      }
    }
    const prompt = optTrimmedStr(args.prompt)
    if (!prompt) {
      return {
        isError: true,
        result: { error: 'Field "prompt" must be a non-empty string' },
      }
    }
    if (args.wait !== undefined && typeof args.wait !== 'boolean') {
      return { isError: true, result: { error: 'Field "wait" must be a boolean' } }
    }
    const wait = args.wait === true

    const softWaitCheck = this.resolveSoftWaitMs(args.wait_ms)
    if (!softWaitCheck.ok) {
      return { isError: true, result: { error: softWaitCheck.error } }
    }
    if (wait && softWaitCheck.explicit) {
      return {
        isError: true,
        result: {
          error:
            'Specify either "wait: true" (hard timeout) or "wait_ms" (soft non-cancelling wait), not both',
        },
      }
    }
    if (args.wait === false && softWaitCheck.waitMs > 0) {
      return {
        isError: true,
        result: { error: 'Cannot combine "wait: false" with a positive "wait_ms"' },
      }
    }

    if (args.notify_on_complete !== undefined && typeof args.notify_on_complete !== 'boolean') {
      return {
        isError: true,
        result: { error: 'Field "notify_on_complete" must be a boolean' },
      }
    }

    const timeoutCheck = this.resolveTimeoutMs(args.timeout_ms)
    if (!timeoutCheck.ok) {
      return { isError: true, result: { error: timeoutCheck.error } }
    }

    const childMeta = this.getSessionMeta(childSessionId)
    if (!childMeta || childMeta.parentSessionId !== ctx.sessionId) {
      return {
        isError: true,
        result: {
          error: `Child session "${childSessionId}" not found or not owned by caller session`,
        },
      }
    }

    const summary = await this.hostRuntime.getSessionSummary(childSessionId)
    if (!summary) {
      return {
        isError: true,
        result: { error: `Child session "${childSessionId}" no longer exists` },
      }
    }

    const effectiveSubagentMode = childMeta.subagentMode ?? summary.subagentMode
    if (effectiveSubagentMode !== 'continuable') {
      return {
        isError: true,
        result: {
          error: `Child session "${childSessionId}" is one-shot and does not accept follow-up prompts`,
        },
      }
    }

    const sinceSeq = summary.lastSeq ?? 0
    const childEngine =
      optTrimmedStr(summary.engineId) ??
      optTrimmedStr(summary.provider) ??
      optTrimmedStr(childMeta.engine) ??
      'unknown'

    let record = this.trackedChildren.get(childSessionId)
    const createdFreshRecord = record === undefined
    if (!record) {
      const boundWorkId =
        optTrimmedStr(childMeta.workId) ?? this.workBinder?.getBoundWorkIdIfOpen?.(childSessionId)
      record = {
        meta: childMeta,
        ...(boundWorkId ? { workId: boundWorkId } : {}),
        callerCwd: ctx.cwd,
        allowOutsideWorkspace: false,
        completed: false,
        turnEpoch: 0,
        turnStartedAtMs: this.now(),
        turnStartSeq: sinceSeq,
        turnStartActivityMs: summary.lastActivityMs ?? 0,
        sawActiveForTurnEpoch: 0,
        notifyOnComplete: true,
        consumedTurnEpoch: 0,
        notifiedWaitingTurnEpoch: 0,
        cancelledByCallerTurnEpoch: 0,
        activeWaiters: 0,
        armedForWakeup: false,
        lastKnownState: 'running',
      }
      this.trackChildRecord(childSessionId, record)
    }

    const prevSnapshot = {
      turnEpoch: record.turnEpoch,
      turnStartedAtMs: record.turnStartedAtMs,
      turnStartSeq: record.turnStartSeq,
      turnStartActivityMs: record.turnStartActivityMs,
      sawActiveForTurnEpoch: record.sawActiveForTurnEpoch,
      armedForWakeup: record.armedForWakeup,
      notifyOnComplete: record.notifyOnComplete,
      completed: record.completed,
    }
    record.turnEpoch += 1
    record.turnStartedAtMs = this.now()
    record.turnStartSeq = sinceSeq
    record.turnStartActivityMs = summary.lastActivityMs ?? 0
    record.sawActiveForTurnEpoch = 0
    record.armedForWakeup = false
    if (typeof args.notify_on_complete === 'boolean') {
      record.notifyOnComplete = args.notify_on_complete
    }
    this.evictChildFromParentQueue(ctx.sessionId, childSessionId)
    this.markChildCompleted(childSessionId, false)

    try {
      await this.hostRuntime.sendPrompt(childSessionId, prompt)
    } catch (err) {
      if (createdFreshRecord) {
        this.trackedChildren.delete(childSessionId)
      } else {
        record.turnEpoch = prevSnapshot.turnEpoch
        record.turnStartedAtMs = prevSnapshot.turnStartedAtMs
        record.turnStartSeq = prevSnapshot.turnStartSeq
        record.turnStartActivityMs = prevSnapshot.turnStartActivityMs
        record.sawActiveForTurnEpoch = prevSnapshot.sawActiveForTurnEpoch
        record.armedForWakeup = prevSnapshot.armedForWakeup
        record.notifyOnComplete = prevSnapshot.notifyOnComplete
        this.markChildCompleted(childSessionId, prevSnapshot.completed)
      }
      throw err
    }
    record.armedForWakeup = true
    this.emitChildLifecycleUpdate(
      ctx.sessionId,
      {
        childSessionId,
        ...(optTrimmedStr(summary.title) ?? childMeta.subagentLabel
          ? { title: optTrimmedStr(summary.title) ?? childMeta.subagentLabel }
          : {}),
        ...(childMeta.subagentName ?? childMeta.roleId
          ? { description: childMeta.subagentName ?? childMeta.roleId }
          : {}),
        ...(optTrimmedStr(summary.cwd) ?? childMeta.cwd
          ? { cwd: optTrimmedStr(summary.cwd) ?? childMeta.cwd }
          : {}),
        state: 'running',
        subagentMode: 'continuable',
        roleId: childMeta.roleId,
        ...(childEngine !== 'unknown' ? { engine: childEngine } : {}),
        ...(optTrimmedStr(summary.model) ? { model: optTrimmedStr(summary.model) } : {}),
        ...(optTrimmedStr(summary.effort) ? { effort: optTrimmedStr(summary.effort) } : {}),
        canCancel: true,
        subagentTiming: {
          settledMs: summary.subagentTiming?.settledMs ?? 0,
          active: { since: record.turnStartedAtMs, through: record.turnStartedAtMs },
        },
        ...(summary.createdAtMs !== undefined ? { createdAtMs: summary.createdAtMs } : {}),
      },
      record,
    )

    const effectiveWait = wait
    const effectiveWaitMs = softWaitCheck.waitMs

    if (!effectiveWait && effectiveWaitMs === 0) {
      void this.inspectChildForWakeup(childSessionId)
      void this.syncChildLifecycleFromSummary(childSessionId)
      return {
        result: {
          child_session_id: childSessionId,
          role: childMeta.roleId,
          engine: childEngine,
          status: 'running',
          mode: 'continuable',
        },
      }
    }

    if (effectiveWaitMs > 0) {
      const outcome = await this.withCallerTurnParked(ctx.sessionId, () =>
        this.waitForChildTurnCompletion(
          childSessionId,
          sinceSeq,
          effectiveWaitMs,
          ctx.signal,
          'soft_wait',
        ),
      )
      if (outcome.status === 'running') {
        void this.inspectChildForWakeup(childSessionId)
        void this.syncChildLifecycleFromSummary(childSessionId)
        return {
          result: {
            child_session_id: childSessionId,
            role: childMeta.roleId,
            engine: childEngine,
            status: 'running',
            mode: 'continuable',
            elapsed_ms: Math.max(0, this.now() - record.turnStartedAtMs),
          },
        }
      }
      if (outcome.status === 'waiting_permission' || outcome.status === 'waiting_question') {
        this.emitChildWaitOutcome(ctx.sessionId, childSessionId, record, outcome, childEngine)
        const payload = this.packWaitResponse({
          childSessionId,
          role: childMeta.roleId,
          engine: childEngine,
          status: outcome.status,
          mode: 'continuable',
          reply: outcome.reply,
          artifacts: [],
          warnings: [],
          extra: {
            elapsed_ms: Math.max(0, this.now() - record.turnStartedAtMs),
          },
        })
        return { result: payload }
      }

      this.markChildCompleted(childSessionId, true)
      this.markChildConsumed(childSessionId, record.turnEpoch)
      this.emitChildWaitOutcome(ctx.sessionId, childSessionId, record, outcome, childEngine)

      const mirrored = await this.mirrorChildArtifacts({
        parentSessionId: ctx.sessionId,
        childSessionId,
        childRoleId: childMeta.roleId,
        outputPath: record.outputPath,
        callerCwd: record.callerCwd ?? ctx.cwd,
        allowOutsideWorkspace: record.allowOutsideWorkspace,
      })

      const payload = this.packWaitResponse({
        childSessionId,
        role: childMeta.roleId,
        engine: childEngine,
        status: outcome.status,
        mode: 'continuable',
        reply: outcome.reply,
        artifacts: mirrored.artifacts,
        copiedToPath: mirrored.copiedToPath ?? record.copiedToPath,
        stopReason: outcome.stopReason,
        error: outcome.error,
        warnings: mirrored.warnings,
      })
      return { result: payload }
    }

    const outcome = await this.withCallerTurnParked(ctx.sessionId, () =>
      this.waitForChildTurnCompletion(
        childSessionId,
        sinceSeq,
        timeoutCheck.timeoutMs,
        ctx.signal,
        'hard_wait',
      ),
    )
    this.markChildCompleted(childSessionId, true)
    this.markChildConsumed(childSessionId, record.turnEpoch)
    if (outcome.status === 'cancelled' || outcome.status === 'timed_out') {
      record.cancelledByCallerTurnEpoch = record.turnEpoch
    }
    this.emitChildWaitOutcome(ctx.sessionId, childSessionId, record, outcome, childEngine)

    const mirrored = await this.mirrorChildArtifacts({
      parentSessionId: ctx.sessionId,
      childSessionId,
      childRoleId: childMeta.roleId,
      outputPath: record.outputPath,
      callerCwd: record.callerCwd ?? ctx.cwd,
      allowOutsideWorkspace: record.allowOutsideWorkspace,
    })

    const payload = this.packWaitResponse({
      childSessionId,
      role: childMeta.roleId,
      engine: childEngine,
      status: outcome.status,
      mode: 'continuable',
      reply: outcome.reply,
      artifacts: mirrored.artifacts,
      copiedToPath: mirrored.copiedToPath ?? record.copiedToPath,
      stopReason: outcome.stopReason,
      error: outcome.error,
      warnings: mirrored.warnings,
    })

    return {
      result: payload,
      ...(outcome.status === 'cancelled' || outcome.status === 'timed_out'
        ? { isError: true }
        : {}),
    }
  }

  private async waitForSingleChildStateChange(
    childSessionId: string,
    waitMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const record = this.trackedChildren.get(childSessionId)
    if (record) {
      record.activeWaiters += 1
    }
    const deadlineMs = this.now() + waitMs
    try {
      while (true) {
        if (signal?.aborted) break
        const summary = await this.hostRuntime.getSessionSummary(childSessionId).catch(() => null)
        if (!summary) break
        const stillStartingIdle =
          summary.state === 'idle' &&
          record !== undefined &&
          !this.hasRecordProgressedForTurn(record, summary)
        if (summary.state !== 'running' && !stillStartingIdle) break
        const remainingMs = deadlineMs - this.now()
        if (remainingMs <= 0) break

        if (this.eventBus) {
          const outcome = await this.waitForAnySessionChange([childSessionId], remainingMs, signal)
          if (outcome === 'aborted') break
          if (outcome === 'timeout' && this.now() >= deadlineMs) break
        } else {
          const pollMs = Math.max(1, Math.min(this.pollWaitMs, remainingMs))
          const raced = await raceWithTimeoutAndAbort(
            this.hostRuntime.getSessionEvents({
              sessionId: childSessionId,
              sinceSeq: summary.lastSeq ?? 0,
              waitMs: pollMs,
            }),
            remainingMs,
            signal,
          )
          if (raced.kind !== 'resolved') break
          if (
            raced.value.state &&
            raced.value.state !== 'running' &&
            !(raced.value.state === 'idle' && stillStartingIdle && raced.value.lastSeq <= (summary.lastSeq ?? 0))
          ) {
            break
          }
          if (raced.value.events.length === 0) {
            const pauseMs = Math.min(20, Math.max(1, deadlineMs - this.now()))
            const paused = await sleepInterruptible(pauseMs, signal)
            if (paused === 'aborted') break
          }
        }
      }
    } finally {
      if (record) {
        record.activeWaiters = Math.max(0, record.activeWaiters - 1)
        if (
          record.activeWaiters === 0 &&
          record.armedForWakeup &&
          record.notifyOnComplete &&
          record.consumedTurnEpoch < record.turnEpoch &&
          record.cancelledByCallerTurnEpoch < record.turnEpoch
        ) {
          void this.inspectChildForWakeup(childSessionId)
        }
      }
    }
  }

  private async handleStatus(
    ctx: MetisDelegationNativeToolCallContext,
    args: Record<string, unknown>,
  ): Promise<MetisDelegationNativeToolResult> {
    if (args.include_completed !== undefined && typeof args.include_completed !== 'boolean') {
      return {
        isError: true,
        result: { error: 'Field "include_completed" must be a boolean' },
      }
    }
    const softWaitCheck = this.resolveSoftWaitMs(args.wait_ms)
    if (!softWaitCheck.ok) {
      return { isError: true, result: { error: softWaitCheck.error } }
    }
    const offsetCheck = this.resolveOffset(args.offset)
    if (!offsetCheck.ok) {
      return { isError: true, result: { error: offsetCheck.error } }
    }
    const limitCheck = this.resolveLimitBytes(args.limit_bytes)
    if (!limitCheck.ok) {
      return { isError: true, result: { error: limitCheck.error } }
    }

    const includeCompleted = args.include_completed !== false
    const childSessionId = optTrimmedStr(args.child_session_id)

    if (
      childSessionId === undefined &&
      (offsetCheck.offset !== undefined || limitCheck.limitBytes !== undefined)
    ) {
      return {
        isError: true,
        result: { error: 'Fields "offset" and "limit_bytes" require "child_session_id"' },
      }
    }

    const effectiveWaitMs = softWaitCheck.waitMs

    if (childSessionId !== undefined) {
      const childMeta = this.getSessionMeta(childSessionId)
      if (!childMeta || childMeta.parentSessionId !== ctx.sessionId) {
        return {
          isError: true,
          result: {
            error: `Child session "${childSessionId}" not found or not owned by caller session`,
          },
        }
      }

      if (effectiveWaitMs > 0) {
        await this.withCallerTurnParked(ctx.sessionId, () =>
          this.waitForSingleChildStateChange(childSessionId, effectiveWaitMs, ctx.signal),
        )
      }

      const summary = await this.hostRuntime.getSessionSummary(childSessionId)
      const eventsResp = await this.hostRuntime
        .getSessionEvents({ sessionId: childSessionId, sinceSeq: 0, waitMs: 0 })
        .catch(() => null)

      const reply = eventsResp ? extractLastAssistantReply(eventsResp.events) : ''
      const tracked = this.trackedChildren.get(childSessionId)
      const mirrored = await this.mirrorChildArtifacts({
        parentSessionId: ctx.sessionId,
        childSessionId,
        childRoleId: childMeta.roleId,
        outputPath: tracked?.outputPath,
        callerCwd: tracked?.callerCwd ?? ctx.cwd,
        allowOutsideWorkspace: tracked?.allowOutsideWorkspace ?? false,
      })

      const rawState = summary?.state ?? eventsResp?.state ?? 'unknown'
      const stillStartingIdle =
        rawState === 'idle' &&
        tracked !== undefined &&
        summary !== null &&
        !this.hasRecordProgressedForTurn(tracked, summary)
      const state = stillStartingIdle ? 'running' : rawState
      const effectiveReply = stillStartingIdle ? '' : reply
      const isSettled = state !== 'unknown' && !isActiveSessionState(state)
      const shouldEmitTerminalFromStatus =
        isSettled &&
        tracked !== undefined &&
        !tracked.completed &&
        tracked.cancelledByCallerTurnEpoch < tracked.turnEpoch
      if (isSettled) {
        this.markChildCompleted(childSessionId, true)
        this.markChildConsumed(childSessionId)
      }
      if (shouldEmitTerminalFromStatus && tracked) {
        const terminalKind: DelegationChildLifecycleKind =
          state === 'error' ? 'error' : 'completed'
        const statusTitle = optTrimmedStr(summary?.title) ?? tracked.meta.subagentLabel
        const statusDesc =
          optTrimmedStr(summary?.subagentName) ??
          tracked.meta.subagentName ??
          tracked.meta.roleId
        const statusEngine =
          optTrimmedStr(summary?.engineId) ??
          optTrimmedStr(summary?.provider) ??
          tracked.meta.engine
        const statusSubagentMode = summary?.subagentMode ?? tracked.meta.subagentMode
        const statusCwd = optTrimmedStr(summary?.cwd) ?? tracked.meta.cwd
        const terminalSummary =
          state === 'error'
            ? optTrimmedStr(tracked.lastError)
            : optTrimmedStr(effectiveReply)
        if (terminalSummary) {
          if (state === 'error') {
            tracked.lastError = terminalSummary
          } else {
            tracked.lastSummary = terminalSummary
          }
        }
        this.emitChildLifecycleUpdate(
          ctx.sessionId,
          {
            childSessionId,
            ...(statusTitle ? { title: statusTitle } : {}),
            ...(statusDesc ? { description: statusDesc } : {}),
            ...(statusCwd ? { cwd: statusCwd } : {}),
            state: state === 'error' ? 'error' : 'idle',
            ...(statusSubagentMode ? { subagentMode: statusSubagentMode } : {}),
            roleId: tracked.meta.roleId,
            ...(statusEngine ? { engine: statusEngine } : {}),
            ...(optTrimmedStr(summary?.model) ? { model: optTrimmedStr(summary?.model) } : {}),
            ...(optTrimmedStr(summary?.effort) ? { effort: optTrimmedStr(summary?.effort) } : {}),
            canCancel: summary?.subagentCanCancel ?? true,
            ...(summary?.usage ? { usage: summary.usage } : {}),
            ...(summary?.subagentTiming ? { subagentTiming: summary.subagentTiming } : {}),
            createdAtMs: summary?.createdAtMs ?? tracked.turnStartedAtMs,
            elapsedMs: Math.max(0, this.now() - tracked.turnStartedAtMs),
          },
          tracked,
          terminalKind,
        )
      }
      const status = mapStateToChildStatus(state)
      const mode: 'one_shot' | 'continuable' =
        (childMeta.subagentMode ?? summary?.subagentMode) === 'continuable'
          ? 'continuable'
          : 'one_shot'
      const engine =
        optTrimmedStr(summary?.engineId) ??
        optTrimmedStr(summary?.provider) ??
        optTrimmedStr(childMeta.engine) ??
        'unknown'

      const elapsedMs =
        state !== 'unknown' && isActiveSessionState(state) && tracked !== undefined
          ? Math.max(0, this.now() - tracked.turnStartedAtMs)
          : undefined

      const payload = this.packWaitResponse({
        childSessionId,
        role: childMeta.roleId,
        engine,
        status,
        mode,
        reply: effectiveReply,
        artifacts: mirrored.artifacts,
        copiedToPath: mirrored.copiedToPath ?? tracked?.copiedToPath,
        warnings: mirrored.warnings,
        ...(offsetCheck.offset !== undefined ? { offset: offsetCheck.offset } : {}),
        ...(limitCheck.limitBytes !== undefined ? { limitBytes: limitCheck.limitBytes } : {}),
        extra: {
          state,
          ...(elapsedMs !== undefined ? { elapsed_ms: elapsedMs } : {}),
          ...(summary?.title !== undefined ? { title: summary.title } : {}),
        },
      })

      return { result: payload }
    }

    const fetchOwnedSummaries = async (): Promise<
      Array<{ readonly meta: DelegationSessionMeta; readonly summary: HostSessionSummary | null }>
    > => {
      const ownedChildren = this.listOwnedChildMetas(ctx.sessionId)
      return Promise.all(
        ownedChildren.map(async (child) => ({
          meta: child,
          summary: await this.hostRuntime.getSessionSummary(child.sessionId).catch(() => null),
        })),
      )
    }

    let summaries = await fetchOwnedSummaries()

    if (effectiveWaitMs > 0) {
      await this.withCallerTurnParked(ctx.sessionId, async () => {
        const deadlineMs = this.now() + effectiveWaitMs
        const isChildUnconsumedNonRunning = (
          childId: string,
          summary: HostSessionSummary | null,
        ): boolean => {
          if (!summary || summary.archived) return false
          if (isBlockedWaitingState(summary.state)) return true
          if (summary.state === 'idle' || summary.state === 'error') {
            const rec = this.trackedChildren.get(childId)
            if (summary.state === 'idle' && rec && !this.hasRecordProgressedForTurn(rec, summary)) {
              return false
            }
            return Boolean(
              rec &&
                rec.armedForWakeup &&
                rec.consumedTurnEpoch < rec.turnEpoch &&
                rec.cancelledByCallerTurnEpoch < rec.turnEpoch,
            )
          }
          return false
        }

        while (true) {
          if (ctx.signal?.aborted) break
          const hasAttentionReady = summaries.some(({ meta, summary }) =>
            isChildUnconsumedNonRunning(meta.sessionId, summary),
          )
          if (hasAttentionReady) break

          const runningIds = summaries
            .filter(({ meta, summary }) => {
              if (!summary || summary.archived) return false
              if (summary.state === 'running') return true
              if (summary.state === 'idle') {
                const rec = this.trackedChildren.get(meta.sessionId)
                return Boolean(rec && !this.hasRecordProgressedForTurn(rec, summary))
              }
              return false
            })
            .map(({ meta }) => meta.sessionId)
          if (runningIds.length === 0) break

          const remainingMs = deadlineMs - this.now()
          if (remainingMs <= 0) break

          const outcome = await this.waitForAnySessionChange(runningIds, remainingMs, ctx.signal)
          summaries = await fetchOwnedSummaries()
          if (outcome === 'aborted') break

          const anySettled = runningIds.some((id) => {
            const entry = summaries.find((s) => s.meta.sessionId === id)
            if (!entry || !entry.summary) return true
            if (entry.summary.state === 'running') return false
            if (entry.summary.state === 'idle') {
              const rec = this.trackedChildren.get(id)
              if (rec && !this.hasRecordProgressedForTurn(rec, entry.summary)) return false
            }
            return true
          })
          if (anySettled) break
          if (outcome === 'timeout' && this.now() >= deadlineMs) break
        }
      })
    }

    const items = summaries
      .map(({ meta, summary }) => {
        const tracked = this.trackedChildren.get(meta.sessionId)
        const rawState = summary?.state ?? 'unknown'
        const stillStartingIdle =
          rawState === 'idle' &&
          tracked !== undefined &&
          summary !== null &&
          !this.hasRecordProgressedForTurn(tracked, summary)
        const effectiveState: HostSessionState | 'unknown' = stillStartingIdle
          ? 'running'
          : rawState
        return { meta, summary, tracked, effectiveState }
      })
      .filter(({ summary, effectiveState }) => {
        if (includeCompleted) return true
        return (
          summary !== null &&
          !summary.archived &&
          effectiveState !== 'unknown' &&
          isActiveSessionState(effectiveState)
        )
      })
      .map(({ meta, summary, tracked, effectiveState }) => {
        const status = mapStateToChildStatus(effectiveState)
        const elapsedMs =
          effectiveState !== 'unknown' &&
          isActiveSessionState(effectiveState) &&
          tracked !== undefined
            ? Math.max(0, this.now() - tracked.turnStartedAtMs)
            : undefined
        const unconsumed = Boolean(
          tracked &&
            tracked.armedForWakeup &&
            tracked.consumedTurnEpoch < tracked.turnEpoch &&
            tracked.cancelledByCallerTurnEpoch < tracked.turnEpoch &&
            (effectiveState === 'idle' ||
              effectiveState === 'error' ||
              isBlockedWaitingState(effectiveState) !== undefined),
        )
        return {
          child_session_id: meta.sessionId,
          role: meta.roleId,
          engine:
            optTrimmedStr(summary?.engineId) ??
            optTrimmedStr(summary?.provider) ??
            optTrimmedStr(meta.engine) ??
            'unknown',
          state: effectiveState,
          status,
          mode:
            (meta.subagentMode ?? summary?.subagentMode) === 'continuable'
              ? 'continuable'
              : 'one_shot',
          ...(elapsedMs !== undefined ? { elapsed_ms: elapsedMs } : {}),
          ...(unconsumed ? { unconsumed: true } : {}),
          ...(summary?.title ?? meta.subagentLabel
            ? { title: summary?.title ?? meta.subagentLabel }
            : {}),
          ...(summary?.lastActivityMs !== undefined
            ? { last_activity_ms: summary.lastActivityMs }
            : {}),
        }
      })

    const included: typeof items = []
    let truncated = false
    for (const item of items) {
      included.push(item)
      const candidate = {
        children: included,
        total: items.length,
        truncated: truncated || included.length < items.length,
      }
      if (jsonBytes(candidate) > this.maxJsonBytes) {
        included.pop()
        truncated = true
        break
      }
    }
    if (included.length < items.length) {
      truncated = true
    }

    return {
      result: {
        children: included,
        total: items.length,
        truncated,
      },
    }
  }

  private async handleCancel(
    ctx: MetisDelegationNativeToolCallContext,
    args: Record<string, unknown>,
  ): Promise<MetisDelegationNativeToolResult> {
    const childSessionId = optTrimmedStr(args.child_session_id)
    if (!childSessionId) {
      return {
        isError: true,
        result: { error: 'Field "child_session_id" must be a non-empty string' },
      }
    }

    const childMeta = this.getSessionMeta(childSessionId)
    if (!childMeta || childMeta.parentSessionId !== ctx.sessionId) {
      return {
        isError: true,
        result: {
          error: `Child session "${childSessionId}" not found or not owned by caller session`,
        },
      }
    }

    const record = this.trackedChildren.get(childSessionId)
    if (record) {
      record.cancelledByCallerTurnEpoch = record.turnEpoch
    }
    this.evictChildFromParentQueue(ctx.sessionId, childSessionId)
    await this.hostRuntime.cancelSession(childSessionId)
    this.markChildCompleted(childSessionId, true)
    this.emitChildLifecycleUpdate(
      ctx.sessionId,
      {
        childSessionId,
        ...(childMeta.subagentLabel ? { title: childMeta.subagentLabel } : {}),
        ...(childMeta.subagentName ?? childMeta.roleId
          ? { description: childMeta.subagentName ?? childMeta.roleId }
          : {}),
        ...(childMeta.cwd ? { cwd: childMeta.cwd } : {}),
        state: 'idle',
        ...(childMeta.subagentMode ? { subagentMode: childMeta.subagentMode } : {}),
        roleId: childMeta.roleId,
        ...(childMeta.engine ? { engine: childMeta.engine } : {}),
        stopReason: 'cancelled',
        canCancel: true,
        ...(record ? { elapsedMs: Math.max(0, this.now() - record.turnStartedAtMs) } : {}),
      },
      record,
      'cancelled',
    )
    return {
      result: {
        child_session_id: childSessionId,
        status: 'cancelled',
      },
    }
  }

  /**
   * Cancel a delegated child owned by `parentSessionId`, marking its current turn
   * cancelled so no spurious completion wakeup fires afterwards.
   */
  async cancelChild(parentSessionId: string, childSessionId: string): Promise<boolean> {
    const res = await this.handleCancel(
      { sessionId: parentSessionId },
      { child_session_id: childSessionId },
    )
    return !res.isError
  }

  /**
   * Dispatch native `agent_spawn`, `agent_send`, `agent_status`, and `agent_cancel`
   * tool calls.
   */
  async callTool(
    ctx: MetisDelegationNativeToolCallContext,
    tool: MetisDelegationToolName,
    args: Record<string, unknown>,
  ): Promise<MetisDelegationNativeToolResult> {
    if (!ctx || typeof ctx.sessionId !== 'string' || ctx.sessionId.trim().length === 0) {
      return {
        isError: true,
        result: { error: 'Caller sessionId is required' },
      }
    }
    if (!isPlainRecord(args)) {
      return {
        isError: true,
        result: { error: 'Tool arguments must be an object' },
      }
    }
    if (containsNulByte(args)) {
      return {
        isError: true,
        result: { error: 'Tool arguments must not contain NUL bytes' },
      }
    }

    const callerMeta = this.sessionMetaStore.getSessionMeta(ctx.sessionId)
    if (callerMeta?.origin === 'sidecar') {
      return {
        isError: true,
        result: {
          error: 'Sidecar Ask sessions are strictly toolless and cannot invoke delegation tools',
        },
      }
    }

    switch (tool) {
      case 'agent_spawn':
        if (this.drainPaused) {
          return {
            isError: true,
            result: {
              code: 'SERVER_DRAINING',
              error:
                'Host is draining for graceful restart; spawning new subagents is temporarily paused',
            },
          }
        }
        return this.handleSpawn(ctx, args)
      case 'agent_send':
        if (this.drainPaused) {
          return {
            isError: true,
            result: {
              code: 'SERVER_DRAINING',
              error:
                'Host is draining for graceful restart; sending new subagent turns is temporarily paused',
            },
          }
        }
        return this.handleSend(ctx, args)
      case 'agent_status':
        return this.handleStatus(ctx, args)
      case 'agent_cancel':
        return this.handleCancel(ctx, args)
      default:
        return {
          isError: true,
          result: { error: `Unsupported delegation tool: ${String(tool)}` },
        }
    }
  }
}
