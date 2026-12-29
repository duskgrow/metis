import type {
  FastModelConfigDto,
  FastModelConfigResponse,
  FastModelConfigUpdateRequest,
  FastModelEndpointProfile,
  FastModelErrorCode,
  FastModelSlotConfig,
  FastModelSlotKind,
  FastModelSlotStatusDto,
  FastModelTier,
  FastSlotIntent,
  FastSlotsRequest,
  FastSlotsResponse,
  FastSlotsSuggestionDto,
  FastSlotsWorkspaceCandidateDto,
  HostDefaultModelResponse,
  HostDefaultModelSelection,
  HostDefaultModelUpdateRequest,
  MetisBuiltinCapabilityId,
  MetisCapabilityId,
  MetisDelegationInteraction,
  MetisDirenvMode,
  MetisEnvDirenvStatus,
  MetisEnvSettings,
  MetisEnvSettingsResponse,
  MetisEnvShellSource,
  MetisEnvShellStatus,
  MetisGlobalPermissionBaseline,
  MetisOnAskPolicy,
  MetisPermissionEffect,
  MetisPermissionRule,
  MetisPermissionRuleMatch,
  MetisRoleArchetype,
  MetisRoleCostTier,
  MetisRoleDelegation,
  MetisRoleDispatchCategory,
  MetisRoleDispatchMetadata,
  MetisRoleOverridePatch,
  MetisRolePermissions,
  MetisRoleRuntimeHints,
  MetisRoleSpec,
  MetisRoleSpecialistTemplate,
  MetisSandboxLevel,
  MetisSessionGrant,
  MetisShellDialect,
  MetisShellSetting,
  MetisUpdateEnvSettingsRequest,
  AgentSkillDialect,
  AgentSkillFrontmatter,
  AgentSkillInvocationPolicy,
  MetisShadowedSkill,
  MetisSkillDeclaredRequirements,
  MetisSkillDetail,
  MetisSkillDiagnostic,
  MetisSkillInlineCommand,
  MetisSkillLlmAuditFinding,
  MetisSkillLlmAuditReport,
  MetisSkillLockEntry,
  MetisSkillResourceFile,
  MetisSkillRiskFinding,
  MetisSkillRiskLevel,
  MetisSkillRiskSeverity,
  MetisSkillScope,
  MetisSkillScriptEntry,
  MetisSkillSecurityAudit,
  MetisSkillSourceType,
  MetisSkillSummary,
  MetisSkillTrustRecord,
  MetisSkillTrustStatus,
  RuntimeLocalSkillCandidate,
  RuntimeSkillAuditRequest,
  RuntimeSkillAuditResponse,
  RuntimeSkillCheckUpdatesRequest,
  RuntimeSkillCheckUpdatesResponse,
  RuntimeSkillDeleteResponse,
  RuntimeSkillDiscoverLocalRequest,
  RuntimeSkillDiscoverLocalResponse,
  RuntimeSkillGetResponse,
  RuntimeSkillInstallApplyRequest,
  RuntimeSkillInstallApplyResponse,
  RuntimeSkillInstallPreviewCandidate,
  RuntimeSkillInstallPreviewRequest,
  RuntimeSkillInstallPreviewResponse,
  RuntimeSkillInstallTrustSelection,
  RuntimeSkillMutateRequest,
  RuntimeSkillMutateResponse,
  RuntimeSkillsListResponse,
  RuntimeSkillUpdateApplyRequest,
  RuntimeSkillUpdateApplyResponse,
  RuntimeSkillUpdateFileDiff,
  RuntimeSkillUpdatePreviewRequest,
  RuntimeSkillUpdatePreviewResponse,
  RuntimeSkillUpdateStatusEntry,
} from "@metis/protocol";
import type {
  HostAuthTerminalResponse,
  HostAuthTerminalSnapshot,
  HostAuthTerminalState,
  HostElicitationFieldSchema,
  HostElicitationFormSchema,
  HostEngineAuthAccount,
  HostEngineAuthMethod,
  HostEngineAuthState,
  HostEngineAuthStatus,
  HostEngineAuthStatusResponse,
  HostEngineAuthenticateResponse,
  HostSessionSubagentSource,
  HostEngineCapabilities,
  HostEngineLogoutResponse,
  HostEngineMcpBudgetState,
  HostEngineMcpDefaultsResponse,
  HostMcpCatalogResponse,
  HostMcpServerSummary,
  HostMcpTransport,
  HostPendingQuestion,
  HostQuotaRefreshRequest,
  HostQuotasResponse,
  HostRuntimeCapabilities,
  HostRuntimeEngineDescriptor,
  HostSessionConfigChoice,
  HostSessionConfigOption,
  HostSessionArtifactReadResponse,
  HostSessionArtifactsResponse,
  HostSessionForkRequest,
  HostSessionForkResponse,
  HostSessionRewindRequest,
  HostSessionRewindResponse,
  HostSessionState,
  HostSessionWorkContextMeta,
  HostWorkContextDeliveryMode,
  MetisCommandCategory,
  MetisElicitationAction,
  MetisNoticeSeverity,
  MetisPlanEntry,
  MetisPlanSnapshot,
  MetisPromptContentPart,
  MetisPromptResourceLink,
  MetisQuestionMode,
  MetisSessionArtifact,
  MetisSessionArtifactContent,
  MetisSessionArtifactKind,
  MetisSessionArtifactSource,
  MetisToolDiffPreview,
  MetisToolKind,
  MetisToolLocation,
  MetisToolViewPayload,
  ProviderQuotaSnapshot,
  QuotaMeter,
  QuotaPool,
  SlashCommandDescriptor,
  SlashCommandExecuteResult,
  SlashCommandListResponse,
  SlashCommandSource,
  WorkExecutionContextKind,
} from "@metis/protocol/runtime";
import type {
  BridgePendingActionDto,
  BridgePendingInteractionDto,
  BridgePendingKind,
  BridgePendingPayloadDto,
  BridgePendingSourceDto,
  CapabilityPackDto,
  CapabilityPackId,
  SidecarAskRequest,
  SidecarAskResponse,
  SidecarCancelRequest,
  SidecarCancelResponse,
  SidecarEventDto,
  SidecarEventsQuery,
  SidecarEventsResponse,
  SidecarMessageDto,
  SidecarPromoteRequest,
  SidecarPromoteResponse,
  SidecarThreadDeleteRequest,
  SidecarThreadDeleteResponse,
  SidecarThreadDetailResponse,
  SidecarThreadDto,
  SidecarThreadQuery,
  SidecarThreadsQuery,
  SidecarThreadsResponse,
  SidecarViewportHintDto,
  WorkAcceptanceCheckDto,
  WorkAcceptanceCheckVerdict,
  WorkActionArtifactInputDto,
  WorkActionRequest,
  WorkActionResponse,
  WorkActionType,
  WorkArtifactCasContentDto,
  WorkArtifactDto,
  WorkArtifactFreshness,
  WorkArtifactId,
  WorkArtifactKind,
  WorkArtifactLayer,
  WorkArtifactReadQuery,
  WorkArtifactReadResponse,
  WorkAskPromoteRequest,
  WorkAskPromoteResponse,
  WorkAskQuoteContextDto,
  WorkAskRequest,
  WorkAskResponse,
  WorkAskStatusQuery,
  WorkAskStatusResponse,
  WorkAttentionLevel,
  WorkAutonomyLevel,
  WorkBridgeClusterDto,
  WorkBridgeFeedItemDto,
  WorkBridgeNodeDto,
  WorkBridgeQuery,
  WorkBridgeResponse,
  WorkBridgeSessionSummaryDto,
  WorkBridgeSubagentSummaryDto,
  WorkBridgeTelemetryDto,
  WorkCadence,
  WorkCardActionId,
  WorkCompiledBootContextDto,
  WorkConcurrencyPoolDto,
  WorkConflictResolution,
  WorkContextPreviewDto,
  WorkCoordinatorQuery,
  WorkCoordinatorRequest,
  WorkCoordinatorResponse,
  WorkCreateRequest,
  WorkCreateResponse,
  WorkDecayingReviewRating,
  WorkDetailResponse,
  WorkDigestQuery,
  WorkDigestResponse,
  WorkDispatchRequest,
  WorkDispatchResponse,
  WorkEdgeDto,
  WorkEdgeKind,
  WorkEdgeMutateRequest,
  WorkEdgeMutateResponse,
  WorkEventDto,
  WorkEventsQuery,
  WorkEventsResponse,
  WorkEvolutionLensStatsDto,
  WorkEvolutionLensView,
  WorkEvolutionProposalDto,
  WorkEvolveRequest,
  WorkEvolveResponse,
  WorkFrictionAckDto,
  WorkFrictionClusterDto,
  WorkFrictionClusterKind,
  WorkGlassBoxCardActionDto,
  WorkGlassBoxCardDto,
  WorkGlassBoxCardKind,
  WorkGraphQuery,
  WorkGraphResponse,
  WorkHeritageBundleDto,
  WorkHeritageItemDto,
  WorkHygieneRequest,
  WorkHygieneResponse,
  WorkId,
  WorkIntakeOutcomeKind,
  WorkItemQuery,
  WorkLearningDecayBucket,
  WorkLearningDeckItemDto,
  WorkLearningLensStatsDto,
  WorkLearningLensTideDto,
  WorkLearningLensView,
  WorkLensKind,
  WorkLensQuery,
  WorkLensResponse,
  WorkLensView,
  WorkLifeCheckInOutcome,
  WorkLifeCheckInRequest,
  WorkLifeCheckInResponse,
  WorkLifeLensStatsDto,
  WorkLifeLensView,
  WorkLifePillarSummaryDto,
  WorkLifeRhythmItemDto,
  WorkListQuery,
  WorkListResponse,
  WorkMemoryHitDto,
  WorkMountDto,
  WorkMountId,
  WorkMountRequest,
  WorkMountResponse,
  WorkPacksMutateRequest,
  WorkPacksResponse,
  WorkParentProgressDto,
  WorkReadyFrontierEntryDto,
  WorkRecallQuery,
  WorkRecallResponse,
  WorkRecordDto,
  WorkReviewBackpressureDto,
  WorkRiskLevel,
  WorkRunDto,
  WorkRunId,
  WorkSessionBindRequest,
  WorkSessionBindResponse,
  WorkStageReadyHintDto,
  WorkStatus,
  WorkStreamEventDto,
  WorkStreamQuery,
  WorkStreamResponse,
  WorkTriageRequest,
  WorkTriageResponse,
  WorkUpdateRequest,
  WorkUpdateResponse,
  WorkWorkspaceDriverKind,
  WorkspaceFileConflictResponse,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResponse,
} from "@metis/protocol/work";
import type {
  WorkArtifactEncoding,
  WorkAutopilotResponse,
  WorkAutopilotStatusDto,
  WorkAutopilotUpdateRequest,
  WorkDecompositionBoundaryReason,
  WorkDecompositionChildProposalDto,
  WorkDecompositionProposalDto,
  WorkDispatchIsolationMode,
  WorkDispatchRoleId,
  WorkEdgeSource,
  WorkExecutionLeaseDto,
  WorkExpectedOutputDto,
  WorkIsolationKind,
  WorkLeaseAccess,
  WorkLeaseId,
  WorkLeaseStatus,
  WorkLiveExecutionDto,
  WorkLiveExecutionState,
  WorkSizingTier,
  WorkStopReason,
  WorkStreamEventKind,
  WorkWorkspaceCapabilitiesDto,
} from "@metis/client-core";
import type {
  ConfigurableProviderInfo,
  CustomProviderInput,
  ExternalEngineInfo,
  ExternalEngineStatus,
  ExternalQuotaMeter,
  ExternalQuotaPool,
  ExternalQuotaSnapshot,
  HostLifecycleState,
  McpServerSummary,
  ModelCatalogEntry,
  RemoteDirectoryListing,
  SaveProviderConfigInput,
  ThemePreference,
} from "./types-models";
import type {
  FormattedSemanticQuestionAnswer,
  MultiQuestionSemanticPayload,
  QuestionAnswerDraft,
  QuestionItemLike,
  SemanticQuestionAnswerKind,
  StructuredSemanticQuestionAnswer,
} from "./ask-question-semantics";
import type {
  AcpElicitationFieldMapping,
  ActiveCompactionState,
  ArchiveSessionResult,
  AssistantBlock as BaseAssistantBlock,
  BranchDriftInfo,
  CompactionRecord,
  CreateWorkspaceWorktreeOptions,
  CreateWorkspaceWorktreeResult,
  DeleteSessionOptions,
  DeleteSessionResult,
  DraftGitConfig,
  ElicitationReplyPayload,
  ForkSessionOptions,
  LastUndoArchive,
  ListWorkspaceWorktreesOptions,
  MessageItem as BaseMessageItem,
  MessageMediaAttachment,
  PendingApproval,
  PendingDeleteSession,
  PendingQuestion,
  QueuedMessageItem,
  RemoveWorkspaceWorktreeOptions,
  RemoveWorktreeResult,
  RewindSessionOptions,
  SendMessageOptions,
  SendMessageResult,
  SessionImageLimits,
  SessionTelemetry,
  ToolCallItem as BaseToolCallItem,
  TurnChangeAnnouncement as BaseTurnChangeAnnouncement,
  WorkItemPreview,
  WorkspaceEntry,
  WorkspaceGitBranchInfo,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "./types-session";
import type {
  ScopedErrorEntry,
  ScopedErrorScope,
} from "./scoped-error-store";
import type {
  DiffFileEntry as BaseDiffFileEntry,
  DirectNodeConfig,
  HostFileListItem,
  HostFileReadData,
  HostFilesListing,
  HubConfigPatch,
  SettingsNamespaceSchema as BaseSettingsNamespaceSchema,
  TerminalTab,
  WorkspaceDiffResult as BaseWorkspaceDiffResult,
  WorkspaceDiffScope,
  WorkspaceFileNode,
  WorkspaceFileReadData,
  WorkspaceFilesSearchResult,
} from "./types-workspace";

export type {
  FastModelConfigDto,
  FastModelConfigResponse,
  FastModelConfigUpdateRequest,
  FastModelEndpointProfile,
  FastModelErrorCode,
  FastModelSlotConfig,
  FastModelSlotKind,
  FastModelSlotStatusDto,
  FastModelTier,
  FastSlotIntent,
  FastSlotsRequest,
  FastSlotsResponse,
  FastSlotsSuggestionDto,
  FastSlotsWorkspaceCandidateDto,
  HostDefaultModelResponse,
  HostDefaultModelSelection,
  HostDefaultModelUpdateRequest,
  MetisBuiltinCapabilityId,
  MetisCapabilityId,
  MetisDelegationInteraction,
  MetisDirenvMode,
  MetisEnvDirenvStatus,
  MetisEnvSettings,
  MetisEnvSettingsResponse,
  MetisEnvShellSource,
  MetisEnvShellStatus,
  MetisGlobalPermissionBaseline,
  MetisOnAskPolicy,
  MetisPermissionEffect,
  MetisPermissionRule,
  MetisPermissionRuleMatch,
  MetisRoleArchetype,
  MetisRoleCostTier,
  MetisRoleDelegation,
  MetisRoleDispatchCategory,
  MetisRoleDispatchMetadata,
  MetisRoleOverridePatch,
  MetisRolePermissions,
  MetisRoleRuntimeHints,
  MetisRoleSpec,
  MetisRoleSpecialistTemplate,
  MetisSandboxLevel,
  MetisSessionGrant,
  MetisShellDialect,
  MetisShellSetting,
  MetisUpdateEnvSettingsRequest,
  AgentSkillDialect,
  AgentSkillFrontmatter,
  AgentSkillInvocationPolicy,
  MetisShadowedSkill,
  MetisSkillDeclaredRequirements,
  MetisSkillDetail,
  MetisSkillDiagnostic,
  MetisSkillInlineCommand,
  MetisSkillLlmAuditFinding,
  MetisSkillLlmAuditReport,
  MetisSkillLockEntry,
  MetisSkillResourceFile,
  MetisSkillRiskFinding,
  MetisSkillRiskLevel,
  MetisSkillRiskSeverity,
  MetisSkillScope,
  MetisSkillScriptEntry,
  MetisSkillSecurityAudit,
  MetisSkillSourceType,
  MetisSkillSummary,
  MetisSkillTrustRecord,
  MetisSkillTrustStatus,
  RuntimeLocalSkillCandidate,
  RuntimeSkillAuditRequest,
  RuntimeSkillAuditResponse,
  RuntimeSkillCheckUpdatesRequest,
  RuntimeSkillCheckUpdatesResponse,
  RuntimeSkillDeleteResponse,
  RuntimeSkillDiscoverLocalRequest,
  RuntimeSkillDiscoverLocalResponse,
  RuntimeSkillGetResponse,
  RuntimeSkillInstallApplyRequest,
  RuntimeSkillInstallApplyResponse,
  RuntimeSkillInstallPreviewCandidate,
  RuntimeSkillInstallPreviewRequest,
  RuntimeSkillInstallPreviewResponse,
  RuntimeSkillInstallTrustSelection,
  RuntimeSkillMutateRequest,
  RuntimeSkillMutateResponse,
  RuntimeSkillsListResponse,
  RuntimeSkillUpdateApplyRequest,
  RuntimeSkillUpdateApplyResponse,
  RuntimeSkillUpdateFileDiff,
  RuntimeSkillUpdatePreviewRequest,
  RuntimeSkillUpdatePreviewResponse,
  RuntimeSkillUpdateStatusEntry,
};

export type {
  HostAuthTerminalResponse,
  HostAuthTerminalSnapshot,
  HostAuthTerminalState,
  HostElicitationFieldSchema,
  HostElicitationFormSchema,
  HostEngineAuthAccount,
  HostEngineAuthMethod,
  HostEngineAuthState,
  HostEngineAuthStatus,
  HostEngineAuthStatusResponse,
  HostEngineAuthenticateResponse,
  HostSessionSubagentSource,
  HostEngineCapabilities,
  HostEngineLogoutResponse,
  HostEngineMcpBudgetState,
  HostEngineMcpDefaultsResponse,
  HostMcpCatalogResponse,
  HostMcpServerSummary,
  HostMcpTransport,
  HostPendingQuestion,
  HostQuotaRefreshRequest,
  HostQuotasResponse,
  HostRuntimeCapabilities,
  HostRuntimeEngineDescriptor,
  HostSessionConfigChoice,
  HostSessionConfigOption,
  HostSessionArtifactReadResponse,
  HostSessionArtifactsResponse,
  HostSessionForkRequest,
  HostSessionForkResponse,
  HostSessionRewindRequest,
  HostSessionRewindResponse,
  HostSessionState,
  HostSessionWorkContextMeta,
  HostWorkContextDeliveryMode,
  MetisCommandCategory,
  MetisElicitationAction,
  MetisNoticeSeverity,
  MetisPlanEntry,
  MetisPlanSnapshot,
  MetisPromptContentPart,
  MetisPromptResourceLink,
  MetisQuestionMode,
  MetisSessionArtifact,
  MetisSessionArtifactContent,
  MetisSessionArtifactKind,
  MetisSessionArtifactSource,
  MetisToolDiffPreview,
  MetisToolKind,
  MetisToolLocation,
  MetisToolViewPayload,
  ProviderQuotaSnapshot,
  QuotaMeter,
  QuotaPool,
  SlashCommandDescriptor,
  SlashCommandExecuteResult,
  SlashCommandListResponse,
  SlashCommandSource,
  WorkExecutionContextKind,
};

export type {
  BridgePendingActionDto,
  BridgePendingInteractionDto,
  BridgePendingKind,
  BridgePendingPayloadDto,
  BridgePendingSourceDto,
  CapabilityPackDto,
  CapabilityPackId,
  SidecarAskRequest,
  SidecarAskResponse,
  SidecarCancelRequest,
  SidecarCancelResponse,
  SidecarEventDto,
  SidecarEventsQuery,
  SidecarEventsResponse,
  SidecarMessageDto,
  SidecarPromoteRequest,
  SidecarPromoteResponse,
  SidecarThreadDeleteRequest,
  SidecarThreadDeleteResponse,
  SidecarThreadDetailResponse,
  SidecarThreadDto,
  SidecarThreadQuery,
  SidecarThreadsQuery,
  SidecarThreadsResponse,
  SidecarViewportHintDto,
  WorkAcceptanceCheckDto,
  WorkAcceptanceCheckVerdict,
  WorkActionArtifactInputDto,
  WorkActionRequest,
  WorkActionResponse,
  WorkActionType,
  WorkArtifactCasContentDto,
  WorkArtifactDto,
  WorkArtifactFreshness,
  WorkArtifactId,
  WorkArtifactKind,
  WorkArtifactLayer,
  WorkArtifactReadQuery,
  WorkArtifactReadResponse,
  WorkAskPromoteRequest,
  WorkAskPromoteResponse,
  WorkAskQuoteContextDto,
  WorkAskRequest,
  WorkAskResponse,
  WorkAskStatusQuery,
  WorkAskStatusResponse,
  WorkAttentionLevel,
  WorkAutonomyLevel,
  WorkBridgeClusterDto,
  WorkBridgeFeedItemDto,
  WorkBridgeNodeDto,
  WorkBridgeQuery,
  WorkBridgeResponse,
  WorkBridgeSessionSummaryDto,
  WorkBridgeSubagentSummaryDto,
  WorkBridgeTelemetryDto,
  WorkCadence,
  WorkCardActionId,
  WorkCompiledBootContextDto,
  WorkConcurrencyPoolDto,
  WorkConflictResolution,
  WorkContextPreviewDto,
  WorkCoordinatorQuery,
  WorkCoordinatorRequest,
  WorkCoordinatorResponse,
  WorkCreateRequest,
  WorkCreateResponse,
  WorkDecayingReviewRating,
  WorkDetailResponse,
  WorkDigestQuery,
  WorkDigestResponse,
  WorkDispatchRequest,
  WorkDispatchResponse,
  WorkEdgeDto,
  WorkEdgeKind,
  WorkEdgeMutateRequest,
  WorkEdgeMutateResponse,
  WorkEventDto,
  WorkEventsQuery,
  WorkEventsResponse,
  WorkEvolutionLensStatsDto,
  WorkEvolutionLensView,
  WorkEvolutionProposalDto,
  WorkEvolveRequest,
  WorkEvolveResponse,
  WorkFrictionAckDto,
  WorkFrictionClusterDto,
  WorkFrictionClusterKind,
  WorkGlassBoxCardActionDto,
  WorkGlassBoxCardDto,
  WorkGlassBoxCardKind,
  WorkGraphQuery,
  WorkGraphResponse,
  WorkHeritageBundleDto,
  WorkHeritageItemDto,
  WorkHygieneRequest,
  WorkHygieneResponse,
  WorkId,
  WorkIntakeOutcomeKind,
  WorkItemQuery,
  WorkLearningDecayBucket,
  WorkLearningDeckItemDto,
  WorkLearningLensStatsDto,
  WorkLearningLensTideDto,
  WorkLearningLensView,
  WorkLensKind,
  WorkLensQuery,
  WorkLensResponse,
  WorkLensView,
  WorkLifeCheckInOutcome,
  WorkLifeCheckInRequest,
  WorkLifeCheckInResponse,
  WorkLifeLensStatsDto,
  WorkLifeLensView,
  WorkLifePillarSummaryDto,
  WorkLifeRhythmItemDto,
  WorkListQuery,
  WorkListResponse,
  WorkMemoryHitDto,
  WorkMountDto,
  WorkMountId,
  WorkMountRequest,
  WorkMountResponse,
  WorkPacksMutateRequest,
  WorkPacksResponse,
  WorkParentProgressDto,
  WorkReadyFrontierEntryDto,
  WorkRecallQuery,
  WorkRecallResponse,
  WorkRecordDto,
  WorkReviewBackpressureDto,
  WorkRiskLevel,
  WorkRunDto,
  WorkRunId,
  WorkSessionBindRequest,
  WorkSessionBindResponse,
  WorkStageReadyHintDto,
  WorkStatus,
  WorkStreamEventDto,
  WorkStreamQuery,
  WorkStreamResponse,
  WorkTriageRequest,
  WorkTriageResponse,
  WorkUpdateRequest,
  WorkUpdateResponse,
  WorkWorkspaceDriverKind,
  WorkspaceFileConflictResponse,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResponse,
};

export type {
  WorkArtifactEncoding,
  WorkAutopilotResponse,
  WorkAutopilotStatusDto,
  WorkAutopilotUpdateRequest,
  WorkDecompositionBoundaryReason,
  WorkDecompositionChildProposalDto,
  WorkDecompositionProposalDto,
  WorkDispatchIsolationMode,
  WorkDispatchRoleId,
  WorkEdgeSource,
  WorkExecutionLeaseDto,
  WorkExpectedOutputDto,
  WorkIsolationKind,
  WorkLeaseAccess,
  WorkLeaseId,
  WorkLeaseStatus,
  WorkLiveExecutionDto,
  WorkLiveExecutionState,
  WorkSizingTier,
  WorkStopReason,
  WorkStreamEventKind,
  WorkWorkspaceCapabilitiesDto,
};

export interface WorkHostSnapshotState {
  readonly status:
    | "idle"
    | "loading"
    | "ready"
    | "unsupported"
    | "offline"
    | "error";
  readonly digest?: WorkDigestResponse;
  readonly works?: readonly WorkRecordDto[];
  readonly cardsByWorkId?: Readonly<Record<string, WorkGlassBoxCardDto>>;
  readonly graph?: WorkGraphResponse;
  readonly bridge?: WorkBridgeResponse | null;
  readonly autopilot?: WorkAutopilotStatusDto | null;
  readonly error?: string | null;
  readonly updatedAtMs?: number;
  readonly streamRevision?: number;
  readonly lastStreamSeq?: number;
  readonly lastTouchedWorkIds?: readonly string[];
  readonly lastStreamResync?: boolean;
}

export type {
  ConfigurableProviderInfo,
  CustomProviderInput,
  CustomProviderWireApi,
  EffortOption,
  ExternalEngineInfo,
  ExternalEngineStatus,
  ExternalQuotaMeter,
  ExternalQuotaPool,
  ExternalQuotaSnapshot,
  HostLifecycleState,
  McpServerSummary,
  ModelCatalogEntry,
  ReasoningCapability,
  RemoteDirectoryListing,
  SaveProviderConfigInput,
  ThemePreference,
} from "./types-models";

export type {
  FormattedSemanticQuestionAnswer,
  MultiQuestionSemanticPayload,
  QuestionAnswerDraft,
  QuestionItemLike,
  SemanticQuestionAnswerKind,
  StructuredSemanticQuestionAnswer,
};

export type {
  AcpElicitationFieldMapping,
  ActiveCompactionState,
  ArchiveSessionResult,
  SystemContextNote,
  AuditReceipt,
  BranchDriftInfo,
  CompactionRecord,
  ComposerAttachment,
  ComposerAttachmentKind,
  CreateWorkspaceWorktreeOptions,
  CreateWorkspaceWorktreeResult,
  DeleteSessionOptions,
  DeleteSessionResult,
  DiffCommentPayload,
  DraftGitConfig,
  ElicitationReplyPayload,
  ForkSessionOptions,
  LastUndoArchive,
  ListWorkspaceWorktreesOptions,
  MessageMediaAttachment,
  MessageReceipt,
  PendingApproval,
  PendingDeleteSession,
  PendingQuestion,
  QueuedMessageItem,
  RemoveWorkspaceWorktreeOptions,
  RemoveWorktreeResult,
  RewindSessionOptions,
  SendMessageOptions,
  SendMessageResult,
  SessionImageLimits,
  SessionTelemetry,
  SubagentProgressSummary,
  SubagentStepPreview,
  TurnDeliverable,
  WorkItemPreview,
  WorkspaceEntry,
  WorkspaceGitBranchInfo,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "./types-session";

export type { ScopedErrorEntry, ScopedErrorScope };

export type {
  DiffHunk,
  DiffLine,
  DirectNodeConfig,
  HostFileListItem,
  HostFileReadData,
  HostFilesListing,
  HubConfigPatch,
  InlineDiffComment,
  SchemaFieldDescriptor,
  SchemaFieldType,
  SchemaSelectOption,
  TerminalTab,
  WorkspaceDiffScope,
  WorkspaceFileNode,
  WorkspaceFileReadData,
  WorkspaceFilesSearchResult,
} from "./types-workspace";

export interface TurnSubagentChangeRef {
  readonly sessionId: string;
  readonly seq: number;
  readonly label?: string;
  readonly cwd?: string;
}

export interface TurnChangeAnnouncement extends BaseTurnChangeAnnouncement {
  subagentTurns?: TurnSubagentChangeRef[];
  revision?: number;
}

export type TurnChangesRef = TurnChangeAnnouncement;

export interface DiffFileEntry extends BaseDiffFileEntry {
  entryKey?: string;
  sourceSessionId?: string;
  sourceLabel?: string;
  sourceCwd?: string;
  sourceTurnSeq?: number;
  sourceFileIndex?: number;
  isolatedCwd?: boolean;
}

export interface WorkspaceDiffResult
  extends Omit<BaseWorkspaceDiffResult, "files"> {
  fingerprint?: string;
  fingerprintOnly?: boolean;
  files: DiffFileEntry[];
}

export interface ToolCallItem extends BaseToolCallItem {
  subagentSessionId?: string;
  originChildSessionId?: string;
  nestedToolCalls?: readonly ToolCallItem[];
}

export type ToolTrace = ToolCallItem;

export type AssistantBlock =
  | Exclude<BaseAssistantBlock, { kind: "tools" }>
  | { kind: "tools"; tools: ToolCallItem[] };

export interface MessageItem
  extends Omit<
    BaseMessageItem,
    "blocks" | "committedBlocks" | "tools" | "toolCalls"
  > {
  blocks?: AssistantBlock[];
  committedBlocks?: AssistantBlock[];
  tools?: ToolTrace[];
  toolCalls?: ToolCallItem[];
}

export interface SettingsNamespaceSchema extends BaseSettingsNamespaceSchema {
  revision?: number;
  writable?: boolean;
  secretStates?: Record<string, boolean>;
}

export type ThemeMode = "light" | "dark";
export type FixtureName =
  | "normal"
  | "empty"
  | "running"
  | "approval"
  | "question"
  | "offline"
  | "hydrating";
export type PrimaryTab = "sessions" | "work";
export type CanvasMode =
  | "session"
  | "work_ledger"
  | "work_item"
  | "archive";
export type SessionGroupBy = "status" | "project";
export type ReadingDensity = "compact" | "standard" | "detailed";
export type PermissionMode = "plan" | "default" | "auto-edit" | "full-access";
export type ReasoningEffort = string;
export type HostStatus =
  | "starting"
  | "connecting"
  | "reconnecting"
  | "online"
  | "degraded"
  | "offline";
export type BootStatus = "booting" | "ready" | "error";
export type HydrationPhase = "idle" | "loading" | "ready" | "error";
export interface HostHydrationState {
  tier1: HydrationPhase;
  tier2: HydrationPhase;
  workspacesLoaded: boolean;
  sessionsLoaded: boolean;
  modelsLoaded: boolean;
}
export type SessionHistoryStatus = "idle" | "loading" | "ready" | "error";
export type SessionStatus =
  "idle" | "running" | "approval" | "question" | "archived";
export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface SshNodeConnectRequest {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly identityFile?: string;
}

export interface HostNode {
  id: string;
  name: string;
  isLocal: boolean;
  status: HostStatus;
  endpoint: string;
  projects: string[];
  readonly workspaceEntries?: readonly WorkspaceEntry[];
  pendingCount: number;
  runningCount: number;
  kind?: "local-private" | "hub" | "direct";
  lifecycle?: HostLifecycleState;
  endpointUrl?: string;
  errorMessage?: string;
}

export type HostInfo = HostNode;

export interface WorkHandoffDispatchOptions {
  readonly roleId?: "orchestrator" | "planner" | "explorer";
  readonly isolation?: "in_place" | "isolated";
  readonly createWorktree?: boolean;
  readonly handoffFromSessionId?: string;
  readonly handoffSummary?: string;
  readonly cwd?: string | null;
  readonly openSessionAfterDispatch?: boolean;
}

export interface SessionItem {
  id: string;
  readonly isDraft?: boolean;
  /** Internal draft flag: true once the user explicitly overrides the role's preset model on this draft. */
  draftModelOverridden?: boolean;
  readonly pendingWorkId?: WorkId;
  readonly workId?: WorkId;
  readonly workContextMeta?: HostSessionWorkContextMeta;
  title: string;
  hostId: string;
  hostName: string;
  isRemote: boolean;
  project: string;
  workspaceId?: string;
  cwd: string;
  branch: string;
  readonly isWorktree?: boolean;
  readonly isManagedWorktree?: boolean;
  readonly repoRoot?: string;
  readonly mainRepoRoot?: string;
  readonly baselineBranch?: string;
  readonly branchDrift?: BranchDriftInfo | null;
  readonly draftGit?: DraftGitConfig;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  draftAdditionalDirectories?: readonly string[];
  status: SessionStatus;
  hostState?: HostSessionState;
  lastTurnError?: string;
  unread: boolean;
  pinned: boolean;
  archived: boolean;
  elapsed?: string;
  diffStat?: string;
  updatedLabel: string;
  readonly updatedAtMs?: number;
  readonly lastSeq?: number;
  readonly asOfSeq?: number;
  readonly archivedAtMs?: number;
  readonly cwdExists?: boolean;
  readonly engineLabel?: string;
  telemetry: SessionTelemetry;
  parentSessionId?: string;
  forkedFromSessionId?: string;
  forkedAtSeq?: number;
  forkedAtCursorId?: string;
  latestCursorId?: string;
  origin?: "subagent" | "sidecar";
  subagentMode?: "one-shot" | "continuable" | "unknown";
  subagentSource?: HostSessionSubagentSource;
  subagentLabel?: string;
  subagentName?: string;
  subagentCanCancel?: boolean;
  subagentTiming?: {
    settledMs: number;
    active?: { since: number; through: number };
    lastTurnCompleted?: boolean;
  };
  subagentChildren?: Array<{
    id: string;
    createdAt?: number;
    mode: "one-shot" | "continuable" | "external" | "unknown";
    label?: string;
    name?: string;
  }>;
  agentPreset?: string;
  agentAvailable?: boolean;
  blank?: boolean;
  draftPrefill?: string;
  provider?: string;
  model?: string;
  permissionPreset?: PermissionMode;
  roleId?: string;
  roleName?: string;
  onAsk?: MetisOnAskPolicy;
  delegationDepth?: number;
  sessionGrants?: readonly MetisSessionGrant[];
  effort?: ReasoningEffort;
  plan?: MetisPlanSnapshot | null;
  activeCompaction?: ActiveCompactionState | null;
  configOptions?: readonly HostSessionConfigOption[];
  capabilities?: HostRuntimeCapabilities;
  queuedCount?: number;
  queuePaused?: boolean;
  queuePausedReason?: "host_restart" | "recovery_failed";
  turnChanges?: TurnChangeAnnouncement[];
  imageLimits?: SessionImageLimits;
  artifacts?: readonly MetisSessionArtifact[];
  artifactCount?: number;
  hasUnreadArtifacts?: boolean;
}

export interface ActiveWorkspaceContext {
  hostId: string;
  project: string;
  cwd: string;
  worktreePath?: string;
}

export interface DesktopSnapshot {
  fixture: FixtureName;
  isLiveMode: boolean;
  bootStatus?: BootStatus;
  hostHydrationByNode?: Record<string, HostHydrationState>;
  historyStatusBySession?: Record<string, SessionHistoryStatus>;
  zoomFactor: number;
  themePreference: ThemePreference;
  defaultDensity: ReadingDensity;
  hiddenHostIds: string[];
  effortByModel: Record<string, string>;
  modelCatalogByNode: Record<string, ModelCatalogEntry[]>;
  defaultModelByNode?: Record<string, HostDefaultModelSelection | null>;
  defaultModelSupportedByNode?: Record<string, boolean>;
  providersByNode: Record<string, ConfigurableProviderInfo[]>;
  mcpServersByNode: Record<string, McpServerSummary[]>;
  mcpCatalogByNode: Record<string, HostMcpCatalogResponse>;
  externalEnginesByNode: Record<string, ExternalEngineInfo[]>;
  quotaByNodeSource: Record<string, ProviderQuotaSnapshot>;
  activeProvider?: string;
  commandsBySessionKey?: Record<string, readonly SlashCommandDescriptor[]>;
  runtimeEnginesByNode?: Record<
    string,
    readonly HostRuntimeEngineDescriptor[]
  >;
  rolesByNode?: Record<string, readonly MetisRoleSpec[]>;
  permissionsBaselineByNode?: Record<string, MetisGlobalPermissionBaseline>;
  envSettingsByNode?: Record<string, MetisEnvSettingsResponse>;
  lastError?: string | null;
  sessionErrorsBySession?: Record<string, string>;
  scopedErrors?: ScopedErrorEntry[];
  hubError?: string | null;
  hosts: HostNode[];
  sessions: SessionItem[];
  draftSession: SessionItem | null;
  activeSessionId: string | null;
  pendingSessionHostId?: string | null;
  activeWorkspace: ActiveWorkspaceContext | null;
  messagesBySession: Record<string, MessageItem[]>;
  pendingApprovalsBySession: Record<string, PendingApproval>;
  pendingQuestionsBySession: Record<string, PendingQuestion>;
  readonly queuedMessagesBySession: Record<
    string,
    readonly QueuedMessageItem[]
  >;
  workItems: WorkItemPreview[];
  workByNode?: Record<string, WorkHostSnapshotState>;
  identityFingerprint: string;
  deviceId?: string;
  deviceLabel?: string;
  publicKeyPem?: string;
  hubUrl: string;
  hubConnected: boolean;
  directNodes: DirectNodeConfig[];
  settingsByNode: Record<string, SettingsNamespaceSchema[]>;
  terminals: TerminalTab[];
  readonly gitStatusByCwd: Record<string, WorkspaceGitStatus>;
  readonly worktreesByRepo: Readonly<
    Record<string, WorkspaceGitWorktreesResult>
  >;
  diffRevisionByCwd?: Record<string, number>;
  lastUndoArchive?: LastUndoArchive | null;
  /** Session IDs currently in the 5-second undoable soft-delete window. */
  pendingDeleteSessionIds?: string[];
  /** Latest undoable delete toast descriptor (5s grace window before backend commit). */
  lastPendingDelete?: PendingDeleteSession | null;
}

export type WorkbenchSnapshot = DesktopSnapshot;

export interface CreateWorkspaceResult {
  readonly ok: boolean;
  readonly project?: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly created?: boolean;
}

export interface CreateSessionOptions {
  readonly pendingWorkId?: WorkId;
  readonly roleId?: string;
  readonly onAsk?: MetisOnAskPolicy;
}

export interface MaterializedSessionModelSelection {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly roleId?: string;
  readonly onAsk?: MetisOnAskPolicy;
}

export interface PendingInteractionTarget {
  readonly sessionId?: string;
  readonly nodeId?: string;
  /** Optional structured 3-state AskUser answers (used for ACP schema round-trip & structured receipts). */
  readonly answers?: readonly FormattedSemanticQuestionAnswer[];
}

export interface SelectSessionOptions {
  readonly hostId?: string;
}

export interface RendererBridge {
  getSnapshot(): Promise<DesktopSnapshot>;
  refreshLiveState(): Promise<void>;
  selectSession(sessionId: string, opts?: SelectSessionOptions): Promise<void>;
  /**
   * Hydrate messages for a non-active session (e.g. an expanded child subagent) in the
   * background without changing `activeSessionId` or switching the user's current view.
   */
  ensureSessionMessagesLoaded?(sessionId: string): Promise<void>;
  selectWorkspace(
    ctx: ActiveWorkspaceContext,
    opts?: { selectRecentSession?: boolean },
  ): Promise<void>;
  createSession(
    nodeId: string,
    workspaceId?: string,
    initialDraftGit?: DraftGitConfig,
    opts?: CreateSessionOptions,
  ): Promise<SessionItem | null>;
  createMaterializedSession?(
    nodeId: string,
    workspaceId?: string,
    modelSelection?: MaterializedSessionModelSelection,
  ): Promise<string | null>;
  createWorkspace(
    hostId: string,
    dirPath?: string,
  ): Promise<CreateWorkspaceResult>;
  deleteWorkspace(
    hostId: string,
    workspaceId: string,
    opts?: { archiveActiveSessions?: boolean },
  ): Promise<{
    ok: boolean;
    error?: string;
    archivedSessionIds?: readonly string[];
  }>;
  checkWorkspacePaths(hostId: string): Promise<void>;
  refreshWorkspaceGit(
    hostId: string,
    cwd: string,
    opts?: {
      mode?: "head" | "full";
      includeBranches?: boolean;
      sessionId?: string;
    },
  ): Promise<WorkspaceGitStatus | null>;
  checkoutWorkspaceBranch(
    hostId: string,
    cwd: string,
    req: {
      branch: string;
      create?: boolean;
      baseRef?: string;
      sessionId?: string;
    },
  ): Promise<{ ok: boolean; error?: string; code?: string }>;
  listWorkspaceWorktrees(
    hostId: string,
    cwd: string,
    opts?: ListWorkspaceWorktreesOptions,
  ): Promise<WorkspaceGitWorktreesResult | null>;
  createWorkspaceWorktree?(
    hostId: string,
    repoCwd: string,
    opts?: CreateWorkspaceWorktreeOptions,
  ): Promise<CreateWorkspaceWorktreeResult>;
  removeWorkspaceWorktree(
    hostId: string,
    worktreePath: string,
    opts?: RemoveWorkspaceWorktreeOptions,
  ): Promise<RemoveWorktreeResult>;
  discoverHostWorktrees?(hostIds?: readonly string[]): Promise<void>;
  setDraftGitConfig(config: DraftGitConfig): void;
  setDraftAdditionalDirectories?(sessionId: string, dirs: readonly string[]): void;
  setDraftRole?(sessionId: string, roleId: string): void;
  setDraftPendingWorkId?(sessionId: string, workId: WorkId | null): void;
  acknowledgeBranchDrift(sessionId: string): void;
  renameSession(sessionId: string, title: string): Promise<void>;
  toggleArchiveSession(sessionId: string): Promise<void>;
  archiveSession(
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<ArchiveSessionResult>;
  restoreSession(
    sessionId: string,
  ): Promise<{ ok: boolean; code?: string; error?: string } | void>;
  deleteSession?(
    sessionId: string,
    opts?: DeleteSessionOptions,
  ): Promise<DeleteSessionResult>;
  undoDeleteSession?(undoId?: string): Promise<boolean>;
  flushPendingDeletes?(): Promise<void>;
  undoArchiveSession?(): Promise<void>;
  togglePinSession(sessionId: string): Promise<void>;
  reorderSessionInWorkspace(
    workspaceId: string,
    fromSessionId: string,
    toSessionId: string,
  ): Promise<void>;
  forkSession(
    sessionId: string,
    opts?: ForkSessionOptions,
  ): Promise<SessionItem | null>;
  rewindSession(
    sessionId: string,
    opts?: RewindSessionOptions,
  ): Promise<HostSessionRewindResponse>;
  stopRun(sessionId: string): Promise<void>;
  stopSession(sessionId: string): Promise<void>;
  removeQueuedMessage(sessionId: string, itemId: string): Promise<void>;
  resumeQueuedMessages?(sessionId: string): Promise<void>;
  sendPrompt(
    sessionId: string,
    text: string,
    mode: "send" | "queue" | "steer",
  ): Promise<void>;
  sendMessage(
    sessionId: string,
    content: string,
    opts?: SendMessageOptions,
  ): Promise<SendMessageResult | void>;
  getSessionAttachment?(
    hostId: string,
    sessionId: string,
    attachment: {
      attachmentId: string;
      mediaType: string;
      bytes?: number;
      width?: number;
      height?: number;
      name?: string;
      originalDimensions?: { width: number; height: number };
    },
  ): Promise<{ dataUrl: string } | null>;
  setPermissionMode(
    sessionId: string,
    mode: PermissionMode,
  ): Promise<{ ok: boolean; error?: string } | void>;
  listRoles?(
    nodeId: string,
  ): Promise<{
    ok: boolean;
    roles: readonly MetisRoleSpec[];
    supported?: boolean;
    error?: string;
  }>;
  saveRole?(
    nodeId: string,
    input: {
      readonly spec?: MetisRoleSpec;
      readonly patch?: MetisRoleOverridePatch;
      readonly markdown?: string;
    },
  ): Promise<{
    ok: boolean;
    role?: MetisRoleSpec;
    markdown?: string;
    error?: string;
  }>;
  deleteRole?(
    nodeId: string,
    roleId: string,
  ): Promise<{
    ok: boolean;
    id?: string;
    revertedToBuiltin?: boolean;
    error?: string;
  }>;
  listSkills?(
    nodeId: string,
    query?: {
      readonly cwd?: string;
      readonly roleId?: string;
      readonly includeDisabled?: boolean;
    },
  ): Promise<{
    ok: boolean;
    skills: readonly MetisSkillSummary[];
    shadowed?: readonly MetisShadowedSkill[];
    diagnostics?: readonly MetisSkillDiagnostic[];
    catalogDigest?: string;
    supported?: boolean;
    error?: string;
  }>;
  getSkill?(
    nodeId: string,
    query: { readonly name: string; readonly cwd?: string },
  ): Promise<{
    ok: boolean;
    skill?: MetisSkillDetail;
    error?: string;
  }>;
  mutateSkill?(
    nodeId: string,
    req: RuntimeSkillMutateRequest,
  ): Promise<{
    ok: boolean;
    skill?: MetisSkillDetail;
    error?: string;
  }>;
  deleteSkill?(
    nodeId: string,
    query: { readonly name: string; readonly cwd?: string },
  ): Promise<{
    ok: boolean;
    name?: string;
    deleted?: boolean;
    error?: string;
  }>;
  previewInstallSkill?(
    nodeId: string,
    req: RuntimeSkillInstallPreviewRequest,
  ): Promise<{
    ok: boolean;
    data?: RuntimeSkillInstallPreviewResponse;
    error?: string;
  }>;
  applyInstallSkill?(
    nodeId: string,
    req: RuntimeSkillInstallApplyRequest,
  ): Promise<{
    ok: boolean;
    installed?: readonly MetisSkillDetail[];
    error?: string;
  }>;
  checkSkillUpdates?(
    nodeId: string,
    req?: RuntimeSkillCheckUpdatesRequest,
  ): Promise<{
    ok: boolean;
    checkedAt?: string;
    entries: readonly RuntimeSkillUpdateStatusEntry[];
    supported?: boolean;
    error?: string;
  }>;
  previewSkillUpdate?(
    nodeId: string,
    req: RuntimeSkillUpdatePreviewRequest,
  ): Promise<{
    ok: boolean;
    data?: RuntimeSkillUpdatePreviewResponse;
    error?: string;
  }>;
  applySkillUpdate?(
    nodeId: string,
    req: RuntimeSkillUpdateApplyRequest,
  ): Promise<{
    ok: boolean;
    skill?: MetisSkillDetail;
    error?: string;
  }>;
  discoverLocalSkills?(
    nodeId: string,
    req?: RuntimeSkillDiscoverLocalRequest,
  ): Promise<{
    ok: boolean;
    candidates: readonly RuntimeLocalSkillCandidate[];
    scannedRoots: readonly string[];
    supported?: boolean;
    error?: string;
  }>;
  auditSkill?(
    nodeId: string,
    req: RuntimeSkillAuditRequest,
  ): Promise<{
    ok: boolean;
    audit?: MetisSkillSecurityAudit;
    error?: string;
  }>;
  getPermissionsBaseline?(
    nodeId: string,
  ): Promise<{
    ok: boolean;
    baseline?: MetisGlobalPermissionBaseline;
    supported?: boolean;
    error?: string;
  }>;
  savePermissionsBaseline?(
    nodeId: string,
    baseline: MetisGlobalPermissionBaseline,
  ): Promise<{
    ok: boolean;
    baseline?: MetisGlobalPermissionBaseline;
    error?: string;
  }>;
  getEnvSettings?(
    nodeId: string,
    cwd?: string,
  ): Promise<{
    ok: boolean;
    data?: MetisEnvSettingsResponse;
    supported?: boolean;
    error?: string;
  }>;
  saveEnvSettings?(
    nodeId: string,
    patch: MetisUpdateEnvSettingsRequest,
    cwd?: string,
  ): Promise<{
    ok: boolean;
    data?: MetisEnvSettingsResponse;
    error?: string;
  }>;
  getFastModelConfig?(nodeId: string): Promise<{
    ok: boolean;
    config?: FastModelConfigDto;
    status?: FastModelConfigResponse["status"];
    availableCredentialRefs?: readonly string[];
    supported?: boolean;
    error?: string;
    code?: string;
  }>;
  saveFastModelConfig?(
    nodeId: string,
    patch: FastModelConfigUpdateRequest,
  ): Promise<{
    ok: boolean;
    config?: FastModelConfigDto;
    status?: FastModelConfigResponse["status"];
    availableCredentialRefs?: readonly string[];
    supported?: boolean;
    error?: string;
    code?: string;
  }>;
  suggestFastSlots?(
    nodeId: string,
    req: FastSlotsRequest,
  ): Promise<{
    ok: boolean;
    data?: FastSlotsResponse;
    supported?: boolean;
    error?: string;
    code?: string;
  }>;
  listSessionGrants?(
    sessionId: string,
  ): Promise<{
    ok: boolean;
    grants: readonly MetisSessionGrant[];
    supported?: boolean;
    error?: string;
  }>;
  revokeSessionGrant?(
    sessionId: string,
    grantId?: string,
  ): Promise<{
    ok: boolean;
    revoked?: boolean;
    grants: readonly MetisSessionGrant[];
    error?: string;
  }>;
  resolveApproval(
    approvalId: string,
    decision: "allow" | "deny",
    redirectNote?: string,
  ): Promise<boolean>;
  respondApproval(
    itemId: string,
    decision: ApprovalDecision,
    redirectNote?: string,
    target?: PendingInteractionTarget,
  ): Promise<boolean>;
  answerQuestion(questionId: string, answer: string): Promise<boolean>;
  respondQuestion(
    itemId: string,
    answer: string,
    target?: PendingInteractionTarget,
  ): Promise<boolean>;
  respondElicitation?(
    itemId: string,
    reply: ElicitationReplyPayload,
    target?: PendingInteractionTarget,
  ): Promise<boolean>;
  setSessionConfigOption?(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<{ ok: boolean; error?: string }>;
  listSessionArtifacts(
    sessionId: string,
  ): Promise<readonly MetisSessionArtifact[]>;
  readSessionArtifact(
    sessionId: string,
    query: { readonly artifactId?: string; readonly relativePath?: string },
  ): Promise<MetisSessionArtifactContent | null>;
  markArtifactsRead(sessionId: string): void;
  openExternalUrl?(url: string): Promise<{ ok: boolean; error?: string }>;
  exportMarkdown(sessionId: string): string;
  selectModel(
    nodeId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
    sessionId?: string,
  ): Promise<boolean>;
  setDefaultModel?(
    nodeId: string,
    selection: HostDefaultModelSelection | null,
  ): Promise<boolean>;
  saveProviderConfig(
    nodeId: string,
    input: SaveProviderConfigInput,
  ): Promise<{ ok: boolean; error?: string }>;
  saveCustomProvider?(
    nodeId: string,
    input: CustomProviderInput,
  ): Promise<{ ok: boolean; error?: string }>;
  deleteCustomProvider?(
    nodeId: string,
    routeId: string,
    apiKeyRef?: string,
  ): Promise<{ ok: boolean; error?: string }>;
  discoverProviderModels?(
    nodeId: string,
    input: {
      settingsNs?: string;
      provider?: string;
      baseURL?: string;
      api?: string;
      apiKey?: string;
    },
  ): Promise<{
    ok: boolean;
    models: readonly { id: string; name?: string }[];
    error?: string;
  }>;
  browseRemoteDirectory?(
    nodeId: string,
    path?: string,
  ): Promise<{ ok: boolean; listing?: RemoteDirectoryListing; error?: string }>;
  pickDirectory?(
    nodeId: string,
    opts?: { defaultPath?: string; title?: string },
  ): Promise<{
    ok: boolean;
    path?: string | null;
    code?: string;
    error?: string;
  }>;
  pickFile?(
    nodeId: string,
    opts?: { defaultPath?: string; title?: string },
  ): Promise<{
    ok: boolean;
    path?: string | null;
    code?: string;
    error?: string;
  }>;
  getMcpCatalog?(nodeId: string): Promise<{
    ok: boolean;
    catalog?: HostMcpCatalogResponse;
    error?: string;
  }>;
  setEngineMcpDefaults?(
    nodeId: string,
    engineId: string,
    serverNames: readonly string[],
  ): Promise<{
    ok: boolean;
    response?: HostEngineMcpDefaultsResponse;
    error?: string;
  }>;
  listExternalEngines?(
    nodeId: string,
    opts?: { probe?: boolean },
  ): Promise<{
    ok: boolean;
    engines: readonly ExternalEngineInfo[];
    hasEnabled: boolean;
    error?: string;
  }>;
  connectExternalEngine?(
    nodeId: string,
    driverId: string,
    commandOverride?: string,
  ): Promise<{ ok: boolean; engine?: ExternalEngineInfo; error?: string }>;
  disconnectExternalEngine?(
    nodeId: string,
    driverId: string,
  ): Promise<{ ok: boolean; error?: string }>;
  saveCustomExternalEngine?(
    nodeId: string,
    input: {
      id: string;
      displayName: string;
      command: string;
      args: readonly string[];
    },
  ): Promise<{ ok: boolean; engine?: ExternalEngineInfo; error?: string }>;
  deleteCustomExternalEngine?(
    nodeId: string,
    driverId: string,
  ): Promise<{ ok: boolean; error?: string }>;
  getEngineAuthStatus?(
    nodeId: string,
    engineId: string,
    refresh?: boolean,
  ): Promise<{
    ok: boolean;
    status?: HostEngineAuthStatus;
    supported?: boolean;
    error?: string;
    code?: string;
  }>;
  authenticateEngine?(
    nodeId: string,
    engineId: string,
    methodId: string,
  ): Promise<{
    ok: boolean;
    response?: HostEngineAuthenticateResponse;
    error?: string;
    code?: string;
  }>;
  logoutEngine?(
    nodeId: string,
    engineId: string,
  ): Promise<{
    ok: boolean;
    response?: HostEngineLogoutResponse;
    error?: string;
    code?: string;
  }>;
  pollAuthTerminal?(
    nodeId: string,
    loginSessionId: string,
    afterSeq?: number,
  ): Promise<{
    ok: boolean;
    response?: HostAuthTerminalResponse;
    supported?: boolean;
    error?: string;
    code?: string;
  }>;
  writeAuthTerminal?(
    nodeId: string,
    loginSessionId: string,
    input: string,
  ): Promise<{
    ok: boolean;
    response?: HostAuthTerminalResponse;
    error?: string;
    code?: string;
  }>;
  cancelAuthTerminal?(
    nodeId: string,
    loginSessionId: string,
  ): Promise<{
    ok: boolean;
    response?: HostAuthTerminalResponse;
    error?: string;
    code?: string;
  }>;
  refreshExternalQuota?(
    nodeId: string,
    driverId?: string,
  ): Promise<{
    ok: boolean;
    quotas: Readonly<Record<string, ExternalQuotaSnapshot | null>>;
    error?: string;
  }>;
  refreshQuota(
    nodeId: string,
    sourceKey?: string,
    mode?: "manual" | "auto",
  ): Promise<void>;
  updateSettingsNamespace(
    nodeId: string,
    namespace: string,
    values: Record<string, unknown>,
    expectedRevision?: number,
  ): Promise<void>;
  updateHubConfig(patch: HubConfigPatch): Promise<void>;
  connectSshNode(
    request: SshNodeConnectRequest,
  ): Promise<{ readonly ok: boolean; readonly error?: string }>;
  setZoomFactor(zoom: number): Promise<void>;
  setThemePreference(theme: ThemePreference): Promise<void>;
  setDefaultDensity(density: ReadingDensity): Promise<void>;
  hideHost(hostId: string): Promise<void>;
  unhideHost(hostId: string): Promise<void>;
  removeHost(hostId: string): Promise<void>;
  dismissError(): void;
  dismissSessionError(sessionId: string): void;
  getWorkspaceDiff(
    nodeId: string,
    workspaceId?: string,
    opts?: {
      hostId?: string;
      sessionId?: string;
      cwd?: string;
      seq?: number;
      mode?: WorkspaceDiffScope;
      path?: string;
      oldPath?: string;
      summaryOnly?: boolean;
      fingerprintOnly?: boolean;
      fileIndex?: number;
      subagentTurns?: readonly TurnSubagentChangeRef[];
      sourceSessionId?: string;
      sourceTurnSeq?: number;
      sourceFileIndex?: number;
    },
  ): Promise<WorkspaceDiffResult>;
  getWorkspaceFiles(
    nodeId: string,
    dir?: string,
    sessionId?: string,
    opts?: {
      hostId?: string;
      cwd?: string;
      includeExternalSymlinks?: boolean;
      recursive?: boolean;
      query?: string;
      limit?: number;
      filesOnly?: boolean;
    },
  ): Promise<WorkspaceFileNode[]>;
  searchWorkspaceFiles?(
    nodeId: string,
    sessionId?: string,
    opts?: {
      hostId?: string;
      cwd?: string;
      dir?: string;
      query?: string;
      limit?: number;
      filesOnly?: boolean;
    },
  ): Promise<WorkspaceFilesSearchResult>;
  readWorkspaceFile(
    nodeId: string,
    path: string,
    sessionId?: string,
    opts?: {
      hostId?: string;
      cwd?: string;
      offset?: number;
      limit?: number;
      startLine?: number;
      endLine?: number;
    },
  ): Promise<string | null>;
  readWorkspaceFileDetail?(
    nodeId: string,
    path: string,
    sessionId?: string,
    opts?: {
      hostId?: string;
      cwd?: string;
      offset?: number;
      limit?: number;
      startLine?: number;
      endLine?: number;
      includeMedia?: boolean;
    },
  ): Promise<WorkspaceFileReadData | null>;
  writeWorkspaceFile?(
    nodeId: string,
    req: WorkspaceFileWriteRequest,
    opts?: {
      hostId?: string;
      sessionId?: string;
    },
  ): Promise<{
    ok: boolean;
    result?: WorkspaceFileWriteResponse;
    code?: string;
    error?: string;
    currentMtimeMs?: number;
    currentSha256?: string;
  }>;
  readHostFile?(
    nodeId: string,
    path: string,
    opts?: {
      cwd?: string;
      startLine?: number;
      endLine?: number;
      includeMedia?: boolean;
    },
  ): Promise<{
    ok: boolean;
    file?: HostFileReadData;
    code?: string;
    error?: string;
  }>;
  listHostFiles?(
    nodeId: string,
    dir?: string,
  ): Promise<{
    ok: boolean;
    listing?: HostFilesListing;
    code?: string;
    error?: string;
  }>;
  loadWorkDigest?(
    nodeId: string,
    opts?: WorkDigestQuery,
  ): Promise<WorkHostSnapshotState>;
  listWorks?(
    nodeId: string,
    filter?: WorkListQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    works?: readonly WorkRecordDto[];
    cardsByWorkId?: Readonly<Record<string, WorkGlassBoxCardDto>>;
    total?: number;
    error?: string;
    code?: string;
  }>;
  getWorkDetail?(
    nodeId: string,
    workId: WorkId,
    opts?: {
      readonly includeContextPreview?: boolean;
      readonly previewRoleId?: string;
    },
  ): Promise<{
    ok: boolean;
    detail?: WorkDetailResponse;
    error?: string;
    code?: string;
  }>;
  createWork?(
    nodeId: string,
    req: WorkCreateRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkCreateResponse;
    error?: string;
    code?: string;
  }>;
  updateWork?(
    nodeId: string,
    req: WorkUpdateRequest,
  ): Promise<{
    ok: boolean;
    work?: WorkRecordDto;
    card?: WorkGlassBoxCardDto;
    error?: string;
    code?: string;
  }>;
  performWorkAction?(
    nodeId: string,
    req: WorkActionRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkActionResponse;
    error?: string;
    code?: string;
    requiredChecklist?: readonly string[];
    missingChecklistItems?: readonly string[];
    requiresConfirmation?: boolean;
  }>;
  getWorkGraph?(
    nodeId: string,
    opts?: WorkGraphQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    graph?: WorkGraphResponse;
    error?: string;
    code?: string;
  }>;
  mutateWorkEdge?(
    nodeId: string,
    req: WorkEdgeMutateRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkEdgeMutateResponse;
    error?: string;
    code?: string;
  }>;
  readWorkArtifact?(
    nodeId: string,
    query: WorkArtifactReadQuery,
  ): Promise<{
    ok: boolean;
    data?: WorkArtifactReadResponse;
    error?: string;
    code?: string;
  }>;
  listWorkEvents?(
    nodeId: string,
    query?: WorkEventsQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    events?: readonly WorkEventDto[];
    error?: string;
    code?: string;
  }>;
  askWork?(
    nodeId: string,
    req: WorkAskRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkAskResponse;
    error?: string;
    code?: string;
    recallHits?: readonly WorkMemoryHitDto[];
    bootContext?: WorkCompiledBootContextDto;
  }>;
  pollWorkAsk?(
    nodeId: string,
    runId: WorkRunId,
  ): Promise<{
    ok: boolean;
    data?: WorkAskStatusResponse;
    error?: string;
    code?: string;
  }>;
  promoteWorkAsk?(
    nodeId: string,
    req: WorkAskPromoteRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkAskPromoteResponse;
    error?: string;
    code?: string;
  }>;
  runWorkHygiene?(
    nodeId: string,
    req?: WorkHygieneRequest,
  ): Promise<{
    ok: boolean;
    report?: WorkHygieneResponse;
    error?: string;
    code?: string;
  }>;
  mountWorkWorkspace?(
    nodeId: string,
    req: WorkMountRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkMountResponse;
    error?: string;
    code?: string;
  }>;
  recallWorks?(
    nodeId: string,
    query: WorkRecallQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: WorkRecallResponse;
    error?: string;
    code?: string;
  }>;
  getWorkLens?(
    nodeId: string,
    query: WorkLensQuery | WorkLensKind,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: WorkLensResponse;
    error?: string;
    code?: string;
  }>;
  recordWorkLifeCheckIn?(
    nodeId: string,
    req: WorkLifeCheckInRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkLifeCheckInResponse;
    error?: string;
    code?: string;
  }>;
  evolveWork?(
    nodeId: string,
    req?: WorkEvolveRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkEvolveResponse;
    error?: string;
    code?: string;
  }>;
  loadWorkBridge?(
    nodeId: string,
    opts?: WorkBridgeQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    bridge?: WorkBridgeResponse;
    error?: string;
    code?: string;
  }>;
  bindSessionToWork?(
    nodeId: string,
    req: WorkSessionBindRequest,
  ): Promise<{
    ok: boolean;
    result?: WorkSessionBindResponse;
    error?: string;
    code?: string;
  }>;
  getWorkCoordinator?(
    nodeId: string,
    query?: WorkCoordinatorQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: WorkCoordinatorResponse;
    error?: string;
    code?: string;
  }>;
  setWorkCoordinator?(
    nodeId: string,
    req: WorkCoordinatorRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkCoordinatorResponse;
    error?: string;
    code?: string;
  }>;
  listWorkPacks?(
    nodeId: string,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: WorkPacksResponse;
    error?: string;
    code?: string;
  }>;
  mutateWorkPack?(
    nodeId: string,
    req: WorkPacksMutateRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkPacksResponse;
    error?: string;
    code?: string;
  }>;
  getWorkStream?(
    nodeId: string,
    query?: WorkStreamQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: WorkStreamResponse;
    error?: string;
    code?: string;
  }>;
  dispatchWork?(
    nodeId: string,
    req: WorkDispatchRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkDispatchResponse;
    error?: string;
    code?: string;
  }>;
  getWorkAutopilot?(
    nodeId: string,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: WorkAutopilotResponse;
    error?: string;
    code?: string;
  }>;
  updateWorkAutopilot?(
    nodeId: string,
    req: WorkAutopilotUpdateRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkAutopilotResponse;
    error?: string;
    code?: string;
  }>;
  triageWork?(
    nodeId: string,
    req: WorkTriageRequest,
  ): Promise<{
    ok: boolean;
    data?: WorkTriageResponse;
    error?: string;
    code?: string;
  }>;
  listSidecarThreads?(
    nodeId: string,
    query?: SidecarThreadsQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: SidecarThreadsResponse;
    error?: string;
    code?: string;
  }>;
  getSidecarThread?(
    nodeId: string,
    query: SidecarThreadQuery | string,
  ): Promise<{
    ok: boolean;
    data?: SidecarThreadDetailResponse;
    error?: string;
    code?: string;
  }>;
  deleteSidecarThread?(
    nodeId: string,
    query: SidecarThreadDeleteRequest | string,
  ): Promise<{
    ok: boolean;
    data?: SidecarThreadDeleteResponse;
    error?: string;
    code?: string;
  }>;
  askSidecar?(
    nodeId: string,
    req: SidecarAskRequest,
  ): Promise<{
    ok: boolean;
    data?: SidecarAskResponse;
    error?: string;
    code?: string;
  }>;
  cancelSidecar?(
    nodeId: string,
    req: SidecarCancelRequest,
  ): Promise<{
    ok: boolean;
    data?: SidecarCancelResponse;
    error?: string;
    code?: string;
  }>;
  getSidecarEvents?(
    nodeId: string,
    query?: SidecarEventsQuery,
  ): Promise<{
    ok: boolean;
    supported?: boolean;
    data?: SidecarEventsResponse;
    error?: string;
    code?: string;
  }>;
  promoteSidecar?(
    nodeId: string,
    req: SidecarPromoteRequest,
  ): Promise<{
    ok: boolean;
    data?: SidecarPromoteResponse;
    error?: string;
    code?: string;
  }>;
  reconnectHost(hostId: string): Promise<void>;
  resyncHost(hostId: string): Promise<void>;
  refreshWorkbench(): Promise<void>;
  copyPublicKey(): Promise<boolean>;
  subscribe(listener: (snapshot: DesktopSnapshot) => void): () => void;
  /**
   * Returns true when the Bridge-level HostSubscriptionSupervisor owns `/work/stream`
   * for `nodeId` so view components do not launch a competing local `useWorkStream`
   * poller before the first Work snapshot write.
   */
  isWorkStreamSupervised?(nodeId: string): boolean;
  /** Clean up background keepalive timers, listeners, and flush pending deletes. */
  dispose?(): void;
}

export type MetisBridge = RendererBridge;
export type DesktopBridge = RendererBridge;
