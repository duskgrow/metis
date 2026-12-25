import { realpathSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AuthorizedDeviceStore,
  METIS_CHIEF_ROUTES,
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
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
  shouldAttachMetisAgents,
  shouldAttachMetisConfig,
  shouldAttachMetisSearch,
  shouldAttachMetisTerminal,
  shouldAttachMetisWork,
  type AgyBackendMode,
  type AgyRoleCompilerOptions,
  type CompileAgyRoleOptions,
  type CompiledAgyRole,
} from "./agy-role-compiler.ts";
import {
  EnvSettingsStore,
  type EnvSettingsChangeListener,
  type EnvSettingsStoreOptions,
} from "./env-settings.ts";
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
  createInternalTerminalCapabilityHandler,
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
  type CreateInternalTerminalCapabilityHandlerOptions,
  type InternalAgentsCapabilityHandler,
  type InternalCapabilityBridgeOptions,
  type InternalCapabilityScope,
  type InternalCapabilityServerName,
  type InternalConfigCapabilityHandler,
  type InternalSearchCapabilityHandler,
  type InternalTerminalCapabilityHandler,
  type IssueCapabilityTokenInput,
  type IssuedCapabilityToken,
  type RecordApprovalTicketInput,
} from "./internal-capability-bridge.ts";
import {
  CAPABILITY_MCP_PROTOCOL_VERSION,
  DEFAULT_MAX_SHIM_LINE_BYTES,
  MAX_AGENTS_TOOLS_SCHEMA_BYTES,
  MAX_CAPABILITY_TOOL_OUTPUT_BYTES,
  MAX_CONFIG_TOOLS_SCHEMA_BYTES,
  MAX_SEARCH_TOOLS_SCHEMA_BYTES,
  MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
  createCapabilityMcpShimDispatcher,
  formatCapabilityToolOutput,
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
  parseCapabilityMcpShimArgs,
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
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  deriveModelCatalogFromConfigOptions,
  normalizeAcpDriverId,
  redactSensitiveElicitationContent,
  toHostEngineCapabilities,
  toPublicAuthMethods,
  type AcpArtifactUpdateSessionEvent,
  type AcpBroadcastQuotaUpdateEvent,
  type AcpEngineSummary,
  type AcpEnginesConfigFile,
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
  METIS_PLATFORM_COMMANDS,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDelegationHostRuntimeAdapter,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  isChiefBackingSummary,
  mapDshPresetToHostPermissionMode,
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
  DEFAULT_SESSION_EVENT_COALESCE_MS,
  MAX_SESSION_EVENTS_WAIT_MS,
  SessionEventBus,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
  type SessionEventBusOptions,
  type SessionEventWaitResult,
  type SessionMetaVersionInput,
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
  buildWorkMcpBuiltinServer,
  buildWorkMcpServerSpec,
  createHostMcpCatalogProvider,
  estimateMcpToolSchemasBytes,
  normalizeHostMcpTransport,
  resolveWorkMcpStdioEntryPath,
  sanitizeHostMcpServerSummary,
  type BuildWorkMcpServerSpecOptions,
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
  MAX_WORK_HTTP_BODY_BYTES,
  METIS_WORK_ROUTE_DEFS,
  MetisWorkService,
  WorkHttpError,
  attachDelegationWorkLifecycleSync,
  buildWorkMermaidGraph,
  createDelegationWorkBinder,
  createWorkFetchHandler,
  enforceWorkIntentionalFriction,
  type CreateDelegationWorkBinderOptions,
  type MetisWorkHostRuntimeLike,
  type MetisWorkServiceOptions,
  type WorkRouteDef,
} from "./work-http.ts";
import {
  CHIEF_BOOT_CONTEXT_MAX_BYTES,
  CHIEF_LIVE_STATE_MAX_BYTES,
  compileChiefBootContext,
  compileChiefLiveStatePrefix,
  hashWorkspaceCatalog,
  type ChiefRecentTurn,
  type ChiefWorkDeltaEvent,
  type ChiefWorkSummary,
  type ChiefWorkspaceSummary,
  type CompileChiefBootContextInput,
  type CompileChiefLiveStatePrefixInput,
} from "./chief-context.ts";
import {
  CHIEF_HARD_ROLLOVER_WATERMARK,
  CHIEF_SOFT_ROLLOVER_WATERMARK,
  ChiefServiceError,
  MetisChiefService,
  type ChiefAppendCardInput,
  type ChiefDelegationServiceLike,
  type ChiefHostRuntimeLike,
  type ChiefMemorySummarizer,
  type ChiefMemorySummaryInput,
  type ChiefProactiveWakeupInput,
  type ChiefServiceStatus,
  type ChiefSessionPolicyRegistryLike,
  type ChiefWorkServiceLike,
  type MetisChiefServiceOptions,
} from "./chief-service.ts";
import {
  DEFAULT_CHIEF_BATCH_COALESCE_MS,
  DEFAULT_CHIEF_CHILD_COALESCE_MS,
  DEFAULT_CHIEF_HYGIENE_INTERVAL_MS,
  MetisChiefLoop,
  type ChiefL3AlertInput,
  type ChiefLoopDelegationLike,
  type ChiefLoopServiceLike,
  type ChiefLoopWorkServiceLike,
  type ChiefRouterBatchItemLike,
  type MetisChiefLoopOptions,
} from "./chief-loop.ts";
import {
  MAX_CHIEF_HTTP_BODY_BYTES,
  METIS_CHIEF_ROUTE_DEFS,
  createChiefHttpFetchHandler,
  type ChiefRouteDef,
} from "./chief-http.ts";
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
  isValidGitBranchName,
  isValidGitRef,
  parseGitForEachRefBranches,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  probeWorkspaceGitHead,
  type ExecGitResult,
  type GitCommandRunner,
  type ParsedGitWorktreePorcelainEntry,
  type ProbeWorkspaceGitHeadOptions,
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

export {
  AuthorizedDeviceStore,
  METIS_CHIEF_ROUTES,
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
} from "@metis/protocol";
export {
  CHIEF_BOOT_CONTEXT_MAX_BYTES,
  CHIEF_HARD_ROLLOVER_WATERMARK,
  CHIEF_LIVE_STATE_MAX_BYTES,
  CHIEF_SOFT_ROLLOVER_WATERMARK,
  ChiefServiceError,
  DEFAULT_CHIEF_BATCH_COALESCE_MS,
  DEFAULT_CHIEF_CHILD_COALESCE_MS,
  DEFAULT_CHIEF_HYGIENE_INTERVAL_MS,
  MAX_CHIEF_HTTP_BODY_BYTES,
  METIS_CHIEF_ROUTE_DEFS,
  MetisChiefLoop,
  MetisChiefService,
  compileChiefBootContext,
  compileChiefLiveStatePrefix,
  createChiefHttpFetchHandler,
  hashWorkspaceCatalog,
  type ChiefAppendCardInput,
  type ChiefDelegationServiceLike,
  type ChiefHostRuntimeLike,
  type ChiefL3AlertInput,
  type ChiefLoopDelegationLike,
  type ChiefLoopServiceLike,
  type ChiefLoopWorkServiceLike,
  type ChiefMemorySummarizer,
  type ChiefMemorySummaryInput,
  type ChiefProactiveWakeupInput,
  type ChiefRecentTurn,
  type ChiefRouteDef,
  type ChiefRouterBatchItemLike,
  type ChiefServiceStatus,
  type ChiefSessionPolicyRegistryLike,
  type ChiefWorkDeltaEvent,
  type ChiefWorkServiceLike,
  type ChiefWorkSummary,
  type ChiefWorkspaceSummary,
  type CompileChiefBootContextInput,
  type CompileChiefLiveStatePrefixInput,
  type MetisChiefLoopOptions,
  type MetisChiefServiceOptions,
};
export {
  MAX_WORK_HTTP_BODY_BYTES,
  METIS_WORK_ROUTE_DEFS,
  MetisWorkService,
  WorkHttpError,
  attachDelegationWorkLifecycleSync,
  buildWorkMermaidGraph,
  createDelegationWorkBinder,
  createWorkFetchHandler,
  enforceWorkIntentionalFriction,
  type CreateDelegationWorkBinderOptions,
  type MetisWorkHostRuntimeLike,
  type MetisWorkServiceOptions,
  type WorkRouteDef,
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
  isChiefBackingSummary,
  mapDshPresetToHostPermissionMode,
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
  shouldAttachMetisAgents,
  shouldAttachMetisConfig,
  shouldAttachMetisSearch,
  shouldAttachMetisTerminal,
  shouldAttachMetisWork,
  type AgyBackendMode,
  type AgyRoleCompilerOptions,
  type CompileAgyRoleOptions,
  type CompiledAgyRole,
};
export {
  EnvSettingsStore,
  type EnvSettingsChangeListener,
  type EnvSettingsStoreOptions,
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
  createInternalTerminalCapabilityHandler,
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
  type CreateInternalTerminalCapabilityHandlerOptions,
  type InternalAgentsCapabilityHandler,
  type InternalCapabilityBridgeOptions,
  type InternalCapabilityScope,
  type InternalCapabilityServerName,
  type InternalConfigCapabilityHandler,
  type InternalSearchCapabilityHandler,
  type InternalTerminalCapabilityHandler,
  type IssueCapabilityTokenInput,
  type IssuedCapabilityToken,
  type RecordApprovalTicketInput,
};
export {
  CAPABILITY_MCP_PROTOCOL_VERSION,
  DEFAULT_MAX_SHIM_LINE_BYTES,
  MAX_AGENTS_TOOLS_SCHEMA_BYTES,
  MAX_CAPABILITY_TOOL_OUTPUT_BYTES,
  MAX_CONFIG_TOOLS_SCHEMA_BYTES,
  MAX_SEARCH_TOOLS_SCHEMA_BYTES,
  MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
  createCapabilityMcpShimDispatcher,
  formatCapabilityToolOutput,
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
  parseCapabilityMcpShimArgs,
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
  DEFAULT_SESSION_EVENT_COALESCE_MS,
  MAX_SESSION_EVENTS_WAIT_MS,
  SessionEventBus,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
  type SessionEventBusOptions,
  type SessionEventWaitResult,
  type SessionMetaVersionInput,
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
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  deriveModelCatalogFromConfigOptions,
  normalizeAcpDriverId,
  redactSensitiveElicitationContent,
  toHostEngineCapabilities,
  toPublicAuthMethods,
  type AcpArtifactUpdateSessionEvent,
  type AcpBroadcastQuotaUpdateEvent,
  type AcpEngineSummary,
  type AcpEnginesConfigFile,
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
  buildWorkMcpBuiltinServer,
  buildWorkMcpServerSpec,
  createHostMcpCatalogProvider,
  estimateMcpToolSchemasBytes,
  normalizeHostMcpTransport,
  resolveWorkMcpStdioEntryPath,
  sanitizeHostMcpServerSummary,
  type BuildWorkMcpServerSpecOptions,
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
  isValidGitBranchName,
  isValidGitRef,
  parseGitForEachRefBranches,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  probeWorkspaceGitHead,
  type ExecGitResult,
  type GitCommandRunner,
  type ParsedGitWorktreePorcelainEntry,
  type ProbeWorkspaceGitHeadOptions,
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

function isAlreadyRegisteredMcpError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string") {
      const normCode = code.toLowerCase();
      if (
        normCode.includes("already") ||
        normCode.includes("duplicate") ||
        normCode.includes("exists") ||
        normCode === "eexist"
      ) {
        return true;
      }
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const lower = message.toLowerCase();
  return (
    lower.includes("already registered") ||
    lower.includes("already exists") ||
    lower.includes("duplicate")
  );
}

function hasMcpServerInViews(views: unknown, serverName: string): boolean {
  if (!Array.isArray(views)) return false;
  return views.some(
    (view) =>
      view !== null &&
      typeof view === "object" &&
      typeof (view as { readonly name?: unknown }).name === "string" &&
      (view as { readonly name: string }).name.trim() === serverName,
  );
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

export function apply(
  ctx: Record<string, any>,
  config: MetisServerConfig = {},
): void {
  const startedAt = Date.now();
  const nodeId =
    config.nodeId ||
    hostname()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-");
  const nodeName = config.nodeName || hostname();
  const metisVersion = config.metisVersion || "0.1.0";
  const metisHome = process.env.METIS_HOME?.trim() || join(homedir(), ".metis");
  const devicesFile =
    config.authorizedDevicesFile || join(metisHome, "authorized_devices.json");

  const store = new AuthorizedDeviceStore(devicesFile);

  const healthHandler = (_req: IncomingMessage, res: ServerResponse): void => {
    const payload: NodeHealthSnapshot = {
      ok: true,
      nodeId,
      name: nodeName,
      platform: process.platform,
      metisVersion,
      dshVersion: DSH_TARGET_VERSION,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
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
  const workMcpBuiltin = buildWorkMcpBuiltinServer({ metisHome });
  if (typeof ctx.inject === "function") {
    ctx.inject(["mcpManager"], (mcpCtx: Record<string, any>) => {
      const mcpManager = mcpCtx.mcpManager as DshMcpManagerLike | undefined;
      if (typeof mcpManager?.register !== "function") return;
      const spec = workMcpBuiltin.spec;
      if (spec.transport === "http") return;

      const serversSource = mcpManager.config?.servers;
      let configuredServers: Readonly<Record<string, unknown>> | undefined;
      if (
        serversSource &&
        typeof serversSource === "object" &&
        "get" in serversSource &&
        typeof serversSource.get === "function"
      ) {
        try {
          configuredServers = serversSource.get() as
            | Readonly<Record<string, unknown>>
            | undefined;
        } catch {
          configuredServers = undefined;
        }
      } else {
        configuredServers = serversSource as
          | Readonly<Record<string, unknown>>
          | undefined;
      }
      if (
        configuredServers &&
        typeof configuredServers === "object" &&
        Object.prototype.hasOwnProperty.call(configuredServers, spec.name)
      ) {
        return;
      }

      const registerWorkMcp = (): void => {
        const envRecord: Record<string, string> = {};
        for (const pair of spec.env ?? []) {
          envRecord[pair.name] = pair.value;
        }
        let dispose: (() => void) | void;
        try {
          dispose = mcpManager.register!(spec.name, {
            transport: "stdio",
            command: spec.command,
            args: spec.args ? [...spec.args] : [],
            env: envRecord,
          });
        } catch (error) {
          if (isAlreadyRegisteredMcpError(error)) {
            return;
          }
          throw error;
        }
        if (typeof dispose === "function") {
          if (typeof mcpCtx.effect === "function") {
            mcpCtx.effect(() => dispose);
          } else if (typeof ctx.effect === "function") {
            ctx.effect(() => dispose);
          }
        }
      };

      if (typeof mcpManager.list === "function") {
        let listResult: unknown;
        try {
          listResult = mcpManager.list();
        } catch {
          listResult = undefined;
        }
        if (
          listResult !== null &&
          typeof listResult === "object" &&
          "then" in listResult &&
          typeof (listResult as PromiseLike<unknown>).then === "function"
        ) {
          void Promise.resolve(listResult)
            .then((views) => {
              if (!hasMcpServerInViews(views, spec.name)) {
                registerWorkMcp();
              }
            })
            .catch(() => {
              // Ignore async list/register errors during lazy startup hook.
            });
          return;
        }
        if (hasMcpServerInViews(listResult, spec.name)) {
          return;
        }
      }

      registerWorkMcp();
    });
  }
  const mcpCatalogProvider = createHostMcpCatalogProvider(ctx, {
    builtinServers: [workMcpBuiltin],
  });
  const roleRegistry = new MetisRoleRegistry({
    rolesDir: resolveMetisRolesDir(metisHome),
    hostConfigDir: resolveMetisHostConfigDir(metisHome),
  });
  const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
    metisHome,
    roleRegistry,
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
    onOutputChunk: (ev) => {
      acpServiceRef?.pushLiveMcpTerminalOutput(ev);
    },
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
  });
  const metisConfigService = new MetisConfigService({
    roleRegistry,
    envSettingsStore,
    projectEnvResolver,
    onConfigMutated: () => {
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
  const acpFetchHandler = createAcpFetchHandler(acpService);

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
  const disposeHostResources = (): void => {
    metisDelegationServiceRef?.dispose();
    sessionEventBus.dispose();
    projectEnvResolver.dispose();
    void acpService.dispose();
    void metisTerminalService.dispose();
    void internalCapabilityBridge.dispose();
  };
  if (typeof ctx.effect === "function") {
    ctx.effect(() => disposeHostResources);
  } else if (typeof ctx.on === "function") {
    ctx.on("dispose", disposeHostResources);
  }

  let workServiceRef: MetisWorkService | undefined;
  const getKnownChiefBackingSessionIds = (): ReadonlySet<string> => {
    const ids = new Set<string>();
    const kernel = workServiceRef?.getKernelIfOpen();
    if (!kernel) return ids;
    const thread = kernel.getChiefThread("main");
    if (thread?.activeSessionId) {
      ids.add(thread.activeSessionId);
    }
    const rollovers = kernel.listChiefRollovers({ threadId: "main", limit: 1_000 });
    for (const record of rollovers) {
      if (record.fromSessionId) ids.add(record.fromSessionId);
      if (record.toSessionId) ids.add(record.toSessionId);
    }
    return ids;
  };
  const isKnownChiefBackingSessionId = (sessionId: string): boolean =>
    getKnownChiefBackingSessionIds().has(sessionId);

  const hostRuntime = new MetisHostRuntime(
    [
      createAcpEngineRuntime(acpService, {
        mcpCatalogProvider,
        roleRegistry,
        sessionPolicyRegistry,
      }),
      createDshEngineRuntime(ctx, {
        eventBus: sessionEventBus,
        mcpCatalogProvider,
        roleRegistry,
        sessionPolicyRegistry,
        metisHome,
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
      metisHome,
      isKnownChiefBackingSessionId,
      getKnownChiefBackingSessionIds,
    },
  );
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
    onChildWorkBound: (childSessionId, workId, workContext) => {
      if (workId !== null || sessionPolicyRegistry.getSessionBinding(childSessionId)) {
        sessionPolicyRegistry.bindSessionRole(childSessionId, {
          workId,
          workContext,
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
  const hostRuntimeFetchHandler = createHostRuntimeFetchHandler(hostRuntime);
  const hostRuntimeRouteDefs: ReadonlyArray<{
    readonly path: string;
    readonly methods: readonly string[];
  }> = [
    { path: METIS_RUNTIME_ROUTES.engines, methods: ["GET"] },
    { path: METIS_RUNTIME_ROUTES.quotas, methods: ["GET", "POST"] },
    { path: METIS_RUNTIME_ROUTES.mcpCatalog, methods: ["GET", "POST"] },
    { path: METIS_RUNTIME_ROUTES.roles, methods: ["GET", "PUT", "DELETE"] },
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
            );
          },
        }),
      );
    }
  }

  const workService = new MetisWorkService({
    metisHome,
    hostRuntime,
    onDshSessionPolicy: (sessionId, policy) => {
      sessionPolicyRegistry.setDshWorkPolicy(sessionId, policy);
    },
    resolveRoleIdForWorkKind: (runKind) => roleRegistry.resolveRoleForWorkKind(runKind).id,
    onSessionWorkContextChanged: (sessionId, workContext) => {
      if (workContext !== null || sessionPolicyRegistry.getSessionBinding(sessionId)) {
        sessionPolicyRegistry.bindSessionRole(sessionId, { workContext });
      }
    },
  });
  workServiceRef = workService;
  const workFetchHandler = createWorkFetchHandler(workService);

  const chiefService = new MetisChiefService({
    metisHome,
    hostRuntime,
    workService,
    delegationService: metisDelegationService,
    sessionPolicyRegistry,
    roleRegistry,
    eventBus: sessionEventBus,
    listRegisteredWorkspaces: listRegisteredWorkspacePaths,
  });
  const chiefLoop = new MetisChiefLoop({
    chiefService,
    delegationService: metisDelegationService,
    workService,
    wakeOnChildCompletion: false,
  });
  const chiefFetchHandler = createChiefHttpFetchHandler(chiefService);
  provideHostService(ctx, "metisChiefService", chiefService);

  ctx.effect?.(() => () => {
    detachDelegationWorkLifecycleSync();
    chiefLoop.dispose();
    chiefService.dispose();
    void workService.dispose();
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
    for (const def of METIS_CHIEF_ROUTE_DEFS) {
      ctx.connection.fetch.register({
        path: def.path,
        methods: [...def.methods],
        requestBody: "buffered",
        fetch: chiefFetchHandler,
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
              MAX_WORK_HTTP_BODY_BYTES,
            );
          },
        }),
      );
    }
    for (const def of METIS_CHIEF_ROUTE_DEFS) {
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
              chiefFetchHandler,
              MAX_CHIEF_HTTP_BODY_BYTES,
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

  const workspaceGitService = new WorkspaceGitService({ metisHome });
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
