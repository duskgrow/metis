import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  WorkIntegrationOutcomeDto,
  WorkLiveExecutionDto,
} from '@metis/protocol'
import {
  type Clock,
  createSystemClock,
  type ExecutionLease,
  type RunId,
  type Work,
  type WorkId,
  type WorkKernel,
} from '@metis/work-core'
import {
  detectSharedContractDrift,
  type SharedContractDriftResult,
} from './work-auto-deps.ts'
import type { WorkLeaseCoordinator } from './work-leases.ts'
import {
  fastForwardTargetBranch,
  isValidGitBranchName,
  resolveDefaultTargetBranch,
  resolveGitRefSha,
  squashAndRebaseOntoTarget,
  type FastForwardTargetBranchOptions,
  type FastForwardTargetBranchResult,
  type SquashAndRebaseOptions,
  type SquashAndRebaseResult,
} from './workspace-git.ts'

export const MAX_AUTO_INTEGRATION_ATTEMPTS = 2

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
}

export interface EnqueueWorkLandingOptions {
  readonly actor?: string
  readonly reason?: string
  readonly commitMessage?: string
  readonly keepBranchOnly?: boolean
  readonly skipAutoRebase?: boolean
}

export interface EnqueueWorkLandingResult {
  readonly integration: WorkIntegrationOutcomeDto
  readonly work: Work
  readonly unlockedWorks: readonly Work[]
  readonly eventSeq: number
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
  const custom = explicit?.trim()
  if (custom) return custom
  const fromTraits =
    typeof work.traits.commitDraft === 'string' && work.traits.commitDraft.trim().length > 0
      ? work.traits.commitDraft.trim()
      : null
  if (fromTraits) return fromTraits
  const asciiTitle = work.title
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  if (asciiTitle.length >= 4) {
    return `feat(work): ${asciiTitle} (${work.id})`
  }
  return `feat(work): land ${work.id}`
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
  private readonly mountChains = new Map<string, Promise<unknown>>()
  private readonly recentLandedByMount = new Map<string, string>()

  constructor(options: WorkIntegrationQueueOptions) {
    this.options = options
    this.clock = options.clock ?? createSystemClock()
    this.maxAutoAttempts = Math.max(
      0,
      Math.trunc(options.maxAutoAttempts ?? MAX_AUTO_INTEGRATION_ATTEMPTS),
    )
  }

  private runSerialized<T>(mountKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.mountChains.get(mountKey) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(task)
    const tracked = next.finally(() => {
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

    if (!mount || !capabilities.supportsIsolatedIntegration || !isolatedLease) {
      return {
        integration: { outcome: 'passthrough' },
        work: initialWork,
        unlockedWorks: [],
        eventSeq: 0,
      }
    }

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
    return this.runSerialized(mountKey, () =>
      this.executeSerializedLanding(kernel, workId, mount.id, mount.rootPath, opts),
    )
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
              .verifyContractDrift(lease.checkoutPath, drift.driftedPaths)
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
              driftPaths: drift.driftedPaths,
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
          driftPaths: drift.driftedPaths,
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
          driftedPaths: drift.driftedPaths,
        },
      })
      return {
        work: transitioned.work,
        unlockedWorks: transitioned.unlockedWorks,
        eventSeq: ev.seq,
      }
    })

    this.recentLandedByMount.set(
      mountId,
      `${tx.work.id} (${tx.work.title.slice(0, 48)}) landed on ${targetBranch} [${(mergeCommitSha ?? '').slice(0, 8)}]: ${prep.changedPaths.slice(0, 6).join(', ')}`,
    )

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
        ...(drift.driftedPaths.length > 0 ? { driftPaths: drift.driftedPaths } : {}),
        message: `已合入 ${targetBranch}${mergeCommitSha ? ` (${mergeCommitSha.slice(0, 8)})` : ''}`,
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
            summary: `合入 ${targetBranch} 存在冲突，已唤醒执行代理在隔离环境变基重测 (${nextAttempt}/${this.maxAutoAttempts})`,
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
