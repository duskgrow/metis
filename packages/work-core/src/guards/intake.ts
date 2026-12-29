import { buildGlassBoxCard } from '../attention/cards.ts'
import type { WorkRepo } from '../ledger/repo.ts'
import {
  type Artifact,
  type AutonomyLevel,
  type CadenceState,
  type GlassBoxCard,
  type GuardOverride,
  type IntakeClassifier,
  type IntakeMatchSummary,
  type IntakeVerdict,
  type MountId,
  type OutboxItem,
  type RealityAnchor,
  type RunId,
  type Work,
  type WorkCadence,
  type WorkEdgeSource,
  type WorkExpectedOutput,
  type WorkId,
  type WorkSizingTier,
  type WorkStatus,
} from '../types.ts'
import {
  DEFAULT_FORK_GUARD_POLICY,
  enforceForkGuards,
  type ForkGuardPolicy,
  resolveFastTrackChildStatus,
} from './fork-bomb.ts'

export interface IntakeCandidateInput {
  readonly title: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly status?: WorkStatus
  readonly cadence?: WorkCadence
  readonly cadenceState?: CadenceState
  readonly autonomy?: AutonomyLevel
  readonly prototypeMode?: boolean
  readonly workspaceMountId?: MountId | null
  readonly projectKey?: string | null
  readonly acceptance?: readonly string[]
  readonly anchors?: readonly RealityAnchor[]
  readonly traits?: Readonly<Record<string, unknown>>
  readonly expectedOutputs?: readonly WorkExpectedOutput[]
  readonly sizingTier?: WorkSizingTier | null
  readonly priorityScore?: number
  readonly ttlAt?: string | null
  readonly parentId?: WorkId
  readonly blockedByIds?: readonly WorkId[]
  readonly skipShaping?: boolean
  readonly edgeSource?: WorkEdgeSource
  readonly runId?: RunId
  readonly crossesBoundary?: boolean
  readonly estimatedRuns?: number
  readonly actor?: string
  readonly override?: GuardOverride
  readonly skipDedup?: boolean
}

export type IntakeOutcome =
  | {
      readonly outcome: 'created'
      readonly work: Work
      readonly verdict: IntakeVerdict
      readonly stage1Matches: readonly IntakeMatchSummary[]
      readonly classifierFallback: boolean
    }
  | {
      readonly outcome: 'merged'
      readonly work: Work
      readonly artifact: Artifact
      readonly verdict: Extract<IntakeVerdict, { readonly decision: 'duplicate' }>
      readonly stage1Matches: readonly IntakeMatchSummary[]
    }
  | {
      readonly outcome: 'created_soft_duplicate'
      readonly work: Work
      readonly targetWorkId: WorkId
      readonly verdict: Extract<IntakeVerdict, { readonly decision: 'duplicate' }>
      readonly stage1Matches: readonly IntakeMatchSummary[]
    }
  | {
      readonly outcome: 'contradiction_frozen'
      readonly work: Work
      readonly targetWork: Work
      readonly card: GlassBoxCard
      readonly outboxItem: OutboxItem
      readonly verdict: Extract<IntakeVerdict, { readonly decision: 'contradicts' }>
      readonly stage1Matches: readonly IntakeMatchSummary[]
    }

const DUPLICATE_AUTO_MERGE_CONFIDENCE = 0.75

const INTAKE_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'that',
  'this',
  'over',
  'under',
  'about',
  'new',
  'add',
  'fix',
  'use',
  'update',
  'replace',
  'build',
  'create',
  'make',
])

function extractStage1Keywords(title: string, summary: string): string {
  const combined = `${title} ${summary}`.trim()
  const rawSegments = combined.match(/[A-Za-z0-9_-]{2,}|[\u3400-\u9fff\uf900-\ufaff]{2,}/gu) ?? []
  const seen = new Set<string>()
  const keywords: string[] = []
  for (const seg of rawSegments) {
    const lower = seg.toLowerCase()
    if (INTAKE_STOP_WORDS.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    keywords.push(seg)
    if (keywords.length >= 8) break
  }
  return keywords.length > 0 ? keywords.join(' ') : title.trim()
}

function validateVerdict(raw: unknown): IntakeVerdict | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.decision === 'distinct') {
    return {
      decision: 'distinct',
      reason: typeof obj.reason === 'string' ? obj.reason : 'classifier_distinct',
    }
  }
  if (
    obj.decision === 'duplicate' &&
    typeof obj.targetWorkId === 'string' &&
    typeof obj.confidence === 'number'
  ) {
    return {
      decision: 'duplicate',
      targetWorkId: obj.targetWorkId as WorkId,
      confidence: obj.confidence,
      mergeNote: typeof obj.mergeNote === 'string' ? obj.mergeNote : 'Merged duplicate intake',
    }
  }
  if (
    obj.decision === 'contradicts' &&
    typeof obj.targetWorkId === 'string' &&
    typeof obj.confidence === 'number'
  ) {
    const proposedOptions = Array.isArray(obj.proposedOptions)
      ? obj.proposedOptions.filter((item): item is string => typeof item === 'string')
      : ['Supersede older work', 'Compost new work', 'Keep both unblocked']
    return {
      decision: 'contradicts',
      targetWorkId: obj.targetWorkId as WorkId,
      confidence: obj.confidence,
      conflictSummary:
        typeof obj.conflictSummary === 'string'
          ? obj.conflictSummary
          : 'Detected conflicting work intent',
      proposedOptions,
    }
  }
  return null
}

export class IntakeFunnel {
  private readonly repo: WorkRepo
  private readonly classifier: IntakeClassifier | undefined
  private readonly forkPolicy: ForkGuardPolicy

  constructor(deps: {
    readonly repo: WorkRepo
    readonly classifier?: IntakeClassifier
    readonly forkPolicy?: ForkGuardPolicy
  }) {
    this.repo = deps.repo
    this.classifier = deps.classifier
    this.forkPolicy = deps.forkPolicy ?? DEFAULT_FORK_GUARD_POLICY
  }

  async ingest(input: IntakeCandidateInput): Promise<IntakeOutcome> {
    const actor = input.actor ?? 'human'
    const summary = input.summary ?? ''
    const livingSpec = input.livingSpec ?? ''

    // Stage 1: 0-token coarse recall across all projects (boosts same project by 1.25x)
    let stage1Matches: IntakeMatchSummary[] = []
    if (!input.skipDedup) {
      const stage1Query = extractStage1Keywords(input.title, summary)
      const hits = this.repo.searchWorks(stage1Query, {
        excludeStatuses: ['superseded', 'composted'],
        projectKey: input.projectKey ?? null,
        projectBoost: 1.25,
        matchMode: 'or',
        limit: 5,
      })
      stage1Matches = hits.map((h) => ({
        id: h.work.id,
        title: h.work.title,
        summary: h.work.summary.slice(0, 200),
        status: h.work.status,
        projectKey: h.work.projectKey,
        score: h.score,
      }))
    }

    // Stage 2: Injectable semantic classifier (fail-safe to distinct on absence/error)
    let verdict: IntakeVerdict = { decision: 'distinct', reason: 'stage1_no_candidates' }
    let classifierFallback = false

    if (stage1Matches.length > 0) {
      if (!this.classifier) {
        verdict = { decision: 'distinct', reason: 'no_classifier_configured' }
      } else {
        try {
          const rawVerdict = await this.classifier(
            {
              title: input.title,
              summary,
              livingSpec,
              projectKey: input.projectKey ?? null,
            },
            stage1Matches,
          )
          const parsed = validateVerdict(rawVerdict)
          if (parsed) {
            verdict = parsed
          } else {
            classifierFallback = true
            verdict = { decision: 'distinct', reason: 'classifier_invalid_schema_fallback' }
          }
        } catch {
          classifierFallback = true
          verdict = { decision: 'distinct', reason: 'classifier_error_fallback' }
        }
      }
    }

    // Stage 3: Deterministic atomic commit
    return this.repo.store.transaction(() => {
      if (verdict.decision === 'duplicate') {
        const target = this.repo.getWork(verdict.targetWorkId)
        if (target && verdict.confidence >= DUPLICATE_AUTO_MERGE_CONFIDENCE) {
          const noteBody = [
            `Candidate title: ${input.title}`,
            summary ? `Summary: ${summary}` : '',
            livingSpec ? `Spec: ${livingSpec}` : '',
            `Merge note: ${verdict.mergeNote}`,
          ]
            .filter((line) => line.length > 0)
            .join('\n')

          const artifact = this.repo.createArtifact({
            workId: target.id,
            runId: input.runId ?? null,
            kind: 'note',
            title: `Merged intake: ${input.title}`,
            content: noteBody,
            l1Summary: verdict.mergeNote,
            l2Detail: {
              candidateTitle: input.title,
              confidence: verdict.confidence,
              actor,
            },
          })

          this.repo.appendEvent({
            workId: target.id,
            runId: input.runId ?? null,
            actor,
            type: 'intake.merged',
            payload: {
              candidateTitle: input.title,
              targetWorkId: target.id,
              confidence: verdict.confidence,
              artifactId: artifact.id,
              mergeNote: verdict.mergeNote,
            },
          })

          return {
            outcome: 'merged',
            work: target,
            artifact,
            verdict,
            stage1Matches,
          }
        }

        if (target) {
          const resolvedStatus = resolveFastTrackChildStatus(this.repo, {
            parentId: input.parentId,
            blockedByIds: input.blockedByIds,
            skipShaping: input.skipShaping,
            explicitStatus: input.status,
          })
          const work = this.createGuardedWork(input, resolvedStatus)
          this.repo.addEdge({
            fromId: work.id,
            toId: target.id,
            kind: 'relates_to',
            reason: `Soft duplicate (${verdict.confidence.toFixed(2)}): ${verdict.mergeNote}`,
          })
          this.repo.appendEvent({
            workId: work.id,
            runId: input.runId ?? null,
            actor,
            type: 'intake.soft_duplicate',
            payload: {
              targetWorkId: target.id,
              confidence: verdict.confidence,
            },
          })
          return {
            outcome: 'created_soft_duplicate',
            work,
            targetWorkId: target.id,
            verdict,
            stage1Matches,
          }
        }
      }

      if (verdict.decision === 'contradicts') {
        const target = this.repo.getWork(verdict.targetWorkId)
        if (target) {
          // Freeze the new work immediately as blocked
          const newWork = this.createGuardedWork(input, 'blocked')

          this.repo.addEdge({
            fromId: newWork.id,
            toId: target.id,
            kind: 'contradicts',
            reason: verdict.conflictSummary,
          })

          // Freeze unstarted/active target work & park active runs to prevent conflicting execution
          let updatedTarget = target
          if (
            target.status === 'shaping' ||
            target.status === 'plan_review' ||
            target.status === 'ready'
          ) {
            updatedTarget = this.repo.updateWork(target.id, { status: 'blocked' })
          } else if (target.status === 'active') {
            const runningRuns = this.repo.listRuns({ workId: target.id, statuses: ['running'] })
            for (const run of runningRuns) {
              this.repo.updateRun(run.id, {
                status: 'parked',
                summary: `Parked due to contradiction with ${newWork.id}: ${verdict.conflictSummary}`,
              })
            }
            updatedTarget = this.repo.updateWork(target.id, { status: 'blocked' })
          }

          const event = this.repo.appendEvent({
            workId: newWork.id,
            runId: input.runId ?? null,
            actor,
            type: 'intake.contradiction_detected',
            payload: {
              newWorkId: newWork.id,
              targetWorkId: target.id,
              confidence: verdict.confidence,
              conflictSummary: verdict.conflictSummary,
              proposedOptions: verdict.proposedOptions,
            },
          })

          const card = buildGlassBoxCard({
            cardId: this.repo.idGen.next('crd') as GlassBoxCard['cardId'],
            workId: newWork.id,
            kind: 'conflict',
            attentionLevel: 'L3',
            createdAt: this.repo.store.clock.nowIso(),
            badge: 'CONFLICT · FROZEN',
            title: `Conflict: ${newWork.title}`,
            deltaLine: verdict.conflictSummary,
            risk: 'high',
            reversible: false,
            confidence: verdict.confidence,
            rationale: `New work "${newWork.title}" contradicts existing "${target.title}" (${target.id}). Both are frozen pending human decision.`,
            rejectedOptions: verdict.proposedOptions.map((option) => ({
              option,
              reasonRejected: 'Awaiting human conflict resolution',
            })),
            seamfulBlindspots: [
              `Classifier confidence: ${verdict.confidence.toFixed(2)}`,
              `Target work status before freeze: ${target.status}`,
            ],
            eventSeqRange: [event.seq, event.seq],
            actions: [
              {
                id: 'supersede',
                label: 'Supersede older work',
                primary: true,
                requiresChecklist: [
                  `Confirm ${newWork.id} replaces ${target.id}`,
                  'Downstream works and dependent docs will be marked stale',
                ],
              },
              { id: 'compost', label: 'Compost new work' },
              { id: 'redirect', label: 'Clarify & keep both' },
            ],
          })

          const outboxItem = this.repo.enqueueOutbox({
            eventSeq: event.seq,
            target: 'attention:L3',
            payload: {
              kind: 'glass_box_card',
              card,
              targetWorkId: target.id,
            },
          })

          return {
            outcome: 'contradiction_frozen',
            work: newWork,
            targetWork: updatedTarget,
            card,
            outboxItem,
            verdict,
            stage1Matches,
          }
        }
      }

      // Distinct path (including fail-safe fallback)
      const resolvedStatus = resolveFastTrackChildStatus(this.repo, {
        parentId: input.parentId,
        blockedByIds: input.blockedByIds,
        skipShaping: input.skipShaping,
        explicitStatus: input.status,
      })
      const work = this.createGuardedWork(input, resolvedStatus)

      if (classifierFallback && stage1Matches[0]) {
        this.repo.addEdge({
          fromId: work.id,
          toId: stage1Matches[0].id,
          kind: 'relates_to',
          reason: 'Weak fallback link after intake classifier error',
        })
        this.repo.appendEvent({
          workId: work.id,
          runId: input.runId ?? null,
          actor,
          type: 'intake.classifier_fallback',
          payload: {
            topCandidateId: stage1Matches[0].id,
            reason: verdict.decision === 'distinct' ? verdict.reason : 'fallback',
          },
        })
      }

      return {
        outcome: 'created',
        work,
        verdict,
        stage1Matches,
        classifierFallback,
      }
    })
  }

  private createGuardedWork(input: IntakeCandidateInput, resolvedStatus: WorkStatus): Work {
    const actor = input.actor ?? 'human'
    enforceForkGuards(
      this.repo,
      {
        title: input.title,
        status: resolvedStatus,
        parentId: input.parentId,
        edgeKind: input.parentId ? 'parent_of' : undefined,
        runId: input.runId,
        acceptance: input.acceptance,
        crossesBoundary: input.crossesBoundary,
        estimatedRuns: input.estimatedRuns,
        actor,
        override: input.override,
      },
      this.forkPolicy,
    )

    const work = this.repo.createWork({
      title: input.title,
      summary: input.summary,
      livingSpec: input.livingSpec,
      status: resolvedStatus,
      cadence: input.cadence,
      cadenceState: input.cadenceState,
      autonomy: input.autonomy,
      prototypeMode: input.prototypeMode,
      workspaceMountId: input.workspaceMountId,
      projectKey: input.projectKey,
      acceptance: input.acceptance,
      anchors: input.anchors,
      traits: input.traits,
      expectedOutputs: input.expectedOutputs,
      sizingTier: input.sizingTier,
      priorityScore: input.priorityScore,
      ttlAt: input.ttlAt,
    })

    const edgeSource = input.edgeSource ?? 'human'
    if (input.parentId !== undefined) {
      this.repo.addEdge({
        fromId: input.parentId,
        toId: work.id,
        kind: 'parent_of',
        reason: 'Created child work',
        source: edgeSource,
      })
    }

    if (input.blockedByIds && input.blockedByIds.length > 0) {
      for (const blockerId of input.blockedByIds) {
        if (blockerId === work.id) continue
        this.repo.addEdge({
          fromId: blockerId,
          toId: work.id,
          kind: 'blocks',
          reason: 'Declared upstream dependency',
          source: edgeSource,
        })
      }
    }

    this.repo.appendEvent({
      workId: work.id,
      runId: input.runId ?? null,
      actor,
      type: 'work.created',
      payload: {
        title: work.title,
        status: work.status,
        cadence: work.cadence,
        projectKey: work.projectKey,
        parentId: input.parentId ?? null,
      },
    })

    return work
  }
}
