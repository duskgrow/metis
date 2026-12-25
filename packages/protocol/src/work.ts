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

import type {
  HostPromptDeliveryMode,
  HostQuestionItem,
  HostQueuedMessageItem,
  MetisPromptAttachment,
  MetisPromptContentPart,
  MetisPromptResourceLink,
} from './runtime.js'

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
} as const

export const METIS_WORKSPACE_FILE_ROUTE = '/api/metis/workspace-file' as const

/** Canonical static exact-path HTTP routes for Metis Chief (unified continuous companion). */
export const METIS_CHIEF_ROUTES = {
  state: '/api/metis/chief/state',
  timeline: '/api/metis/chief/timeline',
  send: '/api/metis/chief/send',
  config: '/api/metis/chief/config',
  cancel: '/api/metis/chief/cancel',
  events: '/api/metis/chief/events',
  memory: '/api/metis/chief/memory',
  rollover: '/api/metis/chief/rollover',
} as const

export type MetisChiefRouteKey = keyof typeof METIS_CHIEF_ROUTES
export type MetisChiefRoutePath = (typeof METIS_CHIEF_ROUTES)[MetisChiefRouteKey]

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
] as const

export type WorkArtifactKind = (typeof WORK_ARTIFACT_KINDS)[number]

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
  readonly createdAt: string
}

export interface WorkArtifactCasContentDto {
  readonly content: string
  readonly truncated: boolean
  readonly totalBytes: number
  readonly contentHash: string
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
  }
  readonly l3: {
    readonly artifactRefs: ReadonlyArray<{
      readonly artifactId: WorkArtifactId
      readonly kind: WorkArtifactKind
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
  readonly priorityScore?: number
  readonly ttlAt?: string | null
  readonly parentId?: WorkId
  readonly runId?: WorkRunId
  readonly crossesBoundary?: boolean
  readonly estimatedRuns?: number
  readonly actor?: string
  readonly override?: WorkGuardOverrideDto
  readonly skipDedup?: boolean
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
}

// 4. GET /api/metis/work/item
export interface WorkItemQuery {
  readonly id?: WorkId
  readonly workId?: WorkId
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
  readonly priorityScore?: number
  readonly ttlAt?: string | null
  readonly expectedRevision?: number
  readonly lockSpec?: boolean
  readonly workspaces?: readonly string[]
  readonly actor?: string
  readonly override?: WorkGuardOverrideDto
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
}

export interface WorkActionResponse {
  readonly ok: true
  readonly action: WorkActionType
  readonly work: WorkRecordDto
  readonly card: WorkGlassBoxCardDto
  readonly unlockedWorks: readonly WorkRecordDto[]
  readonly eventSeq: number
  readonly artifact?: WorkArtifactDto
  readonly supersedeResult?: WorkSupersedeResultDto
  readonly compostResult?: WorkCompostResultDto
  readonly inheritResult?: WorkInheritResultDto
  readonly peerWork?: WorkRecordDto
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

export const WORK_CAPABILITY_PACK_IDS = [
  'code_workspace',
  'spaced_review',
  'recurring_habits',
] as const

export type CapabilityPackId = (typeof WORK_CAPABILITY_PACK_IDS)[number]

export function parseCapabilityPackId(value: unknown): CapabilityPackId | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return WORK_CAPABILITY_PACK_IDS.find((id) => id === normalized)
}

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
export interface WorkPacksMutateRequest {
  readonly action: 'install' | 'uninstall'
  readonly packId: CapabilityPackId
}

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
// Metis Chief (Unified Continuous Companion) DTOs
// ---------------------------------------------------------------------------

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

export interface ChiefViewportHint {
  readonly hostId?: string
  readonly workspace?: string
  readonly path?: string
  readonly branch?: string
  readonly sessionId?: string
  readonly sessionTitle?: string
  readonly workId?: string
  readonly workTitle?: string
  readonly activeFile?: string
}

export interface ChiefThreadDto {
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

export interface ChiefMessageDto {
  readonly seq: number
  readonly id: string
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

export interface ChiefRolloverDto {
  readonly id: string
  readonly threadId: string
  readonly fromSessionId: string | null
  readonly toSessionId: string
  readonly fromEngine: string | null
  readonly toEngine: string | null
  readonly fromModel: string | null
  readonly toModel: string | null
  readonly reason: ChiefRolloverReason
  readonly watermarkAtRollover: number
  readonly summaryArtifactId: string | null
  readonly memorySnapshot: ChiefMemorySnapshot
  readonly tailMessageSeq: number
  readonly createdAt: string
}

export interface ChiefDelegationSummaryDto {
  readonly childSessionId: string
  readonly roleId: string
  readonly roleName?: string
  readonly title?: string
  readonly workspace?: string
  readonly cwd?: string
  readonly workId?: string
  readonly status: string
  readonly startedAtMs?: number
  readonly lastActivityMs?: number
  readonly summary?: string
}

export interface ChiefLiveTurnDto {
  readonly turnId: string
  readonly status: 'running' | 'rolling_over' | 'awaiting_approval'
  readonly contentMd: string
  readonly thinking?: string
  readonly blocks: readonly unknown[]
  readonly startedAt: string
  readonly updatedAt: string
}

export interface ChiefStateResponse {
  readonly ok: true
  readonly supported: true
  readonly thread: ChiefThreadDto
  readonly status: 'idle' | 'running' | 'rolling_over' | 'error'
  readonly activeDelegations: readonly ChiefDelegationSummaryDto[]
  readonly pendingAttentionCount: number
  readonly latestSeq: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly recentRollovers?: readonly ChiefRolloverDto[]
}

export interface ChiefTimelineQuery {
  readonly beforeSeq?: number
  readonly afterSeq?: number
  readonly limit?: number
}

export interface ChiefTimelineResponse {
  readonly ok: true
  readonly threadId: string
  readonly messages: readonly ChiefMessageDto[]
  readonly hasMoreBefore: boolean
  readonly latestSeq: number
  readonly liveTurn?: ChiefLiveTurnDto | null
  readonly status: 'idle' | 'running' | 'rolling_over' | 'error'
}

export interface ChiefSendRequest {
  readonly text: string
  readonly contentParts?: readonly MetisPromptContentPart[]
  readonly attachments?: readonly MetisPromptAttachment[]
  readonly resourceLinks?: readonly MetisPromptResourceLink[]
  readonly mode?: HostPromptDeliveryMode
  readonly viewportHint?: ChiefViewportHint | null
  readonly idempotencyKey?: string
}

export interface ChiefSendResponse {
  readonly ok: true
  readonly message: ChiefMessageDto
  readonly turnId: string
  readonly rolledOver?: boolean
  readonly queued?: boolean
  readonly queueItemId?: string
}

export interface ChiefConfigRequest {
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
}

export interface ChiefConfigResponse {
  readonly ok: true
  readonly thread: ChiefThreadDto
  readonly rolledOver: boolean
  readonly pendingRollover: boolean
}

export interface ChiefCancelRequest {
  readonly childSessionId?: string
}

export interface ChiefCancelResponse {
  readonly ok: true
  readonly cancelled: boolean
  readonly target: 'chief' | 'child'
  readonly sessionId?: string
}

export interface ChiefEventsQuery {
  readonly afterSeq?: number
  readonly waitMs?: number
}

export type ChiefEventKind =
  | 'message_appended'
  | 'message_updated'
  | 'live_turn_delta'
  | 'live_turn_cleared'
  | 'state_changed'
  | 'rollover_started'
  | 'rollover_completed'
  | 'delegation_updated'

export interface ChiefEventDto {
  readonly eventSeq: number
  readonly kind: ChiefEventKind
  readonly timestamp: string
  readonly message?: ChiefMessageDto
  readonly liveTurn?: ChiefLiveTurnDto | null
  readonly thread?: ChiefThreadDto
  readonly rollover?: ChiefRolloverDto
  readonly status?: 'idle' | 'running' | 'rolling_over' | 'error'
  readonly pendingAttentionCount?: number
  readonly activeDelegations?: readonly ChiefDelegationSummaryDto[]
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
}

export interface ChiefEventsResponse {
  readonly ok: true
  readonly events: readonly ChiefEventDto[]
  readonly latestEventSeq: number
  readonly latestMessageSeq: number
  readonly status: 'idle' | 'running' | 'rolling_over' | 'error'
}

export interface ChiefMemoryGetResponse {
  readonly ok: true
  readonly memorySnapshot: ChiefMemorySnapshot
  readonly memoryUpdatedAt: string | null
  readonly memoryCoveredSeq: number
}

export interface ChiefMemoryUpdateRequest {
  readonly action: 'replace' | 'add_preference' | 'remove_preference' | 'remove_decision' | 'remove_thread' | 'clear_digest'
  readonly snapshot?: ChiefMemorySnapshot
  readonly preference?: string
  readonly index?: number
}

export interface ChiefMemoryUpdateResponse {
  readonly ok: true
  readonly memorySnapshot: ChiefMemorySnapshot
  readonly memoryUpdatedAt: string
}

export interface ChiefRolloverRequest {
  readonly reason?: ChiefRolloverReason
}

export interface ChiefRolloverResponse {
  readonly ok: true
  readonly rollover: ChiefRolloverDto
  readonly thread: ChiefThreadDto
}
