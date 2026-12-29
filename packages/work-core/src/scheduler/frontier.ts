import type { WorkRepo } from '../ledger/repo.ts'
import {
  type FsrsCadenceState,
  isTerminalWorkStatus,
  type ParentProgressRollup,
  type ReadyFrontierEntry,
  type RecurringCadenceState,
  type Work,
  type WorkId,
  WorkKernelError,
} from '../types.ts'

const MS_PER_DAY = 86_400_000
const DEFAULT_STABILITY_DAYS = 1.0
const MIN_STABILITY_DAYS = 0.1
const MAX_STABILITY_DAYS = 36_500
const DEFAULT_TARGET_RETRIEVABILITY = 0.9
const MIN_TARGET_RETRIEVABILITY = 0.05
const MAX_TARGET_RETRIEVABILITY = 0.99

export function sanitizeStabilityDays(value: unknown, fallback = DEFAULT_STABILITY_DAYS): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback
  }
  return Math.min(MAX_STABILITY_DAYS, Math.max(MIN_STABILITY_DAYS, value))
}

export function sanitizeTargetRetrievability(
  value: unknown,
  fallback = DEFAULT_TARGET_RETRIEVABILITY,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(MAX_TARGET_RETRIEVABILITY, Math.max(MIN_TARGET_RETRIEVABILITY, value))
}

export type DecayingReviewRating = 'again' | 'hard' | 'good' | 'easy'

export interface ReadyFrontierOptions {
  readonly projectKey?: string
  readonly focusProjectKey?: string
  readonly limit?: number
}

export interface CadenceEvaluationResult {
  readonly reawakenedWorks: readonly Work[]
}

/**
 * Standard FSRS v4.5 power-law forgetting curve:
 * R(t, S) = (1 + (19/81) * (t / S)) ^ (-0.5)
 * At t = 0 -> R = 1.0; at t = S days -> R = 0.9 exactly.
 */
export function computeFsrsRetrievability(elapsedDays: number, stabilityDays: number): number {
  if (!Number.isFinite(elapsedDays)) {
    return elapsedDays === Number.POSITIVE_INFINITY ? 0.0 : 1.0
  }
  if (elapsedDays <= 0) return 1.0
  const safeStability = Number.isFinite(stabilityDays)
    ? Math.min(MAX_STABILITY_DAYS, Math.max(MIN_STABILITY_DAYS, stabilityDays))
    : stabilityDays === Number.POSITIVE_INFINITY
      ? MAX_STABILITY_DAYS
      : DEFAULT_STABILITY_DAYS
  const r = Math.pow(1 + (19 / 81) * (elapsedDays / safeStability), -0.5)
  if (!Number.isFinite(r)) return 0.0
  return Math.min(1.0, Math.max(0.0, r))
}

function countTransitiveDownstreamBlocks(repo: WorkRepo, workId: WorkId): number {
  const visited = new Set<WorkId>([workId])
  const queue: WorkId[] = [workId]
  let count = 0

  while (queue.length > 0) {
    const current = queue.shift()!
    const outBlocks = repo.listEdges(current, { direction: 'out', kind: 'blocks' })
    for (const edge of outBlocks) {
      if (visited.has(edge.toId)) continue
      visited.add(edge.toId)
      const downstream = repo.getWork(edge.toId)
      if (downstream && !isTerminalWorkStatus(downstream.status)) {
        count += 1
        queue.push(downstream.id)
      }
    }
  }
  return count
}

function hasUnfinishedBlockers(repo: WorkRepo, workId: WorkId): boolean {
  const incomingBlocks = repo.listEdges(workId, { direction: 'in', kind: 'blocks' })
  for (const edge of incomingBlocks) {
    const blocker = repo.getWork(edge.fromId)
    if (blocker && !isTerminalWorkStatus(blocker.status)) {
      return true
    }
  }
  return false
}

function hasActiveContradictions(repo: WorkRepo, workId: WorkId): boolean {
  const contradictions = repo.listEdges(workId, { direction: 'both', kind: 'contradicts' })
  for (const edge of contradictions) {
    const peerId = edge.fromId === workId ? edge.toId : edge.fromId
    const peer = repo.getWork(peerId)
    if (peer && peer.status !== 'superseded' && peer.status !== 'composted') {
      return true
    }
  }
  return false
}

export function computeWorkPriority(
  repo: WorkRepo,
  work: Work,
  opts: { readonly focusProjectKey?: string } = {},
): ReadyFrontierEntry {
  const downstreamBlocksCount = countTransitiveDownstreamBlocks(repo, work.id)

  const focusWeight =
    typeof work.traits.focusWeight === 'number' && Number.isFinite(work.traits.focusWeight)
      ? Math.max(0.1, work.traits.focusWeight)
      : opts.focusProjectKey && work.projectKey === opts.focusProjectKey
        ? 2.0
        : 1.0

  let urgency =
    typeof work.traits.urgency === 'number' && Number.isFinite(work.traits.urgency)
      ? Math.max(0.1, work.traits.urgency)
      : 1.0

  const nowMs = repo.store.clock.nowMs()
  if (work.ttlAt) {
    const remainingMs = Date.parse(work.ttlAt) - nowMs
    if (!Number.isNaN(remainingMs) && remainingMs <= MS_PER_DAY) {
      urgency += 0.5
    }
  }

  if (work.cadence === 'decaying') {
    const state = work.cadenceState as Partial<FsrsCadenceState>
    const targetR = sanitizeTargetRetrievability(state.targetRetrievability)
    if (
      typeof state.lastRetrievability === 'number' &&
      Number.isFinite(state.lastRetrievability) &&
      state.lastRetrievability < targetR
    ) {
      const clampedR = Math.max(0, state.lastRetrievability)
      urgency += (targetR - clampedR) * 2
    }
  }

  // Deterministic formula: focusWeight * (1 + downstreamBlocksCount) * urgency
  const rawScore = focusWeight * (1 + downstreamBlocksCount) * urgency
  const computedScore = Number.isFinite(rawScore) ? Number(rawScore.toFixed(4)) : 0
  const safeUrgency = Number.isFinite(urgency) ? Number(urgency.toFixed(4)) : 1.0

  return {
    work,
    computedScore,
    focusWeight,
    downstreamBlocksCount,
    urgency: safeUrgency,
  }
}

export function getReadyFrontier(
  repo: WorkRepo,
  opts: ReadyFrontierOptions = {},
): ReadyFrontierEntry[] {
  const readyWorks = repo.listWorks({
    statuses: ['ready'],
    projectKey: opts.projectKey,
  })

  const entries: ReadyFrontierEntry[] = []
  for (const work of readyWorks) {
    if (hasUnfinishedBlockers(repo, work.id)) continue
    if (hasActiveContradictions(repo, work.id)) continue
    entries.push(computeWorkPriority(repo, work, { focusProjectKey: opts.focusProjectKey }))
  }

  entries.sort(
    (a, b) =>
      b.computedScore - a.computedScore ||
      b.work.priorityScore - a.work.priorityScore ||
      a.work.createdAt.localeCompare(b.work.createdAt) ||
      a.work.id.localeCompare(b.work.id),
  )

  return opts.limit !== undefined ? entries.slice(0, opts.limit) : entries
}

/**
 * Automatically unlocks downstream `blocked` works once all their incoming `blocks`
 * dependencies reach terminal states and no active `contradicts` edges remain.
 */
export function unlockDownstreamWorks(
  repo: WorkRepo,
  completedWorkId: WorkId,
  actor = 'kernel:scheduler',
): Work[] {
  return repo.store.transaction(() => {
    const outBlocks = repo.listEdges(completedWorkId, { direction: 'out', kind: 'blocks' })
    const unlocked: Work[] = []

    for (const edge of outBlocks) {
      const downstream = repo.getWork(edge.toId)
      if (!downstream || downstream.status !== 'blocked') continue
      if (hasUnfinishedBlockers(repo, downstream.id)) continue
      if (hasActiveContradictions(repo, downstream.id)) continue

      const updated = repo.updateWork(downstream.id, { status: 'ready' })
      repo.appendEvent({
        workId: downstream.id,
        actor,
        type: 'work.unblocked',
        payload: {
          workId: downstream.id,
          unblockedBy: completedWorkId,
        },
      })
      unlocked.push(updated)
    }

    return unlocked
  })
}

export function computeParentProgress(repo: WorkRepo, parentId: WorkId): ParentProgressRollup {
  repo.requireWork(parentId)
  const children = repo.getDirectChildren(parentId)
  let done = 0
  let active = 0
  let review = 0
  let ready = 0
  let blocked = 0
  let shaping = 0
  let planReview = 0
  let superseded = 0
  let composted = 0

  for (const child of children) {
    switch (child.status) {
      case 'done':
        done += 1
        break
      case 'active':
        active += 1
        break
      case 'review':
        review += 1
        break
      case 'ready':
        ready += 1
        break
      case 'blocked':
        blocked += 1
        break
      case 'shaping':
        shaping += 1
        break
      case 'plan_review':
        planReview += 1
        break
      case 'superseded':
        superseded += 1
        break
      case 'composted':
        composted += 1
        break
    }
  }

  const total = children.length
  const effectiveTotal = total - superseded - composted
  const completionRatio =
    effectiveTotal > 0 ? Number((done / effectiveTotal).toFixed(4)) : 0
  const allChildrenTerminal = total > 0 && done + superseded + composted === total

  return {
    parentId,
    total,
    done,
    active,
    review,
    ready,
    blocked,
    shaping,
    plan_review: planReview,
    superseded,
    composted,
    completionRatio,
    allChildrenTerminal,
  }
}

export function evaluateCadences(
  repo: WorkRepo,
  actor = 'kernel:cadence',
): CadenceEvaluationResult {
  const nowMs = repo.store.clock.nowMs()
  const nowIso = repo.store.clock.nowIso()
  const doneWorks = repo.listWorks({ statuses: ['done'] })
  const reawakenedWorks: Work[] = []

  repo.store.transaction(() => {
    for (const work of doneWorks) {
      if (work.cadence === 'decaying') {
        const state = work.cadenceState as Partial<FsrsCadenceState>
        const stabilityDays = sanitizeStabilityDays(state.stabilityDays)
        const targetR = sanitizeTargetRetrievability(state.targetRetrievability)
        const anchorTs =
          typeof state.lastReviewedAt === 'string' && state.lastReviewedAt.length > 0
            ? state.lastReviewedAt
            : work.updatedAt
        const anchorMs = Date.parse(anchorTs)
        if (!Number.isFinite(anchorMs)) continue

        const elapsedDays = Math.max(0, (nowMs - anchorMs) / MS_PER_DAY)
        const retrievability = computeFsrsRetrievability(elapsedDays, stabilityDays)

        if (retrievability <= targetR) {
          const updated = repo.updateWork(work.id, {
            status: 'ready',
            cadenceState: {
              ...work.cadenceState,
              model: 'fsrs',
              stabilityDays,
              targetRetrievability: targetR,
              lastReviewedAt: anchorTs,
              lastRetrievability: Number(retrievability.toFixed(4)),
              reawakenedAt: nowIso,
            },
          })
          repo.appendEvent({
            workId: work.id,
            actor,
            type: 'work.cadence_reawakened',
            payload: {
              cadence: 'decaying',
              elapsedDays: Number(elapsedDays.toFixed(4)),
              stabilityDays,
              retrievability: Number(retrievability.toFixed(4)),
              targetRetrievability: targetR,
            },
          })
          reawakenedWorks.push(updated)
        }
      } else if (work.cadence === 'recurring') {
        const state = work.cadenceState as Partial<RecurringCadenceState>
        if (!state.nextDueAt) continue
        const dueMs = Date.parse(state.nextDueAt)
        if (!Number.isFinite(dueMs) || nowMs < dueMs) continue

        const intervalMs =
          typeof state.intervalMs === 'number' &&
          Number.isFinite(state.intervalMs) &&
          state.intervalMs > 0
            ? state.intervalMs
            : MS_PER_DAY
        const nextDueAt = new Date(nowMs + intervalMs).toISOString()

        const updated = repo.updateWork(work.id, {
          status: 'ready',
          cadenceState: {
            ...work.cadenceState,
            intervalMs,
            nextDueAt,
            reawakenedAt: nowIso,
          },
        })
        repo.appendEvent({
          workId: work.id,
          actor,
          type: 'work.cadence_reawakened',
          payload: {
            cadence: 'recurring',
            previousDueAt: state.nextDueAt,
            nextDueAt,
          },
        })
        reawakenedWorks.push(updated)
      }
    }
  })

  return { reawakenedWorks }
}

export function recordDecayingReview(
  repo: WorkRepo,
  workId: WorkId,
  opts: { readonly rating: DecayingReviewRating; readonly actor?: string },
): Work {
  const actor = opts.actor ?? 'human'
  const nowIso = repo.store.clock.nowIso()

  return repo.store.transaction(() => {
    const work = repo.requireWork(workId)
    if (work.cadence !== 'decaying') {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `recordDecayingReview requires cadence='decaying' (work ${workId} has '${work.cadence}')`,
      )
    }

    const state = work.cadenceState as Partial<FsrsCadenceState>
    const prevStability = sanitizeStabilityDays(state.stabilityDays)
    const targetR = sanitizeTargetRetrievability(state.targetRetrievability)
    const multiplier =
      opts.rating === 'again'
        ? 0.5
        : opts.rating === 'hard'
          ? 1.2
          : opts.rating === 'good'
            ? 2.0
            : 3.0
    const nextStability = Number(
      sanitizeStabilityDays(prevStability * multiplier, prevStability).toFixed(4),
    )
    const prevReviewCount =
      typeof state.reviewCount === 'number' &&
      Number.isFinite(state.reviewCount) &&
      state.reviewCount >= 0
        ? Math.trunc(state.reviewCount)
        : 0
    const nextReviewCount = prevReviewCount + 1
    const nextStatus = opts.rating === 'again' ? 'ready' : 'done'

    const updated = repo.updateWork(workId, {
      status: nextStatus,
      cadenceState: {
        ...work.cadenceState,
        model: 'fsrs',
        stabilityDays: nextStability,
        targetRetrievability: targetR,
        lastReviewedAt: nowIso,
        lastRetrievability: 1.0,
        reviewCount: nextReviewCount,
      },
    })

    repo.appendEvent({
      workId,
      actor,
      type: 'work.cadence_reviewed',
      payload: {
        rating: opts.rating,
        previousStabilityDays: prevStability,
        nextStabilityDays: nextStability,
        reviewCount: nextReviewCount,
        nextStatus,
      },
    })

    return updated
  })
}
