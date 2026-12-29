import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AuthorizedDeviceStore,
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
  resolveMetisRoleArchetype,
  type HostSessionOrigin,
  type MetisRoleArchetype,
  type NodeHealthSnapshot,
  type NodePlatform,
  type NodeRegisterPayload,
} from "@metis/protocol";
import {
  DSH_TARGET_VERSION,
  resolveMetisAcpOverlayDir,
  resolveMetisAgyPoliciesDir,
  resolveMetisHostConfigDir,
  resolveMetisRolesDir,
} from "@metis/dsh-adapter";
import {
  AgyRoleCompiler,
  computeAgyToolProfileName,
  shouldAttachMetisAgents,
  shouldAttachMetisConfig,
  shouldAttachMetisSearch,
  shouldAttachMetisSkills,
  shouldAttachMetisTerminal,
  shouldAttachMetisWork,
  shouldEnableMetisSkillRun,
  type AgyBackendMode,
  type AgyRoleCompilerOptions,
  type CompileAgyRoleOptions,
  type CompiledAgyRole,
} from "./agy-role-compiler.ts";
import {
  DefaultModelStore,
  DefaultModelValidationError,
  type DefaultModelChangeListener,
  type DefaultModelStoreOptions,
} from "./default-model-store.ts";
import {
  EnvSettingsStore,
  type EnvSettingsChangeListener,
  type EnvSettingsStoreOptions,
} from "./env-settings.ts";
import {
  DEFAULT_FAST_MODEL_CONFIG,
  FastModelStore,
  FastModelValidationError,
  resolveEffectiveSlotConfig,
  type FastModelChangeListener,
  type FastModelStoreClock,
  type FastModelStoreOptions,
  type ResolvedFastModelSlot,
} from "./fast-model-store.ts";
import {
  DEFAULT_ASK_TIMEOUT_MS,
  DEFAULT_DECISION_TIMEOUT_MS,
  FastDecisionError,
  FastDecisionService,
  MAX_DECISION_TIMEOUT_MS,
  classifyIpAddress,
  resolveFastModelCredential,
  unwrapIpv4MappedIpv6,
  validateAndResolveEndpointUrl,
  type DnsLookupAddress,
  type DnsLookupFn,
  type EndpointValidationOptions,
  type FastAskHistoryMessage,
  type FastAskRequest,
  type FastAskResult,
  type FastDecisionErrorCode,
  type FastDecisionHostRuntimeLike,
  type FastDecisionPort,
  type FastDecisionServiceOptions,
  type FastIntakeClassifyInput,
  type FastIntakeClassifyResult,
  type FastModelCredentialResolver,
  type FetchLike,
  type IpAddressClass,
  type ValidatedEndpointUrl,
} from "./fast-decision-service.ts";
import {
  DEFAULT_HOST_DISPOSE_GRACE_MS,
  DEFAULT_HOST_DRAIN_TIMEOUT_MS,
  HostLifecycleCoordinator,
  MAX_HOST_DRAIN_TIMEOUT_MS,
  MIN_HOST_DRAIN_TIMEOUT_MS,
  parseHostDrainTimeoutMs,
  type DrainAndParkOptions,
  type HostDrainExecutionCounts,
  type HostDrainState,
  type HostDrainStateChangeEvent,
  type HostLifecycleCoordinatorOptions,
} from "./host-lifecycle-coordinator.ts";
import {
  ProjectEnvResolver,
  decodeDirenvWatches,
  type DirenvBinaryProbeResult,
  type DirenvExportJsonOptions,
  type DirenvExportJsonResult,
  type DirenvWatchEntry,
  type ProjectEnvResolution,
  type ProjectEnvResolverOptions,
  type WatchPathStatSnapshot,
} from "./project-env-resolver.ts";
import {
  DEFAULT_HELPER_TIMEOUT_MS,
  DEFAULT_SLICE_TASKS_MAX,
  DEFAULT_TASK_TASKS_MAX,
  DEFAULT_TERMINAL_SLICE_NAME,
  DirectProcessGroupIsolator,
  SHIELDED_SYSTEMD_RUN_ENV_KEYS,
  SystemdUserScopeIsolator,
  computeTerminalResourceQuotas,
  formatHumanByteSize,
  isValidSystemdSliceName,
  parseHumanByteSize,
  parseTerminalIsolationEnvOverrides,
  resolveEffectiveHostMemoryBytes,
  resolveSystemdSliceRelativeCgroupPath,
  type DirectProcessGroupIsolatorOptions,
  type ExecFileHelperFn,
  type HelperExecResult,
  type IsolatedTaskTerminationDiagnosis,
  type IsolatorLogger,
  type ParsedTerminalEnvOverrides,
  type ProcessIsolationBackendKind,
  type ProcessTreeIsolator,
  type ProcessTreeSpawnPlan,
  type SystemdUserScopeIsolatorOptions,
  type TerminalResourceQuotaOverrides,
  type TerminalResourceQuotas,
} from "./process-tree-isolator.ts";
import {
  DEFAULT_FOREGROUND_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_WAIT_MS,
  MAX_INLINE_JSON_BYTES,
  MAX_INLINE_OUTPUT_BYTES,
  MAX_OUTPUT_WAIT_MS,
  MAX_RING_BUFFER_BYTES,
  MAX_RUNNING_TASKS_PER_SESSION,
  MAX_TASKS_PER_SESSION,
  MAX_TIMEOUT_MS,
  MetisTerminalService,
  MetisTerminalServiceError,
  STREAM_THROTTLE_MS,
  type MetisRunCommandInput,
  type MetisRunCommandResult,
  type MetisTaskControlInput,
  type MetisTaskControlResult,
  type MetisTaskListInput,
  type MetisTaskListResult,
  type MetisTaskOutputInput,
  type MetisTaskOutputResult,
  type MetisTaskSummary,
  type MetisTerminalEnvResolverLike,
  type MetisTerminalOutputChunkEvent,
  type MetisTerminalServiceErrorCode,
  type MetisTerminalServiceOptions,
  type MetisTerminalTaskStatus,
} from "./metis-terminal-service.ts";
import {
  DEFAULT_MAX_NODE_SCAN_FILES,
  DEFAULT_RG_TIMEOUT_MS,
  DEFAULT_SEARCH_CONTENT_MAX_RESULTS,
  DEFAULT_SEARCH_FILES_MAX_RESULTS,
  MAX_NODE_SCAN_FILE_BYTES,
  MAX_SEARCH_CONTENT_MAX_RESULTS,
  MAX_SEARCH_FILES_MAX_RESULTS,
  MAX_SEARCH_JSON_BYTES,
  MAX_SEARCH_LINE_CHARS,
  MetisSearchService,
  MetisSearchServiceError,
  isExcludedSecretPath,
  type MetisSearchContentGroup,
  type MetisSearchContentInput,
  type MetisSearchContentMatch,
  type MetisSearchContentResult,
  type MetisSearchEnvResolverLike,
  type MetisSearchFilesInput,
  type MetisSearchFilesResult,
  type MetisSearchServiceErrorCode,
  type MetisSearchServiceOptions,
} from "./metis-search-service.ts";
import {
  DEFAULT_APPROVAL_TICKET_TTL_MS,
  DEFAULT_INTERNAL_CAPABILITY_MAX_BODY_BYTES,
  INTERNAL_CAPABILITIES_BASE_PATH,
  InternalCapabilityBridge,
  MAX_APPROVAL_TICKETS_PER_SESSION,
  buildCapabilityMcpServerConfig,
  computeCapabilityArgsDigest,
  createInternalAgentsCapabilityHandler,
  createInternalCapabilityAuthorizer,
  createInternalConfigCapabilityHandler,
  createInternalSearchCapabilityHandler,
  createInternalSkillsCapabilityHandler,
  createInternalTerminalCapabilityHandler,
  createInternalWorkCapabilityHandler,
  isHttpLoopbackOrigin,
  isLoopbackRemoteAddress,
  resolveCapabilityMcpShimEntrypoint,
  sanitizeCapabilityJsonObject,
  type ApprovalTicketLevel,
  type BuildCapabilityMcpServerConfigInput,
  type CapabilityAuthResult,
  type CapabilityAuthorizationRequest,
  type CapabilityAuthorizationResult,
  type CapabilityAuthorizer,
  type CapabilityMcpServerConfig,
  type CapabilityTokenBinding,
  type ConsumeApprovalTicketInput,
  type CreateInternalCapabilityAuthorizerOptions,
  type CreateInternalSkillsCapabilityHandlerOptions,
  type CreateInternalTerminalCapabilityHandlerOptions,
  type InternalAgentsCapabilityHandler,
  type InternalCapabilityBridgeOptions,
  type InternalCapabilityScope,
  type InternalCapabilityServerName,
  type InternalConfigCapabilityHandler,
  type InternalSearchCapabilityHandler,
  type InternalSkillsCapabilityHandler,
  type InternalTerminalCapabilityHandler,
  type InternalWorkCapabilityHandler,
  type IssueCapabilityTokenInput,
  type IssuedCapabilityToken,
  type MetisWorkToolCallerLike,
  type RecordApprovalTicketInput,
} from "./internal-capability-bridge.ts";
import {
  CAPABILITY_MCP_PROTOCOL_VERSION,
  DEFAULT_MAX_SHIM_LINE_BYTES,
  MAX_AGENTS_TOOLS_SCHEMA_BYTES,
  MAX_CAPABILITY_TOOL_OUTPUT_BYTES,
  MAX_CONFIG_TOOLS_SCHEMA_BYTES,
  MAX_SEARCH_TOOLS_SCHEMA_BYTES,
  MAX_SKILLS_TOOLS_SCHEMA_BYTES,
  MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
  MAX_WORK_TOOLS_SCHEMA_BYTES,
  createCapabilityMcpShimDispatcher,
  formatCapabilityToolOutput,
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
  parseCapabilityMcpShimArgs,
  parseWorkMcpRoleEnv,
  runCapabilityMcpShimCli,
  serveCapabilityMcpStdio,
  type CapabilityMcpServerKind,
  type CapabilityMcpShimCliDeps,
  type CapabilityMcpShimDispatcher,
  type CapabilityMcpShimDispatcherOptions,
  type CapabilityMcpToolDefinition,
  type ServeCapabilityMcpStdioOptions,
} from "./metis-capability-mcp-shim.ts";
import {
  METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES,
  METIS_FILE_ARTIFACT_MAX_TEXT_BYTES,
  MetisFileArtifactStore,
  MetisFileArtifactStoreError,
  normalizeMetisArtifactRelativePath,
  validateWorkspaceOutputPath,
  type MetisArtifactKind,
  type MetisFileArtifactStoreErrorCode,
  type MetisFileArtifactStoreOptions,
  type MirrorArtifactsFromSessionInput,
  type MirrorArtifactsFromSessionResult,
  type SaveMetisFileArtifactInput,
  type ValidateWorkspaceOutputPathInput,
  type ValidatedWorkspaceOutputPath,
} from "./metis-file-artifact-store.ts";
import {
  DEFAULT_UNIFIED_DIFF_MAX_LINES,
  MAX_CONFIG_TOOL_JSON_BYTES,
  MetisConfigService,
  buildUnifiedTextDiff,
  type MetisConfigNativeToolCallContext,
  type MetisConfigNativeToolResult,
  type MetisConfigProposePreview,
  type MetisConfigServiceOptions,
  type MetisConfigToolName,
} from "./metis-config-service.ts";
import {
  DEFAULT_MAX_ACTIVE_CHILDREN,
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_DELEGATION_JSON_BYTES,
  MAX_WAIT_TIMEOUT_MS,
  MetisDelegationService,
  isActiveDelegationSnapshotStatus,
  type DelegationHostRuntimeLike,
  type DelegationChildLifecycleEvent,
  type DelegationChildLifecycleKind,
  type DelegationChildSnapshot,
  type DelegationSessionMeta,
  type DelegationSessionMetaStoreLike,
  type DelegationWorkBindErrorResult,
  type DelegationWorkBindPrepareResult,
  type DelegationWorkBinderLike,
  type MetisDelegationNativeToolCallContext,
  type MetisDelegationNativeToolResult,
  type MetisDelegationServiceOptions,
  type MetisDelegationToolName,
  type ReconciledPersistedChildResult,
} from "./metis-delegation-service.ts";
import {
  evaluateAgyHookInput,
  evaluateAgyPolicyDecision,
  matchAgyHookGlobPath,
  stripAgyToolNamespace,
  type AgyPreToolUseHookDecision,
  type AgySessionHookPolicyFile,
} from "./agy-hook-shim.ts";
import {
  composeMetisPromptStack,
  detectModelPromptTrait,
  type ComposeMetisPromptStackInput,
  type ComposedMetisPromptStack,
  type MetisPromptSection,
  type ModelPromptTrait,
} from "./prompt-stack.ts";
import {
  BUILTIN_METIS_ROLES,
  MetisRoleRegistry,
  MetisRoleRegistryError,
  type DeleteRoleResult,
  type MetisRoleRegistryErrorCode,
  type MetisRoleRegistryOptions,
  type SaveRoleInput,
  type SaveRoleResult,
} from "./roles.ts";
import {
  MetisSessionPolicyRegistry,
  normalizeEvalPathAgainstCwd,
  type AddSessionGrantInput,
  type AgentBaseSessionPolicyProviderLike,
  type AgentBaseToolExecutionLike,
  type BindSessionRoleInput,
  type MetisSessionPolicyRegistryOptions,
  type PersistedSessionMetaEntry,
  type SessionPolicyBinding,
} from "./session-policy-registry.ts";
import {
  buildPermissionEvalRequestFromAcp,
  buildPermissionEvalRequestFromMcpCall,
  classifyAcpPermissionRequest,
  decideAcpPermission,
  evaluateAcpRolePermission,
  evaluateRolePermissionWithBuiltinSemantics,
  isTerminalExecDeniedInRole,
  legacyHostPermissionModeFromAcpMode,
  parseAcpPermissionMcpCall,
  resolveCanonicalPath,
  type AcpPermissionActionClass,
  type AcpPermissionPolicyDecision,
  type BuildMcpPermissionEvalRequestInput,
  type EvaluateAcpRolePermissionInput,
  type EvaluateRolePermissionWithBuiltinSemanticsInput,
} from "./permission-policy.ts";
import {
  ACP_ROUTES,
  DEFAULT_METIS_ACP_MAX_CONCURRENT_TURNS,
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  deriveModelCatalogFromConfigOptions,
  normalizeAcpDriverId,
  redactSensitiveElicitationContent,
  resolveAcpMaxConcurrentTurns,
  resolveWorkMcpRoleForSession,
  toHostEngineCapabilities,
  toPublicAuthMethods,
  type AcpArtifactUpdateSessionEvent,
  type AcpBroadcastQuotaUpdateEvent,
  type AcpEngineSummary,
  type AcpEnginesConfigFile,
  type AcpMemoryDiagnostics,
  type AcpPendingElicitationView,
  type AcpPendingPermissionView,
  type AcpQuestionRequestSessionEvent,
  type AcpQuestionResolvedSessionEvent,
  type AcpQuotaRefreshDriverMeta,
  type AcpQuotaRefreshOptions,
  type AcpQuotaRefreshResponse,
  type AcpSessionEvent,
  type AcpSessionEventEnvelope,
  type AcpSessionSummary,
  type AcpSubagentChildMode,
  type AcpSubagentChildSummary,
  type AcpSubagentMode,
  type AcpSubagentSource,
  type AcpSubagentTiming,
  type AcpSystemNoticeSessionEvent,
  type AcpTrackedSessionState,
  type MetisAcpServiceOptions,
  type StoredCustomDriver,
} from "./acp-service.ts";
import {
  AuthTerminalError,
  AuthTerminalManager,
  DEFAULT_AUTH_TERMINAL_MAX_CONCURRENT_SESSIONS,
  DEFAULT_AUTH_TERMINAL_MAX_DURATION_MS,
  DEFAULT_AUTH_TERMINAL_MAX_OUTPUT_BYTES,
  DEFAULT_AUTH_TERMINAL_SIGKILL_GRACE_MS,
  MAX_AUTH_TERMINAL_INPUT_CHARS,
  type AuthTerminalClearTimeoutFn,
  type AuthTerminalErrorCode,
  type AuthTerminalManagerOptions,
  type AuthTerminalProcess,
  type AuthTerminalSetTimeoutFn,
  type AuthTerminalSpawnFn,
  type AuthTerminalSpawnRequest,
  type AuthTerminalTimerHandle,
  type StartAuthTerminalOptions,
} from "./auth-terminal-manager.ts";
import { createAuthExchangeHandler } from "./auth-exchange.ts";
import {
  ACP_RUNTIME_CAPABILITIES,
  DSH_RUNTIME_CAPABILITIES,
  HostRuntimeError,
  MAX_HOST_RUNTIME_BODY_BYTES,
  MAX_SKILL_INSTALL_BODY_BYTES,
  METIS_PLATFORM_COMMANDS,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDelegationHostRuntimeAdapter,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  isSidecarSessionSummary,
  mapDshPresetToHostPermissionMode,
  pruneInternalWorkspacesFromDshRegistry,
  toAcpHostRuntimeCapabilities,
  toAcpHostSessionSummary,
  type AcpCapabilitiesLike,
  type AcpConfigOptionChoiceLike,
  type AcpConfigOptionLike,
  type AcpEngineServiceLike,
  type AcpEngineSummaryLike,
  type AcpMcpServerSpecLike,
  type AcpPendingElicitationViewLike,
  type AcpPendingPermissionLike,
  type AcpPromptBlockLike,
  type AcpSessionEventsResultLike,
  type AcpSessionViewLike,
  type AcpSlashCommandLike,
  type AcpTurnTelemetryLike,
  type AcpUsageLike,
  type CreateDshEngineRuntimeOptions,
  type DshAgentDefaultModelLike,
  type DshAgentLike,
  type DshAgentModelLike,
  type DshAgentsLike,
  type DshCommandDescriptorLike,
  type DshCommandExecutionLike,
  type DshCommandsLike,
  type DshHostContextLike,
  type DshModelSelectionLike,
  type DshPermissionPresetsLike,
  type DshPromptContentPartLike,
  type DshRemoteErrorLike,
  type DshResolveAgentResultLike,
  type DshSessionAttachmentRequestLike,
  type DshSessionAttachmentResultLike,
  type DshSessionAttachmentSpecLike,
  type DshSessionControllerLike,
  type DshSessionCreateRequestLike,
  type DshSessionCreateValueLike,
  type DshSessionEventsPageLike,
  type DshSessionEventsRequestLike,
  type DshSessionForkRequestLike,
  type DshSessionForkValueLike,
  type DshSessionHeaderLike,
  type DshSessionLike,
  type DshSessionPromptRequestLike,
  type DshSessionSelectModelRequestLike,
  type DshSessionSelectModelValueLike,
  type DshSessionSummaryLike,
  type DshSubagentPromptRequestLike,
  type DshSubagentsLike,
  type DshWorkspaceControllerLike,
  type DshWorkspaceItemLike,
  type DshWorkspaceRegistryLike,
  type HostDelegationServiceLike,
  type HostEngineRuntime,
  type HostRuntimeErrorCode,
  type HostSlashCommandExecuteResult,
  type MetisHostRuntimeOptions,
} from "./host-runtime.ts";
import {
  DEFAULT_SESSION_CATALOG_COALESCE_MS,
  DEFAULT_SESSION_EVENT_COALESCE_MS,
  MAX_SESSION_EVENTS_WAIT_MS,
  SessionEventBus,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
  type SessionEventBusOptions,
  type SessionEventWaitResult,
  type SessionMetaVersionInput,
  type WaitForCatalogChangeOptions,
  type WaitForCatalogChangeResult,
  type WaitForSessionChangeOptions,
} from "./session-event-bus.ts";
import {
  extractDshRecordSeq,
  mapAcpTrackedStateToHostState,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
  toHostSessionConfigOptions,
  type AcpEventEnvelope,
  type NormalizeAcpEventsContext,
  type NormalizeDshEventsOptions,
} from "./host-runtime-events.ts";
import {
  normalizeRawQuotaUpdateEvent,
  sanitizeQuotaErrorMessage,
  toProtocolQuotaMeter,
  toProtocolQuotaPool,
  toProviderQuotaSnapshot,
  type AcpQuotaMeterLike,
  type AcpQuotaPoolLike,
  type AcpQuotaSnapshotLike,
  type AcpQuotaSnapshotMappingInput,
  type AcpQuotaTierLike,
  type NormalizeAcpQuotaEventContext,
} from "./quota-mapper.ts";
import {
  EMPTY_HOST_MCP_CATALOG_PROVIDER,
  METIS_WORK_MCP_SERVER_NAME,
  buildWorkMcpCatalogSummary,
  createHostMcpCatalogProvider,
  estimateMcpToolSchemasBytes,
  isMetisWorkMcpServerName,
  normalizeHostMcpTransport,
  sanitizeHostMcpServerSummary,
  type CreateHostMcpCatalogProviderOptions,
  type DshMcpKeyValueMapOrPairsLike,
  type DshMcpManagerLike,
  type DshMcpManagerServerEntryLike,
  type DshMcpManagerStatusLike,
  type DshMcpManagerViewLike,
  type DshMcpManagerVolatileLike,
  type DshSettingsLike,
  type DshSettingsNamespaceLike,
  type DshToolSchemaLike,
  type DshToolsRegistryLike,
  type HostBuiltinMcpCatalogEntry,
  type HostBuiltinMcpDisplaySpec,
  type HostBuiltinMcpServerSpec,
  type HostMcpCatalogProvider,
  type HostMcpContextLike,
} from "./mcp-catalog.ts";
import {
  MetisHostExecutorDriver,
  createMetisHostExecutorDriver,
  resolveWorkMcpRoleForStart,
  type MetisHostDshSessionPolicy,
  type MetisHostExecutorDriverOptions,
  type MetisHostExecutorTarget,
  type MetisHostRuntimeLike,
} from "./work-executor-driver.ts";
import {
  DEFAULT_SIDECAR_COALESCE_MS,
  DEFAULT_SIDECAR_HUB_CAPACITY,
  DEFAULT_WORK_EVENT_BUS_CAPACITY,
  MAX_STREAM_EVENTS_LIMIT,
  MAX_STREAM_WAIT_MS,
  SidecarStreamHub,
  WorkHostEventBus,
  type PublishWorkStreamEventInput,
  type SidecarActiveTurn,
  type SidecarStreamHubOptions,
  type WaitWorkStreamEventsOptions,
  type WorkHostEventBusOptions,
} from "./work-event-bus.ts";
import {
  MAX_SIDECAR_VIEWPORT_SNIPPET_BYTES,
  MAX_WORK_HTTP_BODY_BYTES,
  MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
  METIS_WORK_ROUTE_DEFS,
  MetisWorkService,
  OWNER_UNDO_GRACE_WINDOW_MS,
  WorkHttpError,
  attachDelegationWorkLifecycleSync,
  buildWorkMermaidGraph,
  createDelegationWorkBinder,
  createWorkFetchHandler,
  enforceWorkIntentionalFriction,
  resolvePrimaryTopLevelSessionId,
  sanitizeViewportSnippet,
  type CreateDelegationWorkBinderOptions,
  type MetisWorkHostRuntimeLike,
  type MetisWorkServiceOptions,
  type MetisWorkWorkspaceGitServiceLike,
  type ResolvePrimaryTopLevelSessionOptions,
  type WorkRouteDef,
} from "./work-http.ts";
import {
  WorkLeaseCoordinator,
  type AcquireWorkLeaseInput,
  type AcquireWorkLeaseResult,
  type ReleaseWorkLeasesOptions,
  type ReleaseWorkLeasesResult,
  type WorkGitStatusProbeResult,
  type WorkLeaseCoordinatorOptions,
  type WorkLeaseGitServiceLike,
} from "./work-leases.ts";
import {
  WorkArtifactBridge,
  isBinaryWorkArtifact,
  type HarvestRunCompletionArtifactsInput,
  type HarvestRunCompletionArtifactsResult,
  type MirrorSessionArtifactToWorkOptions,
  type WorkArtifactBridgeOptions,
} from "./work-artifact-bridge.ts";
import {
  INTAKE_DEPENDS_ON_BLOCK_CONFIDENCE,
  INTAKE_DEPENDS_ON_RELATE_CONFIDENCE,
  SMART_TITLE_MAX_CHARS,
  applyIntakeDependsOnInTx,
  buildIntakeShapingSuggestions,
  detectAndSerializeFileOverlap,
  extractSmartIntakeTitle,
  extractWorkspaceFilePaths,
  handleProposeSplitSignal,
  handleReportBlockerSignal,
  listGitCheckoutModifiedFiles,
  materializeSplit,
  normalizeDecompositionProposalPayload,
  notifyDownstreamOnCompost,
  overrideBlock,
  type ApplyIntakeDependencyResult,
  type CompostedBlockerNotice,
  type DetectFileOverlapOptions,
  type FileOverlapSerializationResult,
  type MaterializeSplitOptions,
  type MaterializeSplitResult,
  type NotifyDownstreamOnCompostOptions,
  type OverrideBlockOptions,
  type OverrideBlockResult,
  type ProposeSplitSignalOptions,
  type ProposeSplitSignalResult,
  type ReportBlockerSignalOptions,
  type ReportBlockerSignalResult,
  type SmartIntakeTitleInput,
  type SmartIntakeTitleResult,
  type StoredSplitProposal,
} from "./work-auto-deps.ts";
import {
  DEFAULT_CASCADE_DELAY_MS,
  DEFAULT_HYGIENE_INTERVAL_MS,
  DEFAULT_MAX_AUTO_CONCURRENCY,
  DEFAULT_MAX_AUTO_NUDGES,
  DEFAULT_MAX_AUTO_REWORK,
  DEFAULT_MAX_CONSECUTIVE_ERRORS,
  WorkLifecycleReactor,
  hasUnresolvedConflictMarkersInDiff,
  runDeterministicReviewPreGate,
  type DeterministicReviewPreGateResult,
  type ReactorHostRuntimeLike,
  type ReactorTimerFunctions,
  type WorkLifecycleReactorOptions,
} from "./work-reactor.ts";
export {
  DEFAULT_HOST_DISPOSE_GRACE_MS,
  DEFAULT_HOST_DRAIN_TIMEOUT_MS,
  HostLifecycleCoordinator,
  MAX_HOST_DRAIN_TIMEOUT_MS,
  MIN_HOST_DRAIN_TIMEOUT_MS,
  parseHostDrainTimeoutMs,
  type DrainAndParkOptions,
  type HostDrainExecutionCounts,
  type HostDrainState,
  type HostDrainStateChangeEvent,
  type HostLifecycleCoordinatorOptions,
};
export {
  buildCompactTranscriptRecoveryDigest,
  type PersistedQueuedAcpPromptEntry,
} from "./acp-service.ts";
export {
  CRASH_RECOVERY_WINDOW_MS,
  MAX_CONSECUTIVE_CRASH_RECOVERIES,
  hasUnresolvedConflictMarkersInDiff,
  runDeterministicReviewPreGate,
  type BootRecoveryCandidate,
  type BootRecoveryDelegationOutcome,
  type BootRecoveryResult,
  type DeterministicReviewPreGateResult,
  type PersistedWorkRuntimeState,
  type WorkHostRestartRecoveryTrait,
} from "./work-reactor.ts";
export {
  parseWorkToolPolicyEnv,
  resolveWorkMcpRoleProfile,
  resolveWorkToolPolicyForMetisRole,
  type ResolveWorkToolPolicyForMetisRoleOptions,
} from "./work-tool-policy.ts";
export { isAuditOrReviewerRole } from "./prompt-stack.ts";
export {
  captureInPlaceGitBaseline,
  type InPlaceGitBaselineSnapshot,
} from "./work-leases.ts";
export {
  MAX_AUTO_INTEGRATION_ATTEMPTS,
  WorkIntegrationQueue,
  type EnqueueWorkLandingOptions,
  type EnqueueWorkLandingResult,
  type IntegrationContractVerifyResult,
  type TriggerIntegrationRebaseInput,
  type TriggerIntegrationRebaseResult,
  type WorkIntegrationQueueOptions,
} from "./work-integration-queue.ts";
export {
  detectSharedContractDrift,
  isSharedContractAnchorPath,
  type SharedContractDriftResult,
} from "./work-auto-deps.ts";
export {
  extractRunTouchedRelativePaths,
  type RunTouchedPathsSummary,
} from "./work-artifact-bridge.ts";
export type {
  HostExecutionContextNotice,
  HostSystemExecutionTurnInput,
  PreparedTurnExecutionContext,
  WorkSessionExecutionBridge,
} from "./host-runtime.ts";
export type { SessionWorkDeliveryCursor } from "./session-policy-registry.ts";
import {
  createAgyBrainArtifactReader,
  diffSessionArtifacts,
  toMetisSessionArtifact,
  toMetisSessionArtifactContent,
  type AgyBrainArtifactReader,
  type HostSessionArtifactProvider,
  type HostSessionArtifactReadTarget,
  type SessionArtifactsDiffResult,
} from "./session-artifacts.ts";
import { loadOrCreateNodeIdentity } from "./node-identity.ts";
import { startNodeTunnelClient, type NodeTunnelClient } from "./tunnel.ts";
import {
  WORKSPACE_DIFF_PATH,
  WorkspaceDiffError,
  computeWorkspaceGitDiff,
  createWorkspaceDiffFetchHandler,
  parseUnifiedGitDiff,
  type ComputeWorkspaceGitDiffOptions,
  type DiffGitCommandRunner,
  type DiffGitExecResult,
  type WorkingTreeDiffFile,
  type WorkingTreeDiffHunk,
  type WorkingTreeDiffWireResponse,
} from "./workspace-git-diff.ts";
import {
  expandHostCwd,
  mergePathEntries,
  probeHostUserShellPath,
  resetHostUserShellPathCache,
  resolveHostCommandEnv,
  resolveHostUserShellPath,
  type ProbeHostUserShellPathOptions,
  type ResolveHostCommandEnvOptions,
} from "./host-runtime-env.ts";
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_RECURSIVE_LIST_LIMIT,
  DEFAULT_RECURSIVE_SEARCH_LIMIT,
  HOST_FILES_PATH,
  HOST_FILE_PATH,
  MAX_RECURSIVE_DEPTH,
  MAX_RECURSIVE_LIST_LIMIT,
  MAX_RECURSIVE_SCANNED,
  MAX_SVG_BYTES,
  MAX_WORKSPACE_FILE_WRITE_BYTES,
  RECURSIVE_SKIP_DIR_NAMES,
  WORKSPACE_FILES_PATH,
  WORKSPACE_FILE_PATH,
  WorkspaceFilesError,
  createWorkspaceFilesFetchHandler,
  detectImageMimeType,
  handleHostFileRequest,
  handleWorkspaceFileRequest,
  handleWorkspaceFileWriteRequest,
  listHostFiles,
  listWorkspaceFiles,
  readHostFile,
  readWorkspaceFile,
  writeWorkspaceFile,
  type HostFileListEntry,
  type HostFileReadWireResponse,
  type HostFilesListWireResponse,
  type ListHostFilesOptions,
  type ListWorkspaceFilesOptions,
  type ReadHostFileOptions,
  type ReadWorkspaceFileOptions,
  type WorkspaceFileEntryType,
  type WorkspaceFileListEntry,
  type WorkspaceFileReadWireResponse,
  type WorkspaceFileWriteWireResponse,
  type WorkspaceFilesFetchHandlerOptions,
  type WorkspaceFilesListWireResponse,
  type WriteWorkspaceFileOptions,
} from "./workspace-files.ts";
import {
  WORKSPACE_GIT_CHECKOUT_PATH,
  WORKSPACE_GIT_PATH,
  WORKSPACE_GIT_WORKTREE_PATH,
  WORKSPACE_GIT_WORKTREE_REMOVE_PATH,
  WORKSPACE_GIT_WORKTREES_PATH,
  WORKSPACE_PATHS_CHECK_PATH,
  WorkspaceGitError,
  WorkspaceGitService,
  createWorkspaceGitFetchHandler,
  collectMergeBaseDiff,
  commitScopedChanges,
  fastForwardTargetBranch,
  isValidGitBranchName,
  isValidGitRef,
  parseGitForEachRefBranches,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  probeWorkspaceGitHead,
  resolveDefaultTargetBranch,
  squashAndRebaseOntoTarget,
  type CommitScopedChangesOptions,
  type CommitScopedChangesResult,
  type ExecGitResult,
  type FastForwardTargetBranchOptions,
  type FastForwardTargetBranchResult,
  type GitCommandRunner,
  type MergeBaseDiffResult,
  type ParsedGitWorktreePorcelainEntry,
  type ProbeWorkspaceGitHeadOptions,
  type SquashAndRebaseOptions,
  type SquashAndRebaseResult,
  type WorkspaceGitBranchInfo,
  type WorkspaceGitCheckoutRequest,
  type WorkspaceGitMergeState,
  type WorkspaceGitServiceOptions,
  type WorkspaceGitWireResponse,
  type WorkspaceGitWorktreeEntry,
  type WorkspaceGitWorktreeRemoveRequest,
  type WorkspaceGitWorktreeRemoveWireResponse,
  type WorkspaceGitWorktreeRequest,
  type WorkspaceGitWorktreeWireResponse,
  type WorkspaceGitWorktreesWireResponse,
  type WorkspacePathCheckEntry,
  type WorkspacePathsCheckWireResponse,
} from "./workspace-git.ts";
import {
  BUILTIN_METIS_SKILLS,
  BUILTIN_METIS_SKILL_MAP,
  type BuiltinMetisSkillDefinition,
} from "./builtin-skills.ts";
import {
  MetisSkillRegistry,
  MetisSkillRegistryError,
  auditSkillDirectory,
  buildSkillTrustKey,
  computeSkillDirectoryHash,
  resolveProjectRootForSkills,
  safeRemoveSkillTree,
  type LoadSkillResult,
  type MetisSkillRegistryOptions,
} from "./skills.ts";
import {
  executeSkillScript,
  resolveSkillScriptExecPlan,
  type ExecuteSkillScriptInput,
  type ExecuteSkillScriptResult,
  type SkillScriptExecPlan,
} from "./skill-runner.ts";
import {
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES,
  SkillArchiveError,
  buildTarGzBuffer,
  buildZipBuffer,
  extractSkillArchiveBuffer,
  extractTarBuffer,
  extractTarGzBuffer,
  extractZipBuffer,
  writeArchiveEntriesToDir,
  type ExtractArchiveOptions,
  type ExtractedArchiveEntry,
} from "./skill-archive.ts";
import {
  DEFAULT_LLM_AUDIT_TIMEOUT_MS,
  DEFAULT_MAX_LLM_AUDIT_BYTES,
  MetisSkillLlmAuditor,
  encodeUntrustedSkillForAudit,
  type EncodedUntrustedSkillPayload,
  type MetisSkillLlmAuditorOptions,
  type SkillAuditInputFile,
  type SkillLlmAuditPromptCall,
  type SkillLlmAuditRawResponse,
  type SkillSidecarLlmCaller,
} from "./skill-auditor.ts";
import {
  MetisSkillPackageManager,
  buildSimpleUnifiedDiff,
  parseExternalSkillSource,
  type ExecGitFn,
  type MetisSkillPackageManagerOptions,
  type ParsedExternalSkillSource,
} from "./skill-package-manager.ts";

export {
  AuthorizedDeviceStore,
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
} from "@metis/protocol";
export {
  DEFAULT_SIDECAR_COALESCE_MS,
  DEFAULT_SIDECAR_HUB_CAPACITY,
  DEFAULT_WORK_EVENT_BUS_CAPACITY,
  MAX_STREAM_EVENTS_LIMIT,
  MAX_STREAM_WAIT_MS,
  SidecarStreamHub,
  WorkHostEventBus,
  type PublishWorkStreamEventInput,
  type SidecarActiveTurn,
  type SidecarStreamHubOptions,
  type WaitWorkStreamEventsOptions,
  type WorkHostEventBusOptions,
};
export {
  MAX_SIDECAR_VIEWPORT_SNIPPET_BYTES,
  MAX_WORK_HTTP_BODY_BYTES,
  MAX_WORK_HTTP_MULTIMODAL_BODY_BYTES,
  METIS_WORK_ROUTE_DEFS,
  MetisWorkService,
  OWNER_UNDO_GRACE_WINDOW_MS,
  WorkHttpError,
  attachDelegationWorkLifecycleSync,
  buildWorkMermaidGraph,
  createDelegationWorkBinder,
  createWorkFetchHandler,
  enforceWorkIntentionalFriction,
  resolvePrimaryTopLevelSessionId,
  sanitizeViewportSnippet,
  type CreateDelegationWorkBinderOptions,
  type MetisWorkHostRuntimeLike,
  type MetisWorkServiceOptions,
  type MetisWorkWorkspaceGitServiceLike,
  type ResolvePrimaryTopLevelSessionOptions,
  type WorkRouteDef,
};
export {
  WorkLeaseCoordinator,
  type AcquireWorkLeaseInput,
  type AcquireWorkLeaseResult,
  type ReleaseWorkLeasesOptions,
  type ReleaseWorkLeasesResult,
  type WorkGitStatusProbeResult,
  type WorkLeaseCoordinatorOptions,
  type WorkLeaseGitServiceLike,
};
export {
  WorkArtifactBridge,
  isBinaryWorkArtifact,
  type HarvestRunCompletionArtifactsInput,
  type HarvestRunCompletionArtifactsResult,
  type MirrorSessionArtifactToWorkOptions,
  type WorkArtifactBridgeOptions,
};
export {
  INTAKE_DEPENDS_ON_BLOCK_CONFIDENCE,
  INTAKE_DEPENDS_ON_RELATE_CONFIDENCE,
  SMART_TITLE_MAX_CHARS,
  applyIntakeDependsOnInTx,
  buildIntakeShapingSuggestions,
  detectAndSerializeFileOverlap,
  extractSmartIntakeTitle,
  extractWorkspaceFilePaths,
  handleProposeSplitSignal,
  handleReportBlockerSignal,
  listGitCheckoutModifiedFiles,
  materializeSplit,
  normalizeDecompositionProposalPayload,
  notifyDownstreamOnCompost,
  overrideBlock,
  type ApplyIntakeDependencyResult,
  type CompostedBlockerNotice,
  type DetectFileOverlapOptions,
  type FileOverlapSerializationResult,
  type MaterializeSplitOptions,
  type MaterializeSplitResult,
  type NotifyDownstreamOnCompostOptions,
  type OverrideBlockOptions,
  type OverrideBlockResult,
  type ProposeSplitSignalOptions,
  type ProposeSplitSignalResult,
  type ReportBlockerSignalOptions,
  type ReportBlockerSignalResult,
  type SmartIntakeTitleInput,
  type SmartIntakeTitleResult,
  type StoredSplitProposal,
};
export {
  DEFAULT_CASCADE_DELAY_MS,
  DEFAULT_HYGIENE_INTERVAL_MS,
  DEFAULT_MAX_AUTO_CONCURRENCY,
  DEFAULT_MAX_AUTO_NUDGES,
  DEFAULT_MAX_AUTO_REWORK,
  DEFAULT_MAX_CONSECUTIVE_ERRORS,
  WorkLifecycleReactor,
  type ReactorHostRuntimeLike,
  type ReactorTimerFunctions,
  type WorkLifecycleReactorOptions,
};
export {
  ACP_RUNTIME_CAPABILITIES,
  DSH_RUNTIME_CAPABILITIES,
  HostRuntimeError,
  METIS_PLATFORM_COMMANDS,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDelegationHostRuntimeAdapter,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  isSidecarSessionSummary,
  mapDshPresetToHostPermissionMode,
  pruneInternalWorkspacesFromDshRegistry,
  toAcpHostRuntimeCapabilities,
  toAcpHostSessionSummary,
  type AcpCapabilitiesLike,
  type AcpConfigOptionChoiceLike,
  type AcpConfigOptionLike,
  type AcpEngineServiceLike,
  type AcpEngineSummaryLike,
  type AcpMcpServerSpecLike,
  type AcpPendingElicitationViewLike,
  type AcpPendingPermissionLike,
  type AcpPromptBlockLike,
  type AcpSessionEventsResultLike,
  type AcpSessionViewLike,
  type AcpSlashCommandLike,
  type AcpTurnTelemetryLike,
  type AcpUsageLike,
  type CreateDshEngineRuntimeOptions,
  type DshAgentDefaultModelLike,
  type DshAgentLike,
  type DshAgentModelLike,
  type DshAgentsLike,
  type DshCommandDescriptorLike,
  type DshCommandExecutionLike,
  type DshCommandsLike,
  type DshHostContextLike,
  type DshModelSelectionLike,
  type DshPermissionPresetsLike,
  type DshPromptContentPartLike,
  type DshRemoteErrorLike,
  type DshResolveAgentResultLike,
  type DshSessionAttachmentRequestLike,
  type DshSessionAttachmentResultLike,
  type DshSessionAttachmentSpecLike,
  type DshSessionControllerLike,
  type DshSessionCreateRequestLike,
  type DshSessionCreateValueLike,
  type DshSessionEventsPageLike,
  type DshSessionEventsRequestLike,
  type DshSessionForkRequestLike,
  type DshSessionForkValueLike,
  type DshSessionHeaderLike,
  type DshSessionLike,
  type DshSessionPromptRequestLike,
  type DshSessionSelectModelRequestLike,
  type DshSessionSelectModelValueLike,
  type DshSessionSummaryLike,
  type DshSubagentPromptRequestLike,
  type DshSubagentsLike,
  type DshWorkspaceControllerLike,
  type DshWorkspaceItemLike,
  type DshWorkspaceRegistryLike,
  type HostDelegationServiceLike,
  type HostEngineRuntime,
  type HostRuntimeErrorCode,
  type HostSlashCommandExecuteResult,
  type MetisHostRuntimeOptions,
};
export {
  BUILTIN_METIS_ROLES,
  MetisRoleRegistry,
  MetisRoleRegistryError,
  type DeleteRoleResult,
  type MetisRoleRegistryErrorCode,
  type MetisRoleRegistryOptions,
  type SaveRoleInput,
  type SaveRoleResult,
};
export {
  composeMetisPromptStack,
  detectModelPromptTrait,
  type ComposeMetisPromptStackInput,
  type ComposedMetisPromptStack,
  type MetisPromptSection,
  type ModelPromptTrait,
};
export {
  MetisSessionPolicyRegistry,
  normalizeEvalPathAgainstCwd,
  type AddSessionGrantInput,
  type AgentBaseSessionPolicyProviderLike,
  type AgentBaseToolExecutionLike,
  type BindSessionRoleInput,
  type MetisSessionPolicyRegistryOptions,
  type PersistedSessionMetaEntry,
  type SessionPolicyBinding,
};
export {
  AgyRoleCompiler,
  computeAgyToolProfileName,
  shouldAttachMetisAgents,
  shouldAttachMetisConfig,
  shouldAttachMetisSearch,
  shouldAttachMetisSkills,
  shouldAttachMetisTerminal,
  shouldAttachMetisWork,
  shouldEnableMetisSkillRun,
  type AgyBackendMode,
  type AgyRoleCompilerOptions,
  type CompileAgyRoleOptions,
  type CompiledAgyRole,
};
export {
  DefaultModelStore,
  DefaultModelValidationError,
  type DefaultModelChangeListener,
  type DefaultModelStoreOptions,
};
export {
  EnvSettingsStore,
  type EnvSettingsChangeListener,
  type EnvSettingsStoreOptions,
};
export {
  DEFAULT_FAST_MODEL_CONFIG,
  FastModelStore,
  FastModelValidationError,
  resolveEffectiveSlotConfig,
  type FastModelChangeListener,
  type FastModelStoreClock,
  type FastModelStoreOptions,
  type ResolvedFastModelSlot,
};
export {
  DEFAULT_ASK_TIMEOUT_MS,
  DEFAULT_DECISION_TIMEOUT_MS,
  FastDecisionError,
  FastDecisionService,
  MAX_DECISION_TIMEOUT_MS,
  classifyIpAddress,
  resolveFastModelCredential,
  unwrapIpv4MappedIpv6,
  validateAndResolveEndpointUrl,
  type DnsLookupAddress,
  type DnsLookupFn,
  type EndpointValidationOptions,
  type FastAskHistoryMessage,
  type FastAskRequest,
  type FastAskResult,
  type FastDecisionErrorCode,
  type FastDecisionHostRuntimeLike,
  type FastDecisionPort,
  type FastDecisionServiceOptions,
  type FastIntakeClassifyInput,
  type FastIntakeClassifyResult,
  type FastModelCredentialResolver,
  type FetchLike,
  type IpAddressClass,
  type ValidatedEndpointUrl,
};
export {
  ProjectEnvResolver,
  decodeDirenvWatches,
  type DirenvBinaryProbeResult,
  type DirenvExportJsonOptions,
  type DirenvExportJsonResult,
  type DirenvWatchEntry,
  type ProjectEnvResolution,
  type ProjectEnvResolverOptions,
  type WatchPathStatSnapshot,
};
export {
  DEFAULT_HELPER_TIMEOUT_MS,
  DEFAULT_SLICE_TASKS_MAX,
  DEFAULT_TASK_TASKS_MAX,
  DEFAULT_TERMINAL_SLICE_NAME,
  DirectProcessGroupIsolator,
  SHIELDED_SYSTEMD_RUN_ENV_KEYS,
  SystemdUserScopeIsolator,
  computeTerminalResourceQuotas,
  formatHumanByteSize,
  isValidSystemdSliceName,
  parseHumanByteSize,
  parseTerminalIsolationEnvOverrides,
  resolveEffectiveHostMemoryBytes,
  resolveSystemdSliceRelativeCgroupPath,
  type DirectProcessGroupIsolatorOptions,
  type ExecFileHelperFn,
  type HelperExecResult,
  type IsolatedTaskTerminationDiagnosis,
  type IsolatorLogger,
  type ParsedTerminalEnvOverrides,
  type ProcessIsolationBackendKind,
  type ProcessTreeIsolator,
  type ProcessTreeSpawnPlan,
  type SystemdUserScopeIsolatorOptions,
  type TerminalResourceQuotaOverrides,
  type TerminalResourceQuotas,
};
export {
  DEFAULT_FOREGROUND_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_WAIT_MS,
  MAX_INLINE_JSON_BYTES,
  MAX_INLINE_OUTPUT_BYTES,
  MAX_OUTPUT_WAIT_MS,
  MAX_RING_BUFFER_BYTES,
  MAX_RUNNING_TASKS_PER_SESSION,
  MAX_TASKS_PER_SESSION,
  MAX_TIMEOUT_MS,
  MetisTerminalService,
  MetisTerminalServiceError,
  STREAM_THROTTLE_MS,
  type MetisRunCommandInput,
  type MetisRunCommandResult,
  type MetisTaskControlInput,
  type MetisTaskControlResult,
  type MetisTaskListInput,
  type MetisTaskListResult,
  type MetisTaskOutputInput,
  type MetisTaskOutputResult,
  type MetisTaskSummary,
  type MetisTerminalEnvResolverLike,
  type MetisTerminalOutputChunkEvent,
  type MetisTerminalServiceErrorCode,
  type MetisTerminalServiceOptions,
  type MetisTerminalTaskStatus,
};
export {
  DEFAULT_MAX_NODE_SCAN_FILES,
  DEFAULT_RG_TIMEOUT_MS,
  DEFAULT_SEARCH_CONTENT_MAX_RESULTS,
  DEFAULT_SEARCH_FILES_MAX_RESULTS,
  MAX_NODE_SCAN_FILE_BYTES,
  MAX_SEARCH_CONTENT_MAX_RESULTS,
  MAX_SEARCH_FILES_MAX_RESULTS,
  MAX_SEARCH_JSON_BYTES,
  MAX_SEARCH_LINE_CHARS,
  MetisSearchService,
  MetisSearchServiceError,
  isExcludedSecretPath,
  type MetisSearchContentGroup,
  type MetisSearchContentInput,
  type MetisSearchContentMatch,
  type MetisSearchContentResult,
  type MetisSearchEnvResolverLike,
  type MetisSearchFilesInput,
  type MetisSearchFilesResult,
  type MetisSearchServiceErrorCode,
  type MetisSearchServiceOptions,
};
export {
  DEFAULT_APPROVAL_TICKET_TTL_MS,
  DEFAULT_INTERNAL_CAPABILITY_MAX_BODY_BYTES,
  INTERNAL_CAPABILITIES_BASE_PATH,
  InternalCapabilityBridge,
  MAX_APPROVAL_TICKETS_PER_SESSION,
  buildCapabilityMcpServerConfig,
  computeCapabilityArgsDigest,
  createInternalAgentsCapabilityHandler,
  createInternalCapabilityAuthorizer,
  createInternalConfigCapabilityHandler,
  createInternalSearchCapabilityHandler,
  createInternalSkillsCapabilityHandler,
  createInternalTerminalCapabilityHandler,
  createInternalWorkCapabilityHandler,
  isHttpLoopbackOrigin,
  isLoopbackRemoteAddress,
  resolveCapabilityMcpShimEntrypoint,
  sanitizeCapabilityJsonObject,
  type ApprovalTicketLevel,
  type BuildCapabilityMcpServerConfigInput,
  type CapabilityAuthResult,
  type CapabilityAuthorizationRequest,
  type CapabilityAuthorizationResult,
  type CapabilityAuthorizer,
  type CapabilityMcpServerConfig,
  type CapabilityTokenBinding,
  type ConsumeApprovalTicketInput,
  type CreateInternalCapabilityAuthorizerOptions,
  type CreateInternalSkillsCapabilityHandlerOptions,
  type CreateInternalTerminalCapabilityHandlerOptions,
  type InternalAgentsCapabilityHandler,
  type InternalCapabilityBridgeOptions,
  type InternalCapabilityScope,
  type InternalCapabilityServerName,
  type InternalConfigCapabilityHandler,
  type InternalSearchCapabilityHandler,
  type InternalSkillsCapabilityHandler,
  type InternalTerminalCapabilityHandler,
  type InternalWorkCapabilityHandler,
  type IssueCapabilityTokenInput,
  type IssuedCapabilityToken,
  type MetisWorkToolCallerLike,
  type RecordApprovalTicketInput,
};
export {
  CAPABILITY_MCP_PROTOCOL_VERSION,
  DEFAULT_MAX_SHIM_LINE_BYTES,
  MAX_AGENTS_TOOLS_SCHEMA_BYTES,
  MAX_CAPABILITY_TOOL_OUTPUT_BYTES,
  MAX_CONFIG_TOOLS_SCHEMA_BYTES,
  MAX_SEARCH_TOOLS_SCHEMA_BYTES,
  MAX_SKILLS_TOOLS_SCHEMA_BYTES,
  MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
  MAX_WORK_TOOLS_SCHEMA_BYTES,
  createCapabilityMcpShimDispatcher,
  formatCapabilityToolOutput,
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
  parseCapabilityMcpShimArgs,
  parseWorkMcpRoleEnv,
  runCapabilityMcpShimCli,
  serveCapabilityMcpStdio,
  type CapabilityMcpServerKind,
  type CapabilityMcpShimCliDeps,
  type CapabilityMcpShimDispatcher,
  type CapabilityMcpShimDispatcherOptions,
  type CapabilityMcpToolDefinition,
  type ServeCapabilityMcpStdioOptions,
};
export {
  METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES,
  METIS_FILE_ARTIFACT_MAX_TEXT_BYTES,
  MetisFileArtifactStore,
  MetisFileArtifactStoreError,
  normalizeMetisArtifactRelativePath,
  validateWorkspaceOutputPath,
  type MetisArtifactKind,
  type MetisFileArtifactStoreErrorCode,
  type MetisFileArtifactStoreOptions,
  type MirrorArtifactsFromSessionInput,
  type MirrorArtifactsFromSessionResult,
  type SaveMetisFileArtifactInput,
  type ValidateWorkspaceOutputPathInput,
  type ValidatedWorkspaceOutputPath,
};
export {
  DEFAULT_UNIFIED_DIFF_MAX_LINES,
  MAX_CONFIG_TOOL_JSON_BYTES,
  MetisConfigService,
  buildUnifiedTextDiff,
  type MetisConfigNativeToolCallContext,
  type MetisConfigNativeToolResult,
  type MetisConfigProposePreview,
  type MetisConfigServiceOptions,
  type MetisConfigToolName,
};
export {
  DEFAULT_MAX_ACTIVE_CHILDREN,
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_DELEGATION_JSON_BYTES,
  MAX_WAIT_TIMEOUT_MS,
  MetisDelegationService,
  isActiveDelegationSnapshotStatus,
  type DelegationHostRuntimeLike,
  type DelegationChildLifecycleEvent,
  type DelegationChildLifecycleKind,
  type DelegationChildSnapshot,
  type DelegationSessionMeta,
  type DelegationSessionMetaStoreLike,
  type DelegationWorkBindErrorResult,
  type DelegationWorkBindPrepareResult,
  type DelegationWorkBinderLike,
  type MetisDelegationNativeToolCallContext,
  type MetisDelegationNativeToolResult,
  type MetisDelegationServiceOptions,
  type MetisDelegationToolName,
  type ReconciledPersistedChildResult,
};
export {
  evaluateAgyHookInput,
  evaluateAgyPolicyDecision,
  matchAgyHookGlobPath,
  stripAgyToolNamespace,
  type AgyPreToolUseHookDecision,
  type AgySessionHookPolicyFile,
};
export {
  buildPermissionEvalRequestFromAcp,
  buildPermissionEvalRequestFromMcpCall,
  classifyAcpPermissionRequest,
  decideAcpPermission,
  evaluateAcpRolePermission,
  evaluateRolePermissionWithBuiltinSemantics,
  isTerminalExecDeniedInRole,
  legacyHostPermissionModeFromAcpMode,
  parseAcpPermissionMcpCall,
  resolveCanonicalPath,
  type AcpPermissionActionClass,
  type AcpPermissionPolicyDecision,
  type BuildMcpPermissionEvalRequestInput,
  type EvaluateAcpRolePermissionInput,
  type EvaluateRolePermissionWithBuiltinSemanticsInput,
};
export {
  DEFAULT_SESSION_CATALOG_COALESCE_MS,
  DEFAULT_SESSION_EVENT_COALESCE_MS,
  MAX_SESSION_EVENTS_WAIT_MS,
  SessionEventBus,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
  type SessionEventBusOptions,
  type SessionEventWaitResult,
  type SessionMetaVersionInput,
  type WaitForCatalogChangeOptions,
  type WaitForCatalogChangeResult,
  type WaitForSessionChangeOptions,
};
export {
  extractDshRecordSeq,
  mapAcpTrackedStateToHostState,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
  toHostSessionConfigOptions,
  type AcpEventEnvelope,
  type NormalizeAcpEventsContext,
  type NormalizeDshEventsOptions,
};
export {
  normalizeRawQuotaUpdateEvent,
  sanitizeQuotaErrorMessage,
  toProtocolQuotaMeter,
  toProtocolQuotaPool,
  toProviderQuotaSnapshot,
  type AcpQuotaMeterLike,
  type AcpQuotaPoolLike,
  type AcpQuotaSnapshotLike,
  type AcpQuotaSnapshotMappingInput,
  type AcpQuotaTierLike,
  type NormalizeAcpQuotaEventContext,
};
export {
  resolveHostConfigOptionId,
  type CanonicalConfigKey,
  type EngineProtocolKind,
  type HostConfigOptionLike,
  type HostEngineCapabilities,
  type HostEngineDescriptor,
  type HostExternalEngineRuntime,
} from "./engine-contract.ts";
export {
  ACP_ROUTES,
  DEFAULT_METIS_ACP_MAX_CONCURRENT_TURNS,
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  deriveModelCatalogFromConfigOptions,
  normalizeAcpDriverId,
  redactSensitiveElicitationContent,
  resolveAcpMaxConcurrentTurns,
  resolveWorkMcpRoleForSession,
  toHostEngineCapabilities,
  toPublicAuthMethods,
  type AcpArtifactUpdateSessionEvent,
  type AcpBroadcastQuotaUpdateEvent,
  type AcpEngineSummary,
  type AcpEnginesConfigFile,
  type AcpMemoryDiagnostics,
  type AcpPendingElicitationView,
  type AcpPendingPermissionView,
  type AcpQuestionRequestSessionEvent,
  type AcpQuestionResolvedSessionEvent,
  type AcpQuotaRefreshDriverMeta,
  type AcpQuotaRefreshOptions,
  type AcpQuotaRefreshResponse,
  type AcpSessionEvent,
  type AcpSessionEventEnvelope,
  type AcpSessionSummary,
  type AcpSubagentChildMode,
  type AcpSubagentChildSummary,
  type AcpSubagentMode,
  type AcpSubagentSource,
  type AcpSubagentTiming,
  type AcpSystemNoticeSessionEvent,
  type AcpTrackedSessionState,
  type MetisAcpServiceOptions,
  type StoredCustomDriver,
};
export {
  AuthTerminalError,
  AuthTerminalManager,
  DEFAULT_AUTH_TERMINAL_MAX_CONCURRENT_SESSIONS,
  DEFAULT_AUTH_TERMINAL_MAX_DURATION_MS,
  DEFAULT_AUTH_TERMINAL_MAX_OUTPUT_BYTES,
  DEFAULT_AUTH_TERMINAL_SIGKILL_GRACE_MS,
  MAX_AUTH_TERMINAL_INPUT_CHARS,
  type AuthTerminalClearTimeoutFn,
  type AuthTerminalErrorCode,
  type AuthTerminalManagerOptions,
  type AuthTerminalProcess,
  type AuthTerminalSetTimeoutFn,
  type AuthTerminalSpawnFn,
  type AuthTerminalSpawnRequest,
  type AuthTerminalTimerHandle,
  type StartAuthTerminalOptions,
};
export {
  EMPTY_HOST_MCP_CATALOG_PROVIDER,
  METIS_WORK_MCP_SERVER_NAME,
  buildWorkMcpCatalogSummary,
  createHostMcpCatalogProvider,
  estimateMcpToolSchemasBytes,
  isMetisWorkMcpServerName,
  normalizeHostMcpTransport,
  sanitizeHostMcpServerSummary,
  type CreateHostMcpCatalogProviderOptions,
  type DshMcpKeyValueMapOrPairsLike,
  type DshMcpManagerLike,
  type DshMcpManagerServerEntryLike,
  type DshMcpManagerStatusLike,
  type DshMcpManagerViewLike,
  type DshMcpManagerVolatileLike,
  type DshSettingsLike,
  type DshSettingsNamespaceLike,
  type DshToolSchemaLike,
  type DshToolsRegistryLike,
  type HostBuiltinMcpCatalogEntry,
  type HostBuiltinMcpDisplaySpec,
  type HostBuiltinMcpServerSpec,
  type HostMcpCatalogProvider,
  type HostMcpContextLike,
};
export {
  MetisHostExecutorDriver,
  createMetisHostExecutorDriver,
  resolveWorkMcpRoleForStart,
  type MetisHostDshSessionPolicy,
  type MetisHostExecutorDriverOptions,
  type MetisHostExecutorTarget,
  type MetisHostRuntimeLike,
};
export {
  createAgyBrainArtifactReader,
  diffSessionArtifacts,
  toMetisSessionArtifact,
  toMetisSessionArtifactContent,
  type AgyBrainArtifactReader,
  type HostSessionArtifactProvider,
  type HostSessionArtifactReadTarget,
  type SessionArtifactsDiffResult,
};
export { createAuthExchangeHandler } from "./auth-exchange.ts";
export { loadOrCreateNodeIdentity } from "./node-identity.ts";
export {
  buildTunnelUrl,
  startNodeTunnelClient,
  type NodeTunnelClient,
  type NodeTunnelClientOptions,
} from "./tunnel.ts";
export {
  WORKSPACE_DIFF_PATH,
  WorkspaceDiffError,
  computeWorkspaceGitDiff,
  createWorkspaceDiffFetchHandler,
  parseUnifiedGitDiff,
  type ComputeWorkspaceGitDiffOptions,
  type DiffGitCommandRunner,
  type DiffGitExecResult,
  type WorkingTreeDiffFile,
  type WorkingTreeDiffHunk,
  type WorkingTreeDiffWireResponse,
};
export {
  expandHostCwd,
  mergePathEntries,
  probeHostUserShellPath,
  resetHostUserShellPathCache,
  resolveHostCommandEnv,
  resolveHostUserShellPath,
  type ProbeHostUserShellPathOptions,
  type ResolveHostCommandEnvOptions,
};
export {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_RECURSIVE_LIST_LIMIT,
  DEFAULT_RECURSIVE_SEARCH_LIMIT,
  HOST_FILES_PATH,
  HOST_FILE_PATH,
  MAX_RECURSIVE_DEPTH,
  MAX_RECURSIVE_LIST_LIMIT,
  MAX_RECURSIVE_SCANNED,
  MAX_SVG_BYTES,
  MAX_WORKSPACE_FILE_WRITE_BYTES,
  RECURSIVE_SKIP_DIR_NAMES,
  WORKSPACE_FILES_PATH,
  WORKSPACE_FILE_PATH,
  WorkspaceFilesError,
  createWorkspaceFilesFetchHandler,
  detectImageMimeType,
  handleHostFileRequest,
  handleWorkspaceFileRequest,
  handleWorkspaceFileWriteRequest,
  listHostFiles,
  listWorkspaceFiles,
  readHostFile,
  readWorkspaceFile,
  writeWorkspaceFile,
  type HostFileListEntry,
  type HostFileReadWireResponse,
  type HostFilesListWireResponse,
  type ListHostFilesOptions,
  type ListWorkspaceFilesOptions,
  type ReadHostFileOptions,
  type ReadWorkspaceFileOptions,
  type WorkspaceFileEntryType,
  type WorkspaceFileListEntry,
  type WorkspaceFileReadWireResponse,
  type WorkspaceFileWriteWireResponse,
  type WorkspaceFilesFetchHandlerOptions,
  type WorkspaceFilesListWireResponse,
  type WriteWorkspaceFileOptions,
};
export {
  WORKSPACE_GIT_CHECKOUT_PATH,
  WORKSPACE_GIT_PATH,
  WORKSPACE_GIT_WORKTREE_PATH,
  WORKSPACE_GIT_WORKTREE_REMOVE_PATH,
  WORKSPACE_GIT_WORKTREES_PATH,
  WORKSPACE_PATHS_CHECK_PATH,
  WorkspaceGitError,
  WorkspaceGitService,
  createWorkspaceGitFetchHandler,
  collectMergeBaseDiff,
  commitScopedChanges,
  fastForwardTargetBranch,
  isValidGitBranchName,
  isValidGitRef,
  parseGitForEachRefBranches,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  probeWorkspaceGitHead,
  resolveDefaultTargetBranch,
  squashAndRebaseOntoTarget,
  type CommitScopedChangesOptions,
  type CommitScopedChangesResult,
  type ExecGitResult,
  type FastForwardTargetBranchOptions,
  type FastForwardTargetBranchResult,
  type GitCommandRunner,
  type MergeBaseDiffResult,
  type ParsedGitWorktreePorcelainEntry,
  type ProbeWorkspaceGitHeadOptions,
  type SquashAndRebaseOptions,
  type SquashAndRebaseResult,
  type WorkspaceGitBranchInfo,
  type WorkspaceGitCheckoutRequest,
  type WorkspaceGitMergeState,
  type WorkspaceGitServiceOptions,
  type WorkspaceGitWireResponse,
  type WorkspaceGitWorktreeEntry,
  type WorkspaceGitWorktreeRemoveRequest,
  type WorkspaceGitWorktreeRemoveWireResponse,
  type WorkspaceGitWorktreeRequest,
  type WorkspaceGitWorktreeWireResponse,
  type WorkspaceGitWorktreesWireResponse,
  type WorkspacePathCheckEntry,
  type WorkspacePathsCheckWireResponse,
};
export {
  BUILTIN_METIS_SKILLS,
  BUILTIN_METIS_SKILL_MAP,
  type BuiltinMetisSkillDefinition,
};
export {
  MetisSkillRegistry,
  MetisSkillRegistryError,
  auditSkillDirectory,
  buildSkillTrustKey,
  computeSkillDirectoryHash,
  resolveProjectRootForSkills,
  safeRemoveSkillTree,
  type LoadSkillResult,
  type MetisSkillRegistryOptions,
};
export {
  executeSkillScript,
  resolveSkillScriptExecPlan,
  type ExecuteSkillScriptInput,
  type ExecuteSkillScriptResult,
  type SkillScriptExecPlan,
};
export {
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES,
  SkillArchiveError,
  buildTarGzBuffer,
  buildZipBuffer,
  extractSkillArchiveBuffer,
  extractTarBuffer,
  extractTarGzBuffer,
  extractZipBuffer,
  writeArchiveEntriesToDir,
  type ExtractArchiveOptions,
  type ExtractedArchiveEntry,
};
export {
  DEFAULT_LLM_AUDIT_TIMEOUT_MS,
  DEFAULT_MAX_LLM_AUDIT_BYTES,
  MetisSkillLlmAuditor,
  encodeUntrustedSkillForAudit,
  type EncodedUntrustedSkillPayload,
  type MetisSkillLlmAuditorOptions,
  type SkillAuditInputFile,
  type SkillLlmAuditPromptCall,
  type SkillLlmAuditRawResponse,
  type SkillSidecarLlmCaller,
};
export {
  MetisSkillPackageManager,
  buildSimpleUnifiedDiff,
  parseExternalSkillSource,
  type ExecGitFn,
  type MetisSkillPackageManagerOptions,
  type ParsedExternalSkillSource,
};

export const name = "metis-server";
export const inject = ["webServer", "connection"];

export interface MetisServerConfig {
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly authorizedDevicesFile?: string;
  readonly hubUrl?: string;
  readonly hubToken?: string;
  readonly metisVersion?: string;
  readonly tags?: readonly string[];
}

function normalizePlatform(platform: NodeJS.Platform): NodePlatform {
  if (platform === "win32" || platform === "darwin" || platform === "linux")
    return platform;
  return "other";
}

async function bridgeNodeRequestToFetch(
  req: IncomingMessage,
  res: ServerResponse,
  fallbackPath: string,
  fetchHandler: (request: Request) => Promise<Response>,
  maxBodyBytes: number = MAX_HOST_RUNTIME_BODY_BYTES,
): Promise<void> {
  const ac = new AbortController();
  const onDisconnect = (): void => {
    if (!res.writableEnded) {
      ac.abort();
    }
  };
  const onAborted = (): void => {
    ac.abort();
  };
  if (typeof req.on === "function") {
    req.on("aborted", onAborted);
  }
  if (typeof res.on === "function") {
    res.on("close", onDisconnect);
  }

  try {
    const method = (req.method ?? "GET").toUpperCase();
    const rawContentLength = req.headers?.["content-length"];
    const declaredLength =
      typeof rawContentLength === "string"
        ? Number.parseInt(rawContentLength, 10)
        : Array.isArray(rawContentLength) && typeof rawContentLength[0] === "string"
          ? Number.parseInt(rawContentLength[0], 10)
          : Number.NaN;
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(413, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(
          JSON.stringify({
            ok: false,
            code: "PAYLOAD_TOO_LARGE",
            error: "Request body too large",
          }),
        );
      }
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    if (
      method !== "GET" &&
      method !== "HEAD" &&
      typeof (req as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
    ) {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBodyBytes) {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(413, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(
              JSON.stringify({
                ok: false,
                code: "PAYLOAD_TOO_LARGE",
                error: "Request body too large",
              }),
            );
          }
          return;
        }
        chunks.push(buf);
      }
    }
    if (ac.signal.aborted || res.destroyed || res.writableEnded) {
      return;
    }
    const body =
      method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
    const request = new Request(
      new URL(req.url ?? fallbackPath, "http://127.0.0.1"),
      {
        method,
        signal: ac.signal,
        ...(body && body.length > 0
          ? { body, headers: { "content-type": "application/json" } }
          : {}),
      },
    );
    const response = await fetchHandler(request);
    if (ac.signal.aborted || res.destroyed || res.writableEnded) {
      return;
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    res.writeHead(response.status, headers);
    if (
      method === "HEAD" ||
      response.status === 204 ||
      response.status === 304 ||
      response.body === null
    ) {
      res.end();
    } else {
      const payload = Buffer.from(await response.arrayBuffer());
      if (payload.byteLength === 0) {
        res.end();
      } else {
        res.end(payload);
      }
    }
  } finally {
    if (typeof req.off === "function") {
      req.off("aborted", onAborted);
    }
    if (typeof res.off === "function") {
      res.off("close", onDisconnect);
    }
  }
}

function provideHostService(
  ctx: Record<string, any>,
  serviceName: string,
  value: unknown,
): void {
  if (typeof ctx.provide === "function") {
    ctx.provide(serviceName, value);
  } else {
    ctx[serviceName] = value;
  }
}

interface HostCredentialsServiceLike {
  resolve?(ref: string): Promise<unknown> | unknown;
  readRecord?(key: string): Promise<unknown> | unknown;
  get?(ref: string): Promise<unknown> | unknown;
  listRecords?(): Promise<unknown> | unknown;
}

function getHostCredentialsService(
  ctx: Record<string, any>,
): HostCredentialsServiceLike | undefined {
  let raw: unknown;
  if (typeof ctx.get === "function") {
    try {
      raw = ctx.get("credentials");
    } catch {
      raw = undefined;
    }
  }
  if (!raw && ctx.credentials && typeof ctx.credentials === "object") {
    raw = ctx.credentials;
  }
  return raw && typeof raw === "object"
    ? (raw as HostCredentialsServiceLike)
    : undefined;
}

function extractNonEmptySecretString(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.value === "string" && rec.value.trim().length > 0) {
      return rec.value.trim();
    }
    if (
      (rec.kind === undefined || rec.kind === "api-key") &&
      typeof rec.key === "string" &&
      rec.key.trim().length > 0
    ) {
      return rec.key.trim();
    }
  }
  return null;
}

/**
 * Narrow ADR-0002 duck-typed credential resolver reading host Cordis
 * `ctx.get('credentials')` lazily per operation. Strictly fail-closed (`null`)
 * when the service or reference is unavailable; zero `@deepseek-ai/dsh*` or
 * `cordis` imports.
 */
function createCordisCredentialResolver(
  ctx: Record<string, any>,
): FastModelCredentialResolver {
  return async (credentialRef: string): Promise<string | null> => {
    const ref = credentialRef.trim();
    if (ref.length === 0) return null;
    const creds = getHostCredentialsService(ctx);
    if (!creds) return null;

    try {
      if (ref.includes("/") && typeof creds.readRecord === "function") {
        const record = await creds.readRecord(ref);
        const extracted = extractNonEmptySecretString(record);
        if (extracted) return extracted;
      }
      if (typeof creds.resolve === "function") {
        const resolved = await creds.resolve(ref);
        const extracted = extractNonEmptySecretString(resolved);
        if (extracted) return extracted;
      }
      if (typeof creds.get === "function") {
        const fetched = await creds.get(ref);
        const extracted = extractNonEmptySecretString(fetched);
        if (extracted) return extracted;
      }
    } catch {
      return null;
    }
    return null;
  };
}

/**
 * Lazily enumerate available credential reference identifiers (keys only,
 * NEVER values) from host Cordis `ctx.get('credentials')`.
 */
function createCordisCredentialRefLister(
  ctx: Record<string, any>,
): () => Promise<readonly string[] | undefined> {
  return async (): Promise<readonly string[] | undefined> => {
    const creds = getHostCredentialsService(ctx);
    if (!creds || typeof creds.listRecords !== "function") {
      return undefined;
    }
    try {
      const records = await creds.listRecords();
      if (!Array.isArray(records)) return undefined;
      const refs: string[] = [];
      for (const entry of records) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (rec.kind !== undefined && rec.kind !== "api-key") continue;
        if (typeof rec.key === "string" && rec.key.trim().length > 0) {
          refs.push(rec.key.trim());
        }
      }
      return refs;
    } catch {
      return undefined;
    }
  };
}

function extractPortNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^\d{1,5}$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return parsed >= 1 && parsed <= 65535 ? parsed : undefined;
    }
    try {
      const url = new URL(trimmed);
      if (url.port) {
        const parsed = Number.parseInt(url.port, 10);
        return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535
          ? parsed
          : undefined;
      }
      if (url.protocol === "https:") return 443;
      if (url.protocol === "http:") return 80;
    } catch {
      return undefined;
    }
  }
  if (raw && typeof raw === "object") {
    const port = (raw as { readonly port?: unknown }).port;
    if (typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return port;
    }
  }
  return undefined;
}

/**
 * Lazily collect live listening ports of `InternalCapabilityBridge` and
 * `ctx.webServer` so FastDecisionService SSRF checks unconditionally block
 * loopback requests targeting host-owned listeners. Zero side effects in `apply()`.
 */
function createHostOwnPortsCollector(
  ctx: Record<string, any>,
  internalCapabilityBridge: InternalCapabilityBridge,
): () => Iterable<number> {
  let observedBridgePort: number | undefined;
  const origEnsureLoopback = internalCapabilityBridge.ensureLoopbackBaseUrl.bind(
    internalCapabilityBridge,
  );
  internalCapabilityBridge.ensureLoopbackBaseUrl = async (
    preferredOrigin?: string,
  ): Promise<string> => {
    const baseUrl = await origEnsureLoopback(preferredOrigin);
    const port = extractPortNumber(baseUrl);
    if (port !== undefined) {
      observedBridgePort = port;
    }
    return baseUrl;
  };

  return (): Iterable<number> => {
    const ports = new Set<number>();
    if (observedBridgePort !== undefined) {
      ports.add(observedBridgePort);
    }

    // Defensive read in case fallback listener was already started.
    const bridgeBaseUrl = Reflect.get(internalCapabilityBridge, "fallbackBaseUrl");
    const bridgeBasePort = extractPortNumber(bridgeBaseUrl);
    if (bridgeBasePort !== undefined) {
      ports.add(bridgeBasePort);
    }
    const bridgeServer = Reflect.get(internalCapabilityBridge, "fallbackServer") as
      | { address?: () => unknown }
      | undefined;
    if (typeof bridgeServer?.address === "function") {
      try {
        const addrPort = extractPortNumber(bridgeServer.address());
        if (addrPort !== undefined) ports.add(addrPort);
      } catch {
        // Ignore address lookup errors on closing sockets.
      }
    }

    const webServer = ctx.webServer as
      | {
          getOrigin?: () => unknown;
          port?: unknown;
          server?: { address?: () => unknown };
        }
      | undefined;
    if (webServer) {
      if (typeof webServer.getOrigin === "function") {
        try {
          const originPort = extractPortNumber(webServer.getOrigin());
          if (originPort !== undefined) ports.add(originPort);
        } catch {
          // Listener not bound yet.
        }
      }
      const directPort = extractPortNumber(webServer.port);
      if (directPort !== undefined) {
        ports.add(directPort);
      }
      if (typeof webServer.server?.address === "function") {
        try {
          const addrPort = extractPortNumber(webServer.server.address());
          if (addrPort !== undefined) ports.add(addrPort);
        } catch {
          // Listener not bound yet.
        }
      }
    }

    return ports;
  };
}

interface PersistedHostNodeIdentityFile {
  readonly version: 1;
  readonly nodeId: string;
  readonly name?: string;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a stable persisted local `nodeId` and `name` under `<METIS_HOME>/host/node-identity.json`
 * (falling back to `<METIS_HOME>/host/server.json` and the sanitized OS hostname) so both
 * persistent and Desktop `embedded-private` instances report identical machine identity on `/metis/health`.
 */
export function resolveHostNodeIdentity(
  metisHome: string,
  config: Pick<MetisServerConfig, "nodeId" | "nodeName"> = {},
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly defaultHostname?: string;
  },
): { readonly nodeId: string; readonly name: string } {
  const env = options?.env ?? process.env;
  const hostDir = resolveMetisHostConfigDir(metisHome);
  const identityFilePath = join(hostDir, "node-identity.json");
  const serverPresencePath = join(hostDir, "server.json");

  const persistedIdentity = readJsonRecordSafe(identityFilePath);
  const persistedPresence = readJsonRecordSafe(serverPresencePath);

  const persistedNodeId =
    (typeof persistedIdentity?.nodeId === "string" && persistedIdentity.nodeId.trim()) ||
    (typeof persistedPresence?.nodeId === "string" && persistedPresence.nodeId.trim()) ||
    undefined;
  const persistedName =
    (typeof persistedIdentity?.name === "string" && persistedIdentity.name.trim()) ||
    undefined;

  const fallbackHostname = (options?.defaultHostname ?? hostname()).trim() || "metis-host";
  const fallbackNodeId = fallbackHostname.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "metis-host";

  const explicitNodeId = config.nodeId?.trim() || undefined;
  const explicitName = config.nodeName?.trim() || undefined;

  const nodeId = explicitNodeId || persistedNodeId || fallbackNodeId;
  const name = explicitName || persistedName || fallbackHostname;

  const isLocalPrivate = env.METIS_LOCAL_PRIVATE === "1";
  const hasExplicitMetisHome = Boolean(env.METIS_HOME?.trim());
  const shouldPersist =
    hasExplicitMetisHome &&
    (!persistedIdentity || (!isLocalPrivate && Boolean(explicitNodeId || explicitName)));

  if (shouldPersist) {
    try {
      mkdirSync(hostDir, { recursive: true });
      const payload: PersistedHostNodeIdentityFile = {
        version: 1,
        nodeId,
        name,
      };
      writeFileSync(identityFilePath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Best-effort persistence; never block server boot on read-only paths.
    }
  }

  return { nodeId, name };
}

export function apply(
  ctx: Record<string, any>,
  config: MetisServerConfig = {},
): void {
  const startedAt = Date.now();
  const metisVersion = config.metisVersion || "0.1.0";
  const metisHome = process.env.METIS_HOME?.trim() || join(homedir(), ".metis");
  const resolvedIdentity = resolveHostNodeIdentity(metisHome, config);
  const nodeId = resolvedIdentity.nodeId;
  const nodeName = resolvedIdentity.name;
  const devicesFile =
    config.authorizedDevicesFile || join(metisHome, "authorized_devices.json");

  const store = new AuthorizedDeviceStore(devicesFile);

  let lifecycleCoordinatorRef: HostLifecycleCoordinator | undefined;

  const healthHandler = (_req: IncomingMessage, res: ServerResponse): void => {
    const drainStartedAt = lifecycleCoordinatorRef?.getDrainStartedAt();
    const payload: NodeHealthSnapshot = {
      ok: true,
      nodeId,
      name: nodeName,
      platform: process.platform,
      metisVersion,
      dshVersion: DSH_TARGET_VERSION,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      ...(lifecycleCoordinatorRef?.isDraining()
        ? {
            draining: true,
            ...(drainStartedAt ? { drainStartedAt } : {}),
          }
        : {}),
    };
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(payload));
  };

  const exchangeHandler = createAuthExchangeHandler({
    store,
    connection: ctx.connection,
  });

  ctx.effect?.(() =>
    ctx.webServer.register({
      kind: "exact",
      path: "/metis/health",
      handler: healthHandler,
    }),
  );

  ctx.effect?.(() =>
    ctx.webServer.register({
      kind: "exact",
      path: "/metis/auth/exchange",
      handler: exchangeHandler,
    }),
  );

  const sessionEventBus = new SessionEventBus();
  // Bypass #1 closed: metis-work is NEVER registered as a direct-SQLite stdio
  // MCP subprocess on DSH `mcpManager`. DSH receives Work tools in-process via
  // `@metis/agent-base` (`metisWorkService`), while ACP sessions receive Work
  // tools exclusively through `InternalCapabilityBridge` shim.
  const mcpCatalogProvider = createHostMcpCatalogProvider(ctx, {
    builtinServers: [buildWorkMcpCatalogSummary()],
  });
  const roleRegistry = new MetisRoleRegistry({
    rolesDir: resolveMetisRolesDir(metisHome),
    hostConfigDir: resolveMetisHostConfigDir(metisHome),
  });
  let hostRuntimeRef: MetisHostRuntime | undefined;
  let internalCapabilityBridgeRef: InternalCapabilityBridge | undefined;
  const skillRegistry = new MetisSkillRegistry({
    metisHome,
    getGlobalBaseline: () => roleRegistry.getGlobalBaseline(),
    onMutated: () => {
      hostRuntimeRef?.invalidateSkillsCatalogCache();
      internalCapabilityBridgeRef?.clearAllApprovalTickets();
    },
  });
  const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
    metisHome,
    roleRegistry,
    skillRegistry,
    metisDelegationEnabled: true,
  });
  const envSettingsStore = new EnvSettingsStore({ metisHome });
  const projectEnvResolver = new ProjectEnvResolver({ envSettingsStore, metisHome });
  const fileArtifactStore = new MetisFileArtifactStore({ metisHome });
  const metisSearchService = new MetisSearchService({
    envResolver: projectEnvResolver,
  });
  let acpServiceRef: MetisAcpService | undefined;
  const metisTerminalService = new MetisTerminalService({
    metisHome,
    envResolver: projectEnvResolver,
    envSettingsStore,
    onOutputChunk: (ev) => {
      acpServiceRef?.pushLiveMcpTerminalOutput(ev);
    },
  });
  const resolveSessionRoleContextForSkills = (sessionId: string): {
    readonly roleId?: string;
    readonly roleArchetype?: MetisRoleArchetype;
    readonly origin?: HostSessionOrigin;
    readonly hasTerminalExec?: boolean;
  } => {
    const binding = sessionPolicyRegistry.getSessionBinding(sessionId);
    const boundRole = binding?.roleId ? roleRegistry.getRole(binding.roleId) : undefined;
    const effectiveRole = boundRole ?? roleRegistry.getRole(roleRegistry.getDefaultRoleId());
    return {
      ...(effectiveRole
        ? {
            roleId: effectiveRole.id,
            roleArchetype: resolveMetisRoleArchetype(effectiveRole),
            hasTerminalExec:
              effectiveRole.capabilities.includes("terminal.exec") &&
              !isTerminalExecDeniedInRole(effectiveRole),
          }
        : binding?.roleId
          ? { roleId: binding.roleId }
          : {}),
      ...(binding?.origin ? { origin: binding.origin } : {}),
    };
  };
  const internalSkillsHandler = createInternalSkillsCapabilityHandler({
    registry: skillRegistry,
    terminalService: metisTerminalService,
    getSessionRoleContext: resolveSessionRoleContextForSkills,
  });
  const internalCapabilityBridge = new InternalCapabilityBridge({
    terminalHandler: createInternalTerminalCapabilityHandler(metisTerminalService, {
      allowOutsideWorkspace: (sessionId) => {
        const boundRole = sessionPolicyRegistry.getSessionRole(sessionId);
        if (boundRole) {
          return boundRole.permissions.sandbox === "unrestricted";
        }
        return acpServiceRef?.getSessionPermissionMode(sessionId) === "full-access";
      },
    }),
    searchHandler: createInternalSearchCapabilityHandler(metisSearchService),
    skillsHandler: internalSkillsHandler,
  });
  internalCapabilityBridgeRef = internalCapabilityBridge;
  const metisConfigService = new MetisConfigService({
    roleRegistry,
    skillRegistry,
    envSettingsStore,
    projectEnvResolver,
    onConfigMutated: () => {
      hostRuntimeRef?.invalidateSkillsCatalogCache();
      internalCapabilityBridge.clearAllApprovalTickets();
    },
  });
  internalCapabilityBridge.setConfigHandler(
    createInternalConfigCapabilityHandler(metisConfigService),
  );
  internalCapabilityBridge.setAuthorizeToolCall(
    createInternalCapabilityAuthorizer({
      bridge: internalCapabilityBridge,
      sessionPolicyRegistry,
      roleRegistry,
      getSessionPermissionMode: (sessionId) =>
        acpServiceRef?.getSessionPermissionMode(sessionId),
    }),
  );

  // Security invariant (M1): NEVER mount `/api/metis/internal/capabilities` on
  // `ctx.webServer` and NEVER pass `getPreferredLoopbackOrigin` to `MetisAcpService`.
  // `ctx.webServer` receives remote Hub traffic relayed through `tunnel.ts` over local
  // TCP `127.0.0.1`; keeping `InternalCapabilityBridge` exclusively on its own
  // dedicated ephemeral `127.0.0.1:0` loopback listener ensures remote Hub/tunnel peers
  // can NEVER reach internal capability routes.

  const agyRoleCompiler = new AgyRoleCompiler({
    overlayDir: resolveMetisAcpOverlayDir(metisHome),
    policiesDir: resolveMetisAgyPoliciesDir(metisHome),
    terminalBackend: "metis-mcp",
    delegationBackend: "metis-mcp",
  });

  const acpService = new MetisAcpService({
    configFile: join(metisHome, "acp-engines.json"),
    metisHome,
    eventBus: sessionEventBus,
    mcpCatalogProvider,
    roleRegistry,
    skillRegistry,
    sessionPolicyRegistry,
    agyRoleCompiler,
    projectEnvResolver,
    internalCapabilityBridge,
    metisTerminalService,
    metisConfigService,
    terminalBackend: "metis-mcp",
    delegationBackend: "metis-mcp",
  });
  acpServiceRef = acpService;
  const acpFetchHandler = createAcpFetchHandler(acpService, {
    getLifecycleCoordinator: () => lifecycleCoordinatorRef,
  });

  const acpRouteDefs: ReadonlyArray<{
    readonly path: string;
    readonly methods: readonly string[];
  }> = [
    { path: ACP_ROUTES.engines, methods: ["GET"] },
    { path: ACP_ROUTES.engineConnect, methods: ["POST"] },
    { path: ACP_ROUTES.engineDisconnect, methods: ["POST"] },
    { path: ACP_ROUTES.engineCustom, methods: ["POST"] },
    { path: ACP_ROUTES.quota, methods: ["GET"] },
    { path: ACP_ROUTES.sessions, methods: ["GET", "POST"] },
    { path: ACP_ROUTES.sessionEvents, methods: ["GET"] },
    { path: ACP_ROUTES.sessionAttachment, methods: ["GET"] },
    { path: ACP_ROUTES.sessionPrompt, methods: ["POST"] },
    { path: ACP_ROUTES.sessionConfig, methods: ["POST"] },
    { path: ACP_ROUTES.sessionPermissionMode, methods: ["POST"] },
    { path: ACP_ROUTES.sessionCancel, methods: ["POST"] },
    { path: ACP_ROUTES.sessionPermission, methods: ["POST"] },
    { path: ACP_ROUTES.sessionElicitation, methods: ["POST"] },
    { path: ACP_ROUTES.sessionClose, methods: ["POST"] },
    { path: ACP_ROUTES.sessionArchive, methods: ["POST"] },
    { path: ACP_ROUTES.sessionRestore, methods: ["POST"] },
    { path: ACP_ROUTES.sessionDelete, methods: ["POST"] },
    { path: ACP_ROUTES.diagnostics, methods: ["GET"] },
  ];

  if (typeof ctx.connection?.fetch?.register === "function") {
    for (const def of acpRouteDefs) {
      ctx.connection.fetch.register({
        path: def.path,
        methods: [...def.methods],
        requestBody: "buffered",
        fetch: acpFetchHandler,
      });
    }
  } else if (
    typeof ctx.connection?.admit === "function" &&
    typeof ctx.webServer?.register === "function"
  ) {
    for (const def of acpRouteDefs) {
      ctx.effect?.(() =>
        ctx.webServer.register({
          kind: "exact",
          path: def.path,
          handler: async (
            req: IncomingMessage,
            res: ServerResponse,
          ): Promise<void> => {
            const admission = ctx.connection.admit(req);
            if ("rejection" in admission) {
              res.writeHead(admission.rejection, {
                "cache-control": "no-store",
              });
              res.end(
                admission.rejection === 401 ? "unauthorized" : "forbidden",
              );
              return;
            }
            if (admission.peer?.principal?.kind !== "owner") {
              res.writeHead(403, { "cache-control": "no-store" });
              res.end("forbidden");
              return;
            }
            await bridgeNodeRequestToFetch(req, res, def.path, acpFetchHandler);
          },
        }),
      );
    }
  }

  let metisDelegationServiceRef: MetisDelegationService | undefined;
  let skillPackageManagerRef: MetisSkillPackageManager | undefined;
  let workServiceRef: MetisWorkService | undefined;
  let detachDelegationWorkLifecycleSyncRef: (() => void) | undefined;

  let disposeAllPromise: Promise<void> | undefined;
  const disposeAllHostServicesAsync = (): Promise<void> => {
    if (disposeAllPromise) return disposeAllPromise;
    disposeAllPromise = (async () => {
      // 1. Stop ingress / delegation / skill watchers
      try {
        skillPackageManagerRef?.dispose();
      } catch {
        // Best-effort shutdown.
      }
      try {
        metisDelegationServiceRef?.dispose();
      } catch {
        // Best-effort shutdown.
      }
      // 2. Flush dirty ACP sessions (preserving promptQueue) and stop external engines
      await acpService.dispose().catch(() => {});
      // 3. Stop managed terminals and clean up systemd scopes
      await metisTerminalService.dispose().catch(() => {});
      // 4. Close Work OS SQLite WAL cleanly
      if (workServiceRef) {
        await workServiceRef.dispose().catch(() => {});
      }
      // 5. Tear down internal capability bridge, event bus, env resolver & delegation sync
      await internalCapabilityBridge.dispose().catch(() => {});
      try {
        sessionEventBus.dispose();
      } catch {
        // Best-effort shutdown.
      }
      try {
        projectEnvResolver.dispose();
      } catch {
        // Best-effort shutdown.
      }
      try {
        detachDelegationWorkLifecycleSyncRef?.();
      } catch {
        // Best-effort shutdown.
      }
    })();
    return disposeAllPromise;
  };

  const disposeHostResources = (): void => {
    void disposeAllHostServicesAsync();
  };
  if (typeof ctx.effect === "function") {
    ctx.effect(() => disposeHostResources);
  } else if (typeof ctx.on === "function") {
    ctx.on("dispose", disposeHostResources);
  }

  // Lazy Default Model & Fast Model stores: ZERO disk writes or network/listener
  // side effects during `apply()` (preserves `route-registration.test.ts` invariant).
  const defaultModelStore = new DefaultModelStore({ metisHome });
  const fastModelStore = new FastModelStore({ metisHome });
  const credentialResolver = createCordisCredentialResolver(ctx);
  const listAvailableCredentialRefs = createCordisCredentialRefLister(ctx);
  const getHostOwnPorts = createHostOwnPortsCollector(
    ctx,
    internalCapabilityBridge,
  );

  const hostRuntime = new MetisHostRuntime(
    [
      createAcpEngineRuntime(acpService, {
        mcpCatalogProvider,
        roleRegistry,
        sessionPolicyRegistry,
        skillRegistry,
      }),
      createDshEngineRuntime(ctx, {
        eventBus: sessionEventBus,
        mcpCatalogProvider,
        roleRegistry,
        sessionPolicyRegistry,
        metisHome,
        getHostDefaultModel: () => defaultModelStore.getDefaultModel(),
      }),
    ],
    {
      eventBus: sessionEventBus,
      mcpCatalogProvider,
      roleRegistry,
      sessionPolicyRegistry,
      envSettingsStore,
      projectEnvResolver,
      internalCapabilityBridge,
      fileArtifactStore,
      defaultModelStore,
      fastModelStore,
      skillRegistry,
      terminalService: metisTerminalService,
      listAvailableCredentialRefs,
      metisHome,
    },
  );
  hostRuntimeRef = hostRuntime;
  const fastDecisionService = new FastDecisionService({
    store: fastModelStore,
    metisHome,
    credentialResolver,
    hasCredentialProvider: () => getHostCredentialsService(ctx) !== undefined,
    getHostOwnPorts,
    hostRuntime,
    unbindSession: (sessionId) => {
      sessionPolicyRegistry.unbindSession(sessionId);
    },
  });
  hostRuntime.setFastDecisionService(fastDecisionService);
  const skillAuditor = new MetisSkillLlmAuditor({
    callSidecarLlm: (call) => fastDecisionService.runSidecarAuditCompletion(call),
  });
  const skillPackageManager = new MetisSkillPackageManager({
    registry: skillRegistry,
    metisHome,
    auditor: skillAuditor,
  });
  skillPackageManagerRef = skillPackageManager;
  hostRuntime.setSkillPackageManager(skillPackageManager);
  const listRegisteredWorkspacePaths = (): readonly string[] => {
    const seen = new Set<string>();
    const paths: string[] = [];
    const canonicalize = (target: string): string => {
      const resolved = resolve(target);
      try {
        return realpathSync(resolved);
      } catch {
        return resolved;
      }
    };
    const normalizeCmp = (target: string): string =>
      process.platform === "win32" ? target.toLowerCase() : target;
    const isEqualOrInside = (root: string, candidate: string): boolean => {
      const rootCmp = normalizeCmp(root);
      const candCmp = normalizeCmp(candidate);
      if (rootCmp === candCmp) return true;
      const rel = relative(rootCmp, candCmp);
      return (
        rel.length > 0 &&
        rel !== ".." &&
        !rel.startsWith(`..${sep}`) &&
        !rel.startsWith("../") &&
        !rel.startsWith("..\\") &&
        !isAbsolute(rel)
      );
    };
    const canonicalMetisHome = canonicalize(metisHome);
    const addPath = (raw: unknown): void => {
      if (typeof raw !== "string") return;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) return;
      const canonicalCandidate = canonicalize(trimmed);
      if (
        isEqualOrInside(canonicalMetisHome, canonicalCandidate) ||
        isEqualOrInside(canonicalCandidate, canonicalMetisHome)
      ) {
        return;
      }
      seen.add(trimmed);
      paths.push(trimmed);
    };

    const wsRegistry =
      (typeof ctx.get === "function"
        ? (ctx.get("workspaceRegistry") as DshWorkspaceRegistryLike | undefined)
        : undefined) ??
      (ctx.workspaceRegistry as DshWorkspaceRegistryLike | undefined);
    if (wsRegistry) {
      const snap =
        typeof wsRegistry.snapshot === "function"
          ? wsRegistry.snapshot()
          : undefined;
      let wsItems: readonly DshWorkspaceItemLike[] = [];
      if (typeof wsRegistry.list === "function") {
        try {
          wsItems = wsRegistry.list() ?? [];
        } catch {
          wsItems = [];
        }
      } else if (Array.isArray(wsRegistry.items)) {
        wsItems = wsRegistry.items;
      } else if (Array.isArray(wsRegistry.workspaces)) {
        wsItems = wsRegistry.workspaces;
      } else if (Array.isArray(snap?.items)) {
        wsItems = snap.items;
      }
      for (const item of wsItems) {
        addPath(item.path ?? item.cwd);
      }
    }

    if (workServiceRef) {
      try {
        for (const mount of workServiceRef.listWorkspaceMounts()) {
          if (mount.driver === "git" || mount.driver === "folder") {
            addPath(mount.rootPath);
          }
        }
      } catch {
        // Best-effort aggregation: keep DSH workspaces usable if Work ledger cannot be read.
      }
    }

    return paths;
  };
  const delegationWorkBinder = createDelegationWorkBinder({
    getWorkService: () => workServiceRef,
    roleRegistry,
    onChildWorkBound: (childSessionId, workId) => {
      if (workId !== null || sessionPolicyRegistry.getSessionBinding(childSessionId)) {
        sessionPolicyRegistry.bindSessionRole(childSessionId, {
          workId,
        });
      }
    },
  });
  const metisDelegationService = new MetisDelegationService({
    hostRuntime: createDelegationHostRuntimeAdapter(hostRuntime),
    roleRegistry,
    sessionMetaStore: sessionPolicyRegistry,
    fileArtifactStore,
    eventBus: sessionEventBus,
    metisHome,
    listRegisteredWorkspacePaths,
    workBinder: delegationWorkBinder,
  });
  const detachDelegationWorkLifecycleSync = attachDelegationWorkLifecycleSync({
    delegationService: metisDelegationService,
    getWorkService: () => workServiceRef,
  });
  metisDelegationServiceRef = metisDelegationService;
  hostRuntime.setDelegationService(metisDelegationService);
  internalCapabilityBridge.setAgentsHandler(
    createInternalAgentsCapabilityHandler(metisDelegationService),
  );

  // Register in-process Cordis services for DSH native bindings (`MetisUserShellExecutor`
  // reads `metisEnvResolver` via `ctx.get('metisEnvResolver')`, `@metis/agent-base` reads
  // `metisSessionPolicy`, `metisDelegationService`, and `metisConfigService`, and host
  // components may inspect `metisTerminalService`).
  provideHostService(
    ctx,
    "metisSessionPolicy",
    sessionPolicyRegistry.asAgentBaseProvider(),
  );
  provideHostService(ctx, "metisEnvResolver", projectEnvResolver);
  provideHostService(ctx, "metisTerminalService", metisTerminalService);
  provideHostService(ctx, "metisDelegationService", metisDelegationService);
  provideHostService(ctx, "metisConfigService", metisConfigService);
  provideHostService(ctx, "metisSkillsService", {
    callTool: (
      toolCtx: { readonly sessionId: string; readonly cwd?: string },
      tool: "skill_load" | "skill_run",
      args: Record<string, unknown>,
    ) =>
      internalSkillsHandler.callTool({
        sessionId: toolCtx.sessionId,
        cwd: toolCtx.cwd ?? process.cwd(),
        tool,
        arguments: args,
      }),
    shouldExposeSkillRun: (sessionId: string, cwd?: string): boolean => {
      const roleCtx = resolveSessionRoleContextForSkills(sessionId);
      if (!roleCtx.roleId) return false;
      return skillRegistry.hasRunnableSkillsForRole({
        ...(cwd ? { cwd } : {}),
        roleId: roleCtx.roleId,
        ...(roleCtx.roleArchetype ? { roleArchetype: roleCtx.roleArchetype } : {}),
        ...(roleCtx.origin ? { origin: roleCtx.origin } : {}),
      });
    },
  });
  const lifecycleCoordinator = new HostLifecycleCoordinator({
    defaultDrainTimeoutMs: parseHostDrainTimeoutMs(process.env.METIS_DRAIN_TIMEOUT_MS),
    pauseAutopilotForDrain: () => {
      acpService.pauseQueuesForDrain();
      metisDelegationServiceRef?.pauseForDrain();
      workServiceRef?.pauseAutopilotForDrain();
    },
    pauseIntegrationQueueNewEnqueues: () => {
      workServiceRef?.pauseIntegrationQueueNewEnqueues();
    },
    countActiveExecutionUnits: async () => {
      let activeSessions = acpService.countActiveSessions();
      try {
        const listed = await hostRuntime.listSessions();
        const counted = listed.sessions.filter(
          (sess) =>
            !sess.archived &&
            (sess.state === "running" ||
              sess.state === "approval" ||
              sess.state === "question"),
        ).length;
        activeSessions = Math.max(activeSessions, counted);
      } catch {
        // Fall back to ACP in-memory active session count.
      }
      const pendingWorkUnits = workServiceRef?.getPendingWorkSettlementCount() ?? 0;
      activeSessions = Math.max(activeSessions, pendingWorkUnits);
      const activeIntegrations = workServiceRef?.getActiveIntegrationCount() ?? 0;
      return { activeSessions, activeIntegrations };
    },
    waitForIntegrationIdle: (timeoutMs) =>
      workServiceRef?.waitForIntegrationIdle(timeoutMs) ?? Promise.resolve(true),
    subscribeActivityChange: (listener) => {
      const unsubSession = sessionEventBus.subscribe(() => listener());
      const unsubWork = workServiceRef?.subscribeSettlementChange(() => listener());
      return () => {
        unsubSession();
        unsubWork?.();
      };
    },
    hasUnsettledWorkRuns: () => workServiceRef?.hasUnsettledRunningRuns() ?? false,
    parkActiveRunsForDrain: (reason) =>
      workServiceRef?.parkActiveRunsForDrain(
        reason === "host_restart_interrupted"
          ? "host_restart_interrupted"
          : "host_draining_parked",
      ) ?? Promise.resolve(0),
    disposeAllServicesAsync: disposeAllHostServicesAsync,
  });
  lifecycleCoordinatorRef = lifecycleCoordinator;
  provideHostService(ctx, "metisLifecycleCoordinator", lifecycleCoordinator);

  const hostRuntimeFetchHandler = createHostRuntimeFetchHandler(hostRuntime, {
    lifecycleCoordinator,
  });
  const hostRuntimeRouteDefs: ReadonlyArray<{
    readonly path: string;
    readonly methods: readonly string[];
    readonly maxBodyBytes?: number;
  }> = [
    { path: METIS_RUNTIME_ROUTES.engines, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.quotas, methods: ["GET", "POST"] },
    { path: METIS_RUNTIME_ROUTES.mcpCatalog, methods: ["GET", "POST"] },
    { path: METIS_RUNTIME_ROUTES.roles, methods: ["GET", "PUT", "DELETE"] },
    { path: METIS_RUNTIME_ROUTES.skills, methods: ["GET", "PUT", "DELETE"] },
    {
      path: METIS_RUNTIME_ROUTES.skillsInstall,
      methods: ["POST"],
      maxBodyBytes: MAX_SKILL_INSTALL_BODY_BYTES,
    },
    { path: METIS_RUNTIME_ROUTES.skillsCheckUpdates, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.skillsUpdate, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.skillsDiscoverLocal, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.skillsAudit, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.permissionsBaseline, methods: ["GET", "PUT"] },
    { path: METIS_RUNTIME_ROUTES.envSettings, methods: ["GET", "PUT"] },
    { path: METIS_RUNTIME_ROUTES.engineAuthStatus, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.engineAuthenticate, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.engineLogout, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.engineAuthTerminal, methods: ["GET", "POST", "DELETE"] },
    { path: METIS_RUNTIME_ROUTES.commands, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.commandExecute, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessions, methods: ["GET", "POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionPrompt, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionQueue, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionCancel, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionConfig, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionPermission, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionPermissionMode, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionGrants, methods: ["GET", "POST", "DELETE"] },
    { path: METIS_RUNTIME_ROUTES.sessionQuestion, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionArchive, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionRestore, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionDelete, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionFork, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionRewind, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.sessionEvents, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.sessionAttachment, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.sessionArtifacts, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.defaultModel, methods: ["GET", "PUT"] },
    { path: METIS_RUNTIME_ROUTES.fastModel, methods: ["GET", "PUT"] },
    { path: METIS_RUNTIME_ROUTES.fastSlots, methods: ["POST"] },
    { path: METIS_RUNTIME_ROUTES.runtimeDrain, methods: ["GET", "POST"] },
  ];

  if (typeof ctx.connection?.fetch?.register === "function") {
    for (const def of hostRuntimeRouteDefs) {
      ctx.connection.fetch.register({
        path: def.path,
        methods: [...def.methods],
        requestBody: "buffered",
        fetch: hostRuntimeFetchHandler,
      });
    }
  } else if (
    typeof ctx.connection?.admit === "function" &&
    typeof ctx.webServer?.register === "function"
  ) {
    for (const def of hostRuntimeRouteDefs) {
      ctx.effect?.(() =>
        ctx.webServer.register({
          kind: "exact",
          path: def.path,
          handler: async (
            req: IncomingMessage,
            res: ServerResponse,
          ): Promise<void> => {
            const admission = ctx.connection.admit(req);
            if ("rejection" in admission) {
              res.writeHead(admission.rejection, {
                "cache-control": "no-store",
              });
              res.end(
                admission.rejection === 401 ? "unauthorized" : "forbidden",
              );
              return;
            }
            if (admission.peer?.principal?.kind !== "owner") {
              res.writeHead(403, { "cache-control": "no-store" });
              res.end("forbidden");
              return;
            }
            await bridgeNodeRequestToFetch(
              req,
              res,
              def.path,
              hostRuntimeFetchHandler,
              def.maxBodyBytes ?? MAX_HOST_RUNTIME_BODY_BYTES,
            );
          },
        }),
      );
    }
  }

  const workspaceGitService = new WorkspaceGitService({ metisHome });
  const workService = new MetisWorkService({
    metisHome,
    hostRuntime,
    defaultModelStore,
    workspaceGitService,
    envSettingsStore,
    projectEnvResolver,
    roleRegistry,
    sessionPolicyRegistry,
    sessionEventBus,
    fileArtifactStore,
    fastDecisionService,
    listRegisteredWorkspaces: listRegisteredWorkspacePaths,
    onDshSessionPolicy: (sessionId, policy) => {
      sessionPolicyRegistry.setDshWorkPolicy(sessionId, policy);
    },
    resolveRoleIdForWorkKind: (runKind) => roleRegistry.resolveRoleForWorkKind(runKind).id,
    onSessionWorkBound: (sessionId, workId) => {
      if (workId !== null || sessionPolicyRegistry.getSessionBinding(sessionId)) {
        sessionPolicyRegistry.bindSessionRole(sessionId, { workId });
      }
      sessionEventBus.notifyCatalog(sessionId);
    },
  });
  workServiceRef = workService;
  detachDelegationWorkLifecycleSyncRef = detachDelegationWorkLifecycleSync;
  hostRuntime.setWorkSessionBridge(workService.asWorkSessionExecutionBridge());
  internalCapabilityBridge.setWorkHandler(
    createInternalWorkCapabilityHandler(workService),
  );
  provideHostService(ctx, "metisWorkService", workService);
  const workFetchHandler = createWorkFetchHandler(workService, {
    lifecycleCoordinator,
  });

  if (typeof ctx.connection?.fetch?.register === "function") {
    for (const def of METIS_WORK_ROUTE_DEFS) {
      ctx.connection.fetch.register({
        path: def.path,
        methods: [...def.methods],
        requestBody: "buffered",
        fetch: workFetchHandler,
      });
    }
  } else if (
    typeof ctx.connection?.admit === "function" &&
    typeof ctx.webServer?.register === "function"
  ) {
    for (const def of METIS_WORK_ROUTE_DEFS) {
      ctx.effect?.(() =>
        ctx.webServer.register({
          kind: "exact",
          path: def.path,
          handler: async (
            req: IncomingMessage,
            res: ServerResponse,
          ): Promise<void> => {
            const admission = ctx.connection.admit(req);
            if ("rejection" in admission) {
              res.writeHead(admission.rejection, {
                "cache-control": "no-store",
              });
              res.end(
                admission.rejection === 401 ? "unauthorized" : "forbidden",
              );
              return;
            }
            if (admission.peer?.principal?.kind !== "owner") {
              res.writeHead(403, { "cache-control": "no-store" });
              res.end("forbidden");
              return;
            }
            await bridgeNodeRequestToFetch(
              req,
              res,
              def.path,
              workFetchHandler,
              def.maxBodyBytes ?? MAX_WORK_HTTP_BODY_BYTES,
            );
          },
        }),
      );
    }
  }

  const workspaceDiffFetchHandler = createWorkspaceDiffFetchHandler();
  if (typeof ctx.connection?.fetch?.register === "function") {
    ctx.connection.fetch.register({
      path: WORKSPACE_DIFF_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: workspaceDiffFetchHandler,
    });
  } else if (
    typeof ctx.connection?.admit === "function" &&
    typeof ctx.webServer?.register === "function"
  ) {
    ctx.effect?.(() =>
      ctx.webServer.register({
        kind: "exact",
        path: WORKSPACE_DIFF_PATH,
        handler: async (
          req: IncomingMessage,
          res: ServerResponse,
        ): Promise<void> => {
          const admission = ctx.connection.admit(req);
          if ("rejection" in admission) {
            res.writeHead(admission.rejection, { "cache-control": "no-store" });
            res.end(admission.rejection === 401 ? "unauthorized" : "forbidden");
            return;
          }
          if (admission.peer?.principal?.kind !== "owner") {
            res.writeHead(403, { "cache-control": "no-store" });
            res.end("forbidden");
            return;
          }
          const request = new Request(
            new URL(req.url ?? WORKSPACE_DIFF_PATH, "http://127.0.0.1"),
            {
              method: req.method ?? "GET",
            },
          );
          const response = await workspaceDiffFetchHandler(request);
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            headers[key] = value;
          });
          res.writeHead(response.status, headers);
          res.end(await response.text());
        },
      }),
    );
  }

  const workspaceFilesFetchHandler = createWorkspaceFilesFetchHandler();
  const workspaceFilesRouteDefs: ReadonlyArray<{
    readonly path: string;
    readonly methods: readonly string[];
  }> = [
    { path: WORKSPACE_FILES_PATH, methods: ["GET"] },
    { path: WORKSPACE_FILE_PATH, methods: ["GET", "PUT"] },
    { path: HOST_FILES_PATH, methods: ["GET"] },
    { path: HOST_FILE_PATH, methods: ["GET"] },
  ];

  if (typeof ctx.connection?.fetch?.register === "function") {
    for (const def of workspaceFilesRouteDefs) {
      ctx.connection.fetch.register({
        path: def.path,
        methods: [...def.methods],
        requestBody: "buffered",
        fetch: workspaceFilesFetchHandler,
      });
    }
  } else if (
    typeof ctx.connection?.admit === "function" &&
    typeof ctx.webServer?.register === "function"
  ) {
    for (const def of workspaceFilesRouteDefs) {
      ctx.effect?.(() =>
        ctx.webServer.register({
          kind: "exact",
          path: def.path,
          handler: async (
            req: IncomingMessage,
            res: ServerResponse,
          ): Promise<void> => {
            const admission = ctx.connection.admit(req);
            if ("rejection" in admission) {
              res.writeHead(admission.rejection, {
                "cache-control": "no-store",
              });
              res.end(
                admission.rejection === 401 ? "unauthorized" : "forbidden",
              );
              return;
            }
            if (admission.peer?.principal?.kind !== "owner") {
              res.writeHead(403, { "cache-control": "no-store" });
              res.end("forbidden");
              return;
            }
            await bridgeNodeRequestToFetch(
              req,
              res,
              def.path,
              workspaceFilesFetchHandler,
              MAX_WORKSPACE_FILE_WRITE_BYTES,
            );
          },
        }),
      );
    }
  }

  const workspaceGitFetchHandler =
    createWorkspaceGitFetchHandler(workspaceGitService);
  const workspaceGitRouteDefs: ReadonlyArray<{
    readonly path: string;
    readonly methods: readonly string[];
  }> = [
    { path: WORKSPACE_GIT_PATH, methods: ["GET"] },
    { path: WORKSPACE_GIT_CHECKOUT_PATH, methods: ["POST"] },
    { path: WORKSPACE_GIT_WORKTREE_PATH, methods: ["POST"] },
    { path: WORKSPACE_GIT_WORKTREES_PATH, methods: ["GET"] },
    { path: WORKSPACE_GIT_WORKTREE_REMOVE_PATH, methods: ["POST"] },
    { path: WORKSPACE_PATHS_CHECK_PATH, methods: ["POST"] },
  ];

  if (typeof ctx.connection?.fetch?.register === "function") {
    for (const def of workspaceGitRouteDefs) {
      ctx.connection.fetch.register({
        path: def.path,
        methods: [...def.methods],
        requestBody: "buffered",
        fetch: workspaceGitFetchHandler,
      });
    }
  } else if (
    typeof ctx.connection?.admit === "function" &&
    typeof ctx.webServer?.register === "function"
  ) {
    for (const def of workspaceGitRouteDefs) {
      ctx.effect?.(() =>
        ctx.webServer.register({
          kind: "exact",
          path: def.path,
          handler: async (
            req: IncomingMessage,
            res: ServerResponse,
          ): Promise<void> => {
            const admission = ctx.connection.admit(req);
            if ("rejection" in admission) {
              res.writeHead(admission.rejection, {
                "cache-control": "no-store",
              });
              res.end(
                admission.rejection === 401 ? "unauthorized" : "forbidden",
              );
              return;
            }
            if (admission.peer?.principal?.kind !== "owner") {
              res.writeHead(403, { "cache-control": "no-store" });
              res.end("forbidden");
              return;
            }
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            for await (const chunk of req) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              totalBytes += buf.byteLength;
              if (totalBytes > MAX_HOST_RUNTIME_BODY_BYTES) {
                res.writeHead(413, {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                });
                res.end(
                  JSON.stringify({
                    ok: false,
                    code: "PAYLOAD_TOO_LARGE",
                    error: "Request body too large",
                  }),
                );
                return;
              }
              chunks.push(buf);
            }
            const method = (req.method ?? "GET").toUpperCase();
            const body =
              method === "GET" || method === "HEAD"
                ? undefined
                : Buffer.concat(chunks);
            const request = new Request(
              new URL(req.url ?? def.path, "http://127.0.0.1"),
              {
                method,
                ...(body && body.length > 0
                  ? { body, headers: { "content-type": "application/json" } }
                  : {}),
              },
            );
            const response = await workspaceGitFetchHandler(request);
            const headers: Record<string, string> = {};
            response.headers.forEach((value, key) => {
              headers[key] = value;
            });
            res.writeHead(response.status, headers);
            res.end(await response.text());
          },
        }),
      );
    }
  }

  ctx.effect?.(() => {
    if (process.env.METIS_DEFER_LISTENING_LOG === "1") {
      return;
    }
    let cancelled = false;
    const announceListening = (): void => {
      if (cancelled || typeof ctx.webServer?.getOrigin !== "function") return;
      try {
        const originUrl = ctx.webServer.getOrigin() as string;
        if (originUrl) {
          console.log(`[metis-server] listening: ${originUrl}`);
        }
      } catch {
        // Listener not bound yet (e.g. unit tests with stub webServer).
      }
    };
    const settled = ctx.get?.("loader")?.await?.() as
      Promise<unknown> | undefined;
    if (settled && typeof settled.then === "function") {
      void settled.then(
        () => announceListening(),
        () => {},
      );
    } else {
      announceListening();
    }
    return () => {
      cancelled = true;
    };
  });

  // Post-boot startup self-healing (orphan terminal scopes + Work OS R0–R3 boot recovery).
  // Strictly gated on Cordis `loader.await()` so synchronous unit tests calling `apply()`
  // preserve the zero-eager-IO invariant (`route-registration.test.ts`).
  ctx.effect?.(() => {
    let cancelled = false;
    const runPostBootStartupTasks = async (): Promise<void> => {
      if (cancelled) return;
      await Promise.allSettled([
        metisTerminalService.reapOrphanScopesOnStartup().catch(() => 0),
        workService.runBootRecovery().catch((error: unknown) => {
          console.warn(
            `[metis-work] boot recovery failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }),
      ]);
    };
    const settled = ctx.get?.("loader")?.await?.() as
      | Promise<unknown>
      | undefined;
    if (settled && typeof settled.then === "function") {
      void settled.then(
        () => {
          void runPostBootStartupTasks();
        },
        () => {},
      );
    }
    return () => {
      cancelled = true;
    };
  });

  if (config.hubUrl) {
    const hubUrl = config.hubUrl.replace(/\/+$/, "");
    const identity = loadOrCreateNodeIdentity(
      join(metisHome, "node-identity.json"),
    );
    const register: NodeRegisterPayload = {
      nodeId,
      name: nodeName,
      platform: normalizePlatform(process.platform),
      arch: process.arch,
      dshVersion: DSH_TARGET_VERSION,
      metisVersion,
      tags: config.tags ?? [],
    };
    const resolveOrigin = (): string | undefined => {
      if (typeof ctx.webServer?.getOrigin !== "function") return undefined;
      try {
        return ctx.webServer.getOrigin() as string;
      } catch {
        return undefined;
      }
    };

    // Outbound-tunnel lifecycle (ADR 0009): connect with the registration
    // handshake, reconnect with exponential backoff, go offline on disconnect.
    ctx.effect?.(() => {
      let client: NodeTunnelClient | undefined;
      let cancelled = false;
      const start = (): void => {
        if (cancelled || client) return;
        client = startNodeTunnelClient({
          hubUrl,
          hubToken: config.hubToken,
          register,
          identity,
          localOrigin: resolveOrigin,
          onStatusChange: (online) => {
            console.log(
              `[metis-server] hub tunnel: ${online ? "connected" : "disconnected"}`,
            );
          },
          onError: (error) => {
            console.error(`[metis-server] hub tunnel: ${error.message}`);
          },
        });
      };
      const settled = ctx.get?.("loader")?.await?.() as
        Promise<unknown> | undefined;
      if (settled && typeof settled.then === "function") {
        void settled.then(
          () => start(),
          () => {},
        );
      } else {
        start();
      }
      return () => {
        cancelled = true;
        client?.close();
        client = undefined;
      };
    });
  }
}
