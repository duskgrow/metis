import type { WorkRepo } from '../ledger/repo.ts'
import {
  computeFsrsRetrievability,
  sanitizeStabilityDays,
  sanitizeTargetRetrievability,
} from '../scheduler/frontier.ts'
import { type FsrsCadenceState, isTerminalWorkStatus, type Work, type WorkId } from '../types.ts'

const MS_PER_DAY = 86_400_000
const MAX_THRESHOLD_DAYS = 365_000

export type LearningDecayBucket = 'due_now' | 'within24h' | 'within7d' | 'within14d' | 'stable'

export interface LearningDeckItem {
  readonly work: Work
  readonly stabilityDays: number
  readonly targetRetrievability: number
  readonly retrievability: number
  readonly elapsedDays: number
  readonly daysUntilTarget: number
  readonly hoursUntilTarget: number
  readonly dueAt: string
  readonly reviewCount: number
  readonly bucket: LearningDecayBucket
  readonly isDueNow: boolean
  readonly isMastered: boolean
  readonly unmetPrerequisiteIds: readonly WorkId[]
  readonly prerequisitesSatisfied: boolean
}

export interface LearningLensTide {
  readonly within24h: readonly LearningDeckItem[]
  readonly within7d: readonly LearningDeckItem[]
  readonly within14d: readonly LearningDeckItem[]
  readonly stable: readonly LearningDeckItem[]
}

export interface LearningLensStats {
  readonly total: number
  readonly mastered: number
  readonly dueNowCount: number
  readonly averageRetention: number
}

export interface LearningLensView {
  readonly lens: 'learning'
  readonly generatedAt: string
  readonly dueNow: readonly LearningDeckItem[]
  readonly tide: LearningLensTide
  readonly stats: LearningLensStats
  readonly prerequisiteFrontier: readonly LearningDeckItem[]
}

/**
 * Solves exact time t* (in days) where the FSRS v4.5 forgetting curve
 * R(t, S) = (1 + (19/81) * (t / S)) ^ (-0.5) reaches targetRetrievability:
 *   t* = S * (81/19) * (targetR^(-2) - 1)
 * Always returns a finite value clamped to [0, MAX_THRESHOLD_DAYS].
 */
export function solveFsrsThresholdDays(
  stabilityDays: number,
  targetRetrievability: number,
): number {
  const safeS = sanitizeStabilityDays(stabilityDays)
  const safeTarget = sanitizeTargetRetrievability(targetRetrievability)
  const rawDays = safeS * (81 / 19) * (Math.pow(safeTarget, -2) - 1)
  if (!Number.isFinite(rawDays) || rawDays <= 0) return 0
  return Math.min(MAX_THRESHOLD_DAYS, rawDays)
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Number(value.toFixed(4))
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw !== 'string' || raw.length === 0) return fallbackMs
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : fallbackMs
}

function resolveReviewCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 0
  return Math.trunc(raw)
}

function resolveUnmetPrerequisites(repo: WorkRepo, workId: WorkId): readonly WorkId[] {
  const incomingBlocks = repo.listEdges(workId, { direction: 'in', kind: 'blocks' })
  const unmet: WorkId[] = []
  for (const edge of incomingBlocks) {
    const prereq = repo.getWork(edge.fromId)
    if (prereq && !isTerminalWorkStatus(prereq.status)) {
      unmet.push(edge.fromId)
    }
  }
  unmet.sort((a, b) => a.localeCompare(b))
  return unmet
}

/**
 * Zero-table Learning Lens projection over `works` (`cadence === 'decaying'`) and `work_edges` (`blocks`).
 */
export function buildLearningLensView(
  repo: WorkRepo,
  nowIso: string = repo.store.clock.nowIso(),
): LearningLensView {
  const fallbackNowMs = repo.store.clock.nowMs()
  const nowMs = parseTimestampMs(nowIso, fallbackNowMs)
  const effectiveNowIso = new Date(nowMs).toISOString()

  const decayingWorks = repo
    .listWorks({ cadence: 'decaying' })
    .filter((w) => w.status !== 'superseded' && w.status !== 'composted')

  const dueNow: LearningDeckItem[] = []
  const within24h: LearningDeckItem[] = []
  const within7d: LearningDeckItem[] = []
  const within14d: LearningDeckItem[] = []
  const stable: LearningDeckItem[] = []
  const prerequisiteFrontier: LearningDeckItem[] = []

  let mastered = 0
  let retentionSum = 0

  for (const work of decayingWorks) {
    const state = work.cadenceState as Partial<FsrsCadenceState>
    const stabilityDays = sanitizeStabilityDays(state.stabilityDays)
    const targetRetrievability = sanitizeTargetRetrievability(state.targetRetrievability)

    const fallbackAnchorMs = parseTimestampMs(work.updatedAt, nowMs)
    const anchorMs = parseTimestampMs(state.lastReviewedAt, fallbackAnchorMs)
    const elapsedDays = Math.max(0, (nowMs - anchorMs) / MS_PER_DAY)

    const rawR = computeFsrsRetrievability(elapsedDays, stabilityDays)
    const retrievability = round4(clamp01(rawR))
    const thresholdDays = solveFsrsThresholdDays(stabilityDays, targetRetrievability)
    const rawDaysUntil = Math.max(0, thresholdDays - elapsedDays)
    const daysUntilTarget = round4(Math.min(MAX_THRESHOLD_DAYS, rawDaysUntil))
    const hoursUntilTarget = round4(daysUntilTarget * 24)

    const dueMs = Math.max(-8.6e15, Math.min(8.6e15, anchorMs + thresholdDays * MS_PER_DAY))
    const dueAt = Number.isFinite(dueMs) ? new Date(dueMs).toISOString() : effectiveNowIso

    const unmetPrerequisiteIds = resolveUnmetPrerequisites(repo, work.id)
    const prerequisitesSatisfied = unmetPrerequisiteIds.length === 0
    const isBlocked = work.status === 'blocked' || !prerequisitesSatisfied
    const isDecayed = rawR <= targetRetrievability

    const isDueNow = !isBlocked && (work.status === 'ready' || isDecayed)
    const isMastered = work.status === 'done' && !isDecayed

    let bucket: LearningDecayBucket
    if (isDueNow) {
      bucket = 'due_now'
    } else if (rawDaysUntil <= 1) {
      bucket = 'within24h'
    } else if (rawDaysUntil <= 7) {
      bucket = 'within7d'
    } else if (rawDaysUntil <= 14) {
      bucket = 'within14d'
    } else {
      bucket = 'stable'
    }

    const item: LearningDeckItem = {
      work,
      stabilityDays,
      targetRetrievability,
      retrievability,
      elapsedDays: round4(elapsedDays),
      daysUntilTarget,
      hoursUntilTarget,
      dueAt,
      reviewCount: resolveReviewCount(state.reviewCount),
      bucket,
      isDueNow,
      isMastered,
      unmetPrerequisiteIds,
      prerequisitesSatisfied,
    }

    retentionSum += rawR
    if (isMastered) {
      mastered += 1
    }

    switch (bucket) {
      case 'due_now':
        dueNow.push(item)
        break
      case 'within24h':
        within24h.push(item)
        break
      case 'within7d':
        within7d.push(item)
        break
      case 'within14d':
        within14d.push(item)
        break
      case 'stable':
        stable.push(item)
        break
    }

    if (work.status !== 'done' && prerequisitesSatisfied) {
      prerequisiteFrontier.push(item)
    }
  }

  dueNow.sort(
    (a, b) =>
      a.retrievability - b.retrievability ||
      b.work.priorityScore - a.work.priorityScore ||
      a.work.id.localeCompare(b.work.id),
  )

  const sortBySoonestDecay = (a: LearningDeckItem, b: LearningDeckItem): number =>
    a.hoursUntilTarget - b.hoursUntilTarget || a.work.id.localeCompare(b.work.id)

  within24h.sort(sortBySoonestDecay)
  within7d.sort(sortBySoonestDecay)
  within14d.sort(sortBySoonestDecay)
  stable.sort(sortBySoonestDecay)

  prerequisiteFrontier.sort(
    (a, b) =>
      (a.work.status === 'ready' ? 0 : 1) - (b.work.status === 'ready' ? 0 : 1) ||
      b.work.priorityScore - a.work.priorityScore ||
      a.work.createdAt.localeCompare(b.work.createdAt) ||
      a.work.id.localeCompare(b.work.id),
  )

  const total = decayingWorks.length
  const averageRetention = total > 0 ? round4(clamp01(retentionSum / total)) : 0

  return {
    lens: 'learning',
    generatedAt: effectiveNowIso,
    dueNow,
    tide: {
      within24h,
      within7d,
      within14d,
      stable,
    },
    stats: {
      total,
      mastered,
      dueNowCount: dueNow.length,
      averageRetention,
    },
    prerequisiteFrontier,
  }
}
