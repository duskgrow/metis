import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { readFile, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import {
  BUILTIN_KNOWN_MCP_SERVERS,
  DEFAULT_METIS_ROLE_ID,
  deriveCompatPermissionModeFromRole,
  escapeCommandPatternLiteral,
  escapeGlobLiteral,
  isLazyMcpToolName,
  isMcpPrefixedToolName,
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisSkillsMcpServer,
  isMetisTerminalMcpServer,
  isRedundantToolBrief,
  isSubagentDelegationToolName,
  isSubagentManagementToolName,
  isSubagentToolName,
  isValidRoleId,
  parseMcpToolCall,
  parseMetisCompactionStatus,
  parseMetisElicitationAction,
  parseMetisNoticeSeverity,
  parseMetisOnAskPolicy,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisPromptContentParts,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseMetisToolViewPayload,
  resolveCanonicalRoleId,
  resolveMetisRoleArchetype,
  sanitizeExternalElicitationUrl,
  stripMcpSyntheticInputKeys,
  wrapMetisUserMessageEnvelope,
  type HostAuthTerminalResponse,
  type HostEngineAuthAccount,
  type HostEngineAuthMethod,
  type HostEngineAuthStatus,
  type HostEngineAuthenticateResponse,
  type HostEngineCapabilities,
  type HostEngineLogoutResponse,
  type HostEngineMcpBudgetState,
  type HostEngineMcpDefaultsResponse,
  type HostMcpCatalogResponse,
  type HostPromptDeliveryMode,
  type HostQueuedMessageItem,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostSessionForkResponse,
  type HostSessionOrigin,
  type HostSessionQueueAction,
  type HostSessionQueueUpdateResponse,
  type HostSessionRewindResponse,
  type HostSessionState,
  type MetisCapabilityId,
  type WorkExecutionContextKind,
  type MetisElicitationAction,
  type MetisNoticeSeverity,
  type MetisOnAskPolicy,
  type MetisPermissionRuleMatch,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
  type MetisPromptContentPart,
  type MetisRoleSpec,
  type MetisSessionArtifact,
  type MetisSessionArtifactContent,
  type MetisSessionGrant,
  type MetisToolViewPayload,
  type ProviderQuotaSnapshot,
  type QuotaErrorCode,
  type QuotaSnapshotStatus,
  type QuotaSourceKind,
} from '@metis/protocol'
import {
  isMetisWorkSidecarPath,
  resolveMetisAcpCwdDir,
  resolveMetisAcpSessionsDir,
} from '@metis/dsh-adapter'
import {
  AuthTerminalManager,
  type AuthTerminalSpawnFn,
} from './auth-terminal-manager.ts'
import {
  ACP_PERSISTED_SLIM_VERSION,
  DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
  capToolCallSnapshotOutput,
  estimateEventEnvelopeBytes,
  estimateEventsArrayBytes,
  extractPlainTextOnlyToolContent,
  resolveMaxToolOutputBytes,
  slimSessionEvent,
  slimSessionEventEnvelope,
  slimToolCallSnapshot,
} from './acp-event-slimmer.ts'
import {
  AcpSessionIndexStore,
  type AcpSessionIndexRow,
  type AcpSlimmingCandidate,
  type PersistedAcpSessionMeta,
} from './acp-session-index.ts'
import {
  MAX_HOST_RUNTIME_BODY_BYTES,
  toAcpHostSessionSummary,
} from './host-runtime.ts'
import {
  mapAcpTrackedStateToHostState,
  toHostSessionConfigOptions,
} from './host-runtime-events.ts'
import {
  sanitizeQuotaErrorMessage,
  toProviderQuotaSnapshot,
} from './quota-mapper.ts'
import {
  expandHostCwd,
  resolveHostCommandEnv,
  resolveHostUserShellPath,
} from './host-runtime-env.ts'
import {
  resolveHostConfigOptionId,
  type HostExternalEngineRuntime,
} from './engine-contract.ts'
import {
  buildPermissionEvalRequestFromAcp,
  classifyAcpPermissionRequest,
  decideAcpPermission,
  evaluateAcpRolePermission,
  legacyHostPermissionModeFromAcpMode,
  parseAcpPermissionMcpCall,
  parseHostPermissionMode,
  type HostPermissionMode,
} from './permission-policy.ts'
import {
  resolveWorkMcpRoleProfile,
  resolveWorkToolPolicyForMetisRole,
} from './work-tool-policy.ts'
import type { WorkToolPolicyInput } from '@metis/work-core'
import {
  shouldAttachMetisAgents,
  shouldAttachMetisConfig,
  shouldAttachMetisSearch,
  shouldAttachMetisSkills,
  shouldAttachMetisTerminal,
  shouldAttachMetisWork,
  shouldEnableMetisSkillRun,
  type AgyBackendMode,
  type AgyRoleCompiler,
  type CompiledAgyRole,
} from './agy-role-compiler.ts'
import type { MetisSkillRegistry } from './skills.ts'
import {
  composeMetisPromptStack,
  type MetisPromptDelegationContext,
} from './prompt-stack.ts'
import type {
  MetisConfigProposePreview,
  MetisConfigService,
} from './metis-config-service.ts'
import {
  buildCapabilityMcpServerConfig,
  computeCapabilityArgsDigest,
  type ApprovalTicketLevel,
  type InternalCapabilityBridge,
  type InternalCapabilityScope,
  type InternalCapabilityServerName,
} from './internal-capability-bridge.ts'
import { getCapabilityMcpToolsByteSize } from './metis-capability-mcp-shim.ts'
import type {
  MetisTerminalOutputChunkEvent,
  MetisTerminalService,
} from './metis-terminal-service.ts'
import type { DelegationSubagentUpdateInput } from './metis-delegation-service.ts'
import type { ProjectEnvResolver } from './project-env-resolver.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type { MetisSessionPolicyRegistry } from './session-policy-registry.ts'
import {
  SessionEventBus,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
} from './session-event-bus.ts'
import {
  EMPTY_HOST_MCP_CATALOG_PROVIDER,
  isMetisWorkMcpServerName,
  sanitizeHostMcpServerSummary,
  type HostMcpCatalogProvider,
} from './mcp-catalog.ts'
import type { WorkMcpRole } from '@metis/work-core'
import {
  createAgyBrainArtifactReader,
  diffSessionArtifacts,
  type AgyBrainArtifactReader,
} from './session-artifacts.ts'
import {
  AcpClient,
  AcpSupervisor,
  AgyArtifactError,
  BUILTIN_ACP_DRIVERS,
  DEFAULT_ACP_MAX_CONCURRENT_TURNS,
  JsonRpcError,
  checkRecommendedVersion,
  createCustomAcpDriver,
  discoverAgySubagents,
  getDefaultAgyBrainDir,
  makeAcpSubagentSessionId,
  readAgySubagentTranscript,
  readAgySubagentTranscriptEntries,
  resolveTerminalAuthLaunchSpec,
  validateMcpBudget,
  type AcpAgentCapabilities,
  type AcpAuthAccount,
  type AcpAuthMethod,
  type AcpAuthStatusResult,
  type AcpAuthStatusUpdateNotification,
  type AcpConcurrencyDiagnostics,
  type AcpConfigOption,
  type AcpElicitationFormSchema,
  type AcpElicitationRequest,
  type AcpElicitationResponse,
  type AcpEngineDriver,
  type AcpEngineStatus,
  type AcpMcpServerSpec,
  type AcpMessageAttachment,
  type AcpModelCatalogItem,
  type AcpPermissionRequest,
  type AcpPermissionResponse,
  type AcpPromptBlock,
  type AcpProtocolVersion,
  type AcpSessionState,
  type AcpSlashCommand,
  type AcpSpawnFn,
  type AcpSubagentState,
  type AcpTerminalEnvResolveContext,
  type AcpTerminalExitStatus,
  type AcpTerminalSpawnFn,
  type AcpTierInfo,
  type AcpToolCallSnapshot,
  type AcpTurnTelemetry,
  type AcpUsageSnapshot,
  type AgySubagentSnapshot,
  type AgySubagentTranscriptEntry,
  type NormalizedSessionEvent,
  type QuotaProbeResult,
  type QuotaSnapshot,
} from '@metis/acp-runtime'

export const ACP_ROUTE_PREFIX = '/api/metis/acp'
export const DEFAULT_METIS_ACP_MAX_CONCURRENT_TURNS = DEFAULT_ACP_MAX_CONCURRENT_TURNS

export function resolveAcpMaxConcurrentTurns(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit !== undefined) {
    if (explicit === 0 || explicit === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY
    }
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 1) {
      return Math.floor(explicit)
    }
  }
  const rawEnv = env.METIS_ACP_MAX_CONCURRENT_TURNS?.trim()
  if (rawEnv) {
    const lower = rawEnv.toLowerCase()
    if (lower === 'unlimited' || lower === 'infinity' || lower === '0') {
      return Number.POSITIVE_INFINITY
    }
    if (/^\d+$/.test(rawEnv)) {
      const parsed = Number.parseInt(rawEnv, 10)
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed
      }
    }
  }
  return DEFAULT_METIS_ACP_MAX_CONCURRENT_TURNS
}

export const ACP_ROUTES = {
  engines: `${ACP_ROUTE_PREFIX}/engines`,
  engineConnect: `${ACP_ROUTE_PREFIX}/engines/connect`,
  engineDisconnect: `${ACP_ROUTE_PREFIX}/engines/disconnect`,
  engineCustom: `${ACP_ROUTE_PREFIX}/engines/custom`,
  quota: `${ACP_ROUTE_PREFIX}/quota`,
  sessions: `${ACP_ROUTE_PREFIX}/sessions`,
  sessionEvents: `${ACP_ROUTE_PREFIX}/sessions/events`,
  sessionAttachment: `${ACP_ROUTE_PREFIX}/sessions/attachment`,
  sessionPrompt: `${ACP_ROUTE_PREFIX}/sessions/prompt`,
  sessionConfig: `${ACP_ROUTE_PREFIX}/sessions/config`,
  sessionPermissionMode: `${ACP_ROUTE_PREFIX}/sessions/permission-mode`,
  sessionCancel: `${ACP_ROUTE_PREFIX}/sessions/cancel`,
  sessionPermission: `${ACP_ROUTE_PREFIX}/sessions/permission`,
  sessionElicitation: `${ACP_ROUTE_PREFIX}/sessions/elicitation`,
  sessionClose: `${ACP_ROUTE_PREFIX}/sessions/close`,
  sessionArchive: `${ACP_ROUTE_PREFIX}/sessions/archive`,
  sessionRestore: `${ACP_ROUTE_PREFIX}/sessions/restore`,
  sessionDelete: `${ACP_ROUTE_PREFIX}/sessions/delete`,
  diagnostics: `${ACP_ROUTE_PREFIX}/diagnostics`,
} as const

export type AcpServiceErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'SESSION_BUSY'
  | 'SESSION_ARCHIVED'
  | 'CWD_MISSING'
  | 'SUBAGENT_READ_ONLY'
  | 'SUBAGENT_NOT_CANCELLABLE'
  | 'BODY_TOO_LARGE'
  | 'INVALID_PROMPT_BLOCKS'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ENGINE_NOT_FOUND'
  | 'ENGINE_BUSY'
  | 'ENGINE_DISABLED'
  | 'AUTH_METHOD_NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'INVALID_PATH'
  | 'INVALID_SESSION_ID'
  | 'ARTIFACT_TOO_LARGE'
  | 'UNSUPPORTED_TYPE'
  | 'UNSUPPORTED_OPERATION'
  | 'ARTIFACT_READ_FAILED'
  | 'SERVER_DRAINING'

export type AcpTrackedSessionState =
  | AcpSessionState
  | 'waiting_permission'
  | 'waiting_elicitation'
  | 'error'
export type AcpSubagentMode = 'one-shot' | 'continuable' | 'unknown'
export type AcpSubagentChildMode = 'one-shot' | 'continuable' | 'external' | 'unknown'
export type AcpSubagentSource = 'protocol' | 'agy-brain' | 'metis-delegation'

export interface AcpSubagentTiming {
  readonly settledMs: number
  readonly active?: { readonly since: number; readonly through: number }
  readonly lastTurnCompleted?: boolean
}

export interface AcpSubagentChildSummary {
  readonly id: string
  readonly createdAt?: number
  readonly mode: AcpSubagentChildMode
  readonly label?: string
  readonly name?: string
}

export class AcpServiceError extends Error {
  readonly status: number
  readonly code: AcpServiceErrorCode

  constructor(status: number, code: AcpServiceErrorCode, message: string) {
    super(message)
    this.name = 'AcpServiceError'
    this.status = status
    this.code = code
  }
}

export interface StoredCustomDriver {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly maxMcpSchemaBytes?: number
}

export interface StoredEngineEntry {
  readonly enabled: boolean
  readonly commandOverride?: string
  readonly defaultMcpServerNames?: readonly string[]
}

export interface AcpEnginesConfigFile {
  readonly version: 1
  readonly engines: Readonly<Record<string, StoredEngineEntry>>
  readonly customDrivers: readonly StoredCustomDriver[]
}

export interface AcpEngineSummary {
  readonly id: string
  readonly displayName: string
  readonly builtin: boolean
  readonly enabled: boolean
  readonly command: string
  readonly commandOverride?: string
  readonly args: readonly string[]
  readonly status: AcpEngineStatus
  readonly commandPath?: string
  readonly version?: string
  readonly versionWarning?: string
  readonly minRecommendedVersion?: string
  readonly lastVerifiedVersion?: string
  readonly installDocsUrl?: string
  readonly installCommandHint?: string
  readonly capabilities?: AcpAgentCapabilities
  readonly maxMcpSchemaBytes?: number
  readonly defaultMcpServerNames?: readonly string[]
  readonly supportsImagePrompt?: boolean
  readonly supportsAudioPrompt?: boolean
  readonly authMethods?: readonly HostEngineAuthMethod[]
  readonly authStatus?: HostEngineAuthStatus
  readonly models?: readonly AcpModelCatalogItem[]
  readonly defaultConfigOptions?: readonly AcpConfigOption[]
  readonly tier?: AcpTierInfo
  readonly quota?: QuotaSnapshot
  readonly quotaRefreshing?: boolean
  readonly quotaCooldownUntilMs?: number
  readonly reason?: string
  readonly verificationUrl?: string
}

export interface AcpQuotaRefreshOptions {
  readonly mode?: 'manual' | 'auto'
  readonly force?: boolean
  readonly bypassAutoCooldown?: boolean
}

export interface AcpQuotaRefreshDriverMeta {
  readonly driverId: string
  readonly quota: QuotaSnapshot | null
  readonly refreshed: boolean
  readonly skippedByCooldown: boolean
  readonly cooldownRemainingMs: number
  readonly cooldownUntilMs?: number
  readonly joinedInFlight?: boolean
  readonly probeKind?: QuotaProbeResult['kind'] | 'acp_protocol' | 'unsupported'
  readonly errorCode?: QuotaErrorCode
  readonly error?: string
}

export interface AcpQuotaRefreshResponse {
  readonly quotas: Readonly<Record<string, QuotaSnapshot | null>>
  readonly engines: readonly AcpEngineSummary[]
  readonly results: Readonly<Record<string, AcpQuotaRefreshDriverMeta>>
  readonly refreshed: boolean
  readonly skippedByCooldown: boolean
  readonly cooldownRemainingMs: number
  readonly quotaRevision: number
  readonly error?: string
}

export interface AcpPendingPermissionView {
  readonly requestId: string
  readonly sessionId: string
  readonly toolCallId?: string
  readonly title?: string
  readonly reason?: string
  readonly command?: string
  readonly diffPreview?: string
  readonly strict?: boolean
  readonly capability?: MetisCapabilityId
  readonly options: readonly { readonly optionId: string; readonly name: string; readonly kind?: string }[]
  readonly createdAtMs: number
}

export interface AcpPendingElicitationView {
  readonly requestId: string
  readonly elicitationId?: string
  readonly sessionId: string
  readonly mode: 'form' | 'url'
  readonly title?: string
  readonly message: string
  readonly url?: string
  readonly urlLocalhost?: boolean
  readonly schema?: AcpElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly createdAtMs: number
}

export interface AcpBroadcastQuotaUpdateEvent {
  readonly kind: 'quota_update'
  readonly snapshot: QuotaSnapshot
  readonly driverId?: string
  readonly displayName?: string
  readonly fetchedAt?: number
  readonly cooldownUntilMs?: number
  readonly tier?: AcpTierInfo
}

export interface AcpQuestionRequestSessionEvent {
  readonly kind: 'question_request'
  readonly sessionId: string
  readonly requestId: string
  readonly elicitationId?: string
  readonly mode: 'form' | 'url'
  readonly title?: string
  readonly message?: string
  readonly prompt?: string
  readonly url?: string
  readonly schema?: AcpElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly source: 'acp'
}

export interface AcpQuestionResolvedSessionEvent {
  readonly kind: 'question_resolved'
  readonly sessionId: string
  readonly requestId: string
  readonly elicitationId?: string
  readonly action?: MetisElicitationAction
  readonly status?: 'resolved' | 'cancelled' | 'declined' | 'completed'
  readonly content?: Readonly<Record<string, unknown>>
  readonly note?: string
}

export interface AcpSystemNoticeSessionEvent {
  readonly kind: 'system_notice'
  readonly sessionId: string
  readonly label: string
  readonly detail: string
  readonly form?: string
  readonly severity?: MetisNoticeSeverity
  readonly title?: string
  readonly code?: string
  readonly actionUrl?: string
}

export interface AcpArtifactUpdateSessionEvent {
  readonly kind: 'artifact_update'
  readonly sessionId: string
  readonly artifacts: readonly MetisSessionArtifact[]
  readonly changedIds?: readonly string[]
}

export interface AcpEnrichedToolCallSnapshot extends AcpToolCallSnapshot {
  readonly originChildSessionId?: string
  readonly delegatedChildSessionId?: string
  readonly cwd?: string
  readonly outputTail?: string
  readonly viewPayload?: MetisToolViewPayload
}

export interface AcpMessageChunkSessionEvent {
  readonly kind: 'message_chunk'
  readonly sessionId: string
  readonly role: 'user' | 'assistant'
  readonly messageId?: string
  readonly text: string
  readonly attachments?: readonly AcpMessageAttachment[]
  readonly contentParts?: readonly MetisPromptContentPart[]
}

export interface AcpToolCallSessionEvent {
  readonly kind: 'tool_call'
  readonly sessionId: string
  readonly tool: AcpEnrichedToolCallSnapshot
}

export interface AcpSubagentSessionEvent {
  readonly kind: 'subagent'
  readonly sessionId: string
  readonly childSessionId?: string
  readonly title?: string | null
  readonly description?: string | null
  readonly cwd?: string | null
  readonly state?: AcpSubagentState | HostSessionState
  readonly stopReason?: string
  readonly errorMessage?: string
  readonly canCancel?: boolean
  readonly source?: AcpSubagentSource
  readonly payload: unknown
}

export type AcpSessionEvent =
  | Exclude<
      NormalizedSessionEvent,
      { readonly kind: 'tool_call' | 'message_chunk' | 'terminal_output' | 'subagent' }
    >
  | AcpMessageChunkSessionEvent
  | AcpToolCallSessionEvent
  | AcpSubagentSessionEvent
  | AcpBroadcastQuotaUpdateEvent
  | AcpQuestionRequestSessionEvent
  | AcpQuestionResolvedSessionEvent
  | AcpSystemNoticeSessionEvent
  | AcpArtifactUpdateSessionEvent

export interface AcpSessionEventEnvelope {
  readonly seq: number
  readonly timestamp: number
  readonly event: AcpSessionEvent
}

export interface AcpSessionSummary {
  readonly sessionId: string
  readonly driverId: string
  readonly driverName?: string
  readonly driverSessionId?: string
  readonly cwd: string
  readonly title?: string
  readonly state: AcpTrackedSessionState
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly archived: boolean
  readonly archivedAtMs?: number
  readonly cwdExists?: boolean
  readonly model?: string
  readonly mode?: string
  readonly permissionMode: HostPermissionMode
  readonly roleId?: string
  readonly roleName?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly sessionGrants?: readonly MetisSessionGrant[]
  readonly thoughtLevel?: string
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly availableCommands: readonly AcpSlashCommand[]
  readonly plan?: MetisPlanSnapshot | null
  readonly tier?: AcpTierInfo
  readonly usage?: AcpUsageSnapshot
  readonly lastTelemetry?: AcpTurnTelemetry
  readonly pendingPermissions: readonly AcpPendingPermissionView[]
  readonly pendingElicitations: readonly AcpPendingElicitationView[]
  readonly capabilities?: AcpAgentCapabilities
  readonly lastSeq: number
  readonly queuedCount?: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly queuePaused?: boolean
  readonly queuePausedReason?: 'host_restart' | 'recovery_failed'
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: AcpSubagentMode
  readonly subagentSource?: AcpSubagentSource
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentCanCancel?: boolean
  readonly subagentTiming?: AcpSubagentTiming
  readonly subagentChildren?: ReadonlyArray<AcpSubagentChildSummary>
  readonly forkedFromSessionId?: string
  readonly forkedAtSeq?: number
  readonly forkedAtCursorId?: string
  readonly latestCursorId?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServerNames?: readonly string[]
  readonly artifactCount?: number
  readonly artifacts?: readonly MetisSessionArtifact[]
}

export interface PersistedQueuedAcpPromptEntry {
  readonly id: string
  readonly previewText: string
  readonly text?: string
  readonly createdAt: number
  readonly idempotencyKey?: string
  readonly workId?: string
}

export interface PersistedAcpSessionFile {
  readonly version: 1
  readonly sessionId: string
  readonly driverId: string
  readonly driverName: string
  readonly cwd: string
  readonly title?: string
  readonly state?: AcpTrackedSessionState
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly archived: boolean
  readonly archivedAtMs?: number
  readonly driverSessionId?: string
  readonly model?: string
  readonly desiredModel?: string
  readonly mode?: string
  readonly permissionMode?: HostPermissionMode
  readonly permissionGrants?: readonly string[]
  readonly roleId?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly thoughtLevel?: string
  readonly protocolVersion?: AcpProtocolVersion
  readonly capabilities?: AcpAgentCapabilities
  readonly configOptions: readonly AcpConfigOption[]
  readonly availableCommands: readonly AcpSlashCommand[]
  readonly plan?: MetisPlanSnapshot | null
  readonly tier?: AcpTierInfo
  readonly usage?: AcpUsageSnapshot
  readonly lastTelemetry?: AcpTurnTelemetry
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: AcpSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentCanCancel?: boolean
  readonly subagentSource?: AcpSubagentSource
  readonly subagentTiming?: AcpSubagentTiming
  readonly subagentChildren?: ReadonlyArray<AcpSubagentChildSummary>
  readonly forkedFromSessionId?: string
  readonly forkedAtSeq?: number
  readonly forkedAtCursorId?: string
  readonly latestCursorId?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServerNames?: readonly string[]
  readonly artifacts?: readonly MetisSessionArtifact[]
  /** Monotonic counter bumped on history-rewriting operations such as rewind. */
  readonly historyRevision?: number
  /** Highest seq affected by coalescing/truncation; cursors below it require a full replay. */
  readonly compactedUpToSeq?: number
  /** Slim persistence format version (`2` = deduplicated & bounded tool_call outputs + compact JSON). */
  readonly slimVersion?: 2
  /** Cached cold-session indicator for whether a user/delegated prompt has been recorded. */
  readonly hasPriorUserMessage?: boolean
  readonly promptQueue?: readonly PersistedQueuedAcpPromptEntry[]
  readonly queuePaused?: boolean
  readonly queuePausedReason?: 'host_restart' | 'recovery_failed'
  readonly interruptedByRestartAtMs?: number
  readonly pendingRestartClosure?: boolean
  readonly nextSeq: number
  readonly events: readonly AcpSessionEventEnvelope[]
}

export interface AcpMemoryDiagnostics {
  readonly persistedLoaded: boolean
  readonly startupLoadDurationMs: number
  readonly startupTotalSessions: number
  readonly startupIndexHits: number
  readonly startupIndexedFromJson: number
  readonly startupSkippedCorrupt: number
  readonly totalTrackedSessions: number
  readonly residentHotSessions: number
  readonly pinnedHotSessions: number
  readonly evictableHotSessions: number
  readonly coldSessions: number
  readonly estimatedHotEventsBytes: number
  readonly budget: {
    readonly maxHotSessionEventsBytes: number
    readonly maxHotSessions: number
    readonly hotIdleTtlMs: number
    readonly maxToolOutputBytes: number
  }
  readonly counters: {
    readonly lazyHydrations: number
    readonly syncFallbackHydrations: number
    readonly lruEvictions: number
    readonly ttlEvictions: number
    readonly evictedEventsBytesTotal: number
    readonly backgroundSlimmedFiles: number
    readonly backgroundSlimmedSavedBytes: number
  }
  readonly processMemory: {
    readonly rssBytes: number
    readonly heapUsedBytes: number
    readonly heapTotalBytes: number
    readonly externalBytes: number
    readonly arrayBuffersBytes: number
  }
  readonly concurrency: AcpConcurrencyDiagnostics
}

export interface ExecCommandResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  readonly code?: number | string
}

export type ExecCommandFn = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
) => Promise<ExecCommandResult>

export interface MetisAcpServiceOptions {
  readonly configFile: string
  readonly metisHome?: string
  readonly sessionsDir?: string
  readonly sharedSpawnCwd?: string
  readonly now?: () => number
  readonly maxConcurrentTurns?: number
  readonly idleTimeoutMs?: number
  readonly execCommand?: ExecCommandFn
  readonly spawnImpl?: AcpSpawnFn
  readonly terminalSpawn?: AcpTerminalSpawnFn
  readonly supervisor?: AcpSupervisor
  readonly authTerminalManager?: AuthTerminalManager
  readonly authTerminalSpawn?: AuthTerminalSpawnFn
  readonly resolveUserShellPath?: () => Promise<string | undefined>
  readonly agyBrainDir?: string
  readonly discoverAgySubagents?: typeof discoverAgySubagents
  readonly readAgySubagentTranscript?: typeof readAgySubagentTranscript
  readonly readAgySubagentTranscriptEntries?: typeof readAgySubagentTranscriptEntries
  /** Optional shared session event bus for long-poll wakeup (created automatically when omitted). */
  readonly eventBus?: SessionEventBus
  /** Optional host-local MCP catalog & secret resolver (defaults to empty provider). */
  readonly mcpCatalogProvider?: HostMcpCatalogProvider
  /** Optional Phase 2A role & baseline registry. */
  readonly roleRegistry?: MetisRoleRegistry
  /** Optional server-owned per-session policy & grants registry. */
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  /** Optional uniform AGY role compiler for `--agent` + PreToolUse hook policy generation. */
  readonly agyRoleCompiler?: AgyRoleCompiler
  /**
   * Optional host project environment resolver (injected ONLY into external stdio MCP specs
   * and non-sidecar ACP command-level `terminal/create` calls; NEVER into ACP engine host processes).
   */
  readonly projectEnvResolver?: ProjectEnvResolver
  /** Optional Phase 2B loopback internal capability bridge for `metis-terminal` / `metis-search`. */
  readonly internalCapabilityBridge?: InternalCapabilityBridge
  /** Optional Phase 2B host terminal service for session task cleanup on archive/delete/reap/dispose. */
  readonly metisTerminalService?: MetisTerminalService
  /** Phase 2B terminal backend mode (`'native'` default for backward-compat unit tests; `'metis-mcp'` in host server). */
  readonly terminalBackend?: AgyBackendMode
  /** Phase 2C delegation backend mode (`'native'` default for backward-compat unit tests; `'metis-mcp'` in host server). */
  readonly delegationBackend?: AgyBackendMode
  /** Optional Phase 2C host configuration service for validating & previewing `metis-config/config_propose`. */
  readonly metisConfigService?: MetisConfigService
  /** Optional unified Agent Skills registry for attaching `metis-skills` MCP. */
  readonly skillRegistry?: MetisSkillRegistry
  /** Optional callback returning the preferred loopback HTTP origin of the host web server. */
  readonly getPreferredLoopbackOrigin?: () => string | undefined
  /** Optional platform override for deterministic unit tests (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Total estimated hot event memory budget in bytes (default 128 MiB; env `METIS_ACP_HOT_EVENTS_MAX_BYTES`). */
  readonly maxHotSessionEventsBytes?: number
  /** Maximum number of evictable idle hot sessions kept resident (default 24; env `METIS_ACP_MAX_HOT_SESSIONS`). */
  readonly maxHotSessions?: number
  /** Idle TTL in ms after which evictable hot session events are reclaimed (default 30 min; env `METIS_ACP_HOT_IDLE_TTL_MS`). */
  readonly hotIdleTtlMs?: number
  /** Maximum byte budget per tool_call output before UTF-8 head/tail truncation (default 256 KiB; env `METIS_ACP_MAX_TOOL_OUTPUT_BYTES`). */
  readonly maxToolOutputBytes?: number
  /** Whether to run low-priority background slimming on legacy oversized cold session files (default true). */
  readonly backgroundSlimmingEnabled?: boolean
  /** Minimum file size in bytes for background slimming of legacy `slim_version < 2` files (default 256 KiB). */
  readonly backgroundSlimmingMinBytes?: number
  /** Initial delay in ms before starting background slimming after startup load (default 15_000). */
  readonly backgroundSlimmingInitialDelayMs?: number
  /** Interval in ms between individual background slimming steps (default 1_000). */
  readonly backgroundSlimmingIntervalMs?: number
  /** Optional injectable async session file reader for deterministic concurrency tests. */
  readonly readSessionFile?: (filePath: string) => Promise<string>
  /**
   * Startup delay in ms before silently warming up cached quotas for enabled
   * quota-capable engines (default 1_500; pass `null` or `< 0` to disable).
   */
  readonly startupQuotaWarmupDelayMs?: number | null
  readonly probeClient?: (
    driver: AcpEngineDriver,
    commandOverride?: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{
    readonly capabilities: AcpAgentCapabilities
    readonly authMethods: readonly AcpAuthMethod[]
  }>
}

interface EngineRuntimeCache {
  status: AcpEngineStatus
  commandPath?: string
  version?: string
  versionWarning?: string
  capabilities?: AcpAgentCapabilities
  authMethods?: readonly AcpAuthMethod[]
  authStatus?: HostEngineAuthStatus
  models?: readonly AcpModelCatalogItem[]
  modelsFromCliProbe?: boolean
  defaultConfigOptions?: readonly AcpConfigOption[]
  sessionOptionsProbed?: boolean
  tier?: AcpTierInfo
  quota?: QuotaSnapshot
  quotaFetchedAtMs?: number
  quotaStatus?: QuotaSnapshotStatus
  quotaErrorCode?: QuotaErrorCode
  quotaErrorMessage?: string
  quotaSource?: QuotaSourceKind
  reason?: string
  verificationUrl?: string
}

interface CapabilityApprovalTicketRef {
  readonly server: InternalCapabilityServerName
  readonly tool: string
  readonly argsDigest: string
}

interface ActiveMcpTerminalCallEntry {
  readonly toolCallId: string
  command?: string
  readonly startedAt: number
  taskId?: string
}

interface PendingPermissionEntry {
  readonly view: AcpPendingPermissionView
  readonly grantKey?: string
  readonly strict?: boolean
  readonly policyDecision: ApprovalTicketLevel
  readonly capability?: MetisCapabilityId
  readonly scopeKey?: string
  readonly grantLabel?: string
  readonly grantMatch?: MetisPermissionRuleMatch
  readonly roleManaged?: boolean
  readonly capabilityTicket?: CapabilityApprovalTicketRef
  readonly resolve: (response: AcpPermissionResponse) => void
}

interface PendingElicitationEntry {
  readonly view: AcpPendingElicitationView
  readonly elicitationId?: string
  readonly resolve: (response: AcpElicitationResponse) => void
  resolved: boolean
}

interface TrackedTerminalOutputSnapshot {
  readonly output: string
  readonly truncated: boolean
  readonly exitStatus?: AcpTerminalExitStatus
}

export interface AcpPromptExecutionContextNotice {
  readonly label: string
  readonly detail: string
  readonly kind: WorkExecutionContextKind
}

export interface AcpPromptInternalOptions {
  readonly initialDelegatedPromptAuthorized?: boolean
  readonly promptOrigin?: 'user' | 'delegation_wakeup' | 'system_execution'
  readonly wakeupDisplayText?: string
  readonly wakeupSenderSessionId?: string
  readonly wirePrefixText?: string
  readonly executionContextWireText?: string
  readonly wrapUserMessageEnvelope?: boolean
  readonly executionContextNotice?: AcpPromptExecutionContextNotice
  readonly onAsyncFailure?: () => void
}

interface QueuedAcpPromptEntry {
  readonly id: string
  readonly createdAtMs: number
  previewText: string
  params: {
    readonly sessionId: string
    readonly text?: string
    readonly blocks?: readonly AcpPromptBlock[]
    readonly contentParts?: readonly MetisPromptContentPart[]
    readonly idempotencyKey?: string
  }
  readonly internalOpts?: AcpPromptInternalOptions
}

interface TrackedSession {
  readonly sessionId: string
  readonly driverId: string
  driverName: string
  cwd: string
  title?: string
  state: AcpTrackedSessionState
  readonly createdAtMs: number
  lastActivityMs: number
  archived: boolean
  archivedAtMs?: number
  driverSessionId?: string
  model?: string
  desiredModel?: string
  mode?: string
  permissionMode?: HostPermissionMode
  permissionGrants?: Set<string>
  roleId?: string
  onAsk?: MetisOnAskPolicy
  isDelegatedTurn?: boolean
  /** In-memory only: tracks whether a Metis-delegated one-shot child already consumed its initial prompt. */
  delegatedInitialPromptConsumed?: boolean
  /** In-memory only: optional handoff context appended via `_meta.antigravity.systemPrompt.append`. */
  systemPromptAppend?: string
  /** Optional bound Work OS item ID (compact; never stores raw context body). */
  workId?: string
  /** In-memory only: delegation depth metadata for Prompt Stack & MCP gating. */
  delegationDepth?: number
  effectiveMaxDepth?: number
  parentRoleId?: string
  parentRoleName?: string
  /** In-memory only: role/boundary preamble prepended once on first user turn for non-AGY external ACP drivers. */
  pendingInitialRolePrompt?: string
  thoughtLevel?: string
  protocolVersion?: AcpProtocolVersion
  capabilities?: AcpAgentCapabilities
  isWorktree?: boolean
  mainRepoRoot?: string
  branch?: string
  configOptions: readonly AcpConfigOption[]
  availableCommands: readonly AcpSlashCommand[]
  plan: MetisPlanSnapshot | null
  tier?: AcpTierInfo
  usage?: AcpUsageSnapshot
  lastTelemetry?: AcpTurnTelemetry
  origin?: HostSessionOrigin
  parentSessionId?: string
  subagentMode?: AcpSubagentMode
  subagentLabel?: string
  subagentName?: string
  subagentCanCancel?: boolean
  subagentSource?: AcpSubagentSource
  subagentTiming?: AcpSubagentTiming
  subagentChildren?: AcpSubagentChildSummary[]
  forkedFromSessionId?: string
  forkedAtSeq?: number
  forkedAtCursorId?: string
  latestCursorId?: string
  additionalDirectories?: readonly string[]
  mcpServerNames?: readonly string[]
  /** In-memory only: inline MCP specs passed at session create/fork; NEVER persisted or exposed (ADR 0011). */
  inlineMcpServers?: readonly AcpMcpServerSpec[]
  /** In-memory only: canonical built-in Metis MCP server names attached on the active launch/resume/fork. */
  attachedBuiltinMcpServers?: readonly string[]
  artifacts?: readonly MetisSessionArtifact[]
  persistedFileName: string
  eventsLoaded: boolean
  hasPriorUserMessage: boolean
  persistedEventCount: number
  persistedCompactedUpToSeq: number
  estimatedEventsBytes: number
  lastEventsAccessMs: number
  eventsPinCount: number
  eventsDirty: boolean
  eventsDirtyWhileCold: boolean
  mutationEpoch: number
  readonly events: AcpSessionEventEnvelope[]
  nextSeq: number
  compactedUpToSeq: number
  historyRevision: number
  activePrompts: number
  /** In-memory only: count of Metis-initiated `setConfigOption` calls currently in flight. */
  applyingConfigCount: number
  /** In-memory only: guards against concurrent unsolicited-drift reassertion loops. */
  reassertingModel?: boolean
  /** In-memory only: timestamp of last unsolicited-drift model reassertion (cooldown window). */
  lastModelReassertAtMs?: number
  promptDispatchInFlight?: boolean
  activeLaunchAbort?: AbortController
  readonly promptQueue: QueuedAcpPromptEntry[]
  queuePaused?: boolean
  queuePausedReason?: 'host_restart' | 'recovery_failed'
  wasInterruptedByRestart?: boolean
  interruptedByRestartAtMs?: number
  pendingRestartClosure?: boolean
  pendingTranscriptRecoveryDigest?: boolean
  readonly pendingPermissions: Map<string, PendingPermissionEntry>
  readonly pendingElicitations: Map<string, PendingElicitationEntry>
  readonly compactionSummaryBuffers: Map<string, string>
  readonly terminalToToolCallId: Map<string, string>
  readonly latestTerminalOutputs: Map<string, TrackedTerminalOutputSnapshot>
}

interface AgyChildHydrationState {
  lastHydratedAtMs: number
  lastFileMtimeMs?: number
  lastFileSize?: number
  settledHydrated: boolean
  emittedCounts: Map<string, number>
}

interface DriverQuotaProbeOutcome {
  readonly quota: QuotaSnapshot | null
  readonly probeKind: QuotaProbeResult['kind'] | 'acp_protocol' | 'unsupported'
  readonly errorCode?: QuotaErrorCode
  readonly error?: string
}

const IN_MEMORY_COMPACT_THRESHOLD = 4_000
const MAX_BUFFERED_EVENTS_PER_SESSION = 20_000
const SESSION_FLUSH_DEBOUNCE_MS = 150
const DEFAULT_MAX_HOT_SESSION_EVENTS_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_HOT_SESSIONS = 24
const DEFAULT_HOT_IDLE_TTL_MS = 30 * 60 * 1000
const DEFAULT_BACKGROUND_SLIMMING_MIN_BYTES = 256 * 1024
const DEFAULT_BACKGROUND_SLIMMING_INITIAL_DELAY_MS = 15_000
const DEFAULT_BACKGROUND_SLIMMING_INTERVAL_MS = 1_000
const STARTUP_INDEX_STAT_CONCURRENCY = 16
const STARTUP_INDEX_JSON_CONCURRENCY = 4
const MODEL_DRIFT_REASSERT_COOLDOWN_MS = 15_000
const STARTUP_INDEX_UPSERT_BATCH_SIZE = 32
const BACKGROUND_SLIMMING_CANDIDATE_LIMIT = 16
const BACKGROUND_SLIMMING_MAX_RENAME_RETRIES = 2

function resolveBudgetOption(
  explicit: number | undefined,
  envKey: string,
  fallback: number,
  minValue: number,
  allowInfinity = false,
): number {
  if (explicit !== undefined) {
    if (allowInfinity && explicit === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY
    }
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= minValue) {
      return Math.floor(explicit)
    }
    console.warn(
      `[metis-acp] invalid ${envKey} option (${String(explicit)}); falling back to ${fallback}`,
    )
    return fallback
  }
  const rawEnv = process.env[envKey]
  if (rawEnv === undefined || rawEnv.trim().length === 0) {
    return fallback
  }
  const parsed = Number(rawEnv.trim())
  if (!Number.isFinite(parsed) || parsed < minValue) {
    console.warn(
      `[metis-acp] invalid ${envKey} (${JSON.stringify(rawEnv)}); falling back to ${fallback}`,
    )
    return fallback
  }
  return Math.floor(parsed)
}

function isPriorUserMessageEvent(env: AcpSessionEventEnvelope): boolean {
  return (
    (env.event.kind === 'message_chunk' && env.event.role === 'user') ||
    (env.event.kind === 'session_message' && env.event.role === 'delegated_task')
  )
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolveImmediate) => {
    setImmediate(resolveImmediate)
  })
}
const DEFAULT_PROBE_TIMEOUT_MS = 15_000
const AUTO_QUOTA_COOLDOWN_MS = 3 * 60 * 1000
const LOW_QUOTA_AUTO_COOLDOWN_MS = 60 * 1000
const MANUAL_QUOTA_COOLDOWN_MS = 15 * 1000
const DEFAULT_STARTUP_QUOTA_WARMUP_DELAY_MS = 1_500
const QUOTA_RESET_GRACE_MS = 5 * 1000
const AGY_PARENT_SYNC_ACTIVE_THROTTLE_MS = 750
const AGY_PARENT_SYNC_IDLE_THROTTLE_MS = 2_000
const AGY_LIST_RECENT_WINDOW_MS = 10 * 60 * 1000
const AGY_CHILD_HYDRATE_THROTTLE_MS = 500
const MAX_NOTICE_TITLE_CHARS = 240
const MAX_NOTICE_CODE_CHARS = 120
const MAX_NOTICE_MESSAGE_CHARS = 2_000
const MAX_COMPACTION_SUMMARY_BYTES = 16 * 1024
const MAX_COMPACTION_BUFFER_ENTRIES = 16
const MAX_TRACKED_TERMINALS_PER_SESSION = 32
const ACTIVE_COMPACTION_BUFFER_KEY = '__active__'

// eslint-disable-next-line no-control-regex -- intentionally stripping terminal escape sequences and control characters
const NOTICE_ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex -- intentionally stripping control characters
const SINGLE_LINE_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g
// eslint-disable-next-line no-control-regex -- intentionally stripping non-whitespace control characters
const MULTILINE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

const QUOTA_OR_AUTH_ERROR_PATTERN =
  /quota|rate[\s_-]*limit|resource[\s_-]*exhausted|too\s+many\s+requests|\b429\b|limit\s+(?:exceeded|reached)|exhausted|auth(?:entication|orization)?[\s_-]*(?:required|failed|expired)|unauthenticated|unauthorized|not\s+logged\s+in|please\s+sign\s+in|\b401\b|token\s+expired/i

function isQuotaOrAuthErrorPayload(error: {
  readonly code?: number
  readonly message?: string
}): boolean {
  if (error.code === -32000 || error.code === 401 || error.code === 429) return true
  if (typeof error.message === 'string' && QUOTA_OR_AUTH_ERROR_PATTERN.test(error.message)) {
    return true
  }
  return false
}

function isQuotaOrAuthError(err: unknown): boolean {
  if (err instanceof JsonRpcError) {
    return isQuotaOrAuthErrorPayload({ code: err.code, message: err.message })
  }
  if (err instanceof Error) {
    return QUOTA_OR_AUTH_ERROR_PATTERN.test(err.message)
  }
  if (typeof err === 'string') {
    return QUOTA_OR_AUTH_ERROR_PATTERN.test(err)
  }
  return false
}

function isLowQuotaSnapshot(snapshot: QuotaSnapshot | undefined): boolean {
  if (!snapshot) return false
  for (const pool of snapshot.pools) {
    if (pool.informational) continue
    if (pool.state === 'exhausted') return true
    for (const meter of pool.meters) {
      if (meter.status === 'warning' || meter.status === 'exceeded') return true
      if (meter.usedPercent !== undefined && meter.usedPercent >= 80) return true
      if (meter.remainingPercent !== undefined && meter.remainingPercent <= 20) return true
    }
  }
  return false
}

function hasCrossedResetBoundary(snapshot: QuotaSnapshot | undefined, nowMs: number): boolean {
  if (!snapshot) return false
  for (const pool of snapshot.pools) {
    for (const meter of pool.meters) {
      if (!meter.resetsAt) continue
      const resetMs = Date.parse(meter.resetsAt)
      if (
        Number.isFinite(resetMs) &&
        snapshot.capturedAtMs < resetMs &&
        nowMs > resetMs + QUOTA_RESET_GRACE_MS
      ) {
        return true
      }
    }
  }
  return false
}

const UUID_PREFIXED_TOOL_CALL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i
const DELEGATED_CHILD_ID_TEXT_RE =
  /(?:conversation[_-]?id|child[_-]?session[_-]?id|subagent[_-]?session[_-]?id|session[_-]?id)["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|acp-[^\s"'`},]+)/i

function extractDelegatedChildIdFromValue(
  value: unknown,
  ownDriverSessionId: string | undefined,
): string | undefined {
  const isDistinct = (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined
    const trimmed = candidate.trim()
    if (!trimmed) return undefined
    if (ownDriverSessionId && trimmed.toLowerCase() === ownDriverSessionId.toLowerCase()) {
      return undefined
    }
    return trimmed
  }

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        const fromJson = extractDelegatedChildIdFromValue(parsed, ownDriverSessionId)
        if (fromJson) return fromJson
      } catch {
        // Fall through to regex extraction.
      }
    }
    const match = DELEGATED_CHILD_ID_TEXT_RE.exec(trimmed)
    return isDistinct(match?.[1])
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractDelegatedChildIdFromValue(item, ownDriverSessionId)
      if (found) return found
    }
    return undefined
  }

  if (isRec(value)) {
    for (const key of [
      'conversationId',
      'conversation_id',
      'childSessionId',
      'child_session_id',
      'subagentSessionId',
      'subagent_session_id',
      'sessionId',
      'session_id',
    ] as const) {
      const candidate = isDistinct(optStr(value[key]))
      if (candidate) return candidate
    }
    if (typeof value.text === 'string') {
      const fromText = extractDelegatedChildIdFromValue(value.text, ownDriverSessionId)
      if (fromText) return fromText
    }
    if (value.content !== undefined) {
      const fromContent = extractDelegatedChildIdFromValue(value.content, ownDriverSessionId)
      if (fromContent) return fromContent
    }
    if (value.output !== undefined) {
      const fromOutput = extractDelegatedChildIdFromValue(value.output, ownDriverSessionId)
      if (fromOutput) return fromOutput
    }
  }

  return undefined
}

function extractDelegatedChildIdFromToolOutput(
  tool: AcpEnrichedToolCallSnapshot,
  ownDriverSessionId?: string,
): string | undefined {
  return (
    extractDelegatedChildIdFromValue(tool.rawOutput, ownDriverSessionId) ??
    extractDelegatedChildIdFromValue(tool.textContent, ownDriverSessionId) ??
    extractDelegatedChildIdFromValue(tool.content, ownDriverSessionId)
  )
}

function mergeToolCallSnapshots(
  prev: AcpEnrichedToolCallSnapshot,
  next: AcpEnrichedToolCallSnapshot,
): AcpEnrichedToolCallSnapshot {
  const mergedRefs =
    next.referencedSessionIds && next.referencedSessionIds.length > 0
      ? next.referencedSessionIds
      : prev.referencedSessionIds
  const mergedTerminalIds =
    next.terminalIds && next.terminalIds.length > 0
      ? next.terminalIds
      : prev.terminalIds
  const effectiveStatus = next.status ?? prev.status
  const isTerminalStatus =
    effectiveStatus === 'completed' ||
    effectiveStatus === 'failed' ||
    effectiveStatus === 'cancelled'
  const mergedStreaming = isTerminalStatus
    ? (next.streaming === false || prev.streaming !== undefined ? false : undefined)
    : next.streaming !== undefined
      ? next.streaming
      : prev.streaming
  const mergedTruncated =
    next.truncated !== undefined ? next.truncated : prev.truncated
  const mergedOriginDriverId =
    next.originChildDriverSessionId ?? prev.originChildDriverSessionId
  const mergedOriginSessionId =
    next.originChildSessionId ?? prev.originChildSessionId
  const isChildOriginated = Boolean(mergedOriginDriverId || mergedOriginSessionId)
  const mergedDelegatedSessionId = isChildOriginated
    ? undefined
    : (next.delegatedChildSessionId ?? prev.delegatedChildSessionId)
  const mergedIsSubagentTool = isChildOriginated
    ? false
    : next.isSubagentTool !== undefined
      ? next.isSubagentTool
      : prev.isSubagentTool
  const base: Record<string, unknown> = {
    ...prev,
    ...next,
  }
  if (isChildOriginated) {
    delete base.delegatedChildSessionId
  }
  if (next.rawOutput !== undefined && next.viewPayload === undefined) {
    delete base.viewPayload
  }
  const prevContentIsPlainText = extractPlainTextOnlyToolContent(prev.content) !== undefined
  const dropPrevTextContent = next.rawOutput !== undefined && next.textContent === undefined
  const dropPrevOutputTail =
    (next.rawOutput !== undefined || next.textContent !== undefined) &&
    next.outputTail === undefined
  const dropPrevContent =
    (next.rawOutput !== undefined || next.textContent !== undefined) &&
    next.content === undefined &&
    prevContentIsPlainText
  if (dropPrevTextContent) {
    delete base.textContent
  }
  if (dropPrevOutputTail) {
    delete base.outputTail
  }
  if (dropPrevContent) {
    delete base.content
  }
  return {
    ...(base as unknown as AcpEnrichedToolCallSnapshot),
    toolCallId: next.toolCallId,
    ...(next.name ?? prev.name ? { name: next.name ?? prev.name } : {}),
    ...(next.title || prev.title ? { title: next.title || prev.title } : {}),
    ...(next.kind ?? prev.kind ? { kind: next.kind ?? prev.kind } : {}),
    ...(next.status ?? prev.status ? { status: next.status ?? prev.status } : {}),
    ...(next.rawInput !== undefined
      ? { rawInput: next.rawInput }
      : prev.rawInput !== undefined
        ? { rawInput: prev.rawInput }
        : {}),
    ...(next.rawOutput !== undefined
      ? { rawOutput: next.rawOutput }
      : prev.rawOutput !== undefined
        ? { rawOutput: prev.rawOutput }
        : {}),
    ...(next.content !== undefined
      ? { content: next.content }
      : !dropPrevContent && prev.content !== undefined
        ? { content: prev.content }
        : {}),
    ...(next.locations !== undefined
      ? { locations: next.locations }
      : prev.locations !== undefined
        ? { locations: prev.locations }
        : {}),
    ...(next.parentToolCallId ?? prev.parentToolCallId
      ? { parentToolCallId: next.parentToolCallId ?? prev.parentToolCallId }
      : {}),
    ...(mergedRefs ? { referencedSessionIds: mergedRefs } : {}),
    ...(mergedTerminalIds ? { terminalIds: mergedTerminalIds } : {}),
    ...(next.textContent !== undefined
      ? { textContent: next.textContent }
      : !dropPrevTextContent && prev.textContent !== undefined
        ? { textContent: prev.textContent }
        : {}),
    ...(mergedStreaming !== undefined ? { streaming: mergedStreaming } : {}),
    ...(mergedTruncated !== undefined ? { truncated: mergedTruncated } : {}),
    ...(next.durationMs !== undefined
      ? { durationMs: next.durationMs }
      : prev.durationMs !== undefined
        ? { durationMs: prev.durationMs }
        : {}),
    ...(next.exitCode !== undefined
      ? { exitCode: next.exitCode }
      : prev.exitCode !== undefined
        ? { exitCode: prev.exitCode }
        : {}),
    ...(mergedOriginDriverId ? { originChildDriverSessionId: mergedOriginDriverId } : {}),
    ...(mergedOriginSessionId ? { originChildSessionId: mergedOriginSessionId } : {}),
    ...(mergedDelegatedSessionId ? { delegatedChildSessionId: mergedDelegatedSessionId } : {}),
    ...(mergedIsSubagentTool !== undefined ? { isSubagentTool: mergedIsSubagentTool } : {}),
  }
}

function sanitizeSingleLineText(raw: string | undefined, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(NOTICE_ANSI_ESCAPE_RE, '')
    .replace(SINGLE_LINE_CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
}

function sanitizeMultilineText(raw: string | undefined, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(NOTICE_ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_CHAR_RE, '')
    .trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let endIdx = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    endIdx += ch.length
  }
  return text.slice(0, endIdx)
}

function sanitizeCompactionSummaryText(raw: string | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  const cleaned = raw
    .replace(NOTICE_ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_CHAR_RE, '')
  return truncateToUtf8Bytes(cleaned, MAX_COMPACTION_SUMMARY_BYTES)
}

function appendCompactionSummaryChunk(
  buffers: Map<string, string>,
  key: string,
  rawChunk: string,
): void {
  const chunk = rawChunk
    .replace(NOTICE_ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_CHAR_RE, '')
  if (chunk.length === 0) return
  if (!buffers.has(key) && buffers.size >= MAX_COMPACTION_BUFFER_ENTRIES) {
    const oldestKey = buffers.keys().next().value
    if (oldestKey !== undefined) {
      buffers.delete(oldestKey)
    }
  }
  const existing = buffers.get(key) ?? ''
  const existingBytes = Buffer.byteLength(existing, 'utf8')
  if (existingBytes >= MAX_COMPACTION_SUMMARY_BYTES) return
  const remainingBytes = MAX_COMPACTION_SUMMARY_BYTES - existingBytes
  const piece = truncateToUtf8Bytes(chunk, remainingBytes)
  if (piece.length > 0) {
    buffers.set(key, `${existing}${piece}`)
  }
}

function combineCompactionSummaries(
  buffered: string | undefined,
  explicit: string | undefined,
): string | undefined {
  const cleanBuffered = sanitizeCompactionSummaryText(buffered).trim()
  const cleanExplicit = sanitizeCompactionSummaryText(explicit).trim()
  if (!cleanBuffered && !cleanExplicit) return undefined
  if (!cleanBuffered) return cleanExplicit
  if (!cleanExplicit) return cleanBuffered
  if (cleanExplicit === cleanBuffered || cleanExplicit.includes(cleanBuffered)) {
    return cleanExplicit
  }
  if (cleanBuffered.includes(cleanExplicit)) {
    return cleanBuffered
  }
  return truncateToUtf8Bytes(`${cleanBuffered}\n${cleanExplicit}`, MAX_COMPACTION_SUMMARY_BYTES)
}

function mergeUsageSnapshots(
  prev: AcpUsageSnapshot | undefined,
  next: AcpUsageSnapshot | undefined,
): AcpUsageSnapshot {
  const merged: Record<string, unknown> = {}
  const applyDefined = (src: AcpUsageSnapshot | undefined): void => {
    if (!src) return
    if (typeof src.contextUsedTokens === 'number' && Number.isFinite(src.contextUsedTokens)) {
      merged.contextUsedTokens = src.contextUsedTokens
    }
    if (typeof src.contextWindowTokens === 'number' && Number.isFinite(src.contextWindowTokens)) {
      merged.contextWindowTokens = src.contextWindowTokens
    }
    if (typeof src.inputTokens === 'number' && Number.isFinite(src.inputTokens)) {
      merged.inputTokens = src.inputTokens
    }
    if (typeof src.outputTokens === 'number' && Number.isFinite(src.outputTokens)) {
      merged.outputTokens = src.outputTokens
    }
    if (typeof src.cachedReadTokens === 'number' && Number.isFinite(src.cachedReadTokens)) {
      merged.cachedReadTokens = src.cachedReadTokens
    }
    if (typeof src.cachedWriteTokens === 'number' && Number.isFinite(src.cachedWriteTokens)) {
      merged.cachedWriteTokens = src.cachedWriteTokens
    }
    if (typeof src.thoughtTokens === 'number' && Number.isFinite(src.thoughtTokens)) {
      merged.thoughtTokens = src.thoughtTokens
    }
    if (typeof src.totalTokens === 'number' && Number.isFinite(src.totalTokens)) {
      merged.totalTokens = src.totalTokens
    }
    if (typeof src.model === 'string' && src.model.trim().length > 0) {
      merged.model = src.model.trim()
    }
    if (typeof src.costUsd === 'number' && Number.isFinite(src.costUsd)) {
      merged.costUsd = src.costUsd
    }
    if (typeof src.costCurrency === 'string') {
      const normalizedCurrency = src.costCurrency.trim().toUpperCase()
      if (normalizedCurrency.length > 0) {
        merged.costCurrency = normalizedCurrency
      } else {
        delete merged.costCurrency
      }
    }
  }

  applyDefined(prev)
  applyDefined(next)

  const nextCurrency =
    typeof next?.costCurrency === 'string' && next.costCurrency.trim().length > 0
      ? next.costCurrency.trim().toUpperCase()
      : undefined
  const nextHasUsd = typeof next?.costUsd === 'number' && Number.isFinite(next.costUsd)

  if (nextCurrency !== undefined && nextCurrency !== 'USD') {
    delete merged.costUsd
  } else if (
    nextCurrency === undefined &&
    nextHasUsd &&
    typeof merged.costCurrency === 'string' &&
    merged.costCurrency !== 'USD'
  ) {
    delete merged.costCurrency
  } else if (typeof merged.costCurrency === 'string' && merged.costCurrency !== 'USD') {
    delete merged.costUsd
  }

  return merged as AcpUsageSnapshot
}

/**
 * Coalesce consecutive streaming token chunks (`thought_chunk`, assistant
 * `message_chunk`, chunked `session_message`), redundant `tool_call` progress
 * updates for the same `toolCallId`, and back-to-back `usage` snapshots into
 * compact envelopes while preserving chronological order and strictly monotonic
 * `seq` numbers. Prevents multi-turn sessions from losing earlier turns to raw
 * chunk buffer caps.
 */
export function coalesceSessionEvents(
  events: readonly AcpSessionEventEnvelope[],
  maxToolOutputBytes = DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
  opts?: { readonly deduplicate?: boolean },
): AcpSessionEventEnvelope[] {
  const out: AcpSessionEventEnvelope[] = []
  const lastToolCallIndexByKey = new Map<string, number>()
  const removedIndices = new Set<number>()

  for (const env of events) {
    const ev = env.event
    const prev = out[out.length - 1]
    if (prev) {
      const prevEv = prev.event
      if (
        ev.kind === 'thought_chunk' &&
        prevEv.kind === 'thought_chunk' &&
        ev.sessionId === prevEv.sessionId &&
        ev.messageId === prevEv.messageId
      ) {
        out[out.length - 1] = {
          seq: env.seq,
          timestamp: Math.min(prev.timestamp, env.timestamp),
          event: {
            ...prevEv,
            text: `${prevEv.text}${ev.text}`,
          },
        }
        continue
      }
      if (
        ev.kind === 'message_chunk' &&
        prevEv.kind === 'message_chunk' &&
        ev.role === 'assistant' &&
        prevEv.role === 'assistant' &&
        ev.sessionId === prevEv.sessionId &&
        ev.messageId === prevEv.messageId
      ) {
        out[out.length - 1] = {
          seq: env.seq,
          timestamp: Math.min(prev.timestamp, env.timestamp),
          event: {
            ...prevEv,
            text: `${prevEv.text}${ev.text}`,
          },
        }
        continue
      }
      if (
        ev.kind === 'session_message' &&
        prevEv.kind === 'session_message' &&
        ev.isChunk === true &&
        prevEv.isChunk === true &&
        ev.sessionId === prevEv.sessionId &&
        ev.role === prevEv.role &&
        ev.messageId === prevEv.messageId
      ) {
        out[out.length - 1] = {
          seq: env.seq,
          timestamp: Math.min(prev.timestamp, env.timestamp),
          event: {
            ...prevEv,
            text: `${prevEv.text}${ev.text}`,
          },
        }
        continue
      }
      if (
        ev.kind === 'usage' &&
        prevEv.kind === 'usage' &&
        ev.sessionId === prevEv.sessionId
      ) {
        out[out.length - 1] = {
          seq: env.seq,
          timestamp: env.timestamp,
          event: {
            ...ev,
            usage: mergeUsageSnapshots(prevEv.usage, ev.usage),
          },
        }
        continue
      }
    }

    if (ev.kind === 'tool_call') {
      // Collapse duplicate/progress snapshots for the same toolCallId even when
      // message_chunk / thought_chunk / usage events interleaved between them
      // (or when synthetic events carry the Metis sessionId while raw driver
      // events carry the driverSessionId), keeping the merged snapshot at the
      // latest seq so seq remains strictly monotonic.
      const toolKey = ev.tool.toolCallId
      const matchIdx = lastToolCallIndexByKey.get(toolKey)
      if (matchIdx !== undefined) {
        const prior = out[matchIdx]
        if (prior && prior.event.kind === 'tool_call') {
          const mergedTool = mergeToolCallSnapshots(prior.event.tool, ev.tool)
          const mergedEnv: AcpSessionEventEnvelope = {
            seq: env.seq,
            timestamp: Math.min(prior.timestamp, env.timestamp),
            event: {
              ...ev,
              tool: mergedTool,
            },
          }
          if (matchIdx === out.length - 1) {
            out[matchIdx] = mergedEnv
          } else {
            removedIndices.add(matchIdx)
            out.push(mergedEnv)
            lastToolCallIndexByKey.set(toolKey, out.length - 1)
          }
          continue
        }
      }
      out.push(env)
      lastToolCallIndexByKey.set(toolKey, out.length - 1)
      continue
    }

    out.push(env)
  }

  const compacted = removedIndices.size > 0 ? out.filter((_, idx) => !removedIndices.has(idx)) : out
  const deduplicate = opts?.deduplicate ?? true
  return compacted.map((env) =>
    env.event.kind === 'tool_call'
      ? slimSessionEventEnvelope(env, { maxOutputBytes: maxToolOutputBytes, deduplicate })
      : env,
  )
}

function findLastCursorId(events: readonly AcpSessionEventEnvelope[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]?.event
    if (ev?.kind === 'cursor_update') {
      const id = optStr(ev.cursorId)
      if (id) return id
    }
  }
  return undefined
}

function findRewindBoundaryIndex(
  events: readonly AcpSessionEventEnvelope[],
  cursorId: string | undefined,
  messageId: string | undefined,
): number {
  if (cursorId) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]?.event
      if (ev?.kind === 'cursor_update' && ev.cursorId === cursorId) {
        return i
      }
    }
  }
  if (messageId) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]?.event
      if (ev?.kind === 'cursor_update' && ev.messageId === messageId) {
        return i
      }
    }
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]?.event
      if (
        (ev?.kind === 'message_chunk' || ev?.kind === 'session_message') &&
        ev.messageId === messageId
      ) {
        return i
      }
    }
  }
  return -1
}

function resolveUserShellPath(): Promise<string | undefined> {
  return resolveHostUserShellPath()
}

function defaultExecCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<ExecCommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      [...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        ...(env ? { env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as NodeJS.ErrnoException & { status?: number; killed?: boolean }
          resolvePromise({
            ok: false,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : error.message,
            code: err.code ?? (err.killed ? 'ETIMEDOUT' : err.status),
          })
          return
        }
        resolvePromise({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          code: 0,
        })
      },
    )
  })
}

export function normalizeAcpDriverId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('acp:')) {
    return trimmed.slice('acp:'.length).trim()
  }
  return trimmed
}

function normalizeMcpServerNames(names: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(names) || names.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of names) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeAdditionalDirectories(
  dirs: readonly string[] | undefined,
  resolvedCwd: string,
): readonly string[] {
  if (!Array.isArray(dirs) || dirs.length === 0) return []
  const normalizedCwd = resolve(resolvedCwd)
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of dirs) {
    if (typeof raw !== 'string') continue
    const expanded = expandHostCwd(raw)
    if (!expanded) continue
    const normalizedDir = resolve(expanded)
    if (expanded === resolvedCwd || normalizedDir === normalizedCwd) continue
    if (seen.has(normalizedDir)) continue
    seen.add(normalizedDir)
    out.push(expanded)
  }
  return out
}

function cloneAcpMcpServerSpecs(
  specs: readonly AcpMcpServerSpec[],
): readonly AcpMcpServerSpec[] {
  return specs.map((spec): AcpMcpServerSpec => {
    if (spec.transport === 'http') {
      return {
        transport: 'http',
        name: spec.name,
        url: spec.url,
        ...(spec.headers
          ? { headers: spec.headers.map((h) => ({ name: h.name, value: h.value })) }
          : {}),
        ...(spec.estimatedSchemaBytes !== undefined
          ? { estimatedSchemaBytes: spec.estimatedSchemaBytes }
          : {}),
      }
    }
    return {
      ...(spec.transport ? { transport: spec.transport } : {}),
      name: spec.name,
      command: spec.command,
      ...(spec.args ? { args: [...spec.args] } : {}),
      ...(spec.env ? { env: spec.env.map((e) => ({ name: e.name, value: e.value })) } : {}),
      ...(spec.estimatedSchemaBytes !== undefined
        ? { estimatedSchemaBytes: spec.estimatedSchemaBytes }
        : {}),
    }
  })
}

function filterMcpSpecsByCapabilities(
  specs: readonly AcpMcpServerSpec[],
  capabilities?: AcpAgentCapabilities,
): readonly AcpMcpServerSpec[] {
  if (!capabilities || specs.length === 0) return specs
  return specs.filter((spec) => {
    if (spec.transport === 'http') {
      return capabilities.supportsHttpMcp !== false
    }
    return capabilities.supportsStdioMcp !== false
  })
}

const MAX_PENDING_MCP_TERMINAL_CHUNKS_PER_SESSION = 16
const PENDING_MCP_TERMINAL_CHUNK_TTL_MS = 30_000
const MAX_DETACHED_MCP_TERMINAL_TASK_IDS_PER_SESSION = 128
const BUILTIN_TERMINAL_MCP_RESERVED_SCHEMA_BYTES = 2_850
const BUILTIN_DELEGATION_MCP_RESERVED_SCHEMA_BYTES = 2_650
const BUILTIN_ALL_CAPABILITY_MCP_RESERVED_SCHEMA_BYTES = 5_500
const PARAMETERLESS_CAPABILITY_TOOLS: ReadonlySet<string> = new Set([
  'metis-terminal/task_list',
  'metis-agents/agent_status',
])

function isBuiltinMetisMcpSpec(spec: AcpMcpServerSpec): boolean {
  const lowerName = spec.name.trim().toLowerCase()
  if (
    lowerName === 'metis-work' ||
    lowerName === 'metis_work' ||
    isMetisTerminalMcpServer(lowerName) ||
    isMetisSearchMcpServer(lowerName) ||
    isMetisAgentsMcpServer(lowerName) ||
    isMetisConfigMcpServer(lowerName) ||
    lowerName.startsWith('metis-') ||
    lowerName.startsWith('metis_')
  ) {
    return true
  }
  if (spec.transport !== 'http' && Array.isArray(spec.env)) {
    for (const pair of spec.env) {
      if (
        pair.name === 'METIS_CAPABILITY_TOKEN' ||
        pair.name === 'METIS_CAPABILITY_URL'
      ) {
        return true
      }
    }
  }
  return false
}

export function resolveWorkMcpRoleForSession(
  role: MetisRoleSpec | undefined,
  origin?: HostSessionOrigin,
): WorkMcpRole {
  return resolveWorkMcpRoleProfile(role, origin)
}

function computeProjectEnvDelta(
  runtimeEnv: NodeJS.ProcessEnv,
  resolvedEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ReadonlyArray<{ readonly name: string; readonly value: string }> {
  const runtimeLookup = new Map<string, string>()
  for (const [k, v] of Object.entries(runtimeEnv)) {
    if (typeof v !== 'string') continue
    runtimeLookup.set(platform === 'win32' ? k.toLowerCase() : k, v)
  }

  const delta: Array<{ readonly name: string; readonly value: string }> = []
  for (const [k, v] of Object.entries(resolvedEnv)) {
    if (k === 'DIRENV_DIFF' || typeof v !== 'string') continue
    const lookupKey = platform === 'win32' ? k.toLowerCase() : k
    if (runtimeLookup.get(lookupKey) !== v) {
      delta.push({ name: k, value: v })
    }
  }
  return delta
}

function mergeProjectEnvIntoStdioMcpSpec(
  spec: AcpMcpServerSpec,
  projectEnvDelta: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  platform: NodeJS.Platform,
): AcpMcpServerSpec {
  if (spec.transport === 'http' || projectEnvDelta.length === 0) {
    return spec
  }
  const merged = new Map<string, { readonly name: string; readonly value: string }>()
  const keyOf = (name: string): string => (platform === 'win32' ? name.toLowerCase() : name)
  for (const entry of projectEnvDelta) {
    if (entry.name === 'DIRENV_DIFF') continue
    merged.set(keyOf(entry.name), { name: entry.name, value: entry.value })
  }
  for (const explicit of spec.env ?? []) {
    if (explicit.name === 'DIRENV_DIFF') continue
    merged.set(keyOf(explicit.name), { name: explicit.name, value: explicit.value })
  }
  return {
    ...spec,
    env: [...merged.values()],
  }
}

function extractRawInputRecordForTicket(value: unknown): Record<string, unknown> | undefined {
  if (isRec(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isRec(parsed)) return parsed
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

function extractTaskIdFromUnknownPayload(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || value === null || value === undefined) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return extractTaskIdFromUnknownPayload(JSON.parse(trimmed), depth + 1)
      } catch {
        return undefined
      }
    }
    return undefined
  }
  if (isRec(value)) {
    const direct = optStr(value.taskId) ?? optStr(value.task_id)
    if (direct) return direct
    if (value.result !== undefined) {
      const fromResult = extractTaskIdFromUnknownPayload(value.result, depth + 1)
      if (fromResult) return fromResult
    }
    if (Array.isArray(value.content)) {
      for (const item of value.content) {
        if (isRec(item) && typeof item.text === 'string') {
          const fromText = extractTaskIdFromUnknownPayload(item.text, depth + 1)
          if (fromText) return fromText
        }
      }
    }
  }
  return undefined
}

function extractCapabilityApprovalTicket(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
  knownMcpServers: readonly string[],
  hashedBuiltinMcpServers?: readonly string[],
): CapabilityApprovalTicketRef | undefined {
  const parsed = parseAcpPermissionMcpCall(req, {
    knownMcpServers,
    ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
  })
  if (!parsed.isMcp || !parsed.mcpTool) return undefined
  let server: InternalCapabilityServerName | undefined
  if (isMetisTerminalMcpServer(parsed.mcpServer)) {
    server = 'metis-terminal'
  } else if (isMetisSearchMcpServer(parsed.mcpServer)) {
    server = 'metis-search'
  } else if (isMetisAgentsMcpServer(parsed.mcpServer)) {
    server = 'metis-agents'
  } else if (isMetisConfigMcpServer(parsed.mcpServer)) {
    server = 'metis-config'
  } else if (isMetisSkillsMcpServer(parsed.mcpServer)) {
    server = 'metis-skills'
  }
  if (!server) return undefined

  const tool = parsed.mcpTool.trim().toLowerCase()
  if (!tool) return undefined

  let rawArgs: Record<string, unknown> | undefined
  if (parsed.isLazyCall) {
    rawArgs = stripMcpSyntheticInputKeys(parsed.unwrappedInput)
  } else {
    const raw = isRec(req.raw) ? req.raw : {}
    const toolCall = isRec(raw.toolCall) ? raw.toolCall : {}
    const rawInput =
      toolCall.rawInput !== undefined
        ? toolCall.rawInput
        : raw.rawInput !== undefined
          ? raw.rawInput
          : undefined
    rawArgs = stripMcpSyntheticInputKeys(extractRawInputRecordForTicket(rawInput))
  }

  if (!rawArgs || Object.keys(rawArgs).length === 0) {
    // Only explicitly parameterless tools (metis-terminal/task_list, metis-agents/agent_status) may hash `{}`.
    // Parameterized tools MUST NOT mint wildcard tickets when rawInput is missing or summary-only.
    if (!PARAMETERLESS_CAPABILITY_TOOLS.has(`${server}/${tool}`)) {
      return undefined
    }
    return {
      server,
      tool,
      argsDigest: computeCapabilityArgsDigest({}),
    }
  }

  return {
    server,
    tool,
    argsDigest: computeCapabilityArgsDigest(rawArgs),
  }
}

/** Strip raw `env` secrets from `AcpAuthMethod[]` before exposing over HTTP or summaries. */
export function toPublicAuthMethods(
  methods: readonly AcpAuthMethod[] | undefined,
): readonly HostEngineAuthMethod[] {
  if (!methods || methods.length === 0) return []
  return methods.map((m): HostEngineAuthMethod => ({
    id: m.id,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    ...(m.type ? { type: m.type } : {}),
    ...(m.args && m.args.length > 0 ? { args: [...m.args] } : {}),
  }))
}

function toPublicAuthAccounts(
  accounts: readonly AcpAuthAccount[] | undefined,
): readonly HostEngineAuthAccount[] {
  if (!accounts || accounts.length === 0) return []
  return accounts.map((a): HostEngineAuthAccount => ({
    ...(a.id ? { id: a.id } : {}),
    label: a.label,
    ...(a.email ? { email: a.email } : {}),
    ...(a.plan ? { plan: a.plan } : {}),
    ...(a.active !== undefined ? { active: a.active } : {}),
  }))
}

export function toHostEngineCapabilities(
  caps: AcpAgentCapabilities | undefined,
): HostEngineCapabilities | undefined {
  if (!caps) return undefined
  return {
    supportsFork: caps.supportsFork,
    supportsRewind: caps.supportsRewind,
    supportsCursorFork: caps.supportsCursorFork,
    ...(caps.rewindsFiles !== undefined ? { rewindsFiles: caps.rewindsFiles } : {}),
    supportsAuthStatus: caps.supportsAuthStatus,
    supportsLogout: caps.supportsLogout,
    supportsSessionOptions: caps.supportsSessionOptions,
    supportsAdditionalDirectories: caps.supportsAdditionalDirectories,
    supportsStdioMcp: caps.supportsStdioMcp,
    supportsHttpMcp: caps.supportsHttpMcp,
  }
}

function createProbeClientWithSpawn(
  spawnImpl: AcpSpawnFn,
  ensureSpawnCwd?: () => string,
): NonNullable<MetisAcpServiceOptions['probeClient']> {
  return async (driver, commandOverride, env) => {
    const command = commandOverride?.trim() || driver.command
    const connected = await AcpClient.connectWithNegotiation(
      () => {
        const cwd = ensureSpawnCwd?.()
        const child = spawnImpl({
          command,
          args: [...driver.args],
          ...(cwd ? { cwd } : {}),
          ...(env ? { env } : {}),
        })
        return {
          input: child.stdout,
          output: child.stdin,
          dispose: () => {
            try {
              child.kill('SIGTERM')
            } catch {
              // Ignore already exited process.
            }
          },
        }
      },
      { defaultTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS },
    )
    try {
      return {
        capabilities: connected.capabilities,
        authMethods: connected.authMethods,
      }
    } finally {
      connected.client.close()
    }
  }
}

async function defaultProbeClient(
  driver: AcpEngineDriver,
  commandOverride?: string,
  env?: NodeJS.ProcessEnv,
  ensureSpawnCwd?: () => string,
): Promise<{
  readonly capabilities: AcpAgentCapabilities
  readonly authMethods: readonly AcpAuthMethod[]
}> {
  const command = commandOverride?.trim() || driver.command
  const connected = await AcpClient.connectWithNegotiation(
    () => {
      const cwd = ensureSpawnCwd?.()
      const child = spawn(command, [...driver.args], {
        ...(cwd ? { cwd } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(env ? { env } : {}),
      })
      if (!child.stdin || !child.stdout) {
        child.kill('SIGTERM')
        throw new Error(`Failed to spawn ACP command: ${command}`)
      }
      return {
        input: child.stdout,
        output: child.stdin,
        dispose: () => {
          try {
            child.kill('SIGTERM')
          } catch {
            // Ignore already exited process.
          }
        },
      }
    },
    { defaultTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS },
  )
  try {
    return {
      capabilities: connected.capabilities,
      authMethods: connected.authMethods,
    }
  } finally {
    connected.client.close()
  }
}

function emptyConfig(): AcpEnginesConfigFile {
  return { version: 1, engines: {}, customDrivers: [] }
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function extractVersionString(stdout: string, stderr: string): string | undefined {
  const combined = `${stdout}\n${stderr}`
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(combined)
  return match?.[1]
}

function toSafeSessionKey(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_')
  return sanitized || 'session'
}

function isExistingDirSync(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

async function isExistingDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

function resolvePromptBlocks(params: {
  readonly text?: string
  readonly blocks?: readonly AcpPromptBlock[]
  readonly contentParts?: readonly MetisPromptContentPart[]
}): readonly AcpPromptBlock[] {
  if (params.blocks && params.blocks.length > 0) {
    const hasOrderedContentParts =
      params.contentParts !== undefined && params.contentParts.length > 0
    const hasTextBlock = params.blocks.some((block) => block.type === 'text')
    if (
      !hasOrderedContentParts &&
      !hasTextBlock &&
      typeof params.text === 'string' &&
      params.text.trim().length > 0
    ) {
      return [{ type: 'text', text: params.text }, ...params.blocks]
    }
    return params.blocks
  }
  if (params.text !== undefined) {
    return [{ type: 'text', text: params.text }]
  }
  return []
}

function toWirePromptBlocks(blocks: readonly AcpPromptBlock[]): readonly AcpPromptBlock[] {
  return blocks.map((block) =>
    block.type === 'image'
      ? { type: 'image' as const, mimeType: block.mimeType, data: block.data }
      : block,
  )
}

function decodeUploadedUriName(uri: string): string | undefined {
  const prefix = 'file:///uploaded/'
  if (!uri.startsWith(prefix)) return undefined
  const raw = uri.slice(prefix.length)
  if (!raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

const ALLOWED_ACP_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
const MAX_ACP_PROMPT_BLOCKS = 16
const MAX_ACP_IMAGE_DECODED_BYTES = 15 * 1024 * 1024
const ACP_ATTACHMENT_ID_RE = /^[a-f0-9-]{8,64}$/

const ACP_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
const ACP_EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}
const ACP_KNOWN_IMAGE_EXTS = ['png', 'jpg', 'webp', 'gif'] as const

function isValidBase64(raw: string): boolean {
  if (raw.length === 0 || raw.length % 4 === 1) return false
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return false
  if (raw.includes('=') && raw.length % 4 !== 0) return false
  return true
}

function decodedBase64Bytes(raw: string): number {
  const trimmed = raw.replace(/=+$/, '')
  return Math.floor((trimmed.length * 3) / 4)
}

function validatePromptBlocks(raw: unknown): readonly AcpPromptBlock[] {
  if (!Array.isArray(raw) || raw.length > MAX_ACP_PROMPT_BLOCKS) {
    throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
  }
  const out: AcpPromptBlock[] = []
  for (const item of raw) {
    if (!isRec(item) || typeof item.type !== 'string') {
      throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
    }
    switch (item.type) {
      case 'text': {
        if (typeof item.text !== 'string') {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        out.push({ type: 'text', text: item.text })
        break
      }
      case 'image': {
        if (typeof item.mimeType !== 'string' || typeof item.data !== 'string') {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const mimeType = item.mimeType.trim().toLowerCase()
        if (!ALLOWED_ACP_IMAGE_MIME_TYPES.has(mimeType)) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const maxEncodedLen = Math.ceil(MAX_ACP_IMAGE_DECODED_BYTES / 3) * 4 + 4
        if (
          item.data.length === 0 ||
          item.data.length > maxEncodedLen ||
          !isValidBase64(item.data)
        ) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const decodedBytes = decodedBase64Bytes(item.data)
        if (decodedBytes <= 0 || decodedBytes > MAX_ACP_IMAGE_DECODED_BYTES) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        if (item.name !== undefined && typeof item.name !== 'string') {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const name = optStr(item.name)
        out.push({
          type: 'image',
          mimeType,
          data: item.data,
          ...(name ? { name } : {}),
        })
        break
      }
      case 'resource': {
        if (!isRec(item.resource)) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const uri = optStr(item.resource.uri)
        if (!uri) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const hasText = typeof item.resource.text === 'string'
        const hasBlob = typeof item.resource.blob === 'string'
        if (!hasText && !hasBlob) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        if (hasBlob) {
          const blob = item.resource.blob as string
          const maxEncodedLen = Math.ceil(MAX_ACP_IMAGE_DECODED_BYTES / 3) * 4 + 4
          if (
            blob.length === 0 ||
            blob.length > maxEncodedLen ||
            !isValidBase64(blob) ||
            decodedBase64Bytes(blob) > MAX_ACP_IMAGE_DECODED_BYTES
          ) {
            throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
          }
        }
        if (
          item.resource.mimeType !== undefined &&
          typeof item.resource.mimeType !== 'string'
        ) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const mimeType = optStr(item.resource.mimeType)
        out.push({
          type: 'resource',
          resource: {
            uri,
            ...(mimeType ? { mimeType } : {}),
            ...(hasText ? { text: item.resource.text as string } : {}),
            ...(hasBlob ? { blob: item.resource.blob as string } : {}),
          },
        })
        break
      }
      case 'resource_link': {
        const uri = optStr(item.uri)
        if (!uri) {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        if (item.name !== undefined && typeof item.name !== 'string') {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        if (item.mimeType !== undefined && typeof item.mimeType !== 'string') {
          throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
        }
        const name = optStr(item.name)
        const mimeType = optStr(item.mimeType)
        out.push({
          type: 'resource_link',
          uri,
          ...(name ? { name } : {}),
          ...(mimeType ? { mimeType } : {}),
        })
        break
      }
      default:
        throw new AcpServiceError(400, 'INVALID_PROMPT_BLOCKS', 'invalid_prompt_blocks')
    }
  }
  return out
}

function sanitizeContentPartsForReplay(
  parts: readonly MetisPromptContentPart[],
  persistedImages: ReadonlyArray<{ readonly attachmentId?: string; readonly bytes: number }>,
): MetisPromptContentPart[] {
  let imageCursor = 0
  const out: MetisPromptContentPart[] = []
  for (const part of parts) {
    if (part.type === 'image') {
      const persisted = persistedImages[imageCursor]
      imageCursor += 1
      const receiptId = persisted?.attachmentId ?? part.receiptId
      const sizeBytes =
        persisted && persisted.bytes > 0
          ? persisted.bytes
          : part.sizeBytes !== undefined
            ? part.sizeBytes
            : part.dataBase64
              ? decodedBase64Bytes(part.dataBase64)
              : undefined
      const safePreviewUrl =
        part.previewUrl && !part.previewUrl.trim().toLowerCase().startsWith('data:')
          ? part.previewUrl
          : undefined
      out.push({
        type: 'image',
        name: part.name,
        mimeType: part.mimeType,
        ...(sizeBytes !== undefined && sizeBytes > 0 ? { sizeBytes } : {}),
        ...(part.width !== undefined ? { width: part.width } : {}),
        ...(part.height !== undefined ? { height: part.height } : {}),
        ...(receiptId ? { receiptId } : {}),
        ...(safePreviewUrl ? { previewUrl: safePreviewUrl } : {}),
      })
    } else if (part.type === 'file') {
      const sizeBytes =
        part.sizeBytes !== undefined
          ? part.sizeBytes
          : part.dataBase64
            ? decodedBase64Bytes(part.dataBase64)
            : undefined
      out.push({
        type: 'file',
        name: part.name,
        mimeType: part.mimeType,
        ...(sizeBytes !== undefined && sizeBytes > 0 ? { sizeBytes } : {}),
        ...(part.receiptId ? { receiptId: part.receiptId } : {}),
      })
    } else {
      out.push(part)
    }
  }
  return out
}

export function extractUserPromptContent(
  blocks: readonly AcpPromptBlock[],
  persistImage?: (block: Extract<AcpPromptBlock, { type: 'image' }>) => {
    readonly attachmentId: string
    readonly bytes: number
  },
  originalContentParts?: readonly MetisPromptContentPart[],
): {
  readonly text: string
  readonly attachments: readonly AcpMessageAttachment[]
  readonly contentParts: readonly MetisPromptContentPart[]
} {
  const textParts: string[] = []
  const attachments: AcpMessageAttachment[] = []
  const blockDerivedParts: MetisPromptContentPart[] = []
  const persistedImages: Array<{ readonly attachmentId?: string; readonly bytes: number }> = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) {
        textParts.push(block.text)
        blockDerivedParts.push({ type: 'text', text: block.text })
      }
    } else if (block.type === 'image') {
      const name = optStr(block.name)
      if (persistImage) {
        const stored = persistImage(block)
        attachments.push({
          type: 'image',
          attachmentId: stored.attachmentId,
          mediaType: block.mimeType,
          ...(name ? { name } : {}),
          ...(stored.bytes > 0 ? { bytes: stored.bytes } : {}),
        })
        persistedImages.push({ attachmentId: stored.attachmentId, bytes: stored.bytes })
        blockDerivedParts.push({
          type: 'image',
          name: name ?? 'image',
          mimeType: block.mimeType,
          ...(stored.bytes > 0 ? { sizeBytes: stored.bytes } : {}),
          receiptId: stored.attachmentId,
        })
      } else {
        const bytes = decodedBase64Bytes(block.data)
        attachments.push({
          type: 'image',
          mediaType: block.mimeType,
          ...(name ? { name } : {}),
          ...(bytes > 0 ? { bytes } : {}),
        })
        persistedImages.push({ bytes })
        blockDerivedParts.push({
          type: 'image',
          name: name ?? 'image',
          mimeType: block.mimeType,
          ...(bytes > 0 ? { sizeBytes: bytes } : {}),
        })
      }
    } else if (block.type === 'resource') {
      const uploadedName = decodeUploadedUriName(block.resource.uri)
      const bytes =
        typeof block.resource.text === 'string'
          ? Buffer.byteLength(block.resource.text, 'utf8')
          : typeof block.resource.blob === 'string'
            ? decodedBase64Bytes(block.resource.blob)
            : 0
      if (uploadedName) {
        attachments.push({
          type: 'file',
          name: uploadedName,
          ...(block.resource.mimeType ? { mediaType: block.resource.mimeType } : {}),
          bytes,
          uri: block.resource.uri,
        })
        blockDerivedParts.push({
          type: 'file',
          name: uploadedName,
          mimeType: block.resource.mimeType ?? 'text/plain',
          ...(bytes > 0 ? { sizeBytes: bytes } : {}),
        })
      } else {
        const resourceText = block.resource.text || block.resource.uri
        textParts.push(resourceText)
        if (resourceText.length > 0) {
          blockDerivedParts.push({ type: 'text', text: resourceText })
        }
      }
    } else if (block.type === 'resource_link') {
      attachments.push({
        type: 'file',
        ...(block.name ? { name: block.name } : {}),
        ...(block.mimeType ? { mediaType: block.mimeType } : {}),
        uri: block.uri,
      })
      blockDerivedParts.push({
        type: 'resource_link',
        uri: block.uri,
        name: block.name ?? block.uri,
        ...(block.mimeType ? { mimeType: block.mimeType } : {}),
      })
    }
  }
  const contentParts =
    originalContentParts && originalContentParts.length > 0
      ? sanitizeContentPartsForReplay(originalContentParts, persistedImages)
      : blockDerivedParts
  return {
    text: textParts.join('\n'),
    attachments,
    contentParts,
  }
}

const STANDARD_EFFORT_CONFIG_IDS: readonly string[] = [
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'effort',
  'variant',
]

/**
 * Pure helper deriving an engine's `AcpModelCatalogItem[]` from ACP `configOptions`
 * (e.g. returned by `session/options`, `session/new`, `session/resume`, or `config_options`
 * notifications). Matches `category === 'model'` (or `id === 'model'`) and attaches
 * reasoning/thinking effort choices when an effort option is advertised alongside it.
 */
export function deriveModelCatalogFromConfigOptions(
  configOptions: readonly AcpConfigOption[],
  effortConfigIds?: readonly string[],
  options?: { readonly currentModelEffortsOnly?: boolean },
): AcpModelCatalogItem[] {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return []

  const modelOption =
    configOptions.find((opt) => opt.category?.toLowerCase() === 'model' && opt.options.length > 0) ??
    configOptions.find((opt) => opt.id.toLowerCase() === 'model' && opt.options.length > 0)
  if (!modelOption || modelOption.options.length === 0) return []

  const preferredEffortIds = [...(effortConfigIds ?? []), ...STANDARD_EFFORT_CONFIG_IDS]
  let effortOption: AcpConfigOption | undefined
  for (const candidate of preferredEffortIds) {
    const matched = configOptions.find(
      (opt) => opt.id.toLowerCase() === candidate.toLowerCase() && opt.options.length > 0,
    )
    if (matched) {
      effortOption = matched
      break
    }
  }
  if (!effortOption) {
    effortOption = configOptions.find((opt) => {
      if (opt.options.length === 0) return false
      const cat = opt.category?.toLowerCase() ?? ''
      return (
        cat.includes('thought') ||
        cat.includes('reason') ||
        cat.includes('think') ||
        cat.includes('effort')
      )
    })
  }

  const efforts =
    effortOption && effortOption.options.length > 0
      ? effortOption.options
          .filter((choice) => typeof choice.value === 'string' && choice.value.trim().length > 0)
          .map((choice) => ({
            id: choice.value.trim(),
            label: choice.name?.trim() || choice.value.trim(),
          }))
      : undefined
  const defaultEffort = effortOption
    ? (optStr(effortOption.currentValue) ?? optStr(effortOption.defaultValue) ?? efforts?.[0]?.id)
    : undefined

  const currentModelLower = optStr(modelOption.currentValue)?.toLowerCase()
  const onlyCurrentEfforts = options?.currentModelEffortsOnly === true

  const seen = new Set<string>()
  const out: AcpModelCatalogItem[] = []
  for (const choice of modelOption.options) {
    const id = optStr(choice.value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const attachEfforts =
      !onlyCurrentEfforts ||
      (currentModelLower !== undefined
        ? id.toLowerCase() === currentModelLower
        : modelOption.options.length === 1)
    out.push({
      id,
      displayName: optStr(choice.name) ?? id,
      ...(attachEfforts && efforts && efforts.length > 0 ? { efforts } : {}),
      ...(attachEfforts && defaultEffort ? { defaultEffort } : {}),
    })
  }
  return out
}

function mergeCliProbedModelCatalog(
  probed: readonly AcpModelCatalogItem[],
  existing: readonly AcpModelCatalogItem[] | undefined,
): AcpModelCatalogItem[] {
  const out: AcpModelCatalogItem[] = [...probed]
  if (!existing || existing.length === 0) return out
  const seen = new Set(probed.map((item) => item.id.toLowerCase()))
  for (const item of existing) {
    const key = item.id.toLowerCase()
    if (!key || key === 'default' || seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * Redact values for fields marked `format: 'password'` before writing elicitation
 * responses to event buffers or persisted session files.
 */
export function redactSensitiveElicitationContent(
  content: Readonly<Record<string, unknown>> | undefined,
  schema: AcpElicitationFormSchema | undefined,
): Record<string, unknown> | undefined {
  if (!content) return undefined
  const redacted: Record<string, unknown> = {}
  const properties = schema?.properties
  for (const [key, value] of Object.entries(content)) {
    const fieldSchema = properties?.[key]
    const isPassword = fieldSchema?.format?.trim().toLowerCase() === 'password'
    redacted[key] = isPassword ? '[REDACTED]' : value
  }
  return redacted
}

function normalizePersistedPlanSnapshot(raw: unknown): MetisPlanSnapshot | null {
  if (!isRec(raw) || !Array.isArray(raw.entries)) return null
  const entries: MetisPlanEntry[] = []
  for (const item of raw.entries) {
    if (!isRec(item)) continue
    const content = optStr(item.content)
    if (!content) continue
    const id = optStr(item.id)
    const status = parseMetisPlanEntryStatus(item.status) ?? 'pending'
    const priority = parseMetisPlanEntryPriority(item.priority)
    entries.push({
      ...(id ? { id } : {}),
      content,
      ...(priority ? { priority } : {}),
      status,
    })
  }
  const planId = optStr(raw.planId)
  const title = optStr(raw.title)
  const updatedAtMs =
    typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)
      ? raw.updatedAtMs
      : undefined
  return {
    ...(planId ? { planId } : {}),
    ...(title ? { title } : {}),
    entries,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  }
}

function mapAgyArtifactErrorToAcpServiceError(err: AgyArtifactError): AcpServiceError {
  switch (err.code) {
    case 'ARTIFACT_TOO_LARGE':
      return new AcpServiceError(
        413,
        'ARTIFACT_TOO_LARGE',
        'Artifact exceeds maximum readable size',
      )
    case 'INVALID_SESSION_ID':
      return new AcpServiceError(
        400,
        'INVALID_SESSION_ID',
        'Invalid session identifier for artifact access',
      )
    case 'UNSUPPORTED_TYPE':
      return new AcpServiceError(
        400,
        'UNSUPPORTED_TYPE',
        'Unsupported artifact file type',
      )
    case 'INVALID_PATH':
    case 'PATH_ESCAPE':
    default:
      return new AcpServiceError(400, 'INVALID_PATH', 'Invalid artifact path')
  }
}

function normalizePersistedArtifacts(
  sessionId: string,
  raw: unknown,
): readonly MetisSessionArtifact[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: MetisSessionArtifact[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const id = optStr(item.id)
    const name = optStr(item.name)
    const relativePath = optStr(item.relativePath)
    const mimeType = optStr(item.mimeType)
    const revision = optStr(item.revision)
    const kind = parseMetisSessionArtifactKind(item.kind)
    const source = parseMetisSessionArtifactSource(item.source)
    const bytes =
      typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes >= 0
        ? item.bytes
        : undefined
    const updatedAtMs =
      typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs)
        ? item.updatedAtMs
        : undefined
    if (
      !id ||
      !name ||
      !relativePath ||
      !mimeType ||
      !revision ||
      !kind ||
      !source ||
      bytes === undefined ||
      updatedAtMs === undefined
    ) {
      continue
    }
    const title = optStr(item.title)
    const summary = optStr(item.summary)
    const artifactType = optStr(item.artifactType)
    out.push({
      id,
      sessionId,
      name,
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(artifactType ? { artifactType } : {}),
      kind,
      relativePath,
      mimeType,
      bytes,
      updatedAtMs,
      revision,
      source,
    })
  }
  return out.length > 0 ? out : undefined
}

function deriveConfigMetadata(options: readonly AcpConfigOption[]): {
  readonly model?: string
  readonly mode?: string
  readonly thoughtLevel?: string
} {
  let model: string | undefined
  let mode: string | undefined
  let thoughtLevel: string | undefined
  for (const opt of options) {
    const strVal = optStr(opt.currentValue)
    const boolVal =
      typeof opt.currentValue === 'boolean' ? String(opt.currentValue) : undefined
    if (!strVal && !boolVal) continue
    const idLower = opt.id.toLowerCase()
    const catLower = opt.category?.toLowerCase()
    if (strVal && !model && (idLower === 'model' || catLower === 'model')) {
      model = strVal
    } else if (strVal && !mode && (idLower === 'mode' || catLower === 'mode')) {
      mode = strVal
    } else if (
      !thoughtLevel &&
      (idLower === 'thought_level' ||
        idLower === 'thoughtlevel' ||
        idLower === 'reasoning_effort' ||
        idLower === 'thinking_level' ||
        idLower === 'effort' ||
        idLower === 'variant' ||
        catLower === 'thought_level' ||
        catLower === 'reasoning' ||
        (catLower !== undefined &&
          (catLower.includes('thought') ||
            catLower.includes('reason') ||
            catLower.includes('think') ||
            catLower.includes('effort'))))
    ) {
      thoughtLevel = strVal ?? boolVal
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  }
}

const BASELINE_ASK_MODE_VALUES = ['default', 'ask', 'standard'] as const

function findPermissionModeConfigOption(
  options: readonly AcpConfigOption[],
): AcpConfigOption | undefined {
  for (const option of options) {
    const id = option.id.toLowerCase()
    const category = option.category?.toLowerCase()
    if (
      id === 'mode' ||
      id === 'permission_mode' ||
      id === 'approval_mode' ||
      category === 'mode'
    ) {
      return option
    }
  }
  return undefined
}

function pickBaselineAskModeValue(option: AcpConfigOption | undefined): string | undefined {
  if (!option) return undefined
  const values = Array.isArray(option.options)
    ? option.options
        .map((entry) => (isRec(entry) && typeof entry.value === 'string' ? entry.value : undefined))
        .filter((value): value is string => value !== undefined)
    : []
  for (const candidate of BASELINE_ASK_MODE_VALUES) {
    const matched = values.find((value) => value.trim().toLowerCase() === candidate)
    if (matched) return matched
  }
  return undefined
}

function findEffortConfigOption(
  options: readonly AcpConfigOption[],
  preferredIds?: readonly string[],
): AcpConfigOption | undefined {
  if (options.length === 0) return undefined
  const resolvedId = resolveHostConfigOptionId(options, 'effort', preferredIds)
  return options.find((opt) => opt.id === resolvedId)
}

function findModelConfigOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  if (options.length === 0) return undefined
  return (
    options.find((opt) => opt.category?.toLowerCase() === 'model') ??
    options.find((opt) => opt.id.toLowerCase() === 'model')
  )
}

function isModelConfigOption(targetConfigId: string, existingOpt?: AcpConfigOption): boolean {
  return (
    targetConfigId.toLowerCase() === 'model' || existingOpt?.category?.toLowerCase() === 'model'
  )
}

export function permissionGrantKeyForRequest(
  req: Pick<AcpPermissionRequest, 'toolKind' | 'toolName' | 'title' | 'raw'>,
  knownMcpServers?: readonly string[],
  actionClass?: ReturnType<typeof classifyAcpPermissionRequest>,
  hashedBuiltinMcpServers?: readonly string[],
): string | null {
  const raw = isRec(req.raw) ? req.raw : {}
  const toolCall = isRec(raw.toolCall) ? raw.toolCall : {}
  const toolName = optStr(req.toolName) ?? optStr(toolCall.name)
  const parsedMcp = parseAcpPermissionMcpCall(req, {
    ...(knownMcpServers ? { knownMcpServers } : {}),
    ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
  })
  if (parsedMcp.isMcp) {
    if (parsedMcp.mcpServer && parsedMcp.mcpTool) {
      return `mcp:${parsedMcp.mcpServer.toLowerCase()}:${parsedMcp.mcpTool.toLowerCase()}`
    }
    if (!parsedMcp.isLazyCall && toolName && isMcpPrefixedToolName(toolName)) {
      return `tool:${toolName.toLowerCase()}`
    }
    return null
  }
  if (toolName) return `tool:${toolName.toLowerCase()}`
  const toolKind = optStr(req.toolKind) ?? optStr(toolCall.kind)
  if (toolKind) return `kind:${toolKind.toLowerCase()}`
  const title = optStr(req.title) ?? optStr(toolCall.title)
  if (title) return `title:${title.toLowerCase()}`
  return actionClass ? `class:${actionClass}` : null
}

function permissionOptionLooksAllowed(
  option: AcpPendingPermissionView['options'][number] | undefined,
): boolean {
  if (!option) return true
  const text = `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase()
  return !/reject|deny|denied|decline|cancel|\bno\b|不|拒|否/.test(text)
}

const STANDARD_ALLOW_OPTION_KIND_SET = new Set(['allow_once', 'allow_always'])
const STANDARD_REJECT_OPTION_KIND_SET = new Set(['reject_once', 'reject_always'])
const STANDARD_ALLOW_OPTION_TEXT_RE =
  /^(?:allow(?:[\s_-]*(?:once|always|session|for[\s_-]*session|this[\s_-]*time))?|always[\s_-]*allow|approve(?:[\s_-]*(?:once|always))?|permit(?:[\s_-]*(?:once|always))?|accept(?:[\s_-]*(?:once|always))?|允许|仅此次允许|本次允许|允许一次|始终允许|总是允许|批准)$/i
const STANDARD_REJECT_OPTION_TEXT_RE =
  /^(?:reject(?:[\s_-]*(?:once|always))?|always[\s_-]*reject|deny(?:[\s_-]*(?:once|always))?|decline(?:[\s_-]*(?:once|always))?|cancel|abort|拒绝|仅此次拒绝|始终拒绝|总是拒绝|取消)$/i
const EXPLICIT_OTHER_OPTION_RE = /^(?:other|custom|其他|其它|自定义)(?:$|[\s:：(-])/i

function extractRawInputQuestionOptionLabels(effectiveReq: AcpPermissionRequest): Set<string> {
  const labels = new Set<string>()
  const rawObj = isRec(effectiveReq.raw) ? effectiveReq.raw : {}
  const toolCallObj = isRec(rawObj.toolCall) ? rawObj.toolCall : {}
  const rawInputVal =
    toolCallObj.rawInput !== undefined
      ? toolCallObj.rawInput
      : rawObj.rawInput !== undefined
        ? rawObj.rawInput
        : undefined
  const rawInput = extractRawInputRecordForTicket(rawInputVal)
  const rawQuestions = Array.isArray(rawInput?.questions) ? rawInput.questions : undefined
  if (!rawQuestions) return labels

  const pushLabel = (val: unknown): void => {
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase()
      if (normalized.length > 0) labels.add(normalized)
    } else if (isRec(val)) {
      for (const candidate of [val.label, val.name, val.title, val.value, val.optionId, val.id]) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          labels.add(candidate.trim().toLowerCase())
        }
      }
    }
  }

  for (const q of rawQuestions) {
    if (!isRec(q)) continue
    const rawOpts = Array.isArray(q.options)
      ? q.options
      : Array.isArray(q.choices)
        ? q.choices
        : undefined
    if (!rawOpts) continue
    for (const item of rawOpts) pushLabel(item)
  }
  return labels
}

function isStandardBinaryPermissionOptions(
  options: AcpPendingPermissionView['options'],
  effectiveReq?: AcpPermissionRequest,
): boolean {
  if (options.length === 0) return false
  if (effectiveReq) {
    const questionOptionLabels = extractRawInputQuestionOptionLabels(effectiveReq)
    if (questionOptionLabels.size > 0) {
      const overlapsExplicitQuestionChoice = options.some((opt) => {
        const nameLower = opt.name.trim().toLowerCase()
        const idLower = opt.optionId.trim().toLowerCase()
        return (
          (nameLower.length > 0 && questionOptionLabels.has(nameLower)) ||
          (idLower.length > 0 && questionOptionLabels.has(idLower))
        )
      })
      if (overlapsExplicitQuestionChoice) return false
    }
  }

  let allowOnceCount = 0
  let hasStandardAllow = false

  for (const opt of options) {
    const kind = opt.kind?.trim().toLowerCase()
    const id = opt.optionId.trim()
    const name = opt.name.trim()
    if (kind === 'allow_once') allowOnceCount += 1

    const isAllowKind = kind !== undefined && STANDARD_ALLOW_OPTION_KIND_SET.has(kind)
    const isRejectKind = kind !== undefined && STANDARD_REJECT_OPTION_KIND_SET.has(kind)
    if (kind !== undefined && !isAllowKind && !isRejectKind) {
      return false
    }

    const idIsAllow = STANDARD_ALLOW_OPTION_TEXT_RE.test(id)
    const nameIsAllow = name.length > 0 ? STANDARD_ALLOW_OPTION_TEXT_RE.test(name) : idIsAllow
    const idIsReject = STANDARD_REJECT_OPTION_TEXT_RE.test(id)
    const nameIsReject = name.length > 0 ? STANDARD_REJECT_OPTION_TEXT_RE.test(name) : idIsReject

    const isStdAllow = nameIsAllow && !nameIsReject && !isRejectKind && (isAllowKind || idIsAllow)
    const isStdReject = nameIsReject && !nameIsAllow && !isAllowKind && (isRejectKind || idIsReject)

    if (isStdAllow) {
      hasStandardAllow = true
    } else if (!isStdReject) {
      return false
    }
  }

  return hasStandardAllow && allowOnceCount <= 1
}

function pickAllowPermissionOption(
  options: AcpPendingPermissionView['options'],
): string | undefined {
  const textOf = (option: AcpPendingPermissionView['options'][number]): string =>
    `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase()
  const allowOnce = options.find(
    (option) =>
      option.kind?.toLowerCase() === 'allow_once' ||
      /allow[_-]?once/.test(textOf(option)),
  )
  if (allowOnce) return allowOnce.optionId
  const allow = options.find((option) => /allow|approve|accept|允许|批准/.test(textOf(option)))
  if (allow) return allow.optionId
  return options.find((option) => !/reject|deny|cancel|拒/.test(textOf(option)))?.optionId
}

function pickRejectPermissionOption(
  options: AcpPendingPermissionView['options'],
): string | undefined {
  const textOf = (option: AcpPendingPermissionView['options'][number]): string =>
    `${option.kind ?? ''} ${option.optionId} ${option.name}`.toLowerCase()
  const reject = options.find(
    (option) =>
      /reject|deny|denied|cancel|不|拒/.test(textOf(option)) &&
      !/allow|approve|accept|允许|批准/.test(textOf(option)),
  )
  return reject?.optionId
}

function writeJsonFileCompactAtomicSync(filePath: string, payload: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const serialized = JSON.stringify(payload) + '\n'
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, serialized, 'utf8')
    try {
      renameSync(tmpPath, filePath)
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        writeFileSync(filePath, serialized, 'utf8')
        try {
          unlinkSync(tmpPath)
        } catch {
          // Best-effort temp cleanup.
        }
      } else {
        throw renameErr
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup.
    }
    throw err
  }
}

function mapSubagentState(state?: AcpSubagentState): AcpTrackedSessionState | undefined {
  switch (state) {
    case 'running':
      return 'running'
    case 'requires_action':
      return 'waiting_permission'
    case 'idle':
      return 'idle'
    case 'error':
      return 'error'
    case 'unknown':
      return 'unknown'
    default:
      return undefined
  }
}

function isSubagentActiveState(state: AcpTrackedSessionState): boolean {
  return state === 'running' || state === 'waiting_permission' || state === 'waiting_elicitation'
}

function updateSubagentTiming(
  prev: AcpSubagentTiming | undefined,
  nextState: AcpTrackedSessionState,
  ts: number,
  opts?: { readonly stopReason?: string; readonly lastTurnCompleted?: boolean },
): AcpSubagentTiming {
  const baseSettled = prev?.settledMs ?? 0
  if (isSubagentActiveState(nextState)) {
    const since = prev?.active?.since ?? ts
    const through = Math.max(since, prev?.active?.through ?? ts, ts)
    return {
      settledMs: baseSettled,
      active: { since, through },
      lastTurnCompleted: false,
    }
  }
  const activeDelta = prev?.active
    ? Math.max(0, Math.max(prev.active.through, ts) - prev.active.since)
    : 0
  const settledMs = baseSettled + activeDelta
  const lastTurnCompleted =
    opts?.lastTurnCompleted !== undefined
      ? opts.lastTurnCompleted
      : nextState === 'error'
        ? false
        : nextState === 'idle'
          ? opts?.stopReason !== 'cancelled'
          : prev?.lastTurnCompleted
  return {
    settledMs,
    ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
  }
}

function computeAgySnapshotTiming(
  prev: AcpSubagentTiming | undefined,
  snap: AgySubagentSnapshot,
  nowMs: number,
): AcpSubagentTiming {
  const baseSettled = prev?.settledMs ?? 0
  if (snap.state === 'running') {
    const since = prev?.active?.since ?? snap.createdAtMs ?? nowMs
    const through = Math.max(since, prev?.active?.through ?? since, snap.updatedAtMs ?? nowMs)
    return {
      settledMs: baseSettled,
      active: { since, through },
      lastTurnCompleted: false,
    }
  }
  const lastTurnCompleted =
    snap.lastTurnCompleted !== undefined
      ? snap.lastTurnCompleted
      : snap.state === 'idle' && snap.stopReason !== 'cancelled'
  if (prev?.active) {
    const endTs = snap.updatedAtMs ?? nowMs
    const delta = Math.max(0, Math.max(prev.active.through, endTs) - prev.active.since)
    return {
      settledMs: baseSettled + delta,
      lastTurnCompleted,
    }
  }
  const spanMs =
    snap.createdAtMs !== undefined && snap.updatedAtMs !== undefined
      ? Math.max(0, snap.updatedAtMs - snap.createdAtMs)
      : 0
  return {
    settledMs: Math.max(baseSettled, spanMs),
    lastTurnCompleted,
  }
}

function isAgySubagentTriggerTool(tool: AcpToolCallSnapshot): boolean {
  if (tool.isSubagentTool || tool.originChildDriverSessionId) return true
  const name = tool.name?.trim().toLowerCase()
  if (!name) return false
  return (
    name === 'invoke_subagent' ||
    name === 'manage_subagents' ||
    name.endsWith(':invoke_subagent') ||
    name.endsWith(':manage_subagents') ||
    name.endsWith('/invoke_subagent') ||
    name.endsWith('/manage_subagents')
  )
}

function parsePersistedSubagentMode(raw: unknown): AcpSubagentMode | undefined {
  if (raw === 'one-shot' || raw === 'continuable' || raw === 'unknown') return raw
  return undefined
}

function parsePersistedSubagentChildMode(raw: unknown): AcpSubagentChildMode {
  if (raw === 'one-shot' || raw === 'continuable' || raw === 'external' || raw === 'unknown') {
    return raw
  }
  return 'one-shot'
}

function parsePersistedSubagentTiming(
  raw: unknown,
  settleActive: boolean,
): AcpSubagentTiming | undefined {
  if (!isRec(raw)) return undefined
  const settledMs =
    typeof raw.settledMs === 'number' && Number.isFinite(raw.settledMs) && raw.settledMs >= 0
      ? raw.settledMs
      : undefined
  if (settledMs === undefined) return undefined
  let active: { readonly since: number; readonly through: number } | undefined
  if (isRec(raw.active)) {
    const since =
      typeof raw.active.since === 'number' && Number.isFinite(raw.active.since)
        ? raw.active.since
        : undefined
    const through =
      typeof raw.active.through === 'number' && Number.isFinite(raw.active.through)
        ? raw.active.through
        : undefined
    if (since !== undefined && through !== undefined) {
      active = { since, through: Math.max(since, through) }
    }
  }
  const lastTurnCompleted =
    typeof raw.lastTurnCompleted === 'boolean' ? raw.lastTurnCompleted : undefined
  if (settleActive && active) {
    const delta = Math.max(0, active.through - active.since)
    return {
      settledMs: settledMs + delta,
      ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
    }
  }
  return {
    settledMs,
    ...(active ? { active } : {}),
    ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
  }
}

function parsePersistedSubagentChildren(raw: unknown): AcpSubagentChildSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const out: AcpSubagentChildSummary[] = []
  for (const item of raw) {
    if (!isRec(item)) continue
    const id = optStr(item.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
        ? item.createdAt
        : undefined
    const label = optStr(item.label)
    const name = optStr(item.name)
    out.push({
      id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      mode: parsePersistedSubagentChildMode(item.mode),
      ...(label ? { label } : {}),
      ...(name ? { name } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

async function statAgyTranscriptFile(
  brainDir: string,
  childDriverSessionId: string,
): Promise<{ readonly mtimeMs: number; readonly size: number } | undefined> {
  const logsDir = join(brainDir, childDriverSessionId, '.system_generated', 'logs')
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    try {
      const info = await stat(join(logsDir, name))
      if (info.isFile()) {
        return { mtimeMs: info.mtimeMs, size: info.size }
      }
    } catch {
      // Try fallback transcript path.
    }
  }
  return undefined
}

function eventSignature(
  event: AcpSessionEvent,
  maxToolOutputBytes = DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
): string {
  const normalized =
    event.kind === 'tool_call'
      ? slimSessionEvent(event, { maxOutputBytes: maxToolOutputBytes, deduplicate: true })
      : event
  return JSON.stringify(normalized)
}

function isTerminalToolCallStatus(status: string | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'error'
}

function diffHydratedTranscriptEvents(
  tracked: TrackedSession,
  state: AgyChildHydrationState | undefined,
  nextEntries: readonly AgySubagentTranscriptEntry[],
  maxToolOutputBytes = DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
): {
  readonly toAppend: readonly AgySubagentTranscriptEntry[]
  readonly emittedCounts: Map<string, number>
} {
  const emittedCounts = new Map<string, number>(state?.emittedCounts)
  const lastEmittedToolSig = new Map<string, string>()
  const lastEmittedToolStatus = new Map<string, string | undefined>()
  for (const env of tracked.events) {
    if (env.event.kind === 'tool_call') {
      const toolCallId = env.event.tool.toolCallId
      lastEmittedToolSig.set(toolCallId, eventSignature(env.event, maxToolOutputBytes))
      lastEmittedToolStatus.set(toolCallId, env.event.tool.status)
    }
  }
  if (!state && tracked.events.length > 0) {
    for (const env of tracked.events) {
      const sig = eventSignature(env.event, maxToolOutputBytes)
      emittedCounts.set(sig, (emittedCounts.get(sig) ?? 0) + 1)
    }
  }

  const lastToolIndex = new Map<string, number>()
  for (let i = 0; i < nextEntries.length; i += 1) {
    const ev = nextEntries[i]!.event
    if (ev.kind === 'tool_call') lastToolIndex.set(ev.tool.toolCallId, i)
  }

  const seenInSnapshot = new Map<string, number>()
  const toAppend: AgySubagentTranscriptEntry[] = []
  for (let i = 0; i < nextEntries.length; i += 1) {
    const entry = nextEntries[i]!
    const ev = entry.event
    if (ev.kind === 'tool_call') {
      const toolCallId = ev.tool.toolCallId
      const sig = eventSignature(ev, maxToolOutputBytes)
      const prevStatus = lastEmittedToolStatus.get(toolCallId)
      if (lastToolIndex.get(toolCallId) !== i) {
        // Intermediate state for a tool whose final snapshot state is later in
        // this batch. Never regress an already-settled legacy tool back to
        // in_progress just because a newer parser also emits starts.
        if (isTerminalToolCallStatus(prevStatus) && prevStatus !== ev.tool.status) continue
        const occ = (seenInSnapshot.get(sig) ?? 0) + 1
        seenInSnapshot.set(sig, occ)
        const alreadyEmitted = emittedCounts.get(sig) ?? 0
        if (occ > alreadyEmitted) {
          toAppend.push(entry)
          emittedCounts.set(sig, alreadyEmitted + 1)
          lastEmittedToolSig.set(toolCallId, sig)
          lastEmittedToolStatus.set(toolCallId, ev.tool.status)
        }
        continue
      }
      if (lastEmittedToolSig.get(toolCallId) === sig) continue
      if (isTerminalToolCallStatus(prevStatus) && !isTerminalToolCallStatus(ev.tool.status)) {
        continue
      }
      toAppend.push(entry)
      emittedCounts.set(sig, (emittedCounts.get(sig) ?? 0) + 1)
      lastEmittedToolSig.set(toolCallId, sig)
      lastEmittedToolStatus.set(toolCallId, ev.tool.status)
      continue
    }
    if (ev.kind === 'terminal_output') continue
    const sig = eventSignature(ev, maxToolOutputBytes)
    const occ = (seenInSnapshot.get(sig) ?? 0) + 1
    seenInSnapshot.set(sig, occ)
    const alreadyEmitted = emittedCounts.get(sig) ?? 0
    if (occ > alreadyEmitted) {
      toAppend.push(entry)
      emittedCounts.set(sig, alreadyEmitted + 1)
    }
  }
  return { toAppend, emittedCounts }
}

export class MetisAcpService implements HostExternalEngineRuntime {
  readonly protocol = 'acp' as const
  private readonly configFile: string
  private readonly metisHome: string
  private readonly sessionsDir: string
  private readonly sharedSpawnCwd: string
  private readonly now: () => number
  private readonly execCommand: ExecCommandFn
  private readonly probeClient: NonNullable<MetisAcpServiceOptions['probeClient']>
  private readonly userShellPathResolver: () => Promise<string | undefined>
  private readonly agyBrainDir?: string
  private readonly agyArtifactReader: AgyBrainArtifactReader
  private readonly discoverAgySubagentsImpl: typeof discoverAgySubagents
  private readonly readAgySubagentTranscriptEntriesImpl: typeof readAgySubagentTranscriptEntries
  private readonly supervisor: AcpSupervisor
  private readonly authTerminalManager: AuthTerminalManager
  private readonly eventBus: SessionEventBus
  private readonly mcpCatalogProvider: HostMcpCatalogProvider
  private readonly roleRegistry?: MetisRoleRegistry
  private readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  private readonly agyRoleCompiler?: AgyRoleCompiler
  private readonly projectEnvResolver?: ProjectEnvResolver
  private readonly internalCapabilityBridge?: InternalCapabilityBridge
  private readonly metisTerminalService?: MetisTerminalService
  private readonly terminalBackend: AgyBackendMode
  private readonly delegationBackend: AgyBackendMode
  private readonly metisConfigService?: MetisConfigService
  private skillRegistry?: MetisSkillRegistry
  private readonly getPreferredLoopbackOrigin?: () => string | undefined
  private readonly platform: NodeJS.Platform
  private readonly sessionIndex: AcpSessionIndexStore
  private readonly maxHotSessionEventsBytes: number
  private readonly maxHotSessions: number
  private readonly hotIdleTtlMs: number
  private readonly maxToolOutputBytes: number
  private readonly backgroundSlimmingEnabled: boolean
  private readonly backgroundSlimmingMinBytes: number
  private readonly backgroundSlimmingInitialDelayMs: number
  private readonly backgroundSlimmingIntervalMs: number
  private readonly readSessionFile: (filePath: string) => Promise<string>
  private runtimeEnvPromise?: Promise<NodeJS.ProcessEnv>
  private readonly engineCache = new Map<string, EngineRuntimeCache>()
  private readonly quotaInFlight = new Map<string, Promise<DriverQuotaProbeOutcome>>()
  private readonly lastQuotaProbeAt = new Map<string, number>()
  private quotaRevision = 0
  private readonly trackedSessions = new Map<string, TrackedSession>()
  private readonly lastEmittedSubagentCatalogByKey = new Map<string, string>()
  private readonly hotSessionLru = new Set<string>()
  private readonly eventsLoadInFlight = new Map<string, Promise<TrackedSession | undefined>>()
  private readonly agyParentNeedsCorrelation = new Set<string>()
  private backgroundSlimmingTimer?: ReturnType<typeof setTimeout>
  private backgroundSlimmingInFlight?: Promise<void>
  private readonly backgroundSlimmingSkipIds = new Set<string>()
  private readonly backgroundSlimmingRetryCounts = new Map<string, number>()
  private startupLoadDurationMs = 0
  private startupTotalSessions = 0
  private startupIndexHits = 0
  private startupIndexedFromJson = 0
  private startupSkippedCorrupt = 0
  private lazyHydrations = 0
  private syncFallbackHydrations = 0
  private lruEvictions = 0
  private ttlEvictions = 0
  private evictedEventsBytesTotal = 0
  private backgroundSlimmedFiles = 0
  private backgroundSlimmedSavedBytes = 0
  private readonly activeMcpTerminalCalls = new Map<string, ActiveMcpTerminalCallEntry[]>()
  private readonly pendingMcpTerminalChunks = new Map<
    string,
    Map<string, { readonly event: MetisTerminalOutputChunkEvent; readonly bufferedAt: number }>
  >()
  private readonly detachedMcpTerminalTaskIds = new Map<string, Set<string>>()
  private readonly detachPolicyChangeListener?: () => void
  private static readonly HOST_DRAIN_ABORT_REASON = 'host_drain'
  private persistedLoaded = false
  private persistedLoadPromise?: Promise<void>
  private disposed = false
  private drainQueuesPaused = false
  private readonly dirtySessions = new Set<string>()
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly respawningSessions = new Map<string, Promise<void>>()
  private readonly agyParentLastSyncAt = new Map<string, number>()
  private readonly agyParentSyncInFlight = new Map<string, Promise<void>>()
  private readonly agyChildHydration = new Map<string, AgyChildHydrationState>()
  private readonly agyChildHydrateInFlight = new Map<string, Promise<number>>()
  private readonly artifactRefreshQueue = new Map<string, Promise<unknown>>()
  private readonly idleTimer?: ReturnType<typeof setInterval>
  private startupQuotaWarmupTimer?: ReturnType<typeof setTimeout>
  private config: AcpEnginesConfigFile

  constructor(options: MetisAcpServiceOptions) {
    this.configFile = options.configFile
    this.metisHome = options.metisHome?.trim()
      ? resolve(options.metisHome.trim())
      : dirname(resolve(options.configFile))
    this.sessionsDir = options.sessionsDir
      ? resolve(options.sessionsDir)
      : resolveMetisAcpSessionsDir(dirname(resolve(options.configFile)))
    const trimmedSharedCwd = options.sharedSpawnCwd?.trim()
    this.sharedSpawnCwd = trimmedSharedCwd
      ? resolve(trimmedSharedCwd)
      : resolveMetisAcpCwdDir(dirname(resolve(options.configFile)))
    this.now = options.now ?? (() => Date.now())
    this.execCommand = options.execCommand ?? defaultExecCommand
    const ensureSpawnCwd = (): string => this.ensureSharedSpawnCwd()
    this.probeClient =
      options.probeClient ??
      (options.spawnImpl
        ? createProbeClientWithSpawn(options.spawnImpl, ensureSpawnCwd)
        : (driver, commandOverride, env) =>
            defaultProbeClient(driver, commandOverride, env, ensureSpawnCwd))
    this.userShellPathResolver = options.resolveUserShellPath ?? resolveUserShellPath
    this.agyBrainDir = options.agyBrainDir
    this.agyArtifactReader = createAgyBrainArtifactReader(options.agyBrainDir)
    this.discoverAgySubagentsImpl = options.discoverAgySubagents ?? discoverAgySubagents
    const legacyTranscriptReader = options.readAgySubagentTranscript
    this.readAgySubagentTranscriptEntriesImpl =
      options.readAgySubagentTranscriptEntries ??
      (legacyTranscriptReader
        ? async (childId, opts) => {
            const events = await legacyTranscriptReader(childId, opts)
            return events.map((event) => ({ event }))
          }
        : readAgySubagentTranscriptEntries)
    this.eventBus = options.eventBus ?? new SessionEventBus()
    this.mcpCatalogProvider = options.mcpCatalogProvider ?? EMPTY_HOST_MCP_CATALOG_PROVIDER
    this.roleRegistry = options.roleRegistry
    this.sessionPolicyRegistry = options.sessionPolicyRegistry
    this.agyRoleCompiler = options.agyRoleCompiler
    this.projectEnvResolver = options.projectEnvResolver
    this.internalCapabilityBridge = options.internalCapabilityBridge
    this.metisTerminalService = options.metisTerminalService
    this.terminalBackend = options.terminalBackend ?? 'native'
    this.delegationBackend = options.delegationBackend ?? 'native'
    this.metisConfigService = options.metisConfigService
    this.skillRegistry = options.skillRegistry
    this.getPreferredLoopbackOrigin = options.getPreferredLoopbackOrigin
    this.platform = options.platform ?? process.platform
    this.sessionIndex = new AcpSessionIndexStore(this.sessionsDir)
    this.maxHotSessionEventsBytes = resolveBudgetOption(
      options.maxHotSessionEventsBytes,
      'METIS_ACP_HOT_EVENTS_MAX_BYTES',
      DEFAULT_MAX_HOT_SESSION_EVENTS_BYTES,
      1,
      true,
    )
    this.maxHotSessions = resolveBudgetOption(
      options.maxHotSessions,
      'METIS_ACP_MAX_HOT_SESSIONS',
      DEFAULT_MAX_HOT_SESSIONS,
      0,
      true,
    )
    this.hotIdleTtlMs = resolveBudgetOption(
      options.hotIdleTtlMs,
      'METIS_ACP_HOT_IDLE_TTL_MS',
      DEFAULT_HOT_IDLE_TTL_MS,
      0,
      true,
    )
    this.maxToolOutputBytes = resolveMaxToolOutputBytes(options.maxToolOutputBytes)
    this.backgroundSlimmingEnabled = options.backgroundSlimmingEnabled ?? true
    this.backgroundSlimmingMinBytes =
      typeof options.backgroundSlimmingMinBytes === 'number' &&
      Number.isFinite(options.backgroundSlimmingMinBytes) &&
      options.backgroundSlimmingMinBytes >= 0
        ? Math.floor(options.backgroundSlimmingMinBytes)
        : DEFAULT_BACKGROUND_SLIMMING_MIN_BYTES
    this.backgroundSlimmingInitialDelayMs =
      typeof options.backgroundSlimmingInitialDelayMs === 'number' &&
      Number.isFinite(options.backgroundSlimmingInitialDelayMs) &&
      options.backgroundSlimmingInitialDelayMs >= 0
        ? Math.floor(options.backgroundSlimmingInitialDelayMs)
        : DEFAULT_BACKGROUND_SLIMMING_INITIAL_DELAY_MS
    this.backgroundSlimmingIntervalMs =
      typeof options.backgroundSlimmingIntervalMs === 'number' &&
      Number.isFinite(options.backgroundSlimmingIntervalMs) &&
      options.backgroundSlimmingIntervalMs >= 0
        ? Math.floor(options.backgroundSlimmingIntervalMs)
        : DEFAULT_BACKGROUND_SLIMMING_INTERVAL_MS
    this.readSessionFile =
      options.readSessionFile ?? ((filePath: string) => readFile(filePath, 'utf8'))
    this.config = this.loadConfig()
    this.persistedLoadPromise = this.loadPersistedSessionsAsync()
    if (this.sessionPolicyRegistry && this.internalCapabilityBridge) {
      this.detachPolicyChangeListener = this.sessionPolicyRegistry.addPolicyChangeListener(
        (sessionId) => {
          this.internalCapabilityBridge?.clearApprovalTickets(sessionId)
        },
      )
    }

    this.authTerminalManager =
      options.authTerminalManager ??
      new AuthTerminalManager({
        now: this.now,
        ...(options.authTerminalSpawn ? { spawnProcess: options.authTerminalSpawn } : {}),
      })

    this.supervisor =
      options.supervisor ??
      new AcpSupervisor({
        maxConcurrentTurns: resolveAcpMaxConcurrentTurns(options.maxConcurrentTurns),
        idleTimeoutMs: options.idleTimeoutMs ?? 15 * 60 * 1000,
        sharedSpawnCwd: this.sharedSpawnCwd,
        now: this.now,
        spawnImpl: options.spawnImpl,
        ...(options.terminalSpawn ? { terminalSpawn: options.terminalSpawn } : {}),
        resolveTerminalEnv: (sessionKey, context) =>
          this.resolveTerminalEnvForSession(sessionKey, context),
        onEvent: (sessionKey, event) => this.handleSessionEvent(sessionKey, event),
        onAuthStatusUpdate: (update) => this.handleAuthStatusUpdate(update),
        onPermissionRequest: (sessionKey, req) => this.handlePermissionRequest(sessionKey, req),
        onElicitationRequest: (sessionKey, req) => this.handleElicitationRequest(sessionKey, req),
      })

    if (!options.supervisor) {
      this.idleTimer = setInterval(() => {
        void this.reapIdleSessions().catch(() => {})
      }, 60_000)
      this.idleTimer.unref?.()
    }

    const warmupDelayMs =
      options.startupQuotaWarmupDelayMs === undefined
        ? DEFAULT_STARTUP_QUOTA_WARMUP_DELAY_MS
        : options.startupQuotaWarmupDelayMs
    if (
      typeof warmupDelayMs === 'number' &&
      Number.isFinite(warmupDelayMs) &&
      warmupDelayMs >= 0
    ) {
      this.startupQuotaWarmupTimer = setTimeout(() => {
        this.startupQuotaWarmupTimer = undefined
        if (this.disposed) return
        void this.refreshQuotas({ mode: 'auto' }).catch(() => {})
      }, Math.floor(warmupDelayMs))
      this.startupQuotaWarmupTimer.unref?.()
    }
  }

  /** Return the shared in-process wakeup bus for session event long-polling. */
  getEventBus(): SessionEventBus {
    return this.eventBus
  }

  /**
   * Temporarily release an active turn's executing slot while waiting on external work
   * (e.g. synchronous delegated subagent wait). Returns an idempotent unpark callback.
   */
  parkSessionTurn(sessionId: string): () => void {
    return this.supervisor.parkSessionTurn(sessionId)
  }

  /** Return the resolved Metis permission mode for an active tracked ACP session. */
  getSessionPermissionMode(sessionId: string): HostPermissionMode | undefined {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) return undefined
    return this.resolvePermissionMode(tracked)
  }

  private clearMcpTerminalTracking(sessionId: string): void {
    this.activeMcpTerminalCalls.delete(sessionId)
    this.pendingMcpTerminalChunks.delete(sessionId)
    this.detachedMcpTerminalTaskIds.delete(sessionId)
  }

  private markDetachedMcpTerminalTaskId(
    sessionId: string,
    taskId: string | undefined,
  ): void {
    const trimmed = taskId?.trim()
    if (!trimmed) return
    let set = this.detachedMcpTerminalTaskIds.get(sessionId)
    if (!set) {
      set = new Set<string>()
      this.detachedMcpTerminalTaskIds.set(sessionId, set)
    }
    set.delete(trimmed)
    set.add(trimmed)
    while (set.size > MAX_DETACHED_MCP_TERMINAL_TASK_IDS_PER_SESSION) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
    const pendingMap = this.pendingMcpTerminalChunks.get(sessionId)
    if (pendingMap) {
      pendingMap.delete(trimmed)
      if (pendingMap.size === 0) {
        this.pendingMcpTerminalChunks.delete(sessionId)
      }
    }
  }

  private isDetachedMcpTerminalTaskId(sessionId: string, taskId: string): boolean {
    const set = this.detachedMcpTerminalTaskIds.get(sessionId)
    if (!set || !set.has(taskId)) return false
    set.delete(taskId)
    set.add(taskId)
    return true
  }

  private async cleanupSessionCapabilities(sessionId: string): Promise<void> {
    this.clearMcpTerminalTracking(sessionId)
    this.internalCapabilityBridge?.revokeSessionTokens(sessionId)
    if (this.metisTerminalService) {
      try {
        await this.metisTerminalService.cleanupSession(sessionId)
      } catch {
        // Best-effort cleanup of session-owned terminal tasks.
      }
    }
  }

  private recordCapabilityApprovalTicketIfApplicable(
    sessionId: string,
    ticket: CapabilityApprovalTicketRef | undefined,
    approvedLevel: ApprovalTicketLevel,
  ): void {
    if (!ticket || !this.internalCapabilityBridge) return
    this.internalCapabilityBridge.recordApprovalTicket({
      sessionId,
      server: ticket.server,
      tool: ticket.tool,
      argsDigest: ticket.argsDigest,
      approvedLevel,
    })
  }

  private resolveDelegationContextForSession(params: {
    readonly role: MetisRoleSpec
    readonly origin?: HostSessionOrigin
    readonly parentSessionId?: string
    readonly subagentMode?: AcpSubagentMode
    readonly delegationDepth?: number
    readonly effectiveMaxDepth?: number
    readonly parentRoleId?: string
    readonly parentRoleName?: string
    readonly workId?: string
  }): MetisPromptDelegationContext {
    const workId = optStr(params.workId)
    const base: MetisPromptDelegationContext = this.sessionPolicyRegistry
      ? this.sessionPolicyRegistry.computeDelegationContext({
          role: params.role,
          ...(params.origin ? { origin: params.origin } : {}),
          ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
          ...(params.subagentMode ? { subagentMode: params.subagentMode } : {}),
          ...(params.delegationDepth !== undefined
            ? { delegationDepth: params.delegationDepth }
            : {}),
          ...(workId ? { workId } : {}),
        })
      : {
          ...(params.origin === 'subagent' || params.parentSessionId ? { isSubagent: true } : {}),
          ...(params.subagentMode === 'one-shot'
            ? { subagentMode: 'one_shot' as const }
            : params.subagentMode === 'continuable'
              ? { subagentMode: 'continuable' as const }
              : {}),
          currentDepth:
            params.delegationDepth ??
            (params.origin === 'subagent' || params.parentSessionId ? 1 : 0),
          effectiveMaxDepth:
            params.role.delegation?.maxDepth ??
            (params.role.capabilities.includes('agents.delegate') ? 2 : 0),
          ...(workId ? { workBound: true } : {}),
        }

    const parentRoleId = optStr(params.parentRoleId) ?? base.parentRoleId
    const parentRoleName = optStr(params.parentRoleName) ?? base.parentRoleName
    const currentDepth =
      params.delegationDepth !== undefined
        ? Math.max(params.delegationDepth, base.currentDepth ?? 0)
        : base.currentDepth
    const effectiveMaxDepth =
      params.effectiveMaxDepth !== undefined
        ? base.effectiveMaxDepth !== undefined
          ? Math.min(params.effectiveMaxDepth, base.effectiveMaxDepth)
          : params.effectiveMaxDepth
        : base.effectiveMaxDepth

    return {
      ...(base.isSubagent ? { isSubagent: true } : {}),
      ...(parentRoleId ? { parentRoleId } : {}),
      ...(parentRoleName ? { parentRoleName } : {}),
      ...(base.subagentMode ? { subagentMode: base.subagentMode } : {}),
      ...(currentDepth !== undefined ? { currentDepth } : {}),
      ...(effectiveMaxDepth !== undefined ? { effectiveMaxDepth } : {}),
      ...(base.workBound || workId ? { workBound: true } : {}),
    }
  }

  private async prepareLaunchMcpSpecs(params: {
    readonly sessionId: string
    readonly driverId: string
    readonly cwd: string
    readonly runtimeEnv: NodeJS.ProcessEnv
    readonly userSpecs?: readonly AcpMcpServerSpec[]
    readonly capabilities?: AcpAgentCapabilities
    readonly resolvedRole?: MetisRoleSpec
    readonly origin?: HostSessionOrigin
    readonly remainingDelegationDepth?: number
  }): Promise<{
    readonly specs: readonly AcpMcpServerSpec[] | undefined
    readonly issuedCapabilityToken: boolean
    readonly attachedBuiltinMcpServers: readonly string[]
  }> {
    if (params.origin === 'sidecar') {
      // Hard zero-tool read-only isolation: never attach any MCP server or run projectEnvResolver.
      return {
        specs: undefined,
        issuedCapabilityToken: false,
        attachedBuiltinMcpServers: [],
      }
    }

    // Close bypass #4: unconditionally strip any externally supplied raw `metis-work`/`metis_work`
    // spec so `metis-work` is ONLY ever attached through `InternalCapabilityBridge`.
    const baseSpecs = params.userSpecs
      ? cloneAcpMcpServerSpecs(params.userSpecs).filter(
          (spec) => !isMetisWorkMcpServerName(spec.name),
        )
      : []
    const hasExternalStdio = baseSpecs.some(
      (spec) => spec.transport !== 'http' && !isBuiltinMetisMcpSpec(spec),
    )

    let effectiveSpecs: AcpMcpServerSpec[] = baseSpecs
    if (hasExternalStdio && this.projectEnvResolver) {
      try {
        const resolved = await this.projectEnvResolver.resolveProjectEnv({
          cwd: params.cwd,
          baseEnv: params.runtimeEnv,
        })
        const projectEnvDelta = computeProjectEnvDelta(
          params.runtimeEnv,
          resolved.env,
          this.platform,
        )
        if (projectEnvDelta.length > 0) {
          effectiveSpecs = baseSpecs.map((spec) =>
            spec.transport !== 'http' && !isBuiltinMetisMcpSpec(spec)
              ? mergeProjectEnvIntoStdioMcpSpec(spec, projectEnvDelta, this.platform)
              : spec,
          )
        }
      } catch {
        // Best-effort project env resolution: never block session startup.
      }
    }

    let issuedCapabilityToken = false
    const attachedBuiltinSet = new Set<string>()
    const effectiveRole = params.resolvedRole ?? this.roleRegistry?.getRole(DEFAULT_METIS_ROLE_ID)
    const attachWork =
      this.internalCapabilityBridge !== undefined &&
      params.capabilities?.supportsStdioMcp !== false &&
      shouldAttachMetisWork(effectiveRole, params.origin)

    const capabilityBridgeActive =
      this.terminalBackend === 'metis-mcp' ||
      this.delegationBackend === 'metis-mcp' ||
      this.metisConfigService !== undefined ||
      attachWork
    if (
      capabilityBridgeActive &&
      this.internalCapabilityBridge &&
      params.capabilities?.supportsStdioMcp !== false
    ) {
      const attachTerminal =
        this.terminalBackend === 'metis-mcp' &&
        (effectiveRole ? shouldAttachMetisTerminal(effectiveRole) : true)
      const attachSearch =
        this.terminalBackend === 'metis-mcp' &&
        (effectiveRole
          ? shouldAttachMetisSearch(effectiveRole, this.platform)
          : this.platform === 'win32')
      const attachAgents =
        this.delegationBackend === 'metis-mcp' &&
        (effectiveRole
          ? shouldAttachMetisAgents(effectiveRole, params.remainingDelegationDepth)
          : false)
      const attachConfig =
        (this.delegationBackend === 'metis-mcp' || this.metisConfigService !== undefined) &&
        (effectiveRole ? shouldAttachMetisConfig(effectiveRole) : false)
      const attachSkills =
        this.skillRegistry !== undefined &&
        shouldAttachMetisSkills(effectiveRole, params.origin)
      const hasRunnableSkills =
        attachSkills && effectiveRole
          ? this.skillRegistry!.hasRunnableSkillsForRole({
              cwd: params.cwd,
              roleId: effectiveRole.id,
              roleArchetype: resolveMetisRoleArchetype(effectiveRole),
              origin: params.origin,
            })
          : false
      const enableSkillRun =
        attachSkills &&
        shouldEnableMetisSkillRun(effectiveRole, params.origin, hasRunnableSkills)

      // Rotate any previously issued tokens for this session on every spawn/respawn.
      this.internalCapabilityBridge.revokeSessionTokens(params.sessionId)

      const allowedCapabilities: InternalCapabilityScope[] = []
      if (attachTerminal) allowedCapabilities.push('terminal.exec')
      if (attachSearch) allowedCapabilities.push('search.code')
      if (attachAgents && effectiveRole) {
        const allowList = effectiveRole.delegation?.allow
        const depthAllowsSpawn =
          params.remainingDelegationDepth === undefined || params.remainingDelegationDepth > 0
        const canDelegate =
          depthAllowsSpawn &&
          effectiveRole.capabilities.includes('agents.delegate') &&
          effectiveRole.permissions.defaults?.['agents.delegate'] !== 'deny' &&
          (allowList === undefined || allowList.length > 0)
        const canMessage =
          effectiveRole.capabilities.includes('agents.message') &&
          effectiveRole.permissions.defaults?.['agents.message'] !== 'deny'
        if (canDelegate) allowedCapabilities.push('agents.delegate')
        if (canMessage) allowedCapabilities.push('agents.message')
      }
      if (attachConfig) allowedCapabilities.push('metis.config')
      if (attachSkills) {
        allowedCapabilities.push('skills.read')
        if (enableSkillRun) allowedCapabilities.push('skills.exec')
      }
      if (attachWork && effectiveRole) {
        if (
          effectiveRole.capabilities.includes('work.read') &&
          effectiveRole.permissions.defaults?.['work.read'] !== 'deny'
        ) {
          allowedCapabilities.push('work.read')
        }
        if (
          effectiveRole.capabilities.includes('work.signal') &&
          effectiveRole.permissions.defaults?.['work.signal'] !== 'deny'
        ) {
          allowedCapabilities.push('work.signal')
        }
        if (
          effectiveRole.capabilities.includes('work.mutate') &&
          effectiveRole.permissions.defaults?.['work.mutate'] !== 'deny'
        ) {
          allowedCapabilities.push('work.mutate')
        }
      }

      if (allowedCapabilities.length > 0) {
        let preferredOrigin: string | undefined
        try {
          preferredOrigin = this.getPreferredLoopbackOrigin?.()
        } catch {
          preferredOrigin = undefined
        }
        const baseUrl =
          await this.internalCapabilityBridge.ensureLoopbackBaseUrl(preferredOrigin)
        const issued = this.internalCapabilityBridge.issueToken({
          sessionId: params.sessionId,
          driverId: params.driverId,
          cwd: params.cwd,
          allowedCapabilities,
        })
        issuedCapabilityToken = true

        const capabilitySpecs: AcpMcpServerSpec[] = []
        const appendServer = (
          server: InternalCapabilityServerName,
          extraEnv?: Readonly<Record<string, string>>,
          workPolicyOrRole?: WorkToolPolicyInput,
        ): void => {
          const cfg = buildCapabilityMcpServerConfig({
            server,
            baseUrl,
            token: issued.token,
            ...(extraEnv ? { extraEnv } : {}),
          })
          capabilitySpecs.push({
            transport: 'stdio',
            name: cfg.name,
            command: cfg.command,
            args: [...cfg.args],
            env: Object.entries(cfg.env).map(([name, value]) => ({ name, value })),
            estimatedSchemaBytes:
              server === 'metis-work'
                ? getCapabilityMcpToolsByteSize('metis-work', workPolicyOrRole ?? 'explorer')
                : server === 'metis-skills'
                  ? getCapabilityMcpToolsByteSize('metis-skills', 'orchestrator', enableSkillRun)
                  : getCapabilityMcpToolsByteSize(server),
          })
          attachedBuiltinSet.add(server)
        }
        if (attachTerminal) appendServer('metis-terminal')
        if (attachSearch) appendServer('metis-search')
        if (attachAgents) appendServer('metis-agents')
        if (attachConfig) appendServer('metis-config')
        if (attachSkills) {
          appendServer(
            'metis-skills',
            enableSkillRun ? { METIS_SKILLS_ENABLE_RUN: '1' } : undefined,
          )
        }
        if (attachWork) {
          const workMcpRole = resolveWorkMcpRoleForSession(effectiveRole, params.origin)
          const workPolicy = resolveWorkToolPolicyForMetisRole(effectiveRole, {
            ...(params.origin ? { origin: params.origin } : {}),
          })
          appendServer(
            'metis-work',
            {
              METIS_WORK_MCP_ROLE: workMcpRole,
              METIS_WORK_TOOL_POLICY: JSON.stringify(workPolicy),
            },
            workPolicy,
          )
        }

        const builtinNames = new Set(capabilitySpecs.map((s) => s.name))
        effectiveSpecs = [
          ...effectiveSpecs.filter((spec) => !builtinNames.has(spec.name)),
          ...capabilitySpecs,
        ]
      }
    }

    return {
      specs: effectiveSpecs.length > 0 ? effectiveSpecs : undefined,
      issuedCapabilityToken,
      attachedBuiltinMcpServers: [...attachedBuiltinSet],
    }
  }

  private getHashedBuiltinMcpServers(tracked: TrackedSession): readonly string[] | undefined {
    if (tracked.driverId !== 'agy') return undefined
    const attached = tracked.attachedBuiltinMcpServers
    return attached && attached.length > 0 ? attached : undefined
  }

  /**
   * Push a 50ms-throttled live output chunk from `MetisTerminalService` into the
   * tracked session's event stream for the active `metis-terminal/run_command` call.
   * Never throws if the session is gone or has no active tool call.
   */
  pushLiveMcpTerminalOutput(event: MetisTerminalOutputChunkEvent): void {
    try {
      const tracked = this.trackedSessions.get(event.sessionId)
      if (!tracked) return
      if (this.isDetachedMcpTerminalTaskId(event.sessionId, event.taskId)) {
        return
      }

      const activeList = this.activeMcpTerminalCalls.get(event.sessionId)
      const matched = this.matchActiveMcpTerminalEntry(activeList, event)
      if (!matched) {
        this.bufferPendingMcpTerminalChunk(event)
        return
      }

      this.emitLiveMcpTerminalUpdate(tracked, matched, event)
      if (!event.running) {
        this.markDetachedMcpTerminalTaskId(event.sessionId, event.taskId)
        if (activeList) {
          const idx = activeList.indexOf(matched)
          if (idx >= 0) activeList.splice(idx, 1)
          if (activeList.length === 0) {
            this.activeMcpTerminalCalls.delete(event.sessionId)
          }
        }
      }
    } catch {
      // Never throw from live streaming callbacks.
    }
  }

  private matchActiveMcpTerminalEntry(
    activeList: ActiveMcpTerminalCallEntry[] | undefined,
    event: MetisTerminalOutputChunkEvent,
  ): ActiveMcpTerminalCallEntry | undefined {
    if (!activeList || activeList.length === 0) return undefined
    const byTaskId = activeList.find((entry) => entry.taskId === event.taskId)
    if (byTaskId) return byTaskId

    const targetCmd = event.command.trim()
    const byCommand = activeList.find(
      (entry) =>
        entry.taskId === undefined &&
        entry.command !== undefined &&
        entry.command.trim() === targetCmd,
    )
    if (byCommand) {
      byCommand.taskId = event.taskId
      return byCommand
    }

    const unbound = activeList.filter((entry) => entry.taskId === undefined)
    if (unbound.length === 1 && unbound[0]!.command === undefined) {
      unbound[0]!.taskId = event.taskId
      return unbound[0]
    }
    return undefined
  }

  private bufferPendingMcpTerminalChunk(event: MetisTerminalOutputChunkEvent): void {
    const nowMs = this.now()
    let sessionMap = this.pendingMcpTerminalChunks.get(event.sessionId)
    if (!sessionMap) {
      sessionMap = new Map()
      this.pendingMcpTerminalChunks.set(event.sessionId, sessionMap)
    }
    for (const [taskId, entry] of sessionMap.entries()) {
      if (nowMs - entry.bufferedAt > PENDING_MCP_TERMINAL_CHUNK_TTL_MS) {
        sessionMap.delete(taskId)
      }
    }
    sessionMap.delete(event.taskId)
    sessionMap.set(event.taskId, { event, bufferedAt: nowMs })
    while (sessionMap.size > MAX_PENDING_MCP_TERMINAL_CHUNKS_PER_SESSION) {
      const oldest = sessionMap.keys().next().value
      if (oldest === undefined) break
      sessionMap.delete(oldest)
    }
  }

  private emitLiveMcpTerminalUpdate(
    tracked: TrackedSession,
    entry: ActiveMcpTerminalCallEntry,
    event: MetisTerminalOutputChunkEvent,
  ): void {
    let existingEvent: AcpToolCallSessionEvent | undefined
    for (let i = tracked.events.length - 1; i >= 0; i -= 1) {
      const ev = tracked.events[i]?.event
      if (ev?.kind === 'tool_call' && ev.tool.toolCallId === entry.toolCallId) {
        existingEvent = ev
        break
      }
    }
    if (!existingEvent) return

    const prevTool = existingEvent.tool
    const prevTerminal =
      prevTool.status === 'completed' ||
      prevTool.status === 'failed' ||
      prevTool.status === 'cancelled'
    if (prevTerminal && event.running) {
      return
    }

    const nextStatus: AcpToolCallSnapshot['status'] = event.running
      ? 'in_progress'
      : !event.oomKilled && event.exitCode === 0
        ? 'completed'
        : 'failed'
    const tailBytes = Buffer.byteLength(event.outputTail, 'utf8')
    const truncated = event.totalBytes > tailBytes
    const viewPayload = parseMetisToolViewPayload({
      kind: 'execute',
      command: event.command,
      ...(event.cwd ? { cwd: event.cwd } : {}),
      ...(event.outputTail.length > 0 ? { combined: event.outputTail } : {}),
      ...(event.exitCode !== null ? { exitCode: event.exitCode } : {}),
      ...(truncated ? { truncated: true } : {}),
    })

    const updatedTool: AcpEnrichedToolCallSnapshot = {
      ...prevTool,
      status: nextStatus,
      textContent: event.outputTail,
      outputTail: event.outputTail,
      streaming: event.running,
      ...(event.cwd ? { cwd: event.cwd } : {}),
      ...(event.exitCode !== null ? { exitCode: event.exitCode } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(viewPayload ? { viewPayload } : {}),
    }

    this.appendTrackedEvent(
      tracked,
      {
        kind: 'tool_call',
        sessionId: existingEvent.sessionId,
        tool: updatedTool,
      },
      this.now(),
    )
    this.scheduleSessionFlush(tracked.sessionId)
  }

  private trackMcpTerminalToolCall(
    tracked: TrackedSession,
    event: AcpToolCallSessionEvent,
    ts: number,
  ): AcpToolCallSessionEvent {
    const tool = event.tool
    const isTerminalStatus =
      tool.status === 'completed' || tool.status === 'failed' || tool.status === 'cancelled'
    const existingListBefore = this.activeMcpTerminalCalls.get(tracked.sessionId)
    const existingEntry = existingListBefore?.find((e) => e.toolCallId === tool.toolCallId)

    const knownMcpServers = normalizeMcpServerNames([
      ...(tracked.mcpServerNames ?? []),
      ...(tracked.inlineMcpServers?.map((s) => s.name) ?? []),
      ...BUILTIN_KNOWN_MCP_SERVERS,
    ])
    const hashedBuiltinMcpServers = this.getHashedBuiltinMcpServers(tracked)
    const parsedMcp = parseMcpToolCall({
      ...(tool.name ? { name: tool.name } : {}),
      ...(tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
      ...(tool._meta !== undefined ? { meta: tool._meta } : {}),
      knownMcpServers,
      ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
    })
    const isRunCommandMcp =
      parsedMcp.isMcp &&
      isMetisTerminalMcpServer(parsedMcp.mcpServer) &&
      parsedMcp.mcpTool?.trim().toLowerCase() === 'run_command'

    if (!isRunCommandMcp && !existingEntry) {
      return event
    }

    if (isTerminalStatus) {
      if (existingEntry?.taskId) {
        this.markDetachedMcpTerminalTaskId(tracked.sessionId, existingEntry.taskId)
      }
      const outputTaskId =
        extractTaskIdFromUnknownPayload(tool.rawOutput) ??
        extractTaskIdFromUnknownPayload(tool.textContent)
      if (outputTaskId) {
        this.markDetachedMcpTerminalTaskId(tracked.sessionId, outputTaskId)
      }
      if (existingListBefore) {
        const filtered = existingListBefore.filter((e) => e.toolCallId !== tool.toolCallId)
        if (filtered.length === 0) {
          this.activeMcpTerminalCalls.delete(tracked.sessionId)
        } else {
          this.activeMcpTerminalCalls.set(tracked.sessionId, filtered)
        }
      }
      return event
    }

    const inputRec = parsedMcp.isLazyCall
      ? parsedMcp.unwrappedInput
      : stripMcpSyntheticInputKeys(extractRawInputRecordForTicket(tool.rawInput))
    const command =
      inputRec && typeof inputRec.command === 'string' && inputRec.command.trim().length > 0
        ? inputRec.command.trim()
        : undefined

    let activeList = this.activeMcpTerminalCalls.get(tracked.sessionId)
    if (!activeList) {
      activeList = []
      this.activeMcpTerminalCalls.set(tracked.sessionId, activeList)
    }
    let entry = activeList.find((e) => e.toolCallId === tool.toolCallId)
    if (!entry) {
      entry = {
        toolCallId: tool.toolCallId,
        ...(command ? { command } : {}),
        startedAt: ts,
      }
      activeList.push(entry)
      while (activeList.length > MAX_TRACKED_TERMINALS_PER_SESSION) {
        const evicted = activeList.shift()
        if (evicted?.taskId) {
          this.markDetachedMcpTerminalTaskId(tracked.sessionId, evicted.taskId)
        }
      }
    } else if (entry.command === undefined && command !== undefined) {
      entry.command = command
    }

    // Flush any chunk buffered milliseconds before ACP delivered `tool_call`.
    const pendingMap = this.pendingMcpTerminalChunks.get(tracked.sessionId)
    if (pendingMap && pendingMap.size > 0) {
      let matchedPendingKey: string | undefined
      let matchedPendingEvent: MetisTerminalOutputChunkEvent | undefined
      for (const [taskId, pending] of pendingMap.entries()) {
        if (
          ts - pending.bufferedAt > PENDING_MCP_TERMINAL_CHUNK_TTL_MS ||
          this.isDetachedMcpTerminalTaskId(tracked.sessionId, taskId)
        ) {
          pendingMap.delete(taskId)
          continue
        }
        if (
          entry.taskId === taskId ||
          (command && pending.event.command.trim() === command) ||
          (!command && entry.command === undefined && pendingMap.size === 1)
        ) {
          matchedPendingKey = taskId
          matchedPendingEvent = pending.event
          break
        }
      }
      if (matchedPendingKey && matchedPendingEvent) {
        pendingMap.delete(matchedPendingKey)
        if (pendingMap.size === 0) {
          this.pendingMcpTerminalChunks.delete(tracked.sessionId)
        }
        entry.taskId = matchedPendingEvent.taskId
        const tailBytes = Buffer.byteLength(matchedPendingEvent.outputTail, 'utf8')
        const truncated = matchedPendingEvent.totalBytes > tailBytes
        const viewPayload = parseMetisToolViewPayload({
          kind: 'execute',
          command: matchedPendingEvent.command,
          ...(matchedPendingEvent.cwd ? { cwd: matchedPendingEvent.cwd } : {}),
          ...(matchedPendingEvent.outputTail.length > 0
            ? { combined: matchedPendingEvent.outputTail }
            : {}),
          ...(matchedPendingEvent.exitCode !== null
            ? { exitCode: matchedPendingEvent.exitCode }
            : {}),
          ...(truncated ? { truncated: true } : {}),
        })
        if (!matchedPendingEvent.running) {
          this.markDetachedMcpTerminalTaskId(tracked.sessionId, matchedPendingEvent.taskId)
          const idx = activeList.indexOf(entry)
          if (idx >= 0) activeList.splice(idx, 1)
          if (activeList.length === 0) {
            this.activeMcpTerminalCalls.delete(tracked.sessionId)
          }
        }
        return {
          ...event,
          tool: {
            ...tool,
            status: matchedPendingEvent.running
              ? 'in_progress'
              : matchedPendingEvent.exitCode === 0
                ? 'completed'
                : 'failed',
            textContent: matchedPendingEvent.outputTail,
            outputTail: matchedPendingEvent.outputTail,
            streaming: matchedPendingEvent.running,
            ...(matchedPendingEvent.cwd ? { cwd: matchedPendingEvent.cwd } : {}),
            ...(matchedPendingEvent.exitCode !== null
              ? { exitCode: matchedPendingEvent.exitCode }
              : {}),
            ...(truncated ? { truncated: true } : {}),
            ...(viewPayload ? { viewPayload } : {}),
          },
        }
      }
    }

    return event
  }

  /** Record a platform-orchestrated compaction summary rollover event on a tracked session. */
  recordCompactionSummary(sessionId: string, summary: string, compactionId?: string): void {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) return
    const ts = this.now()
    this.appendTrackedEvent(
      tracked,
      {
        kind: 'compaction_update',
        sessionId,
        ...(compactionId ? { compactionId } : {}),
        status: 'completed',
        summary,
      },
      ts,
    )
    this.flushSessionNow(tracked)
  }

  private ensureSharedSpawnCwd(): string {
    mkdirSync(this.sharedSpawnCwd, { recursive: true, mode: 0o700 })
    return this.sharedSpawnCwd
  }

  /** Whether the async persisted session warm-up has finished. */
  isPersistedSessionsLoaded(): boolean {
    return this.persistedLoaded
  }

  /** Await single-flight async loading of persisted ACP session files from disk. */
  async ensurePersistedSessionsLoaded(): Promise<void> {
    if (this.persistedLoaded) return
    if (this.persistedLoadPromise) {
      await this.persistedLoadPromise
    }
  }

  private computeTrackedMetaVersion(
    tracked: TrackedSession,
    engine?: AcpEngineSummary,
  ): string {
    const subagentChildren = this.buildSubagentChildrenSummary(tracked)?.map((child) => ({
      id: child.id,
      mode: child.mode,
      label: child.label,
      name: child.name,
      state: this.trackedSessions.get(child.id)?.state,
    }))
    const pendingQuestions = Array.from(tracked.pendingElicitations.values()).map((entry) => ({
      requestId: entry.view.requestId,
      mode: entry.view.mode,
      title: entry.view.title,
      url: entry.view.url,
      awaitingExternal: entry.view.awaitingExternal,
    }))
    const lastTelemetry = tracked.lastTelemetry
    const turnTelemetry = lastTelemetry
      ? {
          tokPerSec: lastTelemetry.estimatedTokPerSec,
          ttftMs: lastTelemetry.ttftMs,
          llmMs: lastTelemetry.llmMs,
          toolMs: lastTelemetry.toolDurationMs,
          totalMs: lastTelemetry.totalMs,
          outputTokens: lastTelemetry.usage?.outputTokens,
        }
      : undefined
    return computeSessionMetaVersion({
      state: tracked.state,
      archived: tracked.archived,
      model: tracked.model,
      effort: tracked.thoughtLevel,
      permissionMode: this.resolvePermissionMode(tracked),
      title: tracked.title,
      configOptions: tracked.configOptions,
      availableCommands: tracked.availableCommands,
      plan: tracked.plan,
      pendingQuestions,
      turnTelemetry,
      quotaRevision: this.quotaRevision,
      quotaSourceKey: engine?.quota ? `acp:${tracked.driverId}` : undefined,
      quotaCapturedAtMs: engine?.quota?.capturedAtMs,
      engineTierId: engine?.tier?.id ?? tracked.tier?.id,
      engineQuotaCooldownUntilMs: engine?.quotaCooldownUntilMs,
      engineQuotaCapturedAtMs: engine?.quota?.capturedAtMs,
      subagentChildren,
      subagentLabel: tracked.subagentLabel,
      subagentName: tracked.subagentName,
      subagentCanCancel: tracked.subagentCanCancel,
      pendingPermissionIds: Array.from(tracked.pendingPermissions.keys()),
      queuedCount: tracked.promptQueue.length,
      queuedMessageIds: [
        ...tracked.promptQueue.map((entry) => `${entry.id}:${entry.previewText}`),
        ...(tracked.queuePaused
          ? [`__paused:${tracked.queuePausedReason ?? 'host_restart'}`]
          : []),
      ],
      latestCursorId: tracked.latestCursorId,
      historyRevision: tracked.historyRevision,
      artifacts: tracked.artifacts,
    })
  }

  private getRuntimeEnv(): Promise<NodeJS.ProcessEnv> {
    this.runtimeEnvPromise ??= this.loadRuntimeEnv()
    return this.runtimeEnvPromise
  }

  private async loadRuntimeEnv(): Promise<NodeJS.ProcessEnv> {
    const env = await resolveHostCommandEnv({
      userShellPathResolver: this.userShellPathResolver,
    })
    delete env.DIRENV_DIFF
    return env
  }

  /**
   * Resolve command-level environment variables for ACP `terminal/create` without
   * ever injecting `.envrc` variables into the external ACP engine host process
   * or read-only `sidecar` sessions (I6).
   */
  private async resolveTerminalEnvForSession(
    sessionKey: string | undefined,
    context: AcpTerminalEnvResolveContext,
  ): Promise<NodeJS.ProcessEnv> {
    const runtimeEnv = await this.getRuntimeEnv()
    const cleanRuntimeEnv: NodeJS.ProcessEnv = { ...runtimeEnv }
    delete cleanRuntimeEnv.DIRENV_DIFF

    const tracked = sessionKey ? this.trackedSessions.get(sessionKey) : undefined
    const policyBinding = sessionKey
      ? this.sessionPolicyRegistry?.getSessionBinding(sessionKey)
      : undefined
    const managedSession = sessionKey ? this.supervisor.getSession(sessionKey) : undefined
    const sessionCwd = tracked?.cwd ?? (managedSession?.cwd || undefined)
    const isSidecar =
      tracked?.origin === 'sidecar' ||
      policyBinding?.origin === 'sidecar' ||
      (sessionCwd ? isMetisWorkSidecarPath(sessionCwd, this.metisHome) : false)

    if (isSidecar || !this.projectEnvResolver) {
      return cleanRuntimeEnv
    }

    const rawCmdCwd = context.cwd?.trim()
    let targetCwd: string | undefined
    if (rawCmdCwd) {
      const expanded = expandHostCwd(rawCmdCwd, cleanRuntimeEnv)
      targetCwd = isAbsolute(expanded)
        ? resolve(expanded)
        : sessionCwd
          ? resolve(sessionCwd, expanded)
          : resolve(expanded)
    } else if (sessionCwd) {
      targetCwd = sessionCwd
    }

    if (!targetCwd || isMetisWorkSidecarPath(targetCwd, this.metisHome)) {
      return cleanRuntimeEnv
    }

    try {
      const resolved = await this.projectEnvResolver.resolveProjectEnv({
        cwd: targetCwd,
        baseEnv: cleanRuntimeEnv,
      })
      const out: NodeJS.ProcessEnv = { ...resolved.env }
      delete out.DIRENV_DIFF
      return out
    } catch {
      return cleanRuntimeEnv
    }
  }

  private usesAgyBrainSidecar(tracked: TrackedSession): boolean {
    if (tracked.origin === 'subagent') return false
    const driver = this.getDriver(tracked.driverId)
    return (
      driver?.vendorPlugin?.subagentSidecarKind === 'agy-brain' ||
      tracked.driverId === 'agy'
    )
  }

  private usesAgyArtifactSidecar(tracked: TrackedSession): boolean {
    const driver = this.getDriver(tracked.driverId)
    return driver?.vendorPlugin?.artifactSidecarKind === 'agy-brain'
  }

  private isSubagentTriggerToolForSession(
    tracked: TrackedSession,
    tool: AcpToolCallSnapshot,
  ): boolean {
    const driver = this.getDriver(tracked.driverId)
    if (driver?.vendorPlugin?.isSubagentTriggerTool) {
      return driver.vendorPlugin.isSubagentTriggerTool(tool)
    }
    return isAgySubagentTriggerTool(tool)
  }

  getAllDrivers(): AcpEngineDriver[] {
    const out: AcpEngineDriver[] = Object.values(BUILTIN_ACP_DRIVERS)
    const seen = new Set(out.map((d) => d.id))
    for (const custom of this.config.customDrivers) {
      if (seen.has(custom.id)) continue
      seen.add(custom.id)
      out.push(createCustomAcpDriver(custom))
    }
    return out
  }

  getDriver(driverId: string): AcpEngineDriver | undefined {
    const normalized = normalizeAcpDriverId(driverId)
    const builtin = BUILTIN_ACP_DRIVERS[normalized]
    if (builtin) return builtin
    const custom = this.config.customDrivers.find((d) => d.id === normalized)
    return custom ? createCustomAcpDriver(custom) : undefined
  }

  hasDriver(driverId: string): boolean {
    return this.getDriver(driverId) !== undefined
  }

  private collectAllMetisSkillNames(cwd?: string): ReadonlySet<string> | undefined {
    if (!this.skillRegistry) return undefined
    const listed = this.skillRegistry.listSkills({
      ...(cwd ? { cwd } : {}),
      includeDisabled: true,
    })
    const names = new Set<string>()
    for (const s of listed.skills) names.add(s.name.toLowerCase())
    for (const sh of listed.shadowed) names.add(sh.name.toLowerCase())
    return names
  }

  private toHostEngineAuthStatus(
    driverId: string,
    result: AcpAuthStatusResult,
    fallbackMethods?: readonly AcpAuthMethod[],
  ): HostEngineAuthStatus {
    const methods =
      result.authMethods && result.authMethods.length > 0 ? result.authMethods : fallbackMethods
    return {
      engineId: `acp:${driverId}`,
      supported: result.supported,
      state: result.state,
      accounts: toPublicAuthAccounts(result.accounts),
      authMethods: toPublicAuthMethods(methods),
      checkedAtMs: result.checkedAtMs || this.now(),
    }
  }

  private notifyDriverSessions(driverId: string): void {
    for (const tracked of this.trackedSessions.values()) {
      if (tracked.driverId === driverId) {
        this.eventBus.notify(tracked.sessionId)
      }
    }
  }

  private handleAuthStatusUpdate(update: AcpAuthStatusUpdateNotification): void {
    const driverId = normalizeAcpDriverId(update.driverId)
    const cache = this.ensureCache(driverId)
    const previousState = cache.authStatus?.state
    if (update.status.authMethods && update.status.authMethods.length > 0) {
      cache.authMethods = update.status.authMethods
    }
    cache.authStatus = this.toHostEngineAuthStatus(driverId, update.status, cache.authMethods)
    if (update.status.state === 'unauthenticated' && cache.status === 'ready') {
      cache.status = 'auth_required'
    } else if (
      (update.status.state === 'authenticated' || update.status.state === 'not_required') &&
      cache.status === 'auth_required'
    ) {
      cache.status = this.config.engines[driverId]?.enabled === true ? 'ready' : 'installed'
    }
    this.quotaRevision += 1
    this.notifyDriverSessions(driverId)

    if (update.status.state === 'authenticated' && previousState !== 'authenticated') {
      const driver = this.getDriver(driverId)
      if (driver && this.isDriverQuotaEligible(driverId) && this.canProbeQuota(driver)) {
        void this.refreshDriverQuotaGuarded(driver, { mode: 'auto' }).catch(() => {})
      }
    }
  }

  private async refreshEngineAuthStatusLive(driver: AcpEngineDriver): Promise<HostEngineAuthStatus> {
    const driverId = driver.id
    const cache = this.ensureCache(driverId)
    const commandOverride = this.config.engines[driverId]?.commandOverride
    const preferredProtocolVersion = cache.capabilities?.protocolVersion
    const env = await this.getRuntimeEnv()
    try {
      const result = await this.supervisor.getAuthStatus(driver, {
        ...(commandOverride ? { commandOverride } : {}),
        env,
        ...(preferredProtocolVersion ? { preferredProtocolVersion } : {}),
      })
      if (result.authMethods && result.authMethods.length > 0) {
        cache.authMethods = result.authMethods
      }
      const nextStatus = this.toHostEngineAuthStatus(driverId, result, cache.authMethods)
      cache.authStatus = nextStatus
      if (nextStatus.state === 'unauthenticated' && cache.status === 'ready') {
        cache.status = 'auth_required'
      } else if (
        (nextStatus.state === 'authenticated' || nextStatus.state === 'not_required') &&
        cache.status === 'auth_required'
      ) {
        cache.status = this.config.engines[driverId]?.enabled === true ? 'ready' : 'installed'
      }
      this.quotaRevision += 1
      this.notifyDriverSessions(driverId)
      return nextStatus
    } catch (err) {
      const errMessage = sanitizeSingleLineText(
        err instanceof Error ? err.message : String(err),
        400,
      )
      const fallback: HostEngineAuthStatus = {
        engineId: `acp:${driverId}`,
        supported: cache.capabilities?.supportsAuthStatus ?? false,
        state: 'unknown',
        accounts: [],
        authMethods: toPublicAuthMethods(cache.authMethods),
        checkedAtMs: this.now(),
        ...(errMessage ? { errorMessage: errMessage } : {}),
      }
      cache.authStatus = fallback
      return fallback
    }
  }

  /**
   * Read engine authentication status.
   * - Never spawns subprocesses for disabled engines.
   * - Returns cached status when `!opts.refresh` and cache is populated.
   * - Queries `supervisor.getAuthStatus` when `opts.refresh` or uncached on an enabled engine.
   */
  async getEngineAuthStatus(
    rawDriverId: string,
    opts?: { readonly refresh?: boolean },
  ): Promise<HostEngineAuthStatus> {
    const driverId = normalizeAcpDriverId(rawDriverId)
    const driver = this.getDriver(driverId)
    if (!driver) {
      throw new AcpServiceError(404, 'ENGINE_NOT_FOUND', `Unknown ACP engine: ${rawDriverId}`)
    }
    const enabled = this.config.engines[driverId]?.enabled === true
    const cache = this.engineCache.get(driverId)

    // Never spawn subprocesses for disabled engines.
    if (!enabled) {
      if (cache?.authStatus) return cache.authStatus
      return {
        engineId: `acp:${driverId}`,
        supported: cache?.capabilities?.supportsAuthStatus ?? false,
        state: 'unknown',
        accounts: [],
        authMethods: toPublicAuthMethods(cache?.authMethods),
        checkedAtMs: this.now(),
      }
    }

    if (!opts?.refresh && cache?.authStatus) {
      return cache.authStatus
    }

    return this.refreshEngineAuthStatusLive(driver)
  }

  /**
   * Initiate authentication for an ACP engine using either an agent-side method
   * (`authenticate` / `auth/login`) or a host-controlled auth terminal (`type === 'terminal'`).
   * Never spawns subprocesses for disabled engines.
   */
  async authenticateEngine(
    rawDriverId: string,
    methodId: string,
  ): Promise<HostEngineAuthenticateResponse> {
    const driverId = normalizeAcpDriverId(rawDriverId)
    const driver = this.getDriver(driverId)
    if (!driver) {
      throw new AcpServiceError(404, 'ENGINE_NOT_FOUND', `Unknown ACP engine: ${rawDriverId}`)
    }
    const trimmedMethodId = typeof methodId === 'string' ? methodId.trim() : ''
    if (!trimmedMethodId) {
      throw new AcpServiceError(400, 'INVALID_REQUEST', 'Missing required field: methodId')
    }

    const enabled = this.config.engines[driverId]?.enabled === true
    const existingCache = this.engineCache.get(driverId)
    if (!enabled && existingCache?.status !== 'auth_required') {
      throw new AcpServiceError(
        409,
        'ENGINE_DISABLED',
        `ACP engine "${driverId}" is disabled; enable it before authenticating`,
      )
    }

    const cache = this.ensureCache(driverId)
    const commandOverride = this.config.engines[driverId]?.commandOverride
    const env = await this.getRuntimeEnv()

    if ((!cache.authMethods || cache.authMethods.length === 0) && enabled) {
      try {
        const probed = await this.probeClient(driver, commandOverride, env)
        cache.capabilities = probed.capabilities
        if (probed.authMethods.length > 0) {
          cache.authMethods = probed.authMethods
        }
      } catch {
        // Fall through to check auth/status or return clear method-not-found error.
      }
      if (!cache.authMethods || cache.authMethods.length === 0) {
        await this.refreshEngineAuthStatusLive(driver)
      }
    }

    const method = cache.authMethods?.find((m) => m.id === trimmedMethodId)
    if (!method) {
      throw new AcpServiceError(
        404,
        'AUTH_METHOD_NOT_FOUND',
        `Unknown auth method "${trimmedMethodId}" for engine "${driverId}"`,
      )
    }

    if (method.type?.trim().toLowerCase() === 'terminal') {
      const resolvedCommand = commandOverride?.trim() || cache.commandPath || driver.command
      let spec: ReturnType<typeof resolveTerminalAuthLaunchSpec>
      try {
        spec = resolveTerminalAuthLaunchSpec(resolvedCommand, driver.args, method)
      } catch (err) {
        throw new AcpServiceError(
          400,
          'INVALID_REQUEST',
          err instanceof Error ? err.message : String(err),
        )
      }

      const terminalSession = this.authTerminalManager.start(`acp:${driverId}`, spec, {
        baseEnv: env,
        onLoginSuccess: async () => {
          const refreshed = await this.refreshEngineAuthStatusLive(driver)
          if (this.canProbeQuota(driver)) {
            await this.refreshDriverQuotaGuarded(driver, {
              mode: 'auto',
              force: true,
            }).catch(() => {})
          }
          return refreshed
        },
      })

      return {
        ok: true,
        supported: true,
        mode: 'terminal',
        terminalSession,
      }
    }

    const preferredProtocolVersion = cache.capabilities?.protocolVersion
    const result = await this.supervisor.authenticate(driver, method.id, {
      ...(commandOverride ? { commandOverride } : {}),
      env,
      ...(preferredProtocolVersion ? { preferredProtocolVersion } : {}),
    })

    let safeVerificationUrl: string | undefined
    if (result.verificationUrl) {
      const check = sanitizeExternalElicitationUrl(result.verificationUrl)
      if (check.safe && check.url) {
        safeVerificationUrl = check.url
      }
    }

    if (!result.supported) {
      return {
        ok: false,
        supported: false,
        mode: 'agent',
        ...(result.message ? { message: result.message } : {}),
      }
    }

    let finalStatus: HostEngineAuthStatus | undefined
    if (result.status) {
      if (result.status.authMethods && result.status.authMethods.length > 0) {
        cache.authMethods = result.status.authMethods
      }
      finalStatus = this.toHostEngineAuthStatus(driverId, result.status, cache.authMethods)
      cache.authStatus = finalStatus
    } else if (result.ok) {
      const refreshed = await this.refreshEngineAuthStatusLive(driver)
      if (!refreshed.supported && refreshed.state === 'unknown') {
        finalStatus = {
          engineId: `acp:${driverId}`,
          supported: false,
          state: 'authenticated',
          accounts: [],
          authMethods: toPublicAuthMethods(cache.authMethods),
          checkedAtMs: this.now(),
        }
        cache.authStatus = finalStatus
      } else {
        finalStatus = refreshed
      }
    }

    if (
      finalStatus?.state === 'authenticated' ||
      finalStatus?.state === 'not_required'
    ) {
      if (cache.status === 'auth_required') {
        cache.status = enabled ? 'ready' : 'installed'
      }
      this.quotaRevision += 1
      this.notifyDriverSessions(driverId)
      if (this.canProbeQuota(driver)) {
        void this.refreshDriverQuotaGuarded(driver, { mode: 'auto' }).catch(() => {})
      }
    }

    return {
      ok: result.ok,
      supported: result.supported,
      mode: 'agent',
      ...(finalStatus ? { status: finalStatus } : {}),
      ...(safeVerificationUrl ? { verificationUrl: safeVerificationUrl } : {}),
      ...(result.message ? { message: result.message } : {}),
    }
  }

  /**
   * Log out an ACP engine via `logout` / `auth/logout`.
   * Rejects with `409 ENGINE_BUSY` if any session for this engine is actively running
   * or awaiting user approval/elicitation. Never spawns subprocesses for disabled engines.
   */
  async logoutEngine(rawDriverId: string): Promise<HostEngineLogoutResponse> {
    const driverId = normalizeAcpDriverId(rawDriverId)
    const driver = this.getDriver(driverId)
    if (!driver) {
      throw new AcpServiceError(404, 'ENGINE_NOT_FOUND', `Unknown ACP engine: ${rawDriverId}`)
    }

    for (const tracked of this.trackedSessions.values()) {
      if (tracked.driverId !== driverId || tracked.archived) continue
      const liveSession = this.supervisor.getSession(tracked.sessionId)
      if (
        tracked.activePrompts > 0 ||
        tracked.state === 'running' ||
        tracked.state === 'requires_action' ||
        tracked.state === 'waiting_permission' ||
        tracked.state === 'waiting_elicitation' ||
        liveSession?.running === true
      ) {
        throw new AcpServiceError(
          409,
          'ENGINE_BUSY',
          `Cannot log out engine "${driverId}" while session "${tracked.sessionId}" is active`,
        )
      }
    }

    const enabled = this.config.engines[driverId]?.enabled === true
    const existingCache = this.engineCache.get(driverId)
    if (!enabled && existingCache?.status !== 'auth_required') {
      throw new AcpServiceError(
        409,
        'ENGINE_DISABLED',
        `ACP engine "${driverId}" is disabled`,
      )
    }

    const cache = this.ensureCache(driverId)
    const commandOverride = this.config.engines[driverId]?.commandOverride
    const preferredProtocolVersion = cache.capabilities?.protocolVersion
    const env = await this.getRuntimeEnv()
    const result = await this.supervisor.logout(driver, {
      ...(commandOverride ? { commandOverride } : {}),
      env,
      ...(preferredProtocolVersion ? { preferredProtocolVersion } : {}),
    })

    if (!result.supported) {
      return {
        ok: false,
        supported: false,
        ...(cache.authStatus ? { status: cache.authStatus } : {}),
        message: 'Engine does not support logout',
      }
    }

    if (!result.ok) {
      return {
        ok: false,
        supported: true,
        ...(cache.authStatus ? { status: cache.authStatus } : {}),
        message: 'Logout failed',
      }
    }

    this.authTerminalManager.cancelForEngine(`acp:${driverId}`)
    const nextStatus: HostEngineAuthStatus = {
      engineId: `acp:${driverId}`,
      supported: cache.capabilities?.supportsAuthStatus ?? true,
      state: 'unauthenticated',
      accounts: [],
      authMethods: toPublicAuthMethods(cache.authMethods),
      checkedAtMs: this.now(),
    }
    cache.authStatus = nextStatus
    cache.quota = undefined
    cache.quotaFetchedAtMs = undefined
    cache.quotaStatus = undefined
    cache.quotaErrorCode = undefined
    cache.quotaErrorMessage = undefined
    cache.quotaSource = undefined
    cache.tier = undefined
    this.lastQuotaProbeAt.delete(driverId)
    if (cache.status === 'ready') {
      cache.status = 'auth_required'
    }
    this.quotaRevision += 1
    this.notifyDriverSessions(driverId)

    return {
      ok: true,
      supported: true,
      status: nextStatus,
    }
  }

  hasAuthTerminalSession(loginSessionId: string): boolean {
    return this.authTerminalManager.hasSession(loginSessionId)
  }

  pollAuthTerminal(loginSessionId: string, afterSeq?: number): Promise<HostAuthTerminalResponse> {
    return this.authTerminalManager.poll(loginSessionId, afterSeq)
  }

  writeAuthTerminal(loginSessionId: string, input: string): HostAuthTerminalResponse {
    return this.authTerminalManager.write(loginSessionId, input)
  }

  cancelAuthTerminal(loginSessionId: string): HostAuthTerminalResponse {
    return this.authTerminalManager.cancel(loginSessionId)
  }

  hasEnabledEngines(): boolean {
    return Object.values(this.config.engines).some((entry) => entry.enabled)
  }

  getQuotaRevision(): number {
    return this.quotaRevision
  }

  async listEngines(options: { readonly probe?: boolean } = {}): Promise<AcpEngineSummary[]> {
    const drivers = this.getAllDrivers()
    if (options.probe) {
      await Promise.all(
        drivers.map((driver) =>
          this.probeBinary(driver, this.config.engines[driver.id]?.commandOverride),
        ),
      )
    }
    // For already-enabled engines whose models/binary/quota haven't been hydrated yet in this process,
    // lazily hydrate without touching disabled engines (preserves zero-noise for non-users).
    // Quota warmup runs non-blocking in the background so listEngines never blocks on CLI probes.
    const enabledDrivers = drivers.filter((d) => this.config.engines[d.id]?.enabled === true)
    await Promise.all(
      enabledDrivers.map(async (driver) => {
        const cache = this.ensureCache(driver.id)
        const override = this.config.engines[driver.id]?.commandOverride
        if (!cache.modelsFromCliProbe && driver.modelsProbeCommand && driver.parseModelsProbeOutput) {
          const models = await this.runCliModelsProbe(driver, override)
          if (models.length > 0) {
            cache.models = mergeCliProbedModelCatalog(models, cache.models)
            cache.modelsFromCliProbe = true
          }
        }
        if (cache.status !== 'ready' && cache.status !== 'ineligible' && cache.status !== 'auth_required') {
          const binOk = await this.probeBinary(driver, override)
          if (binOk) {
            cache.status = 'ready'
          }
        }
        if (
          cache.status === 'ready' &&
          !cache.models &&
          !cache.sessionOptionsProbed &&
          !driver.modelsProbeCommand
        ) {
          await this.probeSessionOptionsForEngine(driver, override)
        }
        if (cache.status === 'ready' && !cache.quota && this.canProbeQuota(driver)) {
          void this.refreshDriverQuotaGuarded(driver, { mode: 'auto' }).catch(() => {})
        }
      }),
    )
    return drivers.map((driver) => this.buildEngineSummary(driver))
  }

  async connectEngine(
    driverId: string,
    options: { readonly commandOverride?: string; readonly cwd?: string } = {},
  ): Promise<AcpEngineSummary> {
    const driver = this.getDriver(driverId)
    if (!driver) {
      throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${driverId}`)
    }

    const commandOverride =
      options.commandOverride !== undefined
        ? optStr(options.commandOverride)
        : this.config.engines[driverId]?.commandOverride

    const binaryOk = await this.probeBinary(driver, commandOverride)
    const cache = this.ensureCache(driverId)
    if (!binaryOk) {
      cache.status = 'not_installed'
      cache.reason = `未检测到命令 ${commandOverride || driver.command}`
      return this.buildEngineSummary(driver, commandOverride)
    }

    const env = await this.getRuntimeEnv()
    try {
      const { capabilities, authMethods } = await this.probeClient(driver, commandOverride, env)
      cache.capabilities = capabilities
      cache.authMethods = authMethods
      if (capabilities.agentVersion) {
        cache.version = capabilities.agentVersion
        cache.versionWarning = checkRecommendedVersion(capabilities.agentVersion, driver.minRecommendedVersion)
      }
      cache.reason = undefined
      cache.verificationUrl = undefined
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32000) {
        cache.status = 'auth_required'
        cache.reason = err.message
        return this.buildEngineSummary(driver, commandOverride)
      }
      cache.status = 'error'
      cache.reason = err instanceof Error ? err.message : String(err)
      return this.buildEngineSummary(driver, commandOverride)
    }

    // Run zero-inference eligibility & quota probe if the driver declares one (e.g. `agy usage --json`).
    if (driver.quotaProbeCommand && driver.parseQuotaProbeOutput) {
      const probe = await this.runCliQuotaProbe(driver, commandOverride)
      const probeNow = this.now()
      if (probe.kind === 'ineligible') {
        cache.status = 'ineligible'
        cache.reason = probe.reason
        cache.verificationUrl = probe.verificationUrl
        cache.quotaFetchedAtMs = probeNow
        cache.quotaStatus = 'ineligible'
        cache.quotaSource = cache.quota?.source ?? 'cli_probe'
        cache.quotaErrorCode = probe.errorCode ?? 'INELIGIBLE'
        cache.quotaErrorMessage = sanitizeQuotaErrorMessage(probe.reason)
        this.quotaRevision += 1
        const existingDefaults = this.config.engines[driverId]?.defaultMcpServerNames
        this.saveEngineEntry(driverId, {
          enabled: false,
          ...(commandOverride ? { commandOverride } : {}),
          ...(existingDefaults && existingDefaults.length > 0
            ? { defaultMcpServerNames: existingDefaults }
            : {}),
        })
        return this.buildEngineSummary(driver, commandOverride)
      }
      if (probe.kind === 'auth_required') {
        cache.status = 'auth_required'
        cache.reason = probe.reason
        cache.verificationUrl = undefined
        cache.quotaFetchedAtMs = probeNow
        cache.quotaStatus = 'auth_required'
        cache.quotaSource = cache.quota?.source ?? 'cli_probe'
        cache.quotaErrorCode = probe.errorCode ?? 'AUTH_REQUIRED'
        cache.quotaErrorMessage = sanitizeQuotaErrorMessage(probe.reason)
        this.quotaRevision += 1
        return this.buildEngineSummary(driver, commandOverride)
      }
      if (probe.kind === 'ok') {
        cache.quota = probe.snapshot
        cache.quotaFetchedAtMs = probeNow
        cache.quotaStatus = 'ok'
        cache.quotaSource = probe.snapshot.source
        cache.quotaErrorCode = undefined
        cache.quotaErrorMessage = undefined
        this.lastQuotaProbeAt.set(driverId, probeNow)
        this.quotaRevision += 1
      } else if (probe.kind === 'unavailable') {
        cache.quotaFetchedAtMs = probeNow
        cache.quotaStatus =
          cache.quota && cache.quota.pools.length > 0 ? 'degraded' : 'unavailable'
        cache.quotaSource = cache.quota?.source ?? 'cli_probe'
        cache.quotaErrorCode = probe.errorCode ?? 'UNKNOWN'
        cache.quotaErrorMessage = sanitizeQuotaErrorMessage(probe.reason)
        this.quotaRevision += 1
      }
    }

    if (driver.modelsProbeCommand && driver.parseModelsProbeOutput) {
      const models = await this.runCliModelsProbe(driver, commandOverride)
      if (models.length > 0) {
        cache.models = mergeCliProbedModelCatalog(models, cache.models)
        cache.modelsFromCliProbe = true
      }
    } else {
      await this.probeSessionOptionsForEngine(
        driver,
        commandOverride,
        options.cwd ? expandHostCwd(options.cwd) : undefined,
      )
    }

    cache.status = 'ready'
    const existingDefaults = this.config.engines[driverId]?.defaultMcpServerNames
    this.saveEngineEntry(driverId, {
      enabled: true,
      ...(commandOverride ? { commandOverride } : {}),
      ...(existingDefaults && existingDefaults.length > 0
        ? { defaultMcpServerNames: existingDefaults }
        : {}),
    })
    return this.buildEngineSummary(driver, commandOverride)
  }

  async disconnectEngine(driverId: string): Promise<void> {
    await this.ensurePersistedSessionsLoaded()
    const matchingKeys = [...this.trackedSessions.values()]
      .filter((s) => s.driverId === driverId)
      .map((s) => s.sessionId)
    await Promise.all(matchingKeys.map((sid) => this.closeSession(sid)))

    const existing = this.config.engines[driverId]
    this.saveEngineEntry(driverId, {
      enabled: false,
      ...(existing?.commandOverride ? { commandOverride: existing.commandOverride } : {}),
      ...(existing?.defaultMcpServerNames && existing.defaultMcpServerNames.length > 0
        ? { defaultMcpServerNames: existing.defaultMcpServerNames }
        : {}),
    })

    const cache = this.engineCache.get(driverId)
    if (cache) {
      if (cache.status === 'ready') {
        cache.status = 'installed'
      }
      if (cache.quota || cache.quotaStatus) {
        this.quotaRevision += 1
      }
    }
  }

  saveCustomDriver(spec: StoredCustomDriver): AcpEngineSummary {
    const id = spec.id.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-')
    if (!id || !spec.command.trim()) {
      throw new JsonRpcError(-32602, 'Custom ACP engine requires non-empty id and command')
    }
    if (BUILTIN_ACP_DRIVERS[id]) {
      throw new JsonRpcError(-32602, `Cannot override built-in ACP engine id: ${id}`)
    }
    const nextEntry: StoredCustomDriver = {
      id,
      displayName: spec.displayName.trim() || id,
      command: spec.command.trim(),
      args: spec.args.map((a) => a.trim()).filter(Boolean),
      ...(spec.maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes: spec.maxMcpSchemaBytes } : {}),
    }
    const filtered = this.config.customDrivers.filter((d) => d.id !== id)
    this.config = {
      ...this.config,
      customDrivers: [...filtered, nextEntry],
    }
    this.persistConfig()
    return this.buildEngineSummary(createCustomAcpDriver(nextEntry))
  }

  async deleteCustomDriver(driverId: string): Promise<void> {
    if (BUILTIN_ACP_DRIVERS[driverId]) {
      throw new JsonRpcError(-32602, `Cannot delete built-in ACP engine: ${driverId}`)
    }
    await this.disconnectEngine(driverId)
    const nextEngines: Record<string, StoredEngineEntry> = { ...this.config.engines }
    delete nextEngines[driverId]
    this.config = {
      ...this.config,
      engines: nextEngines,
      customDrivers: this.config.customDrivers.filter((d) => d.id !== driverId),
    }
    this.engineCache.delete(driverId)
    this.persistConfig()
  }

  private resolveEffectiveMaxMcpSchemaBytes(driver: AcpEngineDriver): number | undefined {
    if (driver.maxMcpSchemaBytes === undefined) return undefined
    if (driver.id === 'agy') {
      const reserved =
        this.terminalBackend === 'metis-mcp' && this.delegationBackend === 'metis-mcp'
          ? BUILTIN_ALL_CAPABILITY_MCP_RESERVED_SCHEMA_BYTES
          : this.terminalBackend === 'metis-mcp'
            ? BUILTIN_TERMINAL_MCP_RESERVED_SCHEMA_BYTES
            : this.delegationBackend === 'metis-mcp'
              ? BUILTIN_DELEGATION_MCP_RESERVED_SCHEMA_BYTES
              : 0
      if (reserved > 0) {
        return Math.max(0, driver.maxMcpSchemaBytes - reserved)
      }
    }
    return driver.maxMcpSchemaBytes
  }

  /**
   * Return the sanitized host MCP catalog alongside per-engine MCP schema budgets
   * and persisted default server selections.
   * Security invariant: NEVER exposes `env`, `headers`, `command`, `args`, `url`, or secrets.
   */
  async getMcpCatalog(): Promise<HostMcpCatalogResponse> {
    const rawServers = await this.mcpCatalogProvider.listSanitizedServers()
    const servers = rawServers.map(sanitizeHostMcpServerSummary)
    const engines: Record<string, HostEngineMcpBudgetState> = {}
    for (const driver of this.getAllDrivers()) {
      const defaultServerNames = normalizeMcpServerNames(
        this.config.engines[driver.id]?.defaultMcpServerNames,
      )
      const effectiveMaxSchemaBytes = this.resolveEffectiveMaxMcpSchemaBytes(driver)
      engines[`acp:${driver.id}`] = {
        ...(effectiveMaxSchemaBytes !== undefined
          ? { maxMcpSchemaBytes: effectiveMaxSchemaBytes }
          : {}),
        defaultServerNames,
      }
    }
    return { servers, engines }
  }

  /**
   * Validate and persist default MCP server names for an ACP engine in `$METIS_HOME/acp-engines.json`.
   * Rejects selections whose estimated schema bytes exceed `driver.maxMcpSchemaBytes` without saving.
   */
  async setEngineMcpDefaults(
    engineId: string,
    serverNames: readonly string[],
  ): Promise<HostEngineMcpDefaultsResponse> {
    const driverId = normalizeAcpDriverId(engineId)
    const driver = this.getDriver(driverId)
    if (!driver) {
      throw new AcpServiceError(404, 'ENGINE_NOT_FOUND', `Unknown ACP engine driver: ${engineId}`)
    }
    const canonicalId = `acp:${driver.id}`
    const deduped = normalizeMcpServerNames(serverNames)
    const rawServers = await this.mcpCatalogProvider.listSanitizedServers()
    const serverByName = new Map(
      rawServers.map((server) => {
        const sanitized = sanitizeHostMcpServerSummary(server)
        return [sanitized.name, sanitized] as const
      }),
    )

    let totalEstimatedBytes = 0
    for (const name of deduped) {
      const server = serverByName.get(name)
      if (server?.estimatedSchemaBytes !== undefined) {
        totalEstimatedBytes += server.estimatedSchemaBytes
      }
    }

    const effectiveMaxSchemaBytes = this.resolveEffectiveMaxMcpSchemaBytes(driver)
    if (
      effectiveMaxSchemaBytes !== undefined &&
      totalEstimatedBytes > effectiveMaxSchemaBytes
    ) {
      return {
        ok: false,
        engineId: canonicalId,
        serverNames: deduped,
        totalEstimatedBytes,
        maxMcpSchemaBytes: effectiveMaxSchemaBytes,
        message: '所选 MCP 工具估算体积超出引擎预算上限，请取消部分服务',
      }
    }

    const existing = this.config.engines[driver.id]
    this.saveEngineEntry(driver.id, {
      enabled: existing?.enabled === true,
      ...(existing?.commandOverride ? { commandOverride: existing.commandOverride } : {}),
      ...(deduped.length > 0 ? { defaultMcpServerNames: deduped } : {}),
    })

    return {
      ok: true,
      engineId: canonicalId,
      serverNames: deduped,
      totalEstimatedBytes,
      ...(effectiveMaxSchemaBytes !== undefined
        ? { maxMcpSchemaBytes: effectiveMaxSchemaBytes }
        : {}),
    }
  }

  async refreshQuota(
    driverId?: string,
    options: AcpQuotaRefreshOptions = {},
  ): Promise<Readonly<Record<string, QuotaSnapshot | null>>> {
    const detailed = await this.refreshQuotaDetailed(driverId, options)
    return detailed.quotas
  }

  async refreshQuotaDetailed(
    driverId?: string,
    options: AcpQuotaRefreshOptions = {},
  ): Promise<AcpQuotaRefreshResponse> {
    const mode = options.mode ?? 'manual'
    const targets = driverId
      ? [this.getDriver(driverId)].filter((d): d is AcpEngineDriver => d !== undefined)
      : this.getAllDrivers().filter((d) => this.config.engines[d.id]?.enabled)

    const quotas: Record<string, QuotaSnapshot | null> = {}
    const results: Record<string, AcpQuotaRefreshDriverMeta> = {}
    const engines: AcpEngineSummary[] = []

    for (const driver of targets) {
      const meta = await this.refreshDriverQuotaGuarded(driver, {
        mode,
        force: options.force,
        bypassAutoCooldown: options.bypassAutoCooldown,
      })
      quotas[driver.id] = meta.quota
      results[driver.id] = meta
      engines.push(this.buildEngineSummary(driver))
    }

    const metaList = Object.values(results)
    const refreshed = metaList.some((m) => m.refreshed)
    const skippedByCooldown = metaList.length > 0 && metaList.every((m) => m.skippedByCooldown)
    const cooldownRemainingMs = metaList.reduce(
      (max, m) => Math.max(max, m.cooldownRemainingMs),
      0,
    )
    const firstError = metaList.find((m) => m.error)?.error

    return {
      quotas,
      engines,
      results,
      refreshed,
      skippedByCooldown,
      cooldownRemainingMs,
      quotaRevision: this.quotaRevision,
      ...(firstError ? { error: firstError } : {}),
    }
  }

  /**
   * Read-only snapshot of cached provider-neutral quotas for enabled/active
   * ACP engines. Never blocks or spawns external probe subprocesses.
   */
  listCachedQuotas(): ProviderQuotaSnapshot[] {
    const out: ProviderQuotaSnapshot[] = []
    for (const driver of this.getAllDrivers()) {
      const snap = this.buildProviderQuotaSnapshot(driver)
      if (snap) out.push(snap)
    }
    return out
  }

  /**
   * Cooldown-protected refresh for provider-neutral quota snapshots.
   * Targets either the matching `acp:<driverId>` `sourceKey` or all enabled
   * quota-capable engines when omitted, and returns the updated host-view
   * cached list and monotonic revision.
   */
  async refreshQuotas(req: HostQuotaRefreshRequest = {}): Promise<HostQuotasResponse> {
    const mode = req.mode === 'auto' ? 'auto' : 'manual'
    const sourceKey = optStr(req.sourceKey)

    let targets = this.getAllDrivers().filter(
      (driver) => this.isDriverQuotaEligible(driver.id) && this.canProbeQuota(driver),
    )

    if (sourceKey) {
      if (!sourceKey.startsWith('acp:')) {
        targets = []
      } else {
        const requestedDriverId = sourceKey.slice('acp:'.length).trim()
        targets = requestedDriverId
          ? targets.filter((driver) => driver.id === requestedDriverId)
          : []
      }
    }

    for (const driver of targets) {
      await this.refreshDriverQuotaGuarded(driver, { mode })
    }

    return {
      quotas: this.listCachedQuotas(),
      revision: this.getQuotaRevision(),
    }
  }

  private isDriverQuotaEligible(driverId: string): boolean {
    if (this.config.engines[driverId]?.enabled === true) return true
    for (const tracked of this.trackedSessions.values()) {
      if (tracked.driverId === driverId && !tracked.archived) return true
    }
    return false
  }

  private buildProviderQuotaSnapshot(driver: AcpEngineDriver): ProviderQuotaSnapshot | undefined {
    if (!this.isDriverQuotaEligible(driver.id)) return undefined
    const cache = this.engineCache.get(driver.id)
    const refreshing = this.quotaInFlight.has(driver.id)
    if (!cache?.quota && !cache?.quotaStatus && !refreshing) return undefined

    const nowMs = this.now()
    const lastAt = this.lastQuotaProbeAt.get(driver.id) ?? cache?.quota?.capturedAtMs ?? 0
    const cooldownUntilMs =
      lastAt > 0 && lastAt + MANUAL_QUOTA_COOLDOWN_MS > nowMs
        ? lastAt + MANUAL_QUOTA_COOLDOWN_MS
        : undefined

    const status: QuotaSnapshotStatus =
      cache?.quotaStatus ??
      (cache?.status === 'auth_required'
        ? 'auth_required'
        : cache?.status === 'ineligible'
          ? 'ineligible'
          : cache?.quota
            ? 'ok'
            : 'unavailable')

    return toProviderQuotaSnapshot({
      driverId: driver.id,
      displayName: driver.displayName,
      ...(cache?.quota ? { snapshot: cache.quota } : {}),
      status,
      fetchedAt: cache?.quotaFetchedAtMs ?? cache?.quota?.capturedAtMs ?? nowMs,
      ...(cache?.tier ? { tier: cache.tier } : {}),
      ...(cache?.quotaErrorCode ? { errorCode: cache.quotaErrorCode } : {}),
      ...(cache?.quotaErrorMessage ?? cache?.reason
        ? { errorMessage: cache?.quotaErrorMessage ?? cache?.reason }
        : {}),
      ...(cache?.verificationUrl ? { verificationUrl: cache.verificationUrl } : {}),
      refreshing,
      ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
      fallbackSource: cache?.quotaSource ?? 'cli_probe',
      nowMs,
    })
  }

  private canProbeQuota(driver: AcpEngineDriver): boolean {
    if (driver.quotaProbeCommand && driver.parseQuotaProbeOutput) return true
    for (const tracked of this.trackedSessions.values()) {
      if (tracked.driverId !== driver.id || tracked.archived) continue
      const managed = this.supervisor.getSession(tracked.sessionId)
      if (managed?.capabilities.supportsQuotaStatus) return true
    }
    return false
  }

  private resolveAutoQuotaCooldownMs(
    cache: EngineRuntimeCache,
    nowMs: number,
    bypassAutoCooldown?: boolean,
  ): number {
    if (bypassAutoCooldown) return MANUAL_QUOTA_COOLDOWN_MS
    if (hasCrossedResetBoundary(cache.quota, nowMs)) return MANUAL_QUOTA_COOLDOWN_MS
    if (isLowQuotaSnapshot(cache.quota)) return LOW_QUOTA_AUTO_COOLDOWN_MS
    return AUTO_QUOTA_COOLDOWN_MS
  }

  private applyQuotaSuccess(
    driverId: string,
    cache: EngineRuntimeCache,
    snapshot: QuotaSnapshot,
  ): void {
    const nowMs = this.now()
    cache.quota = snapshot
    cache.quotaFetchedAtMs = nowMs
    cache.quotaStatus = 'ok'
    cache.quotaSource = snapshot.source
    cache.quotaErrorCode = undefined
    cache.quotaErrorMessage = undefined
    const hasActiveSession = [...this.trackedSessions.values()].some(
      (s) => s.driverId === driverId && !s.archived,
    )
    if (
      this.config.engines[driverId]?.enabled === true ||
      hasActiveSession ||
      cache.status === 'auth_required' ||
      cache.status === 'ineligible' ||
      cache.status === 'error'
    ) {
      cache.status = 'ready'
    }
    cache.reason = undefined
    cache.verificationUrl = undefined
    this.quotaRevision += 1
    this.broadcastQuotaUpdateToSessions(driverId, snapshot)
  }

  private broadcastQuotaUpdateToSessions(driverId: string, snapshot: QuotaSnapshot): void {
    const ts = this.now()
    const driver = this.getDriver(driverId)
    const cache = this.engineCache.get(driverId)
    const lastAt = this.lastQuotaProbeAt.get(driverId) ?? snapshot.capturedAtMs
    const cooldownUntilMs =
      lastAt > 0 && lastAt + MANUAL_QUOTA_COOLDOWN_MS > ts
        ? lastAt + MANUAL_QUOTA_COOLDOWN_MS
        : undefined
    const event: AcpBroadcastQuotaUpdateEvent = {
      kind: 'quota_update',
      snapshot,
      driverId,
      displayName: driver?.displayName ?? snapshot.displayName ?? driverId,
      fetchedAt: cache?.quotaFetchedAtMs ?? ts,
      ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
      ...(cache?.tier ? { tier: cache.tier } : {}),
    }
    for (const tracked of this.trackedSessions.values()) {
      if (tracked.driverId !== driverId || tracked.archived || tracked.origin === 'subagent') continue
      // Never wake or dirty cold/evicted sessions on background quota refreshes (even if an idle
      // subprocess is still warm in supervisor); cold sessions receive live quota via engineCache.
      if (!tracked.eventsLoaded) continue
      this.appendTrackedEvent(tracked, event, ts, false)
      this.scheduleSessionFlush(tracked.sessionId)
    }
  }

  private async refreshDriverQuotaGuarded(
    driver: AcpEngineDriver,
    options: {
      readonly mode: 'manual' | 'auto'
      readonly force?: boolean
      readonly bypassAutoCooldown?: boolean
    },
  ): Promise<AcpQuotaRefreshDriverMeta> {
    const cache = this.ensureCache(driver.id)
    const existingFlight = this.quotaInFlight.get(driver.id)
    if (existingFlight) {
      const outcome = await existingFlight
      const afterNow = this.now()
      const lastAtAfter = this.lastQuotaProbeAt.get(driver.id) ?? cache.quota?.capturedAtMs ?? 0
      const cooldownUntilMs =
        lastAtAfter > 0 && lastAtAfter + MANUAL_QUOTA_COOLDOWN_MS > afterNow
          ? lastAtAfter + MANUAL_QUOTA_COOLDOWN_MS
          : undefined
      return {
        driverId: driver.id,
        quota: outcome.quota,
        refreshed: outcome.probeKind !== 'unsupported',
        skippedByCooldown: false,
        cooldownRemainingMs: 0,
        ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
        joinedInFlight: true,
        probeKind: outcome.probeKind,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      }
    }

    if (!this.canProbeQuota(driver)) {
      return {
        driverId: driver.id,
        quota: cache.quota ?? null,
        refreshed: false,
        skippedByCooldown: false,
        cooldownRemainingMs: 0,
        probeKind: 'unsupported',
      }
    }

    const nowMs = this.now()
    const minIntervalMs = options.force
      ? 0
      : options.mode === 'manual'
        ? MANUAL_QUOTA_COOLDOWN_MS
        : this.resolveAutoQuotaCooldownMs(cache, nowMs, options.bypassAutoCooldown)

    const lastAt = this.lastQuotaProbeAt.get(driver.id) ?? cache.quota?.capturedAtMs ?? 0
    if (minIntervalMs > 0 && lastAt > 0 && nowMs - lastAt < minIntervalMs) {
      const cooldownUntilMs = lastAt + minIntervalMs
      return {
        driverId: driver.id,
        quota: cache.quota ?? null,
        refreshed: false,
        skippedByCooldown: true,
        cooldownRemainingMs: Math.max(0, cooldownUntilMs - nowMs),
        cooldownUntilMs,
      }
    }

    const task = (async (): Promise<DriverQuotaProbeOutcome> => {
      this.lastQuotaProbeAt.set(driver.id, this.now())
      // Prefer protocol-level quota/status if any active session advertises it
      const activeManaged = [...this.trackedSessions.values()].find(
        (s) =>
          s.driverId === driver.id &&
          !s.archived &&
          this.supervisor.getSession(s.sessionId)?.capabilities.supportsQuotaStatus === true,
      )
      const managedHandle = activeManaged
        ? this.supervisor.getSession(activeManaged.sessionId)
        : undefined
      if (managedHandle && managedHandle.capabilities.supportsQuotaStatus) {
        try {
          const snap = await managedHandle.client.getQuotaStatus()
          if (snap) {
            this.lastQuotaProbeAt.set(driver.id, this.now())
            this.applyQuotaSuccess(driver.id, cache, snap)
            return { quota: snap, probeKind: 'acp_protocol' }
          }
        } catch {
          // Fall through to CLI probe gracefully (P2 degradation).
        }
      }

      if (driver.quotaProbeCommand && driver.parseQuotaProbeOutput) {
        const override = this.config.engines[driver.id]?.commandOverride
        const probe = await this.runCliQuotaProbe(driver, override)
        const probeNow = this.now()
        this.lastQuotaProbeAt.set(driver.id, probeNow)
        if (probe.kind === 'ok') {
          this.applyQuotaSuccess(driver.id, cache, probe.snapshot)
          return { quota: probe.snapshot, probeKind: 'ok' }
        }
        if (probe.kind === 'ineligible') {
          const errorCode: QuotaErrorCode = probe.errorCode ?? 'INELIGIBLE'
          cache.status = 'ineligible'
          cache.reason = probe.reason
          cache.verificationUrl = probe.verificationUrl
          cache.quotaFetchedAtMs = probeNow
          cache.quotaStatus = 'ineligible'
          cache.quotaSource = cache.quota?.source ?? 'cli_probe'
          cache.quotaErrorCode = errorCode
          cache.quotaErrorMessage = sanitizeQuotaErrorMessage(probe.reason)
          this.quotaRevision += 1
          return {
            quota: cache.quota ?? null,
            probeKind: 'ineligible',
            errorCode,
            error: probe.reason,
          }
        }
        if (probe.kind === 'auth_required') {
          const errorCode: QuotaErrorCode = probe.errorCode ?? 'AUTH_REQUIRED'
          cache.status = 'auth_required'
          cache.reason = probe.reason
          cache.verificationUrl = undefined
          cache.quotaFetchedAtMs = probeNow
          cache.quotaStatus = 'auth_required'
          cache.quotaSource = cache.quota?.source ?? 'cli_probe'
          cache.quotaErrorCode = errorCode
          cache.quotaErrorMessage = sanitizeQuotaErrorMessage(probe.reason)
          this.quotaRevision += 1
          return {
            quota: cache.quota ?? null,
            probeKind: 'auth_required',
            errorCode,
            error: probe.reason,
          }
        }
        const errorCode: QuotaErrorCode = probe.errorCode ?? 'UNKNOWN'
        cache.quotaFetchedAtMs = probeNow
        cache.quotaStatus =
          cache.quota && cache.quota.pools.length > 0 ? 'degraded' : 'unavailable'
        cache.quotaSource = cache.quota?.source ?? 'cli_probe'
        cache.quotaErrorCode = errorCode
        cache.quotaErrorMessage = sanitizeQuotaErrorMessage(probe.reason)
        this.quotaRevision += 1
        return {
          quota: cache.quota ?? null,
          probeKind: 'unavailable',
          errorCode,
          error: probe.reason,
        }
      }
      return { quota: cache.quota ?? null, probeKind: 'unsupported', errorCode: 'UNSUPPORTED' }
    })()

    this.quotaInFlight.set(driver.id, task)
    try {
      const outcome = await task
      const afterNow = this.now()
      const lastAtAfter = this.lastQuotaProbeAt.get(driver.id) ?? cache.quota?.capturedAtMs ?? 0
      const cooldownUntilMs =
        lastAtAfter > 0 && lastAtAfter + MANUAL_QUOTA_COOLDOWN_MS > afterNow
          ? lastAtAfter + MANUAL_QUOTA_COOLDOWN_MS
          : undefined
      return {
        driverId: driver.id,
        quota: outcome.quota,
        refreshed: outcome.probeKind !== 'unsupported',
        skippedByCooldown: false,
        cooldownRemainingMs: 0,
        ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
        probeKind: outcome.probeKind,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      }
    } finally {
      this.quotaInFlight.delete(driver.id)
    }
  }

  listSessions(): AcpSessionSummary[] {
    return [...this.trackedSessions.values()]
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
      .map((s) => this.toSessionSummary(s))
  }

  hasSession(sessionId: string): boolean {
    return this.trackedSessions.has(sessionId)
  }

  getSessionSummary(sessionId: string): AcpSessionSummary | undefined {
    const tracked = this.trackedSessions.get(sessionId)
    return tracked ? this.toSessionSummary(tracked) : undefined
  }

  async refreshAgySubagents(opts?: { readonly force?: boolean }): Promise<void> {
    await this.ensurePersistedSessionsLoaded()
    const nowMs = this.now()
    const parents: TrackedSession[] = []
    for (const tracked of this.trackedSessions.values()) {
      if (
        !this.usesAgyBrainSidecar(tracked) ||
        tracked.archived ||
        !tracked.driverSessionId?.trim()
      ) {
        continue
      }
      const lastSyncAt = this.agyParentLastSyncAt.get(tracked.sessionId)
      const neverSynced = lastSyncAt === undefined
      const isRecentOrActive =
        tracked.state === 'running' ||
        this.hasRunningSubagentChild(tracked.sessionId) ||
        nowMs - tracked.lastActivityMs <= AGY_LIST_RECENT_WINDOW_MS
      if (opts?.force || neverSynced) {
        parents.push(tracked)
      } else if (isRecentOrActive && nowMs - lastSyncAt >= AGY_PARENT_SYNC_IDLE_THROTTLE_MS) {
        parents.push(tracked)
      }
    }
    if (parents.length === 0) return
    await Promise.all(
      parents.map((parent) =>
        this.syncAgySubagentsForParent(parent, {
          force: opts?.force === true || !this.agyParentLastSyncAt.has(parent.sessionId),
        }).catch(() => {}),
      ),
    )
  }

  async hydrateSessionEvents(
    sessionId: string,
    opts?: { readonly force?: boolean },
  ): Promise<void> {
    await this.withPinnedSessionEvents(sessionId, async () => {
      const tracked = this.trackedSessions.get(sessionId)
      if (!tracked) return
      if (this.usesAgyBrainSidecar(tracked)) {
        const needsCorrelation = this.agyParentNeedsCorrelation.delete(sessionId)
        await this.syncAgySubagentsForParent(tracked, {
          force: opts?.force === true || needsCorrelation,
        }).catch(() => {})
        return
      }
      if (tracked.origin === 'subagent' && tracked.subagentSource === 'agy-brain') {
        const parent = tracked.parentSessionId
          ? this.trackedSessions.get(tracked.parentSessionId)
          : undefined
        if (parent && (tracked.state === 'running' || opts?.force)) {
          await this.withPinnedSessionEvents(parent.sessionId, async () => {
            const latestParent = this.trackedSessions.get(parent.sessionId)
            if (!latestParent) return
            const needsCorrelation = this.agyParentNeedsCorrelation.delete(parent.sessionId)
            await this.syncAgySubagentsForParent(latestParent, {
              force: opts?.force === true || needsCorrelation,
            }).catch(() => {})
          })
        }
        const current = this.trackedSessions.get(sessionId)
        if (current) {
          const appended = await this.hydrateAgySubagentTranscript(current, {
            force: opts?.force,
          }).catch(() => 0)
          if (appended > 0 && parent && current.state === 'running') {
            await this.withPinnedSessionEvents(parent.sessionId, async () => {
              const latestParent = this.trackedSessions.get(parent.sessionId)
              if (!latestParent) return
              this.agyParentNeedsCorrelation.delete(parent.sessionId)
              await this.syncAgySubagentsForParent(latestParent, { force: true }).catch(() => {})
            })
          }
        }
      }
    })
  }

  private notifyCatalogSessionState(tracked: TrackedSession): boolean {
    return this.eventBus.notifySessionStateIfChanged(
      tracked.sessionId,
      mapAcpTrackedStateToHostState(tracked.state, tracked.archived),
    )
  }

  private notifyCatalogSessionMutated(tracked: TrackedSession): void {
    if (!this.notifyCatalogSessionState(tracked)) {
      this.eventBus.notifyCatalog(tracked.sessionId)
    }
  }

  private clearSubagentCatalogKeysForSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`
    const suffix = `\u0000${sessionId}`
    for (const key of this.lastEmittedSubagentCatalogByKey.keys()) {
      if (key.startsWith(prefix) || key.endsWith(suffix)) {
        this.lastEmittedSubagentCatalogByKey.delete(key)
      }
    }
  }

  async reapIdleSessions(): Promise<string[]> {
    const reaped = await this.supervisor.reapIdleSessions()
    for (const key of reaped) {
      await this.cleanupSessionCapabilities(key)
      const tracked = this.trackedSessions.get(key)
      if (!tracked) continue
      this.cancelPendingInteractions(tracked, { emitEvents: true, note: 'session_reaped' })
      if (tracked.activePrompts === 0) {
        tracked.state = 'idle'
        this.notifyCatalogSessionState(tracked)
      }
      this.flushSessionNow(tracked)
      this.eventBus.notify(key)
    }
    if (!this.disposed) {
      this.sweepIdleHotSessions()
    }
    return reaped
  }

  async createSession(params: {
    readonly driverId: string
    readonly cwd: string
    readonly additionalDirectories?: readonly string[]
    readonly mcpServerNames?: readonly string[]
    readonly mcpServers?: readonly AcpMcpServerSpec[]
    readonly title?: string
    readonly roleId?: string
    readonly model?: string
    readonly onAsk?: MetisOnAskPolicy
    readonly origin?: HostSessionOrigin
    readonly parentSessionId?: string
    readonly subagentMode?: AcpSubagentMode
    readonly subagentLabel?: string
    readonly subagentName?: string
    readonly delegationDepth?: number
    readonly effectiveMaxDepth?: number
    readonly parentRoleId?: string
    readonly parentRoleName?: string
    readonly isDelegatedTurn?: boolean
    readonly systemPromptAppend?: string
    readonly workId?: string
    readonly isWorktree?: boolean
    readonly mainRepoRoot?: string
    readonly branch?: string
  }): Promise<AcpSessionSummary> {
    const driver = this.getDriver(params.driverId)
    if (!driver) {
      throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${params.driverId}`)
    }
    const resolvedCwd = expandHostCwd(params.cwd)
    const isSidecar =
      params.origin === 'sidecar' || isMetisWorkSidecarPath(resolvedCwd, this.metisHome)
    const effectiveOrigin: HostSessionOrigin | undefined = isSidecar ? 'sidecar' : params.origin

    const rawRoleId = optStr(params.roleId)
    let canonicalRoleId: string | undefined
    let resolvedRole: MetisRoleSpec | undefined
    if (isSidecar) {
      if (this.roleRegistry) {
        resolvedRole = this.roleRegistry.getRole('explorer')
        canonicalRoleId = resolvedRole?.id ?? 'explorer'
      } else {
        canonicalRoleId = 'explorer'
      }
    } else if (rawRoleId) {
      if (!isValidRoleId(rawRoleId)) {
        throw new AcpServiceError(400, 'INVALID_REQUEST', `Invalid roleId: ${rawRoleId}`)
      }
      canonicalRoleId = resolveCanonicalRoleId(rawRoleId)
      if (this.roleRegistry) {
        resolvedRole = this.roleRegistry.getRole(canonicalRoleId)
        if (!resolvedRole) {
          throw new AcpServiceError(400, 'INVALID_REQUEST', `Unknown role: ${rawRoleId}`)
        }
        canonicalRoleId = resolvedRole.id
      }
    } else if (this.roleRegistry) {
      resolvedRole = this.roleRegistry.getRole(DEFAULT_METIS_ROLE_ID)
      if (resolvedRole) {
        canonicalRoleId = resolvedRole.id
      }
    }
    const effectiveOnAsk = isSidecar ? 'deny' : params.onAsk
    const boundWorkId = isSidecar ? undefined : optStr(params.workId)
    const delegationContext = resolvedRole
      ? this.resolveDelegationContextForSession({
          role: resolvedRole,
          ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
          ...(optStr(params.parentSessionId)
            ? { parentSessionId: optStr(params.parentSessionId) }
            : {}),
          ...(params.subagentMode ? { subagentMode: params.subagentMode } : {}),
          ...(params.delegationDepth !== undefined
            ? { delegationDepth: params.delegationDepth }
            : {}),
          ...(params.effectiveMaxDepth !== undefined
            ? { effectiveMaxDepth: params.effectiveMaxDepth }
            : {}),
          ...(optStr(params.parentRoleId) ? { parentRoleId: optStr(params.parentRoleId) } : {}),
          ...(optStr(params.parentRoleName)
            ? { parentRoleName: optStr(params.parentRoleName) }
            : {}),
          ...(boundWorkId ? { workId: boundWorkId } : {}),
        })
      : undefined
    const remainingDelegationDepth =
      delegationContext && delegationContext.effectiveMaxDepth !== undefined
        ? Math.max(0, delegationContext.effectiveMaxDepth - (delegationContext.currentDepth ?? 0))
        : undefined
    const commandOverride = this.config.engines[driver.id]?.commandOverride
    const cachedCaps = this.engineCache.get(driver.id)?.capabilities
    const cachedVersion = cachedCaps?.protocolVersion
    const sessionKey = `acp-${driver.id}-${randomUUID()}`
    const env = await this.getRuntimeEnv()

    const normalizedAdditionalDirs = normalizeAdditionalDirectories(
      params.additionalDirectories,
      resolvedCwd,
    )

    let resolvedMcpSpecs: readonly AcpMcpServerSpec[] | undefined
    let persistedMcpServerNames: readonly string[] | undefined
    let retainedInlineMcpServers: readonly AcpMcpServerSpec[] | undefined

    if (isSidecar) {
      // Hard zero-tool isolation for sidecar sessions: never attach user or default MCP servers.
      resolvedMcpSpecs = undefined
      persistedMcpServerNames = undefined
      retainedInlineMcpServers = undefined
    } else if (params.mcpServerNames !== undefined) {
      const requestedNames = normalizeMcpServerNames(params.mcpServerNames)
      if (requestedNames.length > 0) {
        const hostSpecs = await this.mcpCatalogProvider.resolveServerSpecs(requestedNames)
        const filtered = filterMcpSpecsByCapabilities(hostSpecs, cachedCaps)
        if (filtered.length > 0) {
          resolvedMcpSpecs = filtered
          persistedMcpServerNames = normalizeMcpServerNames(filtered.map((s) => s.name))
        }
      }
    } else if (params.mcpServers !== undefined) {
      const cloned = cloneAcpMcpServerSpecs(params.mcpServers).filter(
        (spec) => !isMetisWorkMcpServerName(spec.name),
      )
      const filtered = filterMcpSpecsByCapabilities(cloned, cachedCaps)
      if (filtered.length > 0) {
        resolvedMcpSpecs = filtered
        retainedInlineMcpServers = cloneAcpMcpServerSpecs(filtered)
      }
    } else {
      const defaultNames = normalizeMcpServerNames(
        this.config.engines[driver.id]?.defaultMcpServerNames,
      )
      if (defaultNames.length > 0) {
        const hostSpecs = await this.mcpCatalogProvider.resolveServerSpecs(defaultNames)
        const filtered = filterMcpSpecsByCapabilities(hostSpecs, cachedCaps)
        if (filtered.length > 0) {
          resolvedMcpSpecs = filtered
          persistedMcpServerNames = normalizeMcpServerNames(filtered.map((s) => s.name))
        }
      }
    }

    const preparedMcp = await this.prepareLaunchMcpSpecs({
      sessionId: sessionKey,
      driverId: driver.id,
      cwd: resolvedCwd,
      runtimeEnv: env,
      userSpecs: resolvedMcpSpecs,
      capabilities: cachedCaps,
      resolvedRole,
      ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
      ...(remainingDelegationDepth !== undefined ? { remainingDelegationDepth } : {}),
    })
    const launchMcpSpecs = preparedMcp.specs

    if (
      driver.maxMcpSchemaBytes !== undefined &&
      launchMcpSpecs &&
      launchMcpSpecs.length > 0
    ) {
      const budgetCheck = validateMcpBudget(launchMcpSpecs, driver.maxMcpSchemaBytes)
      if (!budgetCheck.ok) {
        if (preparedMcp.issuedCapabilityToken) {
          await this.cleanupSessionCapabilities(sessionKey)
        }
        throw new JsonRpcError(
          -32602,
          `MCP schema budget exceeded for ${driver.id}: ${budgetCheck.totalBytes}B > ${budgetCheck.maxBytes}B`,
          budgetCheck,
        )
      }
    }

    let compiledAgyRole: CompiledAgyRole | undefined
    let openExtraArgs: readonly string[] | undefined
    let openAdditionalDirs: readonly string[] = normalizedAdditionalDirs
    let openMeta: Readonly<Record<string, unknown>> | undefined
    let pendingInitialRolePrompt: string | undefined
    const attachedMcpNames = launchMcpSpecs?.map((s) => s.name)
    const systemPromptAppend = optStr(params.systemPromptAppend)
    const compileModelId =
      optStr(params.model) ?? optStr(resolvedRole?.runtime?.preferredModel ?? undefined)
    const availableRoles = this.roleRegistry?.listRoles()

    if (driver.id === 'agy' && resolvedRole && this.agyRoleCompiler) {
      compiledAgyRole = this.agyRoleCompiler.compileRole(resolvedRole, {
        ...(this.roleRegistry ? { globalBaseline: this.roleRegistry.getGlobalBaseline() } : {}),
        ...(availableRoles ? { availableRoles } : {}),
        ...(delegationContext ? { delegationContext } : {}),
        ...(compileModelId ? { modelId: compileModelId } : {}),
        ...(attachedMcpNames && attachedMcpNames.length > 0
          ? { attachedMcpServers: attachedMcpNames }
          : {}),
        ...(systemPromptAppend ? { extraSystemPromptAppend: systemPromptAppend } : {}),
        ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
        platform: this.platform,
      })
      openExtraArgs = compiledAgyRole.extraArgs
      openAdditionalDirs = [
        compiledAgyRole.overlayDir,
        ...normalizedAdditionalDirs.filter((d) => d !== compiledAgyRole!.overlayDir),
      ]
      openMeta = compiledAgyRole.meta
    } else if (driver.id === 'agy' && systemPromptAppend) {
      openMeta = {
        antigravity: {
          systemPrompt: { append: systemPromptAppend },
        },
      }
    } else if (driver.id !== 'agy' && resolvedRole) {
      const fallbackStack = composeMetisPromptStack({
        role: resolvedRole,
        ...(availableRoles ? { availableRoles } : {}),
        ...(delegationContext ? { delegationContext } : {}),
        ...(compileModelId ? { modelId: compileModelId } : {}),
        includeIdentity: true,
      })
      const preambleParts = [fallbackStack.combinedText]
      if (systemPromptAppend) preambleParts.push(systemPromptAppend)
      pendingInitialRolePrompt = [
        '<METIS_SESSION_ROLE_INSTRUCTIONS>',
        preambleParts.join('\n\n'),
        '</METIS_SESSION_ROLE_INSTRUCTIONS>',
      ].join('\n')
    }

    let session: Awaited<ReturnType<AcpSupervisor['openSession']>>['session']
    let created: Awaited<ReturnType<AcpSupervisor['openSession']>>['created']
    try {
      const opened = await this.supervisor.openSession(sessionKey, driver, {
        cwd: resolvedCwd,
        ...(openAdditionalDirs.length > 0 ? { additionalDirectories: openAdditionalDirs } : {}),
        ...(launchMcpSpecs && launchMcpSpecs.length > 0 ? { mcpServers: launchMcpSpecs } : {}),
        ...(openExtraArgs && openExtraArgs.length > 0 ? { extraArgs: openExtraArgs } : {}),
        ...(openMeta ? { meta: openMeta } : {}),
        ...(effectiveOrigin === 'subagent' && params.subagentMode !== 'continuable'
          ? { isOneShotSubagent: true }
          : {}),
        commandOverride,
        env,
        preferredProtocolVersion: cachedVersion,
      })
      session = opened.session
      created = opened.created
    } catch (err) {
      if (preparedMcp.issuedCapabilityToken) {
        await this.cleanupSessionCapabilities(sessionKey)
      }
      throw err
    }

    if (compiledAgyRole) {
      compiledAgyRole.writeSessionPolicy(created.sessionId, resolvedCwd)
    }

    try {
      const cache = this.ensureCache(driver.id)
      cache.capabilities = session.capabilities
      cache.authMethods = session.authMethods
      if (created.tier) cache.tier = created.tier
      cache.status = 'ready'
      this.backfillEngineCatalogFromConfigOptions(driver, created.configOptions)

      const meta = deriveConfigMetadata(created.configOptions)
      const initialPermissionMode: HostPermissionMode = isSidecar
        ? 'plan'
        : resolvedRole
          ? deriveCompatPermissionModeFromRole(resolvedRole)
          : 'default'

      const tracked: TrackedSession = {
        sessionId: sessionKey,
        driverId: driver.id,
        driverName: driver.displayName,
        cwd: resolvedCwd,
        ...(params.title ? { title: params.title } : {}),
        state: 'idle',
        createdAtMs: session.createdAtMs,
        lastActivityMs: session.lastActivityMs,
        archived: false,
        driverSessionId: created.sessionId,
        permissionMode: initialPermissionMode,
        ...(canonicalRoleId ? { roleId: canonicalRoleId } : {}),
        ...(effectiveOnAsk ? { onAsk: effectiveOnAsk } : {}),
        ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
        ...(optStr(params.parentSessionId)
          ? { parentSessionId: optStr(params.parentSessionId) }
          : {}),
        ...(params.subagentMode ? { subagentMode: params.subagentMode } : {}),
        ...(effectiveOrigin === 'subagent' ? { subagentSource: 'metis-delegation' as const } : {}),
        ...(optStr(params.subagentLabel) ? { subagentLabel: optStr(params.subagentLabel) } : {}),
        ...(optStr(params.subagentName) ? { subagentName: optStr(params.subagentName) } : {}),
        ...(params.origin === 'subagent' ? { subagentCanCancel: true } : {}),
        ...(params.isDelegatedTurn ? { isDelegatedTurn: true } : {}),
        ...(systemPromptAppend ? { systemPromptAppend } : {}),
        ...(boundWorkId ? { workId: boundWorkId } : {}),
        ...(delegationContext?.currentDepth !== undefined
          ? { delegationDepth: delegationContext.currentDepth }
          : {}),
        ...(delegationContext?.effectiveMaxDepth !== undefined
          ? { effectiveMaxDepth: delegationContext.effectiveMaxDepth }
          : {}),
        ...(delegationContext?.parentRoleId ? { parentRoleId: delegationContext.parentRoleId } : {}),
        ...(delegationContext?.parentRoleName
          ? { parentRoleName: delegationContext.parentRoleName }
          : {}),
        ...(pendingInitialRolePrompt ? { pendingInitialRolePrompt } : {}),
        ...(meta.model ? { model: meta.model, desiredModel: meta.model } : {}),
        ...(meta.mode ? { mode: meta.mode } : {}),
        ...(meta.thoughtLevel ? { thoughtLevel: meta.thoughtLevel } : {}),
        protocolVersion: session.capabilities.protocolVersion,
        capabilities: session.capabilities,
        ...(params.isWorktree !== undefined ? { isWorktree: params.isWorktree } : {}),
        ...(params.mainRepoRoot ? { mainRepoRoot: params.mainRepoRoot } : {}),
        ...(params.branch ? { branch: params.branch } : {}),
        ...(normalizedAdditionalDirs.length > 0
          ? { additionalDirectories: normalizedAdditionalDirs }
          : {}),
        ...(persistedMcpServerNames && persistedMcpServerNames.length > 0
          ? { mcpServerNames: persistedMcpServerNames }
          : {}),
        ...(retainedInlineMcpServers && retainedInlineMcpServers.length > 0
          ? { inlineMcpServers: retainedInlineMcpServers }
          : {}),
        ...(preparedMcp.attachedBuiltinMcpServers.length > 0
          ? { attachedBuiltinMcpServers: preparedMcp.attachedBuiltinMcpServers }
          : {}),
        configOptions: created.configOptions,
        availableCommands: created.availableCommands,
        plan: null,
        ...(created.tier ? { tier: created.tier } : {}),
        persistedFileName: `${toSafeSessionKey(sessionKey)}.json`,
        eventsLoaded: true,
        hasPriorUserMessage: false,
        persistedEventCount: 0,
        persistedCompactedUpToSeq: 0,
        estimatedEventsBytes: 0,
        lastEventsAccessMs: session.lastActivityMs,
        eventsPinCount: 0,
        eventsDirty: true,
        eventsDirtyWhileCold: false,
        mutationEpoch: 0,
        events: [],
        nextSeq: 1,
        compactedUpToSeq: 0,
        historyRevision: 0,
        activePrompts: 0,
        applyingConfigCount: 0,
        promptQueue: [],
        pendingPermissions: new Map(),
        pendingElicitations: new Map(),
        compactionSummaryBuffers: new Map(),
        terminalToToolCallId: new Map(),
        latestTerminalOutputs: new Map(),
      }
      this.trackedSessions.set(sessionKey, tracked)
      this.touchHotSessionLru(sessionKey)
      if ((canonicalRoleId || params.origin === 'sidecar' || boundWorkId) && this.sessionPolicyRegistry) {
        this.sessionPolicyRegistry.bindSessionRole(sessionKey, {
          ...(canonicalRoleId ? { roleId: canonicalRoleId } : {}),
          cwd: resolvedCwd,
          engine: `acp:${driver.id}`,
          ...(effectiveOnAsk ? { onAsk: effectiveOnAsk } : {}),
          ...(params.origin ? { origin: params.origin } : {}),
          ...(optStr(params.parentSessionId)
            ? { parentSessionId: optStr(params.parentSessionId) }
            : {}),
          ...(params.subagentMode ? { subagentMode: params.subagentMode } : {}),
          ...(optStr(params.subagentLabel) ? { subagentLabel: optStr(params.subagentLabel) } : {}),
          ...(optStr(params.subagentName) ? { subagentName: optStr(params.subagentName) } : {}),
          ...(delegationContext?.currentDepth !== undefined
            ? { delegationDepth: delegationContext.currentDepth }
            : {}),
          ...(boundWorkId ? { workId: boundWorkId } : {}),
        })
      }
      await this.ensureEnginePermissionBaseline(tracked)
      this.flushSessionNow(tracked)
      if (tracked.origin === 'subagent' && tracked.parentSessionId) {
        const parent = this.trackedSessions.get(tracked.parentSessionId)
        if (parent && this.upsertParentSubagentChild(parent, tracked)) {
          this.flushSessionMetadataOnly(parent)
          this.eventBus.notify(parent.sessionId)
        }
      }
      this.eventBus.notify(sessionKey)
      this.notifyCatalogSessionMutated(tracked)
      return this.toSessionSummary(tracked)
    } catch (err) {
      if (compiledAgyRole) {
        compiledAgyRole.cleanupSessionPolicy(created.sessionId)
      }
      await this.cleanupSessionCapabilities(sessionKey)
      this.trackedSessions.delete(sessionKey)
      this.hotSessionLru.delete(sessionKey)
      try {
        this.sessionPolicyRegistry?.unbindSession(sessionKey)
      } catch {
        // Best-effort metadata cleanup; preserve original error and continue closing supervisor session.
      }
      try {
        await this.supervisor.closeSession(sessionKey)
      } catch {
        // Best-effort cleanup of opened supervisor session on failure.
      }
      throw err
    }
  }

  async refreshSessionArtifacts(sessionId: string): Promise<{
    readonly artifacts: readonly MetisSessionArtifact[]
    readonly changedIds: readonly string[]
  }> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
    if (!this.usesAgyArtifactSidecar(tracked) || !tracked.driverSessionId) {
      return { artifacts: [], changedIds: [] }
    }

    const prevTask = this.artifactRefreshQueue.get(sessionId) ?? Promise.resolve()
    const run = async (): Promise<{
      readonly artifacts: readonly MetisSessionArtifact[]
      readonly changedIds: readonly string[]
    }> => {
      const currentBefore = this.trackedSessions.get(sessionId)
      if (!currentBefore || !this.usesAgyArtifactSidecar(currentBefore) || !currentBefore.driverSessionId) {
        return { artifacts: [], changedIds: [] }
      }
      let next: readonly MetisSessionArtifact[]
      try {
        next = await this.agyArtifactReader.list(
          currentBefore.sessionId,
          currentBefore.driverSessionId,
        )
      } catch (err) {
        if (err instanceof AgyArtifactError) {
          throw mapAgyArtifactErrorToAcpServiceError(err)
        }
        if (err instanceof AcpServiceError) {
          throw err
        }
        throw new AcpServiceError(
          500,
          'ARTIFACT_READ_FAILED',
          'Failed to list session artifacts',
        )
      }
      const currentAfter = this.trackedSessions.get(sessionId)
      if (!currentAfter) {
        return { artifacts: [], changedIds: [] }
      }
      const diff = diffSessionArtifacts(currentAfter.artifacts ?? [], next)
      if (diff.changed) {
        currentAfter.artifacts = next
        this.appendTrackedEvent(
          currentAfter,
          {
            kind: 'artifact_update',
            sessionId: currentAfter.sessionId,
            artifacts: next,
            changedIds: diff.changedIds,
          },
          this.now(),
          false,
        )
        this.scheduleSessionFlush(currentAfter.sessionId)
      }
      return { artifacts: next, changedIds: diff.changedIds }
    }

    const nextTask = prevTask.catch(() => undefined).then(run)
    this.artifactRefreshQueue.set(sessionId, nextTask)
    try {
      return await nextTask
    } finally {
      if (this.artifactRefreshQueue.get(sessionId) === nextTask) {
        this.artifactRefreshQueue.delete(sessionId)
      }
    }
  }

  /**
   * Emit a host-driven `artifact_update` event onto a tracked ACP session's stream
   * (used when delegated child artifacts are mirrored into the parent's `MetisFileArtifactStore`).
   */
  emitSessionArtifactUpdate(
    sessionId: string,
    artifacts: readonly MetisSessionArtifact[],
  ): void {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) return
    const prev = tracked.artifacts ?? []
    const byId = new Map<string, MetisSessionArtifact>()
    for (const item of prev) byId.set(item.id, item)
    for (const item of artifacts) byId.set(item.id, item)
    const merged = [...byId.values()].sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
      return a.id.localeCompare(b.id)
    })
    const diff = diffSessionArtifacts(prev, merged)
    tracked.artifacts = merged
    this.appendTrackedEvent(
      tracked,
      {
        kind: 'artifact_update',
        sessionId: tracked.sessionId,
        artifacts: merged,
        ...(diff.changedIds.length > 0 ? { changedIds: diff.changedIds } : {}),
      },
      this.now(),
      false,
    )
    this.scheduleSessionFlush(tracked.sessionId)
  }

  /**
   * Append a passive host-driven system notice (`role: 'system'`) onto a tracked ACP
   * session's stream without starting a new model turn (zero LLM calls).
   */
  appendSystemNotice(
    sessionId: string,
    input: { readonly detail: string; readonly senderSessionId?: string },
  ): void {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked || tracked.archived) return
    const detail = input.detail.trim()
    if (!detail) return
    this.appendTrackedEvent(
      tracked,
      {
        kind: 'session_message',
        sessionId: tracked.sessionId,
        role: 'system',
        messageId: `notice-${randomUUID()}`,
        text: detail,
        ...(input.senderSessionId ? { senderSessionId: input.senderSessionId } : {}),
      },
      this.now(),
      false,
    )
    this.scheduleSessionFlush(tracked.sessionId)
  }

  /**
   * Emit a host-driven `subagent` lifecycle event onto a tracked ACP parent session's
   * stream and synchronize its `subagentChildren` catalog (supports both ACP and cross-engine
   * DSH children spawned via `MetisDelegationService`).
   */
  emitSubagentUpdate(
    parentSessionId: string,
    input: DelegationSubagentUpdateInput,
  ): void {
    const parent = this.trackedSessions.get(parentSessionId)
    if (!parent) return
    const childId = optStr(input.childSessionId)
    if (!childId) return
    const ts = this.now()
    const trackedChild = this.trackedSessions.get(childId)
    const existingChildren = parent.subagentChildren ?? []
    const prevChildEntry = existingChildren.find((c) => c.id === childId)
    const subagentCatalogKey = `${parent.sessionId}\u0000${childId}`
    const prevCatalogSig = this.lastEmittedSubagentCatalogByKey.get(subagentCatalogKey)
    const nextStateSig =
      typeof input.state === 'string' ? input.state.trim().toLowerCase() : ''
    const nextTitleSig =
      optStr(input.title) ??
      trackedChild?.subagentLabel ??
      trackedChild?.title ??
      prevChildEntry?.label ??
      ''
    const nextCatalogSig = `${nextStateSig}\u0000${nextTitleSig}`
    const subagentCatalogChanged =
      (prevChildEntry === undefined && prevCatalogSig === undefined) ||
      prevCatalogSig !== nextCatalogSig
    if (
      prevCatalogSig === undefined &&
      this.lastEmittedSubagentCatalogByKey.size >= 2048
    ) {
      const oldestKey = this.lastEmittedSubagentCatalogByKey.keys().next().value
      if (oldestKey !== undefined) {
        this.lastEmittedSubagentCatalogByKey.delete(oldestKey)
      }
    }
    this.lastEmittedSubagentCatalogByKey.set(subagentCatalogKey, nextCatalogSig)

    if (trackedChild) {
      this.upsertParentSubagentChild(parent, trackedChild)
    } else {
      const mode: AcpSubagentChildMode =
        input.subagentMode === 'continuable' ||
        input.subagentMode === 'one-shot' ||
        input.subagentMode === 'external' ||
        input.subagentMode === 'unknown'
          ? input.subagentMode
          : 'one-shot'
      const existingList = parent.subagentChildren ?? []
      const idx = existingList.findIndex((c) => c.id === childId)
      const label = optStr(input.title)
      const name = optStr(input.description)
      const nextEntry: AcpSubagentChildSummary = {
        id: childId,
        createdAt: idx >= 0 ? (existingList[idx]?.createdAt ?? input.createdAtMs ?? ts) : (input.createdAtMs ?? ts),
        mode,
        ...(label ? { label } : idx >= 0 && existingList[idx]?.label ? { label: existingList[idx]!.label } : {}),
        ...(name ? { name } : idx >= 0 && existingList[idx]?.name ? { name: existingList[idx]!.name } : {}),
      }
      if (idx === -1) {
        parent.subagentChildren = [...existingList, nextEntry]
      } else {
        const nextList = [...existingList]
        nextList[idx] = nextEntry
        parent.subagentChildren = nextList
      }
    }

    this.appendTrackedEvent(
      parent,
      {
        kind: 'subagent',
        sessionId: parent.sessionId,
        childSessionId: childId,
        ...(optStr(input.title) ? { title: optStr(input.title) } : {}),
        ...(optStr(input.description) ? { description: optStr(input.description) } : {}),
        ...(optStr(input.cwd) ? { cwd: optStr(input.cwd) } : {}),
        state: input.state,
        ...(optStr(input.stopReason) ? { stopReason: optStr(input.stopReason) } : {}),
        ...(optStr(input.errorMessage) ? { errorMessage: optStr(input.errorMessage) } : {}),
        canCancel: input.canCancel ?? true,
        source: 'metis-delegation',
        payload: {
          childSessionId: childId,
          childMetisSessionId: childId,
          ...(optStr(input.roleId) ? { role: optStr(input.roleId) } : {}),
          ...(optStr(input.engine) ? { engine: optStr(input.engine) } : {}),
          ...(input.subagentMode ? { subagentMode: input.subagentMode } : {}),
          ...(optStr(input.model) ? { model: optStr(input.model) } : {}),
          ...(optStr(input.effort) ? { effort: optStr(input.effort) } : {}),
          ...(input.usage ? { usage: input.usage } : {}),
          ...(input.subagentTiming ? { subagentTiming: input.subagentTiming } : {}),
          ...(input.elapsedMs !== undefined ? { elapsedMs: input.elapsedMs } : {}),
          state: input.state,
        },
      },
      ts,
      false,
    )
    this.flushSessionNow(parent)
    if (subagentCatalogChanged) {
      this.eventBus.notifyCatalog(parent.sessionId)
    }
  }

  async readSessionArtifact(
    sessionId: string,
    query: {
      readonly artifactId?: string
      readonly relativePath?: string
    },
  ): Promise<MetisSessionArtifactContent | null> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
    const targetPath =
      query.relativePath !== undefined ? query.relativePath : query.artifactId
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
      throw new AcpServiceError(400, 'INVALID_PATH', 'Invalid artifact path')
    }
    if (!this.usesAgyArtifactSidecar(tracked) || !tracked.driverSessionId) {
      return null
    }
    try {
      return await this.agyArtifactReader.read(
        tracked.sessionId,
        tracked.driverSessionId,
        targetPath,
      )
    } catch (err) {
      if (err instanceof AgyArtifactError) {
        throw mapAgyArtifactErrorToAcpServiceError(err)
      }
      if (err instanceof AcpServiceError) {
        throw err
      }
      throw new AcpServiceError(
        500,
        'ARTIFACT_READ_FAILED',
        'Failed to read session artifact',
      )
    }
  }

  getSessionEvents(sessionId: string, sinceSeq = 0): {
    readonly session: AcpSessionSummary
    readonly driverSessionId?: string
    readonly events: readonly AcpSessionEventEnvelope[]
    readonly queuedMessages: readonly HostQueuedMessageItem[]
    readonly resetRequired?: boolean
    readonly hasPriorMessages?: boolean
    readonly engine?: AcpEngineSummary
    readonly metaVersion: string
  } {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
    if (!tracked.eventsLoaded) {
      this.ensureSessionEventsLoadedSync(tracked)
    } else {
      tracked.lastEventsAccessMs = this.now()
      this.touchHotSessionLru(sessionId)
    }
    const lastSeq = tracked.nextSeq - 1
    const driver = this.getDriver(tracked.driverId)
    const engine = driver ? this.buildEngineSummary(driver) : undefined
    const metaVersion = this.computeTrackedMetaVersion(tracked, engine)
    const queuedMessages = this.summarizePromptQueue(tracked)
    const cursorLaggingCompaction =
      sinceSeq > 0 && tracked.compactedUpToSeq > 0 && sinceSeq < tracked.compactedUpToSeq
    const cursorRegressed = sinceSeq > 0 && sinceSeq > lastSeq
    if (cursorLaggingCompaction || cursorRegressed) {
      return {
        session: this.toSessionSummary(tracked),
        ...(tracked.driverSessionId ? { driverSessionId: tracked.driverSessionId } : {}),
        events: coalesceSessionEvents(tracked.events, this.maxToolOutputBytes, {
          deduplicate: false,
        }),
        queuedMessages,
        resetRequired: true,
        ...(engine ? { engine } : {}),
        metaVersion,
      }
    }
    const events =
      sinceSeq > 0
        ? tracked.events.filter((e) => e.seq > sinceSeq)
        : coalesceSessionEvents(tracked.events, this.maxToolOutputBytes, {
            deduplicate: false,
          })
    const hasPriorMessages =
      sinceSeq > 0 && tracked.origin === 'subagent'
        ? tracked.compactedUpToSeq > 0 ||
          tracked.events.some(
            (e) =>
              e.seq <= sinceSeq &&
              (e.event.kind === 'session_message' ||
                e.event.kind === 'message_chunk'),
          )
        : undefined
    return {
      session: this.toSessionSummary(tracked),
      ...(tracked.driverSessionId ? { driverSessionId: tracked.driverSessionId } : {}),
      events,
      queuedMessages,
      ...(hasPriorMessages !== undefined ? { hasPriorMessages } : {}),
      ...(engine ? { engine } : {}),
      metaVersion,
    }
  }

  /**
   * Async long-poll aware event reader for compat `/api/metis/acp/sessions/events`.
   * Waits for persisted warm-up, optionally waits on the shared `SessionEventBus`
   * when no new events are present, and strips bulky unchanged metadata when
   * `includeMeta === false` and `metaVersion` matches.
   */
  async getSessionEventsAsync(
    sessionId: string,
    opts: {
      readonly sinceSeq?: number
      readonly waitMs?: number
      readonly includeMeta?: boolean
      readonly metaVersion?: string
      readonly signal?: AbortSignal
    } = {},
  ): Promise<{
    readonly session: AcpSessionSummary | Omit<AcpSessionSummary, 'availableCommands' | 'configOptions'>
    readonly driverSessionId?: string
    readonly events: readonly AcpSessionEventEnvelope[]
    readonly queuedMessages?: readonly HostQueuedMessageItem[]
    readonly resetRequired?: boolean
    readonly hasPriorMessages?: boolean
    readonly engine?: AcpEngineSummary
    readonly metaVersion: string
  }> {
    return await this.withPinnedSessionEvents(sessionId, async () => {
      await this.hydrateSessionEvents(sessionId)

      const sinceSeq =
        typeof opts.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) && opts.sinceSeq > 0
          ? Math.floor(opts.sinceSeq)
          : 0
      const waitMs = clampSessionEventsWaitMs(opts.waitMs)
      const clientMetaVersion = opts.metaVersion?.trim() || undefined

      let data = this.getSessionEvents(sessionId, sinceSeq)
      const metaAlreadyChanged =
        clientMetaVersion !== undefined && clientMetaVersion !== data.metaVersion

      if (
        data.events.length === 0 &&
        !data.resetRequired &&
        !metaAlreadyChanged &&
        waitMs > 0 &&
        !opts.signal?.aborted
      ) {
        const waitResult = await this.eventBus.waitForChange(sessionId, {
          waitMs,
          signal: opts.signal,
        })
        if (waitResult === 'notified' && !opts.signal?.aborted) {
          data = this.getSessionEvents(sessionId, sinceSeq)
        }
      }

      if (
        opts.includeMeta === false &&
        sinceSeq > 0 &&
        !data.resetRequired &&
        clientMetaVersion !== undefined &&
        clientMetaVersion === data.metaVersion
      ) {
        const { availableCommands: _ac, configOptions: _co, ...compactSession } = data.session
        return {
          session: compactSession,
          ...(data.driverSessionId ? { driverSessionId: data.driverSessionId } : {}),
          events: data.events,
          queuedMessages: data.queuedMessages,
          ...(data.hasPriorMessages !== undefined
            ? { hasPriorMessages: data.hasPriorMessages }
            : {}),
          metaVersion: data.metaVersion,
        }
      }

      return data
    })
  }

  private hasPriorUserMessage(tracked: TrackedSession): boolean {
    if (tracked.compactedUpToSeq > 0 || tracked.hasPriorUserMessage) return true
    if (!tracked.eventsLoaded) return false
    return tracked.events.some(isPriorUserMessageEvent)
  }

  private summarizePromptQueue(tracked: TrackedSession): HostQueuedMessageItem[] {
    return tracked.promptQueue.map((entry) => ({
      id: entry.id,
      queue: 'next-turn',
      text: entry.previewText,
      createdAt: entry.createdAtMs,
    }))
  }

  private clearPromptQueue(tracked: TrackedSession): boolean {
    if (tracked.promptQueue.length === 0) return false
    const dropped = tracked.promptQueue.splice(0, tracked.promptQueue.length)
    for (const item of dropped) {
      try {
        item.internalOpts?.onAsyncFailure?.()
      } catch {
        // Best-effort rollback hook.
      }
    }
    return true
  }

  private resolveQueuedPreviewText(
    params: {
      readonly text?: string
      readonly blocks?: readonly AcpPromptBlock[]
    },
    resolvedBlocks: readonly AcpPromptBlock[],
  ): string {
    if (typeof params.text === 'string' && params.text.trim().length > 0) {
      return params.text.trim()
    }
    for (const block of resolvedBlocks) {
      if (block.type === 'text' && block.text.trim().length > 0) {
        return block.text.trim()
      }
    }
    return '[附件]'
  }

  /**
   * Freeze automatic promptQueue draining in memory during host graceful shutdown.
   * Queued user prompts stay intact and remain persisted for post-restart recovery.
   */
  pauseQueuesForDrain(): void {
    this.drainQueuesPaused = true
  }

  private drainPromptQueueIfIdle(tracked: TrackedSession): boolean {
    if (
      this.disposed ||
      this.drainQueuesPaused ||
      tracked.archived ||
      tracked.queuePaused ||
      !this.trackedSessions.has(tracked.sessionId) ||
      tracked.promptDispatchInFlight ||
      tracked.activePrompts > 0 ||
      tracked.pendingPermissions.size > 0 ||
      tracked.pendingElicitations.size > 0 ||
      tracked.promptQueue.length === 0
    ) {
      return false
    }
    const nextEntry = tracked.promptQueue.shift()!
    this.scheduleSessionFlush(tracked.sessionId)
    this.launchPromptAsync(tracked, nextEntry.params, nextEntry.internalOpts, false)
    return true
  }

  /** Pause or unpause promptQueue auto-drain for a session (used by restart recovery). */
  setPromptQueuePaused(
    sessionId: string,
    paused: boolean,
    reason?: 'host_restart' | 'recovery_failed',
  ): boolean {
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) return false
    if (paused && tracked.promptQueue.length === 0) {
      tracked.queuePaused = false
      tracked.queuePausedReason = undefined
      return false
    }
    tracked.queuePaused = paused
    tracked.queuePausedReason = paused ? (reason ?? 'host_restart') : undefined
    this.scheduleSessionFlush(sessionId)
    this.eventBus.notify(sessionId)
    this.notifyCatalogSessionState(tracked)
    return true
  }

  /** Unpause a restart-paused promptQueue and immediately begin draining if idle. */
  resumePromptQueueIfIdle(sessionId: string): boolean {
    if (this.disposed || this.drainQueuesPaused) return false
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) return false
    const hadPaused = tracked.queuePaused === true
    tracked.queuePaused = false
    tracked.queuePausedReason = undefined
    if (hadPaused || tracked.promptQueue.length > 0) {
      this.scheduleSessionFlush(sessionId)
      this.eventBus.notify(sessionId)
      this.notifyCatalogSessionState(tracked)
    }
    return this.drainPromptQueueIfIdle(tracked)
  }

  /** Count non-archived sessions currently executing an in-flight turn or waiting on interaction. */
  countActiveSessions(): number {
    let active = 0
    for (const tracked of this.trackedSessions.values()) {
      if (!tracked.archived && this.isTrackedSessionBusy(tracked)) {
        active += 1
      }
    }
    return active
  }

  private launchPromptAsync(
    tracked: TrackedSession,
    params: {
      readonly sessionId: string
      readonly text?: string
      readonly blocks?: readonly AcpPromptBlock[]
      readonly contentParts?: readonly MetisPromptContentPart[]
      readonly idempotencyKey?: string
    },
    internalOpts: AcpPromptInternalOptions | undefined,
    allowInitialDelegatedPrompt: boolean,
  ): void {
    if (allowInitialDelegatedPrompt) {
      tracked.delegatedInitialPromptConsumed = true
    }
    const startSeq = tracked.nextSeq
    const promptStartTs = this.now()
    const launchAbort = new AbortController()
    tracked.activeLaunchAbort = launchAbort
    tracked.promptDispatchInFlight = true
    tracked.state = 'running'
    tracked.lastActivityMs = promptStartTs
    if (tracked.origin === 'subagent') {
      tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, 'running', promptStartTs)
    }
    this.eventBus.notify(params.sessionId)
    this.notifyCatalogSessionState(tracked)
    const forwardInternalOpts =
      allowInitialDelegatedPrompt || internalOpts
        ? {
            ...(allowInitialDelegatedPrompt ? { initialDelegatedPromptAuthorized: true } : {}),
            ...(internalOpts ?? {}),
          }
        : undefined
    void this.sendPrompt({ ...params, signal: launchAbort.signal }, forwardInternalOpts)
      .catch((err) => {
        try {
          internalOpts?.onAsyncFailure?.()
        } catch {
          // Best-effort rollback hook.
        }
        const current = this.trackedSessions.get(params.sessionId)
        if (!current) return
        const alreadyEmittedIdle = current.events.some(
          (e) => e.seq >= startSeq && e.event.kind === 'state_update' && e.event.state === 'idle',
        )
        if (!alreadyEmittedIdle) {
          const message = err instanceof Error ? err.message : String(err)
          const isCancelled = err instanceof JsonRpcError && err.code === -32800
          this.handleSessionEvent(params.sessionId, {
            kind: 'state_update',
            sessionId: params.sessionId,
            state: 'idle',
            stopReason: isCancelled ? 'cancelled' : 'error',
            ...(isCancelled
              ? {}
              : { error: { code: err instanceof JsonRpcError ? err.code : -32603, message } }),
          })
        }
      })
      .finally(() => {
        const current = this.trackedSessions.get(params.sessionId)
        if (!current) return
        if (current.activeLaunchAbort === launchAbort) {
          current.activeLaunchAbort = undefined
        }
        current.promptDispatchInFlight = false
        if (this.drainPromptQueueIfIdle(current)) {
          return
        }
        if (
          current.activePrompts === 0 &&
          current.state === 'running' &&
          current.pendingPermissions.size === 0 &&
          current.pendingElicitations.size === 0
        ) {
          current.state = 'idle'
          if (current.origin === 'subagent') {
            current.subagentTiming = updateSubagentTiming(current.subagentTiming, 'idle', this.now())
          }
          this.eventBus.notify(params.sessionId)
          this.notifyCatalogSessionState(current)
        }
        this.flushSessionNow(current)
      })
  }

  startPromptAsync(
    params: {
      readonly sessionId: string
      readonly text?: string
      readonly blocks?: readonly AcpPromptBlock[]
      readonly contentParts?: readonly MetisPromptContentPart[]
      readonly mode?: HostPromptDeliveryMode
      readonly idempotencyKey?: string
    },
    internalOpts?: AcpPromptInternalOptions,
  ): { readonly accepted: true; readonly queued?: boolean; readonly queueItemId?: string } {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    const allowInitialDelegatedPrompt =
      tracked.isDelegatedTurn === true &&
      tracked.delegatedInitialPromptConsumed !== true &&
      tracked.activePrompts === 0 &&
      tracked.state !== 'running' &&
      !this.hasPriorUserMessage(tracked)
    if (
      tracked.origin === 'subagent' &&
      tracked.subagentMode !== 'continuable' &&
      !allowInitialDelegatedPrompt
    ) {
      throw new AcpServiceError(
        400,
        'SUBAGENT_READ_ONLY',
        'ACP subagent sessions are read-only',
      )
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再发送消息',
      )
    }
    if (params.mode === 'steer') {
      throw new AcpServiceError(
        400,
        'UNSUPPORTED_OPERATION',
        '当前引擎不支持运行中插话（Steer），请排队等待本轮结束',
      )
    }
    if (
      internalOpts?.promptOrigin === 'delegation_wakeup' &&
      (tracked.activePrompts > 0 ||
        this.isTrackedSessionBusy(tracked) ||
        tracked.promptQueue.length > 0)
    ) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话当前处于活跃状态，稍后重试后台子代理通知',
      )
    }
    const blocks = resolvePromptBlocks(params)
    if (blocks.length === 0) {
      throw new JsonRpcError(-32602, 'Prompt requires non-empty text or blocks')
    }
    if (!this.supervisor.getSession(params.sessionId) && !isExistingDirSync(tracked.cwd)) {
      throw new AcpServiceError(
        409,
        'CWD_MISSING',
        '该会话所在目录或 Worktree 已不存在，无法继续对话',
      )
    }

    const isActivelyBusy = this.isTrackedSessionBusy(tracked)
    const isExternalUserPrompt = !internalOpts?.promptOrigin || internalOpts.promptOrigin === 'user'
    let unpausedQueue = false
    if (isExternalUserPrompt && tracked.queuePaused) {
      // Explicit new user prompt automatically unpauses any restart-paused queue (F16).
      tracked.queuePaused = false
      tracked.queuePausedReason = undefined
      unpausedQueue = true
      this.scheduleSessionFlush(params.sessionId)
    }
    const bypassPausedQueueForSystemRecovery =
      !isActivelyBusy &&
      tracked.queuePaused === true &&
      internalOpts?.promptOrigin === 'system_execution'
    const shouldEnqueue =
      !bypassPausedQueueForSystemRecovery &&
      internalOpts?.promptOrigin !== 'delegation_wakeup' &&
      (isActivelyBusy || tracked.promptQueue.length > 0)
    if (shouldEnqueue) {
      const normalizedKey = optStr(params.idempotencyKey)
      if (normalizedKey) {
        const existing = tracked.promptQueue.find(
          (entry) => entry.params.idempotencyKey === normalizedKey,
        )
        if (existing) {
          if (!isActivelyBusy) {
            this.drainPromptQueueIfIdle(tracked)
          }
          if (unpausedQueue) {
            this.eventBus.notify(params.sessionId)
            this.notifyCatalogSessionState(tracked)
          }
          return { accepted: true, queued: true, queueItemId: existing.id }
        }
      }
      const createdAtMs = this.now()
      const entryId = normalizedKey ? `acpq-${normalizedKey}` : `acpq-${randomUUID()}`
      const queuedEntry: QueuedAcpPromptEntry = {
        id: entryId,
        createdAtMs,
        previewText: this.resolveQueuedPreviewText(params, blocks),
        params: {
          sessionId: params.sessionId,
          ...(params.text !== undefined ? { text: params.text } : {}),
          ...(params.blocks !== undefined ? { blocks: params.blocks } : {}),
          ...(params.contentParts !== undefined ? { contentParts: params.contentParts } : {}),
          ...(normalizedKey ? { idempotencyKey: normalizedKey } : {}),
        },
        ...(internalOpts ? { internalOpts } : {}),
      }
      tracked.promptQueue.push(queuedEntry)
      tracked.lastActivityMs = createdAtMs
      this.scheduleSessionFlush(params.sessionId)
      if (!isActivelyBusy) {
        // Recover any previously stranded queue head while preserving FIFO order.
        this.drainPromptQueueIfIdle(tracked)
      }
      this.eventBus.notify(params.sessionId)
      this.notifyCatalogSessionState(tracked)
      return { accepted: true, queued: true, queueItemId: entryId }
    }

    this.launchPromptAsync(tracked, params, internalOpts, allowInitialDelegatedPrompt)
    return { accepted: true }
  }

  updateSessionQueue(params: {
    readonly sessionId: string
    readonly itemId: string
    readonly action: HostSessionQueueAction
  }): HostSessionQueueUpdateResponse {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${params.sessionId}`)
    }
    if (params.action.kind === 'steer') {
      throw new AcpServiceError(
        400,
        'UNSUPPORTED_OPERATION',
        '当前引擎不支持运行中插话（Steer）',
      )
    }
    if (params.action.kind === 'resume_queue') {
      if (this.drainQueuesPaused) {
        throw new AcpServiceError(
          503,
          'SERVER_DRAINING',
          '服务正在重启排空中，请稍后继续发送排队消息',
        )
      }
      tracked.queuePaused = false
      tracked.queuePausedReason = undefined
      this.drainPromptQueueIfIdle(tracked)
      this.scheduleSessionFlush(params.sessionId)
      this.eventBus.notify(params.sessionId)
      this.notifyCatalogSessionState(tracked)
      const queuedMessages = this.summarizePromptQueue(tracked)
      return {
        ok: true,
        sessionId: params.sessionId,
        queuedCount: queuedMessages.length,
        queuedMessages,
        queuePaused: false,
      }
    }
    const idx = tracked.promptQueue.findIndex((entry) => entry.id === params.itemId)
    if (params.action.kind === 'remove') {
      if (idx !== -1) {
        const [removed] = tracked.promptQueue.splice(idx, 1)
        if (tracked.promptQueue.length === 0) {
          tracked.queuePaused = false
          tracked.queuePausedReason = undefined
        }
        try {
          removed?.internalOpts?.onAsyncFailure?.()
        } catch {
          // Best-effort rollback hook.
        }
        this.scheduleSessionFlush(params.sessionId)
        this.eventBus.notify(params.sessionId)
        this.notifyCatalogSessionState(tracked)
      }
      const queuedMessages = this.summarizePromptQueue(tracked)
      return {
        ok: true,
        sessionId: params.sessionId,
        removed: idx !== -1,
        queuedCount: queuedMessages.length,
        queuedMessages,
        ...(tracked.queuePaused && queuedMessages.length > 0
          ? {
              queuePaused: true,
              ...(tracked.queuePausedReason ? { queuePausedReason: tracked.queuePausedReason } : {}),
            }
          : { queuePaused: false }),
      }
    }
    if (params.action.kind === 'edit') {
      const nextText = typeof params.action.text === 'string' ? params.action.text.trim() : ''
      if (!nextText) {
        throw new AcpServiceError(400, 'INVALID_REQUEST', '排队消息内容不能为空')
      }
      if (idx !== -1) {
        const target = tracked.promptQueue[idx]!
        target.previewText = nextText
        target.params = {
          ...target.params,
          text: nextText,
          blocks: [{ type: 'text', text: nextText }],
          contentParts: undefined,
        }
        this.scheduleSessionFlush(params.sessionId)
        this.eventBus.notify(params.sessionId)
        this.notifyCatalogSessionState(tracked)
      }
      const queuedMessages = this.summarizePromptQueue(tracked)
      return {
        ok: true,
        sessionId: params.sessionId,
        queuedCount: queuedMessages.length,
        queuedMessages,
        ...(tracked.queuePaused && queuedMessages.length > 0
          ? {
              queuePaused: true,
              ...(tracked.queuePausedReason ? { queuePausedReason: tracked.queuePausedReason } : {}),
            }
          : { queuePaused: false }),
      }
    }
    throw new AcpServiceError(400, 'INVALID_REQUEST', 'Unsupported queue action')
  }

  async sendPrompt(
    params: {
      readonly sessionId: string
      readonly text?: string
      readonly blocks?: readonly AcpPromptBlock[]
      readonly contentParts?: readonly MetisPromptContentPart[]
      readonly idempotencyKey?: string
      readonly signal?: AbortSignal
    },
    internalOpts?: AcpPromptInternalOptions,
  ): Promise<{
    readonly turnId: string
    readonly stopReason?: string
    readonly telemetry: AcpTurnTelemetry
    readonly ineligible?: { readonly reason: string; readonly verificationUrl?: string }
  }> {
    if (params.signal?.aborted) {
      throw new JsonRpcError(-32800, 'Prompt aborted before send')
    }
    if (!this.persistedLoaded) {
      await this.ensurePersistedSessionsLoaded()
    }
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    const preAuthorizedInitialDelegated =
      internalOpts?.initialDelegatedPromptAuthorized === true &&
      tracked.isDelegatedTurn === true &&
      tracked.activePrompts === 0 &&
      !this.hasPriorUserMessage(tracked)
    const allowInitialDelegatedPrompt =
      preAuthorizedInitialDelegated ||
      (tracked.isDelegatedTurn === true &&
        tracked.delegatedInitialPromptConsumed !== true &&
        tracked.activePrompts === 0 &&
        !this.hasPriorUserMessage(tracked))
    if (
      tracked.origin === 'subagent' &&
      tracked.subagentMode !== 'continuable' &&
      !allowInitialDelegatedPrompt
    ) {
      throw new AcpServiceError(
        400,
        'SUBAGENT_READ_ONLY',
        'ACP subagent sessions are read-only',
      )
    }
    if (allowInitialDelegatedPrompt) {
      tracked.delegatedInitialPromptConsumed = true
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再发送消息',
      )
    }
    if (
      internalOpts?.promptOrigin === 'delegation_wakeup' &&
      tracked.activePrompts > 0
    ) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话当前处于活跃状态，稍后重试后台子代理通知',
      )
    }
    const blocks = resolvePromptBlocks(params)
    if (blocks.length === 0) {
      throw new JsonRpcError(-32602, 'Prompt requires non-empty text or blocks')
    }

    // P0-6: Pin session events BEFORE ensureSessionLive & activePrompts so the
    // session cannot be evicted in the async gap between hydration and turn start.
    tracked.eventsPinCount += 1
    try {
      await this.ensureSessionEventsLoaded(params.sessionId)
      if (!this.supervisor.getSession(params.sessionId)) {
        await this.ensureSessionLive(tracked)
      }
      if (!this.trackedSessions.has(params.sessionId) || tracked.archived) {
        throw new AcpServiceError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档或已关闭，无法发送消息',
        )
      }
      if (params.signal?.aborted) {
        throw new JsonRpcError(-32800, 'Prompt cancelled before dispatch')
      }

      const {
        text: userText,
        attachments: userAttachments,
        contentParts: userContentParts,
      } = extractUserPromptContent(
        blocks,
        (imgBlock) => this.persistImageAttachment(tracked.sessionId, imgBlock),
        params.contentParts,
      )
      const shouldEmitContentParts =
        (params.contentParts !== undefined && params.contentParts.length > 0) ||
        userContentParts.some((part) => part.type !== 'text') ||
        userContentParts.length > 1
      const turnStartTs = this.now()
      const preTurnEventCount = tracked.events.length
      if (internalOpts?.promptOrigin === 'delegation_wakeup') {
        this.appendTrackedEvent(
          tracked,
          {
            kind: 'session_message',
            sessionId: tracked.sessionId,
            role: 'system',
            messageId: params.idempotencyKey ?? `wakeup-${randomUUID()}`,
            text: internalOpts.wakeupDisplayText ?? userText,
            ...(internalOpts.wakeupSenderSessionId
              ? { senderSessionId: internalOpts.wakeupSenderSessionId }
              : {}),
          },
          turnStartTs,
        )
      } else if (internalOpts?.promptOrigin === 'system_execution') {
        const notice = internalOpts.executionContextNotice
        const noticeText = notice
          ? `${notice.label} · ${notice.detail}`
          : '事项执行上下文已注入'
        this.appendTrackedEvent(
          tracked,
          {
            kind: 'session_message',
            sessionId: tracked.sessionId,
            role: 'system',
            messageId: params.idempotencyKey ?? `sysexec-${randomUUID()}`,
            text: noticeText,
          },
          turnStartTs,
        )
      } else {
        if (internalOpts?.executionContextNotice) {
          const notice = internalOpts.executionContextNotice
          this.appendTrackedEvent(
            tracked,
            {
              kind: 'session_message',
              sessionId: tracked.sessionId,
              role: 'system',
              messageId: `execctx-${randomUUID()}`,
              text: `${notice.label} · ${notice.detail}`,
            },
            turnStartTs,
          )
        }
        if (internalOpts?.wirePrefixText?.trim()) {
          this.appendTrackedEvent(
            tracked,
            {
              kind: 'session_message',
              sessionId: tracked.sessionId,
              role: 'system',
              messageId: `piggyback-${randomUUID()}`,
              text: internalOpts.wakeupDisplayText ?? internalOpts.wirePrefixText.trim(),
              ...(internalOpts.wakeupSenderSessionId
                ? { senderSessionId: internalOpts.wakeupSenderSessionId }
                : {}),
            },
            turnStartTs,
          )
        }
        this.appendTrackedEvent(
          tracked,
          {
            kind: 'message_chunk',
            sessionId: tracked.sessionId,
            role: 'user',
            messageId: params.idempotencyKey ?? `user-${randomUUID()}`,
            text: userText,
            ...(userAttachments.length > 0 ? { attachments: userAttachments } : {}),
            ...(shouldEmitContentParts && userContentParts.length > 0
              ? { contentParts: userContentParts }
              : {}),
          },
          turnStartTs,
        )
      }
      const turnStartSeq = tracked.nextSeq
      tracked.state = 'running'
      // Starting a new turn clears prior restart-interruption markers so a subsequent crash
      // on this new turn will still close dangling tools and emit a fresh notice (F5).
      tracked.interruptedByRestartAtMs = undefined
      tracked.wasInterruptedByRestart = false
      this.notifyCatalogSessionState(tracked)
      this.appendTrackedEvent(
        tracked,
        {
          kind: 'state_update',
          sessionId: tracked.sessionId,
          state: 'running',
        },
        turnStartTs,
      )
      this.flushSessionNow(tracked)

      tracked.activePrompts += 1
      let promptStopReason: string | undefined
      let promptError: { readonly code: number; readonly message: string } | undefined
      const onAbort = (): void => {
        try {
          if (params.signal?.reason === MetisAcpService.HOST_DRAIN_ABORT_REASON) {
            // Triggered by host graceful drain: preserve promptQueue intact and never clear it.
            if (tracked.promptQueue.length > 0) {
              tracked.queuePaused = true
              tracked.queuePausedReason = 'host_restart'
            }
            if (params.signal !== tracked.activeLaunchAbort?.signal) {
              this.supervisor.cancelSession(params.sessionId)
            }
            return
          }
          if (params.signal === tracked.activeLaunchAbort?.signal) {
            // cancelSession() already cleared/paused the queue and cancels the supervisor turn.
            return
          }
          this.cancelSession(params.sessionId)
        } catch {
          // Best-effort cancellation when caller signal aborts.
        }
      }
      params.signal?.addEventListener('abort', onAbort, { once: true })
      let promptIneligible = false
      let quotaErrorBypassTriggered = false
      try {
        const initialRolePreamble = tracked.pendingInitialRolePrompt
        let transcriptRecoveryDigest: string | undefined
        if (tracked.pendingTranscriptRecoveryDigest) {
          const builtDigest = buildCompactTranscriptRecoveryDigest(
            tracked.events.slice(0, preTurnEventCount),
            6_144,
          )
          if (builtDigest.length > 0) {
            transcriptRecoveryDigest = builtDigest
          } else {
            tracked.pendingTranscriptRecoveryDigest = false
          }
        }
        const executionContextWireText = internalOpts?.executionContextWireText?.trim()
        const wirePrefixText = internalOpts?.wirePrefixText?.trim()
        let wireBlocks: readonly AcpPromptBlock[] = blocks

        if (internalOpts?.promptOrigin === 'system_execution') {
          const sysParts: string[] = []
          if (initialRolePreamble) sysParts.push(initialRolePreamble)
          if (transcriptRecoveryDigest) sysParts.push(transcriptRecoveryDigest)
          if (executionContextWireText) {
            sysParts.push(executionContextWireText)
          } else if (userText.trim()) {
            sysParts.push(userText.trim())
          }
          wireBlocks = [{ type: 'text', text: sysParts.join('\n\n') }]
        } else {
          const wirePrefixParts: string[] = []
          if (initialRolePreamble) wirePrefixParts.push(initialRolePreamble)
          if (transcriptRecoveryDigest) wirePrefixParts.push(transcriptRecoveryDigest)
          if (executionContextWireText) wirePrefixParts.push(executionContextWireText)
          if (wirePrefixText) wirePrefixParts.push(wirePrefixText)

          const shouldWrapUserEnvelope =
            internalOpts?.wrapUserMessageEnvelope === true && Boolean(executionContextWireText)
          let wrappedFirstText = false
          const preparedBlocks: readonly AcpPromptBlock[] = shouldWrapUserEnvelope
            ? blocks.map((blk) => {
                if (!wrappedFirstText && blk.type === 'text' && blk.text.trim().length > 0) {
                  wrappedFirstText = true
                  return { type: 'text', text: wrapMetisUserMessageEnvelope(blk.text) }
                }
                return blk
              })
            : blocks

          if (wirePrefixParts.length > 0) {
            const combinedPrefix = wirePrefixParts.join('\n\n')
            const firstBlock = preparedBlocks[0]
            if (firstBlock && firstBlock.type === 'text') {
              wireBlocks = [
                { type: 'text', text: `${combinedPrefix}\n\n${firstBlock.text}` },
                ...preparedBlocks.slice(1),
              ]
            } else {
              wireBlocks = [{ type: 'text', text: combinedPrefix }, ...preparedBlocks]
            }
          } else {
            wireBlocks = preparedBlocks
          }
        }
        const res = await this.supervisor.sendPrompt(
          params.sessionId,
          toWirePromptBlocks(wireBlocks),
          {
            idempotencyKey: params.idempotencyKey,
            ...(params.signal ? { signal: params.signal } : {}),
            onQueued: (info) => {
              const detail =
                info.reason === 'rate_limit_backoff'
                  ? `上游触发速率限制，正在短暂退避后自动继续（队列第 ${info.queuePosition} 位）`
                  : `当前引擎并发已达安全上限，排队等待执行（第 ${info.queuePosition} 位）`
              this.appendTrackedEvent(
                tracked,
                {
                  kind: 'system_notice',
                  sessionId: tracked.sessionId,
                  label: 'turn_admission_queued',
                  detail,
                  severity: 'info',
                  code: 'TURN_ADMISSION_QUEUED',
                },
                this.now(),
                false,
              )
              this.scheduleSessionFlush(tracked.sessionId)
            },
          },
        )
        if (initialRolePreamble) {
          tracked.pendingInitialRolePrompt = undefined
        }
        if (transcriptRecoveryDigest) {
          tracked.pendingTranscriptRecoveryDigest = false
        }
        promptStopReason = res.stopReason
        tracked.lastTelemetry = res.telemetry
        if (res.telemetry.usage) {
          tracked.usage = mergeUsageSnapshots(tracked.usage, res.telemetry.usage)
        }
        tracked.lastActivityMs = this.now()
        if (res.ineligible) {
          const cache = this.ensureCache(tracked.driverId)
          cache.status = 'ineligible'
          cache.reason = res.ineligible.reason
          cache.verificationUrl = res.ineligible.verificationUrl
          this.quotaRevision += 1
          promptIneligible = true
        }
        return {
          turnId: res.turnId,
          ...(res.stopReason ? { stopReason: res.stopReason } : {}),
          telemetry: res.telemetry,
          ...(res.ineligible ? { ineligible: res.ineligible } : {}),
        }
      } catch (err) {
        promptStopReason =
          err instanceof JsonRpcError && err.code === -32800 ? 'cancelled' : 'error'
        promptError = {
          code: err instanceof JsonRpcError ? err.code : -32603,
          message: err instanceof Error ? err.message : String(err),
        }
        if (isQuotaOrAuthError(err)) {
          quotaErrorBypassTriggered = true
          void this.refreshQuota(tracked.driverId, {
            mode: 'auto',
            bypassAutoCooldown: true,
          }).catch(() => {})
        }
        throw err
      } finally {
        params.signal?.removeEventListener('abort', onAbort)
        if (!this.disposed && !promptIneligible && !quotaErrorBypassTriggered) {
          // Adaptive rate-limited (3m healthy / 60s low-quota <=20% / 15s post-reset) passive quota refresh after every turn (incl. background roles).
          void this.refreshQuota(tracked.driverId, { mode: 'auto' }).catch(() => {})
        }
        tracked.activePrompts = Math.max(0, tracked.activePrompts - 1)
        const isAlive = this.supervisor.getSession(params.sessionId) !== undefined
        if (tracked.activePrompts === 0 && !isAlive) {
          this.cancelPendingInteractions(tracked, {
            emitEvents: true,
            note: 'session_disconnected',
          })
        }
        if (this.trackedSessions.has(params.sessionId) && this.usesAgyArtifactSidecar(tracked)) {
          await this.refreshSessionArtifacts(tracked.sessionId).catch(() => {})
        }
        if (
          this.trackedSessions.has(params.sessionId) &&
          tracked.activePrompts === 0 &&
          tracked.pendingPermissions.size === 0 &&
          tracked.pendingElicitations.size === 0 &&
          (tracked.state === 'running' ||
            ((tracked.state === 'requires_action' || tracked.state === 'waiting_elicitation') &&
              !isAlive))
        ) {
          const alreadyEmittedIdle = tracked.events.some(
            (e) =>
              e.seq >= turnStartSeq && e.event.kind === 'state_update' && e.event.state === 'idle',
          )
          tracked.state = 'idle'
          this.notifyCatalogSessionState(tracked)
          if (!alreadyEmittedIdle) {
            this.appendTrackedEvent(
              tracked,
              {
                kind: 'state_update',
                sessionId: tracked.sessionId,
                state: 'idle',
                ...(promptStopReason ? { stopReason: promptStopReason } : {}),
                ...(promptError ? { error: promptError } : {}),
              },
              this.now(),
            )
          }
        }
        if (this.trackedSessions.has(params.sessionId)) {
          if (this.usesAgyBrainSidecar(tracked)) {
            await this.syncAgySubagentsForParent(tracked, { force: true }).catch(() => {})
          }
          if (this.trackedSessions.has(params.sessionId)) {
            this.flushSessionNow(tracked)
            if (!tracked.promptDispatchInFlight) {
              this.drainPromptQueueIfIdle(tracked)
            }
          }
        }
      }
    } finally {
      tracked.eventsPinCount = Math.max(0, tracked.eventsPinCount - 1)
      if (tracked.eventsPinCount === 0 && !this.disposed) {
        this.evictHotSessionsIfNeeded('lru', this.maxHotSessions > 0 ? params.sessionId : undefined)
      }
    }
  }

  private resolvePermissionMode(tracked: TrackedSession, depth = 0): HostPermissionMode {
    if (tracked.origin === 'subagent' && tracked.parentSessionId && depth < 4) {
      const parent = this.trackedSessions.get(tracked.parentSessionId)
      if (parent) return this.resolvePermissionMode(parent, depth + 1)
    }
    if (tracked.permissionMode) return tracked.permissionMode
    const legacyMode = deriveConfigMetadata(tracked.configOptions).mode ?? tracked.mode
    return legacyHostPermissionModeFromAcpMode(legacyMode) ?? 'default'
  }

  private hasSessionPermissionGrant(
    tracked: TrackedSession,
    grantKey: string,
    depth = 0,
  ): boolean {
    if (tracked.permissionGrants?.has(grantKey)) return true
    if (tracked.origin !== 'subagent' || !tracked.parentSessionId || depth >= 4) return false
    const parent = this.trackedSessions.get(tracked.parentSessionId)
    return parent ? this.hasSessionPermissionGrant(parent, grantKey, depth + 1) : false
  }

  private recordSessionPermissionGrant(tracked: TrackedSession, grantKey: string): void {
    if (!tracked.permissionGrants) tracked.permissionGrants = new Set()
    tracked.permissionGrants.add(grantKey)
  }

  /**
   * Keep the engine in its most-asking permission baseline so Metis owns every
   * allow/ask/deny decision instead of delegating approval semantics to engine
   * mode presets.
   */
  private async ensureEnginePermissionBaseline(tracked: TrackedSession): Promise<void> {
    const modeOption = findPermissionModeConfigOption(tracked.configOptions)
    const baseline = pickBaselineAskModeValue(modeOption)
    if (!modeOption || !baseline) return
    const current = optStr(modeOption.currentValue)?.toLowerCase()
    if (current === baseline.toLowerCase()) return
    const managed = this.supervisor.getSession(tracked.sessionId)
    if (!managed) return
    tracked.applyingConfigCount += 1
    try {
      const updated = await managed.client.setConfigOption(
        managed.sessionId,
        modeOption.id,
        baseline,
      )
      tracked.configOptions =
        updated.length > 0
          ? updated
          : tracked.configOptions.map((option) =>
              option.id === modeOption.id ? { ...option, currentValue: baseline } : option,
            )
      this.syncDerivedConfigMeta(tracked)
      this.flushSessionMetadataOnly(tracked)
    } catch {
      // Best effort: Metis still owns any permission requests the engine emits.
    } finally {
      tracked.applyingConfigCount = Math.max(0, tracked.applyingConfigCount - 1)
    }
  }

  /**
   * Re-apply a session's persisted model after an ACP resume or session/new fallback
   * if the engine reset the model option back to its driver default (e.g. `gemini-4-neon`).
   * Must run BEFORE `restorePersistedThoughtLevel` so effort choices are validated against
   * the restored model's fresh `configOptions`.
   */
  private async restorePersistedModel(
    tracked: TrackedSession,
    persistedModel: string | undefined,
    driver: AcpEngineDriver,
  ): Promise<void> {
    const desired = optStr(persistedModel)
    if (!desired || desired.toLowerCase() === 'default') return
    const modelOption = findModelConfigOption(tracked.configOptions)
    if (!modelOption) return

    const current = optStr(modelOption.currentValue)
    if (current && current.toLowerCase() === desired.toLowerCase()) {
      tracked.model = current
      tracked.desiredModel = current
      return
    }

    let valueToApply = desired
    const choices = Array.isArray(modelOption.options) ? modelOption.options : []
    if (choices.length > 0) {
      const matched = choices.find(
        (entry) =>
          typeof entry.value === 'string' &&
          entry.value.trim().toLowerCase() === desired.toLowerCase(),
      )
      if (!matched || typeof matched.value !== 'string') {
        console.warn(
          `[metis-acp] cannot restore persisted model "${desired}" for session ${tracked.sessionId} (driver=${driver.id}): not in engine options; keeping "${current ?? tracked.model ?? 'default'}"`,
        )
        tracked.desiredModel = current ?? tracked.model
        this.appendSystemNotice(tracked.sessionId, {
          detail: `恢复会话时未能还原模型 ${desired}，当前已由引擎切换为 ${current ?? tracked.model ?? '默认模型'}`,
        })
        return
      }
      valueToApply = matched.value
    }

    const managed = this.supervisor.getSession(tracked.sessionId)
    if (!managed) return
    tracked.applyingConfigCount += 1
    try {
      const updated = await managed.client.setConfigOption(
        managed.sessionId,
        modelOption.id,
        valueToApply,
        modelOption.type,
      )
      tracked.configOptions =
        updated.length > 0
          ? updated
          : tracked.configOptions.map((option) =>
              option.id === modelOption.id ? { ...option, currentValue: valueToApply } : option,
            )
      this.syncDerivedConfigMeta(tracked)
      if (!tracked.model) {
        tracked.model = valueToApply
      }
      if (tracked.model.toLowerCase() === valueToApply.toLowerCase()) {
        tracked.desiredModel = tracked.model
      } else {
        console.warn(
          `[metis-acp] persisted model "${desired}" did not stick on resume for session ${tracked.sessionId} (driver=${driver.id}): engine kept "${tracked.model}"`,
        )
        tracked.desiredModel = tracked.model
        this.appendSystemNotice(tracked.sessionId, {
          detail: `恢复会话时未能还原模型 ${desired}，当前已由引擎切换为 ${tracked.model}`,
        })
      }
    } catch (err) {
      console.warn(
        `[metis-acp] failed to restore persisted model "${desired}" for session ${tracked.sessionId} (driver=${driver.id}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      tracked.desiredModel = tracked.model
      this.appendSystemNotice(tracked.sessionId, {
        detail: `恢复会话时未能还原模型 ${desired}，当前已由引擎切换为 ${tracked.model ?? '默认模型'}`,
      })
    } finally {
      tracked.applyingConfigCount = Math.max(0, tracked.applyingConfigCount - 1)
    }
  }

  /**
   * Bounded single-attempt reassertion when an active ACP engine pushes an unsolicited
   * `config_option_update` that drifts away from the session's `desiredModel`.
   */
  private async reassertDesiredModel(
    tracked: TrackedSession,
    desiredModel: string,
    driftedModel: string,
    targetThoughtLevel: string | undefined,
    driver: AcpEngineDriver,
  ): Promise<void> {
    try {
      if (this.disposed || !this.trackedSessions.has(tracked.sessionId)) return
      const managed = this.supervisor.getSession(tracked.sessionId)
      const modelOption = findModelConfigOption(tracked.configOptions)
      if (!managed || !modelOption) {
        if (tracked.desiredModel?.toLowerCase() === desiredModel.toLowerCase()) {
          tracked.desiredModel = tracked.model ?? driftedModel
        }
        this.appendSystemNotice(tracked.sessionId, {
          detail: `引擎将当前会话模型从 ${desiredModel} 切换为 ${tracked.model ?? driftedModel}，未能自动恢复`,
        })
        this.flushSessionMetadataOnly(tracked)
        this.eventBus.notify(tracked.sessionId)
        this.eventBus.notifyCatalog(tracked.sessionId)
        return
      }

      let valueToApply = desiredModel
      const choices = Array.isArray(modelOption.options) ? modelOption.options : []
      if (choices.length > 0) {
        const matched = choices.find(
          (entry) =>
            typeof entry.value === 'string' &&
            entry.value.trim().toLowerCase() === desiredModel.toLowerCase(),
        )
        if (!matched || typeof matched.value !== 'string') {
          if (tracked.desiredModel?.toLowerCase() === desiredModel.toLowerCase()) {
            tracked.desiredModel = tracked.model ?? driftedModel
          }
          this.appendSystemNotice(tracked.sessionId, {
            detail: `引擎将当前会话模型从 ${desiredModel} 切换为 ${tracked.model ?? driftedModel}，未能自动恢复`,
          })
          this.flushSessionMetadataOnly(tracked)
          this.eventBus.notify(tracked.sessionId)
          this.eventBus.notifyCatalog(tracked.sessionId)
          return
        }
        valueToApply = matched.value
      }

      tracked.applyingConfigCount += 1
      try {
        const updated = await managed.client.setConfigOption(
          managed.sessionId,
          modelOption.id,
          valueToApply,
          modelOption.type,
        )
        tracked.configOptions =
          updated.length > 0
            ? updated
            : tracked.configOptions.map((option) =>
                option.id === modelOption.id ? { ...option, currentValue: valueToApply } : option,
              )
        this.syncDerivedConfigMeta(tracked)
        if (!tracked.model) {
          tracked.model = valueToApply
        }
      } finally {
        tracked.applyingConfigCount = Math.max(0, tracked.applyingConfigCount - 1)
      }

      if (tracked.model && tracked.model.toLowerCase() === valueToApply.toLowerCase()) {
        if (tracked.desiredModel?.toLowerCase() === desiredModel.toLowerCase()) {
          tracked.desiredModel = tracked.model
        }
        if (targetThoughtLevel) {
          await this.restorePersistedThoughtLevel(tracked, targetThoughtLevel, driver)
        }
        this.flushSessionMetadataOnly(tracked)
        this.eventBus.notify(tracked.sessionId)
        this.eventBus.notifyCatalog(tracked.sessionId)
        return
      }

      const actualModel = optStr(tracked.model) ?? driftedModel
      console.warn(
        `[metis-acp] unsolicited model reassert did not stick for ${tracked.sessionId}: desired=${desiredModel}, actual=${actualModel}`,
      )
      if (tracked.desiredModel?.toLowerCase() === desiredModel.toLowerCase()) {
        tracked.desiredModel = actualModel
      }
      this.appendSystemNotice(tracked.sessionId, {
        detail: `引擎将当前会话模型从 ${desiredModel} 切换为 ${actualModel}，自动恢复未生效`,
      })
      this.flushSessionMetadataOnly(tracked)
      this.eventBus.notify(tracked.sessionId)
      this.eventBus.notifyCatalog(tracked.sessionId)
    } catch (err) {
      const actualModel = optStr(tracked.model) ?? driftedModel
      console.warn(
        `[metis-acp] failed to reassert desired model "${desiredModel}" for ${tracked.sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      if (tracked.desiredModel?.toLowerCase() === desiredModel.toLowerCase()) {
        tracked.desiredModel = actualModel
      }
      this.appendSystemNotice(tracked.sessionId, {
        detail: `引擎将当前会话模型从 ${desiredModel} 切换为 ${actualModel}，自动恢复失败`,
      })
      this.flushSessionMetadataOnly(tracked)
      this.eventBus.notify(tracked.sessionId)
      this.eventBus.notifyCatalog(tracked.sessionId)
    } finally {
      tracked.reassertingModel = false
    }
  }

  /**
   * Re-apply a session's persisted reasoning/thinking effort after an ACP
   * resume if the engine reset the effort option back to its driver default.
   */
  private async restorePersistedThoughtLevel(
    tracked: TrackedSession,
    persistedThoughtLevel: string | undefined,
    driver: AcpEngineDriver,
  ): Promise<void> {
    const desired = optStr(persistedThoughtLevel)
    if (!desired) return
    const effortOption = findEffortConfigOption(
      tracked.configOptions,
      driver.vendorPlugin?.effortConfigIds,
    )
    if (!effortOption) return

    let valueToApply: string | boolean
    if (effortOption.type === 'boolean') {
      const lower = desired.toLowerCase()
      if (lower === 'true' || lower === 'on') valueToApply = true
      else if (lower === 'false' || lower === 'off') valueToApply = false
      else return
      if (effortOption.currentValue === valueToApply) return
    } else {
      const current = optStr(effortOption.currentValue)
      if (current && current.toLowerCase() === desired.toLowerCase()) return
      const choices = Array.isArray(effortOption.options) ? effortOption.options : []
      if (choices.length > 0) {
        const matched = choices.find(
          (entry) =>
            typeof entry.value === 'string' &&
            entry.value.trim().toLowerCase() === desired.toLowerCase(),
        )
        if (!matched || typeof matched.value !== 'string') return
        valueToApply = matched.value
      } else {
        valueToApply = desired
      }
    }

    const managed = this.supervisor.getSession(tracked.sessionId)
    if (!managed) return
    tracked.applyingConfigCount += 1
    try {
      const updated = await managed.client.setConfigOption(
        managed.sessionId,
        effortOption.id,
        valueToApply,
        effortOption.type,
      )
      tracked.configOptions =
        updated.length > 0
          ? updated
          : tracked.configOptions.map((option) =>
              option.id === effortOption.id
                ? { ...option, currentValue: valueToApply }
                : option,
            )
      this.syncDerivedConfigMeta(tracked)
      if (!tracked.thoughtLevel) {
        tracked.thoughtLevel =
          typeof valueToApply === 'boolean' ? String(valueToApply) : valueToApply
      }
    } catch {
      // Best effort: keep resumed session functional if the driver rejects restoring effort.
    } finally {
      tracked.applyingConfigCount = Math.max(0, tracked.applyingConfigCount - 1)
    }
  }

  async setPermissionMode(
    sessionId: string,
    mode: HostPermissionMode,
  ): Promise<AcpSessionSummary> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再修改权限模式',
      )
    }
    if (tracked.origin === 'subagent') {
      throw new AcpServiceError(
        400,
        'SUBAGENT_READ_ONLY',
        '子代理会话不支持修改权限模式',
      )
    }
    tracked.permissionMode = mode
    tracked.lastActivityMs = this.now()
    this.internalCapabilityBridge?.clearApprovalTickets(sessionId)
    await this.ensureEnginePermissionBaseline(tracked)
    this.flushSessionMetadataOnly(tracked)
    this.eventBus.notify(sessionId)
    this.eventBus.notifyCatalog(sessionId)
    return this.toSessionSummary(tracked)
  }

  async setConfigOption(params: {
    readonly sessionId: string
    readonly configId: string
    readonly value: string | boolean
  }): Promise<readonly AcpConfigOption[]> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    if (tracked.archived) {
      throw new AcpServiceError(
        409,
        'SESSION_ARCHIVED',
        '该会话已归档，请先恢复后再修改配置',
      )
    }
    const driver = this.getDriver(tracked.driverId)
    const targetConfigId = resolveHostConfigOptionId(
      tracked.configOptions,
      params.configId,
      driver?.vendorPlugin?.effortConfigIds,
    )
    const existingOpt = tracked.configOptions.find((o) => o.id === targetConfigId)
    const resolvedType =
      existingOpt?.type ?? (typeof params.value === 'boolean' ? 'boolean' : 'select')
    const isModelChange = isModelConfigOption(targetConfigId, existingOpt)
    const requestedModel =
      isModelChange && typeof params.value === 'string' ? optStr(params.value) : undefined
    const managed = this.supervisor.getSession(params.sessionId)
    if (managed) {
      tracked.applyingConfigCount += 1
      try {
        const updated = await managed.client.setConfigOption(
          managed.sessionId,
          targetConfigId,
          params.value,
          resolvedType,
        )
        if (updated.length > 0) {
          tracked.configOptions = updated
        } else if (existingOpt) {
          tracked.configOptions = tracked.configOptions.map((o) =>
            o.id === targetConfigId ? { ...o, currentValue: params.value } : o,
          )
        }
      } finally {
        tracked.applyingConfigCount = Math.max(0, tracked.applyingConfigCount - 1)
      }
    } else {
      const hasExisting = existingOpt !== undefined
      tracked.configOptions = hasExisting
        ? tracked.configOptions.map((o) =>
            o.id === targetConfigId ? { ...o, currentValue: params.value } : o,
          )
        : [
            ...tracked.configOptions,
            {
              id: targetConfigId,
              name: targetConfigId,
              ...(isModelChange ? { category: 'model' } : {}),
              type: resolvedType,
              currentValue: params.value,
              options:
                typeof params.value === 'string'
                  ? [{ value: params.value, name: params.value }]
                  : [],
            },
          ]
    }
    this.syncDerivedConfigMeta(tracked)
    if (isModelChange && requestedModel && requestedModel.toLowerCase() !== 'default') {
      if (!managed || !tracked.model) {
        tracked.model = requestedModel
      }
      tracked.desiredModel =
        tracked.model && tracked.model.toLowerCase() === requestedModel.toLowerCase()
          ? tracked.model
          : requestedModel
      tracked.lastModelReassertAtMs = undefined
    }
    tracked.lastActivityMs = this.now()
    this.flushSessionMetadataOnly(tracked)
    this.eventBus.notify(params.sessionId)
    this.eventBus.notifyCatalog(params.sessionId)
    return tracked.configOptions
  }

  cancelSession(sessionId: string, opts?: { readonly preserveQueue?: boolean }): void {
    const tracked = this.trackedSessions.get(sessionId)
    let clearedQueue = false
    if (tracked) {
      if (opts?.preserveQueue) {
        if (tracked.promptQueue.length > 0) {
          tracked.queuePaused = true
          tracked.queuePausedReason = 'host_restart'
        }
        try {
          this.flushSessionNow(tracked)
        } catch {
          // Best-effort flush before stopping active turn during drain.
        }
      } else {
        clearedQueue = this.clearPromptQueue(tracked)
        if (clearedQueue) {
          this.scheduleSessionFlush(sessionId)
          this.eventBus.notify(sessionId)
          this.notifyCatalogSessionState(tracked)
        }
      }
    }
    const hadInFlightLaunch = Boolean(tracked?.promptDispatchInFlight)
    const launchAbort = tracked?.activeLaunchAbort
    if (launchAbort && !launchAbort.signal.aborted) {
      launchAbort.abort(opts?.preserveQueue ? MetisAcpService.HOST_DRAIN_ABORT_REASON : 'user_cancel')
    }
    if (tracked?.origin === 'subagent') {
      if (!tracked.subagentCanCancel) {
        throw new AcpServiceError(
          400,
          'SUBAGENT_NOT_CANCELLABLE',
          'ACP subagent session does not support cancellation',
        )
      }
    }
    const cancelled = this.supervisor.cancelSession(sessionId)
    if (!cancelled) {
      if (clearedQueue || hadInFlightLaunch || (opts?.preserveQueue && Boolean(tracked))) return
      throw new JsonRpcError(-32002, `Unknown ACP session: ${sessionId}`)
    }
  }

  respondPermission(params: {
    readonly sessionId: string
    readonly requestId: string
    readonly optionId?: string
    readonly cancel?: boolean
    readonly rememberSession?: boolean
  }): void {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    const pending = tracked.pendingPermissions.get(params.requestId)
    if (!pending) {
      throw new JsonRpcError(-32602, `Unknown permission request: ${params.requestId}`)
    }
    tracked.pendingPermissions.delete(params.requestId)
    const ts = this.now()
    this.restoreTrackedSessionStateAfterAction(tracked, ts)
    tracked.lastActivityMs = ts
    const selectedOption =
      !params.cancel && params.optionId
        ? pending.view.options.find((option) => option.optionId === params.optionId)
        : undefined
    const approved =
      !params.cancel && Boolean(params.optionId) && permissionOptionLooksAllowed(selectedOption)

    if (
      params.rememberSession &&
      approved &&
      pending.strict !== true
    ) {
      if (pending.roleManaged) {
        // Only record specifically scoped grants for role-managed sessions;
        // never fall back to an unscoped blanket capability grant.
        if (this.sessionPolicyRegistry && pending.capability && pending.grantMatch) {
          this.sessionPolicyRegistry.addGrant(tracked.sessionId, {
            capability: pending.capability,
            scopeKey: pending.scopeKey ?? pending.grantKey ?? pending.capability,
            label: pending.grantLabel ?? pending.view.title ?? pending.capability,
            match: pending.grantMatch,
          })
        }
      } else if (pending.grantKey) {
        this.recordSessionPermissionGrant(tracked, pending.grantKey)
        this.internalCapabilityBridge?.clearApprovalTickets(tracked.sessionId)
      }
      this.flushSessionNow(tracked)
    }

    // Mint an approval ticket ONLY on explicit interactive approval, AFTER any
    // grant mutation above (so stale tickets are cleared while this approved call runs).
    if (approved && pending.capabilityTicket) {
      const approvedLevel: ApprovalTicketLevel =
        pending.policyDecision === 'ask_strict' ? 'ask_strict' : 'ask'
      this.recordCapabilityApprovalTicketIfApplicable(
        tracked.sessionId,
        pending.capabilityTicket,
        approvedLevel,
      )
    }
    const response: AcpPermissionResponse =
      params.cancel || !params.optionId
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: params.optionId } }
    pending.resolve(response)
    this.eventBus.notify(params.sessionId)
  }

  respondElicitation(params: {
    readonly sessionId: string
    readonly requestId: string
    readonly action: MetisElicitationAction
    readonly content?: Readonly<Record<string, unknown>>
  }): {
    readonly ok: true
    readonly sessionId: string
    readonly requestId: string
    readonly action: MetisElicitationAction
  } {
    const tracked = this.trackedSessions.get(params.sessionId)
    if (!tracked) {
      throw new JsonRpcError(-32002, `Unknown ACP session: ${params.sessionId}`)
    }
    let matchedKey: string | undefined
    let pending = tracked.pendingElicitations.get(params.requestId)
    if (pending) {
      matchedKey = params.requestId
    } else {
      for (const [key, entry] of tracked.pendingElicitations.entries()) {
        if (entry.elicitationId === params.requestId) {
          matchedKey = key
          pending = entry
          break
        }
      }
    }
    if (!pending || !matchedKey) {
      throw new JsonRpcError(-32602, `Unknown elicitation request: ${params.requestId}`)
    }
    tracked.pendingElicitations.delete(matchedKey)
    const ts = this.now()
    this.restoreTrackedSessionStateAfterAction(tracked, ts)
    tracked.lastActivityMs = ts

    const safeContent =
      params.action === 'accept'
        ? redactSensitiveElicitationContent(params.content, pending.view.schema)
        : undefined
    const status =
      params.action === 'accept'
        ? 'resolved'
        : params.action === 'decline'
          ? 'declined'
          : 'cancelled'

    this.appendTrackedEvent(
      tracked,
      {
        kind: 'question_resolved',
        sessionId: tracked.sessionId,
        requestId: pending.view.requestId,
        ...(pending.elicitationId ? { elicitationId: pending.elicitationId } : {}),
        action: params.action,
        status,
        ...(safeContent !== undefined ? { content: safeContent } : {}),
      },
      ts,
    )
    this.flushSessionNow(tracked)

    if (!pending.resolved) {
      pending.resolved = true
      pending.resolve({
        action: params.action,
        ...(params.action === 'accept' && params.content !== undefined
          ? { content: params.content }
          : {}),
      })
    }

    return {
      ok: true,
      sessionId: tracked.sessionId,
      requestId: pending.view.requestId,
      action: params.action,
    }
  }

  /**
   * Atomically migrate tracked ACP child sessions and `subagentChildren` catalog
   * entries from `fromParentSessionId` to `toParentSessionId`, persisting all
   * affected records so archiving the old parent never throws `SESSION_BUSY` or
   * cascade-archives reparented children.
   */
  async reparentChildren(fromParentSessionId: string, toParentSessionId: string): Promise<number> {
    const fromParentId = optStr(fromParentSessionId)
    const toParentId = optStr(toParentSessionId)
    if (!fromParentId || !toParentId || fromParentId === toParentId) return 0

    await this.ensurePersistedSessionsLoaded()

    const fromParent = this.trackedSessions.get(fromParentId)
    const toParent = this.trackedSessions.get(toParentId)
    const movedChildIds = new Set<string>()
    const movedCatalogEntries = new Map<string, AcpSubagentChildSummary>()

    if (fromParent?.subagentChildren && fromParent.subagentChildren.length > 0) {
      for (const entry of fromParent.subagentChildren) {
        if (entry.id === toParentId || entry.id === fromParentId) continue
        movedCatalogEntries.set(entry.id, entry)
        movedChildIds.add(entry.id)
      }
      fromParent.subagentChildren = undefined
    }

    const modifiedChildren: TrackedSession[] = []
    for (const candidate of this.trackedSessions.values()) {
      if (candidate.parentSessionId !== fromParentId) continue
      if (candidate.sessionId === toParentId || candidate.sessionId === fromParentId) continue
      candidate.parentSessionId = toParentId
      movedChildIds.add(candidate.sessionId)
      modifiedChildren.push(candidate)
      if (toParent) {
        this.upsertParentSubagentChild(toParent, candidate)
      }
    }

    if (toParent && movedCatalogEntries.size > 0) {
      const existingList = toParent.subagentChildren ?? []
      const seen = new Set(existingList.map((c) => c.id))
      const appended: AcpSubagentChildSummary[] = []
      for (const entry of movedCatalogEntries.values()) {
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        appended.push(entry)
      }
      if (appended.length > 0) {
        toParent.subagentChildren = [...existingList, ...appended]
      }
    }

    for (const child of modifiedChildren) {
      this.flushSessionMetadataOnly(child)
      this.eventBus.notify(child.sessionId)
    }
    if (fromParent && movedCatalogEntries.size > 0) {
      this.flushSessionMetadataOnly(fromParent)
      this.eventBus.notify(fromParentId)
    }
    if (toParent && movedChildIds.size > 0) {
      this.flushSessionMetadataOnly(toParent)
      this.eventBus.notify(toParentId)
      this.eventBus.notifyCatalog(toParentId)
    }

    return movedChildIds.size
  }

  async archiveSession(
    sessionId: string,
    opts?: { readonly force?: boolean },
  ): Promise<{
    readonly ok: true
    readonly session: AcpSessionSummary
    readonly affectedSessionIds: readonly string[]
  }> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${sessionId}`)
    }
    const descendantIds = this.collectDescendantSessionIds(sessionId)
    const allIds = [sessionId, ...descendantIds]
    const anyBusy = allIds.some((id) => {
      const entry = this.trackedSessions.get(id)
      return entry ? this.isTrackedSessionBusy(entry) : false
    })
    if (anyBusy && !opts?.force) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话或其子代理正在运行，请先停止或勾选强制归档',
      )
    }
    const archivedAtMs = this.now()
    for (const id of allIds) {
      const entry = this.trackedSessions.get(id)
      if (!entry) continue
      entry.archived = true
      entry.archivedAtMs = archivedAtMs
      entry.promptDispatchInFlight = false
      entry.activeLaunchAbort?.abort()
      this.clearPromptQueue(entry)
      this.cancelPendingInteractions(entry, { emitEvents: true, note: 'session_archived' })
      try {
        await this.supervisor.closeSession(id)
      } catch {
        // Best-effort: release OS cwd handles even if subprocess already exited.
      }
      await this.cleanupSessionCapabilities(id)
      if (entry.driverId === 'agy' && entry.driverSessionId) {
        this.agyRoleCompiler?.cleanupSessionPolicy(entry.driverSessionId)
      }
      this.sessionPolicyRegistry?.clearGrants(id)
      entry.state = entry.origin === 'subagent' && entry.state === 'error' ? 'error' : 'idle'
      entry.activePrompts = 0
      if (entry.origin === 'subagent' && entry.subagentTiming?.active) {
        entry.subagentTiming = updateSubagentTiming(entry.subagentTiming, entry.state, archivedAtMs)
      }
      this.flushSessionMetadataOnly(entry)
      this.eventBus.notify(id)
      this.notifyCatalogSessionMutated(entry)
    }
    return { ok: true, session: this.toSessionSummary(tracked), affectedSessionIds: allIds }
  }

  async restoreSession(
    sessionId: string,
  ): Promise<{
    readonly ok: true
    readonly session: AcpSessionSummary
    readonly affectedSessionIds: readonly string[]
  }> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${sessionId}`)
    }
    if (!(await isExistingDir(tracked.cwd))) {
      throw new AcpServiceError(
        409,
        'CWD_MISSING',
        '该会话所在目录或 Worktree 已不存在，无法恢复，仅支持只读回看',
      )
    }
    const descendantIds = this.collectDescendantSessionIds(sessionId)
    const allIds = [sessionId, ...descendantIds]
    tracked.archived = false
    tracked.archivedAtMs = undefined
    tracked.state = tracked.origin === 'subagent' && tracked.state === 'error' ? 'error' : 'idle'
    this.flushSessionMetadataOnly(tracked)
    this.eventBus.notify(sessionId)
    this.notifyCatalogSessionMutated(tracked)

    for (const descId of descendantIds) {
      const desc = this.trackedSessions.get(descId)
      if (!desc) continue
      desc.archived = false
      desc.archivedAtMs = undefined
      desc.state = desc.state === 'error' ? 'error' : 'idle'
      this.flushSessionMetadataOnly(desc)
      this.eventBus.notify(descId)
      this.notifyCatalogSessionMutated(desc)
    }
    return { ok: true, session: this.toSessionSummary(tracked), affectedSessionIds: allIds }
  }

  async deleteSession(
    sessionId: string,
    opts?: { readonly force?: boolean },
  ): Promise<{ readonly ok: true; readonly affectedSessionIds?: readonly string[] }> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      await this.cleanupSessionCapabilities(sessionId)
      this.sessionPolicyRegistry?.unbindSession(sessionId)
      try {
        await this.supervisor.closeSession(sessionId)
      } catch {
        // Idempotent delete.
      }
      await this.removePersistedSessionFile(sessionId)
      return { ok: true, affectedSessionIds: [sessionId] }
    }
    const descendantIds = this.collectDescendantSessionIds(sessionId)
    const idsToDelete = [sessionId, ...descendantIds]
    const anyBusy = idsToDelete.some((id) => {
      const entry = this.trackedSessions.get(id)
      return entry ? this.isTrackedSessionBusy(entry) : false
    })
    if (anyBusy && !opts?.force) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话或其子代理正在运行，请先停止或勾选强制删除',
      )
    }
    const parentIdToUpdate =
      tracked.origin === 'subagent' ? tracked.parentSessionId : undefined
    for (const id of idsToDelete) {
      const item = this.trackedSessions.get(id)
      const persistedFileName = item?.persistedFileName
      if (item) {
        this.cancelPendingInteractions(item, { emitEvents: false })
        if (item.driverId === 'agy' && item.driverSessionId) {
          this.agyRoleCompiler?.cleanupSessionPolicy(item.driverSessionId)
        }
        item.compactionSummaryBuffers.clear()
        item.terminalToToolCallId.clear()
        item.latestTerminalOutputs.clear()
        item.state = 'idle'
        item.activePrompts = 0
        item.promptDispatchInFlight = false
        item.activeLaunchAbort?.abort()
        this.clearPromptQueue(item)
      }
      this.sessionPolicyRegistry?.clearGrants(id)
      this.sessionPolicyRegistry?.unbindSession(id)
      await this.cleanupSessionCapabilities(id)
      this.clearPendingFlush(id)
      this.hotSessionLru.delete(id)
      this.agyParentNeedsCorrelation.delete(id)
      this.backgroundSlimmingSkipIds.delete(id)
      this.backgroundSlimmingRetryCounts.delete(id)
      this.agyParentLastSyncAt.delete(id)
      this.agyParentSyncInFlight.delete(id)
      this.agyChildHydration.delete(id)
      this.agyChildHydrateInFlight.delete(id)
      this.trackedSessions.delete(id)
      this.clearSubagentCatalogKeysForSession(id)
      this.eventBus.notify(id)
      this.eventBus.forgetSessionCatalogState(id)
      try {
        await this.supervisor.closeSession(id)
      } catch {
        // Idempotent delete: ignore already-dead subprocesses.
      }
      await this.removePersistedSessionFile(id, persistedFileName)
    }

    if (parentIdToUpdate) {
      const parent = this.trackedSessions.get(parentIdToUpdate)
      if (parent?.subagentChildren) {
        const nextChildren = parent.subagentChildren.filter((c) => c.id !== sessionId)
        parent.subagentChildren = nextChildren.length > 0 ? nextChildren : undefined
        this.flushSessionMetadataOnly(parent)
        this.eventBus.notify(parentIdToUpdate)
      }
    }
    return { ok: true, affectedSessionIds: idsToDelete }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.deleteSession(sessionId, { force: true })
  }

  async forkSession(
    sessionId: string,
    opts?: {
      readonly cursorId?: string
      readonly title?: string
      readonly cwd?: string
      readonly additionalDirectories?: readonly string[]
      readonly mcpServers?: readonly AcpMcpServerSpec[]
    },
  ): Promise<HostSessionForkResponse> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${sessionId}`)
    }
    if (tracked.origin === 'subagent') {
      throw new AcpServiceError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持分叉')
    }
    if (this.isTrackedSessionBusy(tracked)) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话正在运行或等待交互，请先停止后再分叉',
      )
    }

    const driver = this.getDriver(tracked.driverId)
    if (!driver) {
      throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${tracked.driverId}`)
    }

    return await this.withPinnedSessionEvents(sessionId, async () => {
      await this.ensureSessionLive(tracked)

    const newSessionId = `acp-${driver.id}-${randomUUID()}`
    const requestedCursorId = optStr(opts?.cursorId)
    const resolvedCwd = opts?.cwd?.trim() ? expandHostCwd(opts.cwd) : tracked.cwd
    const additionalDirectories = normalizeAdditionalDirectories(
      opts?.additionalDirectories ?? tracked.additionalDirectories,
      resolvedCwd,
    )
    const forkCapabilities =
      tracked.capabilities ?? this.engineCache.get(driver.id)?.capabilities
    let forkedMcpServers: readonly AcpMcpServerSpec[] | undefined
    let persistedForkMcpServerNames: readonly string[] | undefined
    let forkedInlineMcpServers: readonly AcpMcpServerSpec[] | undefined

    if (opts?.mcpServers !== undefined) {
      const filtered = filterMcpSpecsByCapabilities(
        cloneAcpMcpServerSpecs(opts.mcpServers),
        forkCapabilities,
      )
      forkedMcpServers = filtered
      if (filtered.length > 0) {
        forkedInlineMcpServers = cloneAcpMcpServerSpecs(filtered)
      }
    } else if (tracked.inlineMcpServers && tracked.inlineMcpServers.length > 0) {
      const filtered = filterMcpSpecsByCapabilities(
        cloneAcpMcpServerSpecs(tracked.inlineMcpServers),
        forkCapabilities,
      )
      if (filtered.length > 0) {
        forkedMcpServers = filtered
        forkedInlineMcpServers = cloneAcpMcpServerSpecs(filtered)
      }
    } else if (tracked.mcpServerNames && tracked.mcpServerNames.length > 0) {
      const resolvedSpecs = await this.mcpCatalogProvider.resolveServerSpecs(
        tracked.mcpServerNames,
      )
      const filtered = filterMcpSpecsByCapabilities(resolvedSpecs, forkCapabilities)
      if (filtered.length > 0) {
        forkedMcpServers = filtered
        persistedForkMcpServerNames = normalizeMcpServerNames(filtered.map((s) => s.name))
      }
    }

    const rawEffectiveRoleId =
      tracked.roleId ?? this.sessionPolicyRegistry?.getSessionBinding(sessionId)?.roleId
    const effectiveRoleId = rawEffectiveRoleId
      ? resolveCanonicalRoleId(rawEffectiveRoleId)
      : undefined
    const resolvedRole = effectiveRoleId ? this.roleRegistry?.getRole(effectiveRoleId) : undefined
    const forkWorkId =
      tracked.workId ?? this.sessionPolicyRegistry?.getSessionBinding(sessionId)?.workId
    const forkDelegationContext = resolvedRole
      ? this.resolveDelegationContextForSession({
          role: resolvedRole,
          ...(tracked.origin ? { origin: tracked.origin } : {}),
          ...(tracked.parentSessionId ? { parentSessionId: tracked.parentSessionId } : {}),
          ...(tracked.subagentMode ? { subagentMode: tracked.subagentMode } : {}),
          ...(tracked.delegationDepth !== undefined
            ? { delegationDepth: tracked.delegationDepth }
            : {}),
          ...(tracked.effectiveMaxDepth !== undefined
            ? { effectiveMaxDepth: tracked.effectiveMaxDepth }
            : {}),
          ...(tracked.parentRoleId ? { parentRoleId: tracked.parentRoleId } : {}),
          ...(tracked.parentRoleName ? { parentRoleName: tracked.parentRoleName } : {}),
          ...(forkWorkId ? { workId: forkWorkId } : {}),
        })
      : undefined
    const forkRemainingDepth =
      forkDelegationContext && forkDelegationContext.effectiveMaxDepth !== undefined
        ? Math.max(
            0,
            forkDelegationContext.effectiveMaxDepth - (forkDelegationContext.currentDepth ?? 0),
          )
        : undefined
    const forkCompileModelId =
      optStr(tracked.model) ?? optStr(resolvedRole?.runtime?.preferredModel ?? undefined)
    const runtimeEnv = await this.getRuntimeEnv()
    const preparedForkMcp = await this.prepareLaunchMcpSpecs({
      sessionId: newSessionId,
      driverId: driver.id,
      cwd: resolvedCwd,
      runtimeEnv,
      userSpecs: forkedMcpServers,
      capabilities: forkCapabilities,
      resolvedRole,
      ...(tracked.origin ? { origin: tracked.origin } : {}),
      ...(forkRemainingDepth !== undefined ? { remainingDelegationDepth: forkRemainingDepth } : {}),
    })
    const launchForkMcpServers =
      preparedForkMcp.specs !== undefined
        ? preparedForkMcp.specs
        : forkedMcpServers !== undefined
          ? forkedMcpServers
          : undefined

    if (
      driver.maxMcpSchemaBytes !== undefined &&
      launchForkMcpServers &&
      launchForkMcpServers.length > 0
    ) {
      const budgetCheck = validateMcpBudget(launchForkMcpServers, driver.maxMcpSchemaBytes)
      if (!budgetCheck.ok) {
        if (preparedForkMcp.issuedCapabilityToken) {
          await this.cleanupSessionCapabilities(newSessionId)
        }
        throw new JsonRpcError(
          -32602,
          `MCP schema budget exceeded for ${driver.id}: ${budgetCheck.totalBytes}B > ${budgetCheck.maxBytes}B`,
          budgetCheck,
        )
      }
    }

    let compiledAgyRole: CompiledAgyRole | undefined
    let forkAdditionalDirs: readonly string[] = additionalDirectories
    let forkMeta: Readonly<Record<string, unknown>> | undefined
    if (driver.id === 'agy' && resolvedRole && this.agyRoleCompiler) {
      const availableRoles = this.roleRegistry?.listRoles()
      compiledAgyRole = this.agyRoleCompiler.compileRole(resolvedRole, {
        ...(this.roleRegistry ? { globalBaseline: this.roleRegistry.getGlobalBaseline() } : {}),
        ...(availableRoles ? { availableRoles } : {}),
        ...(forkDelegationContext ? { delegationContext: forkDelegationContext } : {}),
        ...(forkCompileModelId ? { modelId: forkCompileModelId } : {}),
        ...(launchForkMcpServers && launchForkMcpServers.length > 0
          ? { attachedMcpServers: launchForkMcpServers.map((s) => s.name) }
          : {}),
        ...(tracked.systemPromptAppend
          ? { extraSystemPromptAppend: tracked.systemPromptAppend }
          : {}),
        ...(tracked.origin ? { origin: tracked.origin } : {}),
        platform: this.platform,
      })
      forkAdditionalDirs = [
        compiledAgyRole.overlayDir,
        ...additionalDirectories.filter((d) => d !== compiledAgyRole!.overlayDir),
      ]
      forkMeta = compiledAgyRole.meta
    } else if (driver.id === 'agy' && tracked.systemPromptAppend) {
      forkMeta = {
        antigravity: {
          systemPrompt: { append: tracked.systemPromptAppend },
        },
      }
    }

    let result: Awaited<ReturnType<AcpSupervisor['forkSession']>>
    try {
      result = await this.supervisor.forkSession(sessionId, {
        ...(requestedCursorId ? { cursorId: requestedCursorId } : {}),
        cwd: resolvedCwd,
        ...(forkAdditionalDirs.length > 0 ? { additionalDirectories: forkAdditionalDirs } : {}),
        ...(launchForkMcpServers !== undefined ? { mcpServers: launchForkMcpServers } : {}),
        ...(forkMeta ? { meta: forkMeta } : {}),
        ...(driver.supportsSharedProcess === true ? { newSessionKey: newSessionId } : {}),
      })
    } catch (err) {
      if (preparedForkMcp.issuedCapabilityToken) {
        await this.cleanupSessionCapabilities(newSessionId)
      }
      throw err
    }

    if (!result.supported) {
      if (preparedForkMcp.issuedCapabilityToken) {
        await this.cleanupSessionCapabilities(newSessionId)
      }
      return {
        ok: false,
        supported: false,
        message: '当前引擎不支持会话分叉',
      }
    }
    if (!result.sessionId) {
      if (preparedForkMcp.issuedCapabilityToken) {
        await this.cleanupSessionCapabilities(newSessionId)
      }
      return {
        ok: false,
        supported: true,
        message: '会话分叉未返回新会话标识',
      }
    }

    const sourceEvents = coalesceSessionEvents(tracked.events, this.maxToolOutputBytes)
    let prefixEvents: AcpSessionEventEnvelope[]
    let forkedAtSeq: number | undefined

    if (requestedCursorId) {
      const cursorIdx = findRewindBoundaryIndex(sourceEvents, requestedCursorId, undefined)
      if (cursorIdx >= 0) {
        prefixEvents = sourceEvents.slice(0, cursorIdx + 1)
        forkedAtSeq = sourceEvents[cursorIdx]!.seq
      } else {
        prefixEvents = [...sourceEvents]
        forkedAtSeq =
          sourceEvents[sourceEvents.length - 1]?.seq ??
          (tracked.nextSeq > 1 ? tracked.nextSeq - 1 : 0)
      }
    } else {
      prefixEvents = [...sourceEvents]
      forkedAtSeq =
        sourceEvents[sourceEvents.length - 1]?.seq ??
        (tracked.nextSeq > 1 ? tracked.nextSeq - 1 : 0)
    }

    const forkedAtCursorId =
      requestedCursorId ?? tracked.latestCursorId ?? findLastCursorId(prefixEvents)
    const nowMs = this.now()
    const clonedEvents: AcpSessionEventEnvelope[] = prefixEvents.map((env, index) => {
      const clonedEvent = structuredClone(env.event)
      const rewrittenEvent: AcpSessionEvent =
        'sessionId' in clonedEvent && clonedEvent.sessionId !== undefined
          ? ({ ...clonedEvent, sessionId: newSessionId } as AcpSessionEvent)
          : clonedEvent
      return {
        seq: index + 1,
        timestamp: Number.isFinite(env.timestamp) ? env.timestamp : nowMs,
        event: rewrittenEvent,
      }
    })

    const effectiveConfigOptions =
      result.configOptions && result.configOptions.length > 0
        ? result.configOptions
        : tracked.configOptions
    const effectiveCommands =
      result.availableCommands && result.availableCommands.length > 0
        ? result.availableCommands
        : tracked.availableCommands
    const meta = deriveConfigMetadata(effectiveConfigOptions)
    const liveSession =
      this.supervisor.getSession(newSessionId) ?? this.supervisor.getSession(sessionId)
    const effectiveCapabilities = liveSession?.capabilities ?? tracked.capabilities
    const resolvedTitle = optStr(opts?.title) ?? tracked.title
    const resolvedModel = meta.model ?? tracked.model
    const resolvedMode = meta.mode ?? tracked.mode
    const resolvedThoughtLevel = meta.thoughtLevel ?? tracked.thoughtLevel
    const resolvedProtocolVersion =
      effectiveCapabilities?.protocolVersion ?? tracked.protocolVersion

    const forkedTracked: TrackedSession = {
      sessionId: newSessionId,
      driverId: tracked.driverId,
      driverName: tracked.driverName,
      cwd: resolvedCwd,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      state: 'idle',
      createdAtMs: nowMs,
      lastActivityMs: nowMs,
      archived: false,
      driverSessionId: result.sessionId,
      permissionMode: this.resolvePermissionMode(tracked),
      ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
      ...(tracked.onAsk ? { onAsk: tracked.onAsk } : {}),
      ...(tracked.systemPromptAppend ? { systemPromptAppend: tracked.systemPromptAppend } : {}),
      ...(forkWorkId ? { workId: forkWorkId } : {}),
      ...(resolvedModel ? { model: resolvedModel, desiredModel: resolvedModel } : {}),
      ...(resolvedMode ? { mode: resolvedMode } : {}),
      ...(resolvedThoughtLevel ? { thoughtLevel: resolvedThoughtLevel } : {}),
      ...(resolvedProtocolVersion ? { protocolVersion: resolvedProtocolVersion } : {}),
      ...(effectiveCapabilities ? { capabilities: effectiveCapabilities } : {}),
      ...(tracked.isWorktree !== undefined ? { isWorktree: tracked.isWorktree } : {}),
      ...(tracked.mainRepoRoot ? { mainRepoRoot: tracked.mainRepoRoot } : {}),
      ...(tracked.branch ? { branch: tracked.branch } : {}),
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(persistedForkMcpServerNames && persistedForkMcpServerNames.length > 0
        ? { mcpServerNames: [...persistedForkMcpServerNames] }
        : {}),
      ...(forkedInlineMcpServers && forkedInlineMcpServers.length > 0
        ? { inlineMcpServers: forkedInlineMcpServers }
        : {}),
      ...(preparedForkMcp.attachedBuiltinMcpServers.length > 0
        ? { attachedBuiltinMcpServers: preparedForkMcp.attachedBuiltinMcpServers }
        : {}),
      configOptions: effectiveConfigOptions,
      availableCommands: effectiveCommands,
      plan: null,
      ...(tracked.tier ? { tier: tracked.tier } : {}),
      forkedFromSessionId: sessionId,
      ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
      ...(forkedAtCursorId ? { forkedAtCursorId } : {}),
      ...(forkedAtCursorId ? { latestCursorId: forkedAtCursorId } : {}),
      persistedFileName: `${toSafeSessionKey(newSessionId)}.json`,
      eventsLoaded: true,
      hasPriorUserMessage: clonedEvents.some(isPriorUserMessageEvent),
      persistedEventCount: 0,
      persistedCompactedUpToSeq: 0,
      estimatedEventsBytes: estimateEventsArrayBytes(clonedEvents),
      lastEventsAccessMs: nowMs,
      eventsPinCount: 0,
      eventsDirty: true,
      eventsDirtyWhileCold: false,
      mutationEpoch: 0,
      events: clonedEvents,
      nextSeq: clonedEvents.length + 1,
      compactedUpToSeq: 0,
      historyRevision: 0,
      activePrompts: 0,
      applyingConfigCount: 0,
      promptQueue: [],
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      compactionSummaryBuffers: new Map(),
      terminalToToolCallId: new Map(),
      latestTerminalOutputs: new Map(),
    }

    if (compiledAgyRole) {
      compiledAgyRole.writeSessionPolicy(result.sessionId, resolvedCwd)
    }
    try {
      this.trackedSessions.set(newSessionId, forkedTracked)
      this.touchHotSessionLru(newSessionId)
      if (effectiveRoleId && this.sessionPolicyRegistry) {
        this.sessionPolicyRegistry.bindSessionRole(newSessionId, {
          roleId: effectiveRoleId,
          cwd: resolvedCwd,
          ...(tracked.onAsk ? { onAsk: tracked.onAsk } : {}),
        })
      }
      if (driver.supportsSharedProcess === true) {
        await this.ensureEnginePermissionBaseline(forkedTracked)
      }
      this.flushSessionNow(forkedTracked)
      this.eventBus.notify(newSessionId)
      this.notifyCatalogSessionMutated(forkedTracked)
    } catch (err) {
      if (compiledAgyRole) {
        compiledAgyRole.cleanupSessionPolicy(result.sessionId)
      }
      if (preparedForkMcp.issuedCapabilityToken) {
        await this.cleanupSessionCapabilities(newSessionId)
      }
      this.trackedSessions.delete(newSessionId)
      this.hotSessionLru.delete(newSessionId)
      this.sessionPolicyRegistry?.unbindSession(newSessionId)
      if (driver.supportsSharedProcess === true) {
        try {
          await this.supervisor.closeSession(newSessionId)
        } catch {
          // Best-effort cleanup.
        }
      }
      throw err
    }

    const summary = toAcpHostSessionSummary(this.toSessionSummary(forkedTracked), {
      knownBuiltinCommands: this.getDriver(forkedTracked.driverId)?.vendorPlugin?.knownBuiltinCommands,
      metisSkillNames: this.collectAllMetisSkillNames(forkedTracked.cwd),
    })
    return {
      ok: true,
      supported: true,
      session: summary,
      sessionId: newSessionId,
      forkedFromSessionId: sessionId,
      ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
      ...(forkedAtCursorId ? { forkedAtCursorId } : {}),
    }
    })
  }

  async rewindSession(
    sessionId: string,
    opts?: {
      readonly cursorId?: string
      readonly messageId?: string
    },
  ): Promise<HostSessionRewindResponse> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', `Unknown ACP session: ${sessionId}`)
    }
    if (tracked.origin === 'subagent') {
      throw new AcpServiceError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持回退')
    }
    if (tracked.archived) {
      throw new AcpServiceError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再回退')
    }
    if (this.isTrackedSessionBusy(tracked)) {
      throw new AcpServiceError(
        409,
        'SESSION_BUSY',
        '会话正在运行或等待交互，请先停止后再回退',
      )
    }

    return await this.withPinnedSessionEvents(sessionId, async () => {
      await this.ensureSessionLive(tracked)

      const requestedCursorId = optStr(opts?.cursorId)
      const requestedMessageId = optStr(opts?.messageId)
      const result = await this.supervisor.rewindSession(sessionId, {
        ...(requestedCursorId ? { cursorId: requestedCursorId } : {}),
        ...(requestedMessageId ? { messageId: requestedMessageId } : {}),
      })

      if (!result.supported) {
        return {
          ok: false,
          supported: false,
          sessionId,
          message: '当前引擎不支持会话回退',
        }
      }
      if (!result.ok) {
        const unresolvedCursor = optStr(result.cursorId) ?? requestedCursorId
        return {
          ok: false,
          supported: true,
          sessionId,
          ...(unresolvedCursor ? { cursorId: unresolvedCursor } : {}),
          message: '会话回退未完成',
        }
      }

      const preRewindNextSeq = tracked.nextSeq
      const targetCursorId = optStr(result.cursorId) ?? requestedCursorId
      let boundaryIdx = findRewindBoundaryIndex(tracked.events, targetCursorId, requestedMessageId)
      if (boundaryIdx < 0 && requestedCursorId && requestedCursorId !== targetCursorId) {
        boundaryIdx = findRewindBoundaryIndex(tracked.events, requestedCursorId, requestedMessageId)
      }

      let truncatedFromSeq: number | undefined
      if (boundaryIdx >= 0 && boundaryIdx + 1 < tracked.events.length) {
        const removed = tracked.events.splice(boundaryIdx + 1)
        truncatedFromSeq = removed[0]?.seq
      }

      this.cancelPendingInteractions(tracked, { emitEvents: false })
      tracked.plan = null
      tracked.compactionSummaryBuffers.clear()
      tracked.terminalToToolCallId.clear()
      tracked.latestTerminalOutputs.clear()
      tracked.state = 'idle'
      tracked.lastActivityMs = this.now()
      tracked.hasPriorUserMessage = tracked.events.some(isPriorUserMessageEvent)
      tracked.estimatedEventsBytes = estimateEventsArrayBytes(tracked.events)
      tracked.eventsDirty = true

      const resolvedCursorId =
        optStr(result.cursorId) ?? requestedCursorId ?? findLastCursorId(tracked.events)
      tracked.latestCursorId = resolvedCursorId

      if (result.configOptions && result.configOptions.length > 0) {
        tracked.configOptions = result.configOptions
        this.syncDerivedConfigMeta(tracked)
      }

      tracked.historyRevision += 1
      if (truncatedFromSeq !== undefined) {
        // Advance compactedUpToSeq to preRewindNextSeq and nextSeq past it so every
        // client holding a pre-rewind sinceSeq (including truncatedFromSeq..preRewindLastSeq)
        // fails closed with truncated: true and reloads cleanly without looping.
        tracked.compactedUpToSeq = Math.max(tracked.compactedUpToSeq, preRewindNextSeq)
        tracked.nextSeq = Math.max(tracked.nextSeq, preRewindNextSeq) + 1
      }

      this.flushSessionNow(tracked)
      this.eventBus.notify(sessionId)
      this.notifyCatalogSessionState(tracked)

      const rewindsFiles =
        result.rewindsFiles !== undefined
          ? result.rewindsFiles
          : tracked.capabilities?.rewindsFiles
      const normalizedConfigOptions =
        result.configOptions && result.configOptions.length > 0
          ? toHostSessionConfigOptions(result.configOptions)
          : undefined
      const summary = toAcpHostSessionSummary(this.toSessionSummary(tracked), {
        knownBuiltinCommands: this.getDriver(tracked.driverId)?.vendorPlugin?.knownBuiltinCommands,
        metisSkillNames: this.collectAllMetisSkillNames(tracked.cwd),
      })

      return {
        ok: true,
        supported: true,
        sessionId,
        ...(resolvedCursorId ? { cursorId: resolvedCursorId } : {}),
        ...(rewindsFiles !== undefined ? { rewindsFiles } : {}),
        ...(truncatedFromSeq !== undefined ? { truncatedFromSeq } : {}),
        ...(normalizedConfigOptions && normalizedConfigOptions.length > 0
          ? { configOptions: normalizedConfigOptions }
          : {}),
        session: summary,
      }
    })
  }

  async dispose(): Promise<void> {
    // Phase 1 (P0-7): 100% synchronous BEFORE first await so even non-awaited callers
    // immediately stop timers, flush dirty sessions, and release SQLite file handles.
    this.disposed = true
    this.lastEmittedSubagentCatalogByKey.clear()
    this.eventBus.dispose()
    if (this.idleTimer) clearInterval(this.idleTimer)
    if (this.startupQuotaWarmupTimer) {
      clearTimeout(this.startupQuotaWarmupTimer)
      this.startupQuotaWarmupTimer = undefined
    }
    if (this.backgroundSlimmingTimer) {
      clearTimeout(this.backgroundSlimmingTimer)
      this.backgroundSlimmingTimer = undefined
    }
    for (const timer of this.flushTimers.values()) {
      clearTimeout(timer)
    }
    this.flushTimers.clear()
    for (const [sessionId, tracked] of this.trackedSessions.entries()) {
      const isBusyAtShutdown =
        tracked.state === 'running' ||
        tracked.state === 'requires_action' ||
        tracked.state === 'waiting_permission' ||
        tracked.state === 'waiting_elicitation' ||
        tracked.activePrompts > 0 ||
        tracked.pendingPermissions.size > 0 ||
        tracked.pendingElicitations.size > 0
      if (isBusyAtShutdown) {
        tracked.pendingRestartClosure = true
        this.dirtySessions.add(sessionId)
      } else if (tracked.promptQueue.length > 0) {
        this.dirtySessions.add(sessionId)
      }
    }
    for (const sessionId of [...this.dirtySessions]) {
      const tracked = this.trackedSessions.get(sessionId)
      if (tracked) {
        try {
          this.flushSessionNow(tracked)
        } catch {
          // Best-effort flush on shutdown.
        }
      }
    }
    this.dirtySessions.clear()
    this.sessionIndex.close()

    // Phase 2: Wait for in-flight async file reads / temp file writes & cleanups to settle.
    const inFlightTasks: Promise<unknown>[] = []
    if (this.persistedLoadPromise) {
      inFlightTasks.push(this.persistedLoadPromise)
    }
    for (const loadPromise of this.eventsLoadInFlight.values()) {
      inFlightTasks.push(loadPromise)
    }
    if (this.backgroundSlimmingInFlight) {
      inFlightTasks.push(this.backgroundSlimmingInFlight)
    }
    if (inFlightTasks.length > 0) {
      await Promise.allSettled(inFlightTasks)
    }
    this.eventsLoadInFlight.clear()
    this.backgroundSlimmingInFlight = undefined

    const trackedIds = [...this.trackedSessions.keys()]
    for (const tracked of this.trackedSessions.values()) {
      this.cancelPendingInteractions(tracked, { emitEvents: false })
      this.clearPromptQueue(tracked)
      tracked.compactionSummaryBuffers.clear()
      tracked.terminalToToolCallId.clear()
      tracked.latestTerminalOutputs.clear()
    }
    this.trackedSessions.clear()
    this.hotSessionLru.clear()
    this.agyParentNeedsCorrelation.clear()
    this.backgroundSlimmingSkipIds.clear()
    this.backgroundSlimmingRetryCounts.clear()
    this.activeMcpTerminalCalls.clear()
    this.pendingMcpTerminalChunks.clear()
    this.detachedMcpTerminalTaskIds.clear()
    this.detachPolicyChangeListener?.()
    for (const sessionId of trackedIds) {
      this.internalCapabilityBridge?.revokeSessionTokens(sessionId)
    }
    if (this.metisTerminalService) {
      await Promise.all(
        trackedIds.map((sessionId) =>
          this.metisTerminalService!.cleanupSession(sessionId).catch(() => {}),
        ),
      )
    }
    this.agyParentLastSyncAt.clear()
    this.agyParentSyncInFlight.clear()
    this.agyChildHydration.clear()
    this.agyChildHydrateInFlight.clear()
    this.authTerminalManager.dispose()
    await this.supervisor.dispose()
  }

  private async ensureSessionLive(tracked: TrackedSession): Promise<void> {
    if (this.supervisor.getSession(tracked.sessionId)) return
    const existing = this.respawningSessions.get(tracked.sessionId)
    if (existing) {
      await existing
      return
    }
    const task = (async () => {
      if (this.supervisor.getSession(tracked.sessionId)) return
      if (!(await isExistingDir(tracked.cwd))) {
        throw new AcpServiceError(
          409,
          'CWD_MISSING',
          '该会话所在目录或 Worktree 已不存在，无法继续对话',
        )
      }
      const driver = this.getDriver(tracked.driverId)
      if (!driver) {
        throw new JsonRpcError(-32602, `Unknown ACP engine driver: ${tracked.driverId}`)
      }
      const commandOverride = this.config.engines[driver.id]?.commandOverride
      const preferredProtocolVersion =
        tracked.protocolVersion ?? this.engineCache.get(driver.id)?.capabilities?.protocolVersion
      const env = await this.getRuntimeEnv()
      const knownCapabilities =
        tracked.capabilities ?? this.engineCache.get(driver.id)?.capabilities

      let resolvedMcpSpecs: readonly AcpMcpServerSpec[] | undefined
      if (tracked.inlineMcpServers && tracked.inlineMcpServers.length > 0) {
        const filtered = filterMcpSpecsByCapabilities(
          cloneAcpMcpServerSpecs(tracked.inlineMcpServers),
          knownCapabilities,
        )
        if (filtered.length > 0) {
          resolvedMcpSpecs = filtered
        }
      } else if (tracked.mcpServerNames && tracked.mcpServerNames.length > 0) {
        const hostSpecs = await this.mcpCatalogProvider.resolveServerSpecs(tracked.mcpServerNames)
        const filtered = filterMcpSpecsByCapabilities(hostSpecs, knownCapabilities)
        if (filtered.length > 0) {
          resolvedMcpSpecs = filtered
        }
      }

      const rawResumeRoleId =
        tracked.roleId ?? this.sessionPolicyRegistry?.getSessionBinding(tracked.sessionId)?.roleId
      const effectiveRoleId = rawResumeRoleId ? resolveCanonicalRoleId(rawResumeRoleId) : undefined
      const resolvedRole = effectiveRoleId
        ? this.roleRegistry?.getRole(effectiveRoleId)
        : undefined
      const resumeWorkId =
        tracked.workId ??
        this.sessionPolicyRegistry?.getSessionBinding(tracked.sessionId)?.workId
      const resumeDelegationContext = resolvedRole
        ? this.resolveDelegationContextForSession({
            role: resolvedRole,
            ...(tracked.origin ? { origin: tracked.origin } : {}),
            ...(tracked.parentSessionId ? { parentSessionId: tracked.parentSessionId } : {}),
            ...(tracked.subagentMode ? { subagentMode: tracked.subagentMode } : {}),
            ...(tracked.delegationDepth !== undefined
              ? { delegationDepth: tracked.delegationDepth }
              : {}),
            ...(tracked.effectiveMaxDepth !== undefined
              ? { effectiveMaxDepth: tracked.effectiveMaxDepth }
              : {}),
            ...(tracked.parentRoleId ? { parentRoleId: tracked.parentRoleId } : {}),
            ...(tracked.parentRoleName ? { parentRoleName: tracked.parentRoleName } : {}),
            ...(resumeWorkId ? { workId: resumeWorkId } : {}),
          })
        : undefined
      const resumeRemainingDepth =
        resumeDelegationContext && resumeDelegationContext.effectiveMaxDepth !== undefined
          ? Math.max(
              0,
              resumeDelegationContext.effectiveMaxDepth -
                (resumeDelegationContext.currentDepth ?? 0),
            )
          : undefined
      const resumeCompileModelId =
        optStr(tracked.model) ?? optStr(resolvedRole?.runtime?.preferredModel ?? undefined)
      const preparedResumeMcp = await this.prepareLaunchMcpSpecs({
        sessionId: tracked.sessionId,
        driverId: driver.id,
        cwd: tracked.cwd,
        runtimeEnv: env,
        userSpecs: resolvedMcpSpecs,
        capabilities: knownCapabilities,
        resolvedRole,
        ...(tracked.origin ? { origin: tracked.origin } : {}),
        ...(resumeRemainingDepth !== undefined
          ? { remainingDelegationDepth: resumeRemainingDepth }
          : {}),
      })
      const launchResumeMcpSpecs = preparedResumeMcp.specs

      if (
        driver.maxMcpSchemaBytes !== undefined &&
        launchResumeMcpSpecs &&
        launchResumeMcpSpecs.length > 0
      ) {
        const budgetCheck = validateMcpBudget(launchResumeMcpSpecs, driver.maxMcpSchemaBytes)
        if (!budgetCheck.ok) {
          if (preparedResumeMcp.issuedCapabilityToken) {
            await this.cleanupSessionCapabilities(tracked.sessionId)
          }
          throw new JsonRpcError(
            -32602,
            `MCP schema budget exceeded for ${driver.id}: ${budgetCheck.totalBytes}B > ${budgetCheck.maxBytes}B`,
            budgetCheck,
          )
        }
      }

      let compiledAgyRole: CompiledAgyRole | undefined
      let resumeExtraArgs: readonly string[] | undefined
      let resumeAdditionalDirs: readonly string[] = tracked.additionalDirectories ?? []
      let resumeMeta: Readonly<Record<string, unknown>> | undefined
      if (driver.id === 'agy' && resolvedRole && this.agyRoleCompiler) {
        const availableRoles = this.roleRegistry?.listRoles()
        compiledAgyRole = this.agyRoleCompiler.compileRole(resolvedRole, {
          ...(this.roleRegistry ? { globalBaseline: this.roleRegistry.getGlobalBaseline() } : {}),
          ...(availableRoles ? { availableRoles } : {}),
          ...(resumeDelegationContext ? { delegationContext: resumeDelegationContext } : {}),
          ...(resumeCompileModelId ? { modelId: resumeCompileModelId } : {}),
          ...(launchResumeMcpSpecs && launchResumeMcpSpecs.length > 0
            ? { attachedMcpServers: launchResumeMcpSpecs.map((s) => s.name) }
            : {}),
          ...(tracked.systemPromptAppend
            ? { extraSystemPromptAppend: tracked.systemPromptAppend }
            : {}),
          ...(tracked.origin ? { origin: tracked.origin } : {}),
          platform: this.platform,
        })
        resumeExtraArgs = compiledAgyRole.extraArgs
        resumeAdditionalDirs = [
          compiledAgyRole.overlayDir,
          ...resumeAdditionalDirs.filter((d) => d !== compiledAgyRole!.overlayDir),
        ]
        resumeMeta = compiledAgyRole.meta
      } else if (driver.id === 'agy' && tracked.systemPromptAppend) {
        resumeMeta = {
          antigravity: {
            systemPrompt: { append: tracked.systemPromptAppend },
          },
        }
      }

      const previousDriverSessionId = tracked.driverSessionId
      let session: Awaited<ReturnType<AcpSupervisor['resumeSession']>>['session']
      let created: Awaited<ReturnType<AcpSupervisor['resumeSession']>>['created']
      let wasResumed = true
      try {
        const resumed = await this.supervisor.resumeSession(tracked.sessionId, driver, {
          cwd: tracked.cwd,
          driverSessionId: tracked.driverSessionId,
          ...(resumeAdditionalDirs.length > 0
            ? { additionalDirectories: resumeAdditionalDirs }
            : {}),
          ...(launchResumeMcpSpecs && launchResumeMcpSpecs.length > 0
            ? { mcpServers: launchResumeMcpSpecs }
            : {}),
          ...(resumeExtraArgs && resumeExtraArgs.length > 0 ? { extraArgs: resumeExtraArgs } : {}),
          ...(resumeMeta ? { meta: resumeMeta } : {}),
          ...(tracked.origin === 'subagent' && tracked.subagentMode !== 'continuable'
            ? { isOneShotSubagent: true }
            : {}),
          commandOverride,
          env,
          preferredProtocolVersion,
        })
        session = resumed.session
        created = resumed.created
        wasResumed = resumed.resumed
      } catch (err) {
        if (preparedResumeMcp.issuedCapabilityToken) {
          await this.cleanupSessionCapabilities(tracked.sessionId)
        }
        throw err
      }

      if (!wasResumed && (this.hasPriorUserMessage(tracked) || tracked.persistedEventCount > 0)) {
        // Invariant I6: Never silently send a continuation prompt into a blank session/new context.
        tracked.pendingTranscriptRecoveryDigest = true
      }

      let wroteNewPolicy = false
      try {
        if (compiledAgyRole) {
          compiledAgyRole.writeSessionPolicy(created.sessionId, tracked.cwd)
          wroteNewPolicy = true
        }
        if (
          driver.id === 'agy' &&
          previousDriverSessionId &&
          previousDriverSessionId !== created.sessionId
        ) {
          this.agyRoleCompiler?.cleanupSessionPolicy(previousDriverSessionId)
        }
        if (
          effectiveRoleId &&
          this.sessionPolicyRegistry &&
          !this.sessionPolicyRegistry.getSessionBinding(tracked.sessionId)
        ) {
          this.sessionPolicyRegistry.bindSessionRole(tracked.sessionId, {
            roleId: effectiveRoleId,
            cwd: tracked.cwd,
            ...(tracked.onAsk ? { onAsk: tracked.onAsk } : {}),
          })
        }

        const cache = this.ensureCache(driver.id)
        cache.capabilities = session.capabilities
        cache.authMethods = session.authMethods
        if (created.tier) cache.tier = created.tier
        cache.status = 'ready'
        this.backfillEngineCatalogFromConfigOptions(driver, created.configOptions)

        const prevModel = tracked.model
        const prevThoughtLevel = tracked.thoughtLevel
        const persistedModel = optStr(tracked.desiredModel) ?? optStr(tracked.model)
        const persistedThoughtLevel = optStr(tracked.thoughtLevel)
        tracked.driverName = driver.displayName
        tracked.driverSessionId = created.sessionId
        tracked.protocolVersion = session.capabilities.protocolVersion
        tracked.capabilities = session.capabilities
        tracked.attachedBuiltinMcpServers =
          preparedResumeMcp.attachedBuiltinMcpServers.length > 0
            ? preparedResumeMcp.attachedBuiltinMcpServers
            : undefined
        tracked.applyingConfigCount += 1
        try {
          if (created.configOptions.length > 0) {
            tracked.configOptions = created.configOptions
            this.syncDerivedConfigMeta(tracked)
          }
          await this.ensureEnginePermissionBaseline(tracked)
          await this.restorePersistedModel(tracked, persistedModel, driver)
          await this.restorePersistedThoughtLevel(tracked, persistedThoughtLevel, driver)
        } finally {
          tracked.applyingConfigCount = Math.max(0, tracked.applyingConfigCount - 1)
        }
        if (created.availableCommands.length > 0) {
          tracked.availableCommands = created.availableCommands
        }
        if (created.tier) {
          tracked.tier = created.tier
        }
        this.flushSessionNow(tracked)
        if (prevModel !== tracked.model || prevThoughtLevel !== tracked.thoughtLevel) {
          this.eventBus.notifyCatalog(tracked.sessionId)
        }
      } catch (err) {
        if (wroteNewPolicy && compiledAgyRole && created.sessionId !== previousDriverSessionId) {
          compiledAgyRole.cleanupSessionPolicy(created.sessionId)
        }
        if (preparedResumeMcp.issuedCapabilityToken) {
          await this.cleanupSessionCapabilities(tracked.sessionId)
        }
        throw err
      }
    })()

    this.respawningSessions.set(tracked.sessionId, task)
    try {
      await task
    } finally {
      this.respawningSessions.delete(tracked.sessionId)
    }
  }

  private appendTrackedEvent(
    tracked: TrackedSession,
    event: AcpSessionEvent,
    ts = this.now(),
    touchActivity = true,
  ): void {
    if (touchActivity) {
      tracked.lastActivityMs = ts
    }
    let normalizedEvent = event
    if (event.kind === 'tool_call') {
      const cappedTool = capToolCallSnapshotOutput(event.tool, this.maxToolOutputBytes)
      if (cappedTool !== event.tool) {
        normalizedEvent = {
          ...event,
          tool: cappedTool,
        }
      }
    }
    const envelope: AcpSessionEventEnvelope = {
      seq: tracked.nextSeq,
      timestamp: ts,
      event: normalizedEvent,
    }
    tracked.events.push(envelope)
    tracked.nextSeq += 1
    if (isPriorUserMessageEvent(envelope)) {
      tracked.hasPriorUserMessage = true
    }
    tracked.eventsDirty = true
    if (!tracked.eventsLoaded) {
      tracked.eventsDirtyWhileCold = true
    } else {
      tracked.estimatedEventsBytes += estimateEventEnvelopeBytes(envelope)
      tracked.lastEventsAccessMs = ts
      this.touchHotSessionLru(tracked.sessionId)
    }
    if (tracked.events.length > IN_MEMORY_COMPACT_THRESHOLD) {
      const compacted = coalesceSessionEvents(tracked.events, this.maxToolOutputBytes)
      if (compacted.length > MAX_BUFFERED_EVENTS_PER_SESSION) {
        compacted.splice(0, compacted.length - MAX_BUFFERED_EVENTS_PER_SESSION)
      }
      tracked.events.splice(0, tracked.events.length, ...compacted)
      const tailSeq = tracked.events[tracked.events.length - 1]?.seq ?? 0
      tracked.compactedUpToSeq = Math.max(tracked.compactedUpToSeq, tailSeq)
      if (tracked.eventsLoaded) {
        tracked.estimatedEventsBytes = estimateEventsArrayBytes(tracked.events)
      }
    }
    this.eventBus.notify(tracked.sessionId)
  }

  private collectDescendantSessionIds(rootSessionId: string): string[] {
    const result: string[] = []
    const visited = new Set<string>([rootSessionId])
    const queue: string[] = [rootSessionId]
    while (queue.length > 0) {
      const currentId = queue.shift()!
      const current = this.trackedSessions.get(currentId)
      if (current?.subagentChildren) {
        for (const child of current.subagentChildren) {
          if (!visited.has(child.id) && this.trackedSessions.has(child.id)) {
            visited.add(child.id)
            result.push(child.id)
            queue.push(child.id)
          }
        }
      }
      for (const candidate of this.trackedSessions.values()) {
        if (candidate.parentSessionId === currentId && !visited.has(candidate.sessionId)) {
          visited.add(candidate.sessionId)
          result.push(candidate.sessionId)
          queue.push(candidate.sessionId)
        }
      }
    }
    return result
  }

  private isTrackedSessionBusy(entry: TrackedSession): boolean {
    return (
      entry.state === 'running' ||
      entry.state === 'requires_action' ||
      entry.state === 'waiting_permission' ||
      entry.state === 'waiting_elicitation' ||
      entry.activePrompts > 0 ||
      entry.promptDispatchInFlight === true ||
      entry.pendingPermissions.size > 0 ||
      entry.pendingElicitations.size > 0
    )
  }

  private hasRunningSubagentChild(parentSessionId: string): boolean {
    for (const candidate of this.trackedSessions.values()) {
      if (
        candidate.parentSessionId === parentSessionId &&
        isSubagentActiveState(candidate.state)
      ) {
        return true
      }
    }
    return false
  }

  private upsertParentSubagentChild(parent: TrackedSession, child: TrackedSession): boolean {
    const label = child.subagentLabel ?? child.title
    const name = child.subagentName
    const mode: AcpSubagentChildMode = child.subagentMode ?? 'one-shot'
    const entry: AcpSubagentChildSummary = {
      id: child.sessionId,
      createdAt: child.createdAtMs,
      mode,
      ...(label ? { label } : {}),
      ...(name ? { name } : {}),
    }
    const existingList = parent.subagentChildren ?? []
    const idx = existingList.findIndex((c) => c.id === child.sessionId)
    if (idx === -1) {
      parent.subagentChildren = [...existingList, entry]
      return true
    }
    const prev = existingList[idx]!
    const nextEntry: AcpSubagentChildSummary = {
      id: child.sessionId,
      createdAt: prev.createdAt ?? child.createdAtMs,
      mode,
      ...(label ? { label } : prev.label ? { label: prev.label } : {}),
      ...(name ? { name } : prev.name ? { name: prev.name } : {}),
    }
    if (
      prev.createdAt === nextEntry.createdAt &&
      prev.mode === nextEntry.mode &&
      prev.label === nextEntry.label &&
      prev.name === nextEntry.name
    ) {
      return false
    }
    const nextList = [...existingList]
    nextList[idx] = nextEntry
    parent.subagentChildren = nextList
    return true
  }

  private buildSubagentChildrenSummary(
    tracked: TrackedSession,
  ): ReadonlyArray<AcpSubagentChildSummary> | undefined {
    const seen = new Set<string>()
    const out: AcpSubagentChildSummary[] = []
    for (const item of tracked.subagentChildren ?? []) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      const child = this.trackedSessions.get(item.id)
      if (child) {
        const label = child.subagentLabel ?? child.title ?? item.label
        const name = child.subagentName ?? item.name
        out.push({
          id: item.id,
          createdAt: item.createdAt ?? child.createdAtMs,
          mode: child.subagentMode ?? item.mode,
          ...(label ? { label } : {}),
          ...(name ? { name } : {}),
        })
      } else {
        out.push(item)
      }
    }
    const uncataloged: TrackedSession[] = []
    for (const candidate of this.trackedSessions.values()) {
      if (candidate.parentSessionId === tracked.sessionId && !seen.has(candidate.sessionId)) {
        seen.add(candidate.sessionId)
        uncataloged.push(candidate)
      }
    }
    uncataloged.sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs
      return a.sessionId.localeCompare(b.sessionId)
    })
    for (const child of uncataloged) {
      const label = child.subagentLabel ?? child.title
      out.push({
        id: child.sessionId,
        createdAt: child.createdAtMs,
        mode: child.subagentMode ?? 'one-shot',
        ...(label ? { label } : {}),
        ...(child.subagentName ? { name: child.subagentName } : {}),
      })
    }
    return out.length > 0 ? out : undefined
  }

  private upsertProtocolSubagentChild(
    parent: TrackedSession,
    event: Extract<NormalizedSessionEvent, { readonly kind: 'subagent' }>,
    ts: number,
  ): void {
    const childDriverSessionId = event.childSessionId?.trim()
    if (!childDriverSessionId) return
    const childMetisId = makeAcpSubagentSessionId(parent.driverId, childDriverSessionId)
    const existing = this.trackedSessions.get(childMetisId)
    const payloadRec = isRec(event.payload) ? event.payload : undefined
    const payloadModel = payloadRec ? optStr(payloadRec.model) : undefined
    const payloadThoughtLevel = payloadRec
      ? (optStr(payloadRec.thoughtLevel) ??
          optStr(payloadRec.reasoningEffort) ??
          optStr(payloadRec.effort))
      : undefined
    const eventTitle = optStr(event.title)
    const eventDescription = optStr(event.description)
    const eventCwd = optStr(event.cwd)
    const mappedState = mapSubagentState(event.state)
    const nextState: AcpTrackedSessionState =
      mappedState ??
      existing?.state ??
      (event.errorMessage ? 'error' : event.stopReason ? 'idle' : 'running')

    let child: TrackedSession
    const isNew = !existing
    const prevState = existing?.state
    const prevTitle = existing?.title
    const prevLabel = existing?.subagentLabel
    const prevName = existing?.subagentName
    if (!existing) {
      const initialModel = payloadModel ?? parent.model
      const initialThoughtLevel =
        payloadThoughtLevel ??
        (!payloadModel || payloadModel === parent.model ? parent.thoughtLevel : undefined)
      child = {
        sessionId: childMetisId,
        driverId: parent.driverId,
        driverName: parent.driverName,
        cwd: eventCwd || parent.cwd,
        title: eventTitle || eventDescription || 'Subagent',
        state: nextState,
        createdAtMs: ts,
        lastActivityMs: ts,
        archived: parent.archived,
        ...(parent.archivedAtMs !== undefined ? { archivedAtMs: parent.archivedAtMs } : {}),
        driverSessionId: childDriverSessionId,
        ...(initialModel ? { model: initialModel, desiredModel: initialModel } : {}),
        ...(initialThoughtLevel ? { thoughtLevel: initialThoughtLevel } : {}),
        ...(parent.protocolVersion ? { protocolVersion: parent.protocolVersion } : {}),
        ...(parent.capabilities ? { capabilities: parent.capabilities } : {}),
        ...(parent.isWorktree !== undefined ? { isWorktree: parent.isWorktree } : {}),
        ...(parent.mainRepoRoot ? { mainRepoRoot: parent.mainRepoRoot } : {}),
        ...(parent.branch ? { branch: parent.branch } : {}),
        configOptions: [],
        availableCommands: [],
        plan: null,
        origin: 'subagent',
        parentSessionId: parent.sessionId,
        subagentMode: 'one-shot',
        ...(eventTitle ? { subagentLabel: eventTitle } : {}),
        ...(eventDescription ? { subagentName: eventDescription } : {}),
        subagentCanCancel: event.canCancel ?? false,
        subagentSource: event.source ?? 'protocol',
        persistedFileName: `${toSafeSessionKey(childMetisId)}.json`,
        eventsLoaded: true,
        hasPriorUserMessage: false,
        persistedEventCount: 0,
        persistedCompactedUpToSeq: 0,
        estimatedEventsBytes: 0,
        lastEventsAccessMs: ts,
        eventsPinCount: 0,
        eventsDirty: true,
        eventsDirtyWhileCold: false,
        mutationEpoch: 0,
        events: [],
        nextSeq: 1,
        compactedUpToSeq: 0,
        historyRevision: 0,
        activePrompts: 0,
        applyingConfigCount: 0,
        promptQueue: [],
        pendingPermissions: new Map(),
        pendingElicitations: new Map(),
        compactionSummaryBuffers: new Map(),
        terminalToToolCallId: new Map(),
        latestTerminalOutputs: new Map(),
      }
      child.subagentTiming = updateSubagentTiming(undefined, nextState, ts, {
        stopReason: event.stopReason,
      })
      this.trackedSessions.set(childMetisId, child)
      this.touchHotSessionLru(childMetisId)
    } else {
      child = existing
      child.origin = 'subagent'
      child.parentSessionId = parent.sessionId
      child.driverSessionId = childDriverSessionId
      child.subagentMode = child.subagentMode ?? 'one-shot'
      if (payloadModel) {
        child.model = payloadModel
      } else if (!child.model && parent.model) {
        child.model = parent.model
      }
      if (payloadThoughtLevel) {
        child.thoughtLevel = payloadThoughtLevel
      } else if (
        !child.thoughtLevel &&
        parent.thoughtLevel &&
        (!child.model || child.model === parent.model)
      ) {
        child.thoughtLevel = parent.thoughtLevel
      }
      if (eventCwd) child.cwd = eventCwd
      if (eventTitle) {
        child.title = eventTitle
        child.subagentLabel = eventTitle
      } else if (!child.title && eventDescription) {
        child.title = eventDescription
      }
      if (eventDescription) {
        child.subagentName = eventDescription
      }
      if (event.canCancel !== undefined) {
        child.subagentCanCancel = event.canCancel
      } else if (child.subagentCanCancel === undefined) {
        child.subagentCanCancel = false
      }
      if (event.source) {
        child.subagentSource = event.source
      } else if (!child.subagentSource) {
        child.subagentSource = 'protocol'
      }
      if (parent.archived) {
        child.archived = true
        child.archivedAtMs = parent.archivedAtMs ?? child.archivedAtMs ?? ts
        child.state = nextState === 'error' ? 'error' : 'idle'
      } else {
        child.state = nextState
      }
      child.lastActivityMs = Math.max(child.lastActivityMs, ts)
      child.subagentTiming = updateSubagentTiming(child.subagentTiming, child.state, ts, {
        stopReason: event.stopReason,
      })
    }

    this.upsertParentSubagentChild(parent, child)
    this.eventBus.notify(child.sessionId)
    const stateNotified = this.notifyCatalogSessionState(child)
    if (
      !stateNotified &&
      (isNew ||
        prevTitle !== child.title ||
        prevLabel !== child.subagentLabel ||
        prevName !== child.subagentName)
    ) {
      this.eventBus.notifyCatalog(parent.sessionId)
    }
    const settled = nextState === 'idle' || nextState === 'error'
    if (isNew || (prevState !== nextState && settled)) {
      this.flushSessionNow(child)
    } else {
      this.scheduleSessionFlush(child.sessionId)
    }
  }

  private async syncAgySubagentsForParent(
    parent: TrackedSession,
    opts?: { readonly force?: boolean },
  ): Promise<void> {
    if (parent.driverId !== 'agy' || parent.origin === 'subagent') return
    const parentDriverSessionId = parent.driverSessionId?.trim()
    if (!parentDriverSessionId) return
    if (!this.trackedSessions.has(parent.sessionId)) return

    const existingFlight = this.agyParentSyncInFlight.get(parent.sessionId)
    if (existingFlight) {
      await existingFlight
      if (!opts?.force) return
    }

    const nowMs = this.now()
    if (!opts?.force) {
      const lastAt = this.agyParentLastSyncAt.get(parent.sessionId)
      const minIntervalMs =
        parent.state === 'running' || this.hasRunningSubagentChild(parent.sessionId)
          ? AGY_PARENT_SYNC_ACTIVE_THROTTLE_MS
          : AGY_PARENT_SYNC_IDLE_THROTTLE_MS
      if (lastAt !== undefined && nowMs - lastAt < minIntervalMs) {
        return
      }
    }

    const run = (async () => {
      this.agyParentLastSyncAt.set(parent.sessionId, this.now())
      const snapshots = await this.discoverAgySubagentsImpl(parentDriverSessionId, {
        ...(this.agyBrainDir ? { brainDir: this.agyBrainDir } : {}),
        parentState: parent.state,
        now: this.now,
      })
      const currentParent = this.trackedSessions.get(parent.sessionId)
      if (!currentParent) return

      let parentEventsChanged = false
      let parentCatalogChanged = false
      for (const snap of snapshots) {
        const ts = this.now()
        const childMetisId = makeAcpSubagentSessionId('agy', snap.childDriverSessionId)
        const existing = this.trackedSessions.get(childMetisId)
        const isNew = !existing
        const prevState = existing?.state
        const prevLabel = existing?.subagentLabel
        const prevTitle = existing?.title
        const prevName = existing?.subagentName
        const prevModel = existing?.model
        const prevUsageSig = existing?.usage ? JSON.stringify(existing.usage) : undefined

        const createdAtMs = existing?.createdAtMs ?? snap.createdAtMs ?? ts
        const updatedAtMs = Math.max(
          existing?.lastActivityMs ?? 0,
          snap.updatedAtMs ?? ts,
          createdAtMs,
        )
        const label = snap.role || snap.title
        const title = snap.title || label || 'Subagent'
        const name = snap.typeName
        const nextTiming = computeAgySnapshotTiming(existing?.subagentTiming, snap, ts)
        const nextModel = snap.model ?? existing?.model ?? currentParent.model
        const resolvedContextWindow = this.resolveAgyContextWindowTokens(
          nextModel,
          existing?.usage?.contextWindowTokens,
          currentParent,
        )

        let nextUsage: AcpUsageSnapshot | undefined = existing?.usage
        let nextLastTelemetry: AcpTurnTelemetry | undefined = existing?.lastTelemetry
        if (snap.usage) {
          const totalTokens =
            (snap.usage.uncachedInputTokens ?? 0) +
            (snap.usage.cacheReadTokens ?? 0) +
            (snap.usage.cacheWriteTokens ?? 0) +
            (snap.usage.outputTokens ?? 0)
          nextUsage = {
            ...(existing?.usage ?? {}),
            ...(snap.usage.contextUsedTokens !== undefined
              ? { contextUsedTokens: snap.usage.contextUsedTokens }
              : {}),
            ...(resolvedContextWindow !== undefined
              ? { contextWindowTokens: resolvedContextWindow }
              : {}),
            ...(snap.usage.uncachedInputTokens !== undefined
              ? { inputTokens: snap.usage.uncachedInputTokens }
              : {}),
            ...(snap.usage.outputTokens !== undefined
              ? { outputTokens: snap.usage.outputTokens }
              : {}),
            ...(snap.usage.cacheReadTokens !== undefined
              ? { cachedReadTokens: snap.usage.cacheReadTokens }
              : {}),
            ...(snap.usage.cacheWriteTokens !== undefined
              ? { cachedWriteTokens: snap.usage.cacheWriteTokens }
              : {}),
            ...(totalTokens > 0 ? { totalTokens } : {}),
          }
          const totalMs = snap.usage.totalMs ?? Math.max(0, updatedAtMs - createdAtMs)
          nextLastTelemetry = {
            turnId: `agy-subagent-${snap.childDriverSessionId}`,
            sessionId: childMetisId,
            startedAtMs: createdAtMs,
            completedAtMs: updatedAtMs,
            totalMs,
            toolCallCount: 0,
            outputChars: 0,
            usage: nextUsage,
          }
        }

        let child: TrackedSession
        if (!existing) {
          child = {
            sessionId: childMetisId,
            driverId: 'agy',
            driverName: currentParent.driverName,
            cwd: snap.cwd || currentParent.cwd,
            title,
            state: snap.state,
            createdAtMs,
            lastActivityMs: updatedAtMs,
            archived: currentParent.archived,
            ...(currentParent.archivedAtMs !== undefined
              ? { archivedAtMs: currentParent.archivedAtMs }
              : {}),
            driverSessionId: snap.childDriverSessionId,
            ...(nextModel ? { model: nextModel, desiredModel: nextModel } : {}),
            ...(currentParent.protocolVersion
              ? { protocolVersion: currentParent.protocolVersion }
              : {}),
            ...(currentParent.capabilities ? { capabilities: currentParent.capabilities } : {}),
            ...(currentParent.isWorktree !== undefined
              ? { isWorktree: currentParent.isWorktree }
              : {}),
            ...(currentParent.mainRepoRoot ? { mainRepoRoot: currentParent.mainRepoRoot } : {}),
            ...(currentParent.branch ? { branch: currentParent.branch } : {}),
            configOptions: [],
            availableCommands: [],
            plan: null,
            ...(nextUsage ? { usage: nextUsage } : {}),
            ...(nextLastTelemetry ? { lastTelemetry: nextLastTelemetry } : {}),
            origin: 'subagent',
            parentSessionId: currentParent.sessionId,
            subagentMode: 'one-shot',
            subagentLabel: label,
            ...(name ? { subagentName: name } : {}),
            subagentCanCancel: false,
            subagentSource: 'agy-brain',
            subagentTiming: nextTiming,
            persistedFileName: `${toSafeSessionKey(childMetisId)}.json`,
            eventsLoaded: true,
            hasPriorUserMessage: false,
            persistedEventCount: 0,
            persistedCompactedUpToSeq: 0,
            estimatedEventsBytes: 0,
            lastEventsAccessMs: ts,
            eventsPinCount: 0,
            eventsDirty: true,
            eventsDirtyWhileCold: false,
            mutationEpoch: 0,
            events: [],
            nextSeq: 1,
            compactedUpToSeq: 0,
            historyRevision: 0,
            activePrompts: 0,
            applyingConfigCount: 0,
            promptQueue: [],
            pendingPermissions: new Map(),
            pendingElicitations: new Map(),
            compactionSummaryBuffers: new Map(),
            terminalToToolCallId: new Map(),
            latestTerminalOutputs: new Map(),
          }
          if (currentParent.archived && child.state === 'running') {
            child.state = 'idle'
          }
          this.trackedSessions.set(childMetisId, child)
          this.touchHotSessionLru(childMetisId)
        } else {
          child = existing
          child.origin = 'subagent'
          child.parentSessionId = currentParent.sessionId
          child.driverSessionId = snap.childDriverSessionId
          child.subagentMode = child.subagentMode ?? 'one-shot'
          child.subagentSource = 'agy-brain'
          if (nextModel) child.model = nextModel
          if (nextUsage) child.usage = nextUsage
          if (nextLastTelemetry) child.lastTelemetry = nextLastTelemetry
          if (snap.cwd) child.cwd = snap.cwd
          child.title = title
          child.subagentLabel = label
          if (name) child.subagentName = name
          if (currentParent.archived) {
            child.archived = true
            child.archivedAtMs = currentParent.archivedAtMs ?? child.archivedAtMs ?? ts
            child.state = snap.state === 'error' ? 'error' : 'idle'
          } else {
            child.state = snap.state
          }
          child.lastActivityMs = updatedAtMs
          child.subagentTiming = nextTiming
        }

        const catalogChanged = this.upsertParentSubagentChild(currentParent, child)
        const stateChanged = prevState !== child.state
        const labelChanged =
          prevLabel !== child.subagentLabel ||
          prevTitle !== child.title ||
          prevName !== child.subagentName
        const telemetryChanged =
          prevModel !== child.model ||
          (child.usage ? JSON.stringify(child.usage) : undefined) !== prevUsageSig

        if (isNew || stateChanged || labelChanged) {
          this.appendTrackedEvent(
            currentParent,
            {
              kind: 'subagent',
              sessionId: currentParent.sessionId,
              childSessionId: snap.childDriverSessionId,
              title: child.title,
              ...(child.subagentName ? { description: child.subagentName } : {}),
              ...(child.cwd ? { cwd: child.cwd } : {}),
              state: snap.state,
              ...(snap.stopReason ? { stopReason: snap.stopReason } : {}),
              ...(snap.errorMessage ? { errorMessage: snap.errorMessage } : {}),
              canCancel: false,
              source: 'agy-brain',
              payload: {
                childSessionId: snap.childDriverSessionId,
                childMetisSessionId: child.sessionId,
                ...(snap.role ? { role: snap.role } : {}),
                ...(snap.typeName ? { typeName: snap.typeName } : {}),
                ...(child.model ? { model: child.model } : {}),
                ...(child.usage ? { usage: child.usage } : {}),
                state: snap.state,
                ...(snap.rawState ? { rawState: snap.rawState } : {}),
                ...(snap.replyPreview ? { replyPreview: snap.replyPreview } : {}),
              },
            },
            ts,
          )
          parentEventsChanged = true
        } else if (catalogChanged) {
          parentCatalogChanged = true
        }

        if (isNew || stateChanged || labelChanged || telemetryChanged) {
          this.eventBus.notify(child.sessionId)
          this.flushSessionNow(child)
        } else if (snap.state === 'running') {
          this.scheduleSessionFlush(child.sessionId)
        }
        if (isNew || stateChanged || labelChanged) {
          if (!this.notifyCatalogSessionState(child)) {
            this.eventBus.notifyCatalog(currentParent.sessionId)
          }
        } else if (catalogChanged) {
          this.eventBus.notifyCatalog(currentParent.sessionId)
        }
      }

      if (!currentParent.eventsLoaded) {
        if (snapshots.length > 0) {
          this.agyParentNeedsCorrelation.add(currentParent.sessionId)
        }
      } else {
        this.agyParentNeedsCorrelation.delete(currentParent.sessionId)
        if (this.correlateAgyDelegationTools(currentParent, snapshots, this.now())) {
          parentEventsChanged = true
        }
      }

      if (parentEventsChanged && this.trackedSessions.has(currentParent.sessionId)) {
        this.flushSessionNow(currentParent)
      } else if (parentCatalogChanged && this.trackedSessions.has(currentParent.sessionId)) {
        this.flushSessionMetadataOnly(currentParent)
      }
    })()

    this.agyParentSyncInFlight.set(parent.sessionId, run)
    try {
      await run
    } finally {
      if (this.agyParentSyncInFlight.get(parent.sessionId) === run) {
        this.agyParentSyncInFlight.delete(parent.sessionId)
      }
    }
  }

  private async hydrateAgySubagentTranscript(
    tracked: TrackedSession,
    opts?: { readonly force?: boolean },
  ): Promise<number> {
    if (tracked.origin !== 'subagent' || tracked.subagentSource !== 'agy-brain') return 0
    const childDriverSessionId = tracked.driverSessionId?.trim()
    if (!childDriverSessionId) return 0

    const existingFlight = this.agyChildHydrateInFlight.get(tracked.sessionId)
    if (existingFlight) {
      const prevAppended = await existingFlight
      if (!opts?.force) return prevAppended
    }

    const run = this.withPinnedSessionEvents(tracked.sessionId, async (): Promise<number> => {
      const current = this.trackedSessions.get(tracked.sessionId)
      if (!current) return 0
      const brainDir = this.agyBrainDir ?? getDefaultAgyBrainDir()
      const state = this.agyChildHydration.get(current.sessionId)
      const nowMs = this.now()
      const isSettled = current.state === 'idle' || current.state === 'error'
      const fileInfo = await statAgyTranscriptFile(brainDir, childDriverSessionId)
      const fileChanged =
        fileInfo !== undefined &&
        (fileInfo.mtimeMs !== state?.lastFileMtimeMs || fileInfo.size !== state?.lastFileSize)

      if (!opts?.force) {
        if (isSettled) {
          if (state?.settledHydrated && !fileChanged) {
            return 0
          }
        } else if (
          state &&
          !fileChanged &&
          nowMs - state.lastHydratedAtMs < AGY_CHILD_HYDRATE_THROTTLE_MS
        ) {
          return 0
        }
      }

      const parent = current.parentSessionId
        ? this.trackedSessions.get(current.parentSessionId)
        : undefined
      const rawTranscriptEntries = await this.readAgySubagentTranscriptEntriesImpl(
        childDriverSessionId,
        {
          ...(this.agyBrainDir ? { brainDir: this.agyBrainDir } : {}),
          ...(parent?.driverSessionId ? { parentDriverSessionId: parent.driverSessionId } : {}),
          sessionId: current.sessionId,
          settled: isSettled,
          ...(current.state === 'idle' && current.subagentTiming?.lastTurnCompleted === false
            ? { stopReason: 'cancelled' }
            : {}),
        },
      )

      const latestTracked = this.trackedSessions.get(current.sessionId)
      if (!latestTracked) return 0

      let firstKnownTs: number | undefined
      for (const entry of rawTranscriptEntries) {
        if (typeof entry.timestampMs === 'number' && Number.isFinite(entry.timestampMs)) {
          firstKnownTs = entry.timestampMs
          break
        }
      }
      let runningTs: number | undefined
      const transcriptEntries: AgySubagentTranscriptEntry[] = rawTranscriptEntries.map((entry) => {
        const normalizedEv =
          entry.event.kind === 'tool_call'
            ? {
                ...entry.event,
                tool: slimToolCallSnapshot(entry.event.tool as AcpEnrichedToolCallSnapshot, {
                  maxOutputBytes: this.maxToolOutputBytes,
                  deduplicate: true,
                }),
              }
            : entry.event
        if (typeof entry.timestampMs === 'number' && Number.isFinite(entry.timestampMs)) {
          runningTs = entry.timestampMs
          return normalizedEv === entry.event
            ? entry
            : { event: normalizedEv, timestampMs: entry.timestampMs }
        }
        const resolvedTs = runningTs ?? firstKnownTs
        return resolvedTs !== undefined
          ? { event: normalizedEv, timestampMs: resolvedTs }
          : normalizedEv === entry.event
            ? entry
            : { event: normalizedEv }
      })

      const { toAppend, emittedCounts } = diffHydratedTranscriptEvents(
        latestTracked,
        state,
        transcriptEntries,
        this.maxToolOutputBytes,
      )
      const nowTs = this.now()
      const isSettledNow = latestTracked.state === 'idle' || latestTracked.state === 'error'
      const fallbackTs = isSettledNow
        ? latestTracked.lastActivityMs || latestTracked.createdAtMs || nowTs
        : nowTs
      let usageUpdated = false
      let maxAppendedTs: number | undefined
      for (const entry of toAppend) {
        const ev = entry.event
        if (ev.kind === 'terminal_output') continue
        const eventTs =
          typeof entry.timestampMs === 'number' && Number.isFinite(entry.timestampMs)
            ? entry.timestampMs
            : fallbackTs
        if (maxAppendedTs === undefined || eventTs > maxAppendedTs) {
          maxAppendedTs = eventTs
        }
        if (ev.kind === 'usage') {
          latestTracked.usage = mergeUsageSnapshots(latestTracked.usage ?? {}, ev.usage)
          usageUpdated = true
        }
        this.appendTrackedEvent(latestTracked, ev, eventTs, false)
      }
      if (maxAppendedTs !== undefined) {
        latestTracked.lastActivityMs = Math.max(latestTracked.lastActivityMs, maxAppendedTs)
      }
      if (usageUpdated && latestTracked.usage) {
        const latestParent = latestTracked.parentSessionId
          ? this.trackedSessions.get(latestTracked.parentSessionId)
          : parent
        const resolvedContextWindow = this.resolveAgyContextWindowTokens(
          latestTracked.model,
          latestTracked.usage.contextWindowTokens,
          latestParent,
        )
        if (
          resolvedContextWindow !== undefined &&
          latestTracked.usage.contextWindowTokens === undefined
        ) {
          latestTracked.usage = {
            ...latestTracked.usage,
            contextWindowTokens: resolvedContextWindow,
          }
        }
        const startedAtMs = latestTracked.lastTelemetry?.startedAtMs ?? latestTracked.createdAtMs
        const completedAtMs = Math.max(latestTracked.lastActivityMs, maxAppendedTs ?? 0) || nowTs
        const totalMs =
          latestTracked.lastTelemetry?.totalMs ?? Math.max(0, completedAtMs - startedAtMs)
        latestTracked.lastTelemetry = {
          ...(latestTracked.lastTelemetry ?? {}),
          turnId:
            latestTracked.lastTelemetry?.turnId ?? `agy-subagent-${childDriverSessionId}`,
          sessionId: latestTracked.sessionId,
          startedAtMs,
          completedAtMs,
          totalMs,
          toolCallCount: latestTracked.lastTelemetry?.toolCallCount ?? 0,
          outputChars: latestTracked.lastTelemetry?.outputChars ?? 0,
          usage: latestTracked.usage,
        }
      }

      this.agyChildHydration.set(latestTracked.sessionId, {
        lastHydratedAtMs: nowTs,
        ...(fileInfo ? { lastFileMtimeMs: fileInfo.mtimeMs, lastFileSize: fileInfo.size } : {}),
        settledHydrated: latestTracked.state === 'idle' || latestTracked.state === 'error',
        emittedCounts,
      })

      if (toAppend.length > 0) {
        if (latestTracked.state === 'idle' || latestTracked.state === 'error') {
          this.flushSessionNow(latestTracked)
        } else {
          this.scheduleSessionFlush(latestTracked.sessionId)
        }
      }
      return toAppend.length
    })

    this.agyChildHydrateInFlight.set(tracked.sessionId, run)
    try {
      return await run
    } finally {
      if (this.agyChildHydrateInFlight.get(tracked.sessionId) === run) {
        this.agyChildHydrateInFlight.delete(tracked.sessionId)
      }
    }
  }

  private handleSessionEvent(sessionKey: string, event: NormalizedSessionEvent): void {
    const tracked = this.trackedSessions.get(sessionKey)
    if (!tracked) return
    const ts = this.now()
    let flushImmediately = false

    switch (event.kind) {
      case 'state_update':
        if (tracked.origin === 'subagent') {
          const nextState: AcpTrackedSessionState =
            event.state === 'requires_action'
              ? 'waiting_permission'
              : event.state === 'idle' && (event.stopReason === 'error' || event.error)
                ? 'error'
                : event.state
          tracked.state = nextState
          this.notifyCatalogSessionState(tracked)
          tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, nextState, ts, {
            stopReason: event.stopReason,
          })
          if (nextState === 'idle' || nextState === 'error') {
            flushImmediately = true
            if (this.usesAgyArtifactSidecar(tracked)) {
              void this.refreshSessionArtifacts(tracked.sessionId).catch(() => {})
            }
          }
        } else {
          if (
            event.state === 'running' &&
            event.stopReason === undefined &&
            event.error === undefined &&
            tracked.state === 'running'
          ) {
            let lastStateUpdate: AcpSessionState | undefined
            for (let i = tracked.events.length - 1; i >= 0; i -= 1) {
              const ev = tracked.events[i]?.event
              if (ev?.kind === 'state_update') {
                lastStateUpdate = ev.state
                break
              }
            }
            if (lastStateUpdate === 'running') {
              return
            }
          }
          if (
            event.state === 'idle' &&
            (event.stopReason === 'error' ||
              event.error !== undefined ||
              !this.supervisor.getSession(sessionKey))
          ) {
            this.cancelPendingInteractions(tracked, {
              emitEvents: true,
              note: event.error?.message ?? 'session_ended',
            })
          }
          const hasPendingInteraction =
            tracked.pendingPermissions.size > 0 || tracked.pendingElicitations.size > 0
          if (event.state !== 'running' || !hasPendingInteraction) {
            tracked.state = event.state
            this.notifyCatalogSessionState(tracked)
          }
          if (event.state === 'idle') {
            flushImmediately = true
            if (this.usesAgyBrainSidecar(tracked)) {
              void this.syncAgySubagentsForParent(tracked, { force: true }).catch(() => {})
            }
            if (this.usesAgyArtifactSidecar(tracked)) {
              void this.refreshSessionArtifacts(tracked.sessionId).catch(() => {})
            }
          }
        }
        break
      case 'subagent':
        if (event.childSessionId) {
          this.upsertProtocolSubagentChild(tracked, event, ts)
          flushImmediately = true
        }
        break
      case 'tool_call': {
        if (tracked.origin === 'subagent' && tracked.subagentTiming?.active) {
          tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, tracked.state, ts)
        }
        const attributedEvent = this.attributeToolCallEvent(tracked, event, ts)
        const linkedEvent = this.linkToolCallTerminals(tracked, attributedEvent)
        const enrichedEvent = this.trackMcpTerminalToolCall(tracked, linkedEvent, ts)
        this.appendTrackedEvent(tracked, enrichedEvent, ts)
        if (
          this.usesAgyBrainSidecar(tracked) &&
          this.isSubagentTriggerToolForSession(tracked, enrichedEvent.tool)
        ) {
          void this.syncAgySubagentsForParent(tracked, { force: true }).catch(() => {})
        }
        if (flushImmediately) {
          this.flushSessionNow(tracked)
        } else {
          this.scheduleSessionFlush(sessionKey)
        }
        return
      }
      case 'terminal_output': {
        this.handleTerminalOutputEvent(tracked, event, ts)
        return
      }
      case 'message_chunk':
      case 'thought_chunk':
      case 'session_message':
        if (tracked.origin === 'subagent' && tracked.subagentTiming?.active) {
          tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, tracked.state, ts)
        }
        break
      case 'config_options': {
        const prevModel = tracked.model
        const prevThoughtLevel = tracked.thoughtLevel
        const prevMode = tracked.mode
        const prevConfigJson = JSON.stringify(tracked.configOptions)
        tracked.configOptions = event.options
        this.syncDerivedConfigMeta(tracked)
        const driver = this.getDriver(tracked.driverId)
        if (driver) {
          this.backfillEngineCatalogFromConfigOptions(driver, event.options)
        }
        const desiredModel = optStr(tracked.desiredModel)
        const observedModel = optStr(tracked.model)
        if (
          tracked.applyingConfigCount === 0 &&
          !tracked.reassertingModel &&
          desiredModel &&
          desiredModel.toLowerCase() !== 'default' &&
          observedModel &&
          observedModel.toLowerCase() !== desiredModel.toLowerCase()
        ) {
          console.warn(
            `[metis-acp] unsolicited model change detected for ${tracked.sessionId}: ${desiredModel} -> ${observedModel}`,
          )
          const nowMs = this.now()
          const inCooldown =
            tracked.lastModelReassertAtMs !== undefined &&
            nowMs - tracked.lastModelReassertAtMs < MODEL_DRIFT_REASSERT_COOLDOWN_MS
          if (!inCooldown && driver) {
            tracked.reassertingModel = true
            tracked.lastModelReassertAtMs = nowMs
            const targetThoughtLevel = optStr(prevThoughtLevel) ?? optStr(tracked.thoughtLevel)
            void this.reassertDesiredModel(
              tracked,
              desiredModel,
              observedModel,
              targetThoughtLevel,
              driver,
            )
          } else {
            tracked.desiredModel = observedModel
            this.appendSystemNotice(tracked.sessionId, {
              detail: `引擎将当前会话模型从 ${desiredModel} 切换为 ${observedModel}`,
            })
          }
        }
        if (
          prevModel !== tracked.model ||
          prevThoughtLevel !== tracked.thoughtLevel ||
          prevMode !== tracked.mode ||
          prevConfigJson !== JSON.stringify(tracked.configOptions)
        ) {
          this.eventBus.notifyCatalog(tracked.sessionId)
        }
        flushImmediately = true
        break
      }
      case 'plan': {
        if (event.removed === true) {
          tracked.plan = null
        } else {
          tracked.plan = {
            ...(event.planId ? { planId: event.planId } : {}),
            ...(event.title ? { title: event.title } : {}),
            entries: event.entries.map((entry) => ({
              ...(entry.id ? { id: entry.id } : {}),
              content: entry.content,
              ...(entry.priority ? { priority: entry.priority } : {}),
              status: entry.status,
            })),
            updatedAtMs: ts,
          }
        }
        flushImmediately = true
        break
      }
      case 'elicitation_complete': {
        let matchedKey: string | undefined
        let pending: PendingElicitationEntry | undefined
        if (tracked.pendingElicitations.has(event.elicitationId)) {
          matchedKey = event.elicitationId
          pending = tracked.pendingElicitations.get(event.elicitationId)
        } else {
          for (const [key, entry] of tracked.pendingElicitations.entries()) {
            if (entry.elicitationId === event.elicitationId) {
              matchedKey = key
              pending = entry
              break
            }
          }
        }
        if (matchedKey && pending) {
          tracked.pendingElicitations.delete(matchedKey)
          if (!pending.resolved) {
            pending.resolved = true
            pending.resolve({ action: 'accept' })
          }
          this.restoreTrackedSessionStateAfterAction(tracked, ts)
          this.appendTrackedEvent(
            tracked,
            {
              kind: 'question_resolved',
              sessionId: tracked.sessionId,
              requestId: pending.view.requestId,
              elicitationId: event.elicitationId,
              action: 'accept',
              status: 'completed',
            },
            ts,
          )
        } else {
          this.restoreTrackedSessionStateAfterAction(tracked, ts)
          this.appendTrackedEvent(
            tracked,
            {
              kind: 'question_resolved',
              sessionId: tracked.sessionId,
              requestId: event.elicitationId,
              elicitationId: event.elicitationId,
              status: 'completed',
            },
            ts,
          )
        }
        this.flushSessionNow(tracked)
        return
      }
      case 'available_commands':
        tracked.availableCommands = event.commands
        break
      case 'usage': {
        let nextUsage = mergeUsageSnapshots(tracked.usage, event.usage)
        if (
          nextUsage.contextWindowTokens === undefined &&
          tracked.origin === 'subagent' &&
          tracked.parentSessionId
        ) {
          const parent = this.trackedSessions.get(tracked.parentSessionId)
          if (
            parent?.usage?.contextWindowTokens &&
            tracked.model &&
            parent.model === tracked.model
          ) {
            nextUsage = {
              ...nextUsage,
              contextWindowTokens: parent.usage.contextWindowTokens,
            }
          }
        }
        tracked.usage = nextUsage
        if (tracked.origin === 'subagent') {
          const timing = tracked.subagentTiming
          const activeMs = timing?.active ? Math.max(0, ts - timing.active.since) : 0
          const elapsedMs = timing
            ? timing.settledMs + activeMs
            : Math.max(0, ts - tracked.createdAtMs)
          const totalMs = elapsedMs > 0 ? elapsedMs : (tracked.lastTelemetry?.totalMs ?? 0)
          tracked.lastTelemetry = {
            turnId: tracked.lastTelemetry?.turnId ?? `subagent-usage-${tracked.sessionId}`,
            sessionId: tracked.sessionId,
            startedAtMs: tracked.lastTelemetry?.startedAtMs ?? tracked.createdAtMs,
            completedAtMs: ts,
            ...(tracked.lastTelemetry?.ttftMs !== undefined
              ? { ttftMs: tracked.lastTelemetry.ttftMs }
              : {}),
            totalMs,
            ...(tracked.lastTelemetry?.toolDurationMs !== undefined
              ? { toolDurationMs: tracked.lastTelemetry.toolDurationMs }
              : {}),
            ...(tracked.lastTelemetry?.llmMs !== undefined
              ? { llmMs: tracked.lastTelemetry.llmMs }
              : {}),
            toolCallCount: tracked.lastTelemetry?.toolCallCount ?? 0,
            outputChars: tracked.lastTelemetry?.outputChars ?? 0,
            ...(tracked.lastTelemetry?.estimatedTokPerSec !== undefined
              ? { estimatedTokPerSec: tracked.lastTelemetry.estimatedTokPerSec }
              : {}),
            usage: nextUsage,
          }
        }
        this.appendTrackedEvent(
          tracked,
          {
            kind: 'usage',
            sessionId: tracked.sessionId,
            usage: nextUsage,
          },
          ts,
        )
        this.scheduleSessionFlush(sessionKey)
        return
      }
      case 'notice': {
        const severity = parseMetisNoticeSeverity(event.severity) ?? 'info'
        const title = sanitizeSingleLineText(event.title, MAX_NOTICE_TITLE_CHARS)
        const code = sanitizeSingleLineText(event.code, MAX_NOTICE_CODE_CHARS)
        const rawMessage =
          severity === 'error'
            ? (sanitizeQuotaErrorMessage(event.message) ??
              sanitizeMultilineText(event.message, MAX_NOTICE_MESSAGE_CHARS))
            : sanitizeMultilineText(event.message, MAX_NOTICE_MESSAGE_CHARS)
        const message = rawMessage ?? title ?? ''
        let safeActionUrl: string | undefined
        if (typeof event.actionUrl === 'string' && event.actionUrl.trim().length > 0) {
          const check = sanitizeExternalElicitationUrl(event.actionUrl)
          if (check.safe && check.url) {
            safeActionUrl = check.url
          }
        }
        this.appendTrackedEvent(
          tracked,
          {
            kind: 'notice',
            sessionId: tracked.sessionId,
            severity,
            ...(title ? { title } : {}),
            message,
            ...(code ? { code } : {}),
            ...(safeActionUrl ? { actionUrl: safeActionUrl } : {}),
          },
          ts,
        )
        if (severity === 'error') {
          this.flushSessionNow(tracked)
        } else {
          this.scheduleSessionFlush(sessionKey)
        }
        return
      }
      case 'compaction_summary_chunk': {
        const bufferKey = optStr(event.compactionId) ?? ACTIVE_COMPACTION_BUFFER_KEY
        if (typeof event.text === 'string' && event.text.length > 0) {
          appendCompactionSummaryChunk(tracked.compactionSummaryBuffers, bufferKey, event.text)
        }
        return
      }
      case 'compaction_update': {
        const compactionId = optStr(event.compactionId)
        const bufferKey = compactionId ?? ACTIVE_COMPACTION_BUFFER_KEY
        const status = parseMetisCompactionStatus(event.status) ?? 'started'
        let resolvedSummary: string | undefined
        let sanitizedErrorMessage: string | undefined

        if (status === 'started') {
          tracked.compactionSummaryBuffers.delete(bufferKey)
        } else if (status === 'completed') {
          let buffered = tracked.compactionSummaryBuffers.get(bufferKey)
          tracked.compactionSummaryBuffers.delete(bufferKey)
          if (
            buffered === undefined &&
            compactionId !== undefined &&
            tracked.compactionSummaryBuffers.has(ACTIVE_COMPACTION_BUFFER_KEY)
          ) {
            buffered = tracked.compactionSummaryBuffers.get(ACTIVE_COMPACTION_BUFFER_KEY)
            tracked.compactionSummaryBuffers.delete(ACTIVE_COMPACTION_BUFFER_KEY)
          }
          resolvedSummary = combineCompactionSummaries(buffered, event.summary)
          flushImmediately = true
        } else if (status === 'failed') {
          tracked.compactionSummaryBuffers.delete(bufferKey)
          if (
            compactionId !== undefined &&
            tracked.compactionSummaryBuffers.has(ACTIVE_COMPACTION_BUFFER_KEY)
          ) {
            tracked.compactionSummaryBuffers.delete(ACTIVE_COMPACTION_BUFFER_KEY)
          }
          sanitizedErrorMessage =
            sanitizeQuotaErrorMessage(event.errorMessage) ??
            sanitizeSingleLineText(event.errorMessage, MAX_NOTICE_MESSAGE_CHARS)
          flushImmediately = true
        }

        this.appendTrackedEvent(
          tracked,
          {
            kind: 'compaction_update',
            sessionId: tracked.sessionId,
            ...(compactionId ? { compactionId } : {}),
            status,
            ...(typeof event.beforeTokens === 'number' && Number.isFinite(event.beforeTokens)
              ? { beforeTokens: event.beforeTokens }
              : {}),
            ...(typeof event.afterTokens === 'number' && Number.isFinite(event.afterTokens)
              ? { afterTokens: event.afterTokens }
              : {}),
            ...(resolvedSummary ? { summary: resolvedSummary } : {}),
            ...(sanitizedErrorMessage ? { errorMessage: sanitizedErrorMessage } : {}),
          },
          ts,
        )
        if (flushImmediately) {
          this.flushSessionNow(tracked)
        } else {
          this.scheduleSessionFlush(sessionKey)
        }
        return
      }
      case 'session_info':
        if (event.title) {
          const titleChanged = tracked.title !== event.title
          tracked.title = event.title
          if (tracked.origin === 'subagent' && tracked.parentSessionId) {
            const parent = this.trackedSessions.get(tracked.parentSessionId)
            if (parent && this.upsertParentSubagentChild(parent, tracked)) {
              this.eventBus.notify(parent.sessionId)
              this.scheduleSessionFlush(parent.sessionId)
            }
          }
          if (titleChanged) {
            this.eventBus.notifyCatalog(tracked.sessionId)
          }
          flushImmediately = true
        }
        break
      case 'quota_update': {
        const cache = this.ensureCache(tracked.driverId)
        cache.quota = event.snapshot
        cache.quotaFetchedAtMs = ts
        cache.quotaStatus = 'ok'
        cache.quotaSource = event.snapshot.source
        cache.quotaErrorCode = undefined
        cache.quotaErrorMessage = undefined
        this.quotaRevision += 1
        const driver = this.getDriver(tracked.driverId)
        const enrichedEvent: AcpBroadcastQuotaUpdateEvent = {
          kind: 'quota_update',
          snapshot: event.snapshot,
          driverId: tracked.driverId,
          displayName:
            driver?.displayName ??
            event.snapshot.displayName ??
            tracked.driverName ??
            tracked.driverId,
          fetchedAt: ts,
          ...(cache.tier ? { tier: cache.tier } : {}),
        }
        this.appendTrackedEvent(tracked, enrichedEvent, ts)
        this.scheduleSessionFlush(sessionKey)
        return
      }
      case 'ineligible_detected': {
        const cache = this.ensureCache(tracked.driverId)
        cache.status = 'ineligible'
        cache.reason = event.reason
        cache.verificationUrl = event.verificationUrl
        break
      }
      case 'cursor_update': {
        const cursorId = optStr(event.cursorId)
        if (!cursorId) return
        tracked.latestCursorId = cursorId
        this.appendTrackedEvent(
          tracked,
          {
            ...event,
            sessionId: tracked.sessionId,
            cursorId,
          },
          ts,
        )
        this.flushSessionNow(tracked)
        return
      }
    }

    this.appendTrackedEvent(tracked, event, ts)
    if (flushImmediately) {
      this.flushSessionNow(tracked)
    } else {
      this.scheduleSessionFlush(sessionKey)
    }
  }

  private resolveChildMetisSessionId(parent: TrackedSession, rawChildDriverId: string): string {
    const trimmed = rawChildDriverId.trim()
    if (this.trackedSessions.has(trimmed)) {
      return trimmed
    }
    for (const candidate of this.trackedSessions.values()) {
      if (candidate.parentSessionId === parent.sessionId && candidate.driverSessionId === trimmed) {
        return candidate.sessionId
      }
    }
    if (trimmed.startsWith('acp-')) {
      return trimmed
    }
    const driverBased = makeAcpSubagentSessionId(parent.driverId, trimmed)
    if (this.trackedSessions.has(driverBased)) {
      return driverBased
    }
    if (this.usesAgyBrainSidecar(parent) && parent.driverId !== 'agy') {
      const agyBased = makeAcpSubagentSessionId('agy', trimmed)
      if (this.trackedSessions.has(agyBased)) {
        return agyBased
      }
    }
    return driverBased
  }

  private correlateAgyDelegationTools(
    parent: TrackedSession,
    snapshots: readonly AgySubagentSnapshot[],
    ts: number,
  ): boolean {
    if (snapshots.length === 0 || parent.events.length === 0) return false

    const latestByToolCallId = new Map<string, AcpEnrichedToolCallSnapshot>()
    for (const env of parent.events) {
      if (env.event.kind !== 'tool_call') continue
      const existing = latestByToolCallId.get(env.event.tool.toolCallId)
      latestByToolCallId.set(
        env.event.tool.toolCallId,
        existing ? mergeToolCallSnapshots(existing, env.event.tool) : env.event.tool,
      )
    }

    const alreadyLinkedChildren = new Set<string>()
    const unlinkedDelegations: AcpEnrichedToolCallSnapshot[] = []
    for (const tool of latestByToolCallId.values()) {
      if (tool.originChildSessionId || tool.originChildDriverSessionId) continue
      if (tool.delegatedChildSessionId) {
        alreadyLinkedChildren.add(tool.delegatedChildSessionId)
        continue
      }
      const isDelegation =
        tool.isSubagentTool === true ||
        isSubagentDelegationToolName(tool.name) ||
        tool.kind?.toLowerCase() === 'subagent'
      if (isDelegation) {
        unlinkedDelegations.push(tool)
      }
    }
    if (unlinkedDelegations.length === 0) return false

    const unmatchedChildren = snapshots
      .map((snap) => ({
        snap,
        childSessionId: makeAcpSubagentSessionId('agy', snap.childDriverSessionId),
      }))
      .filter((entry) => !alreadyLinkedChildren.has(entry.childSessionId))
    if (unmatchedChildren.length === 0) return false

    let updated = false
    const matchedToolIds = new Set<string>()
    const matchedChildIds = new Set<string>()

    // Pass 1: Direct UUID match in tool output / textContent.
    for (const tool of unlinkedDelegations) {
      const extracted = extractDelegatedChildIdFromToolOutput(tool, parent.driverSessionId)
      if (!extracted) continue
      const match = unmatchedChildren.find(
        (c) =>
          !matchedChildIds.has(c.childSessionId) &&
          (c.snap.childDriverSessionId.toLowerCase() === extracted.toLowerCase() ||
            c.childSessionId.toLowerCase() === extracted.toLowerCase()),
      )
      if (!match) continue
      matchedToolIds.add(tool.toolCallId)
      matchedChildIds.add(match.childSessionId)
      this.appendTrackedEvent(
        parent,
        {
          kind: 'tool_call',
          sessionId: parent.sessionId,
          tool: {
            ...tool,
            isSubagentTool: true,
            delegatedChildSessionId: match.childSessionId,
          },
        },
        ts,
      )
      updated = true
    }

    // Pass 2: Unambiguous 1-to-1 correlation by Role (+ optional TypeName) in rawInput.
    const remainingTools = unlinkedDelegations.filter((t) => !matchedToolIds.has(t.toolCallId))
    const remainingChildren = unmatchedChildren.filter((c) => !matchedChildIds.has(c.childSessionId))
    for (const childEntry of remainingChildren) {
      const snapRole = childEntry.snap.role?.trim().toLowerCase()
      const snapType = childEntry.snap.typeName?.trim().toLowerCase()
      if (!snapRole) continue
      const sameRoleChildren = remainingChildren.filter(
        (c) =>
          !matchedChildIds.has(c.childSessionId) &&
          c.snap.role?.trim().toLowerCase() === snapRole &&
          (!snapType || !c.snap.typeName || c.snap.typeName.trim().toLowerCase() === snapType),
      )
      if (sameRoleChildren.length !== 1) continue

      const matchingTools = remainingTools.filter((tool) => {
        if (matchedToolIds.has(tool.toolCallId)) return false
        if (!isRec(tool.rawInput)) return false
        const inputRole = (optStr(tool.rawInput.Role) ?? optStr(tool.rawInput.role))?.toLowerCase()
        if (!inputRole || inputRole !== snapRole) return false
        const inputType = (
          optStr(tool.rawInput.TypeName) ??
          optStr(tool.rawInput.typeName) ??
          optStr(tool.rawInput.subagent_type)
        )?.toLowerCase()
        if (inputType && snapType && inputType !== snapType) return false
        return true
      })
      if (matchingTools.length !== 1) continue

      const targetTool = matchingTools[0]!
      matchedToolIds.add(targetTool.toolCallId)
      matchedChildIds.add(childEntry.childSessionId)
      this.appendTrackedEvent(
        parent,
        {
          kind: 'tool_call',
          sessionId: parent.sessionId,
          tool: {
            ...targetTool,
            isSubagentTool: true,
            delegatedChildSessionId: childEntry.childSessionId,
          },
        },
        ts,
      )
      updated = true
    }

    return updated
  }

  private attributeToolCallEvent(
    tracked: TrackedSession,
    event: Extract<NormalizedSessionEvent, { readonly kind: 'tool_call' }>,
    ts: number,
  ): AcpToolCallSessionEvent {
    const tool = event.tool
    const uuidPrefixMatch = UUID_PREFIXED_TOOL_CALL_RE.exec(tool.toolCallId)
    const rawOriginDriverId =
      optStr(tool.originChildDriverSessionId) ?? (uuidPrefixMatch ? uuidPrefixMatch[1] : undefined)

    let effectiveTool: AcpEnrichedToolCallSnapshot = tool

    // On a session's own stream (parent or child), a UUID prefix matching the session's
    // own driverSessionId is NOT a leaked child tool — strip it and continue to normal
    // delegation attribution below.
    const isOwnDriverPrefix = Boolean(
      rawOriginDriverId &&
        tracked.driverSessionId &&
        rawOriginDriverId.toLowerCase() === tracked.driverSessionId.toLowerCase(),
    )
    if (isOwnDriverPrefix) {
      const { originChildDriverSessionId: _dropped, ...rest } = tool
      effectiveTool = rest
    } else if (rawOriginDriverId) {
      // Child-originated tool call leaked onto a parent stream: preserve explicit
      // originChildDriverSessionId + resolved Metis originChildSessionId, force
      // isSubagentTool: false, and never attach delegatedChildSessionId.
      const originChildSessionId = this.resolveChildMetisSessionId(tracked, rawOriginDriverId)
      const child = this.trackedSessions.get(originChildSessionId)
      if (child && child.origin === 'subagent') {
        child.lastActivityMs = Math.max(child.lastActivityMs, ts)
        if (child.subagentTiming?.active) {
          child.subagentTiming = updateSubagentTiming(child.subagentTiming, child.state, ts)
        }
      }
      return {
        ...event,
        tool: {
          ...tool,
          originChildDriverSessionId: rawOriginDriverId,
          originChildSessionId,
          isSubagentTool: false,
        },
      }
    }

    // Genuine parent delegation tool via referencedSessionIds or output conversationId.
    const knownMcpServers = normalizeMcpServerNames([
      ...(tracked.mcpServerNames ?? []),
      ...(tracked.inlineMcpServers?.map((s) => s.name) ?? []),
      ...BUILTIN_KNOWN_MCP_SERVERS,
    ])
    const parsedMcp = parseMcpToolCall({
      name: effectiveTool.name,
      rawInput: effectiveTool.rawInput,
      knownMcpServers,
      ...(tracked.driverId === 'agy' && tracked.attachedBuiltinMcpServers?.length
        ? { hashedBuiltinMcpServers: tracked.attachedBuiltinMcpServers }
        : {}),
    })
    let parsedMcpToolLower = parsedMcp.mcpTool?.trim().toLowerCase()
    let isMetisDelegationMcp = Boolean(
      isMetisAgentsMcpServer(parsedMcp.mcpServer) &&
        (parsedMcpToolLower === 'agent_spawn' || parsedMcpToolLower === 'agent_send'),
    )
    let isMetisManagementMcp = Boolean(
      isMetisAgentsMcpServer(parsedMcp.mcpServer) &&
        (parsedMcpToolLower === 'agent_status' || parsedMcpToolLower === 'agent_cancel'),
    )
    let isManagementTool =
      isMetisManagementMcp || isSubagentManagementToolName(effectiveTool.name)
    let isBareMetisDelegation = Boolean(
      isMetisDelegationMcp ||
        (effectiveTool.name &&
          /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(effectiveTool.name.trim())),
    )

    let isDelegationTool =
      !isManagementTool &&
      (effectiveTool.isSubagentTool === true ||
        isMetisDelegationMcp ||
        isSubagentDelegationToolName(effectiveTool.name) ||
        effectiveTool.kind?.toLowerCase() === 'subagent')
    if (!effectiveTool.name || (parsedMcp.isLazyCall && !parsedMcp.mcpServer)) {
      for (let i = tracked.events.length - 1; i >= 0; i -= 1) {
        const prevEv = tracked.events[i]?.event
        if (prevEv?.kind === 'tool_call' && prevEv.tool.toolCallId === effectiveTool.toolCallId) {
          if (prevEv.tool.name) {
            const prevParsedMcp = parseMcpToolCall({
              name: prevEv.tool.name,
              rawInput: prevEv.tool.rawInput,
              knownMcpServers,
              ...(tracked.driverId === 'agy' && tracked.attachedBuiltinMcpServers?.length
                ? { hashedBuiltinMcpServers: tracked.attachedBuiltinMcpServers }
                : {}),
            })
            const prevMcpToolLower = prevParsedMcp.mcpTool?.trim().toLowerCase()
            if (prevMcpToolLower && !parsedMcpToolLower) {
              parsedMcpToolLower = prevMcpToolLower
            }
            if (
              isMetisAgentsMcpServer(prevParsedMcp.mcpServer) &&
              (prevMcpToolLower === 'agent_status' || prevMcpToolLower === 'agent_cancel')
            ) {
              isMetisManagementMcp = true
              isManagementTool = true
            } else if (isSubagentManagementToolName(prevEv.tool.name)) {
              isManagementTool = true
            }
            if (
              !isManagementTool &&
              ((isMetisAgentsMcpServer(prevParsedMcp.mcpServer) &&
                (prevMcpToolLower === 'agent_spawn' || prevMcpToolLower === 'agent_send')) ||
                /(?:^|[:/._-])(agent_spawn|agent_send)$/i.test(prevEv.tool.name.trim()))
            ) {
              isMetisDelegationMcp = true
              isBareMetisDelegation = true
            }
          }
          if (
            !isManagementTool &&
            (prevEv.tool.isSubagentTool === true ||
              isSubagentDelegationToolName(prevEv.tool.name) ||
              prevEv.tool.kind?.toLowerCase() === 'subagent')
          ) {
            isDelegationTool = true
          }
          break
        }
      }
    }

    if (isManagementTool) {
      if (
        effectiveTool.isSubagentTool === true ||
        effectiveTool.delegatedChildSessionId !== undefined
      ) {
        const {
          isSubagentTool: _clearedSubagent,
          delegatedChildSessionId: _clearedDelegated,
          ...restTool
        } = effectiveTool
        return {
          ...event,
          tool: restTool,
        }
      }
      return effectiveTool !== tool ? { ...event, tool: effectiveTool } : event
    }

    const firstRef = effectiveTool.referencedSessionIds?.find(
      (id) =>
        id.trim().length > 0 &&
        (!tracked.driverSessionId ||
          id.trim().toLowerCase() !== tracked.driverSessionId.toLowerCase()),
    )
    const outputChildId = isDelegationTool
      ? extractDelegatedChildIdFromToolOutput(effectiveTool, tracked.driverSessionId)
      : undefined
    const inputChildId =
      isDelegationTool &&
      (parsedMcpToolLower === 'agent_send' ||
        (effectiveTool.name && /(?:^|[:/._-])agent_send$/i.test(effectiveTool.name.trim())))
        ? extractDelegatedChildIdFromValue(
            parsedMcp.isLazyCall ? parsedMcp.unwrappedInput : effectiveTool.rawInput,
            tracked.driverSessionId,
          )
        : undefined
    const delegatedRawId = firstRef ?? outputChildId ?? inputChildId

    if (delegatedRawId) {
      const delegatedChildSessionId = isBareMetisDelegation
        ? delegatedRawId.trim()
        : this.resolveChildMetisSessionId(tracked, delegatedRawId)
      return {
        ...event,
        tool: {
          ...effectiveTool,
          isSubagentTool: true,
          delegatedChildSessionId,
        },
      }
    }

    if (isBareMetisDelegation && effectiveTool.isSubagentTool !== true) {
      return {
        ...event,
        tool: {
          ...effectiveTool,
          isSubagentTool: true,
        },
      }
    }

    if (effectiveTool !== tool) {
      return {
        ...event,
        tool: effectiveTool,
      }
    }

    return event
  }

  private linkToolCallTerminals(
    tracked: TrackedSession,
    event: AcpToolCallSessionEvent,
  ): AcpToolCallSessionEvent {
    const tool = event.tool
    if (tool.terminalIds && tool.terminalIds.length > 0) {
      for (const tid of tool.terminalIds) {
        tracked.terminalToToolCallId.delete(tid)
        tracked.terminalToToolCallId.set(tid, tool.toolCallId)
      }
      while (tracked.terminalToToolCallId.size > MAX_TRACKED_TERMINALS_PER_SESSION) {
        const oldest = tracked.terminalToToolCallId.keys().next().value
        if (oldest === undefined) break
        tracked.terminalToToolCallId.delete(oldest)
      }
    }

    const linkedTerminalIds: string[] = []
    if (tool.terminalIds && tool.terminalIds.length > 0) {
      linkedTerminalIds.push(...tool.terminalIds)
    } else {
      for (const [tid, mappedCallId] of tracked.terminalToToolCallId.entries()) {
        if (mappedCallId === tool.toolCallId) {
          linkedTerminalIds.push(tid)
        }
      }
    }
    if (linkedTerminalIds.length === 0) {
      return event
    }

    let latestSnap: TrackedTerminalOutputSnapshot | undefined
    for (let i = linkedTerminalIds.length - 1; i >= 0; i -= 1) {
      const snap = tracked.latestTerminalOutputs.get(linkedTerminalIds[i]!)
      if (snap) {
        latestSnap = snap
        break
      }
    }

    const isTerminalStatus =
      tool.status === 'completed' || tool.status === 'failed' || tool.status === 'cancelled'
    const streaming = isTerminalStatus
      ? false
      : latestSnap?.exitStatus !== undefined
        ? false
        : true
    const exitCode =
      tool.exitCode !== undefined
        ? tool.exitCode
        : latestSnap?.exitStatus?.exitCode !== undefined &&
            latestSnap.exitStatus.exitCode !== null
          ? latestSnap.exitStatus.exitCode
          : undefined
    const textContent =
      tool.textContent !== undefined
        ? tool.textContent
        : latestSnap && latestSnap.output.length > 0
          ? latestSnap.output
          : undefined
    const truncated =
      tool.truncated !== undefined ? tool.truncated : latestSnap?.truncated ? true : undefined

    return {
      ...event,
      tool: {
        ...tool,
        terminalIds: linkedTerminalIds,
        streaming,
        ...(textContent !== undefined ? { textContent } : {}),
        ...(truncated !== undefined ? { truncated } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    }
  }

  private handleTerminalOutputEvent(
    tracked: TrackedSession,
    event: Extract<NormalizedSessionEvent, { readonly kind: 'terminal_output' }>,
    ts: number,
  ): void {
    let target = tracked
    if (!target.terminalToToolCallId.has(event.terminalId) && target.subagentChildren) {
      for (const childRef of target.subagentChildren) {
        const child = this.trackedSessions.get(childRef.id)
        if (child?.terminalToToolCallId.has(event.terminalId)) {
          target = child
          break
        }
      }
    }

    target.latestTerminalOutputs.delete(event.terminalId)
    target.latestTerminalOutputs.set(event.terminalId, {
      output: event.output,
      truncated: event.truncated,
      ...(event.exitStatus !== undefined ? { exitStatus: event.exitStatus } : {}),
    })
    while (target.latestTerminalOutputs.size > MAX_TRACKED_TERMINALS_PER_SESSION) {
      const oldest = target.latestTerminalOutputs.keys().next().value
      if (oldest === undefined) break
      target.latestTerminalOutputs.delete(oldest)
    }

    const toolCallId = target.terminalToToolCallId.get(event.terminalId)
    if (!toolCallId) return

    let existingEvent: AcpToolCallSessionEvent | undefined
    for (let i = target.events.length - 1; i >= 0; i -= 1) {
      const ev = target.events[i]?.event
      if (ev?.kind === 'tool_call' && ev.tool.toolCallId === toolCallId) {
        existingEvent = ev
        break
      }
    }
    if (!existingEvent) return

    const prevTool = existingEvent.tool
    const isTerminalStatus =
      prevTool.status === 'completed' ||
      prevTool.status === 'failed' ||
      prevTool.status === 'cancelled'
    const nextExitCode =
      event.exitStatus?.exitCode !== undefined && event.exitStatus.exitCode !== null
        ? event.exitStatus.exitCode
        : prevTool.exitCode
    const nextStreaming = isTerminalStatus ? false : event.exitStatus === undefined
    const nextTruncated = event.truncated ? true : prevTool.truncated

    const prevOutputText =
      prevTool.textContent ?? (typeof prevTool.rawOutput === 'string' ? prevTool.rawOutput : undefined)
    if (
      prevOutputText === event.output &&
      prevTool.streaming === nextStreaming &&
      prevTool.exitCode === nextExitCode &&
      prevTool.truncated === nextTruncated
    ) {
      return
    }

    const updatedTool: AcpEnrichedToolCallSnapshot = {
      ...prevTool,
      textContent: event.output,
      streaming: nextStreaming,
      ...(nextTruncated !== undefined ? { truncated: nextTruncated } : {}),
      ...(nextExitCode !== undefined ? { exitCode: nextExitCode } : {}),
    }

    this.appendTrackedEvent(
      target,
      {
        kind: 'tool_call',
        sessionId: existingEvent.sessionId,
        tool: updatedTool,
      },
      ts,
    )
    this.scheduleSessionFlush(target.sessionId)
  }

  private enrichPermissionRequestFromTrackedToolCall(
    tracked: TrackedSession,
    req: AcpPermissionRequest,
  ): AcpPermissionRequest {
    const toolCallId = optStr(req.toolCallId)
    if (!toolCallId) return req
    let priorTool: AcpEnrichedToolCallSnapshot | undefined
    for (let i = tracked.events.length - 1; i >= 0; i -= 1) {
      const ev = tracked.events[i]?.event
      if (ev?.kind === 'tool_call' && ev.tool.toolCallId === toolCallId) {
        priorTool = ev.tool
        break
      }
    }
    if (!priorTool) return req
    const raw = isRec(req.raw) ? req.raw : {}
    const rawToolCall = isRec(raw.toolCall) ? raw.toolCall : {}
    const resolvedToolName =
      optStr(req.toolName) ?? optStr(rawToolCall.name) ?? optStr(priorTool.name)
    const resolvedTitle =
      optStr(req.title) ?? optStr(rawToolCall.title) ?? optStr(priorTool.title)
    const resolvedToolKind =
      optStr(req.toolKind) ?? optStr(rawToolCall.kind) ?? optStr(priorTool.kind)
    const priorMeta = isRec(priorTool._meta) ? priorTool._meta : undefined
    const rawToolCallMeta = isRec(rawToolCall._meta) ? rawToolCall._meta : undefined
    const mergedToolCall: Record<string, unknown> = {
      ...rawToolCall,
      ...(optStr(rawToolCall.name) === undefined && optStr(priorTool.name) !== undefined
        ? { name: optStr(priorTool.name) }
        : {}),
      ...(optStr(rawToolCall.title) === undefined && optStr(priorTool.title) !== undefined
        ? { title: optStr(priorTool.title) }
        : {}),
      ...(optStr(rawToolCall.kind) === undefined && optStr(priorTool.kind) !== undefined
        ? { kind: optStr(priorTool.kind) }
        : {}),
      ...(rawToolCall.rawInput === undefined &&
      raw.rawInput === undefined &&
      priorTool.rawInput !== undefined
        ? { rawInput: priorTool.rawInput }
        : {}),
      ...(priorMeta
        ? {
            _meta: rawToolCallMeta ? { ...priorMeta, ...rawToolCallMeta } : priorMeta,
          }
        : {}),
    }
    return {
      ...req,
      ...(resolvedToolName ? { toolName: resolvedToolName } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(resolvedToolKind ? { toolKind: resolvedToolKind } : {}),
      raw: {
        ...raw,
        toolCall: mergedToolCall,
      },
    }
  }

  private handlePermissionRequest(
    sessionKey: string,
    req: AcpPermissionRequest,
  ): Promise<AcpPermissionResponse> {
    const tracked = this.trackedSessions.get(sessionKey)
    if (!tracked) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    const effectiveReq = this.enrichPermissionRequestFromTrackedToolCall(tracked, req)
    const knownMcpServers = normalizeMcpServerNames([
      ...(tracked.mcpServerNames ?? []),
      ...(tracked.inlineMcpServers?.map((s) => s.name) ?? []),
      ...BUILTIN_KNOWN_MCP_SERVERS,
    ])
    const hashedBuiltinMcpServers = this.getHashedBuiltinMcpServers(tracked)
    const mcpParseOpts = {
      knownMcpServers,
      ...(hashedBuiltinMcpServers ? { hashedBuiltinMcpServers } : {}),
    }
    const parsedMcp = parseAcpPermissionMcpCall(effectiveReq, mcpParseOpts)
    const isMetisSkillsCall = isMetisSkillsMcpServer(parsedMcp.mcpServer)
    const actionClass = classifyAcpPermissionRequest(effectiveReq, mcpParseOpts)
    // Never derive a legacy session grantKey for metis-skills calls (`skill_run` / `skill_load`),
    // so rememberSession=true can never silently bypass per-script trust verification or leak shell grants.
    const grantKey = isMetisSkillsCall
      ? undefined
      : permissionGrantKeyForRequest(
          effectiveReq,
          knownMcpServers,
          actionClass,
          hashedBuiltinMcpServers,
        )

    const boundRoleId =
      tracked.roleId ?? this.sessionPolicyRegistry?.getSessionBinding(sessionKey)?.roleId
    const boundRole = boundRoleId ? this.roleRegistry?.getRole(boundRoleId) : undefined

    let decision: 'allow' | 'ask' | 'ask_strict' | 'deny'
    let evalCapability: MetisCapabilityId | undefined
    let evalReason: string | undefined
    let evalScopeKey: string | undefined
    let evalGrantMatch: MetisPermissionRuleMatch | undefined
    const roleManaged = boundRole !== undefined

    if (boundRole) {
      const evalReq = buildPermissionEvalRequestFromAcp(effectiveReq, {
        cwd: tracked.cwd,
        ...mcpParseOpts,
      })
      evalCapability = evalReq.capability
      const hasSimpleWildcard = (v: string): boolean => v.includes('*') || v.includes('?')
      const skipSessionGrant = isMetisSkillsCall || isMetisSkillsMcpServer(evalReq.mcpServer)
      if (!skipSessionGrant) {
        if (evalReq.capability === 'terminal.exec' && evalReq.command) {
          evalScopeKey = `terminal.exec:${evalReq.command}`
          evalGrantMatch = { commands: [escapeCommandPatternLiteral(evalReq.command)] }
        } else if (evalReq.capability === 'fs.write') {
          if (evalReq.inWorkspace === true) {
            evalScopeKey = 'fs.write:workspace'
            evalGrantMatch = { scope: 'workspace' }
          } else if (evalReq.path) {
            evalScopeKey = `fs.write:${evalReq.path}`
            evalGrantMatch = { paths: [escapeGlobLiteral(evalReq.path)] }
          }
        } else if (evalReq.capability === 'fs.read' && evalReq.path) {
          evalScopeKey = `fs.read:${evalReq.path}`
          evalGrantMatch = { paths: [escapeGlobLiteral(evalReq.path)] }
        } else if (evalReq.capability === 'search.code' && evalReq.path) {
          evalScopeKey = `search.code:${evalReq.path}`
          evalGrantMatch = { paths: [escapeGlobLiteral(evalReq.path)] }
        } else if (
          (evalReq.capability.startsWith('mcp:') ||
            evalReq.capability === 'work.read' ||
            evalReq.capability === 'work.signal') &&
          evalReq.mcpServer &&
          evalReq.mcpTool &&
          !hasSimpleWildcard(evalReq.mcpServer) &&
          !hasSimpleWildcard(evalReq.mcpTool)
        ) {
          evalScopeKey = `mcp:${evalReq.mcpServer}/${evalReq.mcpTool}`
          evalGrantMatch = {
            mcpServers: [evalReq.mcpServer],
            mcpTools: [evalReq.mcpTool],
          }
        } else if (
          evalReq.capability === 'agents.delegate' &&
          evalReq.targetRole &&
          !hasSimpleWildcard(evalReq.targetRole)
        ) {
          evalScopeKey = `agents.delegate:${evalReq.targetRole}`
          evalGrantMatch = { roles: [evalReq.targetRole] }
        } else if (
          evalReq.capability === 'web.search' &&
          evalReq.domain &&
          !hasSimpleWildcard(evalReq.domain)
        ) {
          evalScopeKey = `web.search:${evalReq.domain}`
          evalGrantMatch = { domains: [evalReq.domain] }
        } else if (
          evalReq.capability === 'work.mutate' &&
          evalReq.workOp &&
          !hasSimpleWildcard(evalReq.workOp)
        ) {
          evalScopeKey = `work.mutate:${evalReq.workOp}`
          evalGrantMatch = { workOps: [evalReq.workOp] }
        } else if (
          evalReq.capability === 'metis.config' &&
          evalReq.configOp &&
          !hasSimpleWildcard(evalReq.configOp)
        ) {
          evalScopeKey = `metis.config:${evalReq.configOp}`
          evalGrantMatch = { configOps: [evalReq.configOp] }
        }
      }
      // If none of the specific scopes above matched (or call targets metis-skills), leave
      // evalGrantMatch undefined so respondPermission({ rememberSession: true }) records no grant.
      if (tracked.origin === 'sidecar') {
        decision = 'deny'
        evalReason = 'Sidecar session operates in strict zero-tool read-only mode'
      } else {
        const evalResult =
          this.sessionPolicyRegistry?.evaluateSessionTool(sessionKey, evalReq) ??
          evaluateAcpRolePermission({
            role: boundRole,
            req: effectiveReq,
            cwd: tracked.cwd,
            ...mcpParseOpts,
            ...(this.roleRegistry ? { globalBaseline: this.roleRegistry.getGlobalBaseline() } : {}),
            ...(tracked.onAsk ? { onAskOverride: tracked.onAsk } : {}),
          }).result
        decision = evalResult.effectiveDecision
        evalReason = evalResult.reason
        // When sessionPolicyRegistry is absent, fall back to legacy in-memory grants for non-strict `ask`.
        if (
          !this.sessionPolicyRegistry &&
          decision === 'ask' &&
          grantKey &&
          this.hasSessionPermissionGrant(tracked, grantKey)
        ) {
          decision = 'allow'
        }
      }
    } else if (tracked.origin === 'sidecar') {
      decision = 'deny'
      evalReason = 'Sidecar session operates in strict zero-tool read-only mode'
    } else {
      decision = decideAcpPermission(this.resolvePermissionMode(tracked), actionClass)
      if (decision === 'ask' && grantKey && this.hasSessionPermissionGrant(tracked, grantKey)) {
        decision = 'allow'
      }
    }

    const isConfigPropose =
      isMetisConfigMcpServer(parsedMcp.mcpServer) &&
      parsedMcp.mcpTool?.trim().toLowerCase() === 'config_propose'

    let configProposePreview: MetisConfigProposePreview | undefined
    if (isConfigPropose && decision !== 'deny') {
      if (this.metisConfigService) {
        let proposeArgs: Record<string, unknown> | undefined
        if (parsedMcp.isLazyCall) {
          proposeArgs = stripMcpSyntheticInputKeys(parsedMcp.unwrappedInput)
        } else {
          const rawObj = isRec(effectiveReq.raw) ? effectiveReq.raw : {}
          const toolCallObj = isRec(rawObj.toolCall) ? rawObj.toolCall : {}
          const rawInputVal =
            toolCallObj.rawInput !== undefined
              ? toolCallObj.rawInput
              : rawObj.rawInput !== undefined
                ? rawObj.rawInput
                : undefined
          proposeArgs = stripMcpSyntheticInputKeys(extractRawInputRecordForTicket(rawInputVal))
        }
        configProposePreview = this.metisConfigService.previewPropose(
          proposeArgs ?? {},
          tracked.cwd ? { cwd: tracked.cwd } : undefined,
        )
        if (configProposePreview.valid === false) {
          const optionId = pickRejectPermissionOption(req.options)
          return Promise.resolve(
            optionId
              ? { outcome: { outcome: 'selected', optionId } }
              : { outcome: { outcome: 'cancelled' } },
          )
        }
      }
      // Immutable floor: `metis-config/config_propose` must NEVER auto-approve.
      decision = 'ask_strict'
    }

    const isAskUserRequest =
      (evalCapability ??
        buildPermissionEvalRequestFromAcp(effectiveReq, {
          cwd: tracked.cwd,
          ...mcpParseOpts,
        }).capability) === 'ui.ask_user'

    // Invariant I-6: NEVER auto-select the first answer option when `ui.ask_user` arrives via
    // `session/request_permission` with user answer choices instead of a binary allow/reject gate.
    if (
      isAskUserRequest &&
      decision !== 'deny' &&
      req.options.length > 0 &&
      !isStandardBinaryPermissionOptions(req.options, effectiveReq)
    ) {
      return this.bridgeAskUserPermissionToElicitation(tracked, sessionKey, req, effectiveReq)
    }

    // NEVER mint an approval ticket when policy auto-allows (`decision === 'allow'`).
    // If the tool call is genuinely allowed under current policy, `createInternalCapabilityAuthorizer`
    // evaluates `'allow'` directly without needing a ticket.
    if (decision === 'allow' && !isConfigPropose) {
      const optionId = pickAllowPermissionOption(req.options)
      if (optionId) {
        return Promise.resolve({ outcome: { outcome: 'selected', optionId } })
      }
    } else if (decision === 'deny') {
      const optionId = pickRejectPermissionOption(req.options)
      return Promise.resolve(
        optionId
          ? { outcome: { outcome: 'selected', optionId } }
          : { outcome: { outcome: 'cancelled' } },
      )
    }

    const capabilityTicket = extractCapabilityApprovalTicket(
      effectiveReq,
      knownMcpServers,
      hashedBuiltinMcpServers,
    )

    const policyDecision: ApprovalTicketLevel =
      decision === 'ask_strict' || isConfigPropose || configProposePreview !== undefined
        ? 'ask_strict'
        : 'ask'
    const isStrict = policyDecision === 'ask_strict'
    const ts = this.now()
    const requestId = randomUUID()
    let resolvedTitle = optStr(configProposePreview?.targetLabel) ?? optStr(effectiveReq.title)
    const isGenericMcpTitle =
      !resolvedTitle ||
      isLazyMcpToolName(resolvedTitle) ||
      /^mcp\s+tool\b/i.test(resolvedTitle) ||
      isRedundantToolBrief(resolvedTitle, {
        name: effectiveReq.toolName ?? resolvedTitle,
        ...(parsedMcp.mcpServer ? { mcpServer: parsedMcp.mcpServer } : {}),
        ...(parsedMcp.mcpTool ? { mcpTool: parsedMcp.mcpTool } : {}),
      })
    if (parsedMcp.isMcp && parsedMcp.mcpServer && parsedMcp.mcpTool && isGenericMcpTitle) {
      const baseLabel = `${parsedMcp.mcpServer} / ${parsedMcp.mcpTool}`
      resolvedTitle = parsedMcp.toolSummary
        ? `${baseLabel} — ${parsedMcp.toolSummary}`
        : baseLabel
    }
    const diffPreview =
      typeof configProposePreview?.diff === 'string' && configProposePreview.diff.length > 0
        ? configProposePreview.diff
        : undefined
    const view: AcpPendingPermissionView = {
      requestId,
      sessionId: sessionKey,
      ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(evalReason ? { reason: evalReason } : {}),
      ...(diffPreview !== undefined ? { command: diffPreview, diffPreview } : {}),
      ...(isStrict ? { strict: true } : {}),
      ...(evalCapability ? { capability: evalCapability } : {}),
      options: req.options,
      createdAtMs: ts,
    }
    if (tracked.origin === 'subagent') {
      tracked.state = 'waiting_permission'
      tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, tracked.state, ts)
    } else {
      tracked.state = 'requires_action'
    }
    this.scheduleSessionFlush(sessionKey)
    this.notifyCatalogSessionState(tracked)
    return new Promise<AcpPermissionResponse>((resolve) => {
      tracked.pendingPermissions.set(requestId, {
        view,
        policyDecision,
        ...(grantKey ? { grantKey } : {}),
        ...(isStrict ? { strict: true } : {}),
        ...(evalCapability ? { capability: evalCapability } : {}),
        ...(evalScopeKey ? { scopeKey: evalScopeKey } : {}),
        ...(resolvedTitle ? { grantLabel: resolvedTitle } : {}),
        ...(evalGrantMatch ? { grantMatch: evalGrantMatch } : {}),
        ...(roleManaged ? { roleManaged: true } : {}),
        ...(capabilityTicket ? { capabilityTicket } : {}),
        resolve,
      })
      this.eventBus.notify(sessionKey)
    })
  }

  private bridgeAskUserPermissionToElicitation(
    tracked: TrackedSession,
    sessionKey: string,
    req: AcpPermissionRequest,
    effectiveReq: AcpPermissionRequest,
  ): Promise<AcpPermissionResponse> {
    const ts = this.now()
    const cancelLabelRe = /^(?:cancel|decline|reject(?:[\s_-]*(?:once|always))?|abort|取消|拒绝)$/i
    const isCancelLike = (opt: AcpPendingPermissionView['options'][number]): boolean => {
      const id = opt.optionId.trim()
      const name = opt.name.trim()
      return cancelLabelRe.test(id) || cancelLabelRe.test(name)
    }
    const candidateReject = req.options.find(isCancelLike)
    const filteredAnswers = candidateReject
      ? req.options.filter((opt) => opt !== candidateReject)
      : [...req.options]
    const answerOptions = filteredAnswers.length > 0 ? filteredAnswers : [...req.options]
    const rejectOption = filteredAnswers.length > 0 ? candidateReject : undefined

    const rawObj = isRec(effectiveReq.raw) ? effectiveReq.raw : {}
    const toolCallObj = isRec(rawObj.toolCall) ? rawObj.toolCall : {}
    const rawInputVal =
      toolCallObj.rawInput !== undefined
        ? toolCallObj.rawInput
        : rawObj.rawInput !== undefined
          ? rawObj.rawInput
          : undefined
    const rawInput = extractRawInputRecordForTicket(rawInputVal)
    const rawQuestions = Array.isArray(rawInput?.questions) ? rawInput.questions : undefined
    const firstQuestion =
      rawQuestions && rawQuestions.length > 0 && isRec(rawQuestions[0]) ? rawQuestions[0] : undefined

    const questionText =
      optStr(firstQuestion?.question) ??
      optStr(rawInput?.question) ??
      optStr(rawInput?.prompt) ??
      optStr(rawInput?.message) ??
      optStr(effectiveReq.title) ??
      '请选择一个选项'
    const title =
      optStr(firstQuestion?.header) ??
      optStr(effectiveReq.title) ??
      '需要你的确认'
    const isMultiSelect =
      firstQuestion?.is_multi_select === true ||
      firstQuestion?.multiSelect === true ||
      rawInput?.is_multi_select === true ||
      rawInput?.multiSelect === true

    const enumValues = answerOptions.map((opt) => opt.optionId)
    const enumNames = answerOptions.map((opt) => opt.name)
    const schema: AcpElicitationFormSchema = {
      type: 'object',
      title,
      properties: {
        answer: isMultiSelect
          ? {
              type: 'array',
              title: questionText,
              items: {
                type: 'string',
                enum: enumValues,
                enumNames,
              },
            }
          : {
              type: 'string',
              title: questionText,
              enum: enumValues,
              enumNames,
            },
      },
      required: ['answer'],
    }

    const requestId = randomUUID()
    const view: AcpPendingElicitationView = {
      requestId,
      sessionId: sessionKey,
      mode: 'form',
      title,
      message: questionText,
      schema,
      createdAtMs: ts,
    }

    const matchSelectedOptionId = (
      content: Readonly<Record<string, unknown>> | undefined,
    ): string | undefined => {
      if (!content) return undefined
      const candidates: string[] = []
      const collect = (val: unknown): void => {
        if (typeof val === 'string' && val.trim().length > 0) {
          candidates.push(val.trim())
        } else if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === 'string' && item.trim().length > 0) {
              candidates.push(item.trim())
            }
          }
        }
      }
      if ('answer' in content) collect(content.answer)
      for (const [k, v] of Object.entries(content)) {
        if (k !== 'answer') collect(v)
      }
      for (const cand of candidates) {
        const byId = answerOptions.find((opt) => opt.optionId === cand)
        if (byId) return byId.optionId
        const byName = answerOptions.find((opt) => opt.name === cand)
        if (byName) return byName.optionId
        const lower = cand.toLowerCase()
        const byLower = answerOptions.find(
          (opt) => opt.optionId.toLowerCase() === lower || opt.name.toLowerCase() === lower,
        )
        if (byLower) return byLower.optionId
      }
      return undefined
    }

    let resolvePermission!: (response: AcpPermissionResponse) => void
    const permissionPromise = new Promise<AcpPermissionResponse>((resolve) => {
      resolvePermission = resolve
    })

    // Register in pendingElicitations BEFORE state/event/eventBus notifications (Invariant I-6).
    tracked.pendingElicitations.set(requestId, {
      view,
      resolve: (elicitationResponse: AcpElicitationResponse) => {
        if (elicitationResponse.action === 'accept') {
          const matchedId = matchSelectedOptionId(elicitationResponse.content)
          const explicitOtherId =
            matchedId === undefined
              ? answerOptions.find(
                  (opt) =>
                    EXPLICIT_OTHER_OPTION_RE.test(opt.optionId.trim()) ||
                    EXPLICIT_OTHER_OPTION_RE.test(opt.name.trim()),
                )?.optionId
              : undefined
          const selectedId = matchedId ?? explicitOtherId
          resolvePermission(
            selectedId
              ? { outcome: { outcome: 'selected', optionId: selectedId } }
              : { outcome: { outcome: 'cancelled' } },
          )
          return
        }
        resolvePermission(
          rejectOption
            ? { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        )
      },
      resolved: false,
    })

    tracked.state = 'waiting_elicitation'
    if (tracked.origin === 'subagent') {
      tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, tracked.state, ts)
    }
    this.notifyCatalogSessionState(tracked)

    this.appendTrackedEvent(
      tracked,
      {
        kind: 'question_request',
        sessionId: sessionKey,
        requestId,
        mode: 'form',
        title,
        message: questionText,
        prompt: questionText,
        schema,
        source: 'acp',
      },
      ts,
    )
    this.flushSessionNow(tracked)
    this.eventBus.notify(sessionKey)

    return permissionPromise
  }

  private handleElicitationRequest(
    sessionKey: string,
    req: AcpElicitationRequest,
  ): Promise<AcpElicitationResponse> {
    const tracked = this.trackedSessions.get(sessionKey)
    if (!tracked) {
      return Promise.resolve({ action: 'cancel' })
    }
    const ts = this.now()
    let safeUrl: string | undefined
    let urlLocalhost = false

    if (req.mode === 'url') {
      const check = sanitizeExternalElicitationUrl(req.url ?? '')
      if (!check.safe) {
        this.appendTrackedEvent(
          tracked,
          {
            kind: 'system_notice',
            sessionId: sessionKey,
            label: 'elicitation_blocked',
            detail: `Blocked unsafe external elicitation URL (${check.reason ?? 'disallowed scheme'})`,
            form: 'warning',
          },
          ts,
        )
        this.scheduleSessionFlush(sessionKey)
        return Promise.resolve({ action: 'decline' })
      }
      safeUrl = check.url
      urlLocalhost = check.isLocalhost === true
    }

    const preferredId = optStr(req.elicitationId)
    const requestId =
      preferredId && !tracked.pendingElicitations.has(preferredId) ? preferredId : randomUUID()
    const view: AcpPendingElicitationView = {
      requestId,
      ...(preferredId ? { elicitationId: preferredId } : {}),
      sessionId: sessionKey,
      mode: req.mode,
      ...(req.title ? { title: req.title } : {}),
      message: req.message,
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(urlLocalhost ? { urlLocalhost: true } : {}),
      ...(req.schema ? { schema: req.schema } : {}),
      ...(req.mode === 'url' ? { awaitingExternal: true } : {}),
      createdAtMs: ts,
    }

    let resolveElicitation!: (response: AcpElicitationResponse) => void
    const responsePromise = new Promise<AcpElicitationResponse>((resolve) => {
      resolveElicitation = resolve
    })

    // Register pendingElicitations BEFORE notifying eventBus / appending events (Invariant I-6).
    tracked.pendingElicitations.set(requestId, {
      view,
      ...(preferredId ? { elicitationId: preferredId } : {}),
      resolve: resolveElicitation,
      resolved: false,
    })

    tracked.state = 'waiting_elicitation'
    if (tracked.origin === 'subagent') {
      tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, tracked.state, ts)
    }
    this.notifyCatalogSessionState(tracked)

    this.appendTrackedEvent(
      tracked,
      {
        kind: 'question_request',
        sessionId: sessionKey,
        requestId,
        ...(preferredId ? { elicitationId: preferredId } : {}),
        mode: req.mode,
        ...(req.title ? { title: req.title } : {}),
        message: req.message,
        prompt: req.message,
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(req.schema ? { schema: req.schema } : {}),
        ...(req.mode === 'url' ? { awaitingExternal: true } : {}),
        source: 'acp',
      },
      ts,
    )
    this.flushSessionNow(tracked)
    this.eventBus.notify(sessionKey)

    return responsePromise
  }

  private restoreTrackedSessionStateAfterAction(tracked: TrackedSession, ts: number): void {
    if (tracked.pendingPermissions.size > 0) {
      tracked.state = tracked.origin === 'subagent' ? 'waiting_permission' : 'requires_action'
    } else if (tracked.pendingElicitations.size > 0) {
      tracked.state = 'waiting_elicitation'
    } else if (
      tracked.state === 'requires_action' ||
      tracked.state === 'waiting_permission' ||
      tracked.state === 'waiting_elicitation'
    ) {
      const managed = this.supervisor.getSession(tracked.sessionId)
      const isPromptActive = tracked.activePrompts > 0 || managed?.running === true
      tracked.state = isPromptActive ? 'running' : 'idle'
    }
    if (tracked.origin === 'subagent') {
      tracked.subagentTiming = updateSubagentTiming(tracked.subagentTiming, tracked.state, ts)
    }
    this.notifyCatalogSessionState(tracked)
    if (tracked.state === 'idle') {
      this.drainPromptQueueIfIdle(tracked)
    }
  }

  private cancelPendingInteractions(
    tracked: TrackedSession,
    opts: { readonly emitEvents: boolean; readonly note?: string },
  ): void {
    for (const pending of tracked.pendingPermissions.values()) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    tracked.pendingPermissions.clear()

    if (tracked.pendingElicitations.size > 0) {
      const ts = this.now()
      const entries = [...tracked.pendingElicitations.values()]
      tracked.pendingElicitations.clear()
      for (const pending of entries) {
        if (!pending.resolved) {
          pending.resolved = true
          pending.resolve({ action: 'cancel' })
        }
        if (opts.emitEvents) {
          this.appendTrackedEvent(
            tracked,
            {
              kind: 'question_resolved',
              sessionId: tracked.sessionId,
              requestId: pending.view.requestId,
              ...(pending.elicitationId ? { elicitationId: pending.elicitationId } : {}),
              action: 'cancel',
              status: 'cancelled',
              ...(opts.note ? { note: opts.note } : {}),
            },
            ts,
            false,
          )
        }
      }
    }
  }

  private backfillEngineCatalogFromConfigOptions(
    driver: AcpEngineDriver,
    configOptions: readonly AcpConfigOption[],
  ): void {
    if (configOptions.length === 0) return
    const cache = this.ensureCache(driver.id)
    if (!cache.defaultConfigOptions || cache.defaultConfigOptions.length === 0) {
      cache.defaultConfigOptions = configOptions
    }
    const derived = deriveModelCatalogFromConfigOptions(
      configOptions,
      driver.vendorPlugin?.effortConfigIds,
      { currentModelEffortsOnly: true },
    )
    if (derived.length === 0) return

    if (!cache.models || cache.models.length === 0) {
      cache.models = derived
      return
    }

    const existingById = new Map<string, AcpModelCatalogItem>()
    for (const item of cache.models) {
      existingById.set(item.id.toLowerCase(), item)
    }
    let changed = false
    const nextModels = cache.models.map((item) => {
      if (cache.modelsFromCliProbe) return item
      if (item.efforts && item.efforts.length > 0) return item
      const incoming = derived.find((d) => d.id.toLowerCase() === item.id.toLowerCase())
      if (incoming && incoming.efforts && incoming.efforts.length > 0) {
        changed = true
        return {
          ...item,
          efforts: incoming.efforts,
          ...(incoming.defaultEffort ? { defaultEffort: incoming.defaultEffort } : {}),
        }
      }
      return item
    })
    for (const incoming of derived) {
      const key = incoming.id.toLowerCase()
      if (!key || key === 'default' || existingById.has(key)) continue
      existingById.set(key, incoming)
      nextModels.push(incoming)
      changed = true
    }
    if (changed) {
      cache.models = nextModels
    }
  }

  private async probeSessionOptionsForEngine(
    driver: AcpEngineDriver,
    commandOverride?: string,
    cwd?: string,
  ): Promise<void> {
    const cache = this.ensureCache(driver.id)
    cache.sessionOptionsProbed = true
    try {
      const env = await this.getRuntimeEnv()
      const result = await this.supervisor.getSessionOptions(driver, {
        ...(cwd ? { cwd } : {}),
        ...(commandOverride ? { commandOverride } : {}),
        env,
        ...(cache.capabilities?.protocolVersion
          ? { preferredProtocolVersion: cache.capabilities.protocolVersion }
          : {}),
      })
      if (result.supported && result.configOptions.length > 0) {
        cache.defaultConfigOptions = result.configOptions
        const derived = deriveModelCatalogFromConfigOptions(
          result.configOptions,
          driver.vendorPlugin?.effortConfigIds,
          { currentModelEffortsOnly: true },
        )
        if (derived.length > 0) {
          if (cache.modelsFromCliProbe && cache.models && cache.models.length > 0) {
            this.backfillEngineCatalogFromConfigOptions(driver, result.configOptions)
          } else {
            cache.models = derived
          }
        }
      }
    } catch {
      // Best-effort discovery: engines without session/options still backfill on first session.
    }
  }

  private async probeBinary(driver: AcpEngineDriver, commandOverride?: string): Promise<boolean> {
    const cmd = commandOverride?.trim() || driver.command
    const cache = this.ensureCache(driver.id)
    const env = await this.getRuntimeEnv()

    const locateCmd = process.platform === 'win32' ? 'where' : 'which'
    const isExplicitPath = cmd.includes('/') || cmd.includes('\\')
    if (isExplicitPath) {
      if (!existsSync(cmd)) {
        cache.status = 'not_installed'
        cache.commandPath = undefined
        return false
      }
      cache.commandPath = cmd
    } else {
      const located = await this.execCommand(locateCmd, [cmd], 5_000, env)
      const firstLine = located.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      if (!located.ok || !firstLine) {
        cache.status = 'not_installed'
        cache.commandPath = undefined
        return false
      }
      cache.commandPath = firstLine
    }

    const verRes = await this.execCommand(cmd, ['--version'], 5_000, env)
    const version = extractVersionString(verRes.stdout, verRes.stderr)
    if (version) {
      cache.version = version
      cache.versionWarning = checkRecommendedVersion(version, driver.minRecommendedVersion)
    }
    if (cache.status === 'not_installed') {
      cache.status = this.config.engines[driver.id]?.enabled ? 'ready' : 'installed'
    }
    return true
  }

  private async runCliModelsProbe(
    driver: AcpEngineDriver,
    commandOverride?: string,
  ): Promise<readonly AcpModelCatalogItem[]> {
    if (!driver.modelsProbeCommand || !driver.parseModelsProbeOutput) return []
    const [baseCmd, ...restArgs] = driver.modelsProbeCommand
    const cmd = commandOverride?.trim() || baseCmd || driver.command
    const env = await this.getRuntimeEnv()
    const res = await this.execCommand(cmd, restArgs, DEFAULT_PROBE_TIMEOUT_MS, env)
    if (!res.ok && !res.stdout.trim()) return []
    try {
      return driver.parseModelsProbeOutput(res.stdout, res.stderr)
    } catch {
      return []
    }
  }

  private async runCliQuotaProbe(
    driver: AcpEngineDriver,
    commandOverride?: string,
  ): Promise<QuotaProbeResult> {
    if (!driver.quotaProbeCommand || !driver.parseQuotaProbeOutput) {
      return {
        kind: 'unavailable',
        reason: 'No CLI quota probe configured',
        errorCode: 'UNSUPPORTED',
      }
    }
    const [baseCmd, ...restArgs] = driver.quotaProbeCommand
    const cmd = commandOverride?.trim() || baseCmd || driver.command
    const env = await this.getRuntimeEnv()
    const res = await this.execCommand(cmd, restArgs, DEFAULT_PROBE_TIMEOUT_MS, env)
    if (!res.ok) {
      if (res.code === 'ENOENT') {
        return {
          kind: 'unavailable',
          reason: `Command not found: ${cmd}`,
          errorCode: 'CLI_NOT_FOUND',
        }
      }
      if (res.code === 'ETIMEDOUT') {
        return {
          kind: 'unavailable',
          reason: `Quota probe timed out for ${cmd}`,
          errorCode: 'PROBE_TIMEOUT',
        }
      }
    }
    return driver.parseQuotaProbeOutput(res.stdout, res.stderr, this.now())
  }

  private ensureCache(driverId: string): EngineRuntimeCache {
    let cache = this.engineCache.get(driverId)
    if (!cache) {
      const enabled = this.config.engines[driverId]?.enabled === true
      cache = { status: enabled ? 'installed' : 'not_installed' }
      this.engineCache.set(driverId, cache)
    }
    return cache
  }

  private buildEngineSummary(driver: AcpEngineDriver, commandOverride?: string): AcpEngineSummary {
    const stored = this.config.engines[driver.id]
    const cache = this.engineCache.get(driver.id)
    const override = commandOverride ?? stored?.commandOverride
    const enabled = stored?.enabled === true
    const status: AcpEngineStatus = cache?.status ?? (enabled ? 'installed' : 'not_installed')
    const quotaRefreshing = this.quotaInFlight.has(driver.id)
    const nowMs = this.now()
    const lastAt = this.lastQuotaProbeAt.get(driver.id) ?? cache?.quota?.capturedAtMs ?? 0
    const quotaCooldownUntilMs =
      lastAt > 0 && lastAt + MANUAL_QUOTA_COOLDOWN_MS > nowMs
        ? lastAt + MANUAL_QUOTA_COOLDOWN_MS
        : undefined

    return {
      id: driver.id,
      displayName: driver.displayName,
      builtin: Boolean(BUILTIN_ACP_DRIVERS[driver.id]),
      enabled,
      command: driver.command,
      ...(override ? { commandOverride: override } : {}),
      args: driver.args,
      status,
      ...(cache?.commandPath ? { commandPath: cache.commandPath } : {}),
      ...(cache?.version ? { version: cache.version } : {}),
      ...(cache?.versionWarning ? { versionWarning: cache.versionWarning } : {}),
      ...(driver.minRecommendedVersion ? { minRecommendedVersion: driver.minRecommendedVersion } : {}),
      ...(driver.lastVerifiedVersion ? { lastVerifiedVersion: driver.lastVerifiedVersion } : {}),
      ...(driver.installDocsUrl ? { installDocsUrl: driver.installDocsUrl } : {}),
      ...(driver.installCommandHint ? { installCommandHint: driver.installCommandHint } : {}),
      ...(cache?.capabilities
        ? {
            capabilities: cache.capabilities,
            supportsImagePrompt: cache.capabilities.supportsImagePrompt,
            supportsAudioPrompt: cache.capabilities.supportsAudioPrompt,
          }
        : {}),
      ...(driver.maxMcpSchemaBytes !== undefined
        ? { maxMcpSchemaBytes: driver.maxMcpSchemaBytes }
        : {}),
      defaultMcpServerNames: [...normalizeMcpServerNames(stored?.defaultMcpServerNames)],
      ...(cache?.authMethods ? { authMethods: toPublicAuthMethods(cache.authMethods) } : {}),
      ...(cache?.authStatus ? { authStatus: cache.authStatus } : {}),
      ...(cache?.models ? { models: cache.models } : {}),
      ...(cache?.defaultConfigOptions ? { defaultConfigOptions: cache.defaultConfigOptions } : {}),
      ...(cache?.tier ? { tier: cache.tier } : {}),
      ...(cache?.quota ? { quota: cache.quota } : {}),
      quotaRefreshing,
      ...(quotaCooldownUntilMs !== undefined ? { quotaCooldownUntilMs } : {}),
      ...(cache?.reason ? { reason: cache.reason } : {}),
      ...(cache?.verificationUrl ? { verificationUrl: cache.verificationUrl } : {}),
    }
  }

  private syncDerivedConfigMeta(tracked: TrackedSession): void {
    const meta = deriveConfigMetadata(tracked.configOptions)
    if (meta.model) tracked.model = meta.model
    if (meta.mode) tracked.mode = meta.mode
    if (meta.thoughtLevel) tracked.thoughtLevel = meta.thoughtLevel
  }

  private toSessionSummary(tracked: TrackedSession): AcpSessionSummary {
    const subagentChildren = this.buildSubagentChildrenSummary(tracked)
    const capabilities = tracked.capabilities ?? this.engineCache.get(tracked.driverId)?.capabilities
    const roleId =
      tracked.roleId ?? this.sessionPolicyRegistry?.getSessionBinding(tracked.sessionId)?.roleId
    const roleName = roleId ? this.roleRegistry?.getRole(roleId)?.name : undefined
    const sessionGrants = this.sessionPolicyRegistry?.listGrants(tracked.sessionId)
    return {
      sessionId: tracked.sessionId,
      driverId: tracked.driverId,
      driverName: tracked.driverName,
      ...(tracked.driverSessionId ? { driverSessionId: tracked.driverSessionId } : {}),
      cwd: tracked.cwd,
      ...(tracked.title ? { title: tracked.title } : {}),
      state: tracked.state,
      createdAtMs: tracked.createdAtMs,
      lastActivityMs: tracked.lastActivityMs,
      archived: tracked.archived,
      ...(tracked.archivedAtMs !== undefined ? { archivedAtMs: tracked.archivedAtMs } : {}),
      cwdExists: isExistingDirSync(tracked.cwd),
      ...(tracked.model ? { model: tracked.model } : {}),
      ...(tracked.desiredModel ? { desiredModel: tracked.desiredModel } : {}),
      ...(tracked.mode ? { mode: tracked.mode } : {}),
      permissionMode: this.resolvePermissionMode(tracked),
      ...(roleId ? { roleId } : {}),
      ...(roleName ? { roleName } : {}),
      ...(tracked.onAsk ? { onAsk: tracked.onAsk } : {}),
      ...(sessionGrants && sessionGrants.length > 0 ? { sessionGrants } : {}),
      ...(tracked.thoughtLevel ? { thoughtLevel: tracked.thoughtLevel } : {}),
      ...(tracked.isWorktree !== undefined ? { isWorktree: tracked.isWorktree } : {}),
      ...(tracked.mainRepoRoot ? { mainRepoRoot: tracked.mainRepoRoot } : {}),
      ...(tracked.branch ? { branch: tracked.branch } : {}),
      configOptions: tracked.configOptions,
      availableCommands: tracked.availableCommands,
      plan: tracked.plan,
      ...(tracked.tier ? { tier: tracked.tier } : {}),
      ...(tracked.usage ? { usage: tracked.usage } : {}),
      ...(tracked.lastTelemetry ? { lastTelemetry: tracked.lastTelemetry } : {}),
      pendingPermissions: [...tracked.pendingPermissions.values()].map((p) => p.view),
      pendingElicitations: [...tracked.pendingElicitations.values()].map((p) => p.view),
      ...(capabilities ? { capabilities } : {}),
      lastSeq: tracked.nextSeq - 1,
      queuedCount: tracked.promptQueue.length,
      queuedMessages: this.summarizePromptQueue(tracked),
      ...(tracked.promptQueue.length > 0
        ? tracked.queuePaused
          ? {
              queuePaused: true,
              ...(tracked.queuePausedReason ? { queuePausedReason: tracked.queuePausedReason } : {}),
            }
          : { queuePaused: false }
        : {}),
      ...(tracked.origin ? { origin: tracked.origin } : {}),
      ...(tracked.parentSessionId ? { parentSessionId: tracked.parentSessionId } : {}),
      ...(tracked.subagentMode ? { subagentMode: tracked.subagentMode } : {}),
      ...(tracked.subagentSource ? { subagentSource: tracked.subagentSource } : {}),
      ...(tracked.subagentLabel ? { subagentLabel: tracked.subagentLabel } : {}),
      ...(tracked.subagentName ? { subagentName: tracked.subagentName } : {}),
      ...(tracked.subagentCanCancel !== undefined
        ? { subagentCanCancel: tracked.subagentCanCancel }
        : {}),
      ...(tracked.subagentTiming ? { subagentTiming: tracked.subagentTiming } : {}),
      ...(subagentChildren ? { subagentChildren } : {}),
      ...(tracked.forkedFromSessionId ? { forkedFromSessionId: tracked.forkedFromSessionId } : {}),
      ...(tracked.forkedAtSeq !== undefined ? { forkedAtSeq: tracked.forkedAtSeq } : {}),
      ...(tracked.forkedAtCursorId ? { forkedAtCursorId: tracked.forkedAtCursorId } : {}),
      ...(tracked.latestCursorId ? { latestCursorId: tracked.latestCursorId } : {}),
      ...(tracked.additionalDirectories && tracked.additionalDirectories.length > 0
        ? { additionalDirectories: [...tracked.additionalDirectories] }
        : {}),
      ...(tracked.mcpServerNames && tracked.mcpServerNames.length > 0
        ? { mcpServerNames: [...tracked.mcpServerNames] }
        : {}),
      ...(tracked.artifacts !== undefined
        ? { artifactCount: tracked.artifacts.length, artifacts: tracked.artifacts }
        : {}),
    }
  }

  private resolveAgyContextWindowTokens(
    model: string | undefined,
    existingContextWindow: number | undefined,
    parent: TrackedSession | undefined,
  ): number | undefined {
    if (existingContextWindow !== undefined && existingContextWindow > 0) {
      return existingContextWindow
    }
    const agyCatalogModel = model
      ? this.engineCache.get('agy')?.models?.find((m) => m.id === model)
      : undefined
    if (agyCatalogModel?.contextWindow && agyCatalogModel.contextWindow > 0) {
      return agyCatalogModel.contextWindow
    }
    if (
      model &&
      parent?.model &&
      model === parent.model &&
      parent.usage?.contextWindowTokens &&
      parent.usage.contextWindowTokens > 0
    ) {
      return parent.usage.contextWindowTokens
    }
    return undefined
  }

  private sessionFilePath(trackedOrSessionId: TrackedSession | string): string {
    if (typeof trackedOrSessionId === 'string') {
      const tracked = this.trackedSessions.get(trackedOrSessionId)
      if (tracked) {
        return join(this.sessionsDir, tracked.persistedFileName)
      }
      return join(this.sessionsDir, `${toSafeSessionKey(trackedOrSessionId)}.json`)
    }
    return join(this.sessionsDir, trackedOrSessionId.persistedFileName)
  }

  private attachmentsBaseDir(): string {
    return resolve(this.sessionsDir, 'attachments')
  }

  private sessionAttachmentsDir(sessionId: string): string {
    const base = this.attachmentsBaseDir()
    const dir = resolve(base, toSafeSessionKey(sessionId))
    if (!dir.startsWith(`${base}${sep}`)) {
      throw new AcpServiceError(400, 'INVALID_REQUEST', 'invalid_session_id')
    }
    return dir
  }

  private persistImageAttachment(
    sessionId: string,
    block: Extract<AcpPromptBlock, { type: 'image' }>,
  ): { readonly attachmentId: string; readonly bytes: number } {
    const attachmentId = randomUUID()
    const mimeType = block.mimeType.trim().toLowerCase()
    const ext = ACP_MIME_TO_EXT[mimeType] ?? 'bin'
    const dir = this.sessionAttachmentsDir(sessionId)
    mkdirSync(dir, { recursive: true })
    const filePath = resolve(dir, `${attachmentId}.${ext}`)
    if (!filePath.startsWith(`${dir}${sep}`)) {
      throw new AcpServiceError(400, 'INVALID_REQUEST', 'invalid_attachment_path')
    }
    const buf = Buffer.from(block.data, 'base64')
    writeFileSync(filePath, buf)
    return { attachmentId, bytes: buf.byteLength }
  }

  async getSessionAttachment(
    sessionId: string,
    attachmentId: string,
  ): Promise<{
    readonly ok: true
    readonly attachment: {
      readonly attachmentId: string
      readonly mediaType: string
      readonly bytes: number
      readonly name?: string
      readonly width?: number
      readonly height?: number
    }
    readonly data: string
  }> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      throw new AcpServiceError(404, 'SESSION_NOT_FOUND', 'session_not_found')
    }
    if (!ACP_ATTACHMENT_ID_RE.test(attachmentId)) {
      throw new AcpServiceError(400, 'INVALID_REQUEST', 'invalid_attachment_id')
    }

    return await this.withPinnedSessionEvents(sessionId, async () => {
      let matchedMeta:
        | Extract<AcpMessageAttachment, { readonly type: 'image' }>
        | undefined
      for (const env of tracked.events) {
        const ev = env.event
        if (
          (ev.kind === 'message_chunk' || ev.kind === 'session_message') &&
          Array.isArray(ev.attachments)
        ) {
          for (const att of ev.attachments) {
            if (att.type === 'image' && att.attachmentId === attachmentId) {
              matchedMeta = att
              break
            }
          }
          if (matchedMeta) break
        }
      }

      const dir = this.sessionAttachmentsDir(sessionId)
      const preferredExt = matchedMeta?.mediaType
        ? ACP_MIME_TO_EXT[matchedMeta.mediaType.trim().toLowerCase()]
        : undefined
      const candidateExts: string[] = []
      if (preferredExt) candidateExts.push(preferredExt)
      for (const ext of ACP_KNOWN_IMAGE_EXTS) {
        if (!candidateExts.includes(ext)) candidateExts.push(ext)
      }

      for (const ext of candidateExts) {
        const filePath = resolve(dir, `${attachmentId}.${ext}`)
        if (!filePath.startsWith(`${dir}${sep}`)) continue
        try {
          const buf = await readFile(filePath)
          const mediaType =
            matchedMeta?.mediaType ?? ACP_EXT_TO_MIME[ext] ?? 'application/octet-stream'
          return {
            ok: true,
            attachment: {
              attachmentId,
              mediaType,
              bytes: buf.byteLength,
              ...(matchedMeta?.name ? { name: matchedMeta.name } : {}),
              ...(matchedMeta?.width !== undefined ? { width: matchedMeta.width } : {}),
              ...(matchedMeta?.height !== undefined ? { height: matchedMeta.height } : {}),
            },
            data: buf.toString('base64'),
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw err
        }
      }

      if (matchedMeta?.data) {
        const bytes = matchedMeta.bytes ?? decodedBase64Bytes(matchedMeta.data)
        return {
          ok: true,
          attachment: {
            attachmentId,
            mediaType: matchedMeta.mediaType,
            bytes,
            ...(matchedMeta.name ? { name: matchedMeta.name } : {}),
            ...(matchedMeta.width !== undefined ? { width: matchedMeta.width } : {}),
            ...(matchedMeta.height !== undefined ? { height: matchedMeta.height } : {}),
          },
          data: matchedMeta.data,
        }
      }

      throw new AcpServiceError(404, 'ATTACHMENT_NOT_FOUND', 'attachment_not_found')
    })
  }

  private async removeSessionAttachmentsDir(sessionId: string): Promise<void> {
    const dir = this.sessionAttachmentsDir(sessionId)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      console.warn(`[metis-acp] failed to list attachments dir for ${sessionId}:`, err)
      return
    }
    for (const entry of entries) {
      const target = resolve(dir, entry)
      if (!target.startsWith(`${dir}${sep}`)) continue
      try {
        await unlink(target)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[metis-acp] failed to remove attachment ${entry} for ${sessionId}:`, err)
        }
      }
    }
    try {
      await rmdir(dir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        console.warn(`[metis-acp] failed to remove attachments dir for ${sessionId}:`, err)
      }
    }
  }

  /**
   * Read-only memory & cold/hot residency diagnostics snapshot for `GET /api/metis/acp/diagnostics`.
   */
  getMemoryDiagnostics(): AcpMemoryDiagnostics {
    let residentHotSessions = 0
    let pinnedHotSessions = 0
    let evictableHotSessions = 0
    let estimatedHotEventsBytes = 0

    for (const tracked of this.trackedSessions.values()) {
      if (!tracked.eventsLoaded) continue
      residentHotSessions += 1
      estimatedHotEventsBytes += tracked.estimatedEventsBytes
      if (this.isSessionEvictable(tracked)) {
        evictableHotSessions += 1
      } else {
        pinnedHotSessions += 1
      }
    }

    const totalTrackedSessions = this.trackedSessions.size
    const coldSessions = totalTrackedSessions - residentHotSessions
    const mem = process.memoryUsage()

    return {
      persistedLoaded: this.persistedLoaded,
      startupLoadDurationMs: this.startupLoadDurationMs,
      startupTotalSessions: this.startupTotalSessions,
      startupIndexHits: this.startupIndexHits,
      startupIndexedFromJson: this.startupIndexedFromJson,
      startupSkippedCorrupt: this.startupSkippedCorrupt,
      totalTrackedSessions,
      residentHotSessions,
      pinnedHotSessions,
      evictableHotSessions,
      coldSessions,
      estimatedHotEventsBytes,
      budget: {
        maxHotSessionEventsBytes: this.maxHotSessionEventsBytes,
        maxHotSessions: this.maxHotSessions,
        hotIdleTtlMs: this.hotIdleTtlMs,
        maxToolOutputBytes: this.maxToolOutputBytes,
      },
      counters: {
        lazyHydrations: this.lazyHydrations,
        syncFallbackHydrations: this.syncFallbackHydrations,
        lruEvictions: this.lruEvictions,
        ttlEvictions: this.ttlEvictions,
        evictedEventsBytesTotal: this.evictedEventsBytesTotal,
        backgroundSlimmedFiles: this.backgroundSlimmedFiles,
        backgroundSlimmedSavedBytes: this.backgroundSlimmedSavedBytes,
      },
      processMemory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        arrayBuffersBytes: mem.arrayBuffers,
      },
      concurrency: this.supervisor.getConcurrencyDiagnostics(),
    }
  }

  /**
   * Reclaim in-memory event arrays for evictable hot sessions that have been
   * idle past `hotIdleTtlMs`. Invoked unconditionally by `reapIdleSessions()`.
   */
  sweepIdleHotSessions(): number {
    if (this.disposed || !Number.isFinite(this.hotIdleTtlMs)) {
      return 0
    }
    const nowMs = this.now()
    let evicted = 0
    for (const sessionId of [...this.hotSessionLru]) {
      const tracked = this.trackedSessions.get(sessionId)
      if (!tracked || !tracked.eventsLoaded) {
        this.hotSessionLru.delete(sessionId)
        continue
      }
      if (!this.isSessionEvictable(tracked)) {
        continue
      }
      if (nowMs - tracked.lastEventsAccessMs >= this.hotIdleTtlMs) {
        this.evictHotSession(tracked, 'ttl')
        evicted += 1
      }
    }
    return evicted
  }

  /**
   * Run one single-concurrency background slimming pass immediately (useful for
   * deterministic testing or manual compaction triggers). Returns `true` if a
   * cold session file was slimmed and committed.
   */
  async runBackgroundSlimmingOnce(): Promise<boolean> {
    if (this.disposed || !this.backgroundSlimmingEnabled || this.sessionIndex.isBypassed()) {
      return false
    }
    while (this.backgroundSlimmingInFlight) {
      await this.backgroundSlimmingInFlight
    }
    if (this.disposed || this.hasAnyActiveTurn() || this.eventsLoadInFlight.size > 0) {
      return false
    }
    let slimmed = false
    const run = (async () => {
      const candidates = this.listEligibleSlimmingCandidates()
      for (const candidate of candidates) {
        if (this.disposed) break
        const ok = await this.slimOneColdSessionFile(candidate)
        if (ok) {
          slimmed = true
          break
        }
      }
    })()
    this.backgroundSlimmingInFlight = run
    try {
      await run
    } finally {
      if (this.backgroundSlimmingInFlight === run) {
        this.backgroundSlimmingInFlight = undefined
      }
    }
    return slimmed
  }

  private touchHotSessionLru(sessionId: string): void {
    this.hotSessionLru.delete(sessionId)
    this.hotSessionLru.add(sessionId)
  }

  private async withPinnedSessionEvents<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) {
      return await fn()
    }
    tracked.eventsPinCount += 1
    try {
      await this.ensureSessionEventsLoaded(sessionId)
      return await fn()
    } finally {
      tracked.eventsPinCount = Math.max(0, tracked.eventsPinCount - 1)
      if (tracked.eventsPinCount === 0 && !this.disposed) {
        // Protect the just-accessed MRU session when maxHotSessions > 0 so repeated UI polls
        // on an over-budget session do not thrash disk; other accesses and TTL sweeps still evict it.
        this.evictHotSessionsIfNeeded('lru', this.maxHotSessions > 0 ? sessionId : undefined)
      }
    }
  }

  private async ensureSessionEventsLoaded(
    sessionId: string,
  ): Promise<TrackedSession | undefined> {
    await this.ensurePersistedSessionsLoaded()
    const tracked = this.trackedSessions.get(sessionId)
    if (!tracked) return undefined
    if (tracked.eventsLoaded) {
      tracked.lastEventsAccessMs = this.now()
      this.touchHotSessionLru(sessionId)
      return tracked
    }
    const existingFlight = this.eventsLoadInFlight.get(sessionId)
    if (existingFlight) {
      return await existingFlight
    }
    const task = (async (): Promise<TrackedSession | undefined> => {
      const filePath = this.sessionFilePath(tracked)
      let rawContent: string | undefined
      try {
        rawContent = await this.readSessionFile(filePath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          // P0-1: Fail closed on non-ENOENT read errors; NEVER flip eventsLoaded=true with []
          // and risk wiping disk history on the next flush.
          console.warn(
            `[metis-acp] failed to hydrate persisted events for ${sessionId}:`,
            err,
          )
          throw err
        }
      }
      if (this.disposed || this.trackedSessions.get(sessionId) !== tracked) {
        return undefined
      }
      // P0-4: Short-circuit if a concurrent sync fallback already hydrated this session.
      if (tracked.eventsLoaded) {
        tracked.lastEventsAccessMs = this.now()
        this.touchHotSessionLru(sessionId)
        return tracked
      }
      this.applyHydratedDiskEvents(tracked, rawContent, 'async')
      if (tracked.eventsDirty || this.dirtySessions.has(sessionId)) {
        this.flushSessionNow(tracked)
      } else {
        this.evictHotSessionsIfNeeded('lru', sessionId)
      }
      return tracked
    })()

    this.eventsLoadInFlight.set(sessionId, task)
    try {
      return await task
    } finally {
      if (this.eventsLoadInFlight.get(sessionId) === task) {
        this.eventsLoadInFlight.delete(sessionId)
      }
    }
  }

  private ensureSessionEventsLoadedSync(
    tracked: TrackedSession,
    opts?: { readonly flushIfDirty?: boolean; readonly evictAfter?: boolean },
  ): void {
    if (tracked.eventsLoaded) {
      tracked.lastEventsAccessMs = this.now()
      this.touchHotSessionLru(tracked.sessionId)
      return
    }
    const filePath = this.sessionFilePath(tracked)
    let rawContent: string | undefined
    try {
      rawContent = readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // P0-1: Fail closed on non-ENOENT read errors so callers never overwrite disk history.
        console.warn(
          `[metis-acp] failed to sync-hydrate persisted events for ${tracked.sessionId}:`,
          err,
        )
        throw err
      }
    }
    this.applyHydratedDiskEvents(tracked, rawContent, 'sync')
    if (
      opts?.flushIfDirty !== false &&
      (tracked.eventsDirty || this.dirtySessions.has(tracked.sessionId))
    ) {
      this.flushSessionNow(tracked)
      return
    }
    if (opts?.evictAfter !== false && !this.disposed) {
      this.evictHotSessionsIfNeeded('lru', tracked.sessionId)
    }
  }

  private applyHydratedDiskEvents(
    tracked: TrackedSession,
    rawContent: string | undefined,
    mode: 'async' | 'sync',
  ): void {
    let diskEvents: AcpSessionEventEnvelope[] = []
    let diskMaxSeq = 0
    let diskCompactedUpToSeq = 0
    let diskNextSeq = 1
    let diskLatestCursorId: string | undefined

    if (rawContent !== undefined) {
      let raw: unknown
      try {
        raw = JSON.parse(rawContent) as unknown
      } catch (err) {
        console.warn(
          `[metis-acp] failed to parse persisted events for ${tracked.sessionId}:`,
          err,
        )
        throw err
      }
      if (!isRec(raw)) {
        const parseErr = new Error(
          `Persisted session archive for ${tracked.sessionId} is not a JSON object`,
        )
        console.warn(`[metis-acp] ${parseErr.message}`)
        throw parseErr
      }
      const extracted = this.extractDiskEventsFromRaw(raw)
      diskEvents = extracted.events
      diskMaxSeq = extracted.maxSeq
      diskCompactedUpToSeq = extracted.compactedUpToSeq
      diskNextSeq = extracted.nextSeq
      diskLatestCursorId = optStr(raw.latestCursorId) ?? findLastCursorId(diskEvents)
    }

    // P0-4: Only merge cold-state pending deltas strictly newer than diskMaxSeq.
    const pendingDeltas =
      tracked.events.length > 0 ? tracked.events.filter((e) => e.seq > diskMaxSeq) : []
    const combined =
      pendingDeltas.length > 0 ? [...diskEvents, ...pendingDeltas] : diskEvents
    const {
      events: merged,
      compactedUpToSeq,
      hasPriorUserMessage,
    } = this.coalesceAndBoundEvents(
      combined,
      Math.max(tracked.compactedUpToSeq, diskCompactedUpToSeq),
    )
    const mergedMaxSeq = merged[merged.length - 1]?.seq ?? 0

    tracked.events.splice(0, tracked.events.length, ...merged)
    tracked.compactedUpToSeq = Math.max(tracked.compactedUpToSeq, compactedUpToSeq)
    tracked.nextSeq = Math.max(
      tracked.nextSeq,
      diskNextSeq,
      diskMaxSeq + 1,
      mergedMaxSeq + 1,
      1,
    )
    if (!tracked.latestCursorId) {
      tracked.latestCursorId = findLastCursorId(tracked.events) ?? diskLatestCursorId
    }
    if (hasPriorUserMessage) {
      tracked.hasPriorUserMessage = true
    }
    tracked.eventsLoaded = true
    tracked.eventsDirtyWhileCold = false
    if (tracked.pendingRestartClosure) {
      tracked.pendingRestartClosure = false
      const closedCount = closeDanglingToolCallsForRestart(tracked.events)
      const alreadyHasNotice = tracked.events.some(
        (env) =>
          env.event.kind === 'system_notice' &&
          env.event.code === 'HOST_RESTART_INTERRUPTED' &&
          tracked.interruptedByRestartAtMs !== undefined &&
          env.timestamp === tracked.interruptedByRestartAtMs,
      )
      if (!alreadyHasNotice) {
        const nowTs = this.now()
        tracked.interruptedByRestartAtMs = nowTs
        const detail =
          closedCount > 0
            ? `服务重启导致上一轮执行中断，${closedCount} 个未完成工具调用已标记为失败；你可以继续对话或核对工作区状态。`
            : '服务重启导致上一轮执行中断；你可以继续对话或核对工作区状态。'
        tracked.events.push({
          seq: tracked.nextSeq++,
          timestamp: nowTs,
          event: {
            kind: 'system_notice',
            sessionId: tracked.sessionId,
            label: 'host_restart_interrupted',
            title: '服务重启导致本轮中断',
            detail,
            severity: 'warning',
            code: 'HOST_RESTART_INTERRUPTED',
          },
        })
      }
      tracked.eventsDirty = true
      this.dirtySessions.add(tracked.sessionId)
      this.scheduleSessionFlush(tracked.sessionId)
    }
    tracked.persistedEventCount = tracked.events.length
    tracked.persistedCompactedUpToSeq = Math.max(
      tracked.persistedCompactedUpToSeq,
      tracked.compactedUpToSeq,
    )
    tracked.estimatedEventsBytes = estimateEventsArrayBytes(tracked.events)
    tracked.lastEventsAccessMs = this.now()
    this.touchHotSessionLru(tracked.sessionId)
    if (mode === 'async') {
      this.lazyHydrations += 1
    } else {
      this.syncFallbackHydrations += 1
    }
  }

  private isSessionEvictable(
    tracked: TrackedSession,
    protectSessionId?: string,
  ): boolean {
    if (tracked.sessionId === protectSessionId) return false
    if (!tracked.eventsLoaded) return false
    if (tracked.eventsPinCount > 0) return false
    if (this.isTrackedSessionBusy(tracked)) return false
    if (tracked.state === 'running') return false
    if (tracked.promptQueue.length > 0) return false
    if (
      this.dirtySessions.has(tracked.sessionId) ||
      this.flushTimers.has(tracked.sessionId) ||
      tracked.eventsDirty ||
      tracked.eventsDirtyWhileCold
    ) {
      return false
    }
    if (this.respawningSessions.has(tracked.sessionId)) return false
    if (
      this.agyParentSyncInFlight.has(tracked.sessionId) ||
      this.agyChildHydrateInFlight.has(tracked.sessionId) ||
      this.artifactRefreshQueue.has(tracked.sessionId)
    ) {
      return false
    }
    if ((this.activeMcpTerminalCalls.get(tracked.sessionId)?.length ?? 0) > 0) return false
    for (const snap of tracked.latestTerminalOutputs.values()) {
      if (snap.exitStatus === undefined) return false
    }
    if (tracked.compactionSummaryBuffers.size > 0) return false
    if (!existsSync(this.sessionFilePath(tracked))) return false
    return true
  }

  private evictHotSession(tracked: TrackedSession, reason: 'lru' | 'ttl'): void {
    const freedBytes = tracked.estimatedEventsBytes
    tracked.events.length = 0
    tracked.eventsLoaded = false
    tracked.estimatedEventsBytes = 0
    if (tracked.persistedCompactedUpToSeq > tracked.compactedUpToSeq) {
      tracked.compactedUpToSeq = tracked.persistedCompactedUpToSeq
    }
    this.hotSessionLru.delete(tracked.sessionId)
    if (reason === 'lru') {
      this.lruEvictions += 1
    } else {
      this.ttlEvictions += 1
    }
    this.evictedEventsBytesTotal += freedBytes
    this.scheduleBackgroundSlimmingIfIdle()
  }

  private evictHotSessionsIfNeeded(
    reason: 'lru' | 'ttl',
    protectSessionId?: string,
  ): void {
    if (this.disposed) return
    let totalHotBytes = 0
    let evictableCount = 0
    for (const id of [...this.hotSessionLru]) {
      const tracked = this.trackedSessions.get(id)
      if (!tracked || !tracked.eventsLoaded) {
        this.hotSessionLru.delete(id)
        continue
      }
      // Pinned sessions still count toward the global hot event byte watermark.
      totalHotBytes += tracked.estimatedEventsBytes
      if (this.isSessionEvictable(tracked)) {
        evictableCount += 1
      }
    }

    if (
      totalHotBytes <= this.maxHotSessionEventsBytes &&
      evictableCount <= this.maxHotSessions
    ) {
      return
    }

    for (const id of [...this.hotSessionLru]) {
      if (
        totalHotBytes <= this.maxHotSessionEventsBytes &&
        evictableCount <= this.maxHotSessions
      ) {
        break
      }
      const tracked = this.trackedSessions.get(id)
      if (!tracked || !this.isSessionEvictable(tracked, protectSessionId)) {
        continue
      }
      const bytes = tracked.estimatedEventsBytes
      this.evictHotSession(tracked, reason)
      totalHotBytes -= bytes
      evictableCount -= 1
    }
  }

  private hasAnyActiveTurn(): boolean {
    for (const tracked of this.trackedSessions.values()) {
      if (
        tracked.activePrompts > 0 ||
        tracked.promptDispatchInFlight === true ||
        tracked.state === 'running'
      ) {
        return true
      }
    }
    return false
  }

  private listEligibleSlimmingCandidates(limit = BACKGROUND_SLIMMING_CANDIDATE_LIMIT): ReadonlyArray<AcpSlimmingCandidate> {
    if (this.disposed || this.sessionIndex.isBypassed()) {
      return []
    }
    const exclude = new Set<string>(this.hotSessionLru)
    for (const id of this.backgroundSlimmingSkipIds) exclude.add(id)
    for (const id of this.dirtySessions) exclude.add(id)
    for (const id of this.eventsLoadInFlight.keys()) exclude.add(id)
    return this.sessionIndex.listSlimmingCandidates({
      minBytes: this.backgroundSlimmingMinBytes,
      limit,
      excludeSessionIds: exclude,
    })
  }

  private scheduleBackgroundSlimming(delayMs: number): void {
    if (
      this.disposed ||
      !this.backgroundSlimmingEnabled ||
      this.sessionIndex.isBypassed() ||
      this.backgroundSlimmingTimer !== undefined
    ) {
      return
    }
    const timer = setTimeout(() => {
      this.backgroundSlimmingTimer = undefined
      void this.runBackgroundSlimmingTick()
    }, delayMs)
    timer.unref?.()
    this.backgroundSlimmingTimer = timer
  }

  private scheduleBackgroundSlimmingIfIdle(): void {
    if (
      this.disposed ||
      !this.persistedLoaded ||
      !this.backgroundSlimmingEnabled ||
      this.sessionIndex.isBypassed() ||
      this.backgroundSlimmingTimer !== undefined ||
      this.backgroundSlimmingInFlight !== undefined
    ) {
      return
    }
    const next = this.listEligibleSlimmingCandidates(1)
    if (next.length > 0) {
      this.scheduleBackgroundSlimming(this.backgroundSlimmingIntervalMs)
    }
  }

  private async runBackgroundSlimmingTick(): Promise<void> {
    if (
      this.disposed ||
      !this.backgroundSlimmingEnabled ||
      this.sessionIndex.isBypassed() ||
      this.backgroundSlimmingInFlight !== undefined
    ) {
      return
    }
    if (this.hasAnyActiveTurn() || this.eventsLoadInFlight.size > 0) {
      this.scheduleBackgroundSlimming(this.backgroundSlimmingIntervalMs)
      return
    }
    const candidates = this.listEligibleSlimmingCandidates()
    if (candidates.length === 0) {
      return
    }

    const run = (async () => {
      for (const candidate of candidates) {
        if (this.disposed || this.hasAnyActiveTurn() || this.eventsLoadInFlight.size > 0) {
          break
        }
        const ok = await this.slimOneColdSessionFile(candidate)
        if (ok) {
          break
        }
      }
    })()

    this.backgroundSlimmingInFlight = run
    try {
      await run
    } finally {
      if (this.backgroundSlimmingInFlight === run) {
        this.backgroundSlimmingInFlight = undefined
      }
      if (!this.disposed) {
        const remaining = this.listEligibleSlimmingCandidates(1)
        if (remaining.length > 0) {
          this.scheduleBackgroundSlimming(this.backgroundSlimmingIntervalMs)
        }
      }
    }
  }

  private async slimOneColdSessionFile(candidate: AcpSlimmingCandidate): Promise<boolean> {
    if (this.disposed) return false
    const tracked = this.trackedSessions.get(candidate.sessionId)
    if (!tracked) {
      if (!existsSync(join(this.sessionsDir, candidate.fileName))) {
        this.sessionIndex.deleteBySessionId(candidate.sessionId)
      } else {
        this.backgroundSlimmingSkipIds.add(candidate.sessionId)
      }
      return false
    }
    if (
      tracked.eventsLoaded ||
      tracked.eventsPinCount > 0 ||
      this.eventsLoadInFlight.has(candidate.sessionId) ||
      this.dirtySessions.has(candidate.sessionId) ||
      tracked.eventsDirty ||
      tracked.eventsDirtyWhileCold ||
      this.isTrackedSessionBusy(tracked)
    ) {
      return false
    }

    const startEpoch = tracked.mutationEpoch
    const filePath = this.sessionFilePath(tracked)
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.slim.tmp`

    try {
      let rawContent: string
      try {
        rawContent = await this.readSessionFile(filePath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          this.backgroundSlimmingSkipIds.add(candidate.sessionId)
        } else {
          this.backgroundSlimmingSkipIds.add(candidate.sessionId)
          console.warn(
            `[metis-acp] skipping background slim for unreadable session ${candidate.sessionId}:`,
            err,
          )
        }
        return false
      }
      if (this.disposed) return false

      let raw: unknown
      try {
        raw = JSON.parse(rawContent) as unknown
      } catch (err) {
        this.backgroundSlimmingSkipIds.add(candidate.sessionId)
        console.warn(
          `[metis-acp] skipping background slim for corrupt session ${candidate.sessionId}:`,
          err,
        )
        return false
      }
      if (!isRec(raw)) {
        this.backgroundSlimmingSkipIds.add(candidate.sessionId)
        return false
      }

      await yieldToEventLoop()
      if (
        this.disposed ||
        this.trackedSessions.get(candidate.sessionId) !== tracked ||
        tracked.mutationEpoch !== startEpoch ||
        tracked.eventsLoaded ||
        tracked.eventsPinCount > 0 ||
        this.eventsLoadInFlight.has(candidate.sessionId) ||
        this.dirtySessions.has(candidate.sessionId) ||
        tracked.eventsDirty ||
        tracked.eventsDirtyWhileCold ||
        this.isTrackedSessionBusy(tracked)
      ) {
        return false
      }

      const extracted = this.extractDiskEventsFromRaw(raw)
      const {
        events: boundedEvents,
        compactedUpToSeq,
        hasPriorUserMessage,
      } = this.coalesceAndBoundEvents(
        extracted.events,
        Math.max(tracked.compactedUpToSeq, extracted.compactedUpToSeq),
      )
      const effectiveCompacted = Math.max(tracked.compactedUpToSeq, compactedUpToSeq)
      const effectiveHasPrior = tracked.hasPriorUserMessage || hasPriorUserMessage
      const meta = this.toPersistedSessionMeta(tracked, {
        compactedUpToSeq: effectiveCompacted,
        slimVersion: ACP_PERSISTED_SLIM_VERSION,
        hasPriorUserMessage: effectiveHasPrior,
      })
      const payload: PersistedAcpSessionFile = {
        ...meta,
        events: boundedEvents,
      }
      const serialized = JSON.stringify(payload) + '\n'

      await writeFile(tmpPath, serialized, 'utf8')

      // Zero-await atomic commit boundary: verify epoch & cold-clean invariants.
      if (
        this.disposed ||
        this.trackedSessions.get(candidate.sessionId) !== tracked ||
        tracked.mutationEpoch !== startEpoch ||
        tracked.eventsLoaded ||
        tracked.eventsPinCount > 0 ||
        this.eventsLoadInFlight.has(candidate.sessionId) ||
        this.dirtySessions.has(candidate.sessionId) ||
        tracked.eventsDirty ||
        tracked.eventsDirtyWhileCold ||
        this.isTrackedSessionBusy(tracked)
      ) {
        return false
      }

      let oldSize = candidate.fileSizeBytes
      try {
        oldSize = Math.floor(statSync(filePath).size)
      } catch {
        // Fallback to indexed size.
      }

      try {
        renameSync(tmpPath, filePath)
      } catch (renameErr) {
        // Never overwrite in place on EPERM/EBUSY; drop temp file and defer retry.
        const retries = (this.backgroundSlimmingRetryCounts.get(candidate.sessionId) ?? 0) + 1
        this.backgroundSlimmingRetryCounts.set(candidate.sessionId, retries)
        if (retries >= BACKGROUND_SLIMMING_MAX_RENAME_RETRIES) {
          this.backgroundSlimmingSkipIds.add(candidate.sessionId)
        }
        console.warn(
          `[metis-acp] deferring background slim rename for ${candidate.sessionId} (attempt ${retries}):`,
          renameErr,
        )
        return false
      }

      let newMtimeMs = Math.floor(this.now())
      let newSize = Buffer.byteLength(serialized, 'utf8')
      try {
        const st = statSync(filePath)
        newMtimeMs = Math.floor(st.mtimeMs)
        newSize = Math.floor(st.size)
      } catch {
        // Best-effort stat after rename.
      }

      this.sessionIndex.upsertOne({
        sessionId: tracked.sessionId,
        fileName: tracked.persistedFileName,
        fileMtimeMs: newMtimeMs,
        fileSizeBytes: newSize,
        slimVersion: ACP_PERSISTED_SLIM_VERSION,
        metaDirty: false,
        eventCount: boundedEvents.length,
        updatedAtMs: this.now(),
        metaJson: JSON.stringify(meta),
      })

      // P1-5: Sync derived sequence/count metadata back to cold TrackedSession.
      tracked.compactedUpToSeq = Math.max(tracked.compactedUpToSeq, effectiveCompacted)
      tracked.persistedCompactedUpToSeq = Math.max(
        tracked.persistedCompactedUpToSeq,
        tracked.compactedUpToSeq,
      )
      tracked.persistedEventCount = boundedEvents.length
      if (effectiveHasPrior) {
        tracked.hasPriorUserMessage = true
      }
      tracked.mutationEpoch += 1
      this.backgroundSlimmingRetryCounts.delete(candidate.sessionId)
      this.backgroundSlimmedFiles += 1
      if (oldSize > newSize) {
        this.backgroundSlimmedSavedBytes += oldSize - newSize
      }
      return true
    } finally {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath)
        }
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }

  private coalesceAndBoundEvents(
    events: readonly AcpSessionEventEnvelope[],
    initialCompactedUpToSeq = 0,
  ): {
    readonly events: AcpSessionEventEnvelope[]
    readonly compactedUpToSeq: number
    readonly hasPriorUserMessage: boolean
  } {
    const coalesced = coalesceSessionEvents(events, this.maxToolOutputBytes)
    const bounded =
      coalesced.length > MAX_BUFFERED_EVENTS_PER_SESSION
        ? coalesced.slice(coalesced.length - MAX_BUFFERED_EVENTS_PER_SESSION)
        : coalesced
    let compactedUpToSeq = initialCompactedUpToSeq
    for (let i = 0; i < bounded.length; i += 1) {
      const prevSeq = i === 0 ? 0 : (bounded[i - 1]?.seq ?? 0)
      const currentSeq = bounded[i]?.seq ?? 0
      if (currentSeq > prevSeq + 1) {
        compactedUpToSeq = Math.max(compactedUpToSeq, currentSeq)
      }
    }
    const hasPriorUserMessage =
      compactedUpToSeq > 0 || bounded.some(isPriorUserMessageEvent)
    return { events: bounded, compactedUpToSeq, hasPriorUserMessage }
  }

  private toPersistedSessionMeta(
    tracked: TrackedSession,
    opts?: {
      readonly compactedUpToSeq?: number
      readonly slimVersion?: 2
      readonly hasPriorUserMessage?: boolean
    },
  ): PersistedAcpSessionMeta {
    const compactedUpToSeq = opts?.compactedUpToSeq ?? tracked.compactedUpToSeq
    const hasPriorUserMessage =
      opts?.hasPriorUserMessage ?? (compactedUpToSeq > 0 || tracked.hasPriorUserMessage)
    const subagentChildren = this.buildSubagentChildrenSummary(tracked)
    return {
      version: 1,
      sessionId: tracked.sessionId,
      driverId: tracked.driverId,
      driverName: tracked.driverName,
      cwd: tracked.cwd,
      ...(tracked.title ? { title: tracked.title } : {}),
      ...(tracked.state === 'running' ||
      tracked.state === 'requires_action' ||
      tracked.state === 'waiting_permission' ||
      tracked.state === 'waiting_elicitation'
        ? { state: tracked.state }
        : tracked.origin === 'subagent' && tracked.state === 'error'
          ? { state: 'error' as const }
          : {}),
      createdAtMs: tracked.createdAtMs,
      lastActivityMs: tracked.lastActivityMs,
      archived: tracked.archived,
      ...(tracked.archivedAtMs !== undefined ? { archivedAtMs: tracked.archivedAtMs } : {}),
      ...(tracked.driverSessionId ? { driverSessionId: tracked.driverSessionId } : {}),
      ...(tracked.model ? { model: tracked.model } : {}),
      ...(tracked.desiredModel ? { desiredModel: tracked.desiredModel } : {}),
      ...(tracked.mode ? { mode: tracked.mode } : {}),
      permissionMode: this.resolvePermissionMode(tracked),
      ...(tracked.permissionGrants && tracked.permissionGrants.size > 0
        ? { permissionGrants: [...tracked.permissionGrants] }
        : {}),
      ...(tracked.roleId ? { roleId: tracked.roleId } : {}),
      ...(tracked.onAsk ? { onAsk: tracked.onAsk } : {}),
      ...(tracked.thoughtLevel ? { thoughtLevel: tracked.thoughtLevel } : {}),
      ...(tracked.protocolVersion ? { protocolVersion: tracked.protocolVersion } : {}),
      ...(tracked.capabilities ? { capabilities: tracked.capabilities } : {}),
      configOptions: tracked.configOptions,
      availableCommands: tracked.availableCommands,
      ...(tracked.plan ? { plan: tracked.plan } : {}),
      ...(tracked.tier ? { tier: tracked.tier } : {}),
      ...(tracked.usage ? { usage: tracked.usage } : {}),
      ...(tracked.lastTelemetry ? { lastTelemetry: tracked.lastTelemetry } : {}),
      ...(tracked.isWorktree !== undefined ? { isWorktree: tracked.isWorktree } : {}),
      ...(tracked.mainRepoRoot ? { mainRepoRoot: tracked.mainRepoRoot } : {}),
      ...(tracked.branch ? { branch: tracked.branch } : {}),
      ...(tracked.origin ? { origin: tracked.origin } : {}),
      ...(tracked.parentSessionId ? { parentSessionId: tracked.parentSessionId } : {}),
      ...(tracked.subagentMode ? { subagentMode: tracked.subagentMode } : {}),
      ...(tracked.subagentLabel ? { subagentLabel: tracked.subagentLabel } : {}),
      ...(tracked.subagentName ? { subagentName: tracked.subagentName } : {}),
      ...(tracked.subagentCanCancel !== undefined
        ? { subagentCanCancel: tracked.subagentCanCancel }
        : {}),
      ...(tracked.subagentSource ? { subagentSource: tracked.subagentSource } : {}),
      ...(tracked.subagentTiming ? { subagentTiming: tracked.subagentTiming } : {}),
      ...(subagentChildren ? { subagentChildren } : {}),
      ...(tracked.forkedFromSessionId ? { forkedFromSessionId: tracked.forkedFromSessionId } : {}),
      ...(tracked.forkedAtSeq !== undefined ? { forkedAtSeq: tracked.forkedAtSeq } : {}),
      ...(tracked.forkedAtCursorId ? { forkedAtCursorId: tracked.forkedAtCursorId } : {}),
      ...(tracked.latestCursorId ? { latestCursorId: tracked.latestCursorId } : {}),
      ...(tracked.additionalDirectories && tracked.additionalDirectories.length > 0
        ? { additionalDirectories: [...tracked.additionalDirectories] }
        : {}),
      ...(tracked.mcpServerNames && tracked.mcpServerNames.length > 0
        ? { mcpServerNames: [...tracked.mcpServerNames] }
        : {}),
      ...(tracked.artifacts && tracked.artifacts.length > 0
        ? { artifacts: tracked.artifacts }
        : {}),
      ...(tracked.historyRevision > 0 ? { historyRevision: tracked.historyRevision } : {}),
      ...(compactedUpToSeq > 0 ? { compactedUpToSeq } : {}),
      ...(opts?.slimVersion ? { slimVersion: opts.slimVersion } : {}),
      ...(hasPriorUserMessage ? { hasPriorUserMessage: true } : {}),
      ...(() => {
        const serializedQueue = serializePersistedPromptQueue(tracked.promptQueue, tracked.workId)
        return serializedQueue && serializedQueue.length > 0
          ? {
              promptQueue: serializedQueue,
              ...(tracked.queuePaused
                ? {
                    queuePaused: true,
                    ...(tracked.queuePausedReason
                      ? { queuePausedReason: tracked.queuePausedReason }
                      : {}),
                  }
                : {}),
            }
          : {}
      })(),
      ...(tracked.interruptedByRestartAtMs !== undefined
        ? { interruptedByRestartAtMs: tracked.interruptedByRestartAtMs }
        : {}),
      ...(tracked.pendingRestartClosure ? { pendingRestartClosure: true } : {}),
      nextSeq: tracked.nextSeq,
    }
  }

  private toPersistedSessionFile(tracked: TrackedSession): PersistedAcpSessionFile {
    const {
      events: boundedEvents,
      compactedUpToSeq,
      hasPriorUserMessage,
    } = this.coalesceAndBoundEvents(tracked.events, tracked.compactedUpToSeq)
    const meta = this.toPersistedSessionMeta(tracked, {
      compactedUpToSeq,
      slimVersion: ACP_PERSISTED_SLIM_VERSION,
      hasPriorUserMessage: tracked.hasPriorUserMessage || hasPriorUserMessage,
    })
    return {
      ...meta,
      events: boundedEvents,
    }
  }

  private clearPendingFlush(sessionId: string): void {
    const existing = this.flushTimers.get(sessionId)
    if (existing) {
      clearTimeout(existing)
      this.flushTimers.delete(sessionId)
    }
    this.dirtySessions.delete(sessionId)
  }

  private scheduleSessionFlush(sessionId: string): void {
    this.dirtySessions.add(sessionId)
    if (this.flushTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.flushTimers.delete(sessionId)
      const tracked = this.trackedSessions.get(sessionId)
      if (!tracked || !this.dirtySessions.has(sessionId)) return
      try {
        this.flushSessionNow(tracked)
      } catch (err) {
        console.warn(`[metis-acp] failed to flush session ${sessionId}:`, err)
      }
    }, SESSION_FLUSH_DEBOUNCE_MS)
    timer.unref?.()
    this.flushTimers.set(sessionId, timer)
  }

  private flushSessionMetadataOnly(tracked: TrackedSession): void {
    // P0-2: Never re-open SQLite or write post-dispose after sessionIndex.close() has run.
    if (this.sessionIndex.isClosed()) {
      return
    }
    if (tracked.eventsLoaded || tracked.eventsDirtyWhileCold || tracked.eventsDirty) {
      this.flushSessionNow(tracked)
      return
    }
    const meta = this.toPersistedSessionMeta(tracked)
    const updated = this.sessionIndex.updateMetadataOnly({
      sessionId: tracked.sessionId,
      metaJson: JSON.stringify(meta),
      updatedAtMs: this.now(),
    })
    if (updated) {
      this.clearPendingFlush(tracked.sessionId)
      tracked.mutationEpoch += 1
      this.scheduleBackgroundSlimmingIfIdle()
      return
    }
    // P0-5: Missing SQLite index row or read-only future-schema bypass.
    // Non-reentrantly hydrate disk events first, then persist full JSON atomically.
    this.ensureSessionEventsLoadedSync(tracked, {
      flushIfDirty: false,
      evictAfter: false,
    })
    this.flushSessionNow(tracked)
  }

  private flushSessionNow(tracked: TrackedSession): void {
    // P0-2: Guard post-close async completions (dispose Phase 1 flushes BEFORE closing sessionIndex).
    if (this.sessionIndex.isClosed()) {
      return
    }
    // Hard invariant: never write an empty events array over a clean cold session file.
    if (!tracked.eventsLoaded && !tracked.eventsDirtyWhileCold) {
      this.flushSessionMetadataOnly(tracked)
      return
    }
    if (!tracked.eventsLoaded && tracked.eventsDirtyWhileCold) {
      this.ensureSessionEventsLoadedSync(tracked, {
        flushIfDirty: false,
        evictAfter: false,
      })
    }
    const existingTimer = this.flushTimers.get(tracked.sessionId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.flushTimers.delete(tracked.sessionId)
    }

    const filePath = this.sessionFilePath(tracked)
    const payload = this.toPersistedSessionFile(tracked)
    try {
      writeJsonFileCompactAtomicSync(filePath, payload)
      let fileMtimeMs = Math.floor(this.now())
      let fileSizeBytes = 0
      try {
        const st = statSync(filePath)
        fileMtimeMs = Math.floor(st.mtimeMs)
        fileSizeBytes = Math.floor(st.size)
      } catch {
        // Best-effort stat after atomic write.
      }
      const { events: persistedEvents, ...persistedMeta } = payload
      this.sessionIndex.upsertOne({
        sessionId: tracked.sessionId,
        fileName: tracked.persistedFileName,
        fileMtimeMs,
        fileSizeBytes,
        slimVersion: ACP_PERSISTED_SLIM_VERSION,
        metaDirty: false,
        eventCount: persistedEvents.length,
        updatedAtMs: this.now(),
        metaJson: JSON.stringify(persistedMeta),
      })
      // Only clear dirty markers AFTER disk + index write succeed (prevents LRU data loss).
      // NOTE: Do NOT advance in-memory `tracked.compactedUpToSeq` from the coalesced disk
      // payload here — live `tracked.events` still holds un-coalesced seqs for incremental
      // `sinceSeq` polling until actual in-memory compaction or cold re-hydration occurs.
      this.dirtySessions.delete(tracked.sessionId)
      tracked.eventsDirty = false
      tracked.eventsDirtyWhileCold = false
      tracked.persistedEventCount = persistedEvents.length
      if (payload.compactedUpToSeq !== undefined) {
        tracked.persistedCompactedUpToSeq = Math.max(
          tracked.persistedCompactedUpToSeq,
          payload.compactedUpToSeq,
        )
      }
      tracked.mutationEpoch += 1
    } catch (err) {
      this.dirtySessions.add(tracked.sessionId)
      throw err
    }

    if (!this.disposed) {
      this.evictHotSessionsIfNeeded('lru', tracked.sessionId)
    }
  }

  private async removePersistedSessionFile(
    sessionId: string,
    persistedFileName?: string,
  ): Promise<void> {
    this.clearPendingFlush(sessionId)
    if (!this.sessionIndex.isClosed()) {
      this.sessionIndex.deleteBySessionId(sessionId)
    }
    const targetPath = persistedFileName
      ? join(this.sessionsDir, persistedFileName)
      : this.sessionFilePath(sessionId)
    try {
      await unlink(targetPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[metis-acp] failed to remove persisted session ${sessionId}:`, err)
      }
    }
    await this.removeSessionAttachmentsDir(sessionId)
  }

  private extractDiskEventsFromRaw(raw: Record<string, unknown>): {
    readonly events: AcpSessionEventEnvelope[]
    readonly maxSeq: number
    readonly compactedUpToSeq: number
    readonly nextSeq: number
  } {
    const rawEvents = Array.isArray(raw.events) ? raw.events : []
    const events: AcpSessionEventEnvelope[] = []
    let maxSeq = 0
    for (const item of rawEvents) {
      if (
        isRec(item) &&
        typeof item.seq === 'number' &&
        Number.isFinite(item.seq) &&
        typeof item.timestamp === 'number' &&
        Number.isFinite(item.timestamp) &&
        isRec(item.event) &&
        typeof item.event.kind === 'string'
      ) {
        const envelope: AcpSessionEventEnvelope = {
          seq: item.seq,
          timestamp: item.timestamp,
          event: item.event as unknown as AcpSessionEvent,
        }
        events.push(
          envelope.event.kind === 'tool_call'
            ? slimSessionEventEnvelope(envelope, {
                maxOutputBytes: this.maxToolOutputBytes,
                deduplicate: true,
              })
            : envelope,
        )
        if (item.seq > maxSeq) maxSeq = item.seq
      }
    }
    const compactedUpToSeq =
      typeof raw.compactedUpToSeq === 'number' && Number.isFinite(raw.compactedUpToSeq)
        ? Math.max(0, raw.compactedUpToSeq)
        : 0
    const parsedNextSeq =
      typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq) ? raw.nextSeq : 1
    const nextSeq = Math.max(parsedNextSeq, maxSeq + 1, 1)
    return { events, maxSeq, compactedUpToSeq, nextSeq }
  }

  private scanRawDiskEventsSummary(raw: Record<string, unknown>): {
    readonly eventCount: number
    readonly maxSeq: number
    readonly compactedUpToSeq: number
    readonly lastCursorId?: string
    readonly hasPriorUserMessage: boolean
  } {
    const rawEvents = Array.isArray(raw.events) ? raw.events : []
    let eventCount = 0
    let maxSeq = 0
    let prevSeq = 0
    let compactedUpToSeq =
      typeof raw.compactedUpToSeq === 'number' && Number.isFinite(raw.compactedUpToSeq)
        ? Math.max(0, raw.compactedUpToSeq)
        : 0
    let lastCursorId: string | undefined
    let hasPriorUserMessage = raw.hasPriorUserMessage === true || compactedUpToSeq > 0

    for (const item of rawEvents) {
      if (
        !isRec(item) ||
        typeof item.seq !== 'number' ||
        !Number.isFinite(item.seq) ||
        typeof item.timestamp !== 'number' ||
        !Number.isFinite(item.timestamp) ||
        !isRec(item.event) ||
        typeof item.event.kind !== 'string'
      ) {
        continue
      }
      eventCount += 1
      if (item.seq > maxSeq) maxSeq = item.seq
      if (item.seq > prevSeq + 1) {
        compactedUpToSeq = Math.max(compactedUpToSeq, item.seq)
      }
      prevSeq = item.seq
      if (item.event.kind === 'cursor_update') {
        const id = optStr(item.event.cursorId)
        if (id) lastCursorId = id
      }
      if (
        !hasPriorUserMessage &&
        ((item.event.kind === 'message_chunk' && item.event.role === 'user') ||
          (item.event.kind === 'session_message' && item.event.role === 'delegated_task'))
      ) {
        hasPriorUserMessage = true
      }
    }

    return {
      eventCount,
      maxSeq,
      compactedUpToSeq,
      ...(lastCursorId ? { lastCursorId } : {}),
      hasPriorUserMessage,
    }
  }

  private async loadPersistedSessionsAsync(): Promise<void> {
    const startPerfMs = performance.now()
    try {
      let entries: string[]
      try {
        entries = await readdir(this.sessionsDir)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return
        }
        console.warn(`[metis-acp] failed to read sessions directory ${this.sessionsDir}:`, err)
        return
      }
      if (this.disposed) return

      const jsonEntries = entries.filter((entry) => entry.endsWith('.json'))
      if (jsonEntries.length === 0 && !existsSync(this.sessionIndex.dbPath)) {
        return
      }

      const existingRows = this.sessionIndex.loadAllRows()
      if (this.disposed) return

      const rowByFileName = new Map<string, AcpSessionIndexRow>()
      const jsonSet = new Set<string>(jsonEntries)
      const orphanFileNames: string[] = []
      for (const row of existingRows) {
        rowByFileName.set(row.fileName, row)
        // P1-4: Double-check against concurrent createSession before pruning orphan index rows.
        if (
          !jsonSet.has(row.fileName) &&
          !this.trackedSessions.has(row.sessionId) &&
          !existsSync(join(this.sessionsDir, row.fileName))
        ) {
          orphanFileNames.push(row.fileName)
        }
      }
      if (orphanFileNames.length > 0 && !this.disposed) {
        this.sessionIndex.deleteByFileNames(orphanFileNames)
      }

      interface StartupIndexMiss {
        readonly index: number
        readonly entry: string
        readonly fullPath: string
        readonly fileMtimeMs: number
        readonly fileSizeBytes: number
      }

      const loadedSessions: Array<TrackedSession | undefined> = new Array(jsonEntries.length)
      const misses: StartupIndexMiss[] = []
      const statConcurrency = Math.min(
        STARTUP_INDEX_STAT_CONCURRENCY,
        Math.max(1, jsonEntries.length),
      )
      let statCursor = 0
      await Promise.all(
        Array.from({ length: statConcurrency }, async () => {
          while (statCursor < jsonEntries.length && !this.disposed) {
            const index = statCursor
            statCursor += 1
            const entry = jsonEntries[index]!
            const fullPath = join(this.sessionsDir, entry)
            let fileMtimeMs: number
            let fileSizeBytes: number
            try {
              const st = await stat(fullPath)
              fileMtimeMs = Math.floor(st.mtimeMs)
              fileSizeBytes = Math.floor(st.size)
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(`[metis-acp] failed to stat persisted session ${entry}:`, err)
              }
              continue
            }
            if (this.disposed) return

            const cachedRow = rowByFileName.get(entry)
            if (
              cachedRow &&
              cachedRow.fileMtimeMs === fileMtimeMs &&
              cachedRow.fileSizeBytes === fileSizeBytes
            ) {
              const hydratedCold = this.hydrateColdTrackedSessionFromRow(cachedRow)
              if (hydratedCold) {
                loadedSessions[index] = hydratedCold
                this.startupIndexHits += 1
                continue
              }
            }
            misses.push({ index, entry, fullPath, fileMtimeMs, fileSizeBytes })
          }
        }),
      )

      if (this.disposed) return

      if (misses.length > 0) {
        const pendingUpserts: AcpSessionIndexRow[] = []
        const flushPendingUpserts = (): void => {
          if (pendingUpserts.length === 0 || this.disposed) return
          const batch = pendingUpserts.splice(0, pendingUpserts.length)
          this.sessionIndex.upsertBatch(batch)
        }

        const jsonConcurrency = Math.min(STARTUP_INDEX_JSON_CONCURRENCY, misses.length)
        let missCursor = 0
        await Promise.all(
          Array.from({ length: jsonConcurrency }, async () => {
            while (missCursor < misses.length && !this.disposed) {
              const miss = misses[missCursor]!
              missCursor += 1
              try {
                const content = await this.readSessionFile(miss.fullPath)
                if (this.disposed) return
                const raw = JSON.parse(content) as unknown
                const parsed = this.parseColdPersistedSession(miss.entry, raw)
                if (!parsed) {
                  this.startupSkippedCorrupt += 1
                  continue
                }
                loadedSessions[miss.index] = parsed.tracked
                this.startupIndexedFromJson += 1
                pendingUpserts.push({
                  sessionId: parsed.tracked.sessionId,
                  fileName: miss.entry,
                  fileMtimeMs: miss.fileMtimeMs,
                  fileSizeBytes: miss.fileSizeBytes,
                  slimVersion: parsed.slimVersion,
                  metaDirty: false,
                  eventCount: parsed.tracked.persistedEventCount,
                  updatedAtMs: this.now(),
                  metaJson: JSON.stringify(parsed.meta),
                })
                if (pendingUpserts.length >= STARTUP_INDEX_UPSERT_BATCH_SIZE) {
                  flushPendingUpserts()
                }
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                  this.startupSkippedCorrupt += 1
                  console.warn(
                    `[metis-acp] skipping corrupt persisted session file ${miss.entry}:`,
                    err,
                  )
                }
              }
            }
          }),
        )

        if (this.disposed) return
        flushPendingUpserts()
      }

      if (this.disposed) return

      for (const tracked of loadedSessions) {
        if (!tracked) continue
        // Never overwrite a session created concurrently in memory before warm-up finished.
        if (this.trackedSessions.has(tracked.sessionId)) continue
        this.trackedSessions.set(tracked.sessionId, tracked)
      }

      // Reconcile parent subagentChildren catalogs from loaded child sessions in creation order.
      const loadedChildren = [...this.trackedSessions.values()]
        .filter((s) => s.origin === 'subagent' && s.parentSessionId)
        .sort((a, b) => {
          if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs
          return a.sessionId.localeCompare(b.sessionId)
        })
      for (const child of loadedChildren) {
        const parent = child.parentSessionId
          ? this.trackedSessions.get(child.parentSessionId)
          : undefined
        if (parent) {
          if (parent.archived && !child.archived) {
            child.archived = true
            child.archivedAtMs =
              parent.archivedAtMs ?? child.archivedAtMs ?? child.lastActivityMs
            child.state = child.state === 'error' ? 'error' : 'idle'
            this.flushSessionMetadataOnly(child)
          }
          this.upsertParentSubagentChild(parent, child)
        }
      }

      this.startupTotalSessions = this.trackedSessions.size
      this.startupLoadDurationMs = Math.max(0, Math.round(performance.now() - startPerfMs))

      if (jsonEntries.length > 0 && !this.disposed) {
        console.log(
          `[metis-acp] loaded ${this.startupTotalSessions} persisted sessions in ${this.startupLoadDurationMs}ms (indexHits=${this.startupIndexHits}, indexedFromJson=${this.startupIndexedFromJson}, skippedCorrupt=${this.startupSkippedCorrupt})`,
        )
        if (this.backgroundSlimmingEnabled && !this.sessionIndex.isBypassed()) {
          this.scheduleBackgroundSlimming(this.backgroundSlimmingInitialDelayMs)
        }
      }
    } finally {
      this.startupLoadDurationMs = Math.max(0, Math.round(performance.now() - startPerfMs))
      this.persistedLoaded = true
    }
  }

  private hydrateColdTrackedSessionFromRow(
    row: AcpSessionIndexRow,
  ): TrackedSession | undefined {
    let raw: unknown
    try {
      raw = JSON.parse(row.metaJson) as unknown
    } catch {
      return undefined
    }
    if (!isRec(raw)) return undefined
    const compactedUpToSeq =
      typeof raw.compactedUpToSeq === 'number' && Number.isFinite(raw.compactedUpToSeq)
        ? Math.max(0, raw.compactedUpToSeq)
        : 0
    return this.buildTrackedSessionFromPersistedMeta(row.fileName, raw, {
      persistedEventCount: row.eventCount,
      compactedUpToSeq,
      hasPriorUserMessage: raw.hasPriorUserMessage === true || compactedUpToSeq > 0,
    })
  }

  private parseColdPersistedSession(
    entry: string,
    raw: unknown,
  ):
    | {
        readonly tracked: TrackedSession
        readonly meta: PersistedAcpSessionMeta
        readonly slimVersion: number
      }
    | undefined {
    if (!isRec(raw)) {
      console.warn(`[metis-acp] skipping invalid persisted session file: ${entry}`)
      return undefined
    }
    const summary = this.scanRawDiskEventsSummary(raw)
    const tracked = this.buildTrackedSessionFromPersistedMeta(entry, raw, {
      persistedEventCount: summary.eventCount,
      derivedMaxSeq: summary.maxSeq,
      compactedUpToSeq: summary.compactedUpToSeq,
      derivedLatestCursorId: summary.lastCursorId,
      hasPriorUserMessage: summary.hasPriorUserMessage,
    })
    if (!tracked) return undefined
    const slimVersion = raw.slimVersion === ACP_PERSISTED_SLIM_VERSION ? ACP_PERSISTED_SLIM_VERSION : 1
    const meta = this.toPersistedSessionMeta(tracked, {
      compactedUpToSeq: tracked.compactedUpToSeq,
      ...(slimVersion === ACP_PERSISTED_SLIM_VERSION
        ? { slimVersion: ACP_PERSISTED_SLIM_VERSION }
        : {}),
      hasPriorUserMessage: tracked.hasPriorUserMessage,
    })
    return { tracked, meta, slimVersion }
  }

  private buildTrackedSessionFromPersistedMeta(
    entry: string,
    raw: Record<string, unknown>,
    opts: {
      readonly persistedEventCount: number
      readonly derivedMaxSeq?: number
      readonly compactedUpToSeq: number
      readonly derivedLatestCursorId?: string
      readonly hasPriorUserMessage: boolean
    },
  ): TrackedSession | undefined {
    const sessionId = optStr(raw.sessionId)
    const driverId = optStr(raw.driverId)
    const cwd = optStr(raw.cwd)
    if (!sessionId || !driverId || !cwd) {
      console.warn(`[metis-acp] skipping incomplete persisted session file: ${entry}`)
      return undefined
    }
    const createdAtMs =
      typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs)
        ? raw.createdAtMs
        : this.now()
    const lastActivityMs =
      typeof raw.lastActivityMs === 'number' && Number.isFinite(raw.lastActivityMs)
        ? raw.lastActivityMs
        : createdAtMs
    const parsedNextSeq =
      typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq) ? raw.nextSeq : 1
    const nextSeq = Math.max(parsedNextSeq, (opts.derivedMaxSeq ?? 0) + 1, 1)
    const configOptions = Array.isArray(raw.configOptions)
      ? (raw.configOptions as AcpConfigOption[])
      : []
    const availableCommands = Array.isArray(raw.availableCommands)
      ? (raw.availableCommands as AcpSlashCommand[])
      : []
    const derived = deriveConfigMetadata(configOptions)
    const model = optStr(raw.model) ?? derived.model
    const desiredModel = optStr(raw.desiredModel) ?? model
    const mode = optStr(raw.mode) ?? derived.mode
    const permissionMode =
      parseHostPermissionMode(raw.permissionMode) ??
      legacyHostPermissionModeFromAcpMode(mode) ??
      'default'
    const permissionGrants = new Set(
      Array.isArray(raw.permissionGrants)
        ? raw.permissionGrants.filter(
            (value): value is string => typeof value === 'string' && value.trim().length > 0,
          )
        : [],
    )
    const rawRoleId = optStr(raw.roleId)
    const roleId = rawRoleId && isValidRoleId(rawRoleId) ? rawRoleId : undefined
    const onAsk = parseMetisOnAskPolicy(raw.onAsk)
    const thoughtLevel = optStr(raw.thoughtLevel) ?? derived.thoughtLevel
    const protocolVersion: AcpProtocolVersion | undefined =
      raw.protocolVersion === 1 || raw.protocolVersion === 2 ? raw.protocolVersion : undefined
    const driverName =
      optStr(raw.driverName) ?? this.getDriver(driverId)?.displayName ?? driverId
    const origin: HostSessionOrigin | undefined =
      raw.origin === 'subagent' || raw.origin === 'sidecar' ? raw.origin : undefined
    const parentSessionId = optStr(raw.parentSessionId)
    const subagentMode =
      parsePersistedSubagentMode(raw.subagentMode) ?? (origin === 'subagent' ? 'one-shot' : undefined)
    const subagentLabel = optStr(raw.subagentLabel)
    const subagentName = optStr(raw.subagentName)
    const subagentCanCancel =
      typeof raw.subagentCanCancel === 'boolean' ? raw.subagentCanCancel : undefined
    const subagentSource: AcpSubagentSource | undefined =
      raw.subagentSource === 'protocol' ||
      raw.subagentSource === 'agy-brain' ||
      raw.subagentSource === 'metis-delegation'
        ? raw.subagentSource
        : undefined
    const wasActiveBeforeRestart =
      raw.state === 'running' ||
      raw.state === 'requires_action' ||
      raw.state === 'waiting_permission' ||
      raw.state === 'waiting_elicitation'
    const needsRestartClosure = wasActiveBeforeRestart || raw.pendingRestartClosure === true
    const restoredState: AcpTrackedSessionState =
      origin === 'subagent' && raw.state === 'error' ? 'error' : 'idle'
    const restoredPromptQueue = deserializePersistedPromptQueue(sessionId, raw.promptQueue)
    const restoredQueuePaused = restoredPromptQueue.length > 0
    const restoredQueuePausedReason: 'host_restart' | 'recovery_failed' | undefined =
      restoredQueuePaused
        ? raw.queuePausedReason === 'recovery_failed'
          ? 'recovery_failed'
          : 'host_restart'
        : undefined
    const persistedInterruptedAtMs =
      typeof raw.interruptedByRestartAtMs === 'number' &&
      Number.isFinite(raw.interruptedByRestartAtMs) &&
      raw.interruptedByRestartAtMs > 0
        ? raw.interruptedByRestartAtMs
        : undefined
    const subagentTiming = parsePersistedSubagentTiming(raw.subagentTiming, true)
    const subagentChildren = parsePersistedSubagentChildren(raw.subagentChildren)
    const forkedFromSessionId = optStr(raw.forkedFromSessionId)
    const forkedAtSeq =
      typeof raw.forkedAtSeq === 'number' && Number.isFinite(raw.forkedAtSeq) && raw.forkedAtSeq >= 0
        ? Math.floor(raw.forkedAtSeq)
        : undefined
    const forkedAtCursorId = optStr(raw.forkedAtCursorId)
    const latestCursorId = optStr(raw.latestCursorId) ?? opts.derivedLatestCursorId
    const additionalDirectories = Array.isArray(raw.additionalDirectories)
      ? normalizeAdditionalDirectories(
          raw.additionalDirectories.filter((d): d is string => typeof d === 'string'),
          cwd,
        )
      : []
    const mcpServerNames = Array.isArray(raw.mcpServerNames)
      ? normalizeMcpServerNames(
          raw.mcpServerNames.filter((n): n is string => typeof n === 'string'),
        )
      : []
    const artifacts = normalizePersistedArtifacts(sessionId, raw.artifacts)
    const historyRevision =
      typeof raw.historyRevision === 'number' &&
      Number.isFinite(raw.historyRevision) &&
      raw.historyRevision >= 0
        ? Math.floor(raw.historyRevision)
        : 0

    return {
      sessionId,
      driverId,
      driverName,
      cwd,
      ...(optStr(raw.title) ? { title: optStr(raw.title) } : {}),
      state: restoredState,
      createdAtMs,
      lastActivityMs,
      archived: raw.archived === true,
      ...(typeof raw.archivedAtMs === 'number' && Number.isFinite(raw.archivedAtMs)
        ? { archivedAtMs: raw.archivedAtMs }
        : {}),
      ...(optStr(raw.driverSessionId) ? { driverSessionId: optStr(raw.driverSessionId) } : {}),
      ...(model ? { model } : {}),
      ...(desiredModel ? { desiredModel } : {}),
      ...(mode ? { mode } : {}),
      permissionMode,
      ...(permissionGrants.size > 0 ? { permissionGrants } : {}),
      ...(roleId ? { roleId } : {}),
      ...(onAsk ? { onAsk } : {}),
      ...(thoughtLevel ? { thoughtLevel } : {}),
      ...(protocolVersion ? { protocolVersion } : {}),
      ...(isRec(raw.capabilities)
        ? { capabilities: raw.capabilities as unknown as AcpAgentCapabilities }
        : {}),
      ...(typeof raw.isWorktree === 'boolean' ? { isWorktree: raw.isWorktree } : {}),
      ...(optStr(raw.mainRepoRoot) ? { mainRepoRoot: optStr(raw.mainRepoRoot) } : {}),
      ...(optStr(raw.branch) ? { branch: optStr(raw.branch) } : {}),
      configOptions,
      availableCommands,
      plan: normalizePersistedPlanSnapshot(raw.plan),
      ...(isRec(raw.tier) ? { tier: raw.tier as unknown as AcpTierInfo } : {}),
      ...(isRec(raw.usage)
        ? { usage: mergeUsageSnapshots(undefined, raw.usage as unknown as AcpUsageSnapshot) }
        : {}),
      ...(isRec(raw.lastTelemetry)
        ? { lastTelemetry: raw.lastTelemetry as unknown as AcpTurnTelemetry }
        : {}),
      ...(origin ? { origin } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(subagentMode ? { subagentMode } : {}),
      ...(subagentLabel ? { subagentLabel } : {}),
      ...(subagentName ? { subagentName } : {}),
      ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
      ...(subagentSource ? { subagentSource } : {}),
      ...(subagentTiming ? { subagentTiming } : {}),
      ...(subagentChildren ? { subagentChildren } : {}),
      ...(forkedFromSessionId ? { forkedFromSessionId } : {}),
      ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
      ...(forkedAtCursorId ? { forkedAtCursorId } : {}),
      ...(latestCursorId ? { latestCursorId } : {}),
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(mcpServerNames.length > 0 ? { mcpServerNames } : {}),
      ...(artifacts ? { artifacts } : {}),
      persistedFileName: entry,
      eventsLoaded: false,
      hasPriorUserMessage: opts.hasPriorUserMessage,
      persistedEventCount: opts.persistedEventCount,
      persistedCompactedUpToSeq: opts.compactedUpToSeq,
      estimatedEventsBytes: 0,
      lastEventsAccessMs: 0,
      eventsPinCount: 0,
      eventsDirty: false,
      eventsDirtyWhileCold: false,
      mutationEpoch: 0,
      events: [],
      nextSeq,
      compactedUpToSeq: opts.compactedUpToSeq,
      historyRevision,
      activePrompts: 0,
      applyingConfigCount: 0,
      promptQueue: restoredPromptQueue,
      ...(restoredQueuePaused ? { queuePaused: true } : {}),
      ...(restoredQueuePausedReason ? { queuePausedReason: restoredQueuePausedReason } : {}),
      ...(needsRestartClosure
        ? {
            wasInterruptedByRestart: true,
            pendingRestartClosure: true,
          }
        : {}),
      ...(persistedInterruptedAtMs !== undefined
        ? { interruptedByRestartAtMs: persistedInterruptedAtMs }
        : {}),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      compactionSummaryBuffers: new Map(),
      terminalToToolCallId: new Map(),
      latestTerminalOutputs: new Map(),
    }
  }

  private loadConfig(): AcpEnginesConfigFile {
    if (!existsSync(this.configFile)) return emptyConfig()
    try {
      const parsed = JSON.parse(readFileSync(this.configFile, 'utf8')) as unknown
      if (!isRec(parsed)) return emptyConfig()
      const engines: Record<string, StoredEngineEntry> = {}
      if (isRec(parsed.engines)) {
        for (const [id, entry] of Object.entries(parsed.engines)) {
          if (!isRec(entry)) continue
          const override = optStr(entry.commandOverride)
          const defaultMcpServerNames = Array.isArray(entry.defaultMcpServerNames)
            ? normalizeMcpServerNames(
                entry.defaultMcpServerNames.filter((n): n is string => typeof n === 'string'),
              )
            : []
          engines[id] = {
            enabled: entry.enabled === true,
            ...(override ? { commandOverride: override } : {}),
            ...(defaultMcpServerNames.length > 0 ? { defaultMcpServerNames } : {}),
          }
        }
      }
      const customDrivers: StoredCustomDriver[] = []
      if (Array.isArray(parsed.customDrivers)) {
        for (const d of parsed.customDrivers) {
          if (!isRec(d)) continue
          const id = optStr(d.id)
          const command = optStr(d.command)
          if (!id || !command) continue
          customDrivers.push({
            id,
            displayName: optStr(d.displayName) ?? id,
            command,
            args: Array.isArray(d.args) ? d.args.filter((a): a is string => typeof a === 'string') : [],
            ...(typeof d.maxMcpSchemaBytes === 'number' ? { maxMcpSchemaBytes: d.maxMcpSchemaBytes } : {}),
          })
        }
      }
      return { version: 1, engines, customDrivers }
    } catch {
      return emptyConfig()
    }
  }

  private saveEngineEntry(driverId: string, entry: StoredEngineEntry): void {
    this.config = {
      ...this.config,
      engines: {
        ...this.config.engines,
        [driverId]: entry,
      },
    }
    this.persistConfig()
  }

  private persistConfig(): void {
    mkdirSync(dirname(this.configFile), { recursive: true })
    writeFileSync(this.configFile, JSON.stringify(this.config, null, 2) + '\n', 'utf8')
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string> {
  const declaredLen = request.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new AcpServiceError(413, 'BODY_TOO_LARGE', 'body_too_large')
    }
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new AcpServiceError(413, 'BODY_TOO_LARGE', 'body_too_large')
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
          throw new AcpServiceError(413, 'BODY_TOO_LARGE', 'body_too_large')
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await readBoundedRequestText(request, MAX_HOST_RUNTIME_BODY_BYTES)
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text) as unknown
    return isRec(parsed) ? parsed : {}
  } catch {
    throw new JsonRpcError(-32700, 'Invalid JSON request body')
  }
}

const MAX_PERSISTED_PROMPT_QUEUE_ITEMS = 32
const MAX_PERSISTED_PROMPT_QUEUE_TEXT_BYTES = 64 * 1024
const RESTART_TOOL_INTERRUPTION_LINE = '[metis] Tool execution interrupted by host restart'

function truncateUtf8Safe(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let out = ''
  let used = 0
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return out
}

function serializePersistedPromptQueue(
  entries: readonly QueuedAcpPromptEntry[],
  workId?: string,
): PersistedQueuedAcpPromptEntry[] | undefined {
  if (entries.length === 0) return undefined
  const out: PersistedQueuedAcpPromptEntry[] = []
  for (const entry of entries) {
    if (out.length >= MAX_PERSISTED_PROMPT_QUEUE_ITEMS) break
    if (entry.internalOpts?.promptOrigin && entry.internalOpts.promptOrigin !== 'user') continue
    const rawText =
      typeof entry.params.text === 'string' && entry.params.text.trim().length > 0
        ? entry.params.text
        : entry.params.blocks?.find((b) => b.type === 'text' && b.text.trim().length > 0)?.type ===
            'text'
          ? (
              entry.params.blocks.find((b) => b.type === 'text' && b.text.trim().length > 0) as {
                readonly type: 'text'
                readonly text: string
              }
            ).text
          : entry.previewText
    const boundedText = truncateUtf8Safe(rawText, MAX_PERSISTED_PROMPT_QUEUE_TEXT_BYTES)
    const boundedPreview = truncateUtf8Safe(
      entry.previewText || boundedText,
      Math.min(2_048, MAX_PERSISTED_PROMPT_QUEUE_TEXT_BYTES),
    )
    if (!boundedPreview.trim() && !boundedText.trim()) continue
    out.push({
      id: entry.id,
      previewText: boundedPreview,
      ...(boundedText ? { text: boundedText } : {}),
      createdAt: entry.createdAtMs,
      ...(entry.params.idempotencyKey ? { idempotencyKey: entry.params.idempotencyKey } : {}),
      ...(workId ? { workId } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function deserializePersistedPromptQueue(
  sessionId: string,
  raw: unknown,
): QueuedAcpPromptEntry[] {
  if (!Array.isArray(raw)) return []
  const out: QueuedAcpPromptEntry[] = []
  const seenIds = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_PERSISTED_PROMPT_QUEUE_ITEMS) break
    if (!isRec(item)) continue
    const id = optStr(item.id)
    const rawText = optStr(item.text) ?? optStr(item.previewText)
    if (!id || !rawText || seenIds.has(id)) continue
    seenIds.add(id)
    const boundedText = truncateUtf8Safe(rawText, MAX_PERSISTED_PROMPT_QUEUE_TEXT_BYTES)
    const boundedPreview = truncateUtf8Safe(
      optStr(item.previewText) ?? boundedText,
      Math.min(2_048, MAX_PERSISTED_PROMPT_QUEUE_TEXT_BYTES),
    )
    const createdAtMs =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt > 0
        ? item.createdAt
        : Date.now()
    const idempotencyKey = optStr(item.idempotencyKey)
    out.push({
      id,
      createdAtMs,
      previewText: boundedPreview,
      params: {
        sessionId,
        text: boundedText,
        blocks: [{ type: 'text', text: boundedText }],
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    })
  }
  return out
}

function closeDanglingToolCallsForRestart(events: AcpSessionEventEnvelope[]): number {
  const lastIndexByToolCallId = new Map<string, number>()
  for (let i = 0; i < events.length; i += 1) {
    const env = events[i]!
    if (env.event.kind === 'tool_call') {
      lastIndexByToolCallId.set(env.event.tool.toolCallId, i)
    }
  }
  let closed = 0
  for (const idx of lastIndexByToolCallId.values()) {
    const env = events[idx]!
    if (env.event.kind !== 'tool_call') continue
    const tool = env.event.tool
    const isDangling =
      tool.status === undefined ||
      tool.status === 'pending' ||
      tool.status === 'in_progress' ||
      tool.streaming === true
    if (!isDangling) continue
    const alreadyHasLine =
      (typeof tool.textContent === 'string' &&
        tool.textContent.includes(RESTART_TOOL_INTERRUPTION_LINE)) ||
      (typeof tool.outputTail === 'string' &&
        tool.outputTail.includes(RESTART_TOOL_INTERRUPTION_LINE))
    const nextTextContent = alreadyHasLine
      ? tool.textContent
      : tool.textContent
        ? `${tool.textContent}\n${RESTART_TOOL_INTERRUPTION_LINE}`
        : RESTART_TOOL_INTERRUPTION_LINE
    const nextOutputTail = alreadyHasLine
      ? tool.outputTail
      : tool.outputTail
        ? `${tool.outputTail}\n${RESTART_TOOL_INTERRUPTION_LINE}`
        : RESTART_TOOL_INTERRUPTION_LINE
    events[idx] = {
      ...env,
      event: {
        ...env.event,
        tool: {
          ...tool,
          status: 'failed',
          streaming: false,
          ...(nextTextContent !== undefined ? { textContent: nextTextContent } : {}),
          ...(nextOutputTail !== undefined ? { outputTail: nextOutputTail } : {}),
        },
      },
    }
    closed += 1
  }
  return closed
}

/**
 * Compile a bounded (`<= maxBytes`, default 6 KiB) transcript recovery digest when an
 * ACP engine falls back from `session/resume` to `session/new` (`resumed: false`) on a
 * session that already had prior turns (Invariant I6).
 */
export function buildCompactTranscriptRecoveryDigest(
  events: readonly AcpSessionEventEnvelope[],
  maxBytes: number = 6_144,
): string {
  const effectiveMaxBytes = Math.max(256, Math.trunc(maxBytes))
  const turns: Array<{ readonly role: 'user' | 'assistant'; text: string }> = []
  const latestToolById = new Map<string, AcpEnrichedToolCallSnapshot>()
  const toolOrder: string[] = []

  for (const env of events) {
    const ev = env.event
    if (ev.kind === 'message_chunk' && (ev.role === 'user' || ev.role === 'assistant')) {
      const piece = ev.text
      if (!piece) continue
      const last = turns[turns.length - 1]
      if (last && last.role === ev.role) {
        last.text += piece
      } else {
        turns.push({ role: ev.role, text: piece })
      }
    } else if (ev.kind === 'session_message') {
      const piece = ev.text?.trim()
      if (!piece) continue
      if (ev.role === 'delegated_task') {
        turns.push({ role: 'user', text: piece })
      } else if (ev.role === 'child_reply') {
        turns.push({ role: 'assistant', text: piece })
      }
    } else if (ev.kind === 'tool_call') {
      const id = ev.tool.toolCallId
      if (!latestToolById.has(id)) {
        toolOrder.push(id)
      }
      latestToolById.set(id, ev.tool)
    }
  }

  const recentTurns = turns
    .map((t) => ({ role: t.role, text: t.text.replace(/\s+/g, ' ').trim() }))
    .filter((t) => t.text.length > 0)
    .slice(-6)
  const recentTools = toolOrder
    .slice(-8)
    .map((id) => latestToolById.get(id)!)
    .filter(Boolean)

  if (recentTurns.length === 0 && recentTools.length === 0) {
    return ''
  }

  const openTag = '<METIS_SESSION_RECOVERY_DIGEST>\n'
  const intro =
    'Note: Engine session/resume fell back to a fresh engine session; below is a compact digest of recent prior conversation & tool outcomes from Metis persistence.\n'
  const closeTag = '\n</METIS_SESSION_RECOVERY_DIGEST>'
  const overheadBytes = Buffer.byteLength(openTag + intro + closeTag, 'utf8')
  const bodyBudget = Math.max(64, effectiveMaxBytes - overheadBytes)

  const lines: string[] = []
  if (recentTurns.length > 0) {
    lines.push('[RECENT_TURNS]')
    for (const turn of recentTurns) {
      const label = turn.role === 'user' ? 'User' : 'Assistant'
      lines.push(`- ${label}: ${truncateUtf8Safe(turn.text, 480)}`)
    }
  }
  if (recentTools.length > 0) {
    lines.push('[RECENT_TOOL_OUTCOMES]')
    for (const tool of recentTools) {
      const name = tool.title ?? tool.name ?? tool.toolCallId
      const status = tool.status ?? 'unknown'
      const rawExcerpt = (tool.outputTail ?? tool.textContent ?? '').replace(/\s+/g, ' ').trim()
      const excerpt = rawExcerpt ? ` — ${truncateUtf8Safe(rawExcerpt, 160)}` : ''
      lines.push(`- ${truncateUtf8Safe(name, 80)} [${status}]${excerpt}`)
    }
  }

  const body = truncateUtf8Safe(lines.join('\n'), bodyBudget)
  return `${openTag}${intro}${body}${closeTag}`
}

export interface AcpFetchHandlerOptions {
  readonly getLifecycleCoordinator?: () =>
    | { readonly assertNotDrainingForIntake: () => Response | null }
    | undefined
}

export function createAcpFetchHandler(
  service: MetisAcpService,
  options?: AcpFetchHandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname.replace(/\/+$/, '')
    const method = request.method.toUpperCase()

    try {
      if (pathname === ACP_ROUTES.engines && method === 'GET') {
        const probe = url.searchParams.get('probe') === '1' || url.searchParams.get('probe') === 'true'
        const engines = await service.listEngines({ probe })
        return jsonResponse({
          engines,
          hasEnabled: service.hasEnabledEngines(),
          quotaRevision: service.getQuotaRevision(),
        })
      }

      if (pathname === ACP_ROUTES.engineConnect && method === 'POST') {
        const body = await readJsonBody(request)
        const driverId = optStr(body.driverId)
        if (!driverId) return jsonResponse({ error: 'missing_driver_id' }, 400)
        const engine = await service.connectEngine(driverId, {
          commandOverride: typeof body.commandOverride === 'string' ? body.commandOverride : undefined,
          ...(optStr(body.cwd) ? { cwd: optStr(body.cwd) } : {}),
        })
        return jsonResponse({ engine })
      }

      if (pathname === ACP_ROUTES.engineDisconnect && method === 'POST') {
        const body = await readJsonBody(request)
        const driverId = optStr(body.driverId)
        if (!driverId) return jsonResponse({ error: 'missing_driver_id' }, 400)
        await service.disconnectEngine(driverId)
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.engineCustom && method === 'POST') {
        const body = await readJsonBody(request)
        if (body.action === 'delete') {
          const driverId = optStr(body.driverId) ?? optStr(body.id)
          if (!driverId) return jsonResponse({ error: 'missing_driver_id' }, 400)
          await service.deleteCustomDriver(driverId)
          return jsonResponse({ ok: true })
        }
        const id = optStr(body.id)
        const command = optStr(body.command)
        if (!id || !command) return jsonResponse({ error: 'missing_custom_driver_fields' }, 400)
        const args = Array.isArray(body.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : typeof body.args === 'string'
            ? body.args.split(/\s+/).filter(Boolean)
            : []
        const engine = service.saveCustomDriver({
          id,
          displayName: optStr(body.displayName) ?? id,
          command,
          args,
        })
        return jsonResponse({ engine })
      }

      if (pathname === ACP_ROUTES.quota && method === 'GET') {
        const driverId = optStr(url.searchParams.get('driverId'))
        const modeParam = url.searchParams.get('mode')
        const mode = modeParam === 'auto' ? 'auto' : 'manual'
        const result = await service.refreshQuotaDetailed(driverId, { mode })
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessions && method === 'GET') {
        await service.ensurePersistedSessionsLoaded()
        await service.refreshAgySubagents()
        const includeSidecar = url.searchParams.get('includeSidecar') === '1'
        const rawSessions = service.listSessions()
        const sessions = includeSidecar
          ? rawSessions
          : rawSessions.filter((s) => s.origin !== 'sidecar')
        return jsonResponse({ sessions })
      }

      if (pathname === ACP_ROUTES.sessions && method === 'POST') {
        const body = await readJsonBody(request)
        const driverId = optStr(body.driverId)
        const cwd = optStr(body.cwd)
        if (!driverId || !cwd) return jsonResponse({ error: 'missing_driver_or_cwd' }, 400)
        const additionalDirectories = Array.isArray(body.additionalDirectories)
          ? body.additionalDirectories.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          : undefined
        const mcpServerNames = Array.isArray(body.mcpServerNames)
          ? body.mcpServerNames
              .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
              .map((n) => n.trim())
          : undefined
        const mcpServers = Array.isArray(body.mcpServers) ? (body.mcpServers as AcpMcpServerSpec[]) : undefined
        const roleId = optStr(body.roleId)
        const onAsk = parseMetisOnAskPolicy(body.onAsk)
        const session = await service.createSession({
          driverId,
          cwd,
          additionalDirectories,
          ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
          mcpServers,
          title: optStr(body.title),
          ...(roleId ? { roleId } : {}),
          ...(onAsk ? { onAsk } : {}),
          isWorktree: typeof body.isWorktree === 'boolean' ? body.isWorktree : undefined,
          mainRepoRoot: optStr(body.mainRepoRoot),
          branch: optStr(body.branch),
        })
        return jsonResponse({ session })
      }

      if (pathname === ACP_ROUTES.sessionEvents && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        const rawSince = url.searchParams.get('sinceSeq') ?? url.searchParams.get('afterSeq')
        const sinceSeq = rawSince ? Number(rawSince) : 0
        const rawWaitMs = url.searchParams.get('waitMs')
        const waitMs = rawWaitMs !== null && rawWaitMs.trim() !== '' ? Number(rawWaitMs) : undefined
        const rawIncludeMeta = url.searchParams.get('includeMeta')
        const includeMeta =
          rawIncludeMeta === '0' || rawIncludeMeta === 'false' ? false : undefined
        const metaVersion = optStr(url.searchParams.get('metaVersion'))
        const data = await service.getSessionEventsAsync(sessionId, {
          sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
          ...(waitMs !== undefined && Number.isFinite(waitMs) ? { waitMs } : {}),
          ...(includeMeta !== undefined ? { includeMeta } : {}),
          ...(metaVersion ? { metaVersion } : {}),
          signal: request.signal,
        })
        return jsonResponse(data)
      }

      if (pathname === ACP_ROUTES.sessionAttachment && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        const attachmentId = optStr(url.searchParams.get('attachmentId'))
        if (!sessionId || !attachmentId) {
          return jsonResponse(
            { ok: false, code: 'INVALID_REQUEST', error: 'missing_attachment_params' },
            400,
          )
        }
        const data = await service.getSessionAttachment(sessionId, attachmentId)
        return jsonResponse(data)
      }

      if (pathname === ACP_ROUTES.sessionPrompt && method === 'POST') {
        const drainingRes = options?.getLifecycleCoordinator?.()?.assertNotDrainingForIntake()
        if (drainingRes) {
          return drainingRes
        }
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        const validatedBlocks =
          body.blocks !== undefined ? validatePromptBlocks(body.blocks) : undefined
        const contentParts =
          body.contentParts !== undefined
            ? parseMetisPromptContentParts(body.contentParts)
            : undefined
        const promptParams = {
          sessionId,
          text: typeof body.text === 'string' ? body.text : undefined,
          blocks: validatedBlocks,
          ...(contentParts !== undefined ? { contentParts } : {}),
          idempotencyKey: optStr(body.idempotencyKey),
        }
        if (body.async === true) {
          await service.ensurePersistedSessionsLoaded()
          return jsonResponse(service.startPromptAsync(promptParams))
        }
        const result = await service.sendPrompt(promptParams)
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionConfig && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        const configId = optStr(body.configId)
        const value: string | boolean | undefined =
          typeof body.value === 'boolean' ? body.value : optStr(body.value)
        if (!sessionId || !configId || value === undefined) {
          return jsonResponse({ error: 'missing_config_fields' }, 400)
        }
        const configOptions = await service.setConfigOption({ sessionId, configId, value })
        return jsonResponse({ configOptions })
      }

      if (pathname === ACP_ROUTES.sessionPermissionMode && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        const mode = parseHostPermissionMode(body.mode)
        if (!sessionId || !mode) return jsonResponse({ error: 'missing_permission_mode_fields' }, 400)
        const session = await service.setPermissionMode(sessionId, mode)
        return jsonResponse({ session })
      }

      if (pathname === ACP_ROUTES.sessionCancel && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        await service.ensurePersistedSessionsLoaded()
        service.cancelSession(sessionId)
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.sessionPermission && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        const requestId = optStr(body.requestId)
        if (!sessionId || !requestId) return jsonResponse({ error: 'missing_permission_fields' }, 400)
        await service.ensurePersistedSessionsLoaded()
        service.respondPermission({
          sessionId,
          requestId,
          optionId: optStr(body.optionId),
          cancel: body.cancel === true,
          rememberSession: body.rememberSession === true,
        })
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.sessionElicitation && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        const requestId = optStr(body.requestId)
        const action = parseMetisElicitationAction(body.action)
        if (!sessionId || !requestId || !action) {
          return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_elicitation_fields' }, 400)
        }
        if (body.content !== undefined && !isRec(body.content)) {
          return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'invalid_elicitation_content' }, 400)
        }
        const result = service.respondElicitation({
          sessionId,
          requestId,
          action,
          ...(isRec(body.content) ? { content: body.content } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionClose && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ error: 'missing_session_id' }, 400)
        await service.closeSession(sessionId)
        return jsonResponse({ ok: true })
      }

      if (pathname === ACP_ROUTES.sessionArchive && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_session_id' }, 400)
        const result = await service.archiveSession(sessionId, {
          force: body.force === true,
        })
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionRestore && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_session_id' }, 400)
        const result = await service.restoreSession(sessionId)
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.sessionDelete && method === 'POST') {
        const body = await readJsonBody(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) return jsonResponse({ ok: false, code: 'INVALID_REQUEST', error: 'missing_session_id' }, 400)
        const result = await service.deleteSession(sessionId, {
          force: body.force === true,
        })
        return jsonResponse(result)
      }

      if (pathname === ACP_ROUTES.diagnostics && method === 'GET') {
        await service.ensurePersistedSessionsLoaded()
        return jsonResponse(service.getMemoryDiagnostics())
      }

      return jsonResponse({ error: 'not_found' }, 404)
    } catch (err) {
      if (err instanceof AcpServiceError) {
        return jsonResponse({ ok: false, code: err.code, error: err.message }, err.status)
      }
      if (err instanceof JsonRpcError) {
        const status =
          err.code === -32000
            ? 401
            : err.code === -32002
              ? 404
              : err.code === -32602 || err.code === -32700
                ? 400
                : 500
        return jsonResponse({ error: err.message, code: err.code, ...(err.data !== undefined ? { data: err.data } : {}) }, status)
      }
      const message = err instanceof Error ? err.message : String(err)
      return jsonResponse({ error: message }, 500)
    }
  }
}
