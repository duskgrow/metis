import type {
  Artifact,
  ArtifactFreshness,
  ArtifactId,
  ArtifactKind,
  AttentionLevel,
  CardActionId,
  ExecutionLease,
  GlassBoxCard,
  ModelTier,
  MountId,
  RunId,
  RunKind,
  WorkId,
  WorkspaceCapabilities,
  WorkspaceDriverKind,
  WorkspaceLeaseAccess,
} from '../types.ts'

// ============================================================================
// Port 1: ExecutorPort (DSH / ACP / Claude / Codex / Shell / Human)
// ============================================================================

export type ExecutorRole = 'router' | 'worker' | 'qa' | 'auditor' | 'classifier'
export type McpVerb = 'work_query' | 'work_mutate' | 'work_recall' | 'work_signal'

export const ALL_MCP_VERBS: readonly McpVerb[] = [
  'work_query',
  'work_mutate',
  'work_recall',
  'work_signal',
]

export const READ_ONLY_MCP_VERBS: readonly McpVerb[] = [
  'work_query',
  'work_recall',
  'work_signal',
]

export interface CompiledBootContext {
  readonly role: ExecutorRole
  readonly runKind: RunKind
  readonly maxBytes: number
  readonly byteLength: number
  readonly rotateAtWatermark: number
  readonly allowWorkspaceWrite: boolean
  readonly allowedMcpVerbs: readonly McpVerb[]
  readonly systemBrief: string
  readonly workId: WorkId | null
  readonly rotatedFromRunId: RunId | null
  readonly failedAttempts: readonly string[]
  readonly recallPointers: readonly string[]
  readonly artifactPointers: ReadonlyArray<{
    readonly id: ArtifactId
    readonly kind: ArtifactKind
    readonly l1: string
    readonly freshness: ArtifactFreshness
  }>
}

export type ExecutorEvent =
  | { readonly type: 'started'; readonly runId: RunId; readonly ts: string }
  | { readonly type: 'input_ack'; readonly runId: RunId; readonly seq: number; readonly ts: string }
  | {
      readonly type: 'watermark'
      readonly runId: RunId
      readonly ratio: number
      readonly tokensUsed?: number
      readonly tokensLimit?: number
      readonly ts: string
    }
  | {
      readonly type: 'output'
      readonly runId: RunId
      readonly text: string
      readonly structured?: Readonly<Record<string, unknown>>
      readonly ts: string
    }
  | {
      readonly type: 'tool_call'
      readonly runId: RunId
      readonly name: string
      readonly ok: boolean
      readonly durationMs: number
      readonly ts: string
    }
  | {
      readonly type: 'handoff_requested'
      readonly runId: RunId
      readonly reason: 'watermark' | 'out_of_scope' | 'blocked'
      readonly draftSummary: string
      readonly ts: string
    }
  | { readonly type: 'completed'; readonly runId: RunId; readonly summary: string; readonly ts: string }
  | {
      readonly type: 'failed'
      readonly runId: RunId
      readonly errorCode: string
      readonly message: string
      readonly retryable: boolean
      readonly ts: string
    }

export type ExecutorEventSink = (event: ExecutorEvent) => void | Promise<void>

export interface ExecutorStartRequest {
  readonly runId: RunId
  readonly workId: WorkId | null
  readonly role: ExecutorRole
  readonly modelTier: ModelTier
  readonly bootContext: CompiledBootContext
  readonly allowedMcpVerbs: readonly McpVerb[]
  readonly allowWorkspaceWrite: boolean
  readonly workspacePath: string | null
  readonly mcpStdioArgs?: readonly string[]
  readonly initialInput?: string
  readonly maxContextWatermark: number
  readonly onEvent: ExecutorEventSink
}

export interface ExecutorRunHandle {
  readonly runId: RunId
  readonly executorId: string
  readonly nativeHandle: string
}

export interface ExecutorMessage {
  readonly seq: number
  readonly from: 'human' | 'kernel' | 'channel'
  readonly text: string
  readonly priority?: 'normal' | 'interrupt'
  readonly attachmentIds?: readonly ArtifactId[]
}

export interface ExecutorPort {
  readonly id: string
  readonly capabilities: {
    readonly isHuman: boolean
    readonly supportsStreaming: boolean
    readonly supportsMcp: boolean
    readonly supportedTiers: readonly ModelTier[]
  }
  start(req: ExecutorStartRequest): Promise<ExecutorRunHandle>
  deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void>
  stop(handle: ExecutorRunHandle, reason: 'completed' | 'rotate' | 'park' | 'abort'): Promise<void>
}

// ============================================================================
// Port 2: WorkspacePort (Null / Folder / Git / pluggable VCS such as SvnRbt)
// ============================================================================

export interface WorkspaceAcquireOpts {
  readonly mountId: MountId
  readonly rootPath: string
  readonly workId: WorkId
  readonly isolated?: boolean
  readonly config?: Readonly<Record<string, unknown>>
}

export interface WorkspaceHandle {
  readonly mountId: MountId
  readonly driver: WorkspaceDriverKind
  readonly rootPath: string
  readonly workPath: string
  readonly baseSnapId: string
  readonly isolated: boolean
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface WorkspaceSnapshot {
  readonly snapId: string
  readonly mountId: MountId
  readonly label: string
  readonly engine: 'null' | 'folder_stat' | 'git_meta' | 'git_worktree' | 'shadow_git' | 'node_cas'
  readonly treeHash: string
  readonly parentSnapId: string | null
  readonly fileCount: number
  readonly createdAt: string
}

export interface DiffFileStat {
  readonly path: string
  readonly status: 'A' | 'M' | 'D' | 'R'
  readonly insertions: number
  readonly deletions: number
  readonly binary: boolean
}

export interface WorkspaceDiff {
  readonly fromSnapId: string
  readonly toSnapId: string
  readonly stats: {
    readonly filesChanged: number
    readonly insertions: number
    readonly deletions: number
  }
  readonly files: readonly DiffFileStat[]
  readonly unifiedDiff: string
}

export interface ReviewRef {
  readonly provider: 'github' | 'reviewboard' | 'local'
  readonly id: string
  readonly url: string
  readonly revision: string
}

export interface ReviewPublishOpts {
  readonly workId: WorkId
  readonly title: string
  readonly summary: string
  readonly fromSnapId?: string
  readonly toSnapId: string
  readonly existingReviewRef?: ReviewRef
  readonly draft?: boolean
  readonly reviewers?: readonly string[]
}

export interface ReviewComment {
  readonly externalId: string
  readonly author: string
  readonly path?: string
  readonly line?: number
  readonly body: string
  readonly createdAt: string
  readonly resolved: boolean
}

export interface ReviewSyncResult {
  readonly reviewRef: ReviewRef
  readonly state: 'open' | 'approved' | 'changes_requested' | 'submitted' | 'discarded'
  readonly comments: readonly ReviewComment[]
}

export interface WorkspaceAcquireLeaseOpts {
  readonly mountId: MountId
  readonly rootPath: string
  readonly workId: WorkId
  readonly runId?: RunId | null
  readonly access?: WorkspaceLeaseAccess
  readonly isolation?: 'auto' | 'isolated' | 'in_place'
  readonly baseRef?: string
  readonly refName?: string
  readonly checkoutPath?: string
  readonly config?: Readonly<Record<string, unknown>>
}

export interface WorkspaceReleaseLeaseOpts {
  readonly force?: boolean
  readonly removeCheckout?: boolean
  readonly removeRef?: boolean
}

export interface WorkspaceCheckpointOpts {
  readonly message: string
  readonly paths?: readonly string[]
  readonly allowEmpty?: boolean
}

export interface WorkspaceCheckpointResult {
  readonly committed: boolean
  readonly commitSha: string | null
  readonly filesCommitted: readonly string[]
  readonly reason?: 'nothing_to_commit' | 'unsupported'
}

export interface WorkspacePrepareIntegrationOpts {
  readonly baseRef: string
  readonly targetRef: string
  readonly commitMessage: string
}

export type IntegrationPrepareResult =
  | {
      readonly ok: true
      readonly empty: boolean
      readonly commitSha: string
      readonly changedPaths: readonly string[]
      readonly rebased: boolean
    }
  | {
      readonly ok: false
      readonly conflicts: readonly string[]
      readonly stderr?: string
    }

export interface WorkspaceLandIntegrationOpts {
  readonly mainRepoRoot: string
  readonly targetRef: string
  readonly sourceCommitSha: string
  readonly changedPaths: readonly string[]
}

export type IntegrationLandResult =
  | {
      readonly landed: true
      readonly mergeCommitSha: string
      readonly targetRef: string
      readonly method: 'ff_merge' | 'update_ref' | 'passthrough'
    }
  | {
      readonly landed: false
      readonly reason: 'main_dirty_overlap' | 'not_fast_forward' | 'unsupported'
      readonly targetRef: string
      readonly overlappingPaths?: readonly string[]
      readonly stderr?: string
    }

export interface WorkspacePort {
  readonly driver: WorkspaceDriverKind
  getCapabilities?(rootPath: string): Promise<WorkspaceCapabilities> | WorkspaceCapabilities
  acquire(opts: WorkspaceAcquireOpts): Promise<WorkspaceHandle>
  acquireLease?(opts: WorkspaceAcquireLeaseOpts): Promise<ExecutionLease>
  releaseLease?(lease: ExecutionLease, opts?: WorkspaceReleaseLeaseOpts): Promise<void>
  checkpointLease?(
    lease: ExecutionLease,
    opts: WorkspaceCheckpointOpts,
  ): Promise<WorkspaceCheckpointResult>
  prepareIntegration?(
    lease: ExecutionLease,
    opts: WorkspacePrepareIntegrationOpts,
  ): Promise<IntegrationPrepareResult>
  landIntegration?(
    lease: ExecutionLease,
    opts: WorkspaceLandIntegrationOpts,
  ): Promise<IntegrationLandResult>
  snapshot(handle: WorkspaceHandle, label: string): Promise<WorkspaceSnapshot>
  diff(handle: WorkspaceHandle, fromSnap: string, toSnap: string): Promise<WorkspaceDiff>
  publishReview(handle: WorkspaceHandle, opts: ReviewPublishOpts): Promise<ReviewRef>
  syncReview(handle: WorkspaceHandle, reviewRef: ReviewRef): Promise<ReviewSyncResult>
  apply(handle: WorkspaceHandle, snap: string): Promise<{ readonly appliedFiles: readonly string[] }>
  rollback(
    handle: WorkspaceHandle,
    snap: string,
  ): Promise<{ readonly restoredFiles: readonly string[]; readonly removedFiles: readonly string[] }>
}

// ============================================================================
// Port 3: ChannelPort + optional MemoryPort
// ============================================================================

export interface InboundSignal {
  readonly channelId: string
  readonly threadKey?: string
  readonly actor: string
  readonly text: string
  readonly projectKeyHint?: string
  readonly workspacePathHint?: string
  readonly externalId?: string
  readonly receivedAt: string
  readonly attachments?: ReadonlyArray<{
    readonly title: string
    readonly mime: string
    readonly content: string
  }>
}

export interface IngestResult {
  readonly route: 'subscription_direct' | 'qa_clean_run' | 'router_triage'
  readonly workId?: WorkId
  readonly runId?: RunId
  readonly eventSeq: number
}

export interface CardActionInput {
  readonly cardId: string
  readonly workId: WorkId
  readonly actionId: CardActionId
  readonly actor: string
  readonly note?: string
  readonly confirmedChecklist?: readonly string[]
  readonly ts: string
}

export interface ChannelNotification {
  readonly level: AttentionLevel
  readonly title: string
  readonly summary: string
  readonly workId?: WorkId
  readonly cardId?: string
  readonly silent: boolean
}

export interface ChannelPort {
  readonly id: string
  readonly kind: 'desktop' | 'tui' | 'mobile' | 'im' | 'webhook' | 'rbt' | 'cli'
  ingest(sink: (signal: InboundSignal) => Promise<IngestResult>): Promise<() => void>
  presentCard(
    card: GlassBoxCard,
    onAction: (input: CardActionInput) => Promise<void>,
  ): Promise<{ readonly messageRef: string }>
  notify(notice: ChannelNotification): Promise<void>
}

export interface MemoryScope {
  readonly workId?: WorkId
  readonly projectKey?: string | null
  readonly kinds?: readonly ArtifactKind[]
  readonly includeWorks?: boolean
  readonly onlyFresh?: boolean
  readonly limit?: number
}

export interface MemoryHit {
  readonly source: 'work' | 'artifact' | 'external'
  readonly id: string
  readonly workId: WorkId
  readonly title: string
  readonly snippet: string
  readonly score: number
  readonly freshness: ArtifactFreshness
  readonly provenanceRef: string
}

export interface MemoryPort {
  readonly id: string
  recall(query: string, scope?: MemoryScope): Promise<readonly MemoryHit[]>
  emitLesson(artifact: Artifact): Promise<void>
}
