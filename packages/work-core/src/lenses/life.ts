import type { WorkKernel } from '../kernel.ts'
import type { WorkRepo } from '../ledger/repo.ts'
import { type Work, type WorkEvent, type WorkId, WorkKernelError } from '../types.ts'

const MS_PER_DAY = 86_400_000
const MAX_SAFE_DATE_MS = 8.6e15
const MIN_INTERVAL_DAYS = 1
const MAX_INTERVAL_DAYS = 365
const MAX_RECENT_CHECKINS = 30

export type LifeCheckInOutcome = 'completed' | 'skipped'

export interface LifeRhythmItem {
  readonly work: Work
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

export interface LifePillarSummary {
  readonly pillar: string
  readonly totalRhythms: number
  readonly dueForGentleNudge: number
  readonly recentCheckIns7d: number
  readonly activeStreaks: number
  readonly averageStreak: number
}

export interface LifeLensStats {
  readonly totalRhythms: number
  readonly dueForGentleNudgeCount: number
  readonly totalCheckIns7d: number
}

export interface LifeLensView {
  readonly lens: 'life'
  readonly generatedAt: string
  readonly rhythms: readonly LifeRhythmItem[]
  readonly gentleNudges: readonly LifeRhythmItem[]
  readonly pillarSummary: readonly LifePillarSummary[]
  readonly stats: LifeLensStats
}

export interface RecordLifeCheckInOptions {
  readonly outcome: LifeCheckInOutcome
  readonly note?: string
  readonly actor?: string
}

export interface RecordLifeCheckInResult {
  readonly work: Work
  readonly outcome: LifeCheckInOutcome
  readonly currentStreak: number
  readonly bestStreak: number
  readonly nextGentleWindowAt: string
  readonly event: WorkEvent
}

export function sanitizeLifeIntervalDays(value: unknown, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(MAX_INTERVAL_DAYS, Math.max(MIN_INTERVAL_DAYS, value))
}

function resolveIntervalDays(state: Readonly<Record<string, unknown>>): number {
  if (typeof state.intervalDays === 'number' && Number.isFinite(state.intervalDays)) {
    return sanitizeLifeIntervalDays(state.intervalDays)
  }
  if (typeof state.intervalMs === 'number' && Number.isFinite(state.intervalMs) && state.intervalMs > 0) {
    return sanitizeLifeIntervalDays(state.intervalMs / MS_PER_DAY)
  }
  return MIN_INTERVAL_DAYS
}

function resolveNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

function resolveIsoString(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  return Number.isFinite(Date.parse(value)) ? value : null
}

function resolvePillar(work: Work): string {
  if (typeof work.traits.pillar === 'string') {
    const trimmed = work.traits.pillar.trim()
    if (trimmed.length > 0) return trimmed
  }
  return 'general'
}

function readRecentCheckInTimestamps(state: Readonly<Record<string, unknown>>): string[] {
  if (!Array.isArray(state.checkIns)) return []
  const timestamps: string[] = []
  for (const entry of state.checkIns) {
    if (typeof entry === 'string' && Number.isFinite(Date.parse(entry))) {
      timestamps.push(entry)
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>
      const at = resolveIsoString(obj.at)
      if (at && obj.outcome !== 'skipped') {
        timestamps.push(at)
      }
    }
  }
  return timestamps.slice(-MAX_RECENT_CHECKINS)
}

function clampDateMs(ms: number): number {
  return Math.min(MAX_SAFE_DATE_MS, Math.max(-MAX_SAFE_DATE_MS, ms))
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw !== 'string' || raw.length === 0) return fallbackMs
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : fallbackMs
}

/**
 * Zero-table Life Rhythm Lens projection over `works` (`cadence === 'recurring'`).
 * Tracks a single persistent entity per habit with forgiving metrics and zero overdue debt.
 */
export function buildLifeLensView(
  repo: WorkRepo,
  nowIso: string = repo.store.clock.nowIso(),
): LifeLensView {
  const fallbackNowMs = repo.store.clock.nowMs()
  const nowMs = parseTimestampMs(nowIso, fallbackNowMs)
  const effectiveNowIso = new Date(clampDateMs(nowMs)).toISOString()
  const sevenDaysAgoMs = nowMs - 7 * MS_PER_DAY

  const recurringWorks = repo
    .listWorks({ cadence: 'recurring' })
    .filter((w) => w.status !== 'superseded' && w.status !== 'composted')

  const rhythms: LifeRhythmItem[] = []
  const pillarMap = new Map<
    string,
    {
      totalRhythms: number
      dueForGentleNudge: number
      recentCheckIns7d: number
      activeStreaks: number
      streakSum: number
    }
  >()

  let totalCheckIns7d = 0

  for (const work of recurringWorks) {
    const state = work.cadenceState
    const pillar = resolvePillar(work)
    const intervalDays = resolveIntervalDays(state)
    const checkIns = readRecentCheckInTimestamps(state)

    const currentStreak = resolveNonNegativeInt(state.currentStreak)
    const bestStreak = Math.max(resolveNonNegativeInt(state.bestStreak), currentStreak)
    const skipCount = resolveNonNegativeInt(state.skipCount)

    const lastCompletedAt =
      resolveIsoString(state.lastCompletedAt) ??
      (checkIns.length > 0 ? checkIns[checkIns.length - 1] ?? null : null)
    const lastSkippedAt = resolveIsoString(state.lastSkippedAt)
    const lastCheckInAt =
      resolveIsoString(state.lastCheckInAt) ?? lastCompletedAt ?? lastSkippedAt

    let recentCheckIns7d = 0
    for (const ts of checkIns) {
      const tsMs = Date.parse(ts)
      if (Number.isFinite(tsMs) && tsMs >= sevenDaysAgoMs && tsMs <= nowMs) {
        recentCheckIns7d += 1
      }
    }
    totalCheckIns7d += recentCheckIns7d

    const storedNextDue = resolveIsoString(state.nextDueAt)
    let nextGentleWindowAt: string
    if (storedNextDue) {
      nextGentleWindowAt = storedNextDue
    } else if (lastCheckInAt) {
      const baseMs = Date.parse(lastCheckInAt)
      const nextMs = clampDateMs(baseMs + intervalDays * MS_PER_DAY)
      nextGentleWindowAt = new Date(nextMs).toISOString()
    } else {
      nextGentleWindowAt = resolveIsoString(work.createdAt) ?? effectiveNowIso
    }

    const nextWindowMs = Date.parse(nextGentleWindowAt)
    const dueForGentleNudge =
      work.status === 'ready' || (Number.isFinite(nextWindowMs) && nowMs >= nextWindowMs)

    const item: LifeRhythmItem = {
      work,
      pillar,
      intervalDays,
      currentStreak,
      bestStreak,
      recentCheckIns7d,
      lastCheckInAt,
      lastCompletedAt,
      lastSkippedAt,
      nextGentleWindowAt,
      dueForGentleNudge,
      skipCount,
    }
    rhythms.push(item)

    const bucket = pillarMap.get(pillar) ?? {
      totalRhythms: 0,
      dueForGentleNudge: 0,
      recentCheckIns7d: 0,
      activeStreaks: 0,
      streakSum: 0,
    }
    bucket.totalRhythms += 1
    if (dueForGentleNudge) bucket.dueForGentleNudge += 1
    bucket.recentCheckIns7d += recentCheckIns7d
    if (currentStreak > 0) bucket.activeStreaks += 1
    bucket.streakSum += currentStreak
    pillarMap.set(pillar, bucket)
  }

  rhythms.sort(
    (a, b) =>
      Number(b.dueForGentleNudge) - Number(a.dueForGentleNudge) ||
      a.pillar.localeCompare(b.pillar) ||
      a.nextGentleWindowAt.localeCompare(b.nextGentleWindowAt) ||
      a.work.id.localeCompare(b.work.id),
  )

  const gentleNudges = rhythms.filter((r) => r.dueForGentleNudge)

  const pillarSummary: LifePillarSummary[] = [...pillarMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pillar, agg]) => ({
      pillar,
      totalRhythms: agg.totalRhythms,
      dueForGentleNudge: agg.dueForGentleNudge,
      recentCheckIns7d: agg.recentCheckIns7d,
      activeStreaks: agg.activeStreaks,
      averageStreak:
        agg.totalRhythms > 0 ? Number((agg.streakSum / agg.totalRhythms).toFixed(2)) : 0,
    }))

  return {
    lens: 'life',
    generatedAt: effectiveNowIso,
    rhythms,
    gentleNudges,
    pillarSummary,
    stats: {
      totalRhythms: rhythms.length,
      dueForGentleNudgeCount: gentleNudges.length,
      totalCheckIns7d,
    },
  }
}

/**
 * Records a forgiving Life Rhythm check-in (`completed` or compassionate `skipped`) on a
 * single persistent `cadence === 'recurring'` Work without ever creating overdue backlog copies.
 */
export function recordLifeCheckIn(
  kernel: WorkKernel,
  workId: WorkId,
  opts: RecordLifeCheckInOptions,
): RecordLifeCheckInResult {
  if (opts.outcome !== 'completed' && opts.outcome !== 'skipped') {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid check-in outcome '${String(opts.outcome)}'. Expected 'completed' or 'skipped'`,
    )
  }

  const actor = opts.actor ?? 'human'
  const note =
    typeof opts.note === 'string' ? Array.from(opts.note.trim()).slice(0, 500).join('') : ''
  const nowMs = kernel.clock.nowMs()
  const nowIso = kernel.clock.nowIso()

  return kernel.store.transaction(() => {
    const work = kernel.repo.requireWork(workId)
    if (work.cadence !== 'recurring') {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `recordLifeCheckIn requires cadence='recurring' (work ${workId} has '${work.cadence}')`,
        { workId, cadence: work.cadence },
      )
    }
    if (work.status === 'superseded' || work.status === 'composted') {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Cannot check in to archived work ${workId} (status='${work.status}')`,
        { workId, status: work.status },
      )
    }

    const state = work.cadenceState
    const pillar = resolvePillar(work)
    const intervalDays = resolveIntervalDays(state)
    const intervalMs = Math.round(intervalDays * MS_PER_DAY)
    const nextDueAt = new Date(clampDateMs(nowMs + intervalMs)).toISOString()

    const prevCurrentStreak = resolveNonNegativeInt(state.currentStreak)
    const prevBestStreak = Math.max(resolveNonNegativeInt(state.bestStreak), prevCurrentStreak)
    const prevSkipCount = resolveNonNegativeInt(state.skipCount)
    const prevCheckIns = readRecentCheckInTimestamps(state)

    let currentStreak: number
    let bestStreak: number
    let nextCheckIns: string[]
    let skipCount: number
    let lastCompletedAt = resolveIsoString(state.lastCompletedAt)
    let lastSkippedAt = resolveIsoString(state.lastSkippedAt)

    if (opts.outcome === 'completed') {
      currentStreak = prevCurrentStreak + 1
      bestStreak = Math.max(prevBestStreak, currentStreak)
      nextCheckIns = [...prevCheckIns, nowIso].slice(-MAX_RECENT_CHECKINS)
      skipCount = prevSkipCount
      lastCompletedAt = nowIso
    } else {
      // Compassionate skip: advance cleanly without punitive backlog, preserving bestStreak
      currentStreak = 0
      bestStreak = prevBestStreak
      nextCheckIns = prevCheckIns
      skipCount = prevSkipCount + 1
      lastSkippedAt = nowIso
    }

    const nextCadenceState: Record<string, unknown> = {
      ...state,
      gentle: true,
      intervalDays,
      intervalMs,
      nextDueAt,
      currentStreak,
      bestStreak,
      skipCount,
      checkIns: nextCheckIns,
      lastCheckInAt: nowIso,
      lastOutcome: opts.outcome,
      ...(lastCompletedAt ? { lastCompletedAt } : {}),
      ...(lastSkippedAt ? { lastSkippedAt } : {}),
      ...(note.length > 0 ? { lastNote: note } : {}),
    }

    const updatedWork = kernel.repo.updateWork(workId, {
      status: 'done',
      cadenceState: nextCadenceState,
    })

    const event = kernel.repo.appendEvent({
      workId,
      actor,
      type: 'life.checkin',
      payload: {
        outcome: opts.outcome,
        pillar,
        intervalDays,
        currentStreak,
        bestStreak,
        skipCount,
        nextDueAt,
        note,
      },
    })

    return {
      work: updatedWork,
      outcome: opts.outcome,
      currentStreak,
      bestStreak,
      nextGentleWindowAt: nextDueAt,
      event,
    }
  })
}
