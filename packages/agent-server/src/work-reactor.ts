import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  extractAttributedPathsFromArtifactL2,
  extractMarkdownMermaidBlocks,
  isDeliveryBriefEnvelope,
  isForbiddenWorkspaceMetisPath,
  isReviewBriefEnvelope,
  isSpecBriefEnvelope,
  normalizeWorkL1Summary,
  parseMetisArtifactUri,
  parseWorkArtifactL2Envelope,
  parseWorkAwaitingLandingTrait,
  resolveMetisRoleArchetype,
  type HostSessionSummary,
  type MetisRoleArchetype,
  type WorkAutopilotStatusDto,
  type WorkHygieneResponse,
  type WorkLiveExecutionDto,
  type WorkLiveExecutionState,
  type WorkStopReason,
} from '@metis/protocol'
import {
  type Artifact,
  canonicalizePathWithAncestors,
  type Clock,
  createSystemClock,
  type ExecutionLease,
  isTerminalWorkStatus,
  METIS_SESSION_CHANNEL_ID,
  type Run,
  type RunId,
  type SessionWorkRestartRecoverySubagentOutcome,
  type Work,
  type WorkEvent,
  type WorkId,
  type WorkKernel,
  type WorkStatus,
} from '@metis/work-core'
import type { HostSystemExecutionTurnInput } from './host-runtime.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type { SessionEventBus } from './session-event-bus.ts'
import type { MetisSessionPolicyRegistry } from './session-policy-registry.ts'
import {
  collapseLatestObservedToolProofs,
  extractObservedToolProofsFromSessionEvents,
  extractRunTouchedRelativePaths,
  extractTimedObservedToolProofsFromSessionEvents,
  type ObservedToolProofEntry,
  type TimedObservedToolProofEntry,
  type WorkArtifactBridge,
} from './work-artifact-bridge.ts'
import { validateMarkdownMermaidBlocks } from './artifact-compliance.ts'
import {
  detectAndSerializeFileOverlap,
  listGitCheckoutModifiedFiles,
} from './work-auto-deps.ts'
import type { WorkHostEventBus } from './work-event-bus.ts'
import type { MetisHostRuntimeLike } from './work-executor-driver.ts'
import {
  captureInPlaceGitBaseline,
  readInPlaceLeaseInitialBaseline,
  readInPlaceLeaseRanShellExec,
  readInPlaceLeaseRunEndFingerprints,
  readInPlaceLeaseTouchedPaths,
  updateInPlaceLeaseAttributionState,
  type InPlaceGitBaselineSnapshot,
  type WorkLeaseCoordinator,
} from './work-leases.ts'
import {
  analyzeInPlaceAttribution,
  MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS,
  type TriggerInPlaceAttributionInput,
  type TriggerInPlaceAttributionResult,
  type TriggerIntegrationRebaseInput,
  type TriggerIntegrationRebaseResult,
  type WorkIntegrationQueue,
} from './work-integration-queue.ts'
import { commitScopedChanges, resolveDefaultTargetBranch } from './workspace-git.ts'

export const DEFAULT_MAX_AUTO_REWORK = 3
export const DEFAULT_MAX_SPEC_AUTO_REWORK = 2
export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3
export const DEFAULT_MAX_AUTO_NUDGES = 1
export const DEFAULT_MAX_AUTO_CONCURRENCY = 2
export const DEFAULT_HYGIENE_INTERVAL_MS = 15 * 60 * 1000
export const DEFAULT_CASCADE_DELAY_MS = 1_500
export const CRASH_RECOVERY_WINDOW_MS = 10 * 60 * 1000
export const MAX_CONSECUTIVE_CRASH_RECOVERIES = 2
export const DEFAULT_BOOT_FRONTIER_DELAY_MS = 3_000

export interface PersistedWorkRuntimeState {
  readonly version: 1
  readonly autopilotPaused: boolean
  readonly autopilotPausedReason: string | null
  readonly autopilotPausedAt: string | null
}

export interface WorkHostRestartRecoveryTrait {
  readonly consecutiveRestarts: number
  readonly lastCrashAtMs: number
  readonly lastRecoveryAtMs: number
  readonly lastCause: 'planned_drain' | 'crash'
  readonly circuitTripped?: boolean
}

export interface BootRecoveryDelegationOutcome {
  readonly runId: RunId
  readonly workId: WorkId | null
  readonly parentSessionId?: string
  readonly childSessionId: string
  readonly roleId: string
  readonly title?: string
  readonly status: 'completed' | 'error' | 'cancelled'
  readonly excerpt?: string
  readonly cause: 'planned_drain' | 'crash'
}

export interface BootRecoveryCandidate {
  readonly workId: WorkId
  readonly run: Run
  readonly cause: 'planned_drain' | 'crash'
  readonly executorKind: 'session' | 'audit' | 'pending_dispatch' | 'other'
  readonly boundSessionId: string | null
}

export interface BootRecoveryResult {
  readonly reconciledRuns: number
  readonly recoveredWorks: number
  readonly circuitBrokenWorks: number
  readonly r0Enqueued: number
  readonly r1Relaunched: number
  readonly r2Resumed: number
}

export interface ReactorHostRuntimeLike extends MetisHostRuntimeLike {
  listSessions?(): Promise<{ readonly sessions?: readonly HostSessionSummary[] }>
  getSessionSummary?(sessionId: string): Promise<HostSessionSummary | null>
  sendSystemExecutionTurn?(
    sessionId: string,
    input: HostSystemExecutionTurnInput,
  ): Promise<unknown>
  resumeSessionQueueAfterRecovery?(
    sessionId: string,
    recoveredOk: boolean,
  ): Promise<boolean> | boolean
}

export interface ReactorTimerFunctions {
  readonly setTimeout: (fn: () => void, ms: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
  readonly setInterval: (fn: () => void, ms: number) => unknown
  readonly clearInterval: (handle: unknown) => void
}

export interface WorkLifecycleReactorOptions {
  readonly getKernelIfOpen: () => WorkKernel | null
  readonly getKernel: () => WorkKernel
  readonly hasLedgerOnDisk: () => boolean
  readonly eventBus: WorkHostEventBus
  readonly sessionEventBus?: SessionEventBus
  readonly hostRuntime?: ReactorHostRuntimeLike
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  readonly roleRegistry?: MetisRoleRegistry
  readonly leaseCoordinator: WorkLeaseCoordinator
  readonly artifactBridge: WorkArtifactBridge
  readonly integrationQueue?: WorkIntegrationQueue
  readonly buildWorkContextForSession?: (workId: WorkId) => string | null
  readonly dispatchWorkForAutopilot: (work: Work) => Promise<void>
  readonly runHygienePass: (actor?: string) => Promise<WorkHygieneResponse>
  readonly fallbackCwd?: string
  readonly clock?: Clock
  readonly maxAutoRework?: number
  readonly maxSpecAutoRework?: number
  readonly maxConsecutiveErrors?: number
  readonly maxAutoNudges?: number
  readonly maxAutoConcurrency?: number
  readonly hygieneIntervalMs?: number
  readonly cascadeDelayMs?: number
  readonly bootFrontierDelayMs?: number
  readonly autoReviewEnabled?: boolean
  readonly stateFilePath?: string
  readonly onRecoveryRunStarted?: (runId: RunId) => void
  readonly onRecoveryRunSettled?: (runId: RunId) => void
  readonly isRunProtected?: (runId: RunId) => boolean
  readonly captureWorkspaceDirtySummary?: (
    work: Work,
    checkoutPath: string,
  ) => Promise<string | undefined> | string | undefined
  readonly listActiveCheckoutFiles?: (
    work: Work,
    checkoutPath: string,
  ) => Promise<readonly string[]> | readonly string[]
  readonly resolvePrimarySessionId?: (
    boundSids: readonly string[],
    liveSessionById?: ReadonlyMap<string, HostSessionSummary>,
    allSessionsById?: ReadonlyMap<string, HostSessionSummary>,
  ) => string | null
  readonly timers?: Partial<ReactorTimerFunctions>
}

interface PendingAuditMeta {
  readonly workId: WorkId
  readonly reviewedRunId: RunId | null
  readonly snapshotKey: string
  readonly leaseId: string | null
  readonly sessionId: string
  readonly reviewStage: 'plan_review' | 'review'
}

interface SessionEventCursor {
  readonly lastSeq: number | null
  readonly count: number
  readonly lastFingerprint: string | null
}

export interface DeterministicReviewPreGateResult {
  readonly passed: boolean
  readonly code?: 'missing_expected_outputs' | 'unresolved_conflict_markers' | 'failing_test_proof'
  readonly reasons: readonly string[]
}

/**
 * Scan unified diff added lines (`+` prefix, excluding `+++`) for an actual
 * 3-part Git merge conflict block (`<<<<<<<` ... `=======` ... `>>>>>>>`).
 * Requires all three markers in order at line starts so mentioning `'<<<<<<<'`
 * inside test/code string literals never triggers false positives.
 */
export function hasUnresolvedConflictMarkersInDiff(unifiedDiffText: string): boolean {
  if (!unifiedDiffText) return false
  let stage: 0 | 1 | 2 = 0
  for (const rawLine of unifiedDiffText.split(/\r?\n/)) {
    if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue
    const line = rawLine.slice(1)
    if (stage === 0 && /^<<<<<<<(?:\s|$)/.test(line)) {
      stage = 1
    } else if (stage === 1 && /^=======\s*$/.test(line)) {
      stage = 2
    } else if (stage === 2 && /^>>>>>>>(?:\s|$)/.test(line)) {
      return true
    }
  }
  return false
}

const MERMAID_HEADER_RE =
  /^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram|xychart-beta)\b/i

function hasValidMermaidDiagramHeader(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return false
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('%%')) continue
    return MERMAID_HEADER_RE.test(trimmed)
  }
  return false
}

export interface DeterministicShapingPreGateResult {
  readonly ok: boolean
  readonly violations: readonly string[]
}

/**
 * 0-Token deterministic L0 pre-gate executed on `shaping -> ready` (`stage_ready`).
 * Blocks `.metis/**` workspace pollution unconditionally, and for non-`atomic` work
 * verifies that a fresh `spec` artifact with a valid structured `SpecBrief` envelope
 * (valid Mermaid header, keyDecisions, invariants/slices) and acceptance criteria exist.
 */
export function runDeterministicShapingPreGate(
  work: Work,
  freshArtifacts: readonly Artifact[],
): DeterministicShapingPreGateResult {
  const violations: string[] = []

  // 1. Always reject forbidden `.metis/**` workspace paths in expectedOutputs or fresh spec artifacts
  for (const out of work.expectedOutputs ?? []) {
    if (out.path && isForbiddenWorkspaceMetisPath(out.path)) {
      violations.push(
        `expectedOutputs contains forbidden workspace .metis path "${out.path}" — use a logical slot or metis:// URI instead.`,
      )
    }
  }
  const freshSpecs = freshArtifacts.filter((a) => a.freshness === 'fresh' && a.kind === 'spec')
  for (const spec of freshSpecs) {
    const rawPath =
      (typeof spec.l2Detail.path === 'string' ? spec.l2Detail.path : undefined) ??
      (typeof spec.l2Detail.relativePath === 'string' ? spec.l2Detail.relativePath : undefined)
    if (rawPath && isForbiddenWorkspaceMetisPath(rawPath)) {
      violations.push(
        `Fresh spec artifact "${spec.title}" references forbidden workspace .metis path "${rawPath}".`,
      )
    }
    if (
      typeof spec.sourceRef === 'string' &&
      !spec.sourceRef.startsWith('metis://') &&
      isForbiddenWorkspaceMetisPath(spec.sourceRef.replace(/^file:/i, ''))
    ) {
      violations.push(
        `Fresh spec artifact "${spec.title}" has forbidden sourceRef "${spec.sourceRef}".`,
      )
    }
  }

  // 2. Fast-lane exemption: `sizingTier === 'atomic'` skips heavyweight diagram/slice ceremony
  if (work.sizingTier === 'atomic') {
    return { ok: violations.length === 0, violations }
  }

  // 3. Non-atomic work requires fresh structured spec + valid Mermaid header + decisions + contract + acceptance
  // `kernel.listArtifacts` returns DESC (`created_at DESC, id DESC`); strict `>` picks the newest
  // spec by `createdAt` while preserving first-seen DESC tie-break AND handling ASC test fixtures.
  let latestSpec: Artifact | null = null
  for (const spec of freshSpecs) {
    if (!latestSpec || spec.createdAt > latestSpec.createdAt) {
      latestSpec = spec
    }
  }
  if (!latestSpec) {
    violations.push(
      'Missing fresh spec artifact: persist your spec via work_signal(op="report_artifact", artifactKind="spec", path="specs/<slug>.md", content=..., l2={envelopeKind:"spec_brief_v2", ...}).',
    )
  } else {
    const parsed = parseWorkArtifactL2Envelope(latestSpec.l2Detail)
    if (!isSpecBriefEnvelope(parsed)) {
      violations.push(
        `Latest spec artifact (${latestSpec.id}) is missing a valid structured l2 envelope (spec_brief_v2).`,
      )
    } else {
      if (!hasValidMermaidDiagramHeader(parsed.mermaidDiagram)) {
        violations.push(
          'Spec l2.mermaidDiagram is missing or lacks a valid Mermaid header (flowchart/graph/sequenceDiagram/stateDiagram-v2/classDiagram/erDiagram/xychart-beta).',
        )
      }
      if (parsed.keyDecisions.length < 1) {
        violations.push('Spec l2.keyDecisions must contain at least 1 key architecture tradeoff.')
      }
      const contractCount = (parsed.invariants?.length ?? 0) + (parsed.slices?.length ?? 0)
      if (contractCount < 1) {
        violations.push(
          'Spec execution contract requires at least 1 entry in l2.invariants or l2.slices.',
        )
      }
    }
  }

  if (!Array.isArray(work.acceptance) || work.acceptance.length < 1) {
    violations.push(
      'Work acceptance criteria are empty: persist at least 1 testable criterion via work_signal(op="update_spec", acceptance=[...]).',
    )
  }

  return { ok: violations.length === 0, violations }
}

function hasHumanUserMessageInEvents(events: readonly unknown[]): boolean {
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const rec = ev as Record<string, unknown>
    if (rec.kind !== 'user_message') continue
    const text =
      typeof rec.text === 'string'
        ? rec.text
        : typeof rec.content === 'string'
          ? rec.content
          : ''
    if (!text.includes('<METIS_EXECUTION_CONTEXT')) {
      return true
    }
  }
  return false
}

function isFailingProofArtifact(art: Artifact): boolean {
  if (art.kind !== 'proof') return false
  const l2 = art.l2Detail
  const parsedEnvelope = parseWorkArtifactL2Envelope(l2)
  if (isDeliveryBriefEnvelope(parsedEnvelope) && parsedEnvelope.verifications.length > 0) {
    if (parsedEnvelope.verifications.some((v) => v.passed === false)) {
      return true
    }
  }
  if (typeof l2.failedCount === 'number' && l2.failedCount > 0) return true
  if (l2.passed === false) return true
  const verdict = typeof l2.verdict === 'string' ? l2.verdict.trim().toLowerCase() : ''
  if (verdict === 'failed' || verdict === 'error' || verdict === 'fail') return true
  if (Array.isArray(l2.verifications)) {
    for (const v of l2.verifications) {
      if (!v || typeof v !== 'object') continue
      const rec = v as { passed?: unknown; outcome?: unknown; status?: unknown }
      if (rec.passed === false) return true
      const rawStatus =
        typeof rec.outcome === 'string'
          ? rec.outcome.trim().toLowerCase()
          : typeof rec.status === 'string'
            ? rec.status.trim().toLowerCase()
            : ''
      if (rawStatus === 'fail' || rawStatus === 'failed' || rawStatus === 'error') {
        return true
      }
    }
  }
  return false
}

function isExplicitPassingProofArtifact(art: Artifact): boolean {
  if (art.kind !== 'proof' || isFailingProofArtifact(art)) return false
  const l2 = art.l2Detail
  const parsedEnvelope = parseWorkArtifactL2Envelope(l2)
  if (isDeliveryBriefEnvelope(parsedEnvelope) && parsedEnvelope.verifications.length > 0) {
    if (parsedEnvelope.verifications.every((v) => v.passed === true)) {
      return true
    }
  }
  if (typeof l2.passedCount === 'number') return l2.passedCount > 0
  if (l2.passed === true) return true
  const verdict = typeof l2.verdict === 'string' ? l2.verdict.trim().toLowerCase() : ''
  if (verdict === 'passed' || verdict === 'pass' || verdict === 'ok') return true
  if (Array.isArray(l2.verifications) && l2.verifications.length > 0) {
    return l2.verifications.every((v) => {
      if (!v || typeof v !== 'object') return false
      const rec = v as { passed?: unknown; outcome?: unknown; status?: unknown }
      if (rec.passed === true) return true
      const rawStatus =
        typeof rec.outcome === 'string'
          ? rec.outcome.trim().toLowerCase()
          : typeof rec.status === 'string'
            ? rec.status.trim().toLowerCase()
            : ''
      return rawStatus === 'pass' || rawStatus === 'passed' || rawStatus === 'ok'
    })
  }
  return false
}

/**
 * L0 0-Token Deterministic Review Pre-Gate (Work OS v2.1 M4):
 * Runs before launching an independent `reviewer` session to catch mechanical
 * blockers at 0 Token cost:
 * 1. Declared `expectedOutputs` missing on disk / artifacts;
 * 2. Unresolved Git conflict marker blocks (`<<<<<<<` / `=======` / `>>>>>>>`) in diff;
 * 3. Latest execution proof artifact contains failing tests without a newer passing proof.
 */
export function runDeterministicReviewPreGate(input: {
  readonly kernel: WorkKernel
  readonly work: Work
  readonly missingOutputs: readonly { readonly title: string; readonly path?: string }[]
  readonly artifacts: readonly Artifact[]
}): DeterministicReviewPreGateResult {
  const { kernel, missingOutputs, artifacts } = input

  if (missingOutputs.length > 0) {
    return {
      passed: false,
      code: 'missing_expected_outputs',
      reasons: missingOutputs.map(
        (m) => `Missing expected output: ${m.path ? `${m.title} (${m.path})` : m.title}`,
      ),
    }
  }

  // Check newest fresh diff artifact for unresolved conflict marker blocks
  const latestDiff = artifacts.find((a) => a.kind === 'diff' && a.freshness === 'fresh')
  if (latestDiff) {
    try {
      const cas = kernel.store.readCasBlob(latestDiff.contentHash, { maxBytes: 256 * 1024 })
      if (cas?.content && hasUnresolvedConflictMarkersInDiff(cas.content)) {
        return {
          passed: false,
          code: 'unresolved_conflict_markers',
          reasons: [
            `Attributed diff (${latestDiff.id}) contains unresolved Git merge conflict markers (<<<<<<< / ======= / >>>>>>>).`,
          ],
        }
      }
    } catch {
      // Best-effort CAS inspection.
    }
  }

  // Check newest fresh proof artifact: fail closed if the latest proof has failing tests
  const freshProofs = artifacts.filter((a) => a.kind === 'proof' && a.freshness === 'fresh')
  if (freshProofs.length > 0) {
    const newestProof = freshProofs[0]!
    if (isFailingProofArtifact(newestProof)) {
      const failedCount =
        typeof newestProof.l2Detail.failedCount === 'number' && newestProof.l2Detail.failedCount > 0
          ? newestProof.l2Detail.failedCount
          : 1
      return {
        passed: false,
        code: 'failing_test_proof',
        reasons: [
          `Latest verification proof (${newestProof.id}) reported ${failedCount} failing check(s): ${newestProof.l1Summary}`,
        ],
      }
    }
  }

  return { passed: true, reasons: [] }
}

const MAX_TRACKED_REACTOR_MAP_ENTRIES = 500
const READ_ONLY_ROLE_IDS = new Set(['reviewer', 'explorer', 'planner'])

const QUOTA_ERROR_RE = /\b(quota|rate[\s_-]?limit|too many requests|429|cooldown|credit|insufficient_quota)\b/i
const QUESTION_CUE_RE =
  /([?？]\s*$|请确认|请选择|请提供|请问|需要你|你希望|是否需要|能否确认|could you (?:confirm|clarify|choose|provide)|please (?:confirm|clarify|choose|let me know)|which option|would you like me to)/i
const NEGATED_BLOCKER_RE =
  /(?:无阻塞项?|没有阻塞项?|未发现阻塞项?|零阻断|0\s*个?阻断|0\s*个?阻塞项?|\b(?:0|no|zero)\s+blockers?\b|\bno\s+blocking\s+issues?\b)/giu
const NEGATED_OKAY_RE =
  /(?:\b(?:not\s+(?:okay|approved|lgtm|pass(?:ed)?)|cannot\s+approve|do\s+not\s+approve|failed\s+to\s+pass)\b|未通过|审查不通过|不通过)/giu
const NEGATED_OKAY_TEST_RE =
  /(?:\b(?:not\s+(?:okay|approved|lgtm|pass(?:ed)?)|cannot\s+approve|do\s+not\s+approve|failed\s+to\s+pass)\b|未通过|审查不通过|不通过)/iu
const REVIEW_CHANGES_RE = /\b(CHANGES_REQUESTED|REQUEST_CHANGES|BLOCKER|REJECTED)\b|需要修改|阻塞项|阻断项/i
const REVIEW_OKAY_RE = /\b(OKAY|APPROVED|LGTM|PASS(?:ED)?)\b|审查通过|无阻塞/i

export type ParsedReviewVerdict = 'approved' | 'changes_requested' | 'ambiguous'

function unrefTimer(handle: unknown): void {
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    const fn = (handle as { readonly unref?: () => void }).unref
    if (typeof fn === 'function') fn.call(handle)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractTextFromSessionEvent(ev: unknown): string {
  if (!isRecord(ev)) return ''
  const parts: string[] = []
  for (const key of ['text', 'content', 'message', 'error', 'summary', 'delta']) {
    const v = ev[key]
    if (typeof v === 'string' && v.trim().length > 0) {
      parts.push(v.trim())
    }
  }
  if (isRecord(ev.payload)) {
    for (const key of ['text', 'content', 'message', 'error']) {
      const v = ev.payload[key]
      if (typeof v === 'string' && v.trim().length > 0) {
        parts.push(v.trim())
      }
    }
  }
  return parts.join('\n')
}

function getEventKind(ev: unknown): string {
  if (!isRecord(ev)) return ''
  const raw = ev.kind ?? ev.type
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

function isAssistantMessageEvent(ev: unknown): boolean {
  const kind = getEventKind(ev)
  if (kind === 'assistant_message' || kind === 'assistant_text' || kind === 'message') {
    if (kind === 'message' && isRecord(ev) && ev.role && ev.role !== 'assistant') return false
    return true
  }
  return false
}

function isCancelledSessionEvent(ev: unknown): boolean {
  const kind = getEventKind(ev)
  if (kind === 'turn_cancelled' || kind === 'cancelled' || kind === 'aborted') return true
  if (isRecord(ev) && ev.stopReason === 'cancelled') return true
  if (isRecord(ev) && ev.reason === 'user_cancelled') return true
  return false
}

/**
 * Fail-closed, negation-aware review verdict parser:
 * 1. Strips negated blocker phrases (`无阻塞项`, `0 阻断`, `0 blockers`, `no blockers`,
 *    `zero blockers`, `没有阻塞`) BEFORE checking `REVIEW_CHANGES_RE`.
 * 2. Strips negated approval phrases (`not approved`, `未通过`) BEFORE checking `REVIEW_OKAY_RE`.
 * 3. Returns `'changes_requested'` if blocker/change cues remain (or negated approval matched).
 * 4. Returns `'approved'` ONLY when explicit approval cues match cleanly.
 * 5. Otherwise fails CLOSED by returning `'ambiguous'` (routed to human `awaiting_human`).
 */
export function parseReviewVerdict(text: string): ParsedReviewVerdict {
  const trimmed = text.trim()
  if (trimmed.length === 0) return 'ambiguous'
  const sanitizedForChanges = trimmed.replace(NEGATED_BLOCKER_RE, ' ')
  const sanitizedForOkay = trimmed.replace(NEGATED_OKAY_RE, ' ')
  if (REVIEW_CHANGES_RE.test(sanitizedForChanges)) return 'changes_requested'
  if (NEGATED_OKAY_TEST_RE.test(trimmed)) return 'changes_requested'
  if (REVIEW_OKAY_RE.test(sanitizedForOkay)) return 'approved'
  return 'ambiguous'
}

function resolveWorkerSessionIdForRun(run: Run | null): string | null {
  if (!run) return null
  if (run.executorId.startsWith('session:')) {
    return run.executorId.slice('session:'.length).trim() || null
  }
  if (run.executorId.startsWith('delegation:')) {
    const parts = run.executorId.split(':')
    return parts.slice(2).join(':').trim() || null
  }
  return null
}

function isValidIndependentMachineReview(
  art: Artifact,
  opts: {
    readonly resolvedExecRunId: RunId | null
    readonly workerSessionId: string | null
    readonly snapshotKey: string
    readonly expectedStage?: 'plan_review' | 'review'
    readonly resolveRoleArchetype?: (roleId: string | null | undefined) => MetisRoleArchetype | null
  },
): boolean {
  if (art.kind !== 'review' || art.freshness !== 'fresh') return false
  const expectedStage = opts.expectedStage ?? 'review'
  const isSpecReviewArtifact =
    art.stage === 'plan_review' || art.l2Detail.reviewPhase === 'plan_review'
  if (expectedStage === 'plan_review') {
    if (!isSpecReviewArtifact) return false
  } else if (isSpecReviewArtifact) {
    return false
  }
  const originArchetype = opts.resolveRoleArchetype
    ? opts.resolveRoleArchetype(art.originRoleId)
    : null
  if (art.originRoleId !== 'reviewer' && originArchetype !== 'reviewer') return false
  if (!art.runId || art.runId === opts.resolvedExecRunId) return false
  const reviewerSessionId =
    typeof art.l2Detail.reviewerSessionId === 'string'
      ? art.l2Detail.reviewerSessionId.trim()
      : ''
  if (reviewerSessionId.length === 0) return false
  if (opts.workerSessionId !== null && reviewerSessionId === opts.workerSessionId) return false
  return art.l2Detail.snapshotKey === opts.snapshotKey
}

/**
 * Resolve `rawOutputPath` strictly within `checkoutPath` (rejecting absolute paths,
 * NUL bytes, `..` traversal, and symlinks pointing outside `checkoutPath`).
 */
export function resolveContainedCheckoutPath(
  checkoutPath: string | null,
  rawOutputPath: string,
): string | null {
  if (!checkoutPath || checkoutPath.trim().length === 0) return null
  const trimmed = rawOutputPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0') || checkoutPath.includes('\0')) {
    return null
  }
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return null
  }

  try {
    const canonicalRoot = canonicalizePathWithAncestors(resolve(checkoutPath))
    const lexicalCandidate = resolve(canonicalRoot, trimmed)
    const lexicalRel = relative(canonicalRoot, lexicalCandidate)
    if (
      lexicalRel === '' ||
      lexicalRel === '..' ||
      lexicalRel.startsWith(`..${sep}`) ||
      isAbsolute(lexicalRel)
    ) {
      return null
    }

    const canonicalCandidate = canonicalizePathWithAncestors(lexicalCandidate)
    const canonicalRel = relative(canonicalRoot, canonicalCandidate)
    if (
      canonicalRel === '' ||
      canonicalRel === '..' ||
      canonicalRel.startsWith(`..${sep}`) ||
      isAbsolute(canonicalRel)
    ) {
      return null
    }
    return canonicalCandidate
  } catch {
    return null
  }
}

function getNumericEventSeq(ev: unknown): number | null {
  if (!isRecord(ev)) return null
  if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) return ev.seq
  return null
}

function safeEventFingerprint(ev: unknown): string | null {
  if (ev === undefined) return null
  try {
    return JSON.stringify(ev)
  } catch {
    return null
  }
}

function sliceNewSessionEvents(
  events: readonly unknown[],
  cursor: SessionEventCursor | undefined,
): readonly unknown[] {
  if (!cursor || events.length === 0) return events
  if (cursor.lastSeq !== null) {
    const hasAnySeq = events.some((ev) => getNumericEventSeq(ev) !== null)
    if (hasAnySeq) {
      return events.filter((ev) => {
        const s = getNumericEventSeq(ev)
        return s !== null && s > cursor.lastSeq!
      })
    }
  }
  if (cursor.count > 0 && events.length >= cursor.count) {
    const fpAtBoundary = safeEventFingerprint(events[cursor.count - 1])
    if (fpAtBoundary !== null && fpAtBoundary === cursor.lastFingerprint) {
      return events.slice(cursor.count)
    }
  }
  return events
}

function isInitializedGitCheckout(dirPath: string): boolean {
  const dotGit = join(dirPath, '.git')
  if (!existsSync(dotGit)) return false
  try {
    const st = statSync(dotGit)
    if (st.isFile()) return true
    if (st.isDirectory()) return existsSync(join(dotGit, 'HEAD'))
    return false
  } catch {
    return false
  }
}

function buildSessionEventCursor(
  events: readonly unknown[],
  prev?: SessionEventCursor,
): SessionEventCursor {
  let maxSeq: number | null = prev?.lastSeq ?? null
  for (const ev of events) {
    const s = getNumericEventSeq(ev)
    if (s !== null && (maxSeq === null || s > maxSeq)) {
      maxSeq = s
    }
  }
  return {
    lastSeq: maxSeq,
    count: events.length > 0 ? events.length : (prev?.count ?? 0),
    lastFingerprint:
      events.length > 0
        ? safeEventFingerprint(events[events.length - 1])
        : (prev?.lastFingerprint ?? null),
  }
}

export function extractStructuredProofs(
  sessionEvents: readonly unknown[],
  _workEvents?: readonly WorkEvent[],
): ReadonlyArray<{
  readonly label: string
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly summary: string
}> {
  return extractObservedToolProofsFromSessionEvents(sessionEvents)
}

function pruneMapCapacity<K, V>(map: Map<K, V>, maxSize = MAX_TRACKED_REACTOR_MAP_ENTRIES): void {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

/**
 * Passive SessionEventBus-driven Work OS v2 Lifecycle Reactor, independent
 * read-only machine reviewer, fast-track sub-work & parent rollup coordinator,
 * autopilot frontier scheduler, and periodic hygiene heartbeat.
 */
export class WorkLifecycleReactor {
  private readonly options: WorkLifecycleReactorOptions
  private readonly clock: Clock
  private readonly maxAutoRework: number
  private readonly maxSpecAutoRework: number
  private readonly maxConsecutiveErrors: number
  private readonly maxAutoNudges: number
  private readonly maxAutoConcurrency: number
  private readonly cascadeDelayMs: number
  private readonly bootFrontierDelayMs: number
  private readonly autoReviewEnabled: boolean
  private readonly stateFilePath?: string
  private readonly timers: ReactorTimerFunctions

  private unsubscribeSessionBus: (() => void) | null = null
  private hygieneTimer: unknown = null
  private frontierTimer: unknown = null
  private disposed = false

  private autopilotPaused = false
  private autopilotPausedReason: string | null = null
  private autopilotPausedAt: string | null = null
  private drainPaused = false
  private lastHygieneAt: string | null = null
  private lastSchedulerTickAt: string | null = null
  private readonly inFlightAutopilotWorkIds = new Set<WorkId>()
  private autopilotTickInFlight: Promise<readonly WorkId[]> | null = null
  private autopilotRescheduleRequested = false

  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly lastSessionState = new Map<string, string>()
  private readonly liveExecutionByWorkId = new Map<WorkId, WorkLiveExecutionDto>()
  private readonly nudgeCountByRunId = new Map<string, number>()
  private readonly auditMetaByRunId = new Map<RunId, PendingAuditMeta>()
  private readonly auditLaunchInFlight = new Set<WorkId>()
  private readonly recoveryRunIds = new Set<RunId>()
  private readonly lastHandledWorkEventSeqByRunId = new Map<RunId, number>()
  private readonly lastHandledWorkEventSeqByWorkId = new Map<WorkId, number>()
  private readonly sessionEventCursorBySessionId = new Map<string, SessionEventCursor>()
  private readonly proofEventCursorBySessionId = new Map<string, SessionEventCursor>()
  private readonly inPlaceBaselineByRunId = new Map<RunId, InPlaceGitBaselineSnapshot>()
  private readonly observedToolProofsByWorkStage = new Map<string, ObservedToolProofEntry[]>()
  private readonly terminalCommandByTaskIdBySessionId = new Map<string, Map<string, string>>()
  private readonly settlementListeners = new Set<() => void>()

  constructor(options: WorkLifecycleReactorOptions) {
    this.options = options
    this.clock = options.clock ?? createSystemClock()
    this.maxAutoRework = Math.max(0, options.maxAutoRework ?? DEFAULT_MAX_AUTO_REWORK)
    this.maxSpecAutoRework = Math.max(
      0,
      options.maxSpecAutoRework ?? DEFAULT_MAX_SPEC_AUTO_REWORK,
    )
    this.maxConsecutiveErrors = Math.max(
      1,
      options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS,
    )
    this.maxAutoNudges = Math.max(0, options.maxAutoNudges ?? DEFAULT_MAX_AUTO_NUDGES)
    this.maxAutoConcurrency = Math.max(
      1,
      options.maxAutoConcurrency ?? DEFAULT_MAX_AUTO_CONCURRENCY,
    )
    this.cascadeDelayMs = Math.max(0, options.cascadeDelayMs ?? DEFAULT_CASCADE_DELAY_MS)
    this.bootFrontierDelayMs = Math.max(
      0,
      options.bootFrontierDelayMs ?? DEFAULT_BOOT_FRONTIER_DELAY_MS,
    )
    this.autoReviewEnabled = options.autoReviewEnabled !== false
    this.stateFilePath = options.stateFilePath
    this.timers = {
      setTimeout:
        options.timers?.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
      clearTimeout:
        options.timers?.clearTimeout ??
        ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)),
      setInterval:
        options.timers?.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms)),
      clearInterval:
        options.timers?.clearInterval ??
        ((handle) =>
          globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>)),
    }

    if (options.sessionEventBus) {
      this.unsubscribeSessionBus = options.sessionEventBus.subscribe((sessionId) => {
        this.enqueueSessionInspection(sessionId)
      })
    }

    const hygieneMs = options.hygieneIntervalMs ?? DEFAULT_HYGIENE_INTERVAL_MS
    if (hygieneMs > 0) {
      this.hygieneTimer = this.timers.setInterval(() => {
        void this.runHygieneHeartbeatNow().catch(() => {})
      }, hygieneMs)
      unrefTimer(this.hygieneTimer)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeSessionBus?.()
    this.unsubscribeSessionBus = null
    if (this.hygieneTimer !== null) {
      this.timers.clearInterval(this.hygieneTimer)
      this.hygieneTimer = null
    }
    if (this.frontierTimer !== null) {
      this.timers.clearTimeout(this.frontierTimer)
      this.frontierTimer = null
    }
    this.sessionQueues.clear()
    this.lastSessionState.clear()
    this.liveExecutionByWorkId.clear()
    this.nudgeCountByRunId.clear()
    this.auditMetaByRunId.clear()
    this.auditLaunchInFlight.clear()
    this.recoveryRunIds.clear()
    this.inFlightAutopilotWorkIds.clear()
    this.lastHandledWorkEventSeqByRunId.clear()
    this.lastHandledWorkEventSeqByWorkId.clear()
    this.sessionEventCursorBySessionId.clear()
    this.proofEventCursorBySessionId.clear()
    this.inPlaceBaselineByRunId.clear()
    this.observedToolProofsByWorkStage.clear()
    this.terminalCommandByTaskIdBySessionId.clear()
    this.autopilotTickInFlight = null
    this.autopilotRescheduleRequested = false
    this.settlementListeners.clear()
  }

  /** Number of in-flight reactor session settlements or active autopilot ticks (F7 drain visibility). */
  getPendingSettlementCount(): number {
    return this.sessionQueues.size + (this.autopilotTickInFlight ? 1 : 0)
  }

  /** Subscribe to settlement completions so HostLifecycleCoordinator can wake immediately during drain. */
  subscribeSettlementChange(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.settlementListeners.add(listener)
    return () => {
      this.settlementListeners.delete(listener)
    }
  }

  private notifySettlementChanged(): void {
    if (this.settlementListeners.size === 0) return
    for (const listener of [...this.settlementListeners]) {
      try {
        listener()
      } catch {
        // Isolate listener failures.
      }
    }
  }

  /** Record a run-start `in_place` Git baseline snapshot for attributed diff harvesting. */
  recordInPlaceBaseline(runId: RunId, snapshot: InPlaceGitBaselineSnapshot | null | undefined): void {
    if (!snapshot) return
    this.inPlaceBaselineByRunId.set(runId, snapshot)
    pruneMapCapacity(this.inPlaceBaselineByRunId)
  }

  // -------------------------------------------------------------------------
  // Autopilot Status & Controls
  // -------------------------------------------------------------------------

  private runtimeStateLoaded = false

  private ensureRuntimeStateLoaded(): void {
    if (this.runtimeStateLoaded) return
    this.reloadPersistedRuntimeState()
  }

  getAutopilotStatus(): WorkAutopilotStatusDto {
    this.ensureRuntimeStateLoaded()
    const kernel = this.options.getKernelIfOpen()
    let activeAutoRuns = this.inFlightAutopilotWorkIds.size
    if (kernel) {
      const runningRuns = kernel.listRuns({ statuses: ['running'], limit: 100 })
      const autoWorkIds = new Set<WorkId>(this.inFlightAutopilotWorkIds)
      for (const run of runningRuns) {
        if (!run.workId || run.kind !== 'execute') continue
        if (run.stage === 'shaping' || run.stage === 'plan_review') continue
        const work = kernel.getWork(run.workId)
        if (
          work &&
          work.autonomy !== 'off' &&
          work.status !== 'shaping' &&
          work.status !== 'plan_review'
        ) {
          autoWorkIds.add(work.id)
        }
      }
      activeAutoRuns = autoWorkIds.size
    }

    return {
      enabled: Boolean(this.options.hostRuntime),
      paused: this.autopilotPaused,
      pausedReason: this.autopilotPausedReason,
      pausedAt: this.autopilotPausedAt,
      activeAutoRuns,
      maxAutoConcurrency: this.maxAutoConcurrency,
      lastHygieneAt: this.lastHygieneAt,
      lastSchedulerTickAt: this.lastSchedulerTickAt,
    }
  }

  /**
   * Read persisted Autopilot pause preference from `$METIS_HOME/work/runtime-state.json`
   * if it already exists on disk (read-only; NEVER creates files on a clean home).
   */
  reloadPersistedRuntimeState(): void {
    this.runtimeStateLoaded = true
    const filePath = this.stateFilePath
    if (!filePath || !existsSync(filePath)) return
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      if (!raw || typeof raw !== 'object') return
      if (typeof raw.autopilotPaused === 'boolean') {
        this.autopilotPaused = raw.autopilotPaused
        this.autopilotPausedReason =
          raw.autopilotPaused && typeof raw.autopilotPausedReason === 'string'
            ? raw.autopilotPausedReason
            : null
        this.autopilotPausedAt =
          raw.autopilotPaused && typeof raw.autopilotPausedAt === 'string'
            ? raw.autopilotPausedAt
            : null
      }
    } catch {
      // Fail-safe: ignore corrupt runtime-state.json and keep in-memory default.
    }
  }

  private persistRuntimeState(): void {
    const filePath = this.stateFilePath
    if (!filePath) return
    const payload: PersistedWorkRuntimeState = {
      version: 1,
      autopilotPaused: this.autopilotPaused,
      autopilotPausedReason: this.autopilotPausedReason,
      autopilotPausedAt: this.autopilotPausedAt,
    }
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      renameSync(tmpPath, filePath)
    } catch {
      // Best-effort atomic persistence.
    }
  }

  /**
   * Freeze Autopilot frontier dispatching purely in memory during planned host drain.
   * NEVER mutates `this.autopilotPaused` or overwrites `work/runtime-state.json` (Spec D.1).
   */
  pauseForDrain(): void {
    this.drainPaused = true
    this.autopilotRescheduleRequested = false
    if (this.frontierTimer !== null) {
      this.timers.clearTimeout(this.frontierTimer)
      this.frontierTimer = null
    }
  }

  isDrainPaused(): boolean {
    return this.drainPaused
  }

  setAutopilotPaused(
    paused: boolean,
    opts: { readonly reason?: string; readonly actor?: string } = {},
  ): WorkAutopilotStatusDto {
    this.runtimeStateLoaded = true
    this.autopilotPaused = paused
    if (paused) {
      this.autopilotPausedReason = opts.reason?.trim() || null
      this.autopilotPausedAt = this.clock.nowIso()
      this.autopilotRescheduleRequested = false
      if (this.frontierTimer !== null) {
        this.timers.clearTimeout(this.frontierTimer)
        this.frontierTimer = null
      }
    } else {
      this.autopilotPausedReason = null
      this.autopilotPausedAt = null
    }

    this.persistRuntimeState()

    const status = this.getAutopilotStatus()
    this.options.eventBus.publish({
      kind: 'work_upserted',
      payload: {
        reason: paused ? 'autopilot_paused' : 'autopilot_resumed',
        actor: opts.actor ?? 'human',
        autopilot: status,
      },
    })

    if (!paused && !this.drainPaused) {
      this.scheduleFrontierTick(0)
    }
    return status
  }

  /**
   * Schedule a debounced Autopilot frontier scheduling tick (default 1.5s after
   * `unlockDownstreamWorks` or hygiene reawakening).
   */
  scheduleFrontierTick(delayMs: number = this.cascadeDelayMs): void {
    this.ensureRuntimeStateLoaded()
    if (this.disposed || this.autopilotPaused || this.drainPaused) return
    if (this.frontierTimer !== null) {
      this.timers.clearTimeout(this.frontierTimer)
      this.frontierTimer = null
    }
    const clamped = Math.max(0, Math.floor(delayMs))
    this.frontierTimer = this.timers.setTimeout(() => {
      this.frontierTimer = null
      void this.runAutopilotTick().catch(() => {})
    }, clamped)
    unrefTimer(this.frontierTimer)
  }

  /** Alias for `scheduleFrontierTick` used by M3 autonomous dependency triggers. */
  scheduleAutopilotFrontier(delayMs: number = this.cascadeDelayMs): void {
    this.scheduleFrontierTick(delayMs)
  }

  /**
   * Execute one Autopilot frontier scheduling tick (single-flight serialized):
   * picks highest-priority `ready` works with `autonomy === 'auto'` while slots
   * are available and review backpressure is not tripped.
   */
  async runAutopilotTick(): Promise<readonly WorkId[]> {
    this.ensureRuntimeStateLoaded()
    if (this.disposed || this.autopilotPaused || this.drainPaused) return []
    if (!this.options.hostRuntime) return []
    if (this.autopilotTickInFlight) {
      this.autopilotRescheduleRequested = true
      return this.autopilotTickInFlight
    }

    const task = this.executeAutopilotTick().finally(() => {
      if (this.autopilotTickInFlight === task) {
        this.autopilotTickInFlight = null
      }
      if (
        this.autopilotRescheduleRequested &&
        !this.disposed &&
        !this.autopilotPaused &&
        !this.drainPaused
      ) {
        this.autopilotRescheduleRequested = false
        this.scheduleFrontierTick(0)
      }
      this.notifySettlementChanged()
    })
    this.autopilotTickInFlight = task
    return task
  }

  private async executeAutopilotTick(): Promise<readonly WorkId[]> {
    if (this.disposed || this.autopilotPaused || this.drainPaused) return []
    if (!this.options.hostRuntime) return []
    const kernel = this.resolveOpenKernelPassive()
    if (!kernel) return []

    this.lastSchedulerTickAt = this.clock.nowIso()

    const backpressure = kernel.isReviewBackpressured()
    if (backpressure.backpressured) {
      return []
    }

    const dispatched: WorkId[] = []
    const frontier = kernel.getReadyFrontier({ limit: 30 })
    for (const entry of frontier) {
      if (this.disposed || this.autopilotPaused || this.drainPaused) break
      const statusNow = this.getAutopilotStatus()
      if (statusNow.activeAutoRuns >= this.maxAutoConcurrency) break

      const work = kernel.getWork(entry.work.id)
      if (!work || work.status !== 'ready' || work.autonomy === 'off') continue
      if (work.traits.discussing === true) continue
      if (this.inFlightAutopilotWorkIds.has(work.id)) continue
      const existingRunning = kernel.listRuns({
        workId: work.id,
        statuses: ['running', 'queued'],
        limit: 5,
      })
      if (existingRunning.length > 0) continue

      const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
      if (!mount || mount.driver === 'null' || mount.rootPath.trim().length === 0) {
        const waitingSummary = '请先绑定目标工作区目录，绑定后将自动排队新建 Worktree 执行'
        const prevTracked = this.liveExecutionByWorkId.get(work.id)
        const waitingLive: WorkLiveExecutionDto = {
          state: 'waiting_human',
          runId: null,
          sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
          roleId: null,
          stage: 'ready',
          stopReason: 'waiting_approval',
          summary: waitingSummary,
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(work.id, waitingLive)
        if (
          prevTracked?.state !== 'waiting_human' ||
          prevTracked?.stage !== 'ready' ||
          prevTracked?.summary !== waitingSummary
        ) {
          this.options.eventBus.publish({
            kind: 'work_upserted',
            workId: work.id,
            projectKey: work.projectKey,
            work,
            payload: { reason: 'ready_workspace_mount_required', liveExecution: waitingLive },
          })
        }
        continue
      }

      // Reserve slot BEFORE any async overlap detection so concurrent ticks/probes never double-dispatch.
      this.inFlightAutopilotWorkIds.add(work.id)
      try {
        // S3 · 0-Token Workspace File-Overlap Serialization before launching concurrent writes.
        const checkoutFileLister =
          this.options.listActiveCheckoutFiles ??
          (mount.driver === 'git'
            ? (_w: Work, checkoutPath: string) => listGitCheckoutModifiedFiles(checkoutPath)
            : undefined)
        const overlap = await detectAndSerializeFileOverlap({
          kernel,
          candidateWork: work,
          mountId: mount.id,
          workspaceRoot: mount.rootPath,
          eventBus: this.options.eventBus,
          listActiveCheckoutFiles: checkoutFileLister,
          actor: 'system:autopilot',
        }).catch(() => ({ serialized: false as const, overlappingPaths: [] as const }))
        if (overlap.serialized) {
          continue
        }

        if (this.disposed || this.autopilotPaused || this.drainPaused) {
          break
        }
        await this.options.dispatchWorkForAutopilot(work)
        dispatched.push(work.id)
      } catch {
        // Isolate single-item dispatch errors so other ready works can still proceed.
      } finally {
        this.inFlightAutopilotWorkIds.delete(work.id)
      }
    }
    return dispatched
  }

  /**
   * Run one periodic hygiene pass (`reconcileAnchors`, `evaluateCadences`,
   * `runTtlCompost`) without cold-opening an absent ledger.
   */
  async runHygieneHeartbeatNow(): Promise<WorkHygieneResponse | null> {
    if (this.disposed) return null
    if (!this.options.getKernelIfOpen() && !this.options.hasLedgerOnDisk()) {
      return null
    }
    const report = await this.options.runHygienePass('system:hygiene')
    this.lastHygieneAt = this.clock.nowIso()

    let shouldScheduleAutopilot = false
    for (const reawakened of report.cadences.reawakenedWorks) {
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: reawakened.id,
        projectKey: reawakened.projectKey,
        work: reawakened,
        payload: { reason: 'cadence_reawakened' },
      })
      if (reawakened.autonomy !== 'off' && reawakened.status === 'ready') {
        shouldScheduleAutopilot = true
      }
    }
    for (const composted of report.composted) {
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: composted.work.id,
        projectKey: composted.work.projectKey,
        work: composted.work,
        payload: { reason: 'ttl_composted' },
      })
    }

    if (shouldScheduleAutopilot) {
      this.scheduleFrontierTick()
    }
    return report
  }

  // -------------------------------------------------------------------------
  // Live Execution Projection
  // -------------------------------------------------------------------------

  /**
   * Derive current `WorkLiveExecutionDto` for `workId` combining in-memory
   * reactor state, SQLite runs, and optional live session summaries.
   */
  computeLiveExecution(
    kernel: WorkKernel,
    work: Work,
    liveSessionById?: ReadonlyMap<string, HostSessionSummary>,
    allSessionsById?: ReadonlyMap<string, HostSessionSummary>,
  ): WorkLiveExecutionDto {
    const tracked = this.liveExecutionByWorkId.get(work.id)
    const runs = kernel.listRuns({ workId: work.id, limit: 10 })
    const latestRun = runs[0] ?? null
    const runningRun = runs.find((r) => r.status === 'running') ?? null
    const boundSessions = kernel.getWorkSessions(work.id)
    const auditSessionIds = new Set<string>()
    for (const r of kernel.listRuns({ workId: work.id, kind: 'audit', limit: 30 })) {
      if (r.executorId.startsWith('audit:reviewer:')) {
        const auditSid = r.executorId.slice('audit:reviewer:'.length).trim()
        if (auditSid) auditSessionIds.add(auditSid)
      }
    }
    const resolvePrimary = (candidates: readonly string[]): string | null => {
      const nonAuditCandidates = candidates.filter((sid) => !auditSessionIds.has(sid))
      if (this.options.resolvePrimarySessionId) {
        return this.options.resolvePrimarySessionId(
          nonAuditCandidates,
          liveSessionById,
          allSessionsById,
        )
      }
      for (const sid of nonAuditCandidates) {
        const sess = liveSessionById?.get(sid) ?? allSessionsById?.get(sid)
        const policy = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
        const origin = sess?.origin ?? policy?.origin
        const effectiveRoleId = policy?.roleId ?? sess?.roleId ?? null
        if (sess?.archived) continue
        if (origin === 'subagent' || origin === 'sidecar') continue
        if (
          effectiveRoleId === 'reviewer' ||
          this.resolveRoleArchetype(effectiveRoleId) === 'reviewer'
        ) {
          continue
        }
        return sid
      }
      return null
    }
    const primarySessionId =
      resolvePrimary(boundSessions) ??
      (tracked?.sessionId ? resolvePrimary([tracked.sessionId]) : null)
    const liveSess =
      primarySessionId && liveSessionById ? liveSessionById.get(primarySessionId) : undefined

    const roleId =
      (primarySessionId
        ? this.options.sessionPolicyRegistry?.getSessionBinding(primarySessionId)?.roleId
        : undefined) ??
      tracked?.roleId ??
      (latestRun?.kind === 'audit' ? 'reviewer' : null)

    if (isTerminalWorkStatus(work.status)) {
      return {
        state: 'idle',
        runId: latestRun?.id ?? null,
        sessionId: primarySessionId,
        roleId,
        stage: work.status,
        stopReason:
          latestRun?.stopReason ??
          (work.status === 'composted'
            ? 'composted'
            : work.status === 'superseded'
              ? 'superseded'
              : 'completed'),
        summary: latestRun?.summary ?? null,
        updatedAt: latestRun?.endedAt ?? work.updatedAt,
      }
    }

    // Check live session approval/question first (never corrupts DAG `blocked`!).
    if (
      liveSess &&
      !liveSess.archived &&
      (liveSess.state === 'approval' ||
        liveSess.state === 'question' ||
        (liveSess.pendingPermissions?.length ?? 0) > 0 ||
        (liveSess.pendingQuestions?.length ?? 0) > 0)
    ) {
      return {
        state: 'waiting_human',
        runId: runningRun?.id ?? latestRun?.id ?? null,
        sessionId: liveSess.sessionId,
        roleId,
        stage: work.status,
        stopReason: 'waiting_approval',
        summary: tracked?.summary ?? '等待人类授权或回复',
        updatedAt: tracked?.updatedAt ?? work.updatedAt,
      }
    }

    if (runningRun) {
      if (
        tracked &&
        tracked.state === 'waiting_human' &&
        (tracked.runId === runningRun.id ||
          (tracked.sessionId !== null && tracked.sessionId === primarySessionId))
      ) {
        return tracked.sessionId !== primarySessionId
          ? { ...tracked, sessionId: primarySessionId }
          : tracked
      }
      const isAuditRunning = runningRun.kind === 'audit'
      const auditSessionId = isAuditRunning && runningRun.executorId.startsWith('audit:reviewer:')
        ? runningRun.executorId.slice('audit:reviewer:'.length).trim() || null
        : null
      const state: WorkLiveExecutionState = isAuditRunning
        ? 'auditing'
        : work.status === 'shaping'
          ? 'discussing'
          : 'running'
      return {
        state,
        runId: runningRun.id,
        sessionId: isAuditRunning ? (auditSessionId ?? primarySessionId) : primarySessionId,
        roleId: isAuditRunning ? 'reviewer' : roleId,
        stage: runningRun.stage ?? work.status,
        stopReason: null,
        summary: runningRun.summary || tracked?.summary || null,
        updatedAt: tracked?.updatedAt ?? runningRun.startedAt,
      }
    }

    if (tracked && tracked.stage === work.status) {
      if (tracked.state === 'auditing') {
        return tracked
      }
      return tracked.sessionId !== primarySessionId
        ? { ...tracked, sessionId: primarySessionId }
        : tracked
    }

    if (work.status === 'plan_review') {
      return {
        state: 'awaiting_human',
        runId: latestRun?.id ?? null,
        sessionId: primarySessionId,
        roleId,
        stage: 'plan_review',
        stopReason: latestRun?.stopReason ?? 'ready_for_review',
        summary: latestRun?.summary || '方案评审待定稿，等待你批准进入就绪',
        updatedAt: latestRun?.endedAt ?? work.updatedAt,
      }
    }

    if (work.status === 'review') {
      const persistedAwaiting = parseWorkAwaitingLandingTrait(work.traits.awaitingLanding)
      if (persistedAwaiting) {
        const summary =
          persistedAwaiting.mode === 'in_place_commit'
            ? persistedAwaiting.blockDetail ||
              `独立审查已通过，待确认原地提交（已预选 ${persistedAwaiting.preselectedPaths.length} 个文件）`
            : `分支待合入主干（${persistedAwaiting.targetBranch ?? 'main'}）`
        return {
          state: 'awaiting_landing',
          runId: latestRun?.id ?? null,
          sessionId: primarySessionId,
          roleId,
          stage: 'review',
          stopReason: 'awaiting_landing',
          summary,
          updatedAt: persistedAwaiting.updatedAt ?? latestRun?.endedAt ?? work.updatedAt,
        }
      }
      if (isRecord(work.traits.integrationConflict)) {
        const conflictReason = work.traits.integrationConflict.reason
        const conflictSummary =
          typeof work.traits.integrationConflict.summary === 'string' &&
          work.traits.integrationConflict.summary.trim().length > 0
            ? work.traits.integrationConflict.summary.trim()
            : conflictReason === 'contract_drift_failed'
              ? '主干契约漂移导致增量校验未通过，请排查或重试合入'
              : '自动合入存在冲突，请处理后重试'
        return {
          state: 'merge_conflict',
          runId: latestRun?.id ?? null,
          sessionId: primarySessionId,
          roleId,
          stage: 'review',
          stopReason: 'merge_conflict',
          summary: conflictSummary,
          updatedAt:
            (typeof work.traits.integrationConflict.updatedAt === 'string' &&
              work.traits.integrationConflict.updatedAt) ||
            latestRun?.endedAt ||
            work.updatedAt,
        }
      }
      return {
        state: 'awaiting_human',
        runId: latestRun?.id ?? null,
        sessionId: primarySessionId,
        roleId,
        stage: 'review',
        stopReason: latestRun?.stopReason ?? 'ready_for_review',
        summary: latestRun?.summary ?? null,
        updatedAt: latestRun?.endedAt ?? work.updatedAt,
      }
    }

    if (latestRun) {
      const state: WorkLiveExecutionState =
        latestRun.status === 'failed'
          ? 'failed'
          : latestRun.stopReason === 'needs_input'
            ? 'needs_input'
            : latestRun.stopReason === 'stalled' || latestRun.stopReason === 'blocked_external'
              ? 'stalled'
              : latestRun.stopReason === 'user_paused' || latestRun.status === 'paused'
                ? 'paused'
                : latestRun.status === 'queued'
                  ? 'queued'
                  : work.status === 'shaping'
                    ? 'discussing'
                    : 'idle'
      return {
        state,
        runId: latestRun.id,
        sessionId: primarySessionId,
        roleId,
        stage: latestRun.stage ?? work.status,
        stopReason: latestRun.stopReason ?? null,
        summary: latestRun.summary || null,
        updatedAt: latestRun.endedAt ?? latestRun.startedAt,
      }
    }

    return {
      state: work.status === 'shaping' ? 'discussing' : 'idle',
      runId: null,
      sessionId: primarySessionId,
      roleId,
      stage: work.status,
      stopReason: null,
      summary: null,
      updatedAt: work.updatedAt,
    }
  }

  /** Clear cached live execution state when a Work is terminated/settled externally. */
  clearWorkLiveState(workId: WorkId): void {
    const tracked = this.liveExecutionByWorkId.get(workId)
    if (tracked?.sessionId) {
      this.lastSessionState.delete(tracked.sessionId)
      this.sessionEventCursorBySessionId.delete(tracked.sessionId)
    }
    if (tracked?.runId) {
      this.nudgeCountByRunId.delete(tracked.runId)
      this.lastHandledWorkEventSeqByRunId.delete(tracked.runId)
    }
    this.liveExecutionByWorkId.delete(workId)
    this.auditLaunchInFlight.delete(workId)
    this.lastHandledWorkEventSeqByWorkId.delete(workId)
  }

  private pruneSessionTracking(sessionId: string): void {
    this.lastSessionState.delete(sessionId)
    this.sessionEventCursorBySessionId.delete(sessionId)
  }

  private pruneSettledRunTracking(runId: RunId): void {
    this.nudgeCountByRunId.delete(runId)
    this.lastHandledWorkEventSeqByRunId.delete(runId)
    this.inPlaceBaselineByRunId.delete(runId)
    this.options.onRecoveryRunSettled?.(runId)
  }

  private setLiveExecution(workId: WorkId, live: WorkLiveExecutionDto): void {
    this.liveExecutionByWorkId.set(workId, live)
    pruneMapCapacity(this.liveExecutionByWorkId)
  }

  /** External host hook (e.g. `WorkIntegrationQueue`) to update live execution status. */
  updateLiveExecution(workId: WorkId, live: WorkLiveExecutionDto | null): void {
    if (live === null) {
      this.liveExecutionByWorkId.delete(workId)
      return
    }
    this.setLiveExecution(workId, live)
  }

  private integrationQueueRef: WorkIntegrationQueue | null = null

  /** Attach host-owned `WorkIntegrationQueue` after construction (breaks init cycle cleanly). */
  setIntegrationQueue(queue: WorkIntegrationQueue | null): void {
    this.integrationQueueRef = queue
  }

  private getIntegrationQueue(): WorkIntegrationQueue | null {
    return this.integrationQueueRef ?? this.options.integrationQueue ?? null
  }

  private isRunParkedForDrain(kernel: WorkKernel, runId: string | null | undefined): boolean {
    if (!runId) return false
    const fresh = kernel.getRun(runId as never)
    return fresh?.status === 'parked' && fresh.stopReason === 'host_draining_parked'
  }

  private markDeferredReviewEvalForDrain(kernel: WorkKernel, work: Work): void {
    if (work.traits.deferredReviewEvalForDrain === true) return
    try {
      kernel.updateWork(work.id, {
        mergeTraits: { deferredReviewEvalForDrain: true },
        actor: 'system:drain',
      })
    } catch {
      // Best-effort persistence so boot recovery resumes deferred review/rework handoff.
    }
  }

  private clearDeferredReviewEvalForDrain(
    kernel: WorkKernel,
    work: Work,
    actor = 'system:reactor',
  ): void {
    if (work.traits.deferredReviewEvalForDrain !== true) return
    try {
      kernel.updateWork(work.id, {
        mergeTraits: { deferredReviewEvalForDrain: null },
        actor,
      })
    } catch {
      // Best-effort cleanup.
    }
  }

  /**
   * Wake the original `orchestrator` session in its isolated worktree to rebase
   * onto `targetBranch` and re-run verification tests (bounded by Refinery attempts).
   */
  async triggerIntegrationRebaseTurn(
    input: TriggerIntegrationRebaseInput,
  ): Promise<TriggerIntegrationRebaseResult> {
    if (this.drainPaused || !this.options.hostRuntime?.sendSystemExecutionTurn) {
      return { ok: false }
    }
    const targetSessionId = await this.selectExecutionSessionForRework(input.kernel, input.work)
    if (this.drainPaused || !targetSessionId) {
      return { ok: false }
    }
    const rebaseRun = input.kernel.startRun({
      workId: input.work.id,
      kind: 'execute',
      executorId: `session:${targetSessionId}`,
      status: 'running',
      leaseId: input.lease.id,
      stage: 'active',
      summary: `integration_rebase:${input.attempt}/${input.maxAttempts}`,
    })
    input.kernel.bindSessionToWork(targetSessionId, input.work.id, {
      runId: rebaseRun.id,
      mode: 'direct',
      actor: 'system:refinery',
    })
    this.setLiveExecution(input.work.id, {
      state: 'running',
      runId: rebaseRun.id,
      sessionId: targetSessionId,
      roleId: 'orchestrator',
      stage: 'active',
      stopReason: null,
      summary: `合入 ${input.targetBranch} 存在冲突，已唤醒执行代理在隔离环境变基重测 (${input.attempt}/${input.maxAttempts})`,
      updatedAt: this.clock.nowIso(),
    })
    try {
      await this.options.hostRuntime.sendSystemExecutionTurn(targetSessionId, {
        kind: 'integration_rebase',
        workId: input.work.id,
        integrationRebase: {
          attempt: input.attempt,
          maxAttempts: input.maxAttempts,
          targetBranch: input.targetBranch,
          conflictPaths: input.conflictPaths,
          driftPaths: input.driftPaths,
          recentLandedSummary: input.recentLandedSummary,
        },
        noticeLabel: `合入变基 (${input.attempt}/${input.maxAttempts})`,
        noticeDetail:
          input.conflictPaths.length > 0
            ? `冲突文件：${input.conflictPaths.slice(0, 4).join(', ')}`
            : `目标分支 ${input.targetBranch} 存在契约漂移，正在隔离环境变基重测`,
      })
      return { ok: true, runId: rebaseRun.id, sessionId: targetSessionId }
    } catch {
      try {
        input.kernel.updateRun(rebaseRun.id, {
          status: 'failed',
          stopReason: 'error',
          stage: input.work.status,
          summary: 'integration_rebase_dispatch_failed',
        })
      } catch {
        // Best-effort run rollback.
      }
      return { ok: false }
    }
  }

  /**
   * Wake the original `orchestrator` session in `in_place` mode for a bounded
   * Tier 1 attribution & temporary-file cleanup turn (post-review fallback).
   */
  async triggerInPlaceAttributionTurn(
    input: TriggerInPlaceAttributionInput,
  ): Promise<TriggerInPlaceAttributionResult> {
    if (this.drainPaused || !this.options.hostRuntime?.sendSystemExecutionTurn) {
      return { ok: false }
    }
    const targetSessionId = await this.selectExecutionSessionForRework(input.kernel, input.work)
    if (this.drainPaused || !targetSessionId) {
      return { ok: false }
    }
    const attrRun = input.kernel.startRun({
      workId: input.work.id,
      kind: 'execute',
      executorId: `session:${targetSessionId}`,
      status: 'running',
      leaseId: input.lease?.id ?? null,
      stage: 'active',
      summary: `in_place_attribution:${input.attempt}/${input.maxAttempts}`,
    })
    input.kernel.bindSessionToWork(targetSessionId, input.work.id, {
      runId: attrRun.id,
      mode: 'direct',
      actor: 'system:auto_pass',
    })
    this.setLiveExecution(input.work.id, {
      state: 'running',
      runId: attrRun.id,
      sessionId: targetSessionId,
      roleId: 'orchestrator',
      stage: 'active',
      stopReason: null,
      summary: `检测到未归因工作区改动，已唤醒执行代理清理临时文件并确认交付清单 (${input.attempt}/${input.maxAttempts})`,
      updatedAt: this.clock.nowIso(),
    })
    try {
      await this.options.hostRuntime.sendSystemExecutionTurn(targetSessionId, {
        kind: 'in_place_attribution',
        workId: input.work.id,
        inPlaceAttribution: {
          attempt: input.attempt,
          maxAttempts: input.maxAttempts,
          reason: input.reason,
          undeclaredPaths: input.undeclaredPaths,
          explicitPaths: input.explicitPaths,
          peerWorks: input.peerWorks,
        },
        noticeLabel: `归因清理 (${input.attempt}/${input.maxAttempts})`,
        noticeDetail:
          input.undeclaredPaths.length > 0
            ? `请甄别并清理临时文件后声明交付路径：${input.undeclaredPaths.slice(0, 4).join(', ')}`
            : '请通过 delivery_brief_v1 明确声明本事项交付路径',
      })
      return { ok: true, runId: attrRun.id, sessionId: targetSessionId }
    } catch {
      try {
        input.kernel.updateRun(attrRun.id, {
          status: 'failed',
          stopReason: 'error',
          stage: input.work.status,
          summary: 'in_place_attribution_dispatch_failed',
        })
      } catch {
        // Best-effort run rollback.
      }
      return { ok: false }
    }
  }

  // -------------------------------------------------------------------------
  // SessionEventBus Passive Reactor
  // -------------------------------------------------------------------------

  private resolveOpenKernelPassive(): WorkKernel | null {
    if (this.disposed) return null
    const existing = this.options.getKernelIfOpen()
    if (existing) return existing
    if (!this.options.hasLedgerOnDisk()) return null
    return this.options.getKernel()
  }

  private enqueueSessionInspection(sessionId: string): void {
    if (this.disposed) return
    const key = sessionId.trim()
    if (!key) return

    // Zero cold-start guard before even queuing an async inspection.
    if (!this.options.getKernelIfOpen()) {
      if (!this.options.hasLedgerOnDisk()) return
      if (this.options.sessionPolicyRegistry) {
        const binding = this.options.sessionPolicyRegistry.getSessionBinding(key)
        if (!binding?.workId) return
      }
    }

    const prev = this.sessionQueues.get(key) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => this.processSessionChange(key))
      .catch(() => {
        // Isolate reactor failures from SessionEventBus.
      })
      .finally(() => {
        if (this.sessionQueues.get(key) === next) {
          this.sessionQueues.delete(key)
        }
        this.notifySettlementChanged()
      })
    this.sessionQueues.set(key, next)
  }

  /**
   * Inspect a bound session's current live state and synchronize Work OS runs,
   * stopReason, status transitions, machine review, and parent rollup.
   */
  async processSessionChange(sessionId: string): Promise<void> {
    if (this.disposed || !this.options.hostRuntime) return
    const kernel = this.resolveOpenKernelPassive()
    if (!kernel) return

    const sub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
    const policyBinding = this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)
    const workId =
      (sub?.active ? sub.workId : undefined) ??
      (policyBinding?.workId as WorkId | undefined)
    if (!workId) return

    const work = kernel.getWork(workId)
    if (!work || isTerminalWorkStatus(work.status)) {
      this.pruneSessionTracking(sessionId)
      if (work) this.liveExecutionByWorkId.delete(work.id)
      return
    }

    const summary = await this.inspectSessionSummary(sessionId)
    if (!summary || summary.archived || this.disposed) {
      if (summary?.archived) {
        this.pruneSessionTracking(sessionId)
      }
      return
    }

    const roleId = policyBinding?.roleId ?? null
    const prevState = this.lastSessionState.get(sessionId)
    this.lastSessionState.set(sessionId, summary.state)
    pruneMapCapacity(this.lastSessionState)

    const activeRun = this.findRunForSession(kernel, work.id, sessionId, sub?.runId ?? null)

    // F19: Delegated subagent sessions/runs (`delegation:*`) are owned exclusively by
    // `MetisDelegationService` + `attachDelegationWorkLifecycleSync` (and during drain must
    // remain unsettled for `parkActiveRunsForDrain` + post-restart `reconcileOrphanDelegationRunsDetailed`).
    const isDelegatedSubagent =
      summary.origin === 'subagent' ||
      policyBinding?.origin === 'subagent' ||
      Boolean(summary.parentSessionId) ||
      Boolean(policyBinding?.parentSessionId) ||
      Boolean(activeRun?.executorId.startsWith('delegation:'))
    if (isDelegatedSubagent) {
      return
    }

    if (summary.state === 'running') {
      await this.handleSessionRunning(kernel, work, sessionId, roleId, activeRun, prevState)
      return
    }

    if (summary.state === 'approval' || summary.state === 'question') {
      this.handleSessionWaitingHuman(work, sessionId, roleId, activeRun, summary.state)
      return
    }

    if (summary.state === 'error') {
      await this.handleSessionError(kernel, work, sessionId, roleId, activeRun, prevState)
      return
    }

    if (summary.state === 'idle') {
      await this.handleSessionIdle(kernel, work, sessionId, roleId, activeRun, prevState)
    }
  }

  private async inspectSessionSummary(sessionId: string): Promise<HostSessionSummary | null> {
    const rt = this.options.hostRuntime
    if (!rt) return null
    if (typeof rt.getSessionSummary === 'function') {
      return rt.getSessionSummary(sessionId).catch(() => null)
    }
    if (typeof rt.listSessions === 'function') {
      const listed = await rt.listSessions().catch(() => ({ sessions: [] }))
      return listed.sessions?.find((s) => s.sessionId === sessionId) ?? null
    }
    return null
  }

  private findRunForSession(
    kernel: WorkKernel,
    workId: WorkId,
    sessionId: string,
    subRunId: RunId | null,
  ): Run | null {
    if (subRunId) {
      const subRun = kernel.getRun(subRunId)
      if (subRun && subRun.workId === workId) return subRun
    }
    const runs = kernel.listRuns({ workId, limit: 20 })
    const exact = runs.find(
      (r) =>
        r.executorId === `session:${sessionId}` ||
        r.executorId === `audit:reviewer:${sessionId}` ||
        (r.executorId.startsWith('delegation:') && r.executorId.endsWith(`:${sessionId}`)),
    )
    return exact ?? null
  }

  private resolveRoleArchetype(roleId: string | null | undefined): MetisRoleArchetype | null {
    if (!roleId) return null
    const spec = this.options.roleRegistry?.getRole(roleId)
    if (spec) return resolveMetisRoleArchetype(spec)
    if (
      roleId === 'planner' ||
      roleId === 'explorer' ||
      roleId === 'orchestrator' ||
      roleId === 'worker' ||
      roleId === 'reviewer'
    ) {
      return roleId
    }
    return null
  }

  private isReadOnlyRoleId(roleId: string | null | undefined): boolean {
    if (!roleId) return false
    const spec = this.options.roleRegistry?.getRole(roleId)
    if (spec) {
      const arch = resolveMetisRoleArchetype(spec)
      return (
        arch === 'reviewer' ||
        arch === 'explorer' ||
        arch === 'planner' ||
        spec.permissions.sandbox === 'read-only'
      )
    }
    return READ_ONLY_ROLE_IDS.has(roleId)
  }

  private async handleSessionRunning(
    kernel: WorkKernel,
    work: Work,
    sessionId: string,
    roleId: string | null,
    existingRun: Run | null,
    prevState: string | undefined,
  ): Promise<void> {
    // F8: Never fabricate ghost `running` Runs or reset crash counters once host drain has begun
    // or for Runs already cleanly parked with `host_draining_parked` (preserves Invariant I3 & I5).
    if (
      this.drainPaused ||
      existingRun?.executorId.startsWith('delegation:') ||
      (existingRun?.status === 'parked' && existingRun.stopReason === 'host_draining_parked')
    ) {
      return
    }
    let run = existingRun
    let updatedWork = work

    const archetype = this.resolveRoleArchetype(roleId)
    const isAudit = run?.kind === 'audit' || archetype === 'reviewer'
    const isAsk = run?.kind === 'ask' || archetype === 'explorer'
    const isReadOnlyRole = this.isReadOnlyRoleId(roleId)
    const isNonExecutionReadOnly =
      isReadOnlyRole && work.status !== 'shaping' && work.status !== 'plan_review'

    // If a human/manual prompt starts a fresh non-recovery turn, clear any prior crash-loop state.
    const isRecoveryRun =
      run !== null &&
      (this.recoveryRunIds.has(run.id) || run.summary.startsWith('host_restart_recovery:'))
    if (!isRecoveryRun && !isAudit) {
      updatedWork = this.resetHostRestartCrashCounterIfNeeded(kernel, updatedWork, 'human')
    }

    if (!run || run.status !== 'running') {
      let activeLease =
        isAudit || isAsk || isReadOnlyRole ? null : kernel.findActiveWriteLeaseForWork(work.id)
      // Lazily acquire an `in_place` read_write lease when an execute session starts running
      // on a mounted Git Work without going through `/work/dispatch` (e.g. `/work/bind` or
      // `/sessions(workId)`), so Hard Lock C (`initialBaselineSnapshot`) and `touchedPaths`
      // are durably tracked from turn 1.
      if (
        !activeLease &&
        (work.status === 'ready' || work.status === 'active') &&
        !isAudit &&
        !isAsk &&
        !isNonExecutionReadOnly &&
        !isReadOnlyRole &&
        work.traits.researchOnly !== true &&
        work.workspaceMountId
      ) {
        const mount = kernel.repo.getMount(work.workspaceMountId)
        if (mount && mount.driver === 'git' && isInitializedGitCheckout(mount.rootPath)) {
          const acquired = await this.options.leaseCoordinator
            .acquireLeaseForRun({
              kernel,
              workId: work.id,
              mount,
              access: 'read_write',
              isolation: 'in_place',
              actor: 'system:reactor',
            })
            .catch(() => null)
          if (acquired) {
            activeLease = acquired.lease
          }
        }
      }
      if (this.drainPaused || this.isRunParkedForDrain(kernel, run?.id)) {
        return
      }
      if (run && run.status === 'paused') {
        run = kernel.updateRun(run.id, {
          status: 'running',
          stopReason: null,
          stage: work.status,
          endedAt: null,
        })
      } else {
        run = kernel.startRun({
          workId: work.id,
          kind: isAudit ? 'audit' : isAsk || isNonExecutionReadOnly ? 'ask' : 'execute',
          executorId: isAudit ? `audit:reviewer:${sessionId}` : `session:${sessionId}`,
          status: 'running',
          leaseId: activeLease?.id ?? null,
          stage: work.status,
          summary: `running:${roleId ?? 'session'}`,
        })
        kernel.bindSessionToWork(sessionId, work.id, {
          runId: run.id,
          mode: isAudit || isAsk || isNonExecutionReadOnly ? 'ask_only' : 'direct',
          actor: 'system:reactor',
        })
      }
    }

    if (work.status === 'ready' && !isAudit && !isAsk && !isReadOnlyRole) {
      updatedWork = kernel.transitionWork(work.id, 'active', {
        reason: 'session_running',
        actor: 'system:reactor',
      }).work
      run = kernel.updateRun(run.id, { stage: 'active' })
    }

    if (
      run.kind === 'execute' &&
      !isReadOnlyRole &&
      !this.inPlaceBaselineByRunId.has(run.id) &&
      prevState !== 'running'
    ) {
      let lease =
        (run.leaseId ? kernel.getLease(run.leaseId) : null) ??
        kernel.findActiveWriteLeaseForWork(work.id)
      if (
        !lease &&
        (updatedWork.status === 'ready' || updatedWork.status === 'active') &&
        updatedWork.traits.researchOnly !== true &&
        updatedWork.workspaceMountId
      ) {
        const mount = kernel.repo.getMount(updatedWork.workspaceMountId)
        if (mount && mount.driver === 'git' && isInitializedGitCheckout(mount.rootPath)) {
          const acquired = await this.options.leaseCoordinator
            .acquireLeaseForRun({
              kernel,
              workId: updatedWork.id,
              mount,
              runId: run.id,
              access: 'read_write',
              isolation: 'in_place',
              actor: 'system:reactor',
            })
            .catch(() => null)
          if (acquired) {
            lease = acquired.lease
          }
        }
      }
      const existingInitial = readInPlaceLeaseInitialBaseline(lease)
      if (existingInitial) {
        this.recordInPlaceBaseline(run.id, existingInitial)
      } else {
        const checkoutPath = lease?.checkoutPath ?? this.resolveCheckoutPathForRun(kernel, updatedWork, run)
        if (checkoutPath && (!lease || lease.isolationKind === 'none')) {
          const baseline = await captureInPlaceGitBaseline(checkoutPath).catch(() => null)
          if (baseline) {
            this.recordInPlaceBaseline(run.id, baseline)
          }
        }
      }
    }

    const liveState: WorkLiveExecutionState = isAudit
      ? 'auditing'
      : updatedWork.status === 'shaping'
        ? 'discussing'
        : 'running'

    const live: WorkLiveExecutionDto = {
      state: liveState,
      runId: run.id,
      sessionId,
      roleId,
      stage: updatedWork.status,
      stopReason: null,
      summary: run.summary || null,
      updatedAt: this.clock.nowIso(),
    }
    this.setLiveExecution(updatedWork.id, live)

    if (prevState !== 'running' || updatedWork.status !== work.status) {
      this.options.eventBus.publish({
        kind: 'run_updated',
        workId: updatedWork.id,
        runId: run.id,
        sessionId,
        projectKey: updatedWork.projectKey,
        payload: { status: 'running', liveExecution: live },
      })
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: updatedWork.id,
        runId: run.id,
        sessionId,
        projectKey: updatedWork.projectKey,
        work: updatedWork,
        payload: { reason: 'session_running', liveExecution: live },
      })
    }
  }

  private handleSessionWaitingHuman(
    work: Work,
    sessionId: string,
    roleId: string | null,
    activeRun: Run | null,
    sessionState: 'approval' | 'question',
  ): void {
    // Hard invariant: waiting on interactive approval/question NEVER mutates DAG `work.status` to `blocked`!
    const live: WorkLiveExecutionDto = {
      state: 'waiting_human',
      runId: activeRun?.id ?? null,
      sessionId,
      roleId,
      stage: work.status,
      stopReason: 'waiting_approval',
      summary:
        sessionState === 'approval' ? '等待人类授权工具操作' : '等待人类回答交互提问',
      updatedAt: this.clock.nowIso(),
    }
    this.liveExecutionByWorkId.set(work.id, live)

    this.options.eventBus.publish({
      kind: 'run_updated',
      workId: work.id,
      runId: activeRun?.id ?? null,
      sessionId,
      projectKey: work.projectKey,
      payload: {
        kind: 'pending_changed',
        sessionState,
        liveExecution: live,
      },
    })
    this.options.eventBus.publish({
      kind: 'decision_queue_updated',
      workId: work.id,
      runId: activeRun?.id ?? null,
      sessionId,
      projectKey: work.projectKey,
      payload: {
        kind: 'pending_changed',
        sessionState,
        liveExecution: live,
      },
    })
  }

  private async handleSessionError(
    kernel: WorkKernel,
    work: Work,
    sessionId: string,
    roleId: string | null,
    activeRun: Run | null,
    prevState: string | undefined,
  ): Promise<void> {
    // Never overwrite drain-parked runs or fabricate error runs while the host is draining (F4 / I5).
    if (
      this.drainPaused ||
      activeRun?.executorId.startsWith('delegation:') ||
      (activeRun?.status === 'parked' && activeRun.stopReason === 'host_draining_parked')
    ) {
      return
    }
    // Avoid double-counting if we already processed this exact error state and the run is already failed.
    if (prevState === 'error' && (!activeRun || activeRun.status === 'failed')) {
      return
    }

    const prevErrCursor = this.sessionEventCursorBySessionId.get(sessionId)
    const recentEvents = await this.fetchRecentSessionEvents(sessionId, {
      sinceSeq: prevErrCursor?.lastSeq ?? undefined,
    })
    const turnErrorEvents = sliceNewSessionEvents(recentEvents, prevErrCursor)
    const effectiveEvents = turnErrorEvents.length > 0 ? turnErrorEvents : recentEvents
    if (
      (!activeRun || activeRun.kind === 'execute') &&
      !this.isReadOnlyRoleId(roleId) &&
      work.traits.researchOnly !== true &&
      effectiveEvents.length > 0
    ) {
      const errCheckoutPath = activeRun
        ? this.resolveCheckoutPathForRun(kernel, work, activeRun)
        : (kernel.findActiveWriteLeaseForWork(work.id)?.checkoutPath ??
            (work.workspaceMountId ? (kernel.repo.getMount(work.workspaceMountId)?.rootPath ?? null) : null))
      await this.persistTurnInPlaceAttribution(
        kernel,
        work,
        sessionId,
        activeRun,
        effectiveEvents,
        errCheckoutPath,
      ).catch(() => {})
    }
    this.sessionEventCursorBySessionId.set(
      sessionId,
      buildSessionEventCursor(recentEvents, prevErrCursor),
    )
    pruneMapCapacity(this.sessionEventCursorBySessionId)
    const combinedText = effectiveEvents.map(extractTextFromSessionEvent).join('\n')
    const stopReason: WorkStopReason = QUOTA_ERROR_RE.test(combinedText)
      ? 'quota_exceeded'
      : 'error'
    const errSummary =
      combinedText.trim().slice(0, 300) ||
      (stopReason === 'quota_exceeded' ? 'Model quota exceeded' : 'Session execution error')

    const freshRunAfterAwait = activeRun ? kernel.getRun(activeRun.id) : null
    if (
      this.drainPaused ||
      (freshRunAfterAwait?.status === 'parked' &&
        freshRunAfterAwait.stopReason === 'host_draining_parked')
    ) {
      return
    }
    let failedRun = freshRunAfterAwait ?? activeRun
    if (failedRun && failedRun.status !== 'failed') {
      failedRun = kernel.updateRun(failedRun.id, {
        status: 'failed',
        stopReason,
        stage: work.status,
        summary: errSummary,
      })
    } else if (!failedRun) {
      const isAuditRole = this.resolveRoleArchetype(roleId) === 'reviewer'
      failedRun = kernel.startRun({
        workId: work.id,
        kind: isAuditRole ? 'audit' : 'execute',
        executorId: isAuditRole ? `audit:reviewer:${sessionId}` : `session:${sessionId}`,
        status: 'failed',
        stopReason,
        stage: work.status,
        summary: errSummary,
      })
    }
    this.pruneSettledRunTracking(failedRun.id)

    // If this was an audit run failing, release its read-only lease and leave work in review for human.
    if (failedRun.kind === 'audit') {
      const auditMeta = this.auditMetaByRunId.get(failedRun.id)
      this.auditMetaByRunId.delete(failedRun.id)
      const leaseToRelease = auditMeta?.leaseId ?? failedRun.leaseId
      if (leaseToRelease) {
        try {
          kernel.releaseLease(leaseToRelease as never, {
            actor: 'system:reviewer',
            metadata: { reason: 'audit_run_failed' },
          })
        } catch {
          // Best-effort lease release.
        }
      }
      this.pruneSessionTracking(sessionId)
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: failedRun.id,
        sessionId,
        roleId: 'reviewer',
        stage: work.status,
        stopReason,
        summary: `自动审查失败：${errSummary}`,
        updatedAt: this.clock.nowIso(),
      }
      this.liveExecutionByWorkId.set(work.id, live)
      this.options.eventBus.publish({
        kind: 'run_updated',
        workId: work.id,
        runId: failedRun.id,
        sessionId,
        projectKey: work.projectKey,
        payload: { status: 'failed', stopReason, liveExecution: live },
      })
      return
    }

    const prevCount =
      typeof work.traits.consecutiveErrorCount === 'number' &&
      Number.isFinite(work.traits.consecutiveErrorCount)
        ? work.traits.consecutiveErrorCount
        : 0
    const nextCount = prevCount + 1

    let updatedWork = kernel.updateWork(work.id, {
      mergeTraits: {
        consecutiveErrorCount: nextCount,
        lastErrorStopReason: stopReason,
      },
      actor: 'system:reactor',
    })

    if (nextCount >= this.maxConsecutiveErrors) {
      kernel.store.transaction(() => {
        const andonEv = kernel.appendEvent({
          workId: updatedWork.id,
          runId: failedRun!.id,
          actor: 'system:reactor',
          type: 'andon.raised',
          payload: {
            summary: `连续 ${nextCount} 次执行失败（${stopReason}），已自动挂起等待人工介入`,
            severity: 'high',
            consecutiveErrorCount: nextCount,
            stopReason,
          },
        })
        kernel.repo.enqueueOutbox({
          eventSeq: andonEv.seq,
          target: 'attention:L3',
          payload: {
            kind: 'andon',
            workId: updatedWork.id,
            runId: failedRun!.id,
            summary: `连续 ${nextCount} 次执行失败`,
          },
        })
        if (updatedWork.status === 'active') {
          updatedWork = kernel.transitionWork(updatedWork.id, 'blocked', {
            reason: `consecutive_run_failures:${nextCount}`,
            actor: 'system:reactor',
          }).work
        }
      })
    }

    const live: WorkLiveExecutionDto = {
      state: 'failed',
      runId: failedRun.id,
      sessionId,
      roleId,
      stage: updatedWork.status,
      stopReason,
      summary: errSummary,
      updatedAt: this.clock.nowIso(),
    }
    this.setLiveExecution(updatedWork.id, live)

    this.options.eventBus.publish({
      kind: 'run_updated',
      workId: updatedWork.id,
      runId: failedRun.id,
      sessionId,
      projectKey: updatedWork.projectKey,
      payload: {
        status: 'failed',
        stopReason,
        consecutiveErrorCount: nextCount,
        liveExecution: live,
      },
    })
    this.options.eventBus.publish({
      kind: 'work_upserted',
      workId: updatedWork.id,
      runId: failedRun.id,
      sessionId,
      projectKey: updatedWork.projectKey,
      work: updatedWork,
      payload: {
        reason: nextCount >= this.maxConsecutiveErrors ? 'andon_consecutive_errors' : 'run_failed',
        stopReason,
        liveExecution: live,
      },
    })
    if (nextCount >= this.maxConsecutiveErrors) {
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: updatedWork.id,
        runId: failedRun.id,
        sessionId,
        projectKey: updatedWork.projectKey,
        payload: { reason: 'andon_consecutive_errors', consecutiveErrorCount: nextCount },
      })
    }

    const wasRecoveryRun =
      this.recoveryRunIds.delete(failedRun.id) ||
      failedRun.summary.startsWith('host_restart_recovery:')
    if (wasRecoveryRun) {
      await Promise.resolve(
        this.options.hostRuntime?.resumeSessionQueueAfterRecovery?.(sessionId, false),
      ).catch(() => {})
    }
  }

  private async handleSessionIdle(
    kernel: WorkKernel,
    work: Work,
    sessionId: string,
    roleId: string | null,
    activeRun: Run | null,
    prevState: string | undefined,
  ): Promise<void> {
    // Ignore delegated subagent runs (F19) and idle notifications caused by planned drain parking.
    if (
      activeRun?.executorId.startsWith('delegation:') ||
      (activeRun?.status === 'parked' && activeRun.stopReason === 'host_draining_parked')
    ) {
      return
    }
    // Only settle when there is an active `running` run or we transitioned from `running` -> `idle`.
    if (!activeRun || activeRun.status !== 'running') {
      if (prevState !== 'running') return
      return
    }

    const isRecoveryRun =
      this.recoveryRunIds.has(activeRun.id) ||
      activeRun.summary.startsWith('host_restart_recovery:')

    try {
      await this.handleSessionIdleCore(kernel, work, sessionId, roleId, activeRun)
    } finally {
      const settledRun = kernel.getRun(activeRun.id)
      const latestWork = kernel.getWork(work.id)
      if (settledRun && settledRun.status !== 'running') {
        const succeededNormally =
          settledRun.status !== 'failed' &&
          settledRun.status !== 'cancelled' &&
          settledRun.stopReason !== 'error' &&
          settledRun.stopReason !== 'user_paused' &&
          settledRun.stopReason !== 'host_restart_interrupted' &&
          settledRun.stopReason !== 'host_draining_parked'
        if (succeededNormally && latestWork) {
          this.resetHostRestartCrashCounterIfNeeded(kernel, latestWork, 'system:reactor')
        }
        if (isRecoveryRun) {
          this.recoveryRunIds.delete(activeRun.id)
          this.options.onRecoveryRunSettled?.(activeRun.id)
          if (!this.drainPaused) {
            await Promise.resolve(
              this.options.hostRuntime?.resumeSessionQueueAfterRecovery?.(
                sessionId,
                succeededNormally,
              ),
            ).catch(() => {})
          }
        }
      }
    }
  }

  private async handleSessionIdleCore(
    kernel: WorkKernel,
    work: Work,
    sessionId: string,
    roleId: string | null,
    activeRun: Run,
  ): Promise<void> {

    // Mirror any session file artifacts into Work ledger before evaluating outputs.
    await this.options.artifactBridge
      .syncSessionArtifactsToWork(kernel, sessionId, work.id, {
        runId: activeRun.id,
        stage: kernel.resolveWorkMainlineStage(work),
        originRoleId: roleId,
      })
      .catch(() => {})

    // Case A: Independent read-only machine audit completed.
    if (activeRun.kind === 'audit') {
      await this.handleAuditRunCompleted(kernel, work, sessionId, activeRun)
      return
    }

    // Case B: Primary execute / shaping / ask turn completed -> classify exact stopReason.
    const rawWorkEvents = kernel.listEvents({ workId: work.id, order: 'desc', limit: 30 })
    const prevRunHandledSeq = this.lastHandledWorkEventSeqByRunId.get(activeRun.id) ?? 0
    const prevWorkHandledSeq = this.lastHandledWorkEventSeqByWorkId.get(work.id) ?? 0
    const minSeqWatermark = Math.max(prevRunHandledSeq, prevWorkHandledSeq)
    const recentWorkEvents = rawWorkEvents.filter((ev) => {
      if (ev.seq <= minSeqWatermark) return false
      if (ev.runId !== null) return ev.runId === activeRun.id
      return ev.ts >= activeRun.startedAt
    })
    const maxObservedWorkSeq = rawWorkEvents.reduce((max, ev) => Math.max(max, ev.seq), minSeqWatermark)
    const prevSessionCursor = this.sessionEventCursorBySessionId.get(sessionId)
    const advanceTurnWatermarks = (allSessionEvents: readonly unknown[]): void => {
      this.lastHandledWorkEventSeqByRunId.set(activeRun.id, maxObservedWorkSeq)
      this.lastHandledWorkEventSeqByWorkId.set(work.id, maxObservedWorkSeq)
      this.sessionEventCursorBySessionId.set(
        sessionId,
        buildSessionEventCursor(allSessionEvents, prevSessionCursor),
      )
      pruneMapCapacity(this.lastHandledWorkEventSeqByRunId)
      pruneMapCapacity(this.lastHandledWorkEventSeqByWorkId)
      pruneMapCapacity(this.sessionEventCursorBySessionId)
    }

    const allSessionEvents = await this.fetchRecentSessionEvents(sessionId, {
      sinceSeq: prevSessionCursor?.lastSeq ?? undefined,
    })
    const sessionEvents = sliceNewSessionEvents(allSessionEvents, prevSessionCursor)

    // Persist touchedPaths & ranShellExec onto the active `in_place` write lease BEFORE any
    // branch advances `sessionEventCursorBySessionId` (covers observe intermediate turns,
    // needs_input, pause, blocker, implicit question, missing_outputs_nudge, and non-deliverable
    // turns). `runEndDirtyFingerprints` remains strictly locked only when entering `review`.
    let preExtractedTurnAttribution: {
      readonly combinedTurnEvents: readonly unknown[]
      readonly touchedSummary: {
        readonly touchedPaths: ReadonlySet<string>
        readonly ranShellExec: boolean
      }
    } | null = null
    if (
      activeRun.kind === 'execute' &&
      !this.isReadOnlyRoleId(roleId) &&
      work.traits.researchOnly !== true
    ) {
      const turnCheckoutPath = this.resolveCheckoutPathForRun(kernel, work, activeRun)
      preExtractedTurnAttribution = await this.persistTurnInPlaceAttribution(
        kernel,
        work,
        sessionId,
        activeRun,
        sessionEvents,
        turnCheckoutPath,
      ).catch(() => null)
    }

    // Persist observed host toolProofs across multi-turn active execute runs BEFORE any early-return
    // branch (observe idle, needs_input, QUESTION_CUE_RE, missing_outputs_nudge, blocker) advances
    // `sessionEventCursorBySessionId`, using independent per-session proof cursors (for both parent
    // and delegated child sessions) so neither child turns nor non-advancing `otherActiveChildRuns`
    // returns ever duplicate or invert parent/child proof chronology.
    let preAccumulatedActiveToolProofs: readonly ObservedToolProofEntry[] | null = null
    if (work.status === 'active' && activeRun.kind === 'execute') {
      preAccumulatedActiveToolProofs = await this.recordObservedTurnToolProofs(
        kernel,
        work,
        activeRun,
        sessionId,
        allSessionEvents,
        sessionEvents,
      )
    }

    if (this.isRunParkedForDrain(kernel, activeRun.id)) {
      return
    }
    const blockerSignal = recentWorkEvents.find(
      (ev) =>
        ev.type === 'andon.raised' ||
        (ev.type === 'signal.report_blocker' && ev.payload.nonBlocking !== true),
    )
    const needsInputSignal = recentWorkEvents.find((ev) => ev.type === 'signal.needs_input')
    const stageReadySignal = recentWorkEvents.find((ev) => ev.type === 'signal.stage_ready')

    const assistantMessages = sessionEvents
      .filter(isAssistantMessageEvent)
      .map(extractTextFromSessionEvent)
      .filter((t) => t.length > 0)
    const lastAssistantText = assistantMessages[assistantMessages.length - 1] ?? ''
    const wasCancelled = sessionEvents.some(isCancelledSessionEvent)

    // 1. Explicit blocker / andon
    if (blockerSignal) {
      advanceTurnWatermarks(allSessionEvents)
      const reason =
        (typeof blockerSignal.payload.summary === 'string' && blockerSignal.payload.summary) ||
        'Blocked by external dependency'
      kernel.updateRun(activeRun.id, {
        status: 'paused',
        stopReason: 'blocked_external',
        stage: work.status,
        summary: reason,
      })
      let updatedWork = work
      if (work.status === 'active') {
        updatedWork = kernel.transitionWork(work.id, 'blocked', {
          reason,
          actor: 'system:reactor',
        }).work
      }
      const live: WorkLiveExecutionDto = {
        state: 'stalled',
        runId: activeRun.id,
        sessionId,
        roleId,
        stage: updatedWork.status,
        stopReason: 'blocked_external',
        summary: reason,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWork.id, live)
      this.publishRunAndWork(updatedWork, activeRun.id, sessionId, 'paused', 'blocked_external', live, true)
      return
    }

    // 1b. Shaping Beat 1 conversational Mermaid self-heal (bounded <= 1) MUST run BEFORE
    // `needs_input` / `QUESTION_CUE_RE` early returns because Beat 1 planner replies normally
    // emit `needs_input` and ask human confirmation questions alongside their draft diagram.
    let activeWork = work
    if (activeWork.status === 'shaping' && !wasCancelled) {
      const hasNewHumanInput = hasHumanUserMessageInEvents(sessionEvents)
      if (
        hasNewHumanInput &&
        ((Number(activeWork.traits.shapingPreGateNudgeCount) || 0) > 0 ||
          (Number(activeWork.traits.shapingMermaidFixCount) || 0) > 0)
      ) {
        activeWork = kernel.updateWork(activeWork.id, {
          mergeTraits: {
            shapingPreGateNudgeCount: 0,
            shapingMermaidFixCount: 0,
          },
          actor: 'system:reactor',
        })
      }

      if (
        !this.drainPaused &&
        !stageReadySignal &&
        lastAssistantText.trim().length > 0 &&
        extractMarkdownMermaidBlocks(lastAssistantText).length > 0 &&
        (Number(activeWork.traits.shapingMermaidFixCount) || 0) < 1 &&
        typeof this.options.hostRuntime?.sendSystemExecutionTurn === 'function'
      ) {
        const mermaidViolations = await validateMarkdownMermaidBlocks(lastAssistantText, {
          field: 'assistant_reply',
        }).catch(() => [])
        if (this.isRunParkedForDrain(kernel, activeRun.id)) {
          return
        }
        if (!this.drainPaused && mermaidViolations.length > 0) {
          advanceTurnWatermarks(allSessionEvents)
          this.pruneSettledRunTracking(activeRun.id)
          const violationMessages = mermaidViolations.map(
            (v) => `${v.message}${v.hint ? ` (${v.hint})` : ''}`,
          )
          const fixedCount = (Number(activeWork.traits.shapingMermaidFixCount) || 0) + 1
          const nudgedWork = kernel.updateWork(activeWork.id, {
            mergeTraits: { shapingMermaidFixCount: fixedCount },
            actor: 'system:reactor',
          })
          activeWork = nudgedWork
          kernel.appendEvent({
            workId: nudgedWork.id,
            runId: activeRun.id,
            actor: 'system:reactor',
            type: 'run.shaping_mermaid_fix_nudged',
            payload: {
              fixCount: fixedCount,
              violations: violationMessages,
            },
          })
          try {
            await this.options.hostRuntime.sendSystemExecutionTurn(sessionId, {
              kind: 'shaping_contract_nudge',
              workId: nudgedWork.id,
              shapingViolations: violationMessages,
              shapingNudgeMode: 'mermaid_repair',
            })
            return
          } catch {
            // Fall through cleanly to needs_input / discussing if self-heal turn fails to send.
          }
        }
      }
    }

    // 2. Explicit needs_input signal
    if (needsInputSignal) {
      advanceTurnWatermarks(allSessionEvents)
      const question =
        (typeof needsInputSignal.payload.summary === 'string' && needsInputSignal.payload.summary) ||
        '需要你补充信息'
      let updatedWork = activeWork
      if (activeWork.status === 'plan_review') {
        await this.cancelRunningAuditRunsForWork(kernel, activeWork.id, 'consensus_realignment_needed')
        updatedWork = kernel.store.transaction(() => {
          kernel.updateWork(activeWork.id, {
            mergeTraits: { discussing: true, specAutoReworkCount: 0 },
            actor: 'system:reactor',
          })
          return kernel.transitionWork(activeWork.id, 'shaping', {
            reason: 'consensus_realignment_needed',
            actor: 'system:reactor',
          }).work
        })
      }
      kernel.updateRun(activeRun.id, {
        status: 'paused',
        stopReason: 'needs_input',
        stage: updatedWork.status,
        summary: question,
      })
      const live: WorkLiveExecutionDto = {
        state: 'needs_input',
        runId: activeRun.id,
        sessionId,
        roleId,
        stage: updatedWork.status,
        stopReason: 'needs_input',
        summary: question,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWork.id, live)
      this.publishRunAndWork(updatedWork, activeRun.id, sessionId, 'paused', 'needs_input', live, true)
      return
    }

    // 3. User paused / cancelled
    if (wasCancelled) {
      advanceTurnWatermarks(allSessionEvents)
      kernel.updateRun(activeRun.id, {
        status: 'paused',
        stopReason: 'user_paused',
        stage: work.status,
        summary: 'Paused by user',
      })
      const live: WorkLiveExecutionDto = {
        state: 'paused',
        runId: activeRun.id,
        sessionId,
        roleId,
        stage: work.status,
        stopReason: 'user_paused',
        summary: '用户已暂停',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.publishRunAndWork(work, activeRun.id, sessionId, 'paused', 'user_paused', live, false)
      return
    }

    // 4. Implicit question in last assistant turn (NEVER misclassify as `review`!)
    if (!stageReadySignal && lastAssistantText.length > 0 && QUESTION_CUE_RE.test(lastAssistantText)) {
      advanceTurnWatermarks(allSessionEvents)
      const summaryText = lastAssistantText.slice(0, 240)
      let updatedWork = activeWork
      if (activeWork.status === 'plan_review') {
        await this.cancelRunningAuditRunsForWork(kernel, activeWork.id, 'consensus_realignment_needed')
        updatedWork = kernel.store.transaction(() => {
          kernel.updateWork(activeWork.id, {
            mergeTraits: { discussing: true, specAutoReworkCount: 0 },
            actor: 'system:reactor',
          })
          return kernel.transitionWork(activeWork.id, 'shaping', {
            reason: 'consensus_realignment_needed',
            actor: 'system:reactor',
          }).work
        })
      }
      kernel.updateRun(activeRun.id, {
        status: 'paused',
        stopReason: 'needs_input',
        stage: updatedWork.status,
        summary: summaryText,
      })
      const live: WorkLiveExecutionDto = {
        state: 'needs_input',
        runId: activeRun.id,
        sessionId,
        roleId,
        stage: updatedWork.status,
        stopReason: 'needs_input',
        summary: summaryText,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWork.id, live)
      this.publishRunAndWork(updatedWork, activeRun.id, sessionId, 'paused', 'needs_input', live, true)
      return
    }

    // 5. Shaping stage handling (T=1 deterministic shaping pre-gate + D1 plan_review gate)
    if (activeWork.status === 'shaping') {
      const shapingWork = activeWork
      const isPlannerOrigin =
        this.resolveRoleArchetype(roleId) === 'planner' ||
        stageReadySignal?.payload.originRoleId === 'planner'
      const signalTarget =
        typeof stageReadySignal?.payload.targetStage === 'string'
          ? stageReadySignal.payload.targetStage.trim().toLowerCase()
          : ''
      const canAdvanceFromShaping =
        Boolean(stageReadySignal) &&
        (shapingWork.traits.discussing !== true || (isPlannerOrigin && signalTarget === 'plan_review'))

      if (canAdvanceFromShaping) {
        const freshArtifacts = kernel.listArtifacts({
          workId: shapingWork.id,
          freshness: 'fresh',
          limit: 200,
        })
        const preGate = runDeterministicShapingPreGate(shapingWork, freshArtifacts)
        if (!preGate.ok) {
          advanceTurnWatermarks(allSessionEvents)
          this.pruneSettledRunTracking(activeRun.id)
          const prevNudgeCount = Number(shapingWork.traits.shapingPreGateNudgeCount) || 0
          if (
            !this.drainPaused &&
            prevNudgeCount < 1 &&
            shapingWork.autonomy !== 'off' &&
            typeof this.options.hostRuntime?.sendSystemExecutionTurn === 'function'
          ) {
            const nudgedWork = kernel.updateWork(shapingWork.id, {
              mergeTraits: { shapingPreGateNudgeCount: prevNudgeCount + 1 },
              actor: 'system:reactor',
            })
            kernel.appendEvent({
              workId: nudgedWork.id,
              runId: activeRun.id,
              actor: 'system:reactor',
              type: 'run.shaping_pregate_nudged',
              payload: {
                nudgeCount: prevNudgeCount + 1,
                violations: preGate.violations,
              },
            })
            try {
              await this.options.hostRuntime.sendSystemExecutionTurn(sessionId, {
                kind: 'shaping_contract_nudge',
                workId: nudgedWork.id,
                shapingViolations: preGate.violations,
              })
              return
            } catch (nudgeErr) {
              const errMsg = nudgeErr instanceof Error ? nudgeErr.message : String(nudgeErr)
              const failSummary = `立项预检补齐提示发送失败：${errMsg.slice(0, 180)}`
              kernel.updateRun(activeRun.id, {
                status: 'paused',
                stopReason: 'needs_input',
                stage: 'shaping',
                summary: failSummary,
              })
              const live: WorkLiveExecutionDto = {
                state: 'needs_input',
                runId: activeRun.id,
                sessionId,
                roleId,
                stage: 'shaping',
                stopReason: 'needs_input',
                summary: failSummary,
                updatedAt: this.clock.nowIso(),
              }
              this.setLiveExecution(nudgedWork.id, live)
              this.publishRunAndWork(
                nudgedWork,
                activeRun.id,
                sessionId,
                'paused',
                'needs_input',
                live,
                true,
              )
              return
            }
          }

          const gateSummary = `立项门禁未通过，请人工确认：${preGate.violations.slice(0, 2).join('；')}`.slice(
            0,
            240,
          )
          kernel.updateRun(activeRun.id, {
            status: 'paused',
            stopReason: 'needs_input',
            stage: 'shaping',
            summary: gateSummary,
          })
          const live: WorkLiveExecutionDto = {
            state: 'needs_input',
            runId: activeRun.id,
            sessionId,
            roleId,
            stage: 'shaping',
            stopReason: 'needs_input',
            summary: gateSummary,
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(shapingWork.id, live)
          this.publishRunAndWork(
            shapingWork,
            activeRun.id,
            sessionId,
            'paused',
            'needs_input',
            live,
            true,
          )
          return
        }

        advanceTurnWatermarks(allSessionEvents)
        this.pruneSettledRunTracking(activeRun.id)
        const stageSummary =
          (typeof stageReadySignal?.payload.summary === 'string' &&
            stageReadySignal.payload.summary) ||
          '规格已提交，进入方案评审'
        kernel.updateRun(activeRun.id, {
          status: 'completed',
          stopReason: 'ready_for_review',
          stage: 'plan_review',
          summary: stageSummary,
        })
        const updatedWork = kernel.store.transaction(() => {
          kernel.updateWork(shapingWork.id, {
            mergeTraits: {
              discussing: false,
              specAutoReworkCount: 0,
              shapingPreGateNudgeCount: 0,
              shapingMermaidFixCount: 0,
            },
            actor: 'system:reactor',
          })
          return kernel.transitionWork(shapingWork.id, 'plan_review', {
            reason: 'spec_stage_ready',
            actor: 'system:reactor',
          }).work
        })
        const live: WorkLiveExecutionDto = {
          state: 'awaiting_human',
          runId: activeRun.id,
          sessionId,
          roleId,
          stage: 'plan_review',
          stopReason: 'ready_for_review',
          summary: '规格已提交，准备启动独立方案评审',
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(updatedWork.id, live)
        this.publishRunAndWork(
          updatedWork,
          activeRun.id,
          sessionId,
          'completed',
          'ready_for_review',
          live,
          false,
        )
        await this.evaluateWorkInPlanReview(kernel, updatedWork.id, activeRun.id)
        return
      }

      advanceTurnWatermarks(allSessionEvents)
      this.pruneSettledRunTracking(activeRun.id)
      kernel.updateRun(activeRun.id, {
        status: 'completed',
        stopReason: 'completed',
        stage: 'shaping',
        summary: lastAssistantText.slice(0, 240) || 'Shaping turn completed',
      })
      const live: WorkLiveExecutionDto = {
        state: 'discussing',
        runId: activeRun.id,
        sessionId,
        roleId,
        stage: 'shaping',
        stopReason: 'completed',
        summary: lastAssistantText.slice(0, 200) || null,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(shapingWork.id, live)
      this.publishRunAndWork(shapingWork, activeRun.id, sessionId, 'completed', 'completed', live, false)
      return
    }

    // 5b. Plan-review stage handling (planner technical spec polish turn completed -> T=1 pre-gate + re-audit in place)
    if (activeWork.status === 'plan_review') {
      const freshArtifacts = kernel.listArtifacts({
        workId: activeWork.id,
        freshness: 'fresh',
        limit: 200,
      })
      const preGate = runDeterministicShapingPreGate(activeWork, freshArtifacts)
      if (!preGate.ok) {
        advanceTurnWatermarks(allSessionEvents)
        this.pruneSettledRunTracking(activeRun.id)
        const prevNudgeCount = Number(activeWork.traits.shapingPreGateNudgeCount) || 0
        if (
          !this.drainPaused &&
          prevNudgeCount < 1 &&
          activeWork.autonomy !== 'off' &&
          typeof this.options.hostRuntime?.sendSystemExecutionTurn === 'function'
        ) {
          const nudgedWork = kernel.updateWork(activeWork.id, {
            mergeTraits: { shapingPreGateNudgeCount: prevNudgeCount + 1 },
            actor: 'system:reactor',
          })
          kernel.appendEvent({
            workId: nudgedWork.id,
            runId: activeRun.id,
            actor: 'system:reactor',
            type: 'run.shaping_pregate_nudged',
            payload: {
              stage: 'plan_review',
              nudgeCount: prevNudgeCount + 1,
              violations: preGate.violations,
            },
          })
          try {
            await this.options.hostRuntime.sendSystemExecutionTurn(sessionId, {
              kind: 'shaping_contract_nudge',
              workId: nudgedWork.id,
              shapingViolations: preGate.violations,
            })
            return
          } catch (nudgeErr) {
            const errMsg = nudgeErr instanceof Error ? nudgeErr.message : String(nudgeErr)
            const failSummary = `方案修补预检提示发送失败：${errMsg.slice(0, 180)}`
            kernel.updateRun(activeRun.id, {
              status: 'paused',
              stopReason: 'needs_input',
              stage: 'plan_review',
              summary: failSummary,
            })
            const live: WorkLiveExecutionDto = {
              state: 'needs_input',
              runId: activeRun.id,
              sessionId,
              roleId,
              stage: 'plan_review',
              stopReason: 'needs_input',
              summary: failSummary,
              updatedAt: this.clock.nowIso(),
            }
            this.setLiveExecution(nudgedWork.id, live)
            this.publishRunAndWork(
              nudgedWork,
              activeRun.id,
              sessionId,
              'paused',
              'needs_input',
              live,
              true,
            )
            return
          }
        }

        const gateSummary = `方案修补未通过规格契约预检，已阻断复审：${preGate.violations.slice(0, 2).join('；')}`.slice(
          0,
          240,
        )
        kernel.updateRun(activeRun.id, {
          status: 'paused',
          stopReason: 'needs_input',
          stage: 'plan_review',
          summary: gateSummary,
        })
        const live: WorkLiveExecutionDto = {
          state: 'needs_input',
          runId: activeRun.id,
          sessionId,
          roleId,
          stage: 'plan_review',
          stopReason: 'needs_input',
          summary: gateSummary,
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(activeWork.id, live)
        this.publishRunAndWork(
          activeWork,
          activeRun.id,
          sessionId,
          'paused',
          'needs_input',
          live,
          true,
        )
        return
      }

      advanceTurnWatermarks(allSessionEvents)
      this.pruneSettledRunTracking(activeRun.id)
      const stageSummary =
        (typeof stageReadySignal?.payload.summary === 'string' && stageReadySignal.payload.summary) ||
        lastAssistantText.slice(0, 240) ||
        '规格修补完成，等待复审'
      let settledWork = activeWork
      if ((Number(activeWork.traits.shapingPreGateNudgeCount) || 0) > 0) {
        settledWork = kernel.updateWork(activeWork.id, {
          mergeTraits: { shapingPreGateNudgeCount: 0 },
          actor: 'system:reactor',
        })
      }
      kernel.updateRun(activeRun.id, {
        status: 'completed',
        stopReason: 'ready_for_review',
        stage: 'plan_review',
        summary: stageSummary,
      })
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: activeRun.id,
        sessionId,
        roleId,
        stage: 'plan_review',
        stopReason: 'ready_for_review',
        summary: '规格已修补，准备重新评审',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(settledWork.id, live)
      this.publishRunAndWork(settledWork, activeRun.id, sessionId, 'completed', 'ready_for_review', live, false)
      await this.evaluateWorkInPlanReview(kernel, settledWork.id, activeRun.id)
      return
    }

    // 6. Active stage handling (strict child-run guard, role/autonomy gating, attributed diff harvest)
    if (work.status === 'active') {
      const stageReadyTarget =
        typeof stageReadySignal?.payload.targetStage === 'string'
          ? stageReadySignal.payload.targetStage.trim().toLowerCase()
          : null
      const hasStageReadyForReview =
        Boolean(stageReadySignal) && (!stageReadyTarget || stageReadyTarget === 'review')
      const isReadOnlyRole = this.isReadOnlyRoleId(roleId)
      const isExplorerRole =
        this.resolveRoleArchetype(roleId) === 'explorer' ||
        (!roleId && activeRun.kind === 'ask')

      // Never auto-promote `active -> review` while ANY delegated/sibling child Run on
      // this Work is still `running` or `queued`!
      const otherActiveChildRuns = kernel
        .listRuns({ workId: work.id, statuses: ['running', 'queued'], limit: 20 })
        .filter((r) => r.id !== activeRun.id && r.kind !== 'audit')
      if (otherActiveChildRuns.length > 0) {
        return
      }

      // 6a. Read-only roles on `active` work: NEVER auto-promote or harvest Git diff unless
      // an `explorer` research owner explicitly signals `stage_ready(targetStage='review')`.
      if (isReadOnlyRole || activeRun.kind === 'ask') {
        if (isExplorerRole && hasStageReadyForReview) {
          const checkoutPath = this.resolveCheckoutPathForRun(kernel, work, activeRun)
          const missingOutputs = this.findMissingExpectedOutputs(kernel, work, checkoutPath)
          if (missingOutputs.length > 0) {
            const nudgesUsed = this.nudgeCountByRunId.get(activeRun.id) ?? 0
            if (
              !this.drainPaused &&
              nudgesUsed < this.maxAutoNudges &&
              work.autonomy !== 'off' &&
              this.options.hostRuntime
            ) {
              advanceTurnWatermarks(allSessionEvents)
              this.nudgeCountByRunId.set(activeRun.id, nudgesUsed + 1)
              pruneMapCapacity(this.nudgeCountByRunId)
              const missingLabels = missingOutputs.map((o) =>
                o.path ? `${o.title} (${o.path})` : o.title,
              )
              kernel.appendEvent({
                workId: work.id,
                runId: activeRun.id,
                actor: 'system:reactor',
                type: 'run.auto_nudged',
                payload: {
                  nudgeCount: nudgesUsed + 1,
                  missingOutputs: missingOutputs.map((o) => o.title),
                },
              })
              try {
                if (typeof this.options.hostRuntime.sendSystemExecutionTurn === 'function') {
                  await this.options.hostRuntime.sendSystemExecutionTurn(sessionId, {
                    kind: 'missing_outputs_nudge',
                    workId: work.id,
                    missingOutputs: missingLabels,
                  })
                } else {
                  await this.options.hostRuntime.sendPrompt({
                    sessionId,
                    text: `以下预期产出尚未完成，请补齐后再提交验收：\n${missingLabels.map((m) => `- ${m}`).join('\n')}`,
                    mode: 'send',
                  })
                }
                return
              } catch (nudgeErr) {
                const errMsg = nudgeErr instanceof Error ? nudgeErr.message : String(nudgeErr)
                const summary = `自动补齐提示发送失败：${errMsg.slice(0, 200)}`
                kernel.updateRun(activeRun.id, {
                  status: 'failed',
                  stopReason: 'error',
                  stage: 'active',
                  summary,
                })
                this.pruneSettledRunTracking(activeRun.id)
                const live: WorkLiveExecutionDto = {
                  state: 'failed',
                  runId: activeRun.id,
                  sessionId,
                  roleId,
                  stage: 'active',
                  stopReason: 'error',
                  summary,
                  updatedAt: this.clock.nowIso(),
                }
                this.setLiveExecution(work.id, live)
                this.publishRunAndWork(work, activeRun.id, sessionId, 'failed', 'error', live, true)
                return
              }
            }
            advanceTurnWatermarks(allSessionEvents)
            const missingSummary = `缺少预期产出：${missingOutputs.map((o) => o.title).join('、')}`
            kernel.updateRun(activeRun.id, {
              status: 'paused',
              stopReason: 'stalled',
              stage: 'active',
              summary: missingSummary,
            })
            const live: WorkLiveExecutionDto = {
              state: 'stalled',
              runId: activeRun.id,
              sessionId,
              roleId,
              stage: 'active',
              stopReason: 'stalled',
              summary: missingSummary,
              updatedAt: this.clock.nowIso(),
            }
            this.setLiveExecution(work.id, live)
            this.publishRunAndWork(work, activeRun.id, sessionId, 'paused', 'stalled', live, true)
            return
          }

          // Research-only explorer explicitly signaled stage_ready(review) -> skip Git diff harvest,
          // retain report_artifact outputs, and promote active -> review!
          advanceTurnWatermarks(allSessionEvents)
          this.pruneSettledRunTracking(activeRun.id)
          const structuredProofs =
            preAccumulatedActiveToolProofs ?? extractStructuredProofs(sessionEvents, recentWorkEvents)
          if (structuredProofs.length > 0) {
            const explorerHarvest = await this.options.artifactBridge
              .harvestRunCompletionArtifacts({
                kernel,
                workId: work.id,
                runId: activeRun.id,
                checkoutPath: null,
                stage: 'active',
                originRoleId: roleId ?? 'explorer',
                toolProofs: structuredProofs,
                actor: 'system:reactor',
              })
              .catch(() => null)
            if (explorerHarvest?.proofArtifact) {
              this.clearObservedToolProofs(kernel, work.id, 'active')
            }
          }
          if (this.isRunParkedForDrain(kernel, activeRun.id)) {
            return
          }
          kernel.updateRun(activeRun.id, {
            status: 'completed',
            stopReason: 'ready_for_review',
            stage: 'review',
            summary:
              (typeof stageReadySignal?.payload.summary === 'string' &&
                stageReadySignal.payload.summary) ||
              lastAssistantText.slice(0, 240) ||
              'Research ready for review',
          })
          const updatedWork = kernel.transitionWork(work.id, 'review', {
            reason: 'signal_stage_ready',
            actor: 'system:reactor',
          }).work
          const live: WorkLiveExecutionDto = {
            state: 'awaiting_human',
            runId: activeRun.id,
            sessionId,
            roleId: roleId ?? 'explorer',
            stage: 'review',
            stopReason: 'ready_for_review',
            summary: '调研完成，进入验收阶段',
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(updatedWork.id, live)
          this.publishRunAndWork(
            updatedWork,
            activeRun.id,
            sessionId,
            'completed',
            'ready_for_review',
            live,
            true,
          )
          await this.evaluateWorkInReview(kernel, updatedWork.id, activeRun.id)
          return
        }

        // Read-only session without explicit explorer stage_ready(review): settle cleanly, keep `active`.
        advanceTurnWatermarks(allSessionEvents)
        this.pruneSettledRunTracking(activeRun.id)
        kernel.updateRun(activeRun.id, {
          status: 'completed',
          stopReason: 'completed',
          stage: 'active',
          summary: lastAssistantText.slice(0, 240) || 'Completed',
        })
        const live: WorkLiveExecutionDto = {
          state: 'idle',
          runId: activeRun.id,
          sessionId,
          roleId,
          stage: 'active',
          stopReason: 'completed',
          summary: lastAssistantText.slice(0, 200) || null,
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(work.id, live)
        this.publishRunAndWork(work, activeRun.id, sessionId, 'completed', 'completed', live, false)
        return
      }

      // 6b. Write-capable `execute` run on `active` work
      if (activeRun.kind === 'execute') {
        // In `observe` (default) or `off`, casual discussion / intermediate turns WITHOUT
        // explicit `work_signal(stage_ready, targetStage='review')` MUST stay `active`!
        if (work.autonomy !== 'auto' && !hasStageReadyForReview) {
          advanceTurnWatermarks(allSessionEvents)
          this.pruneSettledRunTracking(activeRun.id)
          kernel.updateRun(activeRun.id, {
            status: 'completed',
            stopReason: 'completed',
            stage: 'active',
            summary: lastAssistantText.slice(0, 240) || 'Turn completed (awaiting stage_ready)',
          })
          const live: WorkLiveExecutionDto = {
            state: 'idle',
            runId: activeRun.id,
            sessionId,
            roleId,
            stage: 'active',
            stopReason: 'completed',
            summary: lastAssistantText.slice(0, 200) || null,
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(work.id, live)
          this.publishRunAndWork(work, activeRun.id, sessionId, 'completed', 'completed', live, false)
          return
        }

        const checkoutPath = this.resolveCheckoutPathForRun(kernel, work, activeRun)
        const missingOutputs = this.findMissingExpectedOutputs(kernel, work, checkoutPath)
        if (missingOutputs.length > 0) {
          const nudgesUsed = this.nudgeCountByRunId.get(activeRun.id) ?? 0
          if (
            !this.drainPaused &&
            nudgesUsed < this.maxAutoNudges &&
            work.autonomy !== 'off' &&
            this.options.hostRuntime
          ) {
            advanceTurnWatermarks(allSessionEvents)
            this.nudgeCountByRunId.set(activeRun.id, nudgesUsed + 1)
            pruneMapCapacity(this.nudgeCountByRunId)
            const missingLabels = missingOutputs.map((o) =>
              o.path ? `${o.title} (${o.path})` : o.title,
            )
            kernel.appendEvent({
              workId: work.id,
              runId: activeRun.id,
              actor: 'system:reactor',
              type: 'run.auto_nudged',
              payload: {
                nudgeCount: nudgesUsed + 1,
                missingOutputs: missingOutputs.map((o) => o.title),
              },
            })
            try {
              if (typeof this.options.hostRuntime.sendSystemExecutionTurn === 'function') {
                await this.options.hostRuntime.sendSystemExecutionTurn(sessionId, {
                  kind: 'missing_outputs_nudge',
                  workId: work.id,
                  missingOutputs: missingLabels,
                })
              } else {
                await this.options.hostRuntime.sendPrompt({
                  sessionId,
                  text: `以下预期产出尚未完成，请补齐后再提交验收（若需人类输入请调用 work_signal(needs_input)）：\n${missingLabels.map((m) => `- ${m}`).join('\n')}`,
                  mode: 'send',
                })
              }
              return
            } catch (nudgeErr) {
              const errMsg = nudgeErr instanceof Error ? nudgeErr.message : String(nudgeErr)
              const summary = `自动补齐提示发送失败：${errMsg.slice(0, 200)}`
              kernel.updateRun(activeRun.id, {
                status: 'failed',
                stopReason: 'error',
                stage: 'active',
                summary,
              })
              this.pruneSettledRunTracking(activeRun.id)
              const live: WorkLiveExecutionDto = {
                state: 'failed',
                runId: activeRun.id,
                sessionId,
                roleId,
                stage: 'active',
                stopReason: 'error',
                summary,
                updatedAt: this.clock.nowIso(),
              }
              this.setLiveExecution(work.id, live)
              this.publishRunAndWork(work, activeRun.id, sessionId, 'failed', 'error', live, true)
              return
            }
          }

          advanceTurnWatermarks(allSessionEvents)
          const missingSummary = `缺少预期产出：${missingOutputs.map((o) => o.title).join('、')}`
          kernel.updateRun(activeRun.id, {
            status: 'paused',
            stopReason: 'stalled',
            stage: 'active',
            summary: missingSummary,
          })
          const live: WorkLiveExecutionDto = {
            state: 'stalled',
            runId: activeRun.id,
            sessionId,
            roleId,
            stage: 'active',
            stopReason: 'stalled',
            summary: missingSummary,
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(work.id, live)
          this.publishRunAndWork(work, activeRun.id, sessionId, 'paused', 'stalled', live, true)
          return
        }

        // Reuse turn attribution gathered before watermark advancement (or extract fresh if absent)
        const resolvedTurnAttribution =
          preExtractedTurnAttribution ??
          (await this.persistTurnInPlaceAttribution(
            kernel,
            work,
            sessionId,
            activeRun,
            sessionEvents,
            checkoutPath,
          ))
        const combinedTurnEvents = resolvedTurnAttribution.combinedTurnEvents
        const touchedSummary = resolvedTurnAttribution.touchedSummary
        const hasSatisfiedDeclaredOutputs =
          work.expectedOutputs.length > 0 && missingOutputs.length === 0
        const hasReportArtifactSignal = recentWorkEvents.some(
          (ev) => ev.type === 'signal.report_artifact',
        )
        const hasMutatingToolOrArtifact =
          touchedSummary.touchedPaths.size > 0 || hasReportArtifactSignal

        const activeLease =
          (activeRun.leaseId ? kernel.getLease(activeRun.leaseId) : null) ??
          kernel.findActiveWriteLeaseForWork(work.id)
        const isolationKind: 'none' | 'git_worktree' | undefined = activeLease
          ? activeLease.isolationKind === 'none'
            ? 'none'
            : 'git_worktree'
          : checkoutPath
            ? 'none'
            : undefined
        const mountForWork = work.workspaceMountId
          ? kernel.repo.getMount(work.workspaceMountId)
          : null
        const mountCaps = this.options.leaseCoordinator.detectCapabilities(
          mountForWork?.rootPath ?? checkoutPath,
          mountForWork?.driver,
        )

        // Capture current in-place working-tree snapshot (used for pre-review Tier 1 check
        // and locked as `runEndDirtyFingerprints` ONLY when this turn actually enters `review`).
        let effectiveLease = activeLease
        let turnEndInPlaceSnapshot: InPlaceGitBaselineSnapshot | null = null
        const isInPlaceGitReviewCandidate =
          isolationKind === 'none' &&
          checkoutPath !== null &&
          work.traits.researchOnly !== true &&
          mountCaps.supportsCheckpointCommit &&
          isInitializedGitCheckout(checkoutPath)
        if (isInPlaceGitReviewCandidate && checkoutPath) {
          turnEndInPlaceSnapshot = await captureInPlaceGitBaseline(checkoutPath).catch(() => null)
          if (activeLease && activeLease.isolationKind === 'none') {
            effectiveLease =
              updateInPlaceLeaseAttributionState(kernel, activeLease.id, {
                addTouchedPaths: touchedSummary.touchedPaths,
                ranShellExec: touchedSummary.ranShellExec,
              }) ?? activeLease
          }
        }

        const accumulatedTouchedPaths = new Set<string>([
          ...readInPlaceLeaseTouchedPaths(effectiveLease),
          ...touchedSummary.touchedPaths,
        ])
        const accumulatedRanShellExec =
          readInPlaceLeaseRanShellExec(effectiveLease) || touchedSummary.ranShellExec

        const storedBaseline =
          readInPlaceLeaseInitialBaseline(effectiveLease) ??
          this.inPlaceBaselineByRunId.get(activeRun.id) ??
          null
        const hasConcurrentInPlacePeer = Boolean(
          effectiveLease &&
            effectiveLease.isolationKind === 'none' &&
            kernel
              .listLeases({
                mountId: effectiveLease.mountId,
                status: 'active',
                access: 'read_write',
                limit: 100,
              })
              .some((l) => {
                if (l.workId === work.id || l.isolationKind !== 'none') return false
                const peerWork = kernel.getWork(l.workId)
                return Boolean(peerWork && !isTerminalWorkStatus(peerWork.status))
              }),
        )

        const structuredProofs =
          preAccumulatedActiveToolProofs ??
          (await this.recordObservedTurnToolProofs(
            kernel,
            work,
            activeRun,
            sessionId,
            allSessionEvents,
            sessionEvents,
          ))

        // Stage 1 checkpoint commit on isolated git_worktree ONLY (NEVER on in_place!)
        if (isolationKind === 'git_worktree' && checkoutPath) {
          if (mountCaps.supportsCheckpointCommit) {
            await commitScopedChanges(checkoutPath, {
              message: `wip(work): checkpoint before review (${work.id})`,
            }).catch(() => null)
          }
        }

        const metaBaseSha =
          typeof effectiveLease?.metadata.baseCommitSha === 'string' &&
          effectiveLease.metadata.baseCommitSha.trim()
            ? effectiveLease.metadata.baseCommitSha.trim()
            : null
        const metaTargetBranch =
          typeof effectiveLease?.metadata.targetBranch === 'string' &&
          effectiveLease.metadata.targetBranch.trim() &&
          effectiveLease.metadata.targetBranch.trim() !== 'HEAD'
            ? effectiveLease.metadata.targetBranch.trim()
            : null
        const leaseBaseRef =
          effectiveLease?.baseRef?.trim() && effectiveLease.baseRef.trim() !== 'HEAD'
            ? effectiveLease.baseRef.trim()
            : null
        const mainRepoFallback =
          mountForWork?.rootPath?.trim() ||
          (typeof effectiveLease?.metadata.repoRoot === 'string' &&
          effectiveLease.metadata.repoRoot.trim()
            ? effectiveLease.metadata.repoRoot.trim()
            : null)
        const harvestBaseRef =
          metaTargetBranch ??
          metaBaseSha ??
          leaseBaseRef ??
          (isolationKind === 'git_worktree' && mainRepoFallback
            ? await resolveDefaultTargetBranch(mainRepoFallback).catch(() => null)
            : null)

        // In `auto` mode, require real delivery evidence (stage_ready, satisfied declared outputs,
        // mutating tool/artifact, or harvested attributed diff/proof) before promoting `active -> review`.
        const harvested = await this.options.artifactBridge
          .harvestRunCompletionArtifacts({
            kernel,
            workId: work.id,
            runId: activeRun.id,
            checkoutPath,
            isolationKind,
            baseRef: harvestBaseRef,
            baselineSnapshot: storedBaseline,
            ...(isInPlaceGitReviewCandidate ? { currentSnapshot: turnEndInPlaceSnapshot } : {}),
            touchedPaths: accumulatedTouchedPaths,
            ranShellExec: accumulatedRanShellExec,
            hasConcurrentInPlacePeer,
            stage: 'active',
            originRoleId: roleId,
            toolProofs: structuredProofs,
            actor: 'system:reactor',
          })
          .catch(() => ({ diffArtifact: null, proofArtifact: null }))

        if (this.isRunParkedForDrain(kernel, activeRun.id)) {
          return
        }

        if (harvested.proofArtifact) {
          this.clearObservedToolProofs(kernel, work.id, 'active', effectiveLease)
        }
        // Tier 1 Pre-Review Attribution & Cleanup Gate (`active -> review`, bounded <= 1 attempt):
        // Catch undeclared shell-generated dirty files or unattributed new working-tree deltas
        // BEFORE spawning an independent reviewer so temp files are cleaned and deliverables declared once.
        const inPlacePreReviewAnalysis =
          isolationKind === 'none' &&
          turnEndInPlaceSnapshot &&
          mountForWork &&
          mountCaps.supportsCheckpointCommit &&
          work.traits.researchOnly !== true
            ? analyzeInPlaceAttribution(
                kernel,
                work,
                mountForWork.id,
                effectiveLease,
                turnEndInPlaceSnapshot,
              )
            : null

        const needsPreReviewAttribution = Boolean(
          inPlacePreReviewAnalysis &&
            (inPlacePreReviewAnalysis.undeclaredShellDelta.length > 0 ||
              (inPlacePreReviewAnalysis.ownPaths.length === 0 &&
                inPlacePreReviewAnalysis.hasUnresolvedSharedDirtySkip)),
        )

        const hasRealDeliverable =
          hasStageReadyForReview ||
          hasSatisfiedDeclaredOutputs ||
          hasMutatingToolOrArtifact ||
          harvested.diffArtifact !== null ||
          harvested.proofArtifact !== null ||
          Boolean(
            inPlacePreReviewAnalysis && inPlacePreReviewAnalysis.undeclaredShellDelta.length > 0,
          )

        if (!hasRealDeliverable) {
          advanceTurnWatermarks(allSessionEvents)
          this.pruneSettledRunTracking(activeRun.id)
          kernel.updateRun(activeRun.id, {
            status: 'completed',
            stopReason: 'completed',
            stage: 'active',
            summary: lastAssistantText.slice(0, 240) || 'Turn completed without deliverables',
          })
          const live: WorkLiveExecutionDto = {
            state: 'idle',
            runId: activeRun.id,
            sessionId,
            roleId,
            stage: 'active',
            stopReason: 'completed',
            summary: lastAssistantText.slice(0, 200) || null,
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(work.id, live)
          this.publishRunAndWork(work, activeRun.id, sessionId, 'completed', 'completed', live, false)
          return
        }

        const priorAttrAttempts = Number(work.traits.inPlaceAttributionAttempts ?? 0)
        const safeAttrAttempts = Number.isFinite(priorAttrAttempts)
          ? Math.max(0, Math.floor(priorAttrAttempts))
          : 0
        if (
          !this.drainPaused &&
          needsPreReviewAttribution &&
          inPlacePreReviewAnalysis &&
          safeAttrAttempts < MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS &&
          work.autonomy !== 'off' &&
          typeof this.options.hostRuntime?.sendSystemExecutionTurn === 'function'
        ) {
          const nextAttempt = safeAttrAttempts + 1
          const tier1Reason: 'undeclared_shell_delta' | 'unattributed_shared_dirty' =
            inPlacePreReviewAnalysis.undeclaredShellDelta.length > 0
              ? 'undeclared_shell_delta'
              : 'unattributed_shared_dirty'
          const undeclaredList =
            inPlacePreReviewAnalysis.undeclaredShellDelta.length > 0
              ? inPlacePreReviewAnalysis.undeclaredShellDelta
              : inPlacePreReviewAnalysis.deltaFromInitialBaseline.length > 0
                ? inPlacePreReviewAnalysis.deltaFromInitialBaseline
                : [...inPlacePreReviewAnalysis.currentDirtyKeys].sort().slice(0, 40)

          advanceTurnWatermarks(allSessionEvents)
          this.pruneSettledRunTracking(activeRun.id)
          kernel.updateRun(activeRun.id, {
            status: 'completed',
            stopReason: 'completed',
            stage: 'active',
            summary: '需要清理临时文件并明确声明交付路径',
          })
          const attrWork = kernel.updateWork(work.id, {
            mergeTraits: { inPlaceAttributionAttempts: nextAttempt },
            actor: 'system:reactor',
          })
          const attrRun = kernel.startRun({
            workId: work.id,
            kind: 'execute',
            executorId: `session:${sessionId}`,
            status: 'running',
            leaseId: effectiveLease?.id ?? null,
            stage: 'active',
            summary: `in_place_attribution:${nextAttempt}/${MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS}`,
          })
          kernel.bindSessionToWork(sessionId, work.id, {
            runId: attrRun.id,
            mode: 'direct',
            actor: 'system:reactor',
          })
          try {
            await this.options.hostRuntime.sendSystemExecutionTurn(sessionId, {
              kind: 'in_place_attribution',
              workId: work.id,
              inPlaceAttribution: {
                attempt: nextAttempt,
                maxAttempts: MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS,
                reason: tier1Reason,
                undeclaredPaths: undeclaredList,
                explicitPaths: inPlacePreReviewAnalysis.ownPaths,
                peerWorks: inPlacePreReviewAnalysis.activePeerWorks,
              },
              noticeLabel: `归因清理 (${nextAttempt}/${MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS})`,
              noticeDetail:
                undeclaredList.length > 0
                  ? `检测到未声明脏文件，请清理临时文件并补报交付清单：${undeclaredList.slice(0, 4).join(', ')}`
                  : '请通过 delivery_brief_v1 明确声明本事项交付路径',
            })
            kernel.appendEvent({
              workId: work.id,
              runId: attrRun.id,
              actor: 'system:reactor',
              type: 'work.in_place_attribution_triggered',
              payload: {
                phase: 'pre_review',
                reason: tier1Reason,
                undeclaredPaths: undeclaredList,
                explicitPaths: inPlacePreReviewAnalysis.ownPaths,
                attempt: nextAttempt,
                maxAttempts: MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS,
              },
            })
            const live: WorkLiveExecutionDto = {
              state: 'running',
              runId: attrRun.id,
              sessionId,
              roleId,
              stage: 'active',
              stopReason: null,
              summary: `检测到未声明工作区改动，已触发审前清脏与路径归因 (${nextAttempt}/${MAX_IN_PLACE_ATTRIBUTION_ATTEMPTS})`,
              updatedAt: this.clock.nowIso(),
            }
            this.setLiveExecution(work.id, live)
            this.publishRunAndWork(attrWork, attrRun.id, sessionId, 'running', 'completed', live, false)
            return
          } catch {
            // Roll back speculative attribution counter/run and proceed into review normally
            kernel.updateRun(attrRun.id, {
              status: 'failed',
              stopReason: 'error',
              stage: 'active',
              summary: 'in_place_pre_review_attribution_dispatch_failed',
            })
            kernel.updateWork(work.id, {
              mergeTraits: { inPlaceAttributionAttempts: safeAttrAttempts },
              actor: 'system:reactor',
            })
          }
        }

        // Lock `runEndDirtyFingerprints` strictly on deliverable review entry (and clear to
        // `null` if snapshot capture transiently failed so Hard Lock B fails closed instead of
        // comparing against a stale prior round).
        if (isInPlaceGitReviewCandidate && effectiveLease && effectiveLease.isolationKind === 'none') {
          effectiveLease =
            updateInPlaceLeaseAttributionState(kernel, effectiveLease.id, {
              runEndDirtyFingerprints: turnEndInPlaceSnapshot
                ? turnEndInPlaceSnapshot.dirtyFingerprints
                : null,
            }) ?? effectiveLease
        }

        // Deliverables verified -> transition active -> review!
        advanceTurnWatermarks(allSessionEvents)
        this.pruneSettledRunTracking(activeRun.id)
        this.clearObservedToolProofs(kernel, work.id, 'active', effectiveLease)

        let updatedWork = work
        const clearTraitsPatch: Record<string, unknown> = {}
        if (Number(work.traits.consecutiveErrorCount ?? 0) > 0) {
          clearTraitsPatch.consecutiveErrorCount = 0
        }
        if (work.traits.integrationConflict !== undefined && work.traits.integrationConflict !== null) {
          clearTraitsPatch.integrationConflict = null
        }
        if (work.traits.awaitingLanding !== undefined && work.traits.awaitingLanding !== null) {
          clearTraitsPatch.awaitingLanding = null
        }
        if (
          work.traits.autoPassedByReview !== undefined &&
          work.traits.autoPassedByReview !== null
        ) {
          clearTraitsPatch.autoPassedByReview = null
        }
        if (Object.keys(clearTraitsPatch).length > 0) {
          updatedWork = kernel.updateWork(work.id, {
            mergeTraits: clearTraitsPatch,
            actor: 'system:reactor',
          })
        }

        kernel.updateRun(activeRun.id, {
          status: 'completed',
          stopReason: 'ready_for_review',
          stage: 'review',
          summary:
            (typeof stageReadySignal?.payload.summary === 'string' &&
              stageReadySignal.payload.summary) ||
            lastAssistantText.slice(0, 240) ||
            'Ready for review',
        })

        updatedWork = kernel.transitionWork(updatedWork.id, 'review', {
          reason: stageReadySignal ? 'signal_stage_ready' : 'run_ready_for_review',
          actor: 'system:reactor',
        }).work

        const live: WorkLiveExecutionDto = {
          state: 'awaiting_human',
          runId: activeRun.id,
          sessionId,
          roleId,
          stage: 'review',
          stopReason: 'ready_for_review',
          summary: '执行完成，进入验收阶段',
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(updatedWork.id, live)
        this.publishRunAndWork(
          updatedWork,
          activeRun.id,
          sessionId,
          'completed',
          'ready_for_review',
          live,
          true,
        )

        // Trigger independent read-only machine review / auto-pass rollup.
        await this.evaluateWorkInReview(kernel, updatedWork.id, activeRun.id)
        return
      }
    }

    // Fallback (ask run or other status)
    advanceTurnWatermarks(allSessionEvents)
    this.pruneSettledRunTracking(activeRun.id)
    kernel.updateRun(activeRun.id, {
      status: 'completed',
      stopReason: 'completed',
      stage: work.status,
      summary: lastAssistantText.slice(0, 240) || 'Completed',
    })
    const live: WorkLiveExecutionDto = {
      state: 'idle',
      runId: activeRun.id,
      sessionId,
      roleId,
      stage: work.status,
      stopReason: 'completed',
      summary: lastAssistantText.slice(0, 200) || null,
      updatedAt: this.clock.nowIso(),
    }
    this.setLiveExecution(work.id, live)
    this.publishRunAndWork(work, activeRun.id, sessionId, 'completed', 'completed', live, false)
  }

  private getSessionTaskCommandMap(sessionId: string): Map<string, string> {
    let map = this.terminalCommandByTaskIdBySessionId.get(sessionId)
    if (!map) {
      map = new Map<string, string>()
      this.terminalCommandByTaskIdBySessionId.set(sessionId, map)
      pruneMapCapacity(this.terminalCommandByTaskIdBySessionId)
    }
    return map
  }

  private readLeaseObservedToolProofs(
    lease: ExecutionLease | null | undefined,
  ): ObservedToolProofEntry[] {
    if (!lease || !Array.isArray(lease.metadata.observedToolProofs)) return []
    const out: ObservedToolProofEntry[] = []
    for (const item of lease.metadata.observedToolProofs) {
      if (!isRecord(item)) continue
      const label = typeof item.label === 'string' ? item.label.trim() : ''
      const status =
        item.status === 'passed' || item.status === 'failed' || item.status === 'skipped'
          ? item.status
          : null
      const summary = typeof item.summary === 'string' ? item.summary : ''
      if (label && status) {
        out.push({ label, status, summary })
      }
      if (out.length >= 64) break
    }
    return out
  }

  private async recordObservedTurnToolProofs(
    kernel: WorkKernel,
    work: Work,
    activeRun: Run | null,
    sessionId: string,
    parentAllEvents: readonly unknown[],
    parentNewTurnEvents: readonly unknown[],
  ): Promise<readonly ObservedToolProofEntry[]> {
    const taggedEntries: Array<{
      readonly source: 'child' | 'parent'
      readonly order: number
      readonly timed: TimedObservedToolProofEntry
    }> = []
    let order = 0

    // 1. Incrementally ingest strictly new events from each delegated child session for this Work
    //    using its own proof cursor and its own `commandByTaskId` map (each child event at most once).
    const childSessions = this.options.sessionPolicyRegistry?.listChildSessions(sessionId) ?? []
    for (const childMeta of childSessions) {
      if (childMeta.workId && childMeta.workId !== work.id) continue
      const prevChildCursor = this.proofEventCursorBySessionId.get(childMeta.sessionId)
      const allChildEvents = await this.fetchRecentSessionEvents(childMeta.sessionId, {
        sinceSeq: prevChildCursor?.lastSeq ?? undefined,
      }).catch(() => [])
      if (allChildEvents.length === 0) continue
      const newChildEvents = sliceNewSessionEvents(allChildEvents, prevChildCursor)
      this.proofEventCursorBySessionId.set(
        childMeta.sessionId,
        buildSessionEventCursor(allChildEvents, prevChildCursor),
      )
      pruneMapCapacity(this.proofEventCursorBySessionId)
      if (newChildEvents.length === 0) continue

      const childTimed = extractTimedObservedToolProofsFromSessionEvents(newChildEvents, {
        commandByTaskId: this.getSessionTaskCommandMap(childMeta.sessionId),
      })
      for (const timed of childTimed) {
        taggedEntries.push({ source: 'child', order: order++, timed })
      }
    }

    // 2. Incrementally ingest strictly new parent events using the parent's own proof cursor so
    //    non-advancing `otherActiveChildRuns` early returns never duplicate parent proofs.
    //    When `prevParentProofCursor` is defined, slice against `parentAllEvents` (same coordinate
    //    space as `buildSessionEventCursor`) so unsequenced streams never drop or misalign counts.
    const prevParentProofCursor = this.proofEventCursorBySessionId.get(sessionId)
    const newParentEvents = prevParentProofCursor
      ? sliceNewSessionEvents(parentAllEvents, prevParentProofCursor)
      : parentNewTurnEvents
    if (parentAllEvents.length > 0) {
      this.proofEventCursorBySessionId.set(
        sessionId,
        buildSessionEventCursor(parentAllEvents, prevParentProofCursor),
      )
      pruneMapCapacity(this.proofEventCursorBySessionId)
    }
    if (newParentEvents.length > 0) {
      const parentTimed = extractTimedObservedToolProofsFromSessionEvents(newParentEvents, {
        commandByTaskId: this.getSessionTaskCommandMap(sessionId),
      })
      for (const timed of parentTimed) {
        taggedEntries.push({ source: 'parent', order: order++, timed })
      }
    }

    // 3. Merge newly observed child + parent proofs chronologically:
    //    - When all newly observed proofs carry timestamps, sort strictly by `observedAtMs` ascending
    //      (child before parent on exact same-ms tie).
    //    - Otherwise keep child proofs BEFORE parent proofs (never invert parent -> stale child!).
    const allHaveTimestamps =
      taggedEntries.length > 1 && taggedEntries.every((item) => item.timed.observedAtMs !== undefined)
    if (allHaveTimestamps) {
      taggedEntries.sort((a, b) => {
        const diff = a.timed.observedAtMs! - b.timed.observedAtMs!
        if (diff !== 0) return diff
        if (a.source !== b.source) return a.source === 'child' ? -1 : 1
        return a.order - b.order
      })
    }
    const turnProofs: ObservedToolProofEntry[] = taggedEntries.map((item) => item.timed.proof)

    const key = `${work.id}:${work.status}`
    const activeLease =
      (activeRun?.leaseId ? kernel.getLease(activeRun.leaseId) : null) ??
      kernel.findActiveWriteLeaseForWork(work.id)
    const existing =
      this.observedToolProofsByWorkStage.get(key) ?? this.readLeaseObservedToolProofs(activeLease)

    if (turnProofs.length === 0) {
      if (existing.length > 0 && !this.observedToolProofsByWorkStage.has(key)) {
        this.observedToolProofsByWorkStage.set(key, [...existing])
        pruneMapCapacity(this.observedToolProofsByWorkStage)
      }
      return existing
    }

    const merged = [...collapseLatestObservedToolProofs([...existing, ...turnProofs])].slice(-64)
    this.observedToolProofsByWorkStage.set(key, merged)
    pruneMapCapacity(this.observedToolProofsByWorkStage)

    if (activeLease && activeLease.status === 'active') {
      try {
        kernel.updateLeaseMetadata(activeLease.id, { observedToolProofs: merged })
      } catch {
        // Best-effort durable backup; in-memory accumulator remains authoritative for this process.
      }
    }
    return merged
  }

  clearObservedToolProofs(
    kernel: WorkKernel,
    workId: WorkId,
    stage: WorkStatus,
    activeLease?: ExecutionLease | null,
  ): void {
    this.observedToolProofsByWorkStage.delete(`${workId}:${stage}`)
    const lease = activeLease ?? kernel.findActiveWriteLeaseForWork(workId)
    if (
      lease &&
      lease.status === 'active' &&
      Array.isArray(lease.metadata.observedToolProofs) &&
      lease.metadata.observedToolProofs.length > 0
    ) {
      try {
        kernel.updateLeaseMetadata(lease.id, { observedToolProofs: [] })
      } catch {
        // Best-effort metadata cleanup.
      }
    }
  }

  private async persistTurnInPlaceAttribution(
    kernel: WorkKernel,
    work: Work,
    sessionId: string,
    activeRun: Run | null,
    turnEvents: readonly unknown[],
    checkoutPath: string | null,
  ): Promise<{
    readonly combinedTurnEvents: readonly unknown[]
    readonly touchedSummary: {
      readonly touchedPaths: ReadonlySet<string>
      readonly ranShellExec: boolean
    }
  }> {
    const childSessions = this.options.sessionPolicyRegistry?.listChildSessions(sessionId) ?? []
    const childEventsList: unknown[] = []
    for (const childMeta of childSessions) {
      if (childMeta.workId && childMeta.workId !== work.id) continue
      const childEvs = await this.fetchRecentSessionEvents(childMeta.sessionId)
      childEventsList.push(...childEvs)
    }
    const combinedTurnEvents =
      childEventsList.length > 0 ? [...turnEvents, ...childEventsList] : turnEvents
    const touchedSummary = extractRunTouchedRelativePaths(combinedTurnEvents, checkoutPath)

    if (touchedSummary.touchedPaths.size > 0 || touchedSummary.ranShellExec) {
      const activeLease =
        (activeRun?.leaseId ? kernel.getLease(activeRun.leaseId) : null) ??
        kernel.findActiveWriteLeaseForWork(work.id)
      if (activeLease && activeLease.isolationKind === 'none') {
        updateInPlaceLeaseAttributionState(kernel, activeLease.id, {
          addTouchedPaths: touchedSummary.touchedPaths,
          ranShellExec: touchedSummary.ranShellExec,
        })
      }
    }

    return { combinedTurnEvents, touchedSummary }
  }

  private resolveCheckoutPathForRun(
    kernel: WorkKernel,
    work: Work,
    run: Run,
  ): string | null {
    if (run.leaseId) {
      const lease = kernel.getLease(run.leaseId)
      if (lease && lease.checkoutPath.trim().length > 0) {
        return lease.checkoutPath
      }
    }
    const activeWrite = kernel.findActiveWriteLeaseForWork(work.id)
    if (activeWrite && activeWrite.checkoutPath.trim().length > 0) {
      return activeWrite.checkoutPath
    }
    if (work.workspaceMountId) {
      const mount = kernel.repo.getMount(work.workspaceMountId)
      if (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0) {
        return mount.rootPath
      }
    }
    return null
  }

  private findMissingExpectedOutputs(
    kernel: WorkKernel,
    work: Work,
    checkoutPath: string | null,
  ): readonly { readonly kind?: string; readonly title: string; readonly path?: string }[] {
    if (!work.expectedOutputs || work.expectedOutputs.length === 0) return []
    const artifacts = kernel.listArtifacts({ workId: work.id, limit: 200 })
    const missing: Array<{ readonly kind?: string; readonly title: string; readonly path?: string }> =
      []

    for (const expected of work.expectedOutputs) {
      let satisfied = false
      const parsedExpectedUri =
        expected.path && expected.path.trim().startsWith('metis://')
          ? parseMetisArtifactUri(expected.path)
          : null
      if (expected.path && expected.path.trim().length > 0 && !parsedExpectedUri) {
        const containedPath = resolveContainedCheckoutPath(checkoutPath, expected.path)
        if (containedPath && existsSync(containedPath)) {
          satisfied = true
        }
      }
      if (!satisfied) {
        const normTitle = expected.title.trim().toLowerCase()
        const normPath = expected.path?.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
        const normKind = expected.kind?.trim().toLowerCase()
        satisfied = artifacts.some((art) => {
          if (art.freshness !== 'fresh') return false
          const artSlot =
            typeof art.l2Detail.slot === 'string'
              ? art.l2Detail.slot.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
              : ''
          const artRel =
            typeof art.l2Detail.relativePath === 'string'
              ? art.l2Detail.relativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
              : ''
          const artPath =
            typeof art.l2Detail.path === 'string'
              ? art.l2Detail.path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
              : ''
          const artSourceRef =
            typeof art.sourceRef === 'string' ? art.sourceRef.trim().toLowerCase() : ''

          if (parsedExpectedUri) {
            if (parsedExpectedUri.kind === 'work_artifact') {
              return art.id === parsedExpectedUri.artifactId
            }
            const targetSlot = parsedExpectedUri.slot.toLowerCase()
            return (
              artSlot === targetSlot ||
              artRel === targetSlot ||
              artPath === targetSlot ||
              artSourceRef === expected.path!.trim().toLowerCase()
            )
          }
          if (normPath) {
            if (
              artSlot === normPath ||
              artRel === normPath ||
              artPath === normPath ||
              artRel.endsWith(`/${normPath}`) ||
              artSlot.endsWith(`/${normPath}`) ||
              artSourceRef === normPath ||
              art.title.toLowerCase().includes(normPath)
            ) {
              return true
            }
          }
          if (normTitle && art.title.toLowerCase().includes(normTitle)) return true
          if (normKind && art.kind === normKind) return true
          return false
        })
      }
      if (!satisfied) {
        missing.push(expected)
      }
    }
    return missing
  }

  private async fetchRecentSessionEvents(
    sessionId: string,
    opts?: { readonly sinceSeq?: number; readonly maxEvents?: number },
  ): Promise<readonly unknown[]> {
    if (!this.options.hostRuntime?.getSessionEvents) return []
    const maxTailEvents = Math.max(1, Math.min(2_000, Math.trunc(opts?.maxEvents ?? 2_000)))
    const maxPreservedToolEvents = 1_000
    const pageLimit = Math.min(500, maxTailEvents)
    const maxPages = 40
    const tailWindow: unknown[] = []
    const overflowToolEvents: unknown[] = []
    let cursorSeq: number | undefined =
      typeof opts?.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) && opts.sinceSeq >= 0
        ? Math.floor(opts.sinceSeq)
        : undefined

    const isToolLikeEvent = (ev: unknown): boolean => {
      if (!isRecord(ev)) return false
      const kind = typeof ev.kind === 'string' ? ev.kind.toLowerCase() : ''
      const type = typeof ev.type === 'string' ? ev.type.toLowerCase() : ''
      if (
        kind.includes('tool') ||
        type.includes('tool') ||
        kind.includes('file') ||
        type.includes('file') ||
        kind.includes('exec') ||
        type.includes('exec')
      ) {
        return true
      }
      return (
        typeof ev.toolCallId === 'string' ||
        typeof ev.toolName === 'string' ||
        typeof ev.tool === 'string' ||
        Array.isArray(ev.locations)
      )
    }

    try {
      for (let page = 0; page < maxPages; page += 1) {
        const res = await this.options.hostRuntime.getSessionEvents(
          {
            sessionId,
            ...(cursorSeq !== undefined ? { sinceSeq: cursorSeq } : {}),
            limit: pageLimit,
            waitMs: 0,
          },
          undefined,
          { skipSyntheticSubagentConsume: true, skipSyntheticConsume: true },
        )
        const batch = Array.isArray(res.events) ? res.events : []
        for (const ev of batch) {
          tailWindow.push(ev)
          if (tailWindow.length > maxTailEvents) {
            const evicted = tailWindow.shift()
            if (
              evicted !== undefined &&
              overflowToolEvents.length < maxPreservedToolEvents &&
              isToolLikeEvent(evicted)
            ) {
              overflowToolEvents.push(evicted)
            }
          }
        }
        if (res.hasMore !== true || batch.length === 0) {
          break
        }
        let batchMaxSeq: number | null = null
        for (const ev of batch) {
          const s = getNumericEventSeq(ev)
          if (s !== null && (batchMaxSeq === null || s > batchMaxSeq)) {
            batchMaxSeq = s
          }
        }
        const nextSeq =
          typeof res.lastSeq === 'number' && Number.isFinite(res.lastSeq)
            ? Math.floor(res.lastSeq)
            : batchMaxSeq
        if (nextSeq === null || (cursorSeq !== undefined && nextSeq <= cursorSeq)) {
          break
        }
        cursorSeq = nextSeq
      }
      return overflowToolEvents.length > 0 ? [...overflowToolEvents, ...tailWindow] : tailWindow
    } catch {
      return overflowToolEvents.length > 0 ? [...overflowToolEvents, ...tailWindow] : tailWindow
    }
  }

  private publishRunAndWork(
    work: Work,
    runId: RunId,
    sessionId: string,
    runStatus: string,
    stopReason: WorkStopReason,
    live: WorkLiveExecutionDto,
    notifyDecisionQueue: boolean,
  ): void {
    this.options.eventBus.publish({
      kind: 'run_updated',
      workId: work.id,
      runId,
      sessionId,
      projectKey: work.projectKey,
      payload: { status: runStatus, stopReason, liveExecution: live },
    })
    this.options.eventBus.publish({
      kind: 'work_upserted',
      workId: work.id,
      runId,
      sessionId,
      projectKey: work.projectKey,
      work,
      payload: { stopReason, liveExecution: live },
    })
    if (notifyDecisionQueue) {
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: work.id,
        runId,
        sessionId,
        projectKey: work.projectKey,
        payload: { stopReason, liveExecution: live },
      })
    }
  }

  // -------------------------------------------------------------------------
  // Independent Read-Only Machine Review, Bounded Auto-Rework & Fast-Track
  // -------------------------------------------------------------------------

  private computeReviewSnapshotKey(
    kernel: WorkKernel,
    workId: WorkId,
    latestExecuteRunId: RunId | null,
  ): string {
    const artifacts = kernel.listArtifacts({ workId, kinds: ['diff'], limit: 5 })
    const latestDiffHash = artifacts[0]?.contentHash ?? 'nodiff'
    const activeWrite = kernel.findActiveWriteLeaseForWork(workId)
    const refPart = activeWrite?.refName ?? 'inplace'
    return `${latestExecuteRunId ?? 'norun'}:${latestDiffHash}:${refPart}`
  }

  /**
   * Reuse an already-approved independent `reviewer` artifact after a post-review Tier 1
   * attribution/cleanup turn ONLY when every deliverable file's SHA-256 fingerprint is
   * byte-for-byte identical to the pre-Tier-1 reviewed state (i.e. Tier 1 only deleted
   * temp files or declared paths in `delivery_brief_v1` without modifying code).
   */
  private findCarriedOverApprovedReview(
    kernel: WorkKernel,
    work: Work,
    existingReviews: readonly Artifact[],
    workerSessionId: string | null,
  ): Artifact | null {
    const rawCarryover = work.traits.inPlaceApprovedReviewCarryover
    if (!isRecord(rawCarryover)) return null
    const reviewArtifactId =
      typeof rawCarryover.reviewArtifactId === 'string'
        ? rawCarryover.reviewArtifactId.trim()
        : ''
    if (!reviewArtifactId || !isRecord(rawCarryover.preTier1DirtyFingerprints)) return null

    const carried = existingReviews.find(
      (art) =>
        art.id === reviewArtifactId &&
        art.kind === 'review' &&
        art.freshness === 'fresh' &&
        art.stage !== 'plan_review' &&
        art.l2Detail.reviewPhase !== 'plan_review',
    )
    if (!carried) return null
    const originArchetype = this.resolveRoleArchetype(carried.originRoleId)
    if (carried.originRoleId !== 'reviewer' && originArchetype !== 'reviewer') return null
    const reviewerSessionId =
      typeof carried.l2Detail.reviewerSessionId === 'string'
        ? carried.l2Detail.reviewerSessionId.trim()
        : ''
    if (!reviewerSessionId || (workerSessionId !== null && reviewerSessionId === workerSessionId)) {
      return null
    }
    const rawVerdict =
      typeof carried.l2Detail.verdict === 'string'
        ? carried.l2Detail.verdict.trim().toLowerCase()
        : ''
    if (rawVerdict !== 'approved' && rawVerdict !== 'okay') return null

    const activeLease = kernel.findActiveWriteLeaseForWork(work.id)
    if (!activeLease || activeLease.isolationKind !== 'none') return null
    const runEndFp = readInPlaceLeaseRunEndFingerprints(activeLease)
    if (!runEndFp) return null

    const preFp = rawCarryover.preTier1DirtyFingerprints
    const ownCandidates = new Set<string>(readInPlaceLeaseTouchedPaths(activeLease))
    if (Array.isArray(rawCarryover.preTier1OwnPaths)) {
      for (const rawPath of rawCarryover.preTier1OwnPaths) {
        if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
          ownCandidates.add(rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        }
      }
    }
    const freshArts = kernel.listArtifacts({ workId: work.id, freshness: 'fresh', limit: 100 })
    for (const art of freshArts) {
      if (art.kind === 'review') continue
      for (const p of extractAttributedPathsFromArtifactL2(art.l2Detail)) {
        ownCandidates.add(p)
      }
    }

    // 1. Every previously dirty own/reviewed file MUST still be present with an identical hash
    //    (Tier 1 is forbidden from silently reverting/deleting or mutating reviewed deliverables).
    let activeOwnCount = 0
    for (const p of ownCandidates) {
      const hadPre = Object.prototype.hasOwnProperty.call(preFp, p)
      const hasPost = Object.prototype.hasOwnProperty.call(runEndFp, p)
      if (hadPre && !hasPost) {
        return null
      }
      if (hasPost) {
        activeOwnCount += 1
        const prevHash = preFp[p]
        if (typeof prevHash !== 'string' || prevHash !== runEndFp[p]) {
          return null
        }
      }
    }
    if (activeOwnCount === 0) return null

    // 2. Fail closed if Tier 1 created or modified ANY file in the working tree (even undeclared).
    //    Deleting an undeclared temporary file (present in preFp, absent in ownCandidates & runEndFp)
    //    remains allowed and preserves the approved review.
    for (const [p, postHash] of Object.entries(runEndFp)) {
      const prevHash = preFp[p]
      if (typeof prevHash !== 'string' || prevHash !== postHash) {
        return null
      }
    }
    return carried
  }

  /**
   * Resolve the primary non-audit top-level session bound to a Work, strictly
   * excluding independent `reviewer` / `audit:reviewer:*` sessions so permanent
   * review session bindings never hijack the primary execution/planning session.
   */
  resolvePrimaryNonAuditWorkSessionId(kernel: WorkKernel, workId: WorkId): string | null {
    const boundSids = kernel.getWorkSessions(workId)
    if (boundSids.length === 0) return null
    const auditRuns = kernel.listRuns({ workId, kind: 'audit', limit: 50 })
    const auditSessionIds = new Set<string>()
    for (const run of auditRuns) {
      if (run.executorId.startsWith('audit:reviewer:')) {
        const sid = run.executorId.slice('audit:reviewer:'.length).trim()
        if (sid) auditSessionIds.add(sid)
      }
    }
    const nonAuditSids = boundSids.filter((sid) => {
      if (auditSessionIds.has(sid)) return false
      const policy = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
      if (policy?.origin === 'subagent' || policy?.origin === 'sidecar') return false
      const arch = this.resolveRoleArchetype(policy?.roleId)
      if (policy?.roleId === 'reviewer' || arch === 'reviewer') return false
      return true
    })
    if (nonAuditSids.length === 0) return null
    if (this.options.resolvePrimarySessionId) {
      const resolved = this.options.resolvePrimarySessionId(nonAuditSids)
      if (resolved) return resolved
    }
    return nonAuditSids[0] ?? null
  }

  /**
   * Compute a deterministic SHA-256 snapshot key for a Work's planning spec
   * (`livingSpec` + `acceptance` + `expectedOutputs` + fresh `spec` artifact hashes).
   */
  computeSpecSnapshotKey(kernel: WorkKernel, work: Work): string {
    const freshSpecArts = kernel.listArtifacts({
      workId: work.id,
      kinds: ['spec'],
      freshness: 'fresh',
      limit: 50,
    })
    const payload = JSON.stringify({
      livingSpec: work.livingSpec,
      acceptance: work.acceptance,
      expectedOutputs: work.expectedOutputs,
      specs: freshSpecArts.map((a) => `${a.id}:${a.contentHash}`).sort(),
    })
    return `spec:${createHash('sha256').update(payload, 'utf8').digest('hex')}`
  }

  private async selectPlannerSessionForSpecRework(
    kernel: WorkKernel,
    work: Work,
  ): Promise<string | null> {
    const activeSubs = kernel.listSubscriptions({
      workId: work.id,
      channelId: METIS_SESSION_CHANNEL_ID,
      activeOnly: true,
    })
    const latestPlanRun =
      kernel
        .listRuns({ workId: work.id, kind: 'execute', limit: 20 })
        .find(
          (r) =>
            !r.executorId.startsWith('delegation:') &&
            !r.executorId.startsWith('audit:reviewer:') &&
            (r.stage === 'shaping' || r.stage === 'plan_review'),
        ) ?? null
    const preferredSessionId = resolveWorkerSessionIdForRun(latestPlanRun)
    const rankSub = (sid: string): number => {
      if (preferredSessionId && sid === preferredSessionId) return 0
      const roleId = this.options.sessionPolicyRegistry?.getSessionBinding(sid)?.roleId
      const arch = this.resolveRoleArchetype(roleId)
      if (roleId === 'planner' || arch === 'planner') return 1
      return 2
    }
    const orderedSubs = [...activeSubs].sort(
      (a, b) => rankSub(a.threadKey.trim()) - rankSub(b.threadKey.trim()),
    )
    for (const sub of orderedSubs) {
      const sid = sub.threadKey.trim()
      if (!sid) continue
      const binding = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
      if (
        binding?.origin === 'subagent' ||
        binding?.origin === 'sidecar' ||
        Boolean(binding?.parentSessionId) ||
        binding?.subagentMode === 'one-shot'
      ) {
        continue
      }
      const arch = this.resolveRoleArchetype(binding?.roleId)
      if (binding?.roleId === 'reviewer' || arch === 'reviewer') continue
      if (sub.runId) {
        const subRun = kernel.getRun(sub.runId)
        if (subRun && (subRun.kind === 'audit' || subRun.executorId.startsWith('delegation:'))) {
          continue
        }
      }
      const summary = await this.inspectSessionSummary(sid)
      if (
        summary?.archived ||
        summary?.origin === 'subagent' ||
        summary?.origin === 'sidecar' ||
        Boolean(summary?.parentSessionId) ||
        summary?.subagentMode === 'one-shot'
      ) {
        continue
      }
      if (summary?.roleId === 'reviewer' || this.resolveRoleArchetype(summary?.roleId) === 'reviewer') {
        continue
      }
      return sid
    }
    return null
  }

  /**
   * Cancel any in-flight `audit` Runs for `workId` (releasing read-only leases and
   * signalling `hostRuntime.cancelSession` best-effort).
   */
  async cancelRunningAuditRunsForWork(
    kernel: WorkKernel,
    workId: WorkId,
    reason: string,
  ): Promise<number> {
    const runningAudits = kernel.listRuns({
      workId,
      kind: 'audit',
      statuses: ['running', 'queued'],
      limit: 10,
    })
    let cancelled = 0
    for (const auditRun of runningAudits) {
      const meta = this.auditMetaByRunId.get(auditRun.id)
      this.auditMetaByRunId.delete(auditRun.id)
      this.pruneSettledRunTracking(auditRun.id)
      const auditSid =
        meta?.sessionId ??
        (auditRun.executorId.startsWith('audit:reviewer:')
          ? auditRun.executorId.slice('audit:reviewer:'.length).trim()
          : '')
      if (auditSid && typeof this.options.hostRuntime?.cancelSession === 'function') {
        await this.options.hostRuntime.cancelSession({ sessionId: auditSid }).catch(() => {})
      }
      try {
        kernel.updateRun(auditRun.id, {
          status: 'cancelled',
          stopReason: 'user_paused',
          stage: auditRun.stage ?? 'plan_review',
          summary: `Cancelled (${reason})`,
        })
        cancelled += 1
      } catch {
        // Best-effort run cancel.
      }
      const leaseToRelease = meta?.leaseId ?? auditRun.leaseId
      if (leaseToRelease) {
        try {
          kernel.releaseLease(leaseToRelease as never, {
            actor: 'system:reactor',
            metadata: { reason },
          })
        } catch {
          // Best-effort lease release.
        }
      }
      if (auditSid) {
        this.pruneSessionTracking(auditSid)
      }
    }
    return cancelled
  }

  /**
   * Human preemption hook (D1 / Hard Invariant 4): when the human sends a prompt
   * into a bound non-reviewer session while the Work is in `plan_review`, cancel
   * any running spec audit and atomically return the Work to `shaping` with
   * `specAutoReworkCount: 0` so the human & planner realign before re-submitting.
   */
  async onHumanPromptInWorkSession(
    sessionId: string,
    workId: WorkId,
    roleId?: string | null,
  ): Promise<void> {
    if (this.disposed) return
    const kernel = this.resolveOpenKernelPassive()
    if (!kernel) return
    const work = kernel.getWork(workId)
    if (!work || work.status !== 'plan_review') return

    const effectiveRoleId =
      roleId ?? this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)?.roleId ?? null
    const archetype = this.resolveRoleArchetype(effectiveRoleId)
    if (effectiveRoleId === 'reviewer' || archetype === 'reviewer') return
    const isAuditSession = kernel
      .listRuns({ workId, kind: 'audit', limit: 30 })
      .some((r) => r.executorId === `audit:reviewer:${sessionId}`)
    if (isAuditSession) return

    await this.cancelRunningAuditRunsForWork(kernel, work.id, 'human_resumed_shaping')

    const updatedWork = kernel.store.transaction(() => {
      const latest = kernel.getWork(work.id)
      if (!latest || latest.status !== 'plan_review') return latest
      kernel.updateWork(latest.id, {
        mergeTraits: {
          specAutoReworkCount: 0,
          discussing: false,
        },
        actor: 'human',
      })
      return kernel.transitionWork(latest.id, 'shaping', {
        reason: 'human_resumed_shaping',
        actor: 'human',
      }).work
    })
    if (!updatedWork) return

    const live: WorkLiveExecutionDto = {
      state: 'discussing',
      runId: null,
      sessionId,
      roleId: effectiveRoleId,
      stage: 'shaping',
      stopReason: null,
      summary: '你已重新介入规划讨论，待重新对齐后再次提交方案评审',
      updatedAt: this.clock.nowIso(),
    }
    this.setLiveExecution(updatedWork.id, live)
    this.options.eventBus.publish({
      kind: 'work_upserted',
      workId: updatedWork.id,
      sessionId,
      projectKey: updatedWork.projectKey,
      work: updatedWork,
      payload: { reason: 'human_resumed_shaping', liveExecution: live },
    })
    this.options.eventBus.publish({
      kind: 'decision_queue_updated',
      workId: updatedWork.id,
      sessionId,
      projectKey: updatedWork.projectKey,
      payload: { reason: 'human_resumed_shaping', liveExecution: live },
    })
  }

  /**
   * Evaluate a Work that has entered `'plan_review'` (D1 three-party loop):
   * 1. Reuses matching fresh `stage === 'plan_review'` review artifact for the current spec snapshot.
   * 2. Launches independent read-only `reviewer` spec audit if none matches (`state: 'auditing'`).
   * 3. On `approved`: parks in `plan_review (awaiting_human)` for explicit human sign-off (NEVER auto-enters `ready`).
   * 4. On `ambiguous`: returns immediately to `shaping (needs_input)` with `specAutoReworkCount: 0`.
   * 5. On `changes_requested`: triggers up to `maxSpecAutoRework` (2) in-place `planner` spec polish rounds in `plan_review`, else parks in `plan_review (awaiting_human)`.
   */
  async evaluateWorkInPlanReview(
    kernel: WorkKernel,
    workId: WorkId,
    latestPlannerRunId: RunId | null = null,
  ): Promise<void> {
    if (this.disposed) return
    const work = kernel.getWork(workId)
    if (!work || work.status !== 'plan_review') return

    const resolvedPlannerRun =
      (latestPlannerRunId ? kernel.getRun(latestPlannerRunId) : null) ??
      kernel
        .listRuns({ workId, kind: 'execute', limit: 20 })
        .find((r) => !r.executorId.startsWith('delegation:')) ??
      null
    const resolvedPlannerRunId = resolvedPlannerRun?.id ?? latestPlannerRunId ?? null
    const plannerSessionId =
      resolveWorkerSessionIdForRun(resolvedPlannerRun) ??
      this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id)
    const specSnapshotKey = this.computeSpecSnapshotKey(kernel, work)

    const existingReviews = kernel.listArtifacts({
      workId,
      kinds: ['review'],
      freshness: 'fresh',
      limit: 20,
    })
    const matchingReview =
      existingReviews.find((art) =>
        isValidIndependentMachineReview(art, {
          resolvedExecRunId: resolvedPlannerRunId,
          workerSessionId: plannerSessionId,
          snapshotKey: specSnapshotKey,
          expectedStage: 'plan_review',
          resolveRoleArchetype: (rid) => this.resolveRoleArchetype(rid),
        }),
      ) ?? null

    if (matchingReview) {
      const rawStoredVerdict =
        typeof matchingReview.l2Detail.verdict === 'string'
          ? matchingReview.l2Detail.verdict.trim().toLowerCase()
          : ''
      const verdict: ParsedReviewVerdict =
        rawStoredVerdict === 'approved' || rawStoredVerdict === 'okay'
          ? 'approved'
          : rawStoredVerdict === 'changes_requested' || rawStoredVerdict === 'rejected'
            ? 'changes_requested'
            : rawStoredVerdict === 'ambiguous'
              ? 'ambiguous'
              : parseReviewVerdict(matchingReview.l1Summary)

      const specReworkCount =
        typeof work.traits.specAutoReworkCount === 'number' &&
        Number.isFinite(work.traits.specAutoReworkCount)
          ? work.traits.specAutoReworkCount
          : 0
      const updatedWithTrait = kernel.updateWork(work.id, {
        mergeTraits: {
          specReview: {
            round: specReworkCount,
            maxRounds: this.maxSpecAutoRework,
            lastSnapshotKey: specSnapshotKey,
            lastVerdict: verdict,
            lastReviewArtifactId: matchingReview.id,
            updatedAt: this.clock.nowIso(),
          },
        },
        actor: 'system:reviewer',
      })

      if (verdict === 'changes_requested') {
        await this.handleSpecReviewChangesRequested(
          kernel,
          updatedWithTrait,
          matchingReview,
          specSnapshotKey,
        )
        return
      }

      if (verdict === 'ambiguous') {
        const returnedWork = kernel.store.transaction(() => {
          kernel.updateWork(updatedWithTrait.id, {
            mergeTraits: { specAutoReworkCount: 0, discussing: true },
            actor: 'system:reviewer',
          })
          return kernel.transitionWork(updatedWithTrait.id, 'shaping', {
            reason: 'spec_review_ambiguous',
            actor: 'system:reviewer',
          }).work
        })
        const live: WorkLiveExecutionDto = {
          state: 'needs_input',
          runId: matchingReview.runId ?? resolvedPlannerRunId,
          sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, returnedWork.id),
          roleId: 'reviewer',
          stage: 'shaping',
          stopReason: 'needs_input',
          summary: matchingReview.l1Summary || '规格存在设计取舍分歧，请与规划师确认',
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(returnedWork.id, live)
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: returnedWork.id,
          projectKey: returnedWork.projectKey,
          work: returnedWork,
          payload: {
            reason: 'spec_review_ambiguous',
            reviewArtifactId: matchingReview.id,
            liveExecution: live,
          },
        })
        this.options.eventBus.publish({
          kind: 'decision_queue_updated',
          workId: returnedWork.id,
          projectKey: returnedWork.projectKey,
          payload: {
            reason: 'spec_review_ambiguous',
            reviewArtifactId: matchingReview.id,
            liveExecution: live,
          },
        })
        return
      }

      // verdict === 'approved' -> park in plan_review (awaiting_human); NEVER auto-enter ready!
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: matchingReview.runId ?? resolvedPlannerRunId,
        sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, updatedWithTrait.id),
        roleId: 'reviewer',
        stage: 'plan_review',
        stopReason: 'ready_for_review',
        summary: '规格审查已通过，等待你批准定稿进入就绪',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWithTrait.id, live)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: updatedWithTrait.id,
        projectKey: updatedWithTrait.projectKey,
        work: updatedWithTrait,
        payload: {
          reason: 'spec_review_approved_awaiting_human',
          reviewArtifactId: matchingReview.id,
          liveExecution: live,
        },
      })
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: updatedWithTrait.id,
        projectKey: updatedWithTrait.projectKey,
        payload: {
          reason: 'spec_review_approved_awaiting_human',
          reviewArtifactId: matchingReview.id,
          liveExecution: live,
        },
      })
      return
    }

    if (!this.autoReviewEnabled || !this.options.hostRuntime || this.drainPaused) {
      if (this.drainPaused && this.autoReviewEnabled && this.options.hostRuntime) {
        this.markDeferredReviewEvalForDrain(kernel, work)
        return
      }
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: resolvedPlannerRunId,
        sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
        roleId: null,
        stage: 'plan_review',
        stopReason: 'ready_for_review',
        summary: '方案已提交评审，等待你审阅批准进入就绪',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: work.id,
        projectKey: work.projectKey,
        work,
        payload: { reason: 'plan_review_awaiting_human', liveExecution: live },
      })
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: work.id,
        projectKey: work.projectKey,
        payload: { reason: 'plan_review_awaiting_human', liveExecution: live },
      })
      return
    }

    if (this.auditLaunchInFlight.has(workId)) return
    const runningAudit = kernel.listRuns({
      workId,
      kind: 'audit',
      statuses: ['running', 'queued'],
      limit: 5,
    })
    if (runningAudit.length > 0) return

    this.auditLaunchInFlight.add(workId)
    try {
      await this.launchIndependentReviewerAudit(kernel, work, resolvedPlannerRunId, specSnapshotKey, {
        reviewStage: 'plan_review',
      })
    } finally {
      this.auditLaunchInFlight.delete(workId)
    }
  }

  private async handleSpecReviewChangesRequested(
    kernel: WorkKernel,
    work: Work,
    reviewArtifact: Artifact,
    specSnapshotKey: string,
  ): Promise<void> {
    const specReworkCount =
      typeof work.traits.specAutoReworkCount === 'number' &&
      Number.isFinite(work.traits.specAutoReworkCount)
        ? work.traits.specAutoReworkCount
        : 0

    const plannerSessionId =
      specReworkCount < this.maxSpecAutoRework && work.autonomy !== 'off' && this.options.hostRuntime
        ? await this.selectPlannerSessionForSpecRework(kernel, work)
        : null

    if (
      specReworkCount >= this.maxSpecAutoRework ||
      work.autonomy === 'off' ||
      !plannerSessionId ||
      !this.options.hostRuntime
    ) {
      const hitCap = specReworkCount >= this.maxSpecAutoRework
      kernel.appendEvent({
        workId: work.id,
        actor: 'system:reviewer',
        type: 'friction.recorded',
        payload: {
          category: hitCap ? 'spec_auto_rework_limit_reached' : 'spec_auto_rework_awaiting_human',
          reason: hitCap
            ? `规格自动修补已达上限 (${this.maxSpecAutoRework})，停留在方案评审等待人类裁决`
            : '规格审查发现修改项，等待人类裁决',
          specAutoReworkCount: specReworkCount,
          reviewArtifactId: reviewArtifact.id,
        },
      })
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: reviewArtifact.runId,
        sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
        roleId: 'reviewer',
        stage: 'plan_review',
        stopReason: 'ready_for_review',
        summary: hitCap
          ? `规格修补已达上限 (${this.maxSpecAutoRework}/${this.maxSpecAutoRework})，请审阅分歧后裁决`
          : reviewArtifact.l1Summary || '规格审查发现需修改项，请人工处理',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: work.id,
        projectKey: work.projectKey,
        work,
        payload: {
          reason: hitCap ? 'spec_auto_rework_limit_reached' : 'spec_review_changes_awaiting_human',
          reviewArtifactId: reviewArtifact.id,
          liveExecution: live,
        },
      })
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: work.id,
        projectKey: work.projectKey,
        payload: {
          reason: hitCap ? 'spec_auto_rework_limit_reached' : 'spec_review_changes_awaiting_human',
          reviewArtifactId: reviewArtifact.id,
          liveExecution: live,
        },
      })
      return
    }

    if (this.drainPaused) {
      this.markDeferredReviewEvalForDrain(kernel, work)
      return
    }

    const parsedBrief = parseWorkArtifactL2Envelope(reviewArtifact.l2Detail)
    const findings =
      isReviewBriefEnvelope(parsedBrief) && parsedBrief.findings.length > 0
        ? parsedBrief.findings
            .map((f) => {
              const loc = f.location ? ` (${f.location})` : ''
              const violated = f.violatedRef ? ` [${f.violatedRef}]` : ''
              const fix = f.fix ? ` -> ${f.fix}` : ''
              return `[${f.severity.toUpperCase()}]${violated}${loc} ${f.title}: ${f.scenario}${fix}`
            })
            .join('\n')
        : typeof reviewArtifact.l2Detail.findings === 'string' &&
            reviewArtifact.l2Detail.findings.trim()
          ? reviewArtifact.l2Detail.findings.trim()
          : reviewArtifact.l1Summary

    const nextRound = specReworkCount + 1
    // Stay in `plan_review` (NO bouncing back to `shaping` for pure technical fixes!)
    const updatedWork = kernel.updateWork(work.id, {
      mergeTraits: {
        specAutoReworkCount: nextRound,
        shapingPreGateNudgeCount: 0,
        specReview: {
          round: nextRound,
          maxRounds: this.maxSpecAutoRework,
          lastSnapshotKey: specSnapshotKey,
          lastVerdict: 'changes_requested',
          lastReviewArtifactId: reviewArtifact.id,
          updatedAt: this.clock.nowIso(),
        },
      },
      actor: 'system:reviewer',
    })

    const polishRun = kernel.startRun({
      workId: updatedWork.id,
      kind: 'execute',
      executorId: `session:${plannerSessionId}`,
      status: 'running',
      leaseId: null,
      stage: 'plan_review',
      summary: `spec_auto_rework:${nextRound}/${this.maxSpecAutoRework}`,
    })
    kernel.bindSessionToWork(plannerSessionId, updatedWork.id, {
      runId: polishRun.id,
      mode: 'direct',
      actor: 'system:reviewer',
    })

    const findingLines = findings
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(0, 6)

    try {
      if (typeof this.options.hostRuntime.sendSystemExecutionTurn === 'function') {
        await this.options.hostRuntime.sendSystemExecutionTurn(plannerSessionId, {
          kind: 'review_feedback',
          workId: updatedWork.id,
          fromStage: 'plan_review',
          transitionReason: `spec_auto_rework:${nextRound}/${this.maxSpecAutoRework}`,
          reviewFeedback: {
            round: nextRound,
            maxRounds: this.maxSpecAutoRework,
            reviewArtifactId: reviewArtifact.id,
            verdict: 'changes_requested',
            summary: reviewArtifact.l1Summary || findings.slice(0, 180),
            findings: findingLines,
          },
          noticeLabel: `规格审查反馈 (${nextRound}/${this.maxSpecAutoRework})`,
          noticeDetail: reviewArtifact.l1Summary || '独立审查发现规格需修补项',
        })
      } else {
        await this.options.hostRuntime.sendPrompt({
          sessionId: plannerSessionId,
          text: `独立 reviewer 对架构规格提出了修改意见（第 ${nextRound}/${this.maxSpecAutoRework} 轮技术修补）。若为纯客观技术硬伤且不改变已与用户谈妥的需求共识，请原地更新规格并再次调用 work_signal(op="stage_ready", targetStage="plan_review")；若触及已谈妥的需求/交互共识，严禁私自改共识，请调用 work_signal(op="needs_input", summary=...) 拉回用户讨论：\n\n${findings}`,
          mode: 'send',
        })
      }
    } catch (polishErr) {
      const errMsg = polishErr instanceof Error ? polishErr.message : String(polishErr)
      const failSummary = `规格自动修补派发失败，转为人工评审：${errMsg.slice(0, 200)}`
      kernel.store.transaction(() => {
        kernel.updateRun(polishRun.id, {
          status: 'failed',
          stopReason: 'error',
          stage: 'plan_review',
          summary: failSummary,
        })
        kernel.updateWork(updatedWork.id, {
          mergeTraits: { specAutoReworkCount: specReworkCount },
          actor: 'system:reviewer',
        })
      })
      this.pruneSettledRunTracking(polishRun.id)
      const failLive: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: polishRun.id,
        sessionId: plannerSessionId,
        roleId: 'reviewer',
        stage: 'plan_review',
        stopReason: 'error',
        summary: failSummary,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWork.id, failLive)
      this.publishRunAndWork(
        kernel.requireWork(updatedWork.id),
        polishRun.id,
        plannerSessionId,
        'failed',
        'error',
        failLive,
        true,
      )
      return
    }

    const live: WorkLiveExecutionDto = {
      state: 'running',
      runId: polishRun.id,
      sessionId: plannerSessionId,
      roleId: 'planner',
      stage: 'plan_review',
      stopReason: null,
      summary: `planner 正在根据审查意见修补规格 (${nextRound}/${this.maxSpecAutoRework})`,
      updatedAt: this.clock.nowIso(),
    }
    this.setLiveExecution(updatedWork.id, live)
    this.options.eventBus.publish({
      kind: 'run_updated',
      workId: updatedWork.id,
      runId: polishRun.id,
      sessionId: plannerSessionId,
      projectKey: updatedWork.projectKey,
      payload: { status: 'running', liveExecution: live },
    })
    this.options.eventBus.publish({
      kind: 'work_upserted',
      workId: updatedWork.id,
      runId: polishRun.id,
      sessionId: plannerSessionId,
      projectKey: updatedWork.projectKey,
      work: updatedWork,
      payload: {
        reason: 'spec_auto_rework_triggered',
        specAutoReworkCount: nextRound,
        reviewArtifactId: reviewArtifact.id,
        liveExecution: live,
      },
    })
  }

  /**
   * Evaluate a Work that has entered `'review'`:
   * 1. Short-circuits if already paused in `awaiting_landing` (`mode: 'in_place_commit'`).
   * 2. Reuses any existing fresh `review` artifact matching the latest execution snapshot (0 duplicate audits).
   * 3. Launches an independent read-only `reviewer` audit run if missing and auto-review is enabled.
   * 4. Handles bounded auto-rework (`<= maxAutoRework`, default 3) on `changes_requested`.
   * 5. Fast-tracks eligible works to `done` (via Refinery / `in_place` landing gate) and rolls up parent Epics.
   */
  async evaluateWorkInReview(
    kernel: WorkKernel,
    workId: WorkId,
    latestExecuteRunId: RunId | null = null,
  ): Promise<void> {
    if (this.disposed) return
    const work = kernel.getWork(workId)
    if (!work || work.status !== 'review') return
    if (!this.drainPaused) {
      this.clearDeferredReviewEvalForDrain(kernel, work)
    }

    // Hard invariant: never clobber `liveExecution` or spawn a redundant reviewer while
    // waiting on explicit human `in_place_commit` confirmation.
    const activeAwaiting = parseWorkAwaitingLandingTrait(work.traits.awaitingLanding)
    if (activeAwaiting?.mode === 'in_place_commit') {
      return
    }

    const resolvedExecRun =
      (latestExecuteRunId ? kernel.getRun(latestExecuteRunId) : null) ??
      kernel
        .listRuns({ workId, kind: 'execute', limit: 20 })
        .find((r) => !r.executorId.startsWith('delegation:')) ??
      kernel.listRuns({ workId, kind: 'execute', limit: 1 })[0] ??
      (work.traits.researchOnly === true
        ? (kernel
            .listRuns({ workId, kind: 'ask', limit: 20 })
            .find((r) => !r.executorId.startsWith('delegation:')) ??
          kernel.listRuns({ workId, kind: 'ask', limit: 1 })[0])
        : null) ??
      null
    const resolvedExecRunId = resolvedExecRun?.id ?? latestExecuteRunId ?? null
    const workerSessionId = resolveWorkerSessionIdForRun(resolvedExecRun)
    const snapshotKey = this.computeReviewSnapshotKey(kernel, workId, resolvedExecRunId)

    const existingReviews = kernel.listArtifacts({
      workId,
      kinds: ['review'],
      freshness: 'fresh',
      limit: 20,
    })
    const matchingReview =
      existingReviews.find((art) =>
        isValidIndependentMachineReview(art, {
          resolvedExecRunId,
          workerSessionId,
          snapshotKey,
          resolveRoleArchetype: (rid) => this.resolveRoleArchetype(rid),
        }),
      ) ?? this.findCarriedOverApprovedReview(kernel, work, existingReviews, workerSessionId)

    if (matchingReview) {
      const rawStoredVerdict =
        typeof matchingReview.l2Detail.verdict === 'string'
          ? matchingReview.l2Detail.verdict.trim().toLowerCase()
          : ''
      const verdict: ParsedReviewVerdict =
        rawStoredVerdict === 'approved' || rawStoredVerdict === 'okay'
          ? 'approved'
          : rawStoredVerdict === 'changes_requested' || rawStoredVerdict === 'rejected'
            ? 'changes_requested'
            : rawStoredVerdict === 'ambiguous'
              ? 'ambiguous'
              : parseReviewVerdict(matchingReview.l1Summary)

      if (verdict === 'changes_requested') {
        await this.handleReviewChangesRequested(kernel, work, matchingReview)
        return
      }

      if (verdict === 'ambiguous') {
        const live: WorkLiveExecutionDto = {
          state: 'awaiting_human',
          runId: resolvedExecRunId,
          sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
          roleId: 'reviewer',
          stage: 'review',
          stopReason: 'ready_for_review',
          summary: matchingReview.l1Summary || '机器审查结论不明确，请人工验收',
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(work.id, live)
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: work.id,
          projectKey: work.projectKey,
          work,
          payload: {
            reason: 'review_ambiguous_awaiting_human',
            reviewArtifactId: matchingReview.id,
            liveExecution: live,
          },
        })
        this.options.eventBus.publish({
          kind: 'decision_queue_updated',
          workId: work.id,
          projectKey: work.projectKey,
          payload: {
            reason: 'review_ambiguous_awaiting_human',
            reviewArtifactId: matchingReview.id,
            liveExecution: live,
          },
        })
        return
      }

      const fastTracked = await this.tryFastTrackAndParentRollup(kernel, work.id)
      if (!fastTracked) {
        const live: WorkLiveExecutionDto = {
          state: 'awaiting_human',
          runId: resolvedExecRunId,
          sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
          roleId: 'reviewer',
          stage: 'review',
          stopReason: 'ready_for_review',
          summary: matchingReview.l1Summary || '机器审查通过，等待人工验收',
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(work.id, live)
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: work.id,
          projectKey: work.projectKey,
          work,
          payload: { reason: 'review_reused_approved', reviewArtifactId: matchingReview.id, liveExecution: live },
        })
      }
      return
    }

    // L0 0-Token Deterministic Review Pre-Gate: catch missing outputs, conflict markers,
    // or failing test proofs before spending any independent reviewer tokens!
    const freshArtifacts = kernel.listArtifacts({
      workId: work.id,
      freshness: 'fresh',
      limit: 100,
    })
    const preGateCheckoutPath = this.resolveCheckoutPathForRun(
      kernel,
      work,
      resolvedExecRun ?? {
        id: 'run_pregate' as RunId,
        workId: work.id,
        kind: work.traits.researchOnly === true ? 'ask' : 'execute',
        executorId: '',
        status: 'completed',
        inputsDelivered: 0,
        inputsRead: 0,
        spawnsUsed: 0,
        contextWatermark: 0,
        summary: '',
        leaseId: null,
        stopReason: null,
        stage: null,
        startedAt: work.updatedAt,
        endedAt: work.updatedAt,
      },
    )
    const preGateMissing = this.findMissingExpectedOutputs(kernel, work, preGateCheckoutPath)
    const preGate = runDeterministicReviewPreGate({
      kernel,
      work,
      missingOutputs: preGateMissing,
      artifacts: freshArtifacts,
    })
    if (!preGate.passed) {
      kernel.appendEvent({
        workId: work.id,
        runId: resolvedExecRunId,
        actor: 'system:review_pre_gate',
        type: 'work.review_pre_gate_failed',
        payload: {
          code: preGate.code ?? 'pre_gate_failed',
          reasons: preGate.reasons,
        },
      })
      const reworkCount = Number(work.traits.autoReworkCount ?? 0)
      const eligibleForPreGateRework =
        work.autonomy !== 'off' &&
        reworkCount < this.maxAutoRework &&
        Boolean(this.options.hostRuntime?.sendSystemExecutionTurn)
      if (this.drainPaused && eligibleForPreGateRework) {
        this.markDeferredReviewEvalForDrain(kernel, work)
      }
      const targetSid =
        !this.drainPaused && eligibleForPreGateRework
          ? await this.selectExecutionSessionForRework(kernel, work)
          : null
      if (this.drainPaused && eligibleForPreGateRework) {
        this.markDeferredReviewEvalForDrain(kernel, work)
      }
      if (!this.drainPaused && targetSid && this.options.hostRuntime?.sendSystemExecutionTurn) {
        const nextRound = reworkCount + 1
        const bounced = kernel.store.transaction(() => {
          kernel.updateWork(work.id, {
            mergeTraits: { autoReworkCount: nextRound, autoPassedByReview: null },
            actor: 'system:review_pre_gate',
          })
          return kernel.transitionWork(work.id, 'active', {
            reason: `l0_review_pre_gate_${preGate.code ?? 'failed'}`,
            actor: 'system:review_pre_gate',
          }).work
        })
        const isResearchWork = bounced.traits.researchOnly === true
        const activeWriteLease = isResearchWork
          ? null
          : kernel.findActiveWriteLeaseForWork(bounced.id)
        this.clearObservedToolProofs(kernel, bounced.id, 'active', activeWriteLease)
        const reworkRun = kernel.startRun({
          workId: bounced.id,
          kind: isResearchWork ? 'ask' : 'execute',
          executorId: `session:${targetSid}`,
          status: 'running',
          leaseId: activeWriteLease?.id ?? null,
          stage: 'active',
          summary: `l0_pre_gate_rework:${nextRound}/${this.maxAutoRework}`,
        })
        kernel.bindSessionToWork(targetSid, bounced.id, {
          runId: reworkRun.id,
          mode: isResearchWork ? 'ask_only' : 'direct',
          actor: 'system:review_pre_gate',
        })
        try {
          await this.options.hostRuntime.sendSystemExecutionTurn(targetSid, {
            kind: 'review_feedback',
            workId: work.id,
            reviewFeedback: {
              round: nextRound,
              maxRounds: this.maxAutoRework,
              verdict: 'changes_requested',
              summary: `L0 审前硬门禁拦截：${preGate.reasons[0] ?? '请补齐产物并修复失败测试'}`,
              findings: preGate.reasons,
            },
            noticeLabel: `审前门禁拦截 (${nextRound}/${this.maxAutoRework})`,
            noticeDetail: preGate.reasons[0] ?? '存在未通过项，已退回修复',
          })
          const runningLive: WorkLiveExecutionDto = {
            state: 'running',
            runId: reworkRun.id,
            sessionId: targetSid,
            roleId: null,
            stage: 'active',
            stopReason: null,
            summary: `审前校验未通过，已自动退回修复 (${nextRound}/${this.maxAutoRework})`,
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(bounced.id, runningLive)
          this.options.eventBus.publish({
            kind: 'work_upserted',
            workId: bounced.id,
            projectKey: bounced.projectKey,
            work: bounced,
            payload: {
              reason: 'l0_review_pre_gate_bounced',
              code: preGate.code,
              liveExecution: runningLive,
            },
          })
          return
        } catch {
          // Roll back speculative active bounce & rework counter so the Work is never stranded in `active`.
          kernel.store.transaction(() => {
            kernel.updateRun(reworkRun.id, {
              status: 'failed',
              stopReason: 'error',
              stage: 'review',
              summary: 'l0_review_pre_gate_dispatch_failed',
            })
            kernel.updateWork(work.id, {
              mergeTraits: { autoReworkCount: reworkCount },
              actor: 'system:review_pre_gate',
            })
            const cur = kernel.requireWork(work.id)
            if (cur.status === 'active') {
              kernel.transitionWork(work.id, 'review', {
                reason: 'l0_review_pre_gate_dispatch_failed',
                actor: 'system:review_pre_gate',
              })
            }
          })
          // Fall through to `awaiting_human` below.
        }
      }
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: resolvedExecRunId,
        sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
        roleId: null,
        stage: 'review',
        stopReason: 'ready_for_review',
        summary: `审前校验未通过：${preGate.reasons[0] ?? '存在待修复项'}`,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: work.id,
        projectKey: work.projectKey,
        work,
        payload: { reason: 'l0_review_pre_gate_awaiting_human', code: preGate.code, liveExecution: live },
      })
      return
    }

    // `sizingTier === 'atomic'` lightweight fast-track: low-risk reversible micro-changes
    // with real passing L0 test proofs and small diff (<= 5 files) skip heavyweight reviewer spawn.
    if (!this.drainPaused && work.sizingTier === 'atomic' && work.autonomy !== 'off') {
      const atomicFastTracked = await this.tryFastTrackAndParentRollup(kernel, work.id)
      if (atomicFastTracked) {
        return
      }
    }

    // Check if an eligible planned child already has passing proof & auto-review is disabled.
    if (this.drainPaused || !this.autoReviewEnabled || !this.options.hostRuntime) {
      if (this.drainPaused) {
        if (
          work.autonomy !== 'off' ||
          (this.autoReviewEnabled && Boolean(this.options.hostRuntime))
        ) {
          this.markDeferredReviewEvalForDrain(kernel, work)
        }
        return
      }
      await this.tryFastTrackAndParentRollup(kernel, work.id)
      return
    }

    // Prevent concurrent duplicate audit runs for the same Work.
    if (this.auditLaunchInFlight.has(workId)) return
    const runningAudit = kernel.listRuns({
      workId,
      kind: 'audit',
      statuses: ['running', 'queued'],
      limit: 5,
    })
    if (runningAudit.length > 0) return

    this.auditLaunchInFlight.add(workId)
    try {
      await this.launchIndependentReviewerAudit(kernel, work, resolvedExecRunId, snapshotKey)
    } finally {
      this.auditLaunchInFlight.delete(workId)
    }
  }

  private async launchIndependentReviewerAudit(
    kernel: WorkKernel,
    work: Work,
    reviewedRunId: RunId | null,
    snapshotKey: string,
    opts: { readonly reviewStage?: 'plan_review' | 'review' } = {},
  ): Promise<boolean> {
    const hostRuntime = this.options.hostRuntime
    if (!hostRuntime) return false

    const reviewStage: 'plan_review' | 'review' = opts.reviewStage ?? 'review'
    const isPlanReview = reviewStage === 'plan_review'
    const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
    let leaseId: string | null = null
    let auditCwd: string
    if (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0) {
      const acquired = await this.options.leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: work.id,
        mount,
        access: 'read_only',
        actor: 'system:reviewer',
      })
      leaseId = acquired.lease.id
      auditCwd = acquired.lease.checkoutPath || mount.rootPath
    } else if (kernel.store.dataDir !== ':memory:') {
      const scratchDir = join(kernel.store.dataDir, 'scratch')
      mkdirSync(scratchDir, { recursive: true })
      auditCwd = scratchDir
    } else {
      auditCwd = this.options.fallbackCwd ?? process.cwd()
    }

    let createdSessionId: string | null = null
    let auditRun: Run | null = null
    try {
      const created = await hostRuntime.createSession({
        cwd: auditCwd,
        roleId: 'reviewer',
        title: isPlanReview ? `[审查] 规格评审 · ${work.title}` : `[审查] ${work.title}`,
        workId: work.id,
      })
      createdSessionId = created.sessionId

      let supersededReason: string | null = null
      auditRun = kernel.store.transaction(() => {
        const latestWork = kernel.getWork(work.id)
        if (!latestWork || latestWork.status !== reviewStage) {
          supersededReason = `status_drifted:${latestWork?.status ?? 'missing'}`
          return null
        }
        if (isPlanReview && this.computeSpecSnapshotKey(kernel, latestWork) !== snapshotKey) {
          supersededReason = 'spec_snapshot_drifted'
          return null
        }
        const concurrentAudit = kernel
          .listRuns({ workId: work.id, kind: 'audit', statuses: ['running'], limit: 5 })
          .some((r) => (r.stage ?? 'review') === reviewStage)
        if (concurrentAudit) {
          supersededReason = 'concurrent_audit_exists'
          return null
        }
        const started = kernel.startRun({
          workId: work.id,
          kind: 'audit',
          executorId: `audit:reviewer:${createdSessionId!}`,
          status: 'running',
          leaseId: leaseId as never,
          stage: reviewStage,
          summary: isPlanReview
            ? 'Independent read-only spec review'
            : 'Independent read-only machine review',
        })
        kernel.bindSessionToWork(createdSessionId!, work.id, {
          runId: started.id,
          mode: 'ask_only',
          actor: 'system:reviewer',
        })
        return started
      })

      if (!auditRun) {
        if (leaseId) {
          try {
            kernel.releaseLease(leaseId as never, {
              actor: 'system:reviewer',
              metadata: { reason: supersededReason ?? 'audit_launch_superseded' },
            })
          } catch {
            // Best-effort cleanup.
          }
        }
        if (createdSessionId) {
          try {
            kernel.unbindSessionFromWork(createdSessionId, { actor: 'system:reviewer' })
          } catch {
            // Best-effort cleanup of session subscription created during createSession.
          }
          if (typeof hostRuntime.cancelSession === 'function') {
            await hostRuntime.cancelSession({ sessionId: createdSessionId }).catch(() => {})
          }
          if (typeof hostRuntime.archiveSession === 'function') {
            await hostRuntime
              .archiveSession({ sessionId: createdSessionId, stopActivity: true })
              .catch(() => {})
          }
          this.pruneSessionTracking(createdSessionId)
        }
        return false
      }

      this.auditMetaByRunId.set(auditRun.id, {
        workId: work.id,
        reviewedRunId,
        snapshotKey,
        leaseId,
        sessionId: createdSessionId,
        reviewStage,
      })

      const live: WorkLiveExecutionDto = {
        state: 'auditing',
        runId: auditRun.id,
        sessionId: createdSessionId,
        roleId: 'reviewer',
        stage: reviewStage,
        stopReason: null,
        summary: isPlanReview
          ? '独立 reviewer 正在审查架构规格'
          : '独立只读 reviewer 正在审查产出',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.options.eventBus.publish({
        kind: 'run_updated',
        workId: work.id,
        runId: auditRun.id,
        sessionId: createdSessionId,
        projectKey: work.projectKey,
        payload: { status: 'running', kind: 'audit', reviewStage, liveExecution: live },
      })

      if (typeof hostRuntime.sendSystemExecutionTurn === 'function') {
        await hostRuntime.sendSystemExecutionTurn(createdSessionId, {
          kind: 'work_snapshot',
          workId: work.id,
          noticeLabel: isPlanReview ? '独立规格审查' : '独立验收',
          noticeDetail: isPlanReview
            ? `独立只读审查事项 ${work.id} 架构规格`
            : `独立只读审查事项 ${work.id}`,
        })
      } else {
        const prompt = isPlanReview
          ? [
              `请以独立只读审查者（reviewer）身份盲审事项 ${work.id}「${work.title}」的架构规格。`,
              '调用 work_recall 读取完整 L3 规格，核对真实代码文件路径/符号、ADR 边界、数据库迁移与并发安全性、故障模式及验证命令可执行性。',
              '客观技术硬伤请提交 verdict="changes_requested"，涉及产品取舍分歧请提交 verdict="ambiguous"，可执行定稿请提交 verdict="approved"，统一调用 work_signal(op="report_artifact", artifactKind="review", verdict=..., summary=..., l2={envelopeKind:"review_brief_v2",...})。',
            ].join('\n')
          : [
              `请以独立只读审查者（reviewer）身份审查事项 ${work.id}「${work.title}」的当前产出与变更。`,
              '检查正确性、边界条件、验收标准与证据完整性。',
              '请调用 work_signal(op="report_artifact", artifactKind="review", verdict="approved"|"changes_requested"|"ambiguous", summary=...) 提交结构化结论。',
            ].join('\n')
        await hostRuntime.sendPrompt({
          sessionId: createdSessionId,
          text: prompt,
          mode: 'send',
        })
      }
      return true
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      if (auditRun) {
        this.auditMetaByRunId.delete(auditRun.id)
        this.pruneSettledRunTracking(auditRun.id)
        try {
          kernel.updateRun(auditRun.id, {
            status: 'failed',
            stopReason: 'error',
            stage: reviewStage,
            summary: `audit_launch_failed: ${errMsg.slice(0, 240)}`,
          })
        } catch {
          // Best-effort run fail.
        }
      }
      if (leaseId) {
        try {
          kernel.releaseLease(leaseId as never, {
            actor: 'system:reviewer',
            metadata: { reason: 'audit_launch_failed' },
          })
        } catch {
          // Best-effort cleanup.
        }
      }
      if (createdSessionId) {
        try {
          kernel.unbindSessionFromWork(createdSessionId, { actor: 'system:reviewer' })
        } catch {
          // Best-effort cleanup.
        }
        if (typeof hostRuntime.archiveSession === 'function') {
          await hostRuntime
            .archiveSession({ sessionId: createdSessionId, stopActivity: true })
            .catch(() => {})
        }
        this.pruneSessionTracking(createdSessionId)
      }
      const latestAfterError = kernel.getWork(work.id)
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: auditRun?.id ?? reviewedRunId,
        sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
        roleId: 'reviewer',
        stage: reviewStage,
        stopReason: 'error',
        summary: isPlanReview
          ? `自动规格审查启动失败，已转为人工评审定稿：${errMsg.slice(0, 200)}`
          : `自动审查启动失败，已转为人工验收：${errMsg.slice(0, 200)}`,
        updatedAt: this.clock.nowIso(),
      }
      if (latestAfterError && latestAfterError.status === reviewStage) {
        this.setLiveExecution(work.id, live)
      }
      if (auditRun) {
        this.options.eventBus.publish({
          kind: 'run_updated',
          workId: work.id,
          runId: auditRun.id,
          sessionId: createdSessionId,
          projectKey: work.projectKey,
          payload: {
            status: 'failed',
            kind: 'audit',
            reviewStage,
            stopReason: 'error',
            liveExecution: live,
          },
        })
      }
      if (isPlanReview) {
        this.options.eventBus.publish({
          kind: 'decision_queue_updated',
          workId: work.id,
          projectKey: work.projectKey,
          payload: { reason: 'spec_audit_launch_failed', liveExecution: live },
        })
      }
      return false
    }
  }

  private async handleAuditRunCompleted(
    kernel: WorkKernel,
    work: Work,
    sessionId: string,
    auditRun: Run,
  ): Promise<void> {
    const meta = this.auditMetaByRunId.get(auditRun.id)
    this.auditMetaByRunId.delete(auditRun.id)
    this.pruneSettledRunTracking(auditRun.id)

    const recentWorkEvents = kernel
      .listEvents({ workId: work.id, order: 'desc', limit: 20 })
      .filter((ev) => (ev.runId !== null ? ev.runId === auditRun.id : ev.ts >= auditRun.startedAt))
    const reportArtifactEvent = recentWorkEvents.find(
      (ev) => ev.type === 'signal.report_artifact',
    )
    const sessionEvents = await this.fetchRecentSessionEvents(sessionId)
    if (this.isRunParkedForDrain(kernel, auditRun.id)) {
      return
    }
    const assistantText = sessionEvents
      .filter(isAssistantMessageEvent)
      .map(extractTextFromSessionEvent)
      .filter(Boolean)
      .join('\n')

    const reportedArtifactId =
      typeof reportArtifactEvent?.payload.artifactId === 'string'
        ? reportArtifactEvent.payload.artifactId
        : null
    const reportedArtifact = reportedArtifactId
      ? (kernel.repo.getArtifact(reportedArtifactId as never) ?? null)
      : null
    const reportedEnvelope = reportedArtifact
      ? parseWorkArtifactL2Envelope(reportedArtifact.l2Detail)
      : null
    const reportedReviewBrief = isReviewBriefEnvelope(reportedEnvelope) ? reportedEnvelope : null
    let reportedContent = ''
    if (reportedArtifact) {
      try {
        reportedContent =
          kernel.store.readCasBlob(reportedArtifact.contentHash, { maxBytes: 128 * 1024 })
            ?.content ?? ''
      } catch {
        reportedContent = ''
      }
    }

    const explicitVerdictRaw =
      typeof reportArtifactEvent?.payload.verdict === 'string'
        ? reportArtifactEvent.payload.verdict.trim().toLowerCase()
        : reportedReviewBrief?.verdict ?? ''
    const verdict: ParsedReviewVerdict =
      explicitVerdictRaw === 'changes_requested' || explicitVerdictRaw === 'rejected'
        ? 'changes_requested'
        : explicitVerdictRaw === 'approved' || explicitVerdictRaw === 'okay'
          ? 'approved'
          : explicitVerdictRaw === 'ambiguous'
            ? 'ambiguous'
            : parseReviewVerdict(assistantText || reportedArtifact?.l1Summary || reportedContent)

    const rawSummaryText =
      (typeof reportArtifactEvent?.payload.summary === 'string' &&
        reportArtifactEvent.payload.summary.trim()) ||
      reportedArtifact?.l1Summary?.trim() ||
      assistantText.trim().slice(0, 400) ||
      (verdict === 'approved'
        ? '独立机器审查通过 (OKAY)'
        : verdict === 'changes_requested'
          ? '独立机器审查发现需要修改项 (CHANGES_REQUESTED)'
          : '独立机器审查结论不明确，请人工验收')
    const normalizedL1Summary =
      normalizeWorkL1Summary(rawSummaryText, 100) ||
      (verdict === 'approved'
        ? '独立机器审查通过'
        : verdict === 'changes_requested'
          ? '独立机器审查发现需修改项'
          : '独立机器审查结论待人工复核')

    const reviewStage: 'plan_review' | 'review' =
      meta?.reviewStage ??
      (auditRun.stage === 'plan_review' || work.status === 'plan_review'
        ? 'plan_review'
        : 'review')
    const isPlanReview = reviewStage === 'plan_review'
    const reviewPhase = isPlanReview ? 'plan_review' : 'delivery_review'

    const reviewedRunId =
      meta?.reviewedRunId ??
      kernel
        .listRuns({ workId: work.id, kind: 'execute', limit: 20 })
        .find((r) => !r.executorId.startsWith('delegation:'))?.id ??
      kernel.listRuns({ workId: work.id, kind: 'execute', limit: 1 })[0]?.id ??
      (work.traits.researchOnly === true
        ? (kernel
            .listRuns({ workId: work.id, kind: 'ask', limit: 20 })
            .find((r) => !r.executorId.startsWith('delegation:'))?.id ??
          kernel.listRuns({ workId: work.id, kind: 'ask', limit: 1 })[0]?.id)
        : null) ??
      null
    const snapshotKey =
      meta?.snapshotKey ??
      (isPlanReview
        ? this.computeSpecSnapshotKey(kernel, work)
        : this.computeReviewSnapshotKey(kernel, work.id, reviewedRunId))

    const mergedL2Detail: Record<string, unknown> = reportedReviewBrief
      ? {
          ...reportedArtifact!.l2Detail,
          envelopeKind: reportedReviewBrief.envelopeKind,
          reviewPhase,
          verdict,
          snapshotKey,
          reviewedRunId,
          reviewerSessionId: sessionId,
        }
      : {
          ...(reportedArtifact?.l2Detail ?? {}),
          reviewPhase,
          verdict,
          snapshotKey,
          reviewedRunId,
          reviewerSessionId: sessionId,
          findings: (reportedContent || assistantText || rawSummaryText).slice(0, 2000),
        }

    const reviewArtifact = kernel.recordArtifact({
      workId: work.id,
      runId: auditRun.id,
      kind: 'review',
      title:
        reportedArtifact?.title?.trim() ||
        (isPlanReview
          ? verdict === 'approved'
            ? '规格审查报告：通过'
            : verdict === 'changes_requested'
              ? '规格审查报告：需修补'
              : '规格审查报告：需人工澄清'
          : verdict === 'approved'
            ? '机器审查报告：通过'
            : verdict === 'changes_requested'
              ? '机器审查报告：需返工'
              : '机器审查报告：需人工复核'),
      content: reportedContent || assistantText || rawSummaryText,
      l1Summary: normalizedL1Summary,
      l2Detail: mergedL2Detail,
      stage: reviewStage,
      originRoleId: 'reviewer',
      mimeType: 'text/markdown',
      encoding: 'utf8',
      sourceRef: `audit-review:${auditRun.id}`,
      actor: 'system:reviewer',
    })
    if (reportedArtifact && reportedArtifact.id !== reviewArtifact.id) {
      try {
        kernel.repo.updateArtifactFreshness(reportedArtifact.id, 'superseded')
      } catch {
        // Best-effort dedup of unlinked reported review card.
      }
    }

    kernel.updateRun(auditRun.id, {
      status: 'completed',
      stopReason: 'completed',
      stage: reviewStage,
      summary: `${reviewStage}:${verdict}`,
    })

    const leaseToRelease = meta?.leaseId ?? auditRun.leaseId
    if (leaseToRelease) {
      try {
        kernel.releaseLease(leaseToRelease as never, {
          actor: 'system:reviewer',
          metadata: { reason: 'audit_completed' },
        })
      } catch {
        // Best-effort lease release.
      }
    }

    // D2: Keep reviewer session permanently bound to its Work (`mode: 'ask_only'`) so it
    // never leaks into standalone/unmatched sidebar buckets; only prune transient cursor state.
    this.pruneSessionTracking(sessionId)

    this.options.eventBus.publish({
      kind: 'run_updated',
      workId: work.id,
      runId: auditRun.id,
      sessionId,
      projectKey: work.projectKey,
      payload: {
        status: 'completed',
        kind: 'audit',
        reviewStage,
        verdict,
        reviewArtifactId: reviewArtifact.id,
      },
    })

    const freshWork = kernel.getWork(work.id)
    if (isPlanReview) {
      if (freshWork?.status === 'plan_review') {
        await this.evaluateWorkInPlanReview(kernel, work.id, reviewedRunId)
      }
    } else if (freshWork?.status === 'review') {
      await this.evaluateWorkInReview(kernel, work.id, reviewedRunId)
    }
  }

  private async selectExecutionSessionForRework(
    kernel: WorkKernel,
    work: Work,
  ): Promise<string | null> {
    const workId = work.id
    const allowResearchExplorer = work.traits.researchOnly === true
    const activeSubs = kernel.listSubscriptions({
      workId,
      channelId: METIS_SESSION_CHANNEL_ID,
      activeOnly: true,
    })
    const latestExecRun =
      kernel
        .listRuns({ workId, kind: 'execute', limit: 20 })
        .find((r) => !r.executorId.startsWith('delegation:')) ??
      (allowResearchExplorer
        ? kernel
            .listRuns({ workId, kind: 'ask', limit: 20 })
            .find((r) => !r.executorId.startsWith('delegation:'))
        : undefined) ??
      null
    const preferredSessionId = resolveWorkerSessionIdForRun(latestExecRun)

    const rankSub = (sid: string): number => {
      if (preferredSessionId && sid === preferredSessionId) return 0
      const roleId = this.options.sessionPolicyRegistry?.getSessionBinding(sid)?.roleId
      if (roleId === 'orchestrator') return 1
      return 2
    }
    const orderedSubs = [...activeSubs].sort(
      (a, b) => rankSub(a.threadKey.trim()) - rankSub(b.threadKey.trim()),
    )

    for (const sub of orderedSubs) {
      if (!allowResearchExplorer && sub.mode === 'ask_only') continue
      const sid = sub.threadKey.trim()
      if (!sid) continue
      const binding = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
      if (
        binding?.origin === 'subagent' ||
        binding?.origin === 'sidecar' ||
        Boolean(binding?.parentSessionId) ||
        binding?.subagentMode === 'one-shot'
      ) {
        continue
      }
      const bindingArchetype = this.resolveRoleArchetype(binding?.roleId)
      if (bindingArchetype === 'reviewer' || bindingArchetype === 'planner') continue
      const isReadOnlyRole = this.isReadOnlyRoleId(binding?.roleId)
      if (!allowResearchExplorer && isReadOnlyRole) {
        continue
      }
      if (sub.runId) {
        const subRun = kernel.getRun(sub.runId)
        if (subRun && (subRun.kind === 'audit' || subRun.executorId.startsWith('delegation:'))) {
          continue
        }
        if (!allowResearchExplorer && subRun && subRun.kind === 'ask') continue
      }
      const summary = await this.inspectSessionSummary(sid)
      if (
        summary?.archived ||
        summary?.origin === 'subagent' ||
        summary?.origin === 'sidecar' ||
        Boolean(summary?.parentSessionId) ||
        summary?.subagentMode === 'one-shot'
      ) {
        continue
      }
      return sid
    }
    return null
  }

  private async handleReviewChangesRequested(
    kernel: WorkKernel,
    work: Work,
    reviewArtifact: Artifact,
  ): Promise<void> {
    const reworkCount =
      typeof work.traits.autoReworkCount === 'number' && Number.isFinite(work.traits.autoReworkCount)
        ? work.traits.autoReworkCount
        : 0

    if (reworkCount >= this.maxAutoRework || work.autonomy === 'off') {
      kernel.appendEvent({
        workId: work.id,
        actor: 'system:reviewer',
        type: 'friction.recorded',
        payload: {
          category: 'auto_rework_limit_reached',
          reason: `已达到自动返工上限 (${this.maxAutoRework})，保留在待验收阶段等待人类决策`,
          autoReworkCount: reworkCount,
          reviewArtifactId: reviewArtifact.id,
        },
      })
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: reviewArtifact.runId,
        sessionId: this.resolvePrimaryNonAuditWorkSessionId(kernel, work.id),
        roleId: 'reviewer',
        stage: 'review',
        stopReason: 'ready_for_review',
        summary: `已达自动返工上限 (${this.maxAutoRework})，请人工介入`,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: work.id,
        projectKey: work.projectKey,
        payload: {
          reason: 'auto_rework_limit_reached',
          autoReworkCount: reworkCount,
          liveExecution: live,
        },
      })
      return
    }

    if (this.drainPaused) {
      this.markDeferredReviewEvalForDrain(kernel, work)
      return
    }

    const parsedBrief = parseWorkArtifactL2Envelope(reviewArtifact.l2Detail)
    const findings =
      isReviewBriefEnvelope(parsedBrief) && parsedBrief.findings.length > 0
        ? parsedBrief.findings
            .map((f) => {
              const loc = f.location ? ` (${f.location})` : ''
              const violated = f.violatedRef ? ` [${f.violatedRef}]` : ''
              const fix = f.fix ? ` -> ${f.fix}` : ''
              return `[${f.severity.toUpperCase()}]${violated}${loc} ${f.title}: ${f.scenario}${fix}`
            })
            .join('\n')
        : typeof reviewArtifact.l2Detail.findings === 'string' &&
            reviewArtifact.l2Detail.findings.trim()
          ? reviewArtifact.l2Detail.findings.trim()
          : reviewArtifact.l1Summary

    const targetSessionId = await this.selectExecutionSessionForRework(kernel, work)
    if (this.drainPaused) {
      this.markDeferredReviewEvalForDrain(kernel, work)
      return
    }
    const canSendToExisting = Boolean(
      targetSessionId &&
        (this.options.hostRuntime?.sendSystemExecutionTurn || this.options.hostRuntime?.sendPrompt),
    )
    const canDispatchFresh = Boolean(!canSendToExisting && this.options.hostRuntime)

    if (!canSendToExisting && !canDispatchFresh) {
      const live: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: reviewArtifact.runId,
        sessionId: null,
        roleId: 'reviewer',
        stage: 'review',
        stopReason: 'error',
        summary: '未找到可执行返工会话，无法自动返工，请人工处理',
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(work.id, live)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: work.id,
        projectKey: work.projectKey,
        work,
        payload: { reason: 'auto_rework_no_runner', liveExecution: live },
      })
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: work.id,
        projectKey: work.projectKey,
        payload: { reason: 'auto_rework_no_runner', liveExecution: live },
      })
      return
    }

    const nextReworkCount = reworkCount + 1

    if (canSendToExisting && targetSessionId && this.options.hostRuntime) {
      let updatedWork = kernel.updateWork(work.id, {
        mergeTraits: { autoReworkCount: nextReworkCount, autoPassedByReview: null },
        actor: 'system:reviewer',
      })
      updatedWork = kernel.transitionWork(updatedWork.id, 'active', {
        reason: `auto_rework:${nextReworkCount}/${this.maxAutoRework}`,
        actor: 'system:reviewer',
      }).work

      const isResearchWork = updatedWork.traits.researchOnly === true
      const activeWriteLease = isResearchWork
        ? null
        : kernel.findActiveWriteLeaseForWork(updatedWork.id)
      this.clearObservedToolProofs(kernel, updatedWork.id, 'active', activeWriteLease)
      const reworkRun = kernel.startRun({
        workId: updatedWork.id,
        kind: isResearchWork ? 'ask' : 'execute',
        executorId: `session:${targetSessionId}`,
        status: 'running',
        leaseId: activeWriteLease?.id ?? null,
        stage: 'active',
        summary: `auto_rework:${nextReworkCount}/${this.maxAutoRework}`,
      })
      kernel.bindSessionToWork(targetSessionId, updatedWork.id, {
        runId: reworkRun.id,
        mode: isResearchWork ? 'ask_only' : 'direct',
        actor: 'system:reviewer',
      })

      if (!isResearchWork) {
        const checkoutPath =
          activeWriteLease?.checkoutPath ??
          this.resolveCheckoutPathForRun(kernel, updatedWork, reworkRun)
        if (checkoutPath && (!activeWriteLease || activeWriteLease.isolationKind === 'none')) {
          const existingInitial = readInPlaceLeaseInitialBaseline(activeWriteLease)
          if (existingInitial) {
            // Preserve immutable pre-work baseline across rework rounds so round-1 edits
            // are NEVER mistaken for pre-existing dirty files!
            this.recordInPlaceBaseline(reworkRun.id, existingInitial)
          } else {
            const baseline = await captureInPlaceGitBaseline(checkoutPath).catch(() => null)
            if (baseline) {
              this.recordInPlaceBaseline(reworkRun.id, baseline)
              if (activeWriteLease) {
                kernel.updateLeaseMetadata(activeWriteLease.id, {
                  initialBaselineSnapshot: baseline,
                  baselineSnapshot: baseline,
                })
              }
            }
          }
        }
      }

      const findingLines = findings
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, 6)

      try {
        if (typeof this.options.hostRuntime.sendSystemExecutionTurn === 'function') {
          await this.options.hostRuntime.sendSystemExecutionTurn(targetSessionId, {
            kind: 'review_feedback',
            workId: updatedWork.id,
            fromStage: 'review',
            transitionReason: `auto_rework:${nextReworkCount}/${this.maxAutoRework}`,
            reviewFeedback: {
              round: nextReworkCount,
              maxRounds: this.maxAutoRework,
              reviewArtifactId: reviewArtifact.id,
              verdict: 'changes_requested',
              summary: reviewArtifact.l1Summary || findings.slice(0, 180),
              findings: findingLines,
            },
          })
        } else {
          await this.options.hostRuntime.sendPrompt({
            sessionId: targetSessionId,
            text: `独立审查发现了阻塞问题（第 ${nextReworkCount}/${this.maxAutoRework} 次自动返工），请针对以下意见修复并重新验证：\n\n${findings}`,
            mode: 'send',
          })
        }
      } catch (reworkErr) {
        const errMsg = reworkErr instanceof Error ? reworkErr.message : String(reworkErr)
        const failSummary = `自动返工派发失败：${errMsg.slice(0, 200)}`
        kernel.updateRun(reworkRun.id, {
          status: 'failed',
          stopReason: 'error',
          stage: 'review',
          summary: failSummary,
        })
        this.pruneSettledRunTracking(reworkRun.id)
        const restoredWork = kernel.transitionWork(updatedWork.id, 'review', {
          reason: 'auto_rework_send_failed',
          actor: 'system:reviewer',
        }).work
        const failLive: WorkLiveExecutionDto = {
          state: 'awaiting_human',
          runId: reworkRun.id,
          sessionId: targetSessionId,
          roleId: 'reviewer',
          stage: 'review',
          stopReason: 'error',
          summary: failSummary,
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(restoredWork.id, failLive)
        this.publishRunAndWork(restoredWork, reworkRun.id, targetSessionId, 'failed', 'error', failLive, true)
        return
      }

      const live: WorkLiveExecutionDto = {
        state: 'running',
        runId: reworkRun.id,
        sessionId: targetSessionId,
        roleId:
          this.options.sessionPolicyRegistry?.getSessionBinding(targetSessionId)?.roleId ?? null,
        stage: 'active',
        stopReason: null,
        summary: `自动返工 (${nextReworkCount}/${this.maxAutoRework})`,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWork.id, live)
      this.options.eventBus.publish({
        kind: 'run_updated',
        workId: updatedWork.id,
        runId: reworkRun.id,
        sessionId: targetSessionId,
        projectKey: updatedWork.projectKey,
        payload: { status: 'running', liveExecution: live },
      })
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: updatedWork.id,
        runId: reworkRun.id,
        sessionId: targetSessionId,
        projectKey: updatedWork.projectKey,
        work: updatedWork,
        payload: {
          reason: 'auto_rework_triggered',
          autoReworkCount: nextReworkCount,
          reviewArtifactId: reviewArtifact.id,
          liveExecution: live,
        },
      })
      return
    }

    // No live write-capable execute session bound -> dispatch a fresh execute session, or restore to `review` on failure.
    let updatedWork = kernel.updateWork(work.id, {
      mergeTraits: {
        autoReworkCount: nextReworkCount,
        lastReviewFindings: findings.slice(0, 1000),
      },
      actor: 'system:reviewer',
    })
    try {
      await this.options.dispatchWorkForAutopilot(updatedWork)
      updatedWork = kernel.requireWork(work.id)
      const latestSessionId = this.resolvePrimaryNonAuditWorkSessionId(kernel, updatedWork.id)
      const live: WorkLiveExecutionDto = {
        state: 'running',
        runId: kernel.listRuns({ workId: updatedWork.id, kind: 'execute', limit: 1 })[0]?.id ?? null,
        sessionId: latestSessionId,
        roleId: 'orchestrator',
        stage: updatedWork.status,
        stopReason: null,
        summary: `自动返工 (${nextReworkCount}/${this.maxAutoRework})`,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(updatedWork.id, live)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: updatedWork.id,
        sessionId: latestSessionId,
        projectKey: updatedWork.projectKey,
        work: updatedWork,
        payload: {
          reason: 'auto_rework_triggered',
          autoReworkCount: nextReworkCount,
          reviewArtifactId: reviewArtifact.id,
          liveExecution: live,
        },
      })
    } catch (dispatchErr) {
      const errMsg = dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr)
      const freshWork = kernel.getWork(work.id)
      const restoredWork =
        freshWork && freshWork.status !== 'review'
          ? kernel.transitionWork(work.id, 'review', {
              reason: 'auto_rework_dispatch_failed',
              actor: 'system:reviewer',
            }).work
          : (freshWork ?? updatedWork)
      const failSummary = `自动返工创建执行会话失败：${errMsg.slice(0, 200)}`
      const failLive: WorkLiveExecutionDto = {
        state: 'awaiting_human',
        runId: reviewArtifact.runId,
        sessionId: null,
        roleId: 'reviewer',
        stage: 'review',
        stopReason: 'error',
        summary: failSummary,
        updatedAt: this.clock.nowIso(),
      }
      this.setLiveExecution(restoredWork.id, failLive)
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: restoredWork.id,
        projectKey: restoredWork.projectKey,
        work: restoredWork,
        payload: { reason: 'auto_rework_dispatch_failed', stopReason: 'error', liveExecution: failLive },
      })
      this.options.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: restoredWork.id,
        projectKey: restoredWork.projectKey,
        payload: { reason: 'auto_rework_dispatch_failed', stopReason: 'error', liveExecution: failLive },
      })
    }
  }

  /**
   * Auto-pass ANY qualifying Work item (`review -> done`) once independent read-only
   * `reviewer` approves and all outputs & safety guardrails pass (removing the old
   * `plannedChild`-only restriction), release clean managed leases, unlock downstream
   * works, schedule debounced Autopilot frontier tick, and roll up parent Epics.
   */
  async tryAutoPassAndParentRollup(kernel: WorkKernel, workId: WorkId): Promise<boolean> {
    return this.tryFastTrackAndParentRollup(kernel, workId)
  }

  async tryFastTrackAndParentRollup(kernel: WorkKernel, workId: WorkId): Promise<boolean> {
    const work = kernel.getWork(workId)
    if (!work || work.status !== 'review') return false
    if (work.autonomy === 'off') return false

    const resolvedExecRun =
      kernel
        .listRuns({ workId: work.id, kind: 'execute', limit: 20 })
        .find((r) => !r.executorId.startsWith('delegation:')) ??
      kernel.listRuns({ workId: work.id, kind: 'execute', limit: 1 })[0] ??
      (work.traits.researchOnly === true
        ? (kernel
            .listRuns({ workId: work.id, kind: 'ask', limit: 20 })
            .find((r) => !r.executorId.startsWith('delegation:')) ??
          kernel.listRuns({ workId: work.id, kind: 'ask', limit: 1 })[0])
        : null) ??
      null
    const resolvedExecRunId = resolvedExecRun?.id ?? null
    const workerSessionId = resolveWorkerSessionIdForRun(resolvedExecRun)
    const snapshotKey = this.computeReviewSnapshotKey(kernel, work.id, resolvedExecRunId)

    const checkoutPath = this.resolveCheckoutPathForRun(
      kernel,
      work,
      resolvedExecRun ?? ({
        id: 'run_none' as RunId,
        workId: work.id,
        kind: work.traits.researchOnly === true ? 'ask' : 'execute',
        executorId: '',
        status: 'completed',
        inputsDelivered: 0,
        inputsRead: 0,
        spawnsUsed: 0,
        contextWatermark: 0,
        summary: '',
        leaseId: null,
        stopReason: null,
        stage: null,
        startedAt: work.updatedAt,
        endedAt: work.updatedAt,
      }),
    )
    const missingOutputs = this.findMissingExpectedOutputs(kernel, work, checkoutPath)
    if (missingOutputs.length > 0) return false

    const artifacts = kernel.listArtifacts({ workId: work.id, freshness: 'fresh', limit: 100 })
    const reviewArtifacts = artifacts.filter((art) => art.kind === 'review')
    const carriedOverReview = this.findCarriedOverApprovedReview(
      kernel,
      work,
      reviewArtifacts,
      workerSessionId,
    )
    const hasPassingReview =
      carriedOverReview !== null ||
      reviewArtifacts.some((art) => {
        if (
          !isValidIndependentMachineReview(art, {
            resolvedExecRunId,
            workerSessionId,
            snapshotKey,
            resolveRoleArchetype: (rid) => this.resolveRoleArchetype(rid),
          })
        ) {
          return false
        }
        const rawVerdict =
          typeof art.l2Detail.verdict === 'string'
            ? art.l2Detail.verdict.trim().toLowerCase()
            : ''
        const verdict: ParsedReviewVerdict =
          rawVerdict === 'approved' || rawVerdict === 'okay'
            ? 'approved'
            : rawVerdict === 'changes_requested' || rawVerdict === 'rejected'
              ? 'changes_requested'
              : rawVerdict === 'ambiguous'
                ? 'ambiguous'
                : parseReviewVerdict(art.l1Summary)
        return verdict === 'approved'
      })
    const hasPassingProof = artifacts.some((art) => {
      if (!isExplicitPassingProofArtifact(art)) return false
      if (!resolvedExecRun) return true
      return art.runId === resolvedExecRun.id || art.createdAt >= resolvedExecRun.startedAt
    })
    const latestDiff = artifacts.find((art) => art.kind === 'diff')
    const diffFilesChanged =
      typeof latestDiff?.l2Detail.filesChanged === 'number' ? latestDiff.l2Detail.filesChanged : 0
    const atomicTierVerifiedFastTrack =
      work.sizingTier === 'atomic' && hasPassingProof && diffFilesChanged <= 5
    const legacyPlannedChildProofOnly =
      work.traits.plannedChild === true && !this.autoReviewEnabled && hasPassingProof
    if (!hasPassingReview && !legacyPlannedChildProofOnly && !atomicTierVerifiedFastTrack) {
      return false
    }

    const card = kernel.buildWorkCard(work.id)
    if (
      card.l1.risk === 'high' ||
      card.l1.risk === 'critical' ||
      !card.l1.reversible ||
      card.l1.intentionalFriction
    ) {
      return false
    }

    if (hasPassingReview) {
      kernel.updateWork(work.id, {
        mergeTraits: { autoPassedByReview: true },
        actor: 'system:auto_pass',
      })
    }

    const integrationQueue = this.getIntegrationQueue()
    // Never finalize or release leases for an unmerged Work while host is draining (F1):
    // leave it cleanly in `review` so post-restart R0 0-Token boot recovery lands it safely.
    if (this.drainPaused || integrationQueue?.isDrainPaused()) {
      return false
    }
    if (integrationQueue) {
      const landed = await integrationQueue.enqueueLanding(kernel, work.id, {
        actor: hasPassingReview ? 'system:auto_pass' : 'system:fast_track',
        reason: hasPassingReview ? 'independent_review_approved' : 'planned_child_verified_fast_track',
        inPlaceMode: 'auto',
      })
      if (landed.deferredForDrain) {
        return false
      }
      if (landed.integration.outcome !== 'passthrough') {
        if (
          landed.integration.outcome === 'landed' ||
          landed.integration.outcome === 'kept_branch' ||
          landed.integration.outcome === 'committed_in_place'
        ) {
          if (landed.unlockedWorks.length > 0) {
            this.scheduleFrontierTick()
          }
          await this.checkParentRollup(kernel, work.id)
        }
        // Any non-passthrough Refinery / in_place landing outcome (`landed`, `kept_branch`,
        // `committed_in_place`, `awaiting_landing`, `merge_conflict`, `rebase_triggered`,
        // `attribution_triggered`) has ALREADY persisted traits/status, updated `liveExecution`,
        // and published `work_upserted`. Return `true` so callers stop without clobbering
        // `liveExecution` or spawning a concurrent reviewer audit!
        return true
      }
    }

    const transitioned = kernel.store.transaction(() => {
      if (work.traits.inPlaceApprovedReviewCarryover !== undefined) {
        kernel.updateWork(work.id, {
          mergeTraits: { inPlaceApprovedReviewCarryover: null },
          actor: hasPassingReview ? 'system:auto_pass' : 'system:fast_track',
        })
      }
      return kernel.transitionWork(work.id, 'done', {
        reason: hasPassingReview ? 'independent_review_approved' : 'planned_child_verified_fast_track',
        actor: hasPassingReview ? 'system:auto_pass' : 'system:fast_track',
      })
    })
    this.clearWorkLiveState(work.id)

    await this.options.leaseCoordinator
      .releaseWorkLeases(kernel, work.id, {
        cleanupIfClean: true,
        actor: hasPassingReview ? 'system:auto_pass' : 'system:fast_track',
        reason: hasPassingReview ? 'independent_review_approved' : 'fast_track_done',
      })
      .catch(() => {})

    this.options.eventBus.publish({
      kind: 'work_upserted',
      workId: transitioned.work.id,
      projectKey: transitioned.work.projectKey,
      work: transitioned.work,
      payload: {
        reason: hasPassingReview ? 'independent_review_approved' : 'fast_track_done',
        unlockedCount: transitioned.unlockedWorks.length,
      },
    })

    for (const unlocked of transitioned.unlockedWorks) {
      this.options.eventBus.publish({
        kind: 'work_upserted',
        workId: unlocked.id,
        projectKey: unlocked.projectKey,
        work: unlocked,
        payload: { reason: 'unlocked_by_upstream', upstreamWorkId: work.id },
      })
    }

    if (transitioned.unlockedWorks.length > 0) {
      this.scheduleFrontierTick()
    }

    await this.checkParentRollup(kernel, work.id)
    return true
  }

  /**
   * When a child Work reaches a terminal status, check all direct parents:
   * if `allChildrenTerminal` is true and the parent is still `active` or `ready`,
   * auto-advance the parent Epic to `'review'`.
   */
  async checkParentRollup(kernel: WorkKernel, childWorkId: WorkId): Promise<readonly Work[]> {
    const rolledUp: Work[] = []
    const parents = kernel.repo.getDirectParents(childWorkId)
    for (const parent of parents) {
      if (parent.status !== 'active' && parent.status !== 'ready') continue
      const progress = kernel.getParentProgress(parent.id)
      if (progress.total > 0 && progress.allChildrenTerminal) {
        const updatedParent = kernel.transitionWork(parent.id, 'review', {
          reason: 'all_children_terminal',
          actor: 'system:rollup',
        }).work
        rolledUp.push(updatedParent)
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: updatedParent.id,
          projectKey: updatedParent.projectKey,
          work: updatedParent,
          payload: { reason: 'parent_rollup_review', progress },
        })
        this.options.eventBus.publish({
          kind: 'decision_queue_updated',
          workId: updatedParent.id,
          projectKey: updatedParent.projectKey,
          payload: { reason: 'parent_rollup_review' },
        })
      }
    }
    return rolledUp
  }

  // -------------------------------------------------------------------------
  // Boot-Time Graded Self-Healing (R0–R3) & Crash-Loop Circuit Breaker
  // -------------------------------------------------------------------------

  private parseHostRestartRecoveryTrait(work: Work): WorkHostRestartRecoveryTrait | null {
    const raw = work.traits.hostRestartRecovery
    if (!raw || typeof raw !== 'object') return null
    const rec = raw as Record<string, unknown>
    const consecutiveRestarts =
      typeof rec.consecutiveRestarts === 'number' &&
      Number.isFinite(rec.consecutiveRestarts) &&
      rec.consecutiveRestarts >= 0
        ? Math.floor(rec.consecutiveRestarts)
        : 0
    const lastCrashAtMs =
      typeof rec.lastCrashAtMs === 'number' && Number.isFinite(rec.lastCrashAtMs)
        ? rec.lastCrashAtMs
        : 0
    const lastRecoveryAtMs =
      typeof rec.lastRecoveryAtMs === 'number' && Number.isFinite(rec.lastRecoveryAtMs)
        ? rec.lastRecoveryAtMs
        : 0
    const lastCause = rec.lastCause === 'planned_drain' ? 'planned_drain' : 'crash'
    return {
      consecutiveRestarts,
      lastCrashAtMs,
      lastRecoveryAtMs,
      lastCause,
      ...(rec.circuitTripped === true ? { circuitTripped: true } : {}),
    }
  }

  private resetHostRestartCrashCounterIfNeeded(
    kernel: WorkKernel,
    work: Work,
    actor: string,
  ): Work {
    const trait = this.parseHostRestartRecoveryTrait(work)
    if (!trait || (trait.consecutiveRestarts === 0 && !trait.circuitTripped)) {
      return work
    }
    try {
      return kernel.updateWork(work.id, {
        mergeTraits: {
          hostRestartRecovery: {
            ...trait,
            consecutiveRestarts: 0,
            circuitTripped: false,
          },
        },
        actor,
      })
    } catch {
      return work
    }
  }

  private async captureRecoveryWorkspaceDirtySummary(
    kernel: WorkKernel,
    work: Work,
    primaryRun: Run | null,
  ): Promise<string | undefined> {
    const activeLease =
      (primaryRun?.leaseId ? kernel.getLease(primaryRun.leaseId) : null) ??
      kernel.findActiveWriteLeaseForWork(work.id) ??
      kernel.listLeases({ workId: work.id, status: 'active', limit: 4 })[0] ??
      null
    const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
    const checkoutPath =
      (activeLease?.checkoutPath && activeLease.checkoutPath.trim().length > 0
        ? activeLease.checkoutPath.trim()
        : null) ??
      (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0
        ? mount.rootPath.trim()
        : null)
    if (!checkoutPath) return undefined

    if (typeof this.options.captureWorkspaceDirtySummary === 'function') {
      try {
        return await this.options.captureWorkspaceDirtySummary(work, checkoutPath)
      } catch {
        return undefined
      }
    }

    if (!isInitializedGitCheckout(checkoutPath)) {
      return undefined
    }

    try {
      const files = await Promise.race([
        listGitCheckoutModifiedFiles(checkoutPath),
        new Promise<readonly string[]>((resolveTimeout) => {
          const t = setTimeout(() => resolveTimeout([]), 2_000)
          t.unref?.()
        }),
      ])
      if (files.length === 0) return 'Working tree clean (no modified/untracked files).'
      const scoped =
        work.status === 'shaping'
          ? files.filter(
              (f) => f.startsWith('.metis/plans/') || f.startsWith('docs/'),
            )
          : files
      const chosen = scoped.length > 0 ? scoped : files
      const shown = chosen.slice(0, 25)
      const suffix =
        chosen.length > shown.length ? `\n... (+${chosen.length - shown.length} more files)` : ''
      return `${shown.join('\n')}${suffix}`
    } catch {
      return undefined
    }
  }

  private async resolveRecoverableSessionId(
    kernel: WorkKernel,
    work: Work,
    candidates: readonly BootRecoveryCandidate[],
    delegations: readonly BootRecoveryDelegationOutcome[],
    liveSessionById: ReadonlyMap<string, HostSessionSummary>,
  ): Promise<string | null> {
    const auditSessionIds = new Set<string>()
    for (const auditRun of kernel.listRuns({ workId: work.id, kind: 'audit', limit: 50 })) {
      if (auditRun.executorId.startsWith('audit:reviewer:')) {
        const auditSid = auditRun.executorId.slice('audit:reviewer:'.length).trim()
        if (auditSid) auditSessionIds.add(auditSid)
      }
    }

    const isUsable = async (sid: string | null | undefined): Promise<boolean> => {
      if (!sid) return false
      if (auditSessionIds.has(sid)) return false
      const policy = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
      const cached = liveSessionById.get(sid)
      const inspected = cached ?? (await this.inspectSessionSummary(sid))
      if (!inspected || inspected.archived) return false
      const origin = inspected.origin ?? policy?.origin
      if (origin === 'subagent' || origin === 'sidecar' || Boolean(inspected.parentSessionId)) {
        return false
      }
      const effectiveRoleId = policy?.roleId ?? inspected.roleId ?? null
      if (
        effectiveRoleId === 'reviewer' ||
        this.resolveRoleArchetype(effectiveRoleId) === 'reviewer'
      ) {
        return false
      }
      return true
    }

    for (const candidate of candidates) {
      if (candidate.executorKind === 'session' && (await isUsable(candidate.boundSessionId))) {
        return candidate.boundSessionId!
      }
    }
    for (const child of delegations) {
      if (await isUsable(child.parentSessionId)) {
        return child.parentSessionId!
      }
    }

    const subs = kernel.listSubscriptions({
      workId: work.id,
      channelId: METIS_SESSION_CHANNEL_ID,
      activeOnly: true,
    })
    const eligibleBoundSids: string[] = []
    for (const sub of subs) {
      const sid = sub.threadKey.trim()
      if (!sid) continue
      if (auditSessionIds.has(sid)) continue
      if (work.traits.researchOnly !== true && sub.mode === 'ask_only') continue
      const policy = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
      const sess = liveSessionById.get(sid)
      const origin = sess?.origin ?? policy?.origin
      if (origin === 'subagent' || origin === 'sidecar' || Boolean(sess?.parentSessionId)) {
        continue
      }
      const effectiveRoleId = policy?.roleId ?? sess?.roleId ?? null
      if (
        effectiveRoleId === 'reviewer' ||
        this.resolveRoleArchetype(effectiveRoleId) === 'reviewer'
      ) {
        continue
      }
      eligibleBoundSids.push(sid)
    }
    if (eligibleBoundSids.length > 0 && typeof this.options.resolvePrimarySessionId === 'function') {
      const primary = this.options.resolvePrimarySessionId(
        eligibleBoundSids,
        liveSessionById,
        liveSessionById,
      )
      if (await isUsable(primary)) return primary!
    }
    for (const sid of eligibleBoundSids) {
      if (await isUsable(sid)) return sid
    }
    return null
  }

  /**
   * Execute R0–R3 graded boot self-healing after server startup:
   * - R0: 0-Token re-enqueue of approved `review` works into `WorkIntegrationQueue`
   * - R1: Zero-write-risk auto-relaunch of interrupted independent `reviewer` audits & read-only `explorer` works
   * - R2: Original-session forensic reconciliation resume for `active` (`orchestrator`),
   *       actively-running `shaping` (`planner`, with Beat 1 guard), and idle parents whose
   *       async `delegation:*` children were interrupted
   * - R3: Crash-loop circuit breaker (>= 2 consecutive crashes within 10 min -> `awaiting_human`),
   *       while `planned_drain` NEVER increments crash counters (Invariant I3)
   */
  async executeBootRecovery(
    kernel: WorkKernel,
    input: {
      readonly candidates: readonly BootRecoveryCandidate[]
      readonly delegationOutcomes: readonly BootRecoveryDelegationOutcome[]
    },
  ): Promise<BootRecoveryResult> {
    this.reloadPersistedRuntimeState()

    let reconciledRuns = input.delegationOutcomes.length
    let recoveredWorks = 0
    let circuitBrokenWorks = 0
    let r0Enqueued = 0
    let r1Relaunched = 0
    let r2Resumed = 0

    if (this.disposed) {
      return {
        reconciledRuns,
        recoveredWorks,
        circuitBrokenWorks,
        r0Enqueued,
        r1Relaunched,
        r2Resumed,
      }
    }

    const candidatesByWorkId = new Map<WorkId, BootRecoveryCandidate[]>()
    for (const candidate of input.candidates) {
      const list = candidatesByWorkId.get(candidate.workId) ?? []
      list.push(candidate)
      candidatesByWorkId.set(candidate.workId, list)
    }

    const delegationsByWorkId = new Map<WorkId, BootRecoveryDelegationOutcome[]>()
    for (const outcome of input.delegationOutcomes) {
      if (!outcome.workId) continue
      const list = delegationsByWorkId.get(outcome.workId) ?? []
      list.push(outcome)
      delegationsByWorkId.set(outcome.workId, list)
    }

    const liveSessionById = new Map<string, HostSessionSummary>()
    if (typeof this.options.hostRuntime?.listSessions === 'function') {
      const listed = await this.options.hostRuntime
        .listSessions()
        .catch(() => ({ sessions: [] as readonly HostSessionSummary[] }))
      for (const s of listed.sessions ?? []) {
        liveSessionById.set(s.sessionId, s)
      }
    }

    // Step 1 (R0 + F20 drain-deferred review/rework handoff):
    // 0-Token landing queue recovery for approved `review` works without awaiting_landing,
    // plus resuming `evaluateWorkInReview()` for short turns that completed `active -> review`
    // or `review(changes_requested)` during the 25s drain window.
    const reviewWorks = kernel.listWorks({ statuses: ['review'], limit: 200 })
    const r0HandledWorkIds = new Set<WorkId>()
    for (const reviewWork of reviewWorks) {
      if (this.disposed) break
      if (parseWorkAwaitingLandingTrait(reviewWork.traits.awaitingLanding) !== null) {
        continue
      }
      const hasLiveRunningRun = kernel
        .listRuns({ workId: reviewWork.id, statuses: ['running'], limit: 10 })
        .some(
          (r) =>
            !candidatesByWorkId.get(reviewWork.id)?.some((c) => c.run.id === r.id) &&
            !r.executorId.startsWith('delegation:'),
        )
      if (hasLiveRunningRun) continue

      const landedOrEnqueued = await this.tryFastTrackAndParentRollup(kernel, reviewWork.id).catch(
        () => false,
      )
      if (landedOrEnqueued) {
        this.clearDeferredReviewEvalForDrain(kernel, reviewWork, 'system:boot_recovery')
        r0Enqueued += 1
        recoveredWorks += 1
        r0HandledWorkIds.add(reviewWork.id)
        continue
      }

      // F20: Resume drain-deferred review/rework evaluation ONLY for works without interrupted
      // candidates/delegations (preserving R3 crash-loop breaker for crashed audits).
      if (
        candidatesByWorkId.has(reviewWork.id) ||
        delegationsByWorkId.has(reviewWork.id) ||
        reviewWork.traits.integrationConflict != null ||
        reviewWork.autonomy === 'off'
      ) {
        continue
      }
      const restartTrait = this.parseHostRestartRecoveryTrait(reviewWork)
      if (restartTrait?.circuitTripped === true) {
        continue
      }

      const hasExplicitDeferredFlag = reviewWork.traits.deferredReviewEvalForDrain === true
      let hasUnreviewedReadyExec = false
      if (!hasExplicitDeferredFlag && this.autoReviewEnabled && this.options.hostRuntime) {
        const latestExec =
          kernel
            .listRuns({ workId: reviewWork.id, kind: 'execute', limit: 20 })
            .find((r) => !r.executorId.startsWith('delegation:')) ??
          (reviewWork.traits.researchOnly === true
            ? kernel
                .listRuns({ workId: reviewWork.id, kind: 'ask', limit: 20 })
                .find((r) => !r.executorId.startsWith('delegation:'))
            : undefined) ??
          null
        if (
          latestExec &&
          latestExec.status === 'completed' &&
          latestExec.stopReason === 'ready_for_review'
        ) {
          const workerSessionId = resolveWorkerSessionIdForRun(latestExec)
          const snapshotKey = this.computeReviewSnapshotKey(kernel, reviewWork.id, latestExec.id)
          const freshReviews = kernel.listArtifacts({
            workId: reviewWork.id,
            kinds: ['review'],
            freshness: 'fresh',
            limit: 20,
          })
          const hasMatchingReview = Boolean(
            freshReviews.find((art) =>
              isValidIndependentMachineReview(art, {
                resolvedExecRunId: latestExec.id,
                workerSessionId,
                snapshotKey,
                resolveRoleArchetype: (rid) => this.resolveRoleArchetype(rid),
              }),
            ) ?? this.findCarriedOverApprovedReview(kernel, reviewWork, freshReviews, workerSessionId),
          )
          const hasAuditAfterExec = kernel
            .listRuns({ workId: reviewWork.id, kind: 'audit', limit: 10 })
            .some((audit) => audit.startedAt >= (latestExec.endedAt ?? latestExec.startedAt))
          hasUnreviewedReadyExec = !hasMatchingReview && !hasAuditAfterExec
        }
      }

      if (hasExplicitDeferredFlag || hasUnreviewedReadyExec) {
        if (hasExplicitDeferredFlag) {
          this.clearDeferredReviewEvalForDrain(kernel, reviewWork, 'system:boot_recovery')
        }
        const beforeRunCount = kernel.listRuns({ workId: reviewWork.id, limit: 50 }).length
        const beforeStatus = kernel.getWork(reviewWork.id)?.status
        await this.evaluateWorkInReview(kernel, reviewWork.id).catch(() => {})
        const afterRunCount = kernel.listRuns({ workId: reviewWork.id, limit: 50 }).length
        const afterStatus = kernel.getWork(reviewWork.id)?.status
        if (afterRunCount > beforeRunCount || afterStatus !== beforeStatus) {
          r1Relaunched += 1
          recoveredWorks += 1
          r0HandledWorkIds.add(reviewWork.id)
        }
      }
    }

    // Step 1b: Resume drain-deferred `plan_review` evaluations (F20 parity for D1).
    const planReviewWorks = kernel.listWorks({ statuses: ['plan_review'], limit: 200 })
    for (const planWork of planReviewWorks) {
      if (this.disposed) break
      if (planWork.traits.deferredReviewEvalForDrain !== true) continue
      if (candidatesByWorkId.has(planWork.id) || delegationsByWorkId.has(planWork.id)) {
        continue
      }
      const restartTrait = this.parseHostRestartRecoveryTrait(planWork)
      if (restartTrait?.circuitTripped === true) continue
      const hasLiveRunningRun = kernel
        .listRuns({ workId: planWork.id, statuses: ['running'], limit: 10 })
        .some((r) => !r.executorId.startsWith('delegation:'))
      if (hasLiveRunningRun) continue

      this.clearDeferredReviewEvalForDrain(kernel, planWork, 'system:boot_recovery')
      const beforeRunCount = kernel.listRuns({ workId: planWork.id, limit: 50 }).length
      const beforeStatus = kernel.getWork(planWork.id)?.status
      await this.evaluateWorkInPlanReview(kernel, planWork.id).catch(() => {})
      const afterRunCount = kernel.listRuns({ workId: planWork.id, limit: 50 }).length
      const afterStatus = kernel.getWork(planWork.id)?.status
      if (afterRunCount > beforeRunCount || afterStatus !== beforeStatus) {
        r1Relaunched += 1
        recoveredWorks += 1
        r0HandledWorkIds.add(planWork.id)
      }
    }

    // Step 2–4: Process all Works that have interrupted main runs or interrupted delegation children.
    const affectedWorkIds = new Set<WorkId>([
      ...candidatesByWorkId.keys(),
      ...delegationsByWorkId.keys(),
    ])

    const nowMs = this.clock.nowMs()

    for (const workId of affectedWorkIds) {
      if (this.disposed) break
      const workCandidates = candidatesByWorkId.get(workId) ?? []
      const workDelegations = delegationsByWorkId.get(workId) ?? []

      const closeCandidateRuns = (
        status: 'failed' | 'rotated',
        stopReason: WorkStopReason,
        summary: string,
      ): void => {
        for (const candidate of workCandidates) {
          if (this.options.isRunProtected?.(candidate.run.id)) continue
          this.auditMetaByRunId.delete(candidate.run.id)
          const fresh = kernel.getRun(candidate.run.id)
          if (!fresh || (fresh.status !== 'running' && fresh.status !== 'parked')) {
            continue
          }
          let updated = false
          kernel.store.transaction(() => {
            if (this.options.isRunProtected?.(candidate.run.id)) return
            const locked = kernel.getRun(candidate.run.id)
            if (!locked || (locked.status !== 'running' && locked.status !== 'parked')) return
            kernel.updateRun(candidate.run.id, {
              status,
              stopReason,
              summary,
            })
            if (locked.leaseId) {
              try {
                const lease = kernel.repo.getLease(locked.leaseId)
                if (lease && lease.status === 'active' && lease.access === 'read_only') {
                  kernel.releaseLease(locked.leaseId, {
                    actor: 'system:boot_recovery',
                    metadata: { reason: stopReason },
                  })
                }
              } catch {
                // Best-effort read-only audit lease release on boot recovery (never releases read_write leases).
              }
            }
            kernel.appendEvent({
              workId: candidate.workId,
              runId: candidate.run.id,
              actor: 'system:boot_recovery',
              type: 'run.reconciled',
              payload: {
                reason: stopReason,
                cause: candidate.cause,
                previousExecutorId: candidate.run.executorId,
              },
            })
            updated = true
          })
          if (!updated) continue
          reconciledRuns += 1
          this.options.eventBus.publish({
            kind: 'run_updated',
            workId: candidate.workId,
            runId: candidate.run.id,
            payload: { status, stopReason },
          })
        }
      }

      const work = kernel.getWork(workId)
      if (!work || isTerminalWorkStatus(work.status) || r0HandledWorkIds.has(workId)) {
        closeCandidateRuns('failed', 'host_restart_interrupted', 'host_restart_interrupted')
        continue
      }

      const hasCrash =
        workCandidates.some((c) => c.cause === 'crash') ||
        workDelegations.some((d) => d.cause === 'crash')
      const cause: 'planned_drain' | 'crash' = hasCrash ? 'crash' : 'planned_drain'
      const closedStatus: 'failed' | 'rotated' =
        cause === 'planned_drain' ? 'rotated' : 'failed'
      const closedStopReason: WorkStopReason =
        cause === 'planned_drain' ? 'host_draining_parked' : 'host_restart_interrupted'

      const primaryCandidate =
        workCandidates.find((c) => c.executorKind === 'session') ??
        workCandidates.find((c) => c.executorKind === 'audit') ??
        workCandidates[0] ??
        null

      if (
        (work.status !== 'review' &&
          work.status !== 'plan_review' &&
          work.status !== 'active' &&
          work.status !== 'shaping') ||
        (workDelegations.length === 0 &&
          workCandidates.length > 0 &&
          workCandidates.every((c) => c.executorKind === 'other'))
      ) {
        closeCandidateRuns(closedStatus, closedStopReason, closedStopReason)
        continue
      }

      // Crash-loop circuit breaker (Invariant I3: planned_drain NEVER increments consecutiveRestarts).
      const prevTrait = this.parseHostRestartRecoveryTrait(work)
      let crashAttempt = prevTrait?.consecutiveRestarts ?? 0
      let circuitTripped = false
      if (cause === 'crash') {
        const withinWindow =
          prevTrait !== null &&
          prevTrait.lastCrashAtMs > 0 &&
          nowMs - prevTrait.lastCrashAtMs <= CRASH_RECOVERY_WINDOW_MS
        crashAttempt = withinWindow ? prevTrait.consecutiveRestarts + 1 : 1
        circuitTripped = crashAttempt >= MAX_CONSECUTIVE_CRASH_RECOVERIES
        kernel.updateWork(work.id, {
          mergeTraits: {
            hostRestartRecovery: {
              consecutiveRestarts: crashAttempt,
              lastCrashAtMs: nowMs,
              lastRecoveryAtMs: nowMs,
              lastCause: 'crash',
              circuitTripped,
            } satisfies WorkHostRestartRecoveryTrait,
          },
          actor: 'system:boot_recovery',
        })
      } else {
        kernel.updateWork(work.id, {
          mergeTraits: {
            hostRestartRecovery: {
              consecutiveRestarts: prevTrait?.consecutiveRestarts ?? 0,
              lastCrashAtMs: prevTrait?.lastCrashAtMs ?? 0,
              lastRecoveryAtMs: nowMs,
              lastCause: 'planned_drain',
              circuitTripped: false,
            } satisfies WorkHostRestartRecoveryTrait,
          },
          actor: 'system:boot_recovery',
        })
      }

      if (circuitTripped) {
        closeCandidateRuns(
          'failed',
          'host_restart_interrupted',
          'Crash-loop circuit breaker tripped (>= 2 consecutive crashes within 10 min)',
        )
        const primarySessionId = await this.resolveRecoverableSessionId(
          kernel,
          work,
          workCandidates,
          workDelegations,
          liveSessionById,
        )
        const policyBinding = primarySessionId
          ? this.options.sessionPolicyRegistry?.getSessionBinding(primarySessionId)
          : undefined
        const summary =
          '该事项在 10 分钟内连续遭遇宿主异常重启，已自动暂停防死循环，请核实后手动继续'
        const live: WorkLiveExecutionDto = {
          state: 'awaiting_human',
          runId: primaryCandidate?.run.id ?? null,
          sessionId: primarySessionId,
          roleId: policyBinding?.roleId ?? null,
          stage: work.status,
          stopReason: 'host_restart_interrupted',
          summary,
          updatedAt: this.clock.nowIso(),
        }
        this.setLiveExecution(work.id, live)
        const latestWork = kernel.getWork(work.id) ?? work
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: latestWork.id,
          projectKey: latestWork.projectKey,
          work: latestWork,
          payload: {
            reason: 'host_restart_circuit_breaker',
            stopReason: 'host_restart_interrupted',
            liveExecution: live,
          },
        })
        this.options.eventBus.publish({
          kind: 'decision_queue_updated',
          workId: latestWork.id,
          projectKey: latestWork.projectKey,
          payload: {
            reason: 'host_restart_circuit_breaker',
            consecutiveRestarts: crashAttempt,
          },
        })
        if (primarySessionId) {
          await Promise.resolve(
            this.options.hostRuntime?.resumeSessionQueueAfterRecovery?.(primarySessionId, false),
          ).catch(() => {})
        }
        circuitBrokenWorks += 1
        continue
      }

      // R1: `review` stage with interrupted independent reviewer audit -> relaunch read-only reviewer.
      if (work.status === 'review') {
        closeCandidateRuns(
          closedStatus,
          closedStopReason,
          `boot_recovery_relaunch_review:${cause}`,
        )
        const hasAuditCandidate = workCandidates.some(
          (c) => c.executorKind === 'audit' || c.run.kind === 'audit',
        )
        if (hasAuditCandidate && this.autoReviewEnabled && this.options.hostRuntime) {
          const latestExecRun =
            kernel
              .listRuns({ workId: work.id, kind: 'execute', limit: 10 })
              .find((r) => !r.executorId.startsWith('delegation:')) ?? null
          const snapshotKey = this.computeReviewSnapshotKey(
            kernel,
            work.id,
            latestExecRun?.id ?? null,
          )
          const launched = await this.launchIndependentReviewerAudit(
            kernel,
            work,
            latestExecRun?.id ?? null,
            snapshotKey,
          ).catch(() => false)
          if (launched) {
            r1Relaunched += 1
            recoveredWorks += 1
          }
        }
        continue
      }

      // R1 (plan_review): interrupted independent spec audit -> relaunch read-only spec reviewer.
      // Interrupted planner spec-polish session falls through cleanly to R2 below.
      if (work.status === 'plan_review') {
        const hasAuditCandidate = workCandidates.some(
          (c) => c.executorKind === 'audit' || c.run.kind === 'audit',
        )
        if (hasAuditCandidate) {
          closeCandidateRuns(
            closedStatus,
            closedStopReason,
            `boot_recovery_relaunch_plan_review:${cause}`,
          )
          if (this.autoReviewEnabled && this.options.hostRuntime) {
            const beforeRunCount = kernel.listRuns({ workId: work.id, kind: 'audit', limit: 50 }).length
            await this.evaluateWorkInPlanReview(kernel, work.id).catch(() => {})
            const afterRunCount = kernel.listRuns({ workId: work.id, kind: 'audit', limit: 50 }).length
            if (afterRunCount > beforeRunCount) {
              r1Relaunched += 1
              recoveredWorks += 1
            }
          }
          continue
        }
      }

      // R1 (read-only explorer) & R2 (`active` orchestrator / `shaping` or `plan_review` running planner / async delegation parent).
      closeCandidateRuns(closedStatus, closedStopReason, `boot_recovery:${cause}`)

      const primarySessionId = await this.resolveRecoverableSessionId(
        kernel,
        work,
        workCandidates,
        workDelegations,
        liveSessionById,
      )
      const policyBinding = primarySessionId
        ? this.options.sessionPolicyRegistry?.getSessionBinding(primarySessionId)
        : undefined
      const roleId =
        policyBinding?.roleId ??
        (work.status === 'shaping' || work.status === 'plan_review' ? 'planner' : 'orchestrator')
      const archetype = this.resolveRoleArchetype(roleId)
      const isReadOnlyExplorer =
        archetype === 'explorer' || work.traits.researchOnly === true

      const workspaceDirtySummary = await this.captureRecoveryWorkspaceDirtySummary(
        kernel,
        work,
        primaryCandidate?.run ?? null,
      )
      const subagentOutcomes: SessionWorkRestartRecoverySubagentOutcome[] = workDelegations.map(
        (d) => ({
          childSessionId: d.childSessionId,
          roleId: d.roleId,
          ...(d.title ? { title: d.title } : {}),
          status: d.status,
          ...(d.excerpt ? { excerpt: d.excerpt } : {}),
        }),
      )

      if (
        primarySessionId &&
        typeof this.options.hostRuntime?.sendSystemExecutionTurn === 'function'
      ) {
        const leaseId =
          primaryCandidate?.run.leaseId ??
          kernel.findActiveWriteLeaseForWork(work.id)?.id ??
          null
        const recoveryRun = kernel.store.transaction(() => {
          const started = kernel.startRun({
            workId: work.id,
            kind: primaryCandidate?.run.kind ?? (isReadOnlyExplorer ? 'ask' : 'execute'),
            executorId: `session:${primarySessionId}`,
            status: 'running',
            leaseId: leaseId as never,
            stage: work.status,
            summary: `host_restart_recovery:${cause}`,
          })
          kernel.bindSessionToWork(primarySessionId, work.id, {
            runId: started.id,
            mode: isReadOnlyExplorer ? 'ask_only' : 'direct',
            actor: 'system:boot_recovery',
          })
          return started
        })
        this.recoveryRunIds.add(recoveryRun.id)
        this.options.onRecoveryRunStarted?.(recoveryRun.id)

        try {
          await this.options.hostRuntime.sendSystemExecutionTurn(primarySessionId, {
            kind: 'host_restart_recovery',
            workId: work.id,
            noticeLabel: cause === 'planned_drain' ? '重启续跑' : '崩溃自愈',
            noticeDetail:
              cause === 'planned_drain'
                ? '宿主优雅重启后自动续跑原会话'
                : '宿主异常重启后自动对账续跑原会话',
            restartRecovery: {
              cause,
              interruptedStage: work.status,
              previousRunId:
                primaryCandidate?.run.id ?? workDelegations[0]?.runId ?? recoveryRun.id,
              attempt: cause === 'crash' ? Math.max(1, crashAttempt) : 1,
              maxAttempts: MAX_CONSECUTIVE_CRASH_RECOVERIES,
              ...(workspaceDirtySummary ? { workspaceDirtySummary } : {}),
              ...(subagentOutcomes.length > 0 ? { subagentOutcomes } : {}),
              ...(work.status === 'shaping' ? { preserveShapingBeat1Guard: true } : {}),
            },
          })

          const liveState: WorkLiveExecutionState =
            work.status === 'shaping' ? 'discussing' : 'running'
          const live: WorkLiveExecutionDto = {
            state: liveState,
            runId: recoveryRun.id,
            sessionId: primarySessionId,
            roleId,
            stage: work.status,
            stopReason: null,
            summary:
              cause === 'planned_drain'
                ? '宿主优雅重启后已自动续跑'
                : '宿主重启后已自动恢复对账执行',
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(work.id, live)
          this.options.eventBus.publish({
            kind: 'run_updated',
            workId: work.id,
            runId: recoveryRun.id,
            sessionId: primarySessionId,
            projectKey: work.projectKey,
            payload: { status: 'running', reason: 'host_restart_recovery', liveExecution: live },
          })
          this.options.eventBus.publish({
            kind: 'work_upserted',
            workId: work.id,
            runId: recoveryRun.id,
            sessionId: primarySessionId,
            projectKey: work.projectKey,
            work: kernel.getWork(work.id) ?? work,
            payload: { reason: 'host_restart_recovery', liveExecution: live },
          })
          if (isReadOnlyExplorer) {
            r1Relaunched += 1
          } else {
            r2Resumed += 1
          }
          recoveredWorks += 1
        } catch (err) {
          this.recoveryRunIds.delete(recoveryRun.id)
          this.options.onRecoveryRunSettled?.(recoveryRun.id)
          const errMsg = err instanceof Error ? err.message : String(err)
          kernel.updateRun(recoveryRun.id, {
            status: 'failed',
            stopReason: 'host_restart_interrupted',
            summary: `host_restart_recovery_failed: ${errMsg.slice(0, 200)}`,
          })
          await Promise.resolve(
            this.options.hostRuntime?.resumeSessionQueueAfterRecovery?.(primarySessionId, false),
          ).catch(() => {})
          const live: WorkLiveExecutionDto = {
            state: 'awaiting_human',
            runId: recoveryRun.id,
            sessionId: primarySessionId,
            roleId,
            stage: work.status,
            stopReason: 'host_restart_interrupted',
            summary: `自动续跑失败：${errMsg.slice(0, 160)}`,
            updatedAt: this.clock.nowIso(),
          }
          this.setLiveExecution(work.id, live)
          this.options.eventBus.publish({
            kind: 'decision_queue_updated',
            workId: work.id,
            projectKey: work.projectKey,
            payload: { reason: 'host_restart_recovery_failed' },
          })
        }
      } else if (work.status === 'active') {
        const rolled = kernel.transitionWork(work.id, 'ready', {
          reason: closedStopReason,
          actor: 'system:boot_recovery',
        }).work
        this.options.eventBus.publish({
          kind: 'work_upserted',
          workId: rolled.id,
          projectKey: rolled.projectKey,
          work: rolled,
          payload: { reason: closedStopReason },
        })
        if (
          rolled.autonomy === 'auto' &&
          !this.autopilotPaused &&
          !this.drainPaused &&
          this.options.hostRuntime
        ) {
          try {
            await this.options.dispatchWorkForAutopilot(rolled)
            if (isReadOnlyExplorer) {
              r1Relaunched += 1
            } else {
              r2Resumed += 1
            }
            recoveredWorks += 1
          } catch {
            // Left safely in `ready` for manual or next frontier dispatch.
          }
        }
      }
    }

    // Step 5: Wake up Autopilot frontier scheduling if user has not paused Autopilot.
    if (!this.autopilotPaused && !this.drainPaused && !this.disposed) {
      this.scheduleFrontierTick(this.bootFrontierDelayMs)
    }

    return {
      reconciledRuns,
      recoveredWorks,
      circuitBrokenWorks,
      r0Enqueued,
      r1Relaunched,
      r2Resumed,
    }
  }
}
