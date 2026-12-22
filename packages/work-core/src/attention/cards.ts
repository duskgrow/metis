import type { WorkRepo } from '../ledger/repo.ts'
import {
  type ArtifactId,
  type AttentionLevel,
  type CardId,
  type DigestSummary,
  type GlassBoxCard,
  type GlassBoxCardAction,
  type GlassBoxCardKind,
  type MountId,
  type ReadyFrontierEntry,
  type ReviewBackpressureStatus,
  type RiskLevel,
  type RunId,
  type WorkId,
} from '../types.ts'

export interface AttentionPolicy {
  readonly maxPendingReviews: number
  readonly maxAndonsPer4h: number
}

export const DEFAULT_ATTENTION_POLICY: AttentionPolicy = {
  maxPendingReviews: 8,
  maxAndonsPer4h: 2,
}

export interface AttentionClassificationInput {
  readonly kind: GlassBoxCardKind | 'status_tick'
  readonly risk: RiskLevel
  readonly reversible: boolean
  readonly consecutiveFailures?: number
  readonly isConflict?: boolean
  readonly isSafetyTrip?: boolean
  readonly andonsInLast4h?: number
}

export function classifyAttentionLevel(
  input: AttentionClassificationInput,
  policy: AttentionPolicy = DEFAULT_ATTENTION_POLICY,
): AttentionLevel {
  if (input.kind === 'status_tick') return 'L0'
  if (input.isSafetyTrip) return 'L3'

  const highIrreversible = (input.risk === 'high' || input.risk === 'critical') && !input.reversible
  const repeatedFailure = (input.consecutiveFailures ?? 0) >= 3
  const wantsL3 =
    input.isConflict === true ||
    input.kind === 'conflict' ||
    highIrreversible ||
    repeatedFailure ||
    input.kind === 'andon'

  if (wantsL3) {
    // Rate-limit non-safety L3 andons during focus windows -> degrade to L2 digest
    if (
      input.kind === 'andon' &&
      !highIrreversible &&
      (input.andonsInLast4h ?? 0) >= policy.maxAndonsPer4h
    ) {
      return 'L2'
    }
    return 'L3'
  }

  if (input.kind === 'review' || input.kind === 'decision' || input.kind === 'digest') {
    return 'L2'
  }

  return 'L1'
}

export function isReviewBackpressured(
  repo: WorkRepo,
  policy: AttentionPolicy = DEFAULT_ATTENTION_POLICY,
): ReviewBackpressureStatus {
  const counts = repo.countWorksByStatus()
  const pendingReviews = counts.review
  const backpressured = pendingReviews >= policy.maxPendingReviews
  return {
    backpressured,
    pendingReviews,
    maxPendingReviews: policy.maxPendingReviews,
    recommendedAction: backpressured
      ? 'pause_execute_run_audit_or_hygiene'
      : 'dispatch_execute',
  }
}

function clampText(text: string, maxChars: number): string {
  const trimmed = text.trim()
  const chars = Array.from(trimmed)
  if (chars.length <= maxChars) return trimmed
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

export interface BuildGlassBoxCardInput {
  readonly cardId: CardId
  readonly workId: WorkId
  readonly kind: GlassBoxCardKind
  readonly attentionLevel?: AttentionLevel
  readonly createdAt: string
  readonly badge: string
  readonly title: string
  readonly deltaLine: string
  readonly risk: RiskLevel
  readonly reversible: boolean
  readonly confidence: number
  readonly actions?: readonly GlassBoxCardAction[]
  readonly rationale?: string
  readonly rejectedOptions?: GlassBoxCard['l2']['rejectedOptions']
  readonly semanticDiffChunks?: GlassBoxCard['l2']['semanticDiffChunks']
  readonly testProofs?: GlassBoxCard['l2']['testProofs']
  readonly seamfulBlindspots?: readonly string[]
  readonly artifactRefs?: GlassBoxCard['l3']['artifactRefs']
  readonly runIds?: readonly RunId[]
  readonly eventSeqRange?: readonly [number, number]
  readonly workspaceDiffRef?: {
    readonly mountId: MountId
    readonly fromSnapId: string
    readonly toSnapId: string
  }
  readonly externalReviewUrl?: string
}

export function buildGlassBoxCard(input: BuildGlassBoxCardInput): GlassBoxCard {
  const intentionalFriction =
    (input.risk === 'high' || input.risk === 'critical') && !input.reversible
  const attentionLevel =
    input.attentionLevel ??
    classifyAttentionLevel({
      kind: input.kind,
      risk: input.risk,
      reversible: input.reversible,
      isConflict: input.kind === 'conflict',
    })

  const defaultActions: readonly GlassBoxCardAction[] = input.actions ?? [
    {
      id: 'approve',
      label: 'Approve',
      primary: true,
      requiresChecklist: intentionalFriction
        ? ['Verified impact and irreversible blast radius', 'Reviewed L2 rationale and proofs']
        : undefined,
    },
    { id: 'redirect', label: 'Redirect' },
    { id: 'defer', label: 'Defer' },
  ]

  const actions = defaultActions.map((action) => {
    if (
      intentionalFriction &&
      action.primary &&
      (!action.requiresChecklist || action.requiresChecklist.length === 0)
    ) {
      return {
        ...action,
        requiresChecklist: ['Confirm irreversible high-risk action'],
      }
    }
    return action
  })

  return {
    cardId: input.cardId,
    workId: input.workId,
    kind: input.kind,
    attentionLevel,
    createdAt: input.createdAt,
    l1: {
      badge: input.badge,
      title: clampText(input.title, 48),
      deltaLine: clampText(input.deltaLine, 80),
      risk: input.risk,
      reversible: input.reversible,
      intentionalFriction,
      confidence: Math.min(1, Math.max(0, input.confidence)),
      actions,
    },
    l2: {
      rationale: input.rationale ?? '',
      rejectedOptions: input.rejectedOptions ?? [],
      semanticDiffChunks: input.semanticDiffChunks ?? [],
      testProofs: input.testProofs ?? [],
      seamfulBlindspots: input.seamfulBlindspots ?? [],
    },
    l3: {
      artifactRefs: input.artifactRefs ?? [],
      runIds: input.runIds ?? [],
      eventSeqRange: input.eventSeqRange ?? [0, 0],
      workspaceDiffRef: input.workspaceDiffRef,
      externalReviewUrl: input.externalReviewUrl,
    },
  }
}

export function buildCardForWork(
  repo: WorkRepo,
  workId: WorkId,
  opts: {
    readonly kind?: GlassBoxCardKind
    readonly risk?: RiskLevel
    readonly reversible?: boolean
    readonly confidence?: number
  } = {},
): GlassBoxCard {
  const work = repo.requireWork(workId)
  const artifacts = repo.listArtifacts({ workId })
  const runs = repo.listRuns({ workId })
  const eventSeqRange = repo.getEventSeqRange(workId)
  const contradictions = repo
    .listEdges(workId, { direction: 'both', kind: 'contradicts' })
    .filter((edge) => {
      const peerId = edge.fromId === workId ? edge.toId : edge.fromId
      const peer = repo.getWork(peerId)
      return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
    })

  const kind: GlassBoxCardKind =
    opts.kind ??
    (contradictions.length > 0
      ? 'conflict'
      : work.status === 'review'
        ? 'review'
        : 'decision')

  const traitRisk: RiskLevel | undefined =
    work.traits.risk === 'low' ||
    work.traits.risk === 'medium' ||
    work.traits.risk === 'high' ||
    work.traits.risk === 'critical'
      ? work.traits.risk
      : undefined
  const traitReversible: boolean | undefined =
    typeof work.traits.reversible === 'boolean' ? work.traits.reversible : undefined

  const risk: RiskLevel =
    opts.risk ??
    (kind === 'conflict' ? 'high' : (traitRisk ?? (work.prototypeMode ? 'low' : 'medium')))
  const reversible = opts.reversible ?? (kind === 'conflict' ? false : (traitReversible ?? true))

  const decisionArt = artifacts.find((a) => a.kind === 'decision')
  const proofArts = artifacts.filter((a) => a.kind === 'proof')
  const staleArts = artifacts.filter((a) => a.freshness === 'stale')

  const blindspots: string[] = []
  if (work.acceptance.length === 0) {
    blindspots.push('No explicit acceptance criteria recorded')
  }
  if (proofArts.length === 0) {
    blindspots.push('No automated proof artifact attached yet')
  }
  if (staleArts.length > 0) {
    blindspots.push(`${staleArts.length} stale artifact(s) detected`)
  }
  if (work.traits.stale === true) {
    blindspots.push('Work is marked stale due to upstream change or anchor drift')
  }

  const badgePrefix = work.projectKey ? work.projectKey.toUpperCase() : 'WORK'

  return buildGlassBoxCard({
    cardId: repo.idGen.next('crd') as CardId,
    workId: work.id,
    kind,
    createdAt: repo.store.clock.nowIso(),
    badge: `${badgePrefix} · ${work.status.toUpperCase()}`,
    title: work.title,
    deltaLine:
      decisionArt?.l1Summary ||
      work.summary ||
      `${artifacts.length} artifact(s), ${runs.length} run(s)`,
    risk,
    reversible,
    confidence: opts.confidence ?? (proofArts.length > 0 ? 0.85 : 0.6),
    rationale: decisionArt?.l1Summary || work.livingSpec || work.summary || work.title,
    testProofs: proofArts.map((p) => ({
      label: p.title,
      status: p.l2Detail.status === 'failed' ? 'failed' : 'passed',
      summary: p.l1Summary || p.title,
      artifactId: p.id as ArtifactId,
    })),
    seamfulBlindspots: blindspots,
    artifactRefs: artifacts.map((a) => ({
      artifactId: a.id,
      kind: a.kind,
      contentHash: a.contentHash,
      uri: `work://artifact/${a.id}`,
    })),
    runIds: runs.map((r) => r.id),
    eventSeqRange,
  })
}

export function buildDigestSummary(
  repo: WorkRepo,
  topReady: readonly ReadyFrontierEntry[],
  policy: AttentionPolicy = DEFAULT_ATTENTION_POLICY,
): DigestSummary {
  const counts = repo.countWorksByStatus()
  const backpressure = isReviewBackpressured(repo, policy)
  const reviewWorks = repo.listWorks({ statuses: ['review'] })
  const pendingReviewCards = reviewWorks.map((w) => buildCardForWork(repo, w.id, { kind: 'review' }))

  // Find blocked works involved in active contradictions (deduplicated per canonical pair key)
  const blockedWorks = repo.listWorks({ statuses: ['blocked'] })
  const seenConflictPairs = new Set<string>()
  const conflictCards: GlassBoxCard[] = []
  for (const w of blockedWorks) {
    const conflicts = repo
      .listEdges(w.id, { direction: 'both', kind: 'contradicts' })
      .filter((edge) => {
        const peerId = edge.fromId === w.id ? edge.toId : edge.fromId
        const peer = repo.getWork(peerId)
        return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
      })
    for (const edge of conflicts) {
      const pairKey =
        edge.fromId < edge.toId
          ? `${edge.fromId}::${edge.toId}`
          : `${edge.toId}::${edge.fromId}`
      if (seenConflictPairs.has(pairKey)) continue
      seenConflictPairs.add(pairKey)
      const cardWorkId = repo.getWork(edge.fromId)?.status === 'blocked' ? edge.fromId : w.id
      conflictCards.push(buildCardForWork(repo, cardWorkId, { kind: 'conflict' }))
    }
  }

  const activeWorks = repo.listWorks({
    statuses: ['shaping', 'ready', 'active', 'blocked', 'review'],
  })
  const staleWorkIds = activeWorks.filter((w) => w.traits.stale === true).map((w) => w.id)

  return {
    generatedAt: repo.store.clock.nowIso(),
    attentionLevel: 'L2',
    backpressure,
    counts,
    topReady,
    pendingReviewCards,
    conflictCards,
    staleWorkIds,
  }
}
