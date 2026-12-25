import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'

// Strictly Node 24 erasableSyntaxOnly compatible: no enum, no namespace, no parameter properties.

export type WorkId = `wrk_${string}`
export type RunId = `run_${string}`
export type ArtifactId = `art_${string}`
export type EventId = `evt_${string}`
export type MountId = `mnt_${string}`
export type OutboxId = `obx_${string}`
export type SubscriptionId = `sub_${string}`
export type CardId = `crd_${string}`
export type SnapId = `snp_${string}`
export type ChiefMessageId = `cmsg_${string}`
export type ChiefRolloverId = `cro_${string}`

export type IdPrefix =
  | 'wrk'
  | 'run'
  | 'art'
  | 'evt'
  | 'mnt'
  | 'obx'
  | 'sub'
  | 'crd'
  | 'snp'
  | 'cmsg'
  | 'cro'

export const WORK_STATUSES = [
  'shaping',
  'ready',
  'active',
  'blocked',
  'review',
  'done',
  'superseded',
  'composted',
] as const
export type WorkStatus = (typeof WORK_STATUSES)[number]

export const ACTIVE_WORK_STATUSES: readonly WorkStatus[] = [
  'shaping',
  'ready',
  'active',
  'blocked',
  'review',
]

export const TERMINAL_WORK_STATUSES: readonly WorkStatus[] = [
  'done',
  'superseded',
  'composted',
]

export const WORK_CADENCES = ['once', 'recurring', 'decaying'] as const
export type WorkCadence = (typeof WORK_CADENCES)[number]

export const AUTONOMY_LEVELS = ['off', 'observe', 'auto'] as const
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number]
export type AutonomyMode = AutonomyLevel

export const EDGE_KINDS = [
  'parent_of',
  'blocks',
  'supersedes',
  'contradicts',
  'discovered_from',
  'relates_to',
] as const
export type EdgeKind = (typeof EDGE_KINDS)[number]

export const RUN_KINDS = ['execute', 'ask', 'audit', 'router', 'hygiene'] as const
export type RunKind = (typeof RUN_KINDS)[number]

export const RUN_STATUSES = [
  'queued',
  'running',
  'paused',
  'parked',
  'completed',
  'failed',
  'cancelled',
  'rotated',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

export const ARTIFACT_KINDS = [
  'diff',
  'decision',
  'lesson',
  'spec',
  'proof',
  'digest',
  'note',
] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export const HERITAGE_ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'decision',
  'spec',
  'lesson',
]

export const ARTIFACT_FRESHNESS_VALUES = ['fresh', 'stale', 'superseded'] as const
export type ArtifactFreshness = (typeof ARTIFACT_FRESHNESS_VALUES)[number]

export const ATTENTION_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const
export type AttentionLevel = (typeof ATTENTION_LEVELS)[number]

export const MODEL_TIERS = ['cheap_fast', 'standard', 'strong_reasoning'] as const
export type ModelTier = (typeof MODEL_TIERS)[number]

export const OUTBOX_STATUSES = ['pending', 'processing', 'delivered', 'dead'] as const
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number]

export const SUBSCRIPTION_MODES = ['direct', 'ask_only', 'review_sync'] as const
export type SubscriptionMode = (typeof SUBSCRIPTION_MODES)[number]

export const WORKSPACE_DRIVER_KINDS = ['null', 'folder', 'git', 'svn_rbt'] as const
export type WorkspaceDriverKind = (typeof WORKSPACE_DRIVER_KINDS)[number]

export const GLASS_BOX_CARD_KINDS = ['review', 'decision', 'conflict', 'andon', 'digest'] as const
export type GlassBoxCardKind = (typeof GLASS_BOX_CARD_KINDS)[number]

export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

export type CardActionId =
  | 'approve'
  | 'redirect'
  | 'defer'
  | 'takeover'
  | 'supersede'
  | 'compost'
  | 'ask_followup'

export type ForkGuardCode =
  | 'ERR_FORK_MAX_DEPTH'
  | 'ERR_FORK_MAX_CHILDREN'
  | 'ERR_FORK_RUN_QUOTA'
  | 'ERR_FORK_NOT_ATOMIC_WORK'
  | 'ERR_FORK_NON_FRONTIER'

export type WorkErrorCode =
  | ForkGuardCode
  | 'ERR_SCHEMA_TOO_NEW'
  | 'ERR_NOT_FOUND'
  | 'ERR_CONFLICT'
  | 'ERR_CYCLE_DETECTED'
  | 'ERR_INVALID_INPUT'
  | 'ERR_GUARD_OVERRIDE_FORBIDDEN'
  | 'ERR_WORKSPACE_INVALID'
  | 'ERR_WORKSPACE_PATH_ESCAPE'
  | 'ERR_WORKSPACE_OP_UNSUPPORTED'
  | 'ERR_FORBIDDEN_IN_ASK_MODE'
  | 'ERR_EXECUTOR_NOT_FOUND'
  | 'ERR_EXECUTOR_FAILED'
  | 'ERR_SLOT_EXHAUSTED'
  | 'ERR_REVIEW_BACKPRESSURE'
  | 'ERR_MCP_INVALID_REQUEST'
  | 'ERR_CHANNEL_FAILED'

export class WorkKernelError extends Error {
  readonly code: WorkErrorCode
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: WorkErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'WorkKernelError'
    this.code = code
    this.details = details
  }
}

export interface RealityAnchor {
  readonly kind: 'file_sha256' | 'file_exists' | 'work_ref' | 'artifact_ref' | 'git_ref' | 'svn_rev' | 'pr_state' | 'custom'
  readonly target: string
  readonly expected?: string
  readonly label?: string
}

export interface FsrsCadenceState {
  readonly model?: 'fsrs'
  readonly stabilityDays: number
  readonly difficulty?: number
  readonly targetRetrievability?: number
  readonly lastReviewedAt: string
  readonly lastRetrievability?: number
  readonly reawakenedAt?: string
  readonly reviewCount?: number
}

export interface RecurringCadenceState {
  readonly intervalMs: number
  readonly nextDueAt: string
  readonly lastCompletedAt?: string
  readonly gentle?: boolean
}

export type CadenceState = Readonly<Record<string, unknown>>

export interface WorkspaceMount {
  readonly id: MountId
  readonly driver: WorkspaceDriverKind
  readonly rootPath: string
  readonly config: Readonly<Record<string, unknown>>
  readonly createdAt: string
}
export type WorkspaceMountRecord = WorkspaceMount

export interface Work {
  readonly id: WorkId
  readonly title: string
  readonly summary: string
  readonly livingSpec: string
  readonly status: WorkStatus
  readonly cadence: WorkCadence
  readonly cadenceState: CadenceState
  readonly autonomy: AutonomyLevel
  readonly prototypeMode: boolean
  readonly workspaceMountId: MountId | null
  readonly projectKey: string | null
  readonly acceptance: readonly string[]
  readonly anchors: readonly RealityAnchor[]
  readonly traits: Readonly<Record<string, unknown>>
  readonly priorityScore: number
  readonly ttlAt: string | null
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}
export type WorkRecord = Work

export interface WorkEdge {
  readonly fromId: WorkId
  readonly toId: WorkId
  readonly kind: EdgeKind
  readonly reason: string
  readonly createdAt: string
}
export type WorkEdgeRecord = WorkEdge

export interface Run {
  readonly id: RunId
  readonly workId: WorkId | null
  readonly kind: RunKind
  readonly executorId: string
  readonly status: RunStatus
  readonly inputsDelivered: number
  readonly inputsRead: number
  readonly spawnsUsed: number
  readonly contextWatermark: number
  readonly summary: string
  readonly startedAt: string
  readonly endedAt: string | null
}
export type RunRecord = Run

export interface Artifact {
  readonly id: ArtifactId
  readonly workId: WorkId
  readonly runId: RunId | null
  readonly kind: ArtifactKind
  readonly title: string
  readonly contentHash: string
  readonly depAnchors: readonly RealityAnchor[]
  readonly freshness: ArtifactFreshness
  readonly l1Summary: string
  readonly l2Detail: Readonly<Record<string, unknown>>
  readonly createdAt: string
}
export type ArtifactRecord = Artifact

export interface WorkEvent {
  readonly seq: number
  readonly id: EventId
  readonly ts: string
  readonly workId: WorkId | null
  readonly runId: RunId | null
  readonly actor: string
  readonly type: string
  readonly payload: Readonly<Record<string, unknown>>
}
export type WorkEventRecord = WorkEvent

export interface OutboxItem {
  readonly id: OutboxId
  readonly eventSeq: number
  readonly target: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: OutboxStatus
  readonly attempts: number
  readonly nextRetryAt: string
}
export type OutboxRecord = OutboxItem

export interface Subscription {
  readonly id: SubscriptionId
  readonly channelId: string
  readonly threadKey: string
  readonly workId: WorkId
  readonly runId: RunId | null
  readonly mode: SubscriptionMode
  readonly active: boolean
  readonly createdAt: string
  readonly updatedAt: string
}
export type SubscriptionRecord = Subscription

export interface GuardOverride {
  readonly reason: string
  readonly allowGuards: readonly ForkGuardCode[]
}

export interface IntakeClassifierCandidate {
  readonly title: string
  readonly summary: string
  readonly livingSpec: string
  readonly projectKey: string | null
}

export interface IntakeMatchSummary {
  readonly id: WorkId
  readonly title: string
  readonly summary: string
  readonly status: WorkStatus
  readonly projectKey: string | null
  readonly score: number
}

export type IntakeVerdict =
  | { readonly decision: 'distinct'; readonly reason: string }
  | {
      readonly decision: 'duplicate'
      readonly targetWorkId: WorkId
      readonly confidence: number
      readonly mergeNote: string
    }
  | {
      readonly decision: 'contradicts'
      readonly targetWorkId: WorkId
      readonly confidence: number
      readonly conflictSummary: string
      readonly proposedOptions: readonly string[]
    }

export type IntakeClassifier = (
  candidate: IntakeClassifierCandidate,
  matches: readonly IntakeMatchSummary[],
) => Promise<IntakeVerdict> | IntakeVerdict

export type AnchorCheckStatus = 'valid' | 'drifted' | 'resolved' | 'missing' | 'unknown'

export interface AnchorCheckResult {
  readonly anchor: RealityAnchor
  readonly status: AnchorCheckStatus
  readonly observed?: string
  readonly detail?: string
}

export type AnchorVerifier = (anchor: RealityAnchor) => Promise<AnchorCheckResult> | AnchorCheckResult

export interface GlassBoxCardAction {
  readonly id: CardActionId
  readonly label: string
  readonly primary?: boolean
  readonly requiresChecklist?: readonly string[]
}

export interface GlassBoxCard {
  readonly cardId: CardId
  readonly workId: WorkId
  readonly kind: GlassBoxCardKind
  readonly attentionLevel: AttentionLevel
  readonly createdAt: string
  readonly l1: {
    readonly badge: string
    readonly title: string
    readonly deltaLine: string
    readonly risk: RiskLevel
    readonly reversible: boolean
    readonly intentionalFriction: boolean
    readonly confidence: number
    readonly actions: readonly GlassBoxCardAction[]
  }
  readonly l2: {
    readonly rationale: string
    readonly rejectedOptions: ReadonlyArray<{
      readonly option: string
      readonly reasonRejected: string
      readonly tradeoffs?: Readonly<Record<string, string>>
    }>
    readonly semanticDiffChunks: ReadonlyArray<{
      readonly scope: string
      readonly changeKind: 'contract' | 'logic' | 'test' | 'config' | 'refactor' | 'doc'
      readonly summary: string
      readonly files?: readonly string[]
    }>
    readonly testProofs: ReadonlyArray<{
      readonly label: string
      readonly status: 'passed' | 'failed' | 'skipped'
      readonly summary: string
      readonly artifactId?: ArtifactId
    }>
    readonly seamfulBlindspots: readonly string[]
  }
  readonly l3: {
    readonly artifactRefs: ReadonlyArray<{
      readonly artifactId: ArtifactId
      readonly kind: ArtifactKind
      readonly contentHash: string
      readonly uri: string
    }>
    readonly runIds: readonly RunId[]
    readonly eventSeqRange: readonly [number, number]
    readonly workspaceDiffRef?: {
      readonly mountId: MountId
      readonly fromSnapId: string
      readonly toSnapId: string
    }
    readonly externalReviewUrl?: string
  }
}

export interface ReviewBackpressureStatus {
  readonly backpressured: boolean
  readonly pendingReviews: number
  readonly maxPendingReviews: number
  readonly recommendedAction: 'dispatch_execute' | 'pause_execute_run_audit_or_hygiene'
}

export interface ReadyFrontierEntry {
  readonly work: Work
  readonly computedScore: number
  readonly focusWeight: number
  readonly downstreamBlocksCount: number
  readonly urgency: number
}

export interface ParentProgressRollup {
  readonly parentId: WorkId
  readonly total: number
  readonly done: number
  readonly active: number
  readonly review: number
  readonly ready: number
  readonly blocked: number
  readonly shaping: number
  readonly superseded: number
  readonly composted: number
  readonly completionRatio: number
  readonly allChildrenTerminal: boolean
}

export interface HeritageItem {
  readonly sourceWorkId: WorkId
  readonly sourceArtifactId: ArtifactId
  readonly kind: 'decision' | 'spec' | 'lesson'
  readonly title: string
  readonly l1Summary: string
  readonly l2Detail: Readonly<Record<string, unknown>>
  readonly contentHash: string
  readonly content: string | null
}

export interface HeritageBundle {
  readonly sourceWorkId: WorkId
  readonly sourceTitle: string
  readonly sourceStatus: WorkStatus
  readonly sourceProjectKey: string | null
  readonly extractedAt: string
  readonly livingSpec: string
  readonly acceptance: readonly string[]
  readonly items: readonly HeritageItem[]
}

export interface DigestSummary {
  readonly generatedAt: string
  readonly attentionLevel: 'L2'
  readonly backpressure: ReviewBackpressureStatus
  readonly counts: Readonly<Record<WorkStatus, number>>
  readonly topReady: readonly ReadyFrontierEntry[]
  readonly pendingReviewCards: readonly GlassBoxCard[]
  readonly conflictCards: readonly GlassBoxCard[]
  readonly staleWorkIds: readonly WorkId[]
}

// 100% injectable deterministic runtime dependencies
export interface Clock {
  nowIso(): string
  nowMs(): number
}

export interface IdGen {
  next(prefix: IdPrefix): string
}

export interface ProcessRunOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly stdin?: string | Uint8Array
  readonly timeoutMs?: number
}

export interface ProcessRunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface ProcessRunner {
  exec(bin: string, args: readonly string[], opts?: ProcessRunOptions): Promise<ProcessRunResult>
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs?: number
}

export interface HttpResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>
}

export function createSystemClock(): Clock {
  return {
    nowIso(): string {
      return new Date().toISOString()
    },
    nowMs(): number {
      return Date.now()
    },
  }
}

export function createDefaultIdGen(): IdGen {
  return {
    next(prefix: IdPrefix): string {
      const ts = Date.now().toString(36).padStart(9, '0')
      const rand = randomBytes(6).toString('hex')
      return `${prefix}_${ts}${rand}`
    },
  }
}

export function createNodeProcessRunner(): ProcessRunner {
  return {
    exec(bin: string, args: readonly string[], opts?: ProcessRunOptions): Promise<ProcessRunResult> {
      return new Promise((resolve) => {
        const child = execFile(
          bin,
          [...args],
          {
            cwd: opts?.cwd,
            env: opts?.env ? { ...process.env, ...opts.env } : undefined,
            timeout: opts?.timeoutMs ?? 15_000,
            maxBuffer: 4 * 1024 * 1024,
            encoding: 'utf8',
          },
          (error, stdout, stderr) => {
            if (!error) {
              resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
              return
            }
            const errObj = error as NodeJS.ErrnoException & { code?: number | string }
            const exitCode = typeof errObj.code === 'number' ? errObj.code : 1
            resolve({
              exitCode,
              stdout: stdout ?? '',
              stderr: stderr || error.message,
            })
          },
        )
        if (opts?.stdin !== undefined && child.stdin) {
          child.stdin.write(opts.stdin)
          child.stdin.end()
        }
      })
    },
  }
}

export function isTerminalWorkStatus(status: WorkStatus): boolean {
  return status === 'done' || status === 'superseded' || status === 'composted'
}

export function isActiveWorkStatus(status: WorkStatus): boolean {
  return !isTerminalWorkStatus(status)
}

// ---------------------------------------------------------------------------
// Metis Chief (Unified Continuous Companion) Zero-Dep Types
// ---------------------------------------------------------------------------

export const DEFAULT_CHIEF_THREAD_ID = 'main' as const

export const CHIEF_MESSAGE_KINDS = [
  'user',
  'assistant',
  'system_notice',
  'phase_divider',
  'work_card',
  'delegation_card',
  'approval_card',
  'rollover_marker',
] as const
export type ChiefMessageKind = (typeof CHIEF_MESSAGE_KINDS)[number]

export const CHIEF_MESSAGE_ROLES = ['user', 'assistant', 'system'] as const
export type ChiefMessageRole = (typeof CHIEF_MESSAGE_ROLES)[number]

export const CHIEF_ROLLOVER_REASONS = [
  'initial',
  'watermark',
  'engine_switch',
  'model_switch',
  'recovery',
  'manual',
] as const
export type ChiefRolloverReason = (typeof CHIEF_ROLLOVER_REASONS)[number]

export const MAX_CHIEF_MEMORY_SNAPSHOT_BYTES = 2560
export const MAX_CHIEF_MEMORY_PREFERENCES = 10
export const MAX_CHIEF_MEMORY_DECISIONS = 12
export const MAX_CHIEF_MEMORY_OPEN_THREADS = 12
export const MAX_CHIEF_MEMORY_DIGEST_BYTES = 900

export interface ChiefMemoryDecision {
  readonly workId?: string
  readonly summary: string
  readonly decidedAt: string
}

export interface ChiefMemoryOpenThread {
  readonly topic: string
  readonly workId?: string
  readonly childSessionId?: string
  readonly workspace?: string
  readonly status: string
}

export interface ChiefMemorySnapshot {
  readonly schemaVersion: 1
  readonly userPreferences: readonly string[]
  readonly activeDecisions: readonly ChiefMemoryDecision[]
  readonly openThreads: readonly ChiefMemoryOpenThread[]
  readonly recentRolloverDigest: string
  readonly legacyCoordinatorRefs?: Readonly<Record<string, string>>
}

export const DEFAULT_CHIEF_MEMORY_SNAPSHOT: ChiefMemorySnapshot = Object.freeze({
  schemaVersion: 1,
  userPreferences: Object.freeze([]),
  activeDecisions: Object.freeze([]),
  openThreads: Object.freeze([]),
  recentRolloverDigest: '',
})

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let used = 0
  let out = ''
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return out
}

function measureSnapshotBytes(snapshot: ChiefMemorySnapshot): number {
  return Buffer.byteLength(JSON.stringify(snapshot), 'utf8')
}

export function normalizeChiefMemorySnapshot(raw: unknown): ChiefMemorySnapshot {
  const source =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  const userPreferences: string[] = []
  if (Array.isArray(source.userPreferences)) {
    const seenPrefs = new Set<string>()
    for (const item of source.userPreferences) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed.length === 0 || seenPrefs.has(trimmed)) continue
      seenPrefs.add(trimmed)
      userPreferences.push(trimmed)
      if (userPreferences.length >= MAX_CHIEF_MEMORY_PREFERENCES) break
    }
  }

  const activeDecisions: ChiefMemoryDecision[] = []
  if (Array.isArray(source.activeDecisions)) {
    for (const item of source.activeDecisions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const summary = typeof rec.summary === 'string' ? rec.summary.trim() : ''
      if (summary.length === 0) continue
      const decidedAt = typeof rec.decidedAt === 'string' ? rec.decidedAt.trim() : ''
      const workId =
        typeof rec.workId === 'string' && rec.workId.trim().length > 0
          ? rec.workId.trim()
          : undefined
      activeDecisions.push({
        ...(workId !== undefined ? { workId } : {}),
        summary,
        decidedAt,
      })
      if (activeDecisions.length >= MAX_CHIEF_MEMORY_DECISIONS) break
    }
  }

  const openThreads: ChiefMemoryOpenThread[] = []
  if (Array.isArray(source.openThreads)) {
    for (const item of source.openThreads) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const topic = typeof rec.topic === 'string' ? rec.topic.trim() : ''
      if (topic.length === 0) continue
      const status = typeof rec.status === 'string' ? rec.status.trim() : ''
      const workId =
        typeof rec.workId === 'string' && rec.workId.trim().length > 0
          ? rec.workId.trim()
          : undefined
      const childSessionId =
        typeof rec.childSessionId === 'string' && rec.childSessionId.trim().length > 0
          ? rec.childSessionId.trim()
          : undefined
      const workspace =
        typeof rec.workspace === 'string' && rec.workspace.trim().length > 0
          ? rec.workspace.trim()
          : undefined
      openThreads.push({
        topic,
        ...(workId !== undefined ? { workId } : {}),
        ...(childSessionId !== undefined ? { childSessionId } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        status,
      })
      if (openThreads.length >= MAX_CHIEF_MEMORY_OPEN_THREADS) break
    }
  }

  let recentRolloverDigest =
    typeof source.recentRolloverDigest === 'string'
      ? truncateUtf8Bytes(source.recentRolloverDigest, MAX_CHIEF_MEMORY_DIGEST_BYTES)
      : ''

  const legacyEntries: Array<[string, string]> = []
  if (
    source.legacyCoordinatorRefs &&
    typeof source.legacyCoordinatorRefs === 'object' &&
    !Array.isArray(source.legacyCoordinatorRefs)
  ) {
    for (const [k, v] of Object.entries(source.legacyCoordinatorRefs as Record<string, unknown>)) {
      const cleanKey = k.trim()
      const cleanVal = typeof v === 'string' ? v.trim() : ''
      if (cleanKey.length === 0 || cleanVal.length === 0) continue
      legacyEntries.push([cleanKey, cleanVal])
    }
  }

  const build = (): ChiefMemorySnapshot => ({
    schemaVersion: 1,
    userPreferences,
    activeDecisions,
    openThreads,
    recentRolloverDigest,
    ...(legacyEntries.length > 0
      ? { legacyCoordinatorRefs: Object.fromEntries(legacyEntries) }
      : {}),
  })

  let snapshot = build()
  let totalBytes = measureSnapshotBytes(snapshot)

  while (totalBytes > MAX_CHIEF_MEMORY_SNAPSHOT_BYTES && recentRolloverDigest.length > 0) {
    const overflow = totalBytes - MAX_CHIEF_MEMORY_SNAPSHOT_BYTES
    const currentDigestBytes = Buffer.byteLength(recentRolloverDigest, 'utf8')
    const nextBudget = Math.max(0, currentDigestBytes - overflow)
    const truncated = truncateUtf8Bytes(recentRolloverDigest, nextBudget)
    recentRolloverDigest =
      truncated.length < recentRolloverDigest.length
        ? truncated
        : truncateUtf8Bytes(recentRolloverDigest, Math.max(0, nextBudget - 1))
    snapshot = build()
    totalBytes = measureSnapshotBytes(snapshot)
  }

  while (totalBytes > MAX_CHIEF_MEMORY_SNAPSHOT_BYTES && openThreads.length > 0) {
    openThreads.pop()
    snapshot = build()
    totalBytes = measureSnapshotBytes(snapshot)
  }

  while (totalBytes > MAX_CHIEF_MEMORY_SNAPSHOT_BYTES && activeDecisions.length > 0) {
    activeDecisions.pop()
    snapshot = build()
    totalBytes = measureSnapshotBytes(snapshot)
  }

  while (totalBytes > MAX_CHIEF_MEMORY_SNAPSHOT_BYTES && userPreferences.length > 0) {
    userPreferences.pop()
    snapshot = build()
    totalBytes = measureSnapshotBytes(snapshot)
  }

  while (totalBytes > MAX_CHIEF_MEMORY_SNAPSHOT_BYTES && legacyEntries.length > 0) {
    legacyEntries.pop()
    snapshot = build()
    totalBytes = measureSnapshotBytes(snapshot)
  }

  return snapshot
}

export interface ChiefThreadRecord {
  readonly id: string
  readonly activeSessionId: string | null
  readonly activeEngine: string | null
  readonly activeProvider: string | null
  readonly activeModel: string | null
  readonly activeEffort: string | null
  readonly memorySnapshot: ChiefMemorySnapshot
  readonly memoryUpdatedAt: string | null
  readonly memoryCoveredSeq: number
  readonly contextWatermark: number
  readonly rolloverCount: number
  readonly lastWorkEventSeq: number
  readonly lastWsCatalogHash: string
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ChiefMessageRecord {
  readonly seq: number
  readonly id: ChiefMessageId
  readonly threadId: string
  readonly kind: ChiefMessageKind
  readonly role: ChiefMessageRole
  readonly backingSessionId: string | null
  readonly backingEventSeq: number | null
  readonly turnId: string | null
  readonly contentMd: string
  readonly blocks: readonly unknown[]
  readonly meta: Readonly<Record<string, unknown>>
  readonly createdAt: string
}

export interface ChiefRolloverRecord {
  readonly id: ChiefRolloverId
  readonly threadId: string
  readonly fromSessionId: string | null
  readonly toSessionId: string
  readonly fromEngine: string | null
  readonly toEngine: string | null
  readonly fromModel: string | null
  readonly toModel: string | null
  readonly reason: ChiefRolloverReason
  readonly watermarkAtRollover: number
  readonly summaryArtifactId: ArtifactId | null
  readonly memorySnapshot: ChiefMemorySnapshot
  readonly tailMessageSeq: number
  readonly createdAt: string
}

export interface UpdateChiefThreadInput {
  readonly activeSessionId?: string | null
  readonly activeEngine?: string | null
  readonly activeProvider?: string | null
  readonly activeModel?: string | null
  readonly activeEffort?: string | null
  readonly memorySnapshot?: ChiefMemorySnapshot
  readonly memoryUpdatedAt?: string | null
  readonly memoryCoveredSeq?: number
  readonly contextWatermark?: number
  readonly rolloverCount?: number
  readonly lastWorkEventSeq?: number
  readonly lastWsCatalogHash?: string
  readonly expectedRevision?: number
}

export interface AppendChiefMessageInput {
  readonly threadId?: string
  readonly kind: ChiefMessageKind
  readonly role: ChiefMessageRole
  readonly backingSessionId?: string | null
  readonly backingEventSeq?: number | null
  readonly turnId?: string | null
  readonly contentMd: string
  readonly blocks?: readonly unknown[]
  readonly meta?: Readonly<Record<string, unknown>>
  readonly createdAt?: string
  readonly dedupeByTurn?: boolean
}

export interface UpdateChiefMessageInput {
  readonly contentMd?: string
  readonly blocks?: readonly unknown[]
  readonly meta?: Readonly<Record<string, unknown>>
  readonly backingSessionId?: string | null
  readonly backingEventSeq?: number | null
  readonly turnId?: string | null
}

export interface ListChiefMessagesQuery {
  readonly threadId?: string
  readonly beforeSeq?: number
  readonly afterSeq?: number
  readonly limit?: number
}

export interface ListChiefMessagesResult {
  readonly threadId: string
  readonly messages: readonly ChiefMessageRecord[]
  readonly hasMoreBefore: boolean
  readonly latestSeq: number
}

export interface RecordChiefRolloverInput {
  readonly threadId?: string
  readonly fromSessionId?: string | null
  readonly toSessionId: string
  readonly fromEngine?: string | null
  readonly toEngine?: string | null
  readonly fromModel?: string | null
  readonly toModel?: string | null
  readonly reason: ChiefRolloverReason
  readonly watermarkAtRollover?: number
  readonly summaryArtifactId?: ArtifactId | null
  readonly memorySnapshot?: ChiefMemorySnapshot
  readonly memoryCoveredSeq?: number
  readonly tailMessageSeq?: number
  readonly activeProvider?: string | null
  readonly activeEffort?: string | null
  readonly actor?: string
}

export interface RecordChiefRolloverResult {
  readonly rollover: ChiefRolloverRecord
  readonly thread: ChiefThreadRecord
}

export interface RecallChiefMessagesQuery {
  readonly threadId?: string
  readonly query: string
  readonly limit?: number
  readonly kinds?: readonly ChiefMessageKind[]
  readonly roles?: readonly ChiefMessageRole[]
}

export interface ScoredChiefMessageHit {
  readonly message: ChiefMessageRecord
  readonly score: number
  readonly matchedVia: 'fts5' | 'like'
}
