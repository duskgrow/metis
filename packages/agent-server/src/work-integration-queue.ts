import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  extractAttributedPathsFromArtifactL2,
  parseWorkAwaitingLandingTrait,
  type WorkAwaitingInPlaceCommitTraitDto,
  type WorkInPlaceAttributionSource,
  type WorkInPlaceAwaitingReason,
  type WorkInPlaceDisputedFileDto,
  type WorkInPlaceDisputeReason,
  type WorkIntegrationOutcomeDto,
  type WorkLiveExecutionDto,
} from '@metis/protocol'
import {
  type Clock,
  createSystemClock,
  type ExecutionLease,
  isTerminalWorkStatus,
  type MountId,
  type RunId,
  type Work,
  type WorkId,
  type WorkKernel,
  WorkKernelError,
} from '@metis/work-core'
import {
  detectSharedContractDrift,
  type SharedContractDriftResult,
} from './work-auto-deps.ts'
import {
  captureInPlaceGitBaseline,
  readInPlaceLeaseInitialBaseline,
  readInPlaceLeaseRanShellExec,
  readInPlaceLeaseRunEndFingerprints,
  readInPlaceLeaseTouchedPaths,
  type InPlaceGitBaselineSnapshot,
  type WorkLeaseCoordinator,
} from './work-leases.ts'
import {
  buildSafeWorkCommitMessage,
  commitScopedChanges,
  fastForwardTargetBranch,
  isValidGitBranchName,
  resolveDefaultTargetBranch,
  resolveGitRefSha,
  squashAndRebaseOntoTarget,
  type CommitScopedChangesOptions,
  type CommitScopedChangesResult,
  type FastForwardTargetBranchOptions,
  type FastForwardTargetBranchResult,
  type SquashAndRebaseOptions,
  type SquashAndRebaseResult,
} from './workspace-git.ts'

export const MAX_AUTO_INTEGRATION_ATTEMPTS = 2
export const MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS = 1

export class WorkInPlaceCommitError extends Error {
  readonly code: 'IN_PLACE_COMMIT_EMPTY' | 'IN_PLACE_COMMIT_FAILED'
  readonly details?: Readonly<Record<string, unknown>>

  constructor(
    code: 'IN_PLACE_COMMIT_EMPTY' | 'IN_PLACE_COMMIT_FAILED',
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'WorkInPlaceCommitError'
    this.code = code
    this.details = details
  }
}

export interface TriggerInPlaceAttributionInput {
  readonly kernel: WorkKernel
  readonly work: Work
  readonly lease: ExecutionLease | null
  readonly attempt: number
  readonly maxAttempts: number
  readonly reason: 'undeclared_shell_delta' | 'unattributed_shared_dirty'
  readonly undeclaredPaths: readonly string[]
  readonly explicitPaths: readonly string[]
  readonly peerWorks: ReadonlyArray<{ readonly id: string; readonly title: string }>
}

export interface TriggerInPlaceAttributionResult {
  readonly ok: boolean
  readonly runId?: RunId | null
  readonly sessionId?: string | null
}

export interface InPlaceAttributionAnalysis {
  readonly currentDirtyKeys: ReadonlySet<string>
  readonly verifiedPaths: readonly string[]
  readonly declaredPaths: readonly string[]
  readonly ownPaths: readonly string[]
  readonly attributionSource: WorkInPlaceAttributionSource
  readonly ranShellExec: boolean
  readonly initialBaseline: InPlaceGitBaselineSnapshot | null
  readonly runEndDirtyFingerprints: Readonly<Record<string, string>> | null
  readonly missingInitialBaseline: boolean
  readonly missingRunEndFingerprints: boolean
  readonly deltaFromInitialBaseline: readonly string[]
  readonly undeclaredShellDelta: readonly string[]
  readonly preExistingDirty: readonly string[]
  readonly peerOverlap: readonly string[]
  readonly peerOverlapOwnerByPath: ReadonlyMap<string, string>
  readonly postRunDrifted: readonly string[]
  readonly hasActiveInPlacePeer: boolean
  readonly hasBlindPeer: boolean
  readonly blindPeerUnverified: boolean
  readonly hasUnresolvedSharedDirtySkip: boolean
  readonly activePeerWorks: ReadonlyArray<{ readonly id: string; readonly title: string }>
}

function normalizeInPlaceRelPath(raw: string): string | null {
  const norm = raw.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    !norm ||
    norm.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(norm) ||
    norm === '.' ||
    norm === '..' ||
    norm.startsWith('/') ||
    /^[A-Za-z]:\//.test(norm)
  ) {
    return null
  }
  const segments = norm.split('/')
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    return null
  }
  return norm
}

/**
 * Pure SSOT analysis for `in_place` Git landing attribution & Tier 0 five-lock checks.
 * Shared by `WorkLifecycleReactor` (Tier 1 pre-review gate) and `WorkIntegrationQueue`
 * (Tier 0 auto-commit / Tier 1 post-review fallback / Tier 2 smart preselection).
 */
export function analyzeInPlaceAttribution(
  kernel: WorkKernel,
  work: Work,
  mountId: MountId,
  lease: ExecutionLease | null,
  currentSnapshot: InPlaceGitBaselineSnapshot,
): InPlaceAttributionAnalysis {
  const currentDirtyKeys = new Set(Object.keys(currentSnapshot.dirtyFingerprints))
  const initialBaseline = readInPlaceLeaseInitialBaseline(lease)
  const runEndDirtyFingerprints = readInPlaceLeaseRunEndFingerprints(lease)
  const leaseTouched = readInPlaceLeaseTouchedPaths(lease)
  const ranShellExec = readInPlaceLeaseRanShellExec(lease)

  const freshArtifacts = kernel.listArtifacts({ workId: work.id, freshness: 'fresh', limit: 200 })

  const verifiedSet = new Set<string>()
  for (const p of leaseTouched) {
    if (currentDirtyKeys.has(p)) verifiedSet.add(p)
  }
  for (const art of freshArtifacts) {
    if (art.kind !== 'diff') continue
    if (Array.isArray(art.l2Detail.verifiedPaths)) {
      for (const raw of art.l2Detail.verifiedPaths) {
        if (typeof raw !== 'string') continue
        const norm = normalizeInPlaceRelPath(raw)
        if (norm && currentDirtyKeys.has(norm)) verifiedSet.add(norm)
      }
      continue
    }
    if (art.l2Detail.attributionSource === 'declared_brief_fallback') continue
    if (Array.isArray(art.l2Detail.attributedPaths)) {
      for (const raw of art.l2Detail.attributedPaths) {
        if (typeof raw !== 'string') continue
        const norm = normalizeInPlaceRelPath(raw)
        if (norm && currentDirtyKeys.has(norm)) verifiedSet.add(norm)
      }
    }
  }

  const declaredSet = new Set<string>()
  for (const art of freshArtifacts) {
    if (art.kind === 'review') continue
    for (const p of extractAttributedPathsFromArtifactL2(art.l2Detail)) {
      if (currentDirtyKeys.has(p)) declaredSet.add(p)
    }
  }

  const ownSet = new Set<string>([...verifiedSet, ...declaredSet])
  const verifiedPaths = [...verifiedSet].sort()
  const declaredPaths = [...declaredSet].sort()
  const ownPaths = [...ownSet].sort()
  const attributionSource: WorkInPlaceAttributionSource =
    verifiedPaths.length > 0
      ? 'verified_execution'
      : declaredPaths.length > 0
        ? 'declared_brief_fallback'
        : 'unattributed_dirty'

  // Inspect concurrent active/non-terminal `in_place` peer works on the same mount
  const peerLeases = kernel
    .listLeases({ mountId, status: 'active', access: 'read_write', limit: 100 })
    .filter((l) => l.workId !== work.id && l.isolationKind === 'none')
  const peerWorkSeen = new Set<WorkId>()
  const activePeerWorks: Array<{ readonly id: string; readonly title: string }> = []
  const allPeerKnownPaths = new Set<string>()
  const peerOverlapOwnerByPath = new Map<string, string>()
  let hasBlindPeer = false

  for (const peerLease of peerLeases) {
    if (peerWorkSeen.has(peerLease.workId)) continue
    const peerWork = kernel.getWork(peerLease.workId)
    if (!peerWork || isTerminalWorkStatus(peerWork.status)) continue
    peerWorkSeen.add(peerLease.workId)
    activePeerWorks.push({ id: peerWork.id, title: peerWork.title })

    const peerPaths = new Set<string>(readInPlaceLeaseTouchedPaths(peerLease))
    const peerArtifacts = kernel.listArtifacts({
      workId: peerWork.id,
      freshness: 'fresh',
      limit: 100,
    })
    for (const art of peerArtifacts) {
      if (art.kind === 'review') continue
      for (const p of extractAttributedPathsFromArtifactL2(art.l2Detail)) {
        peerPaths.add(p)
      }
    }
    if (peerPaths.size === 0) {
      hasBlindPeer = true
    } else {
      for (const p of peerPaths) {
        allPeerKnownPaths.add(p)
        if (!peerOverlapOwnerByPath.has(p)) {
          peerOverlapOwnerByPath.set(p, `${peerWork.id} (${peerWork.title.slice(0, 32)})`)
        }
      }
    }
  }

  const deltaFromInitialBaseline: string[] = []
  if (initialBaseline) {
    const baseFp = initialBaseline.dirtyFingerprints
    for (const [relPath, fp] of Object.entries(currentSnapshot.dirtyFingerprints)) {
      if (baseFp[relPath] !== fp) {
        deltaFromInitialBaseline.push(relPath)
      }
    }
  } else if (ranShellExec) {
    for (const relPath of currentDirtyKeys) {
      deltaFromInitialBaseline.push(relPath)
    }
  }
  deltaFromInitialBaseline.sort()

  const undeclaredShellDelta = ranShellExec
    ? deltaFromInitialBaseline.filter((p) => !ownSet.has(p) && !allPeerKnownPaths.has(p))
    : []

  // Hard Lock C: pre-existing dirty files before this work started
  const preExistingDirty = initialBaseline
    ? ownPaths.filter((p) =>
        Object.prototype.hasOwnProperty.call(initialBaseline.dirtyFingerprints, p),
      )
    : []

  // Hard Lock D1: overlap with concurrent peer in_place works
  const peerOverlap = ownPaths.filter((p) => allPeerKnownPaths.has(p))

  // Hard Lock B: post-run drift (file changed between active->review runEnd snapshot and settlement)
  const postRunDrifted =
    runEndDirtyFingerprints !== null
      ? ownPaths.filter((p) => {
          const lockedFp = runEndDirtyFingerprints[p]
          return lockedFp === undefined || lockedFp !== currentSnapshot.dirtyFingerprints[p]
        })
      : []

  // Hard Lock D2: ANY unverified brief-declared path while a blind concurrent in_place peer
  // exists MUST NOT be auto-committed (even when other files in `ownPaths` were tool-verified).
  const blindPeerUnverified =
    hasBlindPeer && ownPaths.some((p) => !verifiedSet.has(p))

  // Check whether an unresolved `artifact.diff_skipped_shared_dirty_tree` event exists
  let hasUnresolvedSharedDirtySkip = false
  if (ownPaths.length === 0 && currentDirtyKeys.size > 0) {
    const recentEvents = kernel.listEvents({ workId: work.id, order: 'desc', limit: 30 })
    const latestSkip = recentEvents.find(
      (ev) => ev.type === 'artifact.diff_skipped_shared_dirty_tree',
    )
    if (latestSkip) {
      hasUnresolvedSharedDirtySkip = true
    } else if (
      work.traits.researchOnly !== true &&
      activePeerWorks.length > 0 &&
      deltaFromInitialBaseline.some((p) => !allPeerKnownPaths.has(p))
    ) {
      hasUnresolvedSharedDirtySkip = true
    }
  }

  return {
    currentDirtyKeys,
    verifiedPaths,
    declaredPaths,
    ownPaths,
    attributionSource,
    ranShellExec,
    initialBaseline,
    runEndDirtyFingerprints,
    missingInitialBaseline: initialBaseline === null,
    missingRunEndFingerprints: runEndDirtyFingerprints === null,
    deltaFromInitialBaseline,
    undeclaredShellDelta,
    preExistingDirty,
    peerOverlap,
    peerOverlapOwnerByPath,
    postRunDrifted,
    hasActiveInPlacePeer: activePeerWorks.length > 0,
    hasBlindPeer,
    blindPeerUnverified,
    hasUnresolvedSharedDirtySkip,
    activePeerWorks,
  }
}

export interface TriggerIntegrationRebaseInput {
  readonly kernel: WorkKernel
  readonly work: Work
  readonly lease: ExecutionLease
  readonly targetBranch: string
  readonly conflictPaths: readonly string[]
  readonly driftPaths: readonly string[]
  readonly attempt: number
  readonly maxAttempts: number
  readonly recentLandedSummary?: string | null
  readonly reason: 'merge_conflict' | 'contract_drift_failed'
}

export interface TriggerIntegrationRebaseResult {
  readonly ok: boolean
  readonly runId?: RunId | null
  readonly sessionId?: string | null
}

export interface IntegrationContractVerifyResult {
  readonly ok: boolean
  readonly summary?: string
}

export interface VerifyContractDriftContext {
  readonly repoRoot?: string
  readonly targetBranch?: string
  readonly workId?: WorkId
}

export interface WorkIntegrationQueueOptions {
  readonly leaseCoordinator: WorkLeaseCoordinator
  readonly clock?: Clock
  readonly maxAutoAttempts?: number
  readonly squashAndRebase?: (
    worktreePath: string,
    options: SquashAndRebaseOptions,
  ) => Promise<SquashAndRebaseResult>
  readonly fastForwardTarget?: (
    mainRepoRoot: string,
    options: FastForwardTargetBranchOptions,
  ) => Promise<FastForwardTargetBranchResult>
  readonly resolveTargetBranch?: (mainRepoRoot: string) => Promise<string | null>
  readonly detectContractDrift?: (
    mainRepoRoot: string,
    baseRef: string | null | undefined,
    targetRef: string | null | undefined,
  ) => Promise<SharedContractDriftResult>
  readonly verifyContractDrift?: (
    checkoutPath: string,
    driftedPaths: readonly string[],
    context?: VerifyContractDriftContext,
  ) => Promise<IntegrationContractVerifyResult>
  readonly onLiveExecution?: (workId: WorkId, live: WorkLiveExecutionDto | null) => void
  readonly onWorkUpdated?: (
    work: Work,
    unlockedWorks: readonly Work[],
    reason: string,
  ) => Promise<void> | void
  readonly detachCheckoutSessions?: (
    checkoutPath: string,
    logicalRoot: string,
  ) => Promise<void> | void
  readonly triggerRebaseTurn?: (
    input: TriggerIntegrationRebaseInput,
  ) => Promise<boolean | TriggerIntegrationRebaseResult>
  readonly triggerAttributionTurn?: (
    input: TriggerInPlaceAttributionInput,
  ) => Promise<boolean | TriggerInPlaceAttributionResult>
  readonly commitScoped?: (
    cwd: string,
    options: CommitScopedChangesOptions,
  ) => Promise<CommitScopedChangesResult>
  readonly captureInPlaceBaseline?: (
    checkoutPath: string,
  ) => Promise<InPlaceGitBaselineSnapshot | null>
  readonly maxInPlaceAttributionAttempts?: number
}

export interface EnqueueWorkLandingOptions {
  readonly actor?: string
  readonly reason?: string
  readonly commitMessage?: string
  readonly keepBranchOnly?: boolean
  readonly skipAutoRebase?: boolean
  /**
   * When true in `inPlaceMode: 'auto'`, skip Tier 1 agent wakeup (`attribution_triggered`)
   * and proceed directly to Tier 0 five-lock commit or Tier 2 `awaiting_landing` confirmation.
   * Used for explicit human `approve` so approving never bounces a work back to `active`.
   */
  readonly skipTier1Attribution?: boolean
  /**
   * Settlement mode for `in_place` Git works:
   * - `'auto'`: Tier 0 five-lock auto scoped commit -> Tier 1 bounded attribution -> Tier 2 awaiting_landing
   * - `'human_commit'`: explicit human commit of `commitPaths` (or `preselectedPaths`/`ownPaths`); throws 409 on empty/error
   * - `'human_skip_commit'`: explicit human choice to mark done without committing dirty tree
   */
  readonly inPlaceMode?: 'auto' | 'human_commit' | 'human_skip_commit'
  readonly commitPaths?: readonly string[]
}

export interface EnqueueWorkLandingResult {
  readonly integration: WorkIntegrationOutcomeDto
  readonly work: Work
  readonly unlockedWorks: readonly Work[]
  readonly eventSeq: number
  /**
   * True when the host entered graceful drain before this landing could start.
   * Callers MUST NOT treat this as a non-Git `passthrough` no-op (never mark unmerged
   * Git works `done` or release leases; leave in `review` for R0 boot recovery).
   */
  readonly deferredForDrain?: boolean
}

function isInitializedGitDirectory(dirPath: string): boolean {
  const dotGit = join(dirPath, '.git')
  if (!existsSync(dotGit)) return false
  try {
    const stat = statSync(dotGit)
    if (stat.isFile()) {
      // Linked git worktrees store a `.git` file pointing to `gitdir: ...`.
      return true
    }
    if (stat.isDirectory()) {
      // Main git repositories store `.git/HEAD`; empty stub `.git` dirs in unit tests return false.
      return existsSync(join(dotGit, 'HEAD'))
    }
    return false
  } catch {
    return false
  }
}

function buildDefaultCommitMessage(work: Work, explicit?: string): string {
  return buildSafeWorkCommitMessage(work, explicit)
}

function resolveTargetBranchFromLease(
  lease: ExecutionLease,
  fallbackBranch: string | null,
): string | null {
  const metaTarget =
    typeof lease.metadata.targetBranch === 'string' ? lease.metadata.targetBranch.trim() : ''
  if (metaTarget && isValidGitBranchName(metaTarget)) {
    return metaTarget
  }
  const baseRef = typeof lease.baseRef === 'string' ? lease.baseRef.trim() : ''
  if (baseRef && isValidGitBranchName(baseRef) && !/^[0-9a-f]{40}$/i.test(baseRef)) {
    return baseRef
  }
  return fallbackBranch
}

/**
 * Host-owned per-logical-mount single-flight integration queue (Lightweight Refinery).
 *
 * Hard invariants:
 * 1. VCS-agnostic gating: non-Git mounts (`null` / `folder` / `svn_rbt`) or `in_place`
 *    works return `{ outcome: 'passthrough' }` with ZERO git subprocess calls.
 * 2. Strictly serialized per `mountId`: concurrent isolated worktrees landing on the
 *    same repository never race on target branch refs.
 * 3. Main worktree safety: overlaps with human uncommitted files abort cleanly into
 *    `awaiting_landing` with zero bytes touched.
 * 4. Bounded self-healing (`<= MAX_AUTO_INTEGRATION_ATTEMPTS = 2`): conflicts wake the
 *    original `orchestrator` inside its isolated worktree; agents NEVER touch main or
 *    delete their own worktree.
 * 5. Host exclusive cleanup: only after target branch advancement is confirmed does
 *    the host detach/re-anchor sessions, remove the managed worktree + branch, and
 *    transition `Work -> done`.
 */
export class WorkIntegrationQueue {
  private readonly options: WorkIntegrationQueueOptions
  private readonly clock: Clock
  private readonly maxAutoAttempts: number
  private readonly maxInPlaceAttributionAttempts: number
  private readonly mountChains = new Map<string, Promise<unknown>>()
  private readonly recentLandedByMount = new Map<string, string>()
  private drainPaused = false
  private activeCount = 0
  private readonly idleWaiters = new Set<() => void>()

  constructor(options: WorkIntegrationQueueOptions) {
    this.options = options
    this.clock = options.clock ?? createSystemClock()
    this.maxAutoAttempts = Math.max(
      0,
      Math.trunc(options.maxAutoAttempts ?? MAX_AUTO_INTEGRATION_ATTEMPTS),
    )
    this.maxInPlaceAttributionAttempts = Math.max(
      0,
      Math.trunc(options.maxInPlaceAttributionAttempts ?? MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS),
    )
  }

  /** Freeze new landing operations during planned host drain while allowing in-flight Git ops to finish. */
  pauseNewDequeues(): void {
    this.drainPaused = true
  }

  isDrainPaused(): boolean {
    return this.drainPaused
  }

  getActiveCount(): number {
    return this.activeCount
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    if (this.activeCount === 0) return true
    if (timeoutMs <= 0) return false
    return await new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const onIdle = (): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        this.idleWaiters.delete(onIdle)
        resolve(true)
      }
      this.idleWaiters.add(onIdle)
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.idleWaiters.delete(onIdle)
        resolve(this.activeCount === 0)
      }, Math.max(1, Math.trunc(timeoutMs)))
      timer.unref?.()
    })
  }

  private notifyIdleWaitersIfDrained(): void {
    if (this.activeCount !== 0 || this.idleWaiters.size === 0) return
    for (const waiter of [...this.idleWaiters]) {
      try {
        waiter()
      } catch {
        // Ignore waiter errors.
      }
    }
  }

  private runSerialized<T>(
    mountKey: string,
    task: () => Promise<T>,
    onPausedBeforeStart?: () => T,
  ): Promise<T> {
    const prev = this.mountChains.get(mountKey) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(async () => {
      if (this.drainPaused && onPausedBeforeStart) {
        return onPausedBeforeStart()
      }
      this.activeCount += 1
      try {
        return await task()
      } finally {
        this.activeCount = Math.max(0, this.activeCount - 1)
        this.notifyIdleWaitersIfDrained()
      }
    })
    const tracked = next
      .catch(() => {})
      .finally(() => {
        if (this.mountChains.get(mountKey) === tracked) {
          this.mountChains.delete(mountKey)
        }
      })
    this.mountChains.set(mountKey, tracked)
    return next
  }

  /**
   * Enqueue a reviewed Work item for VCS-agnostic settlement/landing.
   * For non-Git mounts or `in_place` runs, immediately returns `{ outcome: 'passthrough' }`.
   */
  async enqueueLanding(
    kernel: WorkKernel,
    workId: WorkId,
    opts: EnqueueWorkLandingOptions = {},
  ): Promise<EnqueueWorkLandingResult> {
    const initialWork = kernel.requireWork(workId)
    if (this.drainPaused) {
      return {
        integration: { outcome: 'passthrough' },
        work: initialWork,
        unlockedWorks: [],
        eventSeq: 0,
        deferredForDrain: true,
      }
    }
    const mount = initialWork.workspaceMountId
      ? kernel.repo.getMount(initialWork.workspaceMountId)
      : null
    const capabilities = this.options.leaseCoordinator.detectCapabilities(
      mount?.rootPath ?? null,
      mount?.driver,
    )
    const activeLeases = kernel.listLeases({ workId, status: 'active', limit: 20 })
    const isolatedLease =
      activeLeases.find((l) => l.access === 'read_write' && l.isolationKind === 'git_worktree') ??
      null

    if (isolatedLease && mount && capabilities.supportsIsolatedIntegration) {
      // If using real Git primitives (not mocked overrides), ensure both the main repository
      // and the isolated checkout are real initialized Git directories (not empty stub dirs).
      const repoRootForProbe =
        typeof isolatedLease.metadata.repoRoot === 'string' && isolatedLease.metadata.repoRoot.trim()
          ? isolatedLease.metadata.repoRoot.trim()
          : mount.rootPath
      if (
        !this.options.squashAndRebase &&
        !this.options.fastForwardTarget &&
        (!isolatedLease.checkoutPath ||
          !isInitializedGitDirectory(isolatedLease.checkoutPath) ||
          !isInitializedGitDirectory(repoRootForProbe))
      ) {
        return {
          integration: { outcome: 'passthrough' },
          work: initialWork,
          unlockedWorks: [],
          eventSeq: 0,
        }
      }

      const mountKey = mount.id
      return this.runSerialized(
        mountKey,
        () => this.executeSerializedLanding(kernel, workId, mount.id, mount.rootPath, opts),
        () => ({
          integration: { outcome: 'passthrough' },
          work: kernel.getWork(workId) ?? initialWork,
          unlockedWorks: [],
          eventSeq: 0,
          deferredForDrain: true,
        }),
      )
    }

    if (opts.inPlaceMode) {
      if (!mount || !capabilities.supportsCheckpointCommit) {
        if (opts.inPlaceMode === 'human_commit') {
          throw new WorkInPlaceCommitError(
            'IN_PLACE_COMMIT_EMPTY',
            '当前工作区不是支持提交的 Git 仓库，无法执行原地提交',
            { workId },
          )
        }
        return {
          integration: { outcome: 'passthrough' },
          work: initialWork,
          unlockedWorks: [],
          eventSeq: 0,
        }
      }
      const inPlaceLease =
        activeLeases.find((l) => l.access === 'read_write' && l.isolationKind === 'none') ??
        activeLeases[0] ??
        null
      const checkoutPath = inPlaceLease?.checkoutPath?.trim() || mount.rootPath
      if (
        !this.options.captureInPlaceBaseline &&
        !this.options.commitScoped &&
        !isInitializedGitDirectory(checkoutPath)
      ) {
        if (opts.inPlaceMode === 'human_commit') {
          throw new WorkInPlaceCommitError(
            'IN_PLACE_COMMIT_EMPTY',
            '当前工作区缺少已初始化的 Git 仓库，无法执行原地提交',
            { workId, checkoutPath },
          )
        }
        return {
          integration: { outcome: 'passthrough' },
          work: initialWork,
          unlockedWorks: [],
          eventSeq: 0,
        }
      }
      return this.runSerialized(
        mount.id,
        () => this.executeSerializedInPlaceLanding(kernel, workId, mount.id, checkoutPath, opts),
        () => ({
          integration: { outcome: 'passthrough' },
          work: kernel.getWork(workId) ?? initialWork,
          unlockedWorks: [],
          eventSeq: 0,
          deferredForDrain: true,
        }),
      )
    }

    return {
      integration: { outcome: 'passthrough' },
      work: initialWork,
      unlockedWorks: [],
      eventSeq: 0,
    }
  }

  private async executeSerializedInPlaceLanding(
    kernel: WorkKernel,
    workId: WorkId,
    mountId: MountId,
    checkoutPath: string,
    opts: EnqueueWorkLandingOptions,
  ): Promise<EnqueueWorkLandingResult> {
    const mode = opts.inPlaceMode ?? 'auto'
    const actor = opts.actor ?? (mode === 'auto' ? 'system:auto_pass' : 'human')
    const currentWork = kernel.requireWork(workId)
    if (currentWork.status === 'done') {
      return {
        integration: {
          outcome: 'committed_in_place',
          mergeCommitSha:
            typeof currentWork.traits.mergeCommitSha === 'string'
              ? currentWork.traits.mergeCommitSha
              : null,
        },
        work: currentWork,
        unlockedWorks: [],
        eventSeq: 0,
      }
    }

    const activeLeases = kernel.listLeases({ workId, status: 'active', limit: 20 })
    const lease =
      activeLeases.find((l) => l.access === 'read_write' && l.isolationKind === 'none') ??
      activeLeases[0] ??
      null

    // Explicit human skip: clear awaitingLanding, transition to done, release leases
    if (mode === 'human_skip_commit') {
      const tx = kernel.store.transaction(() => {
        kernel.updateWork(workId, {
          mergeTraits: {
            awaitingLanding: null,
            integrationConflict: null,
            inPlaceApprovedReviewCarryover: null,
          },
          actor,
        })
        const transitioned =
          currentWork.status !== 'done'
            ? kernel.transitionWork(workId, 'done', {
                reason: opts.reason ?? 'human_in_place_skip_commit',
                actor,
              })
            : { work: kernel.requireWork(workId), unlockedWorks: [] as readonly Work[] }
        const ev = kernel.appendEvent({
          workId,
          runId: lease?.runId ?? null,
          actor,
          type: 'work.in_place_commit_skipped',
          payload: {
            reason: opts.reason ?? 'human_in_place_skip_commit',
          },
        })
        return {
          work: transitioned.work,
          unlockedWorks: transitioned.unlockedWorks,
          eventSeq: ev.seq,
        }
      })
      this.options.onLiveExecution?.(workId, null)
      await this.options.leaseCoordinator
        .releaseWorkLeases(kernel, workId, {
          cleanupIfClean: true,
          actor,
          reason: 'human_in_place_skip_commit',
        })
        .catch(() => {})
      await this.options.onWorkUpdated?.(tx.work, tx.unlockedWorks, 'in_place_commit_skipped')
      return {
        integration: {
          outcome: 'passthrough',
          message: '已标记完成（未提交工作区改动）',
        },
        work: tx.work,
        unlockedWorks: tx.unlockedWorks,
        eventSeq: tx.eventSeq,
      }
    }

    const captureFn = this.options.captureInPlaceBaseline ?? captureInPlaceGitBaseline
    const commitFn = this.options.commitScoped ?? commitScopedChanges
    const currentSnapshot = await captureFn(checkoutPath).catch(() => null)
    if (!currentSnapshot) {
      if (mode === 'human_commit') {
        throw new WorkInPlaceCommitError(
          'IN_PLACE_COMMIT_FAILED',
          '无法读取当前 Git 工作区状态，原地提交已中止',
          { workId, checkoutPath },
        )
      }
      // Fail closed in `auto` mode on an initialized Git repo: NEVER fall back to
      // `passthrough -> done` when `git status` times out or `.git/index.lock` errors,
      // otherwise uncommitted agent edits would be silently stranded.
      const blockDetail =
        '无法读取当前 Git 工作区状态（可能发生超时或 .git/index.lock 冲突），已暂停自动落库，请人工核对后提交'
      const awaitingTrait: WorkAwaitingInPlaceCommitTraitDto = {
        mode: 'in_place_commit',
        reason: 'hygiene_or_commit_blocked',
        candidatePaths: [],
        preselectedPaths: [],
        disputedFiles: [],
        overlappingPaths: [],
        attributionSource: 'unattributed_dirty',
        dirtyCount: 0,
        autoPassedByReview: currentWork.traits.autoPassedByReview === true,
        blockDetail,
        updatedAt: this.clock.nowIso(),
      }
      const updated = kernel.updateWork(workId, {
        mergeTraits: {
          awaitingLanding: awaitingTrait,
          integrationConflict: null,
          inPlaceApprovedReviewCarryover: null,
        },
        actor,
      })
      const ev = kernel.appendEvent({
        workId,
        runId: lease?.runId ?? null,
        actor,
        type: 'work.integration_awaiting_landing',
        payload: {
          mode: 'in_place_commit',
          reason: 'hygiene_or_commit_blocked',
          candidatePaths: [],
          preselectedPaths: [],
          disputedFiles: [],
          overlappingPaths: [],
          attributionSource: 'unattributed_dirty',
          dirtyCount: 0,
          blockDetail,
        },
      })
      const summaryPrefix =
        currentWork.traits.autoPassedByReview === true ? '独立审查已通过，' : '原地工作区提交受阻，'
      const summary = `${summaryPrefix}无法读取工作区 Git 状态，已暂停自动提交等待人工确认`
      this.options.onLiveExecution?.(workId, {
        state: 'awaiting_landing',
        runId: lease?.runId ?? null,
        sessionId: null,
        roleId: null,
        stage: updated.status,
        stopReason: 'awaiting_landing',
        summary,
        updatedAt: this.clock.nowIso(),
      })
      await this.options.onWorkUpdated?.(updated, [], 'in_place_awaiting_landing')
      return {
        integration: {
          outcome: 'awaiting_landing',
          candidatePaths: [],
          preselectedPaths: [],
          disputedFiles: [],
          overlappingPaths: [],
          message: summary,
        },
        work: updated,
        unlockedWorks: [],
        eventSeq: ev.seq,
      }
    }

    const analysis = analyzeInPlaceAttribution(kernel, currentWork, mountId, lease, currentSnapshot)

    // Explicit human commit path (from WorkItemHomeView / WorkStageDrawer / API)
    if (mode === 'human_commit') {
      let targetPaths: readonly string[]
      if (opts.commitPaths !== undefined) {
        if (opts.commitPaths.length > 500) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'commitPaths exceeds maximum length of 500 entries',
            { workId, count: opts.commitPaths.length },
          )
        }
        const sanitized: string[] = []
        const seen = new Set<string>()
        for (const raw of opts.commitPaths) {
          if (typeof raw !== 'string') {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              'commitPaths entries must be relative path strings',
              { workId },
            )
          }
          const norm = normalizeInPlaceRelPath(raw)
          if (!norm) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid relative path in commitPaths: ${raw.slice(0, 120)}`,
              { workId, path: raw.slice(0, 120) },
            )
          }
          if (analysis.currentDirtyKeys.has(norm) && !seen.has(norm)) {
            seen.add(norm)
            sanitized.push(norm)
          }
        }
        targetPaths = sanitized.sort()
      } else {
        const parsedAwaiting = parseWorkAwaitingLandingTrait(currentWork.traits.awaitingLanding)
        if (parsedAwaiting?.mode === 'in_place_commit') {
          // Strictly honor Tier 2 preselection even when empty ([]): NEVER fall back to
          // `analysis.ownPaths` when all paths are disputed/blocked by hygiene/drift/overlap.
          targetPaths = parsedAwaiting.preselectedPaths.filter((p) =>
            analysis.currentDirtyKeys.has(p),
          )
        } else {
          targetPaths = analysis.ownPaths
        }
      }

      if (targetPaths.length === 0) {
        throw new WorkInPlaceCommitError(
          'IN_PLACE_COMMIT_EMPTY',
          '没有可提交的已修改文件：请至少勾选 1 个当前脏文件，或选择“仅标记完成（不提交）”',
          {
            workId,
            dirtyCount: analysis.currentDirtyKeys.size,
            requestedPaths: opts.commitPaths ?? [],
          },
        )
      }

      const commitMessage = buildDefaultCommitMessage(currentWork, opts.commitMessage)
      const commitRes = await commitFn(checkoutPath, {
        message: commitMessage,
        paths: targetPaths,
        enforceHygieneGate: false,
      })
      if (!commitRes.committed) {
        if (commitRes.reason === 'nothing_to_commit') {
          throw new WorkInPlaceCommitError(
            'IN_PLACE_COMMIT_EMPTY',
            '所选文件当前没有可提交的净变更，请刷新状态或选择“仅标记完成（不提交）”',
            { workId, targetPaths },
          )
        }
        throw new WorkInPlaceCommitError(
          'IN_PLACE_COMMIT_FAILED',
          `原地提交失败：${commitRes.stderr ?? 'git error'}`,
          { workId, targetPaths, stderr: commitRes.stderr },
        )
      }

      const tx = kernel.store.transaction(() => {
        kernel.updateWork(workId, {
          mergeTraits: {
            mergeCommitSha: commitRes.commitSha,
            awaitingLanding: null,
            integrationConflict: null,
            inPlaceApprovedReviewCarryover: null,
          },
          actor,
        })
        const transitioned =
          currentWork.status !== 'done'
            ? kernel.transitionWork(workId, 'done', {
                reason: opts.reason ?? 'human_in_place_committed',
                actor,
              })
            : { work: kernel.requireWork(workId), unlockedWorks: [] as readonly Work[] }
        const ev = kernel.appendEvent({
          workId,
          runId: lease?.runId ?? null,
          actor,
          type: 'work.in_place_committed',
          payload: {
            commitSha: commitRes.commitSha,
            filesCommitted: commitRes.filesCommitted,
            message: commitMessage,
            mode: 'human',
            selectedExplicitPaths: opts.commitPaths !== undefined,
          },
        })
        return {
          work: transitioned.work,
          unlockedWorks: transitioned.unlockedWorks,
          eventSeq: ev.seq,
        }
      })

      this.options.onLiveExecution?.(workId, null)
      await this.options.leaseCoordinator
        .releaseWorkLeases(kernel, workId, {
          cleanupIfClean: true,
          actor,
          reason: 'human_in_place_committed',
        })
        .catch(() => {})
      await this.options.onWorkUpdated?.(tx.work, tx.unlockedWorks, 'human_in_place_committed')
      return {
        integration: {
          outcome: 'committed_in_place',
          mergeCommitSha: commitRes.commitSha,
          message: `已按所选路径提交 ${commitRes.filesCommitted.length} 个文件`,
        },
        work: tx.work,
        unlockedWorks: tx.unlockedWorks,
        eventSeq: tx.eventSeq,
      }
    }

    // =========================================================================
    // Auto mode (`system:auto_pass` / `system:fast_track`) — Tier 0 / Tier 1 / Tier 2
    // =========================================================================

    // 1. Zero-dirty passthrough (read-only research, already committed externally, or only human edited unrelated files)
    if (
      analysis.ownPaths.length === 0 &&
      analysis.undeclaredShellDelta.length === 0 &&
      !analysis.hasUnresolvedSharedDirtySkip
    ) {
      return {
        integration: { outcome: 'passthrough' },
        work: currentWork,
        unlockedWorks: [],
        eventSeq: 0,
      }
    }

    // 2. Tier 1 Post-Review Fallback (bounded <= maxInPlaceAttributionAttempts = 1)
    const needsTier1Attribution =
      analysis.undeclaredShellDelta.length > 0 ||
      (analysis.ownPaths.length === 0 && analysis.hasUnresolvedSharedDirtySkip)
    const rawAttrAttempts = Number(currentWork.traits.inPlaceAttributionAttempts ?? 0)
    const attrAttempts = Number.isFinite(rawAttrAttempts)
      ? Math.max(0, Math.floor(rawAttrAttempts))
      : 0

    if (
      opts.skipTier1Attribution !== true &&
      needsTier1Attribution &&
      attrAttempts < this.maxInPlaceAttributionAttempts &&
      currentWork.autonomy !== 'off' &&
      currentWork.traits.researchOnly !== true &&
      typeof this.options.triggerAttributionTurn === 'function'
    ) {
      const nextAttempt = attrAttempts + 1
      const previousStatus = currentWork.status
      const tier1Reason: 'undeclared_shell_delta' | 'unattributed_shared_dirty' =
        analysis.undeclaredShellDelta.length > 0
          ? 'undeclared_shell_delta'
          : 'unattributed_shared_dirty'
      const undeclaredList =
        analysis.undeclaredShellDelta.length > 0
          ? analysis.undeclaredShellDelta
          : analysis.deltaFromInitialBaseline.length > 0
            ? analysis.deltaFromInitialBaseline
            : [...analysis.currentDirtyKeys].sort().slice(0, 40)

      // Snapshot approved independent review carryover so if Tier 1 does NOT modify any
      // deliverable code files (only deletes temp files / reports delivery_brief_v1),
      // the existing approved review can be reused without spawning a duplicate reviewer!
      const approvedReview = kernel
        .listArtifacts({ workId, kinds: ['review'], freshness: 'fresh', limit: 20 })
        .find((art) => {
          if (art.stage === 'plan_review' || art.l2Detail.reviewPhase === 'plan_review') {
            return false
          }
          const hasReviewerIdentity =
            art.originRoleId === 'reviewer' ||
            (typeof art.l2Detail.reviewerSessionId === 'string' &&
              art.l2Detail.reviewerSessionId.trim().length > 0)
          if (!hasReviewerIdentity) return false
          const v =
            typeof art.l2Detail.verdict === 'string'
              ? art.l2Detail.verdict.trim().toLowerCase()
              : ''
          return v === 'approved' || v === 'okay'
        })
      const carryoverPayload = approvedReview
        ? {
            reviewArtifactId: approvedReview.id,
            preTier1DirtyFingerprints: currentSnapshot.dirtyFingerprints,
            preTier1OwnPaths: analysis.ownPaths,
            reviewedAt: this.clock.nowIso(),
          }
        : null

      const prePersisted = kernel.store.transaction(() => {
        kernel.updateWork(workId, {
          mergeTraits: {
            inPlaceAttributionAttempts: nextAttempt,
            ...(carryoverPayload ? { inPlaceApprovedReviewCarryover: carryoverPayload } : {}),
            awaitingLanding: null,
          },
          actor,
        })
        const transitioned =
          previousStatus !== 'active'
            ? kernel.transitionWork(workId, 'active', {
                reason: `in_place_attribution_attempt_${nextAttempt}`,
                actor,
              })
            : { work: kernel.requireWork(workId), unlockedWorks: [] as readonly Work[] }
        return transitioned.work
      })

      const rawTrigger = await this.options
        .triggerAttributionTurn({
          kernel,
          work: prePersisted,
          lease,
          attempt: nextAttempt,
          maxAttempts: this.maxInPlaceAttributionAttempts,
          reason: tier1Reason,
          undeclaredPaths: undeclaredList,
          explicitPaths: analysis.ownPaths,
          peerWorks: analysis.activePeerWorks,
        })
        .catch(() => false)

      const triggered =
        typeof rawTrigger === 'boolean' ? rawTrigger : rawTrigger.ok === true
      const triggeredRunId =
        typeof rawTrigger === 'object' && rawTrigger !== null && rawTrigger.runId
          ? rawTrigger.runId
          : (lease?.runId ?? null)
      const triggeredSessionId =
        typeof rawTrigger === 'object' && rawTrigger !== null && rawTrigger.sessionId
          ? rawTrigger.sessionId
          : null

      if (triggered) {
        const ev = kernel.appendEvent({
          workId,
          runId: triggeredRunId,
          actor,
          type: 'work.in_place_attribution_triggered',
          payload: {
            reason: tier1Reason,
            undeclaredPaths: undeclaredList,
            explicitPaths: analysis.ownPaths,
            attempt: nextAttempt,
            maxAttempts: this.maxInPlaceAttributionAttempts,
          },
        })
        const runStillRunning =
          typeof rawTrigger === 'object' && rawTrigger !== null && rawTrigger.runId
            ? kernel.getRun(rawTrigger.runId)?.status === 'running'
            : true
        if (runStillRunning) {
          this.options.onLiveExecution?.(workId, {
            state: 'running',
            runId: triggeredRunId,
            sessionId: triggeredSessionId,
            roleId: 'orchestrator',
            stage: 'active',
            stopReason: null,
            summary: `检测到未归因工作区改动，已唤醒执行代理清理临时文件并确认交付清单 (${nextAttempt}/${this.maxInPlaceAttributionAttempts})`,
            updatedAt: this.clock.nowIso(),
          })
        }
        const latestWork = kernel.requireWork(workId)
        await this.options.onWorkUpdated?.(latestWork, [], 'in_place_attribution_triggered')
        return {
          integration: {
            outcome: 'attribution_triggered',
            attempts: nextAttempt,
            message: `已触发工作区文件级归因与清脏回合 (${nextAttempt}/${this.maxInPlaceAttributionAttempts})`,
          },
          work: latestWork,
          unlockedWorks: [],
          eventSeq: ev.seq,
        }
      }

      // Roll back speculative active transition if wakeup failed
      kernel.store.transaction(() => {
        kernel.updateWork(workId, {
          mergeTraits: {
            inPlaceAttributionAttempts: attrAttempts,
            inPlaceApprovedReviewCarryover: null,
          },
          actor,
        })
        const afterFail = kernel.requireWork(workId)
        if (previousStatus !== 'active' && afterFail.status === 'active') {
          kernel.transitionWork(workId, previousStatus, {
            reason: 'in_place_attribution_trigger_failed',
            actor,
          })
        }
      })
    }

    // 3. Tier 0 Five-Lock Check & Automatic Scoped Commit (0 Token)
    const hygieneBlockedFiles = new Map<string, string>()
    let hygieneOrCommitBlockDetail: string | undefined

    // Hard Locks B & C MUST fail closed when either safety snapshot is missing (e.g., direct
    // session bind without prior lease or transient git status failure at lease/review time).
    const missingSafetyLock =
      analysis.missingInitialBaseline || analysis.missingRunEndFingerprints

    const allTier0LocksClean =
      analysis.ownPaths.length > 0 &&
      !missingSafetyLock &&
      analysis.undeclaredShellDelta.length === 0 &&
      analysis.preExistingDirty.length === 0 &&
      analysis.peerOverlap.length === 0 &&
      analysis.postRunDrifted.length === 0 &&
      !analysis.blindPeerUnverified

    if (allTier0LocksClean) {
      const commitMessage = buildDefaultCommitMessage(currentWork, opts.commitMessage)
      this.options.onLiveExecution?.(workId, {
        state: 'integrating',
        runId: lease?.runId ?? null,
        sessionId: null,
        roleId: null,
        stage: currentWork.status,
        stopReason: null,
        summary: `正在隔离提交本事项 ${analysis.ownPaths.length} 个归属文件…`,
        updatedAt: this.clock.nowIso(),
      })

      const commitRes = await commitFn(checkoutPath, {
        message: commitMessage,
        paths: analysis.ownPaths,
        enforceHygieneGate: true,
      })

      if (commitRes.committed) {
        const tx = kernel.store.transaction(() => {
          kernel.updateWork(workId, {
            mergeTraits: {
              mergeCommitSha: commitRes.commitSha,
              awaitingLanding: null,
              integrationConflict: null,
              inPlaceApprovedReviewCarryover: null,
            },
            actor,
          })
          const transitioned =
            currentWork.status !== 'done'
              ? kernel.transitionWork(workId, 'done', {
                  reason: opts.reason ?? 'in_place_auto_committed',
                  actor,
                })
              : { work: kernel.requireWork(workId), unlockedWorks: [] as readonly Work[] }
          const ev = kernel.appendEvent({
            workId,
            runId: lease?.runId ?? null,
            actor,
            type: 'work.in_place_committed',
            payload: {
              commitSha: commitRes.commitSha,
              filesCommitted: commitRes.filesCommitted,
              message: commitMessage,
              mode: 'auto',
              attributionSource: analysis.attributionSource,
            },
          })
          return {
            work: transitioned.work,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: ev.seq,
          }
        })

        this.options.onLiveExecution?.(workId, null)
        await this.options.leaseCoordinator
          .releaseWorkLeases(kernel, workId, {
            cleanupIfClean: true,
            actor,
            reason: 'in_place_auto_committed',
          })
          .catch(() => {})
        await this.options.onWorkUpdated?.(tx.work, tx.unlockedWorks, 'in_place_auto_committed')
        return {
          integration: {
            outcome: 'committed_in_place',
            mergeCommitSha: commitRes.commitSha,
            message:
              actor === 'human'
                ? `已隔离提交 ${commitRes.filesCommitted.length} 个归属文件`
                : `已自动隔离提交 ${commitRes.filesCommitted.length} 个归属文件`,
          },
          work: tx.work,
          unlockedWorks: tx.unlockedWorks,
          eventSeq: tx.eventSeq,
        }
      }

      if (commitRes.reason === 'nothing_to_commit') {
        return {
          integration: { outcome: 'passthrough' },
          work: currentWork,
          unlockedWorks: [],
          eventSeq: 0,
        }
      }

      // Hygiene or git error -> fall through cleanly into Tier 2 with exact findings.
      // Fail closed: if any non-commit-format finding cannot be mapped cleanly to a file in
      // `currentDirtyKeys` (or on generic `git_error`), dispute ALL `ownPaths` so nothing
      // leaks into default `preselectedPaths`.
      hygieneOrCommitBlockDetail =
        commitRes.stderr?.trim() ||
        (commitRes.reason === 'hygiene_blocked'
          ? '暂存区命中敏感内容或提交说明规范拦截'
          : '自动隔离提交失败，请人工核对后提交')
      const findings = commitRes.findings ?? []
      let hasUnmappedFileBlock = commitRes.reason !== 'hygiene_blocked'
      let sawNonFormatFinding = false
      for (const finding of findings) {
        if (finding.rule === 'commit-format') continue
        sawNonFormatFinding = true
        const norm = normalizeInPlaceRelPath(finding.file)
        if (norm && analysis.currentDirtyKeys.has(norm)) {
          if (!hygieneBlockedFiles.has(norm)) {
            hygieneBlockedFiles.set(norm, finding.message)
          }
        } else {
          hasUnmappedFileBlock = true
        }
      }
      if (commitRes.reason === 'hygiene_blocked' && !sawNonFormatFinding && findings.length === 0) {
        hasUnmappedFileBlock = true
      }
      if (hasUnmappedFileBlock) {
        for (const p of analysis.ownPaths) {
          if (!hygieneBlockedFiles.has(p)) {
            hygieneBlockedFiles.set(p, hygieneOrCommitBlockDetail)
          }
        }
      }
    }

    // 4. Tier 2 Smart Preselection (`awaiting_landing`, `mode: 'in_place_commit'`)
    const disputedByPath = new Map<string, WorkInPlaceDisputedFileDto>()
    const markDisputed = (path: string, reason: WorkInPlaceDisputeReason, detail?: string): void => {
      if (!disputedByPath.has(path)) {
        disputedByPath.set(path, {
          path,
          reason,
          ...(detail ? { detail } : {}),
        })
      }
    }

    // Priority order: hygiene_blocked > post_run_drift > peer_work_overlap > pre_existing_dirty > unverified_shared_dirty
    for (const [path, detail] of hygieneBlockedFiles) {
      markDisputed(path, 'hygiene_blocked', detail)
    }
    for (const path of analysis.postRunDrifted) {
      markDisputed(path, 'post_run_drift', '审查阶段文件指纹已变化，疑似存在新编辑')
    }
    for (const path of analysis.peerOverlap) {
      const peerLabel = analysis.peerOverlapOwnerByPath.get(path)
      markDisputed(
        path,
        'peer_work_overlap',
        peerLabel ? `与并发事项 ${peerLabel} 共同触达此文件` : '与同仓并发事项存在同文件混改',
      )
    }
    for (const path of analysis.preExistingDirty) {
      markDisputed(path, 'pre_existing_dirty', '任务启动前工作区已存在未提交改动')
    }
    if (missingSafetyLock) {
      const lockDetail =
        analysis.missingInitialBaseline && analysis.missingRunEndFingerprints
          ? '缺少任务启动基线与审阅期指纹锁，无法自动确认文件未被混改，请人工核对勾选'
          : analysis.missingInitialBaseline
            ? '缺少任务启动前工作区基线快照，无法自动排除运行前脏改动，请人工核对勾选'
            : '缺少审阅前文件指纹锁，无法自动排除审阅期外部修改，请人工核对勾选'
      for (const path of analysis.ownPaths) {
        markDisputed(path, 'unverified_shared_dirty', lockDetail)
      }
    }
    if (analysis.blindPeerUnverified) {
      const verifiedSet = new Set(analysis.verifiedPaths)
      for (const path of analysis.ownPaths) {
        if (!verifiedSet.has(path)) {
          markDisputed(path, 'unverified_shared_dirty', '存在未记录路径的并发事项，请核实此声明文件归属')
        }
      }
    }
    for (const path of analysis.undeclaredShellDelta) {
      markDisputed(path, 'unverified_shared_dirty', 'Shell 执行产生的新增脏文件未在交付摘要中声明')
    }

    const disputedFiles: WorkInPlaceDisputedFileDto[] = [...disputedByPath.values()].sort((a, b) =>
      a.path.localeCompare(b.path),
    )

    let candidatePaths: string[]
    let preselectedPaths: string[]

    if (analysis.ownPaths.length > 0 || analysis.undeclaredShellDelta.length > 0) {
      const candidateSet = new Set<string>([
        ...analysis.ownPaths,
        ...analysis.undeclaredShellDelta,
        ...disputedByPath.keys(),
      ])
      candidatePaths = [...candidateSet].filter((p) => analysis.currentDirtyKeys.has(p)).sort()
      preselectedPaths = analysis.ownPaths.filter((p) => !disputedByPath.has(p))
    } else {
      // Completely unattributed shared dirty tree -> expose current dirty files as unverified, 0 preselected
      const allDirty = [...analysis.currentDirtyKeys].sort().slice(0, 200)
      for (const p of allDirty) {
        markDisputed(p, 'unverified_shared_dirty', '共享工作区脏文件缺少路径归因，请手动勾选确认')
      }
      disputedFiles.splice(
        0,
        disputedFiles.length,
        ...[...disputedByPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
      )
      candidatePaths = allDirty
      preselectedPaths = []
    }

    const awaitingReason: WorkInPlaceAwaitingReason = hygieneOrCommitBlockDetail
      ? 'hygiene_or_commit_blocked'
      : analysis.postRunDrifted.length > 0
        ? 'post_run_drift'
        : analysis.preExistingDirty.length > 0 || analysis.peerOverlap.length > 0
          ? 'mixed_file_overlap'
          : analysis.blindPeerUnverified ||
              analysis.undeclaredShellDelta.length > 0 ||
              missingSafetyLock
            ? 'ambiguous_shared_dirty_attribution'
            : 'unattributed_shared_dirty'

    const overlappingPaths = [
      ...new Set([...analysis.preExistingDirty, ...analysis.peerOverlap]),
    ].sort()

    const summaryPrefix =
      currentWork.traits.autoPassedByReview === true ? '独立审查已通过，' : '原地工作区存在未提交改动，'
    const summary =
      awaitingReason === 'hygiene_or_commit_blocked'
        ? `${summaryPrefix}自动提交被安全门禁拦截（${hygieneOrCommitBlockDetail?.slice(0, 120) ?? '请检查暂存内容'}）`
        : awaitingReason === 'post_run_drift'
          ? `${summaryPrefix}检测到 ${analysis.postRunDrifted.length} 个文件在审阅期间发生新改动，已预选 ${preselectedPaths.length} 个纯净文件待确认`
          : awaitingReason === 'mixed_file_overlap'
            ? `${summaryPrefix}存在 ${overlappingPaths.length} 个同文件混改，已预选 ${preselectedPaths.length} 个纯净文件待确认`
            : awaitingReason === 'ambiguous_shared_dirty_attribution'
              ? `${summaryPrefix}工作区存在未声明或待核实改动，已预选 ${preselectedPaths.length} 个纯净文件待确认`
              : `${summaryPrefix}共享工作区存在 ${analysis.currentDirtyKeys.size} 个未归因脏文件，请确认提交清单`

    const awaitingTrait: WorkAwaitingInPlaceCommitTraitDto = {
      mode: 'in_place_commit',
      reason: awaitingReason,
      candidatePaths,
      preselectedPaths,
      disputedFiles,
      overlappingPaths,
      attributionSource: analysis.attributionSource,
      dirtyCount: analysis.currentDirtyKeys.size,
      autoPassedByReview: currentWork.traits.autoPassedByReview === true,
      ...(hygieneOrCommitBlockDetail ? { blockDetail: hygieneOrCommitBlockDetail } : {}),
      updatedAt: this.clock.nowIso(),
    }

    const updated = kernel.updateWork(workId, {
      mergeTraits: {
        awaitingLanding: awaitingTrait,
        integrationConflict: null,
        inPlaceApprovedReviewCarryover: null,
      },
      actor,
    })
    const ev = kernel.appendEvent({
      workId,
      runId: lease?.runId ?? null,
      actor,
      type: 'work.integration_awaiting_landing',
      payload: {
        mode: 'in_place_commit',
        reason: awaitingReason,
        candidatePaths,
        preselectedPaths,
        disputedFiles,
        overlappingPaths,
        attributionSource: analysis.attributionSource,
        dirtyCount: analysis.currentDirtyKeys.size,
        ...(hygieneOrCommitBlockDetail ? { blockDetail: hygieneOrCommitBlockDetail } : {}),
      },
    })
    this.options.onLiveExecution?.(workId, {
      state: 'awaiting_landing',
      runId: lease?.runId ?? null,
      sessionId: null,
      roleId: null,
      stage: updated.status,
      stopReason: 'awaiting_landing',
      summary,
      updatedAt: this.clock.nowIso(),
    })
    await this.options.onWorkUpdated?.(updated, [], 'in_place_awaiting_landing')
    return {
      integration: {
        outcome: 'awaiting_landing',
        candidatePaths,
        preselectedPaths,
        disputedFiles,
        overlappingPaths,
        message: summary,
      },
      work: updated,
      unlockedWorks: [],
      eventSeq: ev.seq,
    }
  }

  private async executeSerializedLanding(
    kernel: WorkKernel,
    workId: WorkId,
    mountId: string,
    mainRepoRoot: string,
    opts: EnqueueWorkLandingOptions,
  ): Promise<EnqueueWorkLandingResult> {
    const actor = opts.actor ?? 'system:refinery'
    const currentWork = kernel.requireWork(workId)
    if (currentWork.status === 'done') {
      return {
        integration: {
          outcome: 'landed',
          mergeCommitSha:
            typeof currentWork.traits.mergeCommitSha === 'string'
              ? currentWork.traits.mergeCommitSha
              : null,
          targetBranch:
            typeof currentWork.traits.integratedBranch === 'string'
              ? currentWork.traits.integratedBranch
              : null,
        },
        work: currentWork,
        unlockedWorks: [],
        eventSeq: 0,
      }
    }

    const activeLeases = kernel.listLeases({ workId, status: 'active', limit: 20 })
    const lease =
      activeLeases.find((l) => l.access === 'read_write' && l.isolationKind === 'git_worktree') ??
      null
    if (!lease) {
      return {
        integration: { outcome: 'passthrough' },
        work: currentWork,
        unlockedWorks: [],
        eventSeq: 0,
      }
    }

    // Human explicitly chose to keep isolated branch only without landing into target branch
    if (opts.keepBranchOnly === true) {
      const tx = kernel.store.transaction(() => {
        kernel.updateWork(workId, {
          mergeTraits: {
            awaitingLanding: null,
            integrationConflict: null,
            verifiedContractTargetSha: null,
            integrationAttempts: 0,
          },
          actor,
        })
        const transitioned =
          currentWork.status !== 'done'
            ? kernel.transitionWork(workId, 'done', {
                reason: opts.reason ?? 'approved_keep_branch_only',
                actor,
              })
            : { work: kernel.requireWork(workId), unlockedWorks: [] as readonly Work[] }
        const ev = kernel.appendEvent({
          workId,
          runId: lease.runId,
          actor,
          type: 'work.integration_kept_branch',
          payload: {
            leaseId: lease.id,
            branch: lease.refName,
            checkoutPath: lease.checkoutPath,
          },
        })
        return {
          work: transitioned.work,
          unlockedWorks: transitioned.unlockedWorks,
          eventSeq: ev.seq,
        }
      })
      this.options.onLiveExecution?.(workId, null)
      await this.options.leaseCoordinator
        .releaseWorkLeases(kernel, workId, {
          cleanupIfClean: false,
          deleteBranch: false,
          actor,
          reason: 'approved_keep_branch_only',
        })
        .catch(() => {})
      await this.options.onWorkUpdated?.(
        tx.work,
        tx.unlockedWorks,
        'approved_keep_branch_only',
      )
      return {
        integration: {
          outcome: 'kept_branch',
          targetBranch: lease.refName,
          message: '已确认通过并保留隔离分支',
        },
        work: tx.work,
        unlockedWorks: tx.unlockedWorks,
        eventSeq: tx.eventSeq,
      }
    }

    const repoRoot =
      typeof lease.metadata.repoRoot === 'string' && lease.metadata.repoRoot.trim()
        ? lease.metadata.repoRoot.trim()
        : mainRepoRoot

    const resolveTarget = this.options.resolveTargetBranch ?? resolveDefaultTargetBranch
    const fallbackBranch = await resolveTarget(repoRoot).catch(() => null)
    const targetBranch = resolveTargetBranchFromLease(lease, fallbackBranch) ?? 'main'
    const rawLeaseBase = lease.baseRef?.trim() ?? ''
    const baseCommitFromMeta =
      typeof lease.metadata.baseCommitSha === 'string' && lease.metadata.baseCommitSha.trim()
        ? lease.metadata.baseCommitSha.trim()
        : ''
    const baseRef =
      baseCommitFromMeta ||
      (rawLeaseBase && rawLeaseBase !== 'HEAD' ? rawLeaseBase : '') ||
      targetBranch
    const commitMessage = buildDefaultCommitMessage(currentWork, opts.commitMessage)

    this.options.onLiveExecution?.(workId, {
      state: 'integrating',
      runId: lease.runId,
      sessionId: null,
      roleId: null,
      stage: currentWork.status,
      stopReason: null,
      summary: `正在将隔离分支合入 ${targetBranch}…`,
      updatedAt: this.clock.nowIso(),
    })

    const squashAndRebaseFn = this.options.squashAndRebase ?? squashAndRebaseOntoTarget
    const prep = await squashAndRebaseFn(lease.checkoutPath, {
      baseRef,
      targetBranch,
      commitMessage,
    })

    if (!prep.ok) {
      return this.handleConflictOrDriftFailure({
        kernel,
        work: currentWork,
        lease,
        mountId,
        targetBranch,
        conflictPaths: prep.conflicts,
        driftPaths: [],
        reason: 'merge_conflict',
        stderr: prep.stderr,
        actor,
        skipAutoRebase: opts.skipAutoRebase === true,
      })
    }

    // When `prep.empty === true`, the isolated branch has zero net changes relative to
    // `targetBranch` (e.g. already fast-forward merged or cherry-picked onto main). Short-circuit
    // past the shared contract drift radar & typecheck since zero bytes will land on `targetBranch`.
    let driftedPaths: readonly string[] = []
    if (!prep.empty) {
      // 0-Token Shared Contract Anchor Drift Radar: anchor strictly to the last VERIFIED
      // target commit SHA (`traits.verifiedContractTargetSha`, persisted ONLY after
      // `verifyContractDrift` succeeds) or the lease's initial `baseCommitSha`. Never let
      // an unverified rebase advance the drift baseline and bypass `verifyContractDrift`!
      const verifiedTargetSha =
        typeof currentWork.traits.verifiedContractTargetSha === 'string' &&
        currentWork.traits.verifiedContractTargetSha.trim().length > 0
          ? currentWork.traits.verifiedContractTargetSha.trim()
          : null
      const leaseBaseSha =
        typeof lease.metadata.baseCommitSha === 'string' &&
        lease.metadata.baseCommitSha.trim().length > 0
          ? lease.metadata.baseCommitSha.trim()
          : null
      const driftBaseRef = verifiedTargetSha ?? leaseBaseSha ?? prep.mergeBaseSha ?? baseRef
      // Pin the exact target commit SHA that `squashAndRebase` anchored onto BEFORE running
      // drift detection / async `verifyContractDrift`. Never re-read floating `refs/heads/<targetBranch>`
      // after `verifyContractDrift` finishes (avoids TOCTOU advancing `verifiedContractTargetSha`
      // to an unverified concurrent commit on `targetBranch`).
      const pinnedTargetSha =
        prep.targetHeadSha ??
        (await resolveGitRefSha(repoRoot, `refs/heads/${targetBranch}`).catch(() => null)) ??
        (await resolveGitRefSha(repoRoot, targetBranch).catch(() => null))
      const driftTargetRef = pinnedTargetSha ?? targetBranch
      const driftFn = this.options.detectContractDrift ?? detectSharedContractDrift
      const drift = await driftFn(repoRoot, driftBaseRef, driftTargetRef).catch(() => ({
        drifted: false,
        driftedPaths: [] as readonly string[],
        allChangedPaths: [] as readonly string[],
      }))
      driftedPaths = drift.driftedPaths
      if (drift.drifted) {
        kernel.appendEvent({
          workId,
          runId: lease.runId,
          actor,
          type: 'work.integration_contract_drift',
          payload: {
            baseRef: driftBaseRef,
            targetBranch,
            ...(pinnedTargetSha ? { targetHeadSha: pinnedTargetSha } : {}),
            driftedPaths: drift.driftedPaths,
          },
        })
        const verified =
          typeof this.options.verifyContractDrift === 'function'
            ? await this.options
                .verifyContractDrift(lease.checkoutPath, drift.driftedPaths, {
                  repoRoot,
                  targetBranch,
                  workId,
                })
                .catch((err) => ({
                  ok: false,
                  summary: err instanceof Error ? err.message : String(err),
                }))
            : {
                ok: false,
                summary: `Shared contract anchors changed on ${targetBranch} (${drift.driftedPaths.slice(0, 3).join(', ')}); incremental re-verification required before landing`,
              }
        if (!verified.ok) {
          return this.handleConflictOrDriftFailure({
            kernel,
            work: currentWork,
            lease,
            mountId,
            targetBranch,
            conflictPaths: [],
            driftPaths: drift.driftedPaths,
            reason: 'contract_drift_failed',
            stderr: verified.summary,
            actor,
            skipAutoRebase: opts.skipAutoRebase === true,
          })
        }
        if (pinnedTargetSha) {
          kernel.updateWork(workId, {
            mergeTraits: { verifiedContractTargetSha: pinnedTargetSha },
            actor,
          })
        }
      }
    }

    // Fast-forward target branch in mainRepoRoot (skipping if branch had zero net diff)
    let mergeCommitSha: string | null = prep.commitSha
    let landMethod: 'ff_merge' | 'update_ref' | 'empty' = 'empty'

    if (!prep.empty) {
      const ffFn = this.options.fastForwardTarget ?? fastForwardTargetBranch
      const land = await ffFn(repoRoot, {
        targetBranch,
        sourceCommitSha: prep.commitSha,
        changedPaths: prep.changedPaths,
      })

      if (!land.landed) {
        if (land.reason === 'main_dirty_overlap') {
          const overlappingPaths = land.overlappingPaths ?? []
          const summary = `主工作区存在未提交的重叠改动（${overlappingPaths.slice(0, 3).join(', ')}），请保存或提交后重试合入`
          const updated = kernel.updateWork(workId, {
            mergeTraits: {
              awaitingLanding: {
                targetBranch,
                overlappingPaths,
                updatedAt: this.clock.nowIso(),
              },
              integrationConflict: null,
            },
            actor,
          })
          const ev = kernel.appendEvent({
            workId,
            runId: lease.runId,
            actor,
            type: 'work.integration_awaiting_landing',
            payload: {
              targetBranch,
              overlappingPaths,
              sourceCommitSha: prep.commitSha,
            },
          })
          this.options.onLiveExecution?.(workId, {
            state: 'awaiting_landing',
            runId: lease.runId,
            sessionId: null,
            roleId: null,
            stage: updated.status,
            stopReason: 'awaiting_landing',
            summary,
            updatedAt: this.clock.nowIso(),
          })
          await this.options.onWorkUpdated?.(updated, [], 'integration_awaiting_landing')
          return {
            integration: {
              outcome: 'awaiting_landing',
              targetBranch,
              overlappingPaths,
              driftPaths: driftedPaths,
              message: summary,
            },
            work: updated,
            unlockedWorks: [],
            eventSeq: ev.seq,
          }
        }

        return this.handleConflictOrDriftFailure({
          kernel,
          work: currentWork,
          lease,
          mountId,
          targetBranch,
          conflictPaths: [],
          driftPaths: driftedPaths,
          reason: 'merge_conflict',
          stderr: land.stderr ?? 'Target branch could not fast-forward',
          actor,
          skipAutoRebase: opts.skipAutoRebase === true,
        })
      }

      mergeCommitSha = land.mergeCommitSha
      landMethod = land.method
    }

    // Target branch advancement confirmed -> commit ledger transition, then host-owned detach + cleanup!
    const tx = kernel.store.transaction(() => {
      kernel.updateWork(workId, {
        mergeTraits: {
          mergeCommitSha,
          integratedBranch: targetBranch,
          awaitingLanding: null,
          integrationConflict: null,
          verifiedContractTargetSha: null,
          integrationAttempts: 0,
        },
        actor,
      })
      const transitioned =
        currentWork.status !== 'done'
          ? kernel.transitionWork(workId, 'done', {
              reason: opts.reason ?? 'integration_landed',
              actor,
            })
          : { work: kernel.requireWork(workId), unlockedWorks: [] as readonly Work[] }
      const ev = kernel.appendEvent({
        workId,
        runId: lease.runId,
        actor,
        type: 'work.integration_landed',
        payload: {
          targetBranch,
          mergeCommitSha,
          method: landMethod,
          changedPaths: prep.changedPaths,
          rebased: prep.rebased,
          driftedPaths,
        },
      })
      return {
        work: transitioned.work,
        unlockedWorks: transitioned.unlockedWorks,
        eventSeq: ev.seq,
      }
    })

    if (!prep.empty && prep.changedPaths.length > 0) {
      this.recentLandedByMount.set(
        mountId,
        `${tx.work.id} (${tx.work.title.slice(0, 48)}) landed on ${targetBranch} [${(mergeCommitSha ?? '').slice(0, 8)}]: ${prep.changedPaths.slice(0, 6).join(', ')}`,
      )
    }

    this.options.onLiveExecution?.(workId, null)

    // Host exclusive cleanup order: detach/re-anchor sessions -> removeWorktree(deleteBranch: true) -> release lease
    await this.options.leaseCoordinator
      .releaseWorkLeases(kernel, workId, {
        cleanupIfClean: true,
        deleteBranch: true,
        detachCheckoutSessions: this.options.detachCheckoutSessions,
        actor,
        reason: 'integration_landed',
      })
      .catch(() => {})

    await this.options.onWorkUpdated?.(tx.work, tx.unlockedWorks, 'integration_landed')

    return {
      integration: {
        outcome: 'landed',
        mergeCommitSha,
        targetBranch,
        ...(driftedPaths.length > 0 ? { driftPaths: driftedPaths } : {}),
        message: prep.empty
          ? `分支改动已全部合入 ${targetBranch}${mergeCommitSha ? ` (${mergeCommitSha.slice(0, 8)})` : ''}，已归档并清理隔离环境`
          : `已合入 ${targetBranch}${mergeCommitSha ? ` (${mergeCommitSha.slice(0, 8)})` : ''}`,
      },
      work: tx.work,
      unlockedWorks: tx.unlockedWorks,
      eventSeq: tx.eventSeq,
    }
  }

  private async handleConflictOrDriftFailure(input: {
    readonly kernel: WorkKernel
    readonly work: Work
    readonly lease: ExecutionLease
    readonly mountId: string
    readonly targetBranch: string
    readonly conflictPaths: readonly string[]
    readonly driftPaths: readonly string[]
    readonly reason: 'merge_conflict' | 'contract_drift_failed'
    readonly stderr?: string
    readonly actor: string
    readonly skipAutoRebase: boolean
  }): Promise<EnqueueWorkLandingResult> {
    const {
      kernel,
      work,
      lease,
      mountId,
      targetBranch,
      conflictPaths,
      driftPaths,
      reason,
      stderr,
      actor,
      skipAutoRebase,
    } = input
    const rawAttempts = Number(work.traits.integrationAttempts ?? 0)
    const attempts = Number.isFinite(rawAttempts) ? Math.max(0, Math.floor(rawAttempts)) : 0
    const card = kernel.buildWorkCard(work.id)
    const isHighRiskOrIrreversible =
      card.l1.risk === 'high' ||
      card.l1.risk === 'critical' ||
      !card.l1.reversible ||
      card.l1.intentionalFriction

    const canAutoRebase =
      !skipAutoRebase &&
      attempts < this.maxAutoAttempts &&
      work.autonomy !== 'off' &&
      !isHighRiskOrIrreversible &&
      typeof this.options.triggerRebaseTurn === 'function'

    if (canAutoRebase) {
      const nextAttempt = attempts + 1
      const previousStatus = work.status
      // Persist attempt counter & active transition BEFORE waking the session so a fast
      // agent turn never races with stale `integrationAttempts` or `review` status.
      const prePersisted = kernel.store.transaction(() => {
        kernel.updateWork(work.id, {
          mergeTraits: {
            integrationAttempts: nextAttempt,
            integrationConflict: {
              targetBranch,
              conflictPaths,
              driftPaths,
              attempts: nextAttempt,
              reason,
            },
          },
          actor,
        })
        const transitioned =
          previousStatus !== 'active'
            ? kernel.transitionWork(work.id, 'active', {
                reason: `integration_rebase_attempt_${nextAttempt}`,
                actor,
              })
            : { work: kernel.requireWork(work.id), unlockedWorks: [] as readonly Work[] }
        return transitioned.work
      })

      const rawTrigger = await this.options
        .triggerRebaseTurn!({
          kernel,
          work: prePersisted,
          lease,
          targetBranch,
          conflictPaths,
          driftPaths,
          attempt: nextAttempt,
          maxAttempts: this.maxAutoAttempts,
          recentLandedSummary: this.recentLandedByMount.get(mountId) ?? null,
          reason,
        })
        .catch(() => false)

      const triggered =
        typeof rawTrigger === 'boolean' ? rawTrigger : rawTrigger.ok === true
      const triggeredRunId =
        typeof rawTrigger === 'object' && rawTrigger !== null && rawTrigger.runId
          ? rawTrigger.runId
          : lease.runId
      const triggeredSessionId =
        typeof rawTrigger === 'object' && rawTrigger !== null && rawTrigger.sessionId
          ? rawTrigger.sessionId
          : null

      if (triggered) {
        const ev = kernel.appendEvent({
          workId: work.id,
          runId: triggeredRunId,
          actor,
          type: 'work.integration_rebase_triggered',
          payload: {
            targetBranch,
            conflictPaths,
            driftPaths,
            attempt: nextAttempt,
            maxAttempts: this.maxAutoAttempts,
            reason,
          },
        })

        // Only publish running liveExecution if the triggered Run has not already settled
        // synchronously during `await triggerRebaseTurn(...)` (prevents stale overwrites).
        const runStillRunning =
          typeof rawTrigger === 'object' && rawTrigger !== null && rawTrigger.runId
            ? kernel.getRun(rawTrigger.runId)?.status === 'running'
            : true
        if (runStillRunning) {
          this.options.onLiveExecution?.(work.id, {
            state: 'running',
            runId: triggeredRunId,
            sessionId: triggeredSessionId,
            roleId: 'orchestrator',
            stage: 'active',
            stopReason: null,
            summary:
              reason === 'contract_drift_failed'
                ? `主干 ${targetBranch} 共享契约有更新，已唤醒执行代理在隔离环境重验适配 (${nextAttempt}/${this.maxAutoAttempts})`
                : `合入 ${targetBranch} 存在冲突，已唤醒执行代理在隔离环境变基重测 (${nextAttempt}/${this.maxAutoAttempts})`,
            updatedAt: this.clock.nowIso(),
          })
        }
        const latestWork = kernel.requireWork(work.id)
        await this.options.onWorkUpdated?.(latestWork, [], 'integration_rebase_triggered')
        return {
          integration: {
            outcome: 'rebase_triggered',
            targetBranch,
            conflictPaths,
            driftPaths,
            attempts: nextAttempt,
            message: `已触发隔离变基与重测 (${nextAttempt}/${this.maxAutoAttempts})`,
          },
          work: latestWork,
          unlockedWorks: [],
          eventSeq: ev.seq,
        }
      }

      // Roll back speculative active transition & attempt increment if session wakeup failed.
      kernel.store.transaction(() => {
        kernel.updateWork(work.id, {
          mergeTraits: { integrationAttempts: attempts },
          actor,
        })
        const afterFail = kernel.requireWork(work.id)
        if (previousStatus !== 'active' && afterFail.status === 'active') {
          kernel.transitionWork(work.id, previousStatus, {
            reason: 'integration_rebase_trigger_failed',
            actor,
          })
        }
      })
    }

    const summary =
      reason === 'contract_drift_failed'
        ? `主干契约漂移导致增量校验失败（${driftPaths.slice(0, 3).join(', ')}），需人工介入`
        : conflictPaths.length > 0
          ? `与 ${targetBranch} 存在合并冲突（${conflictPaths.slice(0, 3).join(', ')}），已保留隔离环境现场`
          : `无法自动快进合入 ${targetBranch}${stderr ? `：${stderr.slice(0, 120)}` : ''}`

    const updated = kernel.updateWork(work.id, {
      mergeTraits: {
        integrationConflict: {
          targetBranch,
          conflictPaths,
          driftPaths,
          attempts,
          reason,
          summary,
          stderr: stderr ? stderr.slice(0, 400) : null,
          updatedAt: this.clock.nowIso(),
        },
        awaitingLanding: null,
      },
      actor,
    })
    const ev = kernel.appendEvent({
      workId: work.id,
      runId: lease.runId,
      actor,
      type: 'work.integration_conflict',
      payload: {
        targetBranch,
        conflictPaths,
        driftPaths,
        attempts,
        reason,
        stderr: stderr ? stderr.slice(0, 400) : null,
      },
    })
    this.options.onLiveExecution?.(work.id, {
      state: 'merge_conflict',
      runId: lease.runId,
      sessionId: null,
      roleId: null,
      stage: updated.status,
      stopReason: 'merge_conflict',
      summary,
      updatedAt: this.clock.nowIso(),
    })
    await this.options.onWorkUpdated?.(updated, [], 'integration_conflict')
    return {
      integration: {
        outcome: 'merge_conflict',
        targetBranch,
        conflictPaths,
        driftPaths,
        attempts,
        message: summary,
      },
      work: updated,
      unlockedWorks: [],
      eventSeq: ev.seq,
    }
  }
}
