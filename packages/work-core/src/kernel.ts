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
  type DecompositionProposalInput,
  type DecompositionValidationResult,
  enforceForkGuards,
  type ForkGuardPolicy,
  isHumanActor,
  validateDecompositionProposal,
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
  type ArtifactContentReadResult,
  type CreateArtifactRecordInput,
  type CreateExecutionLeaseInput,
  type CreateRunRecordInput,
  type ListExecutionLeasesFilter,
  type ListRunsFilter,
  type ListWorksFilter,
  type ScoredWorkHit,
  type SearchWorksOptions,
  type UpdateRunRecordInput,
  type UpdateWorkRecordInput,
  type UpsertSubscriptionInput,
  resolveMainlineStageForWork,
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
import {
  type CapabilityPackState,
  installCapabilityPack,
  isMemoryPacksDataDir,
  listCapabilityPacks,
  resetInMemoryCapabilityPacks,
  uninstallCapabilityPack,
} from './packs.ts'
import { type CasBinaryReadResult, type CasReadOptions, WorkStore } from './ledger/store.ts'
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
  compileSessionWorkContext,
  type CompileSessionWorkContextOptions,
  type CompiledSessionWorkContext,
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
  type AppendSidecarMessageInput,
  type Artifact,
  type ArtifactId,
  type Clock,
  createDefaultIdGen,
  createNodeProcessRunner,
  type CreateSidecarThreadInput,
  createSystemClock,
  type DigestSummary,
  type EdgeKind,
  type ExecutionLease,
  type GlassBoxCard,
  type GlassBoxCardKind,
  type GuardOverride,
  type HeritageBundle,
  type HttpClient,
  type IdGen,
  type IntakeClassifier,
  isActiveWorkStatus,
  isMainlineWorkStatus,
  isTerminalWorkStatus,
  type LeaseId,
  type ListSidecarThreadsFilter,
  type MainlineWorkStatus,
  type MountId,
  type OutboxItem,
  type OutboxStatus,
  type ParentProgressRollup,
  type ProcessRunner,
  type PromoteSidecarToWorkInput,
  type PromoteSidecarToWorkResult,
  type ReadyFrontierEntry,
  type ReviewBackpressureStatus,
  type RiskLevel,
  type Run,
  type RunId,
  type RunKind,
  type RunStatus,
  type SidecarMessage,
  type SidecarMessageId,
  type SidecarThread,
  type SidecarThreadId,
  type SidecarThreadWithMessages,
  type Subscription,
  type SubscriptionMode,
  type UpdateSidecarMessageContentInput,
  type Work,
  type WorkEdge,
  type WorkEdgeSource,
  type WorkEvent,
  type WorkId,
  WorkKernelError,
  type WorkspaceCapabilities,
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

export const METIS_SESSION_CHANNEL_ID = 'metis_session'

export interface SessionWorkBinding {
  readonly sessionId: string
  readonly workId: WorkId
  readonly mode: SubscriptionMode
  readonly updatedAt: string
}

export interface CoordinatorSessionRecord {
  readonly scopeKey: string
  readonly sessionId: string
  readonly runId: RunId
  readonly updatedAt: string
}

export interface SetCoordinatorSessionResult extends CoordinatorSessionRecord {
  readonly previousSessionId: string | null
  readonly rotated: boolean
}

export function deriveProjectKeyFromMountPath(rootPath: string): string | null {
  const trimmed = rootPath.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return null
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  if (parts.length === 0) return null
  const last = parts[parts.length - 1]
  if (!last || /^[A-Za-z]:$/.test(last)) return null
  return last
}

function stripWorkspacesTrait(
  traits: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (!Object.prototype.hasOwnProperty.call(traits, 'workspaces')) {
    return undefined
  }
  const next: Record<string, unknown> = { ...traits }
  delete next.workspaces
  return next
}

export function normalizeCoordinatorScopeKey(rawScopeKey: string): string {
  if (typeof rawScopeKey !== 'string') {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Coordinator scopeKey must be a string')
  }
  const trimmed = rawScopeKey.trim()
  if (trimmed === 'global') return 'global'
  if (trimmed.startsWith('workspace:')) {
    const suffix = trimmed.slice('workspace:'.length).trim()
    if (suffix.length > 0 && !/[\x00-\x1f\x7f]/.test(suffix)) {
      return `workspace:${suffix}`
    }
  }
  throw new WorkKernelError(
    'ERR_INVALID_INPUT',
    `Invalid coordinator scopeKey '${rawScopeKey}': expected 'global' or 'workspace:<key>'`,
    { scopeKey: rawScopeKey },
  )
}

export function isCoordinatorScopeKey(value: string): boolean {
  return (
    value === 'global' ||
    (value.startsWith('workspace:') && value.slice('workspace:'.length).trim().length > 0)
  )
}

export function isCoordinatorRun(run: Run): boolean {
  return run.kind === 'router' && run.workId === null && isCoordinatorScopeKey(run.executorId)
}

let nextMemoryPacksInstanceId = 0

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
  private readonly packsDataDir: string
  private readonly ownsMemoryPacksKey: boolean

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
      idGen: this.idGen,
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
    if (isMemoryPacksDataDir(this.store.dataDir)) {
      this.packsDataDir = `:memory:kernel_${++nextMemoryPacksInstanceId}`
      this.ownsMemoryPacksKey = true
    } else {
      this.packsDataDir = this.store.dataDir
      this.ownsMemoryPacksKey = false
    }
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
    // Hard human sign-off gate (D1): non-human actors (planner, reviewer, orchestrator,
    // system:reactor, MCP tools) are strictly forbidden from promoting shaping/plan_review
    // directly into ready or active. Only authenticated human actors may cross this gate.
    if (
      !isHumanActor(actor) &&
      (prev.status === 'shaping' || prev.status === 'plan_review') &&
      (nextStatus === 'ready' || nextStatus === 'active')
    ) {
      throw new WorkKernelError(
        'ERR_GUARD_OVERRIDE_FORBIDDEN',
        'Transition from shaping/plan_review to ready/active requires explicit human approval',
        {
          workId: prev.id,
          from: prev.status,
          to: nextStatus,
          actor,
        },
      )
    }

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
    patch: UpdateWorkRecordInput & {
      readonly actor?: string
      readonly override?: GuardOverride
      readonly lockSpec?: boolean
      readonly mergeTraits?: Readonly<Record<string, unknown>>
    },
    actorArg?: string,
  ): Work {
    const actor = actorArg ?? patch.actor ?? 'human'
    const nowIso = this.clock.nowIso()
    return this.store.transaction(() => {
      const prev = this.repo.requireWork(id)
      const human = isHumanActor(actor)
      const specChanged = patch.livingSpec !== undefined && patch.livingSpec !== prev.livingSpec
      const wasLocked = prev.traits.specLockedByUser === true

      if (!human) {
        if (wasLocked && specChanged) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            'Living spec is locked by human edits; agent cannot overwrite it',
            { workId: id, actor, specLockedByUser: true },
          )
        }
        const attemptedLock =
          patch.lockSpec === true ||
          (!wasLocked && patch.traits !== undefined && patch.traits.specLockedByUser === true) ||
          (patch.mergeTraits !== undefined && patch.mergeTraits.specLockedByUser === true)
        const attemptedUnlock =
          patch.lockSpec === false ||
          (wasLocked &&
            ((patch.traits !== undefined && patch.traits.specLockedByUser === false) ||
              (patch.mergeTraits !== undefined && patch.mergeTraits.specLockedByUser === false)))
        if (attemptedLock || attemptedUnlock) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            'Living spec lock can only be modified by human actors',
            { workId: id, actor, specLockedByUser: wasLocked },
          )
        }
      }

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

      let nextTraits: Record<string, unknown> | undefined
      const needsTraitUpdate =
        patch.traits !== undefined ||
        patch.mergeTraits !== undefined ||
        patch.lockSpec !== undefined ||
        (human && prev.traits.specLockedByUser === true && specChanged)

      if (needsTraitUpdate) {
        nextTraits = patch.traits !== undefined ? { ...patch.traits } : { ...prev.traits }
        if (patch.mergeTraits !== undefined) {
          Object.assign(nextTraits, patch.mergeTraits)
        }

        if (!human && prev.traits.specLockedByUser === true) {
          nextTraits.specLockedByUser = true
          if (typeof prev.traits.specLockedAt === 'string') {
            nextTraits.specLockedAt = prev.traits.specLockedAt
          }
          if (typeof prev.traits.specLockedBy === 'string') {
            nextTraits.specLockedBy = prev.traits.specLockedBy
          }
        } else if (human) {
          if (patch.lockSpec === true) {
            nextTraits.specLockedByUser = true
            nextTraits.specLockedAt = nowIso
            nextTraits.specLockedBy = actor
          } else if (patch.lockSpec === false) {
            nextTraits.specLockedByUser = false
            delete nextTraits.specLockedAt
            delete nextTraits.specLockedBy
          } else if (nextTraits.specLockedByUser === true) {
            if (
              prev.traits.specLockedByUser !== true ||
              specChanged ||
              typeof nextTraits.specLockedAt !== 'string'
            ) {
              nextTraits.specLockedAt = nowIso
              nextTraits.specLockedBy = actor
            }
          } else if (nextTraits.specLockedByUser === false) {
            delete nextTraits.specLockedAt
            delete nextTraits.specLockedBy
          }
        }
      }

      const updated = this.repo.updateWork(id, {
        ...patch,
        cadenceState: nextCadenceState,
        ...(nextTraits !== undefined ? { traits: nextTraits } : {}),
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

      let nextTraits: Record<string, unknown> | undefined
      if (
        nextStatus !== current.status &&
        current.traits.lastStageReady !== undefined &&
        current.traits.lastStageReady !== null
      ) {
        const rawHint = current.traits.lastStageReady
        const hintFromStage =
          rawHint && typeof rawHint === 'object' && !Array.isArray(rawHint)
            ? (rawHint as Record<string, unknown>).fromStage
            : undefined
        const preserveShapingReadyHint =
          current.status === 'shaping' &&
          nextStatus === 'plan_review' &&
          (hintFromStage === undefined || hintFromStage === null || hintFromStage === 'shaping')
        if (!preserveShapingReadyHint) {
          nextTraits = {
            ...current.traits,
            lastStageReady: null,
          }
        }
      }

      const work = this.repo.updateWork(id, {
        status: nextStatus,
        cadenceState: nextCadenceState,
        ...(nextTraits !== undefined ? { traits: nextTraits } : {}),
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
    readonly source?: WorkEdgeSource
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
        source: input.source,
      })

      // Keep Ready Frontier coherent: a non-terminal blocker moves a 'ready' target to 'blocked'
      // (repo.updateWork centrally stamps `traits.blockedFromStage = 'ready'`)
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
          source: edge.source,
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

  listRuns(filter?: ListRunsFilter): Run[] {
    return this.repo.listRuns(filter)
  }

  resolveWorkMainlineStage(work: Work): MainlineWorkStatus {
    return resolveMainlineStageForWork(this.repo, work)
  }

  recordArtifact(input: CreateArtifactRecordInput & { readonly actor?: string }): Artifact {
    const actor = input.actor ?? 'human'
    return this.store.transaction(() => {
      const work = this.repo.requireWork(input.workId)
      const resolvedStage: MainlineWorkStatus =
        input.stage !== undefined && input.stage !== null && isMainlineWorkStatus(input.stage)
          ? input.stage
          : resolveMainlineStageForWork(this.repo, work)
      const artifact = this.repo.createArtifact({
        ...input,
        stage: resolvedStage,
      })
      this.repo.appendEvent({
        workId: artifact.workId,
        runId: artifact.runId,
        actor,
        type: 'artifact.recorded',
        payload: {
          artifactId: artifact.id,
          kind: artifact.kind,
          stage: artifact.stage,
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

  findArtifactBySourceRefAndHash(
    workId: WorkId,
    sourceRef: string,
    contentHash: string,
  ): Artifact | null {
    return this.repo.findArtifactBySourceRefAndHash(workId, sourceRef, contentHash)
  }

  listArtifacts(filter?: {
    readonly workId?: WorkId
    readonly kinds?: readonly Artifact['kind'][]
    readonly freshness?: Artifact['freshness']
    readonly stage?: WorkStatus
    readonly limit?: number
  }): Artifact[] {
    return this.repo.listArtifacts(filter)
  }

  readArtifactContent(
    id: ArtifactId,
    opts?: CasReadOptions,
  ): ArtifactContentReadResult | null {
    return this.repo.readArtifactContent(id, opts)
  }

  readArtifactBinary(
    id: ArtifactId,
    opts?: { readonly maxBytes?: number },
  ): CasBinaryReadResult | null {
    return this.repo.readArtifactBinary(id, opts)
  }

  validateDecompositionProposal(input: DecompositionProposalInput): DecompositionValidationResult {
    return validateDecompositionProposal(this.repo, input, this.forkPolicy)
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

  compileSessionWorkContext(
    workId: WorkId,
    opts?: CompileSessionWorkContextOptions,
  ): CompiledSessionWorkContext {
    return compileSessionWorkContext(this.repo, workId, opts)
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

  listSubscriptions(filter?: {
    readonly workId?: WorkId
    readonly channelId?: string
    readonly activeOnly?: boolean
  }): Subscription[] {
    return this.repo.listSubscriptions(filter)
  }

  deactivateSubscription(channelId: string, threadKey: string): boolean {
    return this.repo.deactivateSubscription(channelId, threadKey)
  }

  // --------------------------------------------------------------------------
  // Bridge Session Bindings, Coordinator Sessions & Capability Packs
  // --------------------------------------------------------------------------

  bindSessionToWork(
    sessionId: string,
    workId: WorkId,
    opts: {
      readonly mode?: SubscriptionMode
      readonly runId?: RunId | null
      readonly actor?: string
    } = {},
  ): SessionWorkBinding {
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (cleanSessionId.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'sessionId must not be empty')
    }
    const actor = opts.actor ?? 'human'
    return this.store.transaction(() => {
      this.repo.requireWork(workId)
      const prev = this.repo.getSubscriptionByThread(METIS_SESSION_CHANNEL_ID, cleanSessionId)
      const previousWorkId = prev && prev.active ? prev.workId : null
      const sub = this.repo.upsertSubscription({
        channelId: METIS_SESSION_CHANNEL_ID,
        threadKey: cleanSessionId,
        workId,
        runId: opts.runId ?? null,
        mode: opts.mode ?? 'direct',
        active: true,
      })
      this.repo.appendEvent({
        workId,
        actor,
        type: 'session.bound',
        payload: {
          sessionId: cleanSessionId,
          workId,
          previousWorkId,
          mode: sub.mode,
        },
      })
      return {
        sessionId: sub.threadKey,
        workId: sub.workId,
        mode: sub.mode,
        updatedAt: sub.updatedAt,
      }
    })
  }

  unbindSessionFromWork(
    sessionId: string,
    opts: { readonly actor?: string } = {},
  ): boolean {
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (cleanSessionId.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'sessionId must not be empty')
    }
    const actor = opts.actor ?? 'human'
    return this.store.transaction(() => {
      const prev = this.repo.getSubscriptionByThread(METIS_SESSION_CHANNEL_ID, cleanSessionId)
      const deactivated = this.repo.deactivateSubscription(
        METIS_SESSION_CHANNEL_ID,
        cleanSessionId,
      )
      if (deactivated) {
        this.repo.appendEvent({
          workId: prev?.workId ?? null,
          actor,
          type: 'session.unbound',
          payload: {
            sessionId: cleanSessionId,
            previousWorkId: prev?.workId ?? null,
          },
        })
      }
      return deactivated
    })
  }

  listSessionBindings(): SessionWorkBinding[] {
    return this.repo
      .listSubscriptions({ channelId: METIS_SESSION_CHANNEL_ID, activeOnly: true })
      .map((sub) => ({
        sessionId: sub.threadKey,
        workId: sub.workId,
        mode: sub.mode,
        updatedAt: sub.updatedAt,
      }))
  }

  getWorkSessions(workId: WorkId): string[] {
    return this.repo
      .listSubscriptions({
        workId,
        channelId: METIS_SESSION_CHANNEL_ID,
        activeOnly: true,
      })
      .map((sub) => sub.threadKey)
  }

  getCoordinatorSession(scopeKey: string): CoordinatorSessionRecord | null {
    const normalizedScope = normalizeCoordinatorScopeKey(scopeKey)
    const runs = this.repo.listRuns({
      workId: null,
      kind: 'router',
      executorId: normalizedScope,
      statuses: ['parked'],
      limit: 1,
      includeCoordinatorRuns: true,
    })
    const active = runs[0]
    if (!active || active.summary.trim().length === 0) return null
    return {
      scopeKey: normalizedScope,
      sessionId: active.summary,
      runId: active.id,
      updatedAt: active.startedAt,
    }
  }

  setCoordinatorSession(
    scopeKey: string,
    sessionId: string,
    opts: { readonly rotate?: boolean; readonly actor?: string } = {},
  ): SetCoordinatorSessionResult {
    const normalizedScope = normalizeCoordinatorScopeKey(scopeKey)
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (cleanSessionId.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Coordinator sessionId must not be empty')
    }
    const actor = opts.actor ?? 'human'
    return this.store.transaction(() => {
      const existingParked = this.repo.listRuns({
        workId: null,
        kind: 'router',
        executorId: normalizedScope,
        statuses: ['parked'],
        includeCoordinatorRuns: true,
      })
      const current = existingParked[0]
      if (
        current &&
        current.summary === cleanSessionId &&
        opts.rotate !== true &&
        existingParked.length === 1
      ) {
        return {
          scopeKey: normalizedScope,
          sessionId: current.summary,
          runId: current.id,
          updatedAt: current.startedAt,
          previousSessionId: current.summary,
          rotated: false,
        }
      }

      const previousSessionId = current && current.summary.length > 0 ? current.summary : null
      for (const prevRun of existingParked) {
        this.repo.updateRun(prevRun.id, { status: 'rotated' })
      }

      const created = this.repo.createRun({
        workId: null,
        kind: 'router',
        executorId: normalizedScope,
        status: 'parked',
        summary: cleanSessionId,
      })
      const rotated = previousSessionId !== null
      this.repo.appendEvent({
        workId: null,
        runId: created.id,
        actor,
        type: rotated ? 'coordinator.rotated' : 'coordinator.updated',
        payload: {
          scopeKey: normalizedScope,
          sessionId: cleanSessionId,
          previousSessionId,
          rotated,
        },
      })
      return {
        scopeKey: normalizedScope,
        sessionId: created.summary,
        runId: created.id,
        updatedAt: created.startedAt,
        previousSessionId,
        rotated,
      }
    })
  }

  listCoordinatorSessions(): CoordinatorSessionRecord[] {
    const parkedRouterRuns = this.repo.listRuns({
      workId: null,
      kind: 'router',
      statuses: ['parked'],
      includeCoordinatorRuns: true,
    })
    const seen = new Set<string>()
    const out: CoordinatorSessionRecord[] = []
    for (const run of parkedRouterRuns) {
      if (!isCoordinatorScopeKey(run.executorId)) continue
      if (run.summary.trim().length === 0) continue
      if (seen.has(run.executorId)) continue
      seen.add(run.executorId)
      out.push({
        scopeKey: run.executorId,
        sessionId: run.summary,
        runId: run.id,
        updatedAt: run.startedAt,
      })
    }
    return out
  }

  // --------------------------------------------------------------------------
  // Bounded Sidecar Ask Threads & Messages (Schema v3)
  // --------------------------------------------------------------------------

  listSidecarThreads(filter?: ListSidecarThreadsFilter): SidecarThread[] {
    return this.repo.listSidecarThreads(filter)
  }

  getSidecarThread(threadId: SidecarThreadId): SidecarThreadWithMessages | null {
    return this.repo.getSidecarThread(threadId)
  }

  createSidecarThread(input: CreateSidecarThreadInput): SidecarThread {
    return this.repo.createSidecarThread(input)
  }

  appendSidecarMessage(input: AppendSidecarMessageInput): SidecarMessage {
    return this.repo.appendSidecarMessage(input)
  }

  updateSidecarMessageContent(
    id: SidecarMessageId,
    contentOrPatch: string | UpdateSidecarMessageContentInput,
    opts?: { readonly meta?: Readonly<Record<string, unknown>> },
  ): SidecarMessage {
    return this.repo.updateSidecarMessageContent(id, contentOrPatch, opts)
  }

  deleteSidecarThread(threadId: SidecarThreadId): boolean {
    return this.repo.deleteSidecarThread(threadId)
  }

  promoteSidecarToWork(input: PromoteSidecarToWorkInput): PromoteSidecarToWorkResult {
    return this.repo.promoteSidecarToWork(input)
  }

  /** @deprecated Capability packs have been retired; always returns `[]`. */
  listCapabilityPacks(): CapabilityPackState[] {
    return listCapabilityPacks(this.packsDataDir)
  }

  /** @deprecated Capability packs have been retired; no-op returning `[]`. */
  installCapabilityPack(packId: string): CapabilityPackState[] {
    return installCapabilityPack(this.packsDataDir, packId, { clock: this.clock })
  }

  /** @deprecated Capability packs have been retired; no-op returning `[]`. */
  uninstallCapabilityPack(packId: string): CapabilityPackState[] {
    return uninstallCapabilityPack(this.packsDataDir, packId, { clock: this.clock })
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
      readonly projectKey?: string | null
      readonly syncProjectKey?: boolean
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
      const current = this.repo.requireWork(workId)
      const mount = this.repo.upsertMount({
        driver: opts.driver,
        rootPath: handle.rootPath,
        config: {
          ...(opts.config ?? {}),
          ...(handle.metadata ?? {}),
          baseSnapId: handle.baseSnapId,
        },
      })
      const activeWriteLease = this.repo.findActiveWriteLeaseForWork(workId)
      if (activeWriteLease && activeWriteLease.mountId !== mount.id) {
        throw new WorkKernelError(
          'ERR_CONFLICT',
          'Cannot switch workspace mount while an active read_write execution lease exists',
          {
            workId,
            activeLeaseId: activeWriteLease.id,
            currentMountId: activeWriteLease.mountId,
            requestedMountId: mount.id,
          },
        )
      }
      const shouldSyncProjectKey =
        opts.projectKey !== undefined ||
        (opts.driver !== 'null' && opts.syncProjectKey !== false)
      const nextProjectKey: string | null | undefined =
        opts.projectKey !== undefined
          ? typeof opts.projectKey === 'string' && opts.projectKey.trim().length > 0
            ? opts.projectKey.trim()
            : null
          : opts.driver !== 'null' && opts.syncProjectKey !== false
            ? deriveProjectKeyFromMountPath(handle.rootPath)
            : undefined
      const nextTraits = shouldSyncProjectKey
        ? stripWorkspacesTrait(current.traits)
        : undefined
      const work = this.repo.updateWork(workId, {
        workspaceMountId: mount.id,
        ...(nextProjectKey !== undefined ? { projectKey: nextProjectKey } : {}),
        ...(nextTraits !== undefined ? { traits: nextTraits } : {}),
      })
      this.repo.appendEvent({
        workId,
        actor,
        type: 'workspace.mounted',
        payload: {
          mountId: mount.id,
          driver: mount.driver,
          rootPath: mount.rootPath,
          baseSnapId: handle.baseSnapId,
          projectKey: work.projectKey,
          previousProjectKey: current.projectKey,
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

  unmountWorkspace(
    workId: WorkId,
    opts: {
      readonly actor?: string
      readonly clearProjectKey?: boolean
    } = {},
  ): UnmountWorkspaceResult {
    const actor = opts.actor ?? 'human'
    return this.store.transaction(() => {
      const current = this.repo.requireWork(workId)
      const activeWriteLease = this.repo.findActiveWriteLeaseForWork(workId)
      if (activeWriteLease) {
        throw new WorkKernelError(
          'ERR_CONFLICT',
          'Cannot unmount workspace while an active read_write execution lease exists',
          {
            workId,
            activeLeaseId: activeWriteLease.id,
          },
        )
      }
      const previousMountId = current.workspaceMountId
      const previousProjectKey = current.projectKey
      const shouldClearProjectKey = opts.clearProjectKey !== false
      const nextTraits = shouldClearProjectKey
        ? stripWorkspacesTrait(current.traits)
        : undefined
      const work = this.repo.updateWork(workId, {
        workspaceMountId: null,
        ...(shouldClearProjectKey ? { projectKey: null } : {}),
        ...(nextTraits !== undefined ? { traits: nextTraits } : {}),
      })
      this.repo.appendEvent({
        workId,
        actor,
        type: 'workspace.unmounted',
        payload: {
          previousMountId,
          previousProjectKey,
        },
      })
      return { work, previousMountId }
    })
  }

  listWorkspaceMounts(): WorkspaceMount[] {
    return this.repo.listMounts()
  }

  async getWorkspaceCapabilities(
    driver: WorkspaceDriverKind,
    rootPath: string,
  ): Promise<WorkspaceCapabilities> {
    const port = this.getWorkspaceDriver(driver)
    if (typeof port.getCapabilities === 'function') {
      return await port.getCapabilities(rootPath)
    }
    return {
      driver,
      supportsIsolatedCheckout: false,
      isolationKind: 'none',
      supportsBranchRef: false,
      supportsDiff: false,
      supportsPublishReview: false,
      supportsConcurrentWriteLeases: false,
      supportsCheckpointCommit: false,
      supportsIsolatedIntegration: false,
      supportsMergeBaseDiff: false,
    }
  }

  // --------------------------------------------------------------------------
  // Execution Leases (Schema v4)
  // --------------------------------------------------------------------------

  createLease(input: CreateExecutionLeaseInput & { readonly actor?: string }): ExecutionLease {
    const actor = input.actor ?? 'kernel'
    return this.store.transaction(() => {
      const lease = this.repo.createLease(input)
      this.repo.appendEvent({
        workId: lease.workId,
        runId: lease.runId,
        actor,
        type: 'lease.created',
        payload: {
          leaseId: lease.id,
          mountId: lease.mountId,
          checkoutPath: lease.checkoutPath,
          isolationKind: lease.isolationKind,
          access: lease.access,
          baseRef: lease.baseRef,
          refName: lease.refName,
        },
      })
      return lease
    })
  }

  getLease(id: LeaseId): ExecutionLease | null {
    return this.repo.getLease(id)
  }

  listLeases(filter?: ListExecutionLeasesFilter): ExecutionLease[] {
    return this.repo.listLeases(filter)
  }

  findActiveWriteLeaseForWork(workId: WorkId, mountId?: MountId): ExecutionLease | null {
    return this.repo.findActiveWriteLeaseForWork(workId, mountId)
  }

  updateLeaseMetadata(
    id: LeaseId,
    metadataPatch: Readonly<Record<string, unknown>>,
  ): ExecutionLease {
    return this.repo.updateLeaseMetadata(id, metadataPatch)
  }

  releaseLease(
    id: LeaseId,
    opts: { readonly actor?: string; readonly metadata?: Readonly<Record<string, unknown>> } = {},
  ): ExecutionLease {
    const actor = opts.actor ?? 'kernel'
    return this.store.transaction(() => {
      const lease = this.repo.releaseLease(id, { metadata: opts.metadata })
      this.repo.appendEvent({
        workId: lease.workId,
        runId: lease.runId,
        actor,
        type: 'lease.released',
        payload: {
          leaseId: lease.id,
          mountId: lease.mountId,
          checkoutPath: lease.checkoutPath,
          releasedAt: lease.releasedAt,
        },
      })
      return lease
    })
  }

  markLeaseOrphaned(
    id: LeaseId,
    opts: {
      readonly actor?: string
      readonly reason?: string
      readonly metadata?: Readonly<Record<string, unknown>>
    } = {},
  ): ExecutionLease {
    const actor = opts.actor ?? 'kernel:hygiene'
    return this.store.transaction(() => {
      const lease = this.repo.markLeaseOrphaned(id, {
        reason: opts.reason,
        metadata: opts.metadata,
      })
      this.repo.appendEvent({
        workId: lease.workId,
        runId: lease.runId,
        actor,
        type: 'lease.orphaned',
        payload: {
          leaseId: lease.id,
          mountId: lease.mountId,
          checkoutPath: lease.checkoutPath,
          reason: opts.reason ?? null,
        },
      })
      return lease
    })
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
    if (this.ownsMemoryPacksKey) {
      resetInMemoryCapabilityPacks(this.packsDataDir)
    }
    this.store.close()
  }
}

export function createWorkKernel(deps: KernelRuntimeDeps): WorkKernel {
  return new WorkKernel(deps)
}
