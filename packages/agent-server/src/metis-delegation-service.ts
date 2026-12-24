import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  DEFAULT_METIS_ROLE_ID,
  evaluateMetisPermission,
  isValidRoleId,
  resolveCanonicalRoleId,
  type HostCreateSessionRequest,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsResponse,
  type HostSessionEventsResponse,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionSummary,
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
import type { MetisRoleRegistry } from './roles.ts'

export const MAX_DELEGATION_JSON_BYTES = 8_704 // 8.5 KiB (under agy's 10,240 B spill cliff)
export const DEFAULT_MAX_DELEGATION_DEPTH = 2
export const DEFAULT_MAX_ACTIVE_CHILDREN = 8
export const DEFAULT_WAIT_TIMEOUT_MS = 120_000
export const MAX_WAIT_TIMEOUT_MS = 300_000
export const MAX_TRACKED_CHILDREN = 512
const DEFAULT_POLL_WAIT_MS = 5_000
const MIN_WAIT_TIMEOUT_MS = 50
const MAX_ANCESTOR_HOPS = 64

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

export interface DelegationHostRuntimeLike {
  createSession(
    request: HostCreateSessionRequest,
  ): Promise<{ readonly session?: HostSessionSummary; readonly sessionId?: string }>
  sendPrompt(sessionId: string, text: string): Promise<void>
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
}

export interface DelegationSessionMeta {
  readonly sessionId: string
  readonly roleId: string
  readonly cwd?: string
  readonly engine?: string
  readonly origin?: 'subagent'
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly delegationDepth?: number
}

export interface DelegationSessionMetaStoreLike {
  getSessionMeta(sessionId: string): DelegationSessionMeta | undefined
  listChildSessions(parentSessionId: string): readonly DelegationSessionMeta[]
  recordDelegatedChildMeta?(meta: DelegationSessionMeta): void
}

export interface MetisDelegationServiceOptions {
  readonly hostRuntime: DelegationHostRuntimeLike
  readonly roleRegistry: MetisRoleRegistry
  readonly sessionMetaStore: DelegationSessionMetaStoreLike
  readonly fileArtifactStore: MetisFileArtifactStore
  readonly now?: () => number
  readonly maxJsonBytes?: number
  readonly defaultMaxDepth?: number
  readonly defaultMaxActiveChildren?: number
  readonly defaultWaitTimeoutMs?: number
  readonly maxWaitTimeoutMs?: number
  readonly pollWaitMs?: number
  readonly maxTrackedChildren?: number
  readonly homeDir?: string
  readonly metisHome?: string
}

interface TrackedChildRecord {
  readonly meta: DelegationSessionMeta
  readonly outputPath?: string
  readonly callerCwd?: string
  readonly allowOutsideWorkspace: boolean
  copiedToPath?: string
  completed: boolean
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
  readonly status: 'completed' | 'error' | 'cancelled' | 'timed_out'
  readonly reply: string
  readonly stopReason?: string
  readonly error?: string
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

function truncateUtf8ToBytes(value: string, maxBytes: number, suffix = '… [truncated]'): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  if (budget === 0) return suffix.slice(0, maxBytes)

  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return `${value.slice(0, low)}${suffix}`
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
  private readonly now: () => number
  private readonly maxJsonBytes: number
  private readonly defaultMaxDepth: number
  private readonly defaultMaxActiveChildren: number
  private readonly defaultWaitTimeoutMs: number
  private readonly maxWaitTimeoutMs: number
  private readonly pollWaitMs: number
  private readonly maxTrackedChildren: number
  private readonly homeDir?: string
  private readonly metisHome: string

  private readonly trackedChildren = new Map<string, TrackedChildRecord>()
  private readonly inFlightSpawnsByParent = new Map<string, number>()

  constructor(options: MetisDelegationServiceOptions) {
    this.hostRuntime = options.hostRuntime
    this.roleRegistry = options.roleRegistry
    this.sessionMetaStore = options.sessionMetaStore
    this.fileArtifactStore = options.fileArtifactStore
    this.now = options.now ?? (() => Date.now())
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
    this.pollWaitMs =
      typeof options.pollWaitMs === 'number' &&
      Number.isFinite(options.pollWaitMs) &&
      options.pollWaitMs >= 10
        ? Math.floor(options.pollWaitMs)
        : DEFAULT_POLL_WAIT_MS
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
  }

  /**
   * Remove delegation tracking state for `sessionId` and any child sessions owned by it.
   */
  forgetSession(sessionId: string): void {
    const trimmed = optTrimmedStr(sessionId)
    if (!trimmed) return
    this.trackedChildren.delete(trimmed)
    for (const [childId, record] of this.trackedChildren) {
      if (record.meta.parentSessionId === trimmed) {
        this.trackedChildren.delete(childId)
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

  private resolveChildCwd(
    requestedCwd: string | undefined,
    callerCwd: string | undefined,
    allowOutsideWorkspace: boolean,
  ):
    | { readonly ok: true; readonly cwd?: string }
    | { readonly ok: false; readonly error: string } {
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

  private async waitForChildTurnCompletion(
    childSessionId: string,
    sinceSeq: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<WaitTurnOutcome> {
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

    while (true) {
      if (signal?.aborted) {
        await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
        return {
          status: 'cancelled',
          reply: currentReply(),
          error: `Wait cancelled while waiting for child session "${childSessionId}"`,
        }
      }

      const pollStartedAt = this.now()
      const remainingMs = deadlineMs - pollStartedAt
      if (remainingMs <= 0) {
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
        await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
        return {
          status: 'cancelled',
          reply: currentReply(),
          error: `Wait cancelled while waiting for child session "${childSessionId}"`,
        }
      }

      if (raced.kind === 'timed_out') {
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
          await this.hostRuntime.cancelSession(childSessionId).catch(() => {})
          return {
            status: 'cancelled',
            reply: currentReply(),
            error: `Wait cancelled while waiting for child session "${childSessionId}"`,
          }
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
  }): Record<string, unknown> {
    let reply = input.reply
    let artifacts = [...input.artifacts]
    let warnings = [...input.warnings]
    let truncated = false

    const build = (): Record<string, unknown> => ({
      child_session_id: input.childSessionId,
      role: input.role,
      engine: input.engine,
      status: input.status,
      mode: input.mode,
      ...(input.stopReason !== undefined ? { stop_reason: input.stopReason } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      reply,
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
    // First shrink reply while keeping artifact refs intact.
    const withoutReplyOverhead = jsonBytes({ ...build(), reply: '' })
    const replyBudget = Math.max(0, this.maxJsonBytes - withoutReplyOverhead - 32)
    reply = replyBudget > 0 ? truncateUtf8ToBytes(reply, replyBudget) : ''
    payload = build()

    while (reply.length > 0 && jsonBytes(payload) > this.maxJsonBytes) {
      const nextBudget = Math.floor(Buffer.byteLength(reply, 'utf8') * 0.7)
      reply = nextBudget > 16 ? truncateUtf8ToBytes(reply, nextBudget) : ''
      payload = build()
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

    if (args.wait !== undefined && typeof args.wait !== 'boolean') {
      return { isError: true, result: { error: 'Field "wait" must be a boolean' } }
    }
    const wait = args.wait === true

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
      allowOutsideWorkspace = callerRole.permissions.sandbox === 'unrestricted'

      const cwdResolution = this.resolveChildCwd(requestedCwd, callerCwd, allowOutsideWorkspace)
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

      const targetEngine =
        optTrimmedStr(targetRole.runtime?.engineAffinity ?? undefined) ??
        optTrimmedStr(callerMeta.engine)
      const targetModel =
        requestedModel ?? optTrimmedStr(targetRole.runtime?.preferredModel ?? undefined)
      const targetEffort = optTrimmedStr(targetRole.runtime?.effort ?? undefined)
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
      }

      this.sessionMetaStore.recordDelegatedChildMeta?.(childMeta)
      this.trackChildRecord(childSessionId, {
        meta: childMeta,
        ...(outputPath !== undefined ? { outputPath } : {}),
        ...(callerCwd !== undefined ? { callerCwd } : {}),
        allowOutsideWorkspace,
        completed: false,
      })

      try {
        await this.hostRuntime.sendPrompt(childSessionId, prompt)
      } catch (err) {
        this.trackedChildren.delete(childSessionId)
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
    } finally {
      this.releaseInFlightSpawn(ctx.sessionId)
    }

    if (!wait) {
      return {
        result: {
          child_session_id: childSessionId,
          role: resolvedTargetRoleId,
          engine: childEngine,
          status: 'running',
          mode,
        },
      }
    }

    const outcome = await this.waitForChildTurnCompletion(
      childSessionId,
      0,
      timeoutCheck.timeoutMs,
      ctx.signal,
    )
    this.markChildCompleted(childSessionId, true)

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

    this.markChildCompleted(childSessionId, false)
    await this.hostRuntime.sendPrompt(childSessionId, prompt)

    if (!wait) {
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

    const outcome = await this.waitForChildTurnCompletion(
      childSessionId,
      sinceSeq,
      timeoutCheck.timeoutMs,
      ctx.signal,
    )
    this.markChildCompleted(childSessionId, true)

    const tracked = this.trackedChildren.get(childSessionId)
    const mirrored = await this.mirrorChildArtifacts({
      parentSessionId: ctx.sessionId,
      childSessionId,
      childRoleId: childMeta.roleId,
      outputPath: tracked?.outputPath,
      callerCwd: tracked?.callerCwd ?? ctx.cwd,
      allowOutsideWorkspace: tracked?.allowOutsideWorkspace ?? false,
    })

    const payload = this.packWaitResponse({
      childSessionId,
      role: childMeta.roleId,
      engine: childEngine,
      status: outcome.status,
      mode: 'continuable',
      reply: outcome.reply,
      artifacts: mirrored.artifacts,
      copiedToPath: mirrored.copiedToPath ?? tracked?.copiedToPath,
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
    const includeCompleted = args.include_completed !== false
    const childSessionId = optTrimmedStr(args.child_session_id)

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

      const state = summary?.state ?? eventsResp?.state ?? 'unknown'
      if (state !== 'unknown' && !isActiveSessionState(state)) {
        this.markChildCompleted(childSessionId, true)
      }
      const status =
        state === 'idle'
          ? 'completed'
          : isActiveSessionState(state === 'unknown' ? undefined : state)
            ? 'running'
            : state
      const mode: 'one_shot' | 'continuable' =
        (childMeta.subagentMode ?? summary?.subagentMode) === 'continuable'
          ? 'continuable'
          : 'one_shot'
      const engine =
        optTrimmedStr(summary?.engineId) ??
        optTrimmedStr(summary?.provider) ??
        optTrimmedStr(childMeta.engine) ??
        'unknown'

      const payload = this.packWaitResponse({
        childSessionId,
        role: childMeta.roleId,
        engine,
        status,
        mode,
        reply,
        artifacts: mirrored.artifacts,
        copiedToPath: mirrored.copiedToPath ?? tracked?.copiedToPath,
        warnings: mirrored.warnings,
        extra: {
          state,
          ...(summary?.title !== undefined ? { title: summary.title } : {}),
        },
      })

      return { result: payload }
    }

    const ownedChildren = this.listOwnedChildMetas(ctx.sessionId)
    const summaries = await Promise.all(
      ownedChildren.map(async (child) => ({
        meta: child,
        summary: await this.hostRuntime.getSessionSummary(child.sessionId).catch(() => null),
      })),
    )

    const items = summaries
      .filter(({ summary }) => {
        if (includeCompleted) return true
        return summary !== null && !summary.archived && isActiveSessionState(summary.state)
      })
      .map(({ meta, summary }) => {
        const state = summary?.state ?? 'unknown'
        const status =
          state === 'idle'
            ? 'completed'
            : isActiveSessionState(state === 'unknown' ? undefined : state)
              ? 'running'
              : state
        return {
          child_session_id: meta.sessionId,
          role: meta.roleId,
          engine:
            optTrimmedStr(summary?.engineId) ??
            optTrimmedStr(summary?.provider) ??
            optTrimmedStr(meta.engine) ??
            'unknown',
          state,
          status,
          mode:
            (meta.subagentMode ?? summary?.subagentMode) === 'continuable'
              ? 'continuable'
              : 'one_shot',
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

    await this.hostRuntime.cancelSession(childSessionId)
    this.markChildCompleted(childSessionId, true)
    return {
      result: {
        child_session_id: childSessionId,
        status: 'cancelled',
      },
    }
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

    switch (tool) {
      case 'agent_spawn':
        return this.handleSpawn(ctx, args)
      case 'agent_send':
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
