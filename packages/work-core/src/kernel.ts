import {
  type AttentionPolicy,
  buildCardForWork,
  buildDigestSummary,
  DEFAULT_ATTENTION_POLICY,
  isReviewBackpressured,
} from './attention/cards.ts'
import { LedgerMemoryDriver } from './drivers/memory.ts'
import { createBuiltinWorkspaceDrivers } from './drivers/workspace.ts'
import {
  DEFAULT_FORK_GUARD_POLICY,
  enforceForkGuards,
  type ForkGuardPolicy,
} from './guards/fork-bomb.ts'
import {
  type AnchorReconciliationReport,
  checkPreflightFreshness,
  compostWork,
  type CompostWorkResult,
  extractHeritage,
  inheritHeritage,
  type InheritHeritageResult,
  type PreflightFreshnessReport,
  reconcileAnchors,
  runTtlCompost,
  supersedeWork,
  type SupersedeWorkResult,
} from './guards/hygiene.ts'
import {
  type IntakeCandidateInput,
  IntakeFunnel,
  type IntakeOutcome,
} from './guards/intake.ts'
import {
  type AppendEventInput,
  type CreateArtifactRecordInput,
  type CreateRunRecordInput,
  type ListWorksFilter,
  type ScoredWorkHit,
  type SearchWorksOptions,
  type UpdateRunRecordInput,
  type UpdateWorkRecordInput,
  type UpsertSubscriptionInput,
  WorkRepo,
} from './ledger/repo.ts'
import {
  buildEvolutionLensView,
  type EvolutionLensView,
  proposeMetaWorks,
  type ProposeMetaWorksOptions,
  type ProposeMetaWorksResult,
  type SynthesizeFrictionOptions,
} from './lenses/evolution.ts'
import { buildLearningLensView, type LearningLensView } from './lenses/learning.ts'
import {
  buildLifeLensView,
  type LifeLensView,
  recordLifeCheckIn,
  type RecordLifeCheckInOptions,
  type RecordLifeCheckInResult,
} from './lenses/life.ts'
import { type CasReadResult, WorkStore } from './ledger/store.ts'
import type {
  CompiledBootContext,
  MemoryHit,
  MemoryPort,
  MemoryScope,
  WorkspaceHandle,
  WorkspacePort,
} from './ports/index.ts'
import {
  compileBootContext,
  type CompileBootContextRequest,
  type PendingRunInputRecord,
  readPendingRunInputsFromRepo,
  rotateRunIfNeeded,
  type RotateRunOptions,
  type RotateRunResult,
} from './scheduler/context.ts'
import {
  type CadenceEvaluationResult,
  computeParentProgress,
  type DecayingReviewRating,
  evaluateCadences,
  getReadyFrontier,
  type ReadyFrontierOptions,
  recordDecayingReview,
  sanitizeStabilityDays,
  sanitizeTargetRetrievability,
  unlockDownstreamWorks,
} from './scheduler/frontier.ts'
import {
  type AnchorVerifier,
  type Artifact,
  type ArtifactId,
  type Clock,
  createDefaultIdGen,
  createNodeProcessRunner,
  createSystemClock,
  type DigestSummary,
  type EdgeKind,
  type GlassBoxCard,
  type GlassBoxCardKind,
  type GuardOverride,
  type HeritageBundle,
  type HttpClient,
  type IdGen,
  type IntakeClassifier,
  isActiveWorkStatus,
  isTerminalWorkStatus,
  type MountId,
  type OutboxItem,
  type OutboxStatus,
  type ParentProgressRollup,
  type ProcessRunner,
  type ReadyFrontierEntry,
  type ReviewBackpressureStatus,
  type RiskLevel,
  type Run,
  type RunId,
  type RunKind,
  type RunStatus,
  type Subscription,
  type Work,
  type WorkEdge,
  type WorkEvent,
  type WorkId,
  WorkKernelError,
  type WorkspaceDriverKind,
  type WorkspaceMount,
  type WorkStatus,
} from './types.ts'

export interface KernelRuntimeDeps {
  readonly dataDir: string
  readonly dbPath?: string
  readonly clock?: Clock
  readonly idGen?: IdGen
  readonly runner?: ProcessRunner
  readonly http?: HttpClient
  readonly classifier?: IntakeClassifier
  readonly anchorVerifier?: AnchorVerifier
  readonly forkPolicy?: ForkGuardPolicy
  readonly attentionPolicy?: AttentionPolicy
  readonly workspaceDrivers?:
    | ReadonlyMap<WorkspaceDriverKind, WorkspacePort>
    | Readonly<Partial<Record<WorkspaceDriverKind, WorkspacePort>>>
  readonly memoryPort?: MemoryPort
}

export interface TransitionWorkResult {
  readonly work: Work
  readonly unlockedWorks: readonly Work[]
}

export interface MountWorkspaceResult {
  readonly work: Work
  readonly mount: WorkspaceMount
  readonly handle: WorkspaceHandle
}

export interface UnmountWorkspaceResult {
  readonly work: Work
  readonly previousMountId: MountId | null
}

export interface HygienePassReport {
  readonly anchors: AnchorReconciliationReport
  readonly composted: readonly CompostWorkResult[]
  readonly cadences: CadenceEvaluationResult
}

export class WorkKernel {
  readonly store: WorkStore
  readonly repo: WorkRepo
  readonly clock: Clock
  readonly idGen: IdGen
  readonly runner: ProcessRunner
  readonly http: HttpClient | undefined
  readonly forkPolicy: ForkGuardPolicy
  readonly attentionPolicy: AttentionPolicy
  readonly memory: MemoryPort
  private readonly intake: IntakeFunnel
  private readonly anchorVerifier: AnchorVerifier | undefined
  private readonly workspaceDrivers: Map<WorkspaceDriverKind, WorkspacePort>

  constructor(deps: KernelRuntimeDeps) {
    this.clock = deps.clock ?? createSystemClock()
    this.idGen = deps.idGen ?? createDefaultIdGen()
    this.runner = deps.runner ?? createNodeProcessRunner()
    this.http = deps.http
    this.forkPolicy = deps.forkPolicy ?? DEFAULT_FORK_GUARD_POLICY
    this.attentionPolicy = deps.attentionPolicy ?? DEFAULT_ATTENTION_POLICY
    this.anchorVerifier = deps.anchorVerifier

    this.store = new WorkStore({
      dataDir: deps.dataDir,
      dbPath: deps.dbPath,
      clock: this.clock,
    })
    this.repo = new WorkRepo(this.store, this.idGen)
    this.intake = new IntakeFunnel({
      repo: this.repo,
      classifier: deps.classifier,
      forkPolicy: this.forkPolicy,
    })

    const builtins = createBuiltinWorkspaceDrivers({
      clock: this.clock,
      idGen: this.idGen,
      runner: this.runner,
    })
    this.workspaceDrivers = new Map(builtins)
    if (deps.workspaceDrivers instanceof Map) {
      for (const [kind, driver] of deps.workspaceDrivers) {
        this.workspaceDrivers.set(kind, driver)
      }
    } else if (deps.workspaceDrivers) {
      for (const [kind, driver] of Object.entries(deps.workspaceDrivers)) {
        if (driver) {
          this.workspaceDrivers.set(kind as WorkspaceDriverKind, driver)
        }
      }
    }

    this.memory = deps.memoryPort ?? new LedgerMemoryDriver(this.repo)
  }

  getSchemaVersion(): number {
    return this.store.getSchemaVersion()
  }

  getWorkspaceDriver(kind: WorkspaceDriverKind): WorkspacePort {
    const driver = this.workspaceDrivers.get(kind)
    if (!driver) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `No workspace driver registered for kind '${kind}'`,
        { driver: kind },
      )
    }
    return driver
  }

  // --------------------------------------------------------------------------
  // Works & Intake
  // --------------------------------------------------------------------------

  async createWork(input: IntakeCandidateInput): Promise<IntakeOutcome> {
    return this.intake.ingest(input)
  }

  getWork(id: WorkId): Work | null {
    return this.repo.getWork(id)
  }

  requireWork(id: WorkId): Work {
    return this.repo.requireWork(id)
  }

  listWorks(filter?: ListWorksFilter): Work[] {
    return this.repo.listWorks(filter)
  }

  private enforceStatusTransitionGuards(
    prev: Work,
    nextStatus: WorkStatus,
    actor: string,
    override?: GuardOverride,
  ): void {
    const reactivating =
      prev.status !== nextStatus && isTerminalWorkStatus(prev.status) && isActiveWorkStatus(nextStatus)
    const enteringReady = prev.status !== 'ready' && nextStatus === 'ready'
    if (!reactivating && !enteringReady && override === undefined) return

    const parentIds = this.repo.getDirectParents(prev.id).map((p) => p.id)
    enforceForkGuards(
      this.repo,
      {
        parentIds,
        status: nextStatus,
        actor,
        override,
        workIdForAudit: prev.id,
        checkDepth: false,
        checkActiveChildren: reactivating,
        checkNonFrontierParent: enteringReady,
        checkReadyFrontier: enteringReady,
      },
      this.forkPolicy,
    )
  }

  updateWork(
    id: WorkId,
    patch: UpdateWorkRecordInput & { readonly actor?: string; readonly override?: GuardOverride },
  ): Work {
    const actor = patch.actor ?? 'human'
    const nowIso = this.clock.nowIso()
    return this.store.transaction(() => {
      const prev = this.repo.requireWork(id)
      const nextStatus = patch.status ?? prev.status
      this.enforceStatusTransitionGuards(prev, nextStatus, actor, patch.override)

      const effectiveCadence = patch.cadence ?? prev.cadence
      let nextCadenceState = patch.cadenceState
      if (patch.status === 'done' && effectiveCadence === 'decaying') {
        const baseState = patch.cadenceState ?? prev.cadenceState
        nextCadenceState = {
          ...baseState,
          model: 'fsrs',
          stabilityDays: sanitizeStabilityDays(baseState.stabilityDays),
          targetRetrievability: sanitizeTargetRetrievability(baseState.targetRetrievability),
          lastReviewedAt: nowIso,
          lastRetrievability: 1.0,
        }
      }

      const updated = this.repo.updateWork(id, {
        ...patch,
        cadenceState: nextCadenceState,
      })
      if (patch.status !== undefined && patch.status !== prev.status) {
        this.repo.appendEvent({
          workId: id,
          actor,
          type: 'work.status_changed',
          payload: { from: prev.status, to: updated.status },
        })
        if (isTerminalWorkStatus(updated.status)) {
          unlockDownstreamWorks(this.repo, id, actor)
        }
      } else {
        this.repo.appendEvent({
          workId: id,
          actor,
          type: 'work.updated',
          payload: { revision: updated.revision },
        })
      }
      return updated
    })
  }

  transitionWork(
    id: WorkId,
    nextStatus: WorkStatus,
    opts: {
      readonly reason?: string
      readonly actor?: string
      readonly expectedRevision?: number
      readonly override?: GuardOverride
    } = {},
  ): TransitionWorkResult {
    const actor = opts.actor ?? 'human'
    const nowIso = this.clock.nowIso()

    return this.store.transaction(() => {
      const current = this.repo.requireWork(id)
      this.enforceStatusTransitionGuards(current, nextStatus, actor, opts.override)

      let nextCadenceState = current.cadenceState
      if (nextStatus === 'done' && current.cadence === 'decaying') {
        nextCadenceState = {
          ...current.cadenceState,
          model: 'fsrs',
          stabilityDays: sanitizeStabilityDays(current.cadenceState.stabilityDays),
          targetRetrievability: sanitizeTargetRetrievability(
            current.cadenceState.targetRetrievability,
          ),
          lastReviewedAt: nowIso,
          lastRetrievability: 1.0,
        }
      }

      const work = this.repo.updateWork(id, {
        status: nextStatus,
        cadenceState: nextCadenceState,
        expectedRevision: opts.expectedRevision,
      })

      this.repo.appendEvent({
        workId: id,
        actor,
        type: 'work.status_changed',
        payload: {
          from: current.status,
          to: nextStatus,
          reason: opts.reason ?? '',
        },
      })

      const unlockedWorks = isTerminalWorkStatus(nextStatus)
        ? unlockDownstreamWorks(this.repo, id, actor)
        : []

      return { work, unlockedWorks }
    })
  }

  searchWorks(query: string, opts?: SearchWorksOptions): ScoredWorkHit[] {
    return this.repo.searchWorks(query, opts)
  }

  // --------------------------------------------------------------------------
  // Graph Edges & Parent Progress
  // --------------------------------------------------------------------------

  addEdge(input: {
    readonly fromId: WorkId
    readonly toId: WorkId
    readonly kind: EdgeKind
    readonly reason?: string
    readonly runId?: RunId
    readonly actor?: string
    readonly override?: GuardOverride
  }): WorkEdge {
    const actor = input.actor ?? 'human'
    return this.store.transaction(() => {
      const fromWork = this.repo.requireWork(input.fromId)
      const toWork = this.repo.requireWork(input.toId)

      if (input.fromId === input.toId) {
        throw new WorkKernelError('ERR_INVALID_INPUT', `Self-loop edge is forbidden on ${input.fromId}`)
      }
      if (
        (input.kind === 'parent_of' || input.kind === 'blocks') &&
        this.repo.hasDirectedPath(input.toId, input.fromId, input.kind)
      ) {
        throw new WorkKernelError(
          'ERR_CYCLE_DETECTED',
          `Adding ${input.kind} edge ${input.fromId} -> ${input.toId} would create a cycle`,
          { fromId: input.fromId, toId: input.toId, kind: input.kind },
        )
      }

      if (input.kind === 'parent_of' || input.kind === 'blocks') {
        const alreadyLinked =
          input.kind === 'parent_of' &&
          this.repo
            .listEdges(input.fromId, { direction: 'out', kind: 'parent_of' })
            .some((e) => e.toId === input.toId)

        enforceForkGuards(
          this.repo,
          {
            parentId: input.kind === 'parent_of' ? input.fromId : undefined,
            childId: input.kind === 'parent_of' ? input.toId : undefined,
            status: toWork.status,
            edgeKind: input.kind,
            runId: input.runId,
            actor,
            override: input.override,
            workIdForAudit: input.toId,
            checkDepth: !alreadyLinked,
            checkActiveChildren: !alreadyLinked && isActiveWorkStatus(toWork.status),
            checkNonFrontierParent: toWork.status === 'ready',
            checkReadyFrontier: false,
          },
          this.forkPolicy,
        )
      }

      const edge = this.repo.addEdge({
        fromId: input.fromId,
        toId: input.toId,
        kind: input.kind,
        reason: input.reason,
      })

      // Keep Ready Frontier coherent: a non-terminal blocker moves a 'ready' target to 'blocked'
      if (input.kind === 'blocks' && !isTerminalWorkStatus(fromWork.status) && toWork.status === 'ready') {
        this.repo.updateWork(toWork.id, { status: 'blocked' })
      }

      this.repo.appendEvent({
        workId: input.toId,
        runId: input.runId ?? null,
        actor,
        type: 'edge.added',
        payload: {
          fromId: edge.fromId,
          toId: edge.toId,
          kind: edge.kind,
          reason: edge.reason,
        },
      })

      return edge
    })
  }

  removeEdge(fromId: WorkId, toId: WorkId, kind: EdgeKind, actor = 'human'): boolean {
    return this.store.transaction(() => {
      const removed = this.repo.removeEdge(fromId, toId, kind)
      if (removed) {
        this.repo.appendEvent({
          workId: toId,
          actor,
          type: 'edge.removed',
          payload: { fromId, toId, kind },
        })
        if (kind === 'blocks') {
          const target = this.repo.getWork(toId)
          if (target && target.status === 'blocked') {
            unlockDownstreamWorks(this.repo, fromId, actor)
            // Also re-check target directly since the edge was just deleted
            const remainingBlockers = this.repo
              .listEdges(toId, { direction: 'in', kind: 'blocks' })
              .some((e) => {
                const blocker = this.repo.getWork(e.fromId)
                return blocker !== null && !isTerminalWorkStatus(blocker.status)
              })
            const activeConflicts = this.repo
              .listEdges(toId, { direction: 'both', kind: 'contradicts' })
              .some((e) => {
                const peerId = e.fromId === toId ? e.toId : e.fromId
                const peer = this.repo.getWork(peerId)
                return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
              })
            if (!remainingBlockers && !activeConflicts) {
              this.repo.updateWork(toId, { status: 'ready' })
              this.repo.appendEvent({
                workId: toId,
                actor,
                type: 'work.unblocked',
                payload: { workId: toId, unblockedBy: fromId },
              })
            }
          }
        }
      }
      return removed
    })
  }

  listEdges(
    workId: WorkId,
    opts?: { readonly direction?: 'in' | 'out' | 'both'; readonly kind?: EdgeKind },
  ): WorkEdge[] {
    return this.repo.listEdges(workId, opts)
  }

  getParentProgress(parentId: WorkId): ParentProgressRollup {
    return computeParentProgress(this.repo, parentId)
  }

  // --------------------------------------------------------------------------
  // Runs, Artifacts, Events, Outbox, Subscriptions
  // --------------------------------------------------------------------------

  startRun(input: CreateRunRecordInput): Run {
    return this.store.transaction(() => {
      const run = this.repo.createRun(input)
      this.repo.appendEvent({
        workId: run.workId,
        runId: run.id,
        actor: `executor:${run.executorId}`,
        type: 'run.created',
        payload: { kind: run.kind, status: run.status, executorId: run.executorId },
      })
      return run
    })
  }

  updateRun(runId: RunId, patch: UpdateRunRecordInput): Run {
    return this.repo.updateRun(runId, patch)
  }

  getRun(runId: RunId): Run | null {
    return this.repo.getRun(runId)
  }

  listRuns(filter?: {
    readonly workId?: WorkId
    readonly kind?: RunKind
    readonly statuses?: readonly RunStatus[]
    readonly limit?: number
  }): Run[] {
    return this.repo.listRuns(filter)
  }

  recordArtifact(input: CreateArtifactRecordInput & { readonly actor?: string }): Artifact {
    const actor = input.actor ?? 'human'
    return this.store.transaction(() => {
      const artifact = this.repo.createArtifact(input)
      this.repo.appendEvent({
        workId: artifact.workId,
        runId: artifact.runId,
        actor,
        type: 'artifact.recorded',
        payload: {
          artifactId: artifact.id,
          kind: artifact.kind,
          title: artifact.title,
          contentHash: artifact.contentHash,
        },
      })
      return artifact
    })
  }

  getArtifact(id: ArtifactId): Artifact | null {
    return this.repo.getArtifact(id)
  }

  listArtifacts(filter?: {
    readonly workId?: WorkId
    readonly kinds?: readonly Artifact['kind'][]
    readonly freshness?: Artifact['freshness']
    readonly limit?: number
  }): Artifact[] {
    return this.repo.listArtifacts(filter)
  }

  readArtifactContent(id: ArtifactId, opts?: { readonly maxBytes?: number }): CasReadResult | null {
    return this.repo.readArtifactContent(id, opts)
  }

  appendEvent(input: AppendEventInput): WorkEvent {
    return this.repo.appendEvent(input)
  }

  listEvents(filter?: {
    readonly workId?: WorkId
    readonly runId?: RunId
    readonly type?: string
    readonly types?: readonly string[]
    readonly afterSeq?: number
    readonly order?: 'asc' | 'desc'
    readonly limit?: number
  }): WorkEvent[] {
    return this.repo.listEvents(filter)
  }

  compileBootContext(req: CompileBootContextRequest): CompiledBootContext {
    return compileBootContext(this.repo, {
      ...req,
      attentionPolicy: req.attentionPolicy ?? this.attentionPolicy,
    })
  }

  rotateRunIfNeeded(runId: RunId, opts?: RotateRunOptions): RotateRunResult {
    return rotateRunIfNeeded(this, runId, opts)
  }

  ackRunInputsRead(runId: RunId, count: number): Run {
    return this.repo.ackRunInputsRead(runId, count)
  }

  getPendingRunInputs(runId: RunId): PendingRunInputRecord[] {
    return readPendingRunInputsFromRepo(this.repo, runId)
  }

  listOutbox(filter?: {
    readonly status?: OutboxStatus
    readonly target?: string
    readonly limit?: number
  }): OutboxItem[] {
    return this.repo.listOutbox(filter)
  }

  upsertSubscription(input: UpsertSubscriptionInput): Subscription {
    return this.repo.upsertSubscription(input)
  }

  getSubscription(channelId: string, threadKey: string): Subscription | null {
    return this.repo.getSubscriptionByThread(channelId, threadKey)
  }

  listSubscriptions(filter?: { readonly workId?: WorkId; readonly activeOnly?: boolean }): Subscription[] {
    return this.repo.listSubscriptions(filter)
  }

  // --------------------------------------------------------------------------
  // Delayed Workspace Mount / Unmount
  // --------------------------------------------------------------------------

  async mountWorkspace(
    workId: WorkId,
    opts: {
      readonly driver: WorkspaceDriverKind
      readonly rootPath: string
      readonly config?: Readonly<Record<string, unknown>>
      readonly isolated?: boolean
      readonly actor?: string
    },
  ): Promise<MountWorkspaceResult> {
    const actor = opts.actor ?? 'human'
    this.repo.requireWork(workId)
    const driverPort = this.getWorkspaceDriver(opts.driver)

    const existingMount = this.repo.findMountByDriverPath(opts.driver, opts.rootPath)
    const provisionalMountId = existingMount?.id ?? (this.idGen.next('mnt') as MountId)

    // Validate & inspect workspace metadata outside the SQLite write lock
    const handle = await driverPort.acquire({
      mountId: provisionalMountId,
      rootPath: opts.rootPath,
      workId,
      isolated: opts.isolated,
      config: opts.config,
    })

    return this.store.transaction(() => {
      const mount = this.repo.upsertMount({
        driver: opts.driver,
        rootPath: handle.rootPath,
        config: {
          ...(opts.config ?? {}),
          ...(handle.metadata ?? {}),
          baseSnapId: handle.baseSnapId,
        },
      })
      const work = this.repo.updateWork(workId, { workspaceMountId: mount.id })
      this.repo.appendEvent({
        workId,
        actor,
        type: 'workspace.mounted',
        payload: {
          mountId: mount.id,
          driver: mount.driver,
          rootPath: mount.rootPath,
          baseSnapId: handle.baseSnapId,
        },
      })
      return {
        work,
        mount,
        handle: {
          ...handle,
          mountId: mount.id,
        },
      }
    })
  }

  unmountWorkspace(workId: WorkId, opts: { readonly actor?: string } = {}): UnmountWorkspaceResult {
    const actor = opts.actor ?? 'human'
    return this.store.transaction(() => {
      const current = this.repo.requireWork(workId)
      const previousMountId = current.workspaceMountId
      const work = this.repo.updateWork(workId, { workspaceMountId: null })
      this.repo.appendEvent({
        workId,
        actor,
        type: 'workspace.unmounted',
        payload: { previousMountId },
      })
      return { work, previousMountId }
    })
  }

  listWorkspaceMounts(): WorkspaceMount[] {
    return this.repo.listMounts()
  }

  // --------------------------------------------------------------------------
  // Hygiene, Supersede, Compost, Heritage
  // --------------------------------------------------------------------------

  supersedeWork(
    oldWorkId: WorkId,
    newWorkId: WorkId,
    opts?: { readonly reason?: string; readonly actor?: string },
  ): SupersedeWorkResult {
    return supersedeWork(this.repo, oldWorkId, newWorkId, opts)
  }

  compostWork(
    workId: WorkId,
    opts?: { readonly reason?: string; readonly actor?: string; readonly cascade?: boolean },
  ): CompostWorkResult {
    return compostWork(this.repo, workId, opts)
  }

  extractHeritage(
    workId: WorkId,
    opts?: { readonly includeDescendants?: boolean },
  ): HeritageBundle {
    return extractHeritage(this.repo, workId, opts)
  }

  inheritHeritage(
    fromWorkId: WorkId,
    toWorkId: WorkId,
    opts?: {
      readonly edgeKind?: 'discovered_from' | 'supersedes'
      readonly includeDescendants?: boolean
      readonly actor?: string
    },
  ): InheritHeritageResult {
    return inheritHeritage(this.repo, fromWorkId, toWorkId, opts)
  }

  async checkPreflightFreshness(workId: WorkId): Promise<PreflightFreshnessReport> {
    return checkPreflightFreshness(this.repo, workId, { anchorVerifier: this.anchorVerifier })
  }

  async runHygiene(opts: { readonly actor?: string } = {}): Promise<HygienePassReport> {
    const actor = opts.actor ?? 'kernel:hygiene'
    const anchors = await reconcileAnchors(this.repo, {
      anchorVerifier: this.anchorVerifier,
      actor,
    })
    const composted = runTtlCompost(this.repo, { actor })
    const cadences = evaluateCadences(this.repo, actor)
    return { anchors, composted, cadences }
  }

  // --------------------------------------------------------------------------
  // Frontier Scheduler, Cadence, Attention & Memory
  // --------------------------------------------------------------------------

  getReadyFrontier(opts?: ReadyFrontierOptions): ReadyFrontierEntry[] {
    return getReadyFrontier(this.repo, opts)
  }

  recordDecayingReview(
    workId: WorkId,
    opts: { readonly rating: DecayingReviewRating; readonly actor?: string },
  ): Work {
    return recordDecayingReview(this.repo, workId, opts)
  }

  isReviewBackpressured(): ReviewBackpressureStatus {
    return isReviewBackpressured(this.repo, this.attentionPolicy)
  }

  buildWorkCard(
    workId: WorkId,
    opts?: {
      readonly kind?: GlassBoxCardKind
      readonly risk?: RiskLevel
      readonly reversible?: boolean
      readonly confidence?: number
    },
  ): GlassBoxCard {
    return buildCardForWork(this.repo, workId, opts)
  }

  buildDigest(opts?: { readonly focusProjectKey?: string; readonly topReadyLimit?: number }): DigestSummary {
    const topReady = this.getReadyFrontier({
      focusProjectKey: opts?.focusProjectKey,
      limit: opts?.topReadyLimit ?? 10,
    })
    return buildDigestSummary(this.repo, topReady, this.attentionPolicy)
  }

  async recall(query: string, scope?: MemoryScope): Promise<readonly MemoryHit[]> {
    return this.memory.recall(query, scope)
  }

  // --------------------------------------------------------------------------
  // Zero-Table Userland Lenses (Learning, Life Rhythm, Double-Loop Evolution)
  // --------------------------------------------------------------------------

  getLearningLens(nowIso?: string): LearningLensView {
    return buildLearningLensView(this.repo, nowIso ?? this.clock.nowIso())
  }

  getLifeLens(nowIso?: string): LifeLensView {
    return buildLifeLensView(this.repo, nowIso ?? this.clock.nowIso())
  }

  recordLifeCheckIn(workId: WorkId, opts: RecordLifeCheckInOptions): RecordLifeCheckInResult {
    return recordLifeCheckIn(this, workId, opts)
  }

  getEvolutionLens(opts: SynthesizeFrictionOptions = {}): EvolutionLensView {
    return buildEvolutionLensView(this.repo, {
      ...opts,
      nowIso: opts.nowIso ?? this.clock.nowIso(),
    })
  }

  async proposeMetaWorks(opts: ProposeMetaWorksOptions = {}): Promise<ProposeMetaWorksResult> {
    return proposeMetaWorks(this, {
      ...opts,
      nowIso: opts.nowIso ?? this.clock.nowIso(),
    })
  }

  close(): void {
    this.store.close()
  }
}

export function createWorkKernel(deps: KernelRuntimeDeps): WorkKernel {
  return new WorkKernel(deps)
}
