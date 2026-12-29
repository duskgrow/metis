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
export type SidecarThreadId = `sct_${string}`
export type SidecarMessageId = `scm_${string}`
export type LeaseId = `lse_${string}`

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
  | 'sct'
  | 'scm'
  | 'lse'

export const WORK_STATUSES = [
  'shaping',
  'plan_review',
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
  'plan_review',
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

export const MAINLINE_WORK_STATUSES = [
  'shaping',
  'plan_review',
  'ready',
  'active',
  'review',
  'done',
] as const
export type MainlineWorkStatus = (typeof MAINLINE_WORK_STATUSES)[number]

export function isMainlineWorkStatus(value: unknown): value is MainlineWorkStatus {
  return (
    value === 'shaping' ||
    value === 'plan_review' ||
    value === 'ready' ||
    value === 'active' ||
    value === 'review' ||
    value === 'done'
  )
}

export const WORK_ACCEPTANCE_CHECK_VERDICTS = ['verified', 'attention', 'pending'] as const
export type WorkAcceptanceCheckVerdict = (typeof WORK_ACCEPTANCE_CHECK_VERDICTS)[number]

export interface WorkAcceptanceCheckDto {
  readonly text: string
  readonly verdict: WorkAcceptanceCheckVerdict
  readonly evidence?: string
  readonly artifactId?: ArtifactId
  readonly verifiedBy?: string
}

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

export const WORK_EDGE_SOURCES = [
  'human',
  'planner',
  'intake',
  'hotspot',
  'runtime',
  'supersede',
  'system',
] as const
export type WorkEdgeSource = (typeof WORK_EDGE_SOURCES)[number]

export const WORK_SIZING_TIERS = ['atomic', 'milestone', 'epic'] as const
export type WorkSizingTier = (typeof WORK_SIZING_TIERS)[number]

export interface WorkExpectedOutput {
  readonly kind?: string
  readonly title: string
  readonly path?: string
  readonly verification?: string
}

export const WORK_DECOMPOSITION_BOUNDARY_REASONS = [
  'cross_workspace',
  'independent_deliverable',
  'external_gate',
  'multi_milestone',
] as const
export type WorkDecompositionBoundaryReason =
  (typeof WORK_DECOMPOSITION_BOUNDARY_REASONS)[number]

export const WORK_LIVE_EXECUTION_STATES = [
  'idle',
  'queued',
  'running',
  'discussing',
  'waiting_human',
  'needs_input',
  'auditing',
  'awaiting_human',
  'integrating',
  'awaiting_landing',
  'merge_conflict',
  'paused',
  'stalled',
  'failed',
] as const
export type WorkLiveExecutionState = (typeof WORK_LIVE_EXECUTION_STATES)[number]

export const WORK_STOP_REASONS = [
  'completed',
  'ready_for_review',
  'needs_input',
  'waiting_approval',
  'awaiting_landing',
  'merge_conflict',
  'stalled',
  'user_paused',
  'error',
  'quota_exceeded',
  'blocked_external',
  'superseded',
  'composted',
  'host_draining_parked',
  'host_restart_interrupted',
] as const
export type WorkStopReason = (typeof WORK_STOP_REASONS)[number]

export interface WorkLiveExecution {
  readonly state: WorkLiveExecutionState
  readonly runId: RunId | null
  readonly sessionId: string | null
  readonly roleId: string | null
  readonly stage: WorkStatus | null
  readonly stopReason: WorkStopReason | null
  readonly summary: string | null
  readonly updatedAt: string | null
}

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
  'review',
  'media',
] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export const ARTIFACT_ENCODINGS = ['utf8', 'base64', 'binary'] as const
export type ArtifactEncoding = (typeof ARTIFACT_ENCODINGS)[number]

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

export const WORKSPACE_ISOLATION_KINDS = [
  'none',
  'git_worktree',
  'vcs_checkout',
  'copy_on_write',
] as const
export type WorkspaceIsolationKind = (typeof WORKSPACE_ISOLATION_KINDS)[number]

export const WORKSPACE_LEASE_ACCESS_MODES = ['read_only', 'read_write'] as const
export type WorkspaceLeaseAccess = (typeof WORKSPACE_LEASE_ACCESS_MODES)[number]

export const WORKSPACE_LEASE_STATUSES = ['active', 'released', 'orphaned'] as const
export type WorkspaceLeaseStatus = (typeof WORKSPACE_LEASE_STATUSES)[number]

export interface WorkspaceCapabilities {
  readonly driver: WorkspaceDriverKind
  readonly supportsIsolatedCheckout: boolean
  readonly isolationKind: WorkspaceIsolationKind
  readonly supportsBranchRef: boolean
  readonly supportsDiff: boolean
  readonly supportsPublishReview: boolean
  readonly supportsConcurrentWriteLeases: boolean
  readonly supportsCheckpointCommit: boolean
  readonly supportsIsolatedIntegration: boolean
  readonly supportsMergeBaseDiff: boolean
}

export interface ExecutionLease {
  readonly id: LeaseId
  readonly mountId: MountId
  readonly workId: WorkId
  readonly runId: RunId | null
  readonly checkoutPath: string
  readonly isolationKind: WorkspaceIsolationKind
  readonly access: WorkspaceLeaseAccess
  readonly status: WorkspaceLeaseStatus
  readonly baseRef: string | null
  readonly refName: string | null
  readonly metadata: Readonly<Record<string, unknown>>
  readonly createdAt: string
  readonly releasedAt: string | null
}
export type ExecutionLeaseRecord = ExecutionLease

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
  readonly expectedOutputs: readonly WorkExpectedOutput[]
  readonly sizingTier: WorkSizingTier | null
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
  readonly source: WorkEdgeSource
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
  readonly leaseId: LeaseId | null
  readonly stopReason: WorkStopReason | null
  readonly stage: WorkStatus | null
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
  readonly stage: WorkStatus | null
  readonly originRoleId: string | null
  readonly mimeType: string | null
  readonly byteLength: number | null
  readonly encoding: ArtifactEncoding | null
  readonly sourceRef: string | null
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
    readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[]
  }
  readonly l3: {
    readonly artifactRefs: ReadonlyArray<{
      readonly artifactId: ArtifactId
      readonly kind: ArtifactKind
      readonly title: string
      readonly stage?: WorkStatus
      readonly mimeType?: string
      readonly originRoleId?: string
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
  readonly plan_review?: number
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
// Bounded Sidecar Ask Threads & Messages (Schema v3)
// ---------------------------------------------------------------------------

export const SIDECAR_MESSAGE_ROLES = ['user', 'assistant'] as const
export type SidecarMessageRole = (typeof SIDECAR_MESSAGE_ROLES)[number]

export const MAX_UNPROMOTED_SIDECAR_THREADS = 30
export const MAX_SIDECAR_MESSAGES_PER_THREAD = 60

export interface SidecarThread {
  readonly id: SidecarThreadId
  readonly title: string
  readonly modelLabel: string | null
  readonly viewport: Readonly<Record<string, unknown>>
  readonly promotedWorkId: WorkId | null
  readonly messageCount: number
  readonly createdAt: string
  readonly updatedAt: string
}
export type SidecarThreadRecord = SidecarThread

export interface SidecarMessage {
  readonly seq: number
  readonly id: SidecarMessageId
  readonly threadId: SidecarThreadId
  readonly role: SidecarMessageRole
  readonly contentMd: string
  readonly meta: Readonly<Record<string, unknown>>
  readonly createdAt: string
}
export type SidecarMessageRecord = SidecarMessage

export interface SidecarThreadWithMessages {
  readonly thread: SidecarThread
  readonly messages: readonly SidecarMessage[]
}

export interface ListSidecarThreadsFilter {
  readonly limit?: number
  readonly includePromoted?: boolean
}

export interface CreateSidecarThreadInput {
  readonly title: string
  readonly modelLabel?: string | null
  readonly viewport?: Readonly<Record<string, unknown>>
  readonly maxUnpromotedThreads?: number
}

export interface AppendSidecarMessageInput {
  readonly threadId: SidecarThreadId
  readonly role: SidecarMessageRole
  readonly contentMd: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly createdAt?: string
  readonly maxMessagesPerThread?: number
}

export interface UpdateSidecarMessageContentInput {
  readonly contentMd: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface PromoteSidecarToWorkInput {
  readonly threadId: SidecarThreadId
  readonly title?: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly status?: WorkStatus
  readonly projectKey?: string | null
  readonly workspaceMountId?: MountId | null
  readonly acceptance?: readonly string[]
  readonly traits?: Readonly<Record<string, unknown>>
  readonly actor?: string
}

export interface PromoteSidecarToWorkResult {
  readonly thread: SidecarThread
  readonly work: Work
  readonly artifact: Artifact
}
