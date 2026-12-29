import type { WorkRepo } from '../ledger/repo.ts'
import {
  type Artifact,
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
  type Run,
  type RunId,
  type Work,
  type WorkAcceptanceCheckDto,
  type WorkAcceptanceCheckVerdict,
  type WorkId,
  type WorkLiveExecution,
  type WorkLiveExecutionState,
  type WorkStatus,
  type WorkStopReason,
} from '../types.ts'

const WORK_STATUS_BADGE_LABELS: Readonly<Record<WorkStatus, string>> = {
  shaping: '待澄清',
  plan_review: '待审方案',
  ready: '待执行',
  active: '执行中',
  blocked: '已阻塞',
  review: '待验收',
  done: '已完成',
  superseded: '已替代',
  composted: '已归档',
}

const AUTOMATED_VERIFIABLE_SIGNAL_RE =
  /(?:\b(?:ci|test(?:s|ing)?|unit(?:\s*test(?:s)?)?|typecheck|lint|build|verify(?::[a-z0-9_-]+)?|contract|playwright|tsc|eslint|vitest|review)\b|单测|测试|门禁|构建|类型检查|审查|复核|审计)/iu

const REVIEW_SIGNAL_RE = /(?:\breview\b|审查|复核|审计)/iu

const PASSING_REVIEW_VERDICTS = new Set(['pass', 'approved', 'ok'])
const FAILING_PROOF_STATUSES = new Set(['failed', 'fail', 'error', 'skipped'])
const PASSING_PROOF_STATUSES = new Set(['pass', 'passed'])
const PROOF_TEXT_FAIL_RE =
  /(?:\b(?:fail(?:ed|ure)?|error|skipped|0\s*\/\s*\d+|0\s+passed)\b|失败|报错|错误|未通过|0\s*\/\s*\d+\s*通过|0\s*通过)/iu
const PROOF_TEXT_PASS_RE = /(?:\b(?:pass(?:ed)?|all\s+passed|green|ok)\b|通过)/iu

const SUBJECTIVE_HUMAN_CONFIRM_RE =
  /(?:手感|视觉|观感|审美|美观|排版|配色|呼吸感|清爽|实机|人工确认|人类确认|手动确认|目视|主观|交互体验|用户体验|深浅主题|暗色主题|亮色主题|窄窗实测|\b(?:ux|visual(?:ly)?|look\s+and\s+feel|aesthetic|subjective|manual\s+(?:check|verify|verification|review|confirm(?:ation)?)|human\s+(?:check|verify|verification|review|confirm(?:ation)?))\b)/iu

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseAcceptanceCheckVerdict(value: unknown): WorkAcceptanceCheckVerdict | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized === 'verified') return 'verified'
  if (normalized === 'attention') return 'attention'
  if (normalized === 'pending' || normalized === 'unverified') return 'pending'
  return null
}

function normalizeExplicitAcceptanceCheck(
  text: string,
  raw: unknown,
): WorkAcceptanceCheckDto | null {
  if (typeof raw === 'string') {
    const verdict = parseAcceptanceCheckVerdict(raw)
    return verdict ? { text, verdict } : null
  }
  if (!isPlainRecord(raw)) return null
  const verdict = parseAcceptanceCheckVerdict(raw.verdict)
  if (!verdict) return null
  const evidence =
    typeof raw.evidence === 'string' && raw.evidence.trim().length > 0
      ? raw.evidence.trim()
      : typeof raw.note === 'string' && raw.note.trim().length > 0
        ? raw.note.trim()
        : undefined
  const rawArtId =
    typeof raw.artifactId === 'string' && raw.artifactId.trim().startsWith('art_')
      ? (raw.artifactId.trim() as ArtifactId)
      : typeof raw.evidenceRef === 'string' && raw.evidenceRef.trim().startsWith('art_')
        ? (raw.evidenceRef.trim() as ArtifactId)
        : undefined
  const verifiedBy =
    typeof raw.verifiedBy === 'string' && raw.verifiedBy.trim().length > 0
      ? raw.verifiedBy.trim()
      : undefined
  return {
    text,
    verdict,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(rawArtId !== undefined ? { artifactId: rawArtId } : {}),
    ...(verifiedBy !== undefined ? { verifiedBy } : {}),
  }
}

function parseExplicitAcceptanceChecksMap(
  raw: unknown,
): ReadonlyMap<string, WorkAcceptanceCheckDto> {
  const map = new Map<string, WorkAcceptanceCheckDto>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isPlainRecord(item)) continue
      const text = typeof item.text === 'string' ? item.text.trim() : ''
      if (!text) continue
      const normalized = normalizeExplicitAcceptanceCheck(text, item)
      if (normalized) {
        map.set(text, normalized)
      }
    }
    return map
  }
  if (isPlainRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      const text = key.trim()
      if (!text) continue
      const normalized = normalizeExplicitAcceptanceCheck(text, val)
      if (normalized) {
        map.set(text, normalized)
      }
    }
  }
  return map
}

function findLatestFreshArtifactByKind(
  artifacts: readonly Artifact[],
  kind: Artifact['kind'],
): Artifact | null {
  let latest: Artifact | null = null
  for (const art of artifacts) {
    if (art.kind !== kind || art.freshness !== 'fresh') continue
    if (!latest) {
      latest = art
      continue
    }
    if (art.createdAt.localeCompare(latest.createdAt) > 0) {
      latest = art
    }
  }
  return latest
}

function isFreshPassingProofArtifact(art: Artifact): boolean {
  if (art.kind !== 'proof' || art.freshness !== 'fresh') return false

  if (art.l2Detail.passed === false) return false
  const rawStatus =
    typeof art.l2Detail.status === 'string' ? art.l2Detail.status.trim().toLowerCase() : ''
  if (rawStatus.length > 0 && FAILING_PROOF_STATUSES.has(rawStatus)) return false
  if (typeof art.l2Detail.failedCount === 'number' && art.l2Detail.failedCount > 0) return false
  if (typeof art.l2Detail.passedCount === 'number' && art.l2Detail.passedCount <= 0) return false
  if (Array.isArray(art.l2Detail.testProofs)) {
    const hasFailedEntry = art.l2Detail.testProofs.some((entry) => {
      if (!isPlainRecord(entry)) return false
      const entryStatus =
        typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : ''
      return FAILING_PROOF_STATUSES.has(entryStatus)
    })
    if (hasFailedEntry) return false
  }

  if (art.l2Detail.passed === true) return true
  if (PASSING_PROOF_STATUSES.has(rawStatus)) return true
  if (typeof art.l2Detail.passedCount === 'number' && art.l2Detail.passedCount > 0) return true

  const hasExplicitStatusOrPassedFlag =
    art.l2Detail.passed !== undefined ||
    rawStatus.length > 0 ||
    typeof art.l2Detail.passedCount === 'number' ||
    typeof art.l2Detail.failedCount === 'number'
  if (hasExplicitStatusOrPassedFlag) return false

  const summaryText = `${art.title} ${art.l1Summary}`.trim()
  if (summaryText.length === 0 || PROOF_TEXT_FAIL_RE.test(summaryText)) return false
  return PROOF_TEXT_PASS_RE.test(summaryText)
}

function isFreshPassingReviewArtifact(art: Artifact): boolean {
  if (art.kind !== 'review' || art.freshness !== 'fresh') return false
  const rawStatus =
    typeof art.l2Detail.status === 'string' ? art.l2Detail.status.trim().toLowerCase() : ''
  if (rawStatus.length > 0 && FAILING_PROOF_STATUSES.has(rawStatus)) return false
  const rawVerdict =
    typeof art.l2Detail.verdict === 'string' ? art.l2Detail.verdict.trim().toLowerCase() : ''
  return PASSING_REVIEW_VERDICTS.has(rawVerdict)
}

const AC_PREFIX_RE = /^\[?(AC-\d+)\]?(?:\s*[:：\-]|\s|$)/iu
const FAILED_EVIDENCE_PREFIX_RE = /^(?:未通过|失败|failed\b)/iu

interface ParsedReviewMatrixEntry {
  readonly status: 'verified' | 'attention' | 'failed'
  readonly evidence?: string
}

function extractAcIdPrefix(text: string): string | null {
  const match = AC_PREFIX_RE.exec(text.trim())
  return match?.[1] ? match[1].toUpperCase() : null
}

function normalizeCriterionMatchText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

function buildReviewCriteriaMatrixLookup(reviewArt: Artifact | null): {
  readonly byAcId: ReadonlyMap<string, ParsedReviewMatrixEntry>
  readonly byText: ReadonlyMap<string, ParsedReviewMatrixEntry>
} | null {
  if (!reviewArt || reviewArt.kind !== 'review' || reviewArt.freshness !== 'fresh') {
    return null
  }
  const rawMatrix = reviewArt.l2Detail.criteriaMatrix
  if (!Array.isArray(rawMatrix) || rawMatrix.length === 0) {
    return null
  }
  const byAcId = new Map<string, ParsedReviewMatrixEntry>()
  const byText = new Map<string, ParsedReviewMatrixEntry>()

  for (const rawItem of rawMatrix) {
    if (!isPlainRecord(rawItem)) continue
    if (typeof rawItem.kind === 'string' && rawItem.kind.trim().toLowerCase() === 'invariant') {
      continue
    }
    const rawStatus =
      typeof rawItem.status === 'string' ? rawItem.status.trim().toLowerCase() : ''
    if (rawStatus !== 'verified' && rawStatus !== 'attention' && rawStatus !== 'failed') {
      continue
    }
    const criterionText = typeof rawItem.criterion === 'string' ? rawItem.criterion.trim() : ''
    const rawCriterionId =
      typeof rawItem.criterionId === 'string' ? rawItem.criterionId.trim() : ''
    if (!criterionText && !rawCriterionId) continue

    const rawEvidence =
      typeof rawItem.evidence === 'string' && rawItem.evidence.trim().length > 0
        ? rawItem.evidence.trim()
        : typeof rawItem.proofLocation === 'string' && rawItem.proofLocation.trim().length > 0
          ? rawItem.proofLocation.trim()
          : undefined

    const entry: ParsedReviewMatrixEntry = {
      status: rawStatus,
      ...(rawEvidence !== undefined ? { evidence: rawEvidence } : {}),
    }

    const acFromId = rawCriterionId ? extractAcIdPrefix(rawCriterionId) : null
    const acFromText = criterionText ? extractAcIdPrefix(criterionText) : null
    const acId = acFromId ?? acFromText
    if (acId && !byAcId.has(acId)) {
      byAcId.set(acId, entry)
    }
    if (criterionText) {
      const normText = normalizeCriterionMatchText(criterionText)
      if (normText && !byText.has(normText)) {
        byText.set(normText, entry)
      }
    }
  }

  return byAcId.size > 0 || byText.size > 0 ? { byAcId, byText } : null
}

/**
 * Derive honest, machine-backed acceptance checks for a Work without fabricating
 * verdicts or forcing manual checkboxing.
 */
export function deriveWorkAcceptanceChecks(
  work: Work,
  artifacts: readonly Artifact[] = [],
): WorkAcceptanceCheckDto[] {
  const explicitMap = parseExplicitAcceptanceChecksMap(work.traits.acceptanceChecks)
  const legacyDoneMap = isPlainRecord(work.traits.acceptanceDone) ? work.traits.acceptanceDone : {}
  const latestFreshProof = findLatestFreshArtifactByKind(artifacts, 'proof')
  const freshProof =
    latestFreshProof && isFreshPassingProofArtifact(latestFreshProof) ? latestFreshProof : null
  const latestFreshReview = findLatestFreshArtifactByKind(
    artifacts.filter(
      (a) =>
        a.kind !== 'review' ||
        (a.stage !== 'plan_review' && a.l2Detail.reviewPhase !== 'plan_review'),
    ),
    'review',
  )
  const freshReview =
    latestFreshReview && isFreshPassingReviewArtifact(latestFreshReview) ? latestFreshReview : null
  const reviewMatrixLookup = buildReviewCriteriaMatrixLookup(latestFreshReview)

  if (work.acceptance.length === 0) {
    return [...explicitMap.values()]
  }

  return work.acceptance.map((criterion): WorkAcceptanceCheckDto => {
    const trimmed = criterion.trim()
    const explicit = explicitMap.get(criterion) ?? explicitMap.get(trimmed)
    if (explicit) {
      return explicit.text === criterion ? explicit : { ...explicit, text: criterion }
    }

    if (legacyDoneMap[criterion] === true || legacyDoneMap[trimmed] === true) {
      return {
        text: criterion,
        verdict: 'verified',
        evidence: '已确认',
        verifiedBy: 'human',
      }
    }

    if (work.status === 'done') {
      return {
        text: criterion,
        verdict: 'verified',
        evidence: '已随事项验收通过',
      }
    }

    if (reviewMatrixLookup && latestFreshReview) {
      const acId = extractAcIdPrefix(trimmed)
      const matched =
        (acId ? reviewMatrixLookup.byAcId.get(acId) : undefined) ??
        reviewMatrixLookup.byText.get(normalizeCriterionMatchText(trimmed))
      if (matched) {
        if (matched.status === 'verified') {
          return {
            text: criterion,
            verdict: 'verified',
            evidence: matched.evidence ?? latestFreshReview.title,
            artifactId: latestFreshReview.id,
            verifiedBy: 'review',
          }
        }
        if (matched.status === 'failed') {
          const failureEvidence = matched.evidence
            ? FAILED_EVIDENCE_PREFIX_RE.test(matched.evidence)
              ? matched.evidence
              : `未通过：${matched.evidence}`
            : '审查未通过'
          return {
            text: criterion,
            verdict: 'attention',
            evidence: failureEvidence,
            artifactId: latestFreshReview.id,
            verifiedBy: 'review',
          }
        }
        return {
          text: criterion,
          verdict: 'attention',
          evidence: matched.evidence ?? '审查提示需关注',
          artifactId: latestFreshReview.id,
          verifiedBy: 'review',
        }
      }
    }

    if (work.status === 'review') {
      const matchesVerifiableSignal = AUTOMATED_VERIFIABLE_SIGNAL_RE.test(criterion)
      const asksSubjectiveHumanConfirm = SUBJECTIVE_HUMAN_CONFIRM_RE.test(criterion)
      if (matchesVerifiableSignal && !asksSubjectiveHumanConfirm) {
        const prefersReview = REVIEW_SIGNAL_RE.test(criterion)
        const chosen = prefersReview ? freshReview : freshProof
        if (chosen !== null) {
          return {
            text: criterion,
            verdict: 'verified',
            evidence: chosen.title,
            artifactId: chosen.id,
            verifiedBy: chosen.originRoleId ?? (chosen.kind === 'review' ? 'reviewer' : 'ci'),
          }
        }
      }
      return {
        text: criterion,
        verdict: 'attention',
        evidence: '待人类确认',
      }
    }

    return {
      text: criterion,
      verdict: 'pending',
    }
  })
}

export interface DeriveWorkLiveExecutionInput {
  readonly work: Work
  readonly latestRun?: Run | null
  readonly sessionId?: string | null
  readonly sessionState?: string | null
  readonly roleId?: string | null
  readonly hasPendingApproval?: boolean
  readonly hasPendingQuestion?: boolean
}

export function deriveWorkLiveExecution(input: DeriveWorkLiveExecutionInput): WorkLiveExecution {
  const { work, latestRun = null, sessionId = null, sessionState = null, roleId = null } = input
  const stage: WorkStatus | null = latestRun?.stage ?? work.status
  const stopReason: WorkStopReason | null =
    latestRun?.stopReason ??
    (work.status === 'superseded'
      ? 'superseded'
      : work.status === 'composted'
        ? 'composted'
        : null)

  let state: WorkLiveExecutionState = 'idle'
  if (input.hasPendingApproval) {
    state = 'waiting_human'
  } else if (input.hasPendingQuestion) {
    state = 'needs_input'
  } else if (latestRun?.status === 'running') {
    if (latestRun.kind === 'audit') {
      state = 'auditing'
    } else if (work.status === 'shaping' || (roleId === 'planner' && work.status !== 'plan_review')) {
      state = 'discussing'
    } else {
      state = 'running'
    }
  } else if (latestRun?.status === 'queued') {
    state = 'queued'
  } else if (latestRun?.stopReason === 'needs_input') {
    state = 'needs_input'
  } else if (latestRun?.stopReason === 'waiting_approval') {
    state = 'waiting_human'
  } else if (latestRun?.stopReason === 'stalled') {
    state = 'stalled'
  } else if (latestRun?.stopReason === 'user_paused') {
    state = 'paused'
  } else if (
    work.status === 'review' ||
    work.status === 'plan_review' ||
    latestRun?.stopReason === 'ready_for_review'
  ) {
    state = 'awaiting_human'
  } else if (latestRun?.status === 'paused' || latestRun?.status === 'parked') {
    state = 'paused'
  } else if (latestRun?.status === 'failed') {
    state = 'failed'
  } else if (sessionState === 'waiting_approval') {
    state = 'waiting_human'
  } else if (sessionState === 'waiting_input' || sessionState === 'needs_input') {
    state = 'needs_input'
  } else if (sessionState === 'running' || sessionState === 'streaming') {
    state = work.status === 'shaping' ? 'discussing' : 'running'
  }

  return {
    state,
    runId: latestRun?.id ?? null,
    sessionId,
    roleId,
    stage,
    stopReason,
    summary: latestRun?.summary && latestRun.summary.trim().length > 0 ? latestRun.summary : null,
    updatedAt: latestRun?.endedAt ?? latestRun?.startedAt ?? work.updatedAt,
  }
}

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
  readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[]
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
      ...(input.acceptanceChecks !== undefined
        ? { acceptanceChecks: input.acceptanceChecks }
        : {}),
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
  const planReviewArt =
    work.status === 'plan_review'
      ? findLatestFreshArtifactByKind(
          artifacts.filter(
            (a) =>
              a.kind === 'review' &&
              (a.stage === 'plan_review' || a.l2Detail.reviewPhase === 'plan_review'),
          ),
          'review',
        )
      : null
  const planReviewApproved = planReviewArt ? isFreshPassingReviewArtifact(planReviewArt) : false
  const acceptanceChecks = deriveWorkAcceptanceChecks(work, artifacts)

  const blindspots: string[] = []
  const shouldCheckDeliveryBlindspots = work.status === 'review' || work.status === 'blocked'
  if (shouldCheckDeliveryBlindspots && work.acceptance.length === 0) {
    blindspots.push('尚未补充明确的验收标准')
  }
  if (shouldCheckDeliveryBlindspots && proofArts.length === 0) {
    blindspots.push('尚未附带自动化验证产物')
  }
  if (staleArts.length > 0) {
    blindspots.push(`检测到 ${staleArts.length} 份已过期产物，建议复核`)
  }
  if (work.traits.stale === true) {
    blindspots.push('上游任务变更或现实锚点漂移，当前任务已标记为过期')
  }

  const badgePrefix = work.projectKey ? work.projectKey : '任务'
  const statusBadgeLabel = WORK_STATUS_BADGE_LABELS[work.status] ?? work.status
  const fallbackDeltaLine =
    artifacts.length === 0 && runs.length === 0
      ? '尚未产生执行记录或产物'
      : `${artifacts.length} 份产物 · ${runs.length} 次执行`

  const planReviewActions: readonly GlassBoxCardAction[] | undefined =
    work.status === 'plan_review'
      ? [
          {
            id: 'approve',
            label: '批准定稿并入列',
            primary: true,
          },
          { id: 'redirect', label: '退回重议' },
          { id: 'defer', label: '暂缓处理' },
        ]
      : undefined
  const resolvedDeltaLine =
    work.status === 'plan_review' && planReviewArt
      ? planReviewArt.l1Summary ||
        (planReviewApproved ? '独立规格审查通过，待批准定稿并入列' : '规格审查已完成，待人类确认')
      : decisionArt?.l1Summary || work.summary || fallbackDeltaLine

  return buildGlassBoxCard({
    cardId: repo.idGen.next('crd') as CardId,
    workId: work.id,
    kind,
    createdAt: repo.store.clock.nowIso(),
    badge: `${badgePrefix} · ${statusBadgeLabel}`,
    title: work.title,
    deltaLine: resolvedDeltaLine,
    risk,
    reversible,
    confidence:
      opts.confidence ??
      (planReviewApproved || proofArts.length > 0 ? 0.85 : 0.6),
    ...(planReviewActions ? { actions: planReviewActions } : {}),
    rationale: decisionArt?.l1Summary || work.livingSpec || work.summary || work.title,
    testProofs: proofArts.map((p) => ({
      label: p.title,
      status: p.l2Detail.status === 'failed' ? 'failed' : 'passed',
      summary: p.l1Summary || p.title,
      artifactId: p.id as ArtifactId,
    })),
    seamfulBlindspots: blindspots,
    acceptanceChecks,
    artifactRefs: artifacts.map((a) => ({
      artifactId: a.id,
      kind: a.kind,
      title: a.title,
      ...(a.stage ? { stage: a.stage } : {}),
      ...(a.mimeType ? { mimeType: a.mimeType } : {}),
      ...(a.originRoleId ? { originRoleId: a.originRoleId } : {}),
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
  const planReviewAwaitingHumanWorks = repo
    .listWorks({ statuses: ['plan_review'] })
    .filter((w) => {
      const runs = repo.listRuns({ workId: w.id, statuses: ['running'], limit: 3 })
      return runs.length === 0
    })
  const pendingReviewCards = [
    ...planReviewAwaitingHumanWorks.map((w) => buildCardForWork(repo, w.id, { kind: 'decision' })),
    ...reviewWorks.map((w) => buildCardForWork(repo, w.id, { kind: 'review' })),
  ]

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
    statuses: ['shaping', 'plan_review', 'ready', 'active', 'blocked', 'review'],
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
