import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  isMetisInternalControlPath,
  resolveMetisWorktreesDir,
} from '@metis/dsh-adapter'
import {
  ACTIVE_WORK_STATUSES,
  METIS_WORK_ROUTES,
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_FRESHNESS_VALUES,
  WORK_ARTIFACT_KINDS,
  WORK_ARTIFACT_LAYERS,
  WORK_AUTONOMY_LEVELS,
  WORK_CADENCES,
  WORK_CAPABILITY_PACK_IDS,
  WORK_CONFLICT_RESOLUTIONS,
  WORK_DECAYING_REVIEW_RATINGS,
  WORK_DISPATCH_ISOLATION_MODES,
  WORK_DISPATCH_ROLE_IDS,
  WORK_EDGE_KINDS,
  WORK_EDGE_SOURCES,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  WORK_MODEL_TIERS,
  WORK_SIZING_TIERS,
  WORK_STATUSES,
  WORK_TRIAGE_ACTIONS,
  WORK_WORKSPACE_DRIVER_KINDS,
  PROMPT_IMAGE_ATTACHMENT_LIMITS,
  formatExecutionContextEnvelope,
  formatSessionArtifactUri,
  formatWorkArtifactUri,
  isForbiddenWorkspaceMetisPath,
  isTerminalWorkStatus,
  normalizeMetisLogicalSlot,
  parseCapabilityPackId,
  parseMetisArtifactUri,
  parseMetisPromptImageAttachments,
  parseWorkActionType,
  parseWorkArtifactKind,
  parseWorkArtifactLayer,
  parseWorkAutonomyLevel,
  parseWorkAwaitingLandingTrait,
  parseWorkCadence,
  parseWorkConflictResolution,
  parseWorkDecayingReviewRating,
  parseWorkDispatchIsolationMode,
  parseWorkDispatchRoleId,
  parseWorkEdgeKind,
  parseWorkEdgeSource,
  parseWorkIntakeMode,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkModelTier,
  parseWorkSizingTier,
  parseWorkStatus,
  parseWorkTriageAction,
  parseWorkWorkspaceDriverKind,
  resolveMetisRoleArchetype,
  type MetisRoleArchetype,
  type BridgePendingActionDto,
  type BridgePendingInteractionDto,
  type BridgePendingPayloadDto,
  type HostDefaultModelResponse,
  type HostEnginesListResponse,
  type HostPendingPermissionSummary,
  type HostQuestionItem,
  type HostSessionSummary,
  type HostSessionWorkContextMeta,
  type HostSessionsListResponse,
  type MetisPromptImageAttachment,
  type MetisSessionArtifact,
  type SidecarAskRequest,
  type SidecarAskResponse,
  type SidecarCancelRequest,
  type SidecarCancelResponse,
  type SidecarEventsQuery,
  type SidecarEventsResponse,
  type SidecarMessageDto,
  type SidecarPromoteRequest,
  type SidecarPromoteResponse,
  type SidecarThreadDeleteResponse,
  type SidecarThreadDetailResponse,
  type SidecarThreadDto,
  type SidecarThreadsQuery,
  type SidecarThreadsResponse,
  type SidecarViewportHintDto,
  type WorkActionRequest,
  type WorkActionResponse,
  type WorkActionType,
  type WorkArtifactDto,
  type WorkArtifactId,
  type WorkArtifactKind,
  type WorkArtifactLayer,
  type WorkArtifactReadResponse,
  type WorkAskPromoteRequest,
  type WorkAskPromoteResponse,
  type WorkAskQuoteContextDto,
  type WorkAskRequest,
  type WorkContextPreviewDto,
  type WorkExecutionContextKind,
  type WorkStageReadyHintDto,
  type WorkAskResponse,
  type WorkAskStatusResponse,
  type WorkAutopilotResponse,
  type WorkAutopilotStatusDto,
  type WorkAutopilotUpdateRequest,
  type WorkBridgeClusterDto,
  type WorkBridgeFeedItemDto,
  type WorkBridgeNodeDto,
  type WorkBridgeResponse,
  type WorkBridgeSessionSummaryDto,
  type WorkBridgeSubagentSummaryDto,
  type WorkCoordinatorQuery,
  type WorkCoordinatorRequest,
  type WorkCoordinatorResponse,
  type WorkCreateRequest,
  type WorkCreateResponse,
  type WorkDecompositionProposalDto,
  type WorkDetailResponse,
  type WorkDigestResponse,
  type WorkDispatchIsolationMode,
  type WorkDispatchRequest,
  type WorkDispatchResponse,
  type WorkDispatchRoleId,
  type WorkEdgeDto,
  type WorkEdgeKind,
  type WorkEdgeMutateRequest,
  type WorkEdgeMutateResponse,
  type WorkErrorResponse,
  type WorkEventsResponse,
  type WorkEvolveRequest,
  type WorkEvolveResponse,
  type WorkExecutionLeaseDto,
  type WorkExpectedOutputDto,
  type WorkForkGuardCode,
  type WorkFrictionAckDto,
  type WorkGlassBoxCardDto,
  type WorkGraphResponse,
  type WorkGuardOverrideDto,
  type WorkHygieneResponse,
  type WorkId,
  type WorkIntakeTriageMetadataDto,
  type WorkStopReason,
  type WorkLensQuery,
  type WorkLensResponse,
  type WorkLifeCheckInRequest,
  type WorkLifeCheckInResponse,
  type WorkListResponse,
  type WorkMemoryHitDto,
  type WorkMountDto,
  type WorkMountRequest,
  type WorkMountResponse,
  type WorkPacksMutateRequest,
  type WorkPacksResponse,
  type WorkRealityAnchorDto,
  type WorkRecallResponse,
  type WorkRecordDto,
  type WorkRunId,
  type WorkSessionBindRequest,
  type WorkSessionBindResponse,
  type WorkStatus,
  type WorkStreamQuery,
  type WorkStreamResponse,
  type WorkTriageRequest,
  type WorkTriageResponse,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
  type WorkWorkspaceCapabilitiesDto,
  type WorkWorkspaceDriverKind,
} from '@metis/protocol'
import {
  METIS_SESSION_CHANNEL_ID,
  WorkDispatcher,
  WorkKernel,
  WorkKernelError,
  assertPathWithinRoot,
  canonicalizePathWithAncestors,
  compileSessionWorkContext,
  createWorkDispatcher,
  createWorkKernel,
  createWorkMcpServer,
  deriveWorkAcceptanceChecks,
  getWorkMcpToolDefinitions,
  isCoordinatorRun,
  type AnchorVerifier,
  type ArtifactId,
  type Clock,
  type EdgeKind,
  type ExecutorEvent,
  type ExecutorMessage,
  type ExecutorPort,
  type ExecutorRole,
  type ExecutorRunHandle,
  type ExecutorStartRequest,
  type IdGen,
  type IntakeClassifier,
  type IntakeMatchSummary,
  type LeaseId,
  type McpToolDefinition,
  type McpVerb,
  type ResolvedArtifactFilePayload,
  type RouterBatchItem,
  type RunId,
  type RunKind,
  type SidecarMessage,
  type SidecarThread,
  type SidecarThreadId,
  type SubscriptionMode,
  type Work,
  type WorkEdge,
  type WorkEvent,
  type WorkId as KernelWorkId,
  type WorkMcpRole,
  type WorkToolPolicySpec,
  type WorkspaceMount,
} from '@metis/work-core'
import type { DefaultModelStore } from './default-model-store.ts'
import { EnvSettingsStore } from './env-settings.ts'
import {
  FastDecisionError,
  MAX_DECISION_TIMEOUT_MS,
  type FastAskHistoryMessage,
  type FastDecisionPort,
  type FastIntakeClassifyResult,
} from './fast-decision-service.ts'
import {
  HostRuntimeError,
  type HostExecutionContextNotice,
  type HostSystemExecutionTurnInput,
  type PreparedTurnExecutionContext,
  type WorkSessionExecutionBridge,
} from './host-runtime.ts'
import type { HostLifecycleCoordinator } from './host-lifecycle-coordinator.ts'
import {
  appendNixProfileFallbackPaths,
  expandHostCwd,
  resolveHostCommandEnv,
} from './host-runtime-env.ts'
import type {
  DelegationChildLifecycleEvent,
  DelegationWorkBinderLike,
} from './metis-delegation-service.ts'
import {
  MetisFileArtifactStoreError,
  validateWorkspaceOutputPath,
  type MetisFileArtifactStore,
} from './metis-file-artifact-store.ts'
import { validateDeliverableCompliance } from './artifact-compliance.ts'
import { resolveCanonicalPath } from './permission-policy.ts'
import { ProjectEnvResolver } from './project-env-resolver.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type { SessionEventBus } from './session-event-bus.ts'
import type {
  MetisSessionPolicyRegistry,
  SessionPolicyBinding,
  SessionWorkDeliveryCursor,
} from './session-policy-registry.ts'
import { resolveWorkToolPolicyForMetisRole } from './work-tool-policy.ts'
import {
  WorkArtifactBridge,
  type WorkArtifactBridgeOptions,
  isBinaryWorkArtifact,
} from './work-artifact-bridge.ts'
import {
  applyIntakeDependsOnInTx,
  buildIntakeShapingSuggestions,
  extractSmartIntakeTitle,
  handleProposeSplitSignal,
  handleReportBlockerSignal,
  materializeSplit,
  normalizeDecompositionProposalPayload,
  notifyDownstreamOnCompost,
  overrideBlock,
} from './work-auto-deps.ts'
import { SidecarStreamHub, WorkHostEventBus } from './work-event-bus.ts'
import {
  MetisHostExecutorDriver,
  createMetisHostExecutorDriver,
  type MetisHostDshSessionPolicy,
  type MetisHostRuntimeLike,
} from './work-executor-driver.ts'
import {
  captureInPlaceGitBaseline,
  updateInPlaceLeaseAttributionState,
  WorkLeaseCoordinator,
  type WorkLeaseGitServiceLike,
} from './work-leases.ts'
import {
  WorkInPlaceCommitError,
  WorkIntegrationQueue,
  type VerifyContractDriftContext,
} from './work-integration-queue.ts'
import {
  WorkLifecycleReactor,
  type BootRecoveryCandidate,
  type BootRecoveryDelegationOutcome,
  type BootRecoveryResult,
  type ReactorTimerFunctions,
} from './work-reactor.ts'

/** Dedicated 2 MiB JSON request body cap for Metis Work OS HTTP routes. */
export const MAX_WORK_HTTP_BODY_BYTES = 2 * 1024 * 1024
/** Larger body cap reserved for multimodal Work routes (dispatch / sidecar ask), matching the host runtime prompt budget. */
export const MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES = 20 * 1024 * 1024

export interface WorkRouteDef {
  readonly path: string
  readonly methods: readonly string[]
  /** Optional per-route body cap override (defaults to MAX_WORK_HTTP_BODY_BYTES). */
  readonly maxBodyBytes?: number
}

/** Exact static route table & allowed methods for Metis Work OS (32 routes). */
export const METIS_WORK_ROUTE_DEFS: readonly WorkRouteDef[] = [
  { path: METIS_WORK_ROUTES.digest, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.items, methods: ['GET', 'POST'] },
  { path: METIS_WORK_ROUTES.item, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.itemUpdate, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.action, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.graph, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.edges, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.artifact, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.events, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.ask, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.askStatus, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.askPromote, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.hygiene, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.mount, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.recall, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.lens, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.checkin, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.evolve, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.bridge, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.bind, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.coordinator, methods: ['GET', 'POST'] },
  { path: METIS_WORK_ROUTES.packs, methods: ['GET', 'POST'] },
  { path: METIS_WORK_ROUTES.stream, methods: ['GET'] },
  {
    path: METIS_WORK_ROUTES.dispatch,
    methods: ['POST'],
    maxBodyBytes: MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
  },
  { path: METIS_WORK_ROUTES.triage, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.sidecarThreads, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.sidecarThread, methods: ['GET', 'DELETE'] },
  {
    path: METIS_WORK_ROUTES.sidecarAsk,
    methods: ['POST'],
    maxBodyBytes: MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
  },
  { path: METIS_WORK_ROUTES.sidecarCancel, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.sidecarEvents, methods: ['GET'] },
  { path: METIS_WORK_ROUTES.sidecarPromote, methods: ['POST'] },
  { path: METIS_WORK_ROUTES.autopilot, methods: ['GET', 'POST'] },
]

export interface MetisWorkHostRuntimeLike extends MetisHostRuntimeLike {
  listEngines?(): Promise<HostEnginesListResponse>
  listSessions?(): Promise<HostSessionsListResponse>
  getSessionSummary?(sessionId: string): Promise<HostSessionSummary | null>
  getDefaultModelConfig?(): HostDefaultModelResponse
  deleteSession?(req: { readonly sessionId: string; readonly force?: boolean }): Promise<unknown>
  cancelSessionForDrain?(sessionId: string): Promise<unknown>
  resumeSessionQueueAfterRecovery?(
    sessionId: string,
    recoveredOk: boolean,
  ): Promise<boolean> | boolean
  sendSystemExecutionTurn?(
    sessionId: string,
    input: HostSystemExecutionTurnInput,
  ): Promise<unknown>
  emitArtifactUpdate?(sessionId: string, artifacts: readonly MetisSessionArtifact[]): void
}

export type MetisWorkWorkspaceGitServiceLike = WorkLeaseGitServiceLike

export interface SidecarAskRunnerContext {
  readonly thread: SidecarThreadDto
  readonly question: string
  readonly attachments?: readonly MetisPromptImageAttachment[]
  readonly viewportHint: SidecarViewportHintDto | null
  readonly turnId: string
  readonly assistantMessageId: string
  readonly signal: AbortSignal
  readonly pushDelta: (delta: string) => void
}

export type SidecarAskRunner = (
  ctx: SidecarAskRunnerContext,
) => Promise<{ readonly contentMd: string; readonly modelLabel?: string }>

export interface ContractTypecheckExecOptions {
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}

export interface ContractTypecheckExecResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  readonly errorMessage?: string
}

export type ContractTypecheckExecutor = (
  cmd: string,
  args: readonly string[],
  options: ContractTypecheckExecOptions,
) => Promise<ContractTypecheckExecResult>

const CONTRACT_DRIFT_STRIPPED_ENV_KEYS = [
  'DIRENV_DIR',
  'DIRENV_FILE',
  'DIRENV_WATCHES',
  'DIRENV_DIFF',
  'PWD',
] as const

export interface ResolveContractDriftCommandEnvOptions {
  readonly checkoutPath: string
  readonly repoRoot?: string
  readonly envSettingsStore?: Pick<EnvSettingsStore, 'getSettings'>
  readonly projectEnvResolver?: Pick<ProjectEnvResolver, 'resolveProjectEnv'>
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly userShellPathResolver?: () => Promise<string | undefined>
  readonly pathExists?: (candidate: string) => boolean
}

function readNormalizedEnvPath(env: NodeJS.ProcessEnv): string | undefined {
  if (typeof env.PATH === 'string') return env.PATH
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH' && typeof env[k] === 'string')
  return key ? env[key] : undefined
}

function writeNormalizedEnvPath(env: NodeJS.ProcessEnv, value: string): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && key !== 'PATH') {
      delete env[key]
    }
  }
  env.PATH = value
}

/**
 * Resolve the subprocess environment for Refinery `verifyContractDrift` (`typecheck`).
 *
 * Layered resolution guarantees NixOS / direnv / custom shell toolchains work for both
 * real linked Git worktrees (`<METIS_HOME>/worktrees/<repo>/<slug>` or external) and
 * synthetic test checkouts while preserving fail-closed Tamper Guard enforcement:
 * 1. User configured login shell `PATH` (`MetisEnvSettings.shell`) + tail-appended POSIX Nix profile paths;
 * 2. `ProjectEnvResolver.resolveProjectEnv({ cwd: checkoutPath, baseEnv })` (which natively
 *    handles managed/external linked Git worktree `.envrc` inheritance + SHA-256 Tamper Guard);
 * 3. Only when `!direnvActive && !direnvBlocked` and a distinct `repoRoot` is provided
 *    (e.g. non-linked synthetic checkout), fall back to `resolveProjectEnv({ cwd: repoRoot, baseEnv })`;
 *    when `direnvBlocked === true`, strictly refuse to bypass the Tamper Guard;
 * 4. Strip directory-coupled `DIRENV_*` & `PWD` keys so `typecheck` strictly targets `cwd: checkoutPath`.
 */
export async function resolveContractDriftCommandEnv(
  options: ResolveContractDriftCommandEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform
  const settings = options.envSettingsStore?.getSettings()
  const rawShellOverride = settings?.shell?.trim()
  const shellOverride =
    rawShellOverride && rawShellOverride.toLowerCase() !== 'auto'
      ? rawShellOverride
      : undefined

  // Seed POSIX Nix Profile fallback paths onto `baseEnv` BEFORE probing login shell PATH
  // so bare `MetisEnvSettings.shell` names (e.g. `'zsh'` or `'fish'`) can be located under
  // minimal NixOS `systemd --user` daemons without losing user login shell PATH entries.
  const seededBaseEnv: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  const seededBasePath = appendNixProfileFallbackPaths(readNormalizedEnvPath(seededBaseEnv), {
    platform,
    homeDir: options.homeDir,
    env: seededBaseEnv,
    pathExists: options.pathExists,
  })
  if (seededBasePath) {
    writeNormalizedEnvPath(seededBaseEnv, seededBasePath)
  }

  const hostEnv = await resolveHostCommandEnv({
    baseEnv: seededBaseEnv,
    platform,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(shellOverride ? { shellOverride } : {}),
    ...(options.userShellPathResolver
      ? { userShellPathResolver: options.userShellPathResolver }
      : {}),
  }).catch(() => ({ ...seededBaseEnv }))

  const hostPathWithNix = appendNixProfileFallbackPaths(readNormalizedEnvPath(hostEnv), {
    platform,
    homeDir: options.homeDir,
    env: hostEnv,
    pathExists: options.pathExists,
  })
  if (hostPathWithNix) {
    writeNormalizedEnvPath(hostEnv, hostPathWithNix)
  }

  let effectiveEnv: NodeJS.ProcessEnv = hostEnv

  if (options.projectEnvResolver) {
    const normalizePathForCompare = (raw: string): string => {
      const canon = canonicalizePathWithAncestors(raw)
      return platform === 'win32' ? canon.toLowerCase() : canon
    }

    const checkoutRes = await options.projectEnvResolver
      .resolveProjectEnv({
        cwd: options.checkoutPath,
        baseEnv: hostEnv,
      })
      .catch(() => null)

    let chosenRes = checkoutRes
    const trimmedRepoRoot = options.repoRoot?.trim()
    if (
      (!checkoutRes || (!checkoutRes.direnvActive && !checkoutRes.direnvBlocked)) &&
      trimmedRepoRoot &&
      normalizePathForCompare(trimmedRepoRoot) !== normalizePathForCompare(options.checkoutPath)
    ) {
      const repoRes = await options.projectEnvResolver
        .resolveProjectEnv({
          cwd: trimmedRepoRoot,
          baseEnv: hostEnv,
        })
        .catch(() => null)
      if (repoRes && (repoRes.direnvActive || !chosenRes)) {
        chosenRes = repoRes
      }
    }

    if (chosenRes?.env) {
      effectiveEnv = chosenRes.env
    }
  }

  const finalEnv: NodeJS.ProcessEnv = { ...effectiveEnv }
  const finalPathWithNix = appendNixProfileFallbackPaths(readNormalizedEnvPath(finalEnv), {
    platform,
    homeDir: options.homeDir,
    env: finalEnv,
    pathExists: options.pathExists,
  })
  if (finalPathWithNix) {
    writeNormalizedEnvPath(finalEnv, finalPathWithNix)
  }

  for (const key of CONTRACT_DRIFT_STRIPPED_ENV_KEYS) {
    delete finalEnv[key]
  }
  return finalEnv
}

export interface MetisWorkServiceOptions {
  readonly metisHome: string
  readonly dataDir?: string
  readonly hostRuntime?: MetisWorkHostRuntimeLike
  readonly defaultModelStore?: DefaultModelStore
  readonly workspaceGitService?: MetisWorkWorkspaceGitServiceLike
  readonly envSettingsStore?: Pick<EnvSettingsStore, 'getSettings'>
  readonly projectEnvResolver?: Pick<ProjectEnvResolver, 'resolveProjectEnv'>
  readonly execContractTypecheck?: ContractTypecheckExecutor
  readonly roleRegistry?: MetisRoleRegistry
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  readonly listRegisteredWorkspaces?: () => readonly string[]
  readonly sessionEventBus?: SessionEventBus
  readonly fileArtifactStore?: MetisFileArtifactStore
  readonly eventBus?: WorkHostEventBus
  readonly sidecarHub?: SidecarStreamHub
  readonly hygieneIntervalMs?: number
  readonly cascadeDelayMs?: number
  readonly bootFrontierDelayMs?: number
  readonly maxAutoConcurrency?: number
  readonly maxAutoRework?: number
  readonly maxConsecutiveErrors?: number
  readonly maxAutoNudges?: number
  readonly autoReviewEnabled?: boolean
  readonly captureWorkspaceDirtySummary?: (
    work: Work,
    checkoutPath: string,
  ) => Promise<string | undefined> | string | undefined
  readonly listActiveCheckoutFiles?: (
    work: Work,
    checkoutPath: string,
  ) => Promise<readonly string[]> | readonly string[]
  readonly reactorTimers?: Partial<ReactorTimerFunctions>
  readonly checkGitDirty?: (checkoutPath: string) => Promise<boolean>
  readonly runGitDiff?: WorkArtifactBridgeOptions['runGitDiff']
  readonly isFastAskDisabled?: () => boolean
  readonly sidecarAskRunner?: SidecarAskRunner
  readonly fastDecisionService?: FastDecisionPort
  readonly asyncTriageTimeoutMs?: number
  readonly executor?: ExecutorPort
  readonly resolveAskProvider?: () => Promise<string | null> | string | null
  readonly defaultAskProvider?: string
  readonly onDshSessionPolicy?: (
    sessionId: string,
    policy: MetisHostDshSessionPolicy | null,
  ) => void
  readonly resolveRoleIdForWorkKind?: (runKind: RunKind, role: ExecutorRole) => string | undefined
  readonly onSessionWorkBound?: (sessionId: string, workId: string | null) => void
  readonly intakeClassifier?: IntakeClassifier
  readonly anchorVerifier?: AnchorVerifier
  readonly clock?: Clock
  readonly idGen?: IdGen
  readonly allowedWorkspaceRoots?: readonly string[]
  readonly cwd?: string
  readonly homeDir?: string
}

export const MAX_SIDECAR_VIEWPORT_SNIPPET_BYTES = 4_096
export const OWNER_UNDO_GRACE_WINDOW_MS = 15_000
const ASYNC_INTAKE_TRIAGE_TIMEOUT_MS = MAX_DECISION_TIMEOUT_MS
const ASYNC_INTAKE_CONTRADICTS_CONFIDENCE = 0.8
const ASYNC_INTAKE_DUPLICATE_CONFIDENCE = 0.6

const STAGE1_INTAKE_STOP_WORDS = new Set([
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

function extractStage1IntakeKeywords(title: string, summary: string): string {
  const combined = `${title} ${summary}`.trim()
  const rawSegments = combined.match(/[A-Za-z0-9_-]{2,}|[\u3400-\u9fff\uf900-\ufaff]{2,}/gu) ?? []
  const seen = new Set<string>()
  const keywords: string[] = []
  for (const seg of rawSegments) {
    const lower = seg.toLowerCase()
    if (STAGE1_INTAKE_STOP_WORDS.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    keywords.push(seg)
    if (keywords.length >= 8) break
  }
  return keywords.length > 0 ? keywords.join(' ') : title.trim()
}

const FORGED_PROMPT_DELIMITER_TAG_RE =
  /<(\/?(?:PASSIVE_VIEWPORT_CONTEXT|METIS_[A-Z0-9_]+|system-reminder)\b[^>]*)>/gi

const FORGED_REDIRECT_DELIMITER_TAG_RE =
  /<(\/?(?:PASSIVE_VIEWPORT_CONTEXT|METIS_[A-Z0-9_-]*|system-reminder)\b[^>]*)>/gi

const ALLOWED_REDIRECT_TARGET_STATUSES: ReadonlySet<WorkStatus> = new Set([
  'active',
  'shaping',
  'ready',
])

function sanitizeRedirectPromptFragment(raw: string): string {
  return raw.replace(FORGED_REDIRECT_DELIMITER_TAG_RE, '&lt;$1&gt;')
}

function isHighRiskOrIrreversibleCard(card: WorkGlassBoxCardDto): boolean {
  return (
    card.l1.intentionalFriction ||
    card.l1.risk === 'high' ||
    card.l1.risk === 'critical' ||
    !card.l1.reversible
  )
}

/**
 * Sanitize an untrusted passive viewport snippet before persisting or passing
 * to Sidecar Ask: escapes forged prompt-delimiter tags (`PASSIVE_VIEWPORT_CONTEXT`,
 * `METIS_*`, `system-reminder`) and caps UTF-8 size strictly at 4,096 B.
 */
export function sanitizeViewportSnippet(raw: string): string {
  const escaped = raw.replace(FORGED_PROMPT_DELIMITER_TAG_RE, '&lt;$1&gt;')
  if (Buffer.byteLength(escaped, 'utf8') <= MAX_SIDECAR_VIEWPORT_SNIPPET_BYTES) {
    return escaped
  }
  const buf = Buffer.from(escaped, 'utf8')
  let end = MAX_SIDECAR_VIEWPORT_SNIPPET_BYTES
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

function sanitizeViewportHint(
  raw: SidecarViewportHintDto | null | undefined,
): SidecarViewportHintDto | null {
  if (!raw || typeof raw !== 'object') return null
  const out: Record<string, unknown> = {}
  const strKeys = [
    'hostId',
    'workspace',
    'cwd',
    'branch',
    'sessionId',
    'sessionTitle',
    'workId',
    'workTitle',
    'activeFile',
    'selectionLabel',
  ] as const
  for (const key of strKeys) {
    const val = raw[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      out[key] = val.trim().slice(0, 512)
    }
  }
  if (typeof raw.snippet === 'string' && raw.snippet.length > 0) {
    out.snippet = sanitizeViewportSnippet(raw.snippet)
  }
  return Object.keys(out).length > 0 ? (out as SidecarViewportHintDto) : null
}

function toSidecarThreadDto(thread: SidecarThread): SidecarThreadDto {
  const viewport =
    thread.viewport && Object.keys(thread.viewport).length > 0
      ? (thread.viewport as SidecarViewportHintDto)
      : null
  return {
    id: thread.id,
    title: thread.title,
    modelLabel: thread.modelLabel,
    viewport,
    promotedWorkId: thread.promotedWorkId,
    messageCount: thread.messageCount,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  }
}

function toSidecarMessageDto(msg: SidecarMessage): SidecarMessageDto {
  return {
    seq: msg.seq,
    id: msg.id,
    threadId: msg.threadId,
    role: msg.role,
    contentMd: msg.contentMd,
    meta: msg.meta,
    createdAt: msg.createdAt,
  }
}

export class WorkHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly extra?: Readonly<Record<string, unknown>>

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'WorkHttpError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const MIN_ARTIFACT_READ_BYTES = 1024
const DEFAULT_ARTIFACT_READ_BYTES = 256 * 1024
const MAX_ARTIFACT_READ_BYTES = 1024 * 1024
const MAX_BINARY_ARTIFACT_READ_BYTES = 16 * 1024 * 1024
const MAX_QA_OUTPUT_BYTES_PER_RUN = 256 * 1024
const MAX_QA_RUN_CACHE = 200
const MAX_HERITAGE_ITEM_PREVIEW_BYTES = 8 * 1024
const MAX_ERROR_RECALL_HITS = 8
const MAX_ERROR_RECALL_TITLE_BYTES = 200
const MAX_ERROR_RECALL_SNIPPET_BYTES = 320
const MAX_ERROR_MESSAGE_BYTES = 1024
const DESTRUCTIVE_ACTIONS: ReadonlySet<WorkActionType> = new Set([
  'compost',
  'supersede',
  'resolve_conflict',
])
const CANCELLABLE_RUN_STATUSES = ['queued', 'running', 'paused', 'parked'] as const
const QUOTE_SOURCE_KINDS = new Set(['card', 'artifact', 'diff', 'event'])

interface QaOutputEntry {
  text: string
  truncated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseBoolFlag(raw: string | null): boolean | undefined {
  if (raw === null) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false
  return undefined
}

function parseClampedInt(
  raw: string | null,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === null || raw.trim().length === 0) return fallback
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid integer parameter: '${raw}'`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid positive integer parameter: '${raw}'`)
  }
  return Math.min(max, Math.max(min, parsed))
}

function parseOptionalNonNegIntParam(raw: string | null, label: string): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid non-negative integer for ${label}: '${raw}'`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid non-negative integer for ${label}: '${raw}'`)
  }
  return parsed
}

function parseOptionalPositiveIntParam(
  raw: string | null,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid positive integer for ${label}: '${raw}'`)
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${label} must be a positive integer (>= 1): '${raw}'`,
    )
  }
  return Math.min(max, Math.max(min, parsed))
}

function parseOptionalPositiveIntField(
  raw: unknown,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isSafeInteger(raw) || raw < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${label} must be a finite positive integer (>= 1)`,
    )
  }
  return Math.min(max, Math.max(min, raw))
}

function isSameOrDescendantPath(ancestorPath: string, candidatePath: string): boolean {
  const canonicalAncestor = canonicalizePathWithAncestors(ancestorPath)
  const canonicalCandidate = canonicalizePathWithAncestors(candidatePath)
  const rel = relative(canonicalAncestor, canonicalCandidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function clampUtf8Head(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  let out = ''
  let used = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return { text: out, truncated: true }
}

function parseStringArrayField(raw: unknown, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be an array of strings`)
  }
  return raw.map((item) => item.trim()).filter((item) => item.length > 0)
}

const MAX_COMMIT_PATHS_COUNT = 500
const MAX_COMMIT_MESSAGE_LENGTH = 4096

function parseCommitPathsField(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'commitPaths must be an array of strings')
  }
  if (raw.length > MAX_COMMIT_PATHS_COUNT) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `commitPaths exceeds maximum of ${MAX_COMMIT_PATHS_COUNT} paths`,
    )
  }
  const normalized: string[] = []
  const seen = new Set<string>()
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx]
    if (typeof item !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', `commitPaths[${idx}] must be a string`)
    }
    const clean = item.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '')
    if (
      !clean ||
      clean.includes('\0') ||
      /[\x00-\x1f\x7f]/.test(clean) ||
      clean === '.' ||
      clean === '..' ||
      clean.startsWith('/') ||
      /^[A-Za-z]:\//.test(clean) ||
      clean.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `commitPaths[${idx}] is not a safe workspace-relative path`,
      )
    }
    if (!seen.has(clean)) {
      seen.add(clean)
      normalized.push(clean)
    }
  }
  return normalized
}

function parseCommitMessageField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'commitMessage must be a string')
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'commitMessage contains disallowed control characters',
    )
  }
  const trimmed = raw.trim()
  if (trimmed.length > MAX_COMMIT_MESSAGE_LENGTH) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `commitMessage exceeds maximum length of ${MAX_COMMIT_MESSAGE_LENGTH} characters`,
    )
  }
  return trimmed.length > 0 ? trimmed : undefined
}

function parseExpectedOutputsField(raw: unknown): readonly WorkExpectedOutputDto[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'expectedOutputs must be an array')
  }
  return raw.map((item, idx) => {
    if (!isRecord(item)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `expectedOutputs[${idx}] must be an object`,
      )
    }
    const title = optStr(item.title)
    if (!title) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `expectedOutputs[${idx}].title must be a non-empty string`,
      )
    }
    return {
      title,
      ...(optStr(item.kind) ? { kind: optStr(item.kind) } : {}),
      ...(optStr(item.path) ? { path: optStr(item.path) } : {}),
      ...(optStr(item.verification) ? { verification: optStr(item.verification) } : {}),
    }
  })
}

function parseAnchorsField(raw: unknown): readonly WorkRealityAnchorDto[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'anchors must be an array')
  }
  const allowedKinds = new Set([
    'file_sha256',
    'file_exists',
    'work_ref',
    'artifact_ref',
    'git_ref',
    'svn_rev',
    'pr_state',
    'custom',
  ])
  const out: WorkRealityAnchorDto[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.kind !== 'string' || !allowedKinds.has(item.kind)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Invalid reality anchor entry')
    }
    const target = optStr(item.target)
    if (!target) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Reality anchor requires non-empty target')
    }
    const expected = typeof item.expected === 'string' ? item.expected : undefined
    const label = optStr(item.label)
    out.push({
      kind: item.kind as WorkRealityAnchorDto['kind'],
      target,
      ...(expected !== undefined ? { expected } : {}),
      ...(label !== undefined ? { label } : {}),
    })
  }
  return out
}

function parseGuardOverrideField(raw: unknown): WorkGuardOverrideDto | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'override must be an object')
  }
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
  if (!Array.isArray(raw.allowGuards) || raw.allowGuards.some((g) => typeof g !== 'string')) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'override.allowGuards must be an array of strings')
  }
  return {
    reason,
    allowGuards: raw.allowGuards as readonly WorkForkGuardCode[],
  }
}

function parseFrictionAckField(raw: unknown): WorkFrictionAckDto | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'frictionAck must be an object')
  }
  if (typeof raw.confirmed !== 'boolean') {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'frictionAck.confirmed must be a boolean')
  }
  const reason = optStr(raw.reason)
  const checkedItems = parseStringArrayField(raw.checkedItems, 'frictionAck.checkedItems')
  return {
    confirmed: raw.confirmed,
    ...(reason !== undefined ? { reason } : {}),
    ...(checkedItems !== undefined ? { checkedItems } : {}),
  }
}

function parseQuoteContextField(raw: unknown): WorkAskQuoteContextDto | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'quoteContext must be an object')
  }
  const sourceKind = optStr(raw.sourceKind)
  if (!sourceKind || !QUOTE_SOURCE_KINDS.has(sourceKind)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'quoteContext.sourceKind must be one of card | artifact | diff | event',
    )
  }
  const label = optStr(raw.label)
  const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt.trim() : undefined
  const artifactId = optStr(raw.artifactId) as WorkArtifactId | undefined
  const filePath = optStr(raw.filePath)
  return {
    sourceKind: sourceKind as WorkAskQuoteContextDto['sourceKind'],
    ...(label !== undefined ? { label } : {}),
    ...(excerpt !== undefined && excerpt.length > 0 ? { excerpt } : {}),
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
  }
}

// ---------------------------------------------------------------------------
// Safe Deterministic Mermaid DAG Builder (pele-compatible, zero HTML tags)
// ---------------------------------------------------------------------------

function sanitizeMermaidLabel(raw: string, maxChars = 44): string {
  const withoutTags = raw.replace(/<[^>]*>/g, ' ').replace(/[<>]/g, ' ')
  const cleaned = withoutTags
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/["'`[\]{}()|;#\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(cleaned.length > 0 ? cleaned : 'Work')
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function toMermaidNodeId(workId: string): string {
  const safe = workId.replace(/[^A-Za-z0-9_]/g, '_')
  return `n_${safe}`
}

function formatMermaidEdgeLine(fromNode: string, toNode: string, kind: WorkEdgeKind): string {
  switch (kind) {
    case 'blocks':
      return `  ${fromNode} -->|"blocks"| ${toNode}`
    case 'parent_of':
      return `  ${fromNode} -->|"parent"| ${toNode}`
    case 'contradicts':
      return `  ${fromNode} -.->|"contradicts"| ${toNode}`
    case 'supersedes':
      return `  ${fromNode} -.->|"supersedes"| ${toNode}`
    case 'discovered_from':
      return `  ${fromNode} -.->|"discovered"| ${toNode}`
    case 'relates_to':
      return `  ${fromNode} ---|"relates"| ${toNode}`
  }
}

/**
 * Build a deterministic, XSS-safe Mermaid flowchart definition ready for Desktop
 * `MermaidDiagram` (`pele`). Labels are always double-quoted and contain zero HTML tags.
 */
export function buildWorkMermaidGraph(
  works: readonly WorkRecordDto[],
  edges: readonly WorkEdgeDto[],
  direction: 'LR' | 'TD' = 'LR',
): string {
  const lines: string[] = [`flowchart ${direction}`]
  if (works.length === 0) {
    lines.push('  empty["No work items"]')
    return lines.join('\n')
  }

  const sortedWorks = [...works].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )
  const nodeIdByWorkId = new Map<string, string>()

  for (const work of sortedWorks) {
    const nodeId = toMermaidNodeId(work.id)
    nodeIdByWorkId.set(work.id, nodeId)
    const rawLabel = work.projectKey ? `${work.projectKey} · ${work.title}` : work.title
    const label = sanitizeMermaidLabel(rawLabel, 40)
    lines.push(`  ${nodeId}["${label} · ${work.status}"]`)
  }

  const sortedEdges = [...edges].sort(
    (a, b) =>
      a.fromId.localeCompare(b.fromId) ||
      a.kind.localeCompare(b.kind) ||
      a.toId.localeCompare(b.toId),
  )
  const seenEdges = new Set<string>()
  for (const edge of sortedEdges) {
    const fromNode = nodeIdByWorkId.get(edge.fromId)
    const toNode = nodeIdByWorkId.get(edge.toId)
    if (!fromNode || !toNode) continue
    const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    lines.push(formatMermaidEdgeLine(fromNode, toNode, edge.kind))
  }

  return lines.join('\n')
}

function boundRecallHitsForError(
  hits: readonly WorkMemoryHitDto[],
): readonly WorkMemoryHitDto[] {
  return hits.slice(0, MAX_ERROR_RECALL_HITS).map((hit) => ({
    ...hit,
    title: clampUtf8Head(hit.title, MAX_ERROR_RECALL_TITLE_BYTES).text,
    snippet: clampUtf8Head(hit.snippet, MAX_ERROR_RECALL_SNIPPET_BYTES).text,
  }))
}

function isExecutorUnavailableError(error: unknown): boolean {
  if (error instanceof WorkKernelError) {
    return error.code === 'ERR_EXECUTOR_NOT_FOUND' || error.code === 'ERR_EXECUTOR_FAILED'
  }
  if (error instanceof HostRuntimeError) {
    return (
      error.code === 'RUNTIME_UNAVAILABLE' ||
      error.code === 'ENGINE_NOT_FOUND' ||
      error.code === 'ENGINE_DISABLED' ||
      error.code === 'ENGINE_BUSY' ||
      error.code === 'UNSUPPORTED_OPERATION'
    )
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase()
    return (
      msg.includes('executor') ||
      msg.includes('provider') ||
      msg.includes('unavailable') ||
      msg.includes('not configured') ||
      msg.includes('ondshsessionpolicy') ||
      msg.includes('not connected') ||
      msg.includes('enoent')
    )
  }
  return false
}

export interface ResolvePrimaryTopLevelSessionOptions {
  /** Optional archived-inclusive session lookup used to trace parent chains and detect archived sessions. */
  readonly allSessionsById?: ReadonlyMap<string, HostSessionSummary>
  /** Optional policy lookup (e.g. from `sessionPolicyRegistry`) for origin/parent/role resolution. */
  readonly getSessionPolicy?: (sessionId: string) =>
    | {
        readonly origin?: string
        readonly parentSessionId?: string
        readonly roleId?: string
      }
    | undefined
  /** Optional role archetype resolver for scoring custom roles cleanly. */
  readonly resolveRoleArchetype?: (roleId: string | undefined) => MetisRoleArchetype | null
  /** Exclude independent `reviewer` audit sessions (e.g. for human redirect follow-ups or planner alignment). */
  readonly excludeReviewer?: boolean
}

function isNonTopLevelOrigin(origin: string | undefined): boolean {
  return origin === 'subagent' || origin === 'sidecar'
}

/**
 * Resolve a Work's primary top-level session ID without ever allowing a `subagent`
 * or `sidecar` session to hijack the primary slot:
 * 1. Strictly prefer direct non-archived top-level sessions (`origin !== 'subagent' && origin !== 'sidecar'`),
 *    prioritizing `orchestrator` over auxiliary read-only roles (`reviewer` / `explorer`).
 * 2. If only subagent sessions are bound, walk `parentSessionId` (with cycle guard) to resolve
 *    the nearest non-archived top-level parent session.
 * 3. Never return a `subagent`, `sidecar`, or archived session.
 */
export function resolvePrimaryTopLevelSessionId(
  boundSids: readonly string[],
  sessionById: ReadonlyMap<string, HostSessionSummary>,
  opts: ResolvePrimaryTopLevelSessionOptions = {},
): string | null {
  const cleanedSids: string[] = []
  const seen = new Set<string>()
  for (const raw of boundSids) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    cleanedSids.push(trimmed)
  }
  if (cleanedSids.length === 0) return null

  const knownInLiveDir = sessionById.size > 0 || (opts.allSessionsById?.size ?? 0) > 0
  const inspect = (sid: string) => {
    const live = sessionById.get(sid)
    const all = opts.allSessionsById?.get(sid)
    const sess = live ?? all
    const policy = opts.getSessionPolicy?.(sid)
    const origin = sess?.origin ?? policy?.origin
    const parentSessionId = optStr(sess?.parentSessionId) ?? optStr(policy?.parentSessionId)
    const archived = sess?.archived === true
    const roleId = optStr(sess?.roleId) ?? optStr(policy?.roleId)
    const existsInLiveDir = sess !== undefined
    return { sess, origin, parentSessionId, archived, roleId, existsInLiveDir }
  }
  const isExcludedReviewer = (roleId: string | undefined): boolean => {
    if (!opts.excludeReviewer) return false
    const archetype = opts.resolveRoleArchetype?.(roleId) ?? null
    return archetype === 'reviewer' || roleId === 'reviewer'
  }
  const scoreRole = (roleId: string | undefined): number => {
    const archetype = opts.resolveRoleArchetype?.(roleId) ?? null
    if (archetype === 'orchestrator' || roleId === 'orchestrator') return 4
    if (
      archetype !== 'reviewer' &&
      archetype !== 'explorer' &&
      roleId !== 'reviewer' &&
      roleId !== 'explorer'
    ) {
      return 3
    }
    if (archetype === 'explorer' || roleId === 'explorer') return 2
    return 1
  }

  // Pass 1: direct non-archived top-level sessions.
  let bestDirectSid: string | null = null
  let bestDirectScore = -1
  for (const sid of cleanedSids) {
    const info = inspect(sid)
    if (info.archived || isNonTopLevelOrigin(info.origin)) continue
    if (knownInLiveDir && !info.existsInLiveDir) continue
    if (isExcludedReviewer(info.roleId)) continue
    const score = scoreRole(info.roleId)
    if (score > bestDirectScore) {
      bestDirectScore = score
      bestDirectSid = info.sess?.sessionId ?? sid
    }
  }
  if (bestDirectSid) return bestDirectSid

  // Pass 2: walk `parentSessionId` (with cycle guard) from bound subagent sessions.
  let bestParentSid: string | null = null
  let bestParentScore = -1
  for (const sid of cleanedSids) {
    const start = inspect(sid)
    if (start.origin !== 'subagent') continue
    const visited = new Set<string>([sid])
    let curParentId = start.parentSessionId
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId)
      const parent = inspect(curParentId)
      if (parent.origin === 'subagent') {
        curParentId = parent.parentSessionId
        continue
      }
      if (parent.archived || parent.origin === 'sidecar') break
      if (knownInLiveDir && !parent.existsInLiveDir) break
      if (isExcludedReviewer(parent.roleId)) break
      const score = scoreRole(parent.roleId)
      if (score > bestParentScore) {
        bestParentScore = score
        bestParentSid = parent.sess?.sessionId ?? curParentId
      }
      break
    }
  }
  return bestParentSid
}

function resolveNonDestructiveTargetStatus(
  action: WorkActionType,
  currentStatus: WorkStatus,
  reqToStatus: WorkStatus | undefined,
): WorkStatus | undefined {
  switch (action) {
    case 'approve':
      return (
        reqToStatus ??
        (currentStatus === 'review'
          ? 'done'
          : currentStatus === 'shaping' ||
              currentStatus === 'plan_review' ||
              currentStatus === 'blocked'
            ? 'ready'
            : currentStatus)
      )
    case 'land_integration':
      return 'done'
    case 'redirect':
      return (
        reqToStatus ??
        (currentStatus === 'review' || currentStatus === 'active' || currentStatus === 'blocked'
          ? 'ready'
          : currentStatus)
      )
    case 'defer':
      return reqToStatus ?? 'shaping'
    case 'takeover':
      return reqToStatus ?? 'active'
    case 'reopen':
      return reqToStatus ?? 'ready'
    case 'transition':
      return reqToStatus
    default:
      return undefined
  }
}

export function localizeWorkChecklistItem(rawItem: string): string {
  const trimmed = rawItem.trim()
  switch (trimmed) {
    case 'Verified impact and irreversible blast radius':
      return '已确认本次操作不可逆，并了解可能造成的影响范围'
    case 'Reviewed L2 rationale and proofs':
      return '已查看变更依据与核验结果'
    case 'Confirm irreversible high-risk action':
      return '已确认执行不可逆的高风险操作'
    case 'Downstream works and dependent docs will be marked stale':
      return '已了解下游关联事项与依赖文档将被标记为待更新'
    default: {
      const replaceMatch = /^Confirm\s+(wrk_[A-Za-z0-9_-]+)\s+replaces\s+(wrk_[A-Za-z0-9_-]+)$/u.exec(
        trimmed,
      )
      if (replaceMatch) {
        return `确认由 ${replaceMatch[1]} 替代 ${replaceMatch[2]}`
      }
      const actionMatch = /^Confirm irreversible action '([^']+)' on (wrk_[A-Za-z0-9_-]+)$/u.exec(
        trimmed,
      )
      if (actionMatch) {
        const actionLabel = localizeCardActionLabel(actionMatch[1]!, actionMatch[1]!)
        return `已确认对事项 ${actionMatch[2]} 执行不可逆操作（${actionLabel}）`
      }
      return rawItem
    }
  }
}

function localizeCardChecklists(card: WorkGlassBoxCardDto): WorkGlassBoxCardDto {
  let changed = false
  const actions = card.l1.actions.map((action) => {
    if (!action.requiresChecklist || action.requiresChecklist.length === 0) {
      return action
    }
    const localized = action.requiresChecklist.map(localizeWorkChecklistItem)
    if (localized.some((item, idx) => item !== action.requiresChecklist![idx])) {
      changed = true
      return {
        ...action,
        requiresChecklist: localized,
      }
    }
    return action
  })
  if (!changed) return card
  return {
    ...card,
    l1: {
      ...card.l1,
      actions,
    },
  }
}

function buildIrreversibleActionFallbackChecklist(
  action: string,
  workId: WorkId,
): readonly string[] {
  const actionLabel = localizeCardActionLabel(action, action)
  return [`已确认对事项 ${workId} 执行不可逆操作（${actionLabel}）`]
}

export function enforceWorkIntentionalFriction(
  workId: WorkId,
  action: WorkActionType,
  card: WorkGlassBoxCardDto,
  req: WorkActionRequest,
  opts?: { readonly forceFriction?: boolean },
): { readonly enforced: boolean; readonly checkedItems: readonly string[] } {
  const isDestructive = DESTRUCTIVE_ACTIONS.has(action)
  const forceFriction = opts?.forceFriction === true
  const localizedCard = localizeCardChecklists(card)
  const matchedCardAction = localizedCard.l1.actions.find(
    (a) =>
      a.id === action ||
      ((action === 'approve' || action === 'land_integration') && a.primary === true),
  )
  const primaryChecklist = localizedCard.l1.actions.find((a) => a.primary === true)?.requiresChecklist
  const cardChecklist =
    localizedCard.l1.intentionalFriction && matchedCardAction?.requiresChecklist
      ? matchedCardAction.requiresChecklist
      : forceFriction && localizedCard.l1.intentionalFriction && primaryChecklist
        ? primaryChecklist
        : []
  const requiresCardChecklist = localizedCard.l1.intentionalFriction && cardChecklist.length > 0

  if (!isDestructive && !requiresCardChecklist && !forceFriction) {
    return { enforced: false, checkedItems: [] }
  }

  const providedChecklist =
    req.frictionAck?.checkedItems !== undefined
      ? req.frictionAck.checkedItems
      : req.checkedItems !== undefined
        ? req.checkedItems
        : undefined

  const missingChecklistItems =
    cardChecklist.length > 0
      ? cardChecklist.filter((requiredItem) => {
          if (!providedChecklist) return true
          return !providedChecklist.some((item) => item.trim() === requiredItem.trim())
        })
      : []

  if (req.frictionAck !== undefined && req.frictionAck.confirmed !== true) {
    throw new WorkHttpError(
      400,
      'INTENTIONAL_FRICTION_REQUIRED',
      `Action '${action}' on ${workId} requires explicit intentional friction confirmation`,
      {
        requiresConfirmation: true,
        requiredChecklist:
          cardChecklist.length > 0
            ? cardChecklist
            : buildIrreversibleActionFallbackChecklist(action, workId),
        ...(missingChecklistItems.length > 0 ? { missingChecklistItems } : {}),
      },
    )
  }

  if (isDestructive || forceFriction) {
    const ackConfirmed = req.frictionAck?.confirmed === true
    if (!ackConfirmed) {
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `${isDestructive ? 'Destructive' : 'High-risk'} action '${action}' on ${workId} requires frictionAck.confirmed === true`,
        {
          requiresConfirmation: true,
          requiredChecklist:
            cardChecklist.length > 0
              ? cardChecklist
              : buildIrreversibleActionFallbackChecklist(action, workId),
          ...(missingChecklistItems.length > 0 ? { missingChecklistItems } : {}),
        },
      )
    }

    // Whenever a required checklist exists, ALWAYS verify every item is checked even when confirmed === true.
    if (cardChecklist.length > 0 && missingChecklistItems.length > 0) {
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Incomplete intentional friction checklist for '${action}' on ${workId}`,
        {
          requiresConfirmation: true,
          requiredChecklist: cardChecklist,
          missingChecklistItems,
        },
      )
    }

    return { enforced: true, checkedItems: providedChecklist ?? [] }
  }

  // Non-destructive action on an intentionalFriction card (e.g. `approve` on high-risk card)
  if (missingChecklistItems.length > 0) {
    throw new WorkHttpError(
      400,
      'INTENTIONAL_FRICTION_REQUIRED',
      `High-risk irreversible action '${action}' on ${workId} requires confirming every checklist item`,
      {
        requiresConfirmation: true,
        requiredChecklist: cardChecklist,
        missingChecklistItems,
      },
    )
  }

  return { enforced: true, checkedItems: providedChecklist ?? [] }
}

// ---------------------------------------------------------------------------
// Q&A Output Capturing Executor Wrapper
// ---------------------------------------------------------------------------

function createCapturingExecutorProxy(
  inner: ExecutorPort,
  onOutput: (runId: RunId, text: string) => void,
  onComplete: (runId: RunId, summary: string) => void,
): ExecutorPort {
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
      return inner.start({
        ...req,
        onEvent: async (event: ExecutorEvent) => {
          if (event.type === 'output' && event.text.length > 0) {
            onOutput(event.runId, event.text)
          } else if (event.type === 'completed' && event.summary.length > 0) {
            onComplete(event.runId, event.summary)
          }
          await req.onEvent(event)
        },
      })
    },
    deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void> {
      return inner.deliver(handle, msg)
    },
    stop(
      handle: ExecutorRunHandle,
      reason: 'completed' | 'rotate' | 'park' | 'abort',
    ): Promise<void> {
      return inner.stop(handle, reason)
    },
  }
}

// ---------------------------------------------------------------------------
// Lazy Work Service (opens SQLite only on first Work request)
// ---------------------------------------------------------------------------

export class MetisWorkService {
  private readonly options: MetisWorkServiceOptions
  private readonly metisHome: string
  private readonly dataDir: string
  private readonly cwd: string
  private readonly eventBus: WorkHostEventBus
  private readonly sidecarHub: SidecarStreamHub
  private readonly leaseCoordinator: WorkLeaseCoordinator
  private readonly artifactBridge: WorkArtifactBridge
  private readonly reactor: WorkLifecycleReactor
  private readonly integrationQueue: WorkIntegrationQueue

  private kernel: WorkKernel | null = null
  private dispatcher: WorkDispatcher | null = null
  private hostExecutorDriver: MetisHostExecutorDriver | null = null
  private readonly qaOutputByRunId = new Map<string, QaOutputEntry>()
  private readonly trackedActiveRunIds = new Set<RunId>()
  private readonly dispatchedRoleBySessionId = new Map<string, string>()
  private readonly routerBatchListeners = new Set<(item: RouterBatchItem) => void>()
  private lastNotifiedRouterBatchSeq = 0
  private bootRecoveryCompleted = false
  private bootRecoveryInFlight: Promise<BootRecoveryResult> | null = null
  private readonly pendingTriageTimers = new Set<ReturnType<typeof setImmediate>>()
  private readonly pendingTriageControllers = new Set<AbortController>()
  private ownedEnvSettingsStore: EnvSettingsStore | null = null
  private ownedProjectEnvResolver: ProjectEnvResolver | null = null
  private disposed = false

  constructor(options: MetisWorkServiceOptions) {
    this.options = options
    this.metisHome = options.metisHome
    this.dataDir = options.dataDir ?? join(options.metisHome, 'work')
    this.cwd = options.cwd ?? process.cwd()
    this.eventBus =
      options.eventBus ??
      new WorkHostEventBus({
        nowIso: options.clock ? () => options.clock!.nowIso() : undefined,
      })
    this.sidecarHub =
      options.sidecarHub ??
      new SidecarStreamHub({
        nowIso: options.clock ? () => options.clock!.nowIso() : undefined,
      })
    this.leaseCoordinator = new WorkLeaseCoordinator({
      workspaceGitService: options.workspaceGitService,
      checkGitDirty: options.checkGitDirty,
    })
    const hasLedgerOnDisk = (): boolean => existsSync(join(this.dataDir, 'ledger.sqlite'))
    const resolveArchetypeForRoleId = (
      roleId: string | null | undefined,
    ): MetisRoleArchetype | null => {
      if (!roleId) return null
      const spec = options.roleRegistry?.getRole(roleId)
      return spec ? resolveMetisRoleArchetype(spec) : null
    }
    this.artifactBridge = new WorkArtifactBridge({
      fileArtifactStore: options.fileArtifactStore,
      sessionPolicyRegistry: options.sessionPolicyRegistry,
      eventBus: this.eventBus,
      getKernelIfOpen: () => this.getKernelIfOpen(),
      getKernel: () => this.getKernel(),
      hasLedgerOnDisk,
      resolveRoleArchetype: resolveArchetypeForRoleId,
      runGitDiff: options.runGitDiff,
    })
    this.reactor = new WorkLifecycleReactor({
      getKernelIfOpen: () => this.getKernelIfOpen(),
      getKernel: () => this.getKernel(),
      hasLedgerOnDisk,
      eventBus: this.eventBus,
      sessionEventBus: options.sessionEventBus ?? options.hostRuntime?.getEventBus?.(),
      hostRuntime: options.hostRuntime,
      sessionPolicyRegistry: options.sessionPolicyRegistry,
      roleRegistry: options.roleRegistry,
      leaseCoordinator: this.leaseCoordinator,
      artifactBridge: this.artifactBridge,
      dispatchWorkForAutopilot: async (work) => {
        const kernel = this.ensureOpen().kernel
        const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
        if (!mount || mount.driver === 'null' || mount.rootPath.trim().length === 0) {
          throw new WorkKernelError(
            'ERR_WORKSPACE_INVALID',
            `Work ${work.id} requires a mounted workspace directory before automatic execution dispatch`,
            { workId: work.id },
          )
        }
        const preferredIsolation: WorkDispatchIsolationMode =
          work.traits.preferredIsolation === 'in_place' ? 'in_place' : 'auto'
        await this.dispatchWork({
          workId: work.id,
          title: work.title,
          summary: work.summary,
          livingSpec: work.livingSpec,
          cwd: mount.rootPath,
          roleId: 'orchestrator',
          isolation: preferredIsolation,
          actor: 'system:autopilot',
        })
      },
      runHygienePass: (actor) => this.runHygiene(actor),
      fallbackCwd: this.cwd,
      clock: options.clock,
      maxAutoRework: options.maxAutoRework,
      maxConsecutiveErrors: options.maxConsecutiveErrors,
      maxAutoNudges: options.maxAutoNudges,
      maxAutoConcurrency: options.maxAutoConcurrency,
      hygieneIntervalMs: options.hygieneIntervalMs,
      cascadeDelayMs: options.cascadeDelayMs,
      bootFrontierDelayMs: options.bootFrontierDelayMs,
      autoReviewEnabled: options.autoReviewEnabled,
      stateFilePath: join(this.dataDir, 'runtime-state.json'),
      onRecoveryRunStarted: (runId) => {
        this.trackedActiveRunIds.add(runId)
      },
      onRecoveryRunSettled: (runId) => {
        this.trackedActiveRunIds.delete(runId)
      },
      isRunProtected: (runId) => this.trackedActiveRunIds.has(runId),
      captureWorkspaceDirtySummary: options.captureWorkspaceDirtySummary,
      listActiveCheckoutFiles: options.listActiveCheckoutFiles,
      resolvePrimarySessionId: (boundSids, liveSessionById, allSessionsById) =>
        resolvePrimaryTopLevelSessionId(boundSids, liveSessionById ?? new Map(), {
          allSessionsById,
          getSessionPolicy: (sid) => this.options.sessionPolicyRegistry?.getSessionBinding(sid),
          resolveRoleArchetype: resolveArchetypeForRoleId,
          excludeReviewer: true,
        }),
      timers: options.reactorTimers,
    })

    this.integrationQueue = new WorkIntegrationQueue({
      leaseCoordinator: this.leaseCoordinator,
      clock: options.clock,
      onLiveExecution: (wid, live) => {
        this.reactor.updateLiveExecution(wid, live)
      },
      onWorkUpdated: async (updatedWork, unlockedWorks, reason) => {
        const kernel = this.getKernelIfOpen()
        const enriched = kernel ? this.enrichWorkRecord(kernel, updatedWork) : updatedWork
        this.eventBus.publish({
          kind: 'work_upserted',
          workId: updatedWork.id,
          projectKey: updatedWork.projectKey,
          work: enriched,
          payload: { reason, unlockedCount: unlockedWorks.length },
        })
        for (const unlocked of unlockedWorks) {
          this.eventBus.publish({
            kind: 'work_upserted',
            workId: unlocked.id,
            projectKey: unlocked.projectKey,
            work: kernel ? this.enrichWorkRecord(kernel, unlocked) : unlocked,
            payload: { reason: 'unlocked_by_upstream', upstreamWorkId: updatedWork.id },
          })
        }
        if (
          reason === 'integration_awaiting_landing' ||
          reason === 'in_place_awaiting_landing' ||
          reason === 'integration_conflict'
        ) {
          this.eventBus.publish({
            kind: 'decision_queue_updated',
            workId: updatedWork.id,
            projectKey: updatedWork.projectKey,
            payload: { reason },
          })
        }
        if (unlockedWorks.length > 0) {
          this.reactor.scheduleFrontierTick()
        }
        if (kernel && updatedWork.status === 'done') {
          await this.reactor.checkParentRollup(kernel, updatedWork.id).catch(() => {})
        }
      },
      verifyContractDrift: async (
        checkoutPath: string,
        driftedPaths: readonly string[],
        context?: VerifyContractDriftContext,
      ) => {
        const pkgPath = join(checkoutPath, 'package.json')
        if (!existsSync(pkgPath) || !existsSync(join(checkoutPath, 'node_modules'))) {
          return {
            ok: false,
            summary: `Shared contract anchors drifted (${driftedPaths.slice(0, 3).join(', ')}); incremental typecheck unavailable in checkout, requires orchestrator re-verification`,
          }
        }
        let hasTypecheck = false
        try {
          const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
            readonly scripts?: Readonly<Record<string, unknown>>
          }
          hasTypecheck = typeof parsed.scripts?.typecheck === 'string' && parsed.scripts.typecheck.trim().length > 0
        } catch {
          hasTypecheck = false
        }
        if (!hasTypecheck) {
          return {
            ok: false,
            summary: `Shared contract anchors drifted (${driftedPaths.slice(0, 3).join(', ')}); no typecheck script available, requires orchestrator re-verification`,
          }
        }
        const usePnpm = existsSync(join(checkoutPath, 'pnpm-lock.yaml'))
        const cmd = usePnpm ? (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm') : (process.platform === 'win32' ? 'npm.cmd' : 'npm')
        const { envSettingsStore, projectEnvResolver } = this.ensureContractDriftEnvServices()
        const env = await resolveContractDriftCommandEnv({
          checkoutPath,
          repoRoot: context?.repoRoot,
          envSettingsStore,
          projectEnvResolver,
          homeDir: this.options.homeDir,
        }).catch(() => ({ ...process.env }))
        const runExec: ContractTypecheckExecutor =
          this.options.execContractTypecheck ??
          ((command, args, execOpts) =>
            new Promise((resolvePromise) => {
              execFile(
                command,
                [...args],
                {
                  cwd: execOpts.cwd,
                  timeout: execOpts.timeoutMs,
                  maxBuffer: 4 * 1024 * 1024,
                  encoding: 'utf8',
                  windowsHide: true,
                  shell: process.platform === 'win32',
                  env: execOpts.env,
                },
                (err, stdout, stderr) => {
                  resolvePromise({
                    ok: !err,
                    stdout: stdout ?? '',
                    stderr: stderr ?? '',
                    ...(err ? { errorMessage: err.message } : {}),
                  })
                },
              )
            }))
        const execResult = await runExec(cmd, ['run', 'typecheck'], {
          cwd: checkoutPath,
          env,
          timeoutMs: 60_000,
        }).catch((err) => ({
          ok: false,
          stdout: '',
          stderr: '',
          errorMessage: err instanceof Error ? err.message : String(err),
        }))
        if (execResult.ok) {
          return { ok: true, summary: `${cmd} run typecheck passed after contract drift` }
        }
        const detail = (
          execResult.stderr ||
          execResult.stdout ||
          execResult.errorMessage ||
          'typecheck failed'
        )
          .trim()
          .slice(0, 320)
        return {
          ok: false,
          summary: `${cmd} run typecheck failed after contract drift: ${detail}`,
        }
      },
      detachCheckoutSessions: async (checkoutPath, logicalRoot) => {
        const normalizeComparePath = (raw: string): string => {
          const canon = canonicalizePathWithAncestors(raw)
          return process.platform === 'win32' ? canon.toLowerCase() : canon
        }
        const normTarget = normalizeComparePath(checkoutPath)
        const listed = await this.options.hostRuntime?.listSessions?.().catch(() => null)
        const sessions = Array.isArray(listed?.sessions) ? listed.sessions : []
        for (const sess of sessions) {
          if (!sess.cwd || normalizeComparePath(sess.cwd) !== normTarget) continue
          if (sess.state === 'running' && typeof this.options.hostRuntime?.cancelSession === 'function') {
            await this.options.hostRuntime.cancelSession({ sessionId: sess.sessionId }).catch(() => {})
          }
          // Archive settled worktree-bound sessions so idle ACP child processes release
          // OS handles on the worktree directory (preventing Windows EBUSY on removeWorktree)
          // and follow-up turns are not directed into a deleted checkout.
          if (typeof this.options.hostRuntime?.archiveSession === 'function') {
            await this.options.hostRuntime
              .archiveSession({ sessionId: sess.sessionId, stopActivity: true })
              .catch(() => {})
          }
          const existingPolicy = this.options.sessionPolicyRegistry?.getSessionBinding(sess.sessionId)
          if (existingPolicy && typeof this.options.sessionPolicyRegistry?.bindSessionRole === 'function') {
            try {
              this.options.sessionPolicyRegistry.bindSessionRole(sess.sessionId, {
                roleId: existingPolicy.roleId,
                cwd: logicalRoot,
              })
            } catch {
              // Best-effort re-anchor to logical main repo root.
            }
          }
        }
      },
      triggerRebaseTurn: (input) => this.reactor.triggerIntegrationRebaseTurn(input),
      triggerAttributionTurn: (input) => this.reactor.triggerInPlaceAttributionTurn(input),
    })
    this.reactor.setIntegrationQueue(this.integrationQueue)
  }

  /** Return the host-owned single-flight VCS integration queue (Refinery). */
  getIntegrationQueue(): WorkIntegrationQueue {
    return this.integrationQueue
  }

  private ensureContractDriftEnvServices(): {
    readonly envSettingsStore: Pick<EnvSettingsStore, 'getSettings'>
    readonly projectEnvResolver: Pick<ProjectEnvResolver, 'resolveProjectEnv'>
  } {
    const envSettingsStore =
      this.options.envSettingsStore ??
      (this.ownedEnvSettingsStore ??= new EnvSettingsStore({ metisHome: this.metisHome }))
    if (this.options.projectEnvResolver) {
      return {
        envSettingsStore,
        projectEnvResolver: this.options.projectEnvResolver,
      }
    }
    if (!this.ownedProjectEnvResolver) {
      this.ownedProjectEnvResolver = new ProjectEnvResolver({
        ...(envSettingsStore instanceof EnvSettingsStore
          ? { envSettingsStore }
          : { getSettings: () => envSettingsStore.getSettings() }),
        metisHome: this.metisHome,
        homeDir: this.options.homeDir,
      })
    }
    return {
      envSettingsStore,
      projectEnvResolver: this.ownedProjectEnvResolver,
    }
  }

  /** Return the VCS-agnostic ExecutionLease coordinator. */
  getLeaseCoordinator(): WorkLeaseCoordinator {
    return this.leaseCoordinator
  }

  /** Return the multimodal `MetisFileArtifactStore <-> Work` artifact bridge. */
  getArtifactBridge(): WorkArtifactBridge {
    return this.artifactBridge
  }

  /** Return the passive SessionEventBus lifecycle reactor & Autopilot scheduler. */
  getReactor(): WorkLifecycleReactor {
    return this.reactor
  }

  /** Return current Autopilot scheduler status (zero cold-start safe). */
  getAutopilotStatus(): WorkAutopilotStatusDto {
    return this.reactor.getAutopilotStatus()
  }

  /** Pause or resume global Autopilot scheduling. */
  updateAutopilot(req: WorkAutopilotUpdateRequest): WorkAutopilotResponse {
    const autopilot = this.reactor.setAutopilotPaused(req.paused, {
      reason: req.reason,
      actor: optStr(req.actor) ?? 'human',
    })
    return {
      ok: true,
      autopilot,
    }
  }

  private async loadLiveSessionMaps(): Promise<{
    readonly liveSessions: readonly HostSessionSummary[]
    readonly nonArchivedSessions: readonly HostSessionSummary[]
    readonly liveSessionById: ReadonlyMap<string, HostSessionSummary>
    readonly allSessionsById: ReadonlyMap<string, HostSessionSummary>
  }> {
    let liveSessions: readonly HostSessionSummary[] = []
    if (typeof this.options.hostRuntime?.listSessions === 'function') {
      try {
        const listed = await this.options.hostRuntime.listSessions()
        liveSessions = Array.isArray(listed?.sessions) ? listed.sessions : []
      } catch {
        liveSessions = []
      }
    }
    const allSessionsById = new Map<string, HostSessionSummary>()
    const liveSessionById = new Map<string, HostSessionSummary>()
    const nonArchivedSessions: HostSessionSummary[] = []
    for (const s of liveSessions) {
      allSessionsById.set(s.sessionId, s)
      if (!s.archived) {
        nonArchivedSessions.push(s)
        liveSessionById.set(s.sessionId, s)
      }
    }
    return { liveSessions, nonArchivedSessions, liveSessionById, allSessionsById }
  }

  private extractStageReadyHint(work: Work): WorkStageReadyHintDto | null {
    if (isTerminalWorkStatus(work.status) || work.status === 'review') {
      return null
    }
    const raw = work.traits.lastStageReady
    if (!isRecord(raw)) return null
    const summary = optStr(raw.summary)
    const emittedAt = optStr(raw.emittedAt)
    if (!summary || !emittedAt) return null
    const fromStage =
      typeof raw.fromStage === 'string' ? parseWorkStatus(raw.fromStage) ?? null : null
    const targetStage =
      typeof raw.targetStage === 'string' ? parseWorkStatus(raw.targetStage) ?? null : null
    const isShapingCarryover =
      (work.status === 'plan_review' || work.status === 'ready') &&
      (fromStage === null || fromStage === 'shaping')
    if (fromStage && fromStage !== work.status && !isShapingCarryover) {
      return null
    }
    if (targetStage && targetStage === work.status && !isShapingCarryover) {
      return null
    }
    const originRoleId = optStr(raw.originRoleId) ?? null
    const sessionId = optStr(raw.sessionId) ?? null
    const artifactIds = Array.isArray(raw.artifactIds)
      ? raw.artifactIds.filter((id): id is WorkArtifactId => typeof id === 'string' && id.length > 0)
      : undefined
    return {
      fromStage,
      targetStage,
      summary,
      originRoleId,
      sessionId,
      ...(artifactIds && artifactIds.length > 0 ? { artifactIds } : {}),
      emittedAt,
    }
  }

  private enrichWorkRecord(
    kernel: WorkKernel,
    work: Work,
    liveSessionById?: ReadonlyMap<string, HostSessionSummary>,
    allSessionsById?: ReadonlyMap<string, HostSessionSummary>,
  ): WorkRecordDto {
    const activeLeases = kernel.listLeases({
      workId: work.id,
      status: 'active',
      limit: 20,
    })
    const liveExecution = this.reactor.computeLiveExecution(
      kernel,
      work,
      liveSessionById,
      allSessionsById,
    )
    const stageReady = this.extractStageReadyHint(work)
    return {
      ...work,
      expectedOutputs: work.expectedOutputs,
      sizingTier: work.sizingTier,
      liveExecution,
      stageReady,
      activeLeases,
    }
  }

  /** Return the 512-slot Work ledger/decision event bus (strictly isolated from Sidecar deltas). */
  getEventBus(): WorkHostEventBus {
    return this.eventBus
  }

  /** Return the isolated Sidecar Ask stream hub (`>= 50 ms` coalesced chunks). */
  getSidecarHub(): SidecarStreamHub {
    return this.sidecarHub
  }

  /** Returns true only after the SQLite ledger has been lazily opened. */
  isOpen(): boolean {
    return this.kernel !== null
  }

  /** Lazily open and return the underlying `WorkKernel`. */
  getKernel(): WorkKernel {
    return this.ensureOpen().kernel
  }

  /** Return the underlying `WorkKernel` only if already opened (never creates `ledger.sqlite`). */
  getKernelIfOpen(): WorkKernel | null {
    return this.disposed ? null : this.kernel
  }

  /**
   * Lazily reconcile stale `running` Runs (including `'pending:dispatch'` crash orphans
   * and Runs whose bound host session no longer exists) when opening an existing ledger.
   *
   * Zero-side-effect invariant: returns `0` immediately without opening or creating
   * `ledger.sqlite` when the ledger file does not exist on disk and kernel is closed.
   */
  /**
   * Reconcile stale runs on open by delegating directly to single-flight
   * `runBootRecovery()` (F2: eliminates legacy `active -> ready` race ahead of R0–R3).
   */
  async reconcileStaleRunsOnOpen(): Promise<number> {
    const res = await this.runBootRecovery()
    return res.reconciledRuns
  }

  private async reconcileOrphanDelegationRunsOnce(): Promise<void> {
    if (this.bootRecoveryCompleted || this.disposed) return
    await this.runBootRecovery().catch(() => {
      // Best-effort startup recovery; never break Work bridge reads.
    })
  }

  /** Freeze Autopilot frontier dispatching purely in memory during planned host drain. */
  pauseAutopilotForDrain(): void {
    this.reactor.pauseForDrain()
  }

  /** Stop starting new Git landing ops while letting in-flight landings finish atomically. */
  pauseIntegrationQueueNewEnqueues(): void {
    this.integrationQueue.pauseNewDequeues()
  }

  /** Return count of currently executing in-flight Git landing operations. */
  getActiveIntegrationCount(): number {
    return this.integrationQueue.getActiveCount()
  }

  /** Return whether the host Work layer has entered graceful drain pause (F15 / F18). */
  isDrainPaused(): boolean {
    return this.reactor.isDrainPaused() || this.integrationQueue.isDrainPaused()
  }

  /**
   * Return count of unsettled Work execution / settlement units (reactor session
   * settlement queues, unsettled non-delegation `running` Work Runs in SQLite, or
   * in-flight `trackedActiveRunIds` such as `pending:dispatch`) so graceful drain
   * waits for short-turn settlement before disposing SQLite (F7).
   *
   * Note (F15): `delegation:*` Runs are excluded here once their child session is idle
   * because `MetisDelegationService.pauseForDrain()` intentionally defers closing them
   * until `hasUnsettledRunningRuns() -> parkActiveRunsForDrain()` parks them cleanly for
   * post-restart parent wakeup (while live running child sessions are already counted by
   * `acpService.countActiveSessions()` / `hostRuntime.listSessions()`).
   */
  getPendingWorkSettlementCount(): number {
    if (this.disposed) return 0
    const pendingSettlements = this.reactor.getPendingSettlementCount()
    const nonDelegationRunningRuns = this.kernel
      ? this.kernel
          .listRuns({ statuses: ['running'], limit: 200 })
          .filter((r) => !r.executorId.startsWith('delegation:')).length
      : 0
    return Math.max(pendingSettlements, nonDelegationRunningRuns, this.trackedActiveRunIds.size)
  }

  /** Return whether any unsettled `running` Work Runs remain in SQLite before dispose (F7 / I5). */
  hasUnsettledRunningRuns(): boolean {
    if (this.disposed || this.kernel === null) return false
    return this.kernel.listRuns({ statuses: ['running'], limit: 1 }).length > 0
  }

  /** Subscribe to reactor settlement completions during graceful drain (F7). */
  subscribeSettlementChange(listener: () => void): () => void {
    return this.reactor.subscribeSettlementChange(listener)
  }

  /** Wait until all in-flight Git landing operations complete or `timeoutMs` elapses. */
  waitForIntegrationIdle(timeoutMs: number): Promise<boolean> {
    return this.integrationQueue.waitForIdle(timeoutMs)
  }

  /**
   * Cleanly park all currently `running` Runs BEFORE `dispose()` runs (Invariant I5),
   * recording `status = 'parked'`, `stopReason = 'host_draining_parked'`, removing them
   * from `trackedActiveRunIds`, capturing best-effort dirty fingerprints for `in_place`
   * leases, and stopping bound sessions WITHOUT clearing persisted `promptQueue`.
   */
  async parkActiveRunsForDrain(reason: WorkStopReason = 'host_draining_parked'): Promise<number> {
    if (this.disposed || this.kernel === null) {
      return 0
    }
    const kernel = this.kernel
    const runningRuns = kernel.listRuns({ statuses: ['running'], limit: 200 })
    if (runningRuns.length === 0) {
      return 0
    }

    const sessionsToStop = new Set<string>()
    let parkedCount = 0

    // Pre-capture in_place dirty fingerprints concurrently under ONE shared 2.5s budget
    // (deduplicated by checkoutPath) so N slow repositories can never exceed TimeoutStopSec=45s (I2).
    const inPlaceTargets: Array<{ readonly leaseId: LeaseId; readonly checkoutPath: string }> = []
    const uniqueCheckoutPaths = new Set<string>()
    for (const run of runningRuns) {
      if (this.disposed) break
      if (run.executorId.startsWith('delegation:') || !run.workId) continue
      const activeLease =
        (run.leaseId ? kernel.getLease(run.leaseId) : null) ??
        kernel.findActiveWriteLeaseForWork(run.workId)
      if (
        activeLease &&
        activeLease.isolationKind === 'none' &&
        activeLease.checkoutPath &&
        activeLease.checkoutPath.trim().length > 0
      ) {
        const cleanPath = activeLease.checkoutPath.trim()
        inPlaceTargets.push({ leaseId: activeLease.id, checkoutPath: cleanPath })
        uniqueCheckoutPaths.add(cleanPath)
      }
    }

    if (uniqueCheckoutPaths.size > 0 && !this.disposed) {
      const capturedByPath = new Map<string, Awaited<ReturnType<typeof captureInPlaceGitBaseline>>>()
      let sharedBudgetTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(
            [...uniqueCheckoutPaths].map(async (checkoutPath) => {
              try {
                const snap = await captureInPlaceGitBaseline(checkoutPath)
                if (snap) {
                  capturedByPath.set(checkoutPath, snap)
                }
              } catch {
                // Best-effort fingerprint capture during drain.
              }
            }),
          ),
          new Promise<void>((resolveTimeout) => {
            sharedBudgetTimer = setTimeout(resolveTimeout, 2_500)
            sharedBudgetTimer.unref?.()
          }),
        ])
      } finally {
        if (sharedBudgetTimer !== undefined) clearTimeout(sharedBudgetTimer)
      }

      for (const target of inPlaceTargets) {
        if (this.disposed) break
        const snapshot = capturedByPath.get(target.checkoutPath)
        if (snapshot) {
          try {
            updateInPlaceLeaseAttributionState(kernel, target.leaseId, {
              runEndDirtyFingerprints: snapshot.dirtyFingerprints,
            })
          } catch {
            // Best-effort fingerprint persistence during drain.
          }
        }
      }
    }

    for (const run of runningRuns) {
      if (this.disposed) break
      const isDelegation = run.executorId.startsWith('delegation:')
      const boundSessionId = run.executorId.startsWith('session:')
        ? run.executorId.slice('session:'.length).trim()
        : run.executorId.startsWith('audit:reviewer:')
          ? run.executorId.slice('audit:reviewer:'.length).trim()
          : isDelegation
            ? run.executorId.split(':').slice(2).join(':').trim()
            : ''

      let parked = false
      kernel.store.transaction(() => {
        const fresh = kernel.getRun(run.id)
        if (!fresh || fresh.status !== 'running') return
        kernel.updateRun(run.id, {
          status: 'parked',
          stopReason: reason,
          summary: 'Parked cleanly for planned host restart',
        })
        kernel.appendEvent({
          workId: fresh.workId,
          runId: fresh.id,
          actor: 'system:drain',
          type: 'run.parked_for_drain',
          payload: {
            reason,
            previousExecutorId: fresh.executorId,
          },
        })
        parked = true
      })

      // Invariant I5: remove from trackedActiveRunIds so subsequent dispose() will NOT
      // call dispatcher.stopRun(runId, 'abort') and overwrite 'parked' -> 'cancelled'.
      this.trackedActiveRunIds.delete(run.id)

      if (parked) {
        parkedCount += 1
        this.eventBus.publish({
          kind: 'run_updated',
          workId: run.workId,
          runId: run.id,
          payload: { status: 'parked', stopReason: reason },
        })
      }
      if (boundSessionId) {
        sessionsToStop.add(boundSessionId)
      }
    }

    if (sessionsToStop.size > 0 && this.options.hostRuntime) {
      await Promise.all(
        [...sessionsToStop].map(async (sid) => {
          try {
            if (typeof this.options.hostRuntime?.cancelSessionForDrain === 'function') {
              await this.options.hostRuntime.cancelSessionForDrain(sid)
            } else if (typeof this.options.hostRuntime?.cancelSession === 'function') {
              await this.options.hostRuntime.cancelSession({ sessionId: sid })
            }
          } catch {
            // Best-effort stop during drain; dispose() will terminate remaining child processes.
          }
        }),
      )
    }

    return parkedCount
  }

  /**
   * Proactive startup boot reconciliation & R0–R3 graded self-healing.
   *
   * Zero-side-effect invariant: returns immediately with zero disk writes when
   * `$METIS_HOME/work/ledger.sqlite` does not yet exist on disk.
   */
  async runBootRecovery(): Promise<BootRecoveryResult> {
    const empty: BootRecoveryResult = {
      reconciledRuns: 0,
      recoveredWorks: 0,
      circuitBrokenWorks: 0,
      r0Enqueued: 0,
      r1Relaunched: 0,
      r2Resumed: 0,
    }
    if (this.disposed || this.bootRecoveryCompleted) {
      return empty
    }
    const ledgerPath = join(this.dataDir, 'ledger.sqlite')
    if (!this.kernel && !existsSync(ledgerPath)) {
      return empty
    }
    if (this.bootRecoveryInFlight) {
      return this.bootRecoveryInFlight
    }

    const task = (async (): Promise<BootRecoveryResult> => {
      const { kernel } = this.ensureOpen(true)

      let liveSessionMap: Map<string, HostSessionSummary> | null = null
      const loadLiveSessionMap = async (): Promise<Map<string, HostSessionSummary>> => {
        if (liveSessionMap) return liveSessionMap
        liveSessionMap = new Map()
        if (typeof this.options.hostRuntime?.listSessions === 'function') {
          const listed = await this.options.hostRuntime
            .listSessions()
            .catch(() => ({ ok: false, sessions: [] as readonly HostSessionSummary[] }))
          for (const sess of listed.sessions ?? []) {
            liveSessionMap.set(sess.sessionId, sess)
          }
        }
        return liveSessionMap
      }

      const inspectSession = async (sid: string): Promise<HostSessionSummary | null> => {
        if (typeof this.options.hostRuntime?.getSessionSummary === 'function') {
          return this.options.hostRuntime.getSessionSummary(sid).catch(() => null)
        }
        if (typeof this.options.hostRuntime?.listSessions === 'function') {
          const map = await loadLiveSessionMap()
          return map.get(sid) ?? null
        }
        return null
      }

      const candidates: BootRecoveryCandidate[] = []
      const candidateRuns = kernel.listRuns({ statuses: ['running', 'parked'], limit: 200 })
      for (const run of candidateRuns) {
        if (this.disposed) break
        if (!run.workId) continue
        if (this.trackedActiveRunIds.has(run.id)) continue
        if (run.executorId.startsWith('delegation:')) continue

        if (run.status === 'parked') {
          if (run.stopReason !== 'host_draining_parked') continue
          const isAudit = run.executorId.startsWith('audit:reviewer:') || run.kind === 'audit'
          const isSession = run.executorId.startsWith('session:')
          const boundSessionId = isAudit
            ? run.executorId.startsWith('audit:reviewer:')
              ? run.executorId.slice('audit:reviewer:'.length).trim() || null
              : null
            : isSession
              ? run.executorId.slice('session:'.length).trim() || null
              : null
          candidates.push({
            workId: run.workId,
            run,
            cause: 'planned_drain',
            executorKind: isAudit
              ? 'audit'
              : isSession
                ? 'session'
                : run.executorId === 'pending:dispatch'
                  ? 'pending_dispatch'
                  : 'other',
            boundSessionId,
          })
          continue
        }

        // `run.status === 'running'`: Invariant I4 (idle session is ALWAYS stale!)
        let isStale = false
        let executorKind: BootRecoveryCandidate['executorKind'] =
          run.executorId === 'pending:dispatch' ? 'pending_dispatch' : 'other'
        let boundSessionId: string | null = null

        if (run.executorId.startsWith('session:') || run.executorId.startsWith('audit:reviewer:')) {
          const isAudit = run.executorId.startsWith('audit:reviewer:')
          executorKind = isAudit ? 'audit' : 'session'
          boundSessionId = isAudit
            ? run.executorId.slice('audit:reviewer:'.length).trim() || null
            : run.executorId.slice('session:'.length).trim() || null
          if (!boundSessionId) {
            isStale = true
          } else {
            const summary = await inspectSession(boundSessionId)
            const isLiveSession =
              summary !== null &&
              !summary.archived &&
              (summary.state === 'running' ||
                summary.state === 'approval' ||
                summary.state === 'question')
            if (!isLiveSession) {
              isStale = true
            }
          }
        } else {
          // Non-session host executor runs (e.g. `pending:dispatch`, `metis-host` askWork runs,
          // or custom host runs not tracked in `trackedActiveRunIds`) have no surviving
          // in-process executor after a host restart/crash and must be reconciled stale (F14).
          isStale = true
        }

        if (!isStale) continue
        candidates.push({
          workId: run.workId,
          run,
          cause: 'crash',
          executorKind,
          boundSessionId,
        })
      }

      const delegationOutcomes = await reconcileOrphanDelegationRunsDetailed({
        kernel,
        inspectSessionSummary: inspectSession,
        inspectSessionEvents:
          typeof this.options.hostRuntime?.getSessionEvents === 'function'
            ? async (childSid) => {
                // F9: Paginate forward via sinceSeq until !hasMore (bounded at 50 pages) so
                // long sessions with >200 events inspect their TRUE tail rather than head slice.
                const PAGE_LIMIT = 500
                const MAX_PAGES = 50
                const TAIL_WINDOW = 250
                let sinceSeq = 0
                const tail: unknown[] = []
                for (let page = 0; page < MAX_PAGES; page += 1) {
                  const res = await this.options.hostRuntime!
                    .getSessionEvents!({ sessionId: childSid, sinceSeq, limit: PAGE_LIMIT })
                    .catch(() => null)
                  const batch = Array.isArray(res?.events) ? res.events : []
                  if (batch.length > 0) {
                    tail.push(...batch)
                    if (tail.length > TAIL_WINDOW) {
                      tail.splice(0, tail.length - TAIL_WINDOW)
                    }
                  }
                  const hasMore = res?.hasMore === true
                  const nextCursor =
                    typeof res?.lastSeq === 'number' && Number.isFinite(res.lastSeq)
                      ? res.lastSeq
                      : (() => {
                          let maxSeq = sinceSeq
                          for (const item of batch) {
                            if (isRecord(item) && typeof item.seq === 'number' && item.seq > maxSeq) {
                              maxSeq = item.seq
                            }
                          }
                          return maxSeq
                        })()
                  if (!hasMore || batch.length === 0 || nextCursor <= sinceSeq) {
                    break
                  }
                  sinceSeq = nextCursor
                }
                return tail
              }
            : undefined,
        resolveParentSessionId: (childSid) =>
          this.options.sessionPolicyRegistry?.getSessionBinding(childSid)?.parentSessionId,
        isDisposed: () => this.disposed,
      })

      // D2 · Self-heal historical orphan reviewer sessions (`audit:reviewer:*`) that were
      // unbound on audit completion by older versions while still holding persisted `session.workId`.
      if (!this.disposed && typeof this.options.hostRuntime?.listSessions === 'function') {
        const auditRows = kernel.store.all<{
          readonly id: RunId
          readonly work_id: WorkId
          readonly executor_id: string
        }>(
          `SELECT id, work_id, executor_id
           FROM runs
           WHERE executor_id LIKE 'audit:reviewer:%' AND work_id IS NOT NULL
           ORDER BY started_at DESC
           LIMIT 500`,
        )
        if (auditRows.length > 0) {
          const liveMap = await loadLiveSessionMap()
          const seenSids = new Set<string>()
          for (const row of auditRows) {
            if (this.disposed) break
            const sid = row.executor_id.slice('audit:reviewer:'.length).trim()
            if (!sid || seenSids.has(sid)) continue
            seenSids.add(sid)
            const sess = liveMap.get(sid)
            if (!sess || sess.archived) continue
            const targetWork = kernel.getWork(row.work_id)
            if (!targetWork) continue
            const existingSub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sid)
            if (existingSub?.active) continue
            try {
              kernel.bindSessionToWork(sid, row.work_id, {
                runId: row.id,
                mode: 'ask_only',
                actor: 'system:reconcile',
              })
              this.syncSessionWorkBinding(sid, row.work_id)
            } catch {
              // Best-effort historical orphan self-heal.
            }
          }
        }
      }

      const result = await this.reactor.executeBootRecovery(kernel, {
        candidates,
        delegationOutcomes,
      })
      this.bootRecoveryCompleted = true

      // D3 · Kick ready buffer scheduler after restart for pending mounted ready items.
      if (!this.disposed && this.options.hostRuntime && !this.isDrainPaused()) {
        const hasPendingReady = kernel
          .listWorks({ statuses: ['ready'], limit: 20 })
          .some(
            (w) =>
              w.autonomy !== 'off' &&
              w.traits.discussing !== true &&
              w.workspaceMountId !== null,
          )
        if (hasPendingReady) {
          this.reactor.scheduleFrontierTick()
        }
      }

      return result
    })().finally(() => {
      if (this.bootRecoveryInFlight === task) {
        this.bootRecoveryInFlight = null
      }
    })

    this.bootRecoveryInFlight = task
    return task
  }

  /** Return a snapshot of queued router batch items without eagerly opening SQLite. */
  getRouterBatchQueue(): readonly RouterBatchItem[] {
    if (this.disposed || !this.dispatcher) return []
    return this.dispatcher.getRouterBatchQueue()
  }

  /** Drain and return queued router batch items without eagerly opening SQLite. */
  drainRouterBatchQueue(): RouterBatchItem[] {
    if (this.disposed || !this.dispatcher) return []
    return this.dispatcher.drainRouterBatchQueue()
  }

  /** Subscribe to newly enqueued `WorkDispatcher` router batch / handback items. */
  onRouterBatchItem(listener: (item: RouterBatchItem) => void): () => void {
    if (this.disposed) return () => {}
    this.routerBatchListeners.add(listener)
    return () => {
      this.routerBatchListeners.delete(listener)
    }
  }

  private emitNewRouterBatchItems(
    dispatcher: WorkDispatcher,
    fallbackHandback?: Omit<RouterBatchItem, 'receivedAt' | 'source'> & {
      readonly fallbackSource: 'handback'
    },
  ): void {
    if (this.disposed || this.routerBatchListeners.size === 0) return
    const queued = dispatcher.drainRouterBatchQueue()
    let sawFallback = false
    for (const item of queued) {
      if (item.eventSeq <= this.lastNotifiedRouterBatchSeq) continue
      this.lastNotifiedRouterBatchSeq = item.eventSeq
      if (fallbackHandback && item.eventSeq === fallbackHandback.eventSeq) {
        sawFallback = true
      }
      for (const listener of [...this.routerBatchListeners]) {
        try {
          listener(item)
        } catch {
          // Never allow observer errors to disrupt Work dispatcher execution.
        }
      }
    }
    if (
      fallbackHandback &&
      !sawFallback &&
      fallbackHandback.eventSeq > this.lastNotifiedRouterBatchSeq
    ) {
      this.lastNotifiedRouterBatchSeq = fallbackHandback.eventSeq
      const synthesized: RouterBatchItem = {
        source: 'handback',
        channelId: fallbackHandback.channelId,
        threadKey: fallbackHandback.threadKey,
        actor: fallbackHandback.actor,
        text: fallbackHandback.text,
        eventSeq: fallbackHandback.eventSeq,
        receivedAt: (this.options.clock?.nowIso?.() ?? new Date().toISOString()),
        ...(fallbackHandback.fromRunId !== undefined ? { fromRunId: fallbackHandback.fromRunId } : {}),
        ...(fallbackHandback.fromWorkId !== undefined ? { fromWorkId: fallbackHandback.fromWorkId } : {}),
        ...(fallbackHandback.reason !== undefined ? { reason: fallbackHandback.reason } : {}),
        ...(fallbackHandback.payload !== undefined ? { payload: fallbackHandback.payload } : {}),
      }
      for (const listener of [...this.routerBatchListeners]) {
        try {
          listener(synthesized)
        } catch {
          // Never allow observer errors to disrupt Work dispatcher execution.
        }
      }
    }
  }

  /** Return persisted workspace mounts without eagerly creating an empty ledger. */
  listWorkspaceMounts(): readonly WorkspaceMount[] {
    if (this.disposed) return []
    if (!this.kernel && !existsSync(join(this.dataDir, 'ledger.sqlite'))) {
      return []
    }
    return this.ensureOpen().kernel.listWorkspaceMounts()
  }

  private recordQaOutput(runId: RunId, chunk: string): void {
    const existing = this.qaOutputByRunId.get(runId)
    const currentText = existing?.text ?? ''
    if (existing?.truncated) return
    const next = clampUtf8Head(currentText + chunk, MAX_QA_OUTPUT_BYTES_PER_RUN)
    this.qaOutputByRunId.set(runId, { text: next.text, truncated: next.truncated })
    this.trimQaOutputCache()
  }

  private recordQaCompletion(runId: RunId, summary: string): void {
    this.trackedActiveRunIds.delete(runId)
    const next = clampUtf8Head(summary, MAX_QA_OUTPUT_BYTES_PER_RUN)
    this.qaOutputByRunId.set(runId, { text: next.text, truncated: next.truncated })
    this.trimQaOutputCache()
  }

  private trimQaOutputCache(): void {
    while (this.qaOutputByRunId.size > MAX_QA_RUN_CACHE) {
      const oldestKey = this.qaOutputByRunId.keys().next().value
      if (oldestKey === undefined) break
      this.qaOutputByRunId.delete(oldestKey)
    }
  }

  private ensureOpen(skipReconcile = false): {
    readonly kernel: WorkKernel
    readonly dispatcher: WorkDispatcher
  } {
    if (this.disposed) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'MetisWorkService has been disposed')
    }
    if (this.kernel && this.dispatcher) {
      return { kernel: this.kernel, dispatcher: this.dispatcher }
    }

    const ledgerPath = join(this.dataDir, 'ledger.sqlite')
    const existedBeforeOpen = existsSync(ledgerPath)

    const kernel = createWorkKernel({
      dataDir: this.dataDir,
      clock: this.options.clock,
      idGen: this.options.idGen,
      classifier: this.options.intakeClassifier,
      anchorVerifier: this.options.anchorVerifier,
    })

    const executors: ExecutorPort[] = []
    let defaultExecutorId: string | undefined

    if (this.options.executor) {
      const wrapped = createCapturingExecutorProxy(
        this.options.executor,
        (runId, chunk) => this.recordQaOutput(runId, chunk),
        (runId, summary) => this.recordQaCompletion(runId, summary),
      )
      executors.push(wrapped)
      defaultExecutorId = wrapped.id
    }

    const dispatcher = createWorkDispatcher({
      kernel,
      executors,
      defaultExecutorId,
    })

    const originalHandback = dispatcher.handback.bind(dispatcher)
    dispatcher.handback = async (runId, input) => {
      const result = await originalHandback(runId, input)
      this.emitNewRouterBatchItems(dispatcher, {
        fallbackSource: 'handback',
        eventSeq: result.eventSeq,
        channelId: input.channelId ?? 'internal:handback',
        threadKey: input.threadKey ?? null,
        actor: input.actor ?? `run:${runId}`,
        text: input.reason,
        fromRunId: runId,
        fromWorkId: result.workId,
        reason: input.reason,
        payload: input.payload,
      })
      return result
    }

    const originalRouteInboundEvent = dispatcher.routeInboundEvent.bind(dispatcher)
    dispatcher.routeInboundEvent = async (signal, opts) => {
      const result = await originalRouteInboundEvent(signal, opts)
      this.emitNewRouterBatchItems(dispatcher)
      return result
    }

    this.kernel = kernel
    this.dispatcher = dispatcher
    if (!skipReconcile && existedBeforeOpen && !this.bootRecoveryCompleted) {
      void this.runBootRecovery().catch(() => {})
    }
    return { kernel, dispatcher }
  }

  private async resolveAskTargetProvider(): Promise<string | null> {
    if (!this.options.hostRuntime) {
      return null
    }

    let provider: string | null = null
    if (this.options.resolveAskProvider) {
      provider = await this.options.resolveAskProvider()
    } else if (typeof this.options.hostRuntime.listEngines === 'function') {
      try {
        const listed = await this.options.hostRuntime.listEngines()
        const engines = listed.engines ?? []
        const hostDefault =
          this.options.defaultModelStore?.getDefaultModel() ??
          this.options.hostRuntime.getDefaultModelConfig?.()?.defaultModel ??
          null
        if (hostDefault) {
          if (hostDefault.provider.toLowerCase().startsWith('acp:')) {
            const matchedAcp = engines.find((engine) => {
              if (!engine.available || engine.protocol !== 'acp') return false
              const canonical = engine.engineId.startsWith('acp:')
                ? engine.engineId
                : `acp:${engine.engineId}`
              return canonical.toLowerCase() === hostDefault.provider.toLowerCase()
            })
            if (matchedAcp) {
              provider = hostDefault.provider
            }
          } else if (this.options.onDshSessionPolicy) {
            const dshEngine = engines.find(
              (engine) => engine.available && engine.protocol === 'dsh',
            )
            if (dshEngine) {
              provider = 'dsh'
            }
          }
        }
        if (!provider) {
          const acpEngine = engines.find(
            (engine) => engine.available && engine.protocol === 'acp',
          )
          if (acpEngine) {
            provider = acpEngine.engineId.startsWith('acp:')
              ? acpEngine.engineId
              : `acp:${acpEngine.engineId}`
          } else if (this.options.onDshSessionPolicy) {
            const dshEngine = engines.find(
              (engine) => engine.available && engine.protocol === 'dsh',
            )
            if (dshEngine) {
              provider = 'dsh'
            }
          }
        }
      } catch {
        provider = null
      }
    } else if (this.options.defaultAskProvider) {
      provider = this.options.defaultAskProvider
    } else if (this.options.onDshSessionPolicy) {
      provider = 'dsh'
    }

    if (!provider) {
      return null
    }

    // Read-only runs on DSH fail closed unless a per-session policy hook is configured.
    if (!provider.startsWith('acp:') && !this.options.onDshSessionPolicy) {
      return null
    }
    return provider
  }

  private async resolveAskExecutor(
    dispatcher: WorkDispatcher,
    requestedExecutorId?: string,
  ): Promise<string | null> {
    if (this.options.executor) {
      return requestedExecutorId ?? this.options.executor.id
    }

    if (!this.options.hostRuntime) {
      return null
    }

    const provider = await this.resolveAskTargetProvider()
    if (!provider) {
      return null
    }

    if (!this.hostExecutorDriver) {
      this.hostExecutorDriver = createMetisHostExecutorDriver({
        id: 'metis-host',
        hostRuntime: this.options.hostRuntime,
        metisHome: this.metisHome,
        resolveTarget: async () => ({
          provider: (await this.resolveAskTargetProvider()) ?? provider,
        }),
        ...(this.options.resolveRoleIdForWorkKind
          ? { resolveRoleId: this.options.resolveRoleIdForWorkKind }
          : {}),
        ...(this.options.onDshSessionPolicy
          ? { onDshSessionPolicy: this.options.onDshSessionPolicy }
          : {}),
      })
      const wrapped = createCapturingExecutorProxy(
        this.hostExecutorDriver,
        (runId, chunk) => this.recordQaOutput(runId, chunk),
        (runId, summary) => this.recordQaCompletion(runId, summary),
      )
      dispatcher.registerExecutor(wrapped)
    }

    return requestedExecutorId ?? this.hostExecutorDriver.id
  }

  /** Cleanly stop active runs, release background pumps, and close SQLite. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    this.reactor.dispose()
    this.artifactBridge.dispose()

    for (const timer of this.pendingTriageTimers) {
      clearImmediate(timer)
    }
    this.pendingTriageTimers.clear()
    for (const controller of this.pendingTriageControllers) {
      controller.abort('service_disposed')
    }
    this.pendingTriageControllers.clear()

    const dispatcher = this.dispatcher
    const runIds = [...this.trackedActiveRunIds]
    this.trackedActiveRunIds.clear()

    if (dispatcher) {
      for (const runId of runIds) {
        await dispatcher.stopRun(runId, 'abort').catch(() => {})
      }
    }

    this.hostExecutorDriver?.dispose()
    this.hostExecutorDriver = null
    this.ownedProjectEnvResolver?.dispose()
    this.ownedProjectEnvResolver = null
    this.ownedEnvSettingsStore = null

    if (this.kernel) {
      try {
        this.kernel.close()
      } catch {
        // Ignore duplicate close errors during shutdown.
      }
    }

    this.kernel = null
    this.dispatcher = null
    this.qaOutputByRunId.clear()
    this.dispatchedRoleBySessionId.clear()
    this.routerBatchListeners.clear()
    this.eventBus.dispose()
    this.sidecarHub.dispose()
  }

  private resolveWorkToolPolicyForSession(
    sessionId: string,
    binding: SessionPolicyBinding | undefined,
    fallbackRoleId?: string,
  ): WorkToolPolicySpec {
    if (this.options.sessionPolicyRegistry?.isSidecarBinding(binding)) {
      return resolveWorkToolPolicyForMetisRole(undefined, { origin: 'sidecar' })
    }
    const roleId = binding?.roleId ?? fallbackRoleId ?? this.dispatchedRoleBySessionId.get(sessionId)
    const role = roleId ? this.options.roleRegistry?.getRole(roleId) : undefined
    return resolveWorkToolPolicyForMetisRole(role, {
      ...(binding?.origin ? { origin: binding.origin } : {}),
      ...(binding?.dshWorkPolicy ? { dshPolicy: binding.dshWorkPolicy } : {}),
      ...(roleId ? { fallbackRoleId: roleId } : {}),
    })
  }

  /**
   * Return the exact policy-trimmed Work tool catalog for a live DSH session
   * (`@metis/agent-base` `MetisWorkServiceLike.getToolDefinitionsForSession`).
   * Single SSOT shared byte-for-byte with `@metis/work-core` and ACP shim.
   */
  getToolDefinitionsForSession(sessionId: string): readonly McpToolDefinition[] {
    const sid = optStr(sessionId) ?? 'unknown'
    const binding = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
    if (this.options.sessionPolicyRegistry?.isSidecarBinding(binding)) {
      return []
    }
    const policy = this.resolveWorkToolPolicyForSession(sid, binding)
    return getWorkMcpToolDefinitions(policy)
  }

  private hasLedgerFileOnDisk(): boolean {
    return this.kernel !== null || existsSync(join(this.dataDir, 'ledger.sqlite'))
  }

  private readSafeWorkspaceArtifactFile(
    workspaceRoot: string | null | undefined,
    relPath: string,
  ): ResolvedArtifactFilePayload {
    const MAX_ARTIFACT_FILE_BYTES = 512 * 1024
    if (!workspaceRoot || !workspaceRoot.trim()) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'report_artifact(path) requires an active workspace directory',
        {
          op: 'report_artifact',
          path: relPath,
          hint: 'Pass inline "content" or bind this Work item to a mounted workspace directory.',
        },
      )
    }
    const trimmed = relPath.trim()
    if (!trimmed || trimmed.includes('\0') || isAbsolute(trimmed)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `report_artifact rejects invalid or absolute path "${relPath}"`,
        {
          op: 'report_artifact',
          path: relPath,
          hint: 'Pass a logical artifact slot (e.g. "specs/<slug>.md") or a clean workspace-relative path without ".." or absolute roots.',
        },
      )
    }
    if (isForbiddenWorkspaceMetisPath(trimmed)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `report_artifact forbids workspace .metis path "${relPath}"`,
        {
          op: 'report_artifact',
          path: relPath,
          hint: 'Never write .metis/** into the workspace; pass inline "content" with a logical slot path such as "specs/<slug>.md" so Metis persists it under METIS_HOME.',
        },
      )
    }
    const normalizedRel = trimmed.replace(/\\/g, '/')
    const segments = normalizedRel.split('/').filter((seg) => seg.length > 0)
    if (segments.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'report_artifact path must not be empty', {
        op: 'report_artifact',
        hint: 'Pass a relative file path inside the workspace.',
      })
    }
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `report_artifact rejects path traversal segment "${seg}" in "${relPath}"`,
          {
            op: 'report_artifact',
            path: relPath,
            hint: 'Use a clean workspace-relative path without "." or ".." segments.',
          },
        )
      }
      const lower = seg.toLowerCase()
      if (lower === '.git' || lower === '.env' || lower.startsWith('.env.')) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `report_artifact refuses sensitive path segment "${seg}" in "${relPath}"`,
          {
            op: 'report_artifact',
            path: relPath,
            hint: 'Never register .git internals or .env secret files as Work artifacts.',
          },
        )
      }
    }

    let canonicalRoot: string
    try {
      canonicalRoot = realpathSync(workspaceRoot)
    } catch {
      throw new WorkKernelError(
        'ERR_NOT_FOUND',
        `Workspace root does not exist: ${workspaceRoot}`,
        { op: 'report_artifact', path: relPath },
      )
    }

    // Walk every path component with lstatSync to reject any symlink traversal or symlink target.
    let cursor = canonicalRoot
    for (const seg of segments) {
      cursor = join(cursor, seg)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(cursor)
      } catch {
        throw new WorkKernelError(
          'ERR_NOT_FOUND',
          `Artifact file not found in workspace: ${normalizedRel}`,
          {
            op: 'report_artifact',
            path: normalizedRel,
            hint: 'Ensure the file exists inside the workspace before calling report_artifact.',
          },
        )
      }
      if (st.isSymbolicLink()) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `report_artifact refuses symlink component "${seg}" in "${relPath}"`,
          {
            op: 'report_artifact',
            path: normalizedRel,
            hint: 'Reference a regular workspace file rather than a symbolic link.',
          },
        )
      }
    }

    const targetStat = lstatSync(cursor)
    if (!targetStat.isFile()) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `report_artifact target "${normalizedRel}" is not a regular file`,
        {
          op: 'report_artifact',
          path: normalizedRel,
          hint: 'Pass the path to a regular UTF-8 text/markdown/json file (not a directory or FIFO).',
        },
      )
    }

    const canonicalTarget = realpathSync(cursor)
    const relCheck = relative(canonicalRoot, canonicalTarget)
    if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `report_artifact path "${normalizedRel}" escapes workspace root`,
        { op: 'report_artifact', path: normalizedRel },
      )
    }

    if (targetStat.size > MAX_ARTIFACT_FILE_BYTES) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `report_artifact file "${normalizedRel}" (${targetStat.size} B) exceeds 512 KiB limit`,
        {
          op: 'report_artifact',
          path: normalizedRel,
          maxBytes: MAX_ARTIFACT_FILE_BYTES,
          hint: 'Keep referenced artifact files <= 512 KiB or summarize key findings inline.',
        },
      )
    }

    const rawBytes = readFileSync(canonicalTarget)
    if (rawBytes.includes(0)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `report_artifact file "${normalizedRel}" appears to be binary (contains NUL bytes)`,
        {
          op: 'report_artifact',
          path: normalizedRel,
          hint: 'Use text/markdown/json files for report_artifact(path).',
        },
      )
    }

    const ext = extname(normalizedRel).toLowerCase()
    const mimeType =
      ext === '.md' || ext === '.markdown'
        ? 'text/markdown'
        : ext === '.json'
          ? 'application/json'
          : ext === '.diff' || ext === '.patch'
            ? 'text/x-diff'
            : 'text/plain'

    return {
      content: rawBytes.toString('utf8'),
      sourceRef: `file:${normalizedRel}`,
      mimeType,
    }
  }

  /**
   * Narrow bridge installed on `MetisHostRuntime` to support atomic
   * `sessions:create(workId)` pre-binding, session summary `workContextMeta`
   * observability, and per-turn `<METIS_EXECUTION_CONTEXT>` compilation.
   */
  asWorkSessionExecutionBridge(): WorkSessionExecutionBridge {
    const stageLabel = (stage: string | undefined): string => {
      switch (stage?.trim().toLowerCase()) {
        case 'shaping':
          return '立项'
        case 'plan_review':
          return '评审'
        case 'ready':
          return '就绪'
        case 'active':
          return '执行'
        case 'review':
          return '验收'
        case 'blocked':
          return '受阻'
        case 'done':
          return '完成'
        default:
          return stage?.trim() ?? ''
      }
    }

    const resolveEffectiveWorkIdPassive = (
      sessionId: string,
      explicitWorkId?: string,
    ): { readonly kernel: WorkKernel; readonly workId: KernelWorkId } | null => {
      if (this.disposed) return null
      if (!this.hasLedgerFileOnDisk()) return null
      let kernel = this.getKernelIfOpen()
      if (!kernel) {
        if (!explicitWorkId) return null
        kernel = this.ensureOpen(true).kernel
      }
      const candidate =
        (explicitWorkId as KernelWorkId | undefined) ??
        (() => {
          const sub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
          return sub?.active ? sub.workId : undefined
        })()
      if (!candidate) return null
      return { kernel, workId: candidate }
    }

    return {
      validateWorkForSessionBind: ({ workId }) => {
        if (!VALID_WORK_ID_RE.test(workId)) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_WORK_ID',
            error: `Invalid workId "${workId}": expected format wrk_...`,
          }
        }
        const { kernel } = this.ensureOpen()
        const work = kernel.getWork(workId as KernelWorkId)
        if (!work) {
          return {
            ok: false,
            status: 404,
            code: 'WORK_NOT_FOUND',
            error: `Work item "${workId}" not found`,
          }
        }
        return { ok: true, workId: work.id }
      },

      commitSessionWorkBinding: ({ sessionId, workId, roleId }) => {
        const { kernel } = this.ensureOpen()
        const roleSpec = roleId ? this.options.roleRegistry?.getRole(roleId) : undefined
        const archetype = roleSpec
          ? resolveMetisRoleArchetype(roleSpec)
          : roleId
            ? resolveMetisRoleArchetype({ id: roleId })
            : 'orchestrator'
        const isReadOnlyRole = archetype === 'explorer' || archetype === 'reviewer'
        const mode: SubscriptionMode = isReadOnlyRole ? 'ask_only' : 'direct'
        kernel.bindSessionToWork(sessionId, workId as KernelWorkId, {
          mode,
          actor: 'human',
        })
        this.eventBus.publish({
          kind: 'binding_updated',
          workId: workId as WorkId,
          sessionId,
          payload: { action: 'bind', mode, source: 'session_create' },
        })
      },

      unbindSessionWorkBinding: (sessionId) => {
        if (this.disposed) return
        let kernel = this.getKernelIfOpen()
        if (!kernel) {
          if (!this.hasLedgerFileOnDisk()) return
          kernel = this.ensureOpen(true).kernel
        }
        try {
          const prevSub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
          kernel.unbindSessionFromWork(sessionId, { actor: 'system:session_delete' })
          if (prevSub?.active) {
            this.eventBus.publish({
              kind: 'binding_updated',
              workId: prevSub.workId as WorkId,
              sessionId,
              payload: { action: 'unbind', source: 'session_delete' },
            })
          }
        } catch {
          // Best-effort cleanup.
        }
      },

      onHumanPromptInWorkSession: async ({ sessionId, workId, roleId }) => {
        const resolved = resolveEffectiveWorkIdPassive(sessionId, workId)
        if (!resolved) return
        await this.reactor.onHumanPromptInWorkSession(sessionId, resolved.workId, roleId)
      },

      resolveSessionWorkContextMeta: ({ sessionId, workId, roleId, cursor }) => {
        const resolved = resolveEffectiveWorkIdPassive(sessionId, workId)
        if (!resolved) return undefined
        const { kernel, workId: targetWorkId } = resolved
        const work = kernel.getWork(targetWorkId)
        if (!work) return undefined
        const roleSpec = roleId ? this.options.roleRegistry?.getRole(roleId) : undefined
        const archetype = roleSpec ? resolveMetisRoleArchetype(roleSpec) : undefined
        const compiled = compileSessionWorkContext(kernel.repo, work.id, {
          ...(roleId ? { roleId } : {}),
          ...(archetype ? { archetype } : {}),
          ...(roleSpec?.runtime?.workRole ? { workRole: roleSpec.runtime.workRole } : {}),
          kind: 'work_snapshot',
        })
        const hasDelivered = Boolean(cursor?.lastDeliveredWorkHash)
        const stageChanged =
          hasDelivered &&
          Boolean(cursor?.lastDeliveredWorkStage) &&
          cursor?.lastDeliveredWorkStage !== compiled.stage
        const hashChanged = hasDelivered && cursor?.lastDeliveredWorkHash !== compiled.hash
        const stale = hasDelivered && (stageChanged || hashChanged)
        const deliveryMode: HostSessionWorkContextMeta['deliveryMode'] = !hasDelivered
          ? 'pending_first_turn'
          : stale
            ? 'transition_or_delta_queued'
            : 'injected_execution_context'
        return {
          workId: work.id,
          injected: hasDelivered,
          deliveryMode,
          injectedRevision: hasDelivered ? (cursor?.lastDeliveredWorkRevision ?? 0) : 0,
          currentWorkRevision: compiled.revision,
          currentStage: compiled.stage,
          ...(cursor?.lastDeliveredWorkStage
            ? { deliveredStage: cursor.lastDeliveredWorkStage }
            : {}),
          ...(cursor?.lastDeliveryKind ? { lastDeliveryKind: cursor.lastDeliveryKind } : {}),
          stale,
          byteLength: hasDelivered
            ? (cursor?.lastDeliveryByteLength ?? compiled.byteLength)
            : compiled.byteLength,
          sections: compiled.sections,
          artifactCount: compiled.artifactCount,
          blockerCount: compiled.blockerCount,
          ...(cursor?.lastDeliveryUpdatedAtMs !== undefined
            ? { updatedAtMs: cursor.lastDeliveryUpdatedAtMs }
            : {}),
        }
      },

      prepareTurnExecutionContext: (input): PreparedTurnExecutionContext | null => {
        const resolved = resolveEffectiveWorkIdPassive(input.sessionId, input.workId)
        if (!resolved) return null
        const { kernel, workId: targetWorkId } = resolved
        const work = kernel.getWork(targetWorkId)
        if (!work) return null

        const roleId =
          input.roleId ??
          this.options.sessionPolicyRegistry?.getSessionBinding(input.sessionId)?.roleId ??
          this.dispatchedRoleBySessionId.get(input.sessionId)
        const roleSpec = roleId ? this.options.roleRegistry?.getRole(roleId) : undefined
        const archetype = roleSpec ? resolveMetisRoleArchetype(roleSpec) : undefined
        const workRole = roleSpec?.runtime?.workRole ?? undefined

        const canonicalSnapshot = compileSessionWorkContext(kernel.repo, work.id, {
          ...(roleId ? { roleId } : {}),
          ...(archetype ? { archetype } : {}),
          ...(workRole ? { workRole } : {}),
          kind: 'work_snapshot',
        })

        const cursor = input.cursor
        let effectiveKind: WorkExecutionContextKind
        let fromStage: string | undefined = input.fromStage

        if (input.forceKind) {
          effectiveKind = input.forceKind
        } else if (!cursor?.lastDeliveredWorkHash) {
          effectiveKind = 'work_snapshot'
        } else if (cursor.lastDeliveredWorkStage && cursor.lastDeliveredWorkStage !== work.status) {
          effectiveKind = 'work_transition'
          fromStage = fromStage ?? cursor.lastDeliveredWorkStage
        } else if (cursor.lastDeliveredWorkHash !== canonicalSnapshot.hash) {
          effectiveKind = 'work_delta'
        } else {
          // Zero-byte unchanged turn: ledger state matches last delivered snapshot hash!
          return null
        }

        const compiled =
          effectiveKind === 'work_snapshot' &&
          !input.handoffSummary &&
          !input.reviewFeedback &&
          !input.integrationRebase &&
          !input.inPlaceAttribution &&
          !input.restartRecovery &&
          !input.missingOutputs &&
          !input.shapingViolations &&
          !input.shapingNudgeMode &&
          !input.transitionReason
            ? canonicalSnapshot
            : compileSessionWorkContext(kernel.repo, work.id, {
                ...(roleId ? { roleId } : {}),
                ...(archetype ? { archetype } : {}),
                ...(workRole ? { workRole } : {}),
                kind: effectiveKind,
                ...(fromStage ? { fromStage } : {}),
                ...(input.transitionReason ? { transitionReason: input.transitionReason } : {}),
                ...(input.handoffSummary ? { handoffSummary: input.handoffSummary } : {}),
                ...(input.reviewFeedback ? { reviewFeedback: input.reviewFeedback } : {}),
                ...(input.integrationRebase ? { integrationRebase: input.integrationRebase } : {}),
                ...(input.inPlaceAttribution ? { inPlaceAttribution: input.inPlaceAttribution } : {}),
                ...(input.restartRecovery ? { restartRecovery: input.restartRecovery } : {}),
                ...(input.missingOutputs ? { missingOutputs: input.missingOutputs } : {}),
                ...(input.shapingViolations ? { shapingViolations: input.shapingViolations } : {}),
                ...(input.shapingNudgeMode ? { shapingNudgeMode: input.shapingNudgeMode } : {}),
              })

        const wireText = formatExecutionContextEnvelope({
          kind: effectiveKind,
          workId: work.id,
          stage: compiled.stage,
          revision: compiled.revision,
          ...(roleId ? { role: roleId } : {}),
          ...(fromStage ? { from: fromStage } : {}),
          ...(effectiveKind === 'work_transition' ? { to: compiled.stage } : {}),
          ...(input.reviewFeedback
            ? {
                round: `${input.reviewFeedback.round}/${input.reviewFeedback.maxRounds}`,
                ...(input.reviewFeedback.reviewArtifactId
                  ? { reviewArtifactId: input.reviewFeedback.reviewArtifactId }
                  : {}),
              }
            : {}),
          body: compiled.text,
        })

        let notice: HostExecutionContextNotice | undefined
        if (effectiveKind === 'work_transition') {
          const arrow =
            fromStage && fromStage !== compiled.stage
              ? `${stageLabel(fromStage)} → ${stageLabel(compiled.stage)}`
              : stageLabel(compiled.stage)
          const detail = input.handoffSummary
            ? `${arrow} · ${input.handoffSummary.trim().slice(0, 140)}`
            : arrow
          notice = { label: '阶段转移', detail, kind: 'work_transition' }
        } else if (effectiveKind === 'review_feedback') {
          const fb = input.reviewFeedback
          const roundText = fb ? ` (${fb.round}/${fb.maxRounds})` : ''
          const detail = fb?.summary
            ? `自动返工${roundText} · ${fb.summary.slice(0, 140)}`
            : `自动返工${roundText} · 请根据审查反馈修复并重验`
          notice = { label: '审查返工', detail, kind: 'review_feedback' }
        } else if (effectiveKind === 'missing_outputs_nudge') {
          const detail =
            input.missingOutputs && input.missingOutputs.length > 0
              ? `请补齐预期产出：${input.missingOutputs.join('、').slice(0, 160)}`
              : '请补齐预期产出后再提交验收'
          notice = { label: '产出补齐', detail, kind: 'missing_outputs_nudge' }
        } else if (effectiveKind === 'shaping_contract_nudge') {
          const isMermaidRepair = input.shapingNudgeMode === 'mermaid_repair'
          const detail =
            input.shapingViolations && input.shapingViolations.length > 0
              ? isMermaidRepair
                ? `图表语法自愈：${input.shapingViolations[0]!.slice(0, 160)}`
                : `立项预检修复：${input.shapingViolations[0]!.slice(0, 160)}`
              : isMermaidRepair
                ? '检测到 Mermaid 图表语法问题，正在自动修复后等待确认'
                : '请补齐立项架构图、契约与验收标准后再提交就绪'
          notice = {
            label: isMermaidRepair ? '图表自愈' : '立项预检',
            detail,
            kind: 'shaping_contract_nudge',
          }
        } else if (effectiveKind === 'integration_rebase') {
          const rb = input.integrationRebase
          const attemptText = rb ? ` (${rb.attempt}/${rb.maxAttempts})` : ''
          const detail =
            rb && rb.conflictPaths.length > 0
              ? `隔离变基${attemptText} · 冲突：${rb.conflictPaths.join('、').slice(0, 140)}`
              : `隔离变基${attemptText} · 请变基至目标分支并重跑验证`
          notice = { label: '合入变基', detail, kind: 'integration_rebase' }
        } else if (effectiveKind === 'in_place_attribution') {
          const attr = input.inPlaceAttribution
          const attemptText = attr ? ` (${attr.attempt}/${attr.maxAttempts})` : ''
          const detail =
            attr && attr.undeclaredPaths.length > 0
              ? `归因清理${attemptText} · 待甄别：${attr.undeclaredPaths.join('、').slice(0, 140)}`
              : `归因清理${attemptText} · 请清理临时文件并补报交付清单`
          notice = { label: '归因清理', detail, kind: 'in_place_attribution' }
        } else if (effectiveKind === 'host_restart_recovery') {
          const rec = input.restartRecovery
          const label = rec?.cause === 'planned_drain' ? '重启续跑' : '崩溃自愈'
          const detail =
            rec?.cause === 'planned_drain'
              ? `优雅重启后自动续跑 (${rec.interruptedStage})`
              : `异常重启后自动对账续跑 (${rec?.interruptedStage ?? compiled.stage} ${rec?.attempt ?? 1}/${rec?.maxAttempts ?? 2})`
          notice = { label, detail, kind: 'host_restart_recovery' }
        } else if (input.forceKind === 'work_snapshot') {
          notice = {
            label: '事项上下文',
            detail: `${work.id} · ${stageLabel(compiled.stage)} v${compiled.revision}`,
            kind: 'work_snapshot',
          }
        }

        return {
          workId: work.id,
          kind: effectiveKind,
          revision: compiled.revision,
          stage: compiled.stage,
          stateHash: canonicalSnapshot.hash,
          byteLength: compiled.byteLength,
          sections: compiled.sections,
          artifactCount: compiled.artifactCount,
          blockerCount: compiled.blockerCount,
          wireText,
          ...(notice ? { notice } : {}),
        }
      },
    }
  }

  private buildDefaultArtifactSlot(
    artifactKind: WorkArtifactKind,
    label: string | undefined,
  ): string {
    const folderByKind: Readonly<Record<WorkArtifactKind, string>> = {
      spec: 'specs',
      digest: 'digests',
      proof: 'deliveries',
      diff: 'deliveries',
      review: 'reviews',
      decision: 'decisions',
      lesson: 'lessons',
      note: 'notes',
      media: 'media',
    }
    const folder = folderByKind[artifactKind] ?? 'notes'
    const slug = (label ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
    const fileName = slug ? `${slug}.md` : `${artifactKind}-${Date.now().toString(36)}.md`
    return `${folder}/${fileName}`
  }

  private resolveManagedArtifactSlot(
    rawPath: string | undefined,
    artifactKind: WorkArtifactKind,
    fallbackLabel: string | undefined,
  ): string | null {
    if (rawPath && rawPath.trim().length > 0) {
      const trimmed = rawPath.trim()
      const parsedUri = parseMetisArtifactUri(trimmed)
      if (parsedUri?.kind === 'session_artifact') {
        return parsedUri.slot
      }
      if (parsedUri?.kind === 'work_artifact') {
        return this.buildDefaultArtifactSlot(artifactKind, fallbackLabel)
      }
      return normalizeMetisLogicalSlot(trimmed)
    }
    return this.buildDefaultArtifactSlot(artifactKind, fallbackLabel)
  }

  private async notifySessionArtifactUpdate(sessionId: string): Promise<void> {
    if (
      !sessionId ||
      sessionId === 'unknown' ||
      !this.options.fileArtifactStore ||
      typeof this.options.hostRuntime?.emitArtifactUpdate !== 'function'
    ) {
      return
    }
    const updated = await this.options.fileArtifactStore.listArtifacts(sessionId).catch(() => null)
    if (updated) {
      this.options.hostRuntime.emitArtifactUpdate(sessionId, updated)
    }
  }

  private async readSessionManagedArtifactFile(
    sessionId: string,
    relPath: string,
  ): Promise<ResolvedArtifactFilePayload | null> {
    if (!this.options.fileArtifactStore || !sessionId || sessionId === 'unknown') {
      return null
    }
    const trimmed = relPath.trim()
    const parsedUri = parseMetisArtifactUri(trimmed)
    const candidateSlot =
      parsedUri?.kind === 'session_artifact'
        ? parsedUri.slot
        : !trimmed.startsWith('metis://')
          ? normalizeMetisLogicalSlot(trimmed)
          : null
    if (!candidateSlot) return null
    const read = await this.options.fileArtifactStore
      .readArtifact(sessionId, { relativePath: candidateSlot })
      .catch(() => null)
    if (!read || read.encoding === 'base64') return null
    return {
      content: read.content,
      sourceRef: formatSessionArtifactUri(candidateSlot),
      mimeType: read.artifact.mimeType,
    }
  }

  /**
   * Unified in-process / InternalCapabilityBridge Work tool execution entrypoint.
   * Used by both DSH native tools (`@metis/agent-base`) and ACP `metis-work` shim.
   */
  async callTool(
    ctx: { readonly sessionId: string; readonly cwd?: string },
    tool: 'work_query' | 'work_mutate' | 'work_recall' | 'work_signal',
    args: Record<string, unknown>,
  ): Promise<{ readonly result: unknown; readonly isError?: boolean }> {
    const sessionId = optStr(ctx.sessionId) ?? 'unknown'
    const binding = this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)
    if (this.options.sessionPolicyRegistry?.isSidecarBinding(binding)) {
      return {
        isError: true,
        result: {
          error: 'Sidecar sessions operate in strict zero-tool read-only mode',
          code: 'PERMISSION_DENIED',
        },
      }
    }

    const rawOpPre = typeof args.op === 'string' ? args.op.trim().toLowerCase() : ''
    const requestedWorkIdPre = optStr(args.workId) as WorkId | undefined
    const rawPayloadPre = isRecord(args.payload) ? args.payload : {}

    // Standalone (unbound) session `work_signal(op="report_artifact")`:
    // Persist directly into `$METIS_HOME/artifacts/<safeSessionSlug>/` WITHOUT cold-opening SQLite!
    if (
      tool === 'work_signal' &&
      rawOpPre === 'report_artifact' &&
      !binding?.workId &&
      !requestedWorkIdPre
    ) {
      let existingSubWorkId: KernelWorkId | undefined
      if (this.getKernelIfOpen() || existsSync(join(this.dataDir, 'ledger.sqlite'))) {
        const subPre = this.ensureOpen().kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
        if (subPre && subPre.active) {
          existingSubWorkId = subPre.workId
        }
      }
      if (!existingSubWorkId) {
        const effectiveRoleId =
          binding?.roleId ?? this.dispatchedRoleBySessionId.get(sessionId)
        const policy = this.resolveWorkToolPolicyForSession(sessionId, binding, effectiveRoleId)
        const rawKind = optStr(
          args.artifactKind ?? args.kind ?? rawPayloadPre.artifactKind ?? rawPayloadPre.kind,
        )
        const artifactKind = (rawKind ? parseWorkArtifactKind(rawKind) : 'note') as
          | WorkArtifactKind
          | undefined
        if (!artifactKind) {
          return {
            isError: true,
            result: {
              error: `Invalid artifactKind '${String(rawKind)}'. Allowed: ${WORK_ARTIFACT_KINDS.join(', ')}`,
              code: 'ERR_INVALID_INPUT',
              op: 'report_artifact',
            },
          }
        }
        if (
          !policy.canSignal ||
          !policy.signalOps.includes('report_artifact') ||
          !policy.artifactKinds.includes(artifactKind)
        ) {
          return {
            isError: true,
            result: {
              error: `ERR_FORBIDDEN_IN_ASK_MODE: work_signal(report_artifact, ${artifactKind}) is not permitted for role '${effectiveRoleId ?? policy.profileId ?? 'unknown'}'`,
              code: 'ERR_FORBIDDEN_IN_ASK_MODE',
              op: 'report_artifact',
            },
          }
        }

        const content =
          typeof args.content === 'string'
            ? args.content
            : typeof rawPayloadPre.content === 'string'
              ? rawPayloadPre.content
              : undefined
        const title = optStr(args.title ?? rawPayloadPre.title)
        const summary = optStr(args.summary ?? rawPayloadPre.summary)
        const rawPath = optStr(args.path ?? rawPayloadPre.path)
        const rawSourceRef = optStr(args.sourceRef ?? rawPayloadPre.sourceRef)
        const rawL2 = args.l2 ?? args.l2Detail ?? rawPayloadPre.l2 ?? rawPayloadPre.l2Detail

        const compliance = await validateDeliverableCompliance({
          artifactKind,
          title,
          summary,
          content,
          path: rawPath,
          sourceRef: rawSourceRef,
          l2: rawL2,
          requireSpecEnvelope: false,
          metisHome: this.metisHome,
        })
        if (!compliance.ok) {
          const isPathErr = compliance.violations.some((v) => v.code === 'FORBIDDEN_METIS_PATH')
          return {
            isError: true,
            result: {
              error: compliance.message,
              code: isPathErr ? 'ERR_WORKSPACE_PATH_ESCAPE' : 'ERR_INVALID_INPUT',
              op: 'report_artifact',
              hint: compliance.hint,
              violations: compliance.violations,
            },
          }
        }

        if (typeof content !== 'string' || content.trim().length === 0) {
          return {
            isError: true,
            result: {
              error: 'Standalone work_signal(report_artifact) requires non-empty inline "content" (<= 512 KiB)',
              code: 'ERR_INVALID_INPUT',
              op: 'report_artifact',
              hint: 'Pass inline "content" with a logical slot path such as "specs/<slug>.md" or "digests/<slug>.md".',
            },
          }
        }
        const MAX_STANDALONE_BYTES = 512 * 1024
        if (Buffer.byteLength(content, 'utf8') > MAX_STANDALONE_BYTES) {
          return {
            isError: true,
            result: {
              error: `Standalone work_signal(report_artifact) content exceeds 512 KiB limit`,
              code: 'ERR_INVALID_INPUT',
              op: 'report_artifact',
            },
          }
        }
        const slot = this.resolveManagedArtifactSlot(rawPath, artifactKind, title ?? summary)
        if (!slot) {
          return {
            isError: true,
            result: {
              error: `Invalid logical artifact slot path: "${rawPath ?? ''}"`,
              code: 'ERR_WORKSPACE_PATH_ESCAPE',
              op: 'report_artifact',
              hint: 'Use a clean POSIX relative slot like "specs/<slug>.md" or "digests/<slug>.md" without "..", leading "/", or ".metis/".',
            },
          }
        }
        if (!this.options.fileArtifactStore) {
          return {
            isError: true,
            result: {
              error: 'Session file artifact store is unavailable on this host',
              code: 'INTERNAL_ERROR',
              op: 'report_artifact',
            },
          }
        }

        const saved = await this.options.fileArtifactStore.saveArtifact({
          sessionId,
          relativePath: slot,
          title: title ?? slot,
          summary: summary ?? title ?? slot,
          artifactType: artifactKind,
          content,
          originRoleId: effectiveRoleId,
        })
        await this.notifySessionArtifactUpdate(sessionId)
        return {
          isError: false,
          result: {
            ok: true,
            mode: 'session_artifact',
            uri: formatSessionArtifactUri(slot),
            sessionArtifactId: saved.id,
            slot,
            artifact: saved,
          },
        }
      }
    }

    const { kernel, dispatcher } = this.ensureOpen()

    let boundWorkId: KernelWorkId | undefined = binding?.workId as KernelWorkId | undefined
    const sub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
    if (!boundWorkId && sub && sub.active) {
      boundWorkId = sub.workId
    }
    const boundRunId = sub && sub.active && sub.runId ? sub.runId : undefined
    const boundRun = boundRunId ? kernel.getRun(boundRunId) : null

    let effectiveRoleId: string | undefined = binding?.roleId
    if (!effectiveRoleId) {
      effectiveRoleId = this.dispatchedRoleBySessionId.get(sessionId)
    }
    if (!effectiveRoleId && boundRun) {
      if (boundRun.kind === 'audit' || boundRun.executorId.startsWith('audit:reviewer:')) {
        effectiveRoleId = 'reviewer'
      } else if (boundRun.kind === 'ask') {
        effectiveRoleId = 'explorer'
      } else {
        const createdEv = kernel.listEvents({
          runId: boundRun.id,
          type: 'run.created',
          limit: 1,
        })[0]
        if (typeof createdEv?.payload.roleId === 'string' && createdEv.payload.roleId.trim()) {
          effectiveRoleId = createdEv.payload.roleId.trim()
        } else if (boundRun.summary.startsWith('dispatched:')) {
          effectiveRoleId = boundRun.summary.slice('dispatched:'.length).trim() || undefined
        }
      }
    }

    const policy = this.resolveWorkToolPolicyForSession(sessionId, binding, effectiveRoleId)
    const allowedWorkspaceRoots = this.collectAllowedDispatchRoots(kernel)

    const resolveWorkspaceRootForArtifact = (): string | null => {
      if (boundWorkId) {
        const activeLease = kernel.findActiveWriteLeaseForWork(boundWorkId)
        if (activeLease && activeLease.checkoutPath.trim().length > 0) {
          return activeLease.checkoutPath
        }
        const work = kernel.getWork(boundWorkId)
        if (work?.workspaceMountId) {
          const mount = kernel.repo.getMount(work.workspaceMountId)
          if (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0) {
            return mount.rootPath
          }
        }
      }
      return optStr(ctx.cwd) ?? optStr(binding?.cwd) ?? null
    }

    const resolveArtifactFileForSession = async (
      relPath: string,
    ): Promise<ResolvedArtifactFilePayload> => {
      const fromManaged = await this.readSessionManagedArtifactFile(sessionId, relPath)
      if (fromManaged) return fromManaged
      return this.readSafeWorkspaceArtifactFile(resolveWorkspaceRootForArtifact(), relPath)
    }

    const mcpServer = createWorkMcpServer(kernel, {
      policy,
      ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
      sessionId,
      ...(boundWorkId ? { boundWorkId } : {}),
      ...(boundRunId ? { boundRunId } : {}),
      ...(allowedWorkspaceRoots.length > 0 ? { allowedWorkspaceRoots } : {}),
      dispatcher,
      actor: `session:${sessionId}`,
      ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      resolveArtifactFile: resolveArtifactFileForSession,
    })

    try {
      const rawOp = typeof args.op === 'string' ? args.op.trim().toLowerCase() : ''
      const requestedWorkId = optStr(args.workId) as WorkId | undefined
      const rawPayload = isRecord(args.payload) ? args.payload : {}
      // Merge flat top-level V2 signal fields over legacy `args.payload` so downstream helpers
      // handle both flat V2 calls and legacy payloads uniformly.
      const flatExtras: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(args)) {
        if (k === 'op' || k === 'workId' || k === 'runId' || k === 'payload') continue
        flatExtras[k] = v
      }
      const mergedSignalPayload: Record<string, unknown> = { ...rawPayload, ...flatExtras }

      if (tool === 'work_signal') {
        if (boundWorkId && requestedWorkId && requestedWorkId !== boundWorkId) {
          throw new WorkKernelError(
            'ERR_FORBIDDEN_IN_ASK_MODE',
            `ERR_FORBIDDEN_IN_ASK_MODE: work_signal(${rawOp || 'unknown'}) for work '${requestedWorkId}' is forbidden for session bound to work '${boundWorkId}'`,
            {
              tool,
              op: rawOp,
              workId: requestedWorkId,
              boundWorkId,
              hint: `Omit workId or pass bound workId "${boundWorkId}".`,
            },
          )
        }

        if (rawOp === 'propose_split') {
          if (!boundWorkId || !policy.canSignal || !policy.signalOps.includes('propose_split')) {
            throw new WorkKernelError(
              'ERR_FORBIDDEN_IN_ASK_MODE',
              `ERR_FORBIDDEN_IN_ASK_MODE: work_signal(propose_split) is not permitted for role '${effectiveRoleId ?? policy.profileId ?? 'unknown'}' or unbound session`,
              {
                tool,
                op: rawOp,
                roleId: effectiveRoleId ?? null,
                boundWorkId: boundWorkId ?? null,
                hint: 'propose_split requires a planner or orchestrator session bound to a Work item.',
              },
            )
          }
        }

        if (rawOp === 'report_blocker') {
          if (!boundWorkId || !policy.canSignal || !policy.signalOps.includes('report_blocker')) {
            throw new WorkKernelError(
              'ERR_FORBIDDEN_IN_ASK_MODE',
              `ERR_FORBIDDEN_IN_ASK_MODE: work_signal(report_blocker) is not permitted for role '${effectiveRoleId ?? policy.profileId ?? 'unknown'}' or unbound session`,
              {
                tool,
                op: rawOp,
                roleId: effectiveRoleId ?? null,
                boundWorkId: boundWorkId ?? null,
                hint: 'report_blocker requires a write-enabled orchestrator or worker session bound to a Work item.',
              },
            )
          }
        }
      }

      if (tool === 'work_signal' && rawOp === 'report_blocker' && boundWorkId) {
        if (!mcpServer.allowedVerbs.includes('work_signal')) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "Tool 'work_signal' is not enabled for this role", {
            tool,
            op: rawOp,
          })
        }
        if (args.runId !== undefined && typeof args.runId !== 'string') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'work_signal "runId" must be a string', {
            op: rawOp,
          })
        }
        const signalSummary = optStr(args.summary) ?? optStr(rawPayload.summary)
        if (!signalSummary && !optStr(mergedSignalPayload.reason)) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'work_signal(report_blocker) requires a non-empty summary',
            {
              op: 'report_blocker',
              hint: 'Pass "summary" describing the external blocker or non-blocking finding.',
            },
          )
        }
        const blockerWorkIdCheck = optStr(mergedSignalPayload.blockerWorkId)
        if (blockerWorkIdCheck && !kernel.getWork(blockerWorkIdCheck as KernelWorkId)) {
          throw new WorkKernelError(
            'ERR_NOT_FOUND',
            `work_signal(report_blocker) blockerWorkId not found: ${blockerWorkIdCheck}`,
            {
              op: 'report_blocker',
              blockerWorkId: blockerWorkIdCheck,
              hint: 'Verify blockerWorkId via work_query(op="list") or omit it for an external blocker.',
            },
          )
        }
        // Execute guarded ledger mutation FIRST so quota/depth/ignoredBlockers rejections never leave a stray signal event.
        const blockerRes = handleReportBlockerSignal({
          kernel,
          workId: boundWorkId,
          runId: boundRunId ?? null,
          actor: mcpServer.actor,
          summary: signalSummary,
          payload: mergedSignalPayload,
          eventBus: this.eventBus,
          enrichWork: (w) => this.enrichWorkRecord(kernel, w),
          scheduleAutopilotFrontier: () => this.reactor.scheduleAutopilotFrontier(),
        })
        const result = await mcpServer.callTool(tool, args)
        const finalResult = isRecord(result)
          ? {
              ...result,
              nonBlocking: blockerRes.nonBlocking,
              blocked: blockerRes.blocked,
              ...(blockerRes.blockerWork ? { blockerWork: blockerRes.blockerWork } : {}),
              ...(blockerRes.edge ? { edge: blockerRes.edge } : {}),
            }
          : {
              result,
              nonBlocking: blockerRes.nonBlocking,
              blocked: blockerRes.blocked,
              ...(blockerRes.blockerWork ? { blockerWork: blockerRes.blockerWork } : {}),
              ...(blockerRes.edge ? { edge: blockerRes.edge } : {}),
            }
        return { result: finalResult, isError: false }
      }

      if (tool === 'work_signal' && rawOp === 'report_artifact') {
        const rawKind = optStr(
          args.artifactKind ?? args.kind ?? rawPayload.artifactKind ?? rawPayload.kind,
        )
        const parsedKind = rawKind ? parseWorkArtifactKind(rawKind) : 'note'
        if (parsedKind) {
          const targetWorkId = (requestedWorkId ?? boundWorkId) as KernelWorkId | undefined
          const targetWork = targetWorkId ? kernel.getWork(targetWorkId) : null
          const inlineContent =
            typeof args.content === 'string'
              ? args.content
              : typeof rawPayload.content === 'string'
                ? rawPayload.content
                : undefined
          const rawPath = optStr(args.path ?? rawPayload.path)
          const rawSourceRef = optStr(args.sourceRef ?? rawPayload.sourceRef)
          const rawL2 = args.l2 ?? args.l2Detail ?? rawPayload.l2 ?? rawPayload.l2Detail
          const requireSpecEnvelope =
            parsedKind === 'spec' &&
            Boolean(targetWork) &&
            (targetWork!.status === 'shaping' ||
              targetWork!.status === 'plan_review' ||
              targetWork!.status === 'ready') &&
            targetWork!.sizingTier !== 'atomic'

          // Pre-check path/URI/L2/inline content before resolving any external file.
          let contentToValidate = inlineContent
          if (contentToValidate === undefined && rawPath && !isForbiddenWorkspaceMetisPath(rawPath)) {
            const parsedUriCheck = rawPath.startsWith('metis://')
              ? parseMetisArtifactUri(rawPath)
              : true
            if (parsedUriCheck) {
              try {
                const resolved = await resolveArtifactFileForSession(rawPath)
                contentToValidate = resolved.content
              } catch {
                // Defer missing/escape file errors to mcpServer.callTool unless caught below.
              }
            }
          }

          const compliance = await validateDeliverableCompliance({
            artifactKind: parsedKind,
            title: optStr(args.title ?? rawPayload.title),
            summary: optStr(args.summary ?? rawPayload.summary),
            content: contentToValidate,
            path: rawPath,
            sourceRef: rawSourceRef,
            l2: rawL2,
            sizingTier: targetWork?.sizingTier ?? null,
            stage: targetWork?.status ?? null,
            requireSpecEnvelope,
            metisHome: this.metisHome,
          })
          if (!compliance.ok) {
            const isPathErr = compliance.violations.some((v) => v.code === 'FORBIDDEN_METIS_PATH')
            throw new WorkKernelError(
              isPathErr ? 'ERR_WORKSPACE_PATH_ESCAPE' : 'ERR_INVALID_INPUT',
              compliance.message,
              {
                op: 'report_artifact',
                hint: compliance.hint,
                violations: compliance.violations,
              },
            )
          }
        }
      }

      const result = await mcpServer.callTool(tool, args)
      let finalResult: unknown = result

      if (
        tool === 'work_signal' &&
        rawOp === 'report_artifact' &&
        isRecord(result) &&
        isRecord(result.artifact) &&
        typeof result.artifact.id === 'string' &&
        typeof result.artifact.workId === 'string'
      ) {
        const recordedArt = result.artifact as unknown as WorkArtifactDto
        const workUri = formatWorkArtifactUri(
          recordedArt.workId as WorkId,
          recordedArt.id as WorkArtifactId,
        )
        const inlineContent =
          typeof args.content === 'string'
            ? args.content
            : typeof rawPayload.content === 'string'
              ? rawPayload.content
              : undefined
        if (
          inlineContent !== undefined &&
          this.options.fileArtifactStore &&
          sessionId &&
          sessionId !== 'unknown'
        ) {
          const l2Slot =
            typeof recordedArt.l2Detail.slot === 'string'
              ? recordedArt.l2Detail.slot
              : typeof recordedArt.l2Detail.relativePath === 'string'
                ? recordedArt.l2Detail.relativePath
                : undefined
          const mirrorSlot = this.resolveManagedArtifactSlot(
            l2Slot ?? optStr(args.path ?? rawPayload.path),
            recordedArt.kind as WorkArtifactKind,
            recordedArt.title,
          )
          if (mirrorSlot) {
            await this.options.fileArtifactStore
              .saveArtifact({
                sessionId,
                relativePath: mirrorSlot,
                title: recordedArt.title,
                summary: recordedArt.l1Summary,
                artifactType: recordedArt.kind,
                content: inlineContent,
                originRoleId: effectiveRoleId,
              })
              .then(() => this.notifySessionArtifactUpdate(sessionId))
              .catch(() => {
                // Best-effort session warehouse mirror; Work CAS record is authoritative.
              })
          }
        }
        finalResult = {
          ...result,
          uri: workUri,
        }
      }
      if (tool === 'work_mutate' || tool === 'work_signal') {
        const targetWorkId =
          (typeof args.id === 'string' && args.id.startsWith('wrk_')
            ? (args.id as WorkId)
            : typeof args.workId === 'string' && args.workId.startsWith('wrk_')
              ? (args.workId as WorkId)
              : isRecord(result) && isRecord(result.work) && typeof result.work.id === 'string'
                ? (result.work.id as WorkId)
                : boundWorkId) ?? null
        const signalSummary = optStr(args.summary) ?? optStr(rawPayload.summary)

        if (tool === 'work_signal' && rawOp === 'propose_split' && boundWorkId && targetWorkId === boundWorkId) {
          const splitRes = handleProposeSplitSignal({
            kernel,
            workId: boundWorkId,
            runId: boundRunId ?? null,
            actor: mcpServer.actor,
            summary: signalSummary,
            payload: mergedSignalPayload,
            eventBus: this.eventBus,
            enrichWork: (w) => this.enrichWorkRecord(kernel, w),
          })
          finalResult = isRecord(result)
            ? { ...result, proposal: splitRes.proposal, validation: splitRes.validation }
            : { result, proposal: splitRes.proposal, validation: splitRes.validation }
          return { result: finalResult, isError: false }
        }

        const kind =
          rawOp === 'edge'
            ? 'edge_updated'
            : tool === 'work_signal' &&
                (rawOp === 'andon' ||
                  rawOp === 'human_action' ||
                  rawOp === 'needs_input' ||
                  rawOp === 'report_blocker')
              ? 'decision_queue_updated'
              : 'work_upserted'
        const updatedWork = targetWorkId ? kernel.getWork(targetWorkId) ?? undefined : undefined
        this.eventBus.publish({
          kind,
          workId: targetWorkId,
          ...(boundRunId ? { runId: boundRunId } : {}),
          sessionId,
          projectKey: updatedWork?.projectKey ?? null,
          ...(updatedWork ? { work: this.enrichWorkRecord(kernel, updatedWork) } : {}),
          payload: { tool, op: rawOp },
        })
      }
      return { result: finalResult, isError: false }
    } catch (error) {
      if (error instanceof WorkKernelError) {
        const details = isRecord(error.details) ? error.details : undefined
        const op = typeof details?.op === 'string' ? details.op : typeof args.op === 'string' ? args.op : undefined
        const hint = typeof details?.hint === 'string' ? details.hint : undefined
        const violations = Array.isArray(details?.violations) ? details.violations : undefined
        return {
          isError: true,
          result: {
            error: error.message,
            code: error.code,
            ...(op ? { op } : {}),
            ...(hint ? { hint } : {}),
            ...(violations ? { violations } : {}),
            ...(error.details ? { details: error.details } : {}),
          },
        }
      }
      return {
        isError: true,
        result: {
          error: error instanceof Error ? error.message : String(error),
          code: 'INTERNAL_ERROR',
        },
      }
    }
  }

  // -------------------------------------------------------------------------
  // Endpoint Implementations
  // -------------------------------------------------------------------------

  getDigest(opts: { readonly projectKey?: string; readonly limit?: number } = {}): WorkDigestResponse {
    const { kernel, dispatcher } = this.ensureOpen()
    const digest = kernel.buildDigest({
      focusProjectKey: opts.projectKey,
      topReadyLimit: opts.limit ?? 10,
    })
    const activeRuns = kernel
      .listRuns({
        statuses: ['queued', 'running', 'paused', 'parked'],
        limit: 30,
      })
      .filter((run) => !isCoordinatorRun(run))
    return {
      ok: true,
      supported: true,
      generatedAt: digest.generatedAt,
      attentionLevel: digest.attentionLevel,
      backpressure: digest.backpressure,
      counts: digest.counts,
      topReady: digest.topReady,
      pendingReviewCards: digest.pendingReviewCards.map(localizeCardChecklists),
      conflictCards: digest.conflictCards.map(localizeCardChecklists),
      staleWorkIds: digest.staleWorkIds,
      activeRuns,
      pool: dispatcher.getPoolStatus(),
      schemaVersion: kernel.getSchemaVersion(),
    }
  }

  listItems(opts: {
    readonly statuses?: readonly WorkStatus[]
    readonly projectKey?: string
    readonly cadence?: WorkRecordDto['cadence']
    readonly lens?: string
    readonly stale?: boolean
    readonly q?: string
    readonly limit?: number
    readonly includeCards?: boolean
  } = {}): WorkListResponse {
    const { kernel } = this.ensureOpen()
    const limit = opts.limit ?? 100
    const includeCards = opts.includeCards !== false

    let works: Work[]
    if (opts.q && opts.q.trim().length > 0) {
      const hits = kernel.searchWorks(opts.q, {
        filterProjectKey: opts.projectKey,
        projectKey: opts.projectKey,
        limit: Math.max(limit * 2, 100),
      })
      works = hits.map((hit) => hit.work)
      if (opts.statuses && opts.statuses.length > 0) {
        const statusSet = new Set(opts.statuses)
        works = works.filter((w) => statusSet.has(w.status))
      }
      if (opts.cadence !== undefined) {
        works = works.filter((w) => w.cadence === opts.cadence)
      }
    } else {
      works = kernel.listWorks({
        statuses: opts.statuses && opts.statuses.length > 0 ? opts.statuses : undefined,
        projectKey: opts.projectKey,
        cadence: opts.cadence,
        limit: opts.lens !== undefined || opts.stale !== undefined ? 500 : limit,
      })
    }

    if (opts.lens !== undefined) {
      const normalizedLens = opts.lens.trim().toLowerCase()
      works = works.filter((w) => {
        const traitLens =
          typeof w.traits.lens === 'string'
            ? w.traits.lens.trim().toLowerCase()
            : typeof w.traits.domain === 'string'
              ? w.traits.domain.trim().toLowerCase()
              : undefined
        return traitLens === normalizedLens
      })
    }

    if (opts.stale !== undefined) {
      works = works.filter((w) => (w.traits.stale === true) === opts.stale)
    }

    const total = works.length
    const sliced = works.slice(0, limit)

    const cardsByWorkId: Record<string, WorkGlassBoxCardDto> = {}
    if (includeCards) {
      for (const work of sliced) {
        cardsByWorkId[work.id] = localizeCardChecklists(kernel.buildWorkCard(work.id))
      }
    }

    return {
      ok: true,
      works: sliced.map((w) => this.enrichWorkRecord(kernel, w)),
      cardsByWorkId,
      total,
    }
  }

  getItem(
    workId: WorkId,
    opts?: {
      readonly liveSessionById?: ReadonlyMap<string, HostSessionSummary>
      readonly allSessionsById?: ReadonlyMap<string, HostSessionSummary>
      readonly includeContextPreview?: boolean
      readonly previewRoleId?: string
    },
  ): WorkDetailResponse {
    const { kernel } = this.ensureOpen()
    const work = kernel.requireWork(workId)
    const card = localizeCardChecklists(kernel.buildWorkCard(work.id))
    const children = kernel.repo.getDirectChildren(work.id)
    const parents = kernel.repo.getDirectParents(work.id)
    const parentProgress = kernel.getParentProgress(work.id)
    const edges = kernel.listEdges(work.id, { direction: 'both' })
    const artifacts = kernel.listArtifacts({ workId: work.id, limit: 100 })
    const acceptanceChecks = card.l2.acceptanceChecks ?? deriveWorkAcceptanceChecks(work, artifacts)
    const runs = kernel.listRuns({ workId: work.id, limit: 30 })
    const events = kernel
      .listEvents({ workId: work.id, order: 'desc', limit: 100 })
      .reverse()

    const rawHeritage = kernel.extractHeritage(work.id, { includeDescendants: false })
    const heritagePreview = {
      ...rawHeritage,
      items: rawHeritage.items.map((item) => ({
        ...item,
        content:
          item.content === null
            ? null
            : clampUtf8Head(item.content, MAX_HERITAGE_ITEM_PREVIEW_BYTES).text,
      })),
    }

    const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
    const linkedCwd =
      mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0
        ? mount.rootPath
        : null
    const leases: readonly WorkExecutionLeaseDto[] = kernel.listLeases({
      workId: work.id,
      limit: 50,
    })
    const workspaceCapabilities: WorkWorkspaceCapabilitiesDto =
      this.leaseCoordinator.detectCapabilities(mount?.rootPath, mount?.driver)

    let contextPreview: WorkContextPreviewDto | undefined
    if (opts?.includeContextPreview === true) {
      const previewRoleId = optStr(opts.previewRoleId)
      const previewRoleSpec = previewRoleId ? this.options.roleRegistry?.getRole(previewRoleId) : undefined
      const previewArchetype = previewRoleSpec
        ? resolveMetisRoleArchetype(previewRoleSpec)
        : undefined
      const compiled = compileSessionWorkContext(kernel.repo, work.id, {
        ...(previewRoleId ? { roleId: previewRoleId } : {}),
        ...(previewArchetype ? { archetype: previewArchetype } : {}),
        ...(previewRoleSpec?.runtime?.workRole
          ? { workRole: previewRoleSpec.runtime.workRole }
          : {}),
        kind: 'work_snapshot',
      })
      contextPreview = {
        workId: compiled.workId,
        revision: compiled.revision,
        stage: compiled.stage,
        ...(compiled.roleId ? { roleId: compiled.roleId } : {}),
        text: compiled.text,
        byteLength: compiled.byteLength,
        maxBytes: compiled.maxBytes,
        hash: compiled.hash,
        sections: compiled.sections,
        artifactCount: compiled.artifactCount,
        blockerCount: compiled.blockerCount,
        truncated: compiled.truncated,
      }
    }

    return {
      ok: true,
      work: this.enrichWorkRecord(kernel, work, opts?.liveSessionById, opts?.allSessionsById),
      card,
      children: children.map((child) =>
        this.enrichWorkRecord(kernel, child, opts?.liveSessionById, opts?.allSessionsById),
      ),
      parents: parents.map((parent) =>
        this.enrichWorkRecord(kernel, parent, opts?.liveSessionById, opts?.allSessionsById),
      ),
      parentProgress,
      edges,
      artifacts,
      runs,
      events,
      heritagePreview,
      mount,
      linkedCwd,
      leases,
      workspaceCapabilities,
      acceptanceChecks,
      ...(contextPreview ? { contextPreview } : {}),
    }
  }

  /** Async detail variant used by HTTP `GET /api/metis/work/item` to resolve live top-level sessions. */
  async getItemLive(
    workId: WorkId,
    opts?: { readonly includeContextPreview?: boolean; readonly previewRoleId?: string },
  ): Promise<WorkDetailResponse> {
    const { liveSessionById, allSessionsById } = await this.loadLiveSessionMaps()
    return this.getItem(workId, {
      liveSessionById,
      allSessionsById,
      ...(opts?.includeContextPreview ? { includeContextPreview: true } : {}),
      ...(opts?.previewRoleId ? { previewRoleId: opts.previewRoleId } : {}),
    })
  }

  async createItem(req: WorkCreateRequest): Promise<{
    readonly status: number
    readonly body: WorkCreateResponse
  }> {
    const { kernel } = this.ensureOpen()
    const rawTitle = optStr(req.title)
    if (!rawTitle) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Work title must not be empty')
    }
    const smartTitle = extractSmartIntakeTitle({
      title: rawTitle,
      livingSpec: typeof req.livingSpec === 'string' ? req.livingSpec : undefined,
      specLockedByUser: req.traits?.specLockedByUser === true,
    })
    const title = smartTitle.title
    const effectiveLivingSpec = smartTitle.livingSpec

    const intakeMode = req.intakeMode ?? 'standard'
    const skipDedup = intakeMode === 'fast_capture' ? true : req.skipDedup
    const effectiveStatus =
      req.status ?? (intakeMode === 'fast_capture' ? 'shaping' : undefined)
    const clientRequestId = optStr(req.clientRequestId)
    const shouldScheduleAsyncTriage =
      intakeMode === 'fast_capture' &&
      effectiveStatus === 'shaping' &&
      this.options.fastDecisionService?.isDecisionEnabled() === true
    const effectiveTraits: Readonly<Record<string, unknown>> | undefined =
      shouldScheduleAsyncTriage && (!req.traits || req.traits.intakeTriage === undefined)
        ? {
            ...(req.traits ?? {}),
            intakeTriage: {
              state: 'pending',
              updatedAt: kernel.clock.nowIso(),
            } satisfies WorkIntakeTriageMetadataDto,
          }
        : req.traits

    const outcome = await kernel.createWork({
      title,
      summary: typeof req.summary === 'string' ? req.summary : undefined,
      livingSpec: effectiveLivingSpec,
      status: effectiveStatus,
      cadence: req.cadence,
      cadenceState: req.cadenceState,
      autonomy: req.autonomy,
      prototypeMode: req.prototypeMode,
      workspaceMountId: req.workspaceMountId,
      projectKey: req.projectKey,
      acceptance: req.acceptance,
      anchors: req.anchors,
      traits: effectiveTraits,
      expectedOutputs: req.expectedOutputs,
      sizingTier: req.sizingTier,
      priorityScore: req.priorityScore,
      ttlAt: req.ttlAt,
      parentId: req.parentId,
      blockedByIds: req.blockedByIds,
      skipShaping: req.skipShaping,
      edgeSource: req.edgeSource,
      runId: req.runId,
      crossesBoundary: req.crossesBoundary,
      estimatedRuns: req.estimatedRuns,
      actor: optStr(req.actor) ?? 'human',
      override: req.override,
      skipDedup,
    })

    this.eventBus.publish({
      kind: 'work_upserted',
      workId: outcome.work.id,
      projectKey: outcome.work.projectKey,
      work: outcome.work,
      payload: { outcome: outcome.outcome, intakeMode },
    })
    if (shouldScheduleAsyncTriage && outcome.outcome === 'created') {
      this.scheduleAsyncIntakeClassification(outcome.work.id, outcome.work.revision)
    }
    if (outcome.outcome === 'contradiction_frozen') {
      this.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: outcome.work.id,
        projectKey: outcome.work.projectKey,
        payload: { reason: 'contradiction_frozen', conflictWith: outcome.targetWork.id },
      })
      return {
        status: 201,
        body: {
          ok: true,
          outcome: outcome.outcome,
          work: outcome.work,
          card: localizeCardChecklists(outcome.card),
          verdict: outcome.verdict,
          stage1Matches: outcome.stage1Matches,
          conflictWith: outcome.targetWork,
          ...(clientRequestId ? { clientRequestId } : {}),
        },
      }
    }

    if (outcome.outcome === 'merged') {
      return {
        status: 200,
        body: {
          ok: true,
          outcome: outcome.outcome,
          work: outcome.work,
          card: localizeCardChecklists(kernel.buildWorkCard(outcome.work.id)),
          verdict: outcome.verdict,
          stage1Matches: outcome.stage1Matches,
          artifact: outcome.artifact,
          duplicateOf: outcome.work.id,
          ...(clientRequestId ? { clientRequestId } : {}),
        },
      }
    }

    if (outcome.outcome === 'created_soft_duplicate') {
      return {
        status: 201,
        body: {
          ok: true,
          outcome: outcome.outcome,
          work: outcome.work,
          card: localizeCardChecklists(kernel.buildWorkCard(outcome.work.id)),
          verdict: outcome.verdict,
          stage1Matches: outcome.stage1Matches,
          duplicateOf: outcome.targetWorkId,
          ...(clientRequestId ? { clientRequestId } : {}),
        },
      }
    }

    return {
      status: 201,
      body: {
        ok: true,
        outcome: outcome.outcome,
        work: outcome.work,
        card: localizeCardChecklists(kernel.buildWorkCard(outcome.work.id)),
        verdict: outcome.verdict,
        stage1Matches: outcome.stage1Matches,
        classifierFallback: outcome.classifierFallback,
        ...(clientRequestId ? { clientRequestId } : {}),
      },
    }
  }

  private hasActiveContradictions(kernel: WorkKernel, workId: WorkId): boolean {
    return kernel
      .listEdges(workId, { direction: 'both', kind: 'contradicts' })
      .some((edge) => {
        const peerId = edge.fromId === workId ? edge.toId : edge.fromId
        const peer = kernel.getWork(peerId)
        return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
      })
  }

  private async stopLiveRuns(
    dispatcher: WorkDispatcher,
    runIds: readonly RunId[],
  ): Promise<void> {
    const unique = new Set<RunId>(runIds)
    for (const runId of unique) {
      await dispatcher.stopRun(runId, 'abort').catch(() => {})
      this.trackedActiveRunIds.delete(runId)
    }
  }

  /**
   * Cancel all running primary + delegated child sessions bound to `workIds`,
   * archive settled bound sessions by default (`archiveSessions !== false`),
   * and release/clean up clean managed execution leases.
   */
  private async terminateWorkExecution(
    kernel: WorkKernel,
    workIds: readonly WorkId[],
    opts: {
      readonly actor: string
      readonly reason: string
      readonly archiveSessions?: boolean
    },
  ): Promise<void> {
    const uniqueWorkIds = [...new Set(workIds)]
    const hostRuntime = this.options.hostRuntime
    const shouldArchive = opts.archiveSessions !== false

    const primarySessionIds = new Set<string>()
    for (const wid of uniqueWorkIds) {
      this.reactor.clearWorkLiveState(wid)
      for (const sid of kernel.getWorkSessions(wid)) {
        if (sid.trim().length > 0) primarySessionIds.add(sid.trim())
      }
      // Also include subscriptions just deactivated inside compostWork/supersedeWork transactions
      // (skipping any session now actively bound to a different Work).
      for (const sub of kernel.listSubscriptions({
        workId: wid,
        channelId: METIS_SESSION_CHANNEL_ID,
        activeOnly: false,
      })) {
        const sid = sub.threadKey.trim()
        if (!sid) continue
        const currentSub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sid)
        if (currentSub && currentSub.active && currentSub.workId !== wid) continue
        primarySessionIds.add(sid)
      }
      for (const run of kernel.listRuns({ workId: wid, limit: 50 })) {
        if (run.executorId.startsWith('session:')) {
          const sid = run.executorId.slice('session:'.length).trim()
          if (sid) primarySessionIds.add(sid)
        } else if (run.executorId.startsWith('delegation:')) {
          const parts = run.executorId.split(':')
          const sid = parts.slice(2).join(':').trim()
          if (sid) primarySessionIds.add(sid)
        } else if (run.executorId.startsWith('audit:reviewer:')) {
          const sid = run.executorId.slice('audit:reviewer:'.length).trim()
          if (sid) primarySessionIds.add(sid)
        }
      }
    }

    const sessionsToStop = new Set<string>(primarySessionIds)
    const childSessionIds = new Set<string>()
    if (hostRuntime?.listSessions && primarySessionIds.size > 0) {
      try {
        const listed = await hostRuntime.listSessions()
        const allSessions = listed.sessions ?? []
        let added = true
        while (added) {
          added = false
          for (const sess of allSessions) {
            if (
              sess.parentSessionId &&
              sessionsToStop.has(sess.parentSessionId) &&
              !sessionsToStop.has(sess.sessionId)
            ) {
              sessionsToStop.add(sess.sessionId)
              childSessionIds.add(sess.sessionId)
              added = true
            }
          }
        }
      } catch {
        // Best-effort child session discovery.
      }
    }

    if (hostRuntime) {
      // Cancel children first, then primary sessions so no child emits stray wakeups.
      const cancelOrder = [
        ...[...childSessionIds],
        ...[...primarySessionIds].filter((sid) => !childSessionIds.has(sid)),
      ]
      for (const sid of cancelOrder) {
        if (typeof hostRuntime.cancelSession === 'function') {
          await hostRuntime.cancelSession({ sessionId: sid }).catch(() => {})
        }
      }
      if (shouldArchive) {
        for (const sid of cancelOrder) {
          if (typeof hostRuntime.archiveSession === 'function') {
            await hostRuntime
              .archiveSession({ sessionId: sid, stopActivity: true })
              .catch(() => {})
          }
        }
      }
    }

    if (shouldArchive) {
      for (const sid of sessionsToStop) {
        try {
          kernel.unbindSessionFromWork(sid, { actor: opts.actor })
        } catch {
          // Best-effort unbind.
        }
        this.syncSessionWorkBinding(sid, null)
      }
    }

    for (const wid of uniqueWorkIds) {
      await this.leaseCoordinator
        .releaseWorkLeases(kernel, wid, {
          cleanupIfClean: true,
          actor: opts.actor,
          reason: opts.reason,
        })
        .catch(() => {})
    }
  }

  async updateItem(req: WorkUpdateRequest): Promise<WorkUpdateResponse> {
    const { kernel } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const current = kernel.requireWork(workId)
    const actor = optStr(req.actor) ?? 'human'

    if (req.status === 'composted' || req.status === 'superseded') {
      const requiredAction = req.status === 'composted' ? 'compost' : 'supersede'
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Cannot set status to '${req.status}' via updateItem; use POST ${METIS_WORK_ROUTES.action} with action '${requiredAction}' and confirmed frictionAck`,
        {
          requiresConfirmation: true,
          requiredChecklist: buildIrreversibleActionFallbackChecklist(requiredAction, workId),
        },
      )
    }

    if (current.status === 'blocked' && req.status !== undefined && req.status !== 'blocked') {
      const hasConflict = this.hasActiveContradictions(kernel, workId)
      const card = localizeCardChecklists(kernel.buildWorkCard(workId))
      if (hasConflict || card.l1.intentionalFriction) {
        const primaryChecklist = card.l1.actions.find((a) => a.primary === true)?.requiresChecklist
        const requiredChecklist =
          primaryChecklist && primaryChecklist.length > 0
            ? primaryChecklist
            : hasConflict
              ? [`请先确认并解决事项 ${workId} 的方案冲突后再继续推进`]
              : [`已确认解除事项 ${workId} 的阻塞状态并了解可能造成的影响`]
        throw new WorkHttpError(
          400,
          'INTENTIONAL_FRICTION_REQUIRED',
          hasConflict
            ? `Cannot transition conflict-frozen work ${workId} out of 'blocked' via updateItem; use POST ${METIS_WORK_ROUTES.action} with action 'resolve_conflict' and confirmed frictionAck`
            : `Cannot transition intentional-friction work ${workId} out of 'blocked' via updateItem; use POST ${METIS_WORK_ROUTES.action} with confirmed frictionAck`,
          {
            requiresConfirmation: true,
            requiredChecklist,
            missingChecklistItems: requiredChecklist,
          },
        )
      }
    }

    if (req.status === 'done' && current.status !== 'done') {
      const card = localizeCardChecklists(kernel.buildWorkCard(workId))
      if (isHighRiskOrIrreversibleCard(card)) {
        enforceWorkIntentionalFriction(
          workId,
          'approve',
          card,
          {
            workId,
            action: 'approve',
            actor,
            frictionAck: req.frictionAck,
            checkedItems: req.checkedItems,
          },
          { forceFriction: true },
        )
      }
    }

    const humanEditedSpecInPlanReview =
      current.status === 'plan_review' &&
      req.status === undefined &&
      req.livingSpec !== undefined &&
      req.livingSpec !== current.livingSpec
    if (
      current.status === 'plan_review' &&
      (humanEditedSpecInPlanReview || (req.status !== undefined && req.status !== 'plan_review'))
    ) {
      await this.reactor.cancelRunningAuditRunsForWork(
        kernel,
        workId,
        humanEditedSpecInPlanReview ? 'human_edited_spec' : 'status_updated',
      )
    }
    const effectiveUpdateStatus = humanEditedSpecInPlanReview ? 'shaping' : req.status

    const leavingReviewLanding =
      effectiveUpdateStatus !== undefined &&
      effectiveUpdateStatus !== 'review' &&
      (current.traits.awaitingLanding != null ||
        current.traits.integrationConflict != null ||
        current.traits.inPlaceApprovedReviewCarryover != null ||
        current.traits.autoPassedByReview != null)
    const reenteringReviewWithStaleAwaiting =
      effectiveUpdateStatus === 'review' &&
      current.status !== 'review' &&
      (current.traits.awaitingLanding != null || current.traits.autoPassedByReview != null)
    const returningFromPlanReviewToShaping =
      current.status === 'plan_review' && effectiveUpdateStatus === 'shaping'
    const mergeTraits: Record<string, unknown> | undefined =
      req.workspaces !== undefined ||
      leavingReviewLanding ||
      reenteringReviewWithStaleAwaiting ||
      humanEditedSpecInPlanReview ||
      returningFromPlanReviewToShaping
        ? {
            ...(leavingReviewLanding
              ? {
                  awaitingLanding: null,
                  integrationConflict: null,
                  inPlaceApprovedReviewCarryover: null,
                  autoPassedByReview: null,
                }
              : {}),
            ...(reenteringReviewWithStaleAwaiting
              ? { awaitingLanding: null, autoPassedByReview: null }
              : {}),
            ...(humanEditedSpecInPlanReview || returningFromPlanReviewToShaping
              ? { specAutoReworkCount: 0 }
              : {}),
            ...(req.workspaces !== undefined
              ? { workspaces: [...new Set(req.workspaces)] }
              : {}),
          }
        : undefined

    const prevDownstreamBlockedIds = new Set<WorkId>(
      kernel
        .listEdges(workId, { direction: 'out', kind: 'blocks' })
        .map((e) => e.toId)
        .filter((tid) => kernel.getWork(tid)?.status === 'blocked'),
    )

    const work = kernel.updateWork(workId, {
      title: req.title,
      summary: req.summary,
      livingSpec: req.livingSpec,
      status: effectiveUpdateStatus,
      cadence: req.cadence,
      cadenceState: req.cadenceState,
      autonomy: req.autonomy,
      prototypeMode: req.prototypeMode,
      projectKey: req.projectKey,
      acceptance: req.acceptance,
      anchors: req.anchors,
      traits: req.traits,
      expectedOutputs: req.expectedOutputs,
      sizingTier: req.sizingTier,
      mergeTraits,
      lockSpec: req.lockSpec,
      priorityScore: req.priorityScore,
      ttlAt: req.ttlAt,
      expectedRevision: req.expectedRevision,
      actor,
      override: req.override,
    })

    let unlockedCount = 0
    if (work.status === 'done' && current.status !== 'done') {
      this.reactor.clearWorkLiveState(work.id)
      await this.leaseCoordinator
        .releaseWorkLeases(kernel, work.id, {
          cleanupIfClean: true,
          actor,
          reason: 'work_done',
        })
        .catch(() => {})
      await this.reactor.checkParentRollup(kernel, work.id).catch(() => {})
      for (const downstreamId of prevDownstreamBlockedIds) {
        const downstream = kernel.getWork(downstreamId)
        if (downstream && downstream.status === 'ready') {
          unlockedCount += 1
          this.eventBus.publish({
            kind: 'work_upserted',
            workId: downstream.id,
            projectKey: downstream.projectKey,
            work: this.enrichWorkRecord(kernel, downstream),
            payload: { reason: 'unlocked_by_upstream', upstreamWorkId: work.id },
          })
        }
      }
    } else if (work.status === 'composted' && current.status !== 'composted') {
      await this.terminateWorkExecution(kernel, [work.id], {
        actor,
        reason: 'work_composted',
      })
      notifyDownstreamOnCompost({
        kernel,
        compostedWorkIds: [work.id],
        actor,
        eventBus: this.eventBus,
        enrichWork: (w) => this.enrichWorkRecord(kernel, w),
      })
    } else if (
      ((current.status === 'review' || current.status === 'done') &&
        work.status !== 'review' &&
        work.status !== 'done') ||
      (current.status === 'plan_review' && work.status !== 'plan_review')
    ) {
      this.reactor.clearWorkLiveState(work.id)
      this.reactor.clearObservedToolProofs(kernel, work.id, 'active')
    }

    if (work.status === 'plan_review' && current.status !== 'plan_review') {
      void this.reactor.evaluateWorkInPlanReview(kernel, work.id).catch(() => {})
    }

    if (
      unlockedCount > 0 ||
      (work.status === 'ready' &&
        work.autonomy !== 'off' &&
        (current.status !== 'ready' || current.autonomy === 'off'))
    ) {
      this.reactor.scheduleFrontierTick()
    }

    this.eventBus.publish({
      kind: 'work_upserted',
      workId: work.id,
      projectKey: work.projectKey,
      work: this.enrichWorkRecord(kernel, work),
      payload: { revision: work.revision },
    })

    return {
      ok: true,
      work,
      card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
    }
  }

  private enforceIntentionalFriction(
    workId: WorkId,
    action: WorkActionType,
    card: WorkGlassBoxCardDto,
    req: WorkActionRequest,
    opts?: { readonly forceFriction?: boolean },
  ): { readonly enforced: boolean; readonly checkedItems: readonly string[] } {
    return enforceWorkIntentionalFriction(workId, action, card, req, opts)
  }

  async performAction(
    req: WorkActionRequest,
    authCtx: { readonly isOwnerAuthenticated?: boolean } = {},
  ): Promise<WorkActionResponse> {
    const response = await this.performActionInternal(req, authCtx)
    if (response.work) {
      this.eventBus.publish({
        kind: 'work_upserted',
        workId: response.work.id,
        projectKey: response.work.projectKey,
        work: response.work,
        payload: { action: response.action, eventSeq: response.eventSeq },
      })
      if (
        response.action === 'approve' ||
        response.action === 'resolve_conflict' ||
        response.action === 'compost' ||
        response.action === 'supersede' ||
        response.action === 'override_block' ||
        response.action === 'materialize_split' ||
        response.action === 'land_integration'
      ) {
        this.eventBus.publish({
          kind: 'decision_queue_updated',
          workId: response.work.id,
          projectKey: response.work.projectKey,
          payload: { action: response.action },
        })
      }
    }
    return response
  }

  private async promoteArtifactToWorkspace(
    req: WorkActionRequest,
    actor: string,
  ): Promise<WorkActionResponse> {
    const targetPath = optStr(req.targetPath)
    if (!targetPath) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        "Action 'promote_artifact' requires non-empty 'targetPath' (e.g. 'docs/plans/spec.md')",
      )
    }
    if (isForbiddenWorkspaceMetisPath(targetPath)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `promote_artifact forbids writing into workspace .metis path "${targetPath}"`,
        {
          targetPath,
          hint: 'Promote durable documents into repository docs/ (e.g. "docs/plans/<slug>.md" or "docs/decisions/<slug>.md").',
        },
      )
    }

    const workId = optStr(req.workId ?? req.id) as WorkId | undefined
    const artifactId = optStr(req.artifactId) as WorkArtifactId | undefined
    const sessionId = optStr(req.sessionId)
    const sessionArtifactId = optStr(req.sessionArtifactId)

    let payloadBytes: Buffer
    let workspaceCwd: string | undefined
    let boundKernel: WorkKernel | null = null
    let boundWork: Work | null = null

    if (workId && artifactId) {
      boundKernel = this.ensureOpen().kernel
      boundWork = boundKernel.requireWork(workId)
      const art = boundKernel.getArtifact(artifactId as ArtifactId)
      if (!art || art.workId !== workId) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Artifact not found for work ${workId}: ${artifactId}`, {
          workId,
          artifactId,
        })
      }
      const bin = boundKernel.readArtifactBinary(art.id, { maxBytes: MAX_BINARY_ARTIFACT_READ_BYTES })
      if (!bin || bin.truncated) {
        throw new WorkKernelError(
          'ERR_NOT_FOUND',
          `Artifact content is unavailable or exceeds promotion size limit: ${artifactId}`,
          { workId, artifactId },
        )
      }
      payloadBytes = Buffer.from(bin.bytes)
      const activeLease = boundKernel.findActiveWriteLeaseForWork(workId)
      if (activeLease && activeLease.checkoutPath.trim().length > 0) {
        workspaceCwd = activeLease.checkoutPath
      } else if (boundWork.workspaceMountId) {
        const mount = boundKernel.repo.getMount(boundWork.workspaceMountId)
        if (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0) {
          workspaceCwd = mount.rootPath
        }
      }
      const registeredWorkspaces = this.options.listRegisteredWorkspaces?.() ?? []
      const singleRegisteredWorkspace =
        registeredWorkspaces.length === 1 ? registeredWorkspaces[0] : undefined
      workspaceCwd =
        workspaceCwd ??
        (sessionId ? this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)?.cwd : undefined) ??
        singleRegisteredWorkspace ??
        this.cwd
    } else if (sessionId && sessionArtifactId) {
      if (!this.options.fileArtifactStore) {
        throw new WorkKernelError('ERR_WORKSPACE_OP_UNSUPPORTED', 'Session file artifact store is unavailable')
      }
      const read = await this.options.fileArtifactStore.readArtifact(sessionId, {
        artifactId: sessionArtifactId,
      })
      if (!read) {
        throw new WorkKernelError(
          'ERR_NOT_FOUND',
          `Session artifact not found: ${sessionArtifactId}`,
          { sessionId, sessionArtifactId },
        )
      }
      payloadBytes =
        read.encoding === 'base64'
          ? Buffer.from(read.content, 'base64')
          : Buffer.from(read.content, 'utf8')
      const summary = await this.options.hostRuntime?.getSessionSummary?.(sessionId).catch(() => null)
      const registeredWorkspaces = this.options.listRegisteredWorkspaces?.() ?? []
      const singleRegisteredWorkspace =
        registeredWorkspaces.length === 1 ? registeredWorkspaces[0] : undefined
      workspaceCwd =
        this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)?.cwd ??
        summary?.cwd ??
        singleRegisteredWorkspace ??
        this.cwd
      if (workId) {
        boundKernel = this.ensureOpen().kernel
        boundWork = boundKernel.requireWork(workId)
      }
    } else {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        "Action 'promote_artifact' requires either (workId + artifactId) or (sessionId + sessionArtifactId)",
      )
    }

    if (!workspaceCwd || !workspaceCwd.trim()) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        'Cannot resolve target workspace directory for promote_artifact',
      )
    }

    let validated: { readonly canonicalTarget: string; readonly relativeToWorkspace?: string }
    try {
      validated = validateWorkspaceOutputPath({
        outputPath: targetPath,
        workspaceCwd,
        allowOutsideWorkspace: false,
        homeDir: this.options.homeDir,
        metisHome: this.metisHome,
      })
    } catch (err) {
      const msg =
        err instanceof MetisFileArtifactStoreError || err instanceof Error
          ? err.message
          : String(err)
      throw new WorkKernelError('ERR_WORKSPACE_PATH_ESCAPE', msg, {
        targetPath,
        hint: 'Choose a clean relative path inside the workspace such as "docs/plans/<slug>.md".',
      })
    }

    const relativeTarget = validated.relativeToWorkspace ?? targetPath
    if (isForbiddenWorkspaceMetisPath(relativeTarget)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `promote_artifact forbids writing into workspace .metis path "${relativeTarget}"`,
        { targetPath: relativeTarget },
      )
    }

    if (existsSync(validated.canonicalTarget) && req.overwrite !== true) {
      throw new WorkKernelError(
        'ERR_CONFLICT',
        `Target file already exists in workspace: ${relativeTarget}`,
        {
          targetPath: relativeTarget,
          exists: true,
          hint: 'Confirm overwrite=true to replace the existing file, or choose a different path.',
        },
      )
    }

    mkdirSync(dirname(validated.canonicalTarget), { recursive: true })
    const tmpTarget = `${validated.canonicalTarget}.metis-tmp-${randomUUID()}`
    try {
      writeFileSync(tmpTarget, payloadBytes)
      try {
        renameSync(tmpTarget, validated.canonicalTarget)
      } catch (renameErr) {
        const errCode =
          typeof renameErr === 'object' && renameErr !== null && 'code' in renameErr
            ? (renameErr as { code?: unknown }).code
            : undefined
        if (errCode === 'EPERM' || errCode === 'EBUSY' || errCode === 'EEXIST') {
          writeFileSync(validated.canonicalTarget, payloadBytes)
          try {
            if (existsSync(tmpTarget)) unlinkSync(tmpTarget)
          } catch {
            // Ignore best-effort tmp cleanup error.
          }
        } else {
          throw renameErr
        }
      }
    } catch (writeErr) {
      try {
        if (existsSync(tmpTarget)) unlinkSync(tmpTarget)
      } catch {
        // Ignore best-effort tmp cleanup error.
      }
      throw new WorkKernelError(
        'ERR_WORKSPACE_OP_UNSUPPORTED',
        `Failed to write promoted artifact to ${relativeTarget}: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
      )
    }

    const promotedArtifact = {
      targetPath: relativeTarget,
      bytes: payloadBytes.byteLength,
      ...(artifactId ? { artifactId } : {}),
      ...(sessionArtifactId ? { sessionArtifactId } : {}),
    }

    if (boundKernel && boundWork) {
      const ev = boundKernel.appendEvent({
        workId: boundWork.id,
        actor,
        type: 'work.artifact_promoted',
        payload: {
          ...promotedArtifact,
          overwrite: req.overwrite === true,
        },
      })
      const latest = this.enrichWorkRecord(boundKernel, boundKernel.requireWork(boundWork.id))
      return {
        ok: true,
        action: 'promote_artifact',
        work: latest,
        card: localizeCardChecklists(boundKernel.buildWorkCard(latest.id)),
        unlockedWorks: [],
        eventSeq: ev.seq,
        promotedArtifact,
      }
    }

    return {
      ok: true,
      action: 'promote_artifact',
      unlockedWorks: [],
      eventSeq: 0,
      promotedArtifact,
    }
  }

  private async performActionInternal(
    req: WorkActionRequest,
    authCtx: { readonly isOwnerAuthenticated?: boolean } = {},
  ): Promise<WorkActionResponse> {
    if (req.action === 'promote_artifact') {
      return this.promoteArtifactToWorkspace(req, optStr(req.actor) ?? 'human')
    }
    const { kernel, dispatcher } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const validatedCommitPaths =
      req.commitPaths !== undefined ? parseCommitPathsField(req.commitPaths) : undefined
    const validatedCommitMessage =
      req.commitMessage !== undefined ? parseCommitMessageField(req.commitMessage) : undefined
    if (validatedCommitPaths !== undefined || validatedCommitMessage !== undefined) {
      req = {
        ...req,
        ...(validatedCommitPaths !== undefined ? { commitPaths: validatedCommitPaths } : {}),
        ...(validatedCommitMessage !== undefined
          ? { commitMessage: validatedCommitMessage }
          : {}),
      }
    }
    if (
      req.priorityScore !== undefined &&
      (typeof req.priorityScore !== 'number' || !Number.isFinite(req.priorityScore))
    ) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'priorityScore must be a finite number')
    }
    const current = kernel.requireWork(workId)
    const cardBefore = localizeCardChecklists(kernel.buildWorkCard(workId))

    // Authenticated owner undo grace window: never trust client-supplied actor.
    const isOwnerAuthenticated = authCtx.isOwnerAuthenticated !== false
    const createdAtMs = Date.parse(current.createdAt)
    const nowMs = kernel.clock.nowMs()
    const withinUndoGrace =
      req.action === 'compost' &&
      req.skipFrictionWithinUndoGrace === true &&
      isOwnerAuthenticated &&
      current.status === 'shaping' &&
      Number.isFinite(createdAtMs) &&
      nowMs - createdAtMs >= 0 &&
      nowMs - createdAtMs <= OWNER_UNDO_GRACE_WINDOW_MS &&
      kernel.listRuns({ workId }).length === 0

    const actor = withinUndoGrace ? 'human:owner_undo' : (optStr(req.actor) ?? 'human')

    if (
      !DESTRUCTIVE_ACTIONS.has(req.action) &&
      (req.toStatus === 'composted' || req.toStatus === 'superseded')
    ) {
      const requiredAction = req.toStatus === 'composted' ? 'compost' : 'supersede'
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Cannot transition ${workId} to '${req.toStatus}' via action '${req.action}'; use action '${requiredAction}' with confirmed frictionAck`,
        {
          requiresConfirmation: true,
          requiredChecklist: buildIrreversibleActionFallbackChecklist(requiredAction, workId),
        },
      )
    }

    if (
      req.action === 'redirect' &&
      req.toStatus !== undefined &&
      !ALLOWED_REDIRECT_TARGET_STATUSES.has(req.toStatus)
    ) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Action 'redirect' only allows toStatus in 'active' | 'shaping' | 'ready' (got '${req.toStatus}')`,
        { workId, toStatus: req.toStatus },
      )
    }

    const resolvedTargetStatus = resolveNonDestructiveTargetStatus(
      req.action,
      current.status,
      req.toStatus,
    )
    const leavingBlocked =
      current.status === 'blocked' &&
      resolvedTargetStatus !== undefined &&
      resolvedTargetStatus !== 'blocked'

    if (leavingBlocked && this.hasActiveContradictions(kernel, workId)) {
      const primaryChecklist = cardBefore.l1.actions.find(
        (a) => a.primary === true,
      )?.requiresChecklist
      const requiredChecklist =
        primaryChecklist && primaryChecklist.length > 0
          ? primaryChecklist
          : [`请先确认并解决事项 ${workId} 的方案冲突后再继续推进`]
      throw new WorkHttpError(
        400,
        'INTENTIONAL_FRICTION_REQUIRED',
        `Cannot transition conflict-frozen work ${workId} out of 'blocked' via action '${req.action}'; use action 'resolve_conflict' with confirmed frictionAck`,
        {
          requiresConfirmation: true,
          requiredChecklist,
          missingChecklistItems: requiredChecklist,
        },
      )
    }

    const forceFriction =
      (leavingBlocked || resolvedTargetStatus === 'done') &&
      isHighRiskOrIrreversibleCard(cardBefore)
    const frictionAudit = withinUndoGrace
      ? { enforced: false, checkedItems: [] as readonly string[] }
      : this.enforceIntentionalFriction(workId, req.action, cardBefore, req, {
          forceFriction,
        })
    const effectiveReason = optStr(req.reason) ?? optStr(req.frictionAck?.reason) ?? optStr(req.note)

    switch (req.action) {
      case 'approve': {
        const nextStatus: WorkStatus =
          req.toStatus ??
          (current.status === 'review'
            ? 'done'
            : current.status === 'shaping' ||
                current.status === 'plan_review' ||
                current.status === 'blocked'
              ? 'ready'
              : current.status)

        if (
          req.expectedRevision !== undefined &&
          current.revision !== req.expectedRevision
        ) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Revision mismatch for ${workId}: expected ${req.expectedRevision}, actual ${current.revision}`,
            { workId, expectedRevision: req.expectedRevision, actualRevision: current.revision },
          )
        }

        // Route reviewed `done` approvals through the host single-flight integration queue:
        // - Isolated `git_worktree`: squash/rebase/fast-forward landing + safe worktree/branch cleanup
        // - `in_place` Git:
        //   * explicit `commitInPlace: true` or `commitPaths` -> `human_commit` (strictly non-empty or 409)
        //   * explicit `commitInPlace: false` -> `human_skip_commit` (clear awaitingLanding & mark done)
        //   * bare `approve` on an already-awaiting `in_place_commit` item -> HTTP 409 fail-closed
        //   * bare `approve` when NOT yet awaiting -> `auto` (skipTier1Attribution): auto-commits if
        //     all Tier 0 five-locks are clean, pauses in Tier 2 `awaiting_landing` with file checklist
        //     if dirty/disputed, or passes through to `done` if clean/unrelated.
        if (current.status === 'review' && nextStatus === 'done') {
          const awaiting = parseWorkAwaitingLandingTrait(current.traits.awaitingLanding)
          if (
            awaiting?.mode === 'in_place_commit' &&
            req.commitInPlace === undefined &&
            req.commitPaths === undefined
          ) {
            throw new WorkHttpError(
              409,
              'IN_PLACE_COMMIT_CONFIRMATION_REQUIRED',
              '该原地工作区事项存在待确认的未提交改动，请显式提交所选文件（commitInPlace: true + commitPaths）或明确选择“仅标记完成（不提交）”（commitInPlace: false）',
              {
                workId,
                mode: 'in_place_commit',
                preselectedPaths: awaiting.preselectedPaths,
                candidatePaths: awaiting.candidatePaths,
              },
            )
          }
          const inPlaceMode: 'auto' | 'human_commit' | 'human_skip_commit' =
            req.commitInPlace === false
              ? 'human_skip_commit'
              : req.commitInPlace === true || req.commitPaths !== undefined
                ? 'human_commit'
                : 'auto'
          if (this.integrationQueue.isDrainPaused()) {
            throw new WorkHttpError(
              503,
              'SERVER_DRAINING',
              '服务正在优雅重启排空中，已暂缓新的验收合流，请待重启完成后重试',
              { workId, action: 'approve' },
            )
          }
          let landing
          try {
            landing = await this.integrationQueue.enqueueLanding(kernel, workId, {
              actor,
              reason: effectiveReason ?? 'Approved via Work OS',
              commitMessage: parseCommitMessageField(req.commitMessage),
              keepBranchOnly: req.keepBranchOnly === true,
              inPlaceMode,
              ...(inPlaceMode === 'auto' ? { skipTier1Attribution: true } : {}),
              ...(req.commitPaths !== undefined ? { commitPaths: req.commitPaths } : {}),
            })
          } catch (err) {
            if (err instanceof WorkInPlaceCommitError) {
              throw new WorkHttpError(409, err.code, err.message, err.details)
            }
            throw err
          }

          if (landing.deferredForDrain) {
            throw new WorkHttpError(
              503,
              'SERVER_DRAINING',
              '服务正在优雅重启排空中，已暂缓新的验收合流，请待重启完成后重试',
              { workId, action: 'approve' },
            )
          }

          if (
            inPlaceMode === 'human_commit' &&
            landing.integration.outcome !== 'committed_in_place' &&
            landing.integration.outcome !== 'landed' &&
            landing.integration.outcome !== 'kept_branch' &&
            landing.integration.outcome !== 'awaiting_landing' &&
            landing.integration.outcome !== 'merge_conflict' &&
            landing.integration.outcome !== 'rebase_triggered'
          ) {
            throw new WorkHttpError(
              409,
              'IN_PLACE_COMMIT_EMPTY',
              '当前工作区没有可提交的归属改动，请勾选已修改文件或选择“仅标记完成（不提交）”',
              { workId },
            )
          }

          if (landing.integration.outcome !== 'passthrough' || landing.work.status === 'done') {
            const finalized = kernel.store.transaction(() => {
              const latest = kernel.requireWork(landing.work.id)
              const settledWork =
                latest.traits.discussing === true && latest.status !== 'shaping'
                  ? kernel.updateWork(latest.id, {
                      mergeTraits: { discussing: false },
                      actor,
                    })
                  : latest
              const humanEv = kernel.appendEvent({
                workId: settledWork.id,
                actor,
                type: 'signal.human_action',
                payload: {
                  action: 'approve',
                  fromStatus: current.status,
                  toStatus: settledWork.status,
                  reason: effectiveReason ?? '',
                  frictionEnforced: frictionAudit.enforced,
                  checkedItems: frictionAudit.checkedItems,
                  commitInPlaceRequested: inPlaceMode === 'human_commit',
                  commitInPlaceCommitted: landing.integration.outcome === 'committed_in_place',
                  integrationOutcome: landing.integration.outcome,
                },
              })
              return { work: settledWork, eventSeq: Math.max(landing.eventSeq, humanEv.seq) }
            })
            if (finalized.work.status === 'done') {
              await this.reactor.checkParentRollup(kernel, finalized.work.id).catch(() => {})
            }
            if (
              landing.unlockedWorks.length > 0 ||
              (finalized.work.status === 'ready' && finalized.work.autonomy !== 'off')
            ) {
              this.reactor.scheduleFrontierTick()
            }
            return {
              ok: true,
              action: 'approve',
              work: this.enrichWorkRecord(kernel, finalized.work),
              card: localizeCardChecklists(kernel.buildWorkCard(finalized.work.id)),
              unlockedWorks: landing.unlockedWorks.map((w) => this.enrichWorkRecord(kernel, w)),
              eventSeq: finalized.eventSeq,
              ...(landing.integration.outcome !== 'passthrough'
                ? { integrationResult: landing.integration }
                : {}),
            }
          }
        }

        // D1 & D3: Approving a plan (`plan_review` or `shaping`) -> `ready` buffer pool:
        // optionally bind target workspace `cwd` atomically, enforce workspace mount on
        // `plan_review` code/spec works, persist `preferredIsolation` (default `'isolated'`),
        // cancel any running spec audit, and immediately wake the ready buffer scheduler!
        const isPlanApprovalToReady =
          (current.status === 'plan_review' || current.status === 'shaping') &&
          nextStatus === 'ready'
        let revisionAdjustedForMount = false
        if (isPlanApprovalToReady) {
          await this.reactor.cancelRunningAuditRunsForWork(kernel, workId, 'plan_approved')
          const approveCwd = optStr(req.cwd)
          if (approveCwd && !current.workspaceMountId) {
            const safeRoot = this.assertSafeMountPath(approveCwd, kernel)
            const logicalWs = await this.leaseCoordinator.resolveLogicalWorkspace(safeRoot)
            const canonicalRoot =
              logicalWs.driver === 'git'
                ? this.assertSafeMountPath(logicalWs.rootPath, kernel)
                : safeRoot
            const driver: WorkWorkspaceDriverKind = logicalWs.driver === 'git' ? 'git' : 'folder'
            const explicitProjectKey =
              current.projectKey && current.projectKey.trim().length > 0
                ? current.projectKey
                : deriveWorkspaceLabelFromCwd(canonicalRoot)
            await kernel.mountWorkspace(workId, {
              driver,
              rootPath: canonicalRoot,
              actor,
              projectKey: explicitProjectKey,
            })
            revisionAdjustedForMount = true
          }

          if (current.status === 'plan_review') {
            const latestBeforeApprove = kernel.requireWork(workId)
            const activeMount = latestBeforeApprove.workspaceMountId
              ? kernel.repo.getMount(latestBeforeApprove.workspaceMountId)
              : null
            const hasValidMount =
              activeMount !== null &&
              activeMount.driver !== 'null' &&
              activeMount.rootPath.trim().length > 0
            const isExemptPureNoteOrCadence =
              latestBeforeApprove.cadence !== 'once' ||
              latestBeforeApprove.traits.researchOnly === true ||
              latestBeforeApprove.traits.pureNote === true
            if (!hasValidMount && !isExemptPureNoteOrCadence) {
              throw new WorkHttpError(
                409,
                'WORKSPACE_MOUNT_REQUIRED',
                '批准方案进入就绪缓冲池前，请先绑定目标工作区目录',
                { workId, requiresWorkspaceMount: true },
              )
            }
          }
        }

        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const latestCurrent = kernel.requireWork(workId)
          const transitioned =
            nextStatus !== latestCurrent.status
              ? kernel.transitionWork(workId, nextStatus, {
                  reason: effectiveReason ?? 'Approved via Work OS',
                  actor,
                  expectedRevision: revisionAdjustedForMount ? undefined : req.expectedRevision,
                  override: req.override,
                })
              : { work: latestCurrent, unlockedWorks: [] as readonly Work[] }

          const approveTraits: Record<string, unknown> = {}
          if (transitioned.work.traits.discussing === true && transitioned.work.status !== 'shaping') {
            approveTraits.discussing = false
          }
          if (isPlanApprovalToReady) {
            approveTraits.preferredIsolation =
              req.isolation === 'in_place' ? 'in_place' : 'isolated'
            approveTraits.specAutoReworkCount = 0
          }
          const settledWork =
            Object.keys(approveTraits).length > 0
              ? kernel.updateWork(workId, {
                  mergeTraits: approveTraits,
                  actor,
                })
              : transitioned.work

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'approve',
              fromStatus: current.status,
              toStatus: settledWork.status,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
              commitInPlaceRequested: req.commitInPlace === true,
              commitInPlaceCommitted: false,
              ...(isPlanApprovalToReady
                ? { preferredIsolation: approveTraits.preferredIsolation }
                : {}),
            },
          })

          return {
            work: settledWork,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        if (work.status === 'done') {
          this.reactor.clearWorkLiveState(work.id)
          await this.leaseCoordinator
            .releaseWorkLeases(kernel, work.id, {
              cleanupIfClean: true,
              actor,
              reason: 'work_done',
            })
            .catch(() => {})
          await this.reactor.checkParentRollup(kernel, work.id).catch(() => {})
        } else if (isPlanApprovalToReady) {
          this.reactor.clearWorkLiveState(work.id)
        }
        if (unlockedWorks.length > 0 || (work.status === 'ready' && work.autonomy !== 'off')) {
          this.reactor.scheduleFrontierTick(isPlanApprovalToReady ? 0 : undefined)
        }

        return {
          ok: true,
          action: 'approve',
          work: this.enrichWorkRecord(kernel, work),
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks: unlockedWorks.map((w) => this.enrichWorkRecord(kernel, w)),
          eventSeq,
        }
      }

      case 'redirect': {
        if (this.isDrainPaused()) {
          throw new WorkHttpError(
            503,
            'SERVER_DRAINING',
            'Metis Server 正在优雅重启排空中，请稍后重试重定向操作',
          )
        }
        if (req.toStatus !== undefined && !ALLOWED_REDIRECT_TARGET_STATUSES.has(req.toStatus)) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'redirect' only allows toStatus in 'active' | 'shaping' | 'ready' (got '${req.toStatus}')`,
            { workId, toStatus: req.toStatus },
          )
        }
        const explicitNote = optStr(req.note) ?? effectiveReason
        const note = explicitNote ?? 'Redirected by human'
        const criterion = optStr(req.criterion)

        let primarySidForFollowup: string | null = null
        if (req.dispatchFollowup !== false && explicitNote) {
          const auditSids = new Set(
            kernel
              .listRuns({ workId, kind: 'audit', limit: 50 })
              .map((r) =>
                r.executorId.startsWith('audit:reviewer:')
                  ? r.executorId.slice('audit:reviewer:'.length).trim()
                  : '',
              )
              .filter((sid) => sid.length > 0),
          )
          const boundSids = kernel.getWorkSessions(workId).filter((sid) => !auditSids.has(sid))
          const { liveSessionById, allSessionsById } = await this.loadLiveSessionMaps()
          primarySidForFollowup = resolvePrimaryTopLevelSessionId(boundSids, liveSessionById, {
            allSessionsById,
            getSessionPolicy: (sid) => this.options.sessionPolicyRegistry?.getSessionBinding(sid),
            resolveRoleArchetype: (rid) => {
              const spec = rid ? this.options.roleRegistry?.getRole(rid) : undefined
              return spec ? resolveMetisRoleArchetype(spec) : null
            },
            excludeReviewer: true,
          })
        }
        const willDeliverLiveFollowup =
          req.dispatchFollowup !== false &&
          Boolean(explicitNote) &&
          primarySidForFollowup !== null &&
          typeof this.options.hostRuntime?.sendPrompt === 'function'

        const targetStatus: WorkStatus =
          req.toStatus ??
          (current.status === 'plan_review'
            ? 'shaping'
            : current.status === 'review' && willDeliverLiveFollowup
              ? 'active'
              : current.status === 'review' ||
                  current.status === 'active' ||
                  current.status === 'blocked'
                ? 'ready'
                : current.status)

        if (current.status === 'plan_review' && targetStatus !== 'plan_review') {
          await this.reactor.cancelRunningAuditRunsForWork(kernel, workId, 'human_redirect')
        }

        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned =
            targetStatus !== current.status
              ? kernel.transitionWork(workId, targetStatus, {
                  reason: note,
                  actor,
                  expectedRevision: req.expectedRevision,
                  override: req.override,
                })
              : { work: current, unlockedWorks: [] as readonly Work[] }

          const redirectTraits: Record<string, unknown> = {
            redirectNote: note,
            redirectAt: kernel.clock.nowIso(),
            awaitingLanding: null,
            integrationConflict: null,
            inPlaceApprovedReviewCarryover: null,
            autoPassedByReview: null,
            shapingPreGateNudgeCount: 0,
            shapingMermaidFixCount: 0,
            ...(current.status === 'plan_review' || targetStatus === 'shaping'
              ? { specAutoReworkCount: 0 }
              : {}),
            ...(criterion !== undefined
              ? { redirectCriterion: criterion }
              : { redirectCriterion: null }),
            ...(targetStatus === 'shaping'
              ? { discussing: true }
              : targetStatus === 'active' || transitioned.work.traits.discussing === true
                ? { discussing: false }
                : {}),
          }
          const updatedWork = kernel.updateWork(workId, {
            mergeTraits: redirectTraits,
            ...(targetStatus === current.status && req.expectedRevision !== undefined
              ? { expectedRevision: req.expectedRevision }
              : {}),
            actor,
          })

          kernel.appendEvent({
            workId,
            actor,
            type: 'friction.recorded',
            payload: {
              category: 'human_redirect',
              reason: note,
              ...(criterion ? { criterion } : {}),
              fromStatus: current.status,
              toStatus: updatedWork.status,
              discussing: updatedWork.traits.discussing === true,
            },
          })

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'redirect',
              note,
              ...(criterion ? { criterion } : {}),
              fromStatus: current.status,
              toStatus: updatedWork.status,
              discussing: updatedWork.traits.discussing === true,
            },
          })

          return {
            work: updatedWork,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        this.reactor.clearWorkLiveState(work.id)
        if (
          (current.status === 'review' || current.status === 'done') &&
          targetStatus !== 'review' &&
          targetStatus !== 'done'
        ) {
          this.reactor.clearObservedToolProofs(kernel, work.id, 'active')
        }
        if (work.status === 'ready' && work.autonomy !== 'off') {
          this.reactor.scheduleFrontierTick()
        }

        let deliveredToSessionId: string | null = null
        let followupError: string | null = null
        if (req.dispatchFollowup !== false && explicitNote && primarySidForFollowup) {
          if (typeof this.options.hostRuntime?.sendPrompt === 'function') {
            const modeLabel =
              targetStatus === 'shaping'
                ? '重议方案（已切回立项讨论并暂停自动派发）'
                : targetStatus === 'active'
                  ? '退回修改（已切回执行阶段）'
                  : `退回调整（已切回 ${targetStatus}）`
            const safeTitle = sanitizeRedirectPromptFragment(work.title)
            const safeCriterion = criterion ? sanitizeRedirectPromptFragment(criterion) : undefined
            const safeNote = sanitizeRedirectPromptFragment(explicitNote)
            const feedbackSourceLabel = isOwnerAuthenticated ? '人类反馈' : '外部操作反馈'
            const feedbackLines = [
              `[事项退回反馈 · ${modeLabel}]`,
              `事项：「${safeTitle}」(${work.id})`,
              ...(safeCriterion ? [`涉及验收标准：${safeCriterion}`] : []),
              `${feedbackSourceLabel}：${safeNote}`,
              targetStatus === 'shaping'
                ? '请先基于上述反馈与人类重新对齐方案，暂不自动进入执行阶段。'
                : '请针对上述反馈补充修改并更新验证证据，完成后再提交验收。',
            ]
            try {
              await this.options.hostRuntime.sendPrompt({
                sessionId: primarySidForFollowup,
                text: feedbackLines.join('\n'),
                mode: 'send',
                requestId: `work-redirect-${work.id}-${eventSeq}`,
              })
              deliveredToSessionId = primarySidForFollowup
            } catch (err) {
              followupError = err instanceof Error ? err.message : String(err)
            }
          } else {
            followupError = 'Host runtime does not support sending follow-up messages'
          }
        }

        return {
          ok: true,
          action: 'redirect',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks,
          eventSeq,
          deliveredToSessionId,
          followupError,
        }
      }

      case 'defer': {
        const reason = effectiveReason ?? 'Deferred by human'
        const targetStatus: WorkStatus = req.toStatus ?? 'shaping'
        const leavingPlanReview = current.status === 'plan_review' && targetStatus !== 'plan_review'
        if (leavingPlanReview) {
          await this.reactor.cancelRunningAuditRunsForWork(kernel, workId, 'human_defer')
        }
        const hasStaleReviewTraits =
          targetStatus !== 'review' &&
          (current.traits.awaitingLanding != null ||
            current.traits.integrationConflict != null ||
            current.traits.inPlaceApprovedReviewCarryover != null ||
            current.traits.autoPassedByReview != null)
        const deferTraitPatch: Record<string, unknown> = {
          ...(hasStaleReviewTraits
            ? {
                awaitingLanding: null,
                integrationConflict: null,
                inPlaceApprovedReviewCarryover: null,
                autoPassedByReview: null,
              }
            : {}),
          ...(leavingPlanReview
            ? {
                specAutoReworkCount: 0,
                shapingPreGateNudgeCount: 0,
                shapingMermaidFixCount: 0,
                ...(targetStatus === 'shaping' ? { discussing: true } : {}),
              }
            : {}),
        }

        const { work, eventSeq } = kernel.store.transaction(() => {
          const updated = kernel.updateWork(workId, {
            status: targetStatus,
            ...(Object.keys(deferTraitPatch).length > 0
              ? { mergeTraits: deferTraitPatch }
              : {}),
            ...(req.ttlAt !== undefined ? { ttlAt: req.ttlAt } : {}),
            ...(req.priorityScore !== undefined ? { priorityScore: req.priorityScore } : {}),
            expectedRevision: req.expectedRevision,
            actor,
            override: req.override,
          })

          kernel.appendEvent({
            workId,
            actor,
            type: 'friction.recorded',
            payload: {
              category: 'human_defer',
              reason,
              fromStatus: current.status,
              toStatus: updated.status,
            },
          })

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'defer',
              reason,
              fromStatus: current.status,
              toStatus: updated.status,
            },
          })

          return { work: updated, eventSeq: actionEvent.seq }
        })

        if (work.status === 'done' && current.status !== 'done') {
          this.reactor.clearWorkLiveState(work.id)
          await this.leaseCoordinator
            .releaseWorkLeases(kernel, work.id, {
              cleanupIfClean: true,
              actor,
              reason: 'work_done',
            })
            .catch(() => {})
          await this.reactor.checkParentRollup(kernel, work.id).catch(() => {})
        } else if (
          (current.status === 'review' || current.status === 'done') &&
          work.status !== 'review' &&
          work.status !== 'done'
        ) {
          this.reactor.clearWorkLiveState(work.id)
          this.reactor.clearObservedToolProofs(kernel, work.id, 'active')
        } else if (leavingPlanReview) {
          this.reactor.clearWorkLiveState(work.id)
        }
        if (work.status === 'ready') {
          this.reactor.scheduleFrontierTick()
        }

        return {
          ok: true,
          action: 'defer',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks: [],
          eventSeq,
        }
      }

      case 'takeover': {
        const runningRuns = kernel.listRuns({
          workId,
          statuses: ['queued', 'running', 'paused', 'parked'],
        })
        for (const run of runningRuns) {
          await dispatcher.stopRun(run.id, 'abort').catch(() => {})
          this.trackedActiveRunIds.delete(run.id)
        }

        const targetStatus: WorkStatus = req.toStatus ?? 'active'
        const hasStaleReviewTraits =
          targetStatus !== 'review' &&
          (current.traits.awaitingLanding != null ||
            current.traits.integrationConflict != null ||
            current.traits.inPlaceApprovedReviewCarryover != null ||
            current.traits.autoPassedByReview != null)

        const { work, eventSeq } = kernel.store.transaction(() => {
          const updated = kernel.updateWork(workId, {
            status: targetStatus,
            autonomy: 'off',
            ...(hasStaleReviewTraits
              ? {
                  mergeTraits: {
                    awaitingLanding: null,
                    integrationConflict: null,
                    inPlaceApprovedReviewCarryover: null,
                    autoPassedByReview: null,
                  },
                }
              : {}),
            expectedRevision: req.expectedRevision,
            actor,
            override: req.override,
          })

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'takeover',
              reason: effectiveReason ?? 'Human takeover',
              stoppedRunIds: runningRuns.map((r) => r.id),
            },
          })

          return { work: updated, eventSeq: actionEvent.seq }
        })

        if (work.status === 'done' && current.status !== 'done') {
          this.reactor.clearWorkLiveState(work.id)
          await this.leaseCoordinator
            .releaseWorkLeases(kernel, work.id, {
              cleanupIfClean: true,
              actor,
              reason: 'work_done',
            })
            .catch(() => {})
          await this.reactor.checkParentRollup(kernel, work.id).catch(() => {})
        } else if (
          (current.status === 'review' || current.status === 'done') &&
          work.status !== 'review' &&
          work.status !== 'done'
        ) {
          this.reactor.clearWorkLiveState(work.id)
          this.reactor.clearObservedToolProofs(kernel, work.id, 'active')
        }

        return {
          ok: true,
          action: 'takeover',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks: [],
          eventSeq,
        }
      }

      case 'reopen': {
        const nextStatus: WorkStatus = req.toStatus ?? 'ready'
        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned = kernel.transitionWork(workId, nextStatus, {
            reason: effectiveReason ?? 'Reopened by human',
            actor,
            expectedRevision: req.expectedRevision,
            override: req.override,
          })
          const hasStaleLanding =
            transitioned.work.traits.awaitingLanding != null ||
            transitioned.work.traits.integrationConflict != null ||
            transitioned.work.traits.inPlaceApprovedReviewCarryover != null ||
            transitioned.work.traits.autoPassedByReview != null
          const clearedWork =
            nextStatus !== 'review' && hasStaleLanding
              ? kernel.updateWork(workId, {
                  mergeTraits: {
                    awaitingLanding: null,
                    integrationConflict: null,
                    inPlaceApprovedReviewCarryover: null,
                    autoPassedByReview: null,
                  },
                  actor,
                })
              : transitioned.work
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'reopen',
              fromStatus: current.status,
              toStatus: clearedWork.status,
              reason: effectiveReason ?? '',
            },
          })
          return {
            work: clearedWork,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        if (work.status === 'done' && current.status !== 'done') {
          this.reactor.clearWorkLiveState(work.id)
          await this.leaseCoordinator
            .releaseWorkLeases(kernel, work.id, {
              cleanupIfClean: true,
              actor,
              reason: 'work_done',
            })
            .catch(() => {})
          await this.reactor.checkParentRollup(kernel, work.id).catch(() => {})
        } else if (
          (current.status === 'review' || current.status === 'done') &&
          work.status !== 'review' &&
          work.status !== 'done'
        ) {
          this.reactor.clearWorkLiveState(work.id)
          this.reactor.clearObservedToolProofs(kernel, work.id, 'active')
        }
        if (unlockedWorks.length > 0 || (work.status === 'ready' && work.autonomy !== 'off')) {
          this.reactor.scheduleFrontierTick()
        }

        return {
          ok: true,
          action: 'reopen',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'transition': {
        if (!req.toStatus) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "Action 'transition' requires 'toStatus'")
        }
        if (current.status === 'plan_review' && req.toStatus !== 'plan_review') {
          await this.reactor.cancelRunningAuditRunsForWork(kernel, workId, 'manual_transition')
        }
        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned = kernel.transitionWork(workId, req.toStatus!, {
            reason: effectiveReason,
            actor,
            expectedRevision: req.expectedRevision,
            override: req.override,
          })
          const hasStaleLanding =
            transitioned.work.traits.awaitingLanding != null ||
            transitioned.work.traits.integrationConflict != null ||
            transitioned.work.traits.inPlaceApprovedReviewCarryover != null ||
            transitioned.work.traits.autoPassedByReview != null
          const clearLandingPatch =
            req.toStatus !== 'review' && hasStaleLanding
              ? {
                  awaitingLanding: null,
                  integrationConflict: null,
                  inPlaceApprovedReviewCarryover: null,
                  autoPassedByReview: null,
                }
              : current.status !== 'review' &&
                  req.toStatus === 'review' &&
                  (transitioned.work.traits.awaitingLanding != null ||
                    transitioned.work.traits.autoPassedByReview != null)
                ? { awaitingLanding: null, autoPassedByReview: null }
                : null
          const returningFromPlanReviewToShaping =
            current.status === 'plan_review' && req.toStatus === 'shaping'
          const mergedTransitionTraits: Record<string, unknown> | null =
            clearLandingPatch || returningFromPlanReviewToShaping
              ? {
                  ...(clearLandingPatch ?? {}),
                  ...(returningFromPlanReviewToShaping ? { specAutoReworkCount: 0 } : {}),
                }
              : null
          const clearedWork = mergedTransitionTraits
            ? kernel.updateWork(workId, {
                mergeTraits: mergedTransitionTraits,
                actor,
              })
            : transitioned.work
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'transition',
              fromStatus: current.status,
              toStatus: clearedWork.status,
              reason: effectiveReason ?? '',
            },
          })
          return {
            work: clearedWork,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        if (work.status === 'done') {
          this.reactor.clearWorkLiveState(work.id)
          await this.leaseCoordinator
            .releaseWorkLeases(kernel, work.id, {
              cleanupIfClean: true,
              actor,
              reason: 'work_done',
            })
            .catch(() => {})
          await this.reactor.checkParentRollup(kernel, work.id).catch(() => {})
        } else if (
          ((current.status === 'review' || current.status === 'done') &&
            work.status !== 'review') ||
          (current.status === 'plan_review' && work.status !== 'plan_review')
        ) {
          this.reactor.clearWorkLiveState(work.id)
          this.reactor.clearObservedToolProofs(kernel, work.id, 'active')
        }
        if (work.status === 'plan_review' && current.status !== 'plan_review') {
          void this.reactor.evaluateWorkInPlanReview(kernel, work.id).catch(() => {})
        }
        if (unlockedWorks.length > 0 || (work.status === 'ready' && work.autonomy !== 'off')) {
          this.reactor.scheduleFrontierTick()
        }

        return {
          ok: true,
          action: 'transition',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'supersede': {
        const otherWorkId = optStr(req.newWorkId ?? req.targetWorkId) as WorkId | undefined
        if (!otherWorkId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Action 'supersede' requires 'newWorkId' or 'targetWorkId'",
          )
        }
        const oldWorkId: WorkId =
          req.supersedeMode === 'replace_target' ? otherWorkId : workId
        const newWorkId: WorkId =
          req.supersedeMode === 'replace_target' ? workId : otherWorkId

        const { supersedeResult, cancelledRunIds, eventSeq } = kernel.store.transaction(() => {
          const liveOldRunIds = kernel
            .listRuns({ workId: oldWorkId, statuses: CANCELLABLE_RUN_STATUSES })
            .map((r) => r.id)
          const res = kernel.supersedeWork(oldWorkId, newWorkId, {
            reason: effectiveReason,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'supersede',
              oldWorkId,
              newWorkId,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })
          return { supersedeResult: res, cancelledRunIds: liveOldRunIds, eventSeq: actionEvent.seq }
        })

        await this.stopLiveRuns(dispatcher, cancelledRunIds)
        await this.terminateWorkExecution(kernel, [oldWorkId], {
          actor,
          reason: 'work_superseded',
          archiveSessions: (req as { readonly archiveSessions?: boolean }).archiveSessions,
        })

        const primaryWork =
          workId === supersedeResult.oldWork.id
            ? supersedeResult.oldWork
            : supersedeResult.newWork

        return {
          ok: true,
          action: 'supersede',
          work: primaryWork,
          card: localizeCardChecklists(kernel.buildWorkCard(primaryWork.id)),
          unlockedWorks: [],
          eventSeq,
          supersedeResult,
        }
      }

      case 'compost': {
        const { compostResult, eventSeq } = kernel.store.transaction(() => {
          const res = kernel.compostWork(workId, {
            reason: effectiveReason,
            actor,
            cascade: req.cascade === true,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'compost',
              cascade: req.cascade === true,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })
          return { compostResult: res, eventSeq: actionEvent.seq }
        })

        await this.stopLiveRuns(dispatcher, compostResult.cancelledRunIds)
        await this.terminateWorkExecution(
          kernel,
          [workId, ...compostResult.compostedChildIds],
          {
            actor,
            reason: 'work_composted',
            archiveSessions: (req as { readonly archiveSessions?: boolean }).archiveSessions,
          },
        )
        notifyDownstreamOnCompost({
          kernel,
          compostedWorkIds: [workId, ...compostResult.compostedChildIds],
          actor,
          eventBus: this.eventBus,
          enrichWork: (w) => this.enrichWorkRecord(kernel, w),
        })

        return {
          ok: true,
          action: 'compost',
          work: compostResult.work,
          card: localizeCardChecklists(kernel.buildWorkCard(compostResult.work.id)),
          unlockedWorks: [],
          eventSeq,
          compostResult,
        }
      }

      case 'inherit': {
        const fromWorkId = optStr(req.sourceWorkId ?? req.targetWorkId) as WorkId | undefined
        if (!fromWorkId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Action 'inherit' requires 'sourceWorkId' or 'targetWorkId'",
          )
        }
        const edgeKind =
          req.edgeKind === 'supersedes' ? 'supersedes' : 'discovered_from'

        const { inheritResult, updatedWork, eventSeq } = kernel.store.transaction(() => {
          const res = kernel.inheritHeritage(fromWorkId, workId, {
            edgeKind,
            includeDescendants: req.includeDescendants,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'inherit',
              fromWorkId,
              toWorkId: workId,
              edgeKind,
              inheritedCount: res.inheritedArtifacts.length,
            },
          })
          return {
            inheritResult: res,
            updatedWork: kernel.requireWork(workId),
            eventSeq: actionEvent.seq,
          }
        })

        return {
          ok: true,
          action: 'inherit',
          work: updatedWork,
          card: localizeCardChecklists(kernel.buildWorkCard(updatedWork.id)),
          unlockedWorks: [],
          eventSeq,
          inheritResult,
        }
      }

      case 'review_rating': {
        if (!req.rating) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'review_rating' requires rating (${WORK_DECAYING_REVIEW_RATINGS.join(' | ')})`,
          )
        }
        const { work, eventSeq } = kernel.store.transaction(() => {
          const updated = kernel.recordDecayingReview(workId, {
            rating: req.rating!,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'review_rating',
              rating: req.rating,
            },
          })
          return { work: updated, eventSeq: actionEvent.seq }
        })

        return {
          ok: true,
          action: 'review_rating',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks: [],
          eventSeq,
        }
      }

      case 'resolve_conflict': {
        const resolution = req.resolution
        if (!resolution) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'resolve_conflict' requires resolution (${WORK_CONFLICT_RESOLUTIONS.join(' | ')})`,
          )
        }

        const activeConflictEdges = kernel
          .listEdges(workId, { direction: 'both', kind: 'contradicts' })
          .filter((edge) => {
            const peerId = edge.fromId === workId ? edge.toId : edge.fromId
            const peer = kernel.getWork(peerId)
            return peer !== null && peer.status !== 'superseded' && peer.status !== 'composted'
          })

        let peerId = optStr(req.targetWorkId) as WorkId | undefined
        if (!peerId) {
          if (activeConflictEdges.length === 1) {
            const onlyEdge = activeConflictEdges[0]!
            peerId = onlyEdge.fromId === workId ? onlyEdge.toId : onlyEdge.fromId
          } else if (activeConflictEdges.length === 0) {
            throw new WorkKernelError(
              'ERR_NOT_FOUND',
              `No active conflict found for work ${workId}`,
              { workId },
            )
          } else {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Multiple active conflicts on ${workId}; specify 'targetWorkId'`,
            )
          }
        } else {
          kernel.requireWork(peerId)
        }

        const tryUnblockIfClear = (candidateId: WorkId): Work | null => {
          const candidate = kernel.getWork(candidateId)
          if (!candidate || candidate.status !== 'blocked') return null
          const hasBlocker = kernel
            .listEdges(candidateId, { direction: 'in', kind: 'blocks' })
            .some((edge) => {
              const blocker = kernel.getWork(edge.fromId)
              return blocker !== null && !isTerminalWorkStatus(blocker.status)
            })
          const hasConflict = kernel
            .listEdges(candidateId, { direction: 'both', kind: 'contradicts' })
            .some((edge) => {
              const otherId = edge.fromId === candidateId ? edge.toId : edge.fromId
              const other = kernel.getWork(otherId)
              return other !== null && other.status !== 'superseded' && other.status !== 'composted'
            })
          if (!hasBlocker && !hasConflict) {
            return kernel.transitionWork(candidateId, 'ready', {
              reason: effectiveReason ?? `Conflict resolved (${resolution})`,
              actor,
            }).work
          }
          return null
        }

        const outcome = kernel.store.transaction(() => {
          const unlocked: Work[] = []
          let supersedeResult: ReturnType<WorkKernel['supersedeWork']> | undefined
          let compostResult: ReturnType<WorkKernel['compostWork']> | undefined
          const runIdsToStop: RunId[] = []

          if (resolution === 'supersede_peer') {
            for (const run of kernel.listRuns({
              workId: peerId!,
              statuses: CANCELLABLE_RUN_STATUSES,
            })) {
              runIdsToStop.push(run.id)
            }
            supersedeResult = kernel.supersedeWork(peerId!, workId, {
              reason: effectiveReason ?? `Conflict resolved: ${workId} supersedes ${peerId}`,
              actor,
            })
            const unblockedSelf = tryUnblockIfClear(workId)
            if (unblockedSelf) unlocked.push(unblockedSelf)
          } else if (resolution === 'compost_self') {
            compostResult = kernel.compostWork(workId, {
              reason: effectiveReason ?? `Conflict resolved: composted in favor of ${peerId}`,
              actor,
              cascade: req.cascade === true,
            })
            runIdsToStop.push(...compostResult.cancelledRunIds)
            const unblockedPeer = tryUnblockIfClear(peerId!)
            if (unblockedPeer) unlocked.push(unblockedPeer)
          } else {
            // keep_both: remove contradicts edge(s) in either direction and unblock both if clear
            kernel.removeEdge(workId, peerId!, 'contradicts', actor)
            kernel.removeEdge(peerId!, workId, 'contradicts', actor)
            const unblockedSelf = tryUnblockIfClear(workId)
            if (unblockedSelf) unlocked.push(unblockedSelf)
            const unblockedPeer = tryUnblockIfClear(peerId!)
            if (unblockedPeer) unlocked.push(unblockedPeer)
          }

          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'resolve_conflict',
              resolution,
              peerWorkId: peerId,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
            },
          })

          return {
            work: kernel.requireWork(workId),
            peerWork: kernel.requireWork(peerId!),
            unlockedWorks: unlocked,
            eventSeq: actionEvent.seq,
            supersedeResult,
            compostResult,
            runIdsToStop,
          }
        })

        await this.stopLiveRuns(dispatcher, outcome.runIdsToStop)
        if (resolution === 'supersede_peer' && peerId) {
          await this.terminateWorkExecution(kernel, [peerId], {
            actor,
            reason: 'conflict_superseded_peer',
            archiveSessions: (req as { readonly archiveSessions?: boolean }).archiveSessions,
          })
        } else if (resolution === 'compost_self') {
          const compostedIds = [workId, ...(outcome.compostResult?.compostedChildIds ?? [])]
          await this.terminateWorkExecution(
            kernel,
            compostedIds,
            {
              actor,
              reason: 'conflict_composted_self',
              archiveSessions: (req as { readonly archiveSessions?: boolean }).archiveSessions,
            },
          )
          notifyDownstreamOnCompost({
            kernel,
            compostedWorkIds: compostedIds,
            actor,
            eventBus: this.eventBus,
            enrichWork: (w) => this.enrichWorkRecord(kernel, w),
          })
        }

        if (
          outcome.unlockedWorks.some((w) => w.status === 'ready' && w.autonomy !== 'off') ||
          (outcome.work.status === 'ready' && outcome.work.autonomy !== 'off')
        ) {
          this.reactor.scheduleFrontierTick()
        }

        return {
          ok: true,
          action: 'resolve_conflict',
          work: outcome.work,
          card: localizeCardChecklists(kernel.buildWorkCard(outcome.work.id)),
          unlockedWorks: outcome.unlockedWorks,
          eventSeq: outcome.eventSeq,
          peerWork: outcome.peerWork,
          ...(outcome.supersedeResult ? { supersedeResult: outcome.supersedeResult } : {}),
          ...(outcome.compostResult ? { compostResult: outcome.compostResult } : {}),
        }
      }

      case 'promote_artifact': {
        return this.promoteArtifactToWorkspace(req, actor)
      }

      case 'add_artifact': {
        if (!req.artifact) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "Action 'add_artifact' requires 'artifact'")
        }
        const artInput = req.artifact
        const title = optStr(artInput.title)
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'artifact.title must not be empty')
        }
        const rawContent: string | Uint8Array =
          artInput.encoding === 'base64' && typeof artInput.content === 'string'
            ? new Uint8Array(Buffer.from(artInput.content, 'base64'))
            : (artInput.content ?? artInput.l1Summary ?? title)
        const storedEncoding =
          artInput.encoding === 'base64' ? 'binary' : (artInput.encoding ?? undefined)
        const { artifact, eventSeq } = kernel.store.transaction(() => {
          const recorded = kernel.recordArtifact({
            workId,
            runId: artInput.runId ?? null,
            kind: artInput.kind,
            title,
            content: rawContent,
            depAnchors: artInput.depAnchors,
            freshness: artInput.freshness,
            l1Summary: artInput.l1Summary ?? title,
            l2Detail: artInput.l2Detail ?? {},
            stage: artInput.stage ?? undefined,
            originRoleId: artInput.originRoleId ?? null,
            mimeType: artInput.mimeType ?? null,
            encoding: storedEncoding,
            sourceRef: artInput.sourceRef ?? null,
            actor,
          })
          const actionEvent = kernel.appendEvent({
            workId,
            runId: recorded.runId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'add_artifact',
              artifactId: recorded.id,
              kind: recorded.kind,
              title: recorded.title,
            },
          })
          return { artifact: recorded, eventSeq: actionEvent.seq }
        })

        const latest = kernel.requireWork(workId)
        return {
          ok: true,
          action: 'add_artifact',
          work: latest,
          card: localizeCardChecklists(kernel.buildWorkCard(latest.id)),
          unlockedWorks: [],
          eventSeq,
          artifact,
        }
      }

      case 'reawaken': {
        if (current.status !== 'done') {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'reawaken' requires work ${workId} to be in 'done' status (current: '${current.status}')`,
            { workId, status: current.status },
          )
        }
        if (current.cadence !== 'recurring' && current.cadence !== 'decaying') {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'reawaken' is only supported for 'recurring' or 'decaying' works (current cadence: '${current.cadence}')`,
            { workId, cadence: current.cadence },
          )
        }
        const nowIso = kernel.clock.nowIso()
        const { work, unlockedWorks, eventSeq } = kernel.store.transaction(() => {
          const transitioned = kernel.transitionWork(workId, 'ready', {
            reason: effectiveReason ?? 'Reawakened cadence work',
            actor,
            expectedRevision: req.expectedRevision,
            override: req.override,
          })
          const updated = kernel.updateWork(workId, {
            cadenceState: {
              ...transitioned.work.cadenceState,
              reawakenedAt: nowIso,
            },
            actor,
          })
          kernel.appendEvent({
            workId,
            actor,
            type: 'cadence.reawakened',
            payload: {
              cadence: updated.cadence,
              reawakenedAt: nowIso,
              reason: effectiveReason ?? 'manual_reawaken',
            },
          })
          const actionEvent = kernel.appendEvent({
            workId,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'reawaken',
              fromStatus: current.status,
              toStatus: updated.status,
              cadence: updated.cadence,
              reason: effectiveReason ?? '',
            },
          })
          return {
            work: updated,
            unlockedWorks: transitioned.unlockedWorks,
            eventSeq: actionEvent.seq,
          }
        })

        if (work.autonomy !== 'off') {
          this.reactor.scheduleFrontierTick()
        }

        return {
          ok: true,
          action: 'reawaken',
          work,
          card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
          unlockedWorks,
          eventSeq,
        }
      }

      case 'override_block': {
        const res = overrideBlock(kernel, workId, req, {
          actor,
          eventBus: this.eventBus,
          enrichWork: (w) => this.enrichWorkRecord(kernel, w),
          scheduleAutopilotFrontier: () => this.reactor.scheduleAutopilotFrontier(),
        })
        const enriched = this.enrichWorkRecord(kernel, res.work)
        return {
          ok: true,
          action: 'override_block',
          work: enriched,
          card: localizeCardChecklists(kernel.buildWorkCard(res.work.id)),
          unlockedWorks: res.unlocked ? [enriched] : [],
          eventSeq: res.eventSeq,
        }
      }

      case 'materialize_split': {
        const res = materializeSplit(kernel, workId, req, {
          actor,
          eventBus: this.eventBus,
          enrichWork: (w) => this.enrichWorkRecord(kernel, w),
          scheduleAutopilotFrontier: () => this.reactor.scheduleAutopilotFrontier(),
        })
        return {
          ok: true,
          action: 'materialize_split',
          work: this.enrichWorkRecord(kernel, res.parent),
          card: localizeCardChecklists(kernel.buildWorkCard(res.parent.id)),
          unlockedWorks: res.readyChildren.map((w) => this.enrichWorkRecord(kernel, w)),
          eventSeq: res.eventSeq,
        }
      }

      case 'land_integration': {
        if (current.status !== 'review') {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Action 'land_integration' requires work ${workId} to be in 'review' (got '${current.status}')`,
            { workId, status: current.status },
          )
        }
        if (
          req.expectedRevision !== undefined &&
          current.revision !== req.expectedRevision
        ) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Revision mismatch for ${workId}: expected ${req.expectedRevision}, actual ${current.revision}`,
            { workId, expectedRevision: req.expectedRevision, actualRevision: current.revision },
          )
        }
        const awaiting = parseWorkAwaitingLandingTrait(current.traits.awaitingLanding)
        const inPlaceMode: 'human_commit' | 'human_skip_commit' | undefined =
          req.commitInPlace === false
            ? 'human_skip_commit'
            : req.commitInPlace === true ||
                awaiting?.mode === 'in_place_commit' ||
                req.commitPaths !== undefined
              ? 'human_commit'
              : undefined
        if (this.integrationQueue.isDrainPaused()) {
          throw new WorkHttpError(
            503,
            'SERVER_DRAINING',
            '服务正在优雅重启排空中，已暂缓新的合流操作，请待重启完成后重试',
            { workId, action: 'land_integration' },
          )
        }
        let landing
        try {
          landing = await this.integrationQueue.enqueueLanding(kernel, workId, {
            actor,
            reason: effectiveReason ?? 'human_land_integration',
            commitMessage: parseCommitMessageField(req.commitMessage),
            keepBranchOnly: req.keepBranchOnly === true,
            skipAutoRebase: true,
            ...(inPlaceMode ? { inPlaceMode } : {}),
            ...(req.commitPaths !== undefined ? { commitPaths: req.commitPaths } : {}),
          })
        } catch (err) {
          if (err instanceof WorkInPlaceCommitError) {
            throw new WorkHttpError(409, err.code, err.message, err.details)
          }
          throw err
        }
        if (landing.deferredForDrain) {
          throw new WorkHttpError(
            503,
            'SERVER_DRAINING',
            '服务正在优雅重启排空中，已暂缓新的合流操作，请待重启完成后重试',
            { workId, action: 'land_integration' },
          )
        }
        if (
          inPlaceMode === 'human_commit' &&
          landing.integration.outcome === 'passthrough'
        ) {
          throw new WorkHttpError(
            409,
            'IN_PLACE_COMMIT_EMPTY',
            '当前工作区没有可提交的归属改动，请勾选已修改文件或选择“仅标记完成（不提交）”',
            { workId },
          )
        }
        const finalized = kernel.store.transaction(() => {
          const latest = kernel.requireWork(landing.work.id)
          const settledWork =
            latest.traits.discussing === true && latest.status !== 'shaping'
              ? kernel.updateWork(latest.id, {
                  mergeTraits: { discussing: false },
                  actor,
                })
              : latest
          const humanEv = kernel.appendEvent({
            workId: settledWork.id,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'land_integration',
              fromStatus: current.status,
              toStatus: settledWork.status,
              reason: effectiveReason ?? '',
              frictionEnforced: frictionAudit.enforced,
              checkedItems: frictionAudit.checkedItems,
              integrationOutcome: landing.integration.outcome,
            },
          })
          return { work: settledWork, eventSeq: Math.max(landing.eventSeq, humanEv.seq) }
        })
        if (finalized.work.status === 'done') {
          await this.reactor.checkParentRollup(kernel, finalized.work.id).catch(() => {})
        }
        if (landing.unlockedWorks.length > 0) {
          this.reactor.scheduleFrontierTick()
        }
        return {
          ok: true,
          action: 'land_integration',
          work: this.enrichWorkRecord(kernel, finalized.work),
          card: localizeCardChecklists(kernel.buildWorkCard(finalized.work.id)),
          unlockedWorks: landing.unlockedWorks.map((w) => this.enrichWorkRecord(kernel, w)),
          eventSeq: finalized.eventSeq,
          integrationResult: landing.integration,
        }
      }
    }
  }

  getGraph(opts: {
    readonly workId?: WorkId
    readonly projectKey?: string
    readonly includeTerminal?: boolean
    readonly direction?: 'LR' | 'TD'
    readonly limit?: number
  } = {}): WorkGraphResponse {
    const { kernel } = this.ensureOpen()
    const limit = opts.limit ?? 200
    const includeTerminal = opts.includeTerminal === true

    let works: Work[]
    if (opts.workId) {
      const root = kernel.requireWork(opts.workId)
      const collected = new Map<KernelWorkId, Work>([[root.id, root]])
      const queue: KernelWorkId[] = [root.id]
      while (queue.length > 0 && collected.size < limit) {
        const cur = queue.shift()!
        for (const edge of kernel.listEdges(cur, { direction: 'both' })) {
          const otherId = edge.fromId === cur ? edge.toId : edge.fromId
          if (collected.has(otherId)) continue
          const other = kernel.getWork(otherId)
          if (!other) continue
          if (!includeTerminal && isTerminalWorkStatus(other.status)) continue
          collected.set(other.id, other)
          queue.push(other.id)
          if (collected.size >= limit) break
        }
      }
      works = [...collected.values()]
    } else {
      works = kernel.listWorks({
        statuses: includeTerminal ? undefined : ACTIVE_WORK_STATUSES,
        projectKey: opts.projectKey,
        limit,
      })
    }

    const includedIds = new Set<KernelWorkId>(works.map((w) => w.id))
    const edgeMap = new Map<string, WorkEdge>()
    for (const work of works) {
      for (const edge of kernel.listEdges(work.id, { direction: 'out' })) {
        if (!includedIds.has(edge.toId)) continue
        const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
        if (!edgeMap.has(key)) edgeMap.set(key, edge)
      }
    }

    const edges = [...edgeMap.values()]
    const readyFrontier = kernel.getReadyFrontier({
      projectKey: opts.projectKey,
      limit: 20,
    })
    const counts = kernel.repo.countWorksByStatus()
    const mermaid = buildWorkMermaidGraph(works, edges, opts.direction ?? 'LR')

    return {
      ok: true,
      works,
      edges,
      readyFrontier,
      mermaid,
      counts,
    }
  }

  mutateEdge(req: WorkEdgeMutateRequest): WorkEdgeMutateResponse {
    const { kernel } = this.ensureOpen()
    const actor = optStr(req.actor) ?? 'human'
    if (req.op === 'add') {
      const edge = kernel.addEdge({
        fromId: req.fromId,
        toId: req.toId,
        kind: req.kind as EdgeKind,
        reason: typeof req.reason === 'string' ? req.reason : undefined,
        source: req.source,
        runId: req.runId,
        actor,
        override: req.override,
      })
      this.eventBus.publish({
        kind: 'edge_updated',
        workId: edge.toId,
        payload: { op: 'add', fromId: edge.fromId, toId: edge.toId, kind: edge.kind },
      })
      return {
        ok: true,
        op: 'add',
        edge,
      }
    }

    // Verify endpoints exist first so unknown work IDs return 404 ERR_NOT_FOUND
    kernel.requireWork(req.fromId)
    kernel.requireWork(req.toId)
    const removed = kernel.removeEdge(req.fromId, req.toId, req.kind as EdgeKind, actor)
    if (!removed) {
      throw new WorkKernelError(
        'ERR_NOT_FOUND',
        `Edge not found: ${req.fromId} -[${req.kind}]-> ${req.toId}`,
        { fromId: req.fromId, toId: req.toId, kind: req.kind },
      )
    }
    this.eventBus.publish({
      kind: 'edge_updated',
      workId: req.toId,
      payload: { op: 'remove', fromId: req.fromId, toId: req.toId, kind: req.kind },
    })
    return {
      ok: true,
      op: 'remove',
      removed: true,
    }
  }

  readArtifact(opts: {
    readonly id: WorkArtifactId
    readonly layer?: WorkArtifactLayer
    readonly maxBytes?: number
    readonly offset?: number
  }): WorkArtifactReadResponse {
    const { kernel } = this.ensureOpen()
    const artifact = kernel.getArtifact(opts.id as ArtifactId)
    if (!artifact) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Artifact not found: ${opts.id}`, {
        artifactId: opts.id,
      })
    }

    const layer: WorkArtifactLayer = opts.layer ?? 'l2'
    if (layer === 'l1') {
      return {
        ok: true,
        layer: 'l1',
        artifact: {
          ...artifact,
          l2Detail: {},
        },
        cas: null,
      }
    }

    if (layer === 'l3') {
      if (isBinaryWorkArtifact(artifact)) {
        const binaryMaxBytes =
          opts.maxBytes !== undefined
            ? Math.min(
                MAX_BINARY_ARTIFACT_READ_BYTES,
                Math.max(MIN_ARTIFACT_READ_BYTES, opts.maxBytes),
              )
            : MAX_BINARY_ARTIFACT_READ_BYTES
        const binRaw = kernel.readArtifactBinary(artifact.id, { maxBytes: binaryMaxBytes })
        if (!binRaw) {
          return {
            ok: true,
            layer: 'l3',
            artifact,
            cas: null,
          }
        }
        if (binRaw.truncated) {
          // Never return corrupt sliced base64 for truncated binary artifacts; report totalBytes honestly.
          return {
            ok: true,
            layer: 'l3',
            artifact,
            cas: {
              content: '',
              truncated: true,
              totalBytes: binRaw.byteLength,
              contentHash: artifact.contentHash,
              encoding: 'base64',
              mimeType: artifact.mimeType ?? 'application/octet-stream',
            },
          }
        }
        return {
          ok: true,
          layer: 'l3',
          artifact,
          cas: {
            content: Buffer.from(binRaw.bytes).toString('base64'),
            truncated: false,
            totalBytes: binRaw.byteLength,
            contentHash: artifact.contentHash,
            encoding: 'base64',
            mimeType: artifact.mimeType ?? 'application/octet-stream',
          },
        }
      }
      const maxBytes = Math.min(
        MAX_ARTIFACT_READ_BYTES,
        Math.max(MIN_ARTIFACT_READ_BYTES, opts.maxBytes ?? DEFAULT_ARTIFACT_READ_BYTES),
      )
      const offset =
        typeof opts.offset === 'number' && Number.isFinite(opts.offset) && opts.offset > 0
          ? Math.trunc(opts.offset)
          : 0
      const casRaw = kernel.readArtifactContent(artifact.id, { maxBytes, offset })
      return {
        ok: true,
        layer: 'l3',
        artifact,
        cas: casRaw
          ? {
              content: casRaw.content,
              truncated: casRaw.truncated,
              totalBytes: casRaw.totalBytes,
              contentHash: artifact.contentHash,
              encoding: 'utf8',
              ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
              ...(casRaw.offset !== undefined ? { offset: casRaw.offset } : {}),
              ...(casRaw.nextOffset !== undefined ? { nextOffset: casRaw.nextOffset } : {}),
            }
          : null,
      }
    }

    return {
      ok: true,
      layer: 'l2',
      artifact,
      cas: null,
    }
  }

  listEvents(opts: {
    readonly workId?: WorkId
    readonly runId?: WorkRunId
    readonly type?: string
    readonly afterSeq?: number
    readonly order?: 'asc' | 'desc'
    readonly limit?: number
  } = {}): WorkEventsResponse {
    const { kernel } = this.ensureOpen()
    if (opts.workId) {
      kernel.requireWork(opts.workId)
    }
    if (opts.runId) {
      kernel.repo.requireRun(opts.runId)
    }
    const events = kernel.listEvents({
      workId: opts.workId,
      runId: opts.runId,
      type: opts.type,
      afterSeq: opts.afterSeq,
      order: opts.order ?? 'asc',
      limit: opts.limit ?? 100,
    })
    return { ok: true, events }
  }

  async askWork(req: WorkAskRequest): Promise<WorkAskResponse> {
    if (this.isDrainPaused()) {
      throw new WorkHttpError(
        503,
        'SERVER_DRAINING',
        'Metis Server 正在优雅重启排空中，请稍后发起事项提问',
      )
    }
    const { kernel, dispatcher } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const question = optStr(req.question)
    if (!question) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: question')
    }

    // Verify work exists (throws ERR_NOT_FOUND -> 404)
    kernel.requireWork(workId)

    let formattedQuestion = question
    if (req.quoteContext) {
      const qc = req.quoteContext
      const header = `[Quote: ${qc.sourceKind}${qc.label ? ` (${qc.label})` : ''}${qc.filePath ? ` @ ${qc.filePath}` : ''}${qc.artifactId ? ` #${qc.artifactId}` : ''}]`
      const excerpt = qc.excerpt ? qc.excerpt.slice(0, 4000) : ''
      formattedQuestion = excerpt
        ? `${header}\n${excerpt}\n\n${question}`
        : `${header}\n${question}`
    }

    // Immediate deterministic recall & compiled read-only bootContext preview
    const recallHits = await kernel.recall(question, { workId, limit: 8 })
    const previewBootContext = kernel.compileBootContext({
      role: 'ask',
      workId,
      question: formattedQuestion,
    })

    const executorId = await this.resolveAskExecutor(dispatcher, optStr(req.executorId))
    if (!executorId) {
      throw new WorkHttpError(
        503,
        'EXECUTOR_UNAVAILABLE',
        'No read-only Q&A executor is currently configured on this host',
        {
          dispatched: false,
          recallHits: boundRecallHitsForError(recallHits),
          bootContext: previewBootContext,
        },
      )
    }

    let askRes
    try {
      askRes = await dispatcher.askWork(workId, formattedQuestion, {
        executorId,
        modelTier: req.modelTier ?? 'standard',
        threadKey: optStr(req.threadKey),
        actor: optStr(req.actor) ?? 'human',
        channelId: req.threadKey ? 'http:work-qa' : undefined,
      })
    } catch (error) {
      if (error instanceof WorkHttpError) {
        throw error
      }
      if (isExecutorUnavailableError(error)) {
        const message = clampUtf8Head(
          error instanceof Error ? error.message : String(error),
          MAX_ERROR_MESSAGE_BYTES,
        ).text
        throw new WorkHttpError(503, 'EXECUTOR_UNAVAILABLE', message, {
          dispatched: false,
          recallHits: boundRecallHitsForError(recallHits),
          bootContext: previewBootContext,
        })
      }
      if (error instanceof HostRuntimeError) {
        throw new WorkHttpError(error.status, error.code, error.message)
      }
      throw error
    }

    if (!askRes.dispatched) {
      return {
        ok: true,
        dispatched: false,
        reason: askRes.reason,
        recallHits,
        bootContext: previewBootContext,
      }
    }

    this.trackedActiveRunIds.add(askRes.run.id)

    return {
      ok: true,
      dispatched: true,
      run: askRes.run,
      isolationReason: askRes.isolationReason,
      inputEventSeq: askRes.inputEventSeq,
      recallHits,
      bootContext: askRes.bootContext,
    }
  }

  getAskStatus(runId: WorkRunId): WorkAskStatusResponse {
    const { kernel } = this.ensureOpen()
    const run = kernel.repo.requireRun(runId)
    const events = kernel.listEvents({ runId, limit: 100 })
    const live = this.qaOutputByRunId.get(runId)?.text ?? ''
    const answer = run.summary.length > 0 ? run.summary : live
    const done =
      run.status === 'completed' ||
      run.status === 'failed' ||
      run.status === 'cancelled' ||
      run.status === 'rotated'

    if (done) {
      this.trackedActiveRunIds.delete(runId)
    }

    return {
      ok: true,
      run,
      answer,
      done,
      events,
    }
  }

  async promoteAsk(req: WorkAskPromoteRequest): Promise<WorkAskPromoteResponse> {
    const { kernel, dispatcher } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const title = optStr(req.title)
    if (!title) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
    }
    const sourceWork = kernel.requireWork(workId)
    const runId = optStr(req.runId) as RunId | undefined
    if (runId) {
      kernel.repo.requireRun(runId)
    }
    const actor = optStr(req.actor) ?? 'human'
    const mode: 'note' | 'spawn_work' = req.mode ?? 'spawn_work'
    const contentText =
      typeof req.content === 'string' && req.content.trim().length > 0
        ? req.content.trim()
        : typeof req.livingSpec === 'string' && req.livingSpec.trim().length > 0
          ? req.livingSpec.trim()
          : typeof req.summary === 'string' && req.summary.trim().length > 0
            ? req.summary.trim()
            : title

    if (mode === 'note') {
      const { artifact, eventSeq } = kernel.store.transaction(() => {
        const recorded = kernel.recordArtifact({
          workId,
          runId: runId ?? null,
          kind: 'note',
          title,
          content: contentText,
          l1Summary: optStr(req.summary) ?? contentText.slice(0, 140),
          l2Detail: {
            promotedFromQa: true,
            ...(runId ? { sourceRunId: runId } : {}),
          },
          actor,
        })
        const evt = kernel.appendEvent({
          workId,
          runId: runId ?? null,
          actor,
          type: 'qa.promoted_note',
          payload: {
            artifactId: recorded.id,
            title: recorded.title,
          },
        })
        return { artifact: recorded, eventSeq: evt.seq }
      })

      return {
        ok: true,
        mode: 'note',
        artifact,
        eventSeq,
      }
    }

    // mode === 'spawn_work': handback (when runId provided) + intake + discovered_from edge
    let handbackEventSeq: number | undefined
    if (runId) {
      const hb = await dispatcher.handback(runId, {
        reason: `Promoted Q&A finding to new Work: ${title}`,
        payload: {
          sourceWorkId: workId,
          title,
          asChild: req.asChild === true,
        },
        actor,
      })
      handbackEventSeq = hb.eventSeq
    }

    const intake = await kernel.createWork({
      title,
      summary: optStr(req.summary) ?? contentText.slice(0, 240),
      livingSpec: optStr(req.livingSpec) ?? contentText,
      projectKey: req.projectKey !== undefined ? req.projectKey : sourceWork.projectKey,
      cadence: req.cadence,
      acceptance: req.acceptance,
      parentId: req.asChild === true ? workId : undefined,
      runId,
      actor,
      skipDedup: req.skipDedup,
    })

    let edge: WorkEdgeDto | undefined
    if (intake.work.id !== workId) {
      edge = kernel.addEdge({
        fromId: intake.work.id,
        toId: workId,
        kind: 'discovered_from',
        reason: runId
          ? `Promoted from read-only Q&A run ${runId}`
          : 'Promoted from in-situ Work Q&A',
        runId,
        actor,
      })
    }

    const event = kernel.appendEvent({
      workId: intake.work.id,
      runId: runId ?? null,
      actor,
      type: 'qa.promoted_work',
      payload: {
        sourceWorkId: workId,
        newWorkId: intake.work.id,
        intakeOutcome: intake.outcome,
        asChild: req.asChild === true,
      },
    })

    return {
      ok: true,
      mode: 'spawn_work',
      work: intake.work,
      card: localizeCardChecklists(kernel.buildWorkCard(intake.work.id)),
      ...(edge ? { edge } : {}),
      intakeOutcome: intake.outcome,
      ...(handbackEventSeq !== undefined ? { handbackEventSeq } : {}),
      eventSeq: event.seq,
    }
  }

  async runHygiene(actor?: string): Promise<WorkHygieneResponse> {
    const { kernel, dispatcher } = this.ensureOpen()
    const effectiveActor = optStr(actor) ?? 'human:hygiene'
    const report = await kernel.runHygiene({
      actor: effectiveActor,
    })
    for (const comp of report.composted) {
      await this.stopLiveRuns(dispatcher, comp.cancelledRunIds)
      const compostedIds = [comp.work.id, ...comp.compostedChildIds]
      await this.terminateWorkExecution(kernel, compostedIds, {
        actor: effectiveActor,
        reason: 'ttl_composted',
      })
      notifyDownstreamOnCompost({
        kernel,
        compostedWorkIds: compostedIds,
        actor: effectiveActor,
        eventBus: this.eventBus,
        enrichWork: (w) => this.enrichWorkRecord(kernel, w),
      })
    }
    return {
      ok: true,
      anchors: report.anchors,
      composted: report.composted,
      cadences: report.cadences,
    }
  }

  private assertSafeMountPath(rootPath: string, kernel: WorkKernel): string {
    if (rootPath.includes('\0')) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        'Workspace mount path contains NUL byte and is rejected',
        { rootPath },
      )
    }

    const homeEnv = this.options.homeDir ?? process.env
    const expandedPath = expandHostCwd(rootPath, homeEnv)
    if (expandedPath.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Workspace mount rootPath must not be empty')
    }
    if (expandedPath.includes('\0')) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        'Workspace mount path contains NUL byte and is rejected',
        { rootPath },
      )
    }

    const resolvedPath = resolve(this.cwd, expandedPath)
    const canonicalTarget = canonicalizePathWithAncestors(resolvedPath)

    if (dirname(canonicalTarget) === canonicalTarget) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Refusing to mount filesystem root "${canonicalTarget}"`,
        { rootPath: canonicalTarget },
      )
    }

    const ledgerDataDir = kernel.store.dataDir
    if (ledgerDataDir && ledgerDataDir !== ':memory:') {
      if (
        isSameOrDescendantPath(ledgerDataDir, canonicalTarget) ||
        isSameOrDescendantPath(canonicalTarget, ledgerDataDir)
      ) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          'Refusing to mount ledger dataDir or its ancestor/descendant',
          { rootPath: canonicalTarget },
        )
      }
    }

    const resolvedHome =
      this.metisHome.trim().length > 0 && !this.metisHome.includes('\0')
        ? resolve(this.cwd, expandHostCwd(this.metisHome, homeEnv))
        : null
    if (
      resolvedHome &&
      (isSameOrDescendantPath(resolvedHome, canonicalTarget) ||
        isSameOrDescendantPath(canonicalTarget, resolvedHome))
    ) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        'Refusing to mount METIS_HOME or its ancestor/descendant',
        { rootPath: canonicalTarget },
      )
    }

    if (this.options.allowedWorkspaceRoots !== undefined) {
      let withinAllowed = false
      for (const allowedRoot of this.options.allowedWorkspaceRoots) {
        if (typeof allowedRoot !== 'string' || allowedRoot.trim().length === 0) continue
        try {
          const expandedAllowedRoot = expandHostCwd(allowedRoot, homeEnv)
          assertPathWithinRoot(resolve(this.cwd, expandedAllowedRoot), canonicalTarget)
          withinAllowed = true
          break
        } catch {
          // Continue checking remaining allowed roots.
        }
      }
      if (!withinAllowed) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_PATH_ESCAPE',
          `Mount path "${canonicalTarget}" is outside allowedWorkspaceRoots`,
          { rootPath: canonicalTarget },
        )
      }
    }

    return canonicalTarget
  }

  async mutateMount(req: WorkMountRequest): Promise<WorkMountResponse> {
    const { kernel } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const actor = optStr(req.actor) ?? 'human'

    if (req.op === 'unmount') {
      const res = kernel.unmountWorkspace(workId, { actor, clearProjectKey: true })
      const enriched = this.enrichWorkRecord(kernel, res.work)
      this.eventBus.publish({
        kind: 'work_upserted',
        workId: enriched.id,
        projectKey: enriched.projectKey,
        work: enriched,
        payload: { op: 'unmount', previousMountId: res.previousMountId },
      })
      return {
        ok: true,
        op: 'unmount',
        work: enriched,
        mount: null,
        previousMountId: res.previousMountId,
      }
    }

    // Verify work exists before filesystem path validation
    kernel.requireWork(workId)

    let driver: WorkWorkspaceDriverKind = req.driver ?? 'folder'
    let rootPath = ''
    if (driver !== 'null') {
      const rawPath = typeof req.rootPath === 'string' ? req.rootPath.trim() : ''
      if (rawPath.length === 0) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Mounting with driver '${driver}' requires non-empty rootPath`,
        )
      }
      rootPath = this.assertSafeMountPath(rawPath, kernel)
      if (req.driver === undefined || req.driver === 'git') {
        const logicalWs = await this.leaseCoordinator.resolveLogicalWorkspace(rootPath)
        if (logicalWs.driver === 'git') {
          rootPath = this.assertSafeMountPath(logicalWs.rootPath, kernel)
          if (req.driver === undefined) {
            driver = 'git'
          }
        }
      }
    }

    const explicitProjectKey =
      driver !== 'null'
        ? typeof req.projectKey === 'string' && req.projectKey.trim().length > 0
          ? req.projectKey.trim()
          : deriveWorkspaceLabelFromCwd(rootPath)
        : undefined

    const res = await kernel.mountWorkspace(workId, {
      driver,
      rootPath,
      isolated: req.isolated === true,
      actor,
      ...(driver !== 'null' ? { projectKey: explicitProjectKey } : {}),
    })

    if (driver !== 'null' && res.work.status === 'ready' && res.work.autonomy !== 'off') {
      this.reactor.clearWorkLiveState(res.work.id)
      this.reactor.scheduleFrontierTick(0)
    }

    const enriched = this.enrichWorkRecord(kernel, res.work)
    this.eventBus.publish({
      kind: 'work_upserted',
      workId: enriched.id,
      projectKey: enriched.projectKey,
      work: enriched,
      payload: {
        op: 'mount',
        mountId: res.mount.id,
        rootPath: res.mount.rootPath,
      },
    })

    return {
      ok: true,
      op: 'mount',
      work: enriched,
      mount: res.mount,
      handle: res.handle,
    }
  }

  async recall(opts: {
    readonly q: string
    readonly workId?: WorkId
    readonly projectKey?: string
    readonly kinds?: readonly WorkArtifactKind[]
    readonly onlyFresh?: boolean
    readonly includeWorks?: boolean
    readonly limit?: number
  }): Promise<WorkRecallResponse> {
    const { kernel } = this.ensureOpen()
    const query = optStr(opts.q)
    if (!query) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: q')
    }
    const onlyFresh = opts.onlyFresh !== false
    const hits = await kernel.recall(query, {
      workId: opts.workId,
      projectKey: opts.projectKey,
      kinds: opts.kinds,
      includeWorks: opts.includeWorks,
      onlyFresh,
      limit: opts.limit ?? 15,
    })
    return {
      ok: true,
      query,
      onlyFresh,
      hits,
    }
  }

  getLens(opts: WorkLensQuery): WorkLensResponse {
    const kind = parseWorkLensKind(opts.kind)
    if (!kind) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid lens kind '${String(opts.kind)}'. Allowed: ${WORK_LENS_KINDS.join(', ')}`,
      )
    }
    const windowDays = parseOptionalPositiveIntField(opts.windowDays, 'windowDays', 1, 365)
    const minOccurrences = parseOptionalPositiveIntField(
      opts.minOccurrences,
      'minOccurrences',
      1,
      100,
    )
    const { kernel } = this.ensureOpen()
    if (kind === 'learning') {
      return {
        ok: true,
        kind: 'learning',
        view: kernel.getLearningLens(),
      }
    }
    if (kind === 'life') {
      return {
        ok: true,
        kind: 'life',
        view: kernel.getLifeLens(),
      }
    }
    return {
      ok: true,
      kind: 'evolution',
      view: kernel.getEvolutionLens({ windowDays, minOccurrences }),
    }
  }

  recordLifeCheckIn(req: WorkLifeCheckInRequest): WorkLifeCheckInResponse {
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const outcome = parseWorkLifeCheckInOutcome(req.outcome)
    if (!outcome) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid check-in outcome '${String(req.outcome)}'. Allowed: ${WORK_LIFE_CHECKIN_OUTCOMES.join(', ')}`,
      )
    }
    if (req.note !== undefined && typeof req.note !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'note must be a string')
    }
    const { kernel } = this.ensureOpen()
    const result = kernel.recordLifeCheckIn(workId, {
      outcome,
      note: req.note,
      actor: optStr(req.actor) ?? 'human',
    })
    return {
      ok: true,
      work: result.work,
      card: localizeCardChecklists(kernel.buildWorkCard(result.work.id)),
      outcome: result.outcome,
      currentStreak: result.currentStreak,
      bestStreak: result.bestStreak,
      nextGentleWindowAt: result.nextGentleWindowAt,
      event: result.event,
    }
  }

  async evolve(req: WorkEvolveRequest = {}): Promise<WorkEvolveResponse> {
    if (req.propose !== undefined && typeof req.propose !== 'boolean') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'propose must be a boolean')
    }
    const windowDays = parseOptionalPositiveIntField(req.windowDays, 'windowDays', 1, 365)
    const minOccurrences = parseOptionalPositiveIntField(
      req.minOccurrences,
      'minOccurrences',
      1,
      100,
    )
    const { kernel } = this.ensureOpen()
    if (req.propose === true) {
      const result = await kernel.proposeMetaWorks({
        windowDays,
        minOccurrences,
        actor: optStr(req.actor) ?? 'lens:evolution',
      })
      const view = kernel.getEvolutionLens({
        nowIso: result.generatedAt,
        windowDays: result.windowDays,
        minOccurrences: result.minOccurrences,
      })
      return {
        ok: true,
        proposed: true,
        generatedAt: result.generatedAt,
        windowDays: result.windowDays,
        minOccurrences: result.minOccurrences,
        clusters: result.clusters,
        createdWorks: result.createdWorks,
        skippedPatterns: result.skippedPatterns,
        view,
      }
    }
    const view = kernel.getEvolutionLens({ windowDays, minOccurrences })
    return {
      ok: true,
      proposed: false,
      generatedAt: view.generatedAt,
      windowDays: view.windowDays,
      minOccurrences: view.minOccurrences,
      clusters: view.clusters,
      createdWorks: [],
      skippedPatterns: [],
      view,
    }
  }

  // -------------------------------------------------------------------------
  // Metis Bridge v4 Endpoints: Control Room, Session Bindings, Coordinators & Packs
  // -------------------------------------------------------------------------

  private readSessionBindingsMap(kernel: WorkKernel): Record<string, WorkId> {
    const map: Record<string, WorkId> = {}
    for (const binding of kernel.listSessionBindings()) {
      map[binding.sessionId] = binding.workId
    }
    return map
  }

  private readCoordinatorSessionsMap(kernel: WorkKernel): Record<string, string> {
    const map: Record<string, string> = {}
    for (const coord of kernel.listCoordinatorSessions()) {
      map[coord.scopeKey] = coord.sessionId
    }
    return map
  }

  async getBridge(
    opts: { readonly projectKey?: string; readonly includeTerminal?: boolean } = {},
  ): Promise<WorkBridgeResponse> {
    const { kernel } = this.ensureOpen()
    await this.reconcileOrphanDelegationRunsOnce()
    const nowIso = kernel.clock.nowIso()
    const nowMs = kernel.clock.nowMs()

    const { nonArchivedSessions, liveSessionById: sessionById, allSessionsById } =
      await this.loadLiveSessionMaps()
    const subagentsByParent = new Map<string, HostSessionSummary[]>()
    for (const s of nonArchivedSessions) {
      if (s.origin === 'subagent' && s.parentSessionId) {
        const list = subagentsByParent.get(s.parentSessionId) ?? []
        list.push(s)
        subagentsByParent.set(s.parentSessionId, list)
      }
    }
    const resolvePrimaryOpts: ResolvePrimaryTopLevelSessionOptions = {
      allSessionsById,
      getSessionPolicy: (sid) => this.options.sessionPolicyRegistry?.getSessionBinding(sid),
    }

    const sessionBindings = this.readSessionBindingsMap(kernel)
    const workSessionIdsMap = new Map<WorkId, string[]>()
    for (const [sid, wid] of Object.entries(sessionBindings)) {
      const list = workSessionIdsMap.get(wid) ?? []
      list.push(sid)
      workSessionIdsMap.set(wid, list)
    }

    const coordinatorSessions = this.readCoordinatorSessionsMap(kernel)
    const installedPacks = kernel.listCapabilityPacks()

    const mountsById = new Map<string, WorkMountDto>()
    for (const mount of kernel.listWorkspaceMounts()) {
      mountsById.set(mount.id, mount)
    }

    const allWorks = kernel.listWorks({ limit: 500 })
    const worksById = new Map<WorkId, Work>()
    for (const work of allWorks) {
      worksById.set(work.id, work)
    }

    const filterProjectKey = optStr(opts.projectKey)
    const scopedWorks = allWorks.filter((work) => {
      if (!opts.includeTerminal && isTerminalWorkStatus(work.status)) return false
      if (filterProjectKey && !workMatchesWorkspaceFilter(work, mountsById, filterProjectKey)) {
        return false
      }
      return true
    })
    const scopedWorkIds = new Set<WorkId>(scopedWorks.map((w) => w.id))

    const digest = kernel.buildDigest({
      focusProjectKey: filterProjectKey,
      topReadyLimit: 10,
    })

    // 1. Unified 6-slot pendingInteractions (Work conflicts/reviews + Live HostRuntime permissions/questions)
    const pendingInteractions: BridgePendingInteractionDto[] = []

    for (const rawCard of digest.conflictCards) {
      const card = localizeCardChecklists(rawCard)
      const work = worksById.get(card.workId)
      if (!work) continue
      if (filterProjectKey && !workMatchesWorkspaceFilter(work, mountsById, filterProjectKey)) {
        continue
      }
      const mount = work.workspaceMountId ? (mountsById.get(work.workspaceMountId) ?? null) : null
      const boundSids = workSessionIdsMap.get(work.id) ?? []
      const primarySid = resolvePrimaryTopLevelSessionId(boundSids, sessionById, {
        ...resolvePrimaryOpts,
        excludeReviewer: true,
      })
      const primarySession = primarySid ? sessionById.get(primarySid) : undefined
      const workspaceLabel = deriveWorkspaceLabelForWork(work, mount, primarySession)

      const conflictEdge = kernel
        .listEdges(work.id, { direction: 'both', kind: 'contradicts' })
        .find((edge) => {
          const peerId = edge.fromId === work.id ? edge.toId : edge.fromId
          const peer = worksById.get(peerId)
          return peer !== undefined && peer.status !== 'superseded' && peer.status !== 'composted'
        })
      const peerWorkId = conflictEdge
        ? conflictEdge.fromId === work.id
          ? conflictEdge.toId
          : conflictEdge.fromId
        : undefined
      const peerWork = peerWorkId ? worksById.get(peerWorkId) : undefined

      const downstreamTitles = getDownstreamBlockedTitles(kernel, worksById, work.id)
      const primaryChecklist = card.l1.actions.find((a) => a.primary === true)?.requiresChecklist

      pendingInteractions.push({
        id: `work:conflict:${work.id}`,
        kind: 'work_conflict',
        source: {
          ...(workspaceLabel ? { workspaceLabel } : {}),
          workId: work.id,
          workTitle: work.title,
          ...(primarySid ? { sessionId: primarySid } : {}),
          ...(primarySession?.title ? { sessionTitle: primarySession.title } : {}),
        },
        blocking: true,
        prompt: peerWork
          ? `「${work.title}」与「${peerWork.title}」存在方案冲突，请决定保留方向`
          : `「${work.title}」存在未解决的方案冲突，请确认处理方式`,
        impact:
          downstreamTitles.length > 0
            ? `影响 ${downstreamTitles.length} 个下游事项：${downstreamTitles.slice(0, 3).join('、')}`
            : '当前事项已暂停推进，确认方向后恢复',
        payload: {
          kind: 'compare',
          card,
          ...(peerWorkId ? { peerWorkId } : {}),
          ...(peerWork ? { peerWorkTitle: peerWork.title } : {}),
          ...(conflictEdge?.reason ? { conflictReason: conflictEdge.reason } : {}),
        },
        actions: [
          {
            id: 'supersede_peer',
            label: '采用当前方案并替代对方',
            style: 'primary',
            requiresConfirmation: true,
            ...(primaryChecklist ? { requiredChecklist: primaryChecklist } : {}),
          },
          {
            id: 'compost_self',
            label: '放弃当前方案',
            style: 'danger',
            requiresConfirmation: true,
            ...(primaryChecklist ? { requiredChecklist: primaryChecklist } : {}),
          },
          {
            id: 'keep_both',
            label: '保留双方并解除冲突',
            style: 'secondary',
            requiresConfirmation: true,
            ...(primaryChecklist ? { requiredChecklist: primaryChecklist } : {}),
          },
        ],
        createdAt: card.createdAt,
      })
    }

    for (const rawCard of digest.pendingReviewCards) {
      const card = localizeCardChecklists(rawCard)
      const work = worksById.get(card.workId)
      if (!work) continue
      if (filterProjectKey && !workMatchesWorkspaceFilter(work, mountsById, filterProjectKey)) {
        continue
      }
      const mount = work.workspaceMountId ? (mountsById.get(work.workspaceMountId) ?? null) : null
      const boundSids = workSessionIdsMap.get(work.id) ?? []
      const primarySid = resolvePrimaryTopLevelSessionId(boundSids, sessionById, {
        ...resolvePrimaryOpts,
        excludeReviewer: true,
      })
      const primarySession = primarySid ? sessionById.get(primarySid) : undefined
      const workspaceLabel = deriveWorkspaceLabelForWork(work, mount, primarySession)
      const downstreamTitles = getDownstreamBlockedTitles(kernel, worksById, work.id)

      const reviewActions: BridgePendingActionDto[] = card.l1.actions.map((action) => ({
        id: action.id,
        label: localizeCardActionLabel(action.id, action.label),
        style: action.primary ? 'primary' : 'secondary',
        ...(card.l1.intentionalFriction && action.requiresChecklist
          ? { requiresConfirmation: true, requiredChecklist: action.requiresChecklist }
          : {}),
      }))

      const isPlanReviewCard = work.status === 'plan_review'
      pendingInteractions.push({
        id: isPlanReviewCard ? `work:plan_review:${work.id}` : `work:review:${work.id}`,
        kind: 'work_review',
        source: {
          ...(workspaceLabel ? { workspaceLabel } : {}),
          workId: work.id,
          workTitle: work.title,
          ...(primarySid ? { sessionId: primarySid } : {}),
          ...(primarySession?.title ? { sessionTitle: primarySession.title } : {}),
        },
        blocking: false,
        prompt: isPlanReviewCard
          ? `方案待批准：「${work.title}」规格审查已完成，等待你批准定稿进入就绪`
          : `「${work.title}」已完成阶段成果，等待你验收确认`,
        impact: isPlanReviewCard
          ? downstreamTitles.length > 0
            ? `批准入列后将自动调度执行，完成后解锁 ${downstreamTitles.length} 个下游事项：${downstreamTitles.slice(0, 3).join('、')}`
            : '批准定稿后将自动进入就绪缓冲池，并在 Git 仓库默认新建隔离 Worktree 排队执行'
          : downstreamTitles.length > 0
            ? `验收通过后将解锁 ${downstreamTitles.length} 个下游事项：${downstreamTitles.slice(0, 3).join('、')}`
            : '可按你的节奏随时验收，不阻塞当前运行中的对话',
        payload: {
          kind: 'review',
          card,
        },
        actions: reviewActions,
        createdAt: card.createdAt,
      })
    }

    // Surface shaping works that returned from plan_review due to consensus/ambiguous disambiguation
    for (const work of worksById.values()) {
      if (work.status !== 'shaping') continue
      if (filterProjectKey && !workMatchesWorkspaceFilter(work, mountsById, filterProjectKey)) {
        continue
      }
      const liveExec = this.reactor.computeLiveExecution(kernel, work, sessionById, allSessionsById)
      if (liveExec.state !== 'needs_input') continue
      const mount = work.workspaceMountId ? (mountsById.get(work.workspaceMountId) ?? null) : null
      const boundSids = workSessionIdsMap.get(work.id) ?? []
      const primarySid = resolvePrimaryTopLevelSessionId(boundSids, sessionById, {
        ...resolvePrimaryOpts,
        excludeReviewer: true,
      })
      const primarySession = primarySid ? sessionById.get(primarySid) : undefined
      const workspaceLabel = deriveWorkspaceLabelForWork(work, mount, primarySession)
      const card = localizeCardChecklists(kernel.buildWorkCard(work.id))
      pendingInteractions.push({
        id: `work:spec_clarify:${work.id}`,
        kind: 'work_review',
        source: {
          ...(workspaceLabel ? { workspaceLabel } : {}),
          workId: work.id,
          workTitle: work.title,
          ...(primarySid ? { sessionId: primarySid } : {}),
          ...(primarySession?.title ? { sessionTitle: primarySession.title } : {}),
        },
        blocking: false,
        prompt: `规格分歧待确认：「${work.title}」${liveExec.summary ? ` — ${liveExec.summary}` : ''}`,
        impact: '请与规划师对齐需求取舍后重新提交方案评审',
        payload: {
          kind: 'review',
          card,
        },
        actions: [{ id: 'open_session', label: '进入规划对齐', style: 'primary' }],
        createdAt: liveExec.updatedAt ?? work.updatedAt,
      })
    }

    for (const session of nonArchivedSessions) {
      const isSubagent = session.origin === 'subagent'
      let rootAncestorId: string | undefined
      let rootAncestorSession: HostSessionSummary | undefined
      let boundWorkId: WorkId | undefined = sessionBindings[session.sessionId]
      if (isSubagent) {
        const visited = new Set<string>([session.sessionId])
        let curParentId =
          optStr(session.parentSessionId) ??
          optStr(this.options.sessionPolicyRegistry?.getSessionBinding(session.sessionId)?.parentSessionId)
        while (curParentId && !visited.has(curParentId)) {
          visited.add(curParentId)
          if (!boundWorkId && sessionBindings[curParentId]) {
            boundWorkId = sessionBindings[curParentId]
          }
          const parentLive = sessionById.get(curParentId) ?? allSessionsById.get(curParentId)
          const parentPolicy = this.options.sessionPolicyRegistry?.getSessionBinding(curParentId)
          const parentOrigin = parentLive?.origin ?? parentPolicy?.origin
          if (parentOrigin === 'subagent') {
            curParentId = optStr(parentLive?.parentSessionId) ?? optStr(parentPolicy?.parentSessionId)
            continue
          }
          if (!parentLive?.archived && parentOrigin !== 'sidecar') {
            rootAncestorId = parentLive?.sessionId ?? curParentId
            rootAncestorSession = sessionById.get(rootAncestorId) ?? parentLive
          }
          break
        }
      }
      const boundWork = boundWorkId ? worksById.get(boundWorkId) : undefined
      const boundMount =
        boundWork?.workspaceMountId
          ? (mountsById.get(boundWork.workspaceMountId) ?? null)
          : null
      const workspaceLabel =
        (boundWork ? deriveWorkspaceLabelForWork(boundWork, boundMount, session) : null) ??
        deriveWorkspaceLabelFromCwd(session.cwd)

      if (filterProjectKey) {
        const matchesWork =
          boundWork !== undefined &&
          workMatchesWorkspaceFilter(boundWork, mountsById, filterProjectKey)
        const matchesWs = workspaceLabel?.toLowerCase() === filterProjectKey.toLowerCase()
        if (!matchesWork && !matchesWs) continue
      }

      const source = {
        ...(workspaceLabel ? { workspaceLabel } : {}),
        ...(boundWork ? { workId: boundWork.id, workTitle: boundWork.title } : {}),
        ...(isSubagent
          ? {
              ...(rootAncestorId ? { sessionId: rootAncestorId } : {}),
              ...(rootAncestorSession?.title ?? rootAncestorId
                ? { sessionTitle: rootAncestorSession?.title ?? rootAncestorId }
                : {}),
              subagentId: session.sessionId,
              subagentTitle: session.subagentLabel ?? session.subagentName ?? session.title,
            }
          : {
              sessionId: session.sessionId,
              ...(session.title ? { sessionTitle: session.title } : {}),
            }),
      }

      for (const perm of session.pendingPermissions ?? []) {
        const riskLevel = inferPermissionRiskLevel(perm)
        pendingInteractions.push({
          id: `session:approval:${session.sessionId}:${perm.requestId}`,
          kind: 'session_approval',
          source,
          blocking: true,
          prompt:
            optStr(perm.title) ??
            optStr(perm.reason) ??
            `助手请求授权执行 ${perm.toolName}`,
          impact: perm.command
            ? `准备执行命令：${perm.command}`
            : boundWork
              ? `对话已暂停，等待授权后继续推进「${boundWork.title}」`
              : '当前对话已暂停，等待你的授权确认',
          payload: {
            kind: 'approval',
            requestId: perm.requestId,
            toolName: perm.toolName,
            ...(perm.command ? { command: perm.command } : {}),
            ...(perm.reason ? { reason: perm.reason } : {}),
            riskLevel,
            ...(perm.options && perm.options.length > 0
              ? {
                  options: perm.options.map((opt) => ({
                    optionId: opt.optionId,
                    label: opt.label,
                    ...(opt.kind ? { kind: opt.kind } : {}),
                  })),
                }
              : {}),
          },
          actions: [
            { id: 'allow_once', label: '允许本次', style: 'primary' },
            { id: 'allow_session', label: '本对话始终允许', style: 'secondary' },
            { id: 'deny', label: '拒绝', style: 'danger' },
          ],
          createdAt: perm.createdAtMs ? new Date(perm.createdAtMs).toISOString() : nowIso,
        })
      }

      const pendingQuestions = session.pendingQuestions ?? []
      for (const question of pendingQuestions) {
        const createdAt = question.createdAtMs
          ? new Date(question.createdAtMs).toISOString()
          : nowIso
        if (question.mode === 'form' && question.schema) {
          pendingInteractions.push({
            id: `session:question:${session.sessionId}:${question.requestId}`,
            kind: 'session_elicitation',
            source,
            blocking: true,
            prompt:
              optStr(question.title) ??
              optStr(question.message) ??
              optStr(question.prompt) ??
              '助手需要你补充信息以继续执行',
            impact: boundWork
              ? `对话已暂停，等待提交信息后继续推进「${boundWork.title}」`
              : '当前对话已暂停，等待你补充表单信息',
            payload: {
              kind: 'form',
              requestId: question.requestId,
              ...(question.title ? { title: question.title } : {}),
              ...(question.message ? { message: question.message } : {}),
              schema: question.schema as unknown as Readonly<Record<string, unknown>>,
            },
            actions: [
              { id: 'accept', label: '提交信息', style: 'primary' },
              { id: 'decline', label: '拒绝提供', style: 'secondary' },
              { id: 'cancel', label: '取消', style: 'danger' },
            ],
            createdAt,
          })
        } else {
          const isUrl = question.mode === 'url'
          const rawOpts = question.options ?? question.questions?.[0]?.options
          const normalizedOptions =
            Array.isArray(rawOpts) && rawOpts.length > 0
              ? rawOpts.map((opt, idx) => {
                  const detail = optStr(opt.detail) ?? optStr(opt.description)
                  return {
                    key: optStr(opt.key) ?? String(idx + 1),
                    label: opt.label,
                    ...(detail ? { detail } : {}),
                  }
                })
              : undefined
          const choicePrompt =
            optStr(question.prompt) ??
            optStr(question.questions?.[0]?.question) ??
            optStr(question.message) ??
            optStr(question.title) ??
            '请确认下一步选择'
          type ChoiceEnvelopePayload = Extract<
            BridgePendingPayloadDto,
            { readonly kind: 'choice' }
          > & {
            readonly header?: string
            readonly detail?: string
            readonly multiSelect?: boolean
            readonly questions?: readonly HostQuestionItem[]
          }
          const choicePayload: ChoiceEnvelopePayload = {
            kind: 'choice',
            requestId: question.requestId,
            prompt: choicePrompt,
            ...(normalizedOptions ? { options: normalizedOptions } : {}),
            ...(question.questions && question.questions.length > 0
              ? { questions: question.questions }
              : {}),
            ...(question.header ? { header: question.header } : {}),
            ...(question.detail ? { detail: question.detail } : {}),
            ...(question.multiSelect ? { multiSelect: true } : {}),
            ...(question.url ? { url: question.url } : {}),
            ...(question.awaitingExternal !== undefined
              ? { awaitingExternal: question.awaitingExternal }
              : {}),
          }
          pendingInteractions.push({
            id: `session:question:${session.sessionId}:${question.requestId}`,
            kind: isUrl ? 'session_elicitation' : 'session_question',
            source,
            blocking: true,
            prompt:
              optStr(question.prompt) ??
              optStr(question.questions?.[0]?.question) ??
              optStr(question.message) ??
              optStr(question.title) ??
              (isUrl ? '助手需要你在外部页面完成确认' : '助手提出问题，等待你的回复'),
            impact: boundWork
              ? `对话已暂停，回复后继续推进「${boundWork.title}」`
              : '当前对话已暂停，等待你的回复',
            payload: choicePayload,
            actions: isUrl
              ? [
                  { id: 'open_url', label: '打开确认链接', style: 'primary' },
                  { id: 'cancel', label: '取消', style: 'secondary' },
                ]
              : [{ id: 'reply', label: '回复助手', style: 'primary' }],
            createdAt,
          })
        }
      }

      if (session.state === 'question' && pendingQuestions.length === 0) {
        pendingInteractions.push({
          id: `session:question:${session.sessionId}:live`,
          kind: 'session_question',
          source,
          blocking: true,
          prompt: '助手在对话中向你提问，等待回复后继续执行',
          impact: boundWork
            ? `对话已暂停，回复后继续推进「${boundWork.title}」`
            : '当前对话已暂停，等待你的回复',
          payload: {
            kind: 'choice',
            requestId: 'live',
            prompt: '助手在对话中等待你的确认或补充信息',
          },
          actions: [{ id: 'open_session', label: '前往对话回复', style: 'primary' }],
          createdAt: session.lastActivityMs
            ? new Date(session.lastActivityMs).toISOString()
            : nowIso,
        })
      }
    }

    pendingInteractions.sort((a, b) => {
      if (a.blocking !== b.blocking) return a.blocking ? -1 : 1
      const timeCmp = b.createdAt.localeCompare(a.createdAt)
      if (timeCmp !== 0) return timeCmp
      return a.id.localeCompare(b.id)
    })

    // 2. Build enriched nodes + cross-workspace connected causal clusters (blocks | supersedes | contradicts) & standaloneWorks
    const nodeByWorkId = new Map<WorkId, WorkBridgeNodeDto>()
    const causalEdges: WorkEdgeDto[] = []
    const seenCausalEdgeKeys = new Set<string>()
    const childIdsOfScopedParents = new Set<WorkId>()

    for (const work of scopedWorks) {
      const mount = work.workspaceMountId ? (mountsById.get(work.workspaceMountId) ?? null) : null
      const boundSessionIds = workSessionIdsMap.get(work.id) ?? []
      const primarySid = resolvePrimaryTopLevelSessionId(
        boundSessionIds,
        sessionById,
        resolvePrimaryOpts,
      )
      const topLevelBoundSessionIds: string[] = []
      const seenTopLevel = new Set<string>()
      if (primarySid) {
        topLevelBoundSessionIds.push(primarySid)
        seenTopLevel.add(primarySid)
      }
      for (const sid of boundSessionIds) {
        if (seenTopLevel.has(sid)) continue
        const live = sessionById.get(sid) ?? allSessionsById.get(sid)
        const policy = this.options.sessionPolicyRegistry?.getSessionBinding(sid)
        const origin = live?.origin ?? policy?.origin
        if (live?.archived || origin === 'sidecar') continue
        if (origin === 'subagent') {
          const resolvedParent = resolvePrimaryTopLevelSessionId(
            [sid],
            sessionById,
            resolvePrimaryOpts,
          )
          if (resolvedParent && !seenTopLevel.has(resolvedParent)) {
            seenTopLevel.add(resolvedParent)
            topLevelBoundSessionIds.push(resolvedParent)
          }
          continue
        }
        seenTopLevel.add(sid)
        topLevelBoundSessionIds.push(sid)
      }
      const boundSessions: WorkBridgeSessionSummaryDto[] = topLevelBoundSessionIds.map((sid) => {
        const live = sessionById.get(sid)
        if (live) {
          return {
            sessionId: live.sessionId,
            title: optStr(live.title) ?? live.sessionId,
            state: live.state,
            ...(live.cwd ? { cwd: live.cwd } : {}),
            ...(live.engineId ? { engineId: live.engineId } : {}),
            ...(live.provider ? { provider: live.provider } : {}),
            ...(live.model ? { model: live.model } : {}),
            ...(live.lastActivityMs !== undefined ? { lastActivityMs: live.lastActivityMs } : {}),
          }
        }
        return {
          sessionId: sid,
          title: sid,
          state: 'idle',
        }
      })

      const activeSubagents: WorkBridgeSubagentSummaryDto[] = []
      const seenSubIds = new Set<string>()
      const subagentSearchParents = new Set<string>([...boundSessionIds, ...topLevelBoundSessionIds])
      for (const sid of subagentSearchParents) {
        for (const sub of subagentsByParent.get(sid) ?? []) {
          if (seenSubIds.has(sub.sessionId)) continue
          seenSubIds.add(sub.sessionId)
          activeSubagents.push({
            sessionId: sub.sessionId,
            parentSessionId: sid,
            label: optStr(sub.subagentLabel) ?? optStr(sub.subagentName) ?? optStr(sub.title) ?? sub.sessionId,
            state: sub.state,
            ...(sub.subagentMode ? { mode: sub.subagentMode } : {}),
            ...(sub.model ? { model: sub.model } : {}),
          })
        }
      }
      for (const sid of boundSessionIds) {
        const live = sessionById.get(sid)
        if (live?.origin === 'subagent' && !seenSubIds.has(live.sessionId)) {
          seenSubIds.add(live.sessionId)
          activeSubagents.push({
            sessionId: live.sessionId,
            parentSessionId: live.parentSessionId ?? primarySid ?? '',
            label:
              optStr(live.subagentLabel) ??
              optStr(live.subagentName) ??
              optStr(live.title) ??
              live.sessionId,
            state: live.state,
            ...(live.subagentMode ? { mode: live.subagentMode } : {}),
            ...(live.model ? { model: live.model } : {}),
          })
        }
      }

      const directChildren = kernel.repo.getDirectChildren(work.id)
      let subtaskDone = 0
      let subtaskTotal = 0
      if (directChildren.length > 0) {
        subtaskTotal = directChildren.length
        subtaskDone = directChildren.filter((c) => c.status === 'done').length
        for (const child of directChildren) {
          if (scopedWorkIds.has(child.id)) {
            childIdsOfScopedParents.add(child.id)
          }
        }
      } else if (work.acceptance.length > 0) {
        subtaskTotal = work.acceptance.length
        const doneMap = isRecord(work.traits.acceptanceDone) ? work.traits.acceptanceDone : {}
        subtaskDone = work.acceptance.filter((item) => doneMap[item] === true).length
      }

      const primaryLive = primarySid ? sessionById.get(primarySid) : undefined
      const workspaceLabel = deriveWorkspaceLabelForWork(work, mount, primaryLive)
      const workspaces = deriveWorkspacesListForWork(work, mount, primaryLive)

      nodeByWorkId.set(work.id, {
        work: this.enrichWorkRecord(kernel, work, sessionById, allSessionsById),
        card: localizeCardChecklists(kernel.buildWorkCard(work.id)),
        mount,
        workspaceLabel,
        workspaces,
        subtaskProgress: { done: subtaskDone, total: subtaskTotal },
        boundSessions,
        activeSubagents,
      })

      for (const edge of kernel.listEdges(work.id, { direction: 'both' })) {
        if (!CAUSAL_BRIDGE_EDGE_KINDS.has(edge.kind)) continue
        if (!scopedWorkIds.has(edge.fromId) || !scopedWorkIds.has(edge.toId)) continue
        const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
        if (seenCausalEdgeKeys.has(key)) continue
        seenCausalEdgeKeys.add(key)
        causalEdges.push(edge)
      }
    }

    const adjacency = new Map<WorkId, Set<WorkId>>()
    for (const edge of causalEdges) {
      const fromSet = adjacency.get(edge.fromId) ?? new Set<WorkId>()
      fromSet.add(edge.toId)
      adjacency.set(edge.fromId, fromSet)
      const toSet = adjacency.get(edge.toId) ?? new Set<WorkId>()
      toSet.add(edge.fromId)
      adjacency.set(edge.toId, toSet)
    }

    const visited = new Set<WorkId>()
    const connectedClusters: WorkBridgeClusterDto[] = []
    const standaloneWorks: WorkBridgeNodeDto[] = []

    const sortedScopedWorks = [...scopedWorks].sort(
      (a, b) =>
        b.priorityScore - a.priorityScore ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    )

    for (const work of sortedScopedWorks) {
      if (visited.has(work.id)) continue
      const neighbors = adjacency.get(work.id)
      if (!neighbors || neighbors.size === 0) {
        visited.add(work.id)
        if (!childIdsOfScopedParents.has(work.id)) {
          const node = nodeByWorkId.get(work.id)
          if (node) standaloneWorks.push(node)
        }
        continue
      }

      const componentIds: WorkId[] = []
      const queue: WorkId[] = [work.id]
      visited.add(work.id)
      while (queue.length > 0) {
        const cur = queue.shift()!
        componentIds.push(cur)
        for (const nextId of adjacency.get(cur) ?? []) {
          if (!visited.has(nextId)) {
            visited.add(nextId)
            queue.push(nextId)
          }
        }
      }

      const componentSet = new Set<WorkId>(componentIds)
      const clusterNodes = componentIds
        .map((id) => nodeByWorkId.get(id))
        .filter((n): n is WorkBridgeNodeDto => n !== undefined)
        .sort(
          (a, b) =>
            b.work.priorityScore - a.work.priorityScore ||
            a.work.createdAt.localeCompare(b.work.createdAt) ||
            a.work.id.localeCompare(b.work.id),
        )
      const clusterEdges = causalEdges
        .filter((e) => componentSet.has(e.fromId) && componentSet.has(e.toId))
        .sort(
          (a, b) =>
            a.fromId.localeCompare(b.fromId) ||
            a.kind.localeCompare(b.kind) ||
            a.toId.localeCompare(b.toId),
        )

      const workspaceSet = new Set<string>()
      let doneSum = 0
      let totalSum = 0
      const clusterSessionsMap = new Map<string, WorkBridgeSessionSummaryDto>()
      const clusterSubagentsMap = new Map<string, WorkBridgeSubagentSummaryDto>()

      for (const node of clusterNodes) {
        for (const ws of node.workspaces) workspaceSet.add(ws)
        doneSum += node.subtaskProgress.done
        totalSum += node.subtaskProgress.total
        for (const s of node.boundSessions) {
          if (!clusterSessionsMap.has(s.sessionId)) clusterSessionsMap.set(s.sessionId, s)
        }
        for (const sub of node.activeSubagents) {
          if (!clusterSubagentsMap.has(sub.sessionId)) clusterSubagentsMap.set(sub.sessionId, sub)
        }
      }

      const incomingBlockedIds = new Set<WorkId>(
        clusterEdges.filter((e) => e.kind === 'blocks').map((e) => e.toId),
      )
      const rootCandidate =
        clusterNodes.find((n) => !incomingBlockedIds.has(n.work.id)) ?? clusterNodes[0]
      const sortedIds = [...componentIds].sort()

      connectedClusters.push({
        id: `cluster:${sortedIds[0] ?? work.id}`,
        title: rootCandidate?.work.title ?? work.title,
        nodes: clusterNodes,
        edges: clusterEdges,
        workspaces: [...workspaceSet].sort(),
        subtaskProgress: { done: doneSum, total: totalSum },
        boundSessions: [...clusterSessionsMap.values()],
        activeSubagents: [...clusterSubagentsMap.values()],
      })
    }

    // 3. Recent autonomous feed (last 20 meaningful events in crisp everyday Chinese)
    const rawEvents = kernel.listEvents({ order: 'desc', limit: 80 })
    const recentAutonomousFeed: WorkBridgeFeedItemDto[] = []
    for (const ev of rawEvents) {
      if (recentAutonomousFeed.length >= 20) break
      const formatted = formatBridgeFeedEvent(ev, worksById, mountsById)
      if (!formatted) continue
      if (
        filterProjectKey &&
        formatted.workspaceLabel &&
        formatted.workspaceLabel.toLowerCase() !== filterProjectKey.toLowerCase()
      ) {
        continue
      }
      recentAutonomousFeed.push(formatted)
    }

    // 4. Telemetry strip counts
    const runningSessions = nonArchivedSessions.filter(
      (s) => s.origin !== 'subagent' && s.state === 'running',
    ).length
    const runningSubagents = nonArchivedSessions.filter(
      (s) => s.origin === 'subagent' && s.state === 'running',
    ).length
    const pendingBlockingCount = pendingInteractions.filter((p) => p.blocking).length
    const pendingAsyncCount = pendingInteractions.filter((p) => !p.blocking).length

    const cutoffMs = nowMs - 86_400_000
    const autoCompletedRecentCount = allWorks.filter((w) => {
      if (w.status !== 'done') return false
      const ts = Date.parse(w.updatedAt)
      return Number.isFinite(ts) && ts >= cutoffMs
    }).length

    const activeWorkspaceLabels = new Set<string>()
    for (const node of nodeByWorkId.values()) {
      for (const ws of node.workspaces) activeWorkspaceLabels.add(ws)
    }
    for (const session of nonArchivedSessions) {
      const ws = deriveWorkspaceLabelFromCwd(session.cwd)
      if (ws) activeWorkspaceLabels.add(ws)
    }

    return {
      ok: true,
      supported: true,
      schemaVersion: kernel.getSchemaVersion(),
      telemetry: {
        runningSessions,
        runningSubagents,
        pendingBlockingCount,
        pendingAsyncCount,
        autoCompletedRecentCount,
        activeWorkspacesCount: activeWorkspaceLabels.size,
        generatedAt: nowIso,
      },
      pendingInteractions,
      connectedClusters,
      standaloneWorks,
      recentAutonomousFeed,
      sessionBindings,
      coordinatorSessions,
      installedPacks,
    }
  }

  /** Notify session policy registry of an updated per-session Work binding (best-effort). */
  syncSessionWorkBinding(sessionId: string, workId: string | null): void {
    try {
      if (workId !== null || this.options.sessionPolicyRegistry?.getSessionBinding(sessionId)) {
        this.options.sessionPolicyRegistry?.bindSessionRole(sessionId, { workId })
      }
      this.options.onSessionWorkBound?.(sessionId, workId)
    } catch {
      // Best-effort metadata sync; never break Work binding.
    }
  }

  private buildWorkContextForCoordinator(kernel: WorkKernel, scopeKey: string): string {
    const allWorks = kernel.listWorks({ limit: 40 })
    const openWorks = allWorks.filter((w) => !isTerminalWorkStatus(w.status))
    const byStatus = new Map<string, number>()
    for (const w of openWorks) {
      byStatus.set(w.status, (byStatus.get(w.status) ?? 0) + 1)
    }
    const statusSummary = [...byStatus.entries()]
      .map(([status, count]) => `${status}=${count}`)
      .join(', ')
    const lines: string[] = [
      `Coordinator Scope: ${scopeKey}`,
      `Open Work Items (${openWorks.length}): ${statusSummary || 'none'}`,
    ]
    if (openWorks.length > 0) {
      lines.push('', 'Frontier Snapshot:')
      for (const w of openWorks.slice(0, 15)) {
        lines.push(`- ${w.id} [${w.status}] ${w.title}`)
      }
    }
    lines.push(
      '',
      'Use metis-work tools to inspect live details, coordinate across Work items, and delegate execution to scoped task leads rather than editing workspace files directly.',
    )
    const text = lines.join('\n')
    return text.length > 2000 ? `${text.slice(0, 1997)}...` : text
  }

  bindSession(req: WorkSessionBindRequest): WorkSessionBindResponse {
    const { kernel } = this.ensureOpen()
    if (req.action !== 'bind' && req.action !== 'unbind') {
      throw new WorkKernelError('ERR_INVALID_INPUT', "action must be 'bind' or 'unbind'")
    }
    const sessionId = optStr(req.sessionId)
    if (!sessionId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: sessionId')
    }
    const actor = optStr(req.actor) ?? 'human'

    if (req.action === 'bind') {
      const workId = optStr(req.workId) as WorkId | undefined
      if (!workId) {
        throw new WorkKernelError('ERR_INVALID_INPUT', "action 'bind' requires field: workId")
      }
      const mode: SubscriptionMode =
        req.mode === 'ask_only' || req.mode === 'review_sync' ? req.mode : 'direct'
      kernel.bindSessionToWork(sessionId, workId, { mode, actor })
      this.syncSessionWorkBinding(sessionId, workId)
      this.eventBus.publish({
        kind: 'binding_updated',
        workId,
        sessionId,
        payload: { action: 'bind', mode },
      })
      return {
        ok: true,
        action: 'bind',
        sessionId,
        workId,
        bound: true,
        sessionBindings: this.readSessionBindingsMap(kernel),
      }
    }

    kernel.unbindSessionFromWork(sessionId, { actor })
    this.syncSessionWorkBinding(sessionId, null)
    this.eventBus.publish({
      kind: 'binding_updated',
      workId: null,
      sessionId,
      payload: { action: 'unbind' },
    })
    return {
      ok: true,
      action: 'unbind',
      sessionId,
      workId: null,
      bound: false,
      sessionBindings: this.readSessionBindingsMap(kernel),
    }
  }

  getCoordinator(query: WorkCoordinatorQuery = {}): WorkCoordinatorResponse {
    const { kernel } = this.ensureOpen()
    const scopeKey = optStr(query.scopeKey)
    const coordinatorSessions = this.readCoordinatorSessionsMap(kernel)
    if (scopeKey) {
      const found = kernel.getCoordinatorSession(scopeKey)
      return {
        ok: true,
        scopeKey: found?.scopeKey ?? scopeKey,
        sessionId: found?.sessionId ?? null,
        coordinatorSessions,
      }
    }
    return {
      ok: true,
      coordinatorSessions,
    }
  }

  setCoordinator(req: WorkCoordinatorRequest): WorkCoordinatorResponse {
    const { kernel } = this.ensureOpen()
    const scopeKey = optStr(req.scopeKey)
    const sessionId = optStr(req.sessionId)
    if (!scopeKey || !sessionId) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'Missing required fields: scopeKey and sessionId',
      )
    }
    const res = kernel.setCoordinatorSession(scopeKey, sessionId, {
      rotate: req.rotate === true,
      actor: optStr(req.actor) ?? 'human',
    })
    return {
      ok: true,
      scopeKey: res.scopeKey,
      sessionId: res.sessionId,
      previousSessionId: res.previousSessionId,
      rotated: res.rotated,
      coordinatorSessions: this.readCoordinatorSessionsMap(kernel),
    }
  }

  listPacks(): WorkPacksResponse {
    return {
      ok: true,
      installedPacks: [],
    }
  }

  mutatePack(_req: WorkPacksMutateRequest): WorkPacksResponse {
    throw new WorkHttpError(
      410,
      'ERR_CAPABILITY_PACKS_RETIRED',
      'Capability packs have been retired; code workspace is built-in.',
    )
  }

  // -------------------------------------------------------------------------
  // Work OS v2 Control Plane: Stream, Atomic Dispatch, Triage & Sidecar Ask
  // -------------------------------------------------------------------------

  async waitStream(
    query: WorkStreamQuery = {},
    signal?: AbortSignal,
  ): Promise<WorkStreamResponse> {
    return this.eventBus.waitForEvents({
      afterSeq: query.afterSeq,
      waitMs: query.waitMs,
      limit: query.limit,
      projectKey: query.projectKey,
      signal,
    })
  }

  private collectAllowedDispatchRoots(kernel?: WorkKernel | null): string[] {
    const roots = new Set<string>()
    const home = this.options.homeDir ?? homedir()
    const addRoot = (raw: string | undefined): void => {
      if (!raw || typeof raw !== 'string') return
      const trimmed = raw.trim()
      if (!trimmed || trimmed.includes('\0')) return
      const expanded = expandHostCwd(trimmed, home)
      if (!isAbsolute(expanded)) return
      const canonical = resolveCanonicalPath(expanded) ?? resolve(expanded)
      roots.add(canonical)
    }

    for (const r of this.options.listRegisteredWorkspaces?.() ?? []) addRoot(r)
    for (const r of this.options.allowedWorkspaceRoots ?? []) addRoot(r)
    const activeKernel = kernel ?? this.getKernelIfOpen()
    if (activeKernel) {
      for (const m of activeKernel.listWorkspaceMounts()) {
        if (m.driver === 'git' || m.driver === 'folder') {
          addRoot(m.rootPath)
        }
      }
    }
    return [...roots]
  }

  private isEqualOrInsideCanonical(rootPath: string, candidatePath: string): boolean {
    const rootCmp = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath
    const candCmp = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
    if (rootCmp === candCmp) return true
    const rel = relative(rootCmp, candCmp)
    return (
      rel.length > 0 &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel)
    )
  }

  /**
   * 6-step fail-closed path allowlist for `POST /api/metis/work/dispatch` (zero side effects):
   * 1. Non-empty, no NUL bytes, absolute or `~`-prefixed.
   * 2. Canonicalize & verify existing directory on disk.
   * 3. Reject `$METIS_HOME` root and internal control paths (`work/sidecar`, `work/scratch`, `acp-*`).
   * 4. Allow managed worktrees strictly under `$METIS_HOME/worktrees/<repo>/<slug>`.
   * 5. Allow paths equal to or inside a registered workspace root.
   * 6. Fail closed with `ERR_WORKSPACE_PATH_ESCAPE`.
   */
  private validateDispatchCwd(rawCwd: string): string {
    if (typeof rawCwd !== 'string' || rawCwd.includes('\0') || rawCwd.trim().length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Dispatch cwd must be a non-empty path')
    }
    const trimmed = rawCwd.trim()
    const isTilde = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
    if (!isAbsolute(trimmed) && !isTilde) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Dispatch cwd must be an absolute or ~-prefixed path (got "${rawCwd}")`,
      )
    }

    const home = this.options.homeDir ?? homedir()
    const expanded = expandHostCwd(trimmed, home)
    const canonical = resolveCanonicalPath(expanded)
    if (!canonical || !existsSync(canonical)) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `Dispatch cwd does not exist on disk: "${rawCwd}"`,
      )
    }
    try {
      if (!statSync(canonical).isDirectory()) {
        throw new WorkKernelError(
          'ERR_WORKSPACE_INVALID',
          `Dispatch cwd is not a directory: "${rawCwd}"`,
        )
      }
    } catch (err) {
      if (err instanceof WorkKernelError) throw err
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `Unable to inspect dispatch cwd "${rawCwd}"`,
      )
    }

    const canonicalMetisHome =
      resolveCanonicalPath(expandHostCwd(this.metisHome, home)) ?? resolve(this.metisHome)
    if (
      canonical === canonicalMetisHome ||
      isMetisInternalControlPath(canonical, this.metisHome)
    ) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Dispatch cwd "${rawCwd}" is inside a forbidden internal Metis control directory`,
      )
    }

    const worktreesRootRaw = resolveMetisWorktreesDir(this.metisHome)
    const canonicalWorktreesRoot =
      resolveCanonicalPath(worktreesRootRaw) ?? resolve(worktreesRootRaw)
    if (this.isEqualOrInsideCanonical(canonicalWorktreesRoot, canonical)) {
      const rel = relative(canonicalWorktreesRoot, canonical)
      const segments = rel.split(/[\\/]+/).filter(Boolean)
      if (segments.length >= 2) {
        return canonical
      }
      throw new WorkKernelError(
        'ERR_WORKSPACE_PATH_ESCAPE',
        `Managed worktree dispatch path must be under $METIS_HOME/worktrees/<repo>/<slug>`,
      )
    }

    const allowedRoots = this.collectAllowedDispatchRoots()
    for (const root of allowedRoots) {
      if (this.isEqualOrInsideCanonical(root, canonical)) {
        return canonical
      }
    }

    throw new WorkKernelError(
      'ERR_WORKSPACE_PATH_ESCAPE',
      `Dispatch cwd "${rawCwd}" is outside registered workspaces and managed worktrees`,
    )
  }

  async dispatchWork(req: WorkDispatchRequest): Promise<WorkDispatchResponse> {
    const rawTitle = optStr(req.title)
    if (!rawTitle && !req.workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
    }
    const parsedAttachments = parseMetisPromptImageAttachments(
      req.attachments,
      PROMPT_IMAGE_ATTACHMENT_LIMITS,
    )
    if (!parsedAttachments.ok) {
      throw new WorkKernelError('ERR_INVALID_INPUT', parsedAttachments.error)
    }
    const dispatchAttachments = parsedAttachments.attachments

    const parsedRoleId: WorkDispatchRoleId | undefined =
      req.roleId !== undefined
        ? (parseWorkDispatchRoleId(req.roleId) ??
          (() => {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid dispatch roleId '${String(req.roleId)}'. Allowed: ${WORK_DISPATCH_ROLE_IDS.join(', ')}`,
            )
          })())
        : undefined

    if (req.planFirst === true && parsedRoleId === 'explorer') {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        "planFirst=true conflicts with roleId='explorer'; use roleId='planner' for shaping plans or omit planFirst for read-only research",
      )
    }

    const roleId: WorkDispatchRoleId =
      req.planFirst === true
        ? 'planner'
        : (parsedRoleId ?? (req.workId ? 'orchestrator' : 'planner'))

    const parsedIsolation: WorkDispatchIsolationMode | undefined =
      req.isolation !== undefined
        ? (parseWorkDispatchIsolationMode(req.isolation) ??
          (() => {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid dispatch isolation '${String(req.isolation)}'. Allowed: ${WORK_DISPATCH_ISOLATION_MODES.join(', ')}`,
            )
          })())
        : undefined

    const hostRuntime = this.options.hostRuntime
    if (!hostRuntime) {
      throw new WorkHttpError(
        503,
        'EXECUTOR_UNAVAILABLE',
        'Host runtime is unavailable for Work dispatch',
      )
    }

    const { kernel } = this.ensureOpen()
    const existingForDispatch = req.workId ? kernel.requireWork(req.workId) : null
    const title = rawTitle ?? existingForDispatch?.title
    if (!title) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
    }

    let rawDispatchCwd = optStr(req.cwd)
    if (!rawDispatchCwd && existingForDispatch) {
      const existingMount = existingForDispatch.workspaceMountId
        ? kernel.repo.getMount(existingForDispatch.workspaceMountId)
        : null
      if (
        existingMount &&
        existingMount.driver !== 'null' &&
        existingMount.rootPath.trim().length > 0
      ) {
        rawDispatchCwd = existingMount.rootPath
      }
    }
    if (!rawDispatchCwd) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'Missing required field: cwd (or mount a workspace on the existing workId first)',
      )
    }
    const canonicalCwd = this.validateDispatchCwd(rawDispatchCwd)

    const isReadOnlyRole = roleId === 'planner' || roleId === 'explorer'
    const leaseAccess = isReadOnlyRole ? 'read_only' : 'read_write'
    const wantsStrictIsolation = !isReadOnlyRole && (req.createWorktree === true || parsedIsolation === 'isolated')

    const actor = optStr(req.actor) ?? 'human'
    const runKind: RunKind = roleId === 'explorer' ? 'ask' : 'execute'
    const clientRequestId = optStr(req.clientRequestId)

    // Critical invariant: `works.workspace_mount_id` stays pinned to the logical
    // repository/folder mount and is NEVER overwritten by an ephemeral worktree path.
    const logicalWorkspace = await this.leaseCoordinator.resolveLogicalWorkspace(canonicalCwd)
    if (wantsStrictIsolation && !logicalWorkspace.capabilities.supportsIsolatedCheckout && !req.workId) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_OP_UNSUPPORTED',
        `Workspace driver '${logicalWorkspace.driver}' does not support isolated checkout leases`,
        { driver: logicalWorkspace.driver, rootPath: logicalWorkspace.rootPath, isolation: 'isolated' },
      )
    }
    if (wantsStrictIsolation && !this.options.workspaceGitService) {
      throw new WorkHttpError(
        503,
        'EXECUTOR_UNAVAILABLE',
        'Workspace Git service is unavailable to create a managed worktree',
      )
    }

    if (existingForDispatch && existingForDispatch.status === 'plan_review' && roleId === 'orchestrator') {
      await this.reactor.cancelRunningAuditRunsForWork(kernel, existingForDispatch.id, 'dispatched')
    }

    let committedWork!: Work
    let committedRun!: ReturnType<WorkKernel['startRun']>
    let committedMount!: WorkspaceMount
    let createdNewWork = false
    let previousStatus: WorkStatus | undefined
    const handoffFromSessionId = optStr(req.handoffFromSessionId)
    const handoffSummary = optStr(req.handoffSummary)

    const newWorkTargetStatus: WorkStatus = roleId === 'planner' ? 'shaping' : 'active'

    kernel.store.transaction(() => {
      committedMount = this.leaseCoordinator.upsertLogicalMount(kernel, logicalWorkspace)

      if (req.workId) {
        const existing = kernel.requireWork(req.workId)
        previousStatus = existing.status
        const nextStatus: WorkStatus =
          roleId === 'explorer'
            ? existing.status
            : roleId === 'planner'
              ? existing.status === 'shaping' || req.planFirst === true
                ? 'shaping'
                : existing.status
              : 'active'

        const nextTraits: Record<string, unknown> = { ...existing.traits }
        let traitsChanged = false
        if (roleId === 'orchestrator') {
          if (nextTraits.discussing !== false) {
            nextTraits.discussing = false
            traitsChanged = true
          }
          if (nextTraits.lastStageReady !== undefined && nextTraits.lastStageReady !== null) {
            nextTraits.lastStageReady = null
            traitsChanged = true
          }
        }

        const effectiveDispatchedProjectKey =
          (typeof req.projectKey === 'string' && req.projectKey.trim().length > 0
            ? req.projectKey.trim()
            : null) ??
          (existing.projectKey && existing.projectKey.trim().length > 0
            ? existing.projectKey.trim()
            : null) ??
          deriveWorkspaceLabelFromCwd(logicalWorkspace.rootPath)
        if (
          effectiveDispatchedProjectKey &&
          Object.prototype.hasOwnProperty.call(nextTraits, 'workspaces') &&
          (effectiveDispatchedProjectKey !== existing.projectKey ||
            (Array.isArray(nextTraits.workspaces) && nextTraits.workspaces.length === 0))
        ) {
          delete nextTraits.workspaces
          traitsChanged = true
        }

        committedWork = kernel.repo.updateWork(existing.id, {
          workspaceMountId: existing.workspaceMountId ?? committedMount.id,
          status: nextStatus,
          ...(effectiveDispatchedProjectKey !== existing.projectKey
            ? { projectKey: effectiveDispatchedProjectKey }
            : {}),
          ...(typeof req.summary === 'string' ? { summary: req.summary } : {}),
          ...(typeof req.livingSpec === 'string' ? { livingSpec: req.livingSpec } : {}),
          ...(req.acceptance !== undefined ? { acceptance: req.acceptance } : {}),
          ...(traitsChanged ? { traits: nextTraits } : {}),
        })
        if (existing.status !== nextStatus) {
          kernel.appendEvent({
            workId: committedWork.id,
            actor,
            type: 'work.status_changed',
            payload: { from: existing.status, to: nextStatus, reason: 'dispatched' },
          })
        }
        if (
          roleId === 'orchestrator' &&
          (existing.status === 'shaping' ||
            existing.status === 'plan_review' ||
            existing.status === 'ready')
        ) {
          kernel.appendEvent({
            workId: committedWork.id,
            actor,
            type: 'signal.human_action',
            payload: {
              action: 'stage_handoff',
              fromStage: existing.status,
              toStage: nextStatus,
              ...(handoffFromSessionId ? { handoffFromSessionId } : {}),
              ...(handoffSummary ? { summary: handoffSummary } : {}),
            },
          })
        }
        if (committedWork.workspaceMountId) {
          committedMount =
            kernel.repo.getMount(committedWork.workspaceMountId) ?? committedMount
        }
      } else {
        createdNewWork = true
        const rawInitialLivingSpec =
          typeof req.livingSpec === 'string'
            ? req.livingSpec
            : typeof req.prompt === 'string'
              ? req.prompt
              : undefined
        const smart = extractSmartIntakeTitle({
          title,
          livingSpec: rawInitialLivingSpec,
        })
        committedWork = kernel.repo.createWork({
          title: smart.title,
          summary: typeof req.summary === 'string' ? req.summary : '',
          livingSpec: smart.livingSpec ?? '',
          status: newWorkTargetStatus,
          workspaceMountId: committedMount.id,
          projectKey: req.projectKey ?? basename(logicalWorkspace.rootPath),
          acceptance: req.acceptance ?? [],
          ...(roleId === 'explorer' ? { traits: { researchOnly: true } } : {}),
        })
        kernel.appendEvent({
          workId: committedWork.id,
          actor,
          type: 'work.created',
          payload: {
            title: committedWork.title,
            status: newWorkTargetStatus,
            source: 'dispatch',
            roleId,
          },
        })
      }

      committedRun = kernel.repo.createRun({
        workId: committedWork.id,
        kind: runKind,
        executorId: 'pending:dispatch',
        status: 'running',
        stage: committedWork.status,
        summary: `dispatch:${roleId}`,
      })
      kernel.appendEvent({
        workId: committedWork.id,
        runId: committedRun.id,
        actor,
        type: 'run.created',
        payload: { kind: runKind, roleId, executorId: 'pending:dispatch', status: 'running' },
      })
    })

    let acquiredLease: Awaited<ReturnType<WorkLeaseCoordinator['acquireLeaseForRun']>>
    const effectiveDispatchIsolation =
      parsedIsolation ??
      (req.createWorktree === undefined &&
      !isReadOnlyRole &&
      committedWork.traits.preferredIsolation === 'in_place'
        ? 'in_place'
        : undefined)
    try {
      acquiredLease = await this.leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: committedWork.id,
        mount: committedMount,
        runId: committedRun.id,
        access: leaseAccess,
        isolation: effectiveDispatchIsolation,
        createWorktree: req.createWorktree,
        branchName: optStr(req.worktreeBranch),
        baseRef: optStr(req.baseBranch),
        actor,
      })
      committedRun = kernel.updateRun(committedRun.id, {
        leaseId: acquiredLease.lease.id,
        stage: committedWork.status,
      })
    } catch (leaseErr) {
      const rollbackTargetStatus: WorkStatus = createdNewWork
        ? 'shaping'
        : (previousStatus ?? 'ready')
      try {
        kernel.store.transaction(() => {
          kernel.updateRun(committedRun.id, {
            status: 'failed',
            stopReason: 'error',
            summary: `dispatch_lease_failed: ${
              leaseErr instanceof Error ? leaseErr.message : String(leaseErr)
            }`,
          })
          const freshWork = kernel.getWork(committedWork.id)
          if (
            freshWork &&
            freshWork.status !== rollbackTargetStatus
          ) {
            kernel.transitionWork(committedWork.id, rollbackTargetStatus, {
              reason: 'dispatch_lease_failed',
              actor: 'system:dispatch_rollback',
            })
          }
        })
      } catch {
        // Preserve original lease error.
      }
      throw leaseErr
    }

    const effectiveCwd = acquiredLease.lease.checkoutPath || canonicalCwd
    const isIsolatedWorktree = acquiredLease.lease.isolationKind === 'git_worktree'
    const leaseRepoRoot = acquiredLease.repoRoot ?? committedMount.rootPath
    const leaseBranch = acquiredLease.lease.refName ?? undefined
    if (acquiredLease.baselineSnapshot) {
      this.reactor.recordInPlaceBaseline(committedRun.id, acquiredLease.baselineSnapshot)
    }

    this.trackedActiveRunIds.add(committedRun.id)
    let createdSessionId: string | undefined
    try {
      const created = await hostRuntime.createSession({
        cwd: effectiveCwd,
        roleId,
        title: committedWork.title,
        workId: committedWork.id,
        ...(optStr(req.provider) ? { provider: optStr(req.provider) } : {}),
        ...(optStr(req.model) ? { model: optStr(req.model) } : {}),
        ...(optStr(req.reasoningEffort) ? { reasoningEffort: optStr(req.reasoningEffort) } : {}),
        ...(isIsolatedWorktree
          ? {
              isWorktree: true,
              mainRepoRoot: leaseRepoRoot,
              ...(leaseBranch ? { branch: leaseBranch } : {}),
            }
          : {}),
      })
      createdSessionId = created.sessionId
      this.dispatchedRoleBySessionId.set(createdSessionId, roleId)
      if (this.dispatchedRoleBySessionId.size > 500) {
        const oldest = this.dispatchedRoleBySessionId.keys().next().value
        if (oldest !== undefined) this.dispatchedRoleBySessionId.delete(oldest)
      }

      kernel.store.transaction(() => {
        kernel.store.run('UPDATE runs SET executor_id = ? WHERE id = ?', [
          `session:${createdSessionId!}`,
          committedRun.id,
        ])
        committedRun = kernel.updateRun(committedRun.id, {
          summary: `dispatched:${roleId}`,
          leaseId: acquiredLease.lease.id,
          stage: committedWork.status,
        })
        kernel.bindSessionToWork(createdSessionId!, committedWork.id, {
          runId: committedRun.id,
          mode: runKind === 'ask' ? 'ask_only' : 'direct',
          actor,
        })
      })
    } catch (syncErr) {
      if (createdSessionId) {
        let deleted = false
        if (typeof hostRuntime.deleteSession === 'function') {
          try {
            await hostRuntime.deleteSession({ sessionId: createdSessionId, force: true })
            deleted = true
          } catch {
            // Built-in DSH runtime rejects hard delete (`UNSUPPORTED_OPERATION`); fall back to archiving.
          }
        }
        if (!deleted && typeof hostRuntime.archiveSession === 'function') {
          await hostRuntime
            .archiveSession({ sessionId: createdSessionId, stopActivity: true })
            .catch(() => {})
        }
        this.options.sessionPolicyRegistry?.unbindSession(createdSessionId)
      }
      await this.leaseCoordinator.rollbackNewlyCreatedLease(kernel, acquiredLease)
      const rollbackTargetStatus: WorkStatus = createdNewWork
        ? 'shaping'
        : (previousStatus ?? 'ready')
      try {
        kernel.store.transaction(() => {
          const freshRun = kernel.getRun(committedRun.id)
          if (freshRun && freshRun.status === 'running') {
            kernel.updateRun(committedRun.id, {
              status: 'failed',
              stopReason: 'error',
              summary: `dispatch_sync_failed: ${
                syncErr instanceof Error ? syncErr.message : String(syncErr)
              }`,
            })
          }
          if (createdSessionId) {
            kernel.unbindSessionFromWork(createdSessionId, { actor: 'system:dispatch_rollback' })
          }
          const freshWork = kernel.getWork(committedWork.id)
          if (
            freshWork &&
            freshWork.status === 'active' &&
            freshWork.status !== rollbackTargetStatus
          ) {
            kernel.transitionWork(committedWork.id, rollbackTargetStatus, {
              reason: 'dispatch_sync_failed',
              actor: 'system:dispatch_rollback',
            })
          }
        })
      } catch {
        // Preserve original sync failure error.
      }
      throw syncErr
    } finally {
      this.trackedActiveRunIds.delete(committedRun.id)
    }

    const committedWorkRevision = committedWork.revision
    const sessionId = createdSessionId!
    const promptText =
      optStr(req.prompt) ??
      optStr(req.livingSpec) ??
      optStr(committedWork.livingSpec) ??
      optStr(req.summary) ??
      `Execute Work item ${committedWork.id}: ${committedWork.title}`

    const onAsyncStartFailure = (err: unknown): void => {
      if (this.disposed) return
      const errMsg = err instanceof Error ? err.message : String(err)
      let revertedWork: Work | undefined
      try {
        kernel.store.transaction(() => {
          const freshRun = kernel.getRun(committedRun.id)
          if (!freshRun || freshRun.status !== 'running') return
          kernel.updateRun(committedRun.id, {
            status: 'failed',
            summary: `dispatch_async_start_failed: ${errMsg}`,
          })
          const freshWork = kernel.getWork(committedWork.id)
          if (
            freshWork &&
            freshWork.status === 'active' &&
            freshWork.revision === committedWorkRevision
          ) {
            const otherRunning = kernel
              .listRuns({ workId: freshWork.id, statuses: ['running'] })
              .some((r) => r.id !== committedRun.id)
            if (!otherRunning) {
              revertedWork = kernel.transitionWork(freshWork.id, 'ready', {
                reason: 'dispatch_async_start_failed',
                actor: 'system:dispatch',
                expectedRevision: committedWorkRevision,
              }).work
            }
          }
        })
        this.eventBus.publish({
          kind: 'run_updated',
          workId: committedWork.id,
          runId: committedRun.id,
          sessionId,
          payload: { status: 'failed', reason: 'dispatch_async_start_failed', error: errMsg },
        })
        if (revertedWork) {
          this.eventBus.publish({
            kind: 'work_upserted',
            workId: revertedWork.id,
            projectKey: revertedWork.projectKey,
            work: revertedWork,
            payload: { reason: 'dispatch_async_start_failed' },
          })
        }
      } catch {
        // CAS mismatch or already disposed; never crash unhandled rejection.
      }
    }

    const explicitPromptText = optStr(req.prompt)
    const isExistingOrchestratorHandoff =
      Boolean(req.workId) &&
      roleId === 'orchestrator' &&
      !explicitPromptText &&
      dispatchAttachments.length === 0 &&
      typeof hostRuntime.sendSystemExecutionTurn === 'function'

    if (isExistingOrchestratorHandoff) {
      void hostRuntime
        .sendSystemExecutionTurn!(sessionId, {
          kind: 'work_transition',
          workId: committedWork.id,
          ...(previousStatus ? { fromStage: previousStatus } : {}),
          transitionReason: 'stage_handoff',
          ...(handoffSummary ? { handoffSummary } : {}),
        })
        .catch(onAsyncStartFailure)
    } else {
      void hostRuntime
        .sendPrompt({
          sessionId,
          text: promptText,
          ...(dispatchAttachments.length > 0 ? { attachments: dispatchAttachments } : {}),
          mode: 'send',
        })
        .catch(onAsyncStartFailure)
    }

    const enrichedWork = this.enrichWorkRecord(kernel, committedWork)
    this.eventBus.publish({
      kind: 'work_upserted',
      workId: committedWork.id,
      projectKey: committedWork.projectKey,
      work: enrichedWork,
      sessionId,
      runId: committedRun.id,
      payload: { source: 'dispatch', roleId, leaseId: acquiredLease.lease.id },
    })
    this.eventBus.publish({
      kind: 'run_updated',
      workId: committedWork.id,
      runId: committedRun.id,
      sessionId,
      payload: { status: 'running', roleId, leaseId: acquiredLease.lease.id },
    })
    this.eventBus.publish({
      kind: 'binding_updated',
      workId: committedWork.id,
      sessionId,
      payload: { action: 'bind' },
    })

    return {
      ok: true,
      work: enrichedWork,
      run: committedRun,
      sessionId,
      cwd: effectiveCwd,
      card: localizeCardChecklists(kernel.buildWorkCard(committedWork.id)),
      mount: committedMount,
      lease: acquiredLease.lease,
      ...(acquiredLease.worktreeCreated ? { worktreeCreated: true } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
    }
  }

  triageWork(req: WorkTriageRequest): WorkTriageResponse {
    const { kernel } = this.ensureOpen()
    const workId = (optStr(req.workId ?? req.id) ?? '') as WorkId
    if (!workId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
    }
    const action = parseWorkTriageAction(req.action)
    if (!action) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid triage action '${String(req.action)}'. Allowed: ${WORK_TRIAGE_ACTIONS.join(', ')}`,
      )
    }
    const actor = optStr(req.actor) ?? 'human'
    const nowIso = kernel.clock.nowIso()
    const current = kernel.requireWork(workId)
    const existingTriage = isRecord(current.traits.intakeTriage)
      ? (current.traits.intakeTriage as unknown as WorkIntakeTriageMetadataDto)
      : undefined

    let updatedWork: Work = current
    let targetWork: Work | undefined
    let createdEdge: WorkEdge | undefined
    let nextTriage: WorkIntakeTriageMetadataDto | null = null

    switch (action) {
      case 'dismiss': {
        nextTriage = {
          ...(existingTriage ?? {}),
          state: 'dismissed',
          updatedAt: nowIso,
        }
        updatedWork = kernel.updateWork(
          workId,
          {
            mergeTraits: { intakeTriage: nextTriage },
            expectedRevision: req.expectedRevision,
            actor,
          },
          actor,
        )
        break
      }

      case 'assign_project': {
        const nextProject =
          req.projectKey === null ? null : (optStr(req.projectKey) ?? existingTriage?.suggestedProjectKey ?? null)
        nextTriage = {
          ...(existingTriage ?? {}),
          state: 'applied',
          suggestedProjectKey: nextProject,
          updatedAt: nowIso,
        }
        updatedWork = kernel.updateWork(
          workId,
          {
            projectKey: nextProject,
            mergeTraits: { intakeTriage: nextTriage },
            expectedRevision: req.expectedRevision,
            actor,
          },
          actor,
        )
        break
      }

      case 'promote_ready': {
        if (current.status !== 'shaping') {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Triage action 'promote_ready' requires Work '${workId}' to be in 'shaping' status (current: '${current.status}')`,
          )
        }
        nextTriage = {
          ...(existingTriage ?? {}),
          state: 'applied',
          updatedAt: nowIso,
        }
        updatedWork = kernel.updateWork(
          workId,
          {
            status: 'ready',
            mergeTraits: { intakeTriage: nextTriage },
            expectedRevision: req.expectedRevision,
            actor,
          },
          actor,
        )
        break
      }

      case 'accept_merge': {
        if (current.status !== 'shaping') {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Triage action 'accept_merge' requires Work '${workId}' to be in 'shaping' status (current: '${current.status}')`,
          )
        }
        const targetId = (optStr(req.targetWorkId) ?? existingTriage?.candidateWorkId) as
          | WorkId
          | undefined
        if (!targetId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Triage action 'accept_merge' requires targetWorkId",
          )
        }
        if (targetId === workId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Triage action 'accept_merge' cannot merge a Work into itself",
          )
        }
        nextTriage = {
          ...(existingTriage ?? {}),
          state: 'applied',
          candidateWorkId: targetId,
          updatedAt: nowIso,
        }
        kernel.store.transaction(() => {
          if (kernel.listRuns({ workId, statuses: CANCELLABLE_RUN_STATUSES }).length > 0) {
            throw new WorkKernelError(
              'ERR_CONFLICT',
              `Triage action 'accept_merge' cannot compost Work '${workId}' while active runs exist`,
            )
          }
          targetWork = kernel.requireWork(targetId)
          createdEdge = kernel.addEdge({
            fromId: workId,
            toId: targetId,
            kind: 'relates_to',
            reason: optStr(req.note) ?? 'Merged via intake triage',
            actor,
          })
          kernel.updateWork(
            workId,
            {
              mergeTraits: { intakeTriage: nextTriage, mergedIntoWorkId: targetId },
              expectedRevision: req.expectedRevision,
              actor,
            },
            actor,
          )
          updatedWork = kernel.compostWork(workId, {
            reason: optStr(req.note) ?? `Merged into ${targetId}`,
            actor,
          }).work
        })
        break
      }

      case 'accept_conflict': {
        if (current.status !== 'shaping') {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Triage action 'accept_conflict' requires Work '${workId}' to be in 'shaping' status (current: '${current.status}')`,
          )
        }
        const targetId = (optStr(req.targetWorkId) ?? existingTriage?.candidateWorkId) as
          | WorkId
          | undefined
        if (!targetId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Triage action 'accept_conflict' requires targetWorkId",
          )
        }
        nextTriage = {
          ...(existingTriage ?? {}),
          state: 'applied',
          candidateWorkId: targetId,
          updatedAt: nowIso,
        }
        // Non-destructive: add `contradicts` edge without freezing an active target Work.
        kernel.store.transaction(() => {
          targetWork = kernel.requireWork(targetId)
          createdEdge = kernel.addEdge({
            fromId: workId,
            toId: targetId,
            kind: 'contradicts',
            reason: optStr(req.note) ?? 'Confirmed conflict via intake triage',
            actor,
          })
          updatedWork = kernel.updateWork(
            workId,
            {
              mergeTraits: { intakeTriage: nextTriage },
              expectedRevision: req.expectedRevision,
              actor,
            },
            actor,
          )
        })
        break
      }

      case 'reclassify': {
        if (current.status !== 'shaping') {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Triage action 'reclassify' requires Work '${workId}' to be in 'shaping' status (current: '${current.status}')`,
          )
        }
        nextTriage = {
          state: 'pending',
          updatedAt: nowIso,
        }
        updatedWork = kernel.updateWork(
          workId,
          {
            mergeTraits: { intakeTriage: nextTriage },
            expectedRevision: req.expectedRevision,
            actor,
          },
          actor,
        )
        break
      }
    }

    this.eventBus.publish({
      kind: 'work_upserted',
      workId: updatedWork.id,
      projectKey: updatedWork.projectKey,
      work: updatedWork,
      payload: { triageAction: action },
    })
    if (createdEdge) {
      this.eventBus.publish({
        kind: 'edge_updated',
        workId: updatedWork.id,
        payload: {
          fromId: createdEdge.fromId,
          toId: createdEdge.toId,
          kind: createdEdge.kind,
        },
      })
    }
    if (
      action === 'accept_conflict' ||
      (action === 'dismiss' && existingTriage?.state === 'suggested_conflict')
    ) {
      this.eventBus.publish({
        kind: 'decision_queue_updated',
        workId: updatedWork.id,
        projectKey: updatedWork.projectKey,
        work: updatedWork,
        payload: { triageAction: action },
      })
    }
    if (
      action === 'reclassify' &&
      updatedWork.status === 'shaping' &&
      this.options.fastDecisionService?.isDecisionEnabled() === true
    ) {
      this.scheduleAsyncIntakeClassification(updatedWork.id, updatedWork.revision)
    }

    return {
      ok: true,
      action,
      work: updatedWork,
      ...(targetWork ? { targetWork } : {}),
      ...(createdEdge ? { edge: createdEdge } : {}),
      card: localizeCardChecklists(kernel.buildWorkCard(updatedWork.id)),
      triage: nextTriage,
    }
  }

  private scheduleAsyncIntakeClassification(workId: WorkId, expectedRevision: number): void {
    if (this.disposed || this.options.fastDecisionService?.isDecisionEnabled() !== true) {
      return
    }
    const handle = setImmediate(() => {
      this.pendingTriageTimers.delete(handle)
      void this.classifyIntakeAsync(workId, expectedRevision)
    })
    this.pendingTriageTimers.add(handle)
  }

  /**
   * Non-destructive, CAS-guarded asynchronous L1-Decision intake classifier for
   * `fast_capture` Work items (`<= 1,200 ms` hard timeout).
   *
   * Hard invariants:
   * - ONLY mutates `workId` when live `work.status === 'shaping'` AND
   *   `work.revision === expectedRevision`; if undone/composted/edited in-flight,
   *   silently discards without modifying any Work or emitting stale events.
   * - NEVER freezes/blocks an existing `active` Work or parks its running `Runs`.
   */
  private async classifyIntakeAsync(workId: WorkId, expectedRevision: number): Promise<void> {
    const fastDecision = this.options.fastDecisionService
    if (this.disposed || !fastDecision || !fastDecision.isDecisionEnabled()) {
      return
    }
    const initialKernel = this.kernel
    if (!initialKernel) return

    let liveWork: Work | null
    try {
      liveWork = initialKernel.getWork(workId)
    } catch {
      return
    }
    if (!liveWork || liveWork.status !== 'shaping' || liveWork.revision !== expectedRevision) {
      return
    }

    // Stage 1: zero-token FTS5 Top-5 recall across existing non-terminal Works (self excluded).
    let stage1Matches: IntakeMatchSummary[] = []
    try {
      const stage1Query = extractStage1IntakeKeywords(liveWork.title, liveWork.summary)
      if (stage1Query.length > 0) {
        const hits = initialKernel.repo.searchWorks(stage1Query, {
          excludeStatuses: ['done', 'superseded', 'composted'],
          projectKey: liveWork.projectKey ?? null,
          projectBoost: 1.25,
          matchMode: 'or',
          limit: 6,
        })
        stage1Matches = hits
          .filter((h) => h.work.id !== workId)
          .slice(0, 5)
          .map((h) => ({
            id: h.work.id,
            title: h.work.title,
            summary: h.work.summary.slice(0, 200),
            status: h.work.status,
            projectKey: h.work.projectKey,
            score: h.score,
          }))
      }
    } catch {
      stage1Matches = []
    }

    let classifyResult: FastIntakeClassifyResult | null = null
    if (stage1Matches.length > 0) {
      const timeoutMs = Math.max(
        100,
        Math.min(
          ASYNC_INTAKE_TRIAGE_TIMEOUT_MS,
          Math.trunc(this.options.asyncTriageTimeoutMs ?? ASYNC_INTAKE_TRIAGE_TIMEOUT_MS),
        ),
      )
      const controller = new AbortController()
      this.pendingTriageControllers.add(controller)
      const timer = setTimeout(() => {
        controller.abort('triage_timeout')
      }, timeoutMs)
      timer.unref?.()
      try {
        classifyResult = await fastDecision.classifyIntake(
          {
            candidate: {
              title: liveWork.title,
              summary: liveWork.summary,
              livingSpec: liveWork.livingSpec,
              projectKey: liveWork.projectKey,
            },
            matches: stage1Matches,
          },
          controller.signal,
        )
      } catch {
        classifyResult = null
      } finally {
        clearTimeout(timer)
        this.pendingTriageControllers.delete(controller)
      }
    }

    if (this.disposed) return
    const kernel = this.kernel
    if (!kernel) return

    const matchIds = new Set<string>(stage1Matches.map((m) => m.id))
    let updatedWork: Work | null = null
    let eventKind: 'decision_queue_updated' | 'work_triage_suggested' | 'work_upserted' | null =
      null
    let eventPayload: Record<string, unknown> | undefined
    let createdEdge: WorkEdge | undefined

    try {
      kernel.store.transaction(() => {
        const latest = kernel.getWork(workId)
        if (!latest || latest.status !== 'shaping' || latest.revision !== expectedRevision) {
          // CAS mismatch (undone, composted, or edited mid-flight) -> silently discard.
          return
        }

        const nowIso = kernel.clock.nowIso()
        const candidateId = classifyResult?.candidateWorkId ?? null
        const candidateWork =
          candidateId && candidateId !== workId && matchIds.has(candidateId)
            ? kernel.getWork(candidateId)
            : null
        const candidateAlive = candidateWork !== null && !isTerminalWorkStatus(candidateWork.status)

        if (
          classifyResult?.decision === 'contradicts' &&
          classifyResult.confidence >= ASYNC_INTAKE_CONTRADICTS_CONFIDENCE &&
          candidateAlive &&
          candidateWork
        ) {
          // Non-destructive proposal ONLY: NEVER freeze/block candidateWork or park its Runs!
          const conflictSummary = classifyResult.summary
          const nextTriage: WorkIntakeTriageMetadataDto & { readonly conflictSummary: string } = {
            state: 'suggested_conflict',
            decision: 'contradicts',
            candidateWorkId: candidateWork.id,
            candidateTitle: candidateWork.title,
            confidence: classifyResult.confidence,
            summary: conflictSummary,
            conflictSummary,
            ...(classifyResult.proposedOptions
              ? { proposedOptions: classifyResult.proposedOptions }
              : {}),
            updatedAt: nowIso,
          }
          updatedWork = kernel.updateWork(
            workId,
            {
              mergeTraits: { intakeTriage: nextTriage },
              expectedRevision,
              actor: 'system:fast_triage',
            },
            'system:fast_triage',
          )
          eventKind = 'decision_queue_updated'
          eventPayload = {
            reason: 'suggested_conflict',
            candidateWorkId: candidateWork.id,
            confidence: classifyResult.confidence,
            conflictSummary,
          }
          return
        }

        if (
          classifyResult?.decision === 'duplicate' &&
          classifyResult.confidence >= ASYNC_INTAKE_DUPLICATE_CONFIDENCE &&
          candidateAlive &&
          candidateWork
        ) {
          const mergeNote = classifyResult.summary
          const nextTriage: WorkIntakeTriageMetadataDto & { readonly mergeNote: string } = {
            state: 'suggested_merge',
            decision: 'duplicate',
            candidateWorkId: candidateWork.id,
            candidateTitle: candidateWork.title,
            confidence: classifyResult.confidence,
            summary: mergeNote,
            mergeNote,
            updatedAt: nowIso,
          }
          updatedWork = kernel.updateWork(
            workId,
            {
              mergeTraits: { intakeTriage: nextTriage },
              expectedRevision,
              actor: 'system:fast_triage',
            },
            'system:fast_triage',
          )
          createdEdge = kernel.addEdge({
            fromId: workId,
            toId: candidateWork.id,
            kind: 'relates_to',
            reason: mergeNote,
            actor: 'system:fast_triage',
          })
          eventKind = 'work_triage_suggested'
          eventPayload = {
            reason: 'suggested_merge',
            candidateWorkId: candidateWork.id,
            confidence: classifyResult.confidence,
            mergeNote,
          }
          return
        }

        if (classifyResult?.decision === 'depends_on') {
          const depOutcome = applyIntakeDependsOnInTx({
            kernel,
            latest,
            expectedRevision,
            classifyResult,
            candidateWork,
            nowIso,
          })
          if (depOutcome.handled && depOutcome.updatedWork && depOutcome.eventKind) {
            updatedWork = depOutcome.updatedWork
            createdEdge = depOutcome.createdEdge
            eventKind = depOutcome.eventKind
            eventPayload = depOutcome.eventPayload
            return
          }
        }

        const shapingSuggestions = buildIntakeShapingSuggestions(classifyResult)
        const nextTriage: WorkIntakeTriageMetadataDto & Record<string, unknown> = {
          state: 'triaged',
          decision: 'distinct',
          ...(classifyResult?.summary ? { summary: classifyResult.summary } : {}),
          ...shapingSuggestions,
          updatedAt: nowIso,
        }
        updatedWork = kernel.updateWork(
          workId,
          {
            mergeTraits: { intakeTriage: nextTriage },
            expectedRevision,
            actor: 'system:fast_triage',
          },
          'system:fast_triage',
        )
        eventKind = 'work_upserted'
        eventPayload = {
          reason: classifyResult?.degraded ? 'triage_degraded' : 'triaged',
        }
      })
    } catch {
      // Silently discard on concurrent revision conflict or shutdown.
      return
    }

    if (!updatedWork || !eventKind || this.disposed) return
    const committedWork: Work = updatedWork
    this.eventBus.publish({
      kind: eventKind,
      workId: committedWork.id,
      projectKey: committedWork.projectKey,
      work: committedWork,
      ...(eventPayload ? { payload: eventPayload } : {}),
    })
    if (createdEdge) {
      this.eventBus.publish({
        kind: 'edge_updated',
        workId: committedWork.id,
        payload: {
          fromId: createdEdge.fromId,
          toId: createdEdge.toId,
          kind: createdEdge.kind,
          source: createdEdge.source,
          reason: createdEdge.reason,
        },
      })
    }
  }

  listSidecarThreads(query: SidecarThreadsQuery = {}): SidecarThreadsResponse {
    const { kernel } = this.ensureOpen()
    const threads = kernel
      .listSidecarThreads({
        limit: query.limit,
        includePromoted: query.includePromoted,
      })
      .map(toSidecarThreadDto)
    return {
      ok: true,
      threads,
      total: threads.length,
    }
  }

  getSidecarThread(threadId: string, limit?: number): SidecarThreadDetailResponse {
    const { kernel } = this.ensureOpen()
    const cleanId = optStr(threadId) as SidecarThreadId | undefined
    if (!cleanId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required threadId')
    }
    const found = kernel.getSidecarThread(cleanId)
    if (!found) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Sidecar thread '${cleanId}' not found`)
    }
    const messages =
      limit !== undefined && limit > 0
        ? found.messages.slice(-limit).map(toSidecarMessageDto)
        : found.messages.map(toSidecarMessageDto)
    return {
      ok: true,
      thread: toSidecarThreadDto(found.thread),
      messages,
      activeTurnId: this.sidecarHub.getActiveTurnId(found.thread.id),
    }
  }

  deleteSidecarThread(threadId: string): SidecarThreadDeleteResponse {
    const { kernel } = this.ensureOpen()
    const cleanId = optStr(threadId) as SidecarThreadId | undefined
    if (!cleanId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required threadId')
    }
    this.sidecarHub.cancelTurn(cleanId)
    const deleted = kernel.deleteSidecarThread(cleanId)
    return {
      ok: true,
      threadId: cleanId,
      deleted,
    }
  }

  askSidecar(req: SidecarAskRequest): SidecarAskResponse {
    const askDisabled =
      this.options.isFastAskDisabled?.() === true ||
      this.options.fastDecisionService?.isAskDisabled() === true
    if (askDisabled) {
      throw new WorkHttpError(
        409,
        'FAST_ASK_DISABLED',
        'Sidecar Ask is disabled (ask.tier is set to off)',
      )
    }
    const question = optStr(req.question)
    if (!question) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: question')
    }
    const parsedAttachments = parseMetisPromptImageAttachments(
      req.attachments,
      PROMPT_IMAGE_ATTACHMENT_LIMITS,
    )
    if (!parsedAttachments.ok) {
      throw new WorkKernelError('ERR_INVALID_INPUT', parsedAttachments.error)
    }
    const askAttachments = parsedAttachments.attachments

    const { kernel } = this.ensureOpen()
    const sanitizedViewport =
      req.includeViewport === false ? null : sanitizeViewportHint(req.viewportHint)

    let threadRecord: SidecarThread
    let priorHistory: FastAskHistoryMessage[] = []
    const existingThreadId = optStr(req.threadId) as SidecarThreadId | undefined
    if (existingThreadId) {
      const found = kernel.getSidecarThread(existingThreadId)
      if (!found) {
        throw new WorkKernelError(
          'ERR_NOT_FOUND',
          `Sidecar thread '${existingThreadId}' not found`,
        )
      }
      threadRecord = found.thread
      priorHistory = found.messages
        .filter((msg) => msg.contentMd.trim().length > 0)
        .slice(-12)
        .map((msg) => ({
          role: msg.role,
          contentMd: msg.contentMd,
        }))
    } else {
      const derivedTitle = optStr(req.title) ?? question.replace(/\s+/g, ' ').slice(0, 64)
      threadRecord = kernel.createSidecarThread({
        title: derivedTitle,
        viewport: sanitizedViewport ? (sanitizedViewport as Record<string, unknown>) : {},
      })
    }

    const userMessageRecord = kernel.appendSidecarMessage({
      threadId: threadRecord.id,
      role: 'user',
      contentMd: question,
      meta: {
        ...(sanitizedViewport ? { viewport: sanitizedViewport } : {}),
        ...(askAttachments.length > 0 ? { attachments: askAttachments } : {}),
      },
    })
    const turnId = `scturn_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const assistantMessageRecord = kernel.appendSidecarMessage({
      threadId: threadRecord.id,
      role: 'assistant',
      contentMd: '',
      meta: { turnId, status: 'streaming' },
    })

    const refreshed = kernel.getSidecarThread(threadRecord.id)
    const threadDto = toSidecarThreadDto(refreshed?.thread ?? threadRecord)
    const userMessageDto = toSidecarMessageDto(userMessageRecord)
    const turn = this.sidecarHub.startTurn(threadDto.id, turnId, assistantMessageRecord.id)

    const runner = this.options.sidecarAskRunner
    const fastDecision = this.options.fastDecisionService
    let accumulatedDelta = ''
    let persisted = false

    const persistCancelledMessage = (): void => {
      if (persisted || this.disposed || !this.kernel) return
      persisted = true
      const reason =
        typeof turn.controller.signal.reason === 'string'
          ? turn.controller.signal.reason
          : 'cancelled'
      try {
        kernel.updateSidecarMessageContent(assistantMessageRecord.id, {
          contentMd: accumulatedDelta,
          meta: { turnId, status: 'cancelled', reason },
        })
      } catch {
        // Ignore persistence errors if thread was deleted or ledger closed.
      }
    }

    turn.controller.signal.addEventListener('abort', persistCancelledMessage, { once: true })

    void (async () => {
      try {
        if (turn.controller.signal.aborted) {
          persistCancelledMessage()
          return
        }
        if (runner) {
          const out = await runner({
            thread: threadDto,
            question,
            ...(askAttachments.length > 0 ? { attachments: askAttachments } : {}),
            viewportHint: sanitizedViewport,
            turnId,
            assistantMessageId: assistantMessageRecord.id,
            signal: turn.controller.signal,
            pushDelta: (delta: string) => {
              if (!turn.controller.signal.aborted && !this.disposed) {
                accumulatedDelta += delta
                this.sidecarHub.pushDelta({
                  threadId: threadDto.id,
                  turnId,
                  messageId: assistantMessageRecord.id,
                  delta,
                })
              }
            },
          })
          if (turn.controller.signal.aborted) {
            persistCancelledMessage()
            return
          }
          if (this.disposed) return
          turn.controller.signal.removeEventListener('abort', persistCancelledMessage)
          const savedMsg = kernel.updateSidecarMessageContent(assistantMessageRecord.id, {
            contentMd: out.contentMd,
            meta: {
              turnId,
              status: 'completed',
              ...(out.modelLabel ? { modelLabel: out.modelLabel } : {}),
            },
          })
          this.sidecarHub.emitCompleted({
            threadId: threadDto.id,
            turnId,
            messageId: savedMsg.id,
            contentMd: savedMsg.contentMd,
            message: toSidecarMessageDto(savedMsg),
            ...(out.modelLabel ? { modelLabel: out.modelLabel } : {}),
          })
          return
        }

        if (fastDecision) {
          const out = await fastDecision.streamAsk(
            {
              question,
              viewportHint: sanitizedViewport,
              includeViewport: req.includeViewport,
              history: priorHistory,
              threadTitle: threadDto.title,
              ...(askAttachments.length > 0
                ? {
                    images: askAttachments.map((att) => ({
                      mediaType: att.mediaType,
                      dataBase64: att.data,
                      ...(att.name ? { name: att.name } : {}),
                    })),
                  }
                : {}),
            },
            (delta: string) => {
              if (!turn.controller.signal.aborted && !this.disposed) {
                accumulatedDelta += delta
                this.sidecarHub.pushDelta({
                  threadId: threadDto.id,
                  turnId,
                  messageId: assistantMessageRecord.id,
                  delta,
                })
              }
            },
            turn.controller.signal,
          )
          if (turn.controller.signal.aborted) {
            persistCancelledMessage()
            return
          }
          if (this.disposed) return
          turn.controller.signal.removeEventListener('abort', persistCancelledMessage)
          const finalContentMd = out.contentMd.length > 0 ? out.contentMd : accumulatedDelta
          const savedMsg = kernel.updateSidecarMessageContent(assistantMessageRecord.id, {
            contentMd: finalContentMd,
            meta: {
              turnId,
              status: 'completed',
              modelLabel: out.modelLabel,
              tier: out.tier,
              latencyMs: out.latencyMs,
            },
          })
          this.sidecarHub.emitCompleted({
            threadId: threadDto.id,
            turnId,
            messageId: savedMsg.id,
            contentMd: savedMsg.contentMd,
            message: toSidecarMessageDto(savedMsg),
            modelLabel: out.modelLabel,
          })
          return
        }

        // Default fallback when neither custom sidecarAskRunner nor FastDecisionService is wired
        const placeholderText =
          'Sidecar Ask fast-model backend is not yet connected on this host.'
        if (turn.controller.signal.aborted) {
          persistCancelledMessage()
          return
        }
        if (this.disposed) return
        turn.controller.signal.removeEventListener('abort', persistCancelledMessage)
        accumulatedDelta += placeholderText
        this.sidecarHub.pushDelta({
          threadId: threadDto.id,
          turnId,
          messageId: assistantMessageRecord.id,
          delta: placeholderText,
        })
        const savedMsg = kernel.updateSidecarMessageContent(assistantMessageRecord.id, {
          contentMd: placeholderText,
          meta: { turnId, status: 'completed', placeholder: true },
        })
        this.sidecarHub.emitCompleted({
          threadId: threadDto.id,
          turnId,
          messageId: savedMsg.id,
          contentMd: savedMsg.contentMd,
          message: toSidecarMessageDto(savedMsg),
        })
      } catch (err) {
        if (turn.controller.signal.aborted) {
          persistCancelledMessage()
          return
        }
        if (this.disposed) return
        turn.controller.signal.removeEventListener('abort', persistCancelledMessage)
        const message = err instanceof Error ? err.message : String(err)
        const errorCode = err instanceof FastDecisionError ? err.code : undefined
        try {
          kernel.updateSidecarMessageContent(assistantMessageRecord.id, {
            contentMd: accumulatedDelta,
            meta: {
              turnId,
              status: 'error',
              error: message,
              ...(errorCode ? { errorCode } : {}),
            },
          })
        } catch {
          // Ignore persistence errors during error reporting.
        }
        this.sidecarHub.emitError({
          threadId: threadDto.id,
          turnId,
          messageId: assistantMessageRecord.id,
          error: message,
          ...(errorCode ? { errorCode } : {}),
        })
      } finally {
        turn.controller.signal.removeEventListener('abort', persistCancelledMessage)
      }
    })()

    return {
      ok: true,
      thread: threadDto,
      userMessage: userMessageDto,
      turnId,
      assistantMessageId: assistantMessageRecord.id,
      accepted: true,
    }
  }

  cancelSidecar(req: SidecarCancelRequest): SidecarCancelResponse {
    const threadId = optStr(req.threadId)
    if (!threadId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: threadId')
    }
    const turnId = optStr(req.turnId)
    const cancelled = this.sidecarHub.cancelTurn(threadId, turnId)
    return {
      ok: true,
      threadId,
      ...(turnId ? { turnId } : {}),
      cancelled,
    }
  }

  async waitSidecarEvents(
    query: SidecarEventsQuery = {},
    signal?: AbortSignal,
  ): Promise<SidecarEventsResponse> {
    return this.sidecarHub.waitForEvents({
      threadId: query.threadId,
      turnId: query.turnId,
      afterSeq: query.afterSeq,
      waitMs: query.waitMs,
      signal,
    })
  }

  promoteSidecar(req: SidecarPromoteRequest): SidecarPromoteResponse {
    const { kernel } = this.ensureOpen()
    const threadId = optStr(req.threadId) as SidecarThreadId | undefined
    if (!threadId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: threadId')
    }
    const promoted = kernel.promoteSidecarToWork({
      threadId,
      title: optStr(req.title),
      summary: typeof req.summary === 'string' ? req.summary : undefined,
      projectKey: req.projectKey,
      livingSpec: typeof req.livingSpec === 'string' ? req.livingSpec : undefined,
      acceptance: req.acceptance,
      actor: optStr(req.actor) ?? 'human',
    })

    this.eventBus.publish({
      kind: 'work_upserted',
      workId: promoted.work.id,
      projectKey: promoted.work.projectKey,
      work: promoted.work,
      payload: { source: 'sidecar_promote', threadId },
    })

    return {
      ok: true,
      thread: toSidecarThreadDto(promoted.thread),
      work: promoted.work,
      artifact: promoted.artifact,
      card: localizeCardChecklists(kernel.buildWorkCard(promoted.work.id)),
    }
  }
}

const CAUSAL_BRIDGE_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set([
  'blocks',
  'supersedes',
  'contradicts',
])

const DESTRUCTIVE_PERMISSION_RE =
  /\b(rm|rmdir|del|drop|truncate|reset\s+--hard|push\s+--force|git\s+clean|kill|shutdown|reboot|format|chmod\s+777)\b/i
const READ_PERMISSION_TOOL_RE = /^(read|list|search|grep|glob|find|inspect|view|get|stat)/i

function inferPermissionRiskLevel(
  perm: HostPendingPermissionSummary,
): 'destructive' | 'write' | 'read' {
  const combined = `${perm.toolName} ${perm.command ?? ''} ${perm.reason ?? ''}`
  if (DESTRUCTIVE_PERMISSION_RE.test(combined)) return 'destructive'
  if (READ_PERMISSION_TOOL_RE.test(perm.toolName) && !perm.command) return 'read'
  return 'write'
}

function deriveWorkspaceLabelFromCwd(cwd: string | undefined): string | null {
  if (!cwd) return null
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return null
  const name = basename(trimmed)
  return name.length > 0 ? name : trimmed
}

function deriveWorkspaceLabelForWork(
  work: Work,
  mount: WorkMountDto | null,
  _session?: HostSessionSummary,
): string | null {
  if (work.projectKey && work.projectKey.trim().length > 0) {
    return work.projectKey.trim()
  }
  if (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0) {
    return deriveWorkspaceLabelFromCwd(mount.rootPath)
  }
  if (Array.isArray(work.traits.workspaces)) {
    const first = work.traits.workspaces.find(
      (item): item is string => typeof item === 'string' && item.trim().length > 0,
    )
    if (first) return first.trim()
  }
  return null
}

function deriveWorkspacesListForWork(
  work: Work,
  mount: WorkMountDto | null,
  _session?: HostSessionSummary,
): readonly string[] {
  const set = new Set<string>()
  if (work.projectKey && work.projectKey.trim().length > 0) {
    set.add(work.projectKey.trim())
  }
  if (mount && mount.driver !== 'null' && mount.rootPath.trim().length > 0) {
    const label = deriveWorkspaceLabelFromCwd(mount.rootPath)
    if (label) set.add(label)
  }
  if (Array.isArray(work.traits.workspaces)) {
    for (const item of work.traits.workspaces) {
      if (typeof item === 'string' && item.trim().length > 0) {
        set.add(item.trim())
      }
    }
  }
  return [...set]
}

function workMatchesWorkspaceFilter(
  work: Work,
  mountsById: ReadonlyMap<string, WorkMountDto>,
  filterKey: string,
): boolean {
  const target = filterKey.trim().toLowerCase()
  if (work.projectKey && work.projectKey.trim().toLowerCase() === target) return true
  const mount = work.workspaceMountId ? (mountsById.get(work.workspaceMountId) ?? null) : null
  const mountLabel = mount && mount.driver !== 'null' ? deriveWorkspaceLabelFromCwd(mount.rootPath) : null
  if (mountLabel && mountLabel.toLowerCase() === target) return true
  if (Array.isArray(work.traits.workspaces)) {
    for (const item of work.traits.workspaces) {
      if (typeof item === 'string' && item.trim().toLowerCase() === target) return true
    }
  }
  return false
}

function getDownstreamBlockedTitles(
  kernel: WorkKernel,
  worksById: ReadonlyMap<WorkId, Work>,
  workId: WorkId,
): string[] {
  const edges = kernel.listEdges(workId, { direction: 'out', kind: 'blocks' })
  const titles: string[] = []
  for (const edge of edges) {
    const downstream = worksById.get(edge.toId)
    if (downstream && !isTerminalWorkStatus(downstream.status)) {
      titles.push(downstream.title)
    }
  }
  return titles
}

function localizeWorkStatusZh(status: string): string {
  switch (status) {
    case 'shaping':
      return '构思中'
    case 'plan_review':
      return '方案评审'
    case 'ready':
      return '待开始'
    case 'active':
      return '进行中'
    case 'blocked':
      return '已阻塞'
    case 'review':
      return '待验收'
    case 'done':
      return '已完成'
    case 'superseded':
      return '已替换为新方案'
    case 'composted':
      return '已归档清理'
    default:
      return status
  }
}

function localizeCardActionLabel(actionId: string, fallback: string): string {
  switch (actionId) {
    case 'approve':
      return '确认通过'
    case 'redirect':
      return '退回调整'
    case 'defer':
      return '暂缓处理'
    case 'takeover':
      return '接管处理'
    case 'reopen':
      return '重新打开'
    case 'transition':
      return '状态变更'
    case 'supersede':
      return '替换为新方案'
    case 'compost':
      return '归档清理'
    case 'resolve_conflict':
      return '解决分歧'
    case 'ask_followup':
      return '追问细节'
    default:
      return fallback
  }
}

function formatBridgeFeedEvent(
  ev: WorkEvent,
  worksById: ReadonlyMap<WorkId, Work>,
  mountsById: ReadonlyMap<string, WorkMountDto>,
): WorkBridgeFeedItemDto | null {
  const work = ev.workId ? worksById.get(ev.workId) : undefined
  const title = work?.title ?? (typeof ev.payload.title === 'string' ? ev.payload.title : undefined)
  const mount =
    work?.workspaceMountId ? (mountsById.get(work.workspaceMountId) ?? null) : null
  const workspaceLabel = work ? deriveWorkspaceLabelForWork(work, mount) : null
  const sessionId = typeof ev.payload.sessionId === 'string' ? ev.payload.sessionId : undefined

  const base = {
    id: ev.id,
    ts: ev.ts,
    ...(work ? { workId: work.id, workTitle: work.title } : ev.workId ? { workId: ev.workId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceLabel ? { workspaceLabel } : {}),
  }

  switch (ev.type) {
    case 'work.created':
      return { ...base, kind: 'work', summary: title ? `新建事项「${title}」` : '新建了一项工作事项' }
    case 'work.status_changed': {
      const toStatus = typeof ev.payload.to === 'string' ? localizeWorkStatusZh(ev.payload.to) : ''
      return {
        ...base,
        kind: 'work',
        summary: title ? `事项「${title}」已变更为${toStatus}` : `事项状态已变更为${toStatus}`,
      }
    }
    case 'work.updated':
      return {
        ...base,
        kind: 'work',
        summary: title ? `更新了事项「${title}」的内容说明` : '更新了事项说明',
      }
    case 'work.unblocked':
      return {
        ...base,
        kind: 'work',
        summary: title ? `上游已完成，事项「${title}」已解除阻塞` : '下游阻塞事项已自动解除',
      }
    case 'work.superseded':
      return {
        ...base,
        kind: 'work',
        summary: title ? `事项「${title}」已由新方案替代` : '旧方案已替换为新方案',
      }
    case 'work.composted':
      return {
        ...base,
        kind: 'work',
        summary: title ? `事项「${title}」已归档清理` : '已归档清理过期事项',
      }
    case 'artifact.recorded': {
      const artTitle = typeof ev.payload.title === 'string' ? ev.payload.title : ''
      return {
        ...base,
        kind: 'work',
        summary: title
          ? artTitle
            ? `事项「${title}」记录了成果「${artTitle}」`
            : `事项「${title}」记录了新成果`
          : '记录了新的阶段成果',
      }
    }
    case 'edge.added':
      return {
        ...base,
        kind: 'work',
        summary: title ? `已为事项「${title}」建立依赖关系` : '已建立事项间的关联依赖',
      }
    case 'edge.removed':
      return {
        ...base,
        kind: 'work',
        summary: title ? `已移除事项「${title}」的关联依赖` : '已移除事项间的关联依赖',
      }
    case 'workspace.mounted':
      return {
        ...base,
        kind: 'system',
        summary: title ? `事项「${title}」已关联工作目录` : '已为事项关联工作目录',
      }
    case 'workspace.unmounted':
      return {
        ...base,
        kind: 'system',
        summary: title ? `事项「${title}」已取消关联工作目录` : '已取消事项目录关联',
      }
    case 'session.bound':
      return {
        ...base,
        kind: 'session',
        summary: title ? `已将对话关联到事项「${title}」` : '已将对话关联到工作事项',
      }
    case 'session.unbound':
      return {
        ...base,
        kind: 'session',
        summary: title ? `已取消对话与事项「${title}」的关联` : '已取消对话的事项关联',
      }
    case 'coordinator.updated':
      return {
        ...base,
        kind: 'session',
        summary: '已启动规划助手会话窗口',
      }
    case 'coordinator.rotated':
      return {
        ...base,
        kind: 'session',
        summary: '已刷新规划助手为全新干净窗口',
      }
    case 'signal.human_action':
      return {
        ...base,
        kind: 'work',
        summary: title ? `已确认处理事项「${title}」` : '已完成人工确认操作',
      }
    case 'cadence.reawakened':
      return {
        ...base,
        kind: 'system',
        summary: title ? `事项「${title}」已到例行或复习时间，重新提醒` : '有到期事项已重新提醒',
      }
    case 'life.checkin':
      return {
        ...base,
        kind: 'work',
        summary: title ? `已完成事项「${title}」本次打卡` : '已完成习惯打卡记录',
      }
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// HTTP Helpers & Error Mapping
// ---------------------------------------------------------------------------

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declaredLen = request.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new WorkHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new WorkHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
    return new TextDecoder().decode(buf)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new WorkHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonObject(
  request: Request,
  options?: { readonly allowEmpty?: boolean; readonly maxBytes?: number },
): Promise<Record<string, unknown>> {
  const rawText = await readBoundedText(
    request,
    options?.maxBytes ?? MAX_WORK_HTTP_BODY_BYTES,
  )
  if (options?.allowEmpty && rawText.trim().length === 0) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Invalid JSON body')
  }
  if (!isRecord(parsed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'JSON body must be an object')
  }
  return parsed
}

function mapKernelErrorStatus(code: WorkKernelError['code']): number {
  switch (code) {
    case 'ERR_INVALID_INPUT':
    case 'ERR_WORKSPACE_INVALID':
    case 'ERR_FORK_MAX_DEPTH':
    case 'ERR_FORK_MAX_CHILDREN':
    case 'ERR_FORK_RUN_QUOTA':
    case 'ERR_FORK_NOT_ATOMIC_WORK':
    case 'ERR_FORK_NON_FRONTIER':
    case 'ERR_CYCLE_DETECTED':
    case 'ERR_MCP_INVALID_REQUEST':
      return 400
    case 'ERR_FORBIDDEN_IN_ASK_MODE':
    case 'ERR_GUARD_OVERRIDE_FORBIDDEN':
    case 'ERR_WORKSPACE_PATH_ESCAPE':
      return 403
    case 'ERR_NOT_FOUND':
      return 404
    case 'ERR_CONFLICT':
    case 'ERR_REVIEW_BACKPRESSURE':
    case 'ERR_SLOT_EXHAUSTED':
      return 409
    case 'ERR_WORKSPACE_OP_UNSUPPORTED':
      return 400
    case 'ERR_CHANNEL_FAILED':
      return 502
    case 'ERR_EXECUTOR_NOT_FOUND':
    case 'ERR_EXECUTOR_FAILED':
      return 503
    case 'ERR_SCHEMA_TOO_NEW':
      return 500
  }
}

function mapWorkErrorToResponse(error: unknown): Response {
  if (error instanceof WorkHttpError) {
    const payload: WorkErrorResponse = {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.extra ?? {}),
    }
    return jsonResponse(payload, error.status)
  }

  if (error instanceof WorkKernelError) {
    const status = mapKernelErrorStatus(error.code)
    const payload: WorkErrorResponse = {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.details ? { details: error.details } : {}),
    }
    return jsonResponse(payload, status)
  }

  const message = error instanceof Error ? error.message : String(error)
  return jsonResponse(
    {
      ok: false,
      code: 'INTERNAL_ERROR',
      error: message,
    } satisfies WorkErrorResponse,
    500,
  )
}

function parseStatusListParams(searchParams: URLSearchParams): WorkStatus[] | undefined {
  const rawValues = searchParams.getAll('status')
  if (rawValues.length === 0) return undefined
  const statuses: WorkStatus[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length === 0) continue
      const parsed = parseWorkStatus(trimmed)
      if (!parsed) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Invalid status '${trimmed}'. Allowed: ${WORK_STATUSES.join(', ')}`,
        )
      }
      if (!statuses.includes(parsed)) statuses.push(parsed)
    }
  }
  return statuses.length > 0 ? statuses : undefined
}

function parseArtifactKindListParams(searchParams: URLSearchParams): WorkArtifactKind[] | undefined {
  const rawValues = searchParams.getAll('kinds')
  if (rawValues.length === 0) return undefined
  const kinds: WorkArtifactKind[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length === 0) continue
      const parsed = parseWorkArtifactKind(trimmed)
      if (!parsed) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Invalid artifact kind '${trimmed}'. Allowed: ${WORK_ARTIFACT_KINDS.join(', ')}`,
        )
      }
      if (!kinds.includes(parsed)) kinds.push(parsed)
    }
  }
  return kinds.length > 0 ? kinds : undefined
}

function parseQueryNonNegInt(raw: string | null, label: string): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be a non-negative integer`)
  }
  return num
}

function parseQueryPositiveInt(raw: string | null, label: string): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `${label} must be a positive integer`)
  }
  return num
}

function parseQueryBool(raw: string | null): boolean | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === '1' || lower === 'true') return true
  if (lower === '0' || lower === 'false') return false
  return undefined
}

// ---------------------------------------------------------------------------
// Fetch Router Factory
// ---------------------------------------------------------------------------

/**
 * Creates a Fetch API handler serving all 31 exact-path `/api/metis/work/*` routes.
 *
 * Critical 404 invariant: Missing Work / Artifact / Run / Edge resources ALWAYS return
 * HTTP `404` with `{ ok: false, code: "ERR_NOT_FOUND", error: "..." }` so Desktop's
 * `isRuntimeRouteNotFound()` never mistakes a missing Work ID for an unsupported host.
 */
export function createWorkFetchHandler(
  service: MetisWorkService,
  options?: {
    readonly lifecycleCoordinator?: HostLifecycleCoordinator
  },
): (request: Request) => Promise<Response> {
  const allowedMethodsByPath = new Map<string, ReadonlySet<string>>(
    METIS_WORK_ROUTE_DEFS.map((def) => [def.path, new Set(def.methods)]),
  )

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    const allowedMethods = allowedMethodsByPath.get(pathname)
    if (!allowedMethods) {
      return jsonResponse(
        { ok: false, code: 'NOT_FOUND', error: `Unknown Work route: ${pathname}` },
        404,
      )
    }
    if (!allowedMethods.has(method)) {
      return jsonResponse(
        {
          ok: false,
          code: 'METHOD_NOT_ALLOWED',
          error: `Method ${method} is not allowed on ${pathname}`,
        },
        405,
      )
    }

    try {
      // 1. GET /api/metis/work/digest
      if (pathname === METIS_WORK_ROUTES.digest && method === 'GET') {
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 100, 10)
        return jsonResponse(service.getDigest({ projectKey, limit }))
      }

      // 2. GET /api/metis/work/items
      if (pathname === METIS_WORK_ROUTES.items && method === 'GET') {
        const statuses = parseStatusListParams(url.searchParams)
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const rawCadence = optStr(url.searchParams.get('cadence'))
        const cadence = rawCadence ? parseWorkCadence(rawCadence) : undefined
        if (rawCadence && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${rawCadence}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const lens = optStr(url.searchParams.get('lens'))
        const stale = parseBoolFlag(url.searchParams.get('stale'))
        const q = optStr(url.searchParams.get('q'))
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 500, 100)
        const includeCards = parseBoolFlag(url.searchParams.get('includeCards'))
        return jsonResponse(
          service.listItems({
            statuses,
            projectKey,
            cadence,
            lens,
            stale,
            q,
            limit,
            includeCards,
          }),
        )
      }

      // 3. POST /api/metis/work/items
      if (pathname === METIS_WORK_ROUTES.items && method === 'POST') {
        const body = await readJsonObject(request)
        const title = optStr(body.title)
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
        }
        const status = body.status !== undefined ? parseWorkStatus(body.status) : undefined
        if (body.status !== undefined && !status) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid status '${String(body.status)}'. Allowed: ${WORK_STATUSES.join(', ')}`,
          )
        }
        const cadence = body.cadence !== undefined ? parseWorkCadence(body.cadence) : undefined
        if (body.cadence !== undefined && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${String(body.cadence)}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const autonomy =
          body.autonomy !== undefined ? parseWorkAutonomyLevel(body.autonomy) : undefined
        if (body.autonomy !== undefined && !autonomy) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid autonomy '${String(body.autonomy)}'. Allowed: ${WORK_AUTONOMY_LEVELS.join(', ')}`,
          )
        }
        const priorityScore =
          body.priorityScore !== undefined
            ? typeof body.priorityScore === 'number' && Number.isFinite(body.priorityScore)
              ? body.priorityScore
              : (() => {
                  throw new WorkKernelError('ERR_INVALID_INPUT', 'priorityScore must be a finite number')
                })()
            : undefined
        const estimatedRuns =
          body.estimatedRuns !== undefined
            ? typeof body.estimatedRuns === 'number' &&
              Number.isSafeInteger(body.estimatedRuns) &&
              body.estimatedRuns >= 1
              ? body.estimatedRuns
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'estimatedRuns must be a positive integer',
                  )
                })()
            : undefined

        const intakeMode =
          body.intakeMode !== undefined ? parseWorkIntakeMode(body.intakeMode) : undefined
        if (body.intakeMode !== undefined && !intakeMode) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid intakeMode '${String(body.intakeMode)}'. Allowed: standard, fast_capture`,
          )
        }

        const sizingTier =
          body.sizingTier === null
            ? null
            : body.sizingTier !== undefined
              ? (parseWorkSizingTier(body.sizingTier) ??
                (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    `Invalid sizingTier '${String(body.sizingTier)}'. Allowed: ${WORK_SIZING_TIERS.join(', ')}`,
                  )
                })())
              : undefined
        const edgeSource =
          body.edgeSource !== undefined
            ? (parseWorkEdgeSource(body.edgeSource) ??
              (() => {
                throw new WorkKernelError(
                  'ERR_INVALID_INPUT',
                  `Invalid edgeSource '${String(body.edgeSource)}'. Allowed: ${WORK_EDGE_SOURCES.join(', ')}`,
                )
              })())
            : undefined
        const blockedByIds = parseStringArrayField(body.blockedByIds, 'blockedByIds') as
          | readonly WorkId[]
          | undefined

        const reqPayload: WorkCreateRequest = {
          title,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          livingSpec: typeof body.livingSpec === 'string' ? body.livingSpec : undefined,
          status,
          cadence,
          cadenceState: isRecord(body.cadenceState) ? body.cadenceState : undefined,
          autonomy,
          prototypeMode: typeof body.prototypeMode === 'boolean' ? body.prototypeMode : undefined,
          workspaceMountId:
            body.workspaceMountId === null
              ? null
              : (optStr(body.workspaceMountId) as WorkCreateRequest['workspaceMountId']),
          projectKey:
            body.projectKey === null ? null : optStr(body.projectKey),
          acceptance: parseStringArrayField(body.acceptance, 'acceptance'),
          anchors: parseAnchorsField(body.anchors),
          traits: isRecord(body.traits) ? body.traits : undefined,
          expectedOutputs: parseExpectedOutputsField(body.expectedOutputs),
          sizingTier,
          priorityScore,
          ttlAt: body.ttlAt === null ? null : optStr(body.ttlAt),
          parentId: optStr(body.parentId) as WorkId | undefined,
          blockedByIds,
          skipShaping: typeof body.skipShaping === 'boolean' ? body.skipShaping : undefined,
          edgeSource,
          runId: optStr(body.runId) as WorkRunId | undefined,
          crossesBoundary:
            typeof body.crossesBoundary === 'boolean' ? body.crossesBoundary : undefined,
          estimatedRuns,
          actor: optStr(body.actor),
          override: parseGuardOverrideField(body.override),
          skipDedup: body.skipDedup === true,
          ...(intakeMode ? { intakeMode } : {}),
          ...(optStr(body.clientRequestId) ? { clientRequestId: optStr(body.clientRequestId) } : {}),
        }

        const result = await service.createItem(reqPayload)
        return jsonResponse(result.body, result.status)
      }

      // 4. GET /api/metis/work/item
      if (pathname === METIS_WORK_ROUTES.item && method === 'GET') {
        const workId = optStr(url.searchParams.get('id') ?? url.searchParams.get('workId')) as
          | WorkId
          | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: id')
        }
        const rawIncludePreview = url.searchParams.get('includeContextPreview')
        const includeContextPreview =
          rawIncludePreview === '1' || rawIncludePreview === 'true'
        const previewRoleId = optStr(url.searchParams.get('previewRoleId'))
        return jsonResponse(
          await service.getItemLive(workId, {
            ...(includeContextPreview ? { includeContextPreview: true } : {}),
            ...(previewRoleId ? { previewRoleId } : {}),
          }),
        )
      }

      // 5. POST /api/metis/work/item/update
      if (pathname === METIS_WORK_ROUTES.itemUpdate && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const status = body.status !== undefined ? parseWorkStatus(body.status) : undefined
        if (body.status !== undefined && !status) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid status '${String(body.status)}'. Allowed: ${WORK_STATUSES.join(', ')}`,
          )
        }
        const cadence = body.cadence !== undefined ? parseWorkCadence(body.cadence) : undefined
        if (body.cadence !== undefined && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${String(body.cadence)}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const autonomy =
          body.autonomy !== undefined ? parseWorkAutonomyLevel(body.autonomy) : undefined
        if (body.autonomy !== undefined && !autonomy) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid autonomy '${String(body.autonomy)}'. Allowed: ${WORK_AUTONOMY_LEVELS.join(', ')}`,
          )
        }
        const expectedRevision =
          body.expectedRevision !== undefined
            ? typeof body.expectedRevision === 'number' &&
              Number.isSafeInteger(body.expectedRevision) &&
              body.expectedRevision >= 1
              ? body.expectedRevision
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'expectedRevision must be a positive integer',
                  )
                })()
            : undefined
        const priorityScore =
          body.priorityScore !== undefined
            ? typeof body.priorityScore === 'number' && Number.isFinite(body.priorityScore)
              ? body.priorityScore
              : (() => {
                  throw new WorkKernelError('ERR_INVALID_INPUT', 'priorityScore must be a finite number')
                })()
            : undefined

        if (body.lockSpec !== undefined && typeof body.lockSpec !== 'boolean') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'lockSpec must be a boolean')
        }
        const workspaces = parseStringArrayField(body.workspaces, 'workspaces')
        const sizingTier =
          body.sizingTier === null
            ? null
            : body.sizingTier !== undefined
              ? (parseWorkSizingTier(body.sizingTier) ??
                (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    `Invalid sizingTier '${String(body.sizingTier)}'. Allowed: ${WORK_SIZING_TIERS.join(', ')}`,
                  )
                })())
              : undefined

        const updateReq: WorkUpdateRequest = {
          workId,
          title: typeof body.title === 'string' ? body.title : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          livingSpec: typeof body.livingSpec === 'string' ? body.livingSpec : undefined,
          status,
          cadence,
          cadenceState: isRecord(body.cadenceState) ? body.cadenceState : undefined,
          autonomy,
          prototypeMode: typeof body.prototypeMode === 'boolean' ? body.prototypeMode : undefined,
          projectKey: body.projectKey === null ? null : optStr(body.projectKey),
          acceptance: parseStringArrayField(body.acceptance, 'acceptance'),
          anchors: parseAnchorsField(body.anchors),
          traits: isRecord(body.traits) ? body.traits : undefined,
          expectedOutputs: parseExpectedOutputsField(body.expectedOutputs),
          sizingTier,
          priorityScore,
          ttlAt: body.ttlAt === null ? null : optStr(body.ttlAt),
          expectedRevision,
          lockSpec: typeof body.lockSpec === 'boolean' ? body.lockSpec : undefined,
          workspaces,
          actor: optStr(body.actor),
          override: parseGuardOverrideField(body.override),
          frictionAck: parseFrictionAckField(body.frictionAck),
          checkedItems: parseStringArrayField(body.checkedItems, 'checkedItems'),
        }

        return jsonResponse(await service.updateItem(updateReq))
      }

      // 6. POST /api/metis/work/action
      if (pathname === METIS_WORK_ROUTES.action && method === 'POST') {
        const body = await readJsonObject(request)
        const action = parseWorkActionType(body.action)
        if (!action) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid action '${String(body.action)}'. Allowed: ${WORK_ACTION_TYPES.join(', ')}`,
          )
        }
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        const sessionIdField = optStr(body.sessionId)
        const sessionArtifactIdField = optStr(body.sessionArtifactId)
        const isStandalonePromote =
          action === 'promote_artifact' && !workId && Boolean(sessionIdField && sessionArtifactIdField)
        if (!workId && !isStandalonePromote) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        if (action === 'approve' || action === 'land_integration' || action === 'redirect') {
          const drainDenied = options?.lifecycleCoordinator?.assertNotDrainingForIntake()
          if (drainDenied) return drainDenied
        }
        const toStatus =
          body.toStatus !== undefined ? parseWorkStatus(body.toStatus) : undefined
        if (body.toStatus !== undefined && !toStatus) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid toStatus '${String(body.toStatus)}'. Allowed: ${WORK_STATUSES.join(', ')}`,
          )
        }
        const rating =
          body.rating !== undefined ? parseWorkDecayingReviewRating(body.rating) : undefined
        if (body.rating !== undefined && !rating) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid rating '${String(body.rating)}'. Allowed: ${WORK_DECAYING_REVIEW_RATINGS.join(', ')}`,
          )
        }
        const resolution =
          body.resolution !== undefined ? parseWorkConflictResolution(body.resolution) : undefined
        if (body.resolution !== undefined && !resolution) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid resolution '${String(body.resolution)}'. Allowed: ${WORK_CONFLICT_RESOLUTIONS.join(', ')}`,
          )
        }
        const supersedeMode =
          body.supersedeMode === 'replace_target' || body.supersedeMode === 'replace_self'
            ? body.supersedeMode
            : undefined
        if (body.supersedeMode !== undefined && !supersedeMode) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Invalid supersedeMode (must be 'replace_self' or 'replace_target')",
          )
        }
        const edgeKind =
          body.edgeKind === 'discovered_from' || body.edgeKind === 'supersedes'
            ? body.edgeKind
            : undefined
        if (body.edgeKind !== undefined && !edgeKind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            "Invalid edgeKind for inherit (must be 'discovered_from' or 'supersedes')",
          )
        }

        let artifact: WorkActionRequest['artifact']
        if (body.artifact !== undefined) {
          if (!isRecord(body.artifact)) {
            throw new WorkKernelError('ERR_INVALID_INPUT', 'artifact must be an object')
          }
          const kind = parseWorkArtifactKind(body.artifact.kind)
          if (!kind) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid artifact.kind '${String(body.artifact.kind)}'. Allowed: ${WORK_ARTIFACT_KINDS.join(', ')}`,
            )
          }
          const artTitle = optStr(body.artifact.title)
          if (!artTitle) {
            throw new WorkKernelError('ERR_INVALID_INPUT', 'artifact.title must not be empty')
          }
          const freshnessRaw = optStr(body.artifact.freshness)
          if (
            freshnessRaw &&
            !(WORK_ARTIFACT_FRESHNESS_VALUES as readonly string[]).includes(freshnessRaw)
          ) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Invalid artifact.freshness '${freshnessRaw}'`,
            )
          }
          artifact = {
            kind,
            title: artTitle,
            content: typeof body.artifact.content === 'string' ? body.artifact.content : undefined,
            l1Summary:
              typeof body.artifact.l1Summary === 'string' ? body.artifact.l1Summary : undefined,
            l2Detail: isRecord(body.artifact.l2Detail) ? body.artifact.l2Detail : undefined,
            depAnchors: parseAnchorsField(body.artifact.depAnchors),
            freshness: freshnessRaw as WorkArtifactDto['freshness'] | undefined,
            runId:
              body.artifact.runId === null
                ? null
                : (optStr(body.artifact.runId) as WorkRunId | undefined),
            stage:
              body.artifact.stage === null
                ? null
                : body.artifact.stage !== undefined
                  ? parseWorkStatus(body.artifact.stage)
                  : undefined,
            originRoleId:
              body.artifact.originRoleId === null ? null : optStr(body.artifact.originRoleId),
            mimeType: body.artifact.mimeType === null ? null : optStr(body.artifact.mimeType),
            encoding:
              body.artifact.encoding === 'utf8' ||
              body.artifact.encoding === 'base64' ||
              body.artifact.encoding === 'binary'
                ? body.artifact.encoding
                : undefined,
            sourceRef: body.artifact.sourceRef === null ? null : optStr(body.artifact.sourceRef),
          }
        }

        const expectedRevision =
          body.expectedRevision !== undefined
            ? typeof body.expectedRevision === 'number' &&
              Number.isSafeInteger(body.expectedRevision) &&
              body.expectedRevision >= 1
              ? body.expectedRevision
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'expectedRevision must be a positive integer',
                  )
                })()
            : undefined

        const priorityScore =
          body.priorityScore !== undefined
            ? typeof body.priorityScore === 'number' && Number.isFinite(body.priorityScore)
              ? body.priorityScore
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'priorityScore must be a finite number',
                  )
                })()
            : undefined

        let proposal: WorkDecompositionProposalDto | undefined
        if (body.proposal !== undefined) {
          if (!isRecord(body.proposal)) {
            throw new WorkKernelError('ERR_INVALID_INPUT', 'proposal must be an object')
          }
          proposal = workId ? normalizeDecompositionProposalPayload(workId, body.proposal).dto : undefined
        }

        const actionReq: WorkActionRequest = {
          ...(workId ? { workId } : {}),
          action,
          reason: optStr(body.reason),
          note: typeof body.note === 'string' ? body.note : undefined,
          actor: optStr(body.actor),
          expectedRevision,
          override: parseGuardOverrideField(body.override),
          frictionAck: parseFrictionAckField(body.frictionAck),
          checkedItems: parseStringArrayField(body.checkedItems, 'checkedItems'),
          skipFrictionWithinUndoGrace: body.skipFrictionWithinUndoGrace === true,
          toStatus,
          targetWorkId: optStr(body.targetWorkId) as WorkId | undefined,
          sourceWorkId: optStr(body.sourceWorkId) as WorkId | undefined,
          newWorkId: optStr(body.newWorkId) as WorkId | undefined,
          supersedeMode,
          cascade: typeof body.cascade === 'boolean' ? body.cascade : undefined,
          edgeKind,
          includeDescendants:
            typeof body.includeDescendants === 'boolean' ? body.includeDescendants : undefined,
          rating,
          resolution,
          artifact,
          ttlAt: body.ttlAt === null ? null : optStr(body.ttlAt),
          priorityScore,
          blockerWorkId: optStr(body.blockerWorkId) as WorkId | undefined,
          proposal,
          criterion: optStr(body.criterion),
          dispatchFollowup:
            typeof body.dispatchFollowup === 'boolean' ? body.dispatchFollowup : undefined,
          commitInPlace: typeof body.commitInPlace === 'boolean' ? body.commitInPlace : undefined,
          commitPaths: parseCommitPathsField(body.commitPaths),
          commitMessage: parseCommitMessageField(body.commitMessage),
          keepBranchOnly:
            typeof body.keepBranchOnly === 'boolean' ? body.keepBranchOnly : undefined,
          artifactId: optStr(body.artifactId) as WorkArtifactId | undefined,
          sessionId: sessionIdField,
          sessionArtifactId: sessionArtifactIdField,
          targetPath: optStr(body.targetPath),
          overwrite: typeof body.overwrite === 'boolean' ? body.overwrite : undefined,
          isolation:
            body.isolation !== undefined
              ? (parseWorkDispatchIsolationMode(body.isolation) ??
                (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    `Invalid action isolation '${String(body.isolation)}'. Allowed: ${WORK_DISPATCH_ISOLATION_MODES.join(', ')}`,
                  )
                })())
              : undefined,
          cwd: optStr(body.cwd),
        }

        const isOwnerAuthenticated = request.headers.get('x-metis-internal-capability') === null
        const result = await service.performAction(actionReq, { isOwnerAuthenticated })
        return jsonResponse(result)
      }

      // 7. GET /api/metis/work/graph
      if (pathname === METIS_WORK_ROUTES.graph && method === 'GET') {
        const workId = optStr(url.searchParams.get('workId') ?? url.searchParams.get('id')) as
          | WorkId
          | undefined
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const includeTerminal = parseBoolFlag(url.searchParams.get('includeTerminal')) === true
        const rawDir = optStr(url.searchParams.get('direction'))?.toUpperCase()
        if (rawDir && rawDir !== 'LR' && rawDir !== 'TD') {
          throw new WorkKernelError('ERR_INVALID_INPUT', "direction must be 'LR' or 'TD'")
        }
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 500, 200)
        return jsonResponse(
          service.getGraph({
            workId,
            projectKey,
            includeTerminal,
            direction: rawDir === 'TD' ? 'TD' : 'LR',
            limit,
          }),
        )
      }

      // 8. POST /api/metis/work/edges
      if (pathname === METIS_WORK_ROUTES.edges && method === 'POST') {
        const body = await readJsonObject(request)
        const op = body.op === 'add' || body.op === 'remove' ? body.op : undefined
        if (!op) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "op must be 'add' or 'remove'")
        }
        const fromId = optStr(body.fromId) as WorkId | undefined
        const toId = optStr(body.toId) as WorkId | undefined
        if (!fromId || !toId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required fields: fromId and toId')
        }
        const kind = parseWorkEdgeKind(body.kind)
        if (!kind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid edge kind '${String(body.kind)}'. Allowed: ${WORK_EDGE_KINDS.join(', ')}`,
          )
        }
        const source =
          body.source !== undefined
            ? (parseWorkEdgeSource(body.source) ??
              (() => {
                throw new WorkKernelError(
                  'ERR_INVALID_INPUT',
                  `Invalid edge source '${String(body.source)}'. Allowed: ${WORK_EDGE_SOURCES.join(', ')}`,
                )
              })())
            : undefined
        const edgeReq: WorkEdgeMutateRequest = {
          op,
          fromId,
          toId,
          kind,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          source,
          runId: optStr(body.runId) as WorkRunId | undefined,
          actor: optStr(body.actor),
          override: parseGuardOverrideField(body.override),
        }
        return jsonResponse(service.mutateEdge(edgeReq))
      }

      // 9. GET /api/metis/work/artifact
      if (pathname === METIS_WORK_ROUTES.artifact && method === 'GET') {
        const id = optStr(url.searchParams.get('id') ?? url.searchParams.get('artifactId')) as
          | WorkArtifactId
          | undefined
        if (!id) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: id')
        }
        const rawLayer = optStr(url.searchParams.get('layer'))
        const layer = rawLayer ? parseWorkArtifactLayer(rawLayer) : undefined
        if (rawLayer && !layer) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid layer '${rawLayer}'. Allowed: ${WORK_ARTIFACT_LAYERS.join(', ')}`,
          )
        }
        const maxBytes = parseOptionalPositiveIntParam(
          url.searchParams.get('maxBytes'),
          'maxBytes',
          MIN_ARTIFACT_READ_BYTES,
          MAX_BINARY_ARTIFACT_READ_BYTES,
        )
        const offset = parseOptionalNonNegIntParam(url.searchParams.get('offset'), 'offset')
        return jsonResponse(service.readArtifact({ id, layer, maxBytes, offset }))
      }

      // 10. GET /api/metis/work/events
      if (pathname === METIS_WORK_ROUTES.events && method === 'GET') {
        const workId = optStr(url.searchParams.get('workId')) as WorkId | undefined
        const runId = optStr(url.searchParams.get('runId')) as WorkRunId | undefined
        const type = optStr(url.searchParams.get('type'))
        const afterSeq = parseOptionalNonNegIntParam(url.searchParams.get('afterSeq'), 'afterSeq')
        const rawOrder = optStr(url.searchParams.get('order'))?.toLowerCase()
        if (rawOrder && rawOrder !== 'asc' && rawOrder !== 'desc') {
          throw new WorkKernelError('ERR_INVALID_INPUT', "order must be 'asc' or 'desc'")
        }
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 500, 100)
        return jsonResponse(
          service.listEvents({
            workId,
            runId,
            type,
            afterSeq,
            order: rawOrder === 'desc' ? 'desc' : 'asc',
            limit,
          }),
        )
      }

      // 11. POST /api/metis/work/ask
      if (pathname === METIS_WORK_ROUTES.ask && method === 'POST') {
        const drainDenied = options?.lifecycleCoordinator?.assertNotDrainingForIntake()
        if (drainDenied) return drainDenied
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        const question = optStr(body.question)
        if (!workId || !question) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Missing required fields: workId and question',
          )
        }
        const modelTier =
          body.modelTier !== undefined ? parseWorkModelTier(body.modelTier) : undefined
        if (body.modelTier !== undefined && !modelTier) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid modelTier '${String(body.modelTier)}'. Allowed: ${WORK_MODEL_TIERS.join(', ')}`,
          )
        }
        const askReq: WorkAskRequest = {
          workId,
          question,
          quoteContext: parseQuoteContextField(body.quoteContext),
          threadKey: optStr(body.threadKey),
          modelTier,
          executorId: optStr(body.executorId),
          actor: optStr(body.actor),
        }
        return jsonResponse(await service.askWork(askReq))
      }

      // 12. GET /api/metis/work/ask/status
      if (pathname === METIS_WORK_ROUTES.askStatus && method === 'GET') {
        const runId = optStr(url.searchParams.get('runId') ?? url.searchParams.get('id')) as
          | WorkRunId
          | undefined
        if (!runId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: runId')
        }
        return jsonResponse(service.getAskStatus(runId))
      }

      // 13. POST /api/metis/work/ask/promote
      if (pathname === METIS_WORK_ROUTES.askPromote && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        const title = optStr(body.title)
        if (!workId || !title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required fields: workId and title')
        }
        const mode =
          body.mode === undefined
            ? 'spawn_work'
            : body.mode === 'note' || body.mode === 'spawn_work'
              ? body.mode
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    "Invalid mode (must be 'note' or 'spawn_work')",
                  )
                })()
        const cadence = body.cadence !== undefined ? parseWorkCadence(body.cadence) : undefined
        if (body.cadence !== undefined && !cadence) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid cadence '${String(body.cadence)}'. Allowed: ${WORK_CADENCES.join(', ')}`,
          )
        }
        const promoteReq: WorkAskPromoteRequest = {
          workId,
          runId: optStr(body.runId) as WorkRunId | undefined,
          mode,
          title,
          content: typeof body.content === 'string' ? body.content : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          livingSpec: typeof body.livingSpec === 'string' ? body.livingSpec : undefined,
          projectKey: body.projectKey === null ? null : optStr(body.projectKey),
          asChild: body.asChild === true,
          cadence,
          acceptance: parseStringArrayField(body.acceptance, 'acceptance'),
          actor: optStr(body.actor),
          skipDedup: body.skipDedup === true,
        }
        return jsonResponse(await service.promoteAsk(promoteReq))
      }

      // 14. POST /api/metis/work/hygiene
      if (pathname === METIS_WORK_ROUTES.hygiene && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        return jsonResponse(await service.runHygiene(optStr(body.actor)))
      }

      // 15. POST /api/metis/work/mount
      if (pathname === METIS_WORK_ROUTES.mount && method === 'POST') {
        const body = await readJsonObject(request)
        const op = body.op === 'mount' || body.op === 'unmount' ? body.op : undefined
        if (!op) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "op must be 'mount' or 'unmount'")
        }
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const driver =
          body.driver !== undefined ? parseWorkWorkspaceDriverKind(body.driver) : undefined
        if (body.driver !== undefined && !driver) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid driver '${String(body.driver)}'. Allowed: ${WORK_WORKSPACE_DRIVER_KINDS.join(', ')}`,
          )
        }
        const mountReq: WorkMountRequest = {
          op,
          workId,
          driver,
          rootPath: typeof body.rootPath === 'string' ? body.rootPath : undefined,
          ...(body.projectKey === null
            ? { projectKey: null }
            : typeof body.projectKey === 'string'
              ? { projectKey: body.projectKey }
              : {}),
          isolated: body.isolated === true,
          actor: optStr(body.actor),
        }
        return jsonResponse(await service.mutateMount(mountReq))
      }

      // 16. GET /api/metis/work/recall
      if (pathname === METIS_WORK_ROUTES.recall && method === 'GET') {
        const q = optStr(url.searchParams.get('q'))
        if (!q) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: q')
        }
        const workId = optStr(url.searchParams.get('workId')) as WorkId | undefined
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const kinds = parseArtifactKindListParams(url.searchParams)
        const allFlag = parseBoolFlag(url.searchParams.get('all'))
        const onlyFreshFlag = parseBoolFlag(url.searchParams.get('onlyFresh'))
        const onlyFresh = allFlag === true ? false : (onlyFreshFlag ?? true)
        const includeWorks = parseBoolFlag(url.searchParams.get('includeWorks'))
        const limit = parseClampedInt(url.searchParams.get('limit'), 1, 100, 15)
        return jsonResponse(
          await service.recall({
            q,
            workId,
            projectKey,
            kinds,
            onlyFresh,
            includeWorks,
            limit,
          }),
        )
      }

      // 17. GET /api/metis/work/lens
      if (pathname === METIS_WORK_ROUTES.lens && method === 'GET') {
        const rawKind = optStr(url.searchParams.get('kind'))
        if (!rawKind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Missing required query param: kind. Allowed: ${WORK_LENS_KINDS.join(', ')}`,
          )
        }
        const kind = parseWorkLensKind(rawKind)
        if (!kind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid lens kind '${rawKind}'. Allowed: ${WORK_LENS_KINDS.join(', ')}`,
          )
        }
        const windowDays = parseOptionalPositiveIntParam(
          url.searchParams.get('windowDays'),
          'windowDays',
          1,
          365,
        )
        const minOccurrences = parseOptionalPositiveIntParam(
          url.searchParams.get('minOccurrences'),
          'minOccurrences',
          1,
          100,
        )
        return jsonResponse(service.getLens({ kind, windowDays, minOccurrences }))
      }

      // 18. POST /api/metis/work/checkin
      if (pathname === METIS_WORK_ROUTES.checkin && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const outcome = parseWorkLifeCheckInOutcome(body.outcome)
        if (!outcome) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid check-in outcome '${String(body.outcome)}'. Allowed: ${WORK_LIFE_CHECKIN_OUTCOMES.join(', ')}`,
          )
        }
        if (body.note !== undefined && typeof body.note !== 'string') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'note must be a string')
        }
        const checkInReq: WorkLifeCheckInRequest = {
          workId,
          outcome,
          note: body.note,
          actor: optStr(body.actor),
        }
        return jsonResponse(service.recordLifeCheckIn(checkInReq))
      }

      // 19. POST /api/metis/work/evolve
      if (pathname === METIS_WORK_ROUTES.evolve && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        if (body.propose !== undefined && typeof body.propose !== 'boolean') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'propose must be a boolean')
        }
        const windowDays = parseOptionalPositiveIntField(body.windowDays, 'windowDays', 1, 365)
        const minOccurrences = parseOptionalPositiveIntField(
          body.minOccurrences,
          'minOccurrences',
          1,
          100,
        )
        const evolveReq: WorkEvolveRequest = {
          propose: body.propose,
          windowDays,
          minOccurrences,
          actor: optStr(body.actor),
        }
        return jsonResponse(await service.evolve(evolveReq))
      }

      // 20. GET /api/metis/work/bridge
      if (pathname === METIS_WORK_ROUTES.bridge && method === 'GET') {
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const includeTerminal = parseBoolFlag(url.searchParams.get('includeTerminal')) === true
        return jsonResponse(await service.getBridge({ projectKey, includeTerminal }))
      }

      // 21. POST /api/metis/work/bind
      if (pathname === METIS_WORK_ROUTES.bind && method === 'POST') {
        const body = await readJsonObject(request)
        const rawAction = body.action ?? body.op
        const action = rawAction === 'bind' || rawAction === 'unbind' ? rawAction : undefined
        if (!action) {
          throw new WorkKernelError('ERR_INVALID_INPUT', "action must be 'bind' or 'unbind'")
        }
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: sessionId')
        }
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        const rawMode = optStr(body.mode)
        if (rawMode && rawMode !== 'direct' && rawMode !== 'ask_only' && rawMode !== 'review_sync') {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid subscription mode '${rawMode}'`,
          )
        }
        const bindReq: WorkSessionBindRequest = {
          action,
          sessionId,
          ...(workId !== undefined ? { workId } : {}),
          ...(rawMode !== undefined ? { mode: rawMode as WorkSessionBindRequest['mode'] } : {}),
          actor: optStr(body.actor),
        }
        return jsonResponse(service.bindSession(bindReq))
      }

      // 22. GET / POST /api/metis/work/coordinator
      if (pathname === METIS_WORK_ROUTES.coordinator && method === 'GET') {
        const scopeKey = optStr(url.searchParams.get('scopeKey') ?? url.searchParams.get('scope'))
        return jsonResponse(service.getCoordinator({ scopeKey }))
      }
      if (pathname === METIS_WORK_ROUTES.coordinator && method === 'POST') {
        const body = await readJsonObject(request)
        const scopeKey = optStr(body.scopeKey ?? body.scope)
        const sessionId = optStr(body.sessionId)
        if (!scopeKey || !sessionId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Missing required fields: scopeKey and sessionId',
          )
        }
        if (body.rotate !== undefined && typeof body.rotate !== 'boolean') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'rotate must be a boolean')
        }
        const coordReq: WorkCoordinatorRequest = {
          scopeKey,
          sessionId,
          rotate: body.rotate === true,
          actor: optStr(body.actor),
        }
        return jsonResponse(service.setCoordinator(coordReq))
      }

      // 23. GET / POST /api/metis/work/packs (retired: GET returns [], POST returns 410 Gone)
      if (pathname === METIS_WORK_ROUTES.packs && method === 'GET') {
        return jsonResponse(service.listPacks())
      }
      if (pathname === METIS_WORK_ROUTES.packs && method === 'POST') {
        throw new WorkHttpError(
          410,
          'ERR_CAPABILITY_PACKS_RETIRED',
          'Capability packs have been retired; code workspace is built-in.',
        )
      }

      // 23. GET /api/metis/work/stream
      if (pathname === METIS_WORK_ROUTES.stream && method === 'GET') {
        const afterSeq = parseQueryNonNegInt(url.searchParams.get('afterSeq'), 'afterSeq')
        const waitMs = parseQueryNonNegInt(url.searchParams.get('waitMs'), 'waitMs')
        const limit = parseQueryPositiveInt(url.searchParams.get('limit'), 'limit')
        const projectKey = optStr(
          url.searchParams.get('projectKey') ?? url.searchParams.get('project'),
        )
        const result = await service.waitStream(
          {
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(waitMs !== undefined ? { waitMs } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(projectKey ? { projectKey } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }

      // 24. POST /api/metis/work/dispatch
      if (pathname === METIS_WORK_ROUTES.dispatch && method === 'POST') {
        const drainingRes = options?.lifecycleCoordinator?.assertNotDrainingForIntake()
        if (drainingRes) return drainingRes
        const body = await readJsonObject(request, {
          maxBytes: MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
        })
        const workId = optStr(body.workId) as WorkId | undefined
        const title = optStr(body.title)
        if (!title && !workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: title')
        }
        const cwd = optStr(body.cwd)
        if (!cwd && !workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: cwd')
        }
        const parsedAttachments = parseMetisPromptImageAttachments(
          body.attachments,
          PROMPT_IMAGE_ATTACHMENT_LIMITS,
        )
        if (!parsedAttachments.ok) {
          throw new WorkKernelError('ERR_INVALID_INPUT', parsedAttachments.error)
        }
        const roleId =
          body.roleId !== undefined ? parseWorkDispatchRoleId(body.roleId) : undefined
        if (body.roleId !== undefined && !roleId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid dispatch roleId '${String(body.roleId)}'. Allowed: ${WORK_DISPATCH_ROLE_IDS.join(', ')}`,
          )
        }
        const isolation =
          body.isolation !== undefined ? parseWorkDispatchIsolationMode(body.isolation) : undefined
        if (body.isolation !== undefined && !isolation) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid dispatch isolation '${String(body.isolation)}'. Allowed: ${WORK_DISPATCH_ISOLATION_MODES.join(', ')}`,
          )
        }
        const dispatchReq: WorkDispatchRequest = {
          title: title ?? '',
          ...(cwd ? { cwd } : {}),
          ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
          ...(parsedAttachments.attachments.length > 0
            ? { attachments: parsedAttachments.attachments }
            : {}),
          ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
          ...(typeof body.livingSpec === 'string' ? { livingSpec: body.livingSpec } : {}),
          ...(workId ? { workId } : {}),
          ...(body.projectKey === null
            ? { projectKey: null }
            : optStr(body.projectKey)
              ? { projectKey: optStr(body.projectKey) }
              : {}),
          ...(roleId ? { roleId } : {}),
          ...(isolation ? { isolation } : {}),
          ...(typeof body.planFirst === 'boolean' ? { planFirst: body.planFirst } : {}),
          ...(typeof body.createWorktree === 'boolean'
            ? { createWorktree: body.createWorktree }
            : {}),
          ...(optStr(body.worktreeBranch) ? { worktreeBranch: optStr(body.worktreeBranch) } : {}),
          ...(optStr(body.baseBranch) ? { baseBranch: optStr(body.baseBranch) } : {}),
          ...(optStr(body.handoffFromSessionId)
            ? { handoffFromSessionId: optStr(body.handoffFromSessionId) }
            : {}),
          ...(optStr(body.handoffSummary) ? { handoffSummary: optStr(body.handoffSummary) } : {}),
          ...(optStr(body.provider) ? { provider: optStr(body.provider) } : {}),
          ...(optStr(body.model) ? { model: optStr(body.model) } : {}),
          ...(optStr(body.reasoningEffort)
            ? { reasoningEffort: optStr(body.reasoningEffort) }
            : {}),
          ...(body.acceptance !== undefined
            ? { acceptance: parseStringArrayField(body.acceptance, 'acceptance') }
            : {}),
          ...(optStr(body.clientRequestId)
            ? { clientRequestId: optStr(body.clientRequestId) }
            : {}),
          ...(optStr(body.actor) ? { actor: optStr(body.actor) } : {}),
        }
        const result = await service.dispatchWork(dispatchReq)
        return jsonResponse(result, 201)
      }

      // 24b. GET | POST /api/metis/work/autopilot
      if (pathname === METIS_WORK_ROUTES.autopilot && method === 'GET') {
        const res: WorkAutopilotResponse = {
          ok: true,
          autopilot: service.getAutopilotStatus(),
        }
        return jsonResponse(res)
      }
      if (pathname === METIS_WORK_ROUTES.autopilot && method === 'POST') {
        const body = await readJsonObject(request)
        if (typeof body.paused !== 'boolean') {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Field "paused" must be a boolean')
        }
        const autopilotReq: WorkAutopilotUpdateRequest = {
          paused: body.paused,
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          ...(optStr(body.actor) ? { actor: optStr(body.actor) } : {}),
        }
        return jsonResponse(service.updateAutopilot(autopilotReq))
      }

      // 25. POST /api/metis/work/triage
      if (pathname === METIS_WORK_ROUTES.triage && method === 'POST') {
        const body = await readJsonObject(request)
        const workId = optStr(body.workId ?? body.id) as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: workId')
        }
        const action = parseWorkTriageAction(body.action)
        if (!action) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Invalid triage action '${String(body.action)}'. Allowed: ${WORK_TRIAGE_ACTIONS.join(', ')}`,
          )
        }
        const expectedRevision =
          body.expectedRevision !== undefined
            ? typeof body.expectedRevision === 'number' &&
              Number.isSafeInteger(body.expectedRevision) &&
              body.expectedRevision >= 1
              ? body.expectedRevision
              : (() => {
                  throw new WorkKernelError(
                    'ERR_INVALID_INPUT',
                    'expectedRevision must be a positive integer',
                  )
                })()
            : undefined
        const triageReq: WorkTriageRequest = {
          workId,
          action,
          ...(optStr(body.targetWorkId) ? { targetWorkId: optStr(body.targetWorkId) as WorkId } : {}),
          ...(body.projectKey === null
            ? { projectKey: null }
            : optStr(body.projectKey)
              ? { projectKey: optStr(body.projectKey) }
              : {}),
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(optStr(body.actor) ? { actor: optStr(body.actor) } : {}),
        }
        return jsonResponse(service.triageWork(triageReq))
      }

      // 26. GET /api/metis/work/sidecar/threads
      if (pathname === METIS_WORK_ROUTES.sidecarThreads && method === 'GET') {
        const limit = parseQueryPositiveInt(url.searchParams.get('limit'), 'limit')
        const includePromoted = parseQueryBool(url.searchParams.get('includePromoted'))
        return jsonResponse(
          service.listSidecarThreads({
            ...(limit !== undefined ? { limit } : {}),
            ...(includePromoted !== undefined ? { includePromoted } : {}),
          }),
        )
      }

      // 27. GET | DELETE /api/metis/work/sidecar/thread
      if (pathname === METIS_WORK_ROUTES.sidecarThread && method === 'GET') {
        const threadId = optStr(url.searchParams.get('id') ?? url.searchParams.get('threadId'))
        if (!threadId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required query param: id')
        }
        const limit = parseQueryPositiveInt(url.searchParams.get('limit'), 'limit')
        return jsonResponse(service.getSidecarThread(threadId, limit))
      }
      if (pathname === METIS_WORK_ROUTES.sidecarThread && method === 'DELETE') {
        const queryId = optStr(url.searchParams.get('id') ?? url.searchParams.get('threadId'))
        const body = queryId ? {} : await readJsonObject(request, { allowEmpty: true })
        const threadId = queryId ?? optStr(body.id ?? body.threadId)
        if (!threadId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required threadId')
        }
        return jsonResponse(service.deleteSidecarThread(threadId))
      }

      // 28. POST /api/metis/work/sidecar/ask (202 Accepted)
      if (pathname === METIS_WORK_ROUTES.sidecarAsk && method === 'POST') {
        const drainingRes = options?.lifecycleCoordinator?.assertNotDrainingForIntake()
        if (drainingRes) return drainingRes
        const body = await readJsonObject(request, {
          maxBytes: MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
        })
        const question = optStr(body.question)
        if (!question) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: question')
        }
        const parsedAttachments = parseMetisPromptImageAttachments(
          body.attachments,
          PROMPT_IMAGE_ATTACHMENT_LIMITS,
        )
        if (!parsedAttachments.ok) {
          throw new WorkKernelError('ERR_INVALID_INPUT', parsedAttachments.error)
        }
        const askReq: SidecarAskRequest = {
          question,
          ...(parsedAttachments.attachments.length > 0
            ? { attachments: parsedAttachments.attachments }
            : {}),
          ...(optStr(body.threadId) ? { threadId: optStr(body.threadId) } : {}),
          ...(optStr(body.title) ? { title: optStr(body.title) } : {}),
          ...(isRecord(body.viewportHint)
            ? { viewportHint: body.viewportHint as SidecarViewportHintDto }
            : body.viewportHint === null
              ? { viewportHint: null }
              : {}),
          ...(typeof body.includeViewport === 'boolean'
            ? { includeViewport: body.includeViewport }
            : {}),
          ...(optStr(body.clientRequestId)
            ? { clientRequestId: optStr(body.clientRequestId) }
            : {}),
        }
        return jsonResponse(service.askSidecar(askReq), 202)
      }

      // 29. POST /api/metis/work/sidecar/cancel
      if (pathname === METIS_WORK_ROUTES.sidecarCancel && method === 'POST') {
        const body = await readJsonObject(request)
        const threadId = optStr(body.threadId)
        if (!threadId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: threadId')
        }
        const cancelReq: SidecarCancelRequest = {
          threadId,
          ...(optStr(body.turnId) ? { turnId: optStr(body.turnId) } : {}),
        }
        return jsonResponse(service.cancelSidecar(cancelReq))
      }

      // 30. GET /api/metis/work/sidecar/events
      if (pathname === METIS_WORK_ROUTES.sidecarEvents && method === 'GET') {
        const threadId = optStr(url.searchParams.get('threadId'))
        const turnId = optStr(url.searchParams.get('turnId'))
        const afterSeq = parseQueryNonNegInt(url.searchParams.get('afterSeq'), 'afterSeq')
        const waitMs = parseQueryNonNegInt(url.searchParams.get('waitMs'), 'waitMs')
        const result = await service.waitSidecarEvents(
          {
            ...(threadId ? { threadId } : {}),
            ...(turnId ? { turnId } : {}),
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(waitMs !== undefined ? { waitMs } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }

      // 31. POST /api/metis/work/sidecar/promote
      if (pathname === METIS_WORK_ROUTES.sidecarPromote && method === 'POST') {
        const body = await readJsonObject(request)
        const threadId = optStr(body.threadId)
        if (!threadId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Missing required field: threadId')
        }
        const promoteReq: SidecarPromoteRequest = {
          threadId,
          ...(optStr(body.title) ? { title: optStr(body.title) } : {}),
          ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
          ...(body.projectKey === null
            ? { projectKey: null }
            : optStr(body.projectKey)
              ? { projectKey: optStr(body.projectKey) }
              : {}),
          ...(typeof body.livingSpec === 'string' ? { livingSpec: body.livingSpec } : {}),
          ...(body.acceptance !== undefined
            ? { acceptance: parseStringArrayField(body.acceptance, 'acceptance') }
            : {}),
          ...(optStr(body.actor) ? { actor: optStr(body.actor) } : {}),
        }
        return jsonResponse(service.promoteSidecar(promoteReq), 201)
      }

      return jsonResponse({ ok: false, code: 'NOT_FOUND', error: `Unknown Work route: ${pathname}` }, 404)
    } catch (error) {
      return mapWorkErrorToResponse(error)
    }
  }
}

const VALID_WORK_ID_RE = /^wrk_[a-z0-9_]+$/i

function truncateDelegationRunSummary(text: string, maxChars = 500): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 3))}...`
}

export interface CreateDelegationWorkBinderOptions {
  readonly getWorkService: () => MetisWorkService | undefined
  readonly roleRegistry: Pick<MetisRoleRegistry, 'getRole'>
  readonly onChildWorkBound?: (
    childSessionId: string,
    workId: string | null,
    workContext: string | null,
  ) => void
}

/**
 * Narrow callback adapter connecting `MetisDelegationService` to `MetisWorkService`
 * without introducing circular construction dependencies or eager SQLite cold starts.
 */
export function createDelegationWorkBinder(
  options: CreateDelegationWorkBinderOptions,
): DelegationWorkBinderLike {
  return {
    prepareSpawnBinding({ callerSessionId, explicitWorkId }) {
      if (explicitWorkId !== undefined) {
        if (!VALID_WORK_ID_RE.test(explicitWorkId)) {
          return {
            ok: false,
            code: 'INVALID_WORK_ID',
            error: `Invalid work_id "${explicitWorkId}": expected format wrk_...`,
          }
        }
        const service = options.getWorkService()
        if (!service) {
          return {
            ok: false,
            code: 'WORK_NOT_FOUND',
            error: `Work OS service is unavailable; cannot bind work_id "${explicitWorkId}"`,
          }
        }
        const kernel = service.getKernel()
        const work = kernel.getWork(explicitWorkId as KernelWorkId)
        if (!work) {
          return {
            ok: false,
            code: 'WORK_NOT_FOUND',
            error: `Work item "${explicitWorkId}" not found`,
          }
        }
        return {
          ok: true,
          workId: work.id,
          inherited: false,
        }
      }

      // Omitted work_id: inspect already-open ledger ONLY (zero cold-start SQLite I/O).
      const service = options.getWorkService()
      const kernel = service?.getKernelIfOpen()
      if (!service || !kernel) {
        return { ok: true }
      }
      const callerSub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, callerSessionId)
      if (!callerSub || !callerSub.active) {
        return { ok: true }
      }
      const work = kernel.getWork(callerSub.workId)
      if (!work) {
        return { ok: true }
      }
      return {
        ok: true,
        workId: work.id,
        inherited: true,
      }
    },

    commitSpawnBinding({
      childSessionId,
      callerSessionId,
      callerRoleId,
      targetRoleId,
      title,
      workId,
    }) {
      const service = options.getWorkService()
      if (!service) {
        throw new Error('Work OS service is unavailable')
      }
      const kernel = service.getKernel()
      const targetRole = options.roleRegistry.getRole(targetRoleId)
      const targetArchetype = targetRole
        ? resolveMetisRoleArchetype(targetRole)
        : resolveMetisRoleArchetype({ id: targetRoleId })
      const kind: RunKind =
        targetArchetype === 'reviewer'
          ? 'audit'
          : targetArchetype === 'explorer'
            ? 'ask'
            : 'execute'

      const run = kernel.store.transaction(() => {
        const started = kernel.startRun({
          workId: workId as KernelWorkId,
          kind,
          executorId: `delegation:${targetRoleId}:${childSessionId}`,
          status: 'running',
          summary: truncateDelegationRunSummary(title, 500),
        })

        const callerSub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, callerSessionId)
        if (callerSub?.active && callerSub.runId) {
          try {
            kernel.repo.incrementRunSpawns(callerSub.runId)
          } catch {
            // Best-effort spawn count increment; never block child binding.
          }
        }

        kernel.bindSessionToWork(childSessionId, workId as KernelWorkId, {
          mode: 'direct',
          runId: started.id,
          actor: `agent:${callerRoleId}`,
        })

        return started
      })

      service.syncSessionWorkBinding(childSessionId, workId)
      try {
        options.onChildWorkBound?.(childSessionId, workId, null)
      } catch {
        // Best-effort metadata sync.
      }
      return { runId: run.id }
    },

    failSpawnBeforeStart({ childSessionId, runId, error }) {
      const service = options.getWorkService()
      const kernel = service?.getKernelIfOpen()
      if (!service || !kernel) return
      try {
        kernel.updateRun(runId as RunId, {
          status: 'failed',
          summary: truncateDelegationRunSummary(error || 'Failed before child started', 500),
        })
      } catch {
        // Best-effort run rollback.
      }
      try {
        kernel.unbindSessionFromWork(childSessionId, { actor: 'system:delegation' })
      } catch {
        // Best-effort binding rollback.
      }
      service.syncSessionWorkBinding(childSessionId, null)
      try {
        options.onChildWorkBound?.(childSessionId, null, null)
      } catch {
        // Best-effort metadata cleanup.
      }
    },

    getBoundWorkIdIfOpen(sessionId) {
      const kernel = options.getWorkService()?.getKernelIfOpen()
      if (!kernel) return undefined
      const sub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, sessionId)
      return sub?.active ? sub.workId : undefined
    },
  }
}

/**
 * Subscribe to `MetisDelegationService` child lifecycle events and synchronize
 * bound Work OS `runs` terminal/resumed states without cold-opening SQLite.
 */
export function attachDelegationWorkLifecycleSync(options: {
  readonly delegationService: {
    onChildLifecycleEvent(listener: (event: DelegationChildLifecycleEvent) => void): () => void
  }
  readonly getWorkService: () => MetisWorkService | undefined
}): () => void {
  return options.delegationService.onChildLifecycleEvent((event) => {
    try {
      const workService = options.getWorkService()
      const kernel = workService?.getKernelIfOpen()
      if (!workService || !kernel) return
      const sub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, event.childSessionId)
      const runId = (event.runId ?? sub?.runId ?? undefined) as RunId | undefined
      if (!runId) return
      const run = kernel.getRun(runId)
      if (!run) return
      // F15: Never overwrite drain-parked delegation Runs or close delegation Runs
      // while host drain has suppressed parent auto-wakeup delivery.
      if (
        workService.isDrainPaused() ||
        (run.status === 'parked' && run.stopReason === 'host_draining_parked')
      ) {
        return
      }
      const workId = ((event.workId ?? sub?.workId ?? run.workId) || null) as KernelWorkId | null

      const publishDelegationBusUpdate = (status: string): void => {
        const work = workId ? kernel.getWork(workId) ?? undefined : undefined
        workService.getEventBus().publish({
          kind: 'run_updated',
          workId,
          runId,
          sessionId: event.childSessionId,
          projectKey: work?.projectKey ?? null,
          payload: {
            source: 'delegation',
            roleId: event.roleId,
            status,
            childSessionId: event.childSessionId,
          },
        })
        if (work) {
          workService.getEventBus().publish({
            kind: 'work_upserted',
            workId: work.id,
            runId,
            sessionId: event.childSessionId,
            projectKey: work.projectKey,
            work,
            payload: {
              source: 'delegation',
              roleId: event.roleId,
              status,
            },
          })
        }
      }

      if (event.kind === 'completed' || event.status === 'completed') {
        if (run.status !== 'completed') {
          kernel.updateRun(runId, {
            status: 'completed',
            stopReason: 'completed',
            ...(event.summary ? { summary: truncateDelegationRunSummary(event.summary, 500) } : {}),
          })
          kernel.appendEvent({
            workId,
            runId,
            actor: `executor:delegation:${event.roleId}`,
            type: 'run.completed',
            payload: { childSessionId: event.childSessionId },
          })
          publishDelegationBusUpdate('completed')
        }
        if (workId) {
          void workService
            .getArtifactBridge()
            .syncSessionArtifactsToWork(kernel, event.childSessionId, workId, {
              runId,
              originRoleId: event.roleId,
              actor: `bridge:delegation:${event.roleId}`,
            })
            .catch(() => {})
        }
        return
      }

      if (event.kind === 'error' || event.status === 'error') {
        if (run.status !== 'failed') {
          kernel.updateRun(runId, {
            status: 'failed',
            stopReason: 'error',
            ...(event.error ? { summary: truncateDelegationRunSummary(event.error, 500) } : {}),
          })
          kernel.appendEvent({
            workId,
            runId,
            actor: `executor:delegation:${event.roleId}`,
            type: 'run.failed',
            payload: {
              childSessionId: event.childSessionId,
              error: event.error ?? null,
            },
          })
          publishDelegationBusUpdate('failed')
        }
        return
      }

      if (event.kind === 'cancelled' || event.status === 'cancelled') {
        if (run.status !== 'cancelled') {
          kernel.updateRun(runId, {
            status: 'cancelled',
            stopReason: 'user_paused',
            summary: 'Cancelled',
          })
          kernel.appendEvent({
            workId,
            runId,
            actor: `executor:delegation:${event.roleId}`,
            type: 'run.cancelled',
            payload: { childSessionId: event.childSessionId },
          })
          publishDelegationBusUpdate('cancelled')
        }
        return
      }

      if (
        event.status === 'running' &&
        (event.turnEpoch > 1 || event.kind !== 'spawned') &&
        run.status !== 'running'
      ) {
        kernel.updateRun(runId, {
          status: 'running',
          stopReason: null,
          endedAt: null,
          inputsDelivered: run.inputsDelivered + 1,
        })
        publishDelegationBusUpdate('running')
      }
    } catch {
      // Never allow Work run sync errors to disrupt delegation lifecycle delivery.
    }
  })
}

function didDelegatedSessionCompleteCleanly(events: readonly unknown[]): boolean {
  if (!Array.isArray(events) || events.length === 0) return false
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const raw = events[i]
    if (!isRecord(raw)) continue
    const ev = isRecord(raw.event) ? raw.event : raw
    const kind = typeof ev.kind === 'string' ? ev.kind : ''
    if (kind === 'system_notice') {
      const code = typeof ev.code === 'string' ? ev.code : ''
      if (code === 'HOST_RESTART_INTERRUPTED') return false
      continue
    }
    if (kind === 'state_change' || kind === 'state_update') {
      const state = typeof ev.state === 'string' ? ev.state.trim().toLowerCase() : ''
      // Only a trailing transition to 'idle' (or metadata-only state_change without state) is benign;
      // any running/approval/question/error transition after turn_complete means a subsequent turn did not finish.
      if (state.length > 0 && state !== 'idle') {
        return false
      }
      continue
    }
    if (
      kind === 'usage' ||
      kind === 'usage_update' ||
      kind === 'telemetry' ||
      kind === 'cursor_update' ||
      kind === 'artifact_update' ||
      kind === 'available_commands' ||
      kind === 'quota_update' ||
      kind === 'plan_update' ||
      kind === 'compaction_update' ||
      kind === 'command_receipt' ||
      kind === 'permission_resolved' ||
      kind === 'question_resolved'
    ) {
      continue
    }
    if (kind === 'turn_complete' || kind === 'turn_done') {
      // Normalized MetisTurnCompleteEvent carries optional `error`; any non-empty error fails closed (F9).
      if (typeof ev.error === 'string' && ev.error.trim().length > 0) {
        return false
      }
      if (ev.error !== undefined && ev.error !== null && typeof ev.error !== 'string') {
        return false
      }
      const stopReason = typeof ev.stopReason === 'string' ? ev.stopReason.trim().toLowerCase() : ''
      if (
        stopReason === 'cancelled' ||
        stopReason === 'error' ||
        stopReason === 'refusal' ||
        stopReason === 'interrupted' ||
        stopReason === 'host_restart_interrupted' ||
        stopReason === 'host_draining_parked'
      ) {
        return false
      }
      return stopReason === '' || stopReason === 'end_turn' || stopReason === 'completed'
    }
    // Fail-closed (F9): ANY conversational, streaming, tool, approval/question, subagent, or error
    // event appearing after the last turn_complete means the latest turn was interrupted mid-flight!
    if (
      kind === 'user_message' ||
      kind === 'assistant_delta' ||
      kind === 'assistant_message' ||
      kind === 'thinking_delta' ||
      kind === 'permission_request' ||
      kind === 'question_request' ||
      kind === 'tool_call' ||
      kind === 'subagent' ||
      kind === 'message_chunk' ||
      kind === 'turn_error' ||
      kind === 'error' ||
      kind === 'turn_cancelled'
    ) {
      return false
    }
  }
  return false
}

export async function reconcileOrphanDelegationRunsDetailed(options: {
  readonly kernel: WorkKernel
  readonly inspectSessionSummary: (childSessionId: string) => Promise<HostSessionSummary | null>
  readonly inspectSessionEvents?: (childSessionId: string) => Promise<readonly unknown[]>
  readonly resolveParentSessionId?: (childSessionId: string) => string | undefined
  readonly isDisposed?: () => boolean
}): Promise<BootRecoveryDelegationOutcome[]> {
  const {
    kernel,
    inspectSessionSummary,
    inspectSessionEvents,
    resolveParentSessionId,
    isDisposed,
  } = options
  const candidateRuns = kernel.listRuns({ statuses: ['running', 'parked'], limit: 200 })
  const summaryCache = new Map<string, HostSessionSummary | null>()
  const outcomes: BootRecoveryDelegationOutcome[] = []
  for (const run of candidateRuns) {
    if (isDisposed?.()) break
    if (!run.executorId.startsWith('delegation:')) continue
    if (run.status === 'parked' && run.stopReason !== 'host_draining_parked') continue
    const cause: 'planned_drain' | 'crash' =
      run.status === 'parked' && run.stopReason === 'host_draining_parked'
        ? 'planned_drain'
        : 'crash'
    const parts = run.executorId.split(':')
    const roleId = parts[1]?.trim() || 'worker'
    const childSid = parts.slice(2).join(':').trim()
    let targetRunStatus: 'completed' | 'failed' | 'cancelled' = 'cancelled'
    let targetSummary =
      cause === 'planned_drain'
        ? 'Interrupted by planned host restart'
        : 'Interrupted by host restart'
    let summary: HostSessionSummary | null = null
    if (childSid) {
      if (summaryCache.has(childSid)) {
        summary = summaryCache.get(childSid) ?? null
      } else {
        summary = await inspectSessionSummary(childSid).catch(() => null)
        summaryCache.set(childSid, summary)
      }
      if (
        run.status === 'running' &&
        summary &&
        !summary.archived &&
        (summary.state === 'running' ||
          summary.state === 'approval' ||
          summary.state === 'question')
      ) {
        continue
      }
      if (summary?.state === 'error') {
        targetRunStatus = 'failed'
        targetSummary = 'Failed before host restart'
      } else if (
        summary &&
        !summary.archived &&
        summary.state === 'idle' &&
        typeof inspectSessionEvents === 'function'
      ) {
        // Fail-closed (F3 / F9 / F15): NEVER assume `idle && lastSeq > 0` means completed.
        // Require positive proof of a clean terminal `turn_complete(end_turn)` with no
        // restart-interruption notice, cancelled stopReason, error, or trailing active turn.
        // Checked for both `crash` and `planned_drain` so a short delegated child that
        // finished cleanly during drain (with parent wakeup deferred) reconciles as `completed`.
        const childEvents = await inspectSessionEvents(childSid).catch(() => [] as readonly unknown[])
        if (didDelegatedSessionCompleteCleanly(childEvents)) {
          targetRunStatus = 'completed'
          targetSummary = 'Completed before host restart'
        }
      }
    }
    try {
      kernel.updateRun(run.id, {
        status: targetRunStatus,
        stopReason:
          targetRunStatus === 'completed'
            ? 'completed'
            : cause === 'planned_drain'
              ? 'host_draining_parked'
              : 'host_restart_interrupted',
        summary: truncateDelegationRunSummary(targetSummary, 500),
      })
      const parentSessionId =
        (childSid ? resolveParentSessionId?.(childSid) : undefined) ??
        summary?.parentSessionId
      outcomes.push({
        runId: run.id,
        workId: run.workId,
        ...(parentSessionId ? { parentSessionId } : {}),
        childSessionId: childSid || run.id,
        roleId,
        ...(summary?.title ? { title: summary.title } : {}),
        status:
          targetRunStatus === 'completed'
            ? 'completed'
            : targetRunStatus === 'failed'
              ? 'error'
              : 'cancelled',
        excerpt: targetSummary,
        cause,
      })
    } catch {
      // Best-effort startup run cleanup.
    }
  }
  return outcomes
}

/**
 * Reconcile zombie `status = 'running'` `delegation:*` Runs against live runtime
 * session state after a host restart (used by both `MetisWorkService` on first
 * bridge load and `MetisChiefService` startup reconciliation).
 */
export async function reconcileOrphanDelegationRuns(options: {
  readonly kernel: WorkKernel
  readonly inspectSessionSummary: (childSessionId: string) => Promise<HostSessionSummary | null>
  readonly isDisposed?: () => boolean
}): Promise<number> {
  const outcomes = await reconcileOrphanDelegationRunsDetailed(options)
  return outcomes.length
}
