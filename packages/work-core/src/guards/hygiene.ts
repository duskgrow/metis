import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { WorkRepo } from '../ledger/repo.ts'
import { unlockDownstreamWorks } from '../scheduler/frontier.ts'
import { isHumanActor } from './fork-bomb.ts'
import {
  type AnchorCheckResult,
  type AnchorVerifier,
  type Artifact,
  type ArtifactId,
  HERITAGE_ARTIFACT_KINDS,
  type HeritageBundle,
  type HeritageItem,
  isTerminalWorkStatus,
  type RealityAnchor,
  type RunId,
  type RunStatus,
  type Work,
  type WorkEdge,
  type WorkId,
  WorkKernelError,
} from '../types.ts'

const CANCELLABLE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'paused', 'parked']

export interface MigrateDownstreamEdgesResult {
  readonly migratedEdges: readonly WorkEdge[]
  readonly skippedCycleTargetIds: readonly WorkId[]
  readonly skippedDuplicateTargetIds: readonly WorkId[]
  readonly removedOldEdgeTargetIds: readonly WorkId[]
}

export interface SupersedeWorkResult {
  readonly oldWork: Work
  readonly newWork: Work
  readonly edge: WorkEdge
  readonly staleWorkIds: readonly WorkId[]
  readonly staleArtifactIds: readonly ArtifactId[]
  readonly migratedEdges: readonly WorkEdge[]
}

export interface CompostWorkResult {
  readonly work: Work
  readonly compostedChildIds: readonly WorkId[]
  readonly cancelledRunIds: readonly RunId[]
  readonly deactivatedSubscriptionCount: number
}

export interface PreflightFreshnessReport {
  readonly workId: WorkId
  readonly fresh: boolean
  readonly isStaleFlagged: boolean
  readonly supersededBy: WorkId | null
  readonly staleArtifacts: readonly Artifact[]
  readonly driftedAnchors: readonly AnchorCheckResult[]
  readonly activeContradictions: readonly WorkEdge[]
}

export interface AnchorReconciliationReport {
  readonly autoResolvedWorkIds: readonly WorkId[]
  readonly staleWorkIds: readonly WorkId[]
  readonly staleArtifactIds: readonly ArtifactId[]
  readonly checkedAnchorCount: number
}

export interface InheritHeritageResult {
  readonly fromWorkId: WorkId
  readonly toWorkId: WorkId
  readonly edge: WorkEdge
  readonly inheritedArtifacts: readonly Artifact[]
  readonly bundle: HeritageBundle
}

async function evaluateAnchor(
  repo: WorkRepo,
  anchor: RealityAnchor,
  customVerifier?: AnchorVerifier,
): Promise<AnchorCheckResult> {
  if (anchor.kind === 'file_exists') {
    const exists = existsSync(anchor.target)
    if (anchor.expected === 'absent') {
      return {
        anchor,
        status: exists ? 'valid' : 'resolved',
        observed: exists ? 'exists' : 'absent',
      }
    }
    return {
      anchor,
      status: exists ? 'valid' : 'missing',
      observed: exists ? 'exists' : 'missing',
    }
  }

  if (anchor.kind === 'file_sha256') {
    if (!existsSync(anchor.target)) {
      return { anchor, status: 'missing', observed: 'missing' }
    }
    const sha = createHash('sha256').update(readFileSync(anchor.target)).digest('hex')
    if (!anchor.expected) {
      return { anchor, status: 'valid', observed: sha }
    }
    return {
      anchor,
      status: sha === anchor.expected ? 'valid' : 'drifted',
      observed: sha,
      detail: sha === anchor.expected ? undefined : `Expected ${anchor.expected}, got ${sha}`,
    }
  }

  if (anchor.kind === 'work_ref') {
    const targetWork = repo.getWork(anchor.target as WorkId)
    if (!targetWork) {
      return { anchor, status: 'missing', observed: 'not_found' }
    }
    if (targetWork.status === 'superseded' || targetWork.status === 'composted') {
      return {
        anchor,
        status: 'drifted',
        observed: targetWork.status,
        detail: `Referenced work ${targetWork.id} is ${targetWork.status}`,
      }
    }
    if (anchor.expected && targetWork.status === anchor.expected) {
      return { anchor, status: 'resolved', observed: targetWork.status }
    }
    return { anchor, status: 'valid', observed: targetWork.status }
  }

  if (anchor.kind === 'artifact_ref') {
    const targetArt = repo.getArtifact(anchor.target as ArtifactId)
    if (!targetArt) {
      return { anchor, status: 'missing', observed: 'not_found' }
    }
    if (targetArt.freshness !== 'fresh') {
      return {
        anchor,
        status: 'drifted',
        observed: targetArt.freshness,
        detail: `Referenced artifact ${targetArt.id} is ${targetArt.freshness}`,
      }
    }
    return { anchor, status: 'valid', observed: targetArt.freshness }
  }

  if (customVerifier) {
    return await customVerifier(anchor)
  }

  return { anchor, status: 'unknown' }
}

export async function reconcileAnchors(
  repo: WorkRepo,
  opts: { readonly anchorVerifier?: AnchorVerifier; readonly actor?: string } = {},
): Promise<AnchorReconciliationReport> {
  const actor = opts.actor ?? 'kernel:hygiene'
  const activeWorks = repo.listWorks({
    statuses: ['shaping', 'plan_review', 'ready', 'active', 'blocked', 'review'],
  })
  const freshArtifacts = repo.listArtifacts({ freshness: 'fresh' })

  // Run potentially async anchor checks outside the SQLite write lock
  const workChecks = new Map<WorkId, AnchorCheckResult[]>()
  const artifactChecks = new Map<ArtifactId, AnchorCheckResult[]>()
  let checkedAnchorCount = 0

  for (const work of activeWorks) {
    if (work.anchors.length === 0) continue
    const results: AnchorCheckResult[] = []
    for (const anchor of work.anchors) {
      checkedAnchorCount += 1
      results.push(await evaluateAnchor(repo, anchor, opts.anchorVerifier))
    }
    workChecks.set(work.id, results)
  }

  for (const artifact of freshArtifacts) {
    if (artifact.depAnchors.length === 0) continue
    const results: AnchorCheckResult[] = []
    for (const anchor of artifact.depAnchors) {
      checkedAnchorCount += 1
      results.push(await evaluateAnchor(repo, anchor, opts.anchorVerifier))
    }
    artifactChecks.set(artifact.id, results)
  }

  const autoResolvedWorkIds: WorkId[] = []
  const staleWorkIds: WorkId[] = []
  const staleArtifactIds: ArtifactId[] = []
  const nowIso = repo.store.clock.nowIso()

  repo.store.transaction(() => {
    for (const [workId, results] of workChecks) {
      const work = repo.getWork(workId)
      if (!work || isTerminalWorkStatus(work.status)) continue

      const resolvedHit = results.find((r) => r.status === 'resolved')
      if (resolvedHit) {
        repo.updateWork(workId, {
          status: 'done',
          traits: {
            ...work.traits,
            resolution: 'auto_resolved',
            autoResolvedAt: nowIso,
            autoResolvedAnchor: resolvedHit.anchor,
          },
        })
        repo.appendEvent({
          workId,
          actor,
          type: 'work.auto_resolved',
          payload: {
            anchor: resolvedHit.anchor,
            observed: resolvedHit.observed ?? null,
          },
        })
        autoResolvedWorkIds.push(workId)
        continue
      }

      const drifted = results.filter((r) => r.status === 'drifted' || r.status === 'missing')
      if (drifted.length > 0) {
        repo.updateWork(workId, {
          traits: {
            ...work.traits,
            stale: true,
            staleAt: nowIso,
            staleAnchors: drifted.map((d) => ({
              kind: d.anchor.kind,
              target: d.anchor.target,
              status: d.status,
              observed: d.observed ?? null,
            })),
          },
        })
        repo.appendEvent({
          workId,
          actor,
          type: 'work.anchor_stale',
          payload: {
            driftedCount: drifted.length,
            targets: drifted.map((d) => d.anchor.target),
          },
        })
        staleWorkIds.push(workId)
      }
    }

    const staleArtifactIdSet = new Set<ArtifactId>()
    for (const [artifactId, results] of artifactChecks) {
      const drifted = results.filter((r) => r.status === 'drifted' || r.status === 'missing')
      if (drifted.length === 0) continue
      const artifact = repo.getArtifact(artifactId)
      if (!artifact || artifact.freshness !== 'fresh') continue

      repo.updateArtifactFreshness(artifactId, 'stale')
      staleArtifactIdSet.add(artifactId)
      repo.appendEvent({
        workId: artifact.workId,
        actor,
        type: 'artifact.marked_stale',
        payload: {
          artifactId,
          reason: 'anchor_drifted',
          driftedTargets: drifted.map((d) => d.anchor.target),
        },
      })
      staleArtifactIds.push(artifactId)
    }

    // Transitive artifact_ref propagation within the same reconciliation pass
    if (staleArtifactIdSet.size > 0) {
      const remainingFresh = repo
        .listArtifacts({ freshness: 'fresh' })
        .filter((art) => !staleArtifactIdSet.has(art.id))
      let changed = true
      while (changed) {
        changed = false
        for (const art of remainingFresh) {
          if (staleArtifactIdSet.has(art.id)) continue
          const dependsOnStale = art.depAnchors.some(
            (anchor) =>
              anchor.kind === 'artifact_ref' && staleArtifactIdSet.has(anchor.target as ArtifactId),
          )
          if (!dependsOnStale) continue

          repo.updateArtifactFreshness(art.id, 'stale')
          staleArtifactIdSet.add(art.id)
          staleArtifactIds.push(art.id)
          repo.appendEvent({
            workId: art.workId,
            actor,
            type: 'artifact.marked_stale',
            payload: {
              artifactId: art.id,
              reason: 'dep_anchor_stale_transitive',
            },
          })
          changed = true
        }
      }
    }
  })

  return {
    autoResolvedWorkIds,
    staleWorkIds,
    staleArtifactIds,
    checkedAnchorCount,
  }
}

export async function checkPreflightFreshness(
  repo: WorkRepo,
  workId: WorkId,
  opts: { readonly anchorVerifier?: AnchorVerifier } = {},
): Promise<PreflightFreshnessReport> {
  const work = repo.requireWork(workId)
  const driftedAnchors: AnchorCheckResult[] = []

  for (const anchor of work.anchors) {
    const res = await evaluateAnchor(repo, anchor, opts.anchorVerifier)
    if (res.status === 'drifted' || res.status === 'missing') {
      driftedAnchors.push(res)
    }
  }

  const staleArtifacts = repo.listArtifacts({ workId, freshness: 'stale' })
  const supersedesIn = repo.listEdges(workId, { direction: 'in', kind: 'supersedes' })
  const supersededBy = supersedesIn[0]?.fromId ?? null

  const activeContradictions = repo
    .listEdges(workId, { direction: 'both', kind: 'contradicts' })
    .filter((edge) => {
      const peerId = edge.fromId === workId ? edge.toId : edge.fromId
      const peer = repo.getWork(peerId)
      return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
    })

  const isStaleFlagged = work.traits.stale === true
  const fresh =
    !isStaleFlagged &&
    work.status !== 'superseded' &&
    supersededBy === null &&
    staleArtifacts.length === 0 &&
    driftedAnchors.length === 0 &&
    activeContradictions.length === 0

  return {
    workId,
    fresh,
    isStaleFlagged,
    supersededBy,
    staleArtifacts,
    driftedAnchors,
    activeContradictions,
  }
}

/**
 * Migrates active/non-terminal downstream `blocks` edges (`oldWorkId -> B`) to (`newWorkId -> B`)
 * when `oldWorkId` is superseded by `newWorkId`. Skips terminal targets, cycles, and duplicates.
 */
export function migrateDownstreamEdgesOnSupersede(
  repo: WorkRepo,
  oldWorkId: WorkId,
  newWorkId: WorkId,
  opts: { readonly reason?: string } = {},
): MigrateDownstreamEdgesResult {
  const newWork = repo.requireWork(newWorkId)
  const outgoingBlocks = repo.listEdges(oldWorkId, { direction: 'out', kind: 'blocks' })
  const existingNewBlocks = new Set<WorkId>(
    repo.listEdges(newWorkId, { direction: 'out', kind: 'blocks' }).map((e) => e.toId),
  )

  const migratedEdges: WorkEdge[] = []
  const skippedCycleTargetIds: WorkId[] = []
  const skippedDuplicateTargetIds: WorkId[] = []
  const removedOldEdgeTargetIds: WorkId[] = []

  for (const oldEdge of outgoingBlocks) {
    const targetId = oldEdge.toId
    if (targetId === newWorkId) {
      repo.removeEdge(oldWorkId, targetId, 'blocks')
      removedOldEdgeTargetIds.push(targetId)
      continue
    }

    const target = repo.getWork(targetId)
    if (!target || isTerminalWorkStatus(target.status)) continue

    if (existingNewBlocks.has(targetId)) {
      skippedDuplicateTargetIds.push(targetId)
      repo.removeEdge(oldWorkId, targetId, 'blocks')
      removedOldEdgeTargetIds.push(targetId)
      continue
    }

    if (repo.hasDirectedPath(targetId, newWorkId, 'blocks')) {
      skippedCycleTargetIds.push(targetId)
      repo.removeEdge(oldWorkId, targetId, 'blocks')
      removedOldEdgeTargetIds.push(targetId)
      continue
    }

    const migrated = repo.addEdge({
      fromId: newWorkId,
      toId: targetId,
      kind: 'blocks',
      reason:
        oldEdge.reason ||
        opts.reason ||
        `Migrated downstream block from superseded ${oldWorkId}`,
      source: 'supersede',
    })
    repo.removeEdge(oldWorkId, targetId, 'blocks')
    removedOldEdgeTargetIds.push(targetId)
    existingNewBlocks.add(targetId)
    migratedEdges.push(migrated)

    if (!isTerminalWorkStatus(newWork.status) && target.status === 'ready') {
      repo.updateWork(target.id, { status: 'blocked' })
    }
  }

  return {
    migratedEdges,
    skippedCycleTargetIds,
    skippedDuplicateTargetIds,
    removedOldEdgeTargetIds,
  }
}

/**
 * Marks `oldWorkId` as superseded by `newWorkId` and cascades `stale` to:
 * 1. Downstream uncompleted works (`parent_of` children and `blocks` dependents)
 * 2. Fresh artifacts on those downstream works AND any fresh artifact anywhere
 *    whose `depAnchors` references `oldWorkId` or an artifact on `oldWorkId`.
 * 3. Migrates active/non-terminal downstream `blocks` edges (`oldWorkId -> B`) to `newWorkId -> B`.
 */
export function supersedeWork(
  repo: WorkRepo,
  oldWorkId: WorkId,
  newWorkId: WorkId,
  opts: { readonly reason?: string; readonly actor?: string } = {},
): SupersedeWorkResult {
  if (oldWorkId === newWorkId) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'A work cannot supersede itself')
  }

  const actor = opts.actor ?? 'human'
  const reason = opts.reason ?? `Superseded by ${newWorkId}`
  const nowIso = repo.store.clock.nowIso()

  return repo.store.transaction(() => {
    const oldWork = repo.requireWork(oldWorkId)
    const newWork = repo.requireWork(newWorkId)

    const edge = repo.addEdge({
      fromId: newWork.id,
      toId: oldWork.id,
      kind: 'supersedes',
      reason,
      source: 'supersede',
    })

    const updatedOldWork = repo.updateWork(oldWork.id, {
      status: 'superseded',
      traits: {
        ...oldWork.traits,
        supersededBy: newWork.id,
        supersededAt: nowIso,
      },
    })

    // Deactivate subscriptions & cancel queued/running/paused/parked runs on superseded work
    repo.deactivateSubscriptionsByWork(oldWork.id)
    const cancelledRunIds: RunId[] = []
    for (const run of repo.listRuns({
      workId: oldWork.id,
      statuses: CANCELLABLE_RUN_STATUSES,
    })) {
      repo.updateRun(run.id, {
        status: 'cancelled',
        summary: `Cancelled (was ${run.status}): work superseded by ${newWork.id}`,
      })
      cancelledRunIds.push(run.id)
    }

    // Collect artifact IDs on oldWork (and supersede non-heritage diff/proof artifacts)
    const oldWorkArtifacts = repo.listArtifacts({ workId: oldWork.id })
    const oldArtifactIds = new Set<string>(oldWorkArtifacts.map((a) => a.id))
    for (const art of oldWorkArtifacts) {
      if ((art.kind === 'diff' || art.kind === 'proof') && art.freshness === 'fresh') {
        repo.updateArtifactFreshness(art.id, 'superseded')
      }
    }

    // Cascade stale to downstream uncompleted works (parent_of + blocks)
    const descendants = repo.getDescendantWorks(oldWork.id, ['parent_of', 'blocks'])
    const staleWorkIds: WorkId[] = []
    const staleArtifactIdSet = new Set<ArtifactId>()

    for (const downstream of descendants) {
      if (downstream.id === newWork.id || isTerminalWorkStatus(downstream.status)) continue
      repo.updateWork(downstream.id, {
        traits: {
          ...downstream.traits,
          stale: true,
          staleReason: reason,
          staleFromWorkId: oldWork.id,
          staleAt: nowIso,
        },
      })
      repo.appendEvent({
        workId: downstream.id,
        actor,
        type: 'work.marked_stale',
        payload: {
          supersededWorkId: oldWork.id,
          supersededByWorkId: newWork.id,
          reason,
        },
      })
      staleWorkIds.push(downstream.id)

      // Mark fresh artifacts attached to downstream stale works as stale
      for (const art of repo.listArtifacts({ workId: downstream.id, freshness: 'fresh' })) {
        repo.updateArtifactFreshness(art.id, 'stale')
        staleArtifactIdSet.add(art.id)
        repo.appendEvent({
          workId: downstream.id,
          actor,
          type: 'artifact.marked_stale',
          payload: {
            artifactId: art.id,
            reason: 'parent_or_blocker_superseded',
            supersededWorkId: oldWork.id,
          },
        })
      }
    }

    // Fixpoint cascade: propagate stale transitively across fresh artifacts referencing
    // affected works (`work_ref`) OR any invalidated/stale artifact (`artifact_ref`).
    const affectedWorkIds = new Set<string>([oldWork.id, ...staleWorkIds])
    const invalidatedArtifactIds = new Set<string>([...oldArtifactIds, ...staleArtifactIdSet])
    const remainingFreshArtifacts = repo
      .listArtifacts({ freshness: 'fresh' })
      .filter((art) => !staleArtifactIdSet.has(art.id))

    let changed = true
    while (changed) {
      changed = false
      for (const art of remainingFreshArtifacts) {
        if (staleArtifactIdSet.has(art.id)) continue
        const dependsOnInvalidated = art.depAnchors.some(
          (anchor) =>
            (anchor.kind === 'work_ref' && affectedWorkIds.has(anchor.target)) ||
            (anchor.kind === 'artifact_ref' && invalidatedArtifactIds.has(anchor.target)),
        )
        if (!dependsOnInvalidated) continue

        repo.updateArtifactFreshness(art.id, 'stale')
        staleArtifactIdSet.add(art.id)
        invalidatedArtifactIds.add(art.id)
        repo.appendEvent({
          workId: art.workId,
          actor,
          type: 'artifact.marked_stale',
          payload: {
            artifactId: art.id,
            reason: 'dep_anchor_superseded',
            supersededWorkId: oldWork.id,
            supersededByWorkId: newWork.id,
          },
        })
        changed = true
      }
    }

    // Migrate active/non-terminal downstream `blocks` edges (oldWork -> B) to (newWork -> B)
    const edgeMigration = migrateDownstreamEdgesOnSupersede(repo, oldWork.id, newWork.id, {
      reason,
    })

    // Unlock any downstream `blocked` Works that now have 0 unfinished blockers (e.g.
    // oldWork -> newWork removed, cycle-skipped edges removed, or newWork already terminal).
    unlockDownstreamWorks(repo, oldWork.id, actor)
    for (const candidateId of new Set<WorkId>(edgeMigration.removedOldEdgeTargetIds)) {
      const candidate = repo.getWork(candidateId)
      if (!candidate || candidate.status !== 'blocked') continue
      const hasUnfinishedBlocker = repo
        .listEdges(candidate.id, { direction: 'in', kind: 'blocks' })
        .some((e) => {
          const blocker = repo.getWork(e.fromId)
          return blocker !== null && !isTerminalWorkStatus(blocker.status)
        })
      if (hasUnfinishedBlocker) continue
      const hasActiveConflict = repo
        .listEdges(candidate.id, { direction: 'both', kind: 'contradicts' })
        .some((e) => {
          const peerId = e.fromId === candidate.id ? e.toId : e.fromId
          const peer = repo.getWork(peerId)
          return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
        })
      if (hasActiveConflict) continue
      repo.updateWork(candidate.id, { status: 'ready' })
      repo.appendEvent({
        workId: candidate.id,
        actor,
        type: 'work.unblocked',
        payload: {
          workId: candidate.id,
          unblockedBy: oldWork.id,
          reason: 'supersede_edge_cleanup',
        },
      })
    }

    repo.appendEvent({
      workId: oldWork.id,
      actor,
      type: 'work.superseded',
      payload: {
        oldWorkId: oldWork.id,
        newWorkId: newWork.id,
        reason,
        cancelledRunIds,
        staleWorkIds,
        staleArtifactIds: [...staleArtifactIdSet],
        migratedBlockTargetIds: edgeMigration.migratedEdges.map((e) => e.toId),
        skippedCycleTargetIds: edgeMigration.skippedCycleTargetIds,
        skippedDuplicateTargetIds: edgeMigration.skippedDuplicateTargetIds,
      },
    })

    return {
      oldWork: updatedOldWork,
      newWork: repo.requireWork(newWork.id),
      edge,
      staleWorkIds,
      staleArtifactIds: [...staleArtifactIdSet],
      migratedEdges: edgeMigration.migratedEdges,
    }
  })
}

/**
 * Composts `workId`, cancelling all active/cancellable runs (`queued`, `running`, `paused`, `parked`)
 * and deactivating subscriptions on works that are actually composted.
 *
 * Descendant contract:
 * - Default (`cascade: false`): composts unstarted (`shaping`, `ready`, `blocked`) descendants;
 *   leaves in-flight (`active`, `review`) and terminal descendants (plus their runs/subscriptions) untouched.
 * - `cascade: true`: composts ALL non-terminal (`shaping`, `ready`, `blocked`, `active`, `review`)
 *   descendants, cancelling all their cancellable runs and deactivating their subscriptions.
 */
export function compostWork(
  repo: WorkRepo,
  workId: WorkId,
  opts: { readonly reason?: string; readonly actor?: string; readonly cascade?: boolean } = {},
): CompostWorkResult {
  const actor = opts.actor ?? 'human'
  const reason = opts.reason ?? 'Composted'
  const cascade = opts.cascade === true
  const nowIso = repo.store.clock.nowIso()

  return repo.store.transaction(() => {
    const target = repo.requireWork(workId)
    const updatedWork = repo.updateWork(workId, {
      status: 'composted',
      traits: {
        ...target.traits,
        compostReason: reason,
        compostedAt: nowIso,
      },
    })

    const cancelledRunIds: RunId[] = []
    let deactivatedSubscriptionCount = repo.deactivateSubscriptionsByWork(workId)

    for (const run of repo.listRuns({
      workId,
      statuses: CANCELLABLE_RUN_STATUSES,
    })) {
      repo.updateRun(run.id, {
        status: 'cancelled',
        summary: `Cancelled (was ${run.status}): work composted (${reason})`,
      })
      cancelledRunIds.push(run.id)
    }

    const compostedChildIds: WorkId[] = []
    const descendants = repo.getDescendantWorks(workId, ['parent_of'])
    for (const child of descendants) {
      const shouldCompostChild = cascade
        ? !isTerminalWorkStatus(child.status)
        : child.status === 'shaping' ||
          child.status === 'plan_review' ||
          child.status === 'ready' ||
          child.status === 'blocked'

      if (!shouldCompostChild) continue

      repo.updateWork(child.id, {
        status: 'composted',
        traits: {
          ...child.traits,
          compostedByParent: workId,
          compostReason: reason,
          compostedAt: nowIso,
        },
      })
      compostedChildIds.push(child.id)

      // Only cancel runs and deactivate subscriptions on descendants that are actually composted
      for (const run of repo.listRuns({
        workId: child.id,
        statuses: CANCELLABLE_RUN_STATUSES,
      })) {
        repo.updateRun(run.id, {
          status: 'cancelled',
          summary: `Cancelled (was ${run.status}): ancestor ${workId} composted`,
        })
        cancelledRunIds.push(run.id)
      }
      deactivatedSubscriptionCount += repo.deactivateSubscriptionsByWork(child.id)
    }

    repo.appendEvent({
      workId,
      actor,
      type: 'work.composted',
      payload: {
        reason,
        cascade,
        compostedChildIds,
        cancelledRunIds,
        deactivatedSubscriptionCount,
      },
    })

    return {
      work: updatedWork,
      compostedChildIds,
      cancelledRunIds,
      deactivatedSubscriptionCount,
    }
  })
}

export function runTtlCompost(
  repo: WorkRepo,
  opts: { readonly actor?: string } = {},
): readonly CompostWorkResult[] {
  const actor = opts.actor ?? 'kernel:hygiene'
  const nowMs = repo.store.clock.nowMs()
  const candidates = repo.listWorks({ statuses: ['shaping', 'plan_review', 'ready', 'blocked'] })
  const results: CompostWorkResult[] = []

  for (const work of candidates) {
    if (!work.ttlAt) continue
    const ttlMs = Date.parse(work.ttlAt)
    if (Number.isNaN(ttlMs) || ttlMs > nowMs) continue
    // Re-check status in case an ancestor already composted this work in this pass
    const fresh = repo.getWork(work.id)
    if (!fresh || fresh.status === 'composted') continue
    results.push(compostWork(repo, work.id, { reason: `TTL expired at ${work.ttlAt}`, actor }))
  }

  return results
}

/**
 * Extracts tech-stack-agnostic heritage (`decision`, `spec`, `lesson`) from a work
 * (and optionally its `parent_of` subtree), deliberately excluding stack-bound `diff`/`proof`.
 */
export function extractHeritage(
  repo: WorkRepo,
  workId: WorkId,
  opts: { readonly includeDescendants?: boolean } = {},
): HeritageBundle {
  const source = repo.requireWork(workId)
  const workIds: WorkId[] = [source.id]
  if (opts.includeDescendants !== false) {
    for (const child of repo.getDescendantWorks(source.id, ['parent_of'])) {
      workIds.push(child.id)
    }
  }

  const items: HeritageItem[] = []
  for (const id of workIds) {
    const artifacts = repo.listArtifacts({
      workId: id,
      kinds: HERITAGE_ARTIFACT_KINDS,
    })
    for (const art of artifacts) {
      if (art.kind !== 'decision' && art.kind !== 'spec' && art.kind !== 'lesson') continue
      const blob = repo.store.readCasBlob(art.contentHash)
      items.push({
        sourceWorkId: art.workId,
        sourceArtifactId: art.id,
        kind: art.kind,
        title: art.title,
        l1Summary: art.l1Summary,
        l2Detail: art.l2Detail,
        contentHash: art.contentHash,
        content: blob?.content ?? null,
      })
    }
  }

  return {
    sourceWorkId: source.id,
    sourceTitle: source.title,
    sourceStatus: source.status,
    sourceProjectKey: source.projectKey,
    extractedAt: repo.store.clock.nowIso(),
    livingSpec: source.livingSpec,
    acceptance: source.acceptance,
    items,
  }
}

export function inheritHeritage(
  repo: WorkRepo,
  fromWorkId: WorkId,
  toWorkId: WorkId,
  opts: {
    readonly edgeKind?: 'discovered_from' | 'supersedes'
    readonly includeDescendants?: boolean
    readonly actor?: string
  } = {},
): InheritHeritageResult {
  if (fromWorkId === toWorkId) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Cannot inherit heritage from a work into itself')
  }

  const actor = opts.actor ?? 'human'
  const edgeKind = opts.edgeKind ?? 'discovered_from'

  return repo.store.transaction(() => {
    const bundle = extractHeritage(repo, fromWorkId, {
      includeDescendants: opts.includeDescendants,
    })
    const source = repo.requireWork(fromWorkId)
    const target = repo.requireWork(toWorkId)
    const edgeReason = `Inherited ${bundle.items.length} heritage artifact(s) from ${fromWorkId}`

    const existingEdge = repo
      .listEdges(toWorkId, { direction: 'out', kind: edgeKind })
      .find((e) => e.toId === fromWorkId)

    let edge: WorkEdge
    if (edgeKind === 'supersedes') {
      if (source.status === 'superseded' && existingEdge) {
        edge = existingEdge
      } else {
        edge = supersedeWork(repo, fromWorkId, toWorkId, {
          reason: edgeReason,
          actor,
        }).edge
      }
    } else {
      edge = repo.addEdge({
        fromId: toWorkId,
        toId: fromWorkId,
        kind: edgeKind,
        reason: edgeReason,
      })
    }

    // Deduplicate inherited artifacts by deterministic source artifact marker so repeated calls are idempotent
    const alreadyInheritedSourceIds = new Set<string>()
    for (const existing of repo.listArtifacts({ workId: toWorkId })) {
      const inheritedFrom = existing.l2Detail.inheritedFrom
      if (
        inheritedFrom &&
        typeof inheritedFrom === 'object' &&
        !Array.isArray(inheritedFrom) &&
        typeof (inheritedFrom as Record<string, unknown>).artifactId === 'string'
      ) {
        alreadyInheritedSourceIds.add(String((inheritedFrom as Record<string, unknown>).artifactId))
      }
    }

    const inheritedArtifacts: Artifact[] = []
    for (const item of bundle.items) {
      if (alreadyInheritedSourceIds.has(item.sourceArtifactId)) continue
      const created = repo.createArtifact({
        workId: toWorkId,
        kind: item.kind,
        title: item.title,
        contentHash: item.contentHash,
        freshness: 'fresh',
        l1Summary: item.l1Summary,
        l2Detail: {
          ...item.l2Detail,
          inheritedFrom: {
            workId: item.sourceWorkId,
            artifactId: item.sourceArtifactId,
            projectKey: bundle.sourceProjectKey,
          },
        },
      })
      alreadyInheritedSourceIds.add(item.sourceArtifactId)
      inheritedArtifacts.push(created)
    }

    const prevInherited = Array.isArray(target.traits.inheritedFrom)
      ? (target.traits.inheritedFrom as unknown[])
      : []
    const hadSourceMarker = prevInherited.includes(fromWorkId)
    const nextInherited = hadSourceMarker ? prevInherited : [...prevInherited, fromWorkId]

    const shouldCopySpec =
      target.livingSpec.length === 0 &&
      bundle.livingSpec.length > 0 &&
      !(target.traits.specLockedByUser === true && !isHumanActor(actor))
    const shouldCopyAcceptance = target.acceptance.length === 0 && bundle.acceptance.length > 0
    const workChanged = shouldCopySpec || shouldCopyAcceptance || !hadSourceMarker

    if (workChanged) {
      repo.updateWork(toWorkId, {
        livingSpec: shouldCopySpec ? bundle.livingSpec : target.livingSpec,
        acceptance: shouldCopyAcceptance ? bundle.acceptance : target.acceptance,
        traits: {
          ...target.traits,
          inheritedFrom: nextInherited,
        },
      })
    }

    if (inheritedArtifacts.length > 0 || workChanged || !existingEdge) {
      repo.appendEvent({
        workId: toWorkId,
        actor,
        type: 'work.heritage_inherited',
        payload: {
          fromWorkId,
          toWorkId,
          edgeKind,
          artifactCount: inheritedArtifacts.length,
          artifactIds: inheritedArtifacts.map((a) => a.id),
        },
      })
    }

    return {
      fromWorkId,
      toWorkId,
      edge,
      inheritedArtifacts,
      bundle,
    }
  })
}
