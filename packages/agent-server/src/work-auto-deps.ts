import { execFile } from 'node:child_process'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  WorkActionRequest,
  WorkDecompositionChildProposalDto,
  WorkDecompositionProposalDto,
  WorkExpectedOutputDto,
  WorkIntakeTriageMetadataDto,
  WorkRecordDto,
  WorkSizingTier,
} from '@metis/protocol'
import { parseWorkDecompositionBoundaryReason } from '@metis/protocol'
import { isValidGitRef } from './workspace-git.ts'
import {
  type DecompositionChildProposal,
  type DecompositionIssue,
  type DecompositionValidationResult,
  type MountId,
  type OversizedCardSignal,
  type RunId,
  type Work,
  type WorkEdge,
  type WorkExpectedOutput,
  type WorkId,
  type WorkKernel,
  WorkKernelError,
  type WorkStatus,
  enforceForkGuards,
  isTerminalWorkStatus,
  resolveFastTrackChildStatus,
  validateDecompositionProposal,
} from '@metis/work-core'
import type { FastIntakeClassifyResult } from './fast-decision-service.ts'
import type { WorkHostEventBus } from './work-event-bus.ts'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SMART_TITLE_MAX_CHARS = 48
export const INTAKE_DEPENDS_ON_BLOCK_CONFIDENCE = 0.85
export const INTAKE_DEPENDS_ON_RELATE_CONFIDENCE = 0.6
export const DEFAULT_MAX_NON_BLOCKING_SPAWNS_PER_RUN = 3

const CJK_SENTENCE_SPLIT_RE = /[。！？]/u
const ASCII_SENTENCE_SPLIT_RE = /[.!?](?=\s+\S)/
const LEADING_MD_MARKER_RE = /^(?:#{1,6}\s+|[-*•]\s+|\d+[.)]\s+)/u
const SOFT_CLAUSE_BOUNDARY_RE = /[，,；;：:、]/u
const TRAILING_PUNCT_RE = /[，,；;：:、。！？.!?]+$/u

const BACKTICK_TOKEN_RE = /`([^`\r\n]{2,260})`/g
const BARE_PATH_TOKEN_RE =
  /(?:^|[\s([{"'，。；：、])((?:\.\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.[A-Za-z0-9]{1,10})(?::\d+(?::\d+)?)?(?=$|[\s)\]}"'，。；：、,])/g
const PATH_LINE_SUFFIX_RE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i
const URL_PREFIX_RE = /^(?:https?|ftp|file|mailto|ws|wss):\/\//i
const HAS_FILE_EXT_RE = /\.[A-Za-z0-9]{1,10}$/

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseStringArray(raw: unknown, maxItems = 20): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed.length > 0 && !out.includes(trimmed)) {
      out.push(trimmed)
      if (out.length >= maxItems) break
    }
  }
  return out
}

function parseExpectedOutputs(raw: unknown, maxItems = 12): WorkExpectedOutputDto[] {
  if (!Array.isArray(raw)) return []
  const out: WorkExpectedOutputDto[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const title = optStr(entry.title)
    if (!title) continue
    const kind = optStr(entry.kind)
    const path = optStr(entry.path)
    const verification = optStr(entry.verification)
    out.push({
      ...(kind ? { kind } : {}),
      title: title.slice(0, 160),
      ...(path ? { path: path.slice(0, 260) } : {}),
      ...(verification ? { verification: verification.slice(0, 240) } : {}),
    })
    if (out.length >= maxItems) break
  }
  return out
}

function getIgnoredBlockerSet(work: Work): Set<string> {
  const raw = work.traits.ignoredBlockers
  if (!Array.isArray(raw)) return new Set()
  return new Set(
    raw
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim()),
  )
}

function hasActiveContradictions(kernel: WorkKernel, workId: WorkId): boolean {
  return kernel
    .listEdges(workId, { direction: 'both', kind: 'contradicts' })
    .some((edge) => {
      const peerId = edge.fromId === workId ? edge.toId : edge.fromId
      const peer = kernel.getWork(peerId)
      return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
    })
}

function hasUnresolvedBlockers(kernel: WorkKernel, workId: WorkId): boolean {
  return kernel
    .listEdges(workId, { direction: 'in', kind: 'blocks' })
    .some((edge) => {
      const blocker = kernel.getWork(edge.fromId)
      return blocker !== null && !isTerminalWorkStatus(blocker.status)
    })
}

// ---------------------------------------------------------------------------
// L0 · Deterministic Smart Title Extraction
// ---------------------------------------------------------------------------

export interface SmartIntakeTitleInput {
  readonly title: string
  readonly livingSpec?: string
  readonly specLockedByUser?: boolean
  readonly maxLength?: number
}

export interface SmartIntakeTitleResult {
  readonly title: string
  readonly livingSpec: string | undefined
  readonly extracted: boolean
}

function hasMultipleSentences(text: string): boolean {
  const cjkIdx = text.search(CJK_SENTENCE_SPLIT_RE)
  if (cjkIdx >= 0 && text.slice(cjkIdx + 1).trim().length > 0) {
    return true
  }
  const asciiMatch = ASCII_SENTENCE_SPLIT_RE.exec(text)
  if (asciiMatch && asciiMatch.index >= 0) {
    return true
  }
  return false
}

function truncateClauseDeterministically(clause: string, maxLength: number): string {
  const cps = Array.from(clause.trim())
  if (cps.length <= maxLength) {
    return cps.join('')
  }

  const head = cps.slice(0, maxLength).join('')
  const minSoftCut = Math.max(6, Math.floor(maxLength * 0.45))

  // 1. Prefer cutting cleanly at a clause punctuation mark inside [minSoftCut, maxLength].
  let bestSoftCut = -1
  for (let i = minSoftCut; i < maxLength; i += 1) {
    if (SOFT_CLAUSE_BOUNDARY_RE.test(cps[i]!)) {
      bestSoftCut = i
    }
  }
  if (bestSoftCut >= minSoftCut) {
    const candidate = cps.slice(0, bestSoftCut).join('').trim().replace(TRAILING_PUNCT_RE, '')
    if (Array.from(candidate).length >= 4) {
      return candidate
    }
  }

  // 2. For ASCII-heavy text, avoid splitting mid-word when a whitespace boundary exists.
  const nextChar = cps[maxLength]
  if (nextChar && /[A-Za-z0-9]/.test(nextChar)) {
    const lastSpace = head.lastIndexOf(' ')
    if (lastSpace >= Math.floor(maxLength * 0.5)) {
      const wordSafe = head.slice(0, lastSpace).trim().replace(TRAILING_PUNCT_RE, '')
      if (Array.from(wordSafe).length >= 4) {
        return wordSafe
      }
    }
  }

  // 3. Deterministic code-point truncation with ellipsis, strictly <= maxLength.
  const sliced = cps
    .slice(0, Math.max(1, maxLength - 1))
    .join('')
    .trimEnd()
    .replace(TRAILING_PUNCT_RE, '')
  return sliced.length > 0 ? `${sliced}…` : cps.slice(0, maxLength).join('')
}

/**
 * L0 deterministic smart title extractor:
 * When a raw prompt/title exceeds `48` chars or contains newlines/multiple sentences,
 * extracts a concise first clause (`<= 48` chars) as `title` while preserving the full
 * original text in `livingSpec` (never overwriting user-locked specs or an explicit
 * separate `livingSpec`).
 */
export function extractSmartIntakeTitle(input: SmartIntakeTitleInput): SmartIntakeTitleResult {
  const normalized = input.title.replace(/\r\n?/g, '\n').trim()
  const maxLength = Math.max(8, Math.trunc(input.maxLength ?? SMART_TITLE_MAX_CHARS))
  if (normalized.length === 0) {
    return { title: '', livingSpec: input.livingSpec, extracted: false }
  }

  const hasNewline = normalized.includes('\n')
  const codePoints = Array.from(normalized)
  const exceedsMaxLen = codePoints.length > maxLength
  const multiSentence = hasMultipleSentences(normalized)

  if (!hasNewline && !exceedsMaxLen && !multiSentence) {
    return {
      title: normalized,
      livingSpec: input.livingSpec,
      extracted: false,
    }
  }

  const firstLine =
    normalized
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? normalized

  let clause = firstLine.replace(LEADING_MD_MARKER_RE, '').trim()
  if (clause.length === 0) {
    clause = firstLine
  }

  // Cut at the earliest sentence boundary inside the first line.
  const cjkEnd = clause.search(CJK_SENTENCE_SPLIT_RE)
  const asciiMatch = ASCII_SENTENCE_SPLIT_RE.exec(clause)
  const asciiEnd = asciiMatch ? asciiMatch.index : -1
  let sentenceEnd = -1
  if (cjkEnd >= 0 && asciiEnd >= 0) {
    sentenceEnd = Math.min(cjkEnd, asciiEnd)
  } else if (cjkEnd >= 0) {
    sentenceEnd = cjkEnd
  } else if (asciiEnd >= 0) {
    sentenceEnd = asciiEnd
  }

  if (sentenceEnd >= 0) {
    const firstSentence = clause.slice(0, sentenceEnd).trim()
    if (Array.from(firstSentence).length >= 4) {
      clause = firstSentence
    }
  }

  const cleanedTitle = truncateClauseDeterministically(clause, maxLength)
    .replace(TRAILING_PUNCT_RE, '')
    .trim()
  const finalTitle =
    cleanedTitle.length > 0 ? cleanedTitle : codePoints.slice(0, maxLength).join('').trim()

  const hasExplicitLivingSpec =
    typeof input.livingSpec === 'string' && input.livingSpec.trim().length > 0
  const nextLivingSpec =
    input.specLockedByUser === true || hasExplicitLivingSpec ? input.livingSpec : normalized

  return {
    title: finalTitle,
    livingSpec: nextLivingSpec,
    extracted: true,
  }
}

// ---------------------------------------------------------------------------
// S1 · `propose_split` Signal & `materialize_split` Action
// ---------------------------------------------------------------------------

export interface StoredSplitProposal {
  readonly parentId: WorkId
  readonly summary?: string
  readonly children: readonly WorkDecompositionChildProposalDto[]
  readonly parentMetrics?: WorkDecompositionProposalDto['parentMetrics']
  readonly proposedAt: string
  readonly proposedByRunId: RunId | null
  readonly proposedByActor: string
  readonly valid: boolean
  readonly validationErrors: readonly DecompositionIssue[]
  readonly oversizedWarnings: readonly DecompositionIssue[]
  readonly oversizedSignals: readonly OversizedCardSignal[]
}

export interface ProposeSplitSignalOptions {
  readonly kernel: WorkKernel
  readonly workId: WorkId
  readonly runId?: RunId | null
  readonly actor: string
  readonly summary?: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly eventBus?: WorkHostEventBus
  readonly enrichWork?: (work: Work) => WorkRecordDto
}

export interface ProposeSplitSignalResult {
  readonly work: Work
  readonly proposal: StoredSplitProposal
  readonly validation: DecompositionValidationResult
}

export interface MaterializeSplitOptions {
  readonly actor?: string
  readonly eventBus?: WorkHostEventBus
  readonly enrichWork?: (work: Work) => WorkRecordDto
  readonly scheduleAutopilotFrontier?: () => void
}

export interface MaterializeSplitResult {
  readonly parent: Work
  readonly children: readonly Work[]
  readonly readyChildren: readonly Work[]
  readonly createdEdges: readonly WorkEdge[]
  readonly validation: DecompositionValidationResult
  readonly eventSeq: number
}

export function normalizeDecompositionProposalPayload(
  parentId: WorkId,
  raw: Readonly<Record<string, unknown>>,
  fallbackSummary?: string,
): {
  readonly dto: WorkDecompositionProposalDto
  readonly validatorChildren: readonly DecompositionChildProposal[]
} {
  const rawChildren = Array.isArray(raw.children) ? raw.children : []
  const dtoChildren: WorkDecompositionChildProposalDto[] = []
  const validatorChildren: DecompositionChildProposal[] = []

  for (const item of rawChildren) {
    if (!isRecord(item)) continue
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const tempId = optStr(item.tempId)
    const summary = typeof item.summary === 'string' ? item.summary.trim() : undefined
    const livingSpec =
      typeof item.livingSpec === 'string'
        ? item.livingSpec.trim()
        : typeof item.spec === 'string'
          ? item.spec.trim()
          : undefined
    const acceptance = parseStringArray(item.acceptance, 20)
    const expectedOutputs = parseExpectedOutputs(item.expectedOutputs, 12)
    const rawBoundary = optStr(item.boundaryReason)
    const parsedBoundary = parseWorkDecompositionBoundaryReason(rawBoundary)
    const dependsOn = parseStringArray(item.dependsOn, 20)
    const estimatedFiles =
      typeof item.estimatedFiles === 'number' && Number.isFinite(item.estimatedFiles)
        ? item.estimatedFiles
        : undefined
    const estimatedRuns =
      typeof item.estimatedRuns === 'number' && Number.isFinite(item.estimatedRuns)
        ? item.estimatedRuns
        : undefined
    const crossesSubsystems =
      typeof item.crossesSubsystems === 'boolean' ? item.crossesSubsystems : undefined
    const parallelizableSlices =
      typeof item.parallelizableSlices === 'number' && Number.isFinite(item.parallelizableSlices)
        ? item.parallelizableSlices
        : undefined
    const skipShaping = typeof item.skipShaping === 'boolean' ? item.skipShaping : undefined

    dtoChildren.push({
      ...(tempId ? { tempId } : {}),
      title,
      ...(summary ? { summary } : {}),
      ...(livingSpec ? { livingSpec } : {}),
      ...(acceptance.length > 0 ? { acceptance } : {}),
      ...(expectedOutputs.length > 0 ? { expectedOutputs } : {}),
      ...(parsedBoundary ? { boundaryReason: parsedBoundary } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(estimatedFiles !== undefined ? { estimatedFiles } : {}),
      ...(estimatedRuns !== undefined ? { estimatedRuns } : {}),
      ...(crossesSubsystems !== undefined ? { crossesSubsystems } : {}),
      ...(parallelizableSlices !== undefined ? { parallelizableSlices } : {}),
      ...(skipShaping !== undefined ? { skipShaping } : {}),
    })

    // Pass raw boundaryReason string to work-core validator so invalid strings surface as errors.
    validatorChildren.push({
      ...(tempId ? { tempId } : {}),
      title,
      ...(summary ? { summary } : {}),
      ...(livingSpec ? { livingSpec } : {}),
      ...(acceptance.length > 0 ? { acceptance } : {}),
      ...(expectedOutputs.length > 0 ? { expectedOutputs } : {}),
      ...(rawBoundary !== undefined ? { boundaryReason: rawBoundary } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(estimatedFiles !== undefined ? { estimatedFiles } : {}),
      ...(estimatedRuns !== undefined ? { estimatedRuns } : {}),
      ...(crossesSubsystems !== undefined ? { crossesSubsystems } : {}),
      ...(parallelizableSlices !== undefined ? { parallelizableSlices } : {}),
      ...(skipShaping !== undefined ? { skipShaping } : {}),
    })
  }

  let parentMetrics: WorkDecompositionProposalDto['parentMetrics'] | undefined
  if (isRecord(raw.parentMetrics)) {
    const pm: {
      crossesSubsystems?: boolean
      parallelizableSlices?: number
      estimatedFiles?: number
    } = {}
    if (typeof raw.parentMetrics.crossesSubsystems === 'boolean') {
      pm.crossesSubsystems = raw.parentMetrics.crossesSubsystems
    }
    if (
      typeof raw.parentMetrics.parallelizableSlices === 'number' &&
      Number.isFinite(raw.parentMetrics.parallelizableSlices)
    ) {
      pm.parallelizableSlices = raw.parentMetrics.parallelizableSlices
    }
    if (
      typeof raw.parentMetrics.estimatedFiles === 'number' &&
      Number.isFinite(raw.parentMetrics.estimatedFiles)
    ) {
      pm.estimatedFiles = raw.parentMetrics.estimatedFiles
    }
    if (Object.keys(pm).length > 0) {
      parentMetrics = pm
    }
  }

  const summary = optStr(raw.summary) ?? optStr(fallbackSummary)
  return {
    dto: {
      parentId,
      ...(summary ? { summary } : {}),
      children: dtoChildren,
      ...(parentMetrics ? { parentMetrics } : {}),
    },
    validatorChildren,
  }
}

/**
 * S1 · Persist & validate a `work_signal(op: 'propose_split', payload)` proposal
 * under `work.traits.splitProposal`, emitting `work_upserted` + `decision_queue_updated`.
 */
export function handleProposeSplitSignal(opts: ProposeSplitSignalOptions): ProposeSplitSignalResult {
  const { kernel, workId, actor } = opts
  kernel.requireWork(workId)

  const normalized = normalizeDecompositionProposalPayload(workId, opts.payload, opts.summary)
  const validation = validateDecompositionProposal(
    kernel.repo,
    {
      parentId: workId,
      actor: 'agent:planner',
      children: normalized.validatorChildren,
      parentMetrics: normalized.dto.parentMetrics,
    },
    kernel.forkPolicy,
  )

  const splitProposal: StoredSplitProposal = {
    parentId: workId,
    ...(normalized.dto.summary ? { summary: normalized.dto.summary } : {}),
    children: normalized.dto.children,
    ...(normalized.dto.parentMetrics ? { parentMetrics: normalized.dto.parentMetrics } : {}),
    proposedAt: kernel.clock.nowIso(),
    proposedByRunId: opts.runId ?? null,
    proposedByActor: actor,
    valid: validation.valid,
    validationErrors: validation.errors,
    oversizedWarnings: validation.warnings,
    oversizedSignals: validation.oversizedSignals,
  }

  const updatedWork = kernel.updateWork(
    workId,
    {
      mergeTraits: { splitProposal },
      actor: 'system:auto_deps',
    },
    'system:auto_deps',
  )

  if (opts.eventBus) {
    const workDto = opts.enrichWork ? opts.enrichWork(updatedWork) : updatedWork
    opts.eventBus.publish({
      kind: 'work_upserted',
      workId: updatedWork.id,
      ...(opts.runId ? { runId: opts.runId } : {}),
      projectKey: updatedWork.projectKey,
      work: workDto,
      payload: {
        reason: 'split_proposed',
        valid: validation.valid,
        childCount: normalized.dto.children.length,
      },
    })
    opts.eventBus.publish({
      kind: 'decision_queue_updated',
      workId: updatedWork.id,
      ...(opts.runId ? { runId: opts.runId } : {}),
      projectKey: updatedWork.projectKey,
      payload: {
        reason: 'split_proposed',
        valid: validation.valid,
        childCount: normalized.dto.children.length,
        validationErrorCount: validation.errors.length,
      },
    })
  }

  return {
    work: updatedWork,
    proposal: splitProposal,
    validation,
  }
}

function mapDecompositionErrorCode(
  code: DecompositionIssue['code'],
): 'ERR_FORK_MAX_DEPTH' | 'ERR_FORK_MAX_CHILDREN' | 'ERR_FORK_NOT_ATOMIC_WORK' | 'ERR_CYCLE_DETECTED' | 'ERR_INVALID_INPUT' {
  if (code === 'ERR_FORK_MAX_DEPTH') return 'ERR_FORK_MAX_DEPTH'
  if (code === 'ERR_FORK_MAX_CHILDREN') return 'ERR_FORK_MAX_CHILDREN'
  if (code === 'ERR_FORK_NOT_ATOMIC_WORK') return 'ERR_FORK_NOT_ATOMIC_WORK'
  if (code === 'ERR_DECOMP_CYCLE') return 'ERR_CYCLE_DETECTED'
  return 'ERR_INVALID_INPUT'
}

function topologicalOrderChildren(
  children: readonly DecompositionChildProposal[],
): readonly number[] {
  const indexByKey = new Map<string, number>()
  children.forEach((child, idx) => {
    const key = child.tempId?.trim() || String(idx)
    indexByKey.set(key, idx)
  })

  const inDegree = new Array<number>(children.length).fill(0)
  const dependents = new Map<number, number[]>()
  for (let i = 0; i < children.length; i += 1) {
    dependents.set(i, [])
  }

  children.forEach((child, idx) => {
    const seenDeps = new Set<number>()
    for (const depKey of child.dependsOn ?? []) {
      const depIdx = indexByKey.get(depKey)
      if (depIdx !== undefined && depIdx !== idx && !seenDeps.has(depIdx)) {
        seenDeps.add(depIdx)
        dependents.get(depIdx)!.push(idx)
        inDegree[idx] = (inDegree[idx] ?? 0) + 1
      }
    }
  })

  const queue: number[] = []
  for (let i = 0; i < children.length; i += 1) {
    if (inDegree[i] === 0) queue.push(i)
  }

  const order: number[] = []
  while (queue.length > 0) {
    const cur = queue.shift()!
    order.push(cur)
    for (const next of dependents.get(cur) ?? []) {
      inDegree[next] = (inDegree[next] ?? 1) - 1
      if (inDegree[next] === 0) {
        queue.push(next)
      }
    }
  }

  // Fallback append (validation already guarantees acyclic input).
  if (order.length < children.length) {
    for (let i = 0; i < children.length; i += 1) {
      if (!order.includes(i)) order.push(i)
    }
  }
  return order
}

/**
 * S1 · Atomically materialize a validated decomposition proposal into fast-track
 * `ready`/`blocked` child Works (skipping `shaping`), inter-child `blocks` edges,
 * and parent Epic coordinator mode (`active`), clearing `traits.splitProposal`.
 */
export function materializeSplit(
  kernel: WorkKernel,
  workId: WorkId,
  req: Pick<WorkActionRequest, 'proposal' | 'reason' | 'note' | 'expectedRevision' | 'actor'>,
  opts: MaterializeSplitOptions = {},
): MaterializeSplitResult {
  const actor = optStr(opts.actor ?? req.actor) ?? 'human'
  const currentParent = kernel.requireWork(workId)
  if (isTerminalWorkStatus(currentParent.status)) {
    throw new WorkKernelError(
      'ERR_CONFLICT',
      `Cannot materialize split on terminal Work '${workId}' (status '${currentParent.status}')`,
      { workId, status: currentParent.status },
    )
  }

  const rawProposalSource = isRecord(req.proposal)
    ? req.proposal
    : isRecord(currentParent.traits.splitProposal)
      ? currentParent.traits.splitProposal
      : null
  if (!rawProposalSource) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Action 'materialize_split' requires a proposal payload or persisted traits.splitProposal on '${workId}'`,
      { workId },
    )
  }

  const normalized = normalizeDecompositionProposalPayload(workId, rawProposalSource)
  // Always enforce auto-decomposition guard ceilings (maxAutoDepth = 1, maxAutoChildrenPerParent = 5,
  // valid boundaryReason, required expectedOutputs, cycle guard, micro-action rejection).
  const validation = validateDecompositionProposal(
    kernel.repo,
    {
      parentId: workId,
      actor: 'agent:planner',
      children: normalized.validatorChildren,
      parentMetrics: normalized.dto.parentMetrics,
    },
    kernel.forkPolicy,
  )

  if (!validation.valid) {
    const first = validation.errors[0]!
    throw new WorkKernelError(
      mapDecompositionErrorCode(first.code),
      validation.errors.map((e) => e.message).join('；'),
      {
        workId,
        validationErrors: validation.errors,
        warnings: validation.warnings,
      },
    )
  }

  const order = topologicalOrderChildren(normalized.validatorChildren)
  const keyToIndex = new Map<string, number>()
  normalized.validatorChildren.forEach((child, idx) => {
    keyToIndex.set(child.tempId?.trim() || String(idx), idx)
  })

  const txResult = kernel.store.transaction(() => {
    const parent = kernel.requireWork(workId)
    if (req.expectedRevision !== undefined && parent.revision !== req.expectedRevision) {
      throw new WorkKernelError(
        'ERR_CONFLICT',
        `Revision mismatch for Work '${workId}': expected ${req.expectedRevision}, got ${parent.revision}`,
        { workId, expectedRevision: req.expectedRevision, actualRevision: parent.revision },
      )
    }

    const workByIndex = new Map<number, Work>()
    const createdWorks: Work[] = []
    const createdEdges: WorkEdge[] = []
    const nowIso = kernel.clock.nowIso()

    for (const idx of order) {
      const child = normalized.validatorChildren[idx]!
      const childKey = child.tempId?.trim() || String(idx)

      const resolvedBlockers: Work[] = []
      const seenBlockerIds = new Set<WorkId>()
      for (const depKey of child.dependsOn ?? []) {
        const siblingIdx = keyToIndex.get(depKey)
        if (siblingIdx !== undefined) {
          const siblingWork = workByIndex.get(siblingIdx)
          if (siblingWork && !seenBlockerIds.has(siblingWork.id)) {
            seenBlockerIds.add(siblingWork.id)
            resolvedBlockers.push(siblingWork)
          }
          continue
        }
        if (depKey.startsWith('wrk_')) {
          const externalBlocker = kernel.repo.getWork(depKey as WorkId)
          if (!externalBlocker) {
            throw new WorkKernelError(
              'ERR_NOT_FOUND',
              `Proposal dependency work '${depKey}' not found`,
              { workId, childIndex: idx, depKey },
            )
          }
          if (!seenBlockerIds.has(externalBlocker.id)) {
            seenBlockerIds.add(externalBlocker.id)
            resolvedBlockers.push(externalBlocker)
          }
          continue
        }
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Child "${child.title}" references unknown dependsOn target '${depKey}'`,
          { workId, childIndex: idx, depKey },
        )
      }

      const blockedByIds = resolvedBlockers.map((w) => w.id)
      const initialStatus = resolveFastTrackChildStatus(kernel.repo, {
        parentId: parent.id,
        blockedByIds,
        skipShaping: child.skipShaping !== false,
      })

      const smartTitle = extractSmartIntakeTitle({
        title: child.title,
        livingSpec: child.livingSpec,
      })

      const expectedOutputs: readonly WorkExpectedOutput[] = (child.expectedOutputs ?? []).map(
        (out) => ({
          ...(out.kind ? { kind: out.kind } : {}),
          title: out.title,
          ...(out.path ? { path: out.path } : {}),
          ...(out.verification ? { verification: out.verification } : {}),
        }),
      )

      const createdChild = kernel.repo.createWork({
        title: smartTitle.title,
        summary: child.summary ?? '',
        livingSpec: smartTitle.livingSpec ?? child.livingSpec ?? '',
        status: initialStatus,
        cadence: parent.cadence,
        autonomy: parent.autonomy,
        prototypeMode: parent.prototypeMode,
        workspaceMountId: parent.workspaceMountId,
        projectKey: parent.projectKey,
        acceptance: child.acceptance ?? [],
        expectedOutputs,
        sizingTier: 'atomic',
        priorityScore: parent.priorityScore,
        traits: {
          plannedChild: true,
          boundaryReason: child.boundaryReason,
          materializedFromParentId: parent.id,
          proposalKey: childKey,
        },
      })

      kernel.repo.appendEvent({
        workId: createdChild.id,
        actor,
        type: 'work.created',
        payload: {
          title: createdChild.title,
          status: createdChild.status,
          parentId: parent.id,
          plannedChild: true,
          source: 'planner',
        },
      })

      const parentEdge = kernel.repo.addEdge({
        fromId: parent.id,
        toId: createdChild.id,
        kind: 'parent_of',
        reason: `规划拆解子任务（边界理由：${String(child.boundaryReason)}）`,
        source: 'planner',
      })
      kernel.repo.appendEvent({
        workId: createdChild.id,
        actor,
        type: 'edge.added',
        payload: {
          fromId: parentEdge.fromId,
          toId: parentEdge.toId,
          kind: parentEdge.kind,
          reason: parentEdge.reason,
          source: parentEdge.source,
        },
      })
      createdEdges.push(parentEdge)

      for (const blocker of resolvedBlockers) {
        const blockEdge = kernel.repo.addEdge({
          fromId: blocker.id,
          toId: createdChild.id,
          kind: 'blocks',
          reason: `规划拆解前置依赖：需先完成「${blocker.title}」`,
          source: 'planner',
        })
        kernel.repo.appendEvent({
          workId: createdChild.id,
          actor,
          type: 'edge.added',
          payload: {
            fromId: blockEdge.fromId,
            toId: blockEdge.toId,
            kind: blockEdge.kind,
            reason: blockEdge.reason,
            source: blockEdge.source,
          },
        })
        createdEdges.push(blockEdge)
      }

      workByIndex.set(idx, createdChild)
      createdWorks.push(createdChild)
    }

    // Transition parent Epic to 'active' (coordinator mode) and clear traits.splitProposal.
    const nextParentTraits: Record<string, unknown> = { ...parent.traits }
    delete nextParentTraits.splitProposal
    nextParentTraits.coordinatorMode = true
    nextParentTraits.lastMaterializedSplitAt = nowIso
    nextParentTraits.materializedChildIds = createdWorks.map((w) => w.id)

    const prevStatus = parent.status
    const updatedParent = kernel.repo.updateWork(parent.id, {
      status: 'active',
      sizingTier: parent.sizingTier ?? 'epic',
      traits: nextParentTraits,
    })

    if (prevStatus !== 'active') {
      kernel.repo.appendEvent({
        workId: parent.id,
        actor,
        type: 'work.status_changed',
        payload: { from: prevStatus, to: 'active', reason: 'materialize_split' },
      })
    }

    const actionEvent = kernel.repo.appendEvent({
      workId: parent.id,
      actor,
      type: 'signal.human_action',
      payload: {
        action: 'materialize_split',
        reason: optStr(req.reason ?? req.note) ?? '',
        childIds: createdWorks.map((w) => w.id),
        edgeCount: createdEdges.length,
      },
    })

    return {
      parent: updatedParent,
      children: createdWorks,
      readyChildren: createdWorks.filter((w) => w.status === 'ready'),
      createdEdges,
      eventSeq: actionEvent.seq,
    }
  })

  if (opts.eventBus) {
    const parentDto = opts.enrichWork ? opts.enrichWork(txResult.parent) : txResult.parent
    opts.eventBus.publish({
      kind: 'work_upserted',
      workId: txResult.parent.id,
      projectKey: txResult.parent.projectKey,
      work: parentDto,
      payload: {
        reason: 'split_materialized',
        childIds: txResult.children.map((c) => c.id),
      },
    })
    for (const child of txResult.children) {
      const childDto = opts.enrichWork ? opts.enrichWork(child) : child
      opts.eventBus.publish({
        kind: 'work_upserted',
        workId: child.id,
        projectKey: child.projectKey,
        work: childDto,
        payload: { reason: 'split_child_created', parentId: txResult.parent.id },
      })
    }
    for (const edge of txResult.createdEdges) {
      opts.eventBus.publish({
        kind: 'edge_updated',
        workId: edge.toId,
        projectKey: txResult.parent.projectKey,
        payload: {
          op: 'add',
          fromId: edge.fromId,
          toId: edge.toId,
          kind: edge.kind,
          source: edge.source,
          reason: edge.reason,
        },
      })
    }
  }

  if (txResult.readyChildren.length > 0) {
    opts.scheduleAutopilotFrontier?.()
  }

  return {
    ...txResult,
    validation,
  }
}

// ---------------------------------------------------------------------------
// S2 · Smart Intake Dependency & Shaping Suggestion Application (CAS-Guarded)
// ---------------------------------------------------------------------------

export interface ApplyIntakeDependencyResult {
  readonly handled: boolean
  readonly updatedWork?: Work
  readonly createdEdge?: WorkEdge
  readonly eventKind?: 'decision_queue_updated' | 'work_triage_suggested' | 'work_upserted'
  readonly eventPayload?: Record<string, unknown>
}

export function buildIntakeShapingSuggestions(
  classifyResult: FastIntakeClassifyResult | null,
): Record<string, unknown> {
  if (!classifyResult) return {}
  const out: Record<string, unknown> = {}
  if (classifyResult.suggestedTitle) {
    out.suggestedTitle = classifyResult.suggestedTitle
  }
  if (classifyResult.suggestedProjectKey !== undefined) {
    out.suggestedProjectKey = classifyResult.suggestedProjectKey
  }
  if (classifyResult.suggestedSizingTier) {
    out.suggestedSizingTier = classifyResult.suggestedSizingTier
  }
  if (
    classifyResult.suggestedExpectedOutputs &&
    classifyResult.suggestedExpectedOutputs.length > 0
  ) {
    out.suggestedExpectedOutputs = classifyResult.suggestedExpectedOutputs
  }
  return out
}

/**
 * S2 · Apply `depends_on` classification verdict safely inside a CAS-guarded
 * transaction (caller MUST verify `latest.status === 'shaping'` and
 * `latest.revision === expectedRevision`). Never freezes an already-`active` Work.
 */
export function applyIntakeDependsOnInTx(opts: {
  readonly kernel: WorkKernel
  readonly latest: Work
  readonly expectedRevision: number
  readonly classifyResult: FastIntakeClassifyResult
  readonly candidateWork: Work | null
  readonly nowIso: string
}): ApplyIntakeDependencyResult {
  const { kernel, latest, expectedRevision, classifyResult, candidateWork, nowIso } = opts
  if (classifyResult.decision !== 'depends_on') {
    return { handled: false }
  }
  // Hard invariant: never touch anything other than shaping at matching revision.
  if (latest.status !== 'shaping' || latest.revision !== expectedRevision) {
    return { handled: false }
  }

  const candidateAlive = candidateWork !== null && !isTerminalWorkStatus(candidateWork.status)
  if (!candidateAlive || !candidateWork || candidateWork.id === latest.id) {
    return { handled: false }
  }

  const ignoredBlockers = getIgnoredBlockerSet(latest)
  if (ignoredBlockers.has(candidateWork.id)) {
    return { handled: false }
  }

  const suggestions = buildIntakeShapingSuggestions(classifyResult)
  const reasonText =
    classifyResult.summary.trim() || `需先完成前置事项「${candidateWork.title}」`

  // High confidence (>= 0.85): link `blocks` edge (source: 'intake') if acyclic.
  if (classifyResult.confidence >= INTAKE_DEPENDS_ON_BLOCK_CONFIDENCE) {
    const wouldCycle = kernel.repo.hasDirectedPath(latest.id, candidateWork.id, 'blocks')
    if (!wouldCycle) {
      const nextTriage: WorkIntakeTriageMetadataDto & Record<string, unknown> = {
        state: 'applied',
        candidateWorkId: candidateWork.id,
        candidateTitle: candidateWork.title,
        confidence: classifyResult.confidence,
        summary: reasonText,
        dependencyDecision: 'depends_on',
        dependsOnMode: 'blocks',
        ...suggestions,
        updatedAt: nowIso,
      }
      const patchSizingTier: WorkSizingTier | undefined =
        latest.sizingTier === null && classifyResult.suggestedSizingTier
          ? classifyResult.suggestedSizingTier
          : undefined
      const patchExpectedOutputs: readonly WorkExpectedOutput[] | undefined =
        latest.expectedOutputs.length === 0 &&
        classifyResult.suggestedExpectedOutputs &&
        classifyResult.suggestedExpectedOutputs.length > 0
          ? classifyResult.suggestedExpectedOutputs
          : undefined

      const updatedWork = kernel.updateWork(
        latest.id,
        {
          ...(patchSizingTier ? { sizingTier: patchSizingTier } : {}),
          ...(patchExpectedOutputs ? { expectedOutputs: patchExpectedOutputs } : {}),
          mergeTraits: { intakeTriage: nextTriage },
          expectedRevision,
          actor: 'system:fast_triage',
        },
        'system:fast_triage',
      )
      const createdEdge = kernel.addEdge({
        fromId: candidateWork.id,
        toId: latest.id,
        kind: 'blocks',
        source: 'intake',
        reason: `入库语义识别前置依赖：${reasonText}`,
        actor: 'system:fast_triage',
      })
      return {
        handled: true,
        updatedWork,
        createdEdge,
        eventKind: 'work_triage_suggested',
        eventPayload: {
          reason: 'depends_on_linked',
          candidateWorkId: candidateWork.id,
          confidence: classifyResult.confidence,
          edgeKind: 'blocks',
          edgeSource: 'intake',
        },
      }
    }
  }

  // Medium confidence (0.6 <= confidence < 0.85): add non-blocking `relates_to` + triage suggestion.
  if (classifyResult.confidence >= INTAKE_DEPENDS_ON_RELATE_CONFIDENCE) {
    const nextTriage: WorkIntakeTriageMetadataDto & Record<string, unknown> = {
      state: 'triaged',
      candidateWorkId: candidateWork.id,
      candidateTitle: candidateWork.title,
      confidence: classifyResult.confidence,
      summary: reasonText,
      dependencyDecision: 'depends_on',
      dependsOnMode: 'suggested_relates_to',
      ...suggestions,
      updatedAt: nowIso,
    }
    const updatedWork = kernel.updateWork(
      latest.id,
      {
        mergeTraits: { intakeTriage: nextTriage },
        expectedRevision,
        actor: 'system:fast_triage',
      },
      'system:fast_triage',
    )
    const createdEdge = kernel.addEdge({
      fromId: latest.id,
      toId: candidateWork.id,
      kind: 'relates_to',
      source: 'intake',
      reason: `入库语义识别疑似前置依赖（待确认）：${reasonText}`,
      actor: 'system:fast_triage',
    })
    return {
      handled: true,
      updatedWork,
      createdEdge,
      eventKind: 'work_triage_suggested',
      eventPayload: {
        reason: 'depends_on_suggested',
        candidateWorkId: candidateWork.id,
        confidence: classifyResult.confidence,
        edgeKind: 'relates_to',
        edgeSource: 'intake',
      },
    }
  }

  return { handled: false }
}

// ---------------------------------------------------------------------------
// S3 · 0-Token Workspace File-Overlap Serialization
// ---------------------------------------------------------------------------

function normalizeWorkspaceRelativePath(
  rawPath: string,
  workspaceRoot?: string | null,
): string | null {
  let cleaned = rawPath.trim().replace(/^["'`(<[]+|["'`>)\],.;:]+$/g, '')
  if (cleaned.length === 0 || URL_PREFIX_RE.test(cleaned)) return null
  cleaned = cleaned.replace(PATH_LINE_SUFFIX_RE, '').trim()
  if (cleaned.length === 0 || cleaned.includes('\0')) return null

  // Convert Windows separators for consistent comparison.
  const slashNorm = cleaned.replace(/\\/g, '/')
  if (isAbsolute(cleaned) || /^[A-Za-z]:\//.test(slashNorm)) {
    if (!workspaceRoot || workspaceRoot.trim().length === 0) return null
    const rel = relative(resolve(workspaceRoot), resolve(cleaned)).replace(/\\/g, '/')
    if (rel === '' || rel.startsWith('../') || rel === '..' || isAbsolute(rel)) {
      return null
    }
    cleaned = rel
  } else {
    cleaned = slashNorm
  }

  cleaned = cleaned.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  if (cleaned.length === 0 || cleaned.startsWith('../') || cleaned === '..') return null
  if (!HAS_FILE_EXT_RE.test(cleaned) && !cleaned.includes('/')) return null
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
}

/**
 * Deterministic 0-token extractor of workspace-relative file paths from
 * `work.anchors`, `work.expectedOutputs`, `work.livingSpec`/`work.summary`,
 * and optional active checkout diff files.
 */
export function extractWorkspaceFilePaths(
  work: Pick<Work, 'anchors' | 'livingSpec' | 'summary' | 'expectedOutputs'>,
  opts: {
    readonly workspaceRoot?: string | null
    readonly checkoutFiles?: readonly string[]
  } = {},
): ReadonlySet<string> {
  const paths = new Set<string>()
  const add = (candidate: string | undefined): void => {
    if (!candidate) return
    const norm = normalizeWorkspaceRelativePath(candidate, opts.workspaceRoot)
    if (norm) paths.add(norm)
  }

  for (const anchor of work.anchors ?? []) {
    if (anchor.kind === 'file_exists' || anchor.kind === 'file_sha256') {
      add(anchor.target)
    }
  }

  for (const output of work.expectedOutputs ?? []) {
    if (output.path) {
      add(output.path)
    }
  }

  for (const file of opts.checkoutFiles ?? []) {
    add(file)
  }

  const textCorpus = `${work.livingSpec ?? ''}\n${work.summary ?? ''}`
  if (textCorpus.trim().length > 0) {
    BACKTICK_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = BACKTICK_TOKEN_RE.exec(textCorpus)) !== null) {
      const token = match[1]?.trim() ?? ''
      if (!token || /\s/.test(token)) continue
      if (token.includes('/') || HAS_FILE_EXT_RE.test(token)) {
        add(token)
      }
    }

    BARE_PATH_TOKEN_RE.lastIndex = 0
    while ((match = BARE_PATH_TOKEN_RE.exec(textCorpus)) !== null) {
      const token = match[1]?.trim() ?? ''
      if (token) add(token)
    }
  }

  return paths
}

/**
 * List modified/untracked workspace-relative files in a Git checkout via
 * `git status --porcelain` (0-token, fail-safe empty array).
 */
export async function listGitCheckoutModifiedFiles(checkoutPath: string): Promise<readonly string[]> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['status', '--porcelain'],
      {
        cwd: checkoutPath,
        timeout: 5_000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolvePromise([])
          return
        }
        const files: string[] = []
        for (const rawLine of stdout.split(/\r?\n/)) {
          if (rawLine.length < 4) continue
          const rest = rawLine.slice(3).trim()
          if (!rest) continue
          const arrowIdx = rest.indexOf(' -> ')
          const filePath = arrowIdx >= 0 ? rest.slice(arrowIdx + 4).trim() : rest
          const unquoted = filePath.replace(/^"+|"+$/g, '')
          if (unquoted.length > 0) files.push(unquoted)
        }
        resolvePromise(files)
      },
    )
  })
}

export interface DetectFileOverlapOptions {
  readonly kernel: WorkKernel
  readonly candidateWork: Work
  readonly mountId: MountId
  readonly workspaceRoot?: string | null
  readonly eventBus?: WorkHostEventBus
  readonly enrichWork?: (work: Work) => WorkRecordDto
  readonly listActiveCheckoutFiles?: (
    work: Work,
    checkoutPath: string,
  ) => Promise<readonly string[]> | readonly string[]
  readonly actor?: string
}

export interface FileOverlapSerializationResult {
  readonly serialized: boolean
  readonly blockingWorkId?: WorkId
  readonly overlappingPaths: readonly string[]
  readonly edge?: WorkEdge
  readonly updatedWork?: Work
}

/**
 * S3 · 0-Token Workspace File-Overlap Serialization:
 * Before dispatching a `ready` write-capable Work on a logical mount, checks whether
 * its target file set overlaps (`>= 1` shared path) with any currently `active` Work
 * on the same logical mount (respecting `traits.ignoredBlockers`, parent/child ancestry,
 * and cycle guards). If overlapping, adds a `blocks` edge (`source: 'hotspot'`) so the
 * candidate waits cleanly in `'blocked'` until the active Work completes and unlocks it.
 */
export async function detectAndSerializeFileOverlap(
  opts: DetectFileOverlapOptions,
): Promise<FileOverlapSerializationResult> {
  const { kernel, candidateWork, mountId } = opts
  const actor = opts.actor ?? 'system:auto_deps'

  if (candidateWork.status !== 'ready') {
    return { serialized: false, overlappingPaths: [] }
  }

  const mount = kernel.repo.getMount(mountId)
  if (!mount || mount.driver === 'null') {
    return { serialized: false, overlappingPaths: [] }
  }

  const workspaceRoot = opts.workspaceRoot ?? mount.rootPath
  const candidatePaths = extractWorkspaceFilePaths(candidateWork, { workspaceRoot })
  if (candidatePaths.size === 0) {
    return { serialized: false, overlappingPaths: [] }
  }

  const candidateIgnored = getIgnoredBlockerSet(candidateWork)
  const activePeers = kernel
    .listWorks({ statuses: ['active'], workspaceMountId: mountId, limit: 100 })
    .filter((peer) => peer.id !== candidateWork.id)

  for (const activeWork of activePeers) {
    // Respect 1-click override_block on either side.
    if (candidateIgnored.has(activeWork.id)) continue
    if (getIgnoredBlockerSet(activeWork).has(candidateWork.id)) continue

    // Never let an active coordinator parent Epic block its own child (or vice versa).
    if (
      kernel.repo.hasDirectedPath(activeWork.id, candidateWork.id, 'parent_of') ||
      kernel.repo.hasDirectedPath(candidateWork.id, activeWork.id, 'parent_of')
    ) {
      continue
    }

    // Cycle guard: never create a cycle in `blocks`.
    if (kernel.repo.hasDirectedPath(candidateWork.id, activeWork.id, 'blocks')) {
      continue
    }

    let checkoutFiles: readonly string[] = []
    if (opts.listActiveCheckoutFiles) {
      const activeWriteLease = kernel.findActiveWriteLeaseForWork(activeWork.id, mountId)
      const checkoutPath = activeWriteLease?.checkoutPath || workspaceRoot
      if (checkoutPath) {
        try {
          checkoutFiles = await opts.listActiveCheckoutFiles(activeWork, checkoutPath)
        } catch {
          checkoutFiles = []
        }
      }
    }

    const activePaths = extractWorkspaceFilePaths(activeWork, { workspaceRoot, checkoutFiles })
    if (activePaths.size === 0) continue

    const overlap: string[] = []
    for (const p of candidatePaths) {
      if (activePaths.has(p)) overlap.push(p)
    }
    if (overlap.length === 0) continue
    overlap.sort()

    const preview = overlap.slice(0, 3).join(', ')
    const suffix = overlap.length > 3 ? ` 等 ${overlap.length} 个文件` : ''
    const reason = `与运行中事项「${activeWork.title}」存在同仓文件重叠（${preview}${suffix}），自动串行防冲突`

    const edge = kernel.addEdge({
      fromId: activeWork.id,
      toId: candidateWork.id,
      kind: 'blocks',
      source: 'hotspot',
      reason,
      actor,
    })

    const updatedWork = kernel.requireWork(candidateWork.id)
    if (opts.eventBus) {
      const workDto = opts.enrichWork ? opts.enrichWork(updatedWork) : updatedWork
      opts.eventBus.publish({
        kind: 'edge_updated',
        workId: updatedWork.id,
        projectKey: updatedWork.projectKey,
        payload: {
          op: 'add',
          fromId: edge.fromId,
          toId: edge.toId,
          kind: edge.kind,
          source: edge.source,
          reason: edge.reason,
          overlappingPaths: overlap,
        },
      })
      opts.eventBus.publish({
        kind: 'work_upserted',
        workId: updatedWork.id,
        projectKey: updatedWork.projectKey,
        work: workDto,
        payload: {
          reason: 'file_overlap_serialized',
          blockingWorkId: activeWork.id,
          overlappingPaths: overlap,
        },
      })
    }

    return {
      serialized: true,
      blockingWorkId: activeWork.id,
      overlappingPaths: overlap,
      edge,
      updatedWork,
    }
  }

  return { serialized: false, overlappingPaths: [] }
}

// ---------------------------------------------------------------------------
// S4 · Runtime Upstream Blocker (`report_blocker` Signal)
// ---------------------------------------------------------------------------

export interface ReportBlockerSignalOptions {
  readonly kernel: WorkKernel
  readonly workId: WorkId
  readonly runId?: RunId | null
  readonly actor: string
  readonly summary?: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly maxNonBlockingSpawnsPerRun?: number
  readonly eventBus?: WorkHostEventBus
  readonly enrichWork?: (work: Work) => WorkRecordDto
  readonly scheduleAutopilotFrontier?: () => void
}

export interface ReportBlockerSignalResult {
  readonly nonBlocking: boolean
  readonly blocked: boolean
  readonly currentWork: Work
  readonly blockerWork?: Work
  readonly edge?: WorkEdge
}

/**
 * S4 · Handle `work_signal(op: 'report_blocker', payload)`:
 * - `nonBlocking === true`: creates a new `'shaping'` Work linked via `discovered_from`
 *   (`source: 'runtime'`) WITHOUT blocking the current Work.
 * - Otherwise: links an existing `blockerWorkId` OR atomically creates a prerequisite
 *   Work (`status: 'ready'`, `autonomy: currentWork.autonomy`, enforcing `maxAutoDepth = 1`
 *   & per-run quota via `enforceForkGuards`), adds `prereq blocks currentWork`
 *   (`source: 'runtime'`), transitions `currentWork` to `'blocked'` (recording
 *   `traits.blockedAt = previousStatus`), emits `edge_updated` + `work_upserted`,
 *   and kicks `scheduleAutopilotFrontier()`.
 */
export function handleReportBlockerSignal(
  opts: ReportBlockerSignalOptions,
): ReportBlockerSignalResult {
  const { kernel, workId, actor, payload } = opts
  const initialWork = kernel.requireWork(workId)
  if (isTerminalWorkStatus(initialWork.status)) {
    return { nonBlocking: payload.nonBlocking === true, blocked: false, currentWork: initialWork }
  }

  const nonBlocking = payload.nonBlocking === true
  const rawReason = optStr(payload.reason) ?? optStr(opts.summary) ?? '运行期发现前置依赖或跟进项'
  const rawTitle = optStr(payload.title)
  const rawBlockerId = optStr(payload.blockerWorkId) as WorkId | undefined
  const expectedOutputs = parseExpectedOutputs(payload.expectedOutputs, 12)
  const acceptance = parseStringArray(payload.acceptance, 20)
  const rawLivingSpec = optStr(payload.livingSpec ?? payload.spec)

  // Branch A: Non-blocking discovery -> spawn shaping Work + discovered_from edge, do NOT block currentWork!
  if (nonBlocking) {
    const maxNonBlockingSpawns = Math.max(
      1,
      Math.trunc(opts.maxNonBlockingSpawnsPerRun ?? DEFAULT_MAX_NON_BLOCKING_SPAWNS_PER_RUN),
    )
    const smart = extractSmartIntakeTitle({
      title: rawTitle ?? rawReason,
      livingSpec: rawLivingSpec ?? rawReason,
    })
    const { discoveredWork, edge } = kernel.store.transaction(() => {
      const current = kernel.requireWork(workId)
      const existingNonBlockingCount = opts.runId
        ? kernel.repo
            .listEvents({ runId: opts.runId, type: 'edge.added', limit: 200 })
            .filter(
              (ev) =>
                ev.payload.kind === 'discovered_from' && ev.payload.source === 'runtime',
            ).length
        : kernel.repo
            .listEdges(current.id, { direction: 'in', kind: 'discovered_from' })
            .filter((e) => e.source === 'runtime').length
      if (existingNonBlockingCount >= maxNonBlockingSpawns) {
        throw new WorkKernelError(
          'ERR_FORK_RUN_QUOTA',
          `Non-blocking discovery spawn quota exceeded (${existingNonBlockingCount}/${maxNonBlockingSpawns})`,
          {
            workId: current.id,
            runId: opts.runId ?? null,
            used: existingNonBlockingCount,
            maxNonBlockingSpawnsPerRun: maxNonBlockingSpawns,
          },
        )
      }

      const created = kernel.repo.createWork({
        title: smart.title,
        summary: rawReason,
        livingSpec: smart.livingSpec ?? rawReason,
        status: 'shaping',
        cadence: current.cadence,
        autonomy: current.autonomy,
        workspaceMountId: current.workspaceMountId,
        projectKey: current.projectKey,
        acceptance,
        expectedOutputs,
        sizingTier: 'atomic',
        traits: {
          discoveredFromWorkId: current.id,
          nonBlockingDiscovery: true,
        },
      })
      kernel.repo.appendEvent({
        workId: created.id,
        runId: opts.runId ?? null,
        actor,
        type: 'work.created',
        payload: {
          title: created.title,
          status: 'shaping',
          discoveredFromWorkId: current.id,
          source: 'runtime',
        },
      })
      const createdEdge = kernel.repo.addEdge({
        fromId: created.id,
        toId: current.id,
        kind: 'discovered_from',
        source: 'runtime',
        reason: `运行期发现的非阻塞跟进项：${rawReason}`,
      })
      kernel.repo.appendEvent({
        workId: created.id,
        runId: opts.runId ?? null,
        actor,
        type: 'edge.added',
        payload: {
          fromId: createdEdge.fromId,
          toId: createdEdge.toId,
          kind: createdEdge.kind,
          source: createdEdge.source,
          reason: createdEdge.reason,
        },
      })
      return { discoveredWork: created, edge: createdEdge }
    })

    if (opts.eventBus) {
      const workDto = opts.enrichWork ? opts.enrichWork(discoveredWork) : discoveredWork
      opts.eventBus.publish({
        kind: 'work_upserted',
        workId: discoveredWork.id,
        ...(opts.runId ? { runId: opts.runId } : {}),
        projectKey: discoveredWork.projectKey,
        work: workDto,
        payload: { reason: 'non_blocking_discovery', discoveredFromWorkId: workId },
      })
      opts.eventBus.publish({
        kind: 'edge_updated',
        workId: workId,
        ...(opts.runId ? { runId: opts.runId } : {}),
        projectKey: discoveredWork.projectKey,
        payload: {
          op: 'add',
          fromId: edge.fromId,
          toId: edge.toId,
          kind: edge.kind,
          source: edge.source,
          reason: edge.reason,
        },
      })
    }

    return {
      nonBlocking: true,
      blocked: false,
      currentWork: kernel.requireWork(workId),
      blockerWork: discoveredWork,
      edge,
    }
  }

  // Branch B: Blocking runtime blocker -> link existing blockerWorkId OR create prereq Work + block currentWork.
  const txRes = kernel.store.transaction(() => {
    const current = kernel.requireWork(workId)
    const previousStatus = current.status
    let blockerWork: Work | undefined
    let createdEdge: WorkEdge | undefined

    if (rawBlockerId) {
      if (rawBlockerId === current.id) {
        throw new WorkKernelError('ERR_INVALID_INPUT', `Work '${current.id}' cannot block itself`)
      }
      const ignoredBlockers = getIgnoredBlockerSet(current)
      if (ignoredBlockers.has(rawBlockerId)) {
        throw new WorkKernelError(
          'ERR_CONFLICT',
          `Blocker '${rawBlockerId}' was explicitly overridden by human on Work '${current.id}' and cannot be re-added`,
          { workId: current.id, blockerWorkId: rawBlockerId, ignoredByHuman: true },
        )
      }
      blockerWork = kernel.repo.requireWork(rawBlockerId)
      if (kernel.repo.hasDirectedPath(current.id, blockerWork.id, 'blocks')) {
        throw new WorkKernelError(
          'ERR_CYCLE_DETECTED',
          `Adding blocks edge ${blockerWork.id} -> ${current.id} would create a cycle`,
          { fromId: blockerWork.id, toId: current.id, kind: 'blocks' },
        )
      }

      enforceForkGuards(
        kernel.repo,
        {
          edgeKind: 'blocks',
          runId: opts.runId ?? undefined,
          actor,
          workIdForAudit: current.id,
          checkDepth: false,
          checkActiveChildren: false,
          checkNonFrontierParent: false,
          checkReadyFrontier: false,
        },
        kernel.forkPolicy,
      )

      createdEdge = kernel.repo.addEdge({
        fromId: blockerWork.id,
        toId: current.id,
        kind: 'blocks',
        source: 'runtime',
        reason: `运行期发现前置阻塞：${rawReason}`,
      })
      kernel.repo.appendEvent({
        workId: current.id,
        runId: opts.runId ?? null,
        actor,
        type: 'edge.added',
        payload: {
          fromId: createdEdge.fromId,
          toId: createdEdge.toId,
          kind: createdEdge.kind,
          source: createdEdge.source,
          reason: createdEdge.reason,
        },
      })
    } else if (rawTitle) {
      // Enforce maxAutoDepth = 1 across BOTH `parent_of` depth and chained runtime blocker spawns.
      const priorSpawnDepth =
        typeof current.traits.blockerSpawnDepth === 'number' &&
        Number.isFinite(current.traits.blockerSpawnDepth)
          ? current.traits.blockerSpawnDepth
          : 0
      const currentDepth = Math.max(kernel.repo.getDepth(current.id), priorSpawnDepth)
      if (currentDepth >= kernel.forkPolicy.maxAutoDepth) {
        throw new WorkKernelError(
          'ERR_FORK_MAX_DEPTH',
          `Runtime blocker depth ${currentDepth + 1} exceeds maxAutoDepth ${kernel.forkPolicy.maxAutoDepth} for ${current.id}`,
          {
            workId: current.id,
            currentDepth,
            nextDepth: currentDepth + 1,
            maxAutoDepth: kernel.forkPolicy.maxAutoDepth,
          },
        )
      }

      const smart = extractSmartIntakeTitle({
        title: rawTitle,
        livingSpec: rawLivingSpec ?? rawReason,
      })

      enforceForkGuards(
        kernel.repo,
        {
          title: smart.title,
          status: 'ready',
          parentId: current.id,
          edgeKind: 'blocks',
          runId: opts.runId ?? undefined,
          actor,
          acceptance,
          workIdForAudit: current.id,
          checkDepth: true,
          checkActiveChildren: false,
          checkNonFrontierParent: false,
          checkReadyFrontier: true,
        },
        kernel.forkPolicy,
      )

      blockerWork = kernel.repo.createWork({
        title: smart.title,
        summary: rawReason,
        livingSpec: smart.livingSpec ?? rawReason,
        status: 'ready',
        cadence: current.cadence,
        autonomy: current.autonomy,
        workspaceMountId: current.workspaceMountId,
        projectKey: current.projectKey,
        acceptance,
        expectedOutputs,
        sizingTier: 'atomic',
        priorityScore: Math.min(100, current.priorityScore + 10),
        traits: {
          spawnedByReportBlocker: true,
          blockedDownstreamWorkId: current.id,
          blockerSpawnDepth: currentDepth + 1,
        },
      })

      kernel.repo.appendEvent({
        workId: blockerWork.id,
        runId: opts.runId ?? null,
        actor,
        type: 'work.created',
        payload: {
          title: blockerWork.title,
          status: 'ready',
          blockedDownstreamWorkId: current.id,
          source: 'runtime',
        },
      })

      createdEdge = kernel.repo.addEdge({
        fromId: blockerWork.id,
        toId: current.id,
        kind: 'blocks',
        source: 'runtime',
        reason: `运行期发现前置阻塞：${rawReason}`,
      })
      kernel.repo.appendEvent({
        workId: current.id,
        runId: opts.runId ?? null,
        actor,
        type: 'edge.added',
        payload: {
          fromId: createdEdge.fromId,
          toId: createdEdge.toId,
          kind: createdEdge.kind,
          source: createdEdge.source,
          reason: createdEdge.reason,
        },
      })
    }

    const shouldBlockCurrent =
      (!blockerWork || !isTerminalWorkStatus(blockerWork.status)) &&
      current.status !== 'blocked' &&
      !isTerminalWorkStatus(current.status)

    let updatedCurrent = current
    if (shouldBlockCurrent) {
      const nextTraits: Record<string, unknown> = {
        ...current.traits,
        blockedAt: previousStatus,
        lastBlockedReason: rawReason,
        ...(blockerWork ? { lastBlockedByWorkId: blockerWork.id } : {}),
      }
      updatedCurrent = kernel.repo.updateWork(current.id, {
        status: 'blocked',
        traits: nextTraits,
      })
      kernel.repo.appendEvent({
        workId: current.id,
        runId: opts.runId ?? null,
        actor,
        type: 'work.status_changed',
        payload: {
          from: previousStatus,
          to: 'blocked',
          reason: rawReason,
          ...(blockerWork ? { blockerWorkId: blockerWork.id } : {}),
        },
      })
    }

    return {
      blocked: updatedCurrent.status === 'blocked',
      currentWork: updatedCurrent,
      blockerWork,
      edge: createdEdge,
    }
  })

  if (opts.eventBus) {
    if (txRes.blockerWork) {
      const blockerDto = opts.enrichWork ? opts.enrichWork(txRes.blockerWork) : txRes.blockerWork
      opts.eventBus.publish({
        kind: 'work_upserted',
        workId: txRes.blockerWork.id,
        ...(opts.runId ? { runId: opts.runId } : {}),
        projectKey: txRes.blockerWork.projectKey,
        work: blockerDto,
        payload: { reason: 'runtime_blocker_created', blockedWorkId: txRes.currentWork.id },
      })
    }
    if (txRes.edge) {
      opts.eventBus.publish({
        kind: 'edge_updated',
        workId: txRes.currentWork.id,
        ...(opts.runId ? { runId: opts.runId } : {}),
        projectKey: txRes.currentWork.projectKey,
        payload: {
          op: 'add',
          fromId: txRes.edge.fromId,
          toId: txRes.edge.toId,
          kind: txRes.edge.kind,
          source: txRes.edge.source,
          reason: txRes.edge.reason,
        },
      })
    }
    const currentDto = opts.enrichWork ? opts.enrichWork(txRes.currentWork) : txRes.currentWork
    opts.eventBus.publish({
      kind: 'work_upserted',
      workId: txRes.currentWork.id,
      ...(opts.runId ? { runId: opts.runId } : {}),
      projectKey: txRes.currentWork.projectKey,
      work: currentDto,
      payload: {
        reason: 'runtime_blocker_reported',
        ...(txRes.blockerWork ? { blockerWorkId: txRes.blockerWork.id } : {}),
      },
    })
    opts.eventBus.publish({
      kind: 'decision_queue_updated',
      workId: txRes.currentWork.id,
      ...(opts.runId ? { runId: opts.runId } : {}),
      projectKey: txRes.currentWork.projectKey,
      payload: {
        reason: 'runtime_blocker_reported',
        ...(txRes.blockerWork ? { blockerWorkId: txRes.blockerWork.id } : {}),
      },
    })
  }

  if (txRes.blockerWork && txRes.blockerWork.status === 'ready') {
    opts.scheduleAutopilotFrontier?.()
  }

  return {
    nonBlocking: false,
    ...txRes,
  }
}

// ---------------------------------------------------------------------------
// S5 · `compost` Downstream Self-Healing Notice & 1-Click `override_block`
// ---------------------------------------------------------------------------

export interface CompostedBlockerNotice {
  readonly blockerWorkId: WorkId
  readonly blockerTitle: string
  readonly compostedAt: string
}

export interface NotifyDownstreamOnCompostOptions {
  readonly kernel: WorkKernel
  readonly compostedWorkIds: readonly WorkId[]
  readonly actor?: string
  readonly eventBus?: WorkHostEventBus
  readonly enrichWork?: (work: Work) => WorkRecordDto
}

/**
 * S5 · Self-healing notice on `compost`:
 * Finds all non-terminal downstream Works with incoming `blocks` edges from any
 * composted Work, records `traits.compostedBlockerNotice` so they never silently
 * turn into zombie blocks, and emits `work_upserted` + `decision_queue_updated`.
 */
export function notifyDownstreamOnCompost(
  opts: NotifyDownstreamOnCompostOptions,
): readonly Work[] {
  const { kernel, compostedWorkIds } = opts
  const actor = opts.actor ?? 'system:auto_deps'
  const notified: Array<{ readonly work: Work; readonly notice: CompostedBlockerNotice }> = []

  kernel.store.transaction(() => {
    const nowIso = kernel.clock.nowIso()
    for (const compostedId of compostedWorkIds) {
      const compostedWork = kernel.repo.getWork(compostedId)
      if (!compostedWork) continue
      const outgoingBlocks = kernel.repo.listEdges(compostedId, {
        direction: 'out',
        kind: 'blocks',
      })
      for (const edge of outgoingBlocks) {
        const downstream = kernel.repo.getWork(edge.toId)
        if (!downstream || isTerminalWorkStatus(downstream.status)) continue

        const notice: CompostedBlockerNotice = {
          blockerWorkId: compostedWork.id,
          blockerTitle: compostedWork.title,
          compostedAt: nowIso,
        }
        const updatedDownstream = kernel.repo.updateWork(downstream.id, {
          traits: {
            ...downstream.traits,
            compostedBlockerNotice: notice,
          },
        })
        kernel.repo.appendEvent({
          workId: downstream.id,
          actor,
          type: 'work.blocker_composted',
          payload: {
            blockerWorkId: compostedWork.id,
            blockerTitle: compostedWork.title,
            compostedAt: nowIso,
          },
        })
        notified.push({ work: updatedDownstream, notice })
      }
    }
  })

  if (opts.eventBus) {
    for (const { work, notice } of notified) {
      const workDto = opts.enrichWork ? opts.enrichWork(work) : work
      opts.eventBus.publish({
        kind: 'work_upserted',
        workId: work.id,
        projectKey: work.projectKey,
        work: workDto,
        payload: {
          reason: 'blocker_composted',
          compostedBlockerNotice: notice,
        },
      })
      opts.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: work.id,
        projectKey: work.projectKey,
        payload: {
          reason: 'blocker_composted',
          blockerWorkId: notice.blockerWorkId,
          blockerTitle: notice.blockerTitle,
        },
      })
    }
  }

  return notified.map((n) => n.work)
}

export interface OverrideBlockOptions {
  readonly actor?: string
  readonly eventBus?: WorkHostEventBus
  readonly enrichWork?: (work: Work) => WorkRecordDto
  readonly scheduleAutopilotFrontier?: () => void
}

export interface OverrideBlockResult {
  readonly work: Work
  readonly unlocked: boolean
  readonly removedBlockerId: WorkId
  readonly removedEdgeSource: WorkEdge['source']
  readonly eventSeq: number
}

/**
 * S5 · 1-Click `override_block` Action:
 * Removes `blocks` edge `(blockerWorkId -> workId)`, appends `blockerWorkId` to
 * `work.traits.ignoredBlockers` (preventing S3 from re-adding it), records a
 * `friction.recorded` event for double-loop evolution, unlocks `blocked -> ready`
 * when no remaining unresolved blockers/contradictions exist, publishes
 * `edge_updated` + `work_upserted`, and kicks `scheduleAutopilotFrontier()`.
 */
export function overrideBlock(
  kernel: WorkKernel,
  workId: WorkId,
  req: Pick<
    WorkActionRequest,
    'blockerWorkId' | 'targetWorkId' | 'note' | 'reason' | 'expectedRevision' | 'actor'
  >,
  opts: OverrideBlockOptions = {},
): OverrideBlockResult {
  const blockerWorkId = optStr(req.blockerWorkId ?? req.targetWorkId) as WorkId | undefined
  if (!blockerWorkId) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      "Action 'override_block' requires 'blockerWorkId'",
      { workId },
    )
  }

  const actor = optStr(opts.actor ?? req.actor) ?? 'human'
  const effectiveNote = optStr(req.note ?? req.reason) ?? ''

  const txResult = kernel.store.transaction(() => {
    const current = kernel.repo.requireWork(workId)
    if (req.expectedRevision !== undefined && current.revision !== req.expectedRevision) {
      throw new WorkKernelError(
        'ERR_CONFLICT',
        `Revision mismatch for Work '${workId}': expected ${req.expectedRevision}, got ${current.revision}`,
        { workId, expectedRevision: req.expectedRevision, actualRevision: current.revision },
      )
    }

    const existingEdge = kernel.repo
      .listEdges(workId, { direction: 'in', kind: 'blocks' })
      .find((edge) => edge.fromId === blockerWorkId)

    if (!existingEdge) {
      throw new WorkKernelError(
        'ERR_NOT_FOUND',
        `No blocks edge found from '${blockerWorkId}' to '${workId}'`,
        { workId, blockerWorkId },
      )
    }

    kernel.repo.removeEdge(blockerWorkId, workId, 'blocks')
    kernel.repo.appendEvent({
      workId,
      actor,
      type: 'edge.removed',
      payload: {
        fromId: blockerWorkId,
        toId: workId,
        kind: 'blocks',
        reason: 'override_block',
      },
    })

    const ignoredSet = getIgnoredBlockerSet(current)
    ignoredSet.add(blockerWorkId)
    const nextTraits: Record<string, unknown> = {
      ...current.traits,
      ignoredBlockers: [...ignoredSet],
    }

    if (
      isRecord(nextTraits.compostedBlockerNotice) &&
      nextTraits.compostedBlockerNotice.blockerWorkId === blockerWorkId
    ) {
      delete nextTraits.compostedBlockerNotice
    }

    // Record double-loop friction for evolution lens learning.
    kernel.repo.appendEvent({
      workId,
      actor,
      type: 'friction.recorded',
      payload: {
        category: 'false_blocker_override',
        reason:
          effectiveNote ||
          `人工忽略误阻塞边 ${blockerWorkId} -> ${workId}（来源：${existingEdge.source}）`,
        blockerWorkId,
        edgeSource: existingEdge.source,
        edgeReason: existingEdge.reason,
      },
    })

    const shouldUnlock =
      current.status === 'blocked' &&
      !hasUnresolvedBlockers(kernel, workId) &&
      !hasActiveContradictions(kernel, workId)

    let updatedWork: Work
    if (shouldUnlock) {
      updatedWork = kernel.repo.updateWork(workId, {
        status: 'ready',
        traits: nextTraits,
      })
      kernel.repo.appendEvent({
        workId,
        actor,
        type: 'work.status_changed',
        payload: {
          from: 'blocked',
          to: 'ready',
          reason: `override_block:${blockerWorkId}`,
        },
      })
      kernel.repo.appendEvent({
        workId,
        actor,
        type: 'work.unblocked',
        payload: {
          workId,
          unblockedBy: blockerWorkId,
          reason: 'override_block',
        },
      })
    } else {
      updatedWork = kernel.repo.updateWork(workId, {
        traits: nextTraits,
      })
    }

    const actionEvent = kernel.repo.appendEvent({
      workId,
      actor,
      type: 'signal.human_action',
      payload: {
        action: 'override_block',
        blockerWorkId,
        unlocked: shouldUnlock,
        note: effectiveNote,
      },
    })

    return {
      work: updatedWork,
      unlocked: shouldUnlock,
      removedBlockerId: blockerWorkId,
      removedEdgeSource: existingEdge.source,
      eventSeq: actionEvent.seq,
    }
  })

  if (opts.eventBus) {
    opts.eventBus.publish({
      kind: 'edge_updated',
      workId: txResult.work.id,
      projectKey: txResult.work.projectKey,
      payload: {
        op: 'remove',
        fromId: blockerWorkId,
        toId: workId,
        kind: 'blocks',
        reason: 'override_block',
      },
    })
  }

  if (txResult.unlocked || txResult.work.status === 'ready') {
    opts.scheduleAutopilotFrontier?.()
  }

  return txResult
}

// ---------------------------------------------------------------------------
// 0-Token Shared Contract Anchor Drift Detector (Work OS v2.1 M3)
// ---------------------------------------------------------------------------

export interface SharedContractDriftResult {
  readonly drifted: boolean
  readonly driftedPaths: readonly string[]
  readonly allChangedPaths: readonly string[]
}

export function isSharedContractAnchorPath(relPath: string): boolean {
  const norm = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!norm) return false
  if (norm.startsWith('packages/protocol/')) return true
  if (norm === 'schema.ts' || norm.endsWith('/schema.ts')) return true
  if (norm === 'package.json' || norm.endsWith('/package.json')) return true
  if (norm === 'pnpm-lock.yaml' || norm === 'pnpm-workspace.yaml') return true
  const base = norm.split('/').pop() ?? ''
  if (/^tsconfig(?:\.[^/]+)?\.json$/i.test(base)) return true
  return false
}

/**
 * 0-Token detector checking whether `targetRef` has modified any high-fanout
 * shared contract files since `baseRef` (e.g. `packages/protocol/**`, `schema.ts`,
 * `package.json`, `pnpm-lock.yaml`, `tsconfig*.json`) so the host integration
 * queue can trigger incremental typecheck verification before landing.
 */
export async function detectSharedContractDrift(
  mainRepoRoot: string,
  baseRef: string | null | undefined,
  targetRef: string | null | undefined,
): Promise<SharedContractDriftResult> {
  const cleanBase = typeof baseRef === 'string' ? baseRef.trim() : ''
  const cleanTarget = typeof targetRef === 'string' ? targetRef.trim() : ''
  if (
    !cleanBase ||
    !cleanTarget ||
    cleanBase === cleanTarget ||
    !isValidGitRef(cleanBase) ||
    !isValidGitRef(cleanTarget)
  ) {
    return { drifted: false, driftedPaths: [], allChangedPaths: [] }
  }
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['diff', '--name-only', '-z', `${cleanBase}..${cleanTarget}`, '--'],
      {
        cwd: mainRepoRoot,
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolvePromise({ drifted: false, driftedPaths: [], allChangedPaths: [] })
          return
        }
        const allChangedPaths = stdout
          .split('\0')
          .map((line) => line.replace(/\\/g, '/'))
          .filter((line) => line.length > 0)
        const driftedPaths = allChangedPaths.filter(isSharedContractAnchorPath)
        resolvePromise({
          drifted: driftedPaths.length > 0,
          driftedPaths,
          allChangedPaths,
        })
      },
    )
  })
}
