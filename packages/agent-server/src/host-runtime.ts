import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import {
  isMetisInternalControlPath,
  isMetisWorkSidecarPath,
  resolveMetisWorkSidecarDir,
} from '@metis/dsh-adapter'
import { KNOWN_BUILTIN_AGY_COMMANDS } from '@metis/acp-runtime'
import {
  BUILTIN_KNOWN_MCP_SERVERS,
  DEFAULT_METIS_ROLE_ID,
  FastModelValidationError,
  HOST_PERMISSION_DECISIONS,
  HOST_PERMISSION_MODES,
  MAX_METIS_PROMPT_CONTENT_PARTS,
  METIS_RUNTIME_ROUTES,
  createDefaultFastModelConfig,
  deriveCompatPermissionModeFromRole,
  formatExecutionContextEnvelope,
  formatMetisInlineContextPart,
  isValidMetisCapabilityId,
  isValidRoleId,
  mapDshPermissionPreset,
  mergeMetisEnvSettings,
  parseFastSlotsRequest,
  parseHostDefaultModelUpdateRequest,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionSubagentSource,
  parseMetisElicitationAction,
  parseMetisOnAskPolicy,
  parseMetisPromptContentParts,
  parseMetisUpdateEnvSettingsRequest,
  parseSlashCommandLine,
  resolveCanonicalRoleId,
  resolveMetisRoleArchetype,
  sanitizeExternalElicitationUrl,
  wrapMetisUserMessageEnvelope,
  type FastModelConfigResponse,
  type FastModelConfigUpdateRequest,
  type FastSlotsRequest,
  type FastSlotsResponse,
  type HostAuthTerminalCancelRequest,
  type HostAuthTerminalPollQuery,
  type HostAuthTerminalResponse,
  type HostAuthTerminalWriteRequest,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostDefaultModelResponse,
  type HostDefaultModelSelection,
  type HostDefaultModelUpdateRequest,
  type HostElicitationFormSchema,
  type HostEngineAuthStatus,
  type HostEngineAuthStatusQuery,
  type HostEngineAuthStatusResponse,
  type HostEngineAuthenticateRequest,
  type HostEngineAuthenticateResponse,
  type HostEngineCapabilities,
  type HostEngineLogoutRequest,
  type HostEngineLogoutResponse,
  type HostEngineMcpBudgetState,
  type HostEngineMcpDefaultsRequest,
  type HostEngineMcpDefaultsResponse,
  type HostEnginesListResponse,
  type HostMcpCatalogResponse,
  type HostMcpServerSummary,
  type HostPendingPermissionSummary,
  type HostPendingQuestion,
  type HostPermissionDecision,
  type HostPermissionMode,
  type HostPromptDeliveryMode,
  type HostQuestionItem,
  type HostQuestionOption,
  type HostQueuedMessageItem,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostRespondPermissionRequest,
  type HostRespondPermissionResponse,
  type HostRuntimeCapabilities,
  type HostRuntimeEngineDescriptor,
  type HostSessionArchiveRequest,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsResponse,
  type HostSessionAttachmentRequest,
  type HostSessionAttachmentResponse,
  type HostSessionCancelRequest,
  type HostSessionCancelResponse,
  type HostSessionConfigOption,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionDeleteRequest,
  type HostSessionEventsEngineSummary,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type HostSessionForkRequest,
  type HostSessionForkResponse,
  type HostSessionMutationResponse,
  type HostSessionOrigin,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type HostSessionQueueAction,
  type HostSessionQueueUpdateRequest,
  type HostSessionQueueUpdateResponse,
  type HostSessionQuestionReplyRequest,
  type HostSessionQuestionReplyResponse,
  type HostSessionRestoreRequest,
  type HostSessionRewindRequest,
  type HostSessionRewindResponse,
  type HostSessionState,
  type HostSessionSubagentMode,
  type HostSessionSubagentSource,
  type HostSessionSummary,
  type HostSessionWorkContextMeta,
  type HostSessionTelemetrySummary,
  type HostSessionUsageSummary,
  type HostSessionsListResponse,
  type HostSetPermissionModeRequest,
  type HostSetPermissionModeResponse,
  type HostSubagentChildSummary,
  type HostSubagentTimingSummary,
  type MetisCapabilityId,
  type MetisElicitationAction,
  type MetisEnvSettingsResponse,
  type MetisGlobalPermissionBaseline,
  type MetisMessageAttachment,
  type MetisExecutionContextKind,
  type MetisOnAskPolicy,
  type MetisPermissionRequestOption,
  type MetisPlanSnapshot,
  type MetisPromptAttachment,
  type MetisPromptContentPart,
  type MetisPromptResourceLink,
  type MetisRoleSpec,
  type MetisSessionArtifact,
  type MetisSessionArtifactContent,
  type MetisSessionEvent,
  type MetisSessionGrant,
  type MetisTurnTelemetry,
  type MetisUpdateEnvSettingsRequest,
  type ParsedSlashCommand,
  type ProviderQuotaSnapshot,
  type RuntimeSkillAuditRequest,
  type RuntimeSkillAuditResponse,
  type RuntimeSkillCheckUpdatesRequest,
  type RuntimeSkillCheckUpdatesResponse,
  type RuntimeSkillDeleteResponse,
  type RuntimeSkillDiscoverLocalRequest,
  type RuntimeSkillDiscoverLocalResponse,
  type RuntimeSkillGetResponse,
  type RuntimeSkillInstallApplyRequest,
  type RuntimeSkillInstallApplyResponse,
  type RuntimeSkillInstallPreviewRequest,
  type RuntimeSkillInstallPreviewResponse,
  type RuntimeSkillInstallTrustSelection,
  type RuntimeSkillMutateRequest,
  type RuntimeSkillMutateResponse,
  type RuntimeSkillsListResponse,
  type RuntimeSkillUpdateApplyRequest,
  type RuntimeSkillUpdateApplyResponse,
  type RuntimeSkillUpdatePreviewRequest,
  type RuntimeSkillUpdatePreviewResponse,
  type SlashCommandDescriptor,
  type SlashCommandExecuteRequest,
  type SlashCommandExecuteResult,
  type SlashCommandListQuery,
  type SlashCommandListResponse,
  type SlashCommandSource,
  type SlashCommandStatePatch,
  type WorkExecutionContextKind,
} from '@metis/protocol'
import type {
  SessionWorkInPlaceAttributionInput,
  SessionWorkIntegrationRebaseInput,
  SessionWorkRestartRecoveryInput,
  SessionWorkReviewFeedbackInput,
} from '@metis/work-core'
import { DefaultModelStore, DefaultModelValidationError } from './default-model-store.ts'
import type { EnvSettingsStore } from './env-settings.ts'
import { FastDecisionError, type FastDecisionPort } from './fast-decision-service.ts'
import type { FastModelStore } from './fast-model-store.ts'
import {
  parseHostDrainTimeoutMs,
  type HostLifecycleCoordinator,
} from './host-lifecycle-coordinator.ts'
import type { InternalCapabilityBridge } from './internal-capability-bridge.ts'
import type {
  DelegationHostRuntimeLike,
  DelegationPiggybackUpdates,
  DelegationSubagentUpdateInput,
  DelegationSystemNoticeInput,
  DelegationWakeupNotificationInput,
} from './metis-delegation-service.ts'
import type { MetisFileArtifactStore } from './metis-file-artifact-store.ts'
import type { ProjectEnvResolver } from './project-env-resolver.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type {
  AddSessionGrantInput,
  MetisSessionPolicyRegistry,
  SessionPolicyBinding,
  SessionWorkDeliveryCursor,
} from './session-policy-registry.ts'
import {
  resolveHostConfigOptionId,
  type EngineProtocolKind,
  type HostConfigOptionLike,
} from './engine-contract.ts'
import {
  extractDshRecordSeq,
  mapAcpTrackedStateToHostState,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
  toHostSessionConfigOptions,
  type AcpEventEnvelope,
} from './host-runtime-events.ts'
import {
  toProviderQuotaSnapshot,
  type AcpQuotaSnapshotLike,
} from './quota-mapper.ts'
import {
  DEFAULT_SESSION_EVENT_COALESCE_MS,
  SessionEventBus,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
} from './session-event-bus.ts'
import { MAX_AUTH_TERMINAL_INPUT_CHARS } from './auth-terminal-manager.ts'
import {
  createHostMcpCatalogProvider,
  sanitizeHostMcpServerSummary,
  type HostMcpCatalogProvider,
  type HostMcpContextLike,
} from './mcp-catalog.ts'
import { formatAvailableSkillsXml } from '@metis/protocol/skills'
import type { MetisSkillRegistry } from './skills.ts'
import type { MetisSkillPackageManager } from './skill-package-manager.ts'
import { SkillArchiveError } from './skill-archive.ts'
import type { MetisTerminalService } from './metis-terminal-service.ts'

export type HostRuntimeErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ARCHIVED'
  | 'SESSION_BUSY'
  | 'ATTACHMENT_NOT_FOUND'
  | 'SUBAGENT_READ_ONLY'
  | 'SUBAGENT_NOT_CANCELLABLE'
  | 'SUBAGENT_UNAUTHORIZED'
  | 'UNSUPPORTED_OPERATION'
  | 'CWD_MISSING'
  | 'RUNTIME_UNAVAILABLE'
  | 'ENGINE_NOT_FOUND'
  | 'ENGINE_BUSY'
  | 'ENGINE_DISABLED'
  | 'AUTH_METHOD_NOT_FOUND'
  | 'AUTH_TERMINAL_NOT_FOUND'
  | 'AUTH_TERMINAL_NOT_RUNNING'
  | 'AUTH_TERMINAL_LIMIT'
  | 'WORK_NOT_FOUND'
  | 'INVALID_WORK_ID'
  | 'EXECUTION_CONTEXT_UNAVAILABLE'
  | 'INTERNAL_ERROR'

export class HostRuntimeError extends Error {
  readonly status: number
  readonly code: HostRuntimeErrorCode

  constructor(status: number, code: HostRuntimeErrorCode, message: string) {
    super(message)
    this.name = 'HostRuntimeError'
    this.status = status
    this.code = code
  }
}

export const DSH_RUNTIME_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: true,
  supportsSteer: true,
  supportsFork: true,
  supportsDelete: true,
  supportsResume: true,
  supportsQuestions: true,
  supportsPermissionModes: true,
  supportsTurnDiff: true,
  supportsSubagentCancel: true,
  supportsCompact: true,
  imageInput: true,
  fileUpload: true,
}

export const ACP_RUNTIME_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: true,
  supportsSteer: false,
  supportsFork: false,
  supportsDelete: true,
  supportsResume: true,
  supportsQuestions: true,
  supportsPermissionModes: true,
  supportsTurnDiff: false,
  supportsSubagentCancel: true,
  supportsCompact: true,
  imageInput: true,
  fileUpload: false,
}

export interface HostSlashCommandExecuteResult extends SlashCommandExecuteResult {
  readonly sessionId?: string
  readonly previousSessionId?: string
  readonly compactedSummary?: string
}

export interface HostExecutionContextNotice {
  readonly label: string
  readonly detail: string
  readonly kind: MetisExecutionContextKind
}

export interface HostPromptInternalOptions {
  readonly promptOrigin?: 'user' | 'delegation_wakeup' | 'system_execution'
  readonly wakeupDisplayText?: string
  readonly wakeupSenderSessionId?: string
  readonly wirePrefixText?: string
  readonly executionContextWireText?: string
  readonly executionContextWireTexts?: readonly string[]
  readonly wrapUserMessageEnvelope?: boolean
  readonly executionContextNotice?: HostExecutionContextNotice
  readonly onAsyncFailure?: () => void
}

export interface PreparedTurnExecutionContext {
  readonly workId: string
  readonly kind: WorkExecutionContextKind
  readonly revision: number
  readonly stage: string
  /** Canonical snapshot SHA-256 hash of the synced ledger state (used for 0-byte unchanged detection). */
  readonly stateHash: string
  readonly byteLength: number
  readonly sections: readonly string[]
  readonly artifactCount: number
  readonly blockerCount: number
  readonly wireText: string
  readonly notice?: HostExecutionContextNotice
}

export interface HostSystemExecutionTurnInput {
  readonly kind: WorkExecutionContextKind
  readonly workId?: string
  readonly fromStage?: string
  readonly transitionReason?: string
  readonly handoffSummary?: string
  readonly reviewFeedback?: SessionWorkReviewFeedbackInput
  readonly integrationRebase?: SessionWorkIntegrationRebaseInput
  readonly inPlaceAttribution?: SessionWorkInPlaceAttributionInput
  readonly restartRecovery?: SessionWorkRestartRecoveryInput
  readonly missingOutputs?: readonly string[]
  readonly shapingViolations?: readonly string[]
  readonly shapingNudgeMode?: 'pre_gate' | 'mermaid_repair'
  readonly noticeLabel?: string
  readonly noticeDetail?: string
  readonly wireText?: string
  readonly onAsyncFailure?: () => void
}

export interface WorkSessionExecutionBridge {
  validateWorkForSessionBind(input: {
    readonly workId: string
    readonly roleId?: string
  }):
    | { readonly ok: true; readonly workId: string }
    | { readonly ok: false; readonly status: number; readonly code: string; readonly error: string }
  commitSessionWorkBinding(input: {
    readonly sessionId: string
    readonly workId: string
    readonly roleId?: string
  }): void
  unbindSessionWorkBinding?(sessionId: string): void
  onHumanPromptInWorkSession?(input: {
    readonly sessionId: string
    readonly workId?: string
    readonly roleId?: string
  }): Promise<void> | void
  resolveSessionWorkContextMeta(input: {
    readonly sessionId: string
    readonly workId?: string
    readonly roleId?: string
    readonly cursor?: SessionWorkDeliveryCursor
  }): HostSessionWorkContextMeta | undefined
  prepareTurnExecutionContext(input: {
    readonly sessionId: string
    readonly workId?: string
    readonly roleId?: string
    readonly cursor?: SessionWorkDeliveryCursor
    readonly forceKind?: WorkExecutionContextKind
    readonly fromStage?: string
    readonly transitionReason?: string
    readonly handoffSummary?: string
    readonly reviewFeedback?: SessionWorkReviewFeedbackInput
    readonly integrationRebase?: SessionWorkIntegrationRebaseInput
    readonly inPlaceAttribution?: SessionWorkInPlaceAttributionInput
    readonly restartRecovery?: SessionWorkRestartRecoveryInput
    readonly missingOutputs?: readonly string[]
    readonly shapingViolations?: readonly string[]
    readonly shapingNudgeMode?: 'pre_gate' | 'mermaid_repair'
  }): PreparedTurnExecutionContext | null
}

/**
 * Unified server-side engine runtime SPI hosted by `MetisHostRuntime`.
 * Built-in DSH and external ACP runtimes implement this contract as peers.
 */
export interface HostEngineRuntime {
  readonly id: string
  readonly protocol: EngineProtocolKind
  readonly capabilities: HostRuntimeCapabilities
  ownsSession(sessionId: string): boolean
  ownsProvider(provider?: string): boolean
  ownsEngine?(engineId: string): boolean
  listEngineDescriptors(): Promise<readonly HostRuntimeEngineDescriptor[]>
  /**
   * Resolve a role/model preference to the engine provider that owns the model.
   * ACP engines match bare model IDs against their probed catalogs and accept
   * `acp:<driver>/<model>` directly.
   */
  resolveModelProvider?(
    modelId: string,
  ): Promise<{ readonly provider: string; readonly model: string } | undefined>
  listCachedQuotas?(): readonly ProviderQuotaSnapshot[]
  getQuotaRevision?(): number
  refreshQuotas?(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse>
  getMcpCatalog?(): Promise<HostMcpCatalogResponse>
  setEngineMcpDefaults?(req: HostEngineMcpDefaultsRequest): Promise<HostEngineMcpDefaultsResponse>
  getEngineAuthStatus?(query: HostEngineAuthStatusQuery): Promise<HostEngineAuthStatusResponse>
  authenticateEngine?(req: HostEngineAuthenticateRequest): Promise<HostEngineAuthenticateResponse>
  logoutEngine?(req: HostEngineLogoutRequest): Promise<HostEngineLogoutResponse>
  hasAuthTerminalSession?(loginSessionId: string): boolean
  pollAuthTerminal?(query: HostAuthTerminalPollQuery): Promise<HostAuthTerminalResponse>
  writeAuthTerminal?(req: HostAuthTerminalWriteRequest): Promise<HostAuthTerminalResponse>
  cancelAuthTerminal?(req: HostAuthTerminalCancelRequest): Promise<HostAuthTerminalResponse>
  listSessions(): Promise<readonly HostSessionSummary[]>
  getSessionSummary?(sessionId: string): Promise<HostSessionSummary | undefined>
  createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse>
  sendPrompt(
    req: HostSessionPromptRequest,
    signal?: AbortSignal,
    internalOpts?: HostPromptInternalOptions,
  ): Promise<HostSessionPromptResponse>
  updateSessionQueue?(req: HostSessionQueueUpdateRequest): Promise<HostSessionQueueUpdateResponse>
  setPromptQueuePaused?(
    sessionId: string,
    paused: boolean,
    reason?: 'host_restart' | 'recovery_failed',
  ): boolean | Promise<boolean>
  resumePromptQueueIfIdle?(sessionId: string): boolean | Promise<boolean>
  cancelSessionForDrain?(sessionId: string): Promise<HostSessionCancelResponse>
  sendWakeupNotification?(
    sessionId: string,
    input: DelegationWakeupNotificationInput,
  ): Promise<HostSessionPromptResponse>
  emitSystemNotice?(sessionId: string, input: DelegationSystemNoticeInput): void
  emitSubagentUpdate?(parentSessionId: string, input: DelegationSubagentUpdateInput): void
  getSubagentUpdateVersion?(sessionId: string): number
  parkSessionTurn?(sessionId: string): () => void
  cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse>
  setConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse>
  reparentChildren?(fromParentSessionId: string, toParentSessionId: string): Promise<number>
  archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse>
  restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse>
  deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse>
  forkSession?(req: HostSessionForkRequest): Promise<HostSessionForkResponse>
  rewindSession?(req: HostSessionRewindRequest): Promise<HostSessionRewindResponse>
  getSessionEvents(
    query: HostSessionEventsQuery,
    signal?: AbortSignal,
    internalOpts?: {
      readonly skipSyntheticSubagentConsume?: boolean
      readonly skipSyntheticConsume?: boolean
    },
  ): Promise<HostSessionEventsResponse>
  getEventBus?(): SessionEventBus | undefined
  getPermissionMode?(sessionId: string): Promise<HostPermissionMode | undefined>
  setPermissionMode(
    sessionId: string,
    mode: HostPermissionMode,
    signal?: AbortSignal,
  ): Promise<void>
  respondPermission?(
    req: HostRespondPermissionRequest,
    signal?: AbortSignal,
  ): Promise<HostRespondPermissionResponse>
  replyQuestion?(req: HostSessionQuestionReplyRequest): Promise<HostSessionQuestionReplyResponse>
  getSessionAttachment?(
    req: HostSessionAttachmentRequest,
    signal?: AbortSignal,
  ): Promise<HostSessionAttachmentResponse>
  listSessionArtifacts?(sessionId: string): Promise<HostSessionArtifactsResponse>
  readSessionArtifact?(
    sessionId: string,
    query: {
      readonly artifactId?: string
      readonly relativePath?: string
    },
  ): Promise<HostSessionArtifactReadResponse>
  emitArtifactUpdate?(sessionId: string, artifacts: readonly MetisSessionArtifact[]): void
  listNativeCommands(query: SlashCommandListQuery): Promise<readonly SlashCommandDescriptor[]>
  executeNativeCommand(
    req: SlashCommandExecuteRequest,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult>
  compactSessionRollover?(
    sessionId: string,
    focusArgs: string,
    signal?: AbortSignal,
  ): Promise<HostSlashCommandExecuteResult | undefined>
}

// ---------------------------------------------------------------------------
// Structural DSH host context contracts (ADR 0002: zero @deepseek-ai/dsh* imports)
// ---------------------------------------------------------------------------

export interface DshModelSelectionLike {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshSessionHeaderLike {
  readonly id?: string
  readonly cwd?: string
  readonly createdAt?: number
  readonly parentSession?: string
  readonly origin?: HostSessionOrigin
}

export interface DshSessionLike {
  readonly id?: string
  readonly header?: DshSessionHeaderLike
  readonly seq?: number
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly unknown[]
}

export interface DshAgentModelLike {
  current?(): Readonly<DshModelSelectionLike> | undefined
  select?(selection: Readonly<DshModelSelectionLike>): void
}

export interface DshAgentToolsLike {
  restrict?(filter: { readonly deny?: readonly string[]; readonly allow?: readonly string[] }): unknown
  view?(agent?: unknown):
    | {
        readonly restrictableNames?: Iterable<string>
        readonly visible?: ReadonlyMap<string, unknown>
      }
    | undefined
  definitions?(agent?: unknown): readonly unknown[]
  schemas?(): readonly unknown[]
  list?(): readonly unknown[]
  get?(name: string): unknown
}

export interface DshAgentLike {
  readonly id?: string
  readonly status?: 'idle' | 'running'
  readonly session?: DshSessionLike | unknown
  readonly model?: DshAgentModelLike
  readonly tools?: DshAgentToolsLike
  readonly ctx?: {
    readonly tools?: DshAgentToolsLike
    get?(serviceName: string): unknown
  }
  get?(serviceName: string): unknown
}

export interface DshAgentsLike {
  get?(sessionId: string): DshAgentLike | undefined
  list?(): readonly DshAgentLike[]
}

export interface DshAgentDefaultModelLike {
  currentSelection?(): Readonly<DshModelSelectionLike> | undefined
}

export interface DshRemoteErrorLike {
  readonly code?: string
  readonly message?: string
}

export type DshResolveAgentResultLike =
  | { readonly agent: DshAgentLike }
  | { readonly error: DshRemoteErrorLike }

export interface DshUserQuestionsLike {
  answer?(sessionId: string, callId: string, answer: unknown): Promise<unknown> | unknown
}

export interface DshSessionSummaryLike {
  readonly agentAvailable?: boolean
  readonly sessionId: string
  readonly updatedAt?: number
  readonly createdAt?: number
  readonly running?: boolean
  readonly blank?: boolean
  readonly archived?: boolean
  readonly archivedAtMs?: number
  readonly pinned?: boolean
  readonly workspaceId?: string
  readonly agentPreset?: string
  readonly parentSessionId?: string
  readonly origin?: HostSessionOrigin
  readonly cwd?: string
  readonly branch?: string
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly title?: string
  readonly subagentMode?: string
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly permissionPreset?: string
  readonly queuedCount?: number
  readonly projections?: {
    readonly kind?: 'cached' | 'sequenced'
    readonly asOfSeq?: number
    readonly values?: Readonly<Record<string, unknown>>
  }
}

export interface DshSessionCreateRequestLike {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly sessionId?: string
  readonly agentPreset?: string
}

export interface DshSessionCreateValueLike {
  readonly sessionId: string
  readonly agentPreset?: string
}

export interface DshSessionForkRequestLike {
  readonly sessionId: string
  readonly atSeq?: number
  readonly allowMigration?: boolean
}

export interface DshSessionForkValueLike {
  readonly sessionId: string
}

export interface DshSessionSelectModelRequestLike extends DshModelSelectionLike {
  readonly sessionId: string
}

export interface DshSessionSelectModelValueLike {
  readonly selected?: Readonly<DshModelSelectionLike>
}

export type DshPromptContentPartLike =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mediaType: string
      readonly data: string
      readonly name?: string
    }
  | {
      readonly type: 'image'
      readonly receiptId: string
      readonly mediaType?: string
      readonly name?: string
    }
  | { readonly type: 'file'; readonly receiptId: string }

export interface DshSessionPromptRequestLike {
  readonly requestId: string
  readonly sessionId: string
  readonly mode: 'queue' | 'steer'
  readonly content: readonly DshPromptContentPartLike[]
  readonly clientTimeZone?: string
}

export interface DshSessionEventsRequestLike {
  readonly address:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'subagent'
        readonly parentSessionId: string
        readonly childSessionId: string
        readonly mode: 'one-shot' | 'continuable' | 'unknown'
      }
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
}

export interface DshSessionEventsPageLike {
  readonly records: readonly unknown[]
  readonly hasMore?: boolean
  readonly cursor?: number
}

export interface DshSessionAttachmentSpecLike {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: {
    readonly width: number
    readonly height: number
  }
}

export interface DshSessionAttachmentRequestLike {
  readonly sessionId: string
  readonly attachment: DshSessionAttachmentSpecLike
}

export interface DshSessionAttachmentResultLike {
  readonly attachment?: Readonly<Record<string, unknown>>
  readonly data: string
}

export interface DshSessionControllerLike {
  resolveAgent?(sessionId: string): Promise<DshResolveAgentResultLike>
  list?(
    request: { readonly cursor?: string },
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly DshSessionSummaryLike[] }>
  create?(request: DshSessionCreateRequestLike): Promise<DshSessionCreateValueLike>
  fork?(request: DshSessionForkRequestLike): Promise<DshSessionForkValueLike>
  selectModel?(
    request: DshSessionSelectModelRequestLike,
  ): Promise<DshSessionSelectModelValueLike | void>
  prompt?(
    request: DshSessionPromptRequestLike,
    signal: AbortSignal,
  ): Promise<{ readonly accepted?: boolean } | void>
  cancel?(
    request: { readonly sessionId: string },
  ): { readonly accepted?: boolean } | Promise<{ readonly accepted?: boolean } | void> | void
  updateQueue?(
    request: {
      readonly sessionId: string
      readonly itemId: string
      readonly action: HostSessionQueueAction
    },
  ): Promise<unknown> | unknown
  events?(
    request: DshSessionEventsRequestLike,
    signal: AbortSignal,
  ): Promise<DshSessionEventsPageLike>
  attachment?(
    request: DshSessionAttachmentRequestLike,
    signal?: AbortSignal,
  ): Promise<DshSessionAttachmentResultLike>
}

export interface DshWorkspaceControllerLike {
  archiveSession?(request: {
    readonly sessionId: string
    readonly stopActivity?: boolean
  }): Promise<{ readonly archivedSessionIds?: readonly string[] } | void>
  unarchiveSession?(request: {
    readonly sessionId: string
  }): Promise<{ readonly archivedSessionIds?: readonly string[] } | void>
  delete?(request: { readonly workspaceId?: string; readonly id?: string }): Promise<unknown> | unknown
  removeWorkspace?(request: { readonly workspaceId?: string; readonly id?: string } | string): Promise<unknown> | unknown
  deleteWorkspace?(request: { readonly workspaceId?: string; readonly id?: string } | string): Promise<unknown> | unknown
}

export interface DshWorkspaceItemLike {
  readonly workspaceId?: string
  readonly id?: string
  readonly path?: string
  readonly cwd?: string
  readonly title?: string
  readonly sessionIds?: readonly string[]
}

export interface DshWorkspaceRegistryLike {
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  readonly items?: readonly DshWorkspaceItemLike[]
  readonly workspaces?: readonly DshWorkspaceItemLike[]
  list?(): readonly DshWorkspaceItemLike[]
  snapshot?(): {
    readonly items?: readonly DshWorkspaceItemLike[]
    readonly archivedSessionIds?: readonly string[]
    readonly pinnedSessionIds?: readonly string[]
  }
  archiveSession?(
    sessionId: string,
    options?: { readonly stopActivity?: boolean },
  ): Promise<void>
  unarchiveSession?(sessionId: string): Promise<void>
  delete?(workspaceId: string): Promise<unknown> | unknown
  remove?(workspaceId: string): Promise<unknown> | unknown
  removeWorkspace?(workspaceId: string): Promise<unknown> | unknown
  deleteWorkspace?(workspaceId: string): Promise<unknown> | unknown
}

export interface DshSubagentPromptRequestLike {
  readonly requestId: string
  readonly childSessionId: string
  readonly delivery: 'queue' | 'steer'
  readonly content: readonly DshPromptContentPartLike[]
  readonly clientTimeZone?: string
}

export interface DshSubagentsLike {
  prompt?(
    request: DshSubagentPromptRequestLike,
    signal: AbortSignal,
  ): Promise<{ readonly messageId?: string } | void>
  interruptByUser?(
    childSessionId: string,
  ): { readonly accepted?: boolean } | Promise<{ readonly accepted?: boolean } | void> | void
}

export interface DshCommandDescriptorLike {
  readonly name: string
  readonly description: string
  readonly input?: {
    readonly hint?: string
    readonly attachments?: boolean
  }
}

export interface DshCommandExecutionLike {
  readonly commandId?: string
  readonly result:
    | { readonly kind: 'success'; readonly text?: string }
    | { readonly kind: 'error'; readonly text: string }
}

export interface DshCommandsLike {
  list?(agent: DshAgentLike | undefined): readonly DshCommandDescriptorLike[]
  execute?(
    agent: DshAgentLike,
    line: string,
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<DshCommandExecutionLike | undefined>
}

export interface DshPermissionPresetsLike {
  current?(session: unknown): string | undefined
}

export interface DshHostContextLike {
  readonly agents?: DshAgentsLike
  readonly agentDefaultModel?: DshAgentDefaultModelLike
  readonly sessionController?: DshSessionControllerLike
  readonly workspaceController?: DshWorkspaceControllerLike
  readonly workspaceRegistry?: DshWorkspaceRegistryLike
  readonly subagents?: DshSubagentsLike
  readonly commands?: DshCommandsLike
  readonly permissionPresets?: DshPermissionPresetsLike
  readonly userQuestions?: DshUserQuestionsLike
  get?(serviceName: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void
  effect?(setup: () => (() => void) | void): unknown
}

export interface CreateDshEngineRuntimeOptions {
  readonly idGenerator?: () => string
  /** Optional shared wakeup bus subscribed passively to DSH `'session/event'` notifications. */
  readonly eventBus?: SessionEventBus
  /** Optional host-local MCP catalog provider for MCP server prefix disambiguation. */
  readonly mcpCatalogProvider?: HostMcpCatalogProvider
  /** Optional role registry for DSH role binding & sandbox mapping. */
  readonly roleRegistry?: MetisRoleRegistry
  /** Optional session policy registry for passive metadata overlay & DSH policy enforcement. */
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  /** Optional Metis state root (`METIS_HOME`) used for internal control-path & chief root isolation. */
  readonly metisHome?: string
  /** Optional lazy reader for host-level global default model SSOT (`<METIS_HOME>/host/default-model.json`). */
  readonly getHostDefaultModel?: () => HostDefaultModelSelection | null
}

export interface CreateAcpEngineRuntimeOptions {
  /** Optional host-local MCP catalog provider for MCP server prefix disambiguation. */
  readonly mcpCatalogProvider?: HostMcpCatalogProvider
  /** Optional role registry for role preset model/effort and default role resolution. */
  readonly roleRegistry?: MetisRoleRegistry
  /** Optional session policy registry (used to preserve `onAsk` during `/compact` rollover and compute delegation depth). */
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  /** Optional unified Metis skill registry so non-agy ACP drivers strip all Metis-managed skill commands (including disabled/role-restricted). */
  readonly skillRegistry?: MetisSkillRegistry
}

// ---------------------------------------------------------------------------
// Structural ACP service contracts
// ---------------------------------------------------------------------------

export interface AcpSlashCommandLike {
  readonly name: string
  readonly description?: string
  readonly inputHint?: string
  readonly input?: { readonly hint?: string }
  readonly category?: string
}

export interface AcpCapabilitiesLike extends HostEngineCapabilities {
  readonly supportsImagePrompt?: boolean
  readonly imageInput?: boolean
  readonly supportsResume?: boolean
  readonly supportsDelete?: boolean
}

export function toAcpHostRuntimeCapabilities(
  rawCaps?: AcpCapabilitiesLike,
): HostRuntimeCapabilities {
  if (!rawCaps) return ACP_RUNTIME_CAPABILITIES
  return {
    ...ACP_RUNTIME_CAPABILITIES,
    supportsFork: rawCaps.supportsFork ?? ACP_RUNTIME_CAPABILITIES.supportsFork,
    ...(rawCaps.supportsImagePrompt !== undefined
      ? { imageInput: rawCaps.supportsImagePrompt }
      : rawCaps.imageInput !== undefined
        ? { imageInput: rawCaps.imageInput }
        : {}),
    ...(rawCaps.supportsRewind !== undefined ? { supportsRewind: rawCaps.supportsRewind } : {}),
    ...(rawCaps.supportsCursorFork !== undefined
      ? { supportsCursorFork: rawCaps.supportsCursorFork }
      : {}),
    ...(rawCaps.rewindsFiles !== undefined ? { rewindsFiles: rawCaps.rewindsFiles } : {}),
    ...(rawCaps.supportsAuthStatus !== undefined
      ? { supportsAuthStatus: rawCaps.supportsAuthStatus }
      : {}),
    ...(rawCaps.supportsLogout !== undefined ? { supportsLogout: rawCaps.supportsLogout } : {}),
    ...(rawCaps.supportsSessionOptions !== undefined
      ? { supportsSessionOptions: rawCaps.supportsSessionOptions }
      : {}),
    ...(rawCaps.supportsAdditionalDirectories !== undefined
      ? { supportsAdditionalDirectories: rawCaps.supportsAdditionalDirectories }
      : {}),
    ...(rawCaps.supportsStdioMcp !== undefined
      ? { supportsStdioMcp: rawCaps.supportsStdioMcp }
      : {}),
    ...(rawCaps.supportsHttpMcp !== undefined ? { supportsHttpMcp: rawCaps.supportsHttpMcp } : {}),
  }
}

export interface AcpEngineSummaryLike {
  readonly id: string
  readonly displayName: string
  readonly enabled: boolean
  readonly status: string
  readonly capabilities?: AcpCapabilitiesLike
  readonly authStatus?: HostEngineAuthStatus
  readonly maxMcpSchemaBytes?: number
  readonly defaultMcpServerNames?: readonly string[]
  readonly models?: readonly { readonly id: string }[]
}

export interface AcpConfigOptionChoiceLike {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly group?: string
}

export interface AcpConfigOptionLike extends HostConfigOptionLike {
  readonly name?: string
  readonly description?: string
  readonly type?: 'select' | 'boolean'
  readonly currentValue?: string | boolean
  readonly defaultValue?: string | boolean
  readonly options?: readonly AcpConfigOptionChoiceLike[]
}

export interface AcpPendingElicitationViewLike {
  readonly requestId: string
  readonly elicitationId?: string
  readonly sessionId: string
  readonly mode: 'form' | 'url'
  readonly title?: string
  readonly message?: string
  readonly url?: string
  readonly schema?: HostElicitationFormSchema
  readonly awaitingExternal?: boolean
  readonly createdAtMs?: number
}

export interface AcpPendingPermissionLike {
  readonly requestId: string
  readonly sessionId?: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly title?: string
  readonly reason?: string
  readonly command?: string
  readonly rawInput?: unknown
  readonly strict?: boolean
  readonly capability?: MetisCapabilityId
  readonly diffPreview?: string
  readonly options: readonly {
    readonly optionId: string
    readonly name?: string
    readonly label?: string
    readonly kind?: string
  }[]
  readonly createdAtMs?: number
}

export interface AcpUsageLike {
  readonly contextUsedTokens?: number
  readonly contextWindowTokens?: number
  readonly costUsd?: number
  readonly costCurrency?: string
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cacheReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly cacheWriteTokens?: number
  readonly cacheHitPct?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
}

export interface AcpTurnTelemetryLike {
  readonly turnId?: string
  readonly sessionId?: string
  readonly startedAtMs?: number
  readonly firstChunkAtMs?: number
  readonly completedAtMs?: number
  readonly ttftMs?: number
  readonly totalMs?: number
  readonly durationMs?: number
  readonly toolDurationMs?: number
  readonly toolMs?: number
  readonly llmMs?: number
  readonly toolCallCount?: number
  readonly outputChars?: number
  readonly outputTokens?: number
  readonly thinkingMs?: number
  readonly estimatedTokPerSec?: number
  readonly tokPerSec?: number
  readonly stopReason?: string
  readonly usage?: AcpUsageLike
}

export type AcpMcpServerSpecLike =
  | {
      readonly transport?: 'stdio'
      readonly name: string
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>
      readonly estimatedSchemaBytes?: number
    }
  | {
      readonly transport: 'http'
      readonly name: string
      readonly url: string
      readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
      readonly estimatedSchemaBytes?: number
    }
export interface AcpSessionViewLike {
  readonly sessionId: string
  readonly driverId: string
  readonly driverName?: string
  readonly driverSessionId?: string
  readonly cwd?: string
  readonly title?: string
  readonly state?: string
  readonly createdAtMs?: number
  readonly lastActivityMs: number
  readonly archived?: boolean
  readonly archivedAtMs?: number
  readonly cwdExists?: boolean
  readonly model?: string
  readonly mode?: string
  readonly thoughtLevel?: string
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly tier?:
    | string
    | {
        readonly id: string
        readonly name: string
        readonly upgradeUri?: string
      }
  readonly usage?: AcpUsageLike
  readonly lastTelemetry?: AcpTurnTelemetryLike
  readonly pendingPermissions?: readonly AcpPendingPermissionLike[]
  readonly origin?: HostSessionOrigin
  readonly parentSessionId?: string
  readonly subagentMode?: string
  readonly subagentSource?: string
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentCanCancel?: boolean
  readonly subagentTiming?: HostSubagentTimingSummary
  readonly subagentChildren?: readonly HostSubagentChildSummary[]
  readonly permissionMode: HostPermissionMode
  readonly roleId?: string
  readonly roleName?: string
  readonly onAsk?: MetisOnAskPolicy
  readonly sessionGrants?: readonly MetisSessionGrant[]
  readonly plan?: MetisPlanSnapshot | null
  readonly configOptions?: readonly (AcpConfigOptionLike & Partial<HostSessionConfigOption>)[]
  readonly pendingElicitations?: readonly AcpPendingElicitationViewLike[]
  readonly pendingQuestions?: readonly HostPendingQuestion[]
  readonly availableCommands: readonly AcpSlashCommandLike[]
  readonly capabilities?: AcpCapabilitiesLike
  readonly lastSeq?: number
  readonly queuedCount?: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly queuePaused?: boolean
  readonly queuePausedReason?: 'host_restart' | 'recovery_failed'
  readonly forkedFromSessionId?: string
  readonly forkedAtSeq?: number
  readonly forkedAtCursorId?: string
  readonly latestCursorId?: string
  readonly additionalDirectories?: readonly string[]
  readonly mcpServerNames?: readonly string[]
  readonly artifactCount?: number
  readonly artifacts?: readonly MetisSessionArtifact[]
}

export interface AcpSessionEventsResultLike {
  readonly session: AcpSessionViewLike
  readonly driverSessionId?: string
  readonly events: readonly AcpEventEnvelope[]
  readonly resetRequired?: boolean
  readonly hasPriorMessages?: boolean
  readonly metaVersion?: string
  readonly engine?: {
    readonly id?: string
    readonly displayName?: string
    readonly tier?: {
      readonly id: string
      readonly name: string
      readonly upgradeUri?: string
    }
    readonly quota?: AcpQuotaSnapshotLike
    readonly quotaRefreshing?: boolean
    readonly quotaCooldownUntilMs?: number
    readonly capabilities?: AcpCapabilitiesLike
    readonly authStatus?: HostEngineAuthStatus
  }
}

export type AcpPromptBlockLike =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mimeType: string
      readonly data: string
      readonly name?: string
    }
  | {
      readonly type: 'resource'
      readonly resource: {
        readonly uri: string
        readonly mimeType?: string
        readonly text: string
      }
    }
  | {
      readonly type: 'resource_link'
      readonly uri: string
      readonly name?: string
      readonly mimeType?: string
    }

export interface AcpEngineServiceLike {
  hasSession(sessionId: string): boolean
  hasDriver?(driverId: string): boolean
  getSessionSummary(sessionId: string): AcpSessionViewLike | undefined
  listSessions(): readonly AcpSessionViewLike[]
  listEngines?(options?: { readonly probe?: boolean }): Promise<readonly AcpEngineSummaryLike[]>
  listCachedQuotas?(): readonly ProviderQuotaSnapshot[]
  getQuotaRevision?(): number
  refreshQuotas?(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse>
  getMcpCatalog?(): Promise<HostMcpCatalogResponse>
  setEngineMcpDefaults?(
    engineId: string,
    serverNames: readonly string[],
  ): Promise<HostEngineMcpDefaultsResponse>
  getEngineAuthStatus?(
    driverId: string,
    opts?: { readonly refresh?: boolean },
  ): Promise<HostEngineAuthStatus>
  authenticateEngine?(driverId: string, methodId: string): Promise<HostEngineAuthenticateResponse>
  logoutEngine?(driverId: string): Promise<HostEngineLogoutResponse>
  hasAuthTerminalSession?(loginSessionId: string): boolean
  pollAuthTerminal?(
    loginSessionId: string,
    afterSeq?: number,
  ): Promise<HostAuthTerminalResponse>
  writeAuthTerminal?(
    loginSessionId: string,
    input: string,
  ): HostAuthTerminalResponse | Promise<HostAuthTerminalResponse>
  cancelAuthTerminal?(
    loginSessionId: string,
  ): HostAuthTerminalResponse | Promise<HostAuthTerminalResponse>
  createSession?(params: {
    readonly driverId: string
    readonly cwd: string
    readonly additionalDirectories?: readonly string[]
    readonly mcpServerNames?: readonly string[]
    readonly mcpServers?: readonly AcpMcpServerSpecLike[]
    readonly title?: string
    readonly roleId?: string
    readonly model?: string
    readonly onAsk?: MetisOnAskPolicy
    readonly origin?: 'subagent' | 'sidecar'
    readonly parentSessionId?: string
    readonly subagentMode?: 'one-shot' | 'continuable' | 'unknown'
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
  }): Promise<AcpSessionViewLike>
  sendPrompt?(params: {
    readonly sessionId: string
    readonly text?: string
    readonly blocks?: readonly AcpPromptBlockLike[]
    readonly contentParts?: readonly MetisPromptContentPart[]
    readonly idempotencyKey?: string
    readonly signal?: AbortSignal
  }): Promise<{
    readonly turnId: string
    readonly stopReason?: string
  }>
  recordCompactionSummary?(sessionId: string, summary: string, compactionId?: string): void
  setPermissionMode(sessionId: string, mode: HostPermissionMode): Promise<unknown>
  respondPermission?(params: {
    readonly sessionId: string
    readonly requestId: string
    readonly optionId?: string
    readonly cancel?: boolean
    readonly rememberSession?: boolean
  }): void | Promise<void>
  getSessionAttachment?(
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
  }>
  setConfigOption?(params: {
    readonly sessionId: string
    readonly configId: string
    readonly value: string | boolean
  }): Promise<unknown>
  respondElicitation?(params: {
    readonly sessionId: string
    readonly requestId: string
    readonly action: MetisElicitationAction
    readonly content?: Readonly<Record<string, unknown>>
  }):
    | {
        readonly ok: true
        readonly sessionId: string
        readonly requestId: string
        readonly action: MetisElicitationAction
      }
    | Promise<{
        readonly ok: true
        readonly sessionId: string
        readonly requestId: string
        readonly action: MetisElicitationAction
      }>
  startPromptAsync(
    params: {
      readonly sessionId: string
      readonly text: string
      readonly blocks?: readonly AcpPromptBlockLike[]
      readonly contentParts?: readonly MetisPromptContentPart[]
      readonly mode?: HostPromptDeliveryMode
      readonly idempotencyKey?: string
    },
    internalOpts?: HostPromptInternalOptions,
  ):
    | { readonly accepted: true; readonly queued?: boolean; readonly queueItemId?: string }
    | Promise<{ readonly accepted: true; readonly queued?: boolean; readonly queueItemId?: string }>
  updateSessionQueue?(params: {
    readonly sessionId: string
    readonly itemId: string
    readonly action: HostSessionQueueAction
  }): HostSessionQueueUpdateResponse | Promise<HostSessionQueueUpdateResponse>
  setPromptQueuePaused?(
    sessionId: string,
    paused: boolean,
    reason?: 'host_restart' | 'recovery_failed',
  ): boolean
  resumePromptQueueIfIdle?(sessionId: string): boolean
  appendSystemNotice?(sessionId: string, input: DelegationSystemNoticeInput): void
  cancelSession?(sessionId: string, opts?: { readonly preserveQueue?: boolean }): void | Promise<void>
  reparentChildren?(fromParentSessionId: string, toParentSessionId: string): number | Promise<number>
  archiveSession?(sessionId: string, opts?: { readonly force?: boolean }): Promise<unknown>
  restoreSession?(sessionId: string): Promise<unknown>
  deleteSession?(sessionId: string, opts?: { readonly force?: boolean }): Promise<unknown>
  forkSession?(
    sessionId: string,
    opts?: {
      readonly cursorId?: string
      readonly title?: string
      readonly cwd?: string
      readonly additionalDirectories?: readonly string[]
      readonly mcpServers?: readonly AcpMcpServerSpecLike[]
    },
  ): Promise<HostSessionForkResponse>
  rewindSession?(
    sessionId: string,
    opts?: {
      readonly cursorId?: string
      readonly messageId?: string
    },
  ): Promise<HostSessionRewindResponse>
  getSessionEvents?(sessionId: string, sinceSeq?: number): AcpSessionEventsResultLike
  getSessionEventsAsync?(
    sessionId: string,
    opts?: {
      readonly sinceSeq?: number
      readonly waitMs?: number
      readonly includeMeta?: boolean
      readonly metaVersion?: string
      readonly signal?: AbortSignal
    },
  ): Promise<
    Omit<AcpSessionEventsResultLike, 'session'> & {
      readonly session:
        | AcpSessionViewLike
        | Omit<AcpSessionViewLike, 'availableCommands' | 'configOptions'>
    }
  >
  hydrateSessionEvents?(sessionId: string, opts?: { readonly force?: boolean }): Promise<void>
  refreshAgySubagents?(opts?: { readonly force?: boolean }): Promise<void>
  refreshSessionArtifacts?(sessionId: string): Promise<{
    readonly artifacts: readonly MetisSessionArtifact[]
    readonly changedIds: readonly string[]
  }>
  readSessionArtifact?(
    sessionId: string,
    query: {
      readonly artifactId?: string
      readonly relativePath?: string
    },
  ): Promise<MetisSessionArtifactContent | null>
  emitSessionArtifactUpdate?(
    sessionId: string,
    artifacts: readonly MetisSessionArtifact[],
  ): void
  emitSubagentUpdate?(parentSessionId: string, input: DelegationSubagentUpdateInput): void
  parkSessionTurn?(sessionId: string): () => void
  ensurePersistedSessionsLoaded?(): Promise<void>
  getEventBus?(): SessionEventBus
}

// ---------------------------------------------------------------------------
// Shared constants & helpers
// ---------------------------------------------------------------------------

const DSH_PRESET_CANDIDATES: Readonly<Record<HostPermissionMode, readonly string[]>> = {
  plan: ['plan', 'read-only'],
  default: ['default', 'workspace-write'],
  'auto-edit': ['auto-edit'],
  'full-access': ['full-access', 'danger-full-access'],
}

const DSH_BUILTIN_COMMAND_ALIASES: Readonly<Record<string, readonly string[]>> = {
  goal: ['目标'],
  feedback: ['反馈'],
}

const DSH_ALIAS_TO_CANONICAL: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (const [canonical, aliases] of Object.entries(DSH_BUILTIN_COMMAND_ALIASES)) {
    for (const alias of aliases) {
      map.set(alias.toLowerCase(), canonical)
    }
  }
  return map
})()

const PERMISSION_MODE_CHINESE_ALIASES: Readonly<Record<string, HostPermissionMode>> = {
  只读: 'plan',
  默认: 'default',
  自动编辑: 'auto-edit',
  完全访问: 'full-access',
}

const KNOWN_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
  'on',
  'off',
])

const VALID_SUBAGENT_MODES: ReadonlySet<string> = new Set<HostSessionSubagentMode>([
  'one-shot',
  'continuable',
  'external',
  'unknown',
])

type PlatformCommandName =
  | 'plan'
  | 'permission'
  | 'compact'
  | 'status'
  | 'model'
  | 'artifact'

export const METIS_PLATFORM_COMMANDS: readonly SlashCommandDescriptor[] = [
  {
    name: 'plan',
    description: '切换只读计划模式，或携带提示词在计划模式下直接规划',
    source: 'metis',
    aliases: ['计划'],
    inputHint: '[off | 提示词]',
    executionKind: 'action',
  },
  {
    name: 'permission',
    description: '查看或切换当前会话的权限模式',
    source: 'metis',
    aliases: ['权限', 'mode'],
    inputHint: '<plan | default | auto-edit | full-access>',
    executionKind: 'action',
  },
  {
    name: 'compact',
    description: '压缩当前会话上下文以释放窗口空间',
    source: 'metis',
    aliases: ['压缩'],
    executionKind: 'action',
  },
  {
    name: 'status',
    description: '查看当前会话的引擎、状态、权限模式与模型配置',
    source: 'metis',
    aliases: ['状态'],
    executionKind: 'action',
  },
  {
    name: 'model',
    description: '查看或切换当前会话的模型与推理强度',
    source: 'metis',
    aliases: ['模型'],
    inputHint: '[provider/]model [effort]',
    executionKind: 'action',
  },
  {
    name: 'artifact',
    description: '查看当前会话的产物文档',
    source: 'metis',
    aliases: ['文档', '产物', 'artifacts'],
    inputHint: '[文档名]',
    executionKind: 'action',
  },
]

const SHADOWED_PLATFORM_COMMANDS: ReadonlySet<string> = new Set(
  METIS_PLATFORM_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
)

const PLATFORM_COMMAND_LOOKUP: ReadonlyMap<string, PlatformCommandName> = (() => {
  const map = new Map<string, PlatformCommandName>()
  for (const cmd of METIS_PLATFORM_COMMANDS) {
    const canonical = cmd.name as PlatformCommandName
    map.set(canonical.toLowerCase(), canonical)
    for (const alias of cmd.aliases ?? []) {
      map.set(alias.toLowerCase(), canonical)
    }
  }
  return map
})()

export function mapDshPresetToHostPermissionMode(
  preset: string | undefined,
): HostPermissionMode | undefined {
  return mapDshPermissionPreset(preset)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePermissionTarget(raw: string): HostPermissionMode | undefined {
  const canonical = parseHostPermissionMode(raw)
  if (canonical) return canonical
  return PERMISSION_MODE_CHINESE_ALIASES[raw.trim()]
}

function readCtxService<T>(
  ctx: DshHostContextLike,
  key: keyof DshHostContextLike & string,
): T | undefined {
  if (typeof ctx.get === 'function') {
    const resolved = ctx.get(key)
    if (resolved !== undefined) return resolved as T
  }
  const direct = (ctx as Record<string, unknown>)[key]
  return direct as T | undefined
}

function stripLeadingSlash(name: string): string {
  return name.trim().replace(/^\/+/, '')
}

function isEngineSkillCommand(
  name: string,
  category?: string,
  source?: string,
  metisSkillNames?: ReadonlySet<string>,
): boolean {
  const lower = name.toLowerCase()
  if (source && source.toLowerCase() === 'skill') return true
  if (category && category.toLowerCase().includes('skill')) return true
  if (lower.startsWith('skill:')) return true
  if (metisSkillNames?.has(lower)) return true
  return false
}

function normalizeAcpCommands(
  rawCommands: readonly AcpSlashCommandLike[],
  opts?: {
    readonly driverId?: string
    readonly knownBuiltinCommands?: ReadonlySet<string>
    readonly metisSkillNames?: ReadonlySet<string>
  },
): SlashCommandDescriptor[] {
  const allowlist =
    opts?.knownBuiltinCommands ??
    (opts?.driverId === 'agy' ? KNOWN_BUILTIN_AGY_COMMANDS : undefined)
  const seen = new Set<string>()
  const out: SlashCommandDescriptor[] = []
  for (const cmd of rawCommands) {
    const name = stripLeadingSlash(cmd.name)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue

    // Strip engine-native skill slash commands so Metis Host owns 100% of the skill surface.
    if (allowlist) {
      if (!allowlist.has(key)) continue
    } else if (isEngineSkillCommand(name, cmd.category, undefined, opts?.metisSkillNames)) {
      continue
    }

    seen.add(key)
    const description = cmd.description?.trim() ?? ''
    const inputHint = cmd.inputHint?.trim() || cmd.input?.hint?.trim() || undefined
    out.push({
      name,
      description,
      source: 'engine',
      ...(inputHint ? { inputHint } : {}),
      executionKind: 'prompt',
    })
  }
  return out
}

function parseSubagentMode(raw: unknown): HostSessionSubagentMode | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  return VALID_SUBAGENT_MODES.has(normalized)
    ? (normalized as HostSessionSubagentMode)
    : undefined
}

function rethrowDshError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HostRuntimeError) throw err
  if (isRecord(err)) {
    const code = typeof err.code === 'string' ? err.code : undefined
    const name = err instanceof Error ? err.name : typeof err.name === 'string' ? err.name : ''
    const message =
      err instanceof Error
        ? err.message
        : typeof err.message === 'string'
          ? err.message
          : fallbackMessage

    if (
      code === 'session/not-found' ||
      code === 'subagent/not-found' ||
      name === 'WorkspaceUnknownSessionError'
    ) {
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', message)
    }
    if (code === 'attachment/not-found' || code === 'ENOENT') {
      throw new HostRuntimeError(404, 'ATTACHMENT_NOT_FOUND', message)
    }
    if (
      code === 'session/agent-busy' ||
      code === 'session/writer-held' ||
      code === 'workspace/session-active' ||
      name === 'WorkspaceActiveSessionError'
    ) {
      throw new HostRuntimeError(409, 'SESSION_BUSY', message)
    }
    if (code === 'subagent/not-resumable') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', message)
    }
    if (code === 'subagent/unauthorized') {
      throw new HostRuntimeError(403, 'SUBAGENT_UNAUTHORIZED', message)
    }
    if (code === 'session/fork-unavailable') {
      throw new HostRuntimeError(400, 'UNSUPPORTED_OPERATION', message)
    }
    if (code === 'session/migration-required') {
      throw new HostRuntimeError(409, 'BAD_REQUEST', message)
    }
    if (
      code === 'session/model-unavailable' ||
      code === 'session/provider-models-unavailable' ||
      code === 'session/provider-credentials-unavailable' ||
      code === 'session/attachment-invalid' ||
      code === 'gateway/bad-request'
    ) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', message)
    }
    throw new HostRuntimeError(500, 'INTERNAL_ERROR', message)
  }
  throw new HostRuntimeError(500, 'INTERNAL_ERROR', String(err || fallbackMessage))
}

function formatCapabilitiesSummary(capabilities: HostRuntimeCapabilities): string {
  const labels: string[] = []
  if (capabilities.supportsQueue) labels.push('队列')
  if (capabilities.supportsSteer) labels.push('实时插话')
  if (capabilities.supportsFork) labels.push('分叉')
  if (capabilities.supportsRewind) labels.push('回退')
  if (capabilities.supportsDelete) labels.push('永久删除')
  if (capabilities.supportsResume) labels.push('恢复')
  if (capabilities.supportsQuestions) labels.push('交互问答')
  if (capabilities.supportsPermissionModes) labels.push('权限模式')
  if (capabilities.supportsTurnDiff) labels.push('回合 Diff')
  if (capabilities.supportsCompact) labels.push('上下文压缩')
  return labels.length > 0 ? labels.join('、') : '基础对话'
}

// ---------------------------------------------------------------------------
// DSH Engine Runtime
// ---------------------------------------------------------------------------

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function parseDshSubagentTiming(raw: unknown): HostSubagentTimingSummary | undefined {
  if (!isRecord(raw)) return undefined
  const settledMs = finiteNum(raw.settledMs)
  let active: { readonly since: number; readonly through: number } | undefined
  if (isRecord(raw.active)) {
    const since = finiteNum(raw.active.since)
    const through = finiteNum(raw.active.through)
    if (since !== undefined && through !== undefined) {
      active = { since, through }
    }
  }
  const lastTurnCompleted =
    typeof raw.lastTurnCompleted === 'boolean' ? raw.lastTurnCompleted : undefined
  if (settledMs === undefined && active === undefined && lastTurnCompleted === undefined) {
    return undefined
  }
  return {
    settledMs: settledMs ?? 0,
    ...(active ? { active } : {}),
    ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
  }
}

function parseDshSubagentCatalog(raw: unknown): HostSubagentChildSummary[] | undefined {
  const parseEntry = (item: unknown, fallbackId?: string): HostSubagentChildSummary | undefined => {
    if (!isRecord(item)) return undefined
    const id =
      optStr(item.id) ??
      optStr(item.childSessionId) ??
      optStr(item.sessionId) ??
      fallbackId
    if (!id) return undefined
    const createdAt =
      finiteNum(item.createdAt) ??
      (typeof item.createdAt === 'string'
        ? (() => {
            const parsed = Date.parse(item.createdAt)
            return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
          })()
        : undefined)
    const mode = parseSubagentMode(item.mode) ?? 'unknown'
    const label = optStr(item.label)
    const name = optStr(item.name)
    return {
      id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      mode,
      ...(label ? { label } : {}),
      ...(name ? { name } : {}),
    }
  }

  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw)
      ? Array.isArray(raw.children)
        ? raw.children
        : Array.isArray(raw.items)
          ? raw.items
          : Array.isArray(raw.entries)
            ? raw.entries
            : Array.isArray(raw.subagents)
              ? raw.subagents
              : null
      : null

  const out: HostSubagentChildSummary[] = []
  if (list) {
    for (const item of list) {
      const entry = parseEntry(item)
      if (entry) out.push(entry)
    }
  } else if (isRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      const trimmedKey = key.trim()
      if (!trimmedKey || !isRecord(val)) continue
      const entry = parseEntry(val, trimmedKey)
      if (entry) out.push(entry)
    }
  }
  return out.length > 0 ? out : undefined
}

function parsePromptResourceLinks(raw: unknown): MetisPromptResourceLink[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid resourceLinks: must be an array')
  }
  if (raw.length > MAX_PROMPT_ATTACHMENTS) {
    throw new HostRuntimeError(
      400,
      'BAD_REQUEST',
      `Too many resource links (max ${MAX_PROMPT_ATTACHMENTS})`,
    )
  }
  const out: MetisPromptResourceLink[] = []
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid resourceLinks entry')
    }
    const uri = optStr(item.uri)
    if (!uri) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Resource link requires a non-empty uri')
    }
    const name = optStr(item.name)
    const mediaType = optStr(item.mediaType) ?? optStr(item.mimeType)
    out.push({
      uri,
      ...(name ? { name } : {}),
      ...(mediaType ? { mediaType } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function extractDshQueuedMessages(
  values: Readonly<Record<string, unknown>>,
): HostQueuedMessageItem[] | undefined {
  const inbox = isRecord(values.inbox) ? values.inbox : undefined
  if (!inbox) return undefined
  const parseList = (
    raw: unknown,
    queue: 'next-turn' | 'next-step',
  ): HostQueuedMessageItem[] => {
    if (!Array.isArray(raw)) return []
    const items: HostQueuedMessageItem[] = []
    for (const entry of raw) {
      if (!isRecord(entry)) continue
      const id = optStr(entry.id) ?? optStr(entry.itemId)
      if (!id) continue
      let text = optStr(entry.text) ?? ''
      if (!text && Array.isArray(entry.content)) {
        text = entry.content
          .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
          .join('')
          .trim()
      }
      const createdAt = finiteNum(entry.createdAt) ?? finiteNum(entry.timestampMs) ?? 0
      items.push({ id, queue, text: text || '[附件]', createdAt })
    }
    return items
  }
  const nextTurn = parseList(inbox['next-turn'] ?? inbox.nextTurn, 'next-turn')
  const nextStep = parseList(inbox['next-step'] ?? inbox.nextStep, 'next-step')
  return [...nextTurn, ...nextStep]
}

function extractDshQueuedCount(values: Readonly<Record<string, unknown>>): number | undefined {
  const direct = nonNegInt(values.queuedCount)
  if (direct !== undefined) return direct
  const meta = isRecord(values.sessionListMetadata) ? values.sessionListMetadata : undefined
  const metaCount = meta ? nonNegInt(meta.queuedCount) : undefined
  if (metaCount !== undefined) return metaCount

  for (const key of ['queue', 'promptQueue', 'inbox'] as const) {
    const candidate = values[key]
    if (Array.isArray(candidate)) return candidate.length
    if (isRecord(candidate)) {
      if (Array.isArray(candidate.items)) return candidate.items.length
      const count = nonNegInt(candidate.count ?? candidate.length ?? candidate.queuedCount)
      if (count !== undefined) return count
    }
  }
  return undefined
}

function parseDshPendingApprovalItem(raw: unknown): HostPendingPermissionSummary | undefined {
  if (!isRecord(raw)) return undefined
  const requestId = optStr(raw.requestId) ?? optStr(raw.approvalId) ?? optStr(raw.id)
  if (!requestId) return undefined
  const title = optStr(raw.title)
  const toolName = optStr(raw.toolName) ?? optStr(raw.tool) ?? title ?? 'command'
  const callId = optStr(raw.callId) ?? optStr(raw.toolCallId)
  const displayReason = isRecord(raw.displayReason)
    ? (optStr(raw.displayReason.zh) ?? optStr(raw.displayReason.en))
    : undefined
  const reason = displayReason ?? optStr(raw.reason) ?? optStr(raw.description)
  const command = typeof raw.command === 'string' ? raw.command : undefined
  const diffPreview =
    typeof raw.diffPreview === 'string' && raw.diffPreview.length > 0
      ? raw.diffPreview
      : undefined
  const isStrict =
    raw.strict === true ||
    (reason !== undefined && reason.includes('[ask_strict]')) ||
    (title !== undefined && title.includes('[ask_strict]'))
  const rawCap = optStr(raw.capability)
  const capability = rawCap && isValidMetisCapabilityId(rawCap) ? rawCap : undefined
  const createdAtMs = finiteNum(raw.createdAtMs) ?? finiteNum(raw.createdAt)
  const options: MetisPermissionRequestOption[] | undefined = Array.isArray(raw.options)
    ? raw.options
        .map((opt): MetisPermissionRequestOption | undefined => {
          if (!isRecord(opt)) return undefined
          const optionId = optStr(opt.optionId) ?? optStr(opt.id)
          const label = optStr(opt.label) ?? optStr(opt.name) ?? optionId
          if (!optionId || !label) return undefined
          const kind = optStr(opt.kind)
          return { optionId, label, ...(kind ? { kind } : {}) }
        })
        .filter((item): item is MetisPermissionRequestOption => item !== undefined)
    : undefined
  return {
    requestId,
    toolName,
    ...(callId ? { callId } : {}),
    ...(title ? { title } : {}),
    ...(reason ? { reason } : {}),
    ...(command !== undefined ? { command } : diffPreview !== undefined ? { command: diffPreview } : {}),
    ...(diffPreview !== undefined ? { diffPreview } : {}),
    ...(isStrict ? { strict: true } : {}),
    ...(capability ? { capability } : {}),
    ...(raw.rawInput !== undefined
      ? { rawInput: raw.rawInput }
      : raw.input !== undefined
        ? { rawInput: raw.input }
        : {}),
    ...(options && options.length > 0 ? { options } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
  }
}

const SETTLED_DSH_QUESTION_STATES = new Set([
  'answered',
  'cancelled',
  'canceled',
  'closed',
  'resolved',
  'expired',
  'done',
  'completed',
])

function parseDshQuestionOptions(rawOptions: unknown): HostQuestionOption[] | undefined {
  if (!Array.isArray(rawOptions)) return undefined
  const out: HostQuestionOption[] = []
  for (const opt of rawOptions) {
    if (typeof opt === 'string') {
      const label = opt.trim()
      if (!label) continue
      out.push({ key: String(out.length + 1), label })
    } else if (isRecord(opt)) {
      const label =
        optStr(opt.label) ?? optStr(opt.title) ?? optStr(opt.name) ?? optStr(opt.value)
      if (!label) continue
      const key = optStr(opt.key) ?? String(out.length + 1)
      const detail = optStr(opt.detail) ?? optStr(opt.description)
      const description = optStr(opt.description)
      out.push({
        key,
        label,
        ...(detail ? { detail } : {}),
        ...(description ? { description } : {}),
      })
    }
  }
  return out.length > 0 ? out : undefined
}

function parseDshQuestionItems(
  rawQuestions: unknown,
  fallbackId: string,
): HostQuestionItem[] | undefined {
  if (!Array.isArray(rawQuestions)) return undefined
  const out: HostQuestionItem[] = []
  for (const item of rawQuestions) {
    if (typeof item === 'string') {
      const qText = item.trim()
      if (!qText) continue
      out.push({ id: `${fallbackId}-${out.length + 1}`, question: qText })
      continue
    }
    if (!isRecord(item)) continue
    const question =
      optStr(item.question) ??
      optStr(item.prompt) ??
      optStr(item.title) ??
      optStr(item.message) ??
      optStr(item.header)
    if (!question) continue
    const id = optStr(item.id) ?? optStr(item.questionId) ?? `${fallbackId}-${out.length + 1}`
    const header = optStr(item.header)
    const detail = optStr(item.detail) ?? optStr(item.description)
    const options = parseDshQuestionOptions(item.options ?? item.choices)
    const multiSelect = Boolean(item.multiSelect ?? item.multi_select)
    const intent = optStr(item.intent)
    out.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(detail ? { detail } : {}),
      ...(options ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(intent ? { intent } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function parseDshPendingQuestionEntry(
  raw: unknown,
  sessionId: string,
): HostPendingQuestion | undefined {
  if (!isRecord(raw)) return undefined
  const entryState = optStr(raw.state)?.toLowerCase() ?? optStr(raw.status)?.toLowerCase()
  if (entryState && SETTLED_DSH_QUESTION_STATES.has(entryState)) return undefined
  const wait = isRecord(raw.wait) ? raw.wait : undefined
  const requestId =
    optStr(raw.callId) ??
    optStr(raw.questionId) ??
    optStr(wait?.callId) ??
    optStr(raw.requestId) ??
    optStr(raw.id)
  if (!requestId) return undefined
  const questions = parseDshQuestionItems(raw.questions, requestId)
  const first = questions?.[0]
  const topOptions = parseDshQuestionOptions(raw.options ?? raw.choices)
  const options = first?.options ?? topOptions
  const prompt =
    first?.question ??
    optStr(raw.prompt) ??
    optStr(raw.question) ??
    optStr(raw.message) ??
    optStr(raw.title)
  if (!prompt && !questions) return undefined
  const header = first?.header ?? optStr(raw.header)
  const detail = first?.detail ?? optStr(raw.detail) ?? optStr(raw.description)
  const multiSelect = Boolean(first?.multiSelect ?? raw.multiSelect ?? raw.multi_select)
  const createdAtMs = finiteNum(raw.createdAtMs) ?? finiteNum(raw.createdAt)
  return {
    requestId,
    sessionId: optStr(raw.sessionId) ?? sessionId,
    mode: 'choice',
    ...(prompt ? { prompt } : {}),
    ...(header ? { header } : {}),
    ...(detail ? { detail } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    ...(options ? { options } : {}),
    ...(questions ? { questions } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    source: 'dsh',
  }
}

function extractDshApprovalProjection(
  values: Readonly<Record<string, unknown>>,
  sessionId = '',
): {
  readonly waitingApproval: boolean
  readonly waitingQuestion: boolean
  readonly pendingPermissions?: readonly HostPendingPermissionSummary[]
  readonly pendingQuestions?: readonly HostPendingQuestion[]
} {
  let waitingApproval = false
  const pending: HostPendingPermissionSummary[] = []
  const approvalRaw = values.approvalState ?? values.pendingApproval ?? values.pendingPermissions
  if (Array.isArray(approvalRaw)) {
    for (const item of approvalRaw) {
      const parsed = parseDshPendingApprovalItem(item)
      if (parsed) pending.push(parsed)
    }
    if (pending.length > 0) waitingApproval = true
  } else if (isRecord(approvalRaw)) {
    const status = optStr(approvalRaw.status)?.toLowerCase()
    const isPendingFlag =
      approvalRaw.pending === true ||
      approvalRaw.active === true ||
      approvalRaw.waiting === true ||
      status === 'pending' ||
      status === 'waiting' ||
      status === 'approval' ||
      status === 'requires_action'
    if (Array.isArray(approvalRaw.items)) {
      for (const item of approvalRaw.items) {
        const parsed = parseDshPendingApprovalItem(item)
        if (parsed) pending.push(parsed)
      }
    } else if (Array.isArray(approvalRaw.pending)) {
      for (const item of approvalRaw.pending) {
        const parsed = parseDshPendingApprovalItem(item)
        if (parsed) pending.push(parsed)
      }
    } else {
      const direct = parseDshPendingApprovalItem(approvalRaw)
      if (direct) pending.push(direct)
    }
    if (isPendingFlag || pending.length > 0) waitingApproval = true
  }

  let waitingQuestion = false
  const pendingQuestions: HostPendingQuestion[] = []
  const seenQuestionIds = new Set<string>()
  const pushQuestion = (entry: HostPendingQuestion | undefined): void => {
    if (!entry || seenQuestionIds.has(entry.requestId)) return
    seenQuestionIds.add(entry.requestId)
    pendingQuestions.push(entry)
    waitingQuestion = true
  }

  const userQuestionsRaw = values.userQuestions
  if (isRecord(userQuestionsRaw)) {
    const activeList = Array.isArray(userQuestionsRaw.active)
      ? userQuestionsRaw.active
      : Array.isArray(userQuestionsRaw.pending)
        ? userQuestionsRaw.pending
        : Array.isArray(userQuestionsRaw.items)
          ? userQuestionsRaw.items
          : null
    if (activeList) {
      for (const item of activeList) {
        pushQuestion(parseDshPendingQuestionEntry(item, sessionId))
      }
    } else {
      pushQuestion(parseDshPendingQuestionEntry(userQuestionsRaw, sessionId))
    }
  } else if (Array.isArray(userQuestionsRaw)) {
    for (const item of userQuestionsRaw) {
      pushQuestion(parseDshPendingQuestionEntry(item, sessionId))
    }
  }

  const questionRaw = values.questionState ?? values.pendingQuestion
  if (isRecord(questionRaw)) {
    pushQuestion(parseDshPendingQuestionEntry(questionRaw, sessionId))
    const status = optStr(questionRaw.status)?.toLowerCase()
    if (
      questionRaw.pending === true ||
      questionRaw.active === true ||
      questionRaw.waiting === true ||
      status === 'pending' ||
      status === 'waiting' ||
      status === 'question' ||
      Boolean(optStr(questionRaw.questionId) ?? optStr(questionRaw.id))
    ) {
      waitingQuestion = true
    }
  } else if (Array.isArray(questionRaw) && questionRaw.length > 0) {
    for (const item of questionRaw) {
      pushQuestion(parseDshPendingQuestionEntry(item, sessionId))
    }
    waitingQuestion = true
  }

  return {
    waitingApproval,
    waitingQuestion,
    ...(pending.length > 0 ? { pendingPermissions: pending } : {}),
    ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
  }
}

function extractDshProjectionUsageAndTelemetry(values: Readonly<Record<string, unknown>>): {
  readonly usage?: HostSessionUsageSummary
  readonly lastTelemetry?: HostSessionTelemetrySummary
} {
  const cp = isRecord(values.contextPressure) ? values.contextPressure : undefined
  const cb = isRecord(values.contextBreakdown) ? values.contextBreakdown : undefined
  const tu = isRecord(values.tokenUsage) ? values.tokenUsage : undefined
  const ss = isRecord(values.sessionStats) ? values.sessionStats : undefined

  const contextWindowTokens = cp ? finiteNum(cp.contextWindow) : undefined
  const contextUsedTokens = cp
    ? (finiteNum(cp.projectedTokens) ?? finiteNum(cp.pressureTokens))
    : undefined
  const systemTokens = cb ? finiteNum(cb.systemTokens) : undefined
  const toolsTokens = cb ? finiteNum(cb.toolsTokens) : undefined
  const messageTokens = cb ? finiteNum(cb.messageTokens) : undefined
  const inputTokens = tu
    ? (finiteNum(tu.uncachedInputTokens) ?? finiteNum(tu.inputTokens))
    : undefined
  const outputTokens = tu ? finiteNum(tu.outputTokens) : undefined
  const cacheReadTokens = tu ? finiteNum(tu.cacheReadTokens) : undefined
  const cacheWriteTokens = tu ? finiteNum(tu.cacheWriteTokens) : undefined
  let cacheHitPct: number | undefined
  if (inputTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined) {
    const totalIn = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    cacheHitPct = totalIn > 0 ? Math.round(((cacheReadTokens ?? 0) / totalIn) * 100) : 0
  }

  const hasUsage =
    contextUsedTokens !== undefined ||
    contextWindowTokens !== undefined ||
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined ||
    systemTokens !== undefined ||
    toolsTokens !== undefined ||
    messageTokens !== undefined

  const usage: HostSessionUsageSummary | undefined = hasUsage
    ? {
        ...(contextUsedTokens !== undefined ? { contextUsedTokens: Math.round(contextUsedTokens) } : {}),
        ...(contextWindowTokens !== undefined && contextWindowTokens > 0
          ? { contextWindowTokens: Math.round(contextWindowTokens) }
          : {}),
        ...(inputTokens !== undefined ? { inputTokens: Math.round(inputTokens) } : {}),
        ...(outputTokens !== undefined ? { outputTokens: Math.round(outputTokens) } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens: Math.round(cacheReadTokens) } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens: Math.round(cacheWriteTokens) } : {}),
        ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
        ...(systemTokens !== undefined ? { systemTokens: Math.round(systemTokens) } : {}),
        ...(toolsTokens !== undefined ? { toolsTokens: Math.round(toolsTokens) } : {}),
        ...(messageTokens !== undefined ? { messageTokens: Math.round(messageTokens) } : {}),
      }
    : undefined

  let lastTelemetry: HostSessionTelemetrySummary | undefined
  if (ss) {
    const decodeTokens = finiteNum(ss.decodeTokens)
    const decodeMs = finiteNum(ss.decodeMs)
    const tokPerSec =
      decodeTokens !== undefined && decodeMs !== undefined && decodeTokens > 0 && decodeMs > 0
        ? Math.round((decodeTokens / (decodeMs / 1000)) * 10) / 10
        : undefined
    const rawTtftMs = finiteNum(ss.ttftMs)
    const ttftSteps = finiteNum(ss.ttftSteps)
    const ttftMs =
      rawTtftMs !== undefined && ttftSteps !== undefined && ttftSteps > 0
        ? Math.round(rawTtftMs / ttftSteps)
        : undefined
    const llmMs = finiteNum(ss.llmMs)
    const toolMs = finiteNum(ss.toolMs)
    if (
      tokPerSec !== undefined ||
      ttftMs !== undefined ||
      llmMs !== undefined ||
      toolMs !== undefined
    ) {
      lastTelemetry = {
        ...(tokPerSec !== undefined ? { tokPerSec } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(llmMs !== undefined ? { llmMs: Math.round(llmMs) } : {}),
        ...(toolMs !== undefined ? { toolMs: Math.round(toolMs) } : {}),
      }
    }
  }

  return {
    ...(usage ? { usage } : {}),
    ...(lastTelemetry ? { lastTelemetry } : {}),
  }
}

function extractDshProjectionMetadata(
  values: Readonly<Record<string, unknown>> | undefined,
  opts?: { readonly preferLastUsed?: boolean; readonly sessionId?: string },
): {
  readonly title?: string
  readonly workspaceId?: string
  readonly blank?: boolean
  readonly archivedAtMs?: number
  readonly queuedCount?: number
  readonly queuedMessages?: readonly HostQueuedMessageItem[]
  readonly agentPreset?: string
  readonly isWorktree?: boolean
  readonly mainRepoRoot?: string
  readonly branch?: string
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  readonly permissionMode?: HostPermissionMode
  readonly waitingApproval?: boolean
  readonly waitingQuestion?: boolean
  readonly pendingPermissions?: readonly HostPendingPermissionSummary[]
  readonly pendingQuestions?: readonly HostPendingQuestion[]
  readonly usage?: HostSessionUsageSummary
  readonly lastTelemetry?: HostSessionTelemetrySummary
  readonly parentSessionId?: string
  readonly subagentMode?: HostSessionSubagentMode
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentTiming?: HostSubagentTimingSummary
  readonly subagentChildren?: readonly HostSubagentChildSummary[]
} {
  if (!values) return {}
  const listMeta = isRecord(values.sessionListMetadata) ? values.sessionListMetadata : undefined
  const title = optStr(values.title) ?? optStr(values.sessionTitle) ?? optStr(listMeta?.title)
  const workspaceId = optStr(values.workspaceId) ?? optStr(listMeta?.workspaceId)
  const blank =
    typeof listMeta?.blank === 'boolean'
      ? listMeta.blank
      : typeof values.blank === 'boolean'
        ? values.blank
        : undefined
  const archivedAtMs = finiteNum(values.archivedAtMs) ?? finiteNum(listMeta?.archivedAtMs)
  const queuedMessages = extractDshQueuedMessages(values)
  const queuedCount = extractDshQueuedCount(values) ?? queuedMessages?.length
  const agentPreset = optStr(values.agentPreset)
  const isWorktree =
    values.isWorktree === true ? true : values.isWorktree === false ? false : undefined
  const mainRepoRoot = optStr(values.mainRepoRoot) ?? optStr(values.repoRoot)
  const branch = optStr(values.gitBranch) ?? optStr(values.branch)

  const subagentRec = isRecord(values.subagent) ? values.subagent : undefined
  const parentSessionId = optStr(subagentRec?.parentSessionId)
  const subagentMode = parseSubagentMode(subagentRec?.mode)
  const subagentLabel = optStr(subagentRec?.label)
  const subagentName = optStr(subagentRec?.name)
  const subagentTiming = parseDshSubagentTiming(values.subagentTiming)
  const subagentChildren = parseDshSubagentCatalog(values.subagentCatalog)

  let provider: string | undefined
  let model: string | undefined
  let effort: string | undefined
  const modelSel = isRecord(values.modelSelection) ? values.modelSelection : undefined
  const nextSel = modelSel && isRecord(modelSel.next) ? modelSel.next : undefined
  const lastUsedSel = modelSel && isRecord(modelSel.lastUsed) ? modelSel.lastUsed : undefined
  const hasModelOrProvider = (rec: Record<string, unknown> | undefined): boolean =>
    Boolean(rec && (optStr(rec.model) || optStr(rec.provider)))
  const preferLast =
    opts?.preferLastUsed === true ||
    (subagentMode !== undefined && subagentMode !== 'continuable')
  const activeSel = preferLast
    ? hasModelOrProvider(lastUsedSel)
      ? lastUsedSel
      : hasModelOrProvider(nextSel)
        ? nextSel
        : modelSel
    : hasModelOrProvider(nextSel)
      ? nextSel
      : hasModelOrProvider(lastUsedSel)
        ? lastUsedSel
        : modelSel
  const modelObj = isRecord(values.model) ? values.model : undefined
  provider = optStr(activeSel?.provider) ?? optStr(modelObj?.provider)
  model = optStr(activeSel?.model) ?? optStr(modelObj?.model)
  effort =
    optStr(activeSel?.reasoningEffort) ??
    optStr(activeSel?.effort) ??
    optStr(modelObj?.reasoningEffort) ??
    optStr(modelObj?.effort)

  let permissionMode: HostPermissionMode | undefined
  const permissionsObj = isRecord(values.permissions) ? values.permissions : undefined
  if (permissionsObj && typeof permissionsObj.currentValue === 'string') {
    permissionMode = mapDshPresetToHostPermissionMode(permissionsObj.currentValue)
  }
  const permVal = values.permission ?? values.permissionPreset
  if (!permissionMode) {
    if (typeof permVal === 'string') {
      permissionMode = mapDshPresetToHostPermissionMode(permVal)
    } else if (isRecord(permVal)) {
      permissionMode = mapDshPresetToHostPermissionMode(
        optStr(permVal.currentValue) ?? optStr(permVal.preset) ?? optStr(permVal.mode),
      )
    }
  }
  if (isRecord(values.plan) && values.plan.active === true) {
    permissionMode = 'plan'
  }

  const approvalInfo = extractDshApprovalProjection(values, opts?.sessionId ?? '')
  const telemetryInfo = extractDshProjectionUsageAndTelemetry(values)

  return {
    ...(title ? { title } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(blank !== undefined ? { blank } : {}),
    ...(archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(queuedCount !== undefined ? { queuedCount } : {}),
    ...(queuedMessages !== undefined ? { queuedMessages } : {}),
    ...(agentPreset ? { agentPreset } : {}),
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(branch ? { branch } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(approvalInfo.waitingApproval ? { waitingApproval: true } : {}),
    ...(approvalInfo.waitingQuestion ? { waitingQuestion: true } : {}),
    ...(approvalInfo.pendingPermissions
      ? { pendingPermissions: approvalInfo.pendingPermissions }
      : {}),
    ...(approvalInfo.pendingQuestions
      ? { pendingQuestions: approvalInfo.pendingQuestions }
      : {}),
    ...(telemetryInfo.usage ? { usage: telemetryInfo.usage } : {}),
    ...(telemetryInfo.lastTelemetry ? { lastTelemetry: telemetryInfo.lastTelemetry } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(subagentTiming ? { subagentTiming } : {}),
    ...(subagentChildren ? { subagentChildren } : {}),
  }
}

type InlineSegmentKind = 'raw_text' | 'inline_tag' | 'block_tag'

interface PromptTextBufferState {
  text: string
  lastKind?: InlineSegmentKind
}

function appendPromptInlineSegment(
  buf: PromptTextBufferState,
  segment: string,
  kind: InlineSegmentKind,
): void {
  if (segment.length === 0) return
  if (buf.text.length === 0) {
    buf.text = segment
    buf.lastKind = kind
    return
  }
  let sep = ''
  if (buf.lastKind === 'raw_text' && kind === 'raw_text') {
    sep = ''
  } else if (buf.lastKind === 'block_tag' || kind === 'block_tag') {
    sep = buf.text.endsWith('\n') || segment.startsWith('\n') ? '' : '\n'
  } else {
    sep = /\s$/.test(buf.text) || /^\s/.test(segment) ? '' : ' '
  }
  buf.text += sep + segment
  buf.lastKind = kind
}

function flushPromptTextBuffer(buf: PromptTextBufferState): string | undefined {
  const current = buf.text
  buf.text = ''
  buf.lastKind = undefined
  return current.trim().length > 0 ? current : undefined
}

export function buildDshPromptContent(
  text: string,
  attachments?: readonly MetisPromptAttachment[],
  contentParts?: readonly MetisPromptContentPart[],
): DshPromptContentPartLike[] {
  if (Array.isArray(contentParts) && contentParts.length > 0) {
    const out: DshPromptContentPartLike[] = []
    const buf: PromptTextBufferState = { text: '' }
    const flushText = (): void => {
      const flushed = flushPromptTextBuffer(buf)
      if (flushed !== undefined) {
        out.push({ type: 'text', text: flushed })
      }
    }

    for (const part of contentParts) {
      if (part.type === 'text') {
        appendPromptInlineSegment(buf, part.text, 'raw_text')
      } else if (
        part.type === 'file_ref' ||
        part.type === 'pasted_text' ||
        part.type === 'quote' ||
        part.type === 'resource_link'
      ) {
        const formatted = formatMetisInlineContextPart(part)
        const kind: InlineSegmentKind =
          part.type === 'pasted_text' ||
          part.type === 'quote' ||
          (part.type === 'file_ref' && Boolean(part.snippet && part.snippet.length > 0)) ||
          (part.type === 'resource_link' &&
            Boolean(part.description && part.description.length > 0))
            ? 'block_tag'
            : 'inline_tag'
        appendPromptInlineSegment(buf, formatted, kind)
      } else if (part.type === 'image') {
        flushText()
        const receiptId = optStr(part.receiptId)
        const mediaType = optStr(part.mimeType)?.toLowerCase()
        const name = optStr(part.name)
        if (receiptId) {
          out.push({
            type: 'image',
            receiptId,
            ...(mediaType ? { mediaType } : {}),
            ...(name ? { name } : {}),
          })
        } else if (
          mediaType &&
          ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mediaType) &&
          typeof part.dataBase64 === 'string' &&
          part.dataBase64.length > 0 &&
          isValidBase64Payload(part.dataBase64)
        ) {
          out.push({
            type: 'image',
            mediaType,
            data: part.dataBase64,
            ...(name ? { name } : {}),
          })
        }
      } else if (part.type === 'file') {
        const receiptId = optStr(part.receiptId)
        if (receiptId) {
          flushText()
          out.push({ type: 'file', receiptId })
        } else if (
          typeof part.dataBase64 === 'string' &&
          part.dataBase64.length > 0 &&
          isValidBase64Payload(part.dataBase64) &&
          isAcpTextCompatibleMime(part.mimeType)
        ) {
          try {
            const decodedBytes = Buffer.from(part.dataBase64, 'base64')
            if (decodedBytes.includes(0)) continue
            const decodedText = new TextDecoder('utf-8', { fatal: true }).decode(decodedBytes)
            appendPromptInlineSegment(
              buf,
              formatMetisInlineContextPart({
                type: 'file_ref',
                path: optStr(part.name) ?? 'file.txt',
                snippet: decodedText,
              }),
              'block_tag',
            )
          } catch {
            // Non-UTF-8 file without DSH receiptId cannot be embedded inline.
          }
        }
      }
    }
    flushText()
    if (out.length === 0) {
      out.push({ type: 'text', text })
    }
    return out
  }

  const attachmentParts: DshPromptContentPartLike[] = []
  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      if (att.type === 'image') {
        const mediaType = optStr(att.mediaType)
        if (mediaType && typeof att.data === 'string' && att.data.length > 0) {
          const name = optStr(att.name)
          attachmentParts.push({
            type: 'image',
            mediaType,
            data: att.data,
            ...(name ? { name } : {}),
          })
        }
      } else if (att.type === 'file') {
        const receiptId = optStr(att.receiptId)
        if (receiptId) {
          attachmentParts.push({ type: 'file', receiptId })
        }
      }
    }
  }
  const parts: DshPromptContentPartLike[] = []
  if (text.trim().length > 0 || attachmentParts.length === 0) {
    parts.push({ type: 'text', text })
  }
  parts.push(...attachmentParts)
  return parts
}

const ALLOWED_PROMPT_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
const MAX_PROMPT_ATTACHMENTS = 16
const MAX_PROMPT_ATTACHMENT_BYTES = 15 * 1024 * 1024

function isValidBase64Payload(raw: string): boolean {
  if (raw.length === 0 || raw.length % 4 === 1) return false
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return false
  if (raw.includes('=') && raw.length % 4 !== 0) return false
  return true
}

function decodedBase64ByteLength(raw: string): number {
  const trimmed = raw.replace(/=+$/, '')
  return Math.floor((trimmed.length * 3) / 4)
}

function isAcpTextCompatibleMime(mediaType: string | undefined): boolean {
  if (!mediaType) return false
  const base = mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
  return base.startsWith('text/') || base === 'application/json' || base === 'application/xml'
}

export function buildAcpPromptBlocks(
  text: string,
  attachments?: readonly MetisPromptAttachment[],
  resourceLinks?: readonly MetisPromptResourceLink[],
  contentParts?: readonly MetisPromptContentPart[],
): AcpPromptBlockLike[] | undefined {
  if (Array.isArray(contentParts) && contentParts.length > 0) {
    const out: AcpPromptBlockLike[] = []
    const buf: PromptTextBufferState = { text: '' }
    const flushText = (): void => {
      const flushed = flushPromptTextBuffer(buf)
      if (flushed !== undefined) {
        out.push({ type: 'text', text: flushed })
      }
    }

    for (const part of contentParts) {
      if (part.type === 'text') {
        appendPromptInlineSegment(buf, part.text, 'raw_text')
      } else if (
        part.type === 'file_ref' ||
        part.type === 'pasted_text' ||
        part.type === 'quote'
      ) {
        const formatted = formatMetisInlineContextPart(part)
        const kind: InlineSegmentKind =
          part.type === 'pasted_text' ||
          part.type === 'quote' ||
          (part.type === 'file_ref' && Boolean(part.snippet && part.snippet.length > 0))
            ? 'block_tag'
            : 'inline_tag'
        appendPromptInlineSegment(buf, formatted, kind)
      } else if (part.type === 'image') {
        flushText()
        const mimeType = optStr(part.mimeType)?.toLowerCase()
        if (
          !mimeType ||
          !ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mimeType) ||
          typeof part.dataBase64 !== 'string' ||
          part.dataBase64.length === 0 ||
          !isValidBase64Payload(part.dataBase64)
        ) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'ACP image content part requires a supported mimeType and valid base64 data',
          )
        }
        const name = optStr(part.name)
        out.push({
          type: 'image',
          mimeType,
          data: part.dataBase64,
          ...(name ? { name } : {}),
        })
      } else if (part.type === 'resource_link') {
        flushText()
        const uri = optStr(part.uri)
        if (!uri) continue
        const name = optStr(part.name)
        const mimeType = optStr(part.mimeType)
        out.push({
          type: 'resource_link',
          uri,
          ...(name ? { name } : {}),
          ...(mimeType ? { mimeType } : {}),
        })
      } else if (part.type === 'file') {
        flushText()
        const mimeType = optStr(part.mimeType)
        if (
          typeof part.dataBase64 === 'string' &&
          part.dataBase64.length > 0 &&
          isValidBase64Payload(part.dataBase64) &&
          isAcpTextCompatibleMime(mimeType)
        ) {
          let decodedText: string
          try {
            const decodedBytes = Buffer.from(part.dataBase64, 'base64')
            if (decodedBytes.includes(0)) {
              throw new Error('binary NUL byte')
            }
            decodedText = new TextDecoder('utf-8', { fatal: true }).decode(decodedBytes)
          } catch {
            throw new HostRuntimeError(
              400,
              'UNSUPPORTED_OPERATION',
              'ACP engine does not support binary file attachments',
            )
          }
          const fileName = optStr(part.name) ?? 'file.txt'
          out.push({
            type: 'resource',
            resource: {
              uri: `file:///uploaded/${encodeURIComponent(fileName)}`,
              mimeType: mimeType ?? 'text/plain',
              text: decodedText,
            },
          })
        } else {
          throw new HostRuntimeError(
            400,
            'UNSUPPORTED_OPERATION',
            'ACP engine does not support binary file attachments',
          )
        }
      }
    }
    flushText()
    return out.length > 0 ? out : undefined
  }

  const hasAttachments = Array.isArray(attachments) && attachments.length > 0
  const hasLinks = Array.isArray(resourceLinks) && resourceLinks.length > 0
  if (!hasAttachments && !hasLinks) return undefined
  const extraBlocks: AcpPromptBlockLike[] = []
  if (hasAttachments) {
    for (const att of attachments) {
      if (att.type === 'image') {
        const mimeType = optStr(att.mediaType)?.toLowerCase()
        if (
          mimeType &&
          ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mimeType) &&
          typeof att.data === 'string' &&
          att.data.length > 0
        ) {
          const name = optStr(att.name)
          extraBlocks.push({
            type: 'image',
            mimeType,
            data: att.data,
            ...(name ? { name } : {}),
          })
        }
      } else if (att.type === 'file') {
        const mediaType = optStr(att.mediaType)
        if (
          typeof att.data === 'string' &&
          att.data.length > 0 &&
          isValidBase64Payload(att.data) &&
          isAcpTextCompatibleMime(mediaType)
        ) {
          let decodedText: string
          try {
            decodedText = new TextDecoder('utf-8', { fatal: true }).decode(
              Buffer.from(att.data, 'base64'),
            )
          } catch {
            throw new HostRuntimeError(
              400,
              'UNSUPPORTED_OPERATION',
              'ACP engine does not support binary file attachments',
            )
          }
          const fileName = optStr(att.name) ?? 'file.txt'
          extraBlocks.push({
            type: 'resource',
            resource: {
              uri: `file:///uploaded/${encodeURIComponent(fileName)}`,
              mimeType: mediaType ?? 'text/plain',
              text: decodedText,
            },
          })
        } else {
          throw new HostRuntimeError(
            400,
            'UNSUPPORTED_OPERATION',
            'ACP engine does not support binary file attachments',
          )
        }
      }
    }
  }
  if (hasLinks) {
    for (const link of resourceLinks) {
      const uri = optStr(link.uri)
      if (!uri) continue
      const name = optStr(link.name)
      const mimeType = optStr(link.mediaType)
      extraBlocks.push({
        type: 'resource_link',
        uri,
        ...(name ? { name } : {}),
        ...(mimeType ? { mimeType } : {}),
      })
    }
  }
  if (extraBlocks.length === 0) return undefined
  return text.trim().length > 0
    ? [{ type: 'text', text }, ...extraBlocks]
    : extraBlocks
}

function readLiveAgentSession(agent: DshAgentLike | undefined): DshSessionLike | undefined {
  if (!agent || !isRecord(agent.session)) return undefined
  return agent.session as DshSessionLike
}

function extractDshEventSessionId(args: readonly unknown[]): string | undefined {
  const first = args[0]
  if (typeof first === 'string' && first.trim().length > 0) {
    return first.trim()
  }
  if (isRecord(first)) {
    const direct = optStr(first.sessionId)
    if (direct) return direct
    if (isRecord(first.session)) {
      const nested = optStr(first.session.id) ?? optStr(first.session.sessionId)
      if (nested) return nested
    }
    const id = optStr(first.id)
    if (id) return id
  }
  return undefined
}

function extractDshEventMeta(args: readonly unknown[]): {
  readonly type?: string
  readonly data?: Record<string, unknown>
} {
  const inspectCandidate = (
    candidate: unknown,
  ): { readonly type?: string; readonly data?: Record<string, unknown> } | undefined => {
    if (!isRecord(candidate)) return undefined
    if (isRecord(candidate.event)) {
      const innerType = optStr(candidate.event.type)
      if (innerType) {
        return {
          type: innerType,
          ...(isRecord(candidate.event.data) ? { data: candidate.event.data } : {}),
        }
      }
    }
    if (isRecord(candidate.record) && isRecord(candidate.record.event)) {
      const innerType = optStr(candidate.record.event.type)
      if (innerType) {
        return {
          type: innerType,
          ...(isRecord(candidate.record.event.data) ? { data: candidate.record.event.data } : {}),
        }
      }
    }
    const directType = optStr(candidate.type)
    if (directType && directType !== 'event') {
      return {
        type: directType,
        ...(isRecord(candidate.data) ? { data: candidate.data } : {}),
      }
    }
    return undefined
  }
  return inspectCandidate(args[0]) ?? inspectCandidate(args[1]) ?? {}
}

function notifyDshCatalogForPassiveEvent(
  eventBus: SessionEventBus,
  sessionId: string,
  args: readonly unknown[],
): void {
  const { type, data } = extractDshEventMeta(args)
  if (!type) return
  switch (type) {
    case 'turn/start':
      eventBus.notifySessionStateIfChanged(sessionId, 'running')
      break
    case 'turn/end': {
      const reason = data?.reason
      const isError =
        reason === 'error' ||
        (isRecord(reason) && reason.kind === 'error') ||
        (typeof data?.error === 'string' && data.error.trim().length > 0)
      eventBus.notifySessionStateIfChanged(sessionId, isError ? 'error' : 'idle')
      break
    }
    case 'approval/asked':
      eventBus.notifySessionStateIfChanged(sessionId, 'approval')
      break
    case 'approval/decided':
      eventBus.notifySessionStateIfChanged(sessionId, 'running')
      break
    case 'user-questions/asked':
    case 'question/asked':
    case 'question/requested':
      eventBus.notifySessionStateIfChanged(sessionId, 'question')
      break
    case 'user-questions/answered':
    case 'user-questions/cancelled':
    case 'question/resolved':
      eventBus.notifySessionStateIfChanged(sessionId, 'running')
      break
    case 'session/title':
    case 'permission/preset':
    case 'plan/mode':
    case 'model/selection':
      eventBus.notifyCatalog(sessionId)
      break
    default:
      // High-frequency streaming chunks, tool deltas, and usage updates must never bump catalogSeq.
      break
  }
}

function computeHostResponseMetaVersion(
  response: HostSessionEventsResponse,
  quotaRevision?: number,
): string {
  const effectiveQuota = response.quota ?? response.engine?.quota
  return computeSessionMetaVersion({
    state: response.state,
    archived: response.session?.archived,
    model: response.model,
    effort: response.effort,
    permissionMode: response.permissionMode,
    title: response.title,
    configOptions: response.configOptions,
    availableCommands: response.availableCommands,
    plan: response.plan !== undefined ? response.plan : response.session?.plan,
    pendingQuestions: response.pendingQuestions ?? response.session?.pendingQuestions,
    turnTelemetry: response.turnTelemetry,
    quotaRevision,
    quotaSourceKey: effectiveQuota?.sourceKey,
    quotaStatus: effectiveQuota?.status,
    quotaFetchedAt: effectiveQuota?.fetchedAt,
    quotaCapturedAtMs: effectiveQuota?.capturedAtMs,
    engineTierId: response.engine?.tier?.id,
    engineQuotaCooldownUntilMs: response.engine?.quotaCooldownUntilMs,
    engineQuotaCapturedAtMs: response.engine?.quota?.capturedAtMs,
    subagentChildren: response.subagentChildren,
    subagentLabel: response.subagentLabel,
    subagentName: response.subagentName,
    subagentCanCancel: response.subagentCanCancel,
    pendingPermissionIds: response.pendingPermissions?.map((p) => p.requestId),
    provider: response.session?.provider,
    queuedCount: response.queuedCount ?? response.session?.queuedCount,
    queuedMessageIds: (response.queuedMessages ?? response.session?.queuedMessages)?.map(
      (item) => `${item.id}:${item.text}`,
    ),
    latestCursorId: response.session?.latestCursorId,
    artifacts: response.artifacts ?? response.session?.artifacts,
  })
}

const SUBAGENT_META_VERSION_SUFFIX_RE = /:sub=(\d+)$/

function parseSubagentMetaVersion(metaVersion: string | undefined): number | undefined {
  if (typeof metaVersion !== 'string') return undefined
  const trimmed = metaVersion.trim()
  if (!trimmed) return undefined
  const match = SUBAGENT_META_VERSION_SUFFIX_RE.exec(trimmed)
  if (!match?.[1]) return 0
  const parsed = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function appendSubagentMetaVersion(baseMetaVersion: string, subagentVersion: number): string {
  const stripped = baseMetaVersion.replace(SUBAGENT_META_VERSION_SUFFIX_RE, '')
  return subagentVersion > 0 ? `${stripped}:sub=${subagentVersion}` : stripped
}

function mergeKnownMcpServers(
  ...sources: ReadonlyArray<readonly string[] | undefined>
): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const source of sources) {
    if (!source) continue
    for (const raw of source) {
      const trimmed = optStr(raw)
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(trimmed)
    }
  }
  return out
}

/**
 * Scan the underlying DSH `workspaceRegistry` and remove any lingering workspace
 * records whose `path`/`cwd` hits `isMetisInternalControlPath` (e.g. legacy
 * `work/chief`, `work/scratch`, `work/sidecar`, `acp-cwd`, `acp-overlay`, `host`).
 * Safe & idempotent: returns the list of pruned workspace IDs.
 */
export async function pruneInternalWorkspacesFromDshRegistry(
  ctx: DshHostContextLike,
  metisHome?: string,
): Promise<readonly string[]> {
  const prunedIds: string[] = []
  try {
    const wsRegistry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
    const wsController = readCtxService<DshWorkspaceControllerLike>(ctx, 'workspaceController')
    const wsSnap = typeof wsRegistry?.snapshot === 'function' ? wsRegistry.snapshot() : undefined
    const wsItems: readonly DshWorkspaceItemLike[] =
      typeof wsRegistry?.list === 'function'
        ? (wsRegistry.list() ?? [])
        : Array.isArray(wsRegistry?.items)
          ? wsRegistry.items
          : Array.isArray(wsRegistry?.workspaces)
            ? wsRegistry.workspaces
            : Array.isArray(wsSnap?.items)
              ? wsSnap.items
              : []
    for (const item of wsItems) {
      const entryPath = optStr(item.path) ?? optStr(item.cwd)
      const entryId = optStr(item.id) ?? optStr(item.workspaceId)
      if (!entryId || !entryPath) continue
      if (!isMetisInternalControlPath(entryPath, metisHome)) continue
      let attempted = false
      if (typeof wsController?.delete === 'function') {
        attempted = true
        await Promise.resolve(wsController.delete({ workspaceId: entryId, id: entryId })).catch(() => {})
      } else if (typeof wsController?.removeWorkspace === 'function') {
        attempted = true
        await Promise.resolve(wsController.removeWorkspace({ workspaceId: entryId, id: entryId })).catch(() => {})
      } else if (typeof wsController?.deleteWorkspace === 'function') {
        attempted = true
        await Promise.resolve(wsController.deleteWorkspace({ workspaceId: entryId, id: entryId })).catch(() => {})
      } else if (typeof wsRegistry?.delete === 'function') {
        attempted = true
        await Promise.resolve(wsRegistry.delete(entryId)).catch(() => {})
      } else if (typeof wsRegistry?.removeWorkspace === 'function') {
        attempted = true
        await Promise.resolve(wsRegistry.removeWorkspace(entryId)).catch(() => {})
      } else if (typeof wsRegistry?.deleteWorkspace === 'function') {
        attempted = true
        await Promise.resolve(wsRegistry.deleteWorkspace(entryId)).catch(() => {})
      } else if (typeof wsRegistry?.remove === 'function') {
        attempted = true
        await Promise.resolve(wsRegistry.remove(entryId)).catch(() => {})
      }
      if (attempted) {
        prunedIds.push(entryId)
      }
    }
  } catch {
    // Best-effort self-healing only; RPC gateway and client normalizers also strip internal paths.
  }
  return prunedIds
}

export function createDshEngineRuntime(
  ctx: DshHostContextLike,
  options: CreateDshEngineRuntimeOptions = {},
): HostEngineRuntime {
  const nextId = options.idGenerator ?? randomUUID
  const eventBus = options.eventBus
  const dshMcpCatalogProvider =
    options.mcpCatalogProvider ?? createHostMcpCatalogProvider(ctx as HostMcpContextLike)
  const effectiveMetisHome = options.metisHome ?? options.sessionPolicyRegistry?.metisHome
  const dshSidecarOverlayOpts: SidecarIsolationOverlayOptions = {
    ...(effectiveMetisHome ? { metisHome: effectiveMetisHome } : {}),
  }
  const deletedDshSessionIds = new Set<string>()
  const isDshSessionDeleted = (sessionId: string): boolean =>
    deletedDshSessionIds.has(sessionId) ||
    Boolean(options.sessionPolicyRegistry?.isSessionDeleted(sessionId))
  // Best-effort startup self-healing: prune any historical internal control workspaces
  // (e.g. `work/chief`, `work/scratch`) left in DSH's workspace registry.
  void pruneInternalWorkspacesFromDshRegistry(ctx, effectiveMetisHome).catch(() => {})
  const syntheticArtifactUpdates = new Map<
    string,
    {
      readonly timestampMs: number
      readonly artifacts: readonly MetisSessionArtifact[]
      readonly changedIds: readonly string[]
      readonly artifactVersion: number
      lastEmittedArtifactVersion: number
    }
  >()
  const syntheticSystemNotices = new Map<
    string,
    {
      readonly entries: Array<{
        readonly id: string
        readonly version: number
        readonly anchorSeq: number
        readonly timestampMs: number
        readonly detail: string
        readonly senderSessionId?: string
      }>
      nextVersion: number
      lastEmittedVersion: number
    }
  >()
  const syntheticSubagentUpdates = new Map<
    string,
    {
      readonly byChild: Map<
        string,
        {
          readonly version: number
          readonly anchorSeq: number
          readonly timestampMs: number
          readonly input: DelegationSubagentUpdateInput
        }
      >
      nextVersion: number
      lastFallbackEmittedVersion: number
    }
  >()
  const lastObservedSeqBySession = new Map<string, number>()
  const pendingDelegatedInitialPrompts = new Set<string>()

  function sanitizeDshSystemReminderBody(text: string): string {
    return text.replace(/<\/system-reminder\s*>/gi, '&lt;/system-reminder>')
  }

  async function resolveDshKnownMcpServers(
    sessionServerNames?: readonly string[],
  ): Promise<readonly string[]> {
    let catalogNames: readonly string[] = []
    try {
      const servers = await dshMcpCatalogProvider.listSanitizedServers()
      catalogNames = servers.map((server) => server.name)
    } catch {
      catalogNames = []
    }
    return mergeKnownMcpServers(sessionServerNames, catalogNames, BUILTIN_KNOWN_MCP_SERVERS)
  }

  if (eventBus && typeof ctx.on === 'function') {
    const registerPassiveListener = (): (() => void) | void =>
      ctx.on!('session/event', (...args: unknown[]) => {
        const sid = extractDshEventSessionId(args)
        if (sid) {
          eventBus.notify(sid)
          notifyDshCatalogForPassiveEvent(eventBus, sid, args)
        }
      })
    if (typeof ctx.effect === 'function') {
      ctx.effect(registerPassiveListener)
    } else {
      registerPassiveListener()
    }
  }

  async function resolveAgent(sessionId: string): Promise<DshAgentLike> {
    const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
    const live = agents?.get?.(sessionId)
    if (live !== undefined) return live

    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    if (typeof controller?.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved && 'agent' in resolved && resolved.agent !== undefined) {
        return resolved.agent
      }
      if (resolved && 'error' in resolved) {
        const code = resolved.error?.code
        const message = resolved.error?.message || `无法加载 DSH 会话 ${sessionId}`
        if (code === 'session/not-found') {
          throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', message)
        }
        if (code === 'session/agent-busy' || code === 'session/writer-held') {
          throw new HostRuntimeError(409, 'SESSION_BUSY', message)
        }
        throw new HostRuntimeError(500, 'INTERNAL_ERROR', message)
      }
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${sessionId}`)
    }

    if (agents) {
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${sessionId}`)
    }
    throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 运行时服务不可用')
  }

  function listGlobalDescriptors(commands: DshCommandsLike): readonly DshCommandDescriptorLike[] {
    if (typeof commands.list !== 'function') return []
    try {
      return commands.list(undefined)
    } catch {
      const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
      const fallbackAgent = agents?.list?.()[0]
      if (!fallbackAgent) return []
      try {
        return commands.list(fallbackAgent)
      } catch {
        return []
      }
    }
  }

  function normalizeDshDescriptors(
    descriptors: readonly DshCommandDescriptorLike[],
  ): SlashCommandDescriptor[] {
    const seen = new Set<string>()
    const out: SlashCommandDescriptor[] = []
    for (const descriptor of descriptors) {
      const name = stripLeadingSlash(descriptor.name).toLowerCase()
      if (!name || seen.has(name)) continue
      seen.add(name)
      const aliases = DSH_BUILTIN_COMMAND_ALIASES[name]
      const inputHint = descriptor.input?.hint?.trim() || undefined
      const acceptsAttachments =
        typeof descriptor.input?.attachments === 'boolean'
          ? descriptor.input.attachments
          : undefined
      out.push({
        name,
        description: descriptor.description,
        source: 'engine',
        ...(aliases && aliases.length > 0 ? { aliases } : {}),
        ...(inputHint ? { inputHint } : {}),
        ...(acceptsAttachments !== undefined ? { acceptsAttachments } : {}),
        executionKind: 'action',
      })
    }
    return out
  }

  interface PassiveWorkspaceIndex {
    readonly archivedSet: ReadonlySet<string>
    readonly pinnedSet: ReadonlySet<string>
    readonly workspaceIdBySessionId: ReadonlyMap<string, string>
    readonly workspaceIdByPath: ReadonlyMap<string, string>
  }

  function readWorkspaceIndexPassive(): PassiveWorkspaceIndex {
    const registry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
    const snap = typeof registry?.snapshot === 'function' ? registry.snapshot() : undefined
    const archivedIds = registry?.archivedSessionIds ?? snap?.archivedSessionIds ?? []
    const pinnedIds = registry?.pinnedSessionIds ?? snap?.pinnedSessionIds ?? []
    const archivedSet = new Set<string>(archivedIds)
    const pinnedSet = new Set<string>(pinnedIds)
    const workspaceIdBySessionId = new Map<string, string>()
    const workspaceIdByPath = new Map<string, string>()

    let wsItems: readonly DshWorkspaceItemLike[] = []
    if (typeof registry?.list === 'function') {
      try {
        wsItems = registry.list() ?? []
      } catch {
        wsItems = []
      }
    } else if (Array.isArray(registry?.items)) {
      wsItems = registry.items
    } else if (Array.isArray(registry?.workspaces)) {
      wsItems = registry.workspaces
    } else if (Array.isArray(snap?.items)) {
      wsItems = snap.items
    }

    for (const item of wsItems) {
      const wsId = optStr(item.id) ?? optStr(item.workspaceId)
      if (!wsId) continue
      const wsPath = optStr(item.path) ?? optStr(item.cwd)
      if (wsPath && isMetisInternalControlPath(wsPath, effectiveMetisHome)) continue
      if (wsPath) workspaceIdByPath.set(wsPath, wsId)
      if (Array.isArray(item.sessionIds)) {
        for (const sid of item.sessionIds) {
          if (typeof sid === 'string' && sid.trim().length > 0) {
            workspaceIdBySessionId.set(sid.trim(), wsId)
          }
        }
      }
    }

    return { archivedSet, pinnedSet, workspaceIdBySessionId, workspaceIdByPath }
  }

  function getArchivedSet(): ReadonlySet<string> {
    return readWorkspaceIndexPassive().archivedSet
  }

  function buildPassiveSummaryFromLiveAgent(
    agent: DshAgentLike,
    wsIndex: PassiveWorkspaceIndex,
  ): HostSessionSummary | undefined {
    const session = readLiveAgentSession(agent)
    const sessionId = optStr(agent.id) ?? optStr(session?.id)
    if (!sessionId) return undefined
    const header = session?.header
    const cwd = header?.cwd ?? ''
    const workspaceId =
      wsIndex.workspaceIdBySessionId.get(sessionId) ??
      (cwd ? wsIndex.workspaceIdByPath.get(cwd) : undefined)
    const archived = wsIndex.archivedSet.has(sessionId)
    const pinned = wsIndex.pinnedSet.has(sessionId)
    const state: HostSessionState = archived
      ? 'archived'
      : agent.status === 'running'
        ? 'running'
        : 'idle'
    const sel = agent.model?.current?.()
    const permissionPresets = readCtxService<DshPermissionPresetsLike>(ctx, 'permissionPresets')
    const preset =
      agent.session !== undefined && typeof permissionPresets?.current === 'function'
        ? permissionPresets.current(agent.session)
        : undefined
    const permissionMode = mapDshPresetToHostPermissionMode(preset)
    const origin: HostSessionOrigin =
      header?.origin === 'subagent' || header?.origin === 'sidecar'
        ? header.origin
        : !header?.parentSession && cwd && isMetisWorkSidecarPath(cwd, effectiveMetisHome)
          ? 'sidecar'
          : 'user'
    const lastSeq =
      typeof session?.seq === 'number' && Number.isFinite(session.seq)
        ? Math.max(0, Math.floor(session.seq) - 1)
        : undefined

    return {
      sessionId,
      engineId: 'dsh',
      protocol: 'dsh',
      cwd,
      ...(workspaceId ? { workspaceId } : {}),
      state,
      archived,
      ...(pinned ? { pinned: true } : {}),
      agentAvailable: true,
      ...(typeof header?.createdAt === 'number' ? { createdAtMs: header.createdAt } : {}),
      ...(sel?.provider ? { provider: sel.provider } : {}),
      ...(sel?.model ? { model: sel.model } : {}),
      ...(sel?.reasoningEffort ? { effort: sel.reasoningEffort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      origin,
      ...(origin === 'subagent' ? { subagentSource: 'dsh-native' as const } : {}),
      ...(header?.parentSession ? { parentSessionId: header.parentSession } : {}),
      capabilities: DSH_RUNTIME_CAPABILITIES,
    }
  }

  /**
   * Read all visible DSH sessions without waking any cold session via
   * `sessionController.resolveAgent`.
   */
  async function listDshSessionsPassive(): Promise<readonly HostSessionSummary[]> {
    const wsIndex = readWorkspaceIndexPassive()
    const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
    const permissionPresets = readCtxService<DshPermissionPresetsLike>(ctx, 'permissionPresets')
    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')

    if (typeof controller?.list === 'function') {
      const result = await controller.list({}, new AbortController().signal)
      const items = (result?.items ?? []).filter(
        (item) => !isDshSessionDeleted(item.sessionId),
      )
      const mapped = items.map((item): HostSessionSummary => {
        const live = agents?.get?.(item.sessionId)
        const liveSession = readLiveAgentSession(live)
        const liveModel = live?.model?.current?.()
        const cwd = item.cwd ?? liveSession?.header?.cwd ?? ''
        const origin: HostSessionOrigin =
          item.origin === 'sidecar' || liveSession?.header?.origin === 'sidecar'
            ? 'sidecar'
            : item.origin === 'subagent' ||
                liveSession?.header?.origin === 'subagent' ||
                (isRecord(item.projections?.values?.subagent) &&
                  Object.keys(item.projections.values.subagent).length > 0)
              ? 'subagent'
              : !item.parentSessionId &&
                  !liveSession?.header?.parentSession &&
                  cwd &&
                  isMetisWorkSidecarPath(cwd, effectiveMetisHome)
                ? 'sidecar'
                : 'user'
        const rawSubMode = parseSubagentMode(item.subagentMode)
        const proj = extractDshProjectionMetadata(item.projections?.values, {
          preferLastUsed: origin === 'subagent' && rawSubMode !== 'continuable',
          sessionId: item.sessionId,
        })
        const livePreset =
          live?.session !== undefined && typeof permissionPresets?.current === 'function'
            ? mapDshPresetToHostPermissionMode(permissionPresets.current(live.session))
            : undefined
        const archived = wsIndex.archivedSet.has(item.sessionId) || item.archived === true
        const pinned =
          wsIndex.pinnedSet.has(item.sessionId) || item.pinned === true
            ? true
            : item.pinned === false
              ? false
              : undefined
        const running = Boolean(item.running || live?.status === 'running')
        const state: HostSessionState = archived
          ? 'archived'
          : proj.waitingApproval
            ? 'approval'
            : proj.waitingQuestion
              ? 'question'
              : running
                ? 'running'
                : 'idle'

        const workspaceId =
          optStr(item.workspaceId) ??
          proj.workspaceId ??
          wsIndex.workspaceIdBySessionId.get(item.sessionId) ??
          (cwd ? wsIndex.workspaceIdByPath.get(cwd) : undefined)
        const title = optStr(item.title) ?? proj.title
        const blank =
          typeof item.blank === 'boolean' ? item.blank : proj.blank
        const agentAvailable =
          typeof item.agentAvailable === 'boolean'
            ? item.agentAvailable
            : live !== undefined
              ? true
              : undefined
        const agentPreset = optStr(item.agentPreset) ?? proj.agentPreset
        const archivedAtMs = finiteNum(item.archivedAtMs) ?? proj.archivedAtMs
        const isWorktree =
          typeof item.isWorktree === 'boolean' ? item.isWorktree : proj.isWorktree
        const mainRepoRoot = optStr(item.mainRepoRoot) ?? proj.mainRepoRoot
        const branch = optStr(item.branch) ?? proj.branch
        const queuedCount = nonNegInt(item.queuedCount) ?? proj.queuedCount

        const provider = liveModel?.provider ?? proj.provider
        const model = liveModel?.model ?? proj.model
        const effort = liveModel?.reasoningEffort ?? proj.effort
        const permissionMode =
          livePreset ??
          proj.permissionMode ??
          mapDshPresetToHostPermissionMode(item.permissionPreset)
        const createdAtMs =
          finiteNum(item.createdAt) ??
          (typeof liveSession?.header?.createdAt === 'number'
            ? liveSession.header.createdAt
            : undefined)
        const asOfSeq = nonNegInt(item.projections?.asOfSeq)
        const liveLastSeq =
          typeof liveSession?.seq === 'number' && Number.isFinite(liveSession.seq)
            ? Math.max(0, Math.floor(liveSession.seq) - 1)
            : undefined
        const lastSeq = liveLastSeq ?? asOfSeq

        const parentSessionId = optStr(item.parentSessionId) ?? proj.parentSessionId
        const subagentMode = proj.subagentMode ?? rawSubMode
        const subagentLabel = proj.subagentLabel ?? optStr(item.subagentLabel)
        const subagentName = proj.subagentName ?? optStr(item.subagentName)

        return {
          sessionId: item.sessionId,
          engineId: 'dsh',
          protocol: 'dsh',
          cwd,
          ...(workspaceId ? { workspaceId } : {}),
          ...(title ? { title } : {}),
          state,
          archived,
          ...(archivedAtMs !== undefined ? { archivedAtMs } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(blank !== undefined ? { blank } : {}),
          ...(agentAvailable !== undefined ? { agentAvailable } : {}),
          ...(agentPreset ? { agentPreset } : {}),
          ...(isWorktree !== undefined ? { isWorktree } : {}),
          ...(mainRepoRoot ? { mainRepoRoot } : {}),
          ...(branch ? { branch } : {}),
          ...(createdAtMs !== undefined ? { createdAtMs } : {}),
          ...(typeof item.updatedAt === 'number' ? { lastActivityMs: item.updatedAt } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(lastSeq !== undefined ? { lastSeq } : {}),
          ...(asOfSeq !== undefined ? { asOfSeq } : {}),
          ...(queuedCount !== undefined ? { queuedCount } : {}),
          ...(proj.queuedMessages !== undefined ? { queuedMessages: proj.queuedMessages } : {}),
          ...(proj.pendingPermissions ? { pendingPermissions: proj.pendingPermissions } : {}),
          ...(proj.pendingQuestions ? { pendingQuestions: proj.pendingQuestions } : {}),
          ...(proj.usage ? { usage: proj.usage } : {}),
          ...(proj.lastTelemetry ? { lastTelemetry: proj.lastTelemetry } : {}),
          origin,
          ...(origin === 'subagent' ? { subagentSource: 'dsh-native' as const } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(subagentMode ? { subagentMode } : {}),
          ...(subagentLabel ? { subagentLabel } : {}),
          ...(subagentName ? { subagentName } : {}),
          ...(proj.subagentTiming ? { subagentTiming: proj.subagentTiming } : {}),
          ...(proj.subagentChildren ? { subagentChildren: proj.subagentChildren } : {}),
          capabilities: DSH_RUNTIME_CAPABILITIES,
        }
      })

      // Passive second pass: cross-reference parent subagentChildren catalogs so
      // cold DSH subagent rows carry parentSessionId, mode, label, and name.
      const catalogByChildId = new Map<
        string,
        { readonly parentId: string; readonly child: HostSubagentChildSummary }
      >()
      for (const s of mapped) {
        if (!s.subagentChildren) continue
        for (const child of s.subagentChildren) {
          catalogByChildId.set(child.id, { parentId: s.sessionId, child })
        }
      }
      if (catalogByChildId.size === 0) return mapped

      return mapped.map((s) => {
        const cat = catalogByChildId.get(s.sessionId)
        if (!cat) return s
        const parentSessionId = s.parentSessionId ?? cat.parentId
        const subagentMode =
          s.subagentMode ?? (cat.child.mode !== 'external' ? cat.child.mode : undefined)
        const subagentLabel = s.subagentLabel ?? cat.child.label
        const subagentName = s.subagentName ?? cat.child.name
        const title = s.title ?? subagentLabel ?? subagentName
        if (
          s.origin === 'subagent' &&
          s.subagentSource === 'dsh-native' &&
          parentSessionId === s.parentSessionId &&
          subagentMode === s.subagentMode &&
          subagentLabel === s.subagentLabel &&
          subagentName === s.subagentName &&
          title === s.title
        ) {
          return s
        }
        return {
          ...s,
          origin: 'subagent' as const,
          subagentSource: 'dsh-native' as const,
          ...(title ? { title } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(subagentMode ? { subagentMode } : {}),
          ...(subagentLabel ? { subagentLabel } : {}),
          ...(subagentName ? { subagentName } : {}),
        }
      })
    }

    const liveList = agents?.list?.() ?? []
    const out: HostSessionSummary[] = []
    for (const agent of liveList) {
      const summary = buildPassiveSummaryFromLiveAgent(agent, wsIndex)
      if (summary && !isDshSessionDeleted(summary.sessionId)) out.push(summary)
    }
    return out
  }

  async function getDshSessionSummaryPassive(
    sessionId: string,
  ): Promise<HostSessionSummary | undefined> {
    if (isDshSessionDeleted(sessionId)) return undefined
    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    if (typeof controller?.list === 'function') {
      const sessions = await listDshSessionsPassive()
      const matched = sessions.find((s) => s.sessionId === sessionId)
      if (matched) return matched
    }
    const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
    if (!live) return undefined
    return buildPassiveSummaryFromLiveAgent(live, readWorkspaceIndexPassive())
  }

  function resolveDshEventsAddress(
    sessionId: string,
    rawSummary: HostSessionSummary | undefined,
    liveSession: DshSessionLike | undefined,
  ): DshSessionEventsRequestLike['address'] {
    if (rawSummary?.subagentSource === 'metis-delegation') {
      return { kind: 'session', sessionId }
    }
    const isSubagent =
      rawSummary?.origin === 'subagent' || liveSession?.header?.origin === 'subagent'
    const parentSessionId =
      rawSummary?.parentSessionId ?? optStr(liveSession?.header?.parentSession)
    if (isSubagent && parentSessionId) {
      const rawMode = rawSummary?.subagentMode
      const mode: 'one-shot' | 'continuable' | 'unknown' =
        rawMode === 'one-shot' || rawMode === 'continuable' || rawMode === 'unknown'
          ? rawMode
          : 'unknown'
      return {
        kind: 'subagent',
        parentSessionId,
        childSessionId: sessionId,
        mode,
      }
    }
    return { kind: 'session', sessionId }
  }

  /**
   * Decide whether a DSH session is a DSH-native subagent (header `origin === 'subagent'`,
   * addressed via DSH `subagents.*`) vs a Metis-delegated child created via ordinary
   * `sessionController.create()` (addressed via ordinary `sessionController.*`).
   */
  async function shouldUseDshNativeSubagentRpc(sessionId: string): Promise<boolean> {
    const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
    const liveSession = readLiveAgentSession(liveAgent)
    if (liveSession?.header?.origin === 'subagent') return true
    const rawSummary = await getDshSessionSummaryPassive(sessionId)
    if (rawSummary) {
      return rawSummary.origin === 'subagent' && rawSummary.subagentSource !== 'metis-delegation'
    }
    const binding = options.sessionPolicyRegistry?.getSessionBinding(sessionId)
    if (
      binding?.origin === 'subagent' ||
      Boolean(binding?.parentSessionId) ||
      Boolean(binding?.delegatedRoleId)
    ) {
      return false
    }
    return true
  }

  async function archiveCreatedDshSessionBestEffort(sessionId: string): Promise<void> {
    const workspaceController = readCtxService<DshWorkspaceControllerLike>(
      ctx,
      'workspaceController',
    )
    if (typeof workspaceController?.archiveSession === 'function') {
      await workspaceController
        .archiveSession({ sessionId, stopActivity: true })
        .catch(() => {})
      return
    }
    const workspaceRegistry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
    if (typeof workspaceRegistry?.archiveSession === 'function') {
      await workspaceRegistry
        .archiveSession(sessionId, { stopActivity: true })
        .catch(() => {})
    }
  }

  async function lookupDshAttachmentMetadataPassive(
    sessionId: string,
    attachmentId: string,
  ): Promise<MetisMessageAttachment | undefined> {
    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
    const liveSession = readLiveAgentSession(liveAgent)
    let rawRecords: readonly unknown[] = []
    try {
      if (typeof controller?.events === 'function') {
        const summary = await getDshSessionSummaryPassive(sessionId)
        const address = resolveDshEventsAddress(sessionId, summary, liveSession)
        const page = await controller.events({ address }, new AbortController().signal)
        rawRecords = page?.records ?? []
      } else if (typeof liveSession?.snapshotEvents === 'function') {
        rawRecords = liveSession.snapshotEvents()
      }
    } catch {
      return undefined
    }
    const normalized = normalizeDshEventsToMetis(sessionId, rawRecords)
    for (let i = normalized.length - 1; i >= 0; i -= 1) {
      const ev = normalized[i]
      if (ev?.kind !== 'user_message' || !ev.attachments) continue
      const hit = ev.attachments.find((att) => att.attachmentId === attachmentId)
      if (hit) return hit
    }
    return undefined
  }

  async function setDshPermissionMode(
    sessionId: string,
    mode: HostPermissionMode,
    signal?: AbortSignal,
    internalOpts?: { readonly allowInitialSubagentMode?: boolean },
  ): Promise<void> {
    if (getArchivedSet().has(sessionId)) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再修改权限模式')
    }
    const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
    if (
      readLiveAgentSession(live)?.header?.origin === 'subagent' ||
      (!internalOpts?.allowInitialSubagentMode &&
        options.sessionPolicyRegistry?.getSessionBinding(sessionId)?.origin === 'subagent')
    ) {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改权限模式')
    }
    const agent = await resolveAgent(sessionId)
    const commands = readCtxService<DshCommandsLike>(ctx, 'commands')
    if (typeof commands?.execute !== 'function') {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 命令服务不可用')
    }

    const boundRole = options.sessionPolicyRegistry?.getSessionRole(sessionId)
    const effectiveMode = clampPermissionModeForRole(mode, boundRole) ?? mode
    const candidates = DSH_PRESET_CANDIDATES[effectiveMode]
    const effectiveSignal = signal ?? new AbortController().signal
    let lastError: string | undefined

    for (const preset of candidates) {
      const execution = await commands.execute(
        agent,
        `/permission ${preset}`,
        [],
        effectiveSignal,
      )
      if (execution === undefined) {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 未注册 /permission 命令')
      }
      if (execution.result.kind === 'success') {
        eventBus?.notify(sessionId)
        eventBus?.notifyCatalog(sessionId)
        return
      }
      lastError = execution.result.text
    }

    throw new HostRuntimeError(
      500,
      'INTERNAL_ERROR',
      lastError || `切换 DSH 权限模式 ${mode} 失败`,
    )
  }

  function pinAgentModelSelection(
    agent: DshAgentLike | undefined,
    selection: Readonly<DshModelSelectionLike> | undefined,
  ): void {
    if (!agent || typeof agent.model?.select !== 'function' || !selection) return
    const provider = optStr(selection.provider)
    const model = optStr(selection.model)
    if (!provider || !model) return
    const reasoningEffort = optStr(selection.reasoningEffort)
    try {
      agent.model.select({
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      })
    } catch {
      // Best-effort pinning: never fail session creation or sibling config updates.
    }
  }

  function pinSiblingLiveDshAgents(targetSessionId: string): void {
    const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
    if (typeof agents?.list !== 'function') return
    const archivedSet = getArchivedSet()
    const defaultSelection = readCtxService<DshAgentDefaultModelLike>(
      ctx,
      'agentDefaultModel',
    )?.currentSelection?.()
    let list: readonly DshAgentLike[]
    try {
      list = agents.list() ?? []
    } catch {
      return
    }
    for (const agent of list) {
      const liveSession = readLiveAgentSession(agent)
      const agentId = optStr(agent.id) ?? optStr(liveSession?.id)
      if (!agentId || agentId === targetSessionId) continue
      if (archivedSet.has(agentId)) continue
      if (liveSession?.header?.origin === 'subagent') continue
      const current = agent.model?.current?.()
      const selection =
        current?.provider && current?.model
          ? current
          : defaultSelection?.provider && defaultSelection?.model
            ? defaultSelection
            : undefined
      pinAgentModelSelection(agent, selection)
    }
  }

  async function setDshConfig(
    req: HostSessionConfigRequest,
    internalOpts?: {
      readonly skipSiblingPin?: boolean
      readonly allowInitialSubagentConfig?: boolean
    },
  ): Promise<HostSessionConfigResponse> {
    const summary = await getDshSessionSummaryPassive(req.sessionId)
    if (summary?.archived) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再修改配置')
    }
    if (
      summary?.origin === 'subagent' ||
      (!internalOpts?.allowInitialSubagentConfig &&
        options.sessionPolicyRegistry?.getSessionBinding(req.sessionId)?.origin === 'subagent')
    ) {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改模型配置')
    }

    const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
    if (typeof controller?.selectModel !== 'function') {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 模型配置服务不可用')
    }

    let explicitModel = optStr(req.model)
    let explicitEffort = optStr(req.reasoningEffort)
    const rawProvider = optStr(req.provider)
    const explicitProvider = rawProvider && rawProvider.toLowerCase() !== 'dsh' ? rawProvider : undefined

    const configId = optStr(req.configId)?.toLowerCase()
    const configValue = optStr(req.value)
    if (configId && (configValue !== undefined || typeof req.value === 'boolean')) {
      if (configId === 'model' && configValue) {
        explicitModel = explicitModel ?? configValue
      } else if (
        (configId === 'effort' ||
          configId === 'reasoning_effort' ||
          configId === 'thought_level' ||
          configId === 'thinking_level') &&
        configValue
      ) {
        explicitEffort = explicitEffort ?? configValue
      } else if (!explicitModel && !explicitEffort) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', `不支持的 DSH 配置项「${configId}」`)
      }
    }

    const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(req.sessionId)
    const liveSelection = liveAgent?.model?.current?.()
    const defaultSelection = readCtxService<DshAgentDefaultModelLike>(
      ctx,
      'agentDefaultModel',
    )?.currentSelection?.()

    const resolvedProvider =
      explicitProvider ?? liveSelection?.provider ?? summary?.provider ?? defaultSelection?.provider
    const resolvedModel =
      explicitModel ?? liveSelection?.model ?? summary?.model ?? defaultSelection?.model
    const resolvedEffort =
      explicitEffort ??
      (explicitModel === undefined
        ? (liveSelection?.reasoningEffort ?? summary?.effort)
        : undefined)

    if (!resolvedProvider || !resolvedModel) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', '切换模型需要有效的 provider 和 model')
    }

    // Upstream `sessionController.selectModel` also persists the selection to
    // `agentDefaultModel`. Pin any other unpinned live DSH user sessions first
    // so blank sessions keep their own model/effort instead of silently drifting.
    if (!internalOpts?.skipSiblingPin) {
      pinSiblingLiveDshAgents(req.sessionId)
    }

    try {
      const result = await controller.selectModel({
        sessionId: req.sessionId,
        provider: resolvedProvider,
        model: resolvedModel,
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
      })
      const selected = result?.selected
      const finalProvider = selected?.provider ?? resolvedProvider
      const finalModel = selected?.model ?? resolvedModel
      const finalEffort = selected?.reasoningEffort ?? resolvedEffort
      const rawUpdatedSummary = await getDshSessionSummaryPassive(req.sessionId)
      const updatedSummary = rawUpdatedSummary
        ? overlaySessionPolicySummary(
            rawUpdatedSummary,
            options.sessionPolicyRegistry,
            options.roleRegistry,
            undefined,
            dshSidecarOverlayOpts,
          )
        : undefined
      eventBus?.notify(req.sessionId)
      eventBus?.notifyCatalog(req.sessionId)
      return {
        ok: true,
        sessionId: req.sessionId,
        provider: finalProvider,
        model: finalModel,
        ...(finalEffort ? { reasoningEffort: finalEffort } : {}),
        ...(updatedSummary ? { session: updatedSummary } : {}),
      }
    } catch (err) {
      rethrowDshError(err, `切换 DSH 会话 ${req.sessionId} 模型配置失败`)
    }
  }

  return {
    id: 'dsh',
    protocol: 'dsh',
    capabilities: DSH_RUNTIME_CAPABILITIES,

    ownsSession(sessionId: string): boolean {
      return !sessionId.startsWith('acp-')
    },

    ownsProvider(provider?: string): boolean {
      return !provider || !provider.startsWith('acp:')
    },

    ownsEngine(engineId: string): boolean {
      return engineId.trim().toLowerCase() === 'dsh'
    },

    async listEngineDescriptors(): Promise<readonly HostRuntimeEngineDescriptor[]> {
      const available = Boolean(
        readCtxService<DshSessionControllerLike>(ctx, 'sessionController') ||
          readCtxService<DshAgentsLike>(ctx, 'agents'),
      )
      return [
        {
          engineId: 'dsh',
          displayName: 'Metis 内置运行时',
          protocol: 'dsh',
          available,
          capabilities: DSH_RUNTIME_CAPABILITIES,
        },
      ]
    },

    async getEngineAuthStatus(): Promise<HostEngineAuthStatusResponse> {
      return {
        status: {
          engineId: 'dsh',
          supported: false,
          state: 'not_required',
          accounts: [],
          authMethods: [],
          checkedAtMs: Date.now(),
        },
      }
    },

    async authenticateEngine(): Promise<HostEngineAuthenticateResponse> {
      return {
        ok: false,
        supported: false,
        mode: 'agent',
        message: 'Built-in runtime does not require engine authentication',
      }
    },

    async logoutEngine(): Promise<HostEngineLogoutResponse> {
      return {
        ok: false,
        supported: false,
        message: 'Built-in runtime does not support engine logout',
      }
    },

    async listSessions(): Promise<readonly HostSessionSummary[]> {
      const summaries = await listDshSessionsPassive()
      return summaries.map((summary) =>
        overlaySessionPolicySummary(
          summary,
          options.sessionPolicyRegistry,
          options.roleRegistry,
          undefined,
          dshSidecarOverlayOpts,
        ),
      )
    },

    async getSessionSummary(sessionId: string): Promise<HostSessionSummary | undefined> {
      const summary = await getDshSessionSummaryPassive(sessionId)
      return summary
        ? overlaySessionPolicySummary(
            summary,
            options.sessionPolicyRegistry,
            options.roleRegistry,
            undefined,
            dshSidecarOverlayOpts,
          )
        : undefined
    },

    async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.create !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话创建服务不可用')
      }

      const rawWorkspaceId = optStr(req.workspaceId)
      const rawCwd = optStr(req.cwd)
      const requestedSessionId = optStr(req.sessionId)
      const agentPreset = optStr(req.agentPreset)
      const reqParentSessionId = optStr(req.parentSessionId)
      const reqSubagentLabel = optStr(req.subagentLabel)
      const reqSubagentName = optStr(req.subagentName)
      const reqSystemPromptAppend = optStr(req.systemPromptAppend)
      const isSidecar =
        req.origin === 'sidecar' ||
        Boolean(rawCwd && isMetisWorkSidecarPath(rawCwd, effectiveMetisHome))
      const reqWorkId = isSidecar ? undefined : optStr(req.workId)
      if (isSidecar && reqParentSessionId !== undefined) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', 'sidecar 会话不能指定 parentSessionId')
      }
      const isDelegatedChild =
        !isSidecar && (req.origin === 'subagent' || reqParentSessionId !== undefined)

      const rawRoleId = optStr(req.roleId)
      let requestedRoleId: string | undefined
      let resolvedRole: MetisRoleSpec | undefined
      if (isSidecar) {
        if (options.roleRegistry) {
          resolvedRole = options.roleRegistry.getRole('explorer')
          requestedRoleId = resolvedRole?.id ?? 'explorer'
        } else {
          requestedRoleId = 'explorer'
        }
      } else if (rawRoleId) {
        if (!isValidRoleId(rawRoleId)) {
          throw new HostRuntimeError(400, 'BAD_REQUEST', `无效的角色标识：${rawRoleId}`)
        }
        const canonicalRoleId = resolveCanonicalRoleId(rawRoleId)
        if (options.roleRegistry) {
          resolvedRole = options.roleRegistry.getRole(canonicalRoleId)
          if (!resolvedRole) {
            throw new HostRuntimeError(400, 'BAD_REQUEST', `未找到角色：${rawRoleId}`)
          }
          requestedRoleId = resolvedRole.id
        } else {
          requestedRoleId = canonicalRoleId
        }
      } else if (options.roleRegistry) {
        resolvedRole = options.roleRegistry.getRole(DEFAULT_METIS_ROLE_ID)
        if (resolvedRole) {
          requestedRoleId = resolvedRole.id
        }
      }

      const isInternalControlCwd = Boolean(
        rawCwd && isMetisInternalControlPath(rawCwd, effectiveMetisHome),
      )
      const workspaceId = isSidecar || isInternalControlCwd ? undefined : rawWorkspaceId
      const cwd = workspaceId ? undefined : rawCwd

      let created: DshSessionCreateValueLike
      try {
        created = await controller.create({
          ...(workspaceId ? { workspaceId } : {}),
          ...(cwd ? { cwd } : {}),
          ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
          ...(agentPreset ? { agentPreset } : {}),
        })
      } catch (err) {
        rethrowDshError(err, '创建 DSH 会话失败')
      }

      const sessionId = created.sessionId
      try {
      const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
      const liveCwd = optStr(readLiveAgentSession(liveAgent)?.header?.cwd)
      let boundCwd = liveCwd ?? cwd

      // Best-effort cleanup if DSH auto-registered an internal control path (e.g. work/sidecar or
      // work/scratch) into its workspaceRegistry when creating this session.
      if (
        isSidecar ||
        isInternalControlCwd ||
        (boundCwd && isMetisInternalControlPath(boundCwd, effectiveMetisHome))
      ) {
        await pruneInternalWorkspacesFromDshRegistry(ctx, effectiveMetisHome)
      }

      if (
        (requestedRoleId ||
          isDelegatedChild ||
          isSidecar ||
          reqSystemPromptAppend ||
          reqWorkId) &&
        options.sessionPolicyRegistry
      ) {
        options.sessionPolicyRegistry.bindSessionRole(sessionId, {
          ...(requestedRoleId ? { roleId: requestedRoleId } : {}),
          ...(boundCwd ? { cwd: boundCwd } : {}),
          engine: 'dsh',
          ...(isSidecar
            ? {
                onAsk: 'deny' as const,
                origin: 'sidecar' as const,
                dshWorkPolicy: {
                  allowedMcpVerbs: [],
                  allowWorkspaceWrite: false,
                },
              }
            : {
                ...(req.onAsk ? { onAsk: req.onAsk } : {}),
                ...(isDelegatedChild ? { origin: 'subagent' as const } : {}),
              }),
          ...(reqParentSessionId ? { parentSessionId: reqParentSessionId } : {}),
          ...(req.subagentMode ? { subagentMode: req.subagentMode } : {}),
          ...(reqSubagentLabel ? { subagentLabel: reqSubagentLabel } : {}),
          ...(reqSubagentName ? { subagentName: reqSubagentName } : {}),
          ...(typeof req.delegationDepth === 'number' &&
          Number.isInteger(req.delegationDepth) &&
          req.delegationDepth >= 0
            ? { delegationDepth: req.delegationDepth }
            : {}),
          ...(requestedRoleId && isDelegatedChild ? { delegatedRoleId: requestedRoleId } : {}),
          ...(reqSystemPromptAppend ? { systemPromptAppend: reqSystemPromptAppend } : {}),
          ...(reqWorkId ? { workId: reqWorkId } : {}),
        })
        if (liveAgent) {
          reconcileLiveDshAgentDeniedTools(liveAgent, sessionId, options.sessionPolicyRegistry)
        }
      }
      const rawReqProvider = optStr(req.provider)
      const explicitProvider =
        rawReqProvider && rawReqProvider.toLowerCase() !== 'dsh' ? rawReqProvider : undefined
      const explicitModel = optStr(req.model)
      const explicitEffort = optStr(req.reasoningEffort)
      const rawPresetModel = !explicitModel
        ? optStr(resolvedRole?.runtime?.preferredModel ?? undefined)
        : undefined
      const presetTargetsAcp = Boolean(
        rawPresetModel && rawPresetModel.toLowerCase().startsWith('acp:'),
      )
      const presetModel = !presetTargetsAcp ? rawPresetModel : undefined
      const presetEffort =
        !explicitModel && !explicitEffort && !presetTargetsAcp
          ? optStr(resolvedRole?.runtime?.effort ?? undefined)
          : undefined
      const effectiveEffort = explicitEffort ?? presetEffort

      let appliedModelOrEffort = false
      if (explicitModel) {
        const effortFromRolePreset =
          req.origin === 'subagent' &&
          Boolean(explicitEffort) &&
          explicitEffort === optStr(resolvedRole?.runtime?.effort ?? undefined)
        try {
          await setDshConfig(
            {
              sessionId,
              ...(explicitProvider ? { provider: explicitProvider } : {}),
              model: explicitModel,
              ...(explicitEffort ? { reasoningEffort: explicitEffort } : {}),
            },
            { allowInitialSubagentConfig: isDelegatedChild },
          )
        } catch (err) {
          if (effortFromRolePreset) {
            console.warn(
              `[metis-host-runtime] role preset effort "${explicitEffort}" incompatible with model "${explicitModel}" for DSH subagent ${sessionId}; falling back to model default:`,
              err instanceof Error ? err.message : String(err),
            )
            await setDshConfig(
              {
                sessionId,
                ...(explicitProvider ? { provider: explicitProvider } : {}),
                model: explicitModel,
              },
              { allowInitialSubagentConfig: isDelegatedChild },
            )
          } else {
            throw err
          }
        }
        appliedModelOrEffort = true
      } else if (presetModel || effectiveEffort) {
        pinSiblingLiveDshAgents(sessionId)
        const tryApplyDshPreset = async (
          providerOverride: string | undefined,
          modelId: string | undefined,
          effortId: string | undefined,
        ): Promise<boolean> => {
          try {
            await setDshConfig(
              {
                sessionId,
                ...(providerOverride ? { provider: providerOverride } : {}),
                ...(modelId ? { model: modelId } : {}),
                ...(effortId ? { reasoningEffort: effortId } : {}),
              },
              { skipSiblingPin: true, allowInitialSubagentConfig: isDelegatedChild },
            )
            return true
          } catch {
            return false
          }
        }
        const slashIdx = presetModel ? presetModel.indexOf('/') : -1
        const splitProvider =
          !explicitProvider && slashIdx > 0 ? presetModel!.slice(0, slashIdx).trim() : undefined
        const splitModel =
          splitProvider && slashIdx > 0 ? presetModel!.slice(slashIdx + 1).trim() : undefined

        // When presetModel is `provider/model` and no explicit provider was given, try split first
        // so pass-through providers (e.g., OpenRouter) cannot falsely swallow another provider's prefix.
        let presetApplied = false
        if (splitProvider && splitModel) {
          presetApplied = await tryApplyDshPreset(splitProvider, splitModel, effectiveEffort)
        }
        if (!presetApplied) {
          presetApplied = await tryApplyDshPreset(explicitProvider, presetModel, effectiveEffort)
        }
        // If paired effort failed (e.g. incompatible role effort on target model), retry model-only.
        if (!presetApplied && presetModel && effectiveEffort && !explicitEffort) {
          if (splitProvider && splitModel) {
            presetApplied = await tryApplyDshPreset(splitProvider, splitModel, undefined)
          }
          if (!presetApplied) {
            presetApplied = await tryApplyDshPreset(explicitProvider, presetModel, undefined)
          }
        }
        // If explicitEffort was requested alongside an incompatible presetModel, still apply explicitEffort.
        if (!presetApplied && explicitEffort && presetModel) {
          await setDshConfig(
            {
              sessionId,
              ...(explicitProvider ? { provider: explicitProvider } : {}),
              reasoningEffort: explicitEffort,
            },
            { skipSiblingPin: true, allowInitialSubagentConfig: isDelegatedChild },
          )
          presetApplied = true
        }
        if (presetApplied) {
          appliedModelOrEffort = true
        } else if (explicitEffort) {
          await setDshConfig(
            {
              sessionId,
              ...(explicitProvider ? { provider: explicitProvider } : {}),
              reasoningEffort: explicitEffort,
            },
            { skipSiblingPin: true, allowInitialSubagentConfig: isDelegatedChild },
          )
          appliedModelOrEffort = true
        } else {
          console.warn(
            `[metis-host-runtime] ignoring incompatible role preset (${presetModel ?? ''}${presetEffort ? ` / ${presetEffort}` : ''}) for DSH session ${sessionId}`,
          )
        }
      }
      if (!appliedModelOrEffort) {
        // Pin the newly created blank session's initial model/effort so it does
        // not silently drift if another session later calls `selectModel`.
        // Prefer Metis host default model SSOT over upstream `agentDefaultModel`,
        // which upstream `sessionController.selectModel` mutates on single-session switches.
        const hostDefault = options.getHostDefaultModel?.() ?? null
        const hostDefaultSelection: DshModelSelectionLike | undefined =
          hostDefault &&
          !hostDefault.provider.toLowerCase().startsWith('acp:') &&
          (!explicitProvider ||
            explicitProvider.toLowerCase() === hostDefault.provider.toLowerCase())
            ? {
                provider: hostDefault.provider,
                model: hostDefault.model,
                ...(hostDefault.effort ? { reasoningEffort: hostDefault.effort } : {}),
              }
            : undefined
        const liveSelection = liveAgent?.model?.current?.()
        const defaultSelection = readCtxService<DshAgentDefaultModelLike>(
          ctx,
          'agentDefaultModel',
        )?.currentSelection?.()
        const initialSelection =
          hostDefaultSelection ??
          (liveSelection?.provider && liveSelection?.model
            ? liveSelection
            : defaultSelection?.provider && defaultSelection?.model
              ? defaultSelection
              : undefined)
        pinAgentModelSelection(liveAgent, initialSelection)
      }
      const effectivePermissionMode = isSidecar
        ? 'plan'
        : clampPermissionModeForRole(req.permissionMode, resolvedRole)
      if (effectivePermissionMode) {
        await setDshPermissionMode(sessionId, effectivePermissionMode, undefined, {
          allowInitialSubagentMode: isDelegatedChild,
        })
      }

      if (
        req.isDelegatedTurn === true &&
        isDelegatedChild &&
        req.subagentMode !== 'continuable'
      ) {
        pendingDelegatedInitialPrompts.add(sessionId)
      }

      const rawSession = await getDshSessionSummaryPassive(sessionId)
      const effectiveCwd = optStr(rawSession?.cwd) ?? boundCwd
      if (
        requestedRoleId &&
        options.sessionPolicyRegistry &&
        effectiveCwd &&
        effectiveCwd !== boundCwd
      ) {
        options.sessionPolicyRegistry.bindSessionRole(sessionId, {
          cwd: effectiveCwd,
        })
        boundCwd = effectiveCwd
      }
      const session = rawSession
        ? overlaySessionPolicySummary(
            rawSession,
            options.sessionPolicyRegistry,
            options.roleRegistry,
            undefined,
            dshSidecarOverlayOpts,
          )
        : undefined
      if (eventBus && !eventBus.notifySessionStateIfChanged(sessionId, session?.state ?? 'idle')) {
        eventBus.notifyCatalog(sessionId)
      }
      return {
        ok: true,
        sessionId,
        ...(session ? { session } : {}),
      }
      } catch (err) {
        // Roll back any persisted policy/subagent metadata and archive the blank DSH session
        // so failed post-create config/permission setup never leaks a ghost subagent entry.
        pendingDelegatedInitialPrompts.delete(sessionId)
        try {
          options.sessionPolicyRegistry?.unbindSession(sessionId)
        } catch {
          // Best-effort metadata cleanup; preserve original error and continue archiving.
        }
        syntheticArtifactUpdates.delete(sessionId)
        syntheticSystemNotices.delete(sessionId)
        syntheticSubagentUpdates.delete(sessionId)
        lastObservedSeqBySession.delete(sessionId)
        await archiveCreatedDshSessionBestEffort(sessionId)
        throw err
      }
    },

    async sendPrompt(
      req: HostSessionPromptRequest,
      signal?: AbortSignal,
      internalOpts?: HostPromptInternalOptions,
    ): Promise<HostSessionPromptResponse> {
      if (getArchivedSet().has(req.sessionId)) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再发送消息',
        )
      }
      const effectiveSignal = signal ?? new AbortController().signal
      const delivery: 'queue' | 'steer' = req.mode === 'steer' ? 'steer' : 'queue'
      const requestId = optStr(req.requestId) ?? nextId()
      const baseContent = buildDshPromptContent(req.text, req.attachments, req.contentParts)
      const executionContextWireText = internalOpts?.executionContextWireText?.trim()
      const executionContextWireTexts = (
        internalOpts?.executionContextWireTexts && internalOpts.executionContextWireTexts.length > 0
          ? internalOpts.executionContextWireTexts
          : executionContextWireText
            ? [executionContextWireText]
            : []
      )
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
      const wirePrefixText = internalOpts?.wirePrefixText?.trim()
      let content: DshPromptContentPartLike[]
      if (internalOpts?.promptOrigin === 'system_execution') {
        const execParts =
          executionContextWireTexts.length > 0
            ? executionContextWireTexts
            : [req.text.trim()].filter((part) => part.length > 0)
        content = execParts.map((part) => ({
          type: 'text',
          text: `<system-reminder>\n${sanitizeDshSystemReminderBody(part)}\n</system-reminder>`,
        }))
      } else {
        const prefixParts: DshPromptContentPartLike[] = []
        for (const execPart of executionContextWireTexts) {
          prefixParts.push({
            type: 'text',
            text: `<system-reminder>\n${sanitizeDshSystemReminderBody(execPart)}\n</system-reminder>`,
          })
        }
        if (wirePrefixText) {
          prefixParts.push({
            type: 'text',
            text: `<system-reminder>\n${sanitizeDshSystemReminderBody(wirePrefixText)}\n</system-reminder>`,
          })
        }
        const shouldWrapUserEnvelope =
          internalOpts?.wrapUserMessageEnvelope === true && executionContextWireTexts.length > 0
        let wrappedFirstText = false
        const preparedBase: DshPromptContentPartLike[] = shouldWrapUserEnvelope
          ? baseContent.map((part) => {
              if (!wrappedFirstText && part.type === 'text' && part.text.trim().length > 0) {
                wrappedFirstText = true
                return { type: 'text', text: wrapMetisUserMessageEnvelope(part.text) }
              }
              return part
            })
          : baseContent
        content = prefixParts.length > 0 ? [...prefixParts, ...preparedBase] : preparedBase
      }

      const policyBinding = options.sessionPolicyRegistry?.getSessionBinding(req.sessionId)
      const allowInitialOneShotPrompt =
        pendingDelegatedInitialPrompts.has(req.sessionId) && req.isSubagent !== true
      const isOneShotSubagent =
        (policyBinding?.origin === 'subagent' &&
          policyBinding.subagentMode !== 'continuable' &&
          !allowInitialOneShotPrompt) ||
        (req.isSubagent === true && req.subagentMode === 'one-shot')
      if (isOneShotSubagent) {
        throw new HostRuntimeError(
          400,
          'SUBAGENT_READ_ONLY',
          '一次性子代理会话不支持继续发送消息',
        )
      }
      if (allowInitialOneShotPrompt) {
        pendingDelegatedInitialPrompts.delete(req.sessionId)
      }

      if (req.isSubagent && (await shouldUseDshNativeSubagentRpc(req.sessionId))) {
        const subagents = readCtxService<DshSubagentsLike>(ctx, 'subagents')
        if (typeof subagents?.prompt !== 'function') {
          throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 子代理消息服务不可用')
        }
        try {
          const receipt = await subagents.prompt(
            {
              requestId,
              childSessionId: req.sessionId,
              delivery,
              content,
              ...(req.clientTimeZone ? { clientTimeZone: req.clientTimeZone } : {}),
            },
            effectiveSignal,
          )
          const turnId = optStr(receipt?.messageId)
          return {
            ok: true,
            accepted: true,
            sessionId: req.sessionId,
            ...(turnId ? { turnId } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `发送 DSH 子代理消息失败`)
        }
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.prompt !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话消息服务不可用')
      }
      try {
        const res = await controller.prompt(
          {
            requestId,
            sessionId: req.sessionId,
            mode: delivery,
            content,
            ...(req.clientTimeZone ? { clientTimeZone: req.clientTimeZone } : {}),
          },
          effectiveSignal,
        )
        return {
          ok: true,
          accepted: res?.accepted !== false,
          sessionId: req.sessionId,
        }
      } catch (err) {
        rethrowDshError(err, `发送 DSH 会话消息失败`)
      }
    },

    async updateSessionQueue(
      req: HostSessionQueueUpdateRequest,
    ): Promise<HostSessionQueueUpdateResponse> {
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.updateQueue !== 'function') {
        throw new HostRuntimeError(
          501,
          'UNSUPPORTED_OPERATION',
          '当前 DSH 运行时未通过统一队列接口暴露队列修改能力',
        )
      }
      try {
        await controller.updateQueue({
          sessionId: req.sessionId,
          itemId: req.itemId,
          action: req.action,
        })
        eventBus?.notify(req.sessionId)
        return {
          ok: true,
          sessionId: req.sessionId,
          ...(req.action.kind === 'remove' ? { removed: true } : {}),
        }
      } catch (err) {
        rethrowDshError(err, `更新 DSH 会话 ${req.sessionId} 队列失败`)
      }
    },

    async sendWakeupNotification(
      sessionId: string,
      input: DelegationWakeupNotificationInput,
    ): Promise<HostSessionPromptResponse> {
      if (getArchivedSet().has(sessionId)) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再发送消息',
        )
      }
      const summary = await getDshSessionSummaryPassive(sessionId)
      if (!summary) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${sessionId}`)
      }
      if (summary.archived) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再发送消息',
        )
      }
      if (
        summary.state === 'running' ||
        summary.state === 'approval' ||
        summary.state === 'question'
      ) {
        throw new HostRuntimeError(
          409,
          'SESSION_BUSY',
          '会话当前处于活跃状态，稍后重试后台子代理通知',
        )
      }

      const content: DshPromptContentPartLike[] = [
        {
          type: 'text',
          text: `<system-reminder>\n${sanitizeDshSystemReminderBody(input.text)}\n</system-reminder>`,
        },
      ]
      const requestId = nextId()
      const signal = new AbortController().signal

      const policyBinding = options.sessionPolicyRegistry?.getSessionBinding(sessionId)
      if (
        policyBinding?.origin === 'subagent' &&
        policyBinding.subagentMode !== 'continuable'
      ) {
        throw new HostRuntimeError(
          400,
          'SUBAGENT_READ_ONLY',
          '一次性子代理会话不支持继续发送消息',
        )
      }
      if (summary.origin === 'subagent') {
        if (summary.subagentMode !== 'continuable') {
          throw new HostRuntimeError(
            400,
            'SUBAGENT_READ_ONLY',
            '一次性子代理会话不支持继续发送消息',
          )
        }
        const subagents = readCtxService<DshSubagentsLike>(ctx, 'subagents')
        if (typeof subagents?.prompt !== 'function') {
          throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 子代理消息服务不可用')
        }
        try {
          const receipt = await subagents.prompt(
            {
              requestId,
              childSessionId: sessionId,
              delivery: 'queue',
              content,
            },
            signal,
          )
          eventBus?.notify(sessionId)
          eventBus?.notifySessionStateIfChanged(sessionId, 'running')
          const turnId = optStr(receipt?.messageId)
          return {
            ok: true,
            accepted: true,
            sessionId,
            ...(turnId ? { turnId } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `发送 DSH 子代理唤醒通知失败`)
        }
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.prompt !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话消息服务不可用')
      }
      try {
        const res = await controller.prompt(
          {
            requestId,
            sessionId,
            mode: 'queue',
            content,
          },
          signal,
        )
        const accepted = res?.accepted !== false
        if (accepted) {
          eventBus?.notify(sessionId)
          eventBus?.notifySessionStateIfChanged(sessionId, 'running')
        }
        return {
          ok: true,
          accepted,
          sessionId,
        }
      } catch (err) {
        rethrowDshError(err, `发送 DSH 会话唤醒通知失败`)
      }
    },

    emitSystemNotice(sessionId: string, input: DelegationSystemNoticeInput): void {
      const detail = input.detail.trim()
      if (!detail) return
      let state = syntheticSystemNotices.get(sessionId)
      if (!state) {
        state = { entries: [], nextVersion: 0, lastEmittedVersion: 0 }
        syntheticSystemNotices.set(sessionId, state)
      }
      state.nextVersion += 1
      state.entries.push({
        id: `notice-${nextId()}`,
        version: state.nextVersion,
        anchorSeq: lastObservedSeqBySession.get(sessionId) ?? 0,
        timestampMs: Date.now(),
        detail,
        ...(input.senderSessionId ? { senderSessionId: input.senderSessionId } : {}),
      })
      if (state.entries.length > 20) {
        state.entries.splice(0, state.entries.length - 20)
      }
      eventBus?.notify(sessionId)
    },

    emitSubagentUpdate(parentSessionId: string, input: DelegationSubagentUpdateInput): void {
      const childId = optStr(input.childSessionId)
      if (!childId) return
      let state = syntheticSubagentUpdates.get(parentSessionId)
      if (!state) {
        state = { byChild: new Map(), nextVersion: 0, lastFallbackEmittedVersion: 0 }
        syntheticSubagentUpdates.set(parentSessionId, state)
      }
      const prevEntry = state.byChild.get(childId)
      const prevState =
        typeof prevEntry?.input.state === 'string'
          ? prevEntry.input.state.trim().toLowerCase()
          : ''
      const nextState =
        typeof input.state === 'string' ? input.state.trim().toLowerCase() : ''
      const prevTitle = optStr(prevEntry?.input.title) ?? ''
      const nextTitle = optStr(input.title) ?? prevTitle
      const catalogChanged =
        prevEntry === undefined || prevState !== nextState || prevTitle !== nextTitle
      state.nextVersion += 1
      // Re-insert so Map iteration order tracks most-recent updates.
      state.byChild.delete(childId)
      state.byChild.set(childId, {
        version: state.nextVersion,
        anchorSeq: lastObservedSeqBySession.get(parentSessionId) ?? 0,
        timestampMs: Date.now(),
        input,
      })
      if (state.byChild.size > 64) {
        const oldestKey = state.byChild.keys().next().value
        if (oldestKey !== undefined) {
          state.byChild.delete(oldestKey)
        }
      }
      eventBus?.notify(parentSessionId)
      if (catalogChanged) {
        eventBus?.notifyCatalog(parentSessionId)
      }
    },

    getSubagentUpdateVersion(sessionId: string): number {
      return syntheticSubagentUpdates.get(sessionId)?.nextVersion ?? 0
    },

    async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
      if (req.isSubagent && (await shouldUseDshNativeSubagentRpc(req.sessionId))) {
        const subagents = readCtxService<DshSubagentsLike>(ctx, 'subagents')
        if (typeof subagents?.interruptByUser !== 'function') {
          throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 子代理取消服务不可用')
        }
        try {
          const res = await subagents.interruptByUser(req.sessionId)
          return {
            ok: true,
            sessionId: req.sessionId,
            cancelled: res?.accepted !== false,
          }
        } catch (err) {
          rethrowDshError(err, `取消 DSH 子代理 ${req.sessionId} 失败`)
        }
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.cancel !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话取消服务不可用')
      }
      try {
        const res = await controller.cancel({ sessionId: req.sessionId })
        return {
          ok: true,
          sessionId: req.sessionId,
          cancelled: res?.accepted !== false,
        }
      } catch (err) {
        rethrowDshError(err, `取消 DSH 会话 ${req.sessionId} 失败`)
      }
    },

    async setConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
      return setDshConfig(req)
    },

    async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
      const workspaceController = readCtxService<DshWorkspaceControllerLike>(
        ctx,
        'workspaceController',
      )
      if (typeof workspaceController?.archiveSession === 'function') {
        try {
          const archivedRes = await workspaceController.archiveSession({
            sessionId: req.sessionId,
            ...(req.stopActivity !== undefined ? { stopActivity: req.stopActivity } : {}),
          })
          syntheticArtifactUpdates.delete(req.sessionId)
          syntheticSystemNotices.delete(req.sessionId)
          syntheticSubagentUpdates.delete(req.sessionId)
          lastObservedSeqBySession.delete(req.sessionId)
          pendingDelegatedInitialPrompts.delete(req.sessionId)
          options.sessionPolicyRegistry?.clearGrants(req.sessionId)
          if (archivedRes && Array.isArray(archivedRes.archivedSessionIds)) {
            for (const archivedId of archivedRes.archivedSessionIds) {
              syntheticArtifactUpdates.delete(archivedId)
              syntheticSystemNotices.delete(archivedId)
              syntheticSubagentUpdates.delete(archivedId)
              lastObservedSeqBySession.delete(archivedId)
              pendingDelegatedInitialPrompts.delete(archivedId)
              options.sessionPolicyRegistry?.clearGrants(archivedId)
            }
          }
          const rawSummary = await getDshSessionSummaryPassive(req.sessionId)
          const summary = rawSummary
            ? overlaySessionPolicySummary(
                rawSummary,
                options.sessionPolicyRegistry,
                options.roleRegistry,
                undefined,
                dshSidecarOverlayOpts,
              )
            : undefined
          eventBus?.notify(req.sessionId)
          if (eventBus) {
            let notified = false
            if (archivedRes && Array.isArray(archivedRes.archivedSessionIds)) {
              for (const archivedId of archivedRes.archivedSessionIds) {
                if (eventBus.notifySessionStateIfChanged(archivedId, 'archived')) {
                  notified = true
                }
              }
            }
            if (!eventBus.notifySessionStateIfChanged(req.sessionId, 'archived') && !notified) {
              eventBus.notifyCatalog(req.sessionId)
            }
          }
          return {
            ok: true,
            sessionId: req.sessionId,
            ...(summary ? { session: summary } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `归档 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      const workspaceRegistry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
      if (typeof workspaceRegistry?.archiveSession === 'function') {
        try {
          await workspaceRegistry.archiveSession(
            req.sessionId,
            req.stopActivity !== undefined ? { stopActivity: req.stopActivity } : undefined,
          )
          syntheticArtifactUpdates.delete(req.sessionId)
          syntheticSystemNotices.delete(req.sessionId)
          syntheticSubagentUpdates.delete(req.sessionId)
          lastObservedSeqBySession.delete(req.sessionId)
          pendingDelegatedInitialPrompts.delete(req.sessionId)
          options.sessionPolicyRegistry?.clearGrants(req.sessionId)
          const rawSummary = await getDshSessionSummaryPassive(req.sessionId)
          const summary = rawSummary
            ? overlaySessionPolicySummary(
                rawSummary,
                options.sessionPolicyRegistry,
                options.roleRegistry,
                undefined,
                dshSidecarOverlayOpts,
              )
            : undefined
          eventBus?.notify(req.sessionId)
          if (eventBus && !eventBus.notifySessionStateIfChanged(req.sessionId, 'archived')) {
            eventBus.notifyCatalog(req.sessionId)
          }
          return {
            ok: true,
            sessionId: req.sessionId,
            ...(summary ? { session: summary } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `归档 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 工作区归档服务不可用')
    },

    async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
      const workspaceController = readCtxService<DshWorkspaceControllerLike>(
        ctx,
        'workspaceController',
      )
      if (typeof workspaceController?.unarchiveSession === 'function') {
        try {
          await workspaceController.unarchiveSession({ sessionId: req.sessionId })
          const rawSummary = await getDshSessionSummaryPassive(req.sessionId)
          const summary = rawSummary
            ? overlaySessionPolicySummary(
                rawSummary,
                options.sessionPolicyRegistry,
                options.roleRegistry,
                undefined,
                dshSidecarOverlayOpts,
              )
            : undefined
          eventBus?.notify(req.sessionId)
          if (
            eventBus &&
            !eventBus.notifySessionStateIfChanged(req.sessionId, summary?.state ?? 'idle')
          ) {
            eventBus.notifyCatalog(req.sessionId)
          }
          return {
            ok: true,
            sessionId: req.sessionId,
            ...(summary ? { session: summary } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `恢复 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      const workspaceRegistry = readCtxService<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
      if (typeof workspaceRegistry?.unarchiveSession === 'function') {
        try {
          await workspaceRegistry.unarchiveSession(req.sessionId)
          const rawSummary = await getDshSessionSummaryPassive(req.sessionId)
          const summary = rawSummary
            ? overlaySessionPolicySummary(
                rawSummary,
                options.sessionPolicyRegistry,
                options.roleRegistry,
                undefined,
                dshSidecarOverlayOpts,
              )
            : undefined
          eventBus?.notify(req.sessionId)
          if (
            eventBus &&
            !eventBus.notifySessionStateIfChanged(req.sessionId, summary?.state ?? 'idle')
          ) {
            eventBus.notifyCatalog(req.sessionId)
          }
          return {
            ok: true,
            sessionId: req.sessionId,
            ...(summary ? { session: summary } : {}),
          }
        } catch (err) {
          rethrowDshError(err, `恢复 DSH 会话 ${req.sessionId} 失败`)
        }
      }

      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 工作区恢复服务不可用')
    },

    async deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse> {
      const targetId = req.sessionId
      const existing = await getDshSessionSummaryPassive(targetId)
      const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(targetId)
      const isRunning =
        existing?.state === 'running' ||
        existing?.state === 'approval' ||
        existing?.state === 'question' ||
        liveAgent?.status === 'running'
      if (isRunning && !req.force) {
        throw new HostRuntimeError(
          409,
          'SESSION_BUSY',
          `会话 ${targetId} 正在运行，请先停止或传入 force=true 确认删除`,
        )
      }

      const affectedIds = new Set<string>([targetId])
      if (existing?.subagentChildren) {
        for (const child of existing.subagentChildren) {
          if (child.id) affectedIds.add(child.id)
        }
      }
      if (options.sessionPolicyRegistry) {
        const queue: string[] = [targetId]
        while (queue.length > 0) {
          const cur = queue.shift()!
          for (const child of options.sessionPolicyRegistry.listChildSessions(cur)) {
            if (!affectedIds.has(child.sessionId)) {
              affectedIds.add(child.sessionId)
              queue.push(child.sessionId)
            }
          }
        }
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      const subagents = readCtxService<DshSubagentsLike>(ctx, 'subagents')
      const agents = readCtxService<DshAgentsLike>(ctx, 'agents')
      for (const sid of affectedIds) {
        const agent = agents?.get?.(sid)
        const active =
          sid === targetId
            ? isRunning
            : agent?.status === 'running'
        if (active) {
          if (typeof controller?.cancel === 'function') {
            await Promise.resolve(controller.cancel({ sessionId: sid })).catch(() => {})
          }
          if (sid !== targetId && typeof subagents?.interruptByUser === 'function') {
            await Promise.resolve(subagents.interruptByUser(sid)).catch(() => {})
          }
        }
      }

      const deletedAtMs = Date.now()
      for (const sid of affectedIds) {
        syntheticArtifactUpdates.delete(sid)
        syntheticSystemNotices.delete(sid)
        syntheticSubagentUpdates.delete(sid)
        lastObservedSeqBySession.delete(sid)
        pendingDelegatedInitialPrompts.delete(sid)
        deletedDshSessionIds.add(sid)
        options.sessionPolicyRegistry?.markSessionDeleted(sid, deletedAtMs)
        eventBus?.notify(sid)
        eventBus?.forgetSessionCatalogState(sid)
      }

      const affectedList = [...affectedIds]
      return {
        ok: true,
        sessionId: targetId,
        ...(affectedList.length > 0 ? { affectedSessionIds: affectedList } : {}),
      }
    },

    async forkSession(req: HostSessionForkRequest): Promise<HostSessionForkResponse> {
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.fork !== 'function') {
        return {
          ok: false,
          supported: false,
          message: '当前内置引擎服务不支持会话分叉',
        }
      }
      const atSeq =
        typeof req.atSeq === 'number' && Number.isFinite(req.atSeq) && req.atSeq >= 0
          ? Math.floor(req.atSeq)
          : undefined
      let forked: DshSessionForkValueLike
      try {
        forked = await controller.fork({
          sessionId: req.sessionId,
          ...(atSeq !== undefined ? { atSeq } : {}),
          ...(typeof req.allowMigration === 'boolean'
            ? { allowMigration: req.allowMigration }
            : {}),
        })
      } catch (err) {
        rethrowDshError(err, `分叉 DSH 会话 ${req.sessionId} 失败`)
      }
      const rawSummary = await getDshSessionSummaryPassive(forked.sessionId)
      const parentBinding = options.sessionPolicyRegistry?.getSessionBinding(req.sessionId)
      if (parentBinding && options.sessionPolicyRegistry) {
        const effectiveForkCwd = optStr(rawSummary?.cwd) ?? parentBinding.cwd
        options.sessionPolicyRegistry.bindSessionRole(forked.sessionId, {
          ...(parentBinding.roleId ? { roleId: parentBinding.roleId } : {}),
          ...(parentBinding.onAsk ? { onAsk: parentBinding.onAsk } : {}),
          ...(effectiveForkCwd ? { cwd: effectiveForkCwd } : {}),
          ...(parentBinding.workId ? { workId: parentBinding.workId } : {}),
          ...(parentBinding.dshWorkPolicy
            ? { dshWorkPolicy: parentBinding.dshWorkPolicy }
            : {}),
        })
        const liveForkedAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(
          forked.sessionId,
        )
        if (liveForkedAgent) {
          reconcileLiveDshAgentDeniedTools(
            liveForkedAgent,
            forked.sessionId,
            options.sessionPolicyRegistry,
          )
        }
      }
      const summary = rawSummary
        ? overlaySessionPolicySummary(
            rawSummary,
            options.sessionPolicyRegistry,
            options.roleRegistry,
            undefined,
            dshSidecarOverlayOpts,
          )
        : undefined
      const enrichedSummary: HostSessionSummary | undefined = summary
        ? {
            ...summary,
            forkedFromSessionId: req.sessionId,
            ...(atSeq !== undefined ? { forkedAtSeq: atSeq } : {}),
          }
        : undefined
      eventBus?.notify(forked.sessionId)
      if (
        eventBus &&
        !eventBus.notifySessionStateIfChanged(forked.sessionId, enrichedSummary?.state ?? 'idle')
      ) {
        eventBus.notifyCatalog(forked.sessionId)
      }
      return {
        ok: true,
        supported: true,
        sessionId: forked.sessionId,
        forkedFromSessionId: req.sessionId,
        ...(atSeq !== undefined ? { forkedAtSeq: atSeq } : {}),
        ...(enrichedSummary ? { session: enrichedSummary } : {}),
      }
    },

    async rewindSession(req: HostSessionRewindRequest): Promise<HostSessionRewindResponse> {
      return {
        ok: false,
        supported: false,
        sessionId: req.sessionId,
        message: '内置引擎暂不支持原地回退，请使用“编辑并分叉”',
      }
    },

    async respondPermission(
      req: HostRespondPermissionRequest,
    ): Promise<HostRespondPermissionResponse> {
      // DSH live approvals are delivered and answered over the DSH WebSocket
      // waterfall (`dsh-api-remotes` / `approval/request`). We intentionally do
      // NOT install a competing `prepend: true` interceptor on `approval/request`
      // here because doing so would break Desktop's live approval waterfall until
      // a unified push stream replaces it. Desktop Main routes live DSH waterfall
      // approvals to the waterfall and routes all other approvals here.
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        `DSH 会话 ${req.sessionId} 的实时审批请求由当前 WS 审批通道处理（requestId: ${req.requestId}）`,
      )
    },

    async getSessionAttachment(
      req: HostSessionAttachmentRequest,
      signal?: AbortSignal,
    ): Promise<HostSessionAttachmentResponse> {
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.attachment !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 附件读取服务不可用')
      }

      let mediaType = optStr(req.mediaType)?.toLowerCase()
      let bytes = finiteNum(req.bytes)
      let width = finiteNum(req.width)
      let height = finiteNum(req.height)
      let name = optStr(req.name)
      let originalDimensions: { readonly width: number; readonly height: number } | undefined =
        req.originalWidth !== undefined && req.originalHeight !== undefined
          ? { width: req.originalWidth, height: req.originalHeight }
          : undefined

      // When a caller omits DSH integrity hints (mediaType/bytes/width/height),
      // passively resolve them from the session's events without waking cold agents.
      if (
        mediaType === undefined ||
        bytes === undefined ||
        width === undefined ||
        height === undefined
      ) {
        const matched = await lookupDshAttachmentMetadataPassive(req.sessionId, req.attachmentId)
        if (matched) {
          mediaType = mediaType ?? matched.mediaType?.toLowerCase()
          bytes = bytes ?? matched.bytes
          width = width ?? matched.width
          height = height ?? matched.height
          name = name ?? matched.name
          originalDimensions = originalDimensions ?? matched.originalDimensions
        }
      }

      if (
        !mediaType ||
        bytes === undefined ||
        width === undefined ||
        height === undefined
      ) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'DSH 附件读取需要完整的 mediaType、bytes、width 与 height 元数据',
        )
      }
      if (!ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mediaType)) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          `不支持的图片附件格式：${mediaType}`,
        )
      }

      try {
        const result = await controller.attachment(
          {
            sessionId: req.sessionId,
            attachment: {
              attachmentId: req.attachmentId,
              mediaType,
              bytes,
              width,
              height,
              ...(name ? { name } : {}),
              ...(originalDimensions ? { originalDimensions } : {}),
            },
          },
          signal,
        )
        if (!result || typeof result.data !== 'string') {
          throw new HostRuntimeError(404, 'ATTACHMENT_NOT_FOUND', '未找到附件数据')
        }
        const resAtt = isRecord(result.attachment) ? result.attachment : undefined
        const resolvedName = optStr(resAtt?.name) ?? name
        const resolvedAttachment: MetisMessageAttachment = {
          type: 'image',
          attachmentId: optStr(resAtt?.attachmentId) ?? req.attachmentId,
          mediaType: optStr(resAtt?.mediaType) ?? mediaType,
          bytes: finiteNum(resAtt?.bytes) ?? bytes,
          width: finiteNum(resAtt?.width) ?? width,
          height: finiteNum(resAtt?.height) ?? height,
          ...(resolvedName ? { name: resolvedName } : {}),
          ...(originalDimensions ? { originalDimensions } : {}),
        }
        return {
          ok: true,
          attachment: resolvedAttachment,
          data: result.data,
        }
      } catch (err) {
        rethrowDshError(err, `读取 DSH 会话 ${req.sessionId} 附件 ${req.attachmentId} 失败`)
      }
    },

    async getSessionEvents(
      query: HostSessionEventsQuery,
      _signal?: AbortSignal,
      internalOpts?: {
        readonly skipSyntheticSubagentConsume?: boolean
        readonly skipSyntheticConsume?: boolean
      },
    ): Promise<HostSessionEventsResponse> {
      if (isDshSessionDeleted(query.sessionId)) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `会话 ${query.sessionId} 已被删除`)
      }
      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(query.sessionId)
      const liveSession = readLiveAgentSession(liveAgent)
      const rawSummary = await getDshSessionSummaryPassive(query.sessionId)
      const summary = rawSummary
        ? overlaySessionPolicySummary(
            rawSummary,
            options.sessionPolicyRegistry,
            options.roleRegistry,
            undefined,
            dshSidecarOverlayOpts,
          )
        : undefined
      const address = resolveDshEventsAddress(query.sessionId, rawSummary, liveSession)

      let rawRecords: readonly unknown[]
      let pageCursor: number | undefined
      let pageHasOlder = false

      if (typeof controller?.events === 'function') {
        try {
          const page = await controller.events(
            { address },
            new AbortController().signal,
          )
          rawRecords = page?.records ?? []
          pageCursor = typeof page?.cursor === 'number' && Number.isFinite(page.cursor)
            ? Math.max(0, Math.floor(page.cursor))
            : undefined
          pageHasOlder = Boolean(page?.hasMore)
        } catch (err) {
          rethrowDshError(err, `读取 DSH 会话 ${query.sessionId} 事件失败`)
        }
      } else if (typeof liveSession?.snapshotEvents === 'function') {
        rawRecords = liveSession.snapshotEvents()
        pageCursor =
          typeof liveSession.seq === 'number' && Number.isFinite(liveSession.seq)
            ? Math.max(0, Math.floor(liveSession.seq) - 1)
            : undefined
      } else if (readCtxService<DshAgentsLike>(ctx, 'agents')) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 DSH 会话 ${query.sessionId}`)
      } else {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'DSH 会话事件服务不可用')
      }

      let firstRecordSeq: number | undefined
      for (const rec of rawRecords) {
        const recSeq = extractDshRecordSeq(rec)
        if (recSeq !== undefined) {
          firstRecordSeq = recSeq
          break
        }
      }

      const knownMcpServers =
        rawRecords.length > 0
          ? await resolveDshKnownMcpServers(summary?.mcpServerNames)
          : mergeKnownMcpServers(summary?.mcpServerNames, BUILTIN_KNOWN_MCP_SERVERS)
      const normalized = normalizeDshEventsToMetis(query.sessionId, rawRecords, {
        knownMcpServers,
      })
      const sinceSeq =
        typeof query.sinceSeq === 'number' && Number.isFinite(query.sinceSeq) && query.sinceSeq > 0
          ? Math.floor(query.sinceSeq)
          : 0
      const limit =
        typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
          ? Math.floor(query.limit)
          : undefined

      const filtered = sinceSeq > 0 ? normalized.filter((ev) => ev.seq > sinceSeq) : normalized
      let cut = filtered.length
      if (limit !== undefined && filtered.length > limit) {
        cut = limit
        const boundarySeq = filtered[cut - 1]!.seq
        while (cut < filtered.length && filtered[cut]!.seq === boundarySeq) {
          cut += 1
        }
      }
      const sliced = cut < filtered.length ? filtered.slice(0, cut) : filtered
      const hasMoreByLimit = cut < filtered.length
      const maxNormalizedSeq = normalized.reduce((acc, ev) => Math.max(acc, ev.seq), 0)
      const actualMaxSeq = Math.max(pageCursor ?? 0, maxNormalizedSeq)
      lastObservedSeqBySession.set(query.sessionId, actualMaxSeq)
      const lastSeq = hasMoreByLimit
        ? sliced[sliced.length - 1]!.seq
        : actualMaxSeq
      const hasMore = hasMoreByLimit
      const truncated =
        sinceSeq === 0
          ? pageHasOlder
          : pageHasOlder && firstRecordSeq !== undefined && firstRecordSeq > sinceSeq

      const skipSyntheticConsume = internalOpts?.skipSyntheticConsume === true
      const skipSyntheticSubagentConsume =
        skipSyntheticConsume || internalOpts?.skipSyntheticSubagentConsume === true

      const syntheticArt = syntheticArtifactUpdates.get(query.sessionId)
      const shouldEmitSyntheticArtifact =
        !skipSyntheticConsume &&
        syntheticArt !== undefined &&
        !hasMoreByLimit &&
        (sinceSeq === 0 ||
          syntheticArt.artifactVersion > syntheticArt.lastEmittedArtifactVersion)
      if (shouldEmitSyntheticArtifact) {
        syntheticArt.lastEmittedArtifactVersion = syntheticArt.artifactVersion
      }
      const syntheticNoticeState = syntheticSystemNotices.get(query.sessionId)
      const noticesToEmit =
        !skipSyntheticConsume && syntheticNoticeState !== undefined && !hasMoreByLimit
          ? sinceSeq === 0
            ? syntheticNoticeState.entries
            : syntheticNoticeState.entries.filter(
                (entry) => entry.version > syntheticNoticeState.lastEmittedVersion,
              )
          : []
      // Only advance incremental watermark on incremental polls (sinceSeq > 0) so full-snapshot
      // readers and internal Reactor/delegation readers never swallow notices for live UI pollers.
      if (
        !skipSyntheticConsume &&
        syntheticNoticeState &&
        noticesToEmit.length > 0 &&
        sinceSeq > 0
      ) {
        syntheticNoticeState.lastEmittedVersion = syntheticNoticeState.nextVersion
      }
      const syntheticSubagentState = syntheticSubagentUpdates.get(query.sessionId)
      const clientSubagentVer = parseSubagentMetaVersion(query.metaVersion)
      const subagentUpdatesToEmit =
        syntheticSubagentState !== undefined && !hasMoreByLimit
          ? sinceSeq === 0
            ? [...syntheticSubagentState.byChild.values()]
            : clientSubagentVer !== undefined
              ? // Stateless per-client watermark via metaVersion: multi-consumer safe with zero stealing.
                [...syntheticSubagentState.byChild.values()].filter(
                  (entry) => entry.version > clientSubagentVer,
                )
              : skipSyntheticSubagentConsume
                ? []
                : [...syntheticSubagentState.byChild.values()].filter(
                    (entry) => entry.version > syntheticSubagentState.lastFallbackEmittedVersion,
                  )
          : []
      if (
        syntheticSubagentState &&
        subagentUpdatesToEmit.length > 0 &&
        sinceSeq > 0 &&
        clientSubagentVer === undefined &&
        !skipSyntheticSubagentConsume
      ) {
        syntheticSubagentState.lastFallbackEmittedVersion = syntheticSubagentState.nextVersion
      }
      const syntheticTailEvents: MetisSessionEvent[] = []
      if (shouldEmitSyntheticArtifact) {
        syntheticTailEvents.push({
          seq: actualMaxSeq + 1,
          timestampMs: syntheticArt.timestampMs,
          sessionId: query.sessionId,
          protocol: 'dsh',
          kind: 'artifact_update',
          artifacts: syntheticArt.artifacts,
          ...(syntheticArt.changedIds.length > 0
            ? { changedIds: syntheticArt.changedIds }
            : {}),
        })
      }
      for (const notice of noticesToEmit) {
        // Keep synthetic system_notice seq <= lastSeq (same-seq multi-event convention)
        // so pollers advancing sinceSeq from event.seq can never skip future real DSH events.
        const boundedSeq = Math.min(Math.max(notice.anchorSeq, 0), actualMaxSeq)
        syntheticTailEvents.push({
          seq: boundedSeq,
          timestampMs: notice.timestampMs,
          sessionId: query.sessionId,
          protocol: 'dsh',
          kind: 'system_notice',
          id: notice.id,
          label: 'system',
          detail: notice.detail,
          subagentRole: 'system',
          ...(notice.senderSessionId ? { senderSessionId: notice.senderSessionId } : {}),
        })
      }
      for (const subUpdate of subagentUpdatesToEmit) {
        const boundedSeq = Math.min(Math.max(subUpdate.anchorSeq, 0), actualMaxSeq)
        const inp = subUpdate.input
        syntheticTailEvents.push({
          seq: boundedSeq,
          timestampMs: subUpdate.timestampMs,
          sessionId: query.sessionId,
          protocol: 'dsh',
          kind: 'subagent',
          childSessionId: inp.childSessionId,
          ...(optStr(inp.title) ? { title: optStr(inp.title) } : {}),
          ...(optStr(inp.description) ? { description: optStr(inp.description) } : {}),
          ...(optStr(inp.cwd) ? { cwd: optStr(inp.cwd) } : {}),
          state: inp.state,
          ...(inp.subagentMode ? { subagentMode: inp.subagentMode } : {}),
          ...(optStr(inp.stopReason) ? { stopReason: optStr(inp.stopReason) } : {}),
          ...(optStr(inp.errorMessage) ? { errorMessage: optStr(inp.errorMessage) } : {}),
          canCancel: inp.canCancel ?? true,
          source: 'metis-delegation',
          ...(optStr(inp.model) ? { model: optStr(inp.model) } : {}),
          ...(optStr(inp.effort) ? { effort: optStr(inp.effort) } : {}),
          ...(inp.usage ? { usage: inp.usage } : {}),
          payload: {
            childSessionId: inp.childSessionId,
            childMetisSessionId: inp.childSessionId,
            ...(optStr(inp.roleId) ? { role: optStr(inp.roleId) } : {}),
            ...(optStr(inp.engine) ? { engine: optStr(inp.engine) } : {}),
            ...(inp.subagentMode ? { subagentMode: inp.subagentMode } : {}),
            ...(optStr(inp.model) ? { model: optStr(inp.model) } : {}),
            ...(optStr(inp.effort) ? { effort: optStr(inp.effort) } : {}),
            ...(inp.usage ? { usage: inp.usage } : {}),
            ...(inp.subagentTiming ? { subagentTiming: inp.subagentTiming } : {}),
            ...(inp.elapsedMs !== undefined ? { elapsedMs: inp.elapsedMs } : {}),
            state: inp.state,
          },
        })
      }
      const eventsOut =
        syntheticTailEvents.length > 0 ? [...sliced, ...syntheticTailEvents] : sliced
      const mergedDshArtifacts =
        syntheticArt !== undefined ? syntheticArt.artifacts : summary?.artifacts
      const mergedSummary =
        summary && mergedDshArtifacts !== undefined
          ? {
              ...summary,
              artifactCount: mergedDshArtifacts.length,
              artifacts: mergedDshArtifacts,
            }
          : summary

      const baseResponse: HostSessionEventsResponse = {
        sessionId: query.sessionId,
        protocol: 'dsh',
        events: eventsOut,
        lastSeq,
        hasMore,
        ...(truncated ? { truncated: true } : {}),
        ...(mergedSummary?.state ? { state: mergedSummary.state } : {}),
        ...(mergedSummary?.permissionMode ? { permissionMode: mergedSummary.permissionMode } : {}),
        ...(mergedSummary?.model ? { model: mergedSummary.model } : {}),
        ...(mergedSummary?.effort ? { effort: mergedSummary.effort } : {}),
        ...(mergedSummary?.title ? { title: mergedSummary.title } : {}),
        ...(mergedSummary?.pendingPermissions
          ? { pendingPermissions: mergedSummary.pendingPermissions }
          : {}),
        ...(mergedSummary?.pendingQuestions
          ? { pendingQuestions: mergedSummary.pendingQuestions }
          : {}),
        ...(mergedSummary?.usage ? { usage: mergedSummary.usage } : {}),
        ...(mergedSummary?.lastTelemetry ? { lastTelemetry: mergedSummary.lastTelemetry } : {}),
        ...(mergedSummary?.subagentChildren
          ? { subagentChildren: mergedSummary.subagentChildren }
          : {}),
        ...(mergedSummary?.subagentTiming ? { subagentTiming: mergedSummary.subagentTiming } : {}),
        ...(mergedSummary?.subagentLabel ? { subagentLabel: mergedSummary.subagentLabel } : {}),
        ...(mergedSummary?.subagentName ? { subagentName: mergedSummary.subagentName } : {}),
        ...(mergedDshArtifacts !== undefined
          ? { artifactCount: mergedDshArtifacts.length, artifacts: mergedDshArtifacts }
          : {}),
        ...(mergedSummary?.queuedCount !== undefined
          ? { queuedCount: mergedSummary.queuedCount }
          : {}),
        ...(mergedSummary?.queuedMessages !== undefined
          ? { queuedMessages: mergedSummary.queuedMessages }
          : {}),
        ...(mergedSummary ? { session: mergedSummary } : {}),
      }
      return {
        ...baseResponse,
        metaVersion: appendSubagentMetaVersion(
          computeHostResponseMetaVersion(baseResponse),
          syntheticSubagentState?.nextVersion ?? 0,
        ),
      }
    },

    emitArtifactUpdate(sessionId: string, artifacts: readonly MetisSessionArtifact[]): void {
      const prevEntry = syntheticArtifactUpdates.get(sessionId)
      const prev = prevEntry?.artifacts ?? []
      const prevMap = new Map(prev.map((a) => [a.id, a.revision]))
      const changedIds: string[] = []
      for (const art of artifacts) {
        if (prevMap.get(art.id) !== art.revision) {
          changedIds.push(art.id)
        }
      }
      syntheticArtifactUpdates.set(sessionId, {
        timestampMs: Date.now(),
        artifacts: [...artifacts],
        changedIds,
        artifactVersion: (prevEntry?.artifactVersion ?? 0) + 1,
        lastEmittedArtifactVersion: prevEntry?.lastEmittedArtifactVersion ?? 0,
      })
      eventBus?.notify(sessionId)
    },

    getEventBus(): SessionEventBus | undefined {
      return eventBus
    },

    async getPermissionMode(sessionId: string): Promise<HostPermissionMode | undefined> {
      const permissionPresets = readCtxService<DshPermissionPresetsLike>(ctx, 'permissionPresets')
      const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(sessionId)
      if (live?.session !== undefined && typeof permissionPresets?.current === 'function') {
        const mode = mapDshPresetToHostPermissionMode(permissionPresets.current(live.session))
        if (mode) return mode
      }

      const controller = readCtxService<DshSessionControllerLike>(ctx, 'sessionController')
      if (typeof controller?.list === 'function') {
        const summary = await getDshSessionSummaryPassive(sessionId)
        return summary?.permissionMode
      }

      if (typeof permissionPresets?.current !== 'function') return undefined
      try {
        const agent = await resolveAgent(sessionId)
        if (agent.session === undefined) return undefined
        return mapDshPresetToHostPermissionMode(permissionPresets.current(agent.session))
      } catch {
        return undefined
      }
    },

    async setPermissionMode(
      sessionId: string,
      mode: HostPermissionMode,
      signal?: AbortSignal,
    ): Promise<void> {
      return setDshPermissionMode(sessionId, mode, signal)
    },

    async replyQuestion(
      req: HostSessionQuestionReplyRequest,
    ): Promise<HostSessionQuestionReplyResponse> {
      const userQuestions = readCtxService<DshUserQuestionsLike>(ctx, 'userQuestions')
      if (typeof userQuestions?.answer !== 'function') {
        throw new HostRuntimeError(
          501,
          'UNSUPPORTED_OPERATION',
          '内置运行时问答请使用 DSH 原生通道',
        )
      }
      const rawPayload: unknown = req.answers ?? req.content
      let structured: unknown = rawPayload
      if (isRecord(rawPayload)) {
        if (Array.isArray(rawPayload.answers)) {
          structured = { answers: rawPayload.answers }
        } else if (Array.isArray(rawPayload.selected) || typeof rawPayload.custom === 'string') {
          structured = {
            answers: [
              {
                id: optStr(rawPayload.id) ?? req.requestId,
                selected: Array.isArray(rawPayload.selected)
                  ? rawPayload.selected.filter((s): s is string => typeof s === 'string')
                  : [],
                ...(typeof rawPayload.custom === 'string' && rawPayload.custom.length > 0
                  ? { custom: rawPayload.custom }
                  : {}),
              },
            ],
          }
        } else if (typeof rawPayload.answer === 'string') {
          const trimmed = rawPayload.answer.trim()
          let parsedStructured: unknown
          if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
              const parsed: unknown = JSON.parse(trimmed)
              if (isRecord(parsed) && Array.isArray(parsed.answers)) {
                parsedStructured = { answers: parsed.answers }
              }
            } catch {
              // Fall through to plain answer text.
            }
          }
          if (parsedStructured !== undefined) {
            structured = parsedStructured
          } else {
            const summary = await getDshSessionSummaryPassive(req.sessionId)
            const matchedQ = summary?.pendingQuestions?.find(
              (q) => q.requestId === req.requestId,
            )
            const firstItem = matchedQ?.questions?.[0]
            const targetId = firstItem?.id ?? req.requestId
            const optionLabels = (firstItem?.options ?? matchedQ?.options ?? []).map((o) => o.label)
            structured = {
              answers: [
                optionLabels.includes(rawPayload.answer)
                  ? { id: targetId, selected: [rawPayload.answer] }
                  : { id: targetId, selected: [], custom: rawPayload.answer },
              ],
            }
          }
        }
      }
      await userQuestions.answer(req.sessionId, req.requestId, structured)
      eventBus?.notify(req.sessionId)
      eventBus?.notifySessionStateIfChanged(req.sessionId, 'running')
      return {
        ok: true,
        sessionId: req.sessionId,
        requestId: req.requestId,
        ...(req.action ? { action: req.action } : {}),
      }
    },

    async listNativeCommands(
      query: SlashCommandListQuery,
    ): Promise<readonly SlashCommandDescriptor[]> {
      const commands = readCtxService<DshCommandsLike>(ctx, 'commands')
      if (!commands || typeof commands.list !== 'function') return []

      // Passively look up already-live agents so browsing cold sessions never
      // wakes persisted agents via `sessionController.resolveAgent`.
      let raw: readonly DshCommandDescriptorLike[]
      if (query.sessionId) {
        const live = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(query.sessionId)
        if (live !== undefined) {
          try {
            raw = commands.list(live)
          } catch {
            raw = listGlobalDescriptors(commands)
          }
        } else {
          raw = listGlobalDescriptors(commands)
        }
      } else {
        raw = listGlobalDescriptors(commands)
      }
      return normalizeDshDescriptors(raw)
    },

    async executeNativeCommand(
      req: SlashCommandExecuteRequest,
      signal?: AbortSignal,
    ): Promise<SlashCommandExecuteResult> {
      const parsed = parseSlashCommandLine(req.line)
      if (!parsed) return { outcome: 'unmatched' }

      if (getArchivedSet().has(req.sessionId)) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再执行命令',
        )
      }
      const liveAgent = readCtxService<DshAgentsLike>(ctx, 'agents')?.get?.(req.sessionId)
      if (
        readLiveAgentSession(liveAgent)?.header?.origin === 'subagent' ||
        options.sessionPolicyRegistry?.getSessionBinding(req.sessionId)?.origin === 'subagent'
      ) {
        throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话暂不支持斜杠命令')
      }
      if (!liveAgent) {
        const passiveSummary = await getDshSessionSummaryPassive(req.sessionId)
        if (passiveSummary?.archived) {
          throw new HostRuntimeError(
            409,
            'SESSION_ARCHIVED',
            '该会话已归档，请先恢复后再执行命令',
          )
        }
        if (passiveSummary?.origin === 'subagent') {
          throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话暂不支持斜杠命令')
        }
      }

      const agent = await resolveAgent(req.sessionId)
      const commands = readCtxService<DshCommandsLike>(ctx, 'commands')
      if (typeof commands?.execute !== 'function') {
        return { outcome: 'unmatched' }
      }

      const canonicalName = DSH_ALIAS_TO_CANONICAL.get(parsed.name) ?? parsed.name
      const suffix = parsed.line.slice(1 + parsed.rawName.length)
      const normalizedLine = `/${canonicalName}${suffix}`

      const execution = await commands.execute(
        agent,
        normalizedLine,
        [],
        signal ?? new AbortController().signal,
      )
      if (execution === undefined) {
        return { outcome: 'unmatched' }
      }
      if (execution.result.kind === 'error') {
        return {
          outcome: 'error',
          commandName: canonicalName,
          message: execution.result.text,
        }
      }
      return {
        outcome: 'executed',
        commandName: canonicalName,
        ...(execution.result.text !== undefined ? { message: execution.result.text } : {}),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// ACP Engine Runtime
// ---------------------------------------------------------------------------

function toHostPendingQuestions(session: AcpSessionViewLike): HostPendingQuestion[] {
  const out: HostPendingQuestion[] = []
  const seen = new Set<string>()
  if (Array.isArray(session.pendingQuestions)) {
    for (const q of session.pendingQuestions) {
      if (!q?.requestId || seen.has(q.requestId)) continue
      seen.add(q.requestId)
      out.push(q)
    }
  }
  if (Array.isArray(session.pendingElicitations)) {
    for (const e of session.pendingElicitations) {
      if (!e?.requestId || seen.has(e.requestId)) continue
      seen.add(e.requestId)
      let safeUrl: string | undefined
      if (e.mode === 'url') {
        const check = sanitizeExternalElicitationUrl(e.url ?? '')
        if (!check.safe || !check.url) continue
        safeUrl = check.url
      }
      out.push({
        requestId: e.requestId,
        sessionId: e.sessionId || session.sessionId,
        mode: e.mode,
        ...(e.title ? { title: e.title } : {}),
        ...(e.message !== undefined ? { message: e.message, prompt: e.message } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(e.schema ? { schema: e.schema } : {}),
        ...(e.awaitingExternal !== undefined ? { awaitingExternal: e.awaitingExternal } : {}),
        ...(typeof e.createdAtMs === 'number' ? { createdAtMs: e.createdAtMs } : {}),
        source: 'acp',
      })
    }
  }
  return out
}

function finiteTelemetryNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function toMetisTurnTelemetry(
  raw: AcpTurnTelemetryLike | undefined,
): MetisTurnTelemetry | undefined {
  if (!raw) return undefined
  const tokPerSec =
    finiteTelemetryNumber(raw.tokPerSec) ?? finiteTelemetryNumber(raw.estimatedTokPerSec)
  const ttftMs = finiteTelemetryNumber(raw.ttftMs)
  const llmMs = finiteTelemetryNumber(raw.llmMs)
  const toolMs =
    finiteTelemetryNumber(raw.toolMs) ?? finiteTelemetryNumber(raw.toolDurationMs)
  const totalMs = finiteTelemetryNumber(raw.totalMs) ?? finiteTelemetryNumber(raw.durationMs)
  const outputTokens =
    finiteTelemetryNumber(raw.outputTokens) ?? finiteTelemetryNumber(raw.usage?.outputTokens)
  const thinkingMs = finiteTelemetryNumber(raw.thinkingMs)
  if (
    tokPerSec === undefined &&
    ttftMs === undefined &&
    llmMs === undefined &&
    toolMs === undefined &&
    totalMs === undefined &&
    outputTokens === undefined &&
    thinkingMs === undefined
  ) {
    return undefined
  }
  return {
    ...(tokPerSec !== undefined ? { tokPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(llmMs !== undefined ? { llmMs } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...(totalMs !== undefined ? { totalMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thinkingMs !== undefined ? { thinkingMs } : {}),
  }
}

function resolveCachedAcpSessionQuota(
  acpService: AcpEngineServiceLike,
  raw: AcpSessionEventsResultLike,
): ProviderQuotaSnapshot | undefined {
  const driverId = raw.engine?.id ?? raw.session.driverId
  if (typeof acpService.listCachedQuotas === 'function') {
    const expectedSourceKey = `acp:${driverId}`
    const cached = acpService.listCachedQuotas()
    const matched = cached.find(
      (snap) => snap.engineId === driverId || snap.sourceKey === expectedSourceKey,
    )
    if (matched) return matched
  }
  if (raw.engine?.quota) {
    return toProviderQuotaSnapshot({
      driverId,
      displayName: raw.engine.displayName ?? raw.session.driverName,
      snapshot: raw.engine.quota,
      ...(raw.engine.tier ? { tier: raw.engine.tier } : {}),
      ...(typeof raw.engine.quotaRefreshing === 'boolean'
        ? { refreshing: raw.engine.quotaRefreshing }
        : {}),
      ...(raw.engine.quotaCooldownUntilMs !== undefined
        ? { cooldownUntilMs: raw.engine.quotaCooldownUntilMs }
        : {}),
    })
  }
  return undefined
}

function toHostPendingPermissions(
  raw: readonly AcpPendingPermissionLike[] | undefined,
): HostPendingPermissionSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.map((perm): HostPendingPermissionSummary => {
    const rawOptions: AcpPendingPermissionLike['options'] = Array.isArray(perm.options)
      ? perm.options
      : []
    const options: MetisPermissionRequestOption[] = rawOptions
      .map((opt): MetisPermissionRequestOption | undefined => {
        const optionId = optStr(opt.optionId)
        const label = optStr(opt.label) ?? optStr(opt.name) ?? optionId
        if (!optionId || !label) return undefined
        const kind = optStr(opt.kind)
        return {
          optionId,
          label,
          ...(kind ? { kind } : {}),
        }
      })
      .filter((item): item is MetisPermissionRequestOption => item !== undefined)
    const toolName = optStr(perm.toolName) ?? optStr(perm.title) ?? 'tool'
    const callId = optStr(perm.toolCallId)
    const title = optStr(perm.title)
    const reason = optStr(perm.reason)
    const command = typeof perm.command === 'string' ? perm.command : undefined
    return {
      requestId: perm.requestId,
      toolName,
      ...(callId ? { callId } : {}),
      ...(title ? { title } : {}),
      ...(reason ? { reason } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(perm.rawInput !== undefined ? { rawInput: perm.rawInput } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(typeof perm.createdAtMs === 'number' && Number.isFinite(perm.createdAtMs)
        ? { createdAtMs: perm.createdAtMs }
        : {}),
      ...(perm.strict === true ? { strict: true } : {}),
      ...(perm.capability ? { capability: perm.capability } : {}),
      ...(typeof perm.diffPreview === 'string' && perm.diffPreview.length > 0
        ? { diffPreview: perm.diffPreview }
        : {}),
    }
  })
}

function toHostUsageSummary(raw: AcpUsageLike | undefined): HostSessionUsageSummary | undefined {
  if (!raw) return undefined
  const contextUsedTokens = finiteNum(raw.contextUsedTokens)
  const contextWindowTokens = finiteNum(raw.contextWindowTokens)
  const inputTokens = finiteNum(raw.inputTokens)
  const outputTokens = finiteNum(raw.outputTokens)
  const cacheReadTokens = finiteNum(raw.cacheReadTokens) ?? finiteNum(raw.cachedReadTokens)
  const cacheWriteTokens = finiteNum(raw.cacheWriteTokens) ?? finiteNum(raw.cachedWriteTokens)
  let cacheHitPct = finiteNum(raw.cacheHitPct)
  if (
    cacheHitPct === undefined &&
    (cacheReadTokens !== undefined || cacheWriteTokens !== undefined)
  ) {
    const totalIn = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    cacheHitPct = totalIn > 0 ? Math.round(((cacheReadTokens ?? 0) / totalIn) * 100) : 0
  }
  const thoughtTokens = finiteNum(raw.thoughtTokens)
  const totalTokens = finiteNum(raw.totalTokens)
  const rawCurrency = optStr(raw.costCurrency)
  const costCurrency = rawCurrency ? rawCurrency.toUpperCase() : undefined
  const rawCostUsd = finiteNum(raw.costUsd)
  const costUsd =
    rawCostUsd !== undefined &&
    rawCostUsd >= 0 &&
    (costCurrency === undefined || costCurrency === 'USD')
      ? rawCostUsd
      : undefined
  if (
    contextUsedTokens === undefined &&
    contextWindowTokens === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    cacheHitPct === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined &&
    costCurrency === undefined
  ) {
    return undefined
  }
  return {
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
  }
}

function toHostTelemetrySummary(
  raw: AcpTurnTelemetryLike | undefined,
): HostSessionTelemetrySummary | undefined {
  if (!raw) return undefined
  const turnId = optStr(raw.turnId)
  const startedAtMs = finiteNum(raw.startedAtMs)
  const completedAtMs = finiteNum(raw.completedAtMs)
  const tokPerSec = finiteNum(raw.tokPerSec) ?? finiteNum(raw.estimatedTokPerSec)
  const ttftMs = finiteNum(raw.ttftMs)
  const llmMs = finiteNum(raw.llmMs)
  const toolMs = finiteNum(raw.toolMs) ?? finiteNum(raw.toolDurationMs)
  const durationMs = finiteNum(raw.durationMs) ?? finiteNum(raw.totalMs)
  const toolCallCount = finiteNum(raw.toolCallCount)
  const outputChars = finiteNum(raw.outputChars)
  const stopReason = optStr(raw.stopReason)
  const usage = toHostUsageSummary(raw.usage)
  if (
    turnId === undefined &&
    startedAtMs === undefined &&
    completedAtMs === undefined &&
    tokPerSec === undefined &&
    ttftMs === undefined &&
    llmMs === undefined &&
    toolMs === undefined &&
    durationMs === undefined &&
    toolCallCount === undefined &&
    outputChars === undefined &&
    stopReason === undefined &&
    usage === undefined
  ) {
    return undefined
  }
  return {
    ...(turnId ? { turnId } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(tokPerSec !== undefined ? { tokPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(llmMs !== undefined ? { llmMs } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(outputChars !== undefined ? { outputChars } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(usage ? { usage } : {}),
  }
}

function toHostEventsEngineSummary(
  rawEngine: AcpSessionEventsResultLike['engine'],
  session: AcpSessionViewLike,
): HostSessionEventsEngineSummary | undefined {
  if (!rawEngine) return undefined
  const driverId = optStr(rawEngine.id) ?? session.driverId
  const displayName = optStr(rawEngine.displayName) ?? optStr(session.driverName)
  const quota = rawEngine.quota
    ? toProviderQuotaSnapshot({
        driverId,
        ...(displayName ? { displayName } : {}),
        snapshot: rawEngine.quota,
        ...(rawEngine.tier ? { tier: rawEngine.tier } : {}),
        ...(typeof rawEngine.quotaRefreshing === 'boolean'
          ? { refreshing: rawEngine.quotaRefreshing }
          : {}),
        ...(rawEngine.quotaCooldownUntilMs !== undefined
          ? { cooldownUntilMs: rawEngine.quotaCooldownUntilMs }
          : {}),
      })
    : undefined
  const effectiveCapabilities = rawEngine.capabilities ?? session.capabilities
  return {
    engineId: driverId.startsWith('acp:') ? driverId : `acp:${driverId}`,
    ...(displayName ? { displayName } : {}),
    protocol: 'acp',
    ...(rawEngine.tier ? { tier: rawEngine.tier } : {}),
    ...(quota ? { quota } : {}),
    ...(rawEngine.quotaCooldownUntilMs !== undefined
      ? { quotaCooldownUntilMs: rawEngine.quotaCooldownUntilMs }
      : {}),
    ...(effectiveCapabilities
      ? { capabilities: toAcpHostRuntimeCapabilities(effectiveCapabilities) }
      : {}),
    ...(rawEngine.authStatus ? { authStatus: rawEngine.authStatus } : {}),
  }
}

function parseAcpMcpServerSpecs(raw: readonly unknown[] | undefined): AcpMcpServerSpecLike[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: AcpMcpServerSpecLike[] = []
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid mcpServers entry: must be an object')
    }
    const name = optStr(item.name)
    if (!name) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid mcpServers entry: missing name')
    }
    const estimatedSchemaBytes = finiteNum(item.estimatedSchemaBytes)
    if (item.transport === 'http') {
      const url = optStr(item.url)
      if (!url) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', `Invalid http mcpServer "${name}": missing url`)
      }
      const headers = Array.isArray(item.headers)
        ? item.headers
            .filter(
              (h): h is { readonly name: string; readonly value: string } =>
                isRecord(h) && typeof h.name === 'string' && typeof h.value === 'string',
            )
            .map((h) => ({ name: h.name, value: h.value }))
        : undefined
      out.push({
        transport: 'http',
        name,
        url,
        ...(headers && headers.length > 0 ? { headers } : {}),
        ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
      })
    } else {
      const command = optStr(item.command)
      if (!command) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', `Invalid stdio mcpServer "${name}": missing command`)
      }
      const args = Array.isArray(item.args)
        ? item.args.filter((a): a is string => typeof a === 'string')
        : undefined
      const env = Array.isArray(item.env)
        ? item.env
            .filter(
              (e): e is { readonly name: string; readonly value: string } =>
                isRecord(e) && typeof e.name === 'string' && typeof e.value === 'string',
            )
            .map((e) => ({ name: e.name, value: e.value }))
        : undefined
      out.push({
        ...(item.transport === 'stdio' ? { transport: 'stdio' as const } : {}),
        name,
        command,
        ...(args && args.length > 0 ? { args } : {}),
        ...(env && env.length > 0 ? { env } : {}),
        ...(estimatedSchemaBytes !== undefined ? { estimatedSchemaBytes } : {}),
      })
    }
  }
  return out.length > 0 ? out : undefined
}

function resolveAcpPermissionDispatch(
  decision: HostPermissionDecision,
  explicitOptionId: string | undefined,
  explicitRememberSession: boolean | undefined,
  options: readonly { readonly optionId: string; readonly kind?: string }[],
): {
  readonly optionId?: string
  readonly cancel?: boolean
  readonly rememberSession?: boolean
} {
  if (decision === 'cancel') {
    return { cancel: true }
  }
  if (decision === 'reject') {
    if (explicitOptionId) {
      return { optionId: explicitOptionId }
    }
    const matched =
      options.find((o) => /reject_once|deny_once/i.test(o.kind ?? o.optionId)) ??
      options.find((o) => /reject|deny/i.test(o.kind ?? o.optionId))
    if (matched) {
      return { optionId: matched.optionId }
    }
    return { cancel: true }
  }

  // For both `allow_once` and `allow_session`, prefer a one-shot engine option
  // when available because Metis Server records session-scoped permission grants
  // itself, keeping future permission mode switches authoritative.
  const rememberSession =
    decision === 'allow_session'
      ? (explicitRememberSession ?? true)
      : explicitRememberSession === true
  const resolvedOptionId =
    explicitOptionId ??
    options.find((o) => /allow_once|once/i.test(o.kind ?? o.optionId))?.optionId ??
    options.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ??
    options[0]?.optionId ??
    'allow_once'

  return {
    optionId: resolvedOptionId,
    ...(rememberSession ? { rememberSession: true } : {}),
  }
}

export function toAcpHostSessionSummary(
  session: AcpSessionViewLike,
  opts?: {
    readonly knownBuiltinCommands?: ReadonlySet<string>
    readonly metisSkillNames?: ReadonlySet<string>
  },
): HostSessionSummary {
  const archived = Boolean(session.archived)
  const pendingPermissions = toHostPendingPermissions(session.pendingPermissions)
  const state =
    !archived && pendingPermissions && pendingPermissions.length > 0
      ? 'approval'
      : mapAcpTrackedStateToHostState(session.state, archived)
  const origin: HostSessionOrigin =
    session.origin === 'subagent' || session.origin === 'sidecar' ? session.origin : 'user'
  const subagentMode = parseSubagentMode(session.subagentMode)
  const engineId = `acp:${session.driverId}`
  const engineDisplayName = optStr(session.driverName)
  const tier =
    typeof session.tier === 'string'
      ? optStr(session.tier)
      : session.tier
        ? (optStr(session.tier.name) ?? optStr(session.tier.id))
        : undefined
  const configOptions = toHostSessionConfigOptions(session.configOptions)
  const pendingQuestions = toHostPendingQuestions(session)
  const availableCommands = Array.isArray(session.availableCommands)
    ? normalizeAcpCommands(session.availableCommands, {
        driverId: session.driverId,
        ...(opts?.knownBuiltinCommands ? { knownBuiltinCommands: opts.knownBuiltinCommands } : {}),
        ...(opts?.metisSkillNames ? { metisSkillNames: opts.metisSkillNames } : {}),
      })
    : undefined
  const usage = toHostUsageSummary(session.usage)
  const lastTelemetry = toHostTelemetrySummary(session.lastTelemetry)

  return {
    sessionId: session.sessionId,
    engineId,
    ...(engineDisplayName ? { engineDisplayName } : {}),
    protocol: 'acp',
    cwd: session.cwd ?? '',
    ...(session.title ? { title: session.title } : {}),
    state,
    archived,
    ...(typeof session.archivedAtMs === 'number' && Number.isFinite(session.archivedAtMs)
      ? { archivedAtMs: session.archivedAtMs }
      : {}),
    ...(typeof session.cwdExists === 'boolean' ? { cwdExists: session.cwdExists } : {}),
    ...(typeof session.isWorktree === 'boolean' ? { isWorktree: session.isWorktree } : {}),
    ...(session.mainRepoRoot ? { mainRepoRoot: session.mainRepoRoot } : {}),
    ...(session.branch ? { branch: session.branch } : {}),
    ...(typeof session.createdAtMs === 'number' ? { createdAtMs: session.createdAtMs } : {}),
    ...(typeof session.lastActivityMs === 'number'
      ? { lastActivityMs: session.lastActivityMs }
      : {}),
    provider: engineId,
    ...(session.model ? { model: session.model } : {}),
    ...(session.thoughtLevel ? { effort: session.thoughtLevel } : {}),
    permissionMode: session.permissionMode,
    ...(session.roleId ? { roleId: session.roleId } : {}),
    ...(session.roleName ? { roleName: session.roleName } : {}),
    ...(session.sessionGrants && session.sessionGrants.length > 0
      ? { sessionGrants: session.sessionGrants }
      : {}),
    ...(typeof session.lastSeq === 'number' && Number.isFinite(session.lastSeq)
      ? { lastSeq: session.lastSeq }
      : {}),
    ...(typeof session.queuedCount === 'number' && Number.isFinite(session.queuedCount)
      ? { queuedCount: session.queuedCount }
      : session.queuedMessages !== undefined
        ? { queuedCount: session.queuedMessages.length }
        : {}),
    ...(session.queuedMessages !== undefined
      ? { queuedMessages: [...session.queuedMessages] }
      : {}),
    ...(session.queuePaused === true
      ? {
          queuePaused: true,
          ...(session.queuePausedReason ? { queuePausedReason: session.queuePausedReason } : {}),
        }
      : session.queuePaused === false
        ? { queuePaused: false }
        : {}),
    ...(tier ? { tier } : {}),
    ...(configOptions.length > 0 ? { configOptions } : {}),
    ...(availableCommands ? { availableCommands } : {}),
    ...(pendingPermissions ? { pendingPermissions } : {}),
    ...(usage ? { usage } : {}),
    ...(lastTelemetry ? { lastTelemetry } : {}),
    origin,
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(parseHostSessionSubagentSource(session.subagentSource)
      ? { subagentSource: parseHostSessionSubagentSource(session.subagentSource) }
      : {}),
    ...(session.subagentLabel ? { subagentLabel: session.subagentLabel } : {}),
    ...(session.subagentName ? { subagentName: session.subagentName } : {}),
    ...(typeof session.subagentCanCancel === 'boolean'
      ? { subagentCanCancel: session.subagentCanCancel }
      : {}),
    ...(session.subagentTiming ? { subagentTiming: session.subagentTiming } : {}),
    ...(session.subagentChildren ? { subagentChildren: session.subagentChildren } : {}),
    ...(session.plan !== undefined ? { plan: session.plan } : {}),
    ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
    ...(session.forkedFromSessionId ? { forkedFromSessionId: session.forkedFromSessionId } : {}),
    ...(typeof session.forkedAtSeq === 'number' && Number.isFinite(session.forkedAtSeq)
      ? { forkedAtSeq: session.forkedAtSeq }
      : {}),
    ...(session.forkedAtCursorId ? { forkedAtCursorId: session.forkedAtCursorId } : {}),
    ...(session.latestCursorId ? { latestCursorId: session.latestCursorId } : {}),
    ...(session.additionalDirectories && session.additionalDirectories.length > 0
      ? { additionalDirectories: [...session.additionalDirectories] }
      : {}),
    ...(session.mcpServerNames && session.mcpServerNames.length > 0
      ? { mcpServerNames: [...session.mcpServerNames] }
      : {}),
    ...(typeof session.artifactCount === 'number' && Number.isFinite(session.artifactCount)
      ? { artifactCount: session.artifactCount }
      : session.artifacts
        ? { artifactCount: session.artifacts.length }
        : {}),
    ...(session.artifacts ? { artifacts: session.artifacts } : {}),
    capabilities: toAcpHostRuntimeCapabilities(session.capabilities),
  }
}

export function createAcpEngineRuntime(
  acpService: AcpEngineServiceLike,
  options?: CreateAcpEngineRuntimeOptions,
): HostEngineRuntime {
  const pendingDelegatedInitialPrompts = new Set<string>()
  async function ensureLoaded(): Promise<void> {
    if (typeof acpService.ensurePersistedSessionsLoaded === 'function') {
      await acpService.ensurePersistedSessionsLoaded()
    }
  }

  async function resolveAcpKnownMcpServers(
    sessionServerNames?: readonly string[],
  ): Promise<readonly string[]> {
    const catalogNames: string[] = []
    if (typeof acpService.getMcpCatalog === 'function') {
      try {
        const catalog = await acpService.getMcpCatalog()
        for (const server of catalog.servers) {
          if (server.name) catalogNames.push(server.name)
        }
        for (const engineState of Object.values(catalog.engines)) {
          for (const name of engineState.defaultServerNames) {
            if (name) catalogNames.push(name)
          }
        }
      } catch {
        // Ignore catalog probe errors when normalizing session events.
      }
    }
    if (options?.mcpCatalogProvider) {
      try {
        const servers = await options.mcpCatalogProvider.listSanitizedServers()
        for (const server of servers) {
          if (server.name) catalogNames.push(server.name)
        }
      } catch {
        // Ignore catalog probe errors when normalizing session events.
      }
    }
    return mergeKnownMcpServers(sessionServerNames, catalogNames, BUILTIN_KNOWN_MCP_SERVERS)
  }

  const getKnownBuiltin = (driverId: string): ReadonlySet<string> | undefined => {
    const driverLookup = (
      acpService as {
        getDriver?(
          id: string,
        ): { readonly vendorPlugin?: { readonly knownBuiltinCommands?: ReadonlySet<string> } } | undefined
      }
    ).getDriver
    return driverLookup?.call(acpService, driverId)?.vendorPlugin?.knownBuiltinCommands
  }

  const getAllMetisSkillNames = (cwd?: string): ReadonlySet<string> | undefined => {
    if (!options?.skillRegistry) return undefined
    const listed = options.skillRegistry.listSkills({
      ...(cwd ? { cwd } : {}),
      includeDisabled: true,
    })
    const names = new Set<string>()
    for (const s of listed.skills) names.add(s.name.toLowerCase())
    for (const sh of listed.shadowed) names.add(sh.name.toLowerCase())
    return names
  }

  const toSessionSummary = (session: AcpSessionViewLike): HostSessionSummary =>
    toAcpHostSessionSummary(session, {
      knownBuiltinCommands: getKnownBuiltin(session.driverId),
      metisSkillNames: getAllMetisSkillNames(session.cwd),
    })

  async function applyAcpConfig(
    req: HostSessionConfigRequest,
    opts?: {
      readonly allowInitialSubagentConfig?: boolean
      readonly tolerateIncompatibleEffort?: boolean
    },
  ): Promise<HostSessionConfigResponse> {
    await ensureLoaded()
    if (typeof acpService.setConfigOption !== 'function') {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 配置服务不可用')
    }
    const session = acpService.getSessionSummary(req.sessionId)
    if (!session) {
      throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
    }
    if (session.archived) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再修改配置')
    }
    if (session.origin === 'subagent' && opts?.allowInitialSubagentConfig !== true) {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改配置')
    }

    const configOptions = session.configOptions ?? []
    const configId = optStr(req.configId)
    const configValue: string | boolean | undefined =
      typeof req.value === 'boolean' ? req.value : optStr(req.value)
    const rawModel = optStr(req.model)
    const acpDriverPrefix = `acp:${session.driverId}/`
    const normalizedModel = rawModel
      ? rawModel.toLowerCase().startsWith(acpDriverPrefix.toLowerCase())
        ? rawModel.slice(acpDriverPrefix.length).trim() || undefined
        : rawModel
      : undefined
    const model =
      normalizedModel && normalizedModel.toLowerCase() !== 'default' ? normalizedModel : undefined
    const reasoningEffort = optStr(req.reasoningEffort)

    if (!model && !reasoningEffort && !(configId && configValue !== undefined)) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        '至少需要提供 model、reasoningEffort 或 configId 与 value',
      )
    }

    const extractReturnedOptions = (
      raw: unknown,
    ): readonly AcpConfigOptionLike[] | undefined => {
      if (!Array.isArray(raw) || raw.length === 0) return undefined
      return raw as readonly AcpConfigOptionLike[]
    }

    let latestConfigOptions: readonly AcpConfigOptionLike[] = configOptions
    let lastReturnedOptions: unknown
    if (configId && configValue !== undefined) {
      const targetId = resolveHostConfigOptionId(latestConfigOptions, configId)
      lastReturnedOptions = await acpService.setConfigOption({
        sessionId: req.sessionId,
        configId: targetId,
        value: configValue,
      })
      latestConfigOptions =
        extractReturnedOptions(lastReturnedOptions) ??
        acpService.getSessionSummary(req.sessionId)?.configOptions ??
        latestConfigOptions
    }

    if (model) {
      const targetId = resolveHostConfigOptionId(latestConfigOptions, 'model')
      lastReturnedOptions = await acpService.setConfigOption({
        sessionId: req.sessionId,
        configId: targetId,
        value: model,
      })
      latestConfigOptions =
        extractReturnedOptions(lastReturnedOptions) ??
        acpService.getSessionSummary(req.sessionId)?.configOptions ??
        latestConfigOptions
    }

    let effortApplied = false
    if (reasoningEffort) {
      const targetId = resolveHostConfigOptionId(latestConfigOptions, 'effort')
      const effortOption = latestConfigOptions.find((opt) => opt.id === targetId)
      const choices = Array.isArray(effortOption?.options) ? effortOption.options : []
      let effortValueToSend: string | undefined = reasoningEffort
      if (effortOption && effortOption.type !== 'boolean' && choices.length > 0) {
        const matchedChoice = choices.find(
          (choice) =>
            typeof choice.value === 'string' &&
            choice.value.trim().toLowerCase() === reasoningEffort.toLowerCase(),
        )
        if (matchedChoice && typeof matchedChoice.value === 'string') {
          effortValueToSend = matchedChoice.value
        } else if (opts?.tolerateIncompatibleEffort === true || Boolean(model)) {
          console.warn(
            `[metis-host-runtime] skipping incompatible effort "${reasoningEffort}" for ACP session ${req.sessionId} (model=${model ?? session.model ?? 'unknown'}); keeping model default`,
          )
          effortValueToSend = undefined
        }
      }
      if (effortValueToSend !== undefined) {
        lastReturnedOptions = await acpService.setConfigOption({
          sessionId: req.sessionId,
          configId: targetId,
          value: effortValueToSend,
        })
        effortApplied = true
      }
    }

    const updated = acpService.getSessionSummary(req.sessionId) ?? session
    const finalModel = updated.model ?? model
    const finalEffort = updated.thoughtLevel ?? (effortApplied ? reasoningEffort : undefined)
    const normalizedFromSession = toHostSessionConfigOptions(updated.configOptions)
    const resolvedConfigOptions =
      normalizedFromSession.length > 0
        ? normalizedFromSession
        : toHostSessionConfigOptions(lastReturnedOptions)
    return {
      ok: true,
      sessionId: req.sessionId,
      provider: `acp:${updated.driverId}`,
      ...(finalModel ? { model: finalModel } : {}),
      ...(finalEffort ? { reasoningEffort: finalEffort } : {}),
      ...(resolvedConfigOptions.length > 0 ? { configOptions: resolvedConfigOptions } : {}),
      session: toSessionSummary(updated),
    }
  }

  return {
    id: 'acp',
    protocol: 'acp',
    capabilities: ACP_RUNTIME_CAPABILITIES,

    ownsSession(sessionId: string): boolean {
      return sessionId.startsWith('acp-') || acpService.hasSession(sessionId)
    },

    ownsProvider(provider?: string): boolean {
      return Boolean(provider && provider.startsWith('acp:'))
    },

    ownsEngine(engineId: string): boolean {
      const trimmed = engineId.trim()
      if (!trimmed) return false
      if (trimmed.startsWith('acp:')) return true
      if (typeof acpService.hasDriver === 'function') {
        return acpService.hasDriver(trimmed)
      }
      return false
    },

    async resolveModelProvider(
      modelId: string,
    ): Promise<{ readonly provider: string; readonly model: string } | undefined> {
      const trimmed = modelId.trim()
      if (!trimmed) return undefined
      const lower = trimmed.toLowerCase()
      if (lower.startsWith('acp:')) {
        const slashIdx = trimmed.indexOf('/')
        if (slashIdx <= 4) return undefined
        const provider = trimmed.slice(0, slashIdx).trim()
        const model = trimmed.slice(slashIdx + 1).trim()
        if (!provider || !model) return undefined
        return { provider, model }
      }
      // Bare model IDs containing `/` are DSH `provider/model` specs, not ACP model IDs.
      if (trimmed.includes('/') || lower === 'default') return undefined
      if (typeof acpService.listEngines !== 'function') return undefined
      try {
        const engines = await acpService.listEngines({ probe: false })
        const matches = engines.filter(
          (engine) =>
            engine.enabled &&
            Array.isArray(engine.models) &&
            engine.models.some((model) => model.id === trimmed),
        )
        if (matches.length !== 1) return undefined
        return { provider: `acp:${matches[0]!.id}`, model: trimmed }
      } catch {
        return undefined
      }
    },

    async listEngineDescriptors(): Promise<readonly HostRuntimeEngineDescriptor[]> {
      if (typeof acpService.listEngines !== 'function') return []
      const engines = await acpService.listEngines({ probe: false })
      return engines.map(
        (engine): HostRuntimeEngineDescriptor => ({
          engineId: `acp:${engine.id}`,
          displayName: engine.displayName || engine.id,
          protocol: 'acp',
          available: Boolean(engine.enabled && engine.status === 'ready'),
          capabilities: toAcpHostRuntimeCapabilities(engine.capabilities),
          ...(engine.authStatus ? { authStatus: engine.authStatus } : {}),
          ...(engine.maxMcpSchemaBytes !== undefined
            ? { maxMcpSchemaBytes: engine.maxMcpSchemaBytes }
            : {}),
          ...(engine.defaultMcpServerNames !== undefined
            ? { defaultMcpServerNames: [...engine.defaultMcpServerNames] }
            : {}),
        }),
      )
    },

    async getMcpCatalog(): Promise<HostMcpCatalogResponse> {
      if (typeof acpService.getMcpCatalog !== 'function') {
        return { servers: [], engines: {} }
      }
      return acpService.getMcpCatalog()
    },

    async setEngineMcpDefaults(
      req: HostEngineMcpDefaultsRequest,
    ): Promise<HostEngineMcpDefaultsResponse> {
      if (typeof acpService.setEngineMcpDefaults !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP MCP 默认配置服务不可用')
      }
      return acpService.setEngineMcpDefaults(req.engineId, req.serverNames)
    },

    async getEngineAuthStatus(
      query: HostEngineAuthStatusQuery,
    ): Promise<HostEngineAuthStatusResponse> {
      if (typeof acpService.getEngineAuthStatus !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 认证状态服务不可用')
      }
      const status = await acpService.getEngineAuthStatus(query.engineId, {
        ...(query.refresh ? { refresh: true } : {}),
      })
      return { status }
    },

    async authenticateEngine(
      req: HostEngineAuthenticateRequest,
    ): Promise<HostEngineAuthenticateResponse> {
      if (typeof acpService.authenticateEngine !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 认证登录服务不可用')
      }
      return acpService.authenticateEngine(req.engineId, req.methodId)
    },

    async logoutEngine(req: HostEngineLogoutRequest): Promise<HostEngineLogoutResponse> {
      if (typeof acpService.logoutEngine !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 退出登录服务不可用')
      }
      return acpService.logoutEngine(req.engineId)
    },

    hasAuthTerminalSession(loginSessionId: string): boolean {
      return typeof acpService.hasAuthTerminalSession === 'function'
        ? acpService.hasAuthTerminalSession(loginSessionId)
        : false
    },

    async pollAuthTerminal(query: HostAuthTerminalPollQuery): Promise<HostAuthTerminalResponse> {
      if (typeof acpService.pollAuthTerminal !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 认证终端服务不可用')
      }
      return acpService.pollAuthTerminal(query.loginSessionId, query.afterSeq)
    },

    async writeAuthTerminal(req: HostAuthTerminalWriteRequest): Promise<HostAuthTerminalResponse> {
      if (typeof acpService.writeAuthTerminal !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 认证终端服务不可用')
      }
      return acpService.writeAuthTerminal(req.loginSessionId, req.input)
    },

    async cancelAuthTerminal(req: HostAuthTerminalCancelRequest): Promise<HostAuthTerminalResponse> {
      if (typeof acpService.cancelAuthTerminal !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 认证终端服务不可用')
      }
      return acpService.cancelAuthTerminal(req.loginSessionId)
    },

    listCachedQuotas(): readonly ProviderQuotaSnapshot[] {
      return typeof acpService.listCachedQuotas === 'function'
        ? acpService.listCachedQuotas()
        : []
    },

    getQuotaRevision(): number {
      return typeof acpService.getQuotaRevision === 'function'
        ? acpService.getQuotaRevision()
        : 0
    },

    async refreshQuotas(req?: HostQuotaRefreshRequest): Promise<HostQuotasResponse> {
      if (typeof acpService.refreshQuotas === 'function') {
        return acpService.refreshQuotas(req)
      }
      return {
        quotas:
          typeof acpService.listCachedQuotas === 'function'
            ? acpService.listCachedQuotas()
            : [],
        revision:
          typeof acpService.getQuotaRevision === 'function'
            ? acpService.getQuotaRevision()
            : 0,
      }
    },

    async listSessions(): Promise<readonly HostSessionSummary[]> {
      await ensureLoaded()
      if (typeof acpService.refreshAgySubagents === 'function') {
        await acpService.refreshAgySubagents().catch(() => {})
      }
      return acpService.listSessions().map(toSessionSummary)
    },

    async getSessionSummary(sessionId: string): Promise<HostSessionSummary | undefined> {
      await ensureLoaded()
      const session = acpService.getSessionSummary(sessionId)
      return session ? toSessionSummary(session) : undefined
    },

    async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
      if (typeof acpService.createSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 会话创建服务不可用')
      }
      const rawProvider = optStr(req.provider)
      const driverId = rawProvider?.startsWith('acp:')
        ? rawProvider.slice('acp:'.length).trim()
        : rawProvider
      const cwd = optStr(req.cwd)
      if (!driverId || !cwd) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          '创建 ACP 会话需要提供 provider（acp:<driverId>）与 cwd',
        )
      }

      const additionalDirectories = Array.isArray(req.additionalDirectories)
        ? req.additionalDirectories
            .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
            .map((d) => d.trim())
        : undefined
      const mcpServerNames = Array.isArray(req.mcpServerNames)
        ? req.mcpServerNames
            .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
            .map((n) => n.trim())
        : undefined
      const mcpServers = parseAcpMcpServerSpecs(req.mcpServers)
      const title = optStr(req.title)
      const rawRoleId = optStr(req.roleId)
      const canonicalRoleId = rawRoleId
        ? resolveCanonicalRoleId(rawRoleId)
        : options?.roleRegistry
          ? DEFAULT_METIS_ROLE_ID
          : undefined
      const resolvedRole =
        canonicalRoleId && options?.roleRegistry
          ? options.roleRegistry.getRole(canonicalRoleId)
          : undefined
      const roleId = resolvedRole?.id ?? canonicalRoleId
      const mainRepoRoot = optStr(req.mainRepoRoot)
      const branch = optStr(req.branch)
      const parentSessionId = optStr(req.parentSessionId)
      const subagentLabel = optStr(req.subagentLabel)
      const subagentName = optStr(req.subagentName)
      const systemPromptAppend = optStr(req.systemPromptAppend)
      const boundWorkId = req.origin === 'sidecar' ? undefined : optStr(req.workId)
      const acpSubagentMode: 'one-shot' | 'continuable' | 'unknown' | undefined =
        req.subagentMode === 'one-shot' ||
        req.subagentMode === 'continuable' ||
        req.subagentMode === 'unknown'
          ? req.subagentMode
          : req.subagentMode === 'external'
            ? 'unknown'
            : undefined
      const rawExplicitModel = optStr(req.model)
      const explicitEffort = optStr(req.reasoningEffort)
      const acpDriverPrefix = `acp:${driverId}/`
      const normalizedExplicitModel = rawExplicitModel
        ? rawExplicitModel.toLowerCase().startsWith(acpDriverPrefix.toLowerCase())
          ? rawExplicitModel.slice(acpDriverPrefix.length).trim() || undefined
          : rawExplicitModel
        : undefined
      const explicitModel =
        normalizedExplicitModel && normalizedExplicitModel.toLowerCase() !== 'default'
          ? normalizedExplicitModel
          : undefined
      const rawPresetModel = !explicitModel
        ? optStr(resolvedRole?.runtime?.preferredModel ?? undefined)
        : undefined
      const presetTargetsForeignAcp = Boolean(
        rawPresetModel &&
          rawPresetModel.toLowerCase().startsWith('acp:') &&
          !rawPresetModel.toLowerCase().startsWith(acpDriverPrefix.toLowerCase()),
      )
      const normalizedPresetModel = rawPresetModel
        ? rawPresetModel.toLowerCase().startsWith(acpDriverPrefix.toLowerCase())
          ? rawPresetModel.slice(acpDriverPrefix.length).trim() || undefined
          : presetTargetsForeignAcp
            ? undefined
            : rawPresetModel
        : undefined
      const presetModel =
        normalizedPresetModel && normalizedPresetModel.toLowerCase() !== 'default'
          ? normalizedPresetModel
          : undefined
      const presetEffort =
        !explicitModel && !explicitEffort && !presetTargetsForeignAcp
          ? optStr(resolvedRole?.runtime?.effort ?? undefined)
          : undefined
      const compileModelId = explicitModel ?? presetModel
      const delegationContext =
        resolvedRole && options?.sessionPolicyRegistry
          ? options.sessionPolicyRegistry.computeDelegationContext({
              role: resolvedRole,
              ...(parentSessionId ? { parentSessionId } : {}),
              ...(req.origin ? { origin: req.origin } : {}),
              ...(req.subagentMode ? { subagentMode: req.subagentMode } : {}),
              ...(typeof req.delegationDepth === 'number' &&
              Number.isInteger(req.delegationDepth) &&
              req.delegationDepth >= 0
                ? { delegationDepth: req.delegationDepth }
                : {}),
              ...(boundWorkId ? { workId: boundWorkId } : {}),
            })
          : undefined

      const created = await acpService.createSession({
        driverId,
        cwd,
        ...(additionalDirectories && additionalDirectories.length > 0
          ? { additionalDirectories }
          : {}),
        ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        ...(title ? { title } : {}),
        ...(roleId ? { roleId } : {}),
        ...(compileModelId ? { model: compileModelId } : {}),
        ...(req.onAsk ? { onAsk: req.onAsk } : {}),
        ...(req.origin ? { origin: req.origin } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(acpSubagentMode ? { subagentMode: acpSubagentMode } : {}),
        ...(subagentLabel ? { subagentLabel } : {}),
        ...(subagentName ? { subagentName } : {}),
        ...(typeof req.delegationDepth === 'number' &&
        Number.isInteger(req.delegationDepth) &&
        req.delegationDepth >= 0
          ? { delegationDepth: req.delegationDepth }
          : delegationContext?.currentDepth !== undefined
            ? { delegationDepth: delegationContext.currentDepth }
            : {}),
        ...(delegationContext?.effectiveMaxDepth !== undefined
          ? { effectiveMaxDepth: delegationContext.effectiveMaxDepth }
          : {}),
        ...(delegationContext?.parentRoleId
          ? { parentRoleId: delegationContext.parentRoleId }
          : {}),
        ...(delegationContext?.parentRoleName
          ? { parentRoleName: delegationContext.parentRoleName }
          : {}),
        ...(req.isDelegatedTurn ? { isDelegatedTurn: true } : {}),
        ...(systemPromptAppend ? { systemPromptAppend } : {}),
        ...(boundWorkId ? { workId: boundWorkId } : {}),
        ...(typeof req.isWorktree === 'boolean' ? { isWorktree: req.isWorktree } : {}),
        ...(mainRepoRoot ? { mainRepoRoot } : {}),
        ...(branch ? { branch } : {}),
      })
      try {
      if (req.permissionMode && req.origin !== 'subagent') {
        await acpService.setPermissionMode(created.sessionId, req.permissionMode)
      }
      if (explicitModel) {
        const effortFromRolePreset =
          req.origin === 'subagent' &&
          Boolean(explicitEffort) &&
          explicitEffort === optStr(resolvedRole?.runtime?.effort ?? undefined)
        try {
          await applyAcpConfig(
            {
              sessionId: created.sessionId,
              model: explicitModel,
              ...(explicitEffort ? { reasoningEffort: explicitEffort } : {}),
            },
            {
              allowInitialSubagentConfig: req.origin === 'subagent',
              tolerateIncompatibleEffort: true,
            },
          )
        } catch (err) {
          if (effortFromRolePreset) {
            console.warn(
              `[metis-host-runtime] role preset effort "${explicitEffort}" incompatible with model "${explicitModel}" for subagent ${created.sessionId}; falling back to model default:`,
              err instanceof Error ? err.message : String(err),
            )
            await applyAcpConfig(
              {
                sessionId: created.sessionId,
                model: explicitModel,
              },
              { allowInitialSubagentConfig: true },
            )
          } else {
            throw err
          }
        }
      } else if (presetModel || explicitEffort || presetEffort) {
        const effectiveAcpEffort = explicitEffort ?? presetEffort
        try {
          await applyAcpConfig(
            {
              sessionId: created.sessionId,
              ...(presetModel ? { model: presetModel } : {}),
              ...(effectiveAcpEffort ? { reasoningEffort: effectiveAcpEffort } : {}),
            },
            {
              allowInitialSubagentConfig: req.origin === 'subagent',
              tolerateIncompatibleEffort: !explicitEffort,
            },
          )
        } catch (err) {
          if (presetModel && effectiveAcpEffort && !explicitEffort) {
            try {
              await applyAcpConfig(
                {
                  sessionId: created.sessionId,
                  model: presetModel,
                },
                { allowInitialSubagentConfig: req.origin === 'subagent' },
              )
            } catch (modelErr) {
              console.warn(
                `[metis-host-runtime] ignoring incompatible role preset model "${presetModel}" for ACP session ${created.sessionId}:`,
                modelErr instanceof Error ? modelErr.message : String(modelErr),
              )
              acpService.appendSystemNotice?.(created.sessionId, {
                detail: `角色预设模型 ${presetModel} 当前在引擎中不可用，已回退至引擎默认模型`,
              })
            }
          } else if (explicitEffort && presetModel) {
            acpService.appendSystemNotice?.(created.sessionId, {
              detail: `角色预设模型 ${presetModel} 当前在引擎中不可用，已回退至引擎默认模型`,
            })
            await applyAcpConfig(
              {
                sessionId: created.sessionId,
                reasoningEffort: explicitEffort,
              },
              { allowInitialSubagentConfig: req.origin === 'subagent' },
            )
          } else if (explicitEffort) {
            throw err
          } else {
            console.warn(
              `[metis-host-runtime] ignoring incompatible role preset (${presetModel ?? ''}${presetEffort ? ` / ${presetEffort}` : ''}) for ACP session ${created.sessionId}:`,
              err instanceof Error ? err.message : String(err),
            )
            if (presetModel) {
              acpService.appendSystemNotice?.(created.sessionId, {
                detail: `角色预设模型 ${presetModel} 当前在引擎中不可用，已回退至引擎默认模型`,
              })
            }
          }
        }
      }

      if (req.isDelegatedTurn === true && req.origin === 'subagent' && acpSubagentMode === 'one-shot') {
        pendingDelegatedInitialPrompts.add(created.sessionId)
      }
      const latest = acpService.getSessionSummary(created.sessionId) ?? created
      return {
        ok: true,
        sessionId: created.sessionId,
        session: toSessionSummary(latest),
      }
      } catch (err) {
        pendingDelegatedInitialPrompts.delete(created.sessionId)
        if (typeof acpService.deleteSession === 'function') {
          await acpService.deleteSession(created.sessionId, { force: true }).catch(() => {})
        }
        try {
          options?.sessionPolicyRegistry?.unbindSession(created.sessionId)
        } catch {
          // Best-effort metadata cleanup; preserve original error.
        }
        throw err
      }
    },

    async sendPrompt(
      req: HostSessionPromptRequest,
      _signal?: AbortSignal,
      internalOpts?: HostPromptInternalOptions,
    ): Promise<HostSessionPromptResponse> {
      await ensureLoaded()
      const session = acpService.getSessionSummary(req.sessionId)
      if (!session) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
      }
      if (session.archived) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再发送消息',
        )
      }
      const allowInitialOneShotPrompt =
        pendingDelegatedInitialPrompts.has(req.sessionId) && req.isSubagent !== true
      const isOneShotSubagent =
        (session.origin === 'subagent' &&
          session.subagentMode !== 'continuable' &&
          !allowInitialOneShotPrompt) ||
        (req.isSubagent === true && req.subagentMode === 'one-shot')
      if (isOneShotSubagent) {
        throw new HostRuntimeError(
          400,
          'SUBAGENT_READ_ONLY',
          '子代理会话不支持继续发送消息',
        )
      }
      if (allowInitialOneShotPrompt) {
        pendingDelegatedInitialPrompts.delete(req.sessionId)
      }

      if (req.mode === 'steer') {
        throw new HostRuntimeError(
          400,
          'UNSUPPORTED_OPERATION',
          '当前引擎不支持运行中插话（Steer），请排队等待本轮结束',
        )
      }

      const blocks = buildAcpPromptBlocks(
        req.text,
        req.attachments,
        req.resourceLinks,
        req.contentParts,
      )
      const promptResult = await acpService.startPromptAsync(
        {
          sessionId: req.sessionId,
          text: req.text,
          ...(blocks ? { blocks } : {}),
          ...(req.contentParts && req.contentParts.length > 0
            ? { contentParts: req.contentParts }
            : {}),
          ...(req.mode ? { mode: req.mode } : {}),
          ...(req.requestId ? { idempotencyKey: req.requestId } : {}),
        },
        internalOpts,
      )
      return {
        ok: true,
        accepted: true,
        sessionId: req.sessionId,
        queued: promptResult?.queued === true,
        ...(promptResult?.queueItemId ? { queueItemId: promptResult.queueItemId } : {}),
      }
    },

    async updateSessionQueue(
      req: HostSessionQueueUpdateRequest,
    ): Promise<HostSessionQueueUpdateResponse> {
      await ensureLoaded()
      if (typeof acpService.updateSessionQueue !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 队列服务不可用')
      }
      return acpService.updateSessionQueue({
        sessionId: req.sessionId,
        itemId: req.itemId,
        action: req.action,
      })
    },

    async setPromptQueuePaused(
      sessionId: string,
      paused: boolean,
      reason?: 'host_restart' | 'recovery_failed',
    ): Promise<boolean> {
      await ensureLoaded()
      return acpService.setPromptQueuePaused?.(sessionId, paused, reason) ?? false
    },

    async resumePromptQueueIfIdle(sessionId: string): Promise<boolean> {
      await ensureLoaded()
      return acpService.resumePromptQueueIfIdle?.(sessionId) ?? false
    },

    async cancelSessionForDrain(sessionId: string): Promise<HostSessionCancelResponse> {
      await ensureLoaded()
      if (typeof acpService.cancelSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 取消服务不可用')
      }
      await acpService.cancelSession(sessionId, { preserveQueue: true })
      return {
        ok: true,
        sessionId,
        cancelled: true,
      }
    },

    async sendWakeupNotification(
      sessionId: string,
      input: DelegationWakeupNotificationInput,
    ): Promise<HostSessionPromptResponse> {
      await ensureLoaded()
      const session = acpService.getSessionSummary(sessionId)
      if (!session) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${sessionId}`)
      }
      if (session.archived) {
        throw new HostRuntimeError(
          409,
          'SESSION_ARCHIVED',
          '该会话已归档，请先恢复后再发送消息',
        )
      }
      if (session.origin === 'subagent' && session.subagentMode !== 'continuable') {
        throw new HostRuntimeError(
          400,
          'SUBAGENT_READ_ONLY',
          '子代理会话不支持继续发送消息',
        )
      }
      const mappedState = mapAcpTrackedStateToHostState(session.state)
      if (
        mappedState === 'running' ||
        mappedState === 'approval' ||
        mappedState === 'question'
      ) {
        throw new HostRuntimeError(
          409,
          'SESSION_BUSY',
          '会话当前处于活跃状态，稍后重试后台子代理通知',
        )
      }

      await acpService.startPromptAsync(
        {
          sessionId,
          text: input.text,
        },
        {
          promptOrigin: 'delegation_wakeup',
          wakeupDisplayText: input.displayText,
          ...(input.senderSessionId ? { wakeupSenderSessionId: input.senderSessionId } : {}),
          ...(input.onAsyncFailure ? { onAsyncFailure: input.onAsyncFailure } : {}),
        },
      )
      return {
        ok: true,
        accepted: true,
        sessionId,
      }
    },

    emitSystemNotice(sessionId: string, input: DelegationSystemNoticeInput): void {
      acpService.appendSystemNotice?.(sessionId, input)
    },

    emitSubagentUpdate(parentSessionId: string, input: DelegationSubagentUpdateInput): void {
      acpService.emitSubagentUpdate?.(parentSessionId, input)
    },

    async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
      await ensureLoaded()
      if (typeof acpService.cancelSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 取消服务不可用')
      }
      await acpService.cancelSession(req.sessionId)
      return {
        ok: true,
        sessionId: req.sessionId,
        cancelled: true,
      }
    },

    async setConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
      return applyAcpConfig(req)
    },

    async reparentChildren(fromParentSessionId: string, toParentSessionId: string): Promise<number> {
      await ensureLoaded()
      return (await acpService.reparentChildren?.(fromParentSessionId, toParentSessionId)) ?? 0
    },

    async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
      await ensureLoaded()
      if (typeof acpService.archiveSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 归档服务不可用')
      }
      const raw = await acpService.archiveSession(
        req.sessionId,
        req.stopActivity !== undefined ? { force: req.stopActivity } : undefined,
      )
      pendingDelegatedInitialPrompts.delete(req.sessionId)
      const affectedSessionIds =
        isRecord(raw) && Array.isArray(raw.affectedSessionIds)
          ? raw.affectedSessionIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : undefined
      if (affectedSessionIds) {
        for (const affectedId of affectedSessionIds) {
          pendingDelegatedInitialPrompts.delete(affectedId)
        }
      }
      const rawSession =
        isRecord(raw) && isRecord(raw.session)
          ? (raw.session as unknown as AcpSessionViewLike)
          : acpService.getSessionSummary(req.sessionId)
      return {
        ok: true,
        sessionId: req.sessionId,
        ...(rawSession ? { session: toSessionSummary(rawSession) } : {}),
        ...(affectedSessionIds && affectedSessionIds.length > 0 ? { affectedSessionIds } : {}),
      }
    },

    async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
      await ensureLoaded()
      if (typeof acpService.restoreSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 恢复服务不可用')
      }
      const raw = await acpService.restoreSession(req.sessionId)
      const affectedSessionIds =
        isRecord(raw) && Array.isArray(raw.affectedSessionIds)
          ? raw.affectedSessionIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : undefined
      const rawSession =
        isRecord(raw) && isRecord(raw.session)
          ? (raw.session as unknown as AcpSessionViewLike)
          : acpService.getSessionSummary(req.sessionId)
      return {
        ok: true,
        sessionId: req.sessionId,
        ...(rawSession ? { session: toSessionSummary(rawSession) } : {}),
        ...(affectedSessionIds && affectedSessionIds.length > 0 ? { affectedSessionIds } : {}),
      }
    },

    async deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse> {
      await ensureLoaded()
      if (typeof acpService.deleteSession !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 删除服务不可用')
      }
      const raw = await acpService.deleteSession(
        req.sessionId,
        req.force !== undefined ? { force: req.force } : undefined,
      )
      pendingDelegatedInitialPrompts.delete(req.sessionId)
      const affectedSessionIds =
        isRecord(raw) && Array.isArray(raw.affectedSessionIds)
          ? raw.affectedSessionIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : undefined
      if (affectedSessionIds) {
        for (const affectedId of affectedSessionIds) {
          pendingDelegatedInitialPrompts.delete(affectedId)
        }
      }
      return {
        ok: true,
        sessionId: req.sessionId,
        ...(affectedSessionIds && affectedSessionIds.length > 0 ? { affectedSessionIds } : {}),
      }
    },

    async forkSession(req: HostSessionForkRequest): Promise<HostSessionForkResponse> {
      await ensureLoaded()
      if (typeof acpService.forkSession !== 'function') {
        return {
          ok: false,
          supported: false,
          message: '当前引擎不支持会话分叉',
        }
      }
      const additionalDirectories = Array.isArray(req.additionalDirectories)
        ? req.additionalDirectories
            .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
            .map((d) => d.trim())
        : undefined
      const mcpServers = parseAcpMcpServerSpecs(req.mcpServers)
      const cursorId = optStr(req.cursorId)
      const title = optStr(req.title)
      const cwd = optStr(req.cwd)
      return acpService.forkSession(req.sessionId, {
        ...(cursorId ? { cursorId } : {}),
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(additionalDirectories && additionalDirectories.length > 0
          ? { additionalDirectories }
          : {}),
        ...(mcpServers ? { mcpServers } : {}),
      })
    },

    async rewindSession(req: HostSessionRewindRequest): Promise<HostSessionRewindResponse> {
      await ensureLoaded()
      if (typeof acpService.rewindSession !== 'function') {
        return {
          ok: false,
          supported: false,
          sessionId: req.sessionId,
          message: '当前引擎不支持会话回退',
        }
      }
      const cursorId = optStr(req.cursorId)
      const messageId = optStr(req.messageId)
      return acpService.rewindSession(req.sessionId, {
        ...(cursorId ? { cursorId } : {}),
        ...(messageId ? { messageId } : {}),
      })
    },

    async respondPermission(
      req: HostRespondPermissionRequest,
    ): Promise<HostRespondPermissionResponse> {
      await ensureLoaded()
      if (typeof acpService.respondPermission !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 权限审批服务不可用')
      }
      const session = acpService.getSessionSummary(req.sessionId)
      if (!session) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
      }
      const pending = session.pendingPermissions?.find((p) => p.requestId === req.requestId)
      const dispatch = resolveAcpPermissionDispatch(
        req.decision,
        optStr(req.optionId),
        req.rememberSession,
        pending?.options ?? [],
      )
      await acpService.respondPermission({
        sessionId: req.sessionId,
        requestId: req.requestId,
        ...(dispatch.optionId ? { optionId: dispatch.optionId } : {}),
        ...(dispatch.cancel ? { cancel: true } : {}),
        ...(dispatch.rememberSession ? { rememberSession: true } : {}),
      })
      const updated = acpService.getSessionSummary(req.sessionId)
      return {
        ok: true,
        sessionId: req.sessionId,
        requestId: req.requestId,
        decision: req.decision,
        ...(updated ? { session: toSessionSummary(updated) } : {}),
      }
    },

    async getSessionAttachment(
      req: HostSessionAttachmentRequest,
    ): Promise<HostSessionAttachmentResponse> {
      await ensureLoaded()
      if (typeof acpService.getSessionAttachment !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 附件读取服务不可用')
      }
      const res = await acpService.getSessionAttachment(req.sessionId, req.attachmentId)
      return {
        ok: true,
        attachment: {
          type: 'image',
          attachmentId: res.attachment.attachmentId,
          mediaType: res.attachment.mediaType,
          bytes: res.attachment.bytes,
          ...(res.attachment.name ? { name: res.attachment.name } : {}),
          ...(res.attachment.width !== undefined ? { width: res.attachment.width } : {}),
          ...(res.attachment.height !== undefined ? { height: res.attachment.height } : {}),
        },
        data: res.data,
      }
    },

    async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
      await ensureLoaded()
      if (
        typeof acpService.getSessionEvents !== 'function' &&
        typeof acpService.getSessionEventsAsync !== 'function'
      ) {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 事件服务不可用')
      }

      const sinceSeq =
        typeof query.sinceSeq === 'number' && Number.isFinite(query.sinceSeq) && query.sinceSeq > 0
          ? Math.floor(query.sinceSeq)
          : 0
      const limit =
        typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
          ? Math.floor(query.limit)
          : undefined

      // P1-1: Use atomic pinned getSessionEventsAsync when available so hydration and event reading
      // happen under one pin scope with zero unpinned eviction gap and zero sync readFileSync thrashing.
      let raw: AcpSessionEventsResultLike
      if (typeof acpService.getSessionEventsAsync === 'function') {
        const asyncRes = await acpService.getSessionEventsAsync(query.sessionId, {
          sinceSeq,
          waitMs: 0,
        })
        raw = {
          ...asyncRes,
          session: {
            availableCommands: [],
            configOptions: [],
            ...asyncRes.session,
          },
        }
      } else {
        if (typeof acpService.hydrateSessionEvents === 'function') {
          await acpService.hydrateSessionEvents(query.sessionId).catch(() => {})
        }
        raw = acpService.getSessionEvents!(query.sessionId, sinceSeq)
      }
      const hasPriorMessages =
        raw.hasPriorMessages !== undefined
          ? raw.hasPriorMessages
          : sinceSeq > 0 && !raw.resetRequired
      const driverSessionId = optStr(raw.driverSessionId) ?? optStr(raw.session.driverSessionId)
      const knownMcpServers =
        raw.events.length > 0
          ? await resolveAcpKnownMcpServers(raw.session.mcpServerNames)
          : mergeKnownMcpServers(raw.session.mcpServerNames, BUILTIN_KNOWN_MCP_SERVERS)
      const normalized = normalizeAcpEventsToMetis(query.sessionId, raw.events, undefined, {
        driverId: raw.session.driverId,
        displayName: raw.engine?.displayName ?? raw.session.driverName,
        ...(driverSessionId ? { driverSessionId } : {}),
        ...(raw.session.origin ? { origin: raw.session.origin } : {}),
        ...(raw.session.parentSessionId ? { parentSessionId: raw.session.parentSessionId } : {}),
        ...(hasPriorMessages ? { hasPriorMessages: true } : {}),
        ...(raw.engine?.tier ? { tier: raw.engine.tier } : {}),
        ...(raw.engine?.quotaCooldownUntilMs !== undefined
          ? { cooldownUntilMs: raw.engine.quotaCooldownUntilMs }
          : {}),
        knownMcpServers,
      })
      const filtered =
        sinceSeq > 0 && !raw.resetRequired
          ? normalized.filter((ev) => ev.seq > sinceSeq)
          : normalized
      const sliced =
        limit !== undefined && filtered.length > limit ? filtered.slice(0, limit) : filtered
      const hasMore = limit !== undefined && filtered.length > limit
      const maxNormalizedSeq = normalized.reduce((acc, ev) => Math.max(acc, ev.seq), 0)
      const sessionMaxSeq = Math.max(raw.session.lastSeq ?? 0, maxNormalizedSeq)
      const lastSeq = hasMore
        ? sliced[sliced.length - 1]!.seq
        : raw.resetRequired || raw.session.lastSeq !== undefined || maxNormalizedSeq > 0
          ? sessionMaxSeq
          : sinceSeq

      const summary = toSessionSummary(raw.session)
      const availableCommands = summary.availableCommands ?? []
      const pendingQuestions = toHostPendingQuestions(raw.session)
      const turnTelemetry = toMetisTurnTelemetry(raw.session.lastTelemetry)
      const quota = resolveCachedAcpSessionQuota(acpService, raw)
      const engine = toHostEventsEngineSummary(raw.engine, raw.session)

      const baseResponse: HostSessionEventsResponse = {
        sessionId: query.sessionId,
        protocol: 'acp',
        events: sliced,
        lastSeq,
        hasMore,
        ...(raw.resetRequired ? { truncated: true } : {}),
        state: summary.state,
        permissionMode: raw.session.permissionMode,
        ...(summary.model ? { model: summary.model } : {}),
        ...(summary.effort ? { effort: summary.effort } : {}),
        ...(summary.title ? { title: summary.title } : {}),
        ...(raw.session.plan !== undefined ? { plan: raw.session.plan } : {}),
        ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
        availableCommands,
        ...(summary.pendingPermissions ? { pendingPermissions: summary.pendingPermissions } : {}),
        ...(summary.configOptions ? { configOptions: summary.configOptions } : {}),
        ...(summary.usage ? { usage: summary.usage } : {}),
        ...(summary.lastTelemetry ? { lastTelemetry: summary.lastTelemetry } : {}),
        ...(turnTelemetry ? { turnTelemetry } : {}),
        ...(quota ? { quota } : {}),
        ...(summary.subagentChildren ? { subagentChildren: summary.subagentChildren } : {}),
        ...(summary.subagentTiming ? { subagentTiming: summary.subagentTiming } : {}),
        ...(summary.subagentLabel ? { subagentLabel: summary.subagentLabel } : {}),
        ...(summary.subagentName ? { subagentName: summary.subagentName } : {}),
        ...(summary.subagentCanCancel !== undefined
          ? { subagentCanCancel: summary.subagentCanCancel }
          : {}),
        ...(summary.artifactCount !== undefined ? { artifactCount: summary.artifactCount } : {}),
        ...(summary.artifacts ? { artifacts: summary.artifacts } : {}),
        queuedCount: summary.queuedCount ?? summary.queuedMessages?.length ?? 0,
        queuedMessages: summary.queuedMessages ?? [],
        ...(summary.queuePaused === true
          ? {
              queuePaused: true,
              ...(summary.queuePausedReason ? { queuePausedReason: summary.queuePausedReason } : {}),
            }
          : summary.queuePaused === false
            ? { queuePaused: false }
            : {}),
        capabilities: summary.capabilities,
        session: summary,
        ...(engine ? { engine } : {}),
      }
      const quotaRevision =
        typeof acpService.getQuotaRevision === 'function'
          ? acpService.getQuotaRevision()
          : undefined
      return {
        ...baseResponse,
        metaVersion: raw.metaVersion ?? computeHostResponseMetaVersion(baseResponse, quotaRevision),
      }
    },

    getEventBus(): SessionEventBus | undefined {
      return typeof acpService.getEventBus === 'function' ? acpService.getEventBus() : undefined
    },

    parkSessionTurn(sessionId: string): () => void {
      return acpService.parkSessionTurn?.(sessionId) ?? (() => {})
    },

    async listSessionArtifacts(sessionId: string): Promise<HostSessionArtifactsResponse> {
      await ensureLoaded()
      if (typeof acpService.refreshSessionArtifacts !== 'function') {
        if (!acpService.hasSession(sessionId)) {
          throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${sessionId}`)
        }
        return { sessionId, artifacts: [] }
      }
      const res = await acpService.refreshSessionArtifacts(sessionId)
      return {
        sessionId,
        artifacts: res.artifacts,
      }
    },

    async readSessionArtifact(
      sessionId: string,
      query: {
        readonly artifactId?: string
        readonly relativePath?: string
      },
    ): Promise<HostSessionArtifactReadResponse> {
      await ensureLoaded()
      if (typeof acpService.readSessionArtifact !== 'function') {
        if (!acpService.hasSession(sessionId)) {
          throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${sessionId}`)
        }
        return { content: null }
      }
      const content = await acpService.readSessionArtifact(sessionId, query)
      return { content }
    },

    emitArtifactUpdate(sessionId: string, artifacts: readonly MetisSessionArtifact[]): void {
      acpService.emitSessionArtifactUpdate?.(sessionId, artifacts)
    },

    async getPermissionMode(sessionId: string): Promise<HostPermissionMode | undefined> {
      await ensureLoaded()
      return acpService.getSessionSummary(sessionId)?.permissionMode
    },

    async setPermissionMode(sessionId: string, mode: HostPermissionMode): Promise<void> {
      await ensureLoaded()
      const session = acpService.getSessionSummary(sessionId)
      if (session?.origin === 'subagent') {
        throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持修改权限模式')
      }
      await acpService.setPermissionMode(sessionId, mode)
    },

    async replyQuestion(
      req: HostSessionQuestionReplyRequest,
    ): Promise<HostSessionQuestionReplyResponse> {
      if (typeof acpService.respondElicitation !== 'function') {
        throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', 'ACP 问答回复服务不可用')
      }
      const content = req.content ?? req.answers
      const action: MetisElicitationAction | undefined =
        req.action ?? (content !== undefined ? 'accept' : undefined)
      if (!action) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'Missing or invalid action (accept | decline | cancel)',
        )
      }
      const result = await acpService.respondElicitation({
        sessionId: req.sessionId,
        requestId: req.requestId,
        action,
        ...(content !== undefined ? { content } : {}),
      })
      return {
        ok: true,
        sessionId: result.sessionId,
        requestId: result.requestId,
        action: result.action,
      }
    },

    async listNativeCommands(
      query: SlashCommandListQuery,
    ): Promise<readonly SlashCommandDescriptor[]> {
      await ensureLoaded()
      if (query.sessionId) {
        const session = acpService.getSessionSummary(query.sessionId)
        if (!session) return []
        return normalizeAcpCommands(session.availableCommands, {
          driverId: session.driverId,
          knownBuiltinCommands: getKnownBuiltin(session.driverId),
          metisSkillNames: getAllMetisSkillNames(query.cwd ?? session.cwd),
        })
      }

      if (query.provider && query.provider.startsWith('acp:')) {
        const driverId = query.provider.slice('acp:'.length).trim()
        if (!driverId) return []

        const driverSessions = acpService
          .listSessions()
          .filter((session) => session.driverId === driverId && session.availableCommands.length > 0)
          .sort((a, b) => b.lastActivityMs - a.lastActivityMs)

        const active =
          driverSessions.find(
            (session) =>
              !session.archived && session.origin !== 'subagent' && session.origin !== 'sidecar',
          ) ??
          driverSessions.find((session) => !session.archived && session.origin !== 'sidecar') ??
          driverSessions[0]
        if (!active) return []
        return normalizeAcpCommands(active.availableCommands, {
          driverId: active.driverId,
          knownBuiltinCommands: getKnownBuiltin(active.driverId),
          metisSkillNames: getAllMetisSkillNames(query.cwd ?? active.cwd),
        })
      }

      return []
    },

    async executeNativeCommand(
      req: SlashCommandExecuteRequest,
    ): Promise<SlashCommandExecuteResult> {
      await ensureLoaded()
      const parsed = parseSlashCommandLine(req.line)
      if (!parsed) return { outcome: 'unmatched' }

      const session = acpService.getSessionSummary(req.sessionId)
      if (!session) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到 ACP 会话 ${req.sessionId}`)
      }
      if (session.archived) {
        throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再执行命令')
      }
      if (session.origin === 'subagent') {
        throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话暂不支持斜杠命令')
      }

      const allowedNative = normalizeAcpCommands(session.availableCommands, {
        driverId: session.driverId,
        knownBuiltinCommands: getKnownBuiltin(session.driverId),
        metisSkillNames: getAllMetisSkillNames(session.cwd),
      })
      const matched = allowedNative.find(
        (cmd) => stripLeadingSlash(cmd.name).toLowerCase() === parsed.name,
      )
      if (!matched) {
        return { outcome: 'unmatched' }
      }

      const commandName = stripLeadingSlash(matched.name)
      const suffix = parsed.line.slice(1 + parsed.rawName.length)
      const normalizedLine = `/${commandName}${suffix}`
      await acpService.startPromptAsync({
        sessionId: req.sessionId,
        text: normalizedLine,
      })

      return {
        outcome: 'dispatched',
        commandName,
        message: `已派发命令 /${commandName}`,
      }
    },

    async compactSessionRollover(
      sessionId: string,
      focusArgs: string,
      signal?: AbortSignal,
    ): Promise<HostSlashCommandExecuteResult | undefined> {
      await ensureLoaded()
      if (
        typeof acpService.createSession !== 'function' ||
        typeof acpService.sendPrompt !== 'function'
      ) {
        return undefined
      }
      const session = acpService.getSessionSummary(sessionId)
      if (!session || !optStr(session.cwd)) {
        return undefined
      }
      if (session.archived) {
        throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再压缩上下文')
      }
      if (session.origin === 'subagent') {
        throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持上下文压缩交接')
      }

      const rawState = optStr(session.state)?.toLowerCase()
      const isBusy =
        rawState === 'running' ||
        rawState === 'requires_action' ||
        rawState === 'waiting_permission' ||
        rawState === 'waiting_elicitation' ||
        rawState === 'approval' ||
        rawState === 'question' ||
        (session.pendingPermissions !== undefined && session.pendingPermissions.length > 0) ||
        (session.pendingElicitations !== undefined && session.pendingElicitations.length > 0) ||
        (session.pendingQuestions !== undefined && session.pendingQuestions.length > 0)
      if (isBusy) {
        throw new HostRuntimeError(
          409,
          'SESSION_BUSY',
          '会话正在运行或等待交互，请先等待完成或停止后再执行 /compact',
        )
      }

      if (signal?.aborted) {
        return {
          outcome: 'error',
          commandName: 'compact',
          message: '上下文压缩已取消，保留原会话未变更。',
        }
      }

      const isFailureStopReason = (reason: string | undefined): boolean => {
        const normalized = optStr(reason)?.toLowerCase()
        return (
          normalized === 'cancelled' ||
          normalized === 'canceled' ||
          normalized === 'error' ||
          normalized === 'refusal' ||
          normalized === 'aborted' ||
          normalized === 'failed'
        )
      }

      const beforeSeq =
        typeof session.lastSeq === 'number' && Number.isFinite(session.lastSeq)
          ? session.lastSeq
          : 0
      const focusNote = focusArgs.trim()
      const compactionPrompt = [
        'Please produce a concise, structured context handoff summary so work can continue seamlessly in a fresh session.',
        'Include: (1) Core goals & requirements, (2) Key technical decisions, (3) Modified files & current state, (4) Remaining tasks & blockers, (5) Key facts, paths, and verification status.',
        'Do NOT call any tools or edit any files; output only the structured handoff summary.',
        ...(focusNote ? [`Focus especially on: ${focusNote}`] : []),
      ].join('\n')

      const onSummaryAbort = (): void => {
        try {
          void acpService.cancelSession?.(sessionId)
        } catch {
          // Best-effort cancellation.
        }
      }
      signal?.addEventListener('abort', onSummaryAbort, { once: true })
      let summaryTurnResult: { readonly turnId: string; readonly stopReason?: string } | undefined
      try {
        summaryTurnResult = await acpService.sendPrompt({
          sessionId,
          text: compactionPrompt,
          ...(signal ? { signal } : {}),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          outcome: 'error',
          commandName: 'compact',
          message: `上下文摘要生成失败，已取消交接并保留原会话：${msg}`,
        }
      } finally {
        signal?.removeEventListener('abort', onSummaryAbort)
      }

      if (signal?.aborted || isFailureStopReason(summaryTurnResult?.stopReason)) {
        const reasonLabel = signal?.aborted
          ? 'cancelled'
          : (summaryTurnResult?.stopReason ?? 'error')
        return {
          outcome: 'error',
          commandName: 'compact',
          message: `上下文摘要生成未完成（${reasonLabel}），已取消交接并保留原会话。`,
        }
      }

      let summaryText = ''
      if (
        typeof acpService.getSessionEventsAsync === 'function' ||
        typeof acpService.getSessionEvents === 'function'
      ) {
        const eventsRes =
          typeof acpService.getSessionEventsAsync === 'function'
            ? await acpService.getSessionEventsAsync(sessionId, {
                sinceSeq: beforeSeq,
                waitMs: 0,
              })
            : (await acpService.hydrateSessionEvents?.(sessionId),
              acpService.getSessionEvents!(sessionId, beforeSeq))
        const chunks: string[] = []
        for (const env of eventsRes.events) {
          if (env.seq <= beforeSeq) continue
          const ev = env.event
          if (
            isRecord(ev) &&
            (ev.kind === 'message_chunk' || ev.kind === 'session_message') &&
            ev.role === 'assistant' &&
            typeof ev.text === 'string'
          ) {
            chunks.push(ev.text)
          }
        }
        summaryText = chunks.join('').trim()
      }
      if (!summaryText) {
        return {
          outcome: 'error',
          commandName: 'compact',
          message: '上下文摘要生成为空，已取消交接并保留原会话。',
        }
      }
      if (summaryText.length > 16_000) {
        summaryText = `${summaryText.slice(0, 16_000)}…`
      }

      const handoffBlock = [
        `# Compacted Context Handoff (from session ${sessionId})`,
        '',
        summaryText,
      ].join('\n')

      const nextTitle = session.title
        ? session.title.includes('（压缩续接）')
          ? session.title
          : `${session.title}（压缩续接）`
        : undefined
      const effectiveOnAsk =
        session.onAsk ?? options?.sessionPolicyRegistry?.getSessionBinding(sessionId)?.onAsk
      const created = await acpService.createSession({
        driverId: session.driverId,
        cwd: session.cwd!,
        ...(session.additionalDirectories && session.additionalDirectories.length > 0
          ? { additionalDirectories: [...session.additionalDirectories] }
          : {}),
        ...(session.mcpServerNames && session.mcpServerNames.length > 0
          ? { mcpServerNames: [...session.mcpServerNames] }
          : {}),
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(session.roleId ? { roleId: session.roleId } : {}),
        ...(effectiveOnAsk ? { onAsk: effectiveOnAsk } : {}),
        ...(session.driverId === 'agy' ? { systemPromptAppend: handoffBlock } : {}),
        ...(typeof session.isWorktree === 'boolean' ? { isWorktree: session.isWorktree } : {}),
        ...(session.mainRepoRoot ? { mainRepoRoot: session.mainRepoRoot } : {}),
        ...(session.branch ? { branch: session.branch } : {}),
      })

      const rollbackReplacementSession = async (): Promise<void> => {
        if (typeof acpService.deleteSession === 'function') {
          await acpService.deleteSession(created.sessionId, { force: true }).catch(() => {})
        } else if (typeof acpService.archiveSession === 'function') {
          await acpService.archiveSession(created.sessionId, { force: true }).catch(() => {})
        }
      }

      if (session.permissionMode && !session.roleId) {
        await acpService.setPermissionMode(created.sessionId, session.permissionMode).catch(() => {})
      }
      if (session.model || session.thoughtLevel) {
        await applyAcpConfig({
          sessionId: created.sessionId,
          ...(session.model ? { model: session.model } : {}),
          ...(session.thoughtLevel ? { reasoningEffort: session.thoughtLevel } : {}),
        }).catch(() => {})
      }

      if (session.driverId !== 'agy') {
        const onSeedAbort = (): void => {
          try {
            void acpService.cancelSession?.(created.sessionId)
          } catch {
            // Best-effort cancellation.
          }
        }
        signal?.addEventListener('abort', onSeedAbort, { once: true })
        let seedFailureReason: string | undefined
        try {
          const seedResult = await acpService.sendPrompt({
            sessionId: created.sessionId,
            text: `以下是上一会话压缩交接的上下文摘要，请记住这些背景信息，仅简要确认已接收并等待后续指令：\n\n${handoffBlock}`,
            ...(signal ? { signal } : {}),
          })
          if (signal?.aborted || isFailureStopReason(seedResult?.stopReason)) {
            seedFailureReason = signal?.aborted
              ? 'cancelled'
              : (seedResult?.stopReason ?? 'error')
          }
        } catch (err) {
          seedFailureReason = err instanceof Error ? err.message : String(err)
        } finally {
          signal?.removeEventListener('abort', onSeedAbort)
        }
        if (seedFailureReason) {
          await rollbackReplacementSession()
          return {
            outcome: 'error',
            commandName: 'compact',
            message: `新会话上下文交接注入失败，已回滚新会话并保留原会话：${seedFailureReason}`,
          }
        }
      } else if (signal?.aborted) {
        await rollbackReplacementSession()
        return {
          outcome: 'error',
          commandName: 'compact',
          message: '上下文压缩已取消，已回滚新会话并保留原会话。',
        }
      }

      acpService.recordCompactionSummary?.(sessionId, summaryText)
      acpService.recordCompactionSummary?.(created.sessionId, summaryText)

      if (typeof acpService.archiveSession === 'function') {
        await acpService.archiveSession(sessionId, { force: true }).catch(() => {})
      }

      const latestNew = acpService.getSessionSummary(created.sessionId) ?? created
      const statePatch: SlashCommandStatePatch = {
        ...(latestNew.permissionMode ? { permissionMode: latestNew.permissionMode } : {}),
        ...(latestNew.model ? { model: latestNew.model } : {}),
        ...(latestNew.thoughtLevel ? { reasoningEffort: latestNew.thoughtLevel } : {}),
      }

      return {
        outcome: 'dispatched',
        commandName: 'compact',
        message: '已通过 Metis 摘要交接完成上下文压缩，并切换到新会话。',
        ...(Object.keys(statePatch).length > 0 ? { statePatch } : {}),
        sessionId: created.sessionId,
        previousSessionId: sessionId,
        compactedSummary: summaryText,
      }
    },
  }
}

// ---------------------------------------------------------------------------
// MetisHostRuntime: Unified Strategy Hub
// ---------------------------------------------------------------------------

export interface HostDelegationServiceLike {
  callTool?: unknown
  forgetSession?(sessionId: string): void
  pauseParentAutoWakeup?(
    parentSessionId: string,
    reason?: 'user_cancelled',
  ): void
  drainPendingUpdatesForHumanTurn?(
    parentSessionId: string,
  ): Promise<DelegationPiggybackUpdates | null>
}

export interface MetisHostRuntimeOptions {
  /** Shared session event bus for long-poll wakeup across all hosted engines. */
  readonly eventBus?: SessionEventBus
  /** Coalesce micro-batch window in ms for long-poll wakeup (default: `40`). */
  readonly coalesceMs?: number
  /** Optional host-local MCP catalog provider for sanitized catalog listing. */
  readonly mcpCatalogProvider?: HostMcpCatalogProvider
  /** Optional Phase 2A role & permission baseline registry. */
  readonly roleRegistry?: MetisRoleRegistry
  /** Optional server-owned per-session policy & grants registry. */
  readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  /** Optional Phase 2B host shell & direnv settings store. */
  readonly envSettingsStore?: EnvSettingsStore
  /** Optional Phase 2B host project environment & shell resolver. */
  readonly projectEnvResolver?: ProjectEnvResolver
  /** Optional Phase 2B internal capability bridge for invalidating approval tickets on policy changes. */
  readonly internalCapabilityBridge?: InternalCapabilityBridge
  /** Optional Phase 2C host-owned session file artifact store (`<METIS_HOME>/artifacts/`). */
  readonly fileArtifactStore?: MetisFileArtifactStore
  /** Optional Phase 2C delegation service notified to forget deleted sessions. */
  readonly delegationService?: HostDelegationServiceLike
  /** Optional host-level global default model store (`$METIS_HOME/host/default-model.json`). */
  readonly defaultModelStore?: DefaultModelStore
  /** Optional Phase 3 Fast Model configuration store (`$METIS_HOME/host/fast-model.json`). */
  readonly fastModelStore?: FastModelStore
  /** Optional Phase 3 Fast Decision service (L1-Decision & L1-Ask). */
  readonly fastDecisionService?: FastDecisionPort
  /** Optional Work OS session execution context & atomic bind bridge. */
  readonly workSessionBridge?: WorkSessionExecutionBridge
  /** Optional unified Metis Agent Skills registry. */
  readonly skillRegistry?: MetisSkillRegistry
  /** Optional unified Metis Agent Skills package manager (install / update / local discovery / LLM audit). */
  readonly skillPackageManager?: MetisSkillPackageManager
  /** Optional host terminal service used for trusted skill inline command evaluation. */
  readonly terminalService?: MetisTerminalService
  /** Optional lazy lister of host credential store reference identifiers (keys only, never values). */
  readonly listAvailableCredentialRefs?: () =>
    | Promise<readonly string[] | undefined>
    | readonly string[]
    | undefined
  /** Optional Metis state root (`METIS_HOME`) used for internal control-path & sidecar isolation. */
  readonly metisHome?: string
}

function mapRoleSandboxToDshPermissionMode(role: MetisRoleSpec): HostPermissionMode {
  return deriveCompatPermissionModeFromRole(role)
}

function clampPermissionModeForRole(
  requested: HostPermissionMode | undefined,
  role: MetisRoleSpec | undefined,
): HostPermissionMode | undefined {
  if (!role) return requested
  const sandbox = role.permissions.sandbox
  if (sandbox === 'read-only') {
    return 'plan'
  }
  if (sandbox === 'workspace-write') {
    if (!requested || requested === 'full-access') {
      return mapRoleSandboxToDshPermissionMode(role)
    }
    return requested
  }
  return requested ?? mapRoleSandboxToDshPermissionMode(role)
}

function resolveDshAgentTools(agent: DshAgentLike): DshAgentToolsLike | undefined {
  if (agent.tools && typeof agent.tools === 'object') return agent.tools
  if (agent.ctx?.tools && typeof agent.ctx.tools === 'object') return agent.ctx.tools
  if (typeof agent.ctx?.get === 'function') {
    try {
      const fromCtx = agent.ctx.get('tools')
      if (fromCtx && typeof fromCtx === 'object') return fromCtx as DshAgentToolsLike
    } catch {
      // Ignore lookup failures.
    }
  }
  if (typeof agent.get === 'function') {
    try {
      const fromAgent = agent.get('tools')
      if (fromAgent && typeof fromAgent === 'object') return fromAgent as DshAgentToolsLike
    } catch {
      // Ignore lookup failures.
    }
  }
  return undefined
}

function collectDshToolNames(items: readonly unknown[]): Set<string> {
  const names = new Set<string>()
  for (const item of items) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) names.add(t)
    } else if (isRecord(item)) {
      const name = optStr(item.name)
      if (name) names.add(name)
    }
  }
  return names
}

const METIS_AGENT_BASE_POLICY_MANAGED_SYMBOL = Symbol.for('metis.agentBase.policyManaged')

function reconcileLiveDshAgentDeniedTools(
  agent: DshAgentLike,
  sessionId: string,
  sessionPolicyRegistry: MetisSessionPolicyRegistry,
): void {
  // When `@metis/agent-base` is active on this agent, its `onPolicyChanged` hook
  // already disposes and re-registers `restrict`, native Work/delegation/config
  // tools, and scoped prompt sections synchronously inside `bindSessionRole`.
  if (Reflect.get(agent, METIS_AGENT_BASE_POLICY_MANAGED_SYMBOL) === true) {
    return
  }
  const provider = sessionPolicyRegistry.asAgentBaseProvider()
  const isSidecar = provider.getSessionOrigin?.(sessionId) === 'sidecar'
  const deniedRaw = provider.getDeniedToolNames(sessionId)
  if (!isSidecar && (!deniedRaw || deniedRaw.length === 0)) return

  const agentTools = resolveDshAgentTools(agent)
  if (typeof agentTools?.restrict !== 'function') return

  const candidates: string[] = []
  const seen = new Set<string>()
  for (const raw of deniedRaw ?? []) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === 'run_code' || seen.has(trimmed)) continue
    seen.add(trimmed)
    candidates.push(trimmed)
  }

  let restrictable: ReadonlySet<string> | undefined
  if (typeof agentTools.view === 'function') {
    try {
      const view = agentTools.view(agent)
      if (view?.restrictableNames !== undefined && typeof view.restrictableNames !== 'string') {
        const set = new Set<string>()
        for (const entry of view.restrictableNames) {
          const t = typeof entry === 'string' ? entry.trim() : ''
          if (t) set.add(t)
        }
        restrictable = set
      } else if (view?.visible && typeof view.visible.keys === 'function') {
        restrictable = collectDshToolNames([...view.visible.keys()])
      }
    } catch {
      // Fall through to public inspection methods.
    }
  }
  if (!restrictable && typeof agentTools.definitions === 'function') {
    try {
      let defs = agentTools.definitions()
      if (Array.isArray(defs) && defs.length === 0 && agentTools.definitions.length > 0) {
        const scoped = agentTools.definitions(agent)
        if (Array.isArray(scoped) && scoped.length > 0) defs = scoped
      }
      if (Array.isArray(defs)) restrictable = collectDshToolNames(defs)
    } catch {
      // Ignore.
    }
  }
  if (!restrictable && typeof agentTools.schemas === 'function') {
    try {
      const schemas = agentTools.schemas()
      if (Array.isArray(schemas)) restrictable = collectDshToolNames(schemas)
    } catch {
      // Ignore.
    }
  }
  if (!restrictable && typeof agentTools.list === 'function') {
    try {
      const listed = agentTools.list()
      if (Array.isArray(listed)) restrictable = collectDshToolNames(listed)
    } catch {
      // Ignore.
    }
  }

  if (isSidecar && restrictable) {
    for (const name of restrictable) {
      if (name !== 'run_code' && !seen.has(name)) {
        seen.add(name)
        candidates.push(name)
      }
    }
  }
  if (candidates.length === 0) return

  const validDenied = restrictable
    ? candidates.filter((name) => restrictable.has(name))
    : typeof agentTools.get === 'function'
      ? candidates.filter((name) => {
          try {
            return agentTools.get!(name) !== undefined
          } catch {
            return false
          }
        })
      : candidates

  if (validDenied.length === 0) return
  try {
    agentTools.restrict({ deny: validDenied })
  } catch {
    // Best-effort live reconciliation; dynamic runtime permission guard still enforces policy.
  }
}

function mergeSessionArtifactsLists(
  primary: readonly MetisSessionArtifact[] | undefined,
  secondary: readonly MetisSessionArtifact[] | undefined,
): readonly MetisSessionArtifact[] | undefined {
  if ((!primary || primary.length === 0) && (!secondary || secondary.length === 0)) {
    return undefined
  }
  const byId = new Map<string, MetisSessionArtifact>()
  for (const item of primary ?? []) {
    byId.set(item.id, item)
  }
  for (const item of secondary ?? []) {
    byId.set(item.id, item)
  }
  return [...byId.values()].sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
    return a.id.localeCompare(b.id)
  })
}

function mergeSubagentChildrenLists(
  nativeChildren: readonly HostSubagentChildSummary[] | undefined,
  sessionPolicyRegistry?: MetisSessionPolicyRegistry,
  roleRegistry?: MetisRoleRegistry,
  parentSessionId?: string,
): readonly HostSubagentChildSummary[] | undefined {
  const persistedChildren =
    sessionPolicyRegistry && parentSessionId
      ? sessionPolicyRegistry.listChildSessions(parentSessionId)
      : []
  if (
    (!nativeChildren || nativeChildren.length === 0) &&
    persistedChildren.length === 0
  ) {
    return nativeChildren
  }

  const byId = new Map<string, HostSubagentChildSummary>()
  for (const child of nativeChildren ?? []) {
    const binding = sessionPolicyRegistry?.getSessionBinding(child.id)
    const childRoleId = child.roleId ?? binding?.roleId ?? binding?.delegatedRoleId
    const childRoleName =
      child.roleName ?? (childRoleId && roleRegistry ? roleRegistry.getRole(childRoleId)?.name : undefined)
    const childDepth = child.delegationDepth ?? binding?.delegationDepth
    const childOnAsk = child.onAsk ?? binding?.onAsk
    byId.set(child.id, {
      ...child,
      ...(childDepth !== undefined ? { delegationDepth: childDepth } : {}),
      ...(childRoleId ? { roleId: childRoleId } : {}),
      ...(childRoleName ? { roleName: childRoleName } : {}),
      ...(childOnAsk ? { onAsk: childOnAsk } : {}),
    })
  }

  for (const meta of persistedChildren) {
    if (byId.has(meta.sessionId)) continue
    const childBinding = sessionPolicyRegistry?.getSessionBinding(meta.sessionId)
    const childRoleName = roleRegistry?.getRole(meta.roleId)?.name
    byId.set(meta.sessionId, {
      id: meta.sessionId,
      mode: meta.subagentMode ?? 'one-shot',
      ...(meta.subagentLabel ? { label: meta.subagentLabel } : {}),
      ...(meta.subagentName ? { name: meta.subagentName } : {}),
      ...(meta.delegationDepth !== undefined ? { delegationDepth: meta.delegationDepth } : {}),
      ...(meta.roleId ? { roleId: meta.roleId } : {}),
      ...(childRoleName ? { roleName: childRoleName } : {}),
      ...(childBinding?.onAsk ? { onAsk: childBinding.onAsk } : {}),
    })
  }

  return [...byId.values()]
}

export interface SidecarIsolationOverlayOptions {
  readonly metisHome?: string
}

/**
 * Defense-in-depth predicate determining whether a session is an ephemeral
 * read-only `sidecar` session that must never leak into user session lists.
 */
export function isSidecarSessionSummary(
  summary: HostSessionSummary,
  opts?: {
    readonly binding?: SessionPolicyBinding
    readonly metisHome?: string
  },
): boolean {
  const binding = opts?.binding
  if (summary.origin === 'sidecar' || binding?.origin === 'sidecar') {
    return true
  }
  const isSubagent =
    summary.origin === 'subagent' ||
    binding?.origin === 'subagent' ||
    Boolean(optStr(summary.parentSessionId)) ||
    Boolean(optStr(binding?.parentSessionId))
  if (isSubagent) {
    return false
  }
  const candidateCwd = optStr(summary.cwd) ?? optStr(binding?.cwd)
  if (candidateCwd && isMetisWorkSidecarPath(candidateCwd, opts?.metisHome)) {
    return true
  }
  return false
}

function overlaySessionPolicySummary(
  summary: HostSessionSummary,
  sessionPolicyRegistry?: MetisSessionPolicyRegistry,
  roleRegistry?: MetisRoleRegistry,
  extraArtifacts?: readonly MetisSessionArtifact[],
  sidecarIsolationOpts?: SidecarIsolationOverlayOptions,
  workSessionBridge?: WorkSessionExecutionBridge,
): HostSessionSummary {
  const binding = sessionPolicyRegistry?.getSessionBinding(summary.sessionId)
  const grants = sessionPolicyRegistry?.listGrants(summary.sessionId) ?? []
  const roleId = summary.roleId ?? binding?.roleId ?? binding?.delegatedRoleId
  const roleName =
    summary.roleName ?? (roleId && roleRegistry ? roleRegistry.getRole(roleId)?.name : undefined)
  const onAsk = summary.onAsk ?? binding?.onAsk
  const effectiveGrants =
    summary.sessionGrants && summary.sessionGrants.length > 0
      ? summary.sessionGrants
      : grants.length > 0
        ? grants
        : undefined
  const isSidecar = isSidecarSessionSummary(summary, {
    binding,
    metisHome: sidecarIsolationOpts?.metisHome ?? sessionPolicyRegistry?.metisHome,
  })
  const origin: HostSessionOrigin | undefined =
    summary.origin === 'subagent' || binding?.origin === 'subagent'
      ? 'subagent'
      : isSidecar
        ? 'sidecar'
        : summary.origin
  const parentSessionId = binding?.parentSessionId ?? summary.parentSessionId
  const subagentMode = summary.subagentMode ?? binding?.subagentMode
  const subagentSource: HostSessionSubagentSource | undefined =
    summary.subagentSource ??
    (origin === 'subagent' &&
    (binding?.origin === 'subagent' ||
      Boolean(binding?.parentSessionId) ||
      Boolean(binding?.delegatedRoleId))
      ? 'metis-delegation'
      : undefined)
  const subagentLabel = summary.subagentLabel ?? binding?.subagentLabel
  const subagentName = summary.subagentName ?? binding?.subagentName
  const delegationDepth = summary.delegationDepth ?? binding?.delegationDepth
  const subagentChildren = mergeSubagentChildrenLists(
    summary.subagentChildren,
    sessionPolicyRegistry,
    roleRegistry,
    summary.sessionId,
  )
  const mergedArtifacts =
    extraArtifacts && extraArtifacts.length > 0
      ? mergeSessionArtifactsLists(summary.artifacts, extraArtifacts)
      : summary.artifacts
  const artifactCount =
    mergedArtifacts !== undefined ? mergedArtifacts.length : summary.artifactCount
  const resolvedWorkId = isSidecar ? undefined : (summary.workId ?? binding?.workId)
  const deliveryCursor = sessionPolicyRegistry?.getWorkDeliveryCursor(summary.sessionId)
  const workContextMeta =
    !isSidecar && workSessionBridge
      ? workSessionBridge.resolveSessionWorkContextMeta({
          sessionId: summary.sessionId,
          ...(resolvedWorkId ? { workId: resolvedWorkId } : {}),
          ...(roleId ? { roleId } : {}),
          ...(deliveryCursor ? { cursor: deliveryCursor } : {}),
        })
      : summary.workContextMeta
  const workId = resolvedWorkId ?? workContextMeta?.workId

  if (
    roleId === summary.roleId &&
    roleName === summary.roleName &&
    onAsk === summary.onAsk &&
    effectiveGrants === summary.sessionGrants &&
    origin === summary.origin &&
    parentSessionId === summary.parentSessionId &&
    subagentMode === summary.subagentMode &&
    subagentSource === summary.subagentSource &&
    subagentLabel === summary.subagentLabel &&
    subagentName === summary.subagentName &&
    delegationDepth === summary.delegationDepth &&
    subagentChildren === summary.subagentChildren &&
    mergedArtifacts === summary.artifacts &&
    artifactCount === summary.artifactCount &&
    workId === summary.workId &&
    workContextMeta === summary.workContextMeta
  ) {
    return summary
  }
  return {
    ...summary,
    ...(roleId ? { roleId } : {}),
    ...(roleName ? { roleName } : {}),
    ...(onAsk ? { onAsk } : {}),
    ...(effectiveGrants ? { sessionGrants: effectiveGrants } : {}),
    ...(origin ? { origin } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentSource ? { subagentSource } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(delegationDepth !== undefined ? { delegationDepth } : {}),
    ...(subagentChildren && subagentChildren.length > 0 ? { subagentChildren } : {}),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
    ...(mergedArtifacts !== undefined ? { artifacts: mergedArtifacts } : {}),
    ...(workId ? { workId } : {}),
    ...(workContextMeta ? { workContextMeta } : {}),
  }
}

export class MetisHostRuntime {
  private readonly runtimes: HostEngineRuntime[]
  private readonly explicitEventBus?: SessionEventBus
  private readonly coalesceMs: number
  private readonly mcpCatalogProvider?: HostMcpCatalogProvider
  private readonly roleRegistry?: MetisRoleRegistry
  private readonly sessionPolicyRegistry?: MetisSessionPolicyRegistry
  private readonly envSettingsStore?: EnvSettingsStore
  private readonly projectEnvResolver?: ProjectEnvResolver
  private readonly internalCapabilityBridge?: InternalCapabilityBridge
  private readonly fileArtifactStore?: MetisFileArtifactStore
  private readonly defaultModelStore?: DefaultModelStore
  private readonly fastModelStore?: FastModelStore
  private readonly listAvailableCredentialRefs?: () =>
    | Promise<readonly string[] | undefined>
    | readonly string[]
    | undefined
  private readonly metisHome?: string
  private delegationService?: HostDelegationServiceLike
  private fastDecisionService?: FastDecisionPort
  private workSessionBridge?: WorkSessionExecutionBridge
  private skillRegistry?: MetisSkillRegistry
  private skillPackageManager?: MetisSkillPackageManager
  private terminalService?: MetisTerminalService
  private readonly deliveredSkillsCatalogDigestBySession = new Map<string, string>()

  constructor(
    runtimes: readonly HostEngineRuntime[] = [],
    options: MetisHostRuntimeOptions = {},
  ) {
    this.runtimes = [...runtimes]
    this.explicitEventBus = options.eventBus
    this.coalesceMs =
      typeof options.coalesceMs === 'number' &&
      Number.isFinite(options.coalesceMs) &&
      options.coalesceMs >= 0
        ? Math.floor(options.coalesceMs)
        : DEFAULT_SESSION_EVENT_COALESCE_MS
    this.mcpCatalogProvider = options.mcpCatalogProvider
    this.roleRegistry = options.roleRegistry
    this.sessionPolicyRegistry = options.sessionPolicyRegistry
    this.envSettingsStore = options.envSettingsStore
    this.projectEnvResolver = options.projectEnvResolver
    this.internalCapabilityBridge = options.internalCapabilityBridge
    this.fileArtifactStore = options.fileArtifactStore
    this.fastModelStore = options.fastModelStore
    this.listAvailableCredentialRefs = options.listAvailableCredentialRefs
    this.metisHome = options.metisHome ?? options.sessionPolicyRegistry?.metisHome
    this.defaultModelStore =
      options.defaultModelStore ??
      (this.metisHome ? new DefaultModelStore({ metisHome: this.metisHome }) : undefined)
    this.delegationService = options.delegationService
    this.fastDecisionService = options.fastDecisionService
    this.workSessionBridge = options.workSessionBridge
    this.skillRegistry = options.skillRegistry
    this.skillPackageManager = options.skillPackageManager
    this.terminalService = options.terminalService
  }

  /** Late-bind the Work OS session execution context bridge after WorkService construction. */
  setWorkSessionBridge(bridge?: WorkSessionExecutionBridge): void {
    this.workSessionBridge = bridge
  }

  /** Late-bind the unified Metis Agent Skills registry. */
  setSkillRegistry(registry?: MetisSkillRegistry): void {
    this.skillRegistry = registry
    this.deliveredSkillsCatalogDigestBySession.clear()
  }

  /** Late-bind the unified Metis Agent Skills package manager. */
  setSkillPackageManager(manager?: MetisSkillPackageManager): void {
    this.skillPackageManager = manager
  }

  /** Invalidate cached per-session `<available_skills>` SHA-256 delivery digests after any skill mutation. */
  invalidateSkillsCatalogCache(sessionId?: string): void {
    if (sessionId) {
      this.deliveredSkillsCatalogDigestBySession.delete(sessionId)
    } else {
      this.deliveredSkillsCatalogDigestBySession.clear()
    }
  }

  private resolveSessionRoleAndCwd(
    sessionId?: string,
    explicitCwd?: string,
  ): {
    readonly roleId?: string
    readonly roleArchetype?: string
    readonly cwd?: string
    readonly origin?: HostSessionOrigin
  } {
    const binding = sessionId ? this.sessionPolicyRegistry?.getSessionBinding(sessionId) : undefined
    const role = binding?.roleId ? this.roleRegistry?.getRole(binding.roleId) : undefined
    const effectiveRole =
      role ??
      (this.roleRegistry
        ? this.roleRegistry.getRole(this.roleRegistry.getDefaultRoleId())
        : undefined)
    return {
      ...(effectiveRole ? { roleId: effectiveRole.id, roleArchetype: resolveMetisRoleArchetype(effectiveRole) } : binding?.roleId ? { roleId: binding.roleId } : {}),
      ...(explicitCwd ?? binding?.cwd ? { cwd: explicitCwd ?? binding?.cwd } : {}),
      ...(binding?.origin ? { origin: binding.origin } : {}),
    }
  }

  private prepareSkillsCatalogExecutionContext(
    sessionId: string,
  ): { readonly wireText: string; readonly rollback: () => void } | null {
    if (!this.skillRegistry) return null
    const binding = this.sessionPolicyRegistry?.getSessionBinding(sessionId)
    if (this.sessionPolicyRegistry?.isSidecarBinding(binding) || binding?.origin === 'sidecar') {
      return null
    }
    const ctx = this.resolveSessionRoleAndCwd(sessionId)
    const listed = this.skillRegistry.listSkills({
      cwd: ctx.cwd,
      roleId: ctx.roleId,
      roleArchetype: ctx.roleArchetype,
      includeDisabled: false,
      origin: ctx.origin,
    })
    const modelSkills = listed.skills.filter((s) => s.invocation.modelInvocable !== false)
    const prevDigest = this.deliveredSkillsCatalogDigestBySession.get(sessionId)
    if (modelSkills.length === 0 && !prevDigest) {
      return null
    }
    if (prevDigest === listed.catalogDigest) {
      return null
    }
    const xml = formatAvailableSkillsXml(modelSkills)
    const body =
      xml.length > 0
        ? xml
        : '<available_skills><!-- No skills currently enabled for this role --></available_skills>'
    const wireText = formatExecutionContextEnvelope({
      kind: 'skills_catalog',
      ...(ctx.roleId ? { role: ctx.roleId } : {}),
      body,
    })
    this.deliveredSkillsCatalogDigestBySession.set(sessionId, listed.catalogDigest)
    return {
      wireText,
      rollback: () => {
        if (prevDigest !== undefined) {
          this.deliveredSkillsCatalogDigestBySession.set(sessionId, prevDigest)
        } else {
          this.deliveredSkillsCatalogDigestBySession.delete(sessionId)
        }
      },
    }
  }

  private getSidecarIsolationOverlayOptions(): SidecarIsolationOverlayOptions {
    return {
      ...(this.metisHome ? { metisHome: this.metisHome } : {}),
    }
  }

  /**
   * Lazily sweep stale ephemeral `origin === 'sidecar'` sessions from previous runs.
   * Zero-side-effect invariant: returns immediately without touching disk or waking
   * runtimes if neither `$METIS_HOME/work/sidecar` nor persisted session metadata exists.
   */
  async sweepStaleSidecarSessions(): Promise<number> {
    const sidecarDirExists =
      this.metisHome !== undefined && existsSync(resolveMetisWorkSidecarDir(this.metisHome))
    const hasPersistedMeta = this.sessionPolicyRegistry?.hasPersistedMetaFile() === true
    if (!sidecarDirExists && !hasPersistedMeta) {
      return 0
    }
    const ids = new Set<string>(this.sessionPolicyRegistry?.listSidecarSessionIds() ?? [])
    if (sidecarDirExists) {
      try {
        const listed = await this.listSessions({ includeSidecar: true })
        for (const summary of listed.sessions) {
          if (summary.origin === 'sidecar') {
            ids.add(summary.sessionId)
          }
        }
      } catch {
        // Best-effort sweep only.
      }
    }
    let swept = 0
    for (const sessionId of ids) {
      try {
        await this.deleteSession({ sessionId, force: true })
        if (!this.sessionPolicyRegistry?.isSessionDeleted(sessionId)) {
          this.sessionPolicyRegistry?.unbindSession(sessionId)
        }
        swept += 1
      } catch {
        // Built-in DSH runtime rejects hard delete (`UNSUPPORTED_OPERATION`); fall back to
        // archiving with `stopActivity: true` and unbinding persisted session metadata.
        let archived = false
        try {
          await this.archiveSession({ sessionId, stopActivity: true })
          archived = true
        } catch {
          // Best-effort archive fallback only.
        }
        this.sessionPolicyRegistry?.unbindSession(sessionId)
        if (archived) {
          swept += 1
        }
      }
    }
    return swept
  }

  setDelegationService(delegationService: HostDelegationServiceLike | undefined): void {
    this.delegationService = delegationService
  }

  setFastDecisionService(service: FastDecisionPort | undefined): void {
    this.fastDecisionService = service
  }

  private async resolveAvailableCredentialRefs(): Promise<readonly string[] | undefined> {
    if (!this.listAvailableCredentialRefs) return undefined
    try {
      const refs = await this.listAvailableCredentialRefs()
      if (!Array.isArray(refs)) return undefined
      const seen = new Set<string>()
      const out: string[] = []
      for (const raw of refs) {
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        out.push(trimmed)
      }
      out.sort((a, b) => a.localeCompare(b))
      return out
    } catch {
      return undefined
    }
  }

  getDefaultModelConfig(): HostDefaultModelResponse {
    const config = this.defaultModelStore?.getConfig() ?? {
      schemaVersion: 1 as const,
      defaultModel: null,
    }
    return {
      ok: true,
      defaultModel: config.defaultModel,
      ...(config.updatedAtMs !== undefined ? { updatedAtMs: config.updatedAtMs } : {}),
    }
  }

  saveDefaultModelConfig(
    req: HostDefaultModelUpdateRequest | unknown,
  ): HostDefaultModelResponse {
    let parsed: HostDefaultModelUpdateRequest
    try {
      parsed = parseHostDefaultModelUpdateRequest(req)
    } catch (err) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        err instanceof Error ? err.message : String(err),
      )
    }
    if (!this.defaultModelStore) {
      throw new HostRuntimeError(
        503,
        'RUNTIME_UNAVAILABLE',
        'Default model configuration store is not configured on this host',
      )
    }
    try {
      const saved = this.defaultModelStore.saveDefaultModel(parsed.defaultModel)
      return {
        ok: true,
        defaultModel: saved.defaultModel,
        ...(saved.updatedAtMs !== undefined ? { updatedAtMs: saved.updatedAtMs } : {}),
      }
    } catch (err) {
      if (err instanceof DefaultModelValidationError) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', err.message)
      }
      throw err
    }
  }

  async getFastModelConfig(): Promise<FastModelConfigResponse> {
    const config = this.fastDecisionService
      ? this.fastDecisionService.getConfig()
      : this.fastModelStore
        ? this.fastModelStore.getConfig()
        : createDefaultFastModelConfig()
    const status = this.fastDecisionService
      ? this.fastDecisionService.getStatus()
      : {
          decision: {
            tier: config.decision.tier,
            configured: config.decision.tier !== 'off',
          },
          ask: {
            tier: config.ask.tier,
            configured: config.ask.tier !== 'off',
          },
        }
    const availableCredentialRefs = await this.resolveAvailableCredentialRefs()
    return {
      ok: true,
      config,
      status,
      ...(availableCredentialRefs !== undefined ? { availableCredentialRefs } : {}),
    }
  }

  async saveFastModelConfig(
    patch: FastModelConfigUpdateRequest | unknown,
  ): Promise<FastModelConfigResponse> {
    const saved = this.fastDecisionService
      ? this.fastDecisionService.saveConfig(patch)
      : this.fastModelStore
        ? this.fastModelStore.saveConfig(patch)
        : (() => {
            throw new FastDecisionError(
              503,
              'ERR_FAST_MODEL_UNAVAILABLE',
              'Fast model configuration store is not configured on this host',
            )
          })()
    const status = this.fastDecisionService
      ? this.fastDecisionService.getStatus()
      : {
          decision: {
            tier: saved.decision.tier,
            configured: saved.decision.tier !== 'off',
          },
          ask: {
            tier: saved.ask.tier,
            configured: saved.ask.tier !== 'off',
          },
        }
    const availableCredentialRefs = await this.resolveAvailableCredentialRefs()
    return {
      ok: true,
      config: saved,
      status,
      ...(availableCredentialRefs !== undefined ? { availableCredentialRefs } : {}),
    }
  }

  async suggestFastSlots(
    req: FastSlotsRequest | unknown,
    signal?: AbortSignal,
  ): Promise<FastSlotsResponse> {
    if (!this.fastDecisionService) {
      throw new FastDecisionError(
        503,
        'ERR_FAST_MODEL_UNAVAILABLE',
        'Fast slot suggestion service is not configured on this host',
      )
    }
    const normalized = parseFastSlotsRequest(req)
    return this.fastDecisionService.suggestFastSlots(normalized, signal)
  }

  private requireEnvSettingsService(): {
    readonly store: EnvSettingsStore
    readonly resolver: ProjectEnvResolver
  } {
    if (!this.envSettingsStore || !this.projectEnvResolver) {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', '环境与 Shell 设置服务不可用')
    }
    return {
      store: this.envSettingsStore,
      resolver: this.projectEnvResolver,
    }
  }

  async getEnvSettings(cwd?: string): Promise<MetisEnvSettingsResponse> {
    const { resolver } = this.requireEnvSettingsService()
    return resolver.getStatus(optStr(cwd))
  }

  async updateEnvSettings(
    patch: MetisUpdateEnvSettingsRequest | unknown,
    cwd?: string,
  ): Promise<MetisEnvSettingsResponse> {
    const { store, resolver } = this.requireEnvSettingsService()
    let validated: MetisUpdateEnvSettingsRequest
    try {
      validated = parseMetisUpdateEnvSettingsRequest(patch)
      mergeMetisEnvSettings(store.getSettings(), validated)
    } catch (error) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        error instanceof Error ? error.message : 'Invalid env settings patch',
      )
    }
    store.saveSettings(validated)
    return resolver.getStatus(optStr(cwd))
  }

  private requireRoleRegistry(): MetisRoleRegistry {
    if (!this.roleRegistry) {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', '角色注册服务不可用')
    }
    return this.roleRegistry
  }

  private requireSessionPolicyRegistry(): MetisSessionPolicyRegistry {
    if (!this.sessionPolicyRegistry) {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', '会话策略与授权服务不可用')
    }
    return this.sessionPolicyRegistry
  }

  listRoles(): { readonly roles: readonly MetisRoleSpec[] } {
    return { roles: this.requireRoleRegistry().listRoles() }
  }

  getRole(id: string): { readonly role: MetisRoleSpec; readonly markdown: string } {
    const registry = this.requireRoleRegistry()
    if (!isValidRoleId(id)) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', `Invalid role id: ${id}`)
    }
    const found = registry.getRoleMarkdown(id)
    if (!found) {
      throw new HostRuntimeError(404, 'NOT_FOUND', `Unknown role: ${id}`)
    }
    return found
  }

  saveRole(input: {
    readonly spec?: unknown
    readonly markdown?: unknown
    readonly patch?: unknown
  }): { readonly role: MetisRoleSpec; readonly markdown: string } {
    const result = this.requireRoleRegistry().saveRole(input)
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return result
  }

  deleteRole(id: string): {
    readonly deleted: true
    readonly id: string
    readonly revertedToBuiltin: boolean
  } {
    const result = this.requireRoleRegistry().deleteRole(id)
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return result
  }

  getPermissionsBaseline(): { readonly baseline: MetisGlobalPermissionBaseline } {
    return { baseline: this.requireRoleRegistry().getGlobalBaseline() }
  }

  savePermissionsBaseline(baseline: unknown): {
    readonly baseline: MetisGlobalPermissionBaseline
  } {
    const saved = this.requireRoleRegistry().saveGlobalBaseline(baseline)
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return { baseline: saved }
  }

  private requireSkillRegistry(): MetisSkillRegistry {
    if (!this.skillRegistry) {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', '技能注册服务不可用')
    }
    return this.skillRegistry
  }

  private requireSkillPackageManager(): MetisSkillPackageManager {
    if (!this.skillPackageManager) {
      throw new HostRuntimeError(503, 'RUNTIME_UNAVAILABLE', '技能包管理服务不可用')
    }
    return this.skillPackageManager
  }

  listSkills(query: {
    readonly cwd?: string
    readonly roleId?: string
    readonly includeDisabled?: boolean
  } = {}): RuntimeSkillsListResponse {
    const registry = this.requireSkillRegistry()
    const roleId = optStr(query.roleId)
    const roleSpec = roleId ? this.roleRegistry?.getRole(roleId) : undefined
    const roleArchetype = roleSpec ? resolveMetisRoleArchetype(roleSpec) : undefined
    const listed = registry.listSkills({
      ...(optStr(query.cwd) ? { cwd: optStr(query.cwd) } : {}),
      ...(roleId ? { roleId } : {}),
      ...(roleArchetype ? { roleArchetype } : {}),
      includeDisabled: query.includeDisabled ?? true,
    })
    return {
      ok: true,
      skills: listed.skills,
      shadowed: listed.shadowed,
      diagnostics: listed.diagnostics,
      catalogDigest: listed.catalogDigest,
    }
  }

  getSkill(query: { readonly name: string; readonly cwd?: string }): RuntimeSkillGetResponse {
    const registry = this.requireSkillRegistry()
    const detail = registry.getSkill(query.name, {
      ...(optStr(query.cwd) ? { cwd: optStr(query.cwd) } : {}),
      includeDisabled: true,
    })
    if (!detail) {
      throw new HostRuntimeError(404, 'NOT_FOUND', `Unknown skill: ${query.name}`)
    }
    return { ok: true, skill: detail }
  }

  mutateSkill(req: RuntimeSkillMutateRequest): RuntimeSkillMutateResponse {
    const registry = this.requireSkillRegistry()
    let skill
    switch (req.action) {
      case 'set_enabled':
        skill = registry.setSkillEnabled(req.name, req.enabled, { cwd: req.cwd })
        break
      case 'set_role_scope':
        skill = registry.setSkillRoleScope(req.name, req.allowedRoles, { cwd: req.cwd })
        break
      case 'set_trust':
        skill = registry.setSkillTrust({
          name: req.name,
          trustLevel: req.trustLevel,
          expectedContentHash: req.expectedContentHash,
          cwd: req.cwd,
        })
        break
      case 'upsert':
        skill = registry.saveUserSkill({
          name: req.name,
          content: req.content,
          ...(req.allowedRoles !== undefined ? { allowedRoles: req.allowedRoles } : {}),
          ...(req.trustCurrentVersion !== undefined
            ? { trustCurrentVersion: req.trustCurrentVersion }
            : {}),
          cwd: req.cwd,
        })
        break
    }
    this.invalidateSkillsCatalogCache()
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return { ok: true, skill }
  }

  deleteSkill(query: { readonly name: string; readonly cwd?: string }): RuntimeSkillDeleteResponse {
    const registry = this.requireSkillRegistry()
    registry.deleteUserSkill(query.name, query.cwd ? { cwd: query.cwd } : undefined)
    this.invalidateSkillsCatalogCache()
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return { ok: true, name: query.name, deleted: true }
  }

  async installSkill(
    req: RuntimeSkillInstallPreviewRequest | RuntimeSkillInstallApplyRequest,
  ): Promise<RuntimeSkillInstallPreviewResponse | RuntimeSkillInstallApplyResponse> {
    const pm = this.requireSkillPackageManager()
    if (req.phase === 'preview') {
      return pm.previewInstall(req)
    }
    const res = await pm.applyInstall(req)
    this.invalidateSkillsCatalogCache()
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return res
  }

  async checkSkillUpdates(
    req: RuntimeSkillCheckUpdatesRequest = {},
  ): Promise<RuntimeSkillCheckUpdatesResponse> {
    return this.requireSkillPackageManager().checkUpdates(req)
  }

  async updateSkill(
    req: RuntimeSkillUpdatePreviewRequest | RuntimeSkillUpdateApplyRequest,
  ): Promise<RuntimeSkillUpdatePreviewResponse | RuntimeSkillUpdateApplyResponse> {
    const pm = this.requireSkillPackageManager()
    if (req.phase === 'preview') {
      return pm.previewUpdate(req)
    }
    const res = await pm.applyUpdate(req)
    this.invalidateSkillsCatalogCache()
    this.internalCapabilityBridge?.clearAllApprovalTickets()
    return res
  }

  discoverLocalSkills(
    req: RuntimeSkillDiscoverLocalRequest = {},
  ): RuntimeSkillDiscoverLocalResponse {
    return this.requireSkillPackageManager().discoverLocalSkills(req)
  }

  async auditSkill(req: RuntimeSkillAuditRequest): Promise<RuntimeSkillAuditResponse> {
    return this.requireSkillPackageManager().auditInstalledSkill(req)
  }

  listSessionGrants(sessionId: string): {
    readonly sessionId: string
    readonly grants: readonly MetisSessionGrant[]
  } {
    return {
      sessionId,
      grants: this.requireSessionPolicyRegistry().listGrants(sessionId),
    }
  }

  addSessionGrant(
    sessionId: string,
    grant: AddSessionGrantInput,
  ): {
    readonly sessionId: string
    readonly grant: MetisSessionGrant
    readonly grants: readonly MetisSessionGrant[]
  } {
    const registry = this.requireSessionPolicyRegistry()
    try {
      const result = registry.addGrant(sessionId, grant)
      this.internalCapabilityBridge?.clearApprovalTickets(sessionId)
      this.getEventBus()?.notify(sessionId)
      return {
        sessionId,
        grant: result.grant,
        grants: result.grants,
      }
    } catch (err) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  revokeSessionGrant(
    sessionId: string,
    grantId?: string,
  ): {
    readonly sessionId: string
    readonly revoked: boolean
    readonly grants: readonly MetisSessionGrant[]
  } {
    const registry = this.requireSessionPolicyRegistry()
    const result = registry.revokeGrant(sessionId, grantId)
    if (result.revoked) {
      this.internalCapabilityBridge?.clearApprovalTickets(sessionId)
      this.getEventBus()?.notify(sessionId)
    }
    return {
      sessionId,
      revoked: result.revoked,
      grants: result.grants,
    }
  }

  getEventBus(): SessionEventBus | undefined {
    if (this.explicitEventBus) return this.explicitEventBus
    for (const runtime of this.runtimes) {
      const bus = runtime.getEventBus?.()
      if (bus) return bus
    }
    return undefined
  }

  registerRuntime(runtime: HostEngineRuntime): void {
    this.runtimes.push(runtime)
  }

  private resolveRuntimeForSession(sessionId: string): HostEngineRuntime {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    if (!runtime) {
      throw new HostRuntimeError(
        404,
        'SESSION_NOT_FOUND',
        `未找到处理会话 ${sessionId} 的运行时`,
      )
    }
    return runtime
  }

  private resolveRuntimeForProvider(provider?: string): HostEngineRuntime {
    const runtime = this.runtimes.find((candidate) => candidate.ownsProvider(provider))
    if (!runtime) {
      throw new HostRuntimeError(
        404,
        'NOT_FOUND',
        provider ? `未找到支持 provider「${provider}」的运行时` : '未找到可用运行时',
      )
    }
    return runtime
  }

  private resolveRuntimeForQuery(query: SlashCommandListQuery): HostEngineRuntime | undefined {
    if (query.sessionId) {
      return this.runtimes.find((candidate) => candidate.ownsSession(query.sessionId!))
    }
    return this.runtimes.find((candidate) => candidate.ownsProvider(query.provider))
  }

  private resolveRuntimeForEngine(engineId: string): HostEngineRuntime {
    const trimmed = engineId.trim()
    const explicit = this.runtimes.find((candidate) => candidate.ownsEngine?.(trimmed) === true)
    if (explicit) return explicit
    if (trimmed.startsWith('acp:')) {
      const acpRuntime = this.runtimes.find((candidate) => candidate.protocol === 'acp')
      if (acpRuntime) return acpRuntime
    }
    if (trimmed.toLowerCase() === 'dsh') {
      const dshRuntime = this.runtimes.find((candidate) => candidate.protocol === 'dsh')
      if (dshRuntime) return dshRuntime
    }
    throw new HostRuntimeError(404, 'ENGINE_NOT_FOUND', `未找到引擎 ${engineId}`)
  }

  private resolveRuntimeForAuthTerminal(loginSessionId: string): HostEngineRuntime {
    const owner = this.runtimes.find(
      (candidate) => candidate.hasAuthTerminalSession?.(loginSessionId) === true,
    )
    if (owner) return owner
    const fallback = this.runtimes.find(
      (candidate) =>
        typeof candidate.pollAuthTerminal === 'function' ||
        typeof candidate.writeAuthTerminal === 'function' ||
        typeof candidate.cancelAuthTerminal === 'function',
    )
    if (fallback) return fallback
    throw new HostRuntimeError(
      404,
      'AUTH_TERMINAL_NOT_FOUND',
      `Unknown auth terminal session: ${loginSessionId}`,
    )
  }

  async getEngineAuthStatus(
    query: HostEngineAuthStatusQuery,
  ): Promise<HostEngineAuthStatusResponse> {
    const runtime = this.resolveRuntimeForEngine(query.engineId)
    if (typeof runtime.getEngineAuthStatus !== 'function') {
      return {
        status: {
          engineId: query.engineId,
          supported: false,
          state: 'unknown',
          accounts: [],
          authMethods: [],
          checkedAtMs: Date.now(),
        },
      }
    }
    return runtime.getEngineAuthStatus(query)
  }

  async authenticateEngine(
    req: HostEngineAuthenticateRequest,
  ): Promise<HostEngineAuthenticateResponse> {
    const runtime = this.resolveRuntimeForEngine(req.engineId)
    if (typeof runtime.authenticateEngine !== 'function') {
      return {
        ok: false,
        supported: false,
        mode: 'agent',
        message: 'Engine does not support authentication',
      }
    }
    return runtime.authenticateEngine(req)
  }

  async logoutEngine(req: HostEngineLogoutRequest): Promise<HostEngineLogoutResponse> {
    const runtime = this.resolveRuntimeForEngine(req.engineId)
    if (typeof runtime.logoutEngine !== 'function') {
      return {
        ok: false,
        supported: false,
        message: 'Engine does not support logout',
      }
    }
    return runtime.logoutEngine(req)
  }

  async pollAuthTerminal(query: HostAuthTerminalPollQuery): Promise<HostAuthTerminalResponse> {
    const runtime = this.resolveRuntimeForAuthTerminal(query.loginSessionId)
    if (typeof runtime.pollAuthTerminal !== 'function') {
      throw new HostRuntimeError(
        404,
        'AUTH_TERMINAL_NOT_FOUND',
        `Unknown auth terminal session: ${query.loginSessionId}`,
      )
    }
    return runtime.pollAuthTerminal(query)
  }

  async writeAuthTerminal(req: HostAuthTerminalWriteRequest): Promise<HostAuthTerminalResponse> {
    const runtime = this.resolveRuntimeForAuthTerminal(req.loginSessionId)
    if (typeof runtime.writeAuthTerminal !== 'function') {
      throw new HostRuntimeError(
        404,
        'AUTH_TERMINAL_NOT_FOUND',
        `Unknown auth terminal session: ${req.loginSessionId}`,
      )
    }
    return runtime.writeAuthTerminal(req)
  }

  async cancelAuthTerminal(req: HostAuthTerminalCancelRequest): Promise<HostAuthTerminalResponse> {
    const runtime = this.resolveRuntimeForAuthTerminal(req.loginSessionId)
    if (typeof runtime.cancelAuthTerminal !== 'function') {
      throw new HostRuntimeError(
        404,
        'AUTH_TERMINAL_NOT_FOUND',
        `Unknown auth terminal session: ${req.loginSessionId}`,
      )
    }
    return runtime.cancelAuthTerminal(req)
  }

  async listEngines(): Promise<HostEnginesListResponse> {
    const chunks = await Promise.all(
      this.runtimes.map((runtime) => runtime.listEngineDescriptors()),
    )
    const engines: HostRuntimeEngineDescriptor[] = []
    for (const chunk of chunks) {
      engines.push(...chunk)
    }
    return { engines }
  }

  getQuotas(): HostQuotasResponse {
    const quotas: ProviderQuotaSnapshot[] = []
    let revision = 0
    for (const runtime of this.runtimes) {
      if (typeof runtime.listCachedQuotas === 'function') {
        quotas.push(...runtime.listCachedQuotas())
      }
      if (typeof runtime.getQuotaRevision === 'function') {
        revision += runtime.getQuotaRevision()
      }
    }
    return { quotas, revision }
  }

  async refreshQuotas(req: HostQuotaRefreshRequest = {}): Promise<HostQuotasResponse> {
    const sourceKey = optStr(req.sourceKey)
    const targetRuntimes = sourceKey
      ? this.runtimes.filter(
          (runtime) =>
            typeof runtime.refreshQuotas === 'function' && runtime.ownsProvider(sourceKey),
        )
      : this.runtimes.filter((runtime) => typeof runtime.refreshQuotas === 'function')

    await Promise.all(
      targetRuntimes.map((runtime) =>
        runtime.refreshQuotas!({
          ...(sourceKey ? { sourceKey } : {}),
          ...(req.mode ? { mode: req.mode } : {}),
        }),
      ),
    )

    return this.getQuotas()
  }

  async getMcpCatalog(): Promise<HostMcpCatalogResponse> {
    const serverMap = new Map<string, HostMcpServerSummary>()
    const engines: Record<string, HostEngineMcpBudgetState> = {}

    if (this.mcpCatalogProvider) {
      const hostServers = await this.mcpCatalogProvider.listSanitizedServers()
      for (const raw of hostServers) {
        const sanitized = sanitizeHostMcpServerSummary(raw)
        if (sanitized.name && !serverMap.has(sanitized.name)) {
          serverMap.set(sanitized.name, sanitized)
        }
      }
    }

    const runtimeCatalogs = await Promise.all(
      this.runtimes
        .filter((runtime) => typeof runtime.getMcpCatalog === 'function')
        .map((runtime) => runtime.getMcpCatalog!()),
    )

    for (const catalog of runtimeCatalogs) {
      for (const raw of catalog.servers) {
        const sanitized = sanitizeHostMcpServerSummary(raw)
        if (sanitized.name && !serverMap.has(sanitized.name)) {
          serverMap.set(sanitized.name, sanitized)
        }
      }
      for (const [engineId, state] of Object.entries(catalog.engines)) {
        engines[engineId] = {
          ...(state.maxMcpSchemaBytes !== undefined
            ? { maxMcpSchemaBytes: state.maxMcpSchemaBytes }
            : {}),
          defaultServerNames: [...state.defaultServerNames],
        }
      }
    }

    return {
      servers: [...serverMap.values()],
      engines,
    }
  }

  async setEngineMcpDefaults(
    req: HostEngineMcpDefaultsRequest,
  ): Promise<HostEngineMcpDefaultsResponse> {
    const runtime = this.resolveRuntimeForEngine(req.engineId)
    if (typeof runtime.setEngineMcpDefaults !== 'function') {
      throw new HostRuntimeError(
        400,
        'UNSUPPORTED_OPERATION',
        `引擎 ${req.engineId} 不支持默认 MCP 配置`,
      )
    }
    return runtime.setEngineMcpDefaults(req)
  }

  async listSessions(opts?: {
    readonly includeSidecar?: boolean
  }): Promise<HostSessionsListResponse> {
    const includeSidecar = opts?.includeSidecar === true
    const chunks = await Promise.all(this.runtimes.map((runtime) => runtime.listSessions()))
    const rawSummaries: HostSessionSummary[] = []
    for (const chunk of chunks) {
      for (const item of chunk) {
        if (this.sessionPolicyRegistry?.isSessionDeleted(item.sessionId)) continue
        rawSummaries.push(item)
      }
    }
    const sidecarOverlayOpts = this.getSidecarIsolationOverlayOptions()
    const overlaid = await Promise.all(
      rawSummaries.map(async (summary) => {
        const extraArtifacts = this.fileArtifactStore
          ? await this.fileArtifactStore.listArtifacts(summary.sessionId).catch(() => [])
          : undefined
        return overlaySessionPolicySummary(
          summary,
          this.sessionPolicyRegistry,
          this.roleRegistry,
          extraArtifacts,
          sidecarOverlayOpts,
          this.workSessionBridge,
        )
      }),
    )
    const sessions = includeSidecar
      ? overlaid
      : overlaid.filter((summary) => summary.origin !== 'sidecar')
    sessions.sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0))
    return { sessions }
  }

  async getSessionSummary(sessionId: string): Promise<HostSessionSummary | null> {
    if (this.sessionPolicyRegistry?.isSessionDeleted(sessionId)) return null
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    if (!runtime) return null
    let summary: HostSessionSummary | undefined
    if (typeof runtime.getSessionSummary === 'function') {
      summary = await runtime.getSessionSummary(sessionId)
    } else {
      const list = await runtime.listSessions()
      summary = list.find((item) => item.sessionId === sessionId)
    }
    if (!summary) return null
    const extraArtifacts = this.fileArtifactStore
      ? await this.fileArtifactStore.listArtifacts(sessionId).catch(() => [])
      : undefined
    return overlaySessionPolicySummary(
      summary,
      this.sessionPolicyRegistry,
      this.roleRegistry,
      extraArtifacts,
      this.getSidecarIsolationOverlayOptions(),
      this.workSessionBridge,
    )
  }

  /**
   * Resolve a bare or qualified ACP model ID to its owning ACP provider.
   * Returns undefined for DSH `provider/model` specs and unknown models.
   */
  private async resolveAcpModelTarget(
    modelId: string,
  ): Promise<{ readonly provider: string; readonly model: string } | undefined> {
    const trimmed = modelId.trim()
    if (!trimmed) return undefined
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('acp:')) {
      const slashIdx = trimmed.indexOf('/')
      if (slashIdx <= 4) return undefined
      const provider = trimmed.slice(0, slashIdx).trim()
      const model = trimmed.slice(slashIdx + 1).trim()
      if (!provider || !model) return undefined
      return { provider, model }
    }
    if (trimmed.includes('/') || lower === 'default') return undefined
    for (const runtime of this.runtimes) {
      if (typeof runtime.resolveModelProvider !== 'function') continue
      try {
        const resolved = await runtime.resolveModelProvider(trimmed)
        if (
          resolved &&
          this.runtimes.some((candidate) => candidate.ownsProvider(resolved.provider))
        ) {
          return resolved
        }
      } catch {
        // Best-effort only; unresolved role presets fall through to legacy behavior.
      }
    }
    return undefined
  }

  /**
   * Resolve a role's configured ACP model (bare legacy ID, `engineAffinity`,
   * or qualified `acp:<driver>/<model>`) to a concrete provider/model target.
   * Returns undefined for DSH-only roles or when no owning ACP runtime is registered.
   */
  async resolveRoleModelTarget(
    roleId: string,
  ): Promise<{ readonly provider?: string; readonly model?: string } | undefined> {
    const role = this.roleRegistry?.getRole(roleId)
    const runtimeSpec = role?.runtime
    if (!runtimeSpec) return undefined
    const preferredModel = optStr(runtimeSpec.preferredModel ?? undefined)
    const affinity = optStr(runtimeSpec.engineAffinity ?? undefined)
    let provider: string | undefined
    let model: string | undefined = preferredModel
    if (preferredModel && preferredModel.toLowerCase().startsWith('acp:')) {
      const target = await this.resolveAcpModelTarget(preferredModel)
      if (target) {
        provider = target.provider
        model = target.model
      }
    } else if (affinity && affinity.toLowerCase().startsWith('acp:')) {
      provider = affinity
    } else if (preferredModel) {
      const target = await this.resolveAcpModelTarget(preferredModel)
      if (target) {
        provider = target.provider
        model = target.model
      }
    }
    if (!provider) return undefined
    if (!this.runtimes.some((runtime) => runtime.ownsProvider(provider))) return undefined
    return { provider, ...(model ? { model } : {}) }
  }

  async createSession(req: HostCreateSessionRequest = {}): Promise<HostCreateSessionResponse> {
    const rawCwd = optStr(req.cwd)
    const isSidecar =
      req.origin === 'sidecar' ||
      Boolean(rawCwd && isMetisWorkSidecarPath(rawCwd, this.metisHome))
    const rawRoleId = optStr(req.roleId)
    let roleId: string | undefined
    if (isSidecar) {
      roleId = this.roleRegistry?.getRole('explorer')?.id ?? 'explorer'
    } else if (rawRoleId) {
      if (!isValidRoleId(rawRoleId)) {
        throw new HostRuntimeError(400, 'BAD_REQUEST', `Invalid roleId: ${rawRoleId}`)
      }
      const canonicalRoleId = resolveCanonicalRoleId(rawRoleId)
      if (this.roleRegistry) {
        const foundRole = this.roleRegistry.getRole(canonicalRoleId)
        if (!foundRole) {
          throw new HostRuntimeError(400, 'BAD_REQUEST', `Unknown role: ${rawRoleId}`)
        }
        roleId = foundRole.id
      } else {
        roleId = canonicalRoleId
      }
    } else if (this.roleRegistry) {
      roleId = this.roleRegistry.getRole(DEFAULT_METIS_ROLE_ID)?.id ?? DEFAULT_METIS_ROLE_ID
    }
    let sidecarCwd: string | undefined
    if (isSidecar) {
      const targetSidecarDir = resolveMetisWorkSidecarDir(this.metisHome)
      mkdirSync(targetSidecarDir, { recursive: true, mode: 0o700 })
      sidecarCwd = targetSidecarDir
    }
    const baseReq: HostCreateSessionRequest = isSidecar
      ? {
          ...req,
          origin: 'sidecar',
          cwd: sidecarCwd,
          workspaceId: undefined,
          roleId,
          permissionMode: 'plan',
          onAsk: 'deny',
          mcpServers: [],
          mcpServerNames: [],
        }
      : roleId && roleId !== req.roleId
        ? { ...req, roleId }
        : req
    // Strict 3-tier model resolution:
    //   1. Explicit (`req.model`) — normalizes qualified `acp:<driver>/<model>` to `{ provider, model }`
    //   2. Role preset (`RoleSpec.runtime.preferredModel` / `engineAffinity` / `effort`)
    //   3. Host default model (`$METIS_HOME/host/default-model.json`) when no explicit/role model applies
    //   4. Runtime / engine catalog fallback
    let effectiveReq: HostCreateSessionRequest = baseReq
    if (!isSidecar) {
      const rawExplicitModel = optStr(baseReq.model)
      const explicitModel =
        rawExplicitModel && rawExplicitModel.toLowerCase() !== 'default'
          ? rawExplicitModel
          : undefined
      const explicitProvider = optStr(baseReq.provider)
      const explicitEffort = optStr(baseReq.reasoningEffort)
      if (explicitModel) {
        const isQualifiedAcpModel = explicitModel.toLowerCase().startsWith('acp:')
        if (!explicitProvider || isQualifiedAcpModel) {
          const modelTarget = await this.resolveAcpModelTarget(explicitModel)
          if (
            modelTarget &&
            this.runtimes.some((runtime) => runtime.ownsProvider(modelTarget.provider)) &&
            (!explicitProvider ||
              explicitProvider.toLowerCase() === modelTarget.provider.toLowerCase())
          ) {
            effectiveReq = {
              ...baseReq,
              provider: modelTarget.provider,
              model: modelTarget.model,
            }
          }
        }
      } else {
        const role = roleId ? this.roleRegistry?.getRole(roleId) : undefined
        const roleTarget = roleId ? await this.resolveRoleModelTarget(roleId) : undefined
        const rolePreferredModel = optStr(role?.runtime?.preferredModel ?? undefined)
        const roleAffinity = optStr(role?.runtime?.engineAffinity ?? undefined)
        const hasRoleModelOrEnginePreset = Boolean(
          roleTarget?.provider || rolePreferredModel || roleAffinity,
        )
        const roleTargetsDsh = (() => {
          if (roleTarget?.provider) return false
          if (roleAffinity?.toLowerCase() === 'dsh') return true
          if (rolePreferredModel && !rolePreferredModel.toLowerCase().startsWith('acp:')) {
            const slashIdx = rolePreferredModel.indexOf('/')
            if (slashIdx > 0) {
              const prefix = rolePreferredModel.slice(0, slashIdx).trim()
              if (
                prefix &&
                this.runtimes.some(
                  (runtime) => runtime.protocol === 'dsh' && runtime.ownsProvider(prefix),
                )
              ) {
                return true
              }
            }
          }
          return false
        })()
        if (roleTarget?.provider) {
          effectiveReq = {
            ...baseReq,
            provider: roleTarget.provider,
            ...(rawExplicitModel ? { model: undefined } : {}),
          }
        } else if (
          roleTargetsDsh &&
          explicitProvider?.toLowerCase().startsWith('acp:') &&
          this.runtimes.some((runtime) => runtime.protocol === 'dsh')
        ) {
          effectiveReq = {
            ...baseReq,
            provider: 'dsh',
            ...(rawExplicitModel ? { model: undefined } : {}),
          }
        } else if (!hasRoleModelOrEnginePreset) {
          const hostDefault = this.defaultModelStore?.getDefaultModel() ?? null
          if (hostDefault) {
            const hostDefaultRuntime = this.runtimes.find((runtime) =>
              runtime.ownsProvider(hostDefault.provider),
            )
            const providerMatchesDefault =
              hostDefaultRuntime !== undefined &&
              (!explicitProvider ||
                explicitProvider.toLowerCase() === hostDefault.provider.toLowerCase() ||
                (explicitProvider.toLowerCase() === 'dsh' &&
                  hostDefaultRuntime.protocol === 'dsh'))
            let hostDefaultAvailable = false
            if (providerMatchesDefault && hostDefaultRuntime) {
              try {
                const descriptors = await hostDefaultRuntime.listEngineDescriptors()
                if (hostDefaultRuntime.protocol === 'acp') {
                  const targetLower = hostDefault.provider.toLowerCase()
                  hostDefaultAvailable = descriptors.some((d) => {
                    if (!d.available) return false
                    const canonical = d.engineId.toLowerCase().startsWith('acp:')
                      ? d.engineId.toLowerCase()
                      : `acp:${d.engineId.toLowerCase()}`
                    return canonical === targetLower
                  })
                } else {
                  hostDefaultAvailable = descriptors.some(
                    (d) => d.available && d.protocol === hostDefaultRuntime.protocol,
                  )
                }
              } catch {
                hostDefaultAvailable = false
              }
            }
            if (hostDefaultAvailable) {
              const roleEffort = optStr(role?.runtime?.effort ?? undefined)
              const resolvedDefaultEffort = explicitEffort ?? roleEffort ?? hostDefault.effort
              effectiveReq = {
                ...baseReq,
                provider: hostDefault.provider,
                model: hostDefault.model,
                ...(resolvedDefaultEffort ? { reasoningEffort: resolvedDefaultEffort } : {}),
              }
            }
          }
        }
        if (
          rawExplicitModel &&
          !explicitModel &&
          optStr(effectiveReq.model)?.toLowerCase() === 'default'
        ) {
          effectiveReq = { ...effectiveReq, model: undefined }
        }
      }
    }
    const parentSessionId = optStr(effectiveReq.parentSessionId)
    const isDelegatedChild = effectiveReq.origin === 'subagent' || parentSessionId !== undefined
    if (isSidecar && parentSessionId !== undefined) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        'sidecar session cannot have a parentSessionId',
      )
    }
    const requestedWorkId = optStr(effectiveReq.workId)
    if (isSidecar && requestedWorkId !== undefined) {
      throw new HostRuntimeError(
        400,
        'BAD_REQUEST',
        'Sidecar sessions cannot be bound to a Work item',
      )
    }
    if (requestedWorkId !== undefined && this.workSessionBridge) {
      const validation = this.workSessionBridge.validateWorkForSessionBind({
        workId: requestedWorkId,
        ...(roleId ? { roleId } : {}),
      })
      if (!validation.ok) {
        const code: HostRuntimeErrorCode =
          validation.code === 'WORK_NOT_FOUND' || validation.code === 'INVALID_WORK_ID'
            ? validation.code
            : validation.status === 404
              ? 'WORK_NOT_FOUND'
              : 'BAD_REQUEST'
        throw new HostRuntimeError(validation.status, code, validation.error)
      }
    }
    const runtime = this.resolveRuntimeForProvider(effectiveReq.provider)
    const created = await runtime.createSession(effectiveReq)
    const effectiveCwd = optStr(created.session?.cwd) ?? optStr(effectiveReq.cwd)
    const effectiveEngine =
      optStr(created.session?.engineId) ??
      optStr(created.session?.provider) ??
      optStr(effectiveReq.provider)
    const systemPromptAppend = optStr(effectiveReq.systemPromptAppend)

    try {
      if (this.sessionPolicyRegistry) {
        if (isDelegatedChild) {
          const parentBinding = parentSessionId
            ? this.sessionPolicyRegistry.getSessionBinding(parentSessionId)
            : undefined
          this.sessionPolicyRegistry.recordDelegatedChildMeta({
            sessionId: created.sessionId,
            roleId: roleId ?? created.session?.roleId ?? DEFAULT_METIS_ROLE_ID,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(effectiveEngine ? { engine: effectiveEngine } : {}),
            origin: 'subagent',
            ...(parentSessionId ? { parentSessionId } : {}),
            ...(effectiveReq.subagentMode ? { subagentMode: effectiveReq.subagentMode } : {}),
            ...(optStr(effectiveReq.subagentLabel)
              ? { subagentLabel: optStr(effectiveReq.subagentLabel) }
              : {}),
            ...(optStr(effectiveReq.subagentName)
              ? { subagentName: optStr(effectiveReq.subagentName) }
              : {}),
            ...(typeof effectiveReq.delegationDepth === 'number' &&
            Number.isInteger(effectiveReq.delegationDepth) &&
            effectiveReq.delegationDepth >= 0
              ? { delegationDepth: effectiveReq.delegationDepth }
              : {}),
            ...(parentBinding?.engine ? { delegatedFromEngine: parentBinding.engine } : {}),
            ...(requestedWorkId ? { workId: requestedWorkId } : {}),
          })
          if (effectiveReq.onAsk || systemPromptAppend || requestedWorkId) {
            this.sessionPolicyRegistry.bindSessionRole(created.sessionId, {
              ...(effectiveReq.onAsk ? { onAsk: effectiveReq.onAsk } : {}),
              ...(systemPromptAppend ? { systemPromptAppend } : {}),
              ...(requestedWorkId ? { workId: requestedWorkId } : {}),
            })
          }
          if (parentSessionId) {
            this.getEventBus()?.notify(parentSessionId)
          }
        } else if (roleId || isSidecar || requestedWorkId) {
          const existingBinding = this.sessionPolicyRegistry.getSessionBinding(created.sessionId)
          if (!existingBinding) {
            this.sessionPolicyRegistry.bindSessionRole(created.sessionId, {
              ...(roleId ? { roleId } : {}),
              ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
              ...(effectiveEngine ? { engine: effectiveEngine } : {}),
              ...(isSidecar
                ? {
                    onAsk: 'deny' as const,
                    origin: 'sidecar' as const,
                    dshWorkPolicy: {
                      allowedMcpVerbs: [],
                      allowWorkspaceWrite: false,
                    },
                  }
                : effectiveReq.onAsk
                  ? { onAsk: effectiveReq.onAsk }
                  : {}),
              ...(systemPromptAppend ? { systemPromptAppend } : {}),
              ...(requestedWorkId ? { workId: requestedWorkId } : {}),
            })
          } else if (
            (effectiveCwd && !existingBinding.cwd) ||
            (effectiveEngine && !existingBinding.engine) ||
            (isSidecar && existingBinding.origin !== 'sidecar') ||
            systemPromptAppend ||
            (requestedWorkId && existingBinding.workId !== requestedWorkId)
          ) {
            this.sessionPolicyRegistry.bindSessionRole(created.sessionId, {
              ...(effectiveCwd && !existingBinding.cwd ? { cwd: effectiveCwd } : {}),
              ...(effectiveEngine && !existingBinding.engine ? { engine: effectiveEngine } : {}),
              ...(isSidecar ? { origin: 'sidecar' as const, onAsk: 'deny' as const } : {}),
              ...(systemPromptAppend ? { systemPromptAppend } : {}),
              ...(requestedWorkId ? { workId: requestedWorkId } : {}),
            })
          }
        }
      }

      if (requestedWorkId && !isDelegatedChild && this.workSessionBridge) {
        this.workSessionBridge.commitSessionWorkBinding({
          sessionId: created.sessionId,
          workId: requestedWorkId,
          ...(roleId ? { roleId } : {}),
        })
      }
    } catch (bindErr) {
      // Atomic rollback: never leave an orphan session if Work pre-binding fails.
      try {
        this.sessionPolicyRegistry?.unbindSession(created.sessionId)
      } catch {
        // Best-effort policy cleanup.
      }
      if (typeof runtime.deleteSession === 'function') {
        await runtime.deleteSession({ sessionId: created.sessionId, force: true }).catch(async () => {
          await runtime
            .archiveSession({ sessionId: created.sessionId, stopActivity: true })
            .catch(() => {})
        })
      } else {
        await runtime
          .archiveSession({ sessionId: created.sessionId, stopActivity: true })
          .catch(() => {})
      }
      throw bindErr
    }

    if (created.session && (this.sessionPolicyRegistry || this.workSessionBridge)) {
      return {
        ...created,
        session: overlaySessionPolicySummary(
          created.session,
          this.sessionPolicyRegistry,
          this.roleRegistry,
          undefined,
          this.getSidecarIsolationOverlayOptions(),
          this.workSessionBridge,
        ),
      }
    }
    return created
  }

  private commitDeliveredWorkCursor(
    sessionId: string,
    prepared: PreparedTurnExecutionContext,
  ): () => void {
    const prevCursor = this.sessionPolicyRegistry?.getWorkDeliveryCursor(sessionId) ?? null
    const nextCursor: SessionWorkDeliveryCursor = {
      lastDeliveredWorkRevision: prepared.revision,
      lastDeliveredWorkHash: prepared.stateHash,
      lastDeliveredWorkStage: prepared.stage,
      lastDeliveryKind: prepared.kind,
      lastDeliveryByteLength: prepared.byteLength,
      lastDeliveryUpdatedAtMs: Date.now(),
    }
    this.sessionPolicyRegistry?.updateWorkDeliveryCursor(sessionId, nextCursor, prepared.workId)
    let rolledBack = false
    return () => {
      if (rolledBack) return
      rolledBack = true
      try {
        this.sessionPolicyRegistry?.updateWorkDeliveryCursor(sessionId, prevCursor, prepared.workId)
      } catch {
        // Best-effort cursor rollback.
      }
    }
  }

  async sendPrompt(
    req: HostSessionPromptRequest,
    signal?: AbortSignal,
    extraInternalOpts?: HostPromptInternalOptions,
  ): Promise<HostSessionPromptResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    let piggyback: DelegationPiggybackUpdates | null = null
    if (
      !req.isSubagent &&
      extraInternalOpts?.promptOrigin !== 'delegation_wakeup' &&
      extraInternalOpts?.promptOrigin !== 'system_execution' &&
      typeof this.delegationService?.drainPendingUpdatesForHumanTurn === 'function'
    ) {
      piggyback = await this.delegationService
        .drainPendingUpdatesForHumanTurn(req.sessionId)
        .catch(() => null)
    }

    let preparedWorkCtx: PreparedTurnExecutionContext | null = null
    if (
      extraInternalOpts?.promptOrigin !== 'delegation_wakeup' &&
      extraInternalOpts?.promptOrigin !== 'system_execution' &&
      !extraInternalOpts?.executionContextWireText &&
      this.workSessionBridge
    ) {
      const binding = this.sessionPolicyRegistry?.getSessionBinding(req.sessionId)
      if (!this.sessionPolicyRegistry?.isSidecarBinding(binding)) {
        if (typeof this.workSessionBridge.onHumanPromptInWorkSession === 'function') {
          await Promise.resolve(
            this.workSessionBridge.onHumanPromptInWorkSession({
              sessionId: req.sessionId,
              ...(binding?.workId ? { workId: binding.workId } : {}),
              ...(binding?.roleId ? { roleId: binding.roleId } : {}),
            }),
          ).catch(() => {})
        }
        const prevCursor = this.sessionPolicyRegistry?.getWorkDeliveryCursor(req.sessionId)
        preparedWorkCtx = this.workSessionBridge.prepareTurnExecutionContext({
          sessionId: req.sessionId,
          ...(binding?.workId ? { workId: binding.workId } : {}),
          ...(binding?.roleId ? { roleId: binding.roleId } : {}),
          ...(prevCursor ? { cursor: prevCursor } : {}),
        })
      }
    }

    const rollbackWorkCursor = preparedWorkCtx
      ? this.commitDeliveredWorkCursor(req.sessionId, preparedWorkCtx)
      : undefined

    const preparedSkillsCtx =
      extraInternalOpts?.promptOrigin !== 'delegation_wakeup' &&
      extraInternalOpts?.promptOrigin !== 'system_execution'
        ? this.prepareSkillsCatalogExecutionContext(req.sessionId)
        : null

    const extraExecParts =
      extraInternalOpts?.executionContextWireTexts &&
      extraInternalOpts.executionContextWireTexts.length > 0
        ? extraInternalOpts.executionContextWireTexts.map((part) => part.trim())
        : [extraInternalOpts?.executionContextWireText?.trim() || preparedWorkCtx?.wireText]
    const combinedExecCtxParts = [preparedSkillsCtx?.wireText, ...extraExecParts].filter(
      (part): part is string => Boolean(part && part.length > 0),
    )
    const executionContextWireText =
      combinedExecCtxParts.length > 0 ? combinedExecCtxParts.join('\n\n') : undefined
    const wrapUserMessageEnvelope =
      extraInternalOpts?.wrapUserMessageEnvelope ??
      Boolean(preparedWorkCtx || preparedSkillsCtx)
    const executionContextNotice =
      extraInternalOpts?.executionContextNotice ?? preparedWorkCtx?.notice

    const mergedWirePrefix = [
      piggyback?.wirePrefixText?.trim(),
      extraInternalOpts?.wirePrefixText?.trim(),
    ]
      .filter((part): part is string => Boolean(part && part.length > 0))
      .join('\n\n')
    const hasInternalOpts = Boolean(
      piggyback ||
        extraInternalOpts ||
        mergedWirePrefix.length > 0 ||
        executionContextWireText,
    )
    const internalOpts: HostPromptInternalOptions | undefined = hasInternalOpts
      ? {
          promptOrigin: extraInternalOpts?.promptOrigin ?? 'user',
          ...(mergedWirePrefix.length > 0 ? { wirePrefixText: mergedWirePrefix } : {}),
          ...(executionContextWireText ? { executionContextWireText } : {}),
          ...(combinedExecCtxParts.length > 0
            ? { executionContextWireTexts: combinedExecCtxParts }
            : {}),
          ...(wrapUserMessageEnvelope ? { wrapUserMessageEnvelope: true } : {}),
          ...(executionContextNotice ? { executionContextNotice } : {}),
          ...(extraInternalOpts?.wakeupDisplayText ?? piggyback?.displayText
            ? { wakeupDisplayText: extraInternalOpts?.wakeupDisplayText ?? piggyback?.displayText }
            : {}),
          ...(extraInternalOpts?.wakeupSenderSessionId ?? piggyback?.senderSessionId
            ? {
                wakeupSenderSessionId:
                  extraInternalOpts?.wakeupSenderSessionId ?? piggyback?.senderSessionId,
              }
            : {}),
          ...(piggyback?.rollback ||
          rollbackWorkCursor ||
          preparedSkillsCtx?.rollback ||
          extraInternalOpts?.onAsyncFailure
            ? {
                onAsyncFailure: () => {
                  piggyback?.rollback?.()
                  rollbackWorkCursor?.()
                  preparedSkillsCtx?.rollback?.()
                  extraInternalOpts?.onAsyncFailure?.()
                },
              }
            : {}),
        }
      : undefined
    try {
      return await runtime.sendPrompt(req, signal, internalOpts)
    } catch (err) {
      piggyback?.rollback?.()
      rollbackWorkCursor?.()
      preparedSkillsCtx?.rollback?.()
      throw err
    }
  }

  /**
   * Internal delegation prompt delivery (used by `MetisDelegationService` to prompt
   * child sessions without triggering human-turn piggyback draining or wakeup resets).
   * Still injects `<METIS_EXECUTION_CONTEXT>` when the child session is bound to a Work item.
   */
  async sendDelegatedPrompt(
    sessionId: string,
    text: string,
  ): Promise<HostSessionPromptResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    let preparedWorkCtx: PreparedTurnExecutionContext | null = null
    if (this.workSessionBridge) {
      const binding = this.sessionPolicyRegistry?.getSessionBinding(sessionId)
      if (!this.sessionPolicyRegistry?.isSidecarBinding(binding)) {
        const prevCursor = this.sessionPolicyRegistry?.getWorkDeliveryCursor(sessionId)
        preparedWorkCtx = this.workSessionBridge.prepareTurnExecutionContext({
          sessionId,
          ...(binding?.workId ? { workId: binding.workId } : {}),
          ...(binding?.roleId ? { roleId: binding.roleId } : {}),
          ...(prevCursor ? { cursor: prevCursor } : {}),
        })
      }
    }
    const rollbackWorkCursor = preparedWorkCtx
      ? this.commitDeliveredWorkCursor(sessionId, preparedWorkCtx)
      : undefined
    const preparedSkillsCtx = this.prepareSkillsCatalogExecutionContext(sessionId)
    const combinedDelegatedParts = [preparedSkillsCtx?.wireText, preparedWorkCtx?.wireText].filter(
      (part): part is string => Boolean(part && part.length > 0),
    )
    const combinedDelegatedCtx = combinedDelegatedParts.join('\n\n')
    const internalOpts: HostPromptInternalOptions | undefined = combinedDelegatedCtx
      ? {
          promptOrigin: 'user',
          executionContextWireText: combinedDelegatedCtx,
          executionContextWireTexts: combinedDelegatedParts,
          wrapUserMessageEnvelope: true,
          ...(preparedWorkCtx?.notice ? { executionContextNotice: preparedWorkCtx.notice } : {}),
          ...(rollbackWorkCursor || preparedSkillsCtx?.rollback
            ? {
                onAsyncFailure: () => {
                  rollbackWorkCursor?.()
                  preparedSkillsCtx?.rollback?.()
                },
              }
            : {}),
        }
      : undefined
    try {
      return await runtime.sendPrompt({ sessionId, text }, undefined, internalOpts)
    } catch (err) {
      rollbackWorkCursor?.()
      preparedSkillsCtx?.rollback?.()
      throw err
    }
  }

  /**
   * Program-driven execution turn (`review_feedback`, `missing_outputs_nudge`,
   * `work_transition` handoff, or independent `reviewer` audit).
   *
   * Wire payload contains ONLY `<METIS_EXECUTION_CONTEXT ...>...</METIS_EXECUTION_CONTEXT>`
   * with ZERO `<USER_MESSAGE>` wrapper and ZERO forged human chat bubbles.
   */
  async sendSystemExecutionTurn(
    sessionId: string,
    input: HostSystemExecutionTurnInput,
  ): Promise<HostSessionPromptResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    const binding = this.sessionPolicyRegistry?.getSessionBinding(sessionId)
    const prevCursor = this.sessionPolicyRegistry?.getWorkDeliveryCursor(sessionId)

    let preparedWorkCtx: PreparedTurnExecutionContext | null = null
    if (!input.wireText && this.workSessionBridge) {
      preparedWorkCtx = this.workSessionBridge.prepareTurnExecutionContext({
        sessionId,
        ...(input.workId ?? binding?.workId ? { workId: input.workId ?? binding?.workId } : {}),
        ...(binding?.roleId ? { roleId: binding.roleId } : {}),
        ...(prevCursor ? { cursor: prevCursor } : {}),
        forceKind: input.kind,
        ...(input.fromStage ? { fromStage: input.fromStage } : {}),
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
    }

    const wireText = input.wireText?.trim() || preparedWorkCtx?.wireText
    if (!wireText) {
      throw new HostRuntimeError(
        400,
        'EXECUTION_CONTEXT_UNAVAILABLE',
        `Unable to compile execution context (${input.kind}) for session ${sessionId}`,
      )
    }

    const notice: HostExecutionContextNotice | undefined =
      input.noticeLabel && input.noticeDetail
        ? { label: input.noticeLabel, detail: input.noticeDetail, kind: input.kind }
        : preparedWorkCtx?.notice

    const rollbackWorkCursor = preparedWorkCtx
      ? this.commitDeliveredWorkCursor(sessionId, preparedWorkCtx)
      : undefined

    const internalOpts: HostPromptInternalOptions = {
      promptOrigin: 'system_execution',
      executionContextWireText: wireText,
      wrapUserMessageEnvelope: false,
      ...(notice ? { executionContextNotice: notice } : {}),
      ...(rollbackWorkCursor || input.onAsyncFailure
        ? {
            onAsyncFailure: () => {
              rollbackWorkCursor?.()
              input.onAsyncFailure?.()
            },
          }
        : {}),
    }

    try {
      return await runtime.sendPrompt({ sessionId, text: wireText, mode: 'send' }, undefined, internalOpts)
    } catch (err) {
      rollbackWorkCursor?.()
      throw err
    }
  }

  /**
   * Internal host-driven wakeup delivery (used by `MetisDelegationService` to deliver
   * coalesced background child completion notifications without forging user bubbles).
   */
  async sendWakeupNotification(
    sessionId: string,
    input: DelegationWakeupNotificationInput,
  ): Promise<HostSessionPromptResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    if (typeof runtime.sendWakeupNotification === 'function') {
      return runtime.sendWakeupNotification(sessionId, input)
    }
    return runtime.sendPrompt({ sessionId, text: input.text })
  }

  /**
   * Internal passive system notice emitter (zero LLM turns).
   */
  emitSystemNotice(sessionId: string, input: DelegationSystemNoticeInput): void {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    runtime?.emitSystemNotice?.(sessionId, input)
  }

  /**
   * Emit a host-owned delegated subagent lifecycle update onto `parentSessionId`'s
   * event stream so clients update the sidebar and live delegation card immediately.
   */
  emitSubagentUpdate(parentSessionId: string, input: DelegationSubagentUpdateInput): void {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(parentSessionId))
    runtime?.emitSubagentUpdate?.(parentSessionId, input)
    this.getEventBus()?.notify(parentSessionId)
  }

  /**
   * Temporarily park an active turn's concurrency slot (e.g. while a parent session
   * synchronously waits for delegated children) and return an idempotent unpark callback.
   */
  parkSessionTurn(sessionId: string): () => void {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    return runtime?.parkSessionTurn?.(sessionId) ?? (() => {})
  }

  async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    this.delegationService?.pauseParentAutoWakeup?.(req.sessionId, 'user_cancelled')
    return runtime.cancelSession(req)
  }

  async updateSessionQueue(
    req: HostSessionQueueUpdateRequest,
  ): Promise<HostSessionQueueUpdateResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.updateSessionQueue !== 'function') {
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        `当前引擎不支持会话队列修改（${req.sessionId}）`,
      )
    }
    return runtime.updateSessionQueue(req)
  }

  /**
   * Internal child cancellation (used by `MetisDelegationService` for `agent_cancel`
   * and hard-wait timeout without marking the child as user-cancelled parent).
   */
  async cancelDelegatedSession(sessionId: string): Promise<HostSessionCancelResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    return runtime.cancelSession({ sessionId })
  }

  /**
   * Cancel an active turn during planned host drain WITHOUT dropping persisted `promptQueue`.
   */
  async cancelSessionForDrain(sessionId: string): Promise<HostSessionCancelResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    if (typeof runtime.cancelSessionForDrain === 'function') {
      return runtime.cancelSessionForDrain(sessionId)
    }
    return runtime.cancelSession({ sessionId })
  }

  /**
   * Unpause & drain `promptQueue` after an automatic restart-recovery turn succeeds,
   * or keep the queue paused with `recovery_failed` if recovery failed / tripped circuit breaker.
   */
  async resumeSessionQueueAfterRecovery(
    sessionId: string,
    recoveredOk: boolean,
  ): Promise<boolean> {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    if (!runtime) return false
    if (recoveredOk) {
      return (await runtime.resumePromptQueueIfIdle?.(sessionId)) ?? false
    }
    return (await runtime.setPromptQueuePaused?.(sessionId, true, 'recovery_failed')) ?? false
  }

  async setSessionConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.setConfig(req)
  }

  async reparentChildren(fromParentSessionId: string, toParentSessionId: string): Promise<number> {
    let total = 0
    for (const runtime of this.runtimes) {
      if (typeof runtime.reparentChildren === 'function') {
        total += await runtime.reparentChildren(fromParentSessionId, toParentSessionId)
      }
    }
    return total
  }

  async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    const res = await runtime.archiveSession(req)
    if (this.sessionPolicyRegistry) {
      this.sessionPolicyRegistry.onSessionArchived(req.sessionId)
      for (const affectedId of res.affectedSessionIds ?? []) {
        this.sessionPolicyRegistry.onSessionArchived(affectedId)
      }
    }
    this.delegationService?.forgetSession?.(req.sessionId)
    for (const affectedId of res.affectedSessionIds ?? []) {
      this.delegationService?.forgetSession?.(affectedId)
    }
    return res
  }

  async restoreSession(req: HostSessionRestoreRequest): Promise<HostSessionMutationResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    return runtime.restoreSession(req)
  }

  async deleteSession(req: HostSessionDeleteRequest): Promise<HostSessionMutationResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    // Snapshot parent bindings BEFORE `runtime.deleteSession` because engine runtimes
    // (such as `MetisAcpService.deleteSession`) may unbind sessions while deleting.
    const prevParentBySession = new Map<string, string>()
    if (this.sessionPolicyRegistry) {
      const rootParentId = this.sessionPolicyRegistry.getSessionBinding(req.sessionId)?.parentSessionId
      if (rootParentId) prevParentBySession.set(req.sessionId, rootParentId)
      const queue: string[] = [req.sessionId]
      const visited = new Set<string>([req.sessionId])
      while (queue.length > 0) {
        const currentId = queue.shift()!
        for (const child of this.sessionPolicyRegistry.listChildSessions(currentId)) {
          if (visited.has(child.sessionId)) continue
          visited.add(child.sessionId)
          prevParentBySession.set(child.sessionId, currentId)
          queue.push(child.sessionId)
        }
      }
    }
    const res = await runtime.deleteSession(req)
    const deletedIds = new Set<string>([req.sessionId, ...(res.affectedSessionIds ?? [])])
    const prevParentIds = new Set<string>()
    for (const sid of deletedIds) {
      const snapParent = prevParentBySession.get(sid)
      if (snapParent && !deletedIds.has(snapParent)) {
        prevParentIds.add(snapParent)
      }
    }
    if (this.workSessionBridge?.unbindSessionWorkBinding) {
      for (const sid of deletedIds) {
        try {
          this.workSessionBridge.unbindSessionWorkBinding(sid)
        } catch {
          // Best-effort Work unbind cleanup after session deletion.
        }
      }
    }
    if (this.sessionPolicyRegistry) {
      for (const sid of deletedIds) {
        const pid = this.sessionPolicyRegistry.getSessionBinding(sid)?.parentSessionId
        if (pid && !deletedIds.has(pid)) prevParentIds.add(pid)
      }
      for (const sid of deletedIds) {
        try {
          // Preserve DSH deletion tombstones (`deletedAtMs`); physically deleted ACP sessions unbind cleanly.
          if (!this.sessionPolicyRegistry.isSessionDeleted(sid)) {
            this.sessionPolicyRegistry.unbindSession(sid)
          }
        } catch {
          // Best-effort metadata cleanup after engine deletion succeeded.
        }
      }
    }
    if (this.fileArtifactStore) {
      for (const sid of deletedIds) {
        await this.fileArtifactStore.deleteSessionArtifacts(sid).catch(() => {})
      }
    }
    for (const sid of deletedIds) {
      this.delegationService?.forgetSession?.(sid)
      this.deliveredSkillsCatalogDigestBySession.delete(sid)
    }
    for (const parentId of prevParentIds) {
      this.getEventBus()?.notify(parentId)
    }
    return res
  }

  /**
   * Remove persisted session policy/delegation metadata for a rolled-back session
   * (e.g. DSH failed spawn fallback where hard delete falls back to archive) and
   * notify any former parent session so its child catalog stays consistent.
   */
  unbindSessionMeta(sessionId: string): void {
    const prevParentId = this.sessionPolicyRegistry?.getSessionBinding(sessionId)?.parentSessionId
    this.sessionPolicyRegistry?.unbindSession(sessionId)
    if (prevParentId) {
      this.getEventBus()?.notify(prevParentId)
    }
  }

  async forkSession(req: HostSessionForkRequest): Promise<HostSessionForkResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.forkSession !== 'function') {
      return {
        ok: false,
        supported: false,
        message: '当前引擎不支持会话分叉',
      }
    }
    return runtime.forkSession(req)
  }

  async rewindSession(req: HostSessionRewindRequest): Promise<HostSessionRewindResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.rewindSession !== 'function') {
      return {
        ok: false,
        supported: false,
        sessionId: req.sessionId,
        message: '当前引擎不支持会话回退',
      }
    }
    return runtime.rewindSession(req)
  }

  async getSessionEvents(
    query: HostSessionEventsQuery,
    signal?: AbortSignal,
    internalOpts?: {
      readonly skipSyntheticSubagentConsume?: boolean
      readonly skipSyntheticConsume?: boolean
    },
  ): Promise<HostSessionEventsResponse> {
    const runtime = this.resolveRuntimeForSession(query.sessionId)
    const sinceSeq =
      typeof query.sinceSeq === 'number' && Number.isFinite(query.sinceSeq) && query.sinceSeq > 0
        ? Math.floor(query.sinceSeq)
        : 0
    const waitMs = clampSessionEventsWaitMs(query.waitMs)
    const clientMetaVersion = optStr(query.metaVersion)
    const eventBus = runtime.getEventBus?.() ?? this.getEventBus()

    const readNormalized = async (): Promise<HostSessionEventsResponse> => {
      const rawRes = await runtime.getSessionEvents(query, signal, internalOpts)
      const extraArtifacts = this.fileArtifactStore
        ? await this.fileArtifactStore.listArtifacts(query.sessionId).catch(() => [])
        : undefined
      const mergedArtifacts =
        extraArtifacts && extraArtifacts.length > 0
          ? mergeSessionArtifactsLists(rawRes.artifacts ?? rawRes.session?.artifacts, extraArtifacts)
          : rawRes.artifacts
      const mergedChildren = mergeSubagentChildrenLists(
        rawRes.subagentChildren ?? rawRes.session?.subagentChildren,
        this.sessionPolicyRegistry,
        this.roleRegistry,
        query.sessionId,
      )
      const overlaidSession = rawRes.session
        ? overlaySessionPolicySummary(
            rawRes.session,
            this.sessionPolicyRegistry,
            this.roleRegistry,
            extraArtifacts,
            this.getSidecarIsolationOverlayOptions(),
            this.workSessionBridge,
          )
        : undefined
      const overlaid =
        mergedArtifacts !== rawRes.artifacts ||
        mergedChildren !== rawRes.subagentChildren ||
        overlaidSession !== rawRes.session
      const res: HostSessionEventsResponse = overlaid
        ? {
            ...rawRes,
            ...(mergedChildren && mergedChildren.length > 0
              ? { subagentChildren: mergedChildren }
              : {}),
            ...(mergedArtifacts !== undefined
              ? { artifactCount: mergedArtifacts.length, artifacts: mergedArtifacts }
              : {}),
            ...(overlaidSession ? { session: overlaidSession } : {}),
          }
        : rawRes
      if (!overlaid && res.metaVersion) return res
      const quotaRev =
        typeof runtime.getQuotaRevision === 'function' ? runtime.getQuotaRevision() : undefined
      const subagentUpdateVer =
        typeof runtime.getSubagentUpdateVersion === 'function'
          ? runtime.getSubagentUpdateVersion(query.sessionId)
          : 0
      return {
        ...res,
        metaVersion: appendSubagentMetaVersion(
          computeHostResponseMetaVersion(res, quotaRev),
          subagentUpdateVer,
        ),
      }
    }

    let result = await readNormalized()
    const metaAlreadyChanged =
      clientMetaVersion !== undefined &&
      result.metaVersion !== undefined &&
      clientMetaVersion !== result.metaVersion

    if (
      result.events.length === 0 &&
      !result.truncated &&
      !metaAlreadyChanged &&
      waitMs > 0 &&
      !signal?.aborted &&
      eventBus
    ) {
      const waitResult = await eventBus.waitForChange(query.sessionId, {
        waitMs,
        coalesceMs: this.coalesceMs,
        signal,
      })
      if (waitResult === 'notified' && !signal?.aborted) {
        result = await readNormalized()
      }
    }

    if (
      query.includeMeta === false &&
      sinceSeq > 0 &&
      !result.truncated &&
      clientMetaVersion !== undefined &&
      result.metaVersion !== undefined &&
      clientMetaVersion === result.metaVersion
    ) {
      const {
        engine: _engine,
        availableCommands: _availableCommands,
        configOptions: _configOptions,
        artifacts: _artifacts,
        session: _session,
        ...compact
      } = result
      return compact
    }

    return result
  }

  async respondPermission(
    req: HostRespondPermissionRequest,
    signal?: AbortSignal,
  ): Promise<HostRespondPermissionResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.respondPermission !== 'function') {
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        `运行时「${runtime.id}」暂不支持通过统一接口响应审批请求`,
      )
    }
    return runtime.respondPermission(req, signal)
  }

  async getSessionAttachment(
    req: HostSessionAttachmentRequest,
    signal?: AbortSignal,
  ): Promise<HostSessionAttachmentResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.getSessionAttachment !== 'function') {
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        `运行时「${runtime.id}」暂不支持读取会话附件`,
      )
    }
    return runtime.getSessionAttachment(req, signal)
  }

  async listSessionArtifacts(sessionId: string): Promise<HostSessionArtifactsResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    let engineArtifacts: readonly MetisSessionArtifact[] = []
    if (typeof runtime.listSessionArtifacts === 'function') {
      const res = await runtime.listSessionArtifacts(sessionId)
      engineArtifacts = res.artifacts
    } else if (typeof runtime.getSessionSummary === 'function') {
      const summary = await runtime.getSessionSummary(sessionId)
      if (!summary) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到会话 ${sessionId}`)
      }
    }
    const fileArtifacts = this.fileArtifactStore
      ? await this.fileArtifactStore.listArtifacts(sessionId)
      : []
    const merged = mergeSessionArtifactsLists(engineArtifacts, fileArtifacts) ?? []
    return {
      sessionId,
      artifacts: merged,
    }
  }

  async readSessionArtifact(
    sessionId: string,
    query: {
      readonly artifactId?: string
      readonly relativePath?: string
    },
  ): Promise<HostSessionArtifactReadResponse> {
    const runtime = this.resolveRuntimeForSession(sessionId)
    const isMetisFileId =
      typeof query.artifactId === 'string' && query.artifactId.trim().startsWith('metis-file:')
    if (isMetisFileId && this.fileArtifactStore) {
      if (typeof runtime.getSessionSummary === 'function') {
        const summary = await runtime.getSessionSummary(sessionId)
        if (!summary) {
          throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到会话 ${sessionId}`)
        }
      } else if (typeof runtime.listSessionArtifacts === 'function') {
        await runtime.listSessionArtifacts(sessionId)
      }
      const content = await this.fileArtifactStore.readArtifact(sessionId, query)
      return { content }
    }

    if (typeof runtime.readSessionArtifact === 'function') {
      try {
        const res = await runtime.readSessionArtifact(sessionId, query)
        if (res.content !== null) {
          return res
        }
      } catch (err) {
        if (
          !this.fileArtifactStore ||
          (err instanceof HostRuntimeError && err.code === 'SESSION_NOT_FOUND')
        ) {
          throw err
        }
      }
    } else if (typeof runtime.getSessionSummary === 'function') {
      const summary = await runtime.getSessionSummary(sessionId)
      if (!summary) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `未找到会话 ${sessionId}`)
      }
    }

    if (this.fileArtifactStore) {
      const content = await this.fileArtifactStore.readArtifact(sessionId, query)
      return { content }
    }
    return { content: null }
  }

  emitArtifactUpdate(
    sessionId: string,
    artifacts: readonly MetisSessionArtifact[],
  ): void {
    const runtime = this.runtimes.find((candidate) => candidate.ownsSession(sessionId))
    runtime?.emitArtifactUpdate?.(sessionId, artifacts)
    this.getEventBus()?.notify(sessionId)
  }

  async listCommands(query: SlashCommandListQuery = {}): Promise<readonly SlashCommandDescriptor[]> {
    const runtime = this.resolveRuntimeForQuery(query)
    const nativeCommands = runtime ? await runtime.listNativeCommands(query) : []

    const seen = new Set<string>(SHADOWED_PLATFORM_COMMANDS)
    const allMetisSkillNames = new Set<string>()
    const skillCommands: SlashCommandDescriptor[] = []
    if (this.skillRegistry) {
      const ctx = this.resolveSessionRoleAndCwd(query.sessionId, query.cwd)
      // Always collect ALL Metis-managed skill names (including disabled, non-userInvocable,
      // role-restricted, and shadowed) so non-agy ACP drivers can never leak them back into the menu.
      const allListed = this.skillRegistry.listSkills({
        cwd: ctx.cwd,
        includeDisabled: true,
      })
      for (const s of allListed.skills) allMetisSkillNames.add(s.name.toLowerCase())
      for (const sh of allListed.shadowed) allMetisSkillNames.add(sh.name.toLowerCase())

      if (ctx.origin !== 'sidecar') {
        const listed = this.skillRegistry.listSkills({
          cwd: ctx.cwd,
          roleId: ctx.roleId,
          roleArchetype: ctx.roleArchetype,
          includeDisabled: false,
          origin: ctx.origin,
        })
        for (const skill of listed.skills) {
          if (skill.invocation.userInvocable === false) continue
          const key = skill.name.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          skillCommands.push({
            name: skill.name,
            description: skill.description,
            source: 'skill',
            ...(skill.inputHint ? { inputHint: skill.inputHint } : {}),
            executionKind: 'prompt',
            skillScope: skill.scope,
            allowedRoles: skill.allowedRoles,
          })
        }
      }
    }

    const filteredNative: SlashCommandDescriptor[] = []
    for (const descriptor of nativeCommands) {
      if (descriptor.source === 'skill') continue
      const key = descriptor.name.toLowerCase()
      if (seen.has(key) || allMetisSkillNames.has(key)) continue
      seen.add(key)
      filteredNative.push(descriptor)
    }

    return [...METIS_PLATFORM_COMMANDS, ...skillCommands, ...filteredNative]
  }

  async executeCommand(
    req: SlashCommandExecuteRequest,
    signal?: AbortSignal,
  ): Promise<HostSlashCommandExecuteResult> {
    const parsed = parseSlashCommandLine(req.line)
    if (!parsed) {
      return {
        outcome: 'unmatched',
        message: '不是有效的斜杠命令',
      }
    }

    const runtime = this.resolveRuntimeForSession(req.sessionId)
    const platformCommand = PLATFORM_COMMAND_LOOKUP.get(parsed.name)
    if (platformCommand) {
      return this.executePlatformCommand(platformCommand, runtime, req.sessionId, parsed, signal)
    }

    // Unified Metis Agent Skills slash invocation (`/<skill-name> [args]`) across BOTH DSH & ACP.
    if (this.skillRegistry) {
      const ctx = this.resolveSessionRoleAndCwd(req.sessionId)
      if (ctx.origin !== 'sidecar') {
        const listed = this.skillRegistry.listSkills({
          cwd: ctx.cwd,
          roleId: ctx.roleId,
          roleArchetype: ctx.roleArchetype,
          includeDisabled: false,
          origin: ctx.origin,
        })
        const matchedSkill = listed.skills.find(
          (skill) =>
            skill.invocation.userInvocable !== false &&
            skill.name.toLowerCase() === parsed.name,
        )
        if (matchedSkill) {
          const inlineCommandExecutor = this.terminalService
            ? async (
                command: string,
                execOpts: { readonly cwd?: string; readonly timeoutMs: number; readonly maxOutputBytes: number },
              ) => {
                const runRes = await this.terminalService!.runCommand({
                  sessionId: req.sessionId,
                  command,
                  cwd: execOpts.cwd ?? ctx.cwd ?? process.cwd(),
                  background: false,
                  waitMs: execOpts.timeoutMs,
                  timeoutMs: execOpts.timeoutMs,
                })
                return {
                  stdout: runRes.output.slice(0, execOpts.maxOutputBytes),
                  exitCode: runRes.exitCode ?? undefined,
                }
              }
            : undefined
          const loaded = await this.skillRegistry.loadSkill({
            name: matchedSkill.name,
            cwd: ctx.cwd,
            origin: ctx.origin,
            roleId: ctx.roleId,
            roleArchetype: ctx.roleArchetype,
            slashArgs: parsed.args,
            ...(inlineCommandExecutor ? { inlineCommandExecutor } : {}),
          })
          const skillEnvelope = formatExecutionContextEnvelope({
            kind: 'skill_invocation',
            skill: matchedSkill.name,
            ...(ctx.roleId ? { role: ctx.roleId } : {}),
            body: loaded.content,
          })
          const userPromptText =
            parsed.args.trim().length > 0 ? parsed.args : `/${matchedSkill.name}`
          await this.sendPrompt(
            {
              sessionId: req.sessionId,
              text: userPromptText,
            },
            signal,
            {
              executionContextWireText: skillEnvelope,
              wrapUserMessageEnvelope: true,
              executionContextNotice: {
                kind: 'skill_invocation',
                label: '技能',
                detail: `✦ 已激活技能 /${matchedSkill.name}`,
              },
            },
          )
          return {
            outcome: 'dispatched',
            commandName: matchedSkill.name,
            message: `✦ 已激活技能 /${matchedSkill.name}`,
          }
        }
      }

      // Block fallthrough to engine-native slash commands for any disabled, non-userInvocable,
      // sidecar-blocked, or role-restricted Metis skill so non-agy ACP engines cannot bypass Metis policy.
      const allKnown = this.skillRegistry.listSkills({
        cwd: ctx.cwd,
        includeDisabled: true,
      })
      const blockedKnownSkill =
        allKnown.skills.find((skill) => skill.name.toLowerCase() === parsed.name) ??
        allKnown.shadowed.find((skill) => skill.name.toLowerCase() === parsed.name)
      if (blockedKnownSkill) {
        const disabled = 'enabled' in blockedKnownSkill && !blockedKnownSkill.enabled
        return {
          outcome: 'unmatched',
          message:
            ctx.origin === 'sidecar'
              ? `当前辅助会话不允许调用技能 /${blockedKnownSkill.name}`
              : disabled
                ? `技能 /${blockedKnownSkill.name} 已被停用`
                : `当前角色无权或无法通过斜杠命令调用技能 /${blockedKnownSkill.name}`,
        }
      }
    }

    const nativeResult = await runtime.executeNativeCommand(req, signal)
    if (nativeResult.outcome === 'unmatched') {
      return {
        outcome: 'unmatched',
        message: `未找到命令 /${parsed.rawName}，可输入 / 查看当前会话可用命令`,
      }
    }
    return nativeResult
  }

  async setPermissionMode(
    req: HostSetPermissionModeRequest,
    signal?: AbortSignal,
  ): Promise<HostSetPermissionModeResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    await runtime.setPermissionMode(req.sessionId, req.mode, signal)
    this.internalCapabilityBridge?.clearApprovalTickets(req.sessionId)
    return {
      ok: true,
      sessionId: req.sessionId,
      mode: req.mode,
    }
  }

  async replyQuestion(
    req: HostSessionQuestionReplyRequest,
  ): Promise<HostSessionQuestionReplyResponse> {
    const runtime = this.resolveRuntimeForSession(req.sessionId)
    if (typeof runtime.replyQuestion !== 'function') {
      throw new HostRuntimeError(
        501,
        'UNSUPPORTED_OPERATION',
        `运行时 ${runtime.id} 暂不支持通过统一接口回复问答`,
      )
    }
    return runtime.replyQuestion(req)
  }

  private async executePlatformCommand(
    command: PlatformCommandName,
    runtime: HostEngineRuntime,
    sessionId: string,
    parsed: ParsedSlashCommand,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    switch (command) {
      case 'plan':
        return this.executePlanCommand(runtime, sessionId, parsed.args, signal)
      case 'permission':
        return this.executePermissionCommand(runtime, sessionId, parsed.args, signal)
      case 'compact':
        return this.executeCompactCommand(runtime, sessionId, parsed.args, signal)
      case 'status':
        return this.executeStatusCommand(runtime, sessionId)
      case 'model':
        return this.executeModelCommand(runtime, sessionId, parsed.args)
      case 'artifact':
        return this.executeArtifactCommand(sessionId, parsed.args)
    }
  }

  private async executePlanCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    if (!args) {
      await runtime.setPermissionMode(sessionId, 'plan', signal)
      return {
        outcome: 'executed',
        commandName: 'plan',
        message: '已切入计划模式（plan）',
        statePatch: { permissionMode: 'plan' },
      }
    }

    const lowerArgs = args.toLowerCase()
    if (lowerArgs === 'off' || args === '退出') {
      await runtime.setPermissionMode(sessionId, 'default', signal)
      return {
        outcome: 'executed',
        commandName: 'plan',
        message: '已退出计划模式，恢复默认权限模式（default）',
        statePatch: { permissionMode: 'default' },
      }
    }

    await runtime.setPermissionMode(sessionId, 'plan', signal)
    await runtime.sendPrompt({ sessionId, text: args }, signal)
    return {
      outcome: 'dispatched',
      commandName: 'plan',
      message: '已切入计划模式并发送规划提示词',
      statePatch: { permissionMode: 'plan' },
    }
  }

  private async executePermissionCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<SlashCommandExecuteResult> {
    const validModesText = HOST_PERMISSION_MODES.join(' | ')
    if (!args) {
      const current = runtime.getPermissionMode
        ? await runtime.getPermissionMode(sessionId)
        : undefined
      return {
        outcome: 'executed',
        commandName: 'permission',
        message: current
          ? `当前权限模式：${current}（可选：${validModesText}）`
          : `可选权限模式：${validModesText}`,
      }
    }

    const mode = parsePermissionTarget(args)
    if (!mode) {
      return {
        outcome: 'error',
        commandName: 'permission',
        message: `无效的权限模式「${args}」，可选值：${validModesText}`,
      }
    }

    await runtime.setPermissionMode(sessionId, mode, signal)
    return {
      outcome: 'executed',
      commandName: 'permission',
      message: `权限模式已切换为 ${mode}`,
      statePatch: { permissionMode: mode },
    }
  }

  private async executeCompactCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<HostSlashCommandExecuteResult> {
    const compactLine = args ? `/compact ${args}` : '/compact'
    const unsupportedResult: HostSlashCommandExecuteResult = {
      outcome: 'error',
      commandName: 'compact',
      message: '当前引擎会话暂不支持 /compact 上下文压缩',
    }

    if (runtime.protocol === 'dsh') {
      const nativeResult = await runtime.executeNativeCommand(
        { sessionId, line: compactLine },
        signal,
      )
      if (nativeResult.outcome === 'unmatched') return unsupportedResult
      return {
        ...nativeResult,
        commandName: nativeResult.commandName ?? 'compact',
      }
    }

    const nativeCommands = await runtime.listNativeCommands({ sessionId })
    const supportsCompact = nativeCommands.some((cmd) => cmd.name.toLowerCase() === 'compact')
    if (!supportsCompact) {
      if (typeof runtime.compactSessionRollover === 'function') {
        const rollover = await runtime.compactSessionRollover(sessionId, args, signal)
        if (rollover) return rollover
      }
      return unsupportedResult
    }

    const nativeResult = await runtime.executeNativeCommand(
      { sessionId, line: compactLine },
      signal,
    )
    if (nativeResult.outcome === 'unmatched') return unsupportedResult
    return {
      ...nativeResult,
      commandName: nativeResult.commandName ?? 'compact',
    }
  }

  private async executeStatusCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
  ): Promise<SlashCommandExecuteResult> {
    const summary = runtime.getSessionSummary
      ? await runtime.getSessionSummary(sessionId)
      : undefined
    const permissionMode =
      summary?.permissionMode ??
      (summary === undefined && runtime.getPermissionMode
        ? await runtime.getPermissionMode(sessionId)
        : undefined)
    const capabilities = summary?.capabilities ?? runtime.capabilities
    const engineLabel = summary?.engineId ?? runtime.id
    const stateLabel = summary?.state ?? 'unknown'
    const permLabel = permissionMode ?? '未设置'
    const modelLabel = summary?.model
      ? summary.provider && !summary.provider.startsWith('acp:')
        ? `${summary.provider}/${summary.model}`
        : summary.model
      : '未设置'
    const effortSuffix = summary?.effort ? `（推理强度：${summary.effort}）` : ''
    const capsLabel = formatCapabilitiesSummary(capabilities)

    const message = [
      `引擎：${engineLabel}（${runtime.protocol}）`,
      `状态：${stateLabel}`,
      `权限模式：${permLabel}`,
      `模型：${modelLabel}${effortSuffix}`,
      `支持能力：${capsLabel}`,
    ].join('\n')

    return {
      outcome: 'executed',
      commandName: 'status',
      message,
    }
  }

  private async executeModelCommand(
    runtime: HostEngineRuntime,
    sessionId: string,
    args: string,
  ): Promise<SlashCommandExecuteResult> {
    const summary = runtime.getSessionSummary
      ? await runtime.getSessionSummary(sessionId)
      : undefined

    if (!args) {
      const modelDisplay = summary?.model
        ? summary.provider && !summary.provider.startsWith('acp:')
          ? `${summary.provider}/${summary.model}`
          : summary.model
        : '未设置'
      const effortDisplay = summary?.effort ? `，推理强度：${summary.effort}` : ''
      return {
        outcome: 'executed',
        commandName: 'model',
        message: `当前模型：${modelDisplay}${effortDisplay}（用法：/model [provider/]model [effort]）`,
      }
    }

    if (summary?.archived) {
      throw new HostRuntimeError(409, 'SESSION_ARCHIVED', '该会话已归档，请先恢复后再切换模型')
    }
    if (summary?.origin === 'subagent') {
      throw new HostRuntimeError(400, 'SUBAGENT_READ_ONLY', '子代理会话不支持切换模型')
    }

    const tokens = args.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) {
      return {
        outcome: 'error',
        commandName: 'model',
        message: '用法：/model [provider/]model [effort]',
      }
    }

    let provider: string | undefined
    let model: string | undefined
    let reasoningEffort: string | undefined

    if (tokens.length === 1 && KNOWN_REASONING_EFFORTS.has(tokens[0]!.toLowerCase())) {
      reasoningEffort = tokens[0]!.toLowerCase()
    } else {
      const modelToken = tokens[0]!
      if (runtime.protocol === 'acp') {
        const enginePrefix = summary?.engineId ? `${summary.engineId}/` : undefined
        if (enginePrefix && modelToken.startsWith(enginePrefix) && modelToken.length > enginePrefix.length) {
          model = modelToken.slice(enginePrefix.length)
        } else {
          model = modelToken
        }
      } else {
        const slashIdx = modelToken.indexOf('/')
        if (slashIdx > 0 && slashIdx < modelToken.length - 1) {
          provider = modelToken.slice(0, slashIdx)
          model = modelToken.slice(slashIdx + 1)
        } else {
          model = modelToken
        }
      }
      if (tokens.length >= 2) {
        reasoningEffort = tokens[1]!.toLowerCase()
      }
    }

    const res = await runtime.setConfig({
      sessionId,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    })

    const patchProvider =
      res.provider && !res.provider.startsWith('acp:') ? res.provider : undefined
    const patch: SlashCommandStatePatch = {
      ...(patchProvider ? { provider: patchProvider } : {}),
      ...(res.model ? { model: res.model } : {}),
      ...(res.reasoningEffort ? { reasoningEffort: res.reasoningEffort } : {}),
    }
    const modelLabel = res.model
      ? res.provider && !res.provider.startsWith('acp:')
        ? `${res.provider}/${res.model}`
        : res.model
      : '当前模型'
    const effortText = res.reasoningEffort ? `（推理强度：${res.reasoningEffort}）` : ''

    return {
      outcome: 'executed',
      commandName: 'model',
      message: `已切换模型为 ${modelLabel}${effortText}`,
      ...(Object.keys(patch).length > 0 ? { statePatch: patch } : {}),
    }
  }

  private async executeArtifactCommand(
    sessionId: string,
    args: string,
  ): Promise<SlashCommandExecuteResult> {
    const { artifacts } = await this.listSessionArtifacts(sessionId)
    if (artifacts.length === 0) {
      return {
        outcome: 'executed',
        commandName: 'artifact',
        message: '当前会话暂无产物文档',
      }
    }
    const query = args.trim()
    if (!query) {
      const lines = artifacts.map((art) => {
        const label = art.title ? `${art.title}（${art.relativePath}）` : art.relativePath
        return `- ${label}`
      })
      return {
        outcome: 'executed',
        commandName: 'artifact',
        message: `当前会话共有 ${artifacts.length} 份产物文档：\n${lines.join('\n')}`,
      }
    }
    const lower = query.toLowerCase()
    const matched =
      artifacts.find(
        (art) =>
          art.id.toLowerCase() === lower ||
          art.relativePath.toLowerCase() === lower ||
          art.name.toLowerCase() === lower,
      ) ??
      artifacts.find(
        (art) =>
          art.name.toLowerCase().includes(lower) ||
          art.relativePath.toLowerCase().includes(lower) ||
          (art.title?.toLowerCase().includes(lower) ?? false),
      )
    if (!matched) {
      const available = artifacts.map((art) => art.name).join('、')
      return {
        outcome: 'executed',
        commandName: 'artifact',
        message: `未找到名为「${query}」的产物文档（当前可用：${available}）`,
      }
    }
    const label = matched.title
      ? `${matched.title}（${matched.relativePath}）`
      : matched.relativePath
    return {
      outcome: 'executed',
      commandName: 'artifact',
      message: `产物文档：${label}`,
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP Fetch Handler
// ---------------------------------------------------------------------------

export const MAX_HOST_RUNTIME_BODY_BYTES = 20 * 1024 * 1024
export const MAX_SKILL_INSTALL_BODY_BYTES = 35 * 1024 * 1024

function parsePromptAttachments(raw: unknown): MetisPromptAttachment[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid attachments: must be an array')
  }
  if (raw.length > MAX_PROMPT_ATTACHMENTS) {
    throw new HostRuntimeError(
      400,
      'BAD_REQUEST',
      `Too many attachments (max ${MAX_PROMPT_ATTACHMENTS})`,
    )
  }
  const out: MetisPromptAttachment[] = []
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid attachment entry')
    }
    if (item.type === 'image') {
      const mediaType = optStr(item.mediaType)?.toLowerCase()
      const data = typeof item.data === 'string' && item.data.length > 0 ? item.data : undefined
      if (!mediaType || !ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mediaType)) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'Image attachment requires a supported mediaType (image/png, image/jpeg, image/webp, image/gif)',
        )
      }
      if (
        !data ||
        data.length > MAX_PROMPT_ATTACHMENT_BYTES ||
        !isValidBase64Payload(data) ||
        decodedBase64ByteLength(data) === 0 ||
        decodedBase64ByteLength(data) > MAX_PROMPT_ATTACHMENT_BYTES
      ) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'Image attachment requires valid base64 data within size limit',
        )
      }
      const name = optStr(item.name)
      out.push({
        type: 'image',
        mediaType,
        data,
        ...(name ? { name } : {}),
      })
    } else if (item.type === 'file') {
      const receiptId = optStr(item.receiptId)
      const name = optStr(item.name)
      const mediaType = optStr(item.mediaType)
      const data = typeof item.data === 'string' && item.data.length > 0 ? item.data : undefined
      if (!receiptId && !data) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'File attachment requires receiptId or data',
        )
      }
      if (
        data !== undefined &&
        (data.length > MAX_PROMPT_ATTACHMENT_BYTES ||
          !isValidBase64Payload(data) ||
          decodedBase64ByteLength(data) > MAX_PROMPT_ATTACHMENT_BYTES)
      ) {
        throw new HostRuntimeError(
          400,
          'BAD_REQUEST',
          'File attachment data must be valid base64 within size limit',
        )
      }
      out.push({
        type: 'file',
        ...(receiptId ? { receiptId } : {}),
        ...(name ? { name } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(data ? { data } : {}),
      })
    } else {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Unsupported attachment type')
    }
  }
  return out.length > 0 ? out : undefined
}

function parsePromptContentPartsStrict(raw: unknown): MetisPromptContentPart[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid contentParts: must be an array')
  }
  if (raw.length > MAX_METIS_PROMPT_CONTENT_PARTS) {
    throw new HostRuntimeError(
      400,
      'BAD_REQUEST',
      `Too many contentParts (max ${MAX_METIS_PROMPT_CONTENT_PARTS})`,
    )
  }
  let mediaCount = 0
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== 'string') {
      throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid contentParts entry')
    }
    switch (item.type) {
      case 'text': {
        if (typeof item.text !== 'string') {
          throw new HostRuntimeError(400, 'BAD_REQUEST', 'Text content part requires string text')
        }
        break
      }
      case 'image': {
        mediaCount += 1
        if (mediaCount > MAX_PROMPT_ATTACHMENTS) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            `Too many media content parts (max ${MAX_PROMPT_ATTACHMENTS})`,
          )
        }
        const mimeType = (optStr(item.mimeType) ?? optStr(item.mediaType))?.toLowerCase()
        if (!mimeType || !ALLOWED_PROMPT_IMAGE_MEDIA_TYPES.has(mimeType)) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'Image content part requires a supported mimeType (image/png, image/jpeg, image/webp, image/gif)',
          )
        }
        const receiptId = optStr(item.receiptId)
        const dataBase64 =
          typeof item.dataBase64 === 'string' && item.dataBase64.length > 0
            ? item.dataBase64
            : undefined
        if (!receiptId && !dataBase64) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'Image content part requires dataBase64 or receiptId',
          )
        }
        if (
          dataBase64 !== undefined &&
          (dataBase64.length > MAX_HOST_RUNTIME_BODY_BYTES ||
            !isValidBase64Payload(dataBase64) ||
            decodedBase64ByteLength(dataBase64) === 0 ||
            decodedBase64ByteLength(dataBase64) > MAX_PROMPT_ATTACHMENT_BYTES)
        ) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'Image content part requires valid base64 data within size limit',
          )
        }
        break
      }
      case 'file': {
        mediaCount += 1
        if (mediaCount > MAX_PROMPT_ATTACHMENTS) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            `Too many media content parts (max ${MAX_PROMPT_ATTACHMENTS})`,
          )
        }
        const receiptId = optStr(item.receiptId)
        const dataBase64 =
          typeof item.dataBase64 === 'string' && item.dataBase64.length > 0
            ? item.dataBase64
            : undefined
        if (!receiptId && !dataBase64) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'File content part requires receiptId or dataBase64',
          )
        }
        if (
          dataBase64 !== undefined &&
          (dataBase64.length > MAX_HOST_RUNTIME_BODY_BYTES ||
            !isValidBase64Payload(dataBase64) ||
            decodedBase64ByteLength(dataBase64) > MAX_PROMPT_ATTACHMENT_BYTES)
        ) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'File content part dataBase64 must be valid base64 within size limit',
          )
        }
        break
      }
      case 'resource_link': {
        if (!optStr(item.uri)) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'Resource link content part requires a non-empty uri',
          )
        }
        break
      }
      case 'file_ref': {
        if (!optStr(item.path)) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'File reference content part requires a non-empty path',
          )
        }
        break
      }
      case 'pasted_text': {
        if (typeof item.text !== 'string' || item.text.length === 0) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'Pasted text content part requires non-empty text',
          )
        }
        break
      }
      case 'quote': {
        if (typeof item.text !== 'string' || item.text.length === 0) {
          throw new HostRuntimeError(
            400,
            'BAD_REQUEST',
            'Quote content part requires non-empty text',
          )
        }
        break
      }
      default:
        throw new HostRuntimeError(400, 'BAD_REQUEST', 'Unsupported content part type')
    }
  }
  return parseMetisPromptContentParts(raw)
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function parseOptionalNonNegInt(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined
  return parsed
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declaredLen = request.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new HostRuntimeError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new HostRuntimeError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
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
          throw new HostRuntimeError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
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
  const rawText = await readBoundedText(request, options?.maxBytes ?? MAX_HOST_RUNTIME_BODY_BYTES)
  if (options?.allowEmpty && rawText.trim().length === 0) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'Invalid JSON body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HostRuntimeError(400, 'BAD_REQUEST', 'JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

function mapErrorToResponse(err: unknown): Response {
  if (err instanceof HostRuntimeError) {
    return jsonResponse({ ok: false, code: err.code, error: err.message }, err.status)
  }
  if (err instanceof SkillArchiveError) {
    return jsonResponse({ ok: false, code: err.code, error: err.message }, 400)
  }
  if (err instanceof FastModelValidationError) {
    return jsonResponse({ ok: false, code: err.code, error: err.message }, 400)
  }
  if (err instanceof FastDecisionError) {
    return jsonResponse({ ok: false, code: err.code, error: err.message }, err.status)
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>
    const message =
      err instanceof Error
        ? err.message
        : typeof rec.message === 'string'
          ? rec.message
          : String(err)
    const status = typeof rec.status === 'number' ? rec.status : undefined
    const code = rec.code

    if (status !== undefined && typeof code === 'string') {
      return jsonResponse({ ok: false, code, error: message }, status)
    }
    if (
      (rec.name === 'AgyArtifactError' || rec.name === 'MetisFileArtifactStoreError') &&
      typeof code === 'string'
    ) {
      if (code === 'ARTIFACT_TOO_LARGE') {
        return jsonResponse(
          { ok: false, code: 'ARTIFACT_TOO_LARGE', error: 'Artifact exceeds maximum readable size' },
          413,
        )
      }
      if (code === 'INVALID_SESSION_ID') {
        return jsonResponse(
          {
            ok: false,
            code: 'INVALID_SESSION_ID',
            error: 'Invalid session identifier for artifact access',
          },
          400,
        )
      }
      if (code === 'UNSUPPORTED_TYPE') {
        return jsonResponse(
          { ok: false, code: 'UNSUPPORTED_TYPE', error: 'Unsupported artifact file type' },
          400,
        )
      }
      return jsonResponse({ ok: false, code: 'INVALID_PATH', error: 'Invalid artifact path' }, 400)
    }
    if (code === -32002 || code === 'session/not-found') {
      return jsonResponse({ ok: false, code: 'SESSION_NOT_FOUND', error: message }, 404)
    }
    if (code === -32602) {
      return jsonResponse({ ok: false, code: 'BAD_REQUEST', error: message }, 400)
    }
    if (
      code === 'session/agent-busy' ||
      code === 'session/writer-held' ||
      code === 'workspace/session-active'
    ) {
      return jsonResponse({ ok: false, code: 'SESSION_BUSY', error: message }, 409)
    }
    return jsonResponse({ ok: false, code: 'INTERNAL_ERROR', error: message }, 500)
  }
  return jsonResponse({ ok: false, code: 'INTERNAL_ERROR', error: String(err) }, 500)
}

export function createHostRuntimeFetchHandler(
  hostRuntime: MetisHostRuntime,
  options?: {
    readonly lifecycleCoordinator?: HostLifecycleCoordinator
  },
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    try {
      if (pathname === METIS_RUNTIME_ROUTES.runtimeDrain && method === 'GET') {
        if (!options?.lifecycleCoordinator) {
          return jsonResponse({
            ok: true,
            state: 'idle',
            activeSessions: 0,
            activeIntegrations: 0,
            parkedRuns: 0,
          })
        }
        const status = await options.lifecycleCoordinator.getLiveStatus()
        return jsonResponse(status)
      }

      if (pathname === METIS_RUNTIME_ROUTES.runtimeDrain && method === 'POST') {
        if (!options?.lifecycleCoordinator) {
          return jsonResponse(
            {
              ok: false,
              code: 'DRAIN_UNAVAILABLE',
              error: 'Host lifecycle coordinator is not configured on this runtime',
            },
            503,
          )
        }
        const body = await readJsonObject(request, { allowEmpty: true })
        const rawTimeoutMs =
          typeof body.timeoutMs === 'number' || typeof body.timeoutMs === 'string'
            ? body.timeoutMs
            : undefined
        const timeoutMs =
          rawTimeoutMs !== undefined ? parseHostDrainTimeoutMs(rawTimeoutMs) : undefined
        const rawReason = optStr(body.reason)
        const reason = rawReason ? rawReason.slice(0, 200) : undefined
        const exitAfterDrain = body.exitAfterDrain === true
        const status = await options.lifecycleCoordinator.drainAndPark({
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(reason ? { reason } : {}),
          ...(exitAfterDrain ? { exitAfterDrain } : {}),
        })
        return jsonResponse(status)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engines && method === 'GET') {
        const result = await hostRuntime.listEngines()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.quotas && method === 'GET') {
        const result = hostRuntime.getQuotas()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.quotas && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const sourceKey = optStr(body.sourceKey)
        let mode: HostQuotaRefreshRequest['mode']
        if (body.mode !== undefined) {
          if (body.mode !== 'manual' && body.mode !== 'auto') {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid mode (manual | auto)',
              },
              400,
            )
          }
          mode = body.mode
        }
        const result = await hostRuntime.refreshQuotas({
          ...(sourceKey ? { sourceKey } : {}),
          ...(mode ? { mode } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.mcpCatalog && method === 'GET') {
        const result = await hostRuntime.getMcpCatalog()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.mcpCatalog && method === 'POST') {
        const body = await readJsonObject(request)
        const engineId = optStr(body.engineId)
        if (!engineId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required field: engineId',
            },
            400,
          )
        }
        if (
          !Array.isArray(body.serverNames) ||
          body.serverNames.some((name) => typeof name !== 'string')
        ) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing or invalid field: serverNames (must be an array of strings)',
            },
            400,
          )
        }
        const serverNames = body.serverNames
          .map((name) => name.trim())
          .filter((name) => name.length > 0)
        const result = await hostRuntime.setEngineMcpDefaults({ engineId, serverNames })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.roles && method === 'GET') {
        if (url.searchParams.has('id')) {
          const rawId = url.searchParams.get('id') ?? ''
          if (!isValidRoleId(rawId)) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: `Invalid role id: ${rawId}`,
              },
              400,
            )
          }
          const result = hostRuntime.getRole(rawId)
          return jsonResponse(result)
        }
        const result = hostRuntime.listRoles()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.roles && method === 'PUT') {
        const body = await readJsonObject(request)
        const result = hostRuntime.saveRole({
          ...(body.spec !== undefined ? { spec: body.spec } : {}),
          ...(body.patch !== undefined ? { patch: body.patch } : {}),
          ...(body.markdown !== undefined ? { markdown: body.markdown } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.roles && method === 'DELETE') {
        const id = optStr(url.searchParams.get('id'))
        if (!id) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: id' },
            400,
          )
        }
        const result = hostRuntime.deleteRole(id)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.skills && method === 'GET') {
        const cwd = optStr(url.searchParams.get('cwd'))
        if (url.searchParams.has('name')) {
          const name = optStr(url.searchParams.get('name'))
          if (!name) {
            return jsonResponse(
              { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: name' },
              400,
            )
          }
          const result = hostRuntime.getSkill({ name, ...(cwd ? { cwd } : {}) })
          return jsonResponse(result)
        }
        const roleId = optStr(url.searchParams.get('roleId'))
        const rawIncludeDisabled = url.searchParams.get('includeDisabled')
        const includeDisabled =
          rawIncludeDisabled === '0' || rawIncludeDisabled === 'false' ? false : true
        const result = hostRuntime.listSkills({
          ...(cwd ? { cwd } : {}),
          ...(roleId ? { roleId } : {}),
          includeDisabled,
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.skills && method === 'PUT') {
        const body = await readJsonObject(request)
        const action = optStr(body.action)
        const name = optStr(body.name)
        const cwd = optStr(body.cwd)
        if (!action || !name) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required fields: action and name' },
            400,
          )
        }
        if (action === 'set_enabled') {
          if (typeof body.enabled !== 'boolean') {
            return jsonResponse(
              { ok: false, code: 'BAD_REQUEST', error: 'Field "enabled" must be a boolean' },
              400,
            )
          }
          return jsonResponse(
            hostRuntime.mutateSkill({
              action: 'set_enabled',
              name,
              enabled: body.enabled,
              ...(cwd ? { cwd } : {}),
            }),
          )
        }
        if (action === 'set_role_scope') {
          if (
            !Array.isArray(body.allowedRoles) ||
            body.allowedRoles.some((r) => typeof r !== 'string')
          ) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Field "allowedRoles" must be an array of strings',
              },
              400,
            )
          }
          return jsonResponse(
            hostRuntime.mutateSkill({
              action: 'set_role_scope',
              name,
              allowedRoles: body.allowedRoles as string[],
              ...(cwd ? { cwd } : {}),
            }),
          )
        }
        if (action === 'set_trust') {
          const trustLevel = body.trustLevel
          const expectedContentHash = optStr(body.expectedContentHash)
          if (
            (trustLevel !== 'trusted' && trustLevel !== 'read_only' && trustLevel !== 'revoke') ||
            !expectedContentHash
          ) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error:
                  'Field "trustLevel" (trusted | read_only | revoke) and "expectedContentHash" are required',
              },
              400,
            )
          }
          return jsonResponse(
            hostRuntime.mutateSkill({
              action: 'set_trust',
              name,
              trustLevel,
              expectedContentHash,
              ...(cwd ? { cwd } : {}),
            }),
          )
        }
        if (action === 'upsert') {
          if (typeof body.content !== 'string') {
            return jsonResponse(
              { ok: false, code: 'BAD_REQUEST', error: 'Field "content" must be a string' },
              400,
            )
          }
          const allowedRoles =
            Array.isArray(body.allowedRoles) &&
            body.allowedRoles.every((r): r is string => typeof r === 'string')
              ? body.allowedRoles
              : undefined
          return jsonResponse(
            hostRuntime.mutateSkill({
              action: 'upsert',
              name,
              content: body.content,
              ...(allowedRoles !== undefined ? { allowedRoles } : {}),
              ...(typeof body.trustCurrentVersion === 'boolean'
                ? { trustCurrentVersion: body.trustCurrentVersion }
                : {}),
              ...(cwd ? { cwd } : {}),
            }),
          )
        }
        return jsonResponse(
          {
            ok: false,
            code: 'BAD_REQUEST',
            error: `Unsupported skill mutation action: ${action}`,
          },
          400,
        )
      }

      if (pathname === METIS_RUNTIME_ROUTES.skills && method === 'DELETE') {
        const name = optStr(url.searchParams.get('name'))
        const cwd = optStr(url.searchParams.get('cwd'))
        if (!name) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: name' },
            400,
          )
        }
        return jsonResponse(hostRuntime.deleteSkill({ name, ...(cwd ? { cwd } : {}) }))
      }

      if (pathname === METIS_RUNTIME_ROUTES.skillsInstall && method === 'POST') {
        const body = await readJsonObject(request, { maxBytes: MAX_SKILL_INSTALL_BODY_BYTES })
        const phase = optStr(body.phase)
        const cwd = optStr(body.cwd)
        if (phase === 'preview') {
          const source = optStr(body.source)
          const archiveBase64 = typeof body.archiveBase64 === 'string' ? body.archiveBase64 : undefined
          const archiveFilename = optStr(body.archiveFilename)
          const localPaths =
            Array.isArray(body.localPaths) &&
            body.localPaths.every((p): p is string => typeof p === 'string')
              ? body.localPaths
              : undefined
          const result = await hostRuntime.installSkill({
            phase: 'preview',
            ...(source ? { source } : {}),
            ...(archiveBase64 ? { archiveBase64 } : {}),
            ...(archiveFilename ? { archiveFilename } : {}),
            ...(localPaths ? { localPaths } : {}),
            ...(cwd ? { cwd } : {}),
            ...(typeof body.skipLlmAudit === 'boolean' ? { skipLlmAudit: body.skipLlmAudit } : {}),
          })
          return jsonResponse(result)
        }
        if (phase === 'apply') {
          const stageId = optStr(body.stageId)
          if (
            !stageId ||
            !Array.isArray(body.selectedNames) ||
            body.selectedNames.some((n) => typeof n !== 'string')
          ) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Missing required fields: stageId and selectedNames[]',
              },
              400,
            )
          }
          const targetScope =
            body.targetScope === 'workspace' || body.targetScope === 'user'
              ? body.targetScope
              : undefined
          let trustSelection: Record<string, RuntimeSkillInstallTrustSelection> | undefined
          if (isRecord(body.trustSelection)) {
            trustSelection = {}
            for (const [skillName, rawSel] of Object.entries(body.trustSelection)) {
              if (!isRecord(rawSel)) continue
              const tl = rawSel.trustLevel
              const hash = optStr(rawSel.expectedContentHash)
              if ((tl === 'trusted' || tl === 'read_only') && hash) {
                const ar =
                  Array.isArray(rawSel.allowedRoles) &&
                  rawSel.allowedRoles.every((r): r is string => typeof r === 'string')
                    ? rawSel.allowedRoles
                    : undefined
                trustSelection[skillName] = {
                  trustLevel: tl,
                  expectedContentHash: hash,
                  ...(ar !== undefined ? { allowedRoles: ar } : {}),
                }
              }
            }
          }
          const result = await hostRuntime.installSkill({
            phase: 'apply',
            stageId,
            selectedNames: body.selectedNames as string[],
            ...(targetScope ? { targetScope } : {}),
            ...(cwd ? { cwd } : {}),
            ...(trustSelection ? { trustSelection } : {}),
          })
          return jsonResponse(result)
        }
        return jsonResponse(
          { ok: false, code: 'BAD_REQUEST', error: 'Invalid phase (preview | apply)' },
          400,
        )
      }

      if (pathname === METIS_RUNTIME_ROUTES.skillsCheckUpdates && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const cwd = optStr(body.cwd)
        const names =
          Array.isArray(body.names) && body.names.every((n): n is string => typeof n === 'string')
            ? body.names
            : undefined
        const result = await hostRuntime.checkSkillUpdates({
          ...(names ? { names } : {}),
          ...(cwd ? { cwd } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.skillsUpdate && method === 'POST') {
        const body = await readJsonObject(request)
        const phase = optStr(body.phase)
        const name = optStr(body.name)
        const cwd = optStr(body.cwd)
        if (!name) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: name' },
            400,
          )
        }
        if (phase === 'preview') {
          const result = await hostRuntime.updateSkill({
            phase: 'preview',
            name,
            ...(cwd ? { cwd } : {}),
            ...(typeof body.skipLlmAudit === 'boolean' ? { skipLlmAudit: body.skipLlmAudit } : {}),
          })
          return jsonResponse(result)
        }
        if (phase === 'apply') {
          const stageId = optStr(body.stageId)
          const expectedNewContentHash = optStr(body.expectedNewContentHash)
          const trustLevel = body.trustLevel
          if (
            !stageId ||
            !expectedNewContentHash ||
            (trustLevel !== 'trusted' && trustLevel !== 'read_only')
          ) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error:
                  'Missing required fields: stageId, expectedNewContentHash, and trustLevel (trusted | read_only)',
              },
              400,
            )
          }
          const allowedRoles =
            Array.isArray(body.allowedRoles) &&
            body.allowedRoles.every((r): r is string => typeof r === 'string')
              ? body.allowedRoles
              : undefined
          const result = await hostRuntime.updateSkill({
            phase: 'apply',
            stageId,
            name,
            expectedNewContentHash,
            trustLevel,
            ...(allowedRoles !== undefined ? { allowedRoles } : {}),
            ...(typeof body.overwriteLocalChanges === 'boolean'
              ? { overwriteLocalChanges: body.overwriteLocalChanges }
              : {}),
            ...(cwd ? { cwd } : {}),
          })
          return jsonResponse(result)
        }
        return jsonResponse(
          { ok: false, code: 'BAD_REQUEST', error: 'Invalid phase (preview | apply)' },
          400,
        )
      }

      if (pathname === METIS_RUNTIME_ROUTES.skillsDiscoverLocal && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const cwd = optStr(body.cwd)
        const result = hostRuntime.discoverLocalSkills({
          ...(cwd ? { cwd } : {}),
          ...(typeof body.includeNodeModules === 'boolean'
            ? { includeNodeModules: body.includeNodeModules }
            : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.skillsAudit && method === 'POST') {
        const body = await readJsonObject(request)
        const name = optStr(body.name)
        const cwd = optStr(body.cwd)
        if (!name) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: name' },
            400,
          )
        }
        const result = await hostRuntime.auditSkill({
          name,
          ...(cwd ? { cwd } : {}),
          ...(typeof body.skipLlmAudit === 'boolean' ? { skipLlmAudit: body.skipLlmAudit } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.permissionsBaseline && method === 'GET') {
        const result = hostRuntime.getPermissionsBaseline()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.permissionsBaseline && method === 'PUT') {
        const body = await readJsonObject(request)
        if (body.baseline === undefined) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: baseline' },
            400,
          )
        }
        const result = hostRuntime.savePermissionsBaseline(body.baseline)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.envSettings && method === 'GET') {
        const cwd = optStr(url.searchParams.get('cwd'))
        const result = await hostRuntime.getEnvSettings(cwd)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.envSettings && method === 'PUT') {
        const body = await readJsonObject(request)
        const cwd = optStr(url.searchParams.get('cwd'))
        const result = await hostRuntime.updateEnvSettings(body, cwd)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.defaultModel && method === 'GET') {
        const result = hostRuntime.getDefaultModelConfig()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.defaultModel && method === 'PUT') {
        const body = await readJsonObject(request)
        const result = hostRuntime.saveDefaultModelConfig(body)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.fastModel && method === 'GET') {
        const result = await hostRuntime.getFastModelConfig()
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.fastModel && method === 'PUT') {
        const body = await readJsonObject(request)
        const result = await hostRuntime.saveFastModelConfig(body)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.fastSlots && method === 'POST') {
        const body = await readJsonObject(request)
        const result = await hostRuntime.suggestFastSlots(body, request.signal)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionGrants && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: sessionId' },
            400,
          )
        }
        const result = hostRuntime.listSessionGrants(sessionId)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionGrants && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId || !isRecord(body.grant)) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required fields: sessionId and grant' },
            400,
          )
        }
        const result = hostRuntime.addSessionGrant(
          sessionId,
          body.grant as unknown as AddSessionGrantInput,
        )
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionGrants && method === 'DELETE') {
        const querySessionId = optStr(url.searchParams.get('sessionId'))
        const queryGrantId = optStr(url.searchParams.get('grantId'))
        const body = querySessionId ? {} : await readJsonObject(request, { allowEmpty: true })
        const sessionId = querySessionId ?? optStr(body.sessionId)
        const grantId = queryGrantId ?? optStr(body.grantId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required sessionId' },
            400,
          )
        }
        const result = hostRuntime.revokeSessionGrant(sessionId, grantId)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engineAuthStatus && method === 'GET') {
        const engineId = optStr(url.searchParams.get('engineId'))
        if (!engineId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required query param: engineId',
            },
            400,
          )
        }
        const rawRefresh = url.searchParams.get('refresh')
        const refresh = rawRefresh === '1' || rawRefresh === 'true'
        const result = await hostRuntime.getEngineAuthStatus({
          engineId,
          ...(refresh ? { refresh: true } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engineAuthenticate && method === 'POST') {
        const body = await readJsonObject(request)
        const engineId = optStr(body.engineId)
        const methodId = optStr(body.methodId)
        if (!engineId || !methodId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: engineId and methodId',
            },
            400,
          )
        }
        const result = await hostRuntime.authenticateEngine({ engineId, methodId })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engineLogout && method === 'POST') {
        const body = await readJsonObject(request)
        const engineId = optStr(body.engineId)
        if (!engineId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required field: engineId',
            },
            400,
          )
        }
        const result = await hostRuntime.logoutEngine({ engineId })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engineAuthTerminal && method === 'GET') {
        const loginSessionId = optStr(url.searchParams.get('loginSessionId'))
        if (!loginSessionId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required query param: loginSessionId',
            },
            400,
          )
        }
        const afterSeq = parseOptionalNonNegInt(url.searchParams.get('afterSeq'))
        const result = await hostRuntime.pollAuthTerminal({
          loginSessionId,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engineAuthTerminal && method === 'POST') {
        const body = await readJsonObject(request)
        const loginSessionId = optStr(body.loginSessionId)
        const input = typeof body.input === 'string' ? body.input : undefined
        if (!loginSessionId || input === undefined || input.length === 0) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: loginSessionId and input',
            },
            400,
          )
        }
        if (input.length > MAX_AUTH_TERMINAL_INPUT_CHARS) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: `Input exceeds maximum length (${MAX_AUTH_TERMINAL_INPUT_CHARS} characters)`,
            },
            400,
          )
        }
        const result = await hostRuntime.writeAuthTerminal({ loginSessionId, input })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.engineAuthTerminal && method === 'DELETE') {
        const querySessionId = optStr(url.searchParams.get('loginSessionId'))
        const body = querySessionId ? {} : await readJsonObject(request, { allowEmpty: true })
        const loginSessionId = querySessionId ?? optStr(body.loginSessionId)
        if (!loginSessionId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required loginSessionId',
            },
            400,
          )
        }
        const result = await hostRuntime.cancelAuthTerminal({ loginSessionId })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.commands && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        const provider = optStr(url.searchParams.get('provider'))
        const cwd = optStr(url.searchParams.get('cwd'))
        const commands = await hostRuntime.listCommands({
          ...(sessionId ? { sessionId } : {}),
          ...(provider ? { provider } : {}),
          ...(cwd ? { cwd } : {}),
        })
        const payload: SlashCommandListResponse = { commands }
        return jsonResponse(payload)
      }

      if (pathname === METIS_RUNTIME_ROUTES.commandExecute && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const line =
          typeof body.line === 'string' && body.line.trim().length > 0 ? body.line : undefined
        if (!sessionId || !line) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: sessionId and line',
            },
            400,
          )
        }
        const result = await hostRuntime.executeCommand({ sessionId, line }, request.signal)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessions && method === 'GET') {
        const rawIncludeSidecar = url.searchParams.get('includeSidecar')
        const includeSidecar = rawIncludeSidecar === '1' || rawIncludeSidecar === 'true'
        const rawAfterCatalogSeq = url.searchParams.get('afterCatalogSeq')
        let afterCatalogSeq: number | undefined
        if (rawAfterCatalogSeq !== null && rawAfterCatalogSeq.trim().length > 0) {
          const parsed = parseOptionalNonNegInt(rawAfterCatalogSeq)
          if (parsed === undefined) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid query param: afterCatalogSeq must be a non-negative integer',
              },
              400,
            )
          }
          afterCatalogSeq = parsed
        }
        const rawWaitMs = parseOptionalNonNegInt(url.searchParams.get('waitMs'))
        const waitMs = rawWaitMs !== undefined ? clampSessionEventsWaitMs(rawWaitMs) : 0
        const eventBus = hostRuntime.getEventBus()

        if (
          eventBus &&
          afterCatalogSeq !== undefined &&
          waitMs > 0 &&
          eventBus.getCatalogSeq() === afterCatalogSeq
        ) {
          const waitOutcome = await eventBus.waitForCatalogChange({
            afterCatalogSeq,
            waitMs,
            signal: request.signal,
          })
          if (waitOutcome.result === 'aborted' || request.signal.aborted) {
            return jsonResponse({
              sessions: [],
              catalogSeq: afterCatalogSeq,
              changed: false,
            })
          }
        }

        const seqBefore = eventBus?.getCatalogSeq()
        const result = await hostRuntime.listSessions(
          includeSidecar ? { includeSidecar: true } : undefined,
        )
        if (seqBefore !== undefined) {
          const payload: HostSessionsListResponse = {
            ...result,
            catalogSeq: seqBefore,
            ...(afterCatalogSeq !== undefined ? { changed: seqBefore !== afterCatalogSeq } : {}),
          }
          return jsonResponse(payload)
        }
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessions && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        let permissionMode: HostPermissionMode | undefined
        if (body.permissionMode !== undefined) {
          const parsedMode = parseHostPermissionMode(body.permissionMode)
          if (!parsedMode) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: `Invalid permissionMode (${HOST_PERMISSION_MODES.join(' | ')})`,
              },
              400,
            )
          }
          permissionMode = parsedMode
        }
        let onAsk: MetisOnAskPolicy | undefined
        if (body.onAsk !== undefined) {
          const parsedOnAsk = parseMetisOnAskPolicy(body.onAsk)
          if (!parsedOnAsk) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid onAsk (prompt | deny)',
              },
              400,
            )
          }
          onAsk = parsedOnAsk
        }
        let roleId: string | undefined
        if ('roleId' in body && body.roleId !== undefined) {
          if (typeof body.roleId !== 'string' || !isValidRoleId(body.roleId)) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid roleId',
              },
              400,
            )
          }
          roleId = body.roleId
        }
        const provider = optStr(body.provider)
        const cwd = optStr(body.cwd)
        const workspaceId = optStr(body.workspaceId)
        const sessionId = optStr(body.sessionId)
        const agentPreset = optStr(body.agentPreset)
        const title = optStr(body.title)
        const model = optStr(body.model)
        const reasoningEffort = optStr(body.reasoningEffort)
        if (
          body.mcpServerNames !== undefined &&
          (!Array.isArray(body.mcpServerNames) ||
            body.mcpServerNames.some((name) => typeof name !== 'string'))
        ) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid mcpServerNames: must be an array of strings',
            },
            400,
          )
        }
        const additionalDirectories = Array.isArray(body.additionalDirectories)
          ? body.additionalDirectories
              .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
              .map((d) => d.trim())
          : undefined
        const mcpServerNames = Array.isArray(body.mcpServerNames)
          ? body.mcpServerNames.map((n) => n.trim()).filter((n) => n.length > 0)
          : undefined
        const mcpServers = Array.isArray(body.mcpServers) ? body.mcpServers : undefined
        const isWorktree = typeof body.isWorktree === 'boolean' ? body.isWorktree : undefined
        const mainRepoRoot = optStr(body.mainRepoRoot)
        const branch = optStr(body.branch)
        const workId = optStr(body.workId)
        let origin: 'sidecar' | undefined
        if (body.origin !== undefined) {
          if (body.origin !== 'sidecar') {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid origin (only "sidecar" is supported when creating a session)',
              },
              400,
            )
          }
          origin = 'sidecar'
        }
        if (origin === 'sidecar' && (body.cwd !== undefined || body.workspaceId !== undefined || workId !== undefined)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Sidecar sessions operate in an isolated root and do not accept cwd, workspaceId, or workId',
            },
            400,
          )
        }

        const result = await hostRuntime.createSession({
          ...(provider ? { provider } : {}),
          ...(cwd ? { cwd } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(agentPreset ? { agentPreset } : {}),
          ...(title ? { title } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(roleId ? { roleId } : {}),
          ...(onAsk ? { onAsk } : {}),
          ...(origin ? { origin } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(additionalDirectories && additionalDirectories.length > 0
            ? { additionalDirectories }
            : {}),
          ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
          ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
          ...(isWorktree !== undefined ? { isWorktree } : {}),
          ...(mainRepoRoot ? { mainRepoRoot } : {}),
          ...(branch ? { branch } : {}),
          ...(workId ? { workId } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionPrompt && method === 'POST') {
        const drainingRes = options?.lifecycleCoordinator?.assertNotDrainingForIntake()
        if (drainingRes) {
          return drainingRes
        }
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const rawText = typeof body.text === 'string' ? body.text : ''
        const hasText = rawText.trim().length > 0
        const attachments = parsePromptAttachments(body.attachments)
        const hasAttachments = attachments !== undefined && attachments.length > 0
        const resourceLinks = parsePromptResourceLinks(body.resourceLinks)
        const hasResourceLinks = resourceLinks !== undefined && resourceLinks.length > 0
        const contentParts = parsePromptContentPartsStrict(body.contentParts)
        const hasContentParts =
          contentParts !== undefined &&
          contentParts.some((part) => part.type !== 'text' || part.text.trim().length > 0)
        if (!sessionId || (!hasText && !hasAttachments && !hasResourceLinks && !hasContentParts)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error:
                'Missing required fields: sessionId and text (or contentParts/attachments/resourceLinks)',
            },
            400,
          )
        }
        let deliveryMode: HostSessionPromptRequest['mode']
        if (body.mode !== undefined) {
          const parsed = parseHostPromptDeliveryMode(body.mode)
          if (!parsed) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid mode (send | queue | steer)',
              },
              400,
            )
          }
          deliveryMode = parsed
        }
        const requestId = optStr(body.requestId)
        const subagentMode = optStr(body.subagentMode)
        const clientTimeZone = optStr(body.clientTimeZone)
        const result = await hostRuntime.sendPrompt(
          {
            sessionId,
            text: rawText,
            ...(hasAttachments ? { attachments } : {}),
            ...(hasResourceLinks ? { resourceLinks } : {}),
            ...(hasContentParts && contentParts ? { contentParts } : {}),
            ...(deliveryMode ? { mode: deliveryMode } : {}),
            ...(requestId ? { requestId } : {}),
            ...(typeof body.isSubagent === 'boolean' ? { isSubagent: body.isSubagent } : {}),
            ...(subagentMode ? { subagentMode } : {}),
            ...(clientTimeZone ? { clientTimeZone } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionQueue && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const itemId = optStr(body.itemId) ?? ''
        const rawAction = isRecord(body.action) ? body.action : undefined
        const actionKind = rawAction ? optStr(rawAction.kind) : undefined
        const isResumeQueue = actionKind === 'resume_queue'
        if (
          !sessionId ||
          (!isResumeQueue && !itemId) ||
          !rawAction ||
          (actionKind !== 'remove' &&
            actionKind !== 'steer' &&
            actionKind !== 'edit' &&
            actionKind !== 'resume_queue')
        ) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error:
                'Missing required fields: sessionId, itemId, and action (remove | steer | edit | resume_queue)',
            },
            400,
          )
        }
        if (isResumeQueue || actionKind === 'steer') {
          const drainingRes = options?.lifecycleCoordinator?.assertNotDrainingForIntake()
          if (drainingRes) {
            return drainingRes
          }
        }
        const action: HostSessionQueueAction =
          actionKind === 'edit'
            ? { kind: 'edit', text: typeof rawAction.text === 'string' ? rawAction.text : '' }
            : { kind: actionKind }
        const result = await hostRuntime.updateSessionQueue({
          sessionId,
          itemId,
          action,
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionCancel && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.cancelSession({
          sessionId,
          ...(typeof body.isSubagent === 'boolean' ? { isSubagent: body.isSubagent } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionConfig && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const provider = optStr(body.provider)
        const model = optStr(body.model)
        const reasoningEffort = optStr(body.reasoningEffort)
        const configId = optStr(body.configId)
        const value: string | boolean | undefined =
          typeof body.value === 'boolean' ? body.value : optStr(body.value)
        if (!model && !reasoningEffort && !(configId && value !== undefined)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing config update fields: model, reasoningEffort, or configId + value',
            },
            400,
          )
        }
        const result = await hostRuntime.setSessionConfig({
          sessionId,
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(configId ? { configId } : {}),
          ...(value !== undefined ? { value } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionPermissionMode && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const mode = parseHostPermissionMode(body.mode)
        if (!sessionId || !mode) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: `Missing or invalid fields: sessionId and mode (${HOST_PERMISSION_MODES.join(' | ')})`,
            },
            400,
          )
        }
        const result = await hostRuntime.setPermissionMode({ sessionId, mode }, request.signal)
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionPermission && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const requestId = optStr(body.requestId)
        const decision = parseHostPermissionDecision(body.decision)
        if (!sessionId || !requestId || !decision) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: `Missing or invalid fields: sessionId, requestId, and decision (${HOST_PERMISSION_DECISIONS.join(' | ')})`,
            },
            400,
          )
        }
        const optionId = optStr(body.optionId)
        const rememberSession =
          typeof body.rememberSession === 'boolean' ? body.rememberSession : undefined
        const result = await hostRuntime.respondPermission(
          {
            sessionId,
            requestId,
            decision,
            ...(optionId ? { optionId } : {}),
            ...(rememberSession !== undefined ? { rememberSession } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionQuestion && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        const requestId = optStr(body.requestId)
        if (!sessionId || !requestId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required fields: sessionId and requestId',
            },
            400,
          )
        }
        let action: MetisElicitationAction | undefined
        if (body.action !== undefined) {
          const parsedAction = parseMetisElicitationAction(body.action)
          if (!parsedAction) {
            return jsonResponse(
              {
                ok: false,
                code: 'BAD_REQUEST',
                error: 'Invalid action (accept | decline | cancel)',
              },
              400,
            )
          }
          action = parsedAction
        }
        if (body.content !== undefined && !isRecord(body.content)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid content: must be an object',
            },
            400,
          )
        }
        if (body.answers !== undefined && !isRecord(body.answers)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid answers: must be an object',
            },
            400,
          )
        }
        const content = isRecord(body.content) ? body.content : undefined
        const answers = isRecord(body.answers) ? body.answers : undefined
        if (!action && !content && !answers) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing action, content, or answers',
            },
            400,
          )
        }
        const result = await hostRuntime.replyQuestion({
          sessionId,
          requestId,
          ...(action ? { action } : {}),
          ...(content ? { content } : {}),
          ...(answers ? { answers } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionAttachment && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        const attachmentId = optStr(url.searchParams.get('attachmentId'))
        if (!sessionId || !attachmentId) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Missing required query params: sessionId and attachmentId',
            },
            400,
          )
        }
        if (
          attachmentId.includes('..') ||
          attachmentId.includes('/') ||
          attachmentId.includes('\\') ||
          /[\s\u0000-\u001f]/u.test(attachmentId)
        ) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid attachmentId',
            },
            400,
          )
        }
        const mediaType = optStr(url.searchParams.get('mediaType'))
        const bytes = parseOptionalNonNegInt(url.searchParams.get('bytes'))
        const width = parseOptionalNonNegInt(url.searchParams.get('width'))
        const height = parseOptionalNonNegInt(url.searchParams.get('height'))
        const name = optStr(url.searchParams.get('name'))
        const originalWidth = parseOptionalNonNegInt(url.searchParams.get('originalWidth'))
        const originalHeight = parseOptionalNonNegInt(url.searchParams.get('originalHeight'))
        const result = await hostRuntime.getSessionAttachment(
          {
            sessionId,
            attachmentId,
            ...(mediaType ? { mediaType } : {}),
            ...(bytes !== undefined ? { bytes } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(name ? { name } : {}),
            ...(originalWidth !== undefined ? { originalWidth } : {}),
            ...(originalHeight !== undefined ? { originalHeight } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }
      if (pathname === METIS_RUNTIME_ROUTES.sessionArchive && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.archiveSession({
          sessionId,
          ...(typeof body.stopActivity === 'boolean' ? { stopActivity: body.stopActivity } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionRestore && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.restoreSession({ sessionId })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionDelete && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const result = await hostRuntime.deleteSession({
          sessionId,
          ...(typeof body.force === 'boolean' ? { force: body.force } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionFork && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        let atSeq: number | undefined
        if (body.atSeq !== undefined) {
          if (
            typeof body.atSeq !== 'number' ||
            !Number.isInteger(body.atSeq) ||
            body.atSeq < 0
          ) {
            return jsonResponse(
              { ok: false, code: 'BAD_REQUEST', error: 'Invalid atSeq: must be a non-negative integer' },
              400,
            )
          }
          atSeq = body.atSeq
        }
        if (body.additionalDirectories !== undefined && !Array.isArray(body.additionalDirectories)) {
          return jsonResponse(
            {
              ok: false,
              code: 'BAD_REQUEST',
              error: 'Invalid additionalDirectories: must be an array',
            },
            400,
          )
        }
        if (body.mcpServers !== undefined && !Array.isArray(body.mcpServers)) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Invalid mcpServers: must be an array' },
            400,
          )
        }
        const cursorId = optStr(body.cursorId)
        const allowMigration =
          typeof body.allowMigration === 'boolean' ? body.allowMigration : undefined
        const title = optStr(body.title)
        const cwd = optStr(body.cwd)
        const additionalDirectories = Array.isArray(body.additionalDirectories)
          ? body.additionalDirectories
              .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
              .map((d) => d.trim())
          : undefined
        const mcpServers = Array.isArray(body.mcpServers) ? body.mcpServers : undefined
        const result = await hostRuntime.forkSession({
          sessionId,
          ...(cursorId ? { cursorId } : {}),
          ...(atSeq !== undefined ? { atSeq } : {}),
          ...(allowMigration !== undefined ? { allowMigration } : {}),
          ...(title ? { title } : {}),
          ...(cwd ? { cwd } : {}),
          ...(additionalDirectories && additionalDirectories.length > 0
            ? { additionalDirectories }
            : {}),
          ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionRewind && method === 'POST') {
        const body = await readJsonObject(request)
        const sessionId = optStr(body.sessionId)
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required field: sessionId' },
            400,
          )
        }
        const cursorId = optStr(body.cursorId)
        const messageId = optStr(body.messageId)
        const result = await hostRuntime.rewindSession({
          sessionId,
          ...(cursorId ? { cursorId } : {}),
          ...(messageId ? { messageId } : {}),
        })
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionEvents && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: sessionId' },
            400,
          )
        }
        const sinceSeq = parseOptionalNonNegInt(
          url.searchParams.get('sinceSeq') ?? url.searchParams.get('afterSeq'),
        )
        const rawLimit = parseOptionalNonNegInt(url.searchParams.get('limit'))
        const limit = rawLimit !== undefined && rawLimit > 0 ? rawLimit : undefined
        const rawWaitMs = parseOptionalNonNegInt(url.searchParams.get('waitMs'))
        const waitMs =
          rawWaitMs !== undefined && rawWaitMs > 0
            ? clampSessionEventsWaitMs(rawWaitMs)
            : undefined
        const rawIncludeMeta = url.searchParams.get('includeMeta')
        const includeMeta =
          rawIncludeMeta === '0' || rawIncludeMeta === 'false' ? false : undefined
        const metaVersion = optStr(url.searchParams.get('metaVersion'))
        const result = await hostRuntime.getSessionEvents(
          {
            sessionId,
            ...(sinceSeq !== undefined ? { sinceSeq } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(waitMs !== undefined ? { waitMs } : {}),
            ...(includeMeta !== undefined ? { includeMeta } : {}),
            ...(metaVersion !== undefined ? { metaVersion } : {}),
          },
          request.signal,
        )
        return jsonResponse(result)
      }

      if (pathname === METIS_RUNTIME_ROUTES.sessionArtifacts && method === 'GET') {
        const sessionId = optStr(url.searchParams.get('sessionId'))
        if (!sessionId) {
          return jsonResponse(
            { ok: false, code: 'BAD_REQUEST', error: 'Missing required query param: sessionId' },
            400,
          )
        }
        const hasArtifactId = url.searchParams.has('artifactId')
        const hasRelativePath = url.searchParams.has('relativePath')
        if (hasArtifactId || hasRelativePath) {
          const rawRelativePath = hasRelativePath
            ? (url.searchParams.get('relativePath') ?? '')
            : undefined
          const rawArtifactId = hasArtifactId
            ? (url.searchParams.get('artifactId') ?? '')
            : undefined
          const effectiveTarget =
            rawRelativePath !== undefined && rawRelativePath.trim().length > 0
              ? rawRelativePath
              : rawArtifactId
          if (!effectiveTarget || effectiveTarget.trim().length === 0) {
            return jsonResponse(
              { ok: false, code: 'INVALID_PATH', error: 'Invalid artifact path' },
              400,
            )
          }
          const result = await hostRuntime.readSessionArtifact(sessionId, {
            ...(rawArtifactId !== undefined && rawArtifactId.trim().length > 0
              ? { artifactId: rawArtifactId }
              : {}),
            ...(rawRelativePath !== undefined && rawRelativePath.trim().length > 0
              ? { relativePath: rawRelativePath }
              : {}),
          })
          return jsonResponse(result)
        }
        const result = await hostRuntime.listSessionArtifacts(sessionId)
        return jsonResponse(result)
      }

      return jsonResponse({ ok: false, code: 'NOT_FOUND', error: 'Not found' }, 404)
    } catch (err) {
      return mapErrorToResponse(err)
    }
  }
}

/**
 * Adapt `MetisHostRuntime` to `DelegationHostRuntimeLike` for `MetisDelegationService`.
 */
export function createDelegationHostRuntimeAdapter(
  hostRuntime: MetisHostRuntime,
): DelegationHostRuntimeLike {
  return {
    createSession: (request) => hostRuntime.createSession(request),
    resolveRoleModelTarget: (roleId) => hostRuntime.resolveRoleModelTarget(roleId),
    getDefaultModelConfig: () => hostRuntime.getDefaultModelConfig(),
    listEngines: () => hostRuntime.listEngines(),
    sendPrompt: async (sessionId, text) => {
      await hostRuntime.sendDelegatedPrompt(sessionId, text)
    },
    sendWakeupNotification: async (sessionId, input) => {
      await hostRuntime.sendWakeupNotification(sessionId, input)
    },
    emitSystemNotice: (sessionId, input) => {
      hostRuntime.emitSystemNotice(sessionId, input)
    },
    emitSubagentUpdate: (parentSessionId, input) => {
      hostRuntime.emitSubagentUpdate(parentSessionId, input)
    },
    cancelSession: async (sessionId) => {
      await hostRuntime.cancelDelegatedSession(sessionId)
    },
    deleteSession: async (sessionId) => {
      try {
        await hostRuntime.deleteSession({ sessionId, force: true })
      } catch {
        // Built-in DSH runtime rejects hard delete; archive and unbind metadata so a failed
        // spawn does not leak active or ghost subagent entries into sessions-meta.json.
        await hostRuntime.archiveSession({ sessionId, stopActivity: true }).catch(() => {})
        hostRuntime.unbindSessionMeta(sessionId)
      }
    },
    getSessionSummary: (sessionId) => hostRuntime.getSessionSummary(sessionId),
    getSessionEvents: (input) =>
      hostRuntime.getSessionEvents(input, undefined, {
        skipSyntheticSubagentConsume: true,
        skipSyntheticConsume: true,
      }),
    listSessionArtifacts: (sessionId) => hostRuntime.listSessionArtifacts(sessionId),
    readSessionArtifact: (sessionId, target) => hostRuntime.readSessionArtifact(sessionId, target),
    emitArtifactUpdate: (sessionId, artifacts) =>
      hostRuntime.emitArtifactUpdate(sessionId, artifacts),
    parkSessionTurn: (sessionId) => hostRuntime.parkSessionTurn(sessionId),
  }
}
