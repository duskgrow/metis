import { enforceForkGuards } from '../guards/fork-bomb.ts'
import type { WorkKernel } from '../kernel.ts'
import type { WorkRepo } from '../ledger/repo.ts'
import type { Work, WorkEvent, WorkId } from '../types.ts'

const MS_PER_DAY = 86_400_000
const DEFAULT_WINDOW_DAYS = 30
const MIN_WINDOW_DAYS = 1
const MAX_WINDOW_DAYS = 365
const DEFAULT_MIN_OCCURRENCES = 2
const MIN_OCCURRENCES_FLOOR = 1
const MAX_OCCURRENCES_CAP = 100
const MAX_EVIDENCE_SEQS = 20

export const FRICTION_SIGNAL_EVENT_TYPES = [
  'friction.recorded',
  'guard.overridden',
  'run.handback',
  'work.contradicted',
  'intake.contradiction_detected',
  'work.superseded',
] as const

export type FrictionClusterKind =
  | 'guard_override'
  | 'run_handback'
  | 'contradiction'
  | 'supersede_churn'
  | 'friction'

export interface EvolutionProposal {
  readonly title: string
  readonly rationale: string
  readonly livingSpec: string
  readonly acceptance: readonly string[]
}

export interface FrictionCluster {
  readonly patternKey: string
  readonly kind: FrictionClusterKind
  readonly count: number
  readonly projectKey: string | null
  readonly evidenceEventSeqs: readonly number[]
  readonly firstSeenAt: string
  readonly lastSeenAt: string
  readonly sampleSummary: string
  readonly suggestedProposal: EvolutionProposal
}

export interface SynthesizeFrictionOptions {
  readonly nowIso?: string
  readonly windowDays?: number
  readonly minOccurrences?: number
}

export interface EvolutionLensView {
  readonly lens: 'evolution'
  readonly generatedAt: string
  readonly windowDays: number
  readonly minOccurrences: number
  readonly clusters: readonly FrictionCluster[]
  readonly openMetaWorks: readonly Work[]
  readonly unaddressedClusters: readonly FrictionCluster[]
  readonly stats: {
    readonly clusterCount: number
    readonly openMetaWorkCount: number
    readonly unaddressedClusterCount: number
    readonly totalFrictionEvents: number
  }
}

export interface ProposeMetaWorksOptions extends SynthesizeFrictionOptions {
  readonly actor?: string
}

export interface ProposeMetaWorksResult {
  readonly generatedAt: string
  readonly windowDays: number
  readonly minOccurrences: number
  readonly clusters: readonly FrictionCluster[]
  readonly createdWorks: readonly Work[]
  readonly skippedPatterns: readonly string[]
}

function clampWindowDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_WINDOW_DAYS
  return Math.min(MAX_WINDOW_DAYS, Math.max(MIN_WINDOW_DAYS, Math.trunc(value)))
}

function clampMinOccurrences(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MIN_OCCURRENCES
  return Math.min(MAX_OCCURRENCES_CAP, Math.max(MIN_OCCURRENCES_FLOOR, Math.trunc(value)))
}

function normalizeSlug(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return cleaned.length > 0 ? cleaned : fallback
}

function readStringField(payload: Readonly<Record<string, unknown>>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = payload[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return null
}

function bucketHandbackReason(rawReason: string | null): string {
  if (!rawReason) return 'general'
  if (/out[\s_-]*of[\s_-]*scope/i.test(rawReason)) return 'out_of_scope'
  if (/watermark|context[\s_-]*(limit|full|overflow)/i.test(rawReason)) return 'watermark'
  if (/block(ed|er)|dependency|waiting/i.test(rawReason)) return 'blocked'
  if (/timeout|timed[\s_-]*out/i.test(rawReason)) return 'timeout'
  if (/ambig|clarif|unclear/i.test(rawReason)) return 'ambiguous'
  if (/permis|auth|forbidden|credential/i.test(rawReason)) return 'permission'
  if (/conflict|contradict/i.test(rawReason)) return 'conflict'

  const head = rawReason.split(':')[0] ?? rawReason
  const shortPhrase = head.trim().split(/\s+/).slice(0, 4).join(' ')
  return normalizeSlug(shortPhrase, 'general')
}

function resolveProjectKeyForEvent(
  repo: WorkRepo,
  event: WorkEvent,
  workProjectCache: Map<WorkId, string | null>,
): string | null {
  const fromPayload = readStringField(event.payload, ['projectKey', 'project'])
  if (fromPayload) return fromPayload

  const candidateIds: WorkId[] = []
  if (event.workId) candidateIds.push(event.workId)
  const payloadOld = event.payload.oldWorkId
  if (typeof payloadOld === 'string' && payloadOld.startsWith('wrk_')) {
    candidateIds.push(payloadOld as WorkId)
  }
  const payloadTarget = event.payload.targetWorkId
  if (typeof payloadTarget === 'string' && payloadTarget.startsWith('wrk_')) {
    candidateIds.push(payloadTarget as WorkId)
  }

  for (const id of candidateIds) {
    if (workProjectCache.has(id)) {
      const cached = workProjectCache.get(id) ?? null
      if (cached) return cached
      continue
    }
    const work = repo.getWork(id)
    const pk = work?.projectKey ?? null
    workProjectCache.set(id, pk)
    if (pk) return pk
  }
  return null
}

function extractSampleSummary(event: WorkEvent): string {
  const raw =
    readStringField(event.payload, [
      'reason',
      'summary',
      'conflictSummary',
      'message',
      'title',
      'guard',
      'kind',
      'category',
    ]) ?? `${event.type} by ${event.actor}`
  return raw.length > 200 ? `${raw.slice(0, 197)}...` : raw
}

function buildSuggestedProposal(params: {
  readonly patternKey: string
  readonly kind: FrictionClusterKind
  readonly count: number
  readonly projectKey: string | null
  readonly sampleSummary: string
  readonly windowDays: number
  readonly evidenceEventSeqs: readonly number[]
}): EvolutionProposal {
  const scopeLabel = params.projectKey ? `[${params.projectKey}]` : '[metis-system]'
  const detail = params.patternKey.includes(':')
    ? params.patternKey.slice(params.patternKey.indexOf(':') + 1)
    : params.patternKey
  const seqSummary = params.evidenceEventSeqs.join(', ')

  switch (params.kind) {
    case 'guard_override': {
      const title = `Tune fork guard policy for ${detail}`
      const rationale = `Observed ${params.count} guard override(s) for '${detail}' over the last ${params.windowDays}d ${scopeLabel}. Sample: ${params.sampleSummary}`
      const livingSpec = [
        `## Double-Loop Trigger`,
        `- Pattern: \`${params.patternKey}\``,
        `- Occurrences: ${params.count} within ${params.windowDays} day(s)`,
        `- Evidence event seqs: [${seqSummary}]`,
        `- Latest sample: ${params.sampleSummary}`,
        '',
        `## Evolution Goal`,
        `Evaluate whether the '${detail}' guard threshold, intake shaping workflow, or template defaults should be adjusted so legitimate work no longer requires repeated manual overrides.`,
      ].join('\n')
      return {
        title,
        rationale,
        livingSpec,
        acceptance: [
          `Audit evidence events [${seqSummary}] for root cause of '${detail}' overrides`,
          `Document and apply a policy or workflow adjustment that prevents repeated overrides`,
        ],
      }
    }

    case 'run_handback': {
      const title = `Reduce worker handback friction (${detail})`
      const rationale = `Observed ${params.count} worker handback(s) matching '${detail}' over the last ${params.windowDays}d ${scopeLabel}. Sample: ${params.sampleSummary}`
      const livingSpec = [
        `## Double-Loop Trigger`,
        `- Pattern: \`${params.patternKey}\``,
        `- Occurrences: ${params.count} within ${params.windowDays} day(s)`,
        `- Evidence event seqs: [${seqSummary}]`,
        `- Latest sample: ${params.sampleSummary}`,
        '',
        `## Evolution Goal`,
        `Improve pre-dispatch shaping, boot-context compilation, or routing rules so workers do not repeatedly hand back tasks for '${detail}'.`,
      ].join('\n')
      return {
        title,
        rationale,
        livingSpec,
        acceptance: [
          `Identify why runs repeatedly handed back with '${detail}'`,
          `Add preflight context or routing guidance to eliminate avoidable handbacks`,
        ],
      }
    }

    case 'contradiction': {
      const title = `Resolve recurring spec contradictions in ${detail}`
      const rationale = `Observed ${params.count} work contradiction(s) in '${detail}' over the last ${params.windowDays}d. Sample: ${params.sampleSummary}`
      const livingSpec = [
        `## Double-Loop Trigger`,
        `- Pattern: \`${params.patternKey}\``,
        `- Occurrences: ${params.count} within ${params.windowDays} day(s)`,
        `- Evidence event seqs: [${seqSummary}]`,
        `- Latest sample: ${params.sampleSummary}`,
        '',
        `## Evolution Goal`,
        `Consolidate conflicting architectural decisions and publish a single canonical decision/spec artifact for '${detail}' so future intake stays aligned.`,
      ].join('\n')
      return {
        title,
        rationale,
        livingSpec,
        acceptance: [
          `Reconcile active conflicting works and record a canonical decision artifact for '${detail}'`,
          `Ensure stale or superseded specs are cleaned up so intake alignment improves`,
        ],
      }
    }

    case 'supersede_churn': {
      const title = `Stabilize supersede churn in ${detail}`
      const rationale = `Observed ${params.count} work supersede event(s) in '${detail}' over the last ${params.windowDays}d. Sample: ${params.sampleSummary}`
      const livingSpec = [
        `## Double-Loop Trigger`,
        `- Pattern: \`${params.patternKey}\``,
        `- Occurrences: ${params.count} within ${params.windowDays} day(s)`,
        `- Evidence event seqs: [${seqSummary}]`,
        `- Latest sample: ${params.sampleSummary}`,
        '',
        `## Evolution Goal`,
        `Investigate why works in '${detail}' are repeatedly superseded before completion and tighten upfront shaping / prototype boundaries.`,
      ].join('\n')
      return {
        title,
        rationale,
        livingSpec,
        acceptance: [
          `Review superseded work chains in '${detail}' and extract reusable heritage lessons`,
          `Define clearer shaping acceptance gates before moving work to ready`,
        ],
      }
    }

    case 'friction': {
      const title = `Eliminate recurring workflow friction (${detail})`
      const rationale = `Observed ${params.count} recorded friction signal(s) for '${detail}' over the last ${params.windowDays}d ${scopeLabel}. Sample: ${params.sampleSummary}`
      const livingSpec = [
        `## Double-Loop Trigger`,
        `- Pattern: \`${params.patternKey}\``,
        `- Occurrences: ${params.count} within ${params.windowDays} day(s)`,
        `- Evidence event seqs: [${seqSummary}]`,
        `- Latest sample: ${params.sampleSummary}`,
        '',
        `## Evolution Goal`,
        `Address the systemic root cause behind recurring '${detail}' friction signals rather than absorbing them repeatedly.`,
      ].join('\n')
      return {
        title,
        rationale,
        livingSpec,
        acceptance: [
          `Diagnose systemic root cause across friction events [${seqSummary}]`,
          `Implement durable guardrail, automation, or process fix for '${detail}'`,
        ],
      }
    }
  }
}

interface ClassifiedFrictionEvent {
  readonly patternKey: string
  readonly kind: FrictionClusterKind
  readonly projectKey: string | null
  readonly summary: string
}

function classifyFrictionEvent(
  repo: WorkRepo,
  event: WorkEvent,
  workProjectCache: Map<WorkId, string | null>,
): ClassifiedFrictionEvent | null {
  const projectKey = resolveProjectKeyForEvent(repo, event, workProjectCache)
  const summary = extractSampleSummary(event)

  switch (event.type) {
    case 'guard.overridden': {
      const code = readStringField(event.payload, ['guard', 'code', 'rule'])
      return {
        patternKey: `guard:${normalizeSlug(code, 'unknown')}`,
        kind: 'guard_override',
        projectKey,
        summary,
      }
    }

    case 'run.handback': {
      const rawReason = readStringField(event.payload, ['reasonBucket', 'category', 'reason'])
      const bucket = bucketHandbackReason(rawReason)
      return {
        patternKey: `handback:${bucket}`,
        kind: 'run_handback',
        projectKey,
        summary,
      }
    }

    case 'work.contradicted':
    case 'intake.contradiction_detected': {
      return {
        patternKey: `contradiction:${normalizeSlug(projectKey ?? 'global', 'global')}`,
        kind: 'contradiction',
        projectKey,
        summary,
      }
    }

    case 'work.superseded': {
      return {
        patternKey: `supersede_churn:${normalizeSlug(projectKey ?? 'global', 'global')}`,
        kind: 'supersede_churn',
        projectKey,
        summary,
      }
    }

    case 'friction.recorded': {
      const rawKind = readStringField(event.payload, [
        'kind',
        'category',
        'code',
        'pattern',
        'reason',
      ])
      return {
        patternKey: `friction:${normalizeSlug(rawKind, 'general')}`,
        kind: 'friction',
        projectKey,
        summary,
      }
    }

    default:
      return null
  }
}

function extractGuardSlug(event: WorkEvent): string | null {
  const guard = readStringField(event.payload, ['guard', 'code', 'rule'])
  if (!guard) return null
  return normalizeSlug(guard, 'unknown')
}

/**
 * Scans append-only `events` within `windowDays` and clusters recurring friction signals
 * by canonical `patternKey`, returning deterministic proposals for double-loop evolution.
 */
export function synthesizeFrictionClusters(
  repo: WorkRepo,
  opts: SynthesizeFrictionOptions = {},
): FrictionCluster[] {
  const fallbackNowMs = repo.store.clock.nowMs()
  const parsedNowMs = opts.nowIso ? Date.parse(opts.nowIso) : fallbackNowMs
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : fallbackNowMs
  const windowDays = clampWindowDays(opts.windowDays)
  const minOccurrences = clampMinOccurrences(opts.minOccurrences)
  const cutoffMs = nowMs - windowDays * MS_PER_DAY

  const rawEvents = repo.listEvents({
    types: FRICTION_SIGNAL_EVENT_TYPES,
    order: 'asc',
  })

  const windowEvents = rawEvents.filter((event) => {
    const tsMs = Date.parse(event.ts)
    return Number.isFinite(tsMs) && tsMs >= cutoffMs && tsMs <= nowMs
  })

  // `enforceForkGuards` emits `guard.overridden` (seq N) immediately followed by a companion
  // `friction.recorded` (`category: 'fork_guard_override'`, seq N + 1) inside the same
  // transaction. Match on consecutive `seq` + `workId` + `actor` + guard code so a 1ms clock
  // tick between inserts never double-counts a single override.
  const guardOverridesBySeq = new Map<
    number,
    {
      readonly workId: WorkId | null
      readonly actor: string
      readonly guardSlug: string
    }
  >()
  for (const event of rawEvents) {
    if (event.type !== 'guard.overridden') continue
    const guardSlug = extractGuardSlug(event)
    if (guardSlug !== null) {
      guardOverridesBySeq.set(event.seq, {
        workId: event.workId,
        actor: event.actor,
        guardSlug,
      })
    }
  }

  const workProjectCache = new Map<WorkId, string | null>()
  const groups = new Map<
    string,
    {
      kind: FrictionClusterKind
      count: number
      seqs: number[]
      projectCounts: Map<string, number>
      firstSeenAt: string
      lastSeenAt: string
      sampleSummary: string
    }
  >()

  for (const event of windowEvents) {
    if (
      event.type === 'friction.recorded' &&
      event.payload.category === 'fork_guard_override'
    ) {
      const guardSlug = extractGuardSlug(event)
      const prevGuard = guardOverridesBySeq.get(event.seq - 1)
      if (
        guardSlug !== null &&
        prevGuard !== undefined &&
        prevGuard.workId === event.workId &&
        prevGuard.actor === event.actor &&
        prevGuard.guardSlug === guardSlug
      ) {
        continue
      }
    }

    const classified = classifyFrictionEvent(repo, event, workProjectCache)
    if (!classified) continue

    const existing = groups.get(classified.patternKey)
    if (existing) {
      existing.count += 1
      existing.seqs.push(event.seq)
      existing.lastSeenAt = event.ts
      existing.sampleSummary = classified.summary
      if (classified.projectKey) {
        existing.projectCounts.set(
          classified.projectKey,
          (existing.projectCounts.get(classified.projectKey) ?? 0) + 1,
        )
      }
    } else {
      const projectCounts = new Map<string, number>()
      if (classified.projectKey) {
        projectCounts.set(classified.projectKey, 1)
      }
      groups.set(classified.patternKey, {
        kind: classified.kind,
        count: 1,
        seqs: [event.seq],
        projectCounts,
        firstSeenAt: event.ts,
        lastSeenAt: event.ts,
        sampleSummary: classified.summary,
      })
    }
  }

  const clusters: FrictionCluster[] = []
  for (const [patternKey, agg] of groups) {
    if (agg.count < minOccurrences) continue

    let dominantProject: string | null = null
    let dominantCount = 0
    for (const [pk, cnt] of agg.projectCounts) {
      if (
        cnt > dominantCount ||
        (cnt === dominantCount && dominantProject !== null && pk.localeCompare(dominantProject) < 0)
      ) {
        dominantProject = pk
        dominantCount = cnt
      }
    }

    const evidenceEventSeqs = agg.seqs.slice(-MAX_EVIDENCE_SEQS)
    const suggestedProposal = buildSuggestedProposal({
      patternKey,
      kind: agg.kind,
      count: agg.count,
      projectKey: dominantProject,
      sampleSummary: agg.sampleSummary,
      windowDays,
      evidenceEventSeqs,
    })

    clusters.push({
      patternKey,
      kind: agg.kind,
      count: agg.count,
      projectKey: dominantProject,
      evidenceEventSeqs,
      firstSeenAt: agg.firstSeenAt,
      lastSeenAt: agg.lastSeenAt,
      sampleSummary: agg.sampleSummary,
      suggestedProposal,
    })
  }

  clusters.sort(
    (a, b) =>
      b.count - a.count ||
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      a.patternKey.localeCompare(b.patternKey),
  )

  return clusters
}

function listOpenWorks(repo: WorkRepo): Work[] {
  return repo.listWorks({
    statuses: ['shaping', 'plan_review', 'ready', 'active', 'blocked', 'review'],
  })
}

export function buildEvolutionLensView(
  repo: WorkRepo,
  opts: SynthesizeFrictionOptions = {},
): EvolutionLensView {
  const fallbackNowMs = repo.store.clock.nowMs()
  const parsedNowMs = opts.nowIso ? Date.parse(opts.nowIso) : fallbackNowMs
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : fallbackNowMs
  const effectiveNowIso = new Date(nowMs).toISOString()
  const windowDays = clampWindowDays(opts.windowDays)
  const minOccurrences = clampMinOccurrences(opts.minOccurrences)

  const clusters = synthesizeFrictionClusters(repo, {
    nowIso: effectiveNowIso,
    windowDays,
    minOccurrences,
  })

  const openWorks = listOpenWorks(repo)
  const openMetaWorks = openWorks.filter(
    (w) => w.traits.metaWork === true || w.traits.lens === 'evolution',
  )
  const activePatternKeys = new Set<string>()
  for (const work of openWorks) {
    if (typeof work.traits.frictionPattern === 'string' && work.traits.frictionPattern.length > 0) {
      activePatternKeys.add(work.traits.frictionPattern)
    }
  }

  const unaddressedClusters = clusters.filter((c) => !activePatternKeys.has(c.patternKey))
  const totalFrictionEvents = clusters.reduce((sum, c) => sum + c.count, 0)

  return {
    lens: 'evolution',
    generatedAt: effectiveNowIso,
    windowDays,
    minOccurrences,
    clusters,
    openMetaWorks,
    unaddressedClusters,
    stats: {
      clusterCount: clusters.length,
      openMetaWorkCount: openMetaWorks.length,
      unaddressedClusterCount: unaddressedClusters.length,
      totalFrictionEvents,
    },
  }
}

/**
 * Synthesizes recurring friction clusters and idempotently proposes first-class
 * MetaWork items (`status: 'shaping'`) for every unaddressed `patternKey` inside a
 * single atomic synchronous SQLite `BEGIN IMMEDIATE` transaction.
 */
export async function proposeMetaWorks(
  kernel: WorkKernel,
  opts: ProposeMetaWorksOptions = {},
): Promise<ProposeMetaWorksResult> {
  const actor = opts.actor ?? 'lens:evolution'
  const fallbackNowMs = kernel.clock.nowMs()
  const parsedNowMs = opts.nowIso ? Date.parse(opts.nowIso) : fallbackNowMs
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : fallbackNowMs
  const effectiveNowIso = new Date(nowMs).toISOString()
  const windowDays = clampWindowDays(opts.windowDays)
  const minOccurrences = clampMinOccurrences(opts.minOccurrences)

  return kernel.store.transaction(() => {
    const clusters = synthesizeFrictionClusters(kernel.repo, {
      nowIso: effectiveNowIso,
      windowDays,
      minOccurrences,
    })

    const existingPatterns = new Set<string>()
    for (const work of listOpenWorks(kernel.repo)) {
      if (
        typeof work.traits.frictionPattern === 'string' &&
        work.traits.frictionPattern.length > 0
      ) {
        existingPatterns.add(work.traits.frictionPattern)
      }
    }

    const createdWorks: Work[] = []
    const skippedPatterns: string[] = []

    for (const cluster of clusters) {
      if (existingPatterns.has(cluster.patternKey)) {
        skippedPatterns.push(cluster.patternKey)
        continue
      }

      const proposal = cluster.suggestedProposal
      const projectKey = cluster.projectKey ?? 'metis-system'

      enforceForkGuards(
        kernel.repo,
        {
          title: proposal.title,
          status: 'shaping',
          acceptance: proposal.acceptance,
          actor,
        },
        kernel.forkPolicy,
      )

      const work = kernel.repo.createWork({
        title: proposal.title,
        summary: proposal.rationale,
        livingSpec: proposal.livingSpec,
        status: 'shaping',
        projectKey,
        acceptance: proposal.acceptance,
        traits: {
          lens: 'evolution',
          metaWork: true,
          frictionPattern: cluster.patternKey,
          frictionKind: cluster.kind,
          occurrenceCount: cluster.count,
          evidenceEventSeqs: cluster.evidenceEventSeqs,
          proposal: {
            title: proposal.title,
            rationale: proposal.rationale,
            sampleSummary: cluster.sampleSummary,
          },
        },
      })

      kernel.repo.appendEvent({
        workId: work.id,
        runId: null,
        actor,
        type: 'work.created',
        payload: {
          title: work.title,
          status: work.status,
          cadence: work.cadence,
          projectKey: work.projectKey,
          parentId: null,
        },
      })

      kernel.repo.appendEvent({
        workId: work.id,
        actor,
        type: 'evolution.meta_work_proposed',
        payload: {
          patternKey: cluster.patternKey,
          kind: cluster.kind,
          count: cluster.count,
          evidenceEventSeqs: cluster.evidenceEventSeqs,
          projectKey: work.projectKey,
        },
      })

      existingPatterns.add(cluster.patternKey)
      createdWorks.push(work)
    }

    return {
      generatedAt: effectiveNowIso,
      windowDays,
      minOccurrences,
      clusters,
      createdWorks,
      skippedPatterns,
    }
  })
}
