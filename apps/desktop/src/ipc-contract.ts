import type {
  BridgePendingInteractionDto,
  CapabilityPackDto,
  FastModelConfigResponse,
  FastModelConfigUpdateRequest,
  FastSlotsRequest,
  FastSlotsResponse,
  HostAuthTerminalResponse,
  HostCreateSessionResponse,
  HostDefaultModelResponse,
  HostDefaultModelSelection,
  HostDefaultModelUpdateRequest,
  HostEngineAuthStatusResponse,
  HostEngineAuthenticateResponse,
  HostEngineLogoutResponse,
  HostEngineMcpDefaultsResponse,
  HostEnginesListResponse,
  HostMcpCatalogResponse,
  HostPromptDeliveryMode,
  HostQuotasResponse,
  HostSessionArtifactReadResponse,
  HostSessionArtifactsResponse,
  HostSessionConfigResponse,
  HostSessionEventsResponse,
  HostSessionForkResponse,
  HostSessionQuestionReplyResponse,
  HostSessionRewindResponse,
  HostSessionsListResponse,
  MetisDirenvMode,
  MetisElicitationAction,
  MetisEnvSettingsResponse,
  MetisGlobalPermissionBaseline,
  MetisOnAskPolicy,
  MetisPromptContentPart,
  MetisPromptResourceLink,
  MetisRoleOverridePatch,
  MetisRoleSpec,
  MetisSessionGrant,
  MetisShellSetting,
  MetisUpdateEnvSettingsRequest,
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
  RuntimeSkillInstallPreviewRequest,
  RuntimeSkillInstallPreviewResponse,
  RuntimeSkillMutateRequest,
  RuntimeSkillMutateResponse,
  RuntimeSkillsListResponse,
  RuntimeSkillUpdateApplyRequest,
  RuntimeSkillUpdateApplyResponse,
  RuntimeSkillUpdatePreviewRequest,
  RuntimeSkillUpdatePreviewResponse,
  SidecarAskRequest,
  SidecarAskResponse,
  SidecarCancelRequest,
  SidecarCancelResponse,
  SidecarEventDto,
  SidecarEventsQuery,
  SidecarEventsResponse,
  SidecarPromoteRequest,
  SidecarPromoteResponse,
  SidecarThreadDeleteRequest,
  SidecarThreadDeleteResponse,
  SidecarThreadDetailResponse,
  SidecarThreadDto,
  SidecarThreadQuery,
  SidecarThreadsQuery,
  SidecarThreadsResponse,
  SlashCommandExecuteResult,
  SlashCommandListResponse,
  WorkActionRequest,
  WorkActionResponse,
  WorkArtifactReadQuery,
  WorkArtifactReadResponse,
  WorkAskPromoteRequest,
  WorkAskPromoteResponse,
  WorkAskRequest,
  WorkAskResponse,
  WorkAskStatusQuery,
  WorkAskStatusResponse,
  WorkAutopilotResponse,
  WorkAutopilotStatusDto,
  WorkAutopilotUpdateRequest,
  WorkBridgeClusterDto,
  WorkBridgeFeedItemDto,
  WorkBridgeNodeDto,
  WorkBridgeQuery,
  WorkBridgeResponse,
  WorkBridgeTelemetryDto,
  WorkConcurrencyPoolDto,
  WorkCoordinatorQuery,
  WorkCoordinatorRequest,
  WorkCoordinatorResponse,
  WorkCreateRequest,
  WorkCreateResponse,
  WorkDetailResponse,
  WorkDigestQuery,
  WorkDigestResponse,
  WorkDispatchRequest,
  WorkDispatchResponse,
  WorkEdgeDto,
  WorkEdgeMutateRequest,
  WorkEdgeMutateResponse,
  WorkEventDto,
  WorkEventsQuery,
  WorkEventsResponse,
  WorkEvolutionLensView,
  WorkEvolveRequest,
  WorkEvolveResponse,
  WorkGlassBoxCardDto,
  WorkGraphQuery,
  WorkGraphResponse,
  WorkHygieneRequest,
  WorkHygieneResponse,
  WorkId,
  WorkItemQuery,
  WorkLearningLensView,
  WorkLensQuery,
  WorkLensResponse,
  WorkLifeCheckInRequest,
  WorkLifeCheckInResponse,
  WorkLifeLensView,
  WorkListQuery,
  WorkListResponse,
  WorkMemoryHitDto,
  WorkMountRequest,
  WorkMountResponse,
  WorkPacksMutateRequest,
  WorkPacksResponse,
  WorkReadyFrontierEntryDto,
  WorkRecallQuery,
  WorkRecallResponse,
  WorkRecordDto,
  WorkReviewBackpressureDto,
  WorkRunDto,
  WorkSessionBindRequest,
  WorkSessionBindResponse,
  WorkStatus,
  WorkStreamEventDto,
  WorkStreamQuery,
  WorkStreamResponse,
  WorkTriageRequest,
  WorkTriageResponse,
  WorkUpdateRequest,
  WorkUpdateResponse,
  WorkspaceFileWriteResponse,
} from "@metis/protocol";
import type {
  DesktopAtmosphere,
  DesktopDensity,
  DesktopDirectNodeConfig,
  DesktopFontPreset,
  DesktopTheme,
} from "./config-store.js";
import type { DesktopNodeItem, DesktopSnapshot } from "./coordinator.js";
import type {
  SessionHistoryCacheEntry,
  SessionHistoryCacheWatermark,
} from "./session-history-cache-store.js";
import type {
  ComposerDraftAttachment,
  ComposerDraftAttachmentKind,
  ComposerDraftEntry,
  ComposerDraftInlineNode,
  ComposerDraftInlineNodeKind,
  ComposerDraftKeyInfo,
  ComposerDraftPayload,
  ComposerDraftWriteRequest,
  DiffCommentDraft,
  PersistedComposerAttachment,
  PersistedComposerDraftEntry,
  PersistedComposerInlineNode,
} from "./composer-draft-store.js";

export type {
  DesktopAtmosphere,
  DesktopFontPreset,
  MetisPromptContentPart,
  SessionHistoryCacheEntry,
  SessionHistoryCacheWatermark,
  ComposerDraftAttachment,
  ComposerDraftAttachmentKind,
  ComposerDraftEntry,
  ComposerDraftInlineNode,
  ComposerDraftInlineNodeKind,
  ComposerDraftKeyInfo,
  ComposerDraftPayload,
  ComposerDraftWriteRequest,
  DiffCommentDraft,
  PersistedComposerAttachment,
  PersistedComposerDraftEntry,
  PersistedComposerInlineNode,
};

export const METIS_IPC_CHANNELS = {
  workbenchSnapshot: "metis:workbench:snapshot",
  nodesRefresh: "metis:nodes:refresh",
  nodesReconnect: "metis:nodes:reconnect",
  sshNodeConnect: "metis:ssh-node:connect",
  configGet: "metis:config:get",
  configUpdate: "metis:config:update",

  workspacesList: "metis:workspaces:list",
  workspacesCreate: "metis:workspaces:create",
  workspacesDelete: "metis:workspaces:delete",
  workspacesCheckPaths: "metis:workspaces:checkPaths",
  workspacesPickDir: "metis:workspaces:pickDir",
  workspacesPickFile: "metis:workspaces:pickFile",
  workspacesBrowseDir: "metis:workspaces:browseDir",
  workspacesOpenPath: "metis:workspaces:openPath",

  sessionsList: "metis:sessions:list",
  sessionsCreate: "metis:sessions:create",
  sessionsRename: "metis:sessions:rename",
  sessionsArchive: "metis:sessions:archive",
  sessionsRestore: "metis:sessions:restore",
  sessionsDelete: "metis:sessions:delete",
  sessionsPin: "metis:sessions:pin",
  sessionsFork: "metis:sessions:fork",
  sessionsStop: "metis:sessions:stop",
  sessionsFollow: "metis:sessions:follow",
  sessionsUnfollow: "metis:sessions:unfollow",
  sessionsReorder: "metis:sessions:reorder",
  sessionsUpdateQueue: "metis:sessions:updateQueue",
  sessionsSetPermission: "metis:sessions:setPermission",
  sessionsAttachment: "metis:sessions:attachment",

  commandsList: "metis:commands:list",
  commandsExecute: "metis:commands:execute",

  runtimeEngines: "metis:runtime:engines",
  runtimeQuotas: "metis:runtime:quotas",
  runtimeQuotaRefresh: "metis:runtime:quotaRefresh",
  runtimeMcpCatalog: "metis:runtime:mcpCatalog",
  runtimeSetEngineMcpDefaults: "metis:runtime:setEngineMcpDefaults",
  runtimeEngineAuthStatus: "metis:runtime:engineAuthStatus",
  runtimeEngineAuthenticate: "metis:runtime:engineAuthenticate",
  runtimeEngineLogout: "metis:runtime:engineLogout",
  runtimeAuthTerminalPoll: "metis:runtime:authTerminalPoll",
  runtimeAuthTerminalWrite: "metis:runtime:authTerminalWrite",
  runtimeAuthTerminalCancel: "metis:runtime:authTerminalCancel",
  runtimeSessions: "metis:runtime:sessions",
  runtimeSessionEvents: "metis:runtime:sessionEvents",
  runtimeSessionConfig: "metis:runtime:sessionConfig",
  runtimeSessionQuestion: "metis:runtime:sessionQuestion",
  runtimeSessionFork: "metis:runtime:sessionFork",
  runtimeSessionRewind: "metis:runtime:sessionRewind",
  runtimeSessionArtifactsList: "metis:runtime:sessionArtifactsList",
  runtimeSessionArtifactRead: "metis:runtime:sessionArtifactRead",
  runtimeRolesList: "metis:runtime:rolesList",
  runtimeRoleGet: "metis:runtime:roleGet",
  runtimeRoleSave: "metis:runtime:roleSave",
  runtimeRoleDelete: "metis:runtime:roleDelete",
  runtimeSkillsList: "metis:runtime:skillsList",
  runtimeSkillGet: "metis:runtime:skillGet",
  runtimeSkillMutate: "metis:runtime:skillMutate",
  runtimeSkillDelete: "metis:runtime:skillDelete",
  runtimeSkillInstall: "metis:runtime:skillInstall",
  runtimeSkillCheckUpdates: "metis:runtime:skillCheckUpdates",
  runtimeSkillUpdate: "metis:runtime:skillUpdate",
  runtimeSkillDiscoverLocal: "metis:runtime:skillDiscoverLocal",
  runtimeSkillAudit: "metis:runtime:skillAudit",
  runtimePermissionsGet: "metis:runtime:permissionsGet",
  runtimePermissionsSave: "metis:runtime:permissionsSave",
  runtimeEnvSettingsGet: "metis:runtime:envSettingsGet",
  runtimeEnvSettingsSave: "metis:runtime:envSettingsSave",
  runtimeGetDefaultModel: "metis:runtime:getDefaultModel",
  runtimeSaveDefaultModel: "metis:runtime:saveDefaultModel",
  runtimeGetFastModel: "metis:runtime:getFastModel",
  runtimeSaveFastModel: "metis:runtime:saveFastModel",
  runtimeSuggestFastSlots: "metis:runtime:suggestFastSlots",
  runtimeSessionGrantsList: "metis:runtime:sessionGrantsList",
  runtimeSessionGrantAdd: "metis:runtime:sessionGrantAdd",
  runtimeSessionGrantRevoke: "metis:runtime:sessionGrantRevoke",

  chatHistory: "metis:chat:history",
  chatSend: "metis:chat:send",
  chatSteer: "metis:chat:steer",
  chatQueue: "metis:chat:queue",
  chatAbort: "metis:chat:abort",
  chatExportMarkdown: "metis:chat:exportMarkdown",
  chatUploadFile: "metis:chat:uploadFile",

  attentionRespondApproval: "metis:attention:respondApproval",
  attentionRespondQuestion: "metis:attention:respondQuestion",

  settingsDescribe: "metis:settings:describe",
  settingsUpdate: "metis:settings:update",
  settingsMutate: "metis:settings:mutate",
  modelsList: "metis:models:list",
  modelsListConfigurable: "metis:models:listConfigurable",
  modelsDiscover: "metis:models:discover",
  modelsSelect: "metis:models:select",
  credentialsDescribe: "metis:credentials:describe",
  credentialsSet: "metis:credentials:set",
  credentialsUnset: "metis:credentials:unset",
  permissionsCatalog: "metis:permissions:catalog",
  mcpStatus: "metis:mcp:status",

  acpEnginesList: "metis:acp:enginesList",
  acpEngineConnect: "metis:acp:engineConnect",
  acpEngineDisconnect: "metis:acp:engineDisconnect",
  acpEngineCustom: "metis:acp:engineCustom",

  workspaceDiff: "metis:workspace:diff",
  workspaceFiles: "metis:workspace:files",
  workspaceReadFile: "metis:workspace:readFile",
  workspaceWriteFile: "metis:workspace:writeFile",
  workspaceHostFiles: "metis:workspace:hostFiles",
  workspaceReadHostFile: "metis:workspace:readHostFile",
  workspaceGit: "metis:workspace:git",
  workspaceGitCheckout: "metis:workspace:gitCheckout",
  workspaceGitWorktreeCreate: "metis:workspace:gitWorktreeCreate",
  workspaceGitWorktrees: "metis:workspace:gitWorktrees",
  workspaceGitWorktreeRemove: "metis:workspace:gitWorktreeRemove",

  terminalOpen: "metis:terminal:open",
  terminalList: "metis:terminal:list",
  terminalAttach: "metis:terminal:attach",
  terminalRetain: "metis:terminal:retain",
  terminalShells: "metis:terminal:shells",
  terminalRename: "metis:terminal:rename",
  terminalWrite: "metis:terminal:write",
  terminalResize: "metis:terminal:resize",
  terminalClose: "metis:terminal:close",

  viewGetZoom: "metis:view:getZoom",
  viewSetZoom: "metis:view:setZoom",
  viewOpenExternal: "metis:view:openExternal",
  hostsHide: "metis:hosts:hide",
  hostsUnhide: "metis:hosts:unhide",
  hostsRemove: "metis:hosts:remove",

  cacheReadSession: "metis:cache:readSession",
  cacheWriteSession: "metis:cache:writeSession",
  cacheDeleteSession: "metis:cache:deleteSession",
  cacheClearHost: "metis:cache:clearHost",

  draftsRead: "metis:drafts:read",
  draftsWrite: "metis:drafts:write",
  draftsDelete: "metis:drafts:delete",
  draftsClearHost: "metis:drafts:clearHost",

  workDigest: "metis:work:digest",
  workList: "metis:work:list",
  workGet: "metis:work:get",
  workCreate: "metis:work:create",
  workUpdate: "metis:work:update",
  workAction: "metis:work:action",
  workGraph: "metis:work:graph",
  workEdge: "metis:work:edge",
  workArtifactRead: "metis:work:artifactRead",
  workEvents: "metis:work:events",
  workAsk: "metis:work:ask",
  workAskStatus: "metis:work:askStatus",
  workAskPromote: "metis:work:askPromote",
  workHygiene: "metis:work:hygiene",
  workMount: "metis:work:mount",
  workRecall: "metis:work:recall",
  workLens: "metis:work:lens",
  workCheckin: "metis:work:checkin",
  workEvolve: "metis:work:evolve",
  workBridge: "metis:work:bridge",
  workBind: "metis:work:bind",
  workCoordinator: "metis:work:coordinator",
  workPacks: "metis:work:packs",
  workStream: "metis:work:stream",
  workDispatch: "metis:work:dispatch",
  workAutopilotGet: "metis:work:autopilotGet",
  workAutopilotUpdate: "metis:work:autopilotUpdate",
  workTriage: "metis:work:triage",
  workSidecarThreads: "metis:work:sidecarThreads",
  workSidecarThreadGet: "metis:work:sidecarThreadGet",
  workSidecarThreadDelete: "metis:work:sidecarThreadDelete",
  workSidecarAsk: "metis:work:sidecarAsk",
  workSidecarCancel: "metis:work:sidecarCancel",
  workSidecarEvents: "metis:work:sidecarEvents",
  workSidecarPromote: "metis:work:sidecarPromote",

  streamBatch: "metis:stream:batch",
} as const;

export type MetisIpcChannels = typeof METIS_IPC_CHANNELS;
export type MetisIpcChannel = MetisIpcChannels[keyof MetisIpcChannels];

export type IpcResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
      readonly dirtyCount?: number;
      readonly details?: Readonly<Record<string, unknown>>;
    };

type RpcRes = Promise<IpcResult<unknown>>;

/** Renderer-safe node projection (never exposes `authenticatedUrl`). */
export type DesktopPublicNodeItem = Omit<DesktopNodeItem, "authenticatedUrl">;

/** Renderer-safe desktop snapshot projection (never exposes node `authenticatedUrl`). */
export interface DesktopPublicSnapshot extends Omit<DesktopSnapshot, "nodes"> {
  readonly nodes: readonly DesktopPublicNodeItem[];
}

/** Renderer-safe desktop config projection (never exposes `privateKeyPem`). */
export interface DesktopPublicConfig {
  readonly version: 1;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly publicKeyPem: string;
  readonly hubUrl?: string;
  readonly directNodes: readonly DesktopDirectNodeConfig[];
  readonly enableLocalPrivate: boolean;
  readonly lastActiveNodeId?: string;
  readonly zoomFactor?: number;
  readonly theme?: DesktopTheme;
  readonly atmosphere?: DesktopAtmosphere;
  readonly fontPreset?: DesktopFontPreset;
  readonly defaultDensity?: DesktopDensity;
  readonly hiddenNodeIds?: readonly string[];
  readonly effortByModel?: Readonly<Record<string, string>>;
}

export interface DesktopConfigPatch {
  readonly deviceLabel?: string;
  readonly hubUrl?: string;
  readonly directNodes?: readonly DesktopDirectNodeConfig[];
  readonly enableLocalPrivate?: boolean;
  readonly lastActiveNodeId?: string;
  readonly zoomFactor?: number;
  readonly theme?: DesktopTheme;
  readonly atmosphere?: DesktopAtmosphere;
  readonly fontPreset?: DesktopFontPreset;
  readonly defaultDensity?: DesktopDensity;
  readonly hiddenNodeIds?: readonly string[];
  readonly effortByModel?: Readonly<Record<string, string>>;
}

export interface ViewZoomPayload {
  readonly zoomFactor: number;
}
export interface ViewOpenExternalRequest {
  readonly url: string;
}
export interface ViewOpenExternalResult {
  readonly url: string;
}
export interface WorkspaceOpenPathResult {
  readonly path: string;
}
export interface WorkspaceDeleteResult {
  readonly deleted: boolean;
  readonly workspaceId: string;
}
export interface WorkspacePathCheckEntry {
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly isGitRepo: boolean;
  readonly isWorktree: boolean;
  readonly branch: string;
}
export interface WorkspacePathsCheckResult {
  readonly results: Readonly<Record<string, WorkspacePathCheckEntry>>;
}
export type WorkspaceGitMergeState =
  "merge" | "rebase" | "cherry-pick" | "revert";
export interface WorkspaceGitBranchInfo {
  readonly name: string;
  readonly current: boolean;
  readonly isRemote?: boolean;
  readonly headSha?: string;
}
export interface WorkspaceGitStatusResult {
  readonly cwd: string;
  readonly pathExists: boolean;
  readonly isGitRepo: boolean;
  readonly repoRoot?: string;
  readonly mainRepoRoot?: string;
  readonly commonDir?: string;
  readonly isWorktree: boolean;
  readonly branch: string;
  readonly detached: boolean;
  readonly headSha?: string;
  readonly mergeState?: WorkspaceGitMergeState | null;
  readonly dirtyCount?: number;
  readonly stagedCount?: number;
  readonly unstagedCount?: number;
  readonly untrackedCount?: number;
  readonly ahead?: number;
  readonly behind?: number;
  readonly upstream?: string | null;
  readonly branches?: readonly WorkspaceGitBranchInfo[];
  readonly refreshedAt: number;
}
export interface WorkspaceGitWorktreeResult {
  readonly ok: true;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly repoRoot: string;
  readonly git: WorkspaceGitStatusResult;
}
export interface WorkspaceGitWorktreeEntry {
  readonly path: string;
  readonly branch: string;
  readonly headSha?: string;
  readonly detached: boolean;
  readonly isMain: boolean;
  readonly isManaged: boolean;
  readonly pathExists: boolean;
  readonly dirtyCount?: number;
  readonly prunable?: boolean;
}
export interface WorkspaceGitWorktreesResult {
  readonly repoRoot: string;
  readonly managedRoot: string;
  readonly worktrees: readonly WorkspaceGitWorktreeEntry[];
  readonly refreshedAt: number;
}
export interface WorkspaceGitWorktreeRemoveResult {
  readonly ok: boolean;
  readonly removedPath: string;
  readonly repoRoot?: string;
  readonly branch?: string;
  readonly branchDeleted?: boolean;
  readonly branchDeleteError?: string;
  readonly dirtyCount?: number;
}
export interface HostMutationResult {
  readonly config: DesktopPublicConfig;
  readonly snapshot: DesktopPublicSnapshot;
}
export interface SshNodeConnectRequest {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly identityFile?: string;
}
export interface SshNodeConnectResult extends HostMutationResult {
  readonly nodeId: string;
  readonly action: "reuse" | "recover" | "bootstrap";
  readonly endpoint: string;
}
export interface StreamEvent {
  readonly type: string;
  readonly nodeId?: string;
  readonly sessionId?: string;
  readonly terminalId?: string;
  readonly timestamp: number;
  readonly payload: unknown;
}
export interface StreamEventBatch {
  readonly seq: number;
  readonly flushedAt: number;
  readonly events: readonly StreamEvent[];
}

export interface NodeScopedRequest {
  readonly nodeId: string;
}
export interface SessionScopedRequest extends NodeScopedRequest {
  readonly sessionId: string;
}
export interface WorkspaceCreateRequest extends NodeScopedRequest {
  readonly path?: string;
  readonly cwd?: string;
  readonly name?: string;
  readonly title?: string;
}
export interface WorkspaceDeleteRequest {
  readonly nodeId?: string;
  readonly workspaceId: string;
}
export interface WorkspacePathsCheckRequest {
  readonly nodeId?: string;
  readonly paths: readonly string[];
}
export interface WorkspaceGitStatusRequest {
  readonly nodeId?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly mode?: "head" | "full";
  readonly includeBranches?: boolean;
}
export interface WorkspaceGitCheckoutRequest {
  readonly nodeId?: string;
  readonly cwd: string;
  readonly branch: string;
  readonly create?: boolean;
  readonly baseRef?: string;
}
export interface WorkspaceGitWorktreeCreateRequest {
  readonly nodeId?: string;
  readonly cwd: string;
  readonly baseRef?: string;
  readonly branchName?: string;
  readonly existingBranch?: string;
}
export interface WorkspaceGitWorktreesRequest {
  readonly nodeId?: string;
  readonly cwd: string;
  readonly includeStatus?: boolean;
  readonly refresh?: boolean;
}
export interface WorkspaceGitWorktreeRemoveRequest {
  readonly nodeId?: string;
  readonly cwd?: string;
  readonly worktreePath: string;
  readonly force?: boolean;
  readonly deleteBranch?: boolean;
  readonly allowExternal?: boolean;
}
export interface WorkspacePickDirRequest extends NodeScopedRequest {
  readonly defaultPath?: string;
  readonly dir?: string;
  readonly title?: string;
}
export interface WorkspacePickFileRequest extends NodeScopedRequest {
  readonly defaultPath?: string;
  readonly title?: string;
}
export interface WorkspaceBrowseDirRequest extends NodeScopedRequest {
  readonly path?: string;
}
export interface SessionCreateRequest extends NodeScopedRequest {
  readonly title?: string;
  readonly cwd?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly workId?: string;
  readonly provider?: string;
  readonly engineId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly permissionMode?: SessionPermissionMode;
  readonly roleId?: string;
  readonly onAsk?: MetisOnAskPolicy;
  readonly agentPreset?: string;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly mcpServers?: readonly unknown[];
  readonly isWorktree?: boolean;
  readonly mainRepoRoot?: string;
  readonly branch?: string;
}
export interface SessionRenameRequest extends SessionScopedRequest {
  readonly title: string;
}
export interface SessionArchiveRequest {
  readonly nodeId?: string;
  readonly sessionId: string;
  readonly stopActivity?: boolean;
  readonly force?: boolean;
}
export interface SessionRestoreRequest {
  readonly nodeId?: string;
  readonly sessionId: string;
}
export interface SessionDeleteRequest {
  readonly nodeId?: string;
  readonly sessionId: string;
  readonly force?: boolean;
}
export interface RuntimeSessionsRequest extends NodeScopedRequest {
  readonly includeSidecar?: boolean;
  readonly afterCatalogSeq?: number;
  readonly waitMs?: number;
}
export interface RuntimeSessionEventsRequest extends SessionScopedRequest {
  readonly sinceSeq?: number;
  readonly limit?: number;
  readonly waitMs?: number;
  readonly includeMeta?: boolean;
  readonly metaVersion?: string;
}
export interface RuntimeSessionConfigRequest extends SessionScopedRequest {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly configId?: string;
  readonly value?: string | boolean;
}
export interface RuntimeSessionQuestionRequest extends SessionScopedRequest {
  readonly requestId: string;
  readonly action?: MetisElicitationAction;
  readonly content?: Readonly<Record<string, unknown>>;
  readonly answers?: Readonly<Record<string, unknown>>;
}
export interface RuntimeSessionForkRequest extends SessionScopedRequest {
  readonly cursorId?: string;
  readonly atSeq?: number;
  readonly allowMigration?: boolean;
  readonly title?: string;
  readonly cwd?: string;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly mcpServers?: readonly unknown[];
}
export interface RuntimeSessionRewindRequest extends SessionScopedRequest {
  readonly cursorId?: string;
  readonly messageId?: string;
}
export type RuntimeSessionArtifactsListRequest = SessionScopedRequest;
export interface RuntimeSessionArtifactReadRequest extends SessionScopedRequest {
  readonly artifactId?: string;
  readonly relativePath?: string;
}
export interface RuntimeRoleGetRequest extends NodeScopedRequest {
  readonly id: string;
}
export interface RuntimeRoleSaveRequest extends NodeScopedRequest {
  readonly spec?: MetisRoleSpec;
  readonly patch?: MetisRoleOverridePatch;
  readonly markdown?: string;
}
export interface RuntimeRoleDeleteRequest extends NodeScopedRequest {
  readonly id: string;
}
export interface RuntimePermissionsSaveRequest extends NodeScopedRequest {
  readonly baseline: MetisGlobalPermissionBaseline;
}
export interface RuntimeEnvSettingsGetRequest extends NodeScopedRequest {
  readonly cwd?: string;
}
export interface RuntimeEnvSettingsSaveRequest
  extends NodeScopedRequest,
    MetisUpdateEnvSettingsRequest {
  readonly patch?: MetisUpdateEnvSettingsRequest;
  readonly shell?: MetisShellSetting;
  readonly direnv?: { readonly enabled?: MetisDirenvMode };
  readonly cwd?: string;
}
export type RuntimeDefaultModelGetRequest = NodeScopedRequest;
export interface RuntimeDefaultModelSaveRequest
  extends NodeScopedRequest,
    HostDefaultModelUpdateRequest {}
export type RuntimeFastModelGetRequest = NodeScopedRequest;
export interface RuntimeFastModelSaveRequest
  extends NodeScopedRequest,
    FastModelConfigUpdateRequest {
  readonly config?: FastModelConfigUpdateRequest;
}
export interface RuntimeFastSlotsSuggestRequest
  extends NodeScopedRequest,
    FastSlotsRequest {}
export interface RuntimeSkillsListRequest extends NodeScopedRequest {
  readonly cwd?: string;
  readonly roleId?: string;
  readonly includeDisabled?: boolean;
}
export interface RuntimeSkillGetRequest extends NodeScopedRequest {
  readonly name: string;
  readonly cwd?: string;
}
export type RuntimeSkillMutateIpcRequest = NodeScopedRequest &
  RuntimeSkillMutateRequest;
export interface RuntimeSkillDeleteRequest extends NodeScopedRequest {
  readonly name: string;
  readonly cwd?: string;
}
export type RuntimeSkillInstallIpcRequest = NodeScopedRequest &
  (RuntimeSkillInstallPreviewRequest | RuntimeSkillInstallApplyRequest);
export interface RuntimeSkillCheckUpdatesIpcRequest
  extends NodeScopedRequest,
    RuntimeSkillCheckUpdatesRequest {}
export type RuntimeSkillUpdateIpcRequest = NodeScopedRequest &
  (RuntimeSkillUpdatePreviewRequest | RuntimeSkillUpdateApplyRequest);
export interface RuntimeSkillDiscoverLocalIpcRequest
  extends NodeScopedRequest,
    RuntimeSkillDiscoverLocalRequest {}
export interface RuntimeSkillAuditIpcRequest
  extends NodeScopedRequest,
    RuntimeSkillAuditRequest {}
export type RuntimeSessionGrantsListRequest = SessionScopedRequest;
export interface RuntimeSessionGrantAddRequest extends SessionScopedRequest {
  readonly grant: Omit<MetisSessionGrant, "id" | "createdAt"> & {
    readonly id?: string;
    readonly createdAt?: string;
  };
}
export interface RuntimeSessionGrantRevokeRequest extends SessionScopedRequest {
  readonly grantId?: string;
}
export interface RuntimeQuotaRefreshRequest extends NodeScopedRequest {
  readonly sourceKey?: string;
  readonly mode?: "manual" | "auto";
}
export interface RuntimeSetEngineMcpDefaultsRequest extends NodeScopedRequest {
  readonly engineId: string;
  readonly serverNames: readonly string[];
}
export interface RuntimeEngineAuthStatusRequest extends NodeScopedRequest {
  readonly engineId: string;
  readonly refresh?: boolean;
}
export interface RuntimeEngineAuthenticateRequest extends NodeScopedRequest {
  readonly engineId: string;
  readonly methodId: string;
}
export interface RuntimeEngineLogoutRequest extends NodeScopedRequest {
  readonly engineId: string;
}
export interface RuntimeAuthTerminalPollRequest extends NodeScopedRequest {
  readonly loginSessionId: string;
  readonly afterSeq?: number;
}
export interface RuntimeAuthTerminalWriteRequest extends NodeScopedRequest {
  readonly loginSessionId: string;
  readonly input: string;
}
export interface RuntimeAuthTerminalCancelRequest extends NodeScopedRequest {
  readonly loginSessionId: string;
}
export interface SessionPinRequest extends SessionScopedRequest {
  readonly pinned: boolean;
}
export interface SessionForkRequest extends SessionScopedRequest {
  readonly atSeq?: number;
  readonly cursorId?: string;
  readonly messageId?: string;
  readonly allowMigration?: boolean;
  readonly title?: string;
  readonly cwd?: string;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly mcpServers?: readonly unknown[];
}
export interface SessionReorderRequest extends SessionScopedRequest {
  readonly workspaceId: string;
  readonly beforeSessionId?: string;
}
export type SessionQueueAction =
  | { readonly kind: "remove" }
  | { readonly kind: "steer" }
  | {
      readonly kind: "edit";
      readonly content: readonly {
        readonly type: "text";
        readonly text: string;
      }[];
    }
  | { readonly kind: "resume_queue" };
export interface SessionUpdateQueueRequest extends SessionScopedRequest {
  readonly itemId: string;
  readonly action: SessionQueueAction;
}
export type SessionPermissionMode =
  | "plan"
  | "default"
  | "auto-edit"
  | "full-access";
export interface SessionSetPermissionRequest extends SessionScopedRequest {
  readonly mode: SessionPermissionMode;
}
export interface SessionAttachmentRef {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly name?: string;
  readonly originalDimensions?: {
    readonly width: number;
    readonly height: number;
  };
}
export interface AcpSessionAttachmentRef {
  readonly attachmentId: string;
  readonly mediaType?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
  readonly originalDimensions?: {
    readonly width: number;
    readonly height: number;
  };
}
export type SessionAttachmentRequest =
  | (SessionScopedRequest & {
      readonly engine?: "dsh";
      readonly attachment: SessionAttachmentRef;
    })
  | (SessionScopedRequest & {
      readonly engine?: "acp";
      readonly attachment: AcpSessionAttachmentRef;
    })
  | (SessionScopedRequest & {
      readonly engine?: "dsh" | "acp";
      readonly attachmentId: string;
      readonly mediaType?: string;
      readonly bytes?: number;
      readonly width?: number;
      readonly height?: number;
      readonly name?: string;
      readonly originalWidth?: number;
      readonly originalHeight?: number;
      readonly originalDimensions?: {
        readonly width: number;
        readonly height: number;
      };
    });
export interface SessionAttachmentResult {
  readonly ok?: true;
  readonly attachment: SessionAttachmentRef | AcpSessionAttachmentRef;
  readonly data: string;
}
export interface CommandsListRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly provider?: string;
  readonly cwd?: string;
}
export interface CommandsExecuteRequest extends SessionScopedRequest {
  readonly line: string;
}
export interface SubagentSessionRef {
  readonly parentSessionId: string;
  readonly mode?: "one-shot" | "continuable" | "unknown";
}
export interface SessionFollowRequest extends SessionScopedRequest {
  readonly subagent?: SubagentSessionRef;
}
export interface SessionStopRequest extends SessionScopedRequest {
  readonly isSubagent?: boolean;
}
export interface ChatHistoryRequest extends SessionScopedRequest {
  readonly cursor?: string;
  readonly limit?: number;
  readonly maxMessages?: number;
  readonly subagent?: SubagentSessionRef;
}
export interface ChatMessageRequest extends SessionScopedRequest {
  readonly text?: string;
  readonly attachments?: readonly unknown[];
  readonly resourceLinks?: readonly MetisPromptResourceLink[];
  readonly contentParts?: readonly MetisPromptContentPart[];
  readonly mode?: HostPromptDeliveryMode;
  readonly requestId?: string;
  readonly idempotencyKey?: string;
  readonly isSubagent?: boolean;
  readonly subagentMode?: "one-shot" | "continuable" | "external" | "unknown";
  readonly clientTimeZone?: string;
  readonly async?: boolean;
}
export type ChatSendRequest = ChatMessageRequest;
export type ChatQueueRequest = ChatMessageRequest;
export type ChatSteerRequest = ChatMessageRequest;
export interface ChatUploadFileRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly data: string;
  readonly name?: string;
}
export interface ChatUploadFileResult {
  readonly receiptId: string;
  readonly file: {
    readonly attachmentId: string;
    readonly name?: string;
    readonly bytes: number;
  };
}
export type ApprovalResponseDecision =
  | "allow_once"
  | "allow_session"
  | "reject"
  | "cancel"
  | "allow"
  | "deny"
  | "approve"
  | "always";
export interface ApprovalResponseRequest {
  readonly nodeId?: string;
  readonly sessionId: string;
  readonly approvalId?: string;
  readonly requestId?: string;
  readonly decision: ApprovalResponseDecision;
  readonly optionId?: string;
  readonly rememberSession?: boolean;
  readonly reason?: string;
}
export interface QuestionResponseRequest extends SessionScopedRequest {
  readonly questionId: string;
  readonly answer: unknown;
}
export interface SettingsUpdateRequest extends NodeScopedRequest {
  readonly namespace?: string;
  readonly patch: Readonly<Record<string, unknown>>;
}
export interface SettingsMutateRequest extends NodeScopedRequest {
  readonly namespace: string;
  readonly ops: readonly unknown[];
  readonly expectedRevision?: number;
}
export interface ModelsDiscoverRequest extends NodeScopedRequest {
  readonly settingsNs: string;
  readonly provider?: string;
  readonly baseURL?: string;
  readonly api?: string;
  readonly apiKey?: string;
}
export interface ModelsSelectRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly configId?: string;
  readonly value?: string;
}
export interface CredentialsDescribeRequest extends NodeScopedRequest {
  readonly refs: readonly string[];
}
export interface CredentialsSetRequest extends NodeScopedRequest {
  readonly ref: string;
  readonly value: string;
}
export interface CredentialsUnsetRequest extends NodeScopedRequest {
  readonly ref: string;
}
export interface WorkspaceDiffSubagentTurnRef {
  readonly sessionId: string;
  readonly seq: number;
  readonly label?: string;
  readonly cwd?: string;
}
export interface WorkspaceDiffRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly path?: string;
  readonly oldPath?: string;
  readonly seq?: number;
  readonly mode?: "working-tree" | "turn";
  readonly summaryOnly?: boolean;
  readonly fingerprintOnly?: boolean;
  readonly fileIndex?: number;
  readonly subagentTurns?: readonly WorkspaceDiffSubagentTurnRef[];
  readonly sourceSessionId?: string;
  readonly sourceTurnSeq?: number;
  readonly sourceFileIndex?: number;
}
export interface WorkspaceFilesRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly dir?: string;
  readonly includeExternalSymlinks?: boolean;
  readonly recursive?: boolean;
  readonly query?: string;
  readonly limit?: number;
  readonly filesOnly?: boolean;
}
export interface WorkspaceReadFileRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly includeMedia?: boolean;
}
export interface WorkspaceFileReadResult {
  readonly path: string;
  readonly text: string | null;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly lines: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly eof: boolean;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly mimeType?: string;
  readonly imageBase64?: string;
  readonly oversized?: boolean;
  readonly maxImageBytes?: number;
}
export interface WorkspaceWriteFileRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly path: string;
  readonly content: string;
  readonly expectedMtimeMs?: number;
  readonly expectedSha256?: string;
}
export interface WorkspaceHostFilesRequest extends NodeScopedRequest {
  readonly dir?: string;
}
export interface WorkspaceReadHostFileRequest extends NodeScopedRequest {
  readonly path: string;
  readonly cwd?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly includeMedia?: boolean;
}
export interface HostFileListEntry {
  readonly name: string;
  readonly path: string;
  readonly type: "directory" | "file";
  readonly size?: number;
  readonly symlink?: boolean;
  readonly resolvedPath?: string;
}
export interface HostFilesListResult {
  readonly dir: string;
  readonly parentDir: string | null;
  readonly home: string;
  readonly entries: readonly HostFileListEntry[];
  readonly truncated: boolean;
}
export interface HostFileReadResult {
  readonly path: string;
  readonly parentDir: string;
  readonly text: string | null;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly lines: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly eof: boolean;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly mimeType?: string;
  readonly imageBase64?: string;
  readonly oversized?: boolean;
  readonly maxImageBytes?: number;
}
export interface TerminalOpenRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly shellPath?: string;
  readonly title?: string;
}
export interface TerminalListRequest extends NodeScopedRequest {
  readonly sessionId?: string;
}
export interface TerminalAttachRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly terminalId: string;
  readonly cols?: number;
  readonly rows?: number;
}
export interface TerminalRetainRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly terminalId: string;
  readonly retained: boolean;
}
export interface TerminalShellsRequest extends NodeScopedRequest {
  readonly sessionId?: string;
}
export interface TerminalRenameRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly terminalId: string;
  readonly title: string;
}
export interface TerminalWriteRequest extends NodeScopedRequest {
  readonly terminalId: string;
  readonly data: string;
}
export interface TerminalResizeRequest extends NodeScopedRequest {
  readonly terminalId: string;
  readonly cols: number;
  readonly rows: number;
}
export interface TerminalCloseRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly terminalId: string;
}

export interface AcpEnginesListRequest extends NodeScopedRequest {
  readonly probe?: boolean;
}
export interface AcpEngineConnectRequest extends NodeScopedRequest {
  readonly driverId: string;
  readonly commandOverride?: string;
}
export interface AcpEngineDisconnectRequest extends NodeScopedRequest {
  readonly driverId: string;
}
export interface AcpEngineCustomRequest extends NodeScopedRequest {
  readonly action?: "save" | "delete";
  readonly id?: string;
  readonly driverId?: string;
  readonly displayName?: string;
  readonly command?: string;
  readonly args?: readonly string[] | string;
}
export interface CacheSessionKeyRequest {
  readonly hostId: string;
  readonly sessionId: string;
}
export interface CacheClearHostRequest {
  readonly hostId: string;
}
export interface DraftKeyRequest {
  readonly hostId: string;
  readonly draftKey: string;
}
export interface DraftClearHostRequest {
  readonly hostId: string;
}

export interface WorkUnsupportedPayload {
  readonly supported: false;
  readonly reason: "NODE_WORK_UNSUPPORTED";
}

export type WorkDigestIpcResponse =
  | WorkDigestResponse
  | (WorkUnsupportedPayload & {
      readonly generatedAt: string;
      readonly attentionLevel: "L2";
      readonly backpressure: WorkReviewBackpressureDto;
      readonly counts: Readonly<Record<WorkStatus, number>>;
      readonly topReady: readonly WorkReadyFrontierEntryDto[];
      readonly pendingReviewCards: readonly WorkGlassBoxCardDto[];
      readonly conflictCards: readonly WorkGlassBoxCardDto[];
      readonly staleWorkIds: readonly WorkId[];
      readonly activeRuns: readonly WorkRunDto[];
      readonly pool: WorkConcurrencyPoolDto;
      readonly schemaVersion: number;
    });

export type WorkListIpcResponse =
  | (WorkListResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly works: readonly WorkRecordDto[];
      readonly cardsByWorkId: Readonly<Record<string, WorkGlassBoxCardDto>>;
      readonly total: number;
    });

export type WorkGraphIpcResponse =
  | (WorkGraphResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly works: readonly WorkRecordDto[];
      readonly edges: readonly WorkEdgeDto[];
      readonly readyFrontier: readonly WorkReadyFrontierEntryDto[];
      readonly mermaid: string;
      readonly counts: Readonly<Record<WorkStatus, number>>;
    });

export type WorkEventsIpcResponse =
  | (WorkEventsResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & { readonly events: readonly WorkEventDto[] });

export type WorkRecallIpcResponse =
  | (WorkRecallResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly query: string;
      readonly onlyFresh: boolean;
      readonly hits: readonly WorkMemoryHitDto[];
    });

export type WorkLensIpcResponse =
  | (WorkLensResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly kind: "learning";
      readonly view: WorkLearningLensView;
    })
  | (WorkUnsupportedPayload & {
      readonly kind: "life";
      readonly view: WorkLifeLensView;
    })
  | (WorkUnsupportedPayload & {
      readonly kind: "evolution";
      readonly view: WorkEvolutionLensView;
    });

export type WorkBridgeIpcResponse =
  | (WorkBridgeResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly schemaVersion: number;
      readonly telemetry: WorkBridgeTelemetryDto;
      readonly pendingInteractions: readonly BridgePendingInteractionDto[];
      readonly connectedClusters: readonly WorkBridgeClusterDto[];
      readonly standaloneWorks: readonly WorkBridgeNodeDto[];
      readonly recentAutonomousFeed: readonly WorkBridgeFeedItemDto[];
      readonly sessionBindings: Readonly<Record<string, WorkId>>;
      readonly coordinatorSessions: Readonly<Record<string, string>>;
      readonly installedPacks: readonly CapabilityPackDto[];
    });

export type WorkCoordinatorIpcResponse =
  | (WorkCoordinatorResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly scopeKey?: string;
      readonly sessionId?: string | null;
      readonly coordinatorSessions: Readonly<Record<string, string>>;
    });

export type WorkPacksIpcResponse =
  | (WorkPacksResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly installedPacks: readonly CapabilityPackDto[];
    });

export type WorkStreamIpcResponse =
  | (WorkStreamResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly events: readonly WorkStreamEventDto[];
      readonly latestStreamSeq: number;
    });

export type WorkAutopilotIpcResponse =
  | (WorkAutopilotResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly autopilot: WorkAutopilotStatusDto;
    });

export type WorkSidecarThreadsIpcResponse =
  | (SidecarThreadsResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly threads: readonly SidecarThreadDto[];
      readonly total: number;
    });

export type WorkSidecarEventsIpcResponse =
  | (SidecarEventsResponse & { readonly supported?: true })
  | (WorkUnsupportedPayload & {
      readonly events: readonly SidecarEventDto[];
      readonly latestSeq: number;
    });

export interface WorkDigestIpcRequest extends NodeScopedRequest, WorkDigestQuery {}
export interface WorkListIpcRequest extends NodeScopedRequest, WorkListQuery {}
export interface WorkGetIpcRequest extends NodeScopedRequest, WorkItemQuery {}
export interface WorkCreateIpcRequest extends NodeScopedRequest, WorkCreateRequest {}
export interface WorkUpdateIpcRequest extends NodeScopedRequest, WorkUpdateRequest {}
export interface WorkActionIpcRequest extends NodeScopedRequest, WorkActionRequest {}
export interface WorkGraphIpcRequest extends NodeScopedRequest, WorkGraphQuery {}
export interface WorkEdgeIpcRequest extends NodeScopedRequest, WorkEdgeMutateRequest {}
export interface WorkArtifactReadIpcRequest extends NodeScopedRequest, WorkArtifactReadQuery {}
export interface WorkEventsIpcRequest extends NodeScopedRequest, WorkEventsQuery {}
export interface WorkAskIpcRequest extends NodeScopedRequest, WorkAskRequest {}
export interface WorkAskStatusIpcRequest extends NodeScopedRequest, WorkAskStatusQuery {}
export interface WorkAskPromoteIpcRequest extends NodeScopedRequest, WorkAskPromoteRequest {}
export interface WorkHygieneIpcRequest extends NodeScopedRequest, WorkHygieneRequest {}
export interface WorkMountIpcRequest extends NodeScopedRequest, WorkMountRequest {}
export interface WorkRecallIpcRequest extends NodeScopedRequest, WorkRecallQuery {}
export interface WorkLensIpcRequest extends NodeScopedRequest, WorkLensQuery {}
export interface WorkCheckinIpcRequest
  extends NodeScopedRequest,
    WorkLifeCheckInRequest {}
export interface WorkEvolveIpcRequest
  extends NodeScopedRequest,
    WorkEvolveRequest {}
export interface WorkBridgeIpcRequest
  extends NodeScopedRequest,
    WorkBridgeQuery {}
export interface WorkBindIpcRequest
  extends NodeScopedRequest,
    WorkSessionBindRequest {}
export type WorkCoordinatorIpcRequest =
  | (NodeScopedRequest & { readonly op?: "get" } & WorkCoordinatorQuery)
  | (NodeScopedRequest & { readonly op?: "set" } & WorkCoordinatorRequest);
export type WorkPacksIpcRequest =
  | (NodeScopedRequest & { readonly action?: "list" })
  | (NodeScopedRequest & WorkPacksMutateRequest);
export interface WorkStreamIpcRequest
  extends NodeScopedRequest,
    WorkStreamQuery {}
export interface WorkDispatchIpcRequest
  extends NodeScopedRequest,
    WorkDispatchRequest {}
export type WorkAutopilotGetIpcRequest = NodeScopedRequest;
export interface WorkAutopilotUpdateIpcRequest
  extends NodeScopedRequest,
    WorkAutopilotUpdateRequest {}
export interface WorkTriageIpcRequest
  extends NodeScopedRequest,
    WorkTriageRequest {}
export interface WorkSidecarThreadsIpcRequest
  extends NodeScopedRequest,
    SidecarThreadsQuery {}
export interface WorkSidecarThreadGetIpcRequest
  extends NodeScopedRequest,
    SidecarThreadQuery {}
export interface WorkSidecarThreadDeleteIpcRequest
  extends NodeScopedRequest,
    SidecarThreadDeleteRequest {}
export interface WorkSidecarAskIpcRequest
  extends NodeScopedRequest,
    SidecarAskRequest {}
export interface WorkSidecarCancelIpcRequest
  extends NodeScopedRequest,
    SidecarCancelRequest {}
export interface WorkSidecarEventsIpcRequest
  extends NodeScopedRequest,
    SidecarEventsQuery {}
export interface WorkSidecarPromoteIpcRequest
  extends NodeScopedRequest,
    SidecarPromoteRequest {}

export interface MetisDesktopBridge {
  readonly platform: string;
  readonly workbench: { snapshot(): Promise<IpcResult<DesktopPublicSnapshot>> };
  readonly nodes: {
    refresh(): Promise<IpcResult<DesktopPublicSnapshot>>;
    reconnect(nodeId: string): Promise<IpcResult<DesktopPublicSnapshot>>;
  };
  readonly ssh: {
    connect(
      req: SshNodeConnectRequest,
    ): Promise<IpcResult<SshNodeConnectResult>>;
  };
  readonly config: {
    get(): Promise<IpcResult<DesktopPublicConfig>>;
    update(patch: DesktopConfigPatch): Promise<IpcResult<DesktopPublicConfig>>;
  };
  readonly workspaces: {
    list(req: NodeScopedRequest): RpcRes;
    create(req: WorkspaceCreateRequest): RpcRes;
    delete(
      req: WorkspaceDeleteRequest,
    ): Promise<IpcResult<WorkspaceDeleteResult>>;
    checkPaths(
      req: WorkspacePathsCheckRequest,
    ): Promise<IpcResult<WorkspacePathsCheckResult>>;
    gitStatus(
      req: WorkspaceGitStatusRequest,
    ): Promise<IpcResult<WorkspaceGitStatusResult>>;
    gitCheckout(
      req: WorkspaceGitCheckoutRequest,
    ): Promise<IpcResult<WorkspaceGitStatusResult>>;
    gitWorktreeCreate(
      req: WorkspaceGitWorktreeCreateRequest,
    ): Promise<IpcResult<WorkspaceGitWorktreeResult>>;
    gitWorktrees(
      req: WorkspaceGitWorktreesRequest,
    ): Promise<IpcResult<WorkspaceGitWorktreesResult>>;
    gitWorktreeRemove(
      req: WorkspaceGitWorktreeRemoveRequest,
    ): Promise<IpcResult<WorkspaceGitWorktreeRemoveResult>>;
    pickDir(req: WorkspacePickDirRequest): RpcRes;
    pickFile(
      req: WorkspacePickFileRequest,
    ): Promise<IpcResult<{ readonly path: string | null }>>;
    browseDir(req: WorkspaceBrowseDirRequest): RpcRes;
    openPath(localPath: string): Promise<IpcResult<WorkspaceOpenPathResult>>;
  };
  readonly sessions: {
    list(req: NodeScopedRequest): RpcRes;
    create(
      req: SessionCreateRequest,
    ): Promise<IpcResult<HostCreateSessionResponse | Record<string, unknown>>>;
    rename(req: SessionRenameRequest): RpcRes;
    archive(req: SessionArchiveRequest): RpcRes;
    restore(req: SessionRestoreRequest): RpcRes;
    delete(req: SessionDeleteRequest): RpcRes;
    pin(req: SessionPinRequest): RpcRes;
    fork(req: SessionForkRequest): RpcRes;
    stop(req: SessionStopRequest): RpcRes;
    follow(req: SessionFollowRequest): RpcRes;
    unfollow(req: SessionScopedRequest): RpcRes;
    reorder(req: SessionReorderRequest): RpcRes;
    updateQueue(req: SessionUpdateQueueRequest): RpcRes;
    setPermission(req: SessionSetPermissionRequest): RpcRes;
    getAttachment(
      req: SessionAttachmentRequest,
    ): Promise<IpcResult<SessionAttachmentResult>>;
  };
  readonly commands: {
    list(req: CommandsListRequest): Promise<IpcResult<SlashCommandListResponse>>;
    execute(
      req: CommandsExecuteRequest,
    ): Promise<IpcResult<SlashCommandExecuteResult>>;
  };
  readonly runtime: {
    engines(
      req: NodeScopedRequest,
    ): Promise<IpcResult<HostEnginesListResponse>>;
    quotas(
      req: NodeScopedRequest,
    ): Promise<IpcResult<HostQuotasResponse>>;
    quotaRefresh(
      req: RuntimeQuotaRefreshRequest,
    ): Promise<IpcResult<HostQuotasResponse>>;
    mcpCatalog(
      req: NodeScopedRequest,
    ): Promise<IpcResult<HostMcpCatalogResponse>>;
    setEngineMcpDefaults(
      req: RuntimeSetEngineMcpDefaultsRequest,
    ): Promise<IpcResult<HostEngineMcpDefaultsResponse>>;
    engineAuthStatus(
      req: RuntimeEngineAuthStatusRequest,
    ): Promise<IpcResult<HostEngineAuthStatusResponse>>;
    engineAuthenticate(
      req: RuntimeEngineAuthenticateRequest,
    ): Promise<IpcResult<HostEngineAuthenticateResponse>>;
    engineLogout(
      req: RuntimeEngineLogoutRequest,
    ): Promise<IpcResult<HostEngineLogoutResponse>>;
    authTerminalPoll(
      req: RuntimeAuthTerminalPollRequest,
    ): Promise<IpcResult<HostAuthTerminalResponse>>;
    authTerminalWrite(
      req: RuntimeAuthTerminalWriteRequest,
    ): Promise<IpcResult<HostAuthTerminalResponse>>;
    authTerminalCancel(
      req: RuntimeAuthTerminalCancelRequest,
    ): Promise<IpcResult<HostAuthTerminalResponse>>;
    sessions(
      req: RuntimeSessionsRequest,
    ): Promise<IpcResult<HostSessionsListResponse>>;
    sessionEvents(
      req: RuntimeSessionEventsRequest,
    ): Promise<IpcResult<HostSessionEventsResponse>>;
    sessionConfig(
      req: RuntimeSessionConfigRequest,
    ): Promise<IpcResult<HostSessionConfigResponse>>;
    sessionQuestion(
      req: RuntimeSessionQuestionRequest,
    ): Promise<IpcResult<HostSessionQuestionReplyResponse>>;
    sessionFork(
      req: RuntimeSessionForkRequest,
    ): Promise<IpcResult<HostSessionForkResponse>>;
    sessionRewind(
      req: RuntimeSessionRewindRequest,
    ): Promise<IpcResult<HostSessionRewindResponse>>;
    sessionArtifactsList(
      req: RuntimeSessionArtifactsListRequest,
    ): Promise<IpcResult<HostSessionArtifactsResponse>>;
    sessionArtifactRead(
      req: RuntimeSessionArtifactReadRequest,
    ): Promise<IpcResult<HostSessionArtifactReadResponse>>;
    rolesList(
      req: NodeScopedRequest,
    ): Promise<
      IpcResult<{
        readonly roles: readonly MetisRoleSpec[];
        readonly supported?: boolean;
      }>
    >;
    roleGet(
      req: RuntimeRoleGetRequest,
    ): Promise<IpcResult<{ readonly role: MetisRoleSpec; readonly markdown: string }>>;
    roleSave(
      req: RuntimeRoleSaveRequest,
    ): Promise<IpcResult<{ readonly role: MetisRoleSpec; readonly markdown: string }>>;
    roleDelete(
      req: RuntimeRoleDeleteRequest,
    ): Promise<
      IpcResult<{
        readonly deleted: true;
        readonly id: string;
        readonly revertedToBuiltin: boolean;
      }>
    >;
    skillsList(
      req: RuntimeSkillsListRequest,
    ): Promise<IpcResult<RuntimeSkillsListResponse & { readonly supported?: boolean }>>;
    skillGet(
      req: RuntimeSkillGetRequest,
    ): Promise<IpcResult<RuntimeSkillGetResponse>>;
    skillMutate(
      req: RuntimeSkillMutateIpcRequest,
    ): Promise<IpcResult<RuntimeSkillMutateResponse>>;
    skillDelete(
      req: RuntimeSkillDeleteRequest,
    ): Promise<IpcResult<RuntimeSkillDeleteResponse>>;
    skillInstall(
      req: RuntimeSkillInstallIpcRequest,
    ): Promise<
      IpcResult<
        RuntimeSkillInstallPreviewResponse | RuntimeSkillInstallApplyResponse
      >
    >;
    skillCheckUpdates(
      req: RuntimeSkillCheckUpdatesIpcRequest,
    ): Promise<
      IpcResult<
        RuntimeSkillCheckUpdatesResponse & { readonly supported?: boolean }
      >
    >;
    skillUpdate(
      req: RuntimeSkillUpdateIpcRequest,
    ): Promise<
      IpcResult<
        RuntimeSkillUpdatePreviewResponse | RuntimeSkillUpdateApplyResponse
      >
    >;
    skillDiscoverLocal(
      req: RuntimeSkillDiscoverLocalIpcRequest,
    ): Promise<
      IpcResult<
        RuntimeSkillDiscoverLocalResponse & { readonly supported?: boolean }
      >
    >;
    skillAudit(
      req: RuntimeSkillAuditIpcRequest,
    ): Promise<IpcResult<RuntimeSkillAuditResponse>>;
    permissionsGet(
      req: NodeScopedRequest,
    ): Promise<
      IpcResult<{
        readonly baseline: MetisGlobalPermissionBaseline;
        readonly supported?: boolean;
      }>
    >;
    permissionsSave(
      req: RuntimePermissionsSaveRequest,
    ): Promise<IpcResult<{ readonly baseline: MetisGlobalPermissionBaseline }>>;
    envSettingsGet(
      req: RuntimeEnvSettingsGetRequest,
    ): Promise<IpcResult<MetisEnvSettingsResponse & { readonly supported?: boolean }>>;
    envSettingsSave(
      req: RuntimeEnvSettingsSaveRequest,
    ): Promise<IpcResult<MetisEnvSettingsResponse>>;
    getDefaultModel(
      req: RuntimeDefaultModelGetRequest,
    ): Promise<IpcResult<HostDefaultModelResponse & { readonly supported?: boolean }>>;
    saveDefaultModel(
      req: RuntimeDefaultModelSaveRequest,
    ): Promise<IpcResult<HostDefaultModelResponse>>;
    getFastModel(
      req: RuntimeFastModelGetRequest,
    ): Promise<IpcResult<FastModelConfigResponse & { readonly supported?: boolean }>>;
    saveFastModel(
      req: RuntimeFastModelSaveRequest,
    ): Promise<IpcResult<FastModelConfigResponse>>;
    suggestFastSlots(
      req: RuntimeFastSlotsSuggestRequest,
    ): Promise<IpcResult<FastSlotsResponse>>;
    sessionGrantsList(
      req: RuntimeSessionGrantsListRequest,
    ): Promise<
      IpcResult<{
        readonly sessionId: string;
        readonly grants: readonly MetisSessionGrant[];
        readonly supported?: boolean;
      }>
    >;
    sessionGrantAdd(
      req: RuntimeSessionGrantAddRequest,
    ): Promise<
      IpcResult<{
        readonly sessionId: string;
        readonly grant: MetisSessionGrant;
        readonly grants: readonly MetisSessionGrant[];
      }>
    >;
    sessionGrantRevoke(
      req: RuntimeSessionGrantRevokeRequest,
    ): Promise<
      IpcResult<{
        readonly sessionId: string;
        readonly revoked: boolean;
        readonly grants: readonly MetisSessionGrant[];
        readonly supported?: boolean;
      }>
    >;
  };
  readonly chat: {
    history(req: ChatHistoryRequest): RpcRes;
    send(req: ChatMessageRequest): RpcRes;
    steer(req: ChatMessageRequest): RpcRes;
    queue(req: ChatMessageRequest): RpcRes;
    abort(req: SessionStopRequest): RpcRes;
    exportMarkdown(req: SessionScopedRequest): RpcRes;
    uploadFile(
      req: ChatUploadFileRequest,
    ): Promise<IpcResult<ChatUploadFileResult>>;
  };
  readonly attention: {
    respondApproval(req: ApprovalResponseRequest): RpcRes;
    respondQuestion(req: QuestionResponseRequest): RpcRes;
  };
  readonly settings: {
    describe(req: NodeScopedRequest): RpcRes;
    update(req: SettingsUpdateRequest): RpcRes;
    mutate(req: SettingsMutateRequest): RpcRes;
  };
  readonly models: {
    list(req: NodeScopedRequest): RpcRes;
    listConfigurable(req: NodeScopedRequest): RpcRes;
    discover(req: ModelsDiscoverRequest): RpcRes;
    select(req: ModelsSelectRequest): RpcRes;
  };
  readonly credentials: {
    describe(req: CredentialsDescribeRequest): RpcRes;
    set(req: CredentialsSetRequest): RpcRes;
    unset(req: CredentialsUnsetRequest): RpcRes;
  };
  readonly permissions: { catalog(req: NodeScopedRequest): RpcRes };
  readonly mcp: { status(req: NodeScopedRequest): RpcRes };
  readonly acp: {
    enginesList(req: AcpEnginesListRequest): RpcRes;
    engineConnect(req: AcpEngineConnectRequest): RpcRes;
    engineDisconnect(req: AcpEngineDisconnectRequest): RpcRes;
    engineCustom(req: AcpEngineCustomRequest): RpcRes;
  };
  readonly workspace: {
    diff(req: WorkspaceDiffRequest): RpcRes;
    files(req: WorkspaceFilesRequest): RpcRes;
    readFile(req: WorkspaceReadFileRequest): RpcRes;
    writeFile(
      req: WorkspaceWriteFileRequest,
    ): Promise<IpcResult<WorkspaceFileWriteResponse>>;
    hostFiles(
      req: WorkspaceHostFilesRequest,
    ): Promise<IpcResult<HostFilesListResult>>;
    readHostFile(
      req: WorkspaceReadHostFileRequest,
    ): Promise<IpcResult<HostFileReadResult>>;
  };
  readonly terminal: {
    open(req: TerminalOpenRequest): RpcRes;
    list(req: TerminalListRequest): RpcRes;
    attach(req: TerminalAttachRequest): RpcRes;
    retain(req: TerminalRetainRequest): RpcRes;
    shells(req: TerminalShellsRequest): RpcRes;
    rename(req: TerminalRenameRequest): RpcRes;
    write(req: TerminalWriteRequest): RpcRes;
    resize(req: TerminalResizeRequest): RpcRes;
    close(req: TerminalCloseRequest): RpcRes;
  };
  readonly view: {
    getZoom(): Promise<IpcResult<ViewZoomPayload>>;
    setZoom(req: ViewZoomPayload): Promise<IpcResult<ViewZoomPayload>>;
    openExternal(
      req: ViewOpenExternalRequest,
    ): Promise<IpcResult<ViewOpenExternalResult>>;
  };
  readonly hosts: {
    hide(req: NodeScopedRequest): Promise<IpcResult<HostMutationResult>>;
    unhide(req: NodeScopedRequest): Promise<IpcResult<HostMutationResult>>;
    remove(req: NodeScopedRequest): Promise<IpcResult<HostMutationResult>>;
  };
  readonly cache: {
    readSession(
      req: CacheSessionKeyRequest,
    ): Promise<IpcResult<SessionHistoryCacheEntry | null>>;
    writeSession(
      entry: SessionHistoryCacheEntry,
    ): Promise<IpcResult<{ readonly written: boolean }>>;
    deleteSession(
      req: CacheSessionKeyRequest,
    ): Promise<IpcResult<{ readonly deleted: boolean }>>;
    clearHost(
      req: CacheClearHostRequest,
    ): Promise<IpcResult<{ readonly cleared: number }>>;
  };
  readonly drafts: {
    read(
      req: DraftKeyRequest,
    ): Promise<IpcResult<ComposerDraftEntry | null>>;
    write(
      req: ComposerDraftWriteRequest,
    ): Promise<IpcResult<{ readonly written: boolean }>>;
    delete(
      req: DraftKeyRequest,
    ): Promise<IpcResult<{ readonly deleted: boolean }>>;
    clearHost(
      req: DraftClearHostRequest,
    ): Promise<IpcResult<{ readonly cleared: number }>>;
  };
  readonly work: {
    digest(req: WorkDigestIpcRequest): Promise<IpcResult<WorkDigestIpcResponse>>;
    list(req: WorkListIpcRequest): Promise<IpcResult<WorkListIpcResponse>>;
    get(req: WorkGetIpcRequest): Promise<IpcResult<WorkDetailResponse>>;
    create(req: WorkCreateIpcRequest): Promise<IpcResult<WorkCreateResponse>>;
    update(req: WorkUpdateIpcRequest): Promise<IpcResult<WorkUpdateResponse>>;
    action(req: WorkActionIpcRequest): Promise<IpcResult<WorkActionResponse>>;
    graph(req: WorkGraphIpcRequest): Promise<IpcResult<WorkGraphIpcResponse>>;
    edge(req: WorkEdgeIpcRequest): Promise<IpcResult<WorkEdgeMutateResponse>>;
    artifactRead(
      req: WorkArtifactReadIpcRequest,
    ): Promise<IpcResult<WorkArtifactReadResponse>>;
    events(req: WorkEventsIpcRequest): Promise<IpcResult<WorkEventsIpcResponse>>;
    ask(req: WorkAskIpcRequest): Promise<IpcResult<WorkAskResponse>>;
    askStatus(
      req: WorkAskStatusIpcRequest,
    ): Promise<IpcResult<WorkAskStatusResponse>>;
    askPromote(
      req: WorkAskPromoteIpcRequest,
    ): Promise<IpcResult<WorkAskPromoteResponse>>;
    hygiene(req: WorkHygieneIpcRequest): Promise<IpcResult<WorkHygieneResponse>>;
    mount(req: WorkMountIpcRequest): Promise<IpcResult<WorkMountResponse>>;
    recall(req: WorkRecallIpcRequest): Promise<IpcResult<WorkRecallIpcResponse>>;
    lens(req: WorkLensIpcRequest): Promise<IpcResult<WorkLensIpcResponse>>;
    checkin(
      req: WorkCheckinIpcRequest,
    ): Promise<IpcResult<WorkLifeCheckInResponse>>;
    evolve(req: WorkEvolveIpcRequest): Promise<IpcResult<WorkEvolveResponse>>;
    bridge(
      req: WorkBridgeIpcRequest,
    ): Promise<IpcResult<WorkBridgeIpcResponse>>;
    bind(req: WorkBindIpcRequest): Promise<IpcResult<WorkSessionBindResponse>>;
    coordinator(
      req: WorkCoordinatorIpcRequest,
    ): Promise<IpcResult<WorkCoordinatorIpcResponse>>;
    packs(req: WorkPacksIpcRequest): Promise<IpcResult<WorkPacksIpcResponse>>;
    stream(req: WorkStreamIpcRequest): Promise<IpcResult<WorkStreamIpcResponse>>;
    dispatch(
      req: WorkDispatchIpcRequest,
    ): Promise<IpcResult<WorkDispatchResponse>>;
    autopilotGet(
      req: WorkAutopilotGetIpcRequest,
    ): Promise<IpcResult<WorkAutopilotIpcResponse>>;
    autopilotUpdate(
      req: WorkAutopilotUpdateIpcRequest,
    ): Promise<IpcResult<WorkAutopilotResponse>>;
    triage(req: WorkTriageIpcRequest): Promise<IpcResult<WorkTriageResponse>>;
    sidecarThreads(
      req: WorkSidecarThreadsIpcRequest,
    ): Promise<IpcResult<WorkSidecarThreadsIpcResponse>>;
    sidecarThreadGet(
      req: WorkSidecarThreadGetIpcRequest,
    ): Promise<IpcResult<SidecarThreadDetailResponse>>;
    sidecarThreadDelete(
      req: WorkSidecarThreadDeleteIpcRequest,
    ): Promise<IpcResult<SidecarThreadDeleteResponse>>;
    sidecarAsk(
      req: WorkSidecarAskIpcRequest,
    ): Promise<IpcResult<SidecarAskResponse>>;
    sidecarCancel(
      req: WorkSidecarCancelIpcRequest,
    ): Promise<IpcResult<SidecarCancelResponse>>;
    sidecarEvents(
      req: WorkSidecarEventsIpcRequest,
    ): Promise<IpcResult<WorkSidecarEventsIpcResponse>>;
    sidecarPromote(
      req: WorkSidecarPromoteIpcRequest,
    ): Promise<IpcResult<SidecarPromoteResponse>>;
  };
  readonly stream: {
    onBatch(listener: (batch: StreamEventBatch) => void): () => void;
  };
}
