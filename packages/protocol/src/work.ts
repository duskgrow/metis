/**
 * Isomorphic Metis Work OS HTTP protocol contract shared across
 * Server, Desktop (Vite browser bundle), CLI, TUI, and Mobile.
 *
 * Hard invariants:
 * - ZERO `node:*` imports
 * - ZERO `@metis/work-core` imports
 * - Node 24 `erasableSyntaxOnly: true` compatible (no `enum`, no `namespace`)
 * - Every route in `METIS_WORK_ROUTES` is an exact static path (no `:id` params)
 */

import type { HostQuestionItem, MetisPromptImageAttachment } from './runtime.js'

// ---------------------------------------------------------------------------
// Canonical Exact-Path HTTP Routes
// ---------------------------------------------------------------------------

/** Canonical static exact-path HTTP routes for Metis Work OS. */
export const METIS_WORK_ROUTES = {
  digest: '/api/metis/work/digest',
  items: '/api/metis/work/items',
  item: '/api/metis/work/item',
  itemUpdate: '/api/metis/work/item/update',
  action: '/api/metis/work/action',
  graph: '/api/metis/work/graph',
  edges: '/api/metis/work/edges',
  artifact: '/api/metis/work/artifact',
  events: '/api/metis/work/events',
  ask: '/api/metis/work/ask',
  askStatus: '/api/metis/work/ask/status',
  askPromote: '/api/metis/work/ask/promote',
  hygiene: '/api/metis/work/hygiene',
  mount: '/api/metis/work/mount',
  recall: '/api/metis/work/recall',
  lens: '/api/metis/work/lens',
  checkin: '/api/metis/work/checkin',
  evolve: '/api/metis/work/evolve',
  bridge: '/api/metis/work/bridge',
  bind: '/api/metis/work/bind',
  coordinator: '/api/metis/work/coordinator',
  packs: '/api/metis/work/packs',
  stream: '/api/metis/work/stream',
  dispatch: '/api/metis/work/dispatch',
  triage: '/api/metis/work/triage',
  sidecarThreads: '/api/metis/work/sidecar/threads',
  sidecarThread: '/api/metis/work/sidecar/thread',
  sidecarAsk: '/api/metis/work/sidecar/ask',
  sidecarCancel: '/api/metis/work/sidecar/cancel',
  sidecarEvents: '/api/metis/work/sidecar/events',
  sidecarPromote: '/api/metis/work/sidecar/promote',
  autopilot: '/api/metis/work/autopilot',
} as const

export const METIS_WORKSPACE_FILE_ROUTE = '/api/metis/workspace-file' as const

export type MetisWorkRouteKey = keyof typeof METIS_WORK_ROUTES
export type MetisWorkRoutePath = (typeof METIS_WORK_ROUTES)[MetisWorkRouteKey]

// ---------------------------------------------------------------------------
// Primitives & Enumerations
// ---------------------------------------------------------------------------

export type WorkId = `wrk_${string}`
export type WorkRunId = `run_${string}`
export type WorkArtifactId = `art_${string}`
export type WorkEventId = `evt_${string}`
export type WorkMountId = `mnt_${string}`
export type WorkCardId = `crd_${string}`
export type WorkLeaseId = `lse_${string}`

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

export const MAINLINE_WORK_STATUSES = [
  'shaping',
  'plan_review',
  'ready',
  'active',
  'review',
  'done',
] as const
export type MainlineWorkStatus = (typeof MAINLINE_WORK_STATUSES)[number]

export type WorkPreferredIsolation = 'isolated' | 'in_place'

export type WorkReviewVerdict = 'approved' | 'changes_requested' | 'ambiguous'

export interface WorkSpecReviewTrait {
  readonly round?: number
  readonly maxRounds?: number
  readonly lastSnapshotKey?: string
  readonly lastVerdict?: WorkReviewVerdict
  readonly lastReviewArtifactId?: WorkArtifactId
  readonly updatedAt?: string
}

export const TERMINAL_WORK_STATUSES: readonly WorkStatus[] = [
  'done',
  'superseded',
  'composted',
]

export function isTerminalWorkStatus(status: WorkStatus): boolean {
  return status === 'done' || status === 'superseded' || status === 'composted'
}

export function isActiveWorkStatus(status: WorkStatus): boolean {
  return !isTerminalWorkStatus(status)
}

export function parseWorkStatus(value: unknown): WorkStatus | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_STATUSES.find((status) => status === normalized)
}

export const WORK_CADENCES = ['once', 'recurring', 'decaying'] as const
export type WorkCadence = (typeof WORK_CADENCES)[number]

export function parseWorkCadence(value: unknown): WorkCadence | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_CADENCES.find((cadence) => cadence === normalized)
}

export const WORK_AUTONOMY_LEVELS = ['off', 'observe', 'auto'] as const
export type WorkAutonomyLevel = (typeof WORK_AUTONOMY_LEVELS)[number]

export function parseWorkAutonomyLevel(value: unknown): WorkAutonomyLevel | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_AUTONOMY_LEVELS.find((level) => level === normalized)
}

export const WORK_EDGE_KINDS = [
  'parent_of',
  'blocks',
  'supersedes',
  'contradicts',
  'discovered_from',
  'relates_to',
] as const

export type WorkEdgeKind = (typeof WORK_EDGE_KINDS)[number]

export function parseWorkEdgeKind(value: unknown): WorkEdgeKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_EDGE_KINDS.find((kind) => kind === normalized)
}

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

export function parseWorkEdgeSource(value: unknown): WorkEdgeSource | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_EDGE_SOURCES.find((source) => source === normalized)
}

export const WORK_SIZING_TIERS = ['atomic', 'milestone', 'epic'] as const
export type WorkSizingTier = (typeof WORK_SIZING_TIERS)[number]

export function parseWorkSizingTier(value: unknown): WorkSizingTier | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_SIZING_TIERS.find((tier) => tier === normalized)
}

export const WORK_DECOMPOSITION_BOUNDARY_REASONS = [
  'cross_workspace',
  'independent_deliverable',
  'external_gate',
  'multi_milestone',
] as const
export type WorkDecompositionBoundaryReason =
  (typeof WORK_DECOMPOSITION_BOUNDARY_REASONS)[number]

export function parseWorkDecompositionBoundaryReason(
  value: unknown,
): WorkDecompositionBoundaryReason | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_DECOMPOSITION_BOUNDARY_REASONS.find((reason) => reason === normalized)
}

export const WORK_ISOLATION_KINDS = [
  'none',
  'git_worktree',
  'vcs_checkout',
  'copy_on_write',
] as const
export type WorkIsolationKind = (typeof WORK_ISOLATION_KINDS)[number]

export function parseWorkIsolationKind(value: unknown): WorkIsolationKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_ISOLATION_KINDS.find((kind) => kind === normalized)
}

export const WORK_LEASE_ACCESS_MODES = ['read_only', 'read_write'] as const
export type WorkLeaseAccess = (typeof WORK_LEASE_ACCESS_MODES)[number]

export function parseWorkLeaseAccess(value: unknown): WorkLeaseAccess | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_LEASE_ACCESS_MODES.find((mode) => mode === normalized)
}

export const WORK_LEASE_STATUSES = ['active', 'released', 'orphaned'] as const
export type WorkLeaseStatus = (typeof WORK_LEASE_STATUSES)[number]

export function parseWorkLeaseStatus(value: unknown): WorkLeaseStatus | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_LEASE_STATUSES.find((status) => status === normalized)
}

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

export function parseWorkLiveExecutionState(value: unknown): WorkLiveExecutionState | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_LIVE_EXECUTION_STATES.find((state) => state === normalized)
}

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

export function parseWorkStopReason(value: unknown): WorkStopReason | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_STOP_REASONS.find((reason) => reason === normalized)
}

export const WORK_DISPATCH_ISOLATION_MODES = ['auto', 'isolated', 'in_place'] as const
export type WorkDispatchIsolationMode = (typeof WORK_DISPATCH_ISOLATION_MODES)[number]

export function parseWorkDispatchIsolationMode(
  value: unknown,
): WorkDispatchIsolationMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_DISPATCH_ISOLATION_MODES.find((mode) => mode === normalized)
}

export const WORK_RUN_KINDS = ['execute', 'ask', 'audit', 'router', 'hygiene'] as const
export type WorkRunKind = (typeof WORK_RUN_KINDS)[number]

export const WORK_RUN_STATUSES = [
  'queued',
  'running',
  'paused',
  'parked',
  'completed',
  'failed',
  'cancelled',
  'rotated',
] as const

export type WorkRunStatus = (typeof WORK_RUN_STATUSES)[number]

export const WORK_ARTIFACT_KINDS = [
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

export type WorkArtifactKind = (typeof WORK_ARTIFACT_KINDS)[number]

export const WORK_ARTIFACT_ENCODINGS = ['utf8', 'base64', 'binary'] as const
export type WorkArtifactEncoding = (typeof WORK_ARTIFACT_ENCODINGS)[number]

export function parseWorkArtifactKind(value: unknown): WorkArtifactKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_ARTIFACT_KINDS.find((kind) => kind === normalized)
}

export const WORK_ARTIFACT_FRESHNESS_VALUES = ['fresh', 'stale', 'superseded'] as const
export type WorkArtifactFreshness = (typeof WORK_ARTIFACT_FRESHNESS_VALUES)[number]

export const WORK_ARTIFACT_LAYERS = ['l1', 'l2', 'l3'] as const
export type WorkArtifactLayer = (typeof WORK_ARTIFACT_LAYERS)[number]

export function parseWorkArtifactLayer(value: unknown): WorkArtifactLayer | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_ARTIFACT_LAYERS.find((layer) => layer === normalized)
}

export const WORK_ATTENTION_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const
export type WorkAttentionLevel = (typeof WORK_ATTENTION_LEVELS)[number]

export const WORK_MODEL_TIERS = ['cheap_fast', 'standard', 'strong_reasoning'] as const
export type WorkModelTier = (typeof WORK_MODEL_TIERS)[number]

export function parseWorkModelTier(value: unknown): WorkModelTier | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_MODEL_TIERS.find((tier) => tier === normalized)
}

export const WORK_WORKSPACE_DRIVER_KINDS = ['null', 'folder', 'git', 'svn_rbt'] as const
export type WorkWorkspaceDriverKind = (typeof WORK_WORKSPACE_DRIVER_KINDS)[number]

export function parseWorkWorkspaceDriverKind(value: unknown): WorkWorkspaceDriverKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_WORKSPACE_DRIVER_KINDS.find((kind) => kind === normalized)
}

export const WORK_GLASS_BOX_CARD_KINDS = [
  'review',
  'decision',
  'conflict',
  'andon',
  'digest',
] as const

export type WorkGlassBoxCardKind = (typeof WORK_GLASS_BOX_CARD_KINDS)[number]

export const WORK_RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const
export type WorkRiskLevel = (typeof WORK_RISK_LEVELS)[number]

export const WORK_CARD_ACTION_IDS = [
  'approve',
  'redirect',
  'defer',
  'takeover',
  'supersede',
  'compost',
  'ask_followup',
] as const

export type WorkCardActionId = (typeof WORK_CARD_ACTION_IDS)[number]

export const WORK_ACTION_TYPES = [
  'approve',
  'redirect',
  'defer',
  'takeover',
  'reopen',
  'transition',
  'supersede',
  'compost',
  'inherit',
  'review_rating',
  'resolve_conflict',
  'add_artifact',
  'promote_artifact',
  'override_block',
  'materialize_split',
  'reawaken',
  'land_integration',
] as const

export type WorkActionType = (typeof WORK_ACTION_TYPES)[number]

export function parseWorkActionType(value: unknown): WorkActionType | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_ACTION_TYPES.find((action) => action === normalized)
}

export const WORK_CONFLICT_RESOLUTIONS = [
  'supersede_peer',
  'compost_self',
  'keep_both',
] as const

export type WorkConflictResolution = (typeof WORK_CONFLICT_RESOLUTIONS)[number]

export function parseWorkConflictResolution(value: unknown): WorkConflictResolution | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_CONFLICT_RESOLUTIONS.find((res) => res === normalized)
}

export const WORK_DECAYING_REVIEW_RATINGS = ['again', 'hard', 'good', 'easy'] as const
export type WorkDecayingReviewRating = (typeof WORK_DECAYING_REVIEW_RATINGS)[number]

export function parseWorkDecayingReviewRating(
  value: unknown,
): WorkDecayingReviewRating | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_DECAYING_REVIEW_RATINGS.find((rating) => rating === normalized)
}

export const WORK_LENS_KINDS = ['learning', 'life', 'evolution'] as const
export type WorkLensKind = (typeof WORK_LENS_KINDS)[number]

export function parseWorkLensKind(value: unknown): WorkLensKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_LENS_KINDS.find((kind) => kind === normalized)
}

export const WORK_LEARNING_DECAY_BUCKETS = [
  'due_now',
  'within24h',
  'within7d',
  'within14d',
  'stable',
] as const
export type WorkLearningDecayBucket = (typeof WORK_LEARNING_DECAY_BUCKETS)[number]

export const WORK_LIFE_CHECKIN_OUTCOMES = ['completed', 'skipped'] as const
export type WorkLifeCheckInOutcome = (typeof WORK_LIFE_CHECKIN_OUTCOMES)[number]

export function parseWorkLifeCheckInOutcome(
  value: unknown,
): WorkLifeCheckInOutcome | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_LIFE_CHECKIN_OUTCOMES.find((outcome) => outcome === normalized)
}

export const WORK_FRICTION_CLUSTER_KINDS = [
  'guard_override',
  'run_handback',
  'contradiction',
  'supersede_churn',
  'friction',
] as const
export type WorkFrictionClusterKind = (typeof WORK_FRICTION_CLUSTER_KINDS)[number]

export const WORK_FORK_GUARD_CODES = [
  'ERR_FORK_MAX_DEPTH',
  'ERR_FORK_MAX_CHILDREN',
  'ERR_FORK_RUN_QUOTA',
  'ERR_FORK_NOT_ATOMIC_WORK',
  'ERR_FORK_NON_FRONTIER',
] as const

export type WorkForkGuardCode = (typeof WORK_FORK_GUARD_CODES)[number]

export const WORK_ERROR_CODES = [
  ...WORK_FORK_GUARD_CODES,
  'ERR_SCHEMA_TOO_NEW',
  'ERR_NOT_FOUND',
  'ERR_CONFLICT',
  'ERR_CYCLE_DETECTED',
  'ERR_INVALID_INPUT',
  'ERR_GUARD_OVERRIDE_FORBIDDEN',
  'ERR_WORKSPACE_INVALID',
  'ERR_WORKSPACE_PATH_ESCAPE',
  'ERR_WORKSPACE_OP_UNSUPPORTED',
  'ERR_FORBIDDEN_IN_ASK_MODE',
  'ERR_EXECUTOR_NOT_FOUND',
  'ERR_EXECUTOR_FAILED',
  'ERR_SLOT_EXHAUSTED',
  'ERR_REVIEW_BACKPRESSURE',
  'ERR_MCP_INVALID_REQUEST',
  'ERR_CHANNEL_FAILED',
  'INTENTIONAL_FRICTION_REQUIRED',
  'FAST_ASK_DISABLED',
  'EXECUTOR_UNAVAILABLE',
  'PAYLOAD_TOO_LARGE',
  'METHOD_NOT_ALLOWED',
  'INTERNAL_ERROR',
] as const

export type WorkErrorCode = (typeof WORK_ERROR_CODES)[number]

export type WorkMcpVerb = 'work_query' | 'work_mutate' | 'work_recall' | 'work_signal'
export type WorkExecutorRole = 'router' | 'worker' | 'qa' | 'auditor' | 'classifier'

// ---------------------------------------------------------------------------
// Wire Entity DTOs (structurally aligned with @metis/work-core)
// ---------------------------------------------------------------------------

export interface WorkRealityAnchorDto {
  readonly kind:
    | 'file_sha256'
    | 'file_exists'
    | 'work_ref'
    | 'artifact_ref'
    | 'git_ref'
    | 'svn_rev'
    | 'pr_state'
    | 'custom'
  readonly target: string
  readonly expected?: string
  readonly label?: string
}

export interface WorkGuardOverrideDto {
  readonly reason: string
  readonly allowGuards: readonly WorkForkGuardCode[]
}

export interface WorkMountDto {
  readonly id: WorkMountId
  readonly driver: WorkWorkspaceDriverKind
  readonly rootPath: string
  readonly config: Readonly<Record<string, unknown>>
  readonly createdAt: string
}

export interface WorkWorkspaceCapabilitiesDto {
  readonly driver: WorkWorkspaceDriverKind
  readonly supportsIsolatedCheckout: boolean
  readonly isolationKind: WorkIsolationKind
  readonly supportsBranchRef: boolean
  readonly supportsDiff: boolean
  readonly supportsPublishReview: boolean
  readonly supportsConcurrentWriteLeases: boolean
  readonly supportsCheckpointCommit?: boolean
  readonly supportsIsolatedIntegration?: boolean
  readonly supportsMergeBaseDiff?: boolean
}

export interface WorkExecutionLeaseDto {
  readonly id: WorkLeaseId
  readonly mountId: WorkMountId
  readonly workId: WorkId
  readonly runId: WorkRunId | null
  readonly checkoutPath: string
  readonly isolationKind: WorkIsolationKind
  readonly access: WorkLeaseAccess
  readonly status: WorkLeaseStatus
  readonly baseRef: string | null
  readonly refName: string | null
  readonly metadata: Readonly<Record<string, unknown>>
  readonly createdAt: string
  readonly releasedAt: string | null
}

export interface WorkLiveExecutionDto {
  readonly state: WorkLiveExecutionState
  readonly runId: WorkRunId | null
  readonly sessionId: string | null
  readonly roleId: string | null
  readonly stage: WorkStatus | null
  readonly stopReason: WorkStopReason | null
  readonly summary: string | null
  readonly updatedAt: string | null
}

export interface WorkExpectedOutputDto {
  readonly kind?: string
  readonly title: string
  readonly path?: string
  readonly verification?: string
}

export interface WorkDecompositionChildProposalDto {
  readonly tempId?: string
  readonly title: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly acceptance?: readonly string[]
  readonly expectedOutputs?: readonly WorkExpectedOutputDto[]
  readonly boundaryReason?: WorkDecompositionBoundaryReason
  readonly dependsOn?: readonly string[]
  readonly estimatedFiles?: number
  readonly estimatedRuns?: number
  readonly crossesSubsystems?: boolean
  readonly parallelizableSlices?: number
  readonly skipShaping?: boolean
}

export interface WorkDecompositionProposalDto {
  readonly parentId: WorkId
  readonly summary?: string
  readonly children: readonly WorkDecompositionChildProposalDto[]
  readonly parentMetrics?: {
    readonly crossesSubsystems?: boolean
    readonly parallelizableSlices?: number
    readonly estimatedFiles?: number
  }
}

export interface WorkAutopilotStatusDto {
  readonly enabled: boolean
  readonly paused: boolean
  readonly pausedReason?: string | null
  readonly pausedAt?: string | null
  readonly activeAutoRuns: number
  readonly maxAutoConcurrency: number
  readonly lastHygieneAt?: string | null
  readonly lastSchedulerTickAt?: string | null
}

export interface WorkStageReadyHintDto {
  readonly fromStage?: WorkStatus | null
  readonly targetStage?: WorkStatus | null
  readonly summary: string
  readonly originRoleId?: string | null
  readonly sessionId?: string | null
  readonly artifactIds?: readonly WorkArtifactId[]
  readonly emittedAt: string
}

export interface WorkRecordDto {
  readonly id: WorkId
  readonly title: string
  readonly summary: string
  readonly livingSpec: string
  readonly status: WorkStatus
  readonly cadence: WorkCadence
  readonly cadenceState: Readonly<Record<string, unknown>>
  readonly autonomy: WorkAutonomyLevel
  readonly prototypeMode: boolean
  readonly workspaceMountId: WorkMountId | null
  readonly projectKey: string | null
  readonly acceptance: readonly string[]
  readonly anchors: readonly WorkRealityAnchorDto[]
  readonly traits: Readonly<Record<string, unknown>>
  readonly expectedOutputs?: readonly WorkExpectedOutputDto[]
  readonly sizingTier?: WorkSizingTier | null
  readonly liveExecution?: WorkLiveExecutionDto | null
  readonly stageReady?: WorkStageReadyHintDto | null
  readonly activeLeases?: readonly WorkExecutionLeaseDto[]
  readonly priorityScore: number
  readonly ttlAt: string | null
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface WorkEdgeDto {
  readonly fromId: WorkId
  readonly toId: WorkId
  readonly kind: WorkEdgeKind
  readonly reason: string
  readonly source?: WorkEdgeSource
  readonly createdAt: string
}

export interface WorkRunDto {
  readonly id: WorkRunId
  readonly workId: WorkId | null
  readonly kind: WorkRunKind
  readonly executorId: string
  readonly status: WorkRunStatus
  readonly inputsDelivered: number
  readonly inputsRead: number
  readonly spawnsUsed: number
  readonly contextWatermark: number
  readonly summary: string
  readonly leaseId?: WorkLeaseId | null
  readonly stopReason?: WorkStopReason | null
  readonly stage?: WorkStatus | null
  readonly startedAt: string
  readonly endedAt: string | null
}

export interface WorkArtifactDto {
  readonly id: WorkArtifactId
  readonly workId: WorkId
  readonly runId: WorkRunId | null
  readonly kind: WorkArtifactKind
  readonly title: string
  readonly contentHash: string
  readonly depAnchors: readonly WorkRealityAnchorDto[]
  readonly freshness: WorkArtifactFreshness
  readonly l1Summary: string
  readonly l2Detail: Readonly<Record<string, unknown>>
  readonly stage?: WorkStatus | null
  readonly originRoleId?: string | null
  readonly mimeType?: string | null
  readonly byteLength?: number | null
  readonly encoding?: WorkArtifactEncoding | null
  readonly sourceRef?: string | null
  readonly createdAt: string
}

export interface WorkArtifactCasContentDto {
  readonly content: string
  readonly truncated: boolean
  readonly totalBytes: number
  readonly contentHash: string
  readonly encoding?: 'utf8' | 'base64'
  readonly mimeType?: string
  /** Optional UTF-8 byte start offset when reading L3 CAS content with pagination. */
  readonly offset?: number
  /** Optional next UTF-8 byte offset when `truncated === true` in L3 paged recall. */
  readonly nextOffset?: number
}

// ---------------------------------------------------------------------------
// Virtual Artifact URIs & Workspace `.metis/**` Zero-Entropy Path Guards
// ---------------------------------------------------------------------------

export const METIS_ARTIFACT_URI_SCHEME = 'metis://' as const

export type ParsedMetisArtifactUri =
  | {
      readonly kind: 'work_artifact'
      readonly workId: WorkId
      readonly artifactId: WorkArtifactId
      readonly anchor?: string
    }
  | {
      readonly kind: 'session_artifact'
      readonly slot: string
      readonly anchor?: string
    }

const WORK_ID_URI_SEG_RE = /^wrk_[a-z0-9]+$/i
const ARTIFACT_ID_URI_SEG_RE = /^art_[a-z0-9]+$/i
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

/**
 * Returns `true` when `rawPath` targets any `.metis` directory inside a workspace
 * (e.g. `.metis`, `.metis/plans/foo.md`, `sub/.metis/bar.md`, `/repo/.metis/x`).
 * Does NOT flag sibling names such as `.metis-dev/desktop` or virtual `metis://` URIs.
 */
export function isForbiddenWorkspaceMetisPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false
  const trimmed = rawPath.trim().replace(/^["']+|["']+$/g, '')
  if (!trimmed || trimmed.startsWith(METIS_ARTIFACT_URI_SCHEME)) return false
  const normalized = trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (!normalized) return false
  const segments = normalized.split('/')
  return segments.some((seg) => seg.trim().toLowerCase() === '.metis')
}

/**
 * Normalize and validate a logical relative artifact slot path stored under
 * `$METIS_HOME/artifacts/<session>/` (POSIX relative, zero traversal, zero `.metis` segments).
 */
export function normalizeMetisLogicalSlot(raw: string): string | null {
  if (typeof raw !== 'string') return null
  let cleaned = raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
  if (
    !cleaned ||
    cleaned.length > 240 ||
    CONTROL_CHAR_RE.test(cleaned) ||
    cleaned.startsWith('/') ||
    cleaned.endsWith('/') ||
    /^[A-Za-z]:\//.test(cleaned) ||
    cleaned.includes('://')
  ) {
    return null
  }
  const segments = cleaned.split('/')
  if (segments.length === 0 || segments.length > 10) return null
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.trim() !== seg) {
      return null
    }
    if (seg.toLowerCase() === '.metis') {
      return null
    }
  }
  cleaned = segments.join('/')
  return cleaned
}

/**
 * Pure, zero-throw parser for canonical Metis virtual artifact URIs:
 * - `metis://work/<workId>/artifact/<artifactId>[#<anchor>]`
 * - `metis://session/artifacts/<logicalSlot>[#<anchor>]`
 */
export function parseMetisArtifactUri(raw: string): ParsedMetisArtifactUri | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith(METIS_ARTIFACT_URI_SCHEME) || CONTROL_CHAR_RE.test(trimmed)) {
    return null
  }
  const body = trimmed.slice(METIS_ARTIFACT_URI_SCHEME.length)
  const hashIdx = body.indexOf('#')
  const pathPart = hashIdx >= 0 ? body.slice(0, hashIdx) : body
  const rawAnchor = hashIdx >= 0 ? body.slice(hashIdx + 1).trim() : undefined
  if (rawAnchor !== undefined && CONTROL_CHAR_RE.test(rawAnchor)) {
    return null
  }
  const anchor = rawAnchor && rawAnchor.length > 0 ? rawAnchor : undefined

  if (pathPart.startsWith('work/')) {
    const segs = pathPart.split('/')
    if (segs.length !== 4 || segs[0] !== 'work' || segs[2] !== 'artifact') {
      return null
    }
    const workId = segs[1] ?? ''
    const artifactId = segs[3] ?? ''
    if (!WORK_ID_URI_SEG_RE.test(workId) || !ARTIFACT_ID_URI_SEG_RE.test(artifactId)) {
      return null
    }
    return {
      kind: 'work_artifact',
      workId: workId as WorkId,
      artifactId: artifactId as WorkArtifactId,
      ...(anchor ? { anchor } : {}),
    }
  }

  if (pathPart.startsWith('session/artifacts/')) {
    const rawSlot = pathPart.slice('session/artifacts/'.length)
    if (!rawSlot) return null
    let decodedSlot = rawSlot
    if (rawSlot.includes('%')) {
      try {
        decodedSlot = decodeURIComponent(rawSlot)
      } catch {
        return null
      }
    }
    const slot = normalizeMetisLogicalSlot(decodedSlot)
    if (!slot) return null
    return {
      kind: 'session_artifact',
      slot,
      ...(anchor ? { anchor } : {}),
    }
  }

  return null
}

/** Format a canonical Work CAS virtual artifact URI (`metis://work/<workId>/artifact/<artifactId>`). */
export function formatWorkArtifactUri(
  workId: WorkId,
  artifactId: WorkArtifactId,
  anchor?: string,
): string {
  const cleanAnchor = typeof anchor === 'string' ? anchor.trim() : ''
  return `${METIS_ARTIFACT_URI_SCHEME}work/${workId}/artifact/${artifactId}${cleanAnchor ? `#${cleanAnchor}` : ''}`
}

/** Format a canonical session-managed virtual artifact URI (`metis://session/artifacts/<logicalSlot>`). */
export function formatSessionArtifactUri(slot: string, anchor?: string): string {
  const normalized = normalizeMetisLogicalSlot(slot)
  if (!normalized) {
    throw new Error(`Invalid Metis artifact logical slot: ${slot}`)
  }
  const cleanAnchor = typeof anchor === 'string' ? anchor.trim() : ''
  return `${METIS_ARTIFACT_URI_SCHEME}session/artifacts/${normalized}${cleanAnchor ? `#${cleanAnchor}` : ''}`
}

// ---------------------------------------------------------------------------
// Structured L2 Artifact Envelopes (Four-Layer Dual-Track Progressive Deliverables)
// ---------------------------------------------------------------------------

export const WORK_ARTIFACT_L2_ENVELOPE_KINDS = [
  'spec_brief_v1',
  'spec_brief_v2',
  'delivery_brief_v1',
  'delivery_brief_v2',
  'review_brief_v1',
  'review_brief_v2',
  'research_brief_v1',
  'decision_brief_v1',
] as const
export type WorkArtifactL2EnvelopeKind = (typeof WORK_ARTIFACT_L2_ENVELOPE_KINDS)[number]

export interface SpecBriefL2Slice {
  readonly id: string
  readonly title: string
  readonly archetype?: 'orchestrator' | 'worker'
  readonly paths: readonly string[]
  readonly intent: string
  readonly verification?: string
}

export interface SpecBriefL2Decision {
  readonly id?: string
  readonly topic: string
  readonly decision: string
  readonly tradeoff?: string
  readonly rejected?: string
}

export interface SpecBriefL2Envelope {
  readonly envelopeKind: 'spec_brief_v1' | 'spec_brief_v2'
  readonly goal: string
  readonly sizingTier?: WorkSizingTier
  readonly affectedModules: readonly string[]
  readonly mermaidDiagram?: string
  readonly algedonicAlerts?: readonly string[]
  readonly keyDecisions: readonly SpecBriefL2Decision[]
  readonly invariants?: readonly string[]
  readonly slices?: readonly SpecBriefL2Slice[]
  readonly catastropheTriggers?: readonly string[]
  readonly nonGoals?: readonly string[]
  readonly blindspots?: readonly string[]
  readonly executionSpecArtifactId?: string
}

export interface DeliveryBriefL2Cohort {
  readonly sliceId?: string
  readonly title: string
  readonly intent: string
  readonly paths: readonly string[]
  readonly insertions?: number
  readonly deletions?: number
  readonly risk?: 'low' | 'medium' | 'high'
}

export interface DeliveryBriefL2Verification {
  readonly command: string
  readonly passed: boolean
  readonly durationMs?: number
  readonly summary: string
  readonly criterionIds?: readonly string[]
  readonly proofArtifactId?: WorkArtifactId
  readonly unverifiedClaim?: boolean
}

export interface DeliveryBriefL2CommitDraft {
  readonly subject: string
  readonly body?: string
}

export interface DeliveryBriefL2Envelope {
  readonly envelopeKind: 'delivery_brief_v1' | 'delivery_brief_v2'
  readonly filesChanged: number
  readonly insertions: number
  readonly deletions: number
  readonly mermaidDiagram?: string
  readonly algedonicAlerts?: readonly string[]
  readonly cohorts: readonly DeliveryBriefL2Cohort[]
  readonly verifications: readonly DeliveryBriefL2Verification[]
  readonly deviations?: readonly string[]
  readonly residualRisks?: readonly string[]
  readonly commitDraft?: DeliveryBriefL2CommitDraft
}

export interface ReviewBriefL2Criterion {
  readonly criterionId?: string
  readonly criterion: string
  readonly kind?: 'acceptance' | 'invariant'
  readonly status: 'verified' | 'attention' | 'failed'
  readonly evidence?: string
  readonly proofLocation?: string
  readonly artifactId?: WorkArtifactId
}

export interface ReviewBriefL2Finding {
  readonly findingId?: string
  readonly severity: 'critical' | 'major' | 'minor'
  readonly title: string
  readonly location?: string
  readonly violatedRef?: string
  readonly scenario: string
  readonly fix: string
}

export interface ReviewBriefL2Envelope {
  readonly envelopeKind: 'review_brief_v1' | 'review_brief_v2'
  readonly verdict: 'approved' | 'changes_requested' | 'ambiguous'
  readonly counts: {
    readonly critical: number
    readonly major: number
    readonly minor: number
  }
  readonly algedonicAlerts?: readonly string[]
  readonly mermaidDiagram?: string
  readonly criteriaMatrix: readonly ReviewBriefL2Criterion[]
  readonly findings: readonly ReviewBriefL2Finding[]
  readonly blindspots?: readonly string[]
  readonly round?: number
  readonly maxRounds?: number
}

export interface ResearchBriefL2Finding {
  readonly claim: string
  readonly source: string
  readonly confidence: 'high' | 'medium' | 'low'
  readonly impact?: string
}

export interface ResearchBriefL2Envelope {
  readonly envelopeKind: 'research_brief_v1'
  readonly question: string
  readonly conclusion: string
  readonly mermaidDiagram?: string
  readonly algedonicAlerts?: readonly string[]
  readonly findings: readonly ResearchBriefL2Finding[]
  readonly blindspots?: readonly string[]
}

export interface DecisionBriefL2Alternative {
  readonly option: string
  readonly reasonRejected: string
}

export interface DecisionBriefL2Envelope {
  readonly envelopeKind: 'decision_brief_v1'
  readonly context: string
  readonly decision: string
  readonly consequences: readonly string[]
  readonly alternatives?: readonly DecisionBriefL2Alternative[]
  readonly algedonicAlerts?: readonly string[]
}

export type WorkArtifactL2Envelope =
  | SpecBriefL2Envelope
  | DeliveryBriefL2Envelope
  | ReviewBriefL2Envelope
  | ResearchBriefL2Envelope
  | DecisionBriefL2Envelope

export function isSpecBriefEnvelope(
  envelope: WorkArtifactL2Envelope | null | undefined,
): envelope is SpecBriefL2Envelope {
  return (
    envelope?.envelopeKind === 'spec_brief_v1' ||
    envelope?.envelopeKind === 'spec_brief_v2'
  )
}

export function isDeliveryBriefEnvelope(
  envelope: WorkArtifactL2Envelope | null | undefined,
): envelope is DeliveryBriefL2Envelope {
  return (
    envelope?.envelopeKind === 'delivery_brief_v1' ||
    envelope?.envelopeKind === 'delivery_brief_v2'
  )
}

export function isReviewBriefEnvelope(
  envelope: WorkArtifactL2Envelope | null | undefined,
): envelope is ReviewBriefL2Envelope {
  return (
    envelope?.envelopeKind === 'review_brief_v1' ||
    envelope?.envelopeKind === 'review_brief_v2'
  )
}

export function isResearchBriefEnvelope(
  envelope: WorkArtifactL2Envelope | null | undefined,
): envelope is ResearchBriefL2Envelope {
  return envelope?.envelopeKind === 'research_brief_v1'
}

export function isDecisionBriefEnvelope(
  envelope: WorkArtifactL2Envelope | null | undefined,
): envelope is DecisionBriefL2Envelope {
  return envelope?.envelopeKind === 'decision_brief_v1'
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readStringArray(value: unknown, maxItems = 32): readonly string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const s = readTrimmedString(item)
    if (s) out.push(s)
    if (out.length >= maxItems) break
  }
  return out
}

function readFiniteNonNegInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value)
  }
  return fallback
}

function normalizeVerificationOutcome(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const norm = value.trim().toLowerCase()
  if (
    norm === 'pass' ||
    norm === 'passed' ||
    norm === 'ok' ||
    norm === 'success' ||
    norm === 'succeeded'
  ) {
    return true
  }
  if (norm === 'fail' || norm === 'failed' || norm === 'error') {
    return false
  }
  return undefined
}

function normalizeProtocolRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .trim()
    .replace(/^"+|"+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
  if (
    cleaned.length === 0 ||
    cleaned.includes('\0') ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.startsWith('../') ||
    cleaned.includes('/../') ||
    cleaned.endsWith('/..') ||
    cleaned.startsWith('/') ||
    /^[A-Za-z]:\//.test(cleaned)
  ) {
    return undefined
  }
  return cleaned
}

function readNormalizedPathArray(value: unknown, maxItems = 500): readonly string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    const rawStr =
      typeof item === 'string'
        ? item
        : typeof item === 'object' && item !== null && !Array.isArray(item)
          ? ((item as Record<string, unknown>).path ?? (item as Record<string, unknown>).file)
          : undefined
    const norm = normalizeProtocolRelativePath(rawStr)
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
      if (out.length >= maxItems) break
    }
  }
  return out
}

/**
 * Pure, zero-throw parser for structured Work OS `artifacts.l2_detail_json`
 * envelopes (`spec_brief_v1/v2`, `delivery_brief_v1/v2`, `review_brief_v1/v2`,
 * `research_brief_v1`, `decision_brief_v1`).
 * Legacy or malformed objects cleanly return `null` so UI falls back safely.
 */
export function parseWorkArtifactL2Envelope(raw: unknown): WorkArtifactL2Envelope | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const envelopeKind = readTrimmedString(rec.envelopeKind) ?? readTrimmedString(rec.schema)

  if (envelopeKind === 'spec_brief_v1' || envelopeKind === 'spec_brief_v2') {
    const goal = readTrimmedString(rec.goal) ?? readTrimmedString(rec.summary)
    if (!goal) return null
    const sizingTier = parseWorkSizingTier(rec.sizingTier)
    const affectedModules = readStringArray(rec.affectedModules, 24)
    const mermaidDiagram = readTrimmedString(rec.mermaidDiagram)
    const algedonicAlerts = readStringArray(rec.algedonicAlerts, 16)
    const rawDecisions = Array.isArray(rec.keyDecisions) ? rec.keyDecisions : []
    const keyDecisions: SpecBriefL2Decision[] = []
    for (const d of rawDecisions) {
      if (typeof d !== 'object' || d === null || Array.isArray(d)) continue
      const dRec = d as Record<string, unknown>
      const topic = readTrimmedString(dRec.topic)
      const decision = readTrimmedString(dRec.decision)
      if (!topic || !decision) continue
      const id = readTrimmedString(dRec.id)
      const tradeoff = readTrimmedString(dRec.tradeoff)
      const rejected = readTrimmedString(dRec.rejected)
      keyDecisions.push({
        ...(id ? { id } : {}),
        topic,
        decision,
        ...(tradeoff ? { tradeoff } : {}),
        ...(rejected ? { rejected } : {}),
      })
      if (keyDecisions.length >= 16) break
    }
    const invariants = readStringArray(rec.invariants, 24)
    const rawSlices = Array.isArray(rec.slices) ? rec.slices : []
    const slices: SpecBriefL2Slice[] = []
    for (const s of rawSlices) {
      if (typeof s !== 'object' || s === null || Array.isArray(s)) continue
      const sRec = s as Record<string, unknown>
      const id = readTrimmedString(sRec.id)
      const title = readTrimmedString(sRec.title)
      const intent = readTrimmedString(sRec.intent)
      const paths = readStringArray(sRec.paths, 64)
      if (!id || !title || !intent) continue
      const archetype =
        sRec.archetype === 'orchestrator' || sRec.archetype === 'worker'
          ? sRec.archetype
          : undefined
      const verification = readTrimmedString(sRec.verification)
      slices.push({
        id,
        title,
        ...(archetype ? { archetype } : {}),
        paths,
        intent,
        ...(verification ? { verification } : {}),
      })
      if (slices.length >= 24) break
    }
    const catastropheTriggers = readStringArray(rec.catastropheTriggers, 16)
    const nonGoals = readStringArray(rec.nonGoals, 16)
    const blindspots = readStringArray(rec.blindspots, 16)
    const executionSpecArtifactId = readTrimmedString(rec.executionSpecArtifactId)
    return {
      envelopeKind,
      goal,
      ...(sizingTier ? { sizingTier } : {}),
      affectedModules,
      ...(mermaidDiagram ? { mermaidDiagram } : {}),
      ...(algedonicAlerts.length > 0 ? { algedonicAlerts } : {}),
      keyDecisions,
      ...(invariants.length > 0 ? { invariants } : {}),
      ...(slices.length > 0 ? { slices } : {}),
      ...(catastropheTriggers.length > 0 ? { catastropheTriggers } : {}),
      ...(nonGoals.length > 0 ? { nonGoals } : {}),
      ...(blindspots.length > 0 ? { blindspots } : {}),
      ...(executionSpecArtifactId ? { executionSpecArtifactId } : {}),
    }
  }

  if (envelopeKind === 'delivery_brief_v1' || envelopeKind === 'delivery_brief_v2') {
    const rawFilesChanged = readFiniteNonNegInt(rec.filesChanged, 0)
    const insertions = readFiniteNonNegInt(rec.insertions, 0)
    const deletions = readFiniteNonNegInt(rec.deletions, 0)
    const mermaidDiagram = readTrimmedString(rec.mermaidDiagram)
    const algedonicAlerts = readStringArray(rec.algedonicAlerts, 16)
    const rawCohorts = Array.isArray(rec.cohorts) ? rec.cohorts : []
    const cohorts: DeliveryBriefL2Cohort[] = []
    const uniquePaths = new Set<string>()
    for (const c of rawCohorts) {
      if (typeof c !== 'object' || c === null || Array.isArray(c)) continue
      const cRec = c as Record<string, unknown>
      const primaryPaths = readStringArray(cRec.paths, 120)
      const paths = primaryPaths.length > 0 ? primaryPaths : readStringArray(cRec.files, 120)
      const title =
        readTrimmedString(cRec.title) ??
        readTrimmedString(cRec.name) ??
        (paths.length > 0 ? '代码变更' : undefined)
      const intent =
        readTrimmedString(cRec.intent) ??
        readTrimmedString(cRec.summary) ??
        readTrimmedString(cRec.description) ??
        (paths.length > 0 ? '代码变更' : undefined)
      if (!title || !intent) continue
      for (const p of paths) {
        const norm = normalizeProtocolRelativePath(p) ?? p
        uniquePaths.add(norm)
      }
      const sliceId = readTrimmedString(cRec.sliceId)
      const cohortIns =
        typeof cRec.insertions === 'number' && Number.isFinite(cRec.insertions) && cRec.insertions >= 0
          ? Math.trunc(cRec.insertions)
          : undefined
      const cohortDel =
        typeof cRec.deletions === 'number' && Number.isFinite(cRec.deletions) && cRec.deletions >= 0
          ? Math.trunc(cRec.deletions)
          : undefined
      const risk =
        cRec.risk === 'low' || cRec.risk === 'medium' || cRec.risk === 'high'
          ? cRec.risk
          : undefined
      cohorts.push({
        ...(sliceId ? { sliceId } : {}),
        title,
        intent,
        paths,
        ...(cohortIns !== undefined ? { insertions: cohortIns } : {}),
        ...(cohortDel !== undefined ? { deletions: cohortDel } : {}),
        ...(risk ? { risk } : {}),
      })
      if (cohorts.length >= 20) break
    }
    const rawVerifs = Array.isArray(rec.verifications) ? rec.verifications : []
    const verifications: DeliveryBriefL2Verification[] = []
    for (const v of rawVerifs) {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) continue
      const vRec = v as Record<string, unknown>
      const command = readTrimmedString(vRec.command)
      const summary =
        readTrimmedString(vRec.summary) ?? readTrimmedString(vRec.detail) ?? ''
      const passed =
        typeof vRec.passed === 'boolean'
          ? vRec.passed
          : normalizeVerificationOutcome(vRec.outcome ?? vRec.status)
      if (!command || passed === undefined) continue
      const durationMs =
        typeof vRec.durationMs === 'number' && Number.isFinite(vRec.durationMs) && vRec.durationMs >= 0
          ? Math.trunc(vRec.durationMs)
          : undefined
      const criterionIds = readStringArray(vRec.criterionIds, 16)
      const rawProofArtId = readTrimmedString(vRec.proofArtifactId)
      const proofArtifactId =
        rawProofArtId && ARTIFACT_ID_URI_SEG_RE.test(rawProofArtId)
          ? (rawProofArtId as WorkArtifactId)
          : undefined
      const unverifiedClaim =
        typeof vRec.unverifiedClaim === 'boolean' ? vRec.unverifiedClaim : undefined
      verifications.push({
        command,
        passed,
        ...(durationMs !== undefined ? { durationMs } : {}),
        summary,
        ...(criterionIds.length > 0 ? { criterionIds } : {}),
        ...(proofArtifactId ? { proofArtifactId } : {}),
        ...(unverifiedClaim !== undefined ? { unverifiedClaim } : {}),
      })
      if (verifications.length >= 20) break
    }
    const deviations = readStringArray(rec.deviations, 16)
    const residualRisks = readStringArray(rec.residualRisks, 16)
    let commitDraft: DeliveryBriefL2CommitDraft | undefined
    if (
      typeof rec.commitDraft === 'object' &&
      rec.commitDraft !== null &&
      !Array.isArray(rec.commitDraft)
    ) {
      const cdRec = rec.commitDraft as Record<string, unknown>
      const subject = readTrimmedString(cdRec.subject)
      const body = readTrimmedString(cdRec.body)
      if (subject) {
        commitDraft = {
          subject,
          ...(body ? { body } : {}),
        }
      }
    }
    const filesChanged =
      rawFilesChanged > 0 ? rawFilesChanged : uniquePaths.size
    if (filesChanged === 0 && cohorts.length === 0 && verifications.length === 0) {
      return null
    }
    return {
      envelopeKind,
      filesChanged,
      insertions,
      deletions,
      ...(mermaidDiagram ? { mermaidDiagram } : {}),
      ...(algedonicAlerts.length > 0 ? { algedonicAlerts } : {}),
      cohorts,
      verifications,
      ...(deviations.length > 0 ? { deviations } : {}),
      ...(residualRisks.length > 0 ? { residualRisks } : {}),
      ...(commitDraft ? { commitDraft } : {}),
    }
  }

  if (envelopeKind === 'review_brief_v1' || envelopeKind === 'review_brief_v2') {
    const verdict =
      rec.verdict === 'approved' ||
      rec.verdict === 'changes_requested' ||
      rec.verdict === 'ambiguous'
        ? rec.verdict
        : null
    if (!verdict) return null
    const algedonicAlerts = readStringArray(rec.algedonicAlerts, 16)
    const mermaidDiagram = readTrimmedString(rec.mermaidDiagram)
    const rawFindings = Array.isArray(rec.findings) ? rec.findings : []
    const findings: ReviewBriefL2Finding[] = []
    for (const f of rawFindings) {
      if (typeof f !== 'object' || f === null || Array.isArray(f)) continue
      const fRec = f as Record<string, unknown>
      const sevRaw = typeof fRec.severity === 'string' ? fRec.severity.trim().toLowerCase() : ''
      const severity =
        sevRaw === 'critical' || sevRaw === 'major' || sevRaw === 'minor' ? sevRaw : null
      const title = readTrimmedString(fRec.title)
      const scenario = readTrimmedString(fRec.scenario)
      const fix = readTrimmedString(fRec.fix)
      if (!severity || !title || !scenario || !fix) continue
      const findingId = readTrimmedString(fRec.findingId)
      const location = readTrimmedString(fRec.location)
      const violatedRef = readTrimmedString(fRec.violatedRef)
      findings.push({
        ...(findingId ? { findingId } : {}),
        severity,
        title,
        ...(location ? { location } : {}),
        ...(violatedRef ? { violatedRef } : {}),
        scenario,
        fix,
      })
      if (findings.length >= 30) break
    }
    const rawCounts =
      typeof rec.counts === 'object' && rec.counts !== null && !Array.isArray(rec.counts)
        ? (rec.counts as Record<string, unknown>)
        : null
    const derivedCritical = findings.filter((f) => f.severity === 'critical').length
    const derivedMajor = findings.filter((f) => f.severity === 'major').length
    const derivedMinor = findings.filter((f) => f.severity === 'minor').length
    const counts = {
      critical: rawCounts ? readFiniteNonNegInt(rawCounts.critical, derivedCritical) : derivedCritical,
      major: rawCounts ? readFiniteNonNegInt(rawCounts.major, derivedMajor) : derivedMajor,
      minor: rawCounts ? readFiniteNonNegInt(rawCounts.minor, derivedMinor) : derivedMinor,
    }
    const rawCriteria = Array.isArray(rec.criteriaMatrix) ? rec.criteriaMatrix : []
    const criteriaMatrix: ReviewBriefL2Criterion[] = []
    for (const c of rawCriteria) {
      if (typeof c !== 'object' || c === null || Array.isArray(c)) continue
      const cRec = c as Record<string, unknown>
      const criterion = readTrimmedString(cRec.criterion)
      const status =
        cRec.status === 'verified' || cRec.status === 'attention' || cRec.status === 'failed'
          ? cRec.status
          : null
      if (!criterion || !status) continue
      const criterionId = readTrimmedString(cRec.criterionId)
      const kind =
        cRec.kind === 'acceptance' || cRec.kind === 'invariant' ? cRec.kind : undefined
      const evidence = readTrimmedString(cRec.evidence)
      const proofLocation = readTrimmedString(cRec.proofLocation)
      const rawArtId = readTrimmedString(cRec.artifactId)
      const artifactId =
        rawArtId && ARTIFACT_ID_URI_SEG_RE.test(rawArtId)
          ? (rawArtId as WorkArtifactId)
          : undefined
      criteriaMatrix.push({
        ...(criterionId ? { criterionId } : {}),
        criterion,
        ...(kind ? { kind } : {}),
        status,
        ...(evidence ? { evidence } : {}),
        ...(proofLocation ? { proofLocation } : {}),
        ...(artifactId ? { artifactId } : {}),
      })
      if (criteriaMatrix.length >= 24) break
    }
    const blindspots = readStringArray(rec.blindspots, 16)
    const round =
      typeof rec.round === 'number' && Number.isFinite(rec.round) && rec.round > 0
        ? Math.trunc(rec.round)
        : undefined
    const maxRounds =
      typeof rec.maxRounds === 'number' && Number.isFinite(rec.maxRounds) && rec.maxRounds > 0
        ? Math.trunc(rec.maxRounds)
        : undefined
    return {
      envelopeKind,
      verdict,
      counts,
      ...(algedonicAlerts.length > 0 ? { algedonicAlerts } : {}),
      ...(mermaidDiagram ? { mermaidDiagram } : {}),
      criteriaMatrix,
      findings,
      ...(blindspots.length > 0 ? { blindspots } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(maxRounds !== undefined ? { maxRounds } : {}),
    }
  }

  if (envelopeKind === 'research_brief_v1') {
    const question = readTrimmedString(rec.question)
    const conclusion = readTrimmedString(rec.conclusion)
    if (!question || !conclusion) return null
    const mermaidDiagram = readTrimmedString(rec.mermaidDiagram)
    const algedonicAlerts = readStringArray(rec.algedonicAlerts, 16)
    const rawFindings = Array.isArray(rec.findings) ? rec.findings : []
    const findings: ResearchBriefL2Finding[] = []
    for (const f of rawFindings) {
      if (typeof f !== 'object' || f === null || Array.isArray(f)) continue
      const fRec = f as Record<string, unknown>
      const claim = readTrimmedString(fRec.claim)
      const source = readTrimmedString(fRec.source)
      const confRaw = typeof fRec.confidence === 'string' ? fRec.confidence.trim().toLowerCase() : ''
      const confidence =
        confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : null
      if (!claim || !source || !confidence) continue
      const impact = readTrimmedString(fRec.impact)
      findings.push({
        claim,
        source,
        confidence,
        ...(impact ? { impact } : {}),
      })
      if (findings.length >= 24) break
    }
    const blindspots = readStringArray(rec.blindspots, 16)
    return {
      envelopeKind: 'research_brief_v1',
      question,
      conclusion,
      ...(mermaidDiagram ? { mermaidDiagram } : {}),
      ...(algedonicAlerts.length > 0 ? { algedonicAlerts } : {}),
      findings,
      ...(blindspots.length > 0 ? { blindspots } : {}),
    }
  }

  if (envelopeKind === 'decision_brief_v1') {
    const context = readTrimmedString(rec.context)
    const decision = readTrimmedString(rec.decision)
    if (!context || !decision) return null
    const consequences = readStringArray(rec.consequences, 16)
    const rawAlts = Array.isArray(rec.alternatives) ? rec.alternatives : []
    const alternatives: DecisionBriefL2Alternative[] = []
    for (const alt of rawAlts) {
      if (typeof alt !== 'object' || alt === null || Array.isArray(alt)) continue
      const aRec = alt as Record<string, unknown>
      const option = readTrimmedString(aRec.option)
      const reasonRejected = readTrimmedString(aRec.reasonRejected)
      if (!option || !reasonRejected) continue
      alternatives.push({ option, reasonRejected })
      if (alternatives.length >= 16) break
    }
    const algedonicAlerts = readStringArray(rec.algedonicAlerts, 16)
    return {
      envelopeKind: 'decision_brief_v1',
      context,
      decision,
      consequences,
      ...(alternatives.length > 0 ? { alternatives } : {}),
      ...(algedonicAlerts.length > 0 ? { algedonicAlerts } : {}),
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// Write-Side Strict Deliverable Compliance Validators (T=0 Gate Pure Primitives)
// ---------------------------------------------------------------------------

export type DeliverableComplianceViolationCode =
  | 'UNKNOWN_ENVELOPE_KIND'
  | 'ENVELOPE_KIND_MISMATCH'
  | 'INVALID_ENVELOPE_SCHEMA'
  | 'INVALID_COMMIT_SUBJECT'
  | 'UNCLOSED_CODE_FENCE'
  | 'MALFORMED_GFM_TABLE'
  | 'INTERNAL_PROTOCOL_LEAK'
  | 'FORBIDDEN_METIS_PATH'
  | 'HOST_PATH_LEAK'
  | 'INVALID_METIS_URI'
  | 'MERMAID_HTML_TAG'
  | 'MERMAID_COMPILE_ERROR'

export interface DeliverableComplianceViolation {
  readonly code: DeliverableComplianceViolationCode
  readonly field: string
  readonly line?: number
  readonly message: string
  readonly hint?: string
}

export interface ExtractedMarkdownMermaidBlock {
  readonly code: string
  /** 1-based line number of the opening ```mermaid fence. */
  readonly fenceLine: number
  /** 1-based line number of the first code line inside the fence. */
  readonly codeStartLine: number
  /** 1-based line number of the closing fence. */
  readonly endLine: number
}

const CONVENTIONAL_COMMIT_TYPES: ReadonlySet<string> = new Set([
  'feat',
  'fix',
  'docs',
  'style',
  'refactor',
  'perf',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
])
const CONVENTIONAL_COMMIT_HEADER_RE = /^([a-z]+)(?:\(([a-z0-9-]+)\))?(!)?: (.+)$/
const CONVENTIONAL_COMMIT_MAX_LEN = 100

/**
 * Isomorphic validator matching `scripts/check-commit.mjs` for Conventional Commit
 * headers (`type(scope)!: pure-ASCII English subject`, <= 100 chars, no trailing period).
 */
export function validateConventionalCommitSubject(subject: string): {
  readonly ok: boolean
  readonly errors: readonly string[]
} {
  const errors: string[] = []
  if (typeof subject !== 'string') {
    return { ok: false, errors: ['commit subject must be a string'] }
  }
  const normalized = subject.replace(/\r\n/g, '\n')
  if (normalized.includes('\n')) {
    errors.push('commit subject must be a single line')
  }
  const header = (normalized.split('\n')[0] ?? '').trim()
  if (!header) {
    return { ok: false, errors: ['commit header is empty'] }
  }
  if (header.length > CONVENTIONAL_COMMIT_MAX_LEN) {
    errors.push(`header exceeds ${CONVENTIONAL_COMMIT_MAX_LEN} chars (${header.length})`)
  }
  const headerCore = header.replace(/ \(#\d+\)$/, '')
  const match = CONVENTIONAL_COMMIT_HEADER_RE.exec(headerCore)
  if (!match) {
    errors.push('header must match `type(scope)!: subject` (lowercase type/scope, optional scope/!)')
  } else {
    const [, type, , , subj] = match
    if (!type || !CONVENTIONAL_COMMIT_TYPES.has(type)) {
      errors.push(
        `unsupported commit type \`${type ?? ''}\` (allowed: ${[...CONVENTIONAL_COMMIT_TYPES].join(', ')})`,
      )
    }
    if (!subj || /[^\x20-\x7E]/.test(subj)) {
      errors.push(
        'commit header subject must be pure-ASCII English (use the body for Chinese details)',
      )
    }
    if (subj && subj.endsWith('.')) {
      errors.push('commit subject should not end with a trailing period')
    }
  }
  return { ok: errors.length === 0, errors }
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const INTERNAL_PROTOCOL_LEAK_RE = /<(?:METIS_EXECUTION_CONTEXT(?:\s|>|$)|ROLE_BOUNDARIES>|TOOL_CALL_MANDATE>)/

function stripInlineCodeSpans(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] === '`') {
      let tickLen = 0
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen += 1
      const delim = '`'.repeat(tickLen)
      const closeIdx = line.indexOf(delim, i + tickLen)
      if (closeIdx >= 0) {
        out += ' '
        i = closeIdx + tickLen
        continue
      }
      out += delim
      i += tickLen
      continue
    }
    out += line[i]
    i += 1
  }
  return out
}

function splitGfmTableRowCells(rawLine: string): readonly string[] | null {
  let line = rawLine.trim()
  if (!line) return null
  const cells: string[] = []
  let current = ''
  let hasUnescapedPipe = false
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\' && i + 1 < line.length) {
      current += ch + line[i + 1]!
      i += 2
      continue
    }
    if (ch === '`') {
      let tickLen = 0
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen += 1
      const delim = '`'.repeat(tickLen)
      const closeIdx = line.indexOf(delim, i + tickLen)
      if (closeIdx >= 0) {
        current += line.slice(i, closeIdx + tickLen)
        i = closeIdx + tickLen
        continue
      }
      current += delim
      i += tickLen
      continue
    }
    if (ch === '|') {
      hasUnescapedPipe = true
      cells.push(current.trim())
      current = ''
      i += 1
      continue
    }
    current += ch
    i += 1
  }
  cells.push(current.trim())
  if (!hasUnescapedPipe) return null
  if (cells.length > 0 && line.startsWith('|')) {
    cells.shift()
  }
  if (cells.length > 0 && line.endsWith('|') && !line.endsWith('\\|')) {
    cells.pop()
  }
  return cells.length > 0 ? cells : null
}

function stripLeadingBlockquotePrefix(line: string): { readonly depth: number; readonly content: string } {
  let rest = line
  let depth = 0
  while (/^[ ]{0,3}>/.test(rest)) {
    rest = rest.replace(/^[ ]{0,3}>[ ]?/, '')
    depth += 1
  }
  return { depth, content: rest }
}

function isGfmDelimiterRow(cells: readonly string[]): boolean {
  if (cells.length === 0) return false
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell))
}

/**
 * Extract all top-level ```mermaid / ~~~mermaid fenced code blocks from Markdown
 * using a CommonMark fence-length-aware state machine (properly ignoring mermaid
 * snippets nested inside wider ````markdown example blocks).
 */
export function extractMarkdownMermaidBlocks(
  markdown: string,
): readonly ExtractedMarkdownMermaidBlock[] {
  if (typeof markdown !== 'string' || markdown.length === 0) return []
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: ExtractedMarkdownMermaidBlock[] = []

  let openChar: '`' | '~' | null = null
  let openLen = 0
  let inMermaid = false
  let mermaidFenceLine = 0
  let mermaidCodeLines: string[] = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const lineNo = i + 1
    if (openChar === null) {
      const m = FENCE_OPEN_RE.exec(line)
      if (m) {
        const marker = m[1]!
        const info = m[2] ?? ''
        // CommonMark: backtick fence info string cannot contain backticks.
        if (marker[0] === '`' && info.includes('`')) {
          continue
        }
        openChar = marker[0] as '`' | '~'
        openLen = marker.length
        const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        inMermaid = lang === 'mermaid'
        if (inMermaid) {
          mermaidFenceLine = lineNo
          mermaidCodeLines = []
        }
      }
      continue
    }

    const closeMatch = FENCE_CLOSE_RE.exec(line)
    if (closeMatch && closeMatch[1]![0] === openChar && closeMatch[1]!.length >= openLen) {
      if (inMermaid) {
        blocks.push({
          code: mermaidCodeLines.join('\n'),
          fenceLine: mermaidFenceLine,
          codeStartLine: mermaidFenceLine + 1,
          endLine: lineNo,
        })
      }
      openChar = null
      openLen = 0
      inMermaid = false
      mermaidCodeLines = []
      continue
    }

    if (inMermaid) {
      mermaidCodeLines.push(line)
    }
  }

  return blocks
}

/**
 * Pure Markdown renderability check executed at write time (`T=0`):
 * - Rejects null bytes and raw unescaped internal Metis protocol envelope tags
 * - Rejects unclosed fenced code blocks (with exact opening line number)
 * - Rejects GFM table header/separator column count mismatches (with exact line number)
 */
export function validateMarkdownRenderability(
  markdown: string,
  options?: { readonly field?: string },
): readonly DeliverableComplianceViolation[] {
  const field = options?.field ?? 'content'
  if (typeof markdown !== 'string' || markdown.length === 0) return []
  const violations: DeliverableComplianceViolation[] = []

  if (markdown.includes('\0')) {
    violations.push({
      code: 'INTERNAL_PROTOCOL_LEAK',
      field,
      message: `${field} contains raw NUL (\\0) byte`,
      hint: 'Remove control/NUL bytes from Markdown content.',
    })
  }

  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let openChar: '`' | '~' | null = null
  let openLen = 0
  let openLine = 0
  const outsideFenceLines: boolean[] = new Array(lines.length).fill(false)

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const lineNo = i + 1

    if (openChar === null) {
      const m = FENCE_OPEN_RE.exec(line)
      if (m) {
        const marker = m[1]!
        const info = m[2] ?? ''
        if (!(marker[0] === '`' && info.includes('`'))) {
          openChar = marker[0] as '`' | '~'
          openLen = marker.length
          openLine = lineNo
          continue
        }
      }
      outsideFenceLines[i] = true

      const stripped = stripInlineCodeSpans(line)
      if (INTERNAL_PROTOCOL_LEAK_RE.test(stripped)) {
        violations.push({
          code: 'INTERNAL_PROTOCOL_LEAK',
          field,
          line: lineNo,
          message: `Unescaped internal Metis protocol tag leaked in ${field} at line ${lineNo}`,
          hint: 'Remove raw <METIS_EXECUTION_CONTEXT>/<ROLE_BOUNDARIES>/<TOOL_CALL_MANDATE> tags or quote them inside inline backticks.',
        })
      }

      if (i > 0 && outsideFenceLines[i - 1]) {
        const curQuote = stripLeadingBlockquotePrefix(line)
        const prevQuote = stripLeadingBlockquotePrefix(lines[i - 1] ?? '')
        if (curQuote.depth === prevQuote.depth) {
          const delimCells = splitGfmTableRowCells(curQuote.content)
          if (delimCells && isGfmDelimiterRow(delimCells)) {
            const headerCells = splitGfmTableRowCells(prevQuote.content)
            if (headerCells && headerCells.length !== delimCells.length) {
              violations.push({
                code: 'MALFORMED_GFM_TABLE',
                field,
                line: lineNo,
                message: `GFM table column mismatch at line ${lineNo}: header row (line ${lineNo - 1}) has ${headerCells.length} columns, separator row has ${delimCells.length} columns`,
                hint: 'Ensure the header row and separator row (`| --- | ... |`) have the exact same column count.',
              })
            }
          }
        }
      }
      continue
    }

    const closeMatch = FENCE_CLOSE_RE.exec(line)
    if (closeMatch && closeMatch[1]![0] === openChar && closeMatch[1]!.length >= openLen) {
      openChar = null
      openLen = 0
      openLine = 0
    }
  }

  if (openChar !== null) {
    violations.push({
      code: 'UNCLOSED_CODE_FENCE',
      field,
      line: openLine,
      message: `Unclosed fenced code block opened with ${openChar.repeat(openLen)} at line ${openLine}`,
      hint: `Close the fenced code block with ${openChar.repeat(openLen)} before ending the document.`,
    })
  }

  return violations
}

const VALID_ENVELOPE_KIND_SET: ReadonlySet<string> = new Set<string>(WORK_ARTIFACT_L2_ENVELOPE_KINDS)

const ENVELOPE_COMPATIBLE_ARTIFACT_KINDS: Readonly<
  Record<WorkArtifactL2EnvelopeKind, readonly WorkArtifactKind[]>
> = {
  spec_brief_v1: ['spec'],
  spec_brief_v2: ['spec'],
  delivery_brief_v1: ['proof', 'diff', 'digest', 'note'],
  delivery_brief_v2: ['proof', 'diff', 'digest', 'note'],
  review_brief_v1: ['review'],
  review_brief_v2: ['review'],
  research_brief_v1: ['digest', 'note', 'spec'],
  decision_brief_v1: ['decision', 'note', 'spec'],
}

export interface StrictL2EnvelopeValidationOptions {
  readonly artifactKind?: WorkArtifactKind
  readonly sizingTier?: WorkSizingTier | null
  readonly stage?: WorkStatus | null
  /** When `true`, requires a structured `spec_brief_v1/v2` envelope even if `l2` was omitted. */
  readonly requireSpecEnvelope?: boolean
}

/**
 * Write-side strict validator for structured L2 deliverable envelopes (`T=0` gate).
 * Read-side `parseWorkArtifactL2Envelope` stays tolerant for legacy history;
 * write-side rejects unknown `envelopeKind` values, missing mandatory renderable
 * fields, invalid Conventional Commit drafts, and forbidden `.metis/**` paths.
 */
export function validateWorkArtifactL2EnvelopeStrict(
  raw: unknown,
  options?: StrictL2EnvelopeValidationOptions,
): readonly DeliverableComplianceViolation[] {
  const violations: DeliverableComplianceViolation[] = []
  const requireSpec = options?.requireSpecEnvelope === true

  if (raw === undefined || raw === null) {
    if (requireSpec) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2',
        message: 'Structured spec envelope (`spec_brief_v2`) is required for non-atomic spec artifacts',
        hint: 'Pass l2={ envelopeKind: "spec_brief_v2", goal, sizingTier, affectedModules, mermaidDiagram, keyDecisions, invariants, slices }.',
      })
    }
    return violations
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    violations.push({
      code: 'INVALID_ENVELOPE_SCHEMA',
      field: 'l2',
      message: 'l2 must be a plain JSON object',
      hint: 'Provide a structured object matching one of the canonical Metis L2 envelope schemas.',
    })
    return violations
  }

  const rec = raw as Record<string, unknown>
  const rawEnvelopeKind = readTrimmedString(rec.envelopeKind) ?? readTrimmedString(rec.schema)
  if (!rawEnvelopeKind) {
    if (requireSpec) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.envelopeKind',
        message: 'Spec artifact l2 is missing envelopeKind ("spec_brief_v2")',
        hint: 'Set l2.envelopeKind = "spec_brief_v2" with goal, mermaidDiagram, keyDecisions, invariants, and slices.',
      })
    }
    return violations
  }

  if (!VALID_ENVELOPE_KIND_SET.has(rawEnvelopeKind)) {
    violations.push({
      code: 'UNKNOWN_ENVELOPE_KIND',
      field: 'l2.envelopeKind',
      message: `Unknown l2.envelopeKind "${rawEnvelopeKind}"`,
      hint: `Use one of: ${WORK_ARTIFACT_L2_ENVELOPE_KINDS.join(', ')}.`,
    })
    return violations
  }

  const envelopeKind = rawEnvelopeKind as WorkArtifactL2EnvelopeKind
  if (options?.artifactKind) {
    const allowedKinds = ENVELOPE_COMPATIBLE_ARTIFACT_KINDS[envelopeKind]
    if (!allowedKinds.includes(options.artifactKind)) {
      violations.push({
        code: 'ENVELOPE_KIND_MISMATCH',
        field: 'l2.envelopeKind',
        message: `l2.envelopeKind "${envelopeKind}" is incompatible with artifactKind "${options.artifactKind}"`,
        hint: `Expected artifactKind to be one of: ${allowedKinds.join(', ')}.`,
      })
    }
  }

  if (envelopeKind === 'spec_brief_v1' || envelopeKind === 'spec_brief_v2') {
    const goal = readTrimmedString(rec.goal) ?? readTrimmedString(rec.summary)
    if (!goal) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.goal',
        message: `${envelopeKind} requires a non-empty "goal"`,
        hint: 'Provide a concise 1-sentence goal summarizing the intended outcome.',
      })
    }

    const rawDecisions = Array.isArray(rec.keyDecisions) ? rec.keyDecisions : null
    if (!rawDecisions || rawDecisions.length === 0) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.keyDecisions',
        message: `${envelopeKind} requires at least 1 entry in "keyDecisions"`,
        hint: 'Provide keyDecisions: [{ topic, decision, tradeoff }].',
      })
    } else {
      rawDecisions.forEach((d, idx) => {
        if (typeof d !== 'object' || d === null || Array.isArray(d)) {
          violations.push({
            code: 'INVALID_ENVELOPE_SCHEMA',
            field: `l2.keyDecisions[${idx}]`,
            message: `keyDecisions[${idx}] must be an object with topic and decision`,
          })
          return
        }
        const dRec = d as Record<string, unknown>
        if (!readTrimmedString(dRec.topic) || !readTrimmedString(dRec.decision)) {
          violations.push({
            code: 'INVALID_ENVELOPE_SCHEMA',
            field: `l2.keyDecisions[${idx}]`,
            message: `keyDecisions[${idx}] requires non-empty "topic" and "decision"`,
          })
        }
      })
    }

    const effectiveSizing = parseWorkSizingTier(rec.sizingTier) ?? options?.sizingTier ?? undefined
    const mermaidDiagram = readTrimmedString(rec.mermaidDiagram)
    if (effectiveSizing !== 'atomic' && !mermaidDiagram) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.mermaidDiagram',
        message: `${envelopeKind} requires a non-empty "mermaidDiagram" for non-atomic work`,
        hint: 'Provide a valid Mermaid diagram (e.g. flowchart TB / sequenceDiagram / stateDiagram-v2) or set sizingTier: "atomic" for trivial single-file fixes.',
      })
    }

    const affectedModules = readStringArray(rec.affectedModules, 64)
    for (const mod of affectedModules) {
      if (isForbiddenWorkspaceMetisPath(mod)) {
        violations.push({
          code: 'FORBIDDEN_METIS_PATH',
          field: 'l2.affectedModules',
          message: `Forbidden workspace .metis path in affectedModules: "${mod}"`,
          hint: 'Never reference or write .metis/** inside user repositories.',
        })
      }
    }

    const invariants = readStringArray(rec.invariants, 32)
    const rawSlices = Array.isArray(rec.slices) ? rec.slices : []
    const validSliceIds = new Set<string>()
    let validSliceCount = 0
    rawSlices.forEach((s, idx) => {
      if (typeof s !== 'object' || s === null || Array.isArray(s)) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.slices[${idx}]`,
          message: `slices[${idx}] must be an object`,
        })
        return
      }
      const sRec = s as Record<string, unknown>
      const id = readTrimmedString(sRec.id)
      const title = readTrimmedString(sRec.title)
      const intent = readTrimmedString(sRec.intent)
      const paths = readStringArray(sRec.paths, 128)
      if (!id) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.slices[${idx}].id`,
          message: `slices[${idx}] requires a non-empty "id" (e.g. "S1")`,
        })
      } else if (validSliceIds.has(id)) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.slices[${idx}].id`,
          message: `Duplicate slice id "${id}" in l2.slices`,
          hint: 'Assign a unique id to each execution slice (e.g. S1, S2, S3).',
        })
      } else {
        validSliceIds.add(id)
      }
      if (!title || !intent) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.slices[${idx}]`,
          message: `slices[${idx}] requires non-empty "title" and "intent"`,
        })
      }
      if (paths.length === 0) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.slices[${idx}].paths`,
          message: `slices[${idx}] requires at least 1 path in "paths"`,
        })
      } else {
        for (const p of paths) {
          if (isForbiddenWorkspaceMetisPath(p)) {
            violations.push({
              code: 'FORBIDDEN_METIS_PATH',
              field: `l2.slices[${idx}].paths`,
              message: `Forbidden workspace .metis path in slices[${idx}].paths: "${p}"`,
              hint: 'Process artifacts belong under METIS_HOME (logical slots), never .metis/** in workspace.',
            })
          }
        }
      }
      if (id && title && intent && paths.length > 0) {
        validSliceCount += 1
      }
    })

    if (envelopeKind === 'spec_brief_v2' && invariants.length + validSliceCount < 1) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.invariants',
        message: 'spec_brief_v2 requires at least 1 invariant in "invariants" or 1 valid slice in "slices"',
        hint: 'Add non-empty invariants[] and/or slices[{ id, title, paths, intent }].',
      })
    }
    return violations
  }

  if (envelopeKind === 'delivery_brief_v1' || envelopeKind === 'delivery_brief_v2') {
    const rawCohorts = Array.isArray(rec.cohorts) ? rec.cohorts : []
    const rawVerifs = Array.isArray(rec.verifications) ? rec.verifications : []
    if (rawCohorts.length === 0 && rawVerifs.length === 0) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2',
        message: `${envelopeKind} requires at least 1 cohort in "cohorts" or 1 entry in "verifications"`,
        hint: 'Provide cohorts: [{ title, intent, paths }] and/or verifications: [{ command, passed, summary }].',
      })
    }

    rawCohorts.forEach((c, idx) => {
      if (typeof c !== 'object' || c === null || Array.isArray(c)) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.cohorts[${idx}]`,
          message: `cohorts[${idx}] must be an object`,
        })
        return
      }
      const cRec = c as Record<string, unknown>
      const title = readTrimmedString(cRec.title) ?? readTrimmedString(cRec.name)
      const intent =
        readTrimmedString(cRec.intent) ??
        readTrimmedString(cRec.summary) ??
        readTrimmedString(cRec.description)
      const paths = readStringArray(cRec.paths, 120)
      const fallbackFiles = paths.length > 0 ? paths : readStringArray(cRec.files, 120)
      if (!title || !intent || fallbackFiles.length === 0) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.cohorts[${idx}]`,
          message: `cohorts[${idx}] requires non-empty "title", "intent", and non-empty "paths"`,
        })
      }
      for (const p of fallbackFiles) {
        if (isForbiddenWorkspaceMetisPath(p)) {
          violations.push({
            code: 'FORBIDDEN_METIS_PATH',
            field: `l2.cohorts[${idx}].paths`,
            message: `Forbidden workspace .metis path in cohorts[${idx}].paths: "${p}"`,
            hint: 'Do not deliver .metis/** files into user repositories.',
          })
        }
      }
    })

    rawVerifs.forEach((v, idx) => {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.verifications[${idx}]`,
          message: `verifications[${idx}] must be an object`,
        })
        return
      }
      const vRec = v as Record<string, unknown>
      const command = readTrimmedString(vRec.command)
      const passed =
        typeof vRec.passed === 'boolean'
          ? vRec.passed
          : normalizeVerificationOutcome(vRec.outcome ?? vRec.status)
      if (!command || passed === undefined) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.verifications[${idx}]`,
          message: `verifications[${idx}] requires non-empty "command" and boolean "passed"`,
        })
      }
    })

    if (rec.commitDraft !== undefined && rec.commitDraft !== null) {
      if (typeof rec.commitDraft !== 'object' || Array.isArray(rec.commitDraft)) {
        violations.push({
          code: 'INVALID_COMMIT_SUBJECT',
          field: 'l2.commitDraft',
          message: 'l2.commitDraft must be an object with a valid "subject"',
        })
      } else {
        const cdRec = rec.commitDraft as Record<string, unknown>
        const subject = typeof cdRec.subject === 'string' ? cdRec.subject : ''
        const commitRes = validateConventionalCommitSubject(subject)
        if (!commitRes.ok) {
          violations.push({
            code: 'INVALID_COMMIT_SUBJECT',
            field: 'l2.commitDraft.subject',
            message: `Invalid commitDraft.subject: ${commitRes.errors.join('; ')}`,
            hint: 'Use Conventional Commit format `type(scope): pure-ASCII English subject` (<= 100 chars, no trailing period).',
          })
        }
      }
    }
    return violations
  }

  if (envelopeKind === 'review_brief_v1' || envelopeKind === 'review_brief_v2') {
    const verdict =
      rec.verdict === 'approved' ||
      rec.verdict === 'changes_requested' ||
      rec.verdict === 'ambiguous'
        ? rec.verdict
        : null
    if (!verdict) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.verdict',
        message: `${envelopeKind} requires verdict to be "approved", "changes_requested", or "ambiguous"`,
      })
    }

    if (rec.criteriaMatrix !== undefined) {
      if (!Array.isArray(rec.criteriaMatrix)) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: 'l2.criteriaMatrix',
          message: 'criteriaMatrix must be an array',
        })
      } else {
        rec.criteriaMatrix.forEach((c, idx) => {
          if (typeof c !== 'object' || c === null || Array.isArray(c)) {
            violations.push({
              code: 'INVALID_ENVELOPE_SCHEMA',
              field: `l2.criteriaMatrix[${idx}]`,
              message: `criteriaMatrix[${idx}] must be an object`,
            })
            return
          }
          const cRec = c as Record<string, unknown>
          const criterion = readTrimmedString(cRec.criterion)
          const status =
            cRec.status === 'verified' || cRec.status === 'attention' || cRec.status === 'failed'
              ? cRec.status
              : null
          if (!criterion || !status) {
            violations.push({
              code: 'INVALID_ENVELOPE_SCHEMA',
              field: `l2.criteriaMatrix[${idx}]`,
              message: `criteriaMatrix[${idx}] requires non-empty "criterion" and status ("verified" | "attention" | "failed")`,
            })
          }
        })
      }
    }

    const rawFindings = Array.isArray(rec.findings) ? rec.findings : []
    let validFindingsCount = 0
    rawFindings.forEach((f, idx) => {
      if (typeof f !== 'object' || f === null || Array.isArray(f)) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.findings[${idx}]`,
          message: `findings[${idx}] must be an object`,
        })
        return
      }
      const fRec = f as Record<string, unknown>
      const sevRaw = typeof fRec.severity === 'string' ? fRec.severity.trim().toLowerCase() : ''
      const severity =
        sevRaw === 'critical' || sevRaw === 'major' || sevRaw === 'minor' ? sevRaw : null
      const title = readTrimmedString(fRec.title)
      const scenario = readTrimmedString(fRec.scenario)
      const fix = readTrimmedString(fRec.fix)
      if (!severity || !title || !scenario || !fix) {
        violations.push({
          code: 'INVALID_ENVELOPE_SCHEMA',
          field: `l2.findings[${idx}]`,
          message: `findings[${idx}] requires severity ("critical"|"major"|"minor"), non-empty "title", "scenario", and "fix"`,
        })
      } else {
        validFindingsCount += 1
      }
    })

    if (verdict === 'changes_requested' && validFindingsCount < 1) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.findings',
        message: 'review_brief with verdict="changes_requested" requires at least 1 actionable entry in "findings"',
        hint: 'Provide findings: [{ severity, title, location?, violatedRef?, scenario, fix }].',
      })
    }
    return violations
  }

  if (envelopeKind === 'research_brief_v1') {
    if (!readTrimmedString(rec.question)) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.question',
        message: 'research_brief_v1 requires a non-empty "question"',
      })
    }
    if (!readTrimmedString(rec.conclusion)) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.conclusion',
        message: 'research_brief_v1 requires a non-empty "conclusion"',
      })
    }
    const rawFindings = Array.isArray(rec.findings) ? rec.findings : []
    if (rawFindings.length === 0) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.findings',
        message: 'research_brief_v1 requires at least 1 evidence row in "findings"',
        hint: 'Provide findings: [{ claim, source, confidence: "high"|"medium"|"low" }].',
      })
    } else {
      rawFindings.forEach((f, idx) => {
        if (typeof f !== 'object' || f === null || Array.isArray(f)) {
          violations.push({
            code: 'INVALID_ENVELOPE_SCHEMA',
            field: `l2.findings[${idx}]`,
            message: `findings[${idx}] must be an object`,
          })
          return
        }
        const fRec = f as Record<string, unknown>
        const claim = readTrimmedString(fRec.claim)
        const source = readTrimmedString(fRec.source)
        const confRaw =
          typeof fRec.confidence === 'string' ? fRec.confidence.trim().toLowerCase() : ''
        const confidence =
          confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : null
        if (!claim || !source || !confidence) {
          violations.push({
            code: 'INVALID_ENVELOPE_SCHEMA',
            field: `l2.findings[${idx}]`,
            message: `findings[${idx}] requires non-empty "claim", "source", and confidence ("high"|"medium"|"low")`,
          })
        }
      })
    }
    return violations
  }

  if (envelopeKind === 'decision_brief_v1') {
    if (!readTrimmedString(rec.context)) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.context',
        message: 'decision_brief_v1 requires a non-empty "context"',
      })
    }
    if (!readTrimmedString(rec.decision)) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.decision',
        message: 'decision_brief_v1 requires a non-empty "decision"',
      })
    }
    const consequences = readStringArray(rec.consequences, 32)
    if (consequences.length === 0) {
      violations.push({
        code: 'INVALID_ENVELOPE_SCHEMA',
        field: 'l2.consequences',
        message: 'decision_brief_v1 requires at least 1 item in "consequences"',
      })
    }
    return violations
  }

  return violations
}

/**
 * Normalize an L1 artifact summary into a crisp single-line string <= `maxChars`
 * codepoints, stripping redundant boilerplate prefixes (`/unslop`).
 */
export function normalizeWorkL1Summary(raw: string, maxChars = 100): string {
  const collapsed = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:summary|abstract|tl;?dr|overview|总结|摘要|概述)\s*[:：-]\s*/i, '')
    .trim()
  if (collapsed.length === 0) return ''
  const chars = Array.from(collapsed)
  const cap = Math.max(8, Math.trunc(maxChars))
  if (chars.length <= cap) return collapsed
  return `${chars.slice(0, cap - 1).join('').trimEnd()}…`
}

export interface WorkEventDto {
  readonly seq: number
  readonly id: WorkEventId
  readonly ts: string
  readonly workId: WorkId | null
  readonly runId: WorkRunId | null
  readonly actor: string
  readonly type: string
  readonly payload: Readonly<Record<string, unknown>>
}

export const WORK_ACCEPTANCE_CHECK_VERDICTS = ['verified', 'attention', 'pending'] as const
export type WorkAcceptanceCheckVerdict = (typeof WORK_ACCEPTANCE_CHECK_VERDICTS)[number]

export function parseWorkAcceptanceCheckVerdict(
  value: unknown,
): WorkAcceptanceCheckVerdict | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_ACCEPTANCE_CHECK_VERDICTS.find((v) => v === normalized)
}

export interface WorkAcceptanceCheckDto {
  readonly text: string
  readonly verdict: WorkAcceptanceCheckVerdict
  readonly evidence?: string
  readonly artifactId?: WorkArtifactId
  readonly verifiedBy?: string
}

export interface WorkGlassBoxCardActionDto {
  readonly id: WorkCardActionId
  readonly label: string
  readonly primary?: boolean
  readonly requiresChecklist?: readonly string[]
}

export interface WorkGlassBoxCardDto {
  readonly cardId: WorkCardId
  readonly workId: WorkId
  readonly kind: WorkGlassBoxCardKind
  readonly attentionLevel: WorkAttentionLevel
  readonly createdAt: string
  readonly l1: {
    readonly badge: string
    readonly title: string
    readonly deltaLine: string
    readonly risk: WorkRiskLevel
    readonly reversible: boolean
    readonly intentionalFriction: boolean
    readonly confidence: number
    readonly actions: readonly WorkGlassBoxCardActionDto[]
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
      readonly artifactId?: WorkArtifactId
    }>
    readonly seamfulBlindspots: readonly string[]
    readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[]
  }
  readonly l3: {
    readonly artifactRefs: ReadonlyArray<{
      readonly artifactId: WorkArtifactId
      readonly kind: WorkArtifactKind
      readonly title?: string
      readonly stage?: WorkStatus
      readonly mimeType?: string
      readonly originRoleId?: string
      readonly contentHash: string
      readonly uri: string
    }>
    readonly runIds: readonly WorkRunId[]
    readonly eventSeqRange: readonly [number, number]
    readonly workspaceDiffRef?: {
      readonly mountId: WorkMountId
      readonly fromSnapId: string
      readonly toSnapId: string
    }
    readonly externalReviewUrl?: string
  }
}

export interface WorkReviewBackpressureDto {
  readonly backpressured: boolean
  readonly pendingReviews: number
  readonly maxPendingReviews: number
  readonly recommendedAction: 'dispatch_execute' | 'pause_execute_run_audit_or_hygiene'
}

export interface WorkReadyFrontierEntryDto {
  readonly work: WorkRecordDto
  readonly computedScore: number
  readonly focusWeight: number
  readonly downstreamBlocksCount: number
  readonly urgency: number
}

export interface WorkParentProgressDto {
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

export interface WorkConcurrencyPoolDto {
  readonly maxWorkers: number
  readonly humanPrioritySlots: number
  readonly activeBackground: number
  readonly activeHuman: number
  readonly availableBackground: number
  readonly availableHuman: number
}

export interface WorkHeritageItemDto {
  readonly sourceWorkId: WorkId
  readonly sourceArtifactId: WorkArtifactId
  readonly kind: 'decision' | 'spec' | 'lesson'
  readonly title: string
  readonly l1Summary: string
  readonly l2Detail: Readonly<Record<string, unknown>>
  readonly contentHash: string
  readonly content: string | null
}

export interface WorkHeritageBundleDto {
  readonly sourceWorkId: WorkId
  readonly sourceTitle: string
  readonly sourceStatus: WorkStatus
  readonly sourceProjectKey: string | null
  readonly extractedAt: string
  readonly livingSpec: string
  readonly acceptance: readonly string[]
  readonly items: readonly WorkHeritageItemDto[]
}

export interface WorkIntakeMatchSummaryDto {
  readonly id: WorkId
  readonly title: string
  readonly summary: string
  readonly status: WorkStatus
  readonly projectKey: string | null
  readonly score: number
}

export type WorkIntakeVerdictDto =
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

export type WorkIntakeOutcomeKind =
  | 'created'
  | 'merged'
  | 'created_soft_duplicate'
  | 'contradiction_frozen'

export interface WorkSupersedeResultDto {
  readonly oldWork: WorkRecordDto
  readonly newWork: WorkRecordDto
  readonly edge: WorkEdgeDto
  readonly staleWorkIds: readonly WorkId[]
  readonly staleArtifactIds: readonly WorkArtifactId[]
}

export interface WorkCompostResultDto {
  readonly work: WorkRecordDto
  readonly compostedChildIds: readonly WorkId[]
  readonly cancelledRunIds: readonly WorkRunId[]
  readonly deactivatedSubscriptionCount: number
}

export interface WorkInheritResultDto {
  readonly fromWorkId: WorkId
  readonly toWorkId: WorkId
  readonly edge: WorkEdgeDto
  readonly inheritedArtifacts: readonly WorkArtifactDto[]
  readonly bundle: WorkHeritageBundleDto
}

export interface WorkAnchorReconciliationReportDto {
  readonly autoResolvedWorkIds: readonly WorkId[]
  readonly staleWorkIds: readonly WorkId[]
  readonly staleArtifactIds: readonly WorkArtifactId[]
  readonly checkedAnchorCount: number
}

export interface WorkCadenceEvaluationResultDto {
  readonly reawakenedWorks: readonly WorkRecordDto[]
}

export interface WorkMemoryHitDto {
  readonly source: 'work' | 'artifact' | 'external'
  readonly id: string
  readonly workId: WorkId
  readonly title: string
  readonly snippet: string
  readonly score: number
  readonly freshness: WorkArtifactFreshness
  readonly provenanceRef: string
}

export interface WorkCompiledBootContextDto {
  readonly role: WorkExecutorRole
  readonly runKind: WorkRunKind
  readonly maxBytes: number
  readonly byteLength: number
  readonly rotateAtWatermark: number
  readonly allowWorkspaceWrite: boolean
  readonly allowedMcpVerbs: readonly WorkMcpVerb[]
  readonly systemBrief: string
  readonly workId: WorkId | null
  readonly rotatedFromRunId: WorkRunId | null
  readonly failedAttempts: readonly string[]
  readonly recallPointers: readonly string[]
  readonly artifactPointers: ReadonlyArray<{
    readonly id: WorkArtifactId
    readonly kind: WorkArtifactKind
    readonly l1: string
    readonly freshness: WorkArtifactFreshness
  }>
}

export interface WorkWorkspaceHandleDto {
  readonly mountId: WorkMountId
  readonly driver: WorkWorkspaceDriverKind
  readonly rootPath: string
  readonly workPath: string
  readonly baseSnapId: string
  readonly isolated: boolean
  readonly metadata?: Readonly<Record<string, unknown>>
}

// ---------------------------------------------------------------------------
// Endpoint Request / Query / Response Contracts
// ---------------------------------------------------------------------------

/** Error response envelope returned on non-2xx Work API responses. */
export interface WorkErrorResponse {
  readonly ok: false
  readonly code: WorkErrorCode | string
  readonly error: string
  readonly details?: Readonly<Record<string, unknown>>
  readonly requiredChecklist?: readonly string[]
  readonly missingChecklistItems?: readonly string[]
  readonly requiresConfirmation?: boolean
  readonly dispatched?: false
  readonly recallHits?: readonly WorkMemoryHitDto[]
  readonly bootContext?: WorkCompiledBootContextDto
  readonly currentMtimeMs?: number
  readonly currentSha256?: string
}

// 1. GET /api/metis/work/digest
export interface WorkDigestQuery {
  readonly project?: string
  readonly projectKey?: string
  readonly limit?: number
}

export interface WorkDigestResponse {
  readonly ok: true
  readonly supported?: true
  readonly generatedAt: string
  readonly attentionLevel: 'L2'
  readonly backpressure: WorkReviewBackpressureDto
  readonly counts: Readonly<Record<WorkStatus, number>>
  readonly topReady: readonly WorkReadyFrontierEntryDto[]
  readonly pendingReviewCards: readonly WorkGlassBoxCardDto[]
  readonly conflictCards: readonly WorkGlassBoxCardDto[]
  readonly staleWorkIds: readonly WorkId[]
  readonly activeRuns: readonly WorkRunDto[]
  readonly pool: WorkConcurrencyPoolDto
  readonly schemaVersion: number
}

// 2. GET /api/metis/work/items
export interface WorkListQuery {
  readonly status?: WorkStatus | readonly WorkStatus[]
  readonly project?: string
  readonly projectKey?: string
  readonly cadence?: WorkCadence
  readonly lens?: string
  readonly stale?: boolean
  readonly q?: string
  readonly limit?: number
  readonly includeCards?: boolean
}

export interface WorkListResponse {
  readonly ok: true
  readonly works: readonly WorkRecordDto[]
  readonly cardsByWorkId: Readonly<Record<string, WorkGlassBoxCardDto>>
  readonly total: number
}

export const WORK_INTAKE_MODES = ['standard', 'fast_capture'] as const
export type WorkIntakeMode = (typeof WORK_INTAKE_MODES)[number]

export function parseWorkIntakeMode(value: unknown): WorkIntakeMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_INTAKE_MODES.find((mode) => mode === normalized)
}

// 3. POST /api/metis/work/items
export interface WorkCreateRequest {
  readonly title: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly status?: WorkStatus
  readonly cadence?: WorkCadence
  readonly cadenceState?: Readonly<Record<string, unknown>>
  readonly autonomy?: WorkAutonomyLevel
  readonly prototypeMode?: boolean
  readonly workspaceMountId?: WorkMountId | null
  readonly projectKey?: string | null
  readonly acceptance?: readonly string[]
  readonly anchors?: readonly WorkRealityAnchorDto[]
  readonly traits?: Readonly<Record<string, unknown>>
  readonly expectedOutputs?: readonly WorkExpectedOutputDto[]
  readonly sizingTier?: WorkSizingTier | null
  readonly priorityScore?: number
  readonly ttlAt?: string | null
  readonly parentId?: WorkId
  readonly blockedByIds?: readonly WorkId[]
  readonly skipShaping?: boolean
  readonly edgeSource?: WorkEdgeSource
  readonly runId?: WorkRunId
  readonly crossesBoundary?: boolean
  readonly estimatedRuns?: number
  readonly actor?: string
  readonly override?: WorkGuardOverrideDto
  readonly skipDedup?: boolean
  readonly intakeMode?: WorkIntakeMode
  readonly clientRequestId?: string
}

export interface WorkCreateResponse {
  readonly ok: true
  readonly outcome: WorkIntakeOutcomeKind
  readonly work: WorkRecordDto
  readonly card: WorkGlassBoxCardDto
  readonly verdict: WorkIntakeVerdictDto
  readonly stage1Matches: readonly WorkIntakeMatchSummaryDto[]
  readonly classifierFallback?: boolean
  readonly artifact?: WorkArtifactDto
  readonly duplicateOf?: WorkId
  readonly conflictWith?: WorkRecordDto
  readonly clientRequestId?: string
}

// 4. GET /api/metis/work/item
export interface WorkItemQuery {
  readonly id?: WorkId
  readonly workId?: WorkId
  readonly includeContextPreview?: boolean
  readonly previewRoleId?: string
}

export interface WorkContextPreviewDto {
  readonly workId: WorkId
  readonly revision: number
  readonly stage: WorkStatus
  readonly roleId?: string
  readonly text: string
  readonly byteLength: number
  readonly maxBytes: number
  readonly hash: string
  readonly sections: readonly string[]
  readonly artifactCount: number
  readonly blockerCount: number
  readonly truncated?: boolean
}

export interface WorkDetailResponse {
  readonly ok: true
  readonly work: WorkRecordDto
  readonly card: WorkGlassBoxCardDto
  readonly children: readonly WorkRecordDto[]
  readonly parents: readonly WorkRecordDto[]
  readonly parentProgress: WorkParentProgressDto
  readonly edges: readonly WorkEdgeDto[]
  readonly artifacts: readonly WorkArtifactDto[]
  readonly runs: readonly WorkRunDto[]
  readonly events: readonly WorkEventDto[]
  readonly heritagePreview: WorkHeritageBundleDto
  readonly mount: WorkMountDto | null
  readonly linkedCwd: string | null
  readonly leases?: readonly WorkExecutionLeaseDto[]
  readonly workspaceCapabilities?: WorkWorkspaceCapabilitiesDto | null
  readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[]
  readonly contextPreview?: WorkContextPreviewDto
}

// 5. POST /api/metis/work/item/update
export interface WorkUpdateRequest {
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly title?: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly status?: WorkStatus
  readonly cadence?: WorkCadence
  readonly cadenceState?: Readonly<Record<string, unknown>>
  readonly autonomy?: WorkAutonomyLevel
  readonly prototypeMode?: boolean
  readonly projectKey?: string | null
  readonly acceptance?: readonly string[]
  readonly anchors?: readonly WorkRealityAnchorDto[]
  readonly traits?: Readonly<Record<string, unknown>>
  readonly expectedOutputs?: readonly WorkExpectedOutputDto[]
  readonly sizingTier?: WorkSizingTier | null
  readonly priorityScore?: number
  readonly ttlAt?: string | null
  readonly expectedRevision?: number
  readonly lockSpec?: boolean
  readonly workspaces?: readonly string[]
  readonly actor?: string
  readonly override?: WorkGuardOverrideDto
  readonly frictionAck?: WorkFrictionAckDto
  readonly checkedItems?: readonly string[]
}

export interface WorkUpdateResponse {
  readonly ok: true
  readonly work: WorkRecordDto
  readonly card: WorkGlassBoxCardDto
}

// 6. POST /api/metis/work/action
export interface WorkFrictionAckDto {
  readonly confirmed: boolean
  readonly reason?: string
  readonly checkedItems?: readonly string[]
}

export interface WorkActionArtifactInputDto {
  readonly kind: WorkArtifactKind
  readonly title: string
  readonly content?: string
  readonly l1Summary?: string
  readonly l2Detail?: Readonly<Record<string, unknown>>
  readonly depAnchors?: readonly WorkRealityAnchorDto[]
  readonly freshness?: WorkArtifactFreshness
  readonly runId?: WorkRunId | null
  readonly stage?: WorkStatus | null
  readonly originRoleId?: string | null
  readonly mimeType?: string | null
  readonly encoding?: WorkArtifactEncoding | null
  readonly sourceRef?: string | null
}

export interface WorkActionRequest {
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly action: WorkActionType
  readonly reason?: string
  readonly note?: string
  readonly actor?: string
  readonly expectedRevision?: number
  readonly override?: WorkGuardOverrideDto
  readonly frictionAck?: WorkFrictionAckDto
  readonly checkedItems?: readonly string[]
  /**
   * When `true` on an owner-authenticated request within the undo grace window for a
   * freshly captured `shaping` item with zero runs, permits friction-free undo composting.
   */
  readonly skipFrictionWithinUndoGrace?: boolean
  /** Target status for `transition` (or optional override for `approve` / `reopen` / `redirect`). */
  readonly toStatus?: WorkStatus
  /** Target work ID for `supersede` (replacement work), `inherit` (source work), or `resolve_conflict` (peer work). */
  readonly targetWorkId?: WorkId
  /** Explicit source work ID for `inherit` when inheriting into `workId`. */
  readonly sourceWorkId?: WorkId
  /** Explicit replacement work ID for `supersede` (`workId` is superseded by `newWorkId`). */
  readonly newWorkId?: WorkId
  /** Explicit mode for `supersede`: default `'replace_self'` (`targetWorkId` replaces `workId`); `'replace_target'` (`workId` replaces `targetWorkId`). */
  readonly supersedeMode?: 'replace_self' | 'replace_target'
  /** Cascade composting to in-flight descendants when `action === 'compost'`. */
  readonly cascade?: boolean
  /** Edge kind and descendant inclusion when `action === 'inherit'`. */
  readonly edgeKind?: 'discovered_from' | 'supersedes'
  readonly includeDescendants?: boolean
  /** FSRS review rating when `action === 'review_rating'`. */
  readonly rating?: WorkDecayingReviewRating
  /** Conflict resolution choice when `action === 'resolve_conflict'`. */
  readonly resolution?: WorkConflictResolution
  /** Artifact payload when `action === 'add_artifact'`. */
  readonly artifact?: WorkActionArtifactInputDto
  /** Optional TTL or priority adjustments for `defer`. */
  readonly ttlAt?: string | null
  readonly priorityScore?: number
  /** Blocker work ID for `override_block` (1-click ignore false blocker). */
  readonly blockerWorkId?: WorkId
  /** Decomposition proposal payload for `materialize_split`. */
  readonly proposal?: WorkDecompositionProposalDto
  /** Optional acceptance criterion text that triggered `redirect`. */
  readonly criterion?: string
  /** When `action === 'redirect'`, whether to automatically deliver structured feedback to the Work's top-level main session (defaults to `true` when `note` is non-empty). */
  readonly dispatchFollowup?: boolean
  /** Explicit human opt-in for `in_place` mode: commit strictly attributed paths on `approve` or `land_integration`. */
  readonly commitInPlace?: boolean
  /** Optional explicit subset of workspace-relative paths selected by the user for `in_place` commit. */
  readonly commitPaths?: readonly string[]
  /** Optional conventional commit message used when committing on `approve` or `land_integration`. */
  readonly commitMessage?: string
  /** When `true` on isolated `git_worktree` `approve`, keep the isolated branch without landing into target branch. */
  readonly keepBranchOnly?: boolean
  /** Work artifact ID to promote into workspace when `action === 'promote_artifact'`. */
  readonly artifactId?: WorkArtifactId
  /** Session ID owning a managed file artifact when `action === 'promote_artifact'`. */
  readonly sessionId?: string
  /** Session-managed file artifact ID when `action === 'promote_artifact'`. */
  readonly sessionArtifactId?: string
  /** Target workspace-relative path (e.g. `docs/plans/foo.md`) when `action === 'promote_artifact'`. */
  readonly targetPath?: string
  /** When `true` on `promote_artifact`, overwrite an existing target file instead of returning `409 ERR_CONFLICT`. */
  readonly overwrite?: boolean
  /** Optional isolation preference persisted on `plan_review`/`shaping` `approve` (`'auto' | 'isolated' | 'in_place'`). */
  readonly isolation?: WorkDispatchIsolationMode
  /** Optional target workspace path bound atomically on `approve` when Work has no mount yet. */
  readonly cwd?: string
}

export type WorkApproveActionInput = WorkActionRequest & { readonly action: 'approve' }

export const WORK_IN_PLACE_DISPUTE_REASONS = [
  'pre_existing_dirty',
  'peer_work_overlap',
  'post_run_drift',
  'hygiene_blocked',
  'unverified_shared_dirty',
] as const

export type WorkInPlaceDisputeReason = (typeof WORK_IN_PLACE_DISPUTE_REASONS)[number]

export interface WorkInPlaceDisputedFileDto {
  readonly path: string
  readonly reason: WorkInPlaceDisputeReason
  readonly detail?: string
}

export const WORK_IN_PLACE_AWAITING_REASONS = [
  'mixed_file_overlap',
  'post_run_drift',
  'unattributed_shared_dirty',
  'ambiguous_shared_dirty_attribution',
  'hygiene_or_commit_blocked',
] as const

export type WorkInPlaceAwaitingReason = (typeof WORK_IN_PLACE_AWAITING_REASONS)[number]

export type WorkInPlaceAttributionSource =
  | 'verified_execution'
  | 'declared_brief_fallback'
  | 'unattributed_dirty'

export interface WorkAwaitingWorktreeOverlapTraitDto {
  readonly mode: 'worktree_overlap'
  readonly targetBranch?: string
  readonly overlappingPaths: readonly string[]
  readonly updatedAt?: string
}

export interface WorkAwaitingInPlaceCommitTraitDto {
  readonly mode: 'in_place_commit'
  readonly reason: WorkInPlaceAwaitingReason
  readonly candidatePaths: readonly string[]
  readonly preselectedPaths: readonly string[]
  readonly disputedFiles: readonly WorkInPlaceDisputedFileDto[]
  readonly overlappingPaths: readonly string[]
  readonly attributionSource: WorkInPlaceAttributionSource
  readonly dirtyCount: number
  readonly autoPassedByReview?: boolean
  readonly blockDetail?: string
  readonly updatedAt?: string
}

export type WorkAwaitingLandingTraitDto =
  | WorkAwaitingWorktreeOverlapTraitDto
  | WorkAwaitingInPlaceCommitTraitDto

/**
 * Pure, zero-throw SSOT extractor for workspace-relative attributed paths from an
 * artifact's `l2Detail` payload (supports `attributedPaths`, `delivery_brief_v1`
 * cohorts, raw `cohorts[].(paths|files)`, and top-level `files`).
 */
export function extractAttributedPathsFromArtifactL2(raw: unknown): readonly string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  const paths = new Set<string>()

  const addMany = (value: unknown): void => {
    for (const p of readNormalizedPathArray(value, 500)) {
      paths.add(p)
    }
  }

  addMany(rec.attributedPaths)
  addMany(rec.files)

  const parsed = parseWorkArtifactL2Envelope(rec)
  if (isDeliveryBriefEnvelope(parsed)) {
    for (const cohort of parsed.cohorts) {
      addMany(cohort.paths)
    }
  }

  if (Array.isArray(rec.cohorts)) {
    for (const item of rec.cohorts) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const cRec = item as Record<string, unknown>
      addMany(cRec.paths)
      addMany(cRec.files)
    }
  }

  return [...paths].sort()
}

/**
 * Pure, zero-throw parser for `work.traits.awaitingLanding` discriminated trait.
 * Legacy payloads without `mode` default to `'worktree_overlap'` for backward compatibility.
 */
export function parseWorkAwaitingLandingTrait(raw: unknown): WorkAwaitingLandingTraitDto | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const rawMode = readTrimmedString(rec.mode)?.toLowerCase()

  if (rawMode === 'in_place_commit') {
    const rawReason = readTrimmedString(rec.reason)?.toLowerCase()
    const reason: WorkInPlaceAwaitingReason =
      WORK_IN_PLACE_AWAITING_REASONS.find((r) => r === rawReason) ?? 'mixed_file_overlap'
    const candidatePaths = readNormalizedPathArray(rec.candidatePaths, 500)
    const preselectedPaths = readNormalizedPathArray(rec.preselectedPaths, 500)
    const overlappingPaths = readNormalizedPathArray(rec.overlappingPaths, 500)
    const rawDisputed = Array.isArray(rec.disputedFiles) ? rec.disputedFiles : []
    const disputedFiles: WorkInPlaceDisputedFileDto[] = []
    const seenDisputed = new Set<string>()
    for (const entry of rawDisputed) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
      const dRec = entry as Record<string, unknown>
      const path = normalizeProtocolRelativePath(dRec.path)
      const rawDisputeReason = readTrimmedString(dRec.reason)?.toLowerCase()
      const disputeReason = WORK_IN_PLACE_DISPUTE_REASONS.find((r) => r === rawDisputeReason)
      if (!path || !disputeReason || seenDisputed.has(`${path}:${disputeReason}`)) continue
      seenDisputed.add(`${path}:${disputeReason}`)
      const detail = readTrimmedString(dRec.detail)
      disputedFiles.push({
        path,
        reason: disputeReason,
        ...(detail ? { detail } : {}),
      })
      if (disputedFiles.length >= 500) break
    }
    const rawSource = readTrimmedString(rec.attributionSource)?.toLowerCase()
    const attributionSource: WorkInPlaceAttributionSource =
      rawSource === 'verified_execution' ||
      rawSource === 'declared_brief_fallback' ||
      rawSource === 'unattributed_dirty'
        ? rawSource
        : 'unattributed_dirty'
    const dirtyCount = readFiniteNonNegInt(
      rec.dirtyCount,
      Math.max(candidatePaths.length, disputedFiles.length),
    )
    const blockDetail = readTrimmedString(rec.blockDetail)
    const updatedAt = readTrimmedString(rec.updatedAt)
    return {
      mode: 'in_place_commit',
      reason,
      candidatePaths,
      preselectedPaths,
      disputedFiles,
      overlappingPaths,
      attributionSource,
      dirtyCount,
      ...(typeof rec.autoPassedByReview === 'boolean'
        ? { autoPassedByReview: rec.autoPassedByReview }
        : {}),
      ...(blockDetail ? { blockDetail } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  if (
    rawMode === undefined ||
    rawMode === 'worktree_overlap'
  ) {
    const targetBranch = readTrimmedString(rec.targetBranch)
    const overlappingPaths = readNormalizedPathArray(rec.overlappingPaths, 500)
    const updatedAt = readTrimmedString(rec.updatedAt)
    if (rawMode !== 'worktree_overlap' && !targetBranch && overlappingPaths.length === 0) {
      return null
    }
    return {
      mode: 'worktree_overlap',
      ...(targetBranch ? { targetBranch } : {}),
      overlappingPaths,
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  return null
}

export interface WorkIntegrationOutcomeDto {
  readonly outcome:
    | 'passthrough'
    | 'landed'
    | 'rebase_triggered'
    | 'attribution_triggered'
    | 'awaiting_landing'
    | 'merge_conflict'
    | 'kept_branch'
    | 'committed_in_place'
  readonly mergeCommitSha?: string | null
  readonly targetBranch?: string | null
  readonly overlappingPaths?: readonly string[]
  readonly candidatePaths?: readonly string[]
  readonly preselectedPaths?: readonly string[]
  readonly disputedFiles?: readonly WorkInPlaceDisputedFileDto[]
  readonly conflictPaths?: readonly string[]
  readonly driftPaths?: readonly string[]
  readonly attempts?: number
  readonly message?: string
}

export interface WorkPromotedArtifactDto {
  readonly targetPath: string
  readonly bytes: number
  readonly artifactId?: WorkArtifactId
  readonly sessionArtifactId?: string
}

export interface WorkActionResponse {
  readonly ok: true
  readonly action: WorkActionType
  readonly work?: WorkRecordDto
  readonly card?: WorkGlassBoxCardDto
  readonly unlockedWorks: readonly WorkRecordDto[]
  readonly eventSeq: number
  readonly artifact?: WorkArtifactDto
  readonly promotedArtifact?: WorkPromotedArtifactDto
  readonly supersedeResult?: WorkSupersedeResultDto
  readonly compostResult?: WorkCompostResultDto
  readonly inheritResult?: WorkInheritResultDto
  readonly peerWork?: WorkRecordDto
  /** Top-level session ID to which structured `redirect` feedback was delivered (null if skipped or unavailable). */
  readonly deliveredToSessionId?: string | null
  /** Best-effort delivery error message if `redirect` follow-up injection failed. */
  readonly followupError?: string | null
  /** Structured settlement/integration outcome for `approve` / `land_integration`. */
  readonly integrationResult?: WorkIntegrationOutcomeDto
}

// 7. GET /api/metis/work/graph
export interface WorkGraphQuery {
  readonly workId?: WorkId
  readonly project?: string
  readonly projectKey?: string
  readonly includeTerminal?: boolean
  readonly direction?: 'LR' | 'TD'
  readonly limit?: number
}

export interface WorkGraphResponse {
  readonly ok: true
  readonly works: readonly WorkRecordDto[]
  readonly edges: readonly WorkEdgeDto[]
  readonly readyFrontier: readonly WorkReadyFrontierEntryDto[]
  readonly mermaid: string
  readonly counts: Readonly<Record<WorkStatus, number>>
}

// 8. POST /api/metis/work/edges
export interface WorkEdgeMutateRequest {
  readonly op: 'add' | 'remove'
  readonly fromId: WorkId
  readonly toId: WorkId
  readonly kind: WorkEdgeKind
  readonly reason?: string
  readonly source?: WorkEdgeSource
  readonly runId?: WorkRunId
  readonly actor?: string
  readonly override?: WorkGuardOverrideDto
}

export interface WorkEdgeMutateResponse {
  readonly ok: true
  readonly op: 'add' | 'remove'
  readonly edge?: WorkEdgeDto
  readonly removed?: boolean
}

// 9. GET /api/metis/work/artifact
export interface WorkArtifactReadQuery {
  readonly id?: WorkArtifactId
  readonly artifactId?: WorkArtifactId
  readonly layer?: WorkArtifactLayer
  readonly maxBytes?: number
  readonly offset?: number
}

export interface WorkArtifactReadResponse {
  readonly ok: true
  readonly layer: WorkArtifactLayer
  readonly artifact: WorkArtifactDto
  readonly cas: WorkArtifactCasContentDto | null
}

// 10. GET /api/metis/work/events
export interface WorkEventsQuery {
  readonly workId?: WorkId
  readonly runId?: WorkRunId
  readonly type?: string
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  readonly limit?: number
}

export interface WorkEventsResponse {
  readonly ok: true
  readonly events: readonly WorkEventDto[]
}

// 11. POST /api/metis/work/ask
export interface WorkAskQuoteContextDto {
  readonly sourceKind: 'card' | 'artifact' | 'diff' | 'event'
  readonly label?: string
  readonly excerpt?: string
  readonly artifactId?: WorkArtifactId
  readonly filePath?: string
}

export interface WorkAskRequest {
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly question: string
  readonly quoteContext?: WorkAskQuoteContextDto
  readonly threadKey?: string
  readonly modelTier?: WorkModelTier
  readonly executorId?: string
  readonly actor?: string
}

export interface WorkAskResponse {
  readonly ok: true
  readonly dispatched: boolean
  readonly run?: WorkRunDto
  readonly isolationReason?: 'execute_ended' | 'execute_watermark_dirty' | 'clean_ask_isolation'
  readonly reason?: string
  readonly inputEventSeq?: number
  readonly recallHits: readonly WorkMemoryHitDto[]
  readonly bootContext: WorkCompiledBootContextDto
}

// 12. GET /api/metis/work/ask/status
export interface WorkAskStatusQuery {
  readonly runId: WorkRunId
}

export interface WorkAskStatusResponse {
  readonly ok: true
  readonly run: WorkRunDto
  readonly answer: string
  readonly done: boolean
  readonly events: readonly WorkEventDto[]
}

// 13. POST /api/metis/work/ask/promote
export interface WorkAskPromoteRequest {
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly runId?: WorkRunId
  readonly mode?: 'note' | 'spawn_work'
  readonly title: string
  readonly content?: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly projectKey?: string | null
  readonly asChild?: boolean
  readonly cadence?: WorkCadence
  readonly acceptance?: readonly string[]
  readonly actor?: string
  readonly skipDedup?: boolean
}

export interface WorkAskPromoteResponse {
  readonly ok: true
  readonly mode: 'note' | 'spawn_work'
  readonly artifact?: WorkArtifactDto
  readonly work?: WorkRecordDto
  readonly card?: WorkGlassBoxCardDto
  readonly edge?: WorkEdgeDto
  readonly intakeOutcome?: WorkIntakeOutcomeKind
  readonly handbackEventSeq?: number
  readonly eventSeq?: number
}

// 14. POST /api/metis/work/hygiene
export interface WorkHygieneRequest {
  readonly actor?: string
}

export interface WorkHygieneResponse {
  readonly ok: true
  readonly anchors: WorkAnchorReconciliationReportDto
  readonly composted: readonly WorkCompostResultDto[]
  readonly cadences: WorkCadenceEvaluationResultDto
}

// 15. POST /api/metis/work/mount
export interface WorkMountRequest {
  readonly op: 'mount' | 'unmount'
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly driver?: WorkWorkspaceDriverKind
  readonly rootPath?: string
  readonly projectKey?: string | null
  readonly isolated?: boolean
  readonly actor?: string
}

export interface WorkMountResponse {
  readonly ok: true
  readonly op: 'mount' | 'unmount'
  readonly work: WorkRecordDto
  readonly mount: WorkMountDto | null
  readonly handle?: WorkWorkspaceHandleDto
  readonly previousMountId?: WorkMountId | null
}

// 16. GET /api/metis/work/recall
export interface WorkRecallQuery {
  readonly q: string
  readonly workId?: WorkId
  readonly project?: string
  readonly projectKey?: string
  readonly kinds?: readonly WorkArtifactKind[]
  readonly onlyFresh?: boolean
  readonly all?: boolean
  readonly includeWorks?: boolean
  readonly limit?: number
}

export interface WorkRecallResponse {
  readonly ok: true
  readonly query: string
  readonly onlyFresh: boolean
  readonly hits: readonly WorkMemoryHitDto[]
}

// ---------------------------------------------------------------------------
// Zero-Table Userland Lens Views (Learning, Life Rhythm, Double-Loop Evolution)
// ---------------------------------------------------------------------------

export interface WorkLearningDeckItemDto {
  readonly work: WorkRecordDto
  readonly stabilityDays: number
  readonly targetRetrievability: number
  readonly retrievability: number
  readonly elapsedDays: number
  readonly daysUntilTarget: number
  readonly hoursUntilTarget: number
  readonly dueAt: string
  readonly reviewCount: number
  readonly bucket: WorkLearningDecayBucket
  readonly isDueNow: boolean
  readonly isMastered: boolean
  readonly unmetPrerequisiteIds: readonly WorkId[]
  readonly prerequisitesSatisfied: boolean
}

export interface WorkLearningLensTideDto {
  readonly within24h: readonly WorkLearningDeckItemDto[]
  readonly within7d: readonly WorkLearningDeckItemDto[]
  readonly within14d: readonly WorkLearningDeckItemDto[]
  readonly stable: readonly WorkLearningDeckItemDto[]
}

export interface WorkLearningLensStatsDto {
  readonly total: number
  readonly mastered: number
  readonly dueNowCount: number
  readonly averageRetention: number
}

export interface WorkLearningLensView {
  readonly lens: 'learning'
  readonly generatedAt: string
  readonly dueNow: readonly WorkLearningDeckItemDto[]
  readonly tide: WorkLearningLensTideDto
  readonly stats: WorkLearningLensStatsDto
  readonly prerequisiteFrontier: readonly WorkLearningDeckItemDto[]
}

export interface WorkLifeRhythmItemDto {
  readonly work: WorkRecordDto
  readonly pillar: string
  readonly intervalDays: number
  readonly currentStreak: number
  readonly bestStreak: number
  readonly recentCheckIns7d: number
  readonly lastCheckInAt: string | null
  readonly lastCompletedAt: string | null
  readonly lastSkippedAt: string | null
  readonly nextGentleWindowAt: string
  readonly dueForGentleNudge: boolean
  readonly skipCount: number
}

export interface WorkLifePillarSummaryDto {
  readonly pillar: string
  readonly totalRhythms: number
  readonly dueForGentleNudge: number
  readonly recentCheckIns7d: number
  readonly activeStreaks: number
  readonly averageStreak: number
}

export interface WorkLifeLensStatsDto {
  readonly totalRhythms: number
  readonly dueForGentleNudgeCount: number
  readonly totalCheckIns7d: number
}

export interface WorkLifeLensView {
  readonly lens: 'life'
  readonly generatedAt: string
  readonly rhythms: readonly WorkLifeRhythmItemDto[]
  readonly gentleNudges: readonly WorkLifeRhythmItemDto[]
  readonly pillarSummary: readonly WorkLifePillarSummaryDto[]
  readonly stats: WorkLifeLensStatsDto
}

export interface WorkEvolutionProposalDto {
  readonly title: string
  readonly rationale: string
  readonly livingSpec: string
  readonly acceptance: readonly string[]
}

export interface WorkFrictionClusterDto {
  readonly patternKey: string
  readonly kind: WorkFrictionClusterKind
  readonly count: number
  readonly projectKey: string | null
  readonly evidenceEventSeqs: readonly number[]
  readonly firstSeenAt: string
  readonly lastSeenAt: string
  readonly sampleSummary: string
  readonly suggestedProposal: WorkEvolutionProposalDto
}

export interface WorkEvolutionLensStatsDto {
  readonly clusterCount: number
  readonly openMetaWorkCount: number
  readonly unaddressedClusterCount: number
  readonly totalFrictionEvents: number
}

export interface WorkEvolutionLensView {
  readonly lens: 'evolution'
  readonly generatedAt: string
  readonly windowDays: number
  readonly minOccurrences: number
  readonly clusters: readonly WorkFrictionClusterDto[]
  readonly openMetaWorks: readonly WorkRecordDto[]
  readonly unaddressedClusters: readonly WorkFrictionClusterDto[]
  readonly stats: WorkEvolutionLensStatsDto
}

export type WorkLensView =
  | WorkLearningLensView
  | WorkLifeLensView
  | WorkEvolutionLensView

// 17. GET /api/metis/work/lens
export interface WorkLensQuery {
  readonly kind: WorkLensKind
  readonly windowDays?: number
  readonly minOccurrences?: number
}

export type WorkLensResponse =
  | {
      readonly ok: true
      readonly kind: 'learning'
      readonly view: WorkLearningLensView
    }
  | {
      readonly ok: true
      readonly kind: 'life'
      readonly view: WorkLifeLensView
    }
  | {
      readonly ok: true
      readonly kind: 'evolution'
      readonly view: WorkEvolutionLensView
    }

// 18. POST /api/metis/work/checkin
export interface WorkLifeCheckInRequest {
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly outcome: WorkLifeCheckInOutcome
  readonly note?: string
  readonly actor?: string
}

export interface WorkLifeCheckInResponse {
  readonly ok: true
  readonly work: WorkRecordDto
  readonly card: WorkGlassBoxCardDto
  readonly outcome: WorkLifeCheckInOutcome
  readonly currentStreak: number
  readonly bestStreak: number
  readonly nextGentleWindowAt: string
  readonly event: WorkEventDto
}

// 19. POST /api/metis/work/evolve
export interface WorkEvolveRequest {
  readonly propose?: boolean
  readonly windowDays?: number
  readonly minOccurrences?: number
  readonly actor?: string
}

export interface WorkEvolveResponse {
  readonly ok: true
  readonly proposed: boolean
  readonly generatedAt: string
  readonly windowDays: number
  readonly minOccurrences: number
  readonly clusters: readonly WorkFrictionClusterDto[]
  readonly createdWorks: readonly WorkRecordDto[]
  readonly skippedPatterns: readonly string[]
  readonly view: WorkEvolutionLensView
}

// ---------------------------------------------------------------------------
// Metis Bridge v4: Control Room, Session Bindings, Coordinators & Packs
// ---------------------------------------------------------------------------

/** @deprecated Capability packs have been retired; code workspace is built-in. Kept for Wave 1-2 compatibility. */
export const WORK_CAPABILITY_PACK_IDS = [
  'code_workspace',
  'spaced_review',
  'recurring_habits',
] as const

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export type CapabilityPackId = (typeof WORK_CAPABILITY_PACK_IDS)[number]

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export function parseCapabilityPackId(value: unknown): CapabilityPackId | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_CAPABILITY_PACK_IDS.find((id) => id === normalized)
}

/** @deprecated Capability packs have been retired; code workspace is built-in. */
export interface CapabilityPackDto {
  readonly id: CapabilityPackId
  readonly name: string
  readonly description: string
  readonly defaultInstalled: boolean
  readonly installed: boolean
  readonly slots: readonly string[]
  readonly updatedAt?: string
}

export const BRIDGE_PENDING_KINDS = [
  'work_conflict',
  'work_review',
  'session_approval',
  'session_question',
  'session_elicitation',
] as const

export type BridgePendingKind = (typeof BRIDGE_PENDING_KINDS)[number]

export interface BridgePendingSourceDto {
  readonly workspaceLabel?: string
  readonly workId?: WorkId
  readonly workTitle?: string
  readonly sessionId?: string
  readonly sessionTitle?: string
  readonly subagentId?: string
  readonly subagentTitle?: string
}

export interface BridgePendingActionDto {
  readonly id: string
  readonly label: string
  readonly style?: 'primary' | 'secondary' | 'danger'
  readonly requiresConfirmation?: boolean
  readonly requiredChecklist?: readonly string[]
}

export type BridgePendingPayloadDto =
  | {
      readonly kind: 'compare'
      readonly card: WorkGlassBoxCardDto
      readonly peerWorkId?: WorkId
      readonly peerWorkTitle?: string
      readonly conflictReason?: string
    }
  | {
      readonly kind: 'review'
      readonly card: WorkGlassBoxCardDto
    }
  | {
      readonly kind: 'approval'
      readonly requestId: string
      readonly toolName: string
      readonly command?: string
      readonly reason?: string
      readonly riskLevel: 'destructive' | 'write' | 'read'
      readonly options?: readonly {
        readonly optionId: string
        readonly label: string
        readonly kind?: string
      }[]
    }
  | {
      readonly kind: 'choice'
      readonly requestId: string
      readonly prompt: string
      readonly header?: string
      readonly detail?: string
      readonly multiSelect?: boolean
      readonly options?: readonly {
        readonly key: string
        readonly label: string
        readonly detail?: string
      }[]
      readonly questions?: readonly HostQuestionItem[]
      readonly url?: string
      readonly awaitingExternal?: boolean
    }
  | {
      readonly kind: 'form'
      readonly requestId: string
      readonly title?: string
      readonly message?: string
      readonly schema: Readonly<Record<string, unknown>>
    }

export interface BridgePendingInteractionDto {
  readonly id: string
  readonly kind: BridgePendingKind
  readonly source: BridgePendingSourceDto
  readonly blocking: boolean
  readonly prompt: string
  readonly impact: string
  readonly payload: BridgePendingPayloadDto
  readonly actions: readonly BridgePendingActionDto[]
  readonly createdAt: string
}

export interface WorkBridgeTelemetryDto {
  readonly runningSessions: number
  readonly runningSubagents: number
  readonly pendingBlockingCount: number
  readonly pendingAsyncCount: number
  readonly autoCompletedRecentCount: number
  readonly activeWorkspacesCount: number
  readonly generatedAt: string
}

export interface WorkBridgeSessionSummaryDto {
  readonly sessionId: string
  readonly title: string
  readonly state: string
  readonly cwd?: string
  readonly engineId?: string
  readonly provider?: string
  readonly model?: string
  readonly lastActivityMs?: number
}

export interface WorkBridgeSubagentSummaryDto {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly label: string
  readonly state: string
  readonly mode?: string
  readonly model?: string
}

export interface WorkBridgeNodeDto {
  readonly work: WorkRecordDto
  readonly card: WorkGlassBoxCardDto
  readonly mount: WorkMountDto | null
  readonly workspaceLabel: string | null
  readonly workspaces: readonly string[]
  readonly subtaskProgress: {
    readonly done: number
    readonly total: number
  }
  readonly boundSessions: readonly WorkBridgeSessionSummaryDto[]
  readonly activeSubagents: readonly WorkBridgeSubagentSummaryDto[]
}

export interface WorkBridgeClusterDto {
  readonly id: string
  readonly title: string
  readonly nodes: readonly WorkBridgeNodeDto[]
  readonly edges: readonly WorkEdgeDto[]
  readonly workspaces: readonly string[]
  readonly subtaskProgress: {
    readonly done: number
    readonly total: number
  }
  readonly boundSessions: readonly WorkBridgeSessionSummaryDto[]
  readonly activeSubagents: readonly WorkBridgeSubagentSummaryDto[]
}

export interface WorkBridgeFeedItemDto {
  readonly id: string
  readonly ts: string
  readonly kind: 'work' | 'session' | 'subagent' | 'system'
  readonly summary: string
  readonly workId?: WorkId
  readonly workTitle?: string
  readonly sessionId?: string
  readonly workspaceLabel?: string
}

// 19. GET /api/metis/work/bridge
export interface WorkBridgeQuery {
  readonly project?: string
  readonly projectKey?: string
  readonly includeTerminal?: boolean
}

export interface WorkBridgeResponse {
  readonly ok: true
  readonly supported?: true
  readonly schemaVersion: number
  readonly telemetry: WorkBridgeTelemetryDto
  readonly pendingInteractions: readonly BridgePendingInteractionDto[]
  readonly connectedClusters: readonly WorkBridgeClusterDto[]
  readonly standaloneWorks: readonly WorkBridgeNodeDto[]
  readonly recentAutonomousFeed: readonly WorkBridgeFeedItemDto[]
  readonly sessionBindings: Readonly<Record<string, WorkId>>
  readonly coordinatorSessions: Readonly<Record<string, string>>
  /** @deprecated Capability packs have been retired; always returned as an empty array by current hosts. */
  readonly installedPacks: readonly CapabilityPackDto[]
}

// 20. POST /api/metis/work/bind
export interface WorkSessionBindRequest {
  readonly action: 'bind' | 'unbind'
  readonly sessionId: string
  readonly workId?: WorkId
  readonly mode?: 'direct' | 'ask_only' | 'review_sync'
  readonly actor?: string
}

export interface WorkSessionBindResponse {
  readonly ok: true
  readonly action: 'bind' | 'unbind'
  readonly sessionId: string
  readonly workId: WorkId | null
  readonly bound: boolean
  readonly sessionBindings: Readonly<Record<string, WorkId>>
}

// 21. GET / POST /api/metis/work/coordinator
export interface WorkCoordinatorQuery {
  readonly scopeKey?: string
}

export interface WorkCoordinatorRequest {
  readonly scopeKey: string
  readonly sessionId: string
  readonly rotate?: boolean
  readonly actor?: string
}

export interface WorkCoordinatorResponse {
  readonly ok: true
  readonly scopeKey?: string
  readonly sessionId?: string | null
  readonly previousSessionId?: string | null
  readonly rotated?: boolean
  readonly coordinatorSessions: Readonly<Record<string, string>>
}

// 22. GET / POST /api/metis/work/packs
/** @deprecated Capability packs have been retired; POST /api/metis/work/packs returns 410 Gone. */
export interface WorkPacksMutateRequest {
  readonly action: 'install' | 'uninstall'
  readonly packId: CapabilityPackId
}

/** @deprecated Capability packs have been retired; GET /api/metis/work/packs returns empty `installedPacks: []`. */
export interface WorkPacksResponse {
  readonly ok: true
  readonly action?: 'install' | 'uninstall'
  readonly packId?: CapabilityPackId
  readonly installedPacks: readonly CapabilityPackDto[]
}

// Safe In-Place Workspace File Write (PUT /api/metis/workspace-file)
export interface WorkspaceFileWriteRequest {
  readonly cwd: string
  readonly path: string
  readonly content: string
  readonly expectedMtimeMs?: number
  readonly expectedSha256?: string
}

export interface WorkspaceFileWriteResponse {
  readonly ok: true
  readonly path: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly sha256: string
}

export interface WorkspaceFileConflictResponse {
  readonly ok: false
  readonly code: 'FILE_CONFLICT'
  readonly currentMtimeMs: number
  readonly currentSha256: string
  readonly error: string
}

// ---------------------------------------------------------------------------
// Work OS v2 Control Plane: Stream, Side-Dispatch, Triage & Sidecar Ask DTOs
// ---------------------------------------------------------------------------

// 23. GET /api/metis/work/stream
export const WORK_STREAM_EVENT_KINDS = [
  'work_upserted',
  'work_triage_suggested',
  'decision_queue_updated',
  'run_updated',
  'edge_updated',
  'binding_updated',
  'pack_updated',
  'resync_required',
] as const

export type WorkStreamEventKind = (typeof WORK_STREAM_EVENT_KINDS)[number]

export function parseWorkStreamEventKind(value: unknown): WorkStreamEventKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_STREAM_EVENT_KINDS.find((kind) => kind === normalized)
}

export interface WorkStreamQuery {
  readonly afterSeq?: number
  readonly waitMs?: number
  readonly limit?: number
  readonly projectKey?: string
}

export interface WorkStreamEventDto {
  readonly streamSeq: number
  readonly kind: WorkStreamEventKind
  readonly ts: string
  readonly workId?: WorkId | null
  readonly runId?: WorkRunId | null
  readonly sessionId?: string | null
  readonly projectKey?: string | null
  readonly work?: WorkRecordDto
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface WorkStreamResponse {
  readonly ok: true
  readonly events: readonly WorkStreamEventDto[]
  readonly latestStreamSeq: number
  readonly resyncRequired?: boolean
}

// 24. POST /api/metis/work/dispatch
export const WORK_DISPATCH_ROLE_IDS = ['orchestrator', 'planner', 'explorer'] as const

export type WorkDispatchRoleId = (typeof WORK_DISPATCH_ROLE_IDS)[number]

export function parseWorkDispatchRoleId(value: unknown): WorkDispatchRoleId | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_DISPATCH_ROLE_IDS.find((roleId) => roleId === normalized)
}

export interface WorkDispatchRequest {
  readonly title: string
  readonly prompt?: string
  /** Optional image attachments forwarded to the initial session prompt. */
  readonly attachments?: readonly MetisPromptImageAttachment[]
  readonly summary?: string
  readonly livingSpec?: string
  readonly workId?: WorkId
  readonly projectKey?: string | null
  /** Optional when dispatching/handing off an existing mounted `workId`. */
  readonly cwd?: string
  readonly roleId?: WorkDispatchRoleId
  readonly isolation?: WorkDispatchIsolationMode
  readonly planFirst?: boolean
  readonly createWorktree?: boolean
  readonly worktreeBranch?: string
  readonly baseBranch?: string
  readonly handoffFromSessionId?: string
  readonly handoffSummary?: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly acceptance?: readonly string[]
  readonly clientRequestId?: string
  readonly actor?: string
}

export interface WorkDispatchResponse {
  readonly ok: true
  readonly work: WorkRecordDto
  readonly run: WorkRunDto
  readonly sessionId: string
  readonly cwd: string
  readonly card?: WorkGlassBoxCardDto
  readonly mount?: WorkMountDto | null
  readonly lease?: WorkExecutionLeaseDto | null
  readonly worktreeCreated?: boolean
  readonly clientRequestId?: string
}

// 24b. GET / POST /api/metis/work/autopilot
export interface WorkAutopilotUpdateRequest {
  readonly paused: boolean
  readonly reason?: string
  readonly actor?: string
}

export interface WorkAutopilotResponse {
  readonly ok: true
  readonly autopilot: WorkAutopilotStatusDto
}

// 25. POST /api/metis/work/triage
export const WORK_INTAKE_TRIAGE_STATES = [
  'pending',
  'triaged',
  'suggested_merge',
  'suggested_conflict',
  'dismissed',
  'applied',
] as const

export type WorkIntakeTriageState = (typeof WORK_INTAKE_TRIAGE_STATES)[number]

export function parseWorkIntakeTriageState(value: unknown): WorkIntakeTriageState | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_INTAKE_TRIAGE_STATES.find((state) => state === normalized)
}

export interface WorkIntakeTriageMetadataDto {
  readonly state: WorkIntakeTriageState
  readonly decision?: 'distinct' | 'duplicate' | 'contradicts'
  readonly candidateWorkId?: WorkId
  readonly candidateTitle?: string
  readonly suggestedProjectKey?: string | null
  readonly confidence?: number
  readonly summary?: string
  readonly proposedOptions?: readonly string[]
  readonly updatedAt: string
}

export const WORK_TRIAGE_ACTIONS = [
  'accept_merge',
  'accept_conflict',
  'dismiss',
  'assign_project',
  'promote_ready',
  'reclassify',
] as const

export type WorkTriageAction = (typeof WORK_TRIAGE_ACTIONS)[number]

export function parseWorkTriageAction(value: unknown): WorkTriageAction | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_TRIAGE_ACTIONS.find((action) => action === normalized)
}

export interface WorkTriageRequest {
  readonly workId?: WorkId
  readonly id?: WorkId
  readonly action: WorkTriageAction
  readonly targetWorkId?: WorkId
  readonly projectKey?: string | null
  readonly note?: string
  readonly expectedRevision?: number
  readonly actor?: string
}

export interface WorkTriageResponse {
  readonly ok: true
  readonly action: WorkTriageAction
  readonly work: WorkRecordDto
  readonly targetWork?: WorkRecordDto
  readonly edge?: WorkEdgeDto
  readonly card?: WorkGlassBoxCardDto
  readonly triage?: WorkIntakeTriageMetadataDto | null
}

// 26–31. Sidecar Ask (/api/metis/work/sidecar/{threads,thread,ask,cancel,events,promote})
export const SIDECAR_MESSAGE_ROLES = ['user', 'assistant'] as const

export type SidecarMessageRole = (typeof SIDECAR_MESSAGE_ROLES)[number]

export function parseSidecarMessageRole(value: unknown): SidecarMessageRole | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return SIDECAR_MESSAGE_ROLES.find((role) => role === normalized)
}

export const SIDECAR_EVENT_KINDS = ['delta', 'completed', 'cancelled', 'error'] as const

export type SidecarEventKind = (typeof SIDECAR_EVENT_KINDS)[number]

export function parseSidecarEventKind(value: unknown): SidecarEventKind | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return SIDECAR_EVENT_KINDS.find((kind) => kind === normalized)
}

export interface SidecarViewportHintDto {
  readonly hostId?: string
  readonly workspace?: string
  readonly cwd?: string
  readonly branch?: string
  readonly sessionId?: string
  readonly sessionTitle?: string
  readonly workId?: WorkId
  readonly workTitle?: string
  readonly activeFile?: string
  readonly selectionLabel?: string
  /** Optional bounded passive excerpt (sanitized and capped at 4,096 B server-side). */
  readonly snippet?: string
}

export interface SidecarThreadDto {
  readonly id: string
  readonly title: string
  readonly modelLabel: string | null
  readonly viewport: SidecarViewportHintDto | null
  readonly promotedWorkId: WorkId | null
  readonly messageCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface SidecarMessageDto {
  readonly seq: number
  readonly id: string
  readonly threadId: string
  readonly role: SidecarMessageRole
  readonly contentMd: string
  readonly meta: Readonly<Record<string, unknown>>
  readonly createdAt: string
}

// 26. GET /api/metis/work/sidecar/threads
export interface SidecarThreadsQuery {
  readonly limit?: number
  readonly includePromoted?: boolean
}

export interface SidecarThreadsResponse {
  readonly ok: true
  readonly threads: readonly SidecarThreadDto[]
  readonly total: number
}

// 27. GET|DELETE /api/metis/work/sidecar/thread
export interface SidecarThreadQuery {
  readonly id?: string
  readonly threadId?: string
  readonly limit?: number
}

export interface SidecarThreadDetailResponse {
  readonly ok: true
  readonly thread: SidecarThreadDto
  readonly messages: readonly SidecarMessageDto[]
  readonly activeTurnId?: string | null
}

export interface SidecarThreadDeleteRequest {
  readonly id?: string
  readonly threadId?: string
}

export interface SidecarThreadDeleteResponse {
  readonly ok: true
  readonly threadId: string
  readonly deleted: boolean
}

// 28. POST /api/metis/work/sidecar/ask (202 Accepted)
export interface SidecarAskRequest {
  readonly threadId?: string
  readonly question: string
  /** Optional image attachments interpreted alongside the current question. */
  readonly attachments?: readonly MetisPromptImageAttachment[]
  readonly title?: string
  readonly viewportHint?: SidecarViewportHintDto | null
  readonly includeViewport?: boolean
  readonly clientRequestId?: string
}

export interface SidecarAskResponse {
  readonly ok: true
  readonly thread: SidecarThreadDto
  readonly userMessage: SidecarMessageDto
  readonly turnId: string
  readonly assistantMessageId: string
  readonly accepted?: true
}

// 29. POST /api/metis/work/sidecar/cancel
export interface SidecarCancelRequest {
  readonly threadId: string
  readonly turnId?: string
}

export interface SidecarCancelResponse {
  readonly ok: true
  readonly threadId: string
  readonly turnId?: string
  readonly cancelled: boolean
}

// 30. GET /api/metis/work/sidecar/events
export interface SidecarEventsQuery {
  readonly threadId?: string
  readonly turnId?: string
  readonly afterSeq?: number
  readonly waitMs?: number
}

export interface SidecarEventDto {
  readonly seq: number
  readonly kind: SidecarEventKind
  readonly threadId: string
  readonly turnId: string
  readonly messageId?: string
  readonly delta?: string
  readonly contentMd?: string
  readonly message?: SidecarMessageDto
  readonly modelLabel?: string
  readonly error?: string
  readonly errorCode?: string
  readonly ts: string
}

export interface SidecarEventsResponse {
  readonly ok: true
  readonly events: readonly SidecarEventDto[]
  readonly latestSeq: number
  readonly activeTurnId?: string | null
}

// 31. POST /api/metis/work/sidecar/promote
export interface SidecarPromoteRequest {
  readonly threadId: string
  readonly title?: string
  readonly summary?: string
  readonly projectKey?: string | null
  readonly livingSpec?: string
  readonly acceptance?: readonly string[]
  readonly actor?: string
}

export interface SidecarPromoteResponse {
  readonly ok: true
  readonly thread: SidecarThreadDto
  readonly work: WorkRecordDto
  readonly artifact: WorkArtifactDto
  readonly card?: WorkGlassBoxCardDto
}
