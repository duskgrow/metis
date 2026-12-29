import type {
  FastModelConfigResponse,
  FastModelConfigUpdateRequest,
  FastSlotsRequest,
  FastSlotsResponse,
  MetisDirenvMode,
  MetisEnvSettingsResponse,
  MetisGlobalPermissionBaseline,
  MetisOnAskPolicy,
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
} from "@metis/protocol";
import type {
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
  HostPermissionMode,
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
  MetisElicitationAction,
  MetisPromptContentPart,
  MetisPromptResourceLink,
  SlashCommandExecuteResult,
  SlashCommandListResponse,
} from "@metis/protocol/runtime";
import type {
  CapabilityPackId,
  SidecarAskRequest,
  SidecarAskResponse,
  SidecarCancelRequest,
  SidecarCancelResponse,
  SidecarEventsQuery,
  SidecarEventsResponse,
  SidecarPromoteRequest,
  SidecarPromoteResponse,
  SidecarThreadDeleteRequest,
  SidecarThreadDeleteResponse,
  SidecarThreadDetailResponse,
  SidecarThreadQuery,
  SidecarThreadsQuery,
  SidecarThreadsResponse,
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
  WorkAutopilotUpdateRequest,
  WorkBridgeQuery,
  WorkBridgeResponse,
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
  WorkEdgeMutateRequest,
  WorkEdgeMutateResponse,
  WorkEventsQuery,
  WorkEventsResponse,
  WorkEvolveRequest,
  WorkEvolveResponse,
  WorkGraphQuery,
  WorkGraphResponse,
  WorkHygieneRequest,
  WorkHygieneResponse,
  WorkItemQuery,
  WorkLensQuery,
  WorkLensResponse,
  WorkLifeCheckInRequest,
  WorkLifeCheckInResponse,
  WorkListQuery,
  WorkListResponse,
  WorkMountRequest,
  WorkMountResponse,
  WorkPacksResponse,
  WorkRecallQuery,
  WorkRecallResponse,
  WorkSessionBindRequest,
  WorkSessionBindResponse,
  WorkStreamQuery,
  WorkStreamResponse,
  WorkTriageRequest,
  WorkTriageResponse,
  WorkUpdateRequest,
  WorkUpdateResponse,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResponse,
} from "@metis/protocol/work";
import type {
  ApprovalDecision,
  HostStatus,
  ReadingDensity,
  SshNodeConnectRequest,
  ThemePreference,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
} from "./types";

export interface ElectronIpcResult<T = unknown> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly code?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ElectronStreamEvent {
  readonly type: string;
  readonly nodeId?: string;
  readonly sessionId?: string;
  readonly terminalId?: string;
  readonly timestamp: number;
  readonly payload: unknown;
}

export interface ElectronStreamBatch {
  readonly seq: number;
  readonly flushedAt: number;
  readonly events: readonly ElectronStreamEvent[];
}

export interface CoordinatorNode {
  readonly id: string;
  readonly name: string;
  readonly kind: "local-private" | "hub" | "direct";
  readonly platform?: string;
  readonly status: string;
  readonly tags?: readonly string[];
  readonly baseUrl?: string;
  readonly detail?: string;
  readonly pendingApprovals?: number;
}

export interface CoordinatorSnapshot {
  readonly deviceId: string;
  readonly deviceLabel?: string;
  readonly publicKeyPem: string;
  readonly hubUrl?: string;
  readonly hubConnected: boolean;
  readonly hubError?: string;
  readonly activeNodeId?: string;
  readonly nodes: readonly CoordinatorNode[];
}

export interface ElectronPublicConfig {
  readonly version?: 1;
  readonly deviceId?: string;
  readonly deviceLabel?: string;
  readonly hubUrl?: string;
  readonly publicKeyPem?: string;
  readonly directNodes?: readonly {
    readonly id: string;
    readonly name: string;
    readonly url: string;
  }[];
  readonly enableLocalPrivate?: boolean;
  readonly lastActiveNodeId?: string;
  readonly zoomFactor?: number;
  readonly theme?: ThemePreference;
  readonly defaultDensity?: ReadingDensity;
  readonly hiddenNodeIds?: readonly string[];
  readonly effortByModel?: Readonly<Record<string, string>>;
}

export interface ElectronHostMutationResult {
  readonly config: ElectronPublicConfig;
  readonly snapshot: CoordinatorSnapshot;
}

export interface SubagentSessionRef {
  readonly parentSessionId: string;
  readonly mode?: "one-shot" | "continuable" | "unknown";
}

export interface WorkspaceDiffRequest {
  readonly nodeId: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly path?: string;
  readonly oldPath?: string;
  readonly seq?: number;
  readonly mode?: "working-tree" | "turn";
  readonly summaryOnly?: boolean;
  readonly fileIndex?: number;
}

export interface ElectronSessionCacheWatermark {
  readonly lastSeq?: number;
  readonly asOfSeq?: number;
  readonly updatedAtMs?: number;
}

export interface ElectronSessionCacheEntry {
  readonly schemaVersion: number;
  readonly hostId: string;
  readonly sessionId: string;
  readonly protocol: "dsh" | "acp";
  readonly watermark: ElectronSessionCacheWatermark;
  readonly tailMsgId?: string;
  readonly messages: readonly unknown[];
  readonly cachedAtMs: number;
}

export interface ElectronSessionCacheApi {
  readSession(req: {
    readonly hostId: string;
    readonly sessionId: string;
  }): RpcRes<ElectronSessionCacheEntry | null>;
  writeSession(
    entry: ElectronSessionCacheEntry,
  ): RpcRes<{ readonly written: boolean }>;
  deleteSession(req: {
    readonly hostId: string;
    readonly sessionId: string;
  }): RpcRes<{ readonly deleted: boolean }>;
  clearHost(req: {
    readonly hostId: string;
  }): RpcRes<{ readonly cleared: number }>;
}

type RpcRes<T = unknown> = Promise<ElectronIpcResult<T>>;

export interface ElectronDesktopApi {
  readonly workbench?: { snapshot(): RpcRes<CoordinatorSnapshot> };
  readonly nodes?: {
    refresh(): RpcRes<CoordinatorSnapshot>;
    reconnect?(nodeId: string): RpcRes<CoordinatorSnapshot>;
  };
  readonly ssh?: {
    connect(req: SshNodeConnectRequest): RpcRes<{
      readonly nodeId: string;
      readonly action: "reuse" | "recover" | "bootstrap";
      readonly endpoint: string;
      readonly config: ElectronPublicConfig;
      readonly snapshot: CoordinatorSnapshot;
    }>;
  };
  readonly config?: {
    get(): RpcRes<ElectronPublicConfig>;
    update(patch: Record<string, unknown>): RpcRes<ElectronPublicConfig>;
  };
  readonly workspaces?: {
    list(req: { nodeId: string }): RpcRes;
    create(req: {
      nodeId: string;
      path?: string;
      cwd?: string;
      name?: string;
      title?: string;
    }): RpcRes;
    pickDir(req: {
      nodeId: string;
      defaultPath?: string;
      dir?: string;
      title?: string;
    }): RpcRes;
    pickFile?(req: {
      nodeId: string;
      defaultPath?: string;
      title?: string;
    }): RpcRes<{ readonly path: string | null }>;
    browseDir?(req: { nodeId: string; path?: string }): RpcRes;
    openPath?(localPath: string): RpcRes<{ readonly path: string }>;
    delete?(req: {
      nodeId?: string;
      workspaceId: string;
    }): RpcRes<{ deleted?: boolean; workspaceId?: string }>;
    checkPaths?(req: { nodeId?: string; paths: readonly string[] }): RpcRes<{
      results: Record<
        string,
        {
          exists: boolean;
          isDirectory: boolean;
          isGitRepo: boolean;
          isWorktree: boolean;
          branch: string;
        }
      >;
    }>;
    gitStatus?(req: {
      nodeId?: string;
      sessionId?: string;
      cwd?: string;
      mode?: "head" | "full";
      includeBranches?: boolean;
    }): RpcRes<WorkspaceGitStatus>;
    gitCheckout?(req: {
      nodeId?: string;
      cwd: string;
      branch: string;
      create?: boolean;
      baseRef?: string;
    }): RpcRes<WorkspaceGitStatus>;
    gitWorktreeCreate?(req: {
      nodeId?: string;
      cwd: string;
      baseRef?: string;
      branchName?: string;
      existingBranch?: string;
    }): RpcRes<{
      ok: boolean;
      worktreePath: string;
      branch: string;
      baseRef?: string;
      repoRoot: string;
      git?: WorkspaceGitStatus;
    }>;
    gitWorktrees?(req: {
      nodeId?: string;
      cwd: string;
      includeStatus?: boolean;
      refresh?: boolean;
    }): RpcRes<{
      repoRoot: string;
      managedRoot: string;
      worktrees: readonly WorkspaceGitWorktreeEntry[];
      refreshedAt: number;
    }>;
    gitWorktreeRemove?(req: {
      nodeId?: string;
      cwd?: string;
      worktreePath: string;
      force?: boolean;
      deleteBranch?: boolean;
      allowExternal?: boolean;
    }): RpcRes<{
      ok: boolean;
      removedPath: string;
      repoRoot?: string;
      branch?: string;
      branchDeleted?: boolean;
      branchDeleteError?: string;
      dirtyCount?: number;
    }>;
  };
  readonly sessions?: {
    list(req: { nodeId: string }): RpcRes;
    create(req: {
      nodeId: string;
      title?: string;
      cwd?: string;
      workspaceId?: string;
      sessionId?: string;
      workId?: string;
      provider?: string;
      engineId?: string;
      model?: string;
      reasoningEffort?: string;
      permissionMode?: HostPermissionMode;
      roleId?: string;
      onAsk?: MetisOnAskPolicy;
      agentPreset?: string;
      additionalDirectories?: readonly string[];
      mcpServerNames?: readonly string[];
      mcpServers?: readonly unknown[];
      isWorktree?: boolean;
      mainRepoRoot?: string;
      branch?: string;
    }): RpcRes<HostCreateSessionResponse | Record<string, unknown>>;
    rename(req: { nodeId: string; sessionId: string; title: string }): RpcRes;
    archive(req: {
      nodeId?: string;
      sessionId: string;
      stopActivity?: boolean;
      force?: boolean;
    }): RpcRes;
    restore(req: { nodeId?: string; sessionId: string }): RpcRes;
    delete?(req: {
      nodeId?: string;
      sessionId: string;
      force?: boolean;
    }): RpcRes;
    pin(req: { nodeId: string; sessionId: string; pinned: boolean }): RpcRes;
    fork(req: {
      nodeId: string;
      sessionId: string;
      atSeq?: number;
      cursorId?: string;
      messageId?: string;
      title?: string;
    }): RpcRes;
    stop(req: {
      nodeId: string;
      sessionId: string;
      isSubagent?: boolean;
    }): RpcRes;
    follow(req: {
      nodeId: string;
      sessionId: string;
      subagent?: SubagentSessionRef;
    }): RpcRes;
    unfollow(req: { nodeId: string; sessionId: string }): RpcRes;
    reorder(req: {
      nodeId: string;
      sessionId: string;
      workspaceId: string;
      beforeSessionId?: string;
    }): RpcRes;
    updateQueue?(req: {
      nodeId: string;
      sessionId: string;
      itemId: string;
      action:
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
    }): RpcRes;
    setPermission?(req: {
      nodeId: string;
      sessionId: string;
      mode: "plan" | "default" | "auto-edit" | "full-access";
    }): RpcRes;
    getAttachment?(
      req:
        | {
            nodeId: string;
            sessionId: string;
            engine?: "dsh" | "acp";
            attachment: {
              attachmentId: string;
              mediaType?: string;
              bytes?: number;
              width?: number;
              height?: number;
              name?: string;
              originalDimensions?: { width: number; height: number };
            };
          }
        | {
            nodeId: string;
            sessionId: string;
            engine?: "dsh" | "acp";
            attachmentId: string;
            mediaType?: string;
            bytes?: number;
            width?: number;
            height?: number;
            name?: string;
            originalWidth?: number;
            originalHeight?: number;
            originalDimensions?: { width: number; height: number };
          },
    ): RpcRes<{
      readonly ok?: true;
      readonly attachment: {
        readonly attachmentId?: string;
        readonly mediaType?: string;
        readonly bytes?: number;
        readonly width?: number;
        readonly height?: number;
        readonly name?: string;
        readonly originalDimensions?: {
          readonly width: number;
          readonly height: number;
        };
      };
      readonly data: string;
    }>;
  };
  readonly commands?: {
    list(req: {
      nodeId: string;
      sessionId?: string;
      provider?: string;
      cwd?: string;
    }): RpcRes<SlashCommandListResponse>;
    execute(req: {
      nodeId: string;
      sessionId: string;
      line: string;
    }): RpcRes<SlashCommandExecuteResult>;
  };
  readonly runtime?: {
    engines(req: { nodeId: string }): RpcRes<HostEnginesListResponse>;
    quotas?(req: { nodeId: string }): RpcRes<HostQuotasResponse>;
    quotaRefresh?(req: {
      nodeId: string;
      sourceKey?: string;
      mode?: "manual" | "auto";
    }): RpcRes<HostQuotasResponse>;
    mcpCatalog?(req: { nodeId: string }): RpcRes<HostMcpCatalogResponse>;
    setEngineMcpDefaults?(req: {
      nodeId: string;
      engineId: string;
      serverNames: readonly string[];
    }): RpcRes<HostEngineMcpDefaultsResponse>;
    engineAuthStatus?(req: {
      nodeId: string;
      engineId: string;
      refresh?: boolean;
    }): RpcRes<HostEngineAuthStatusResponse>;
    engineAuthenticate?(req: {
      nodeId: string;
      engineId: string;
      methodId: string;
    }): RpcRes<HostEngineAuthenticateResponse>;
    engineLogout?(req: {
      nodeId: string;
      engineId: string;
    }): RpcRes<HostEngineLogoutResponse>;
    authTerminalPoll?(req: {
      nodeId: string;
      loginSessionId: string;
      afterSeq?: number;
    }): RpcRes<HostAuthTerminalResponse>;
    authTerminalWrite?(req: {
      nodeId: string;
      loginSessionId: string;
      input: string;
    }): RpcRes<HostAuthTerminalResponse>;
    authTerminalCancel?(req: {
      nodeId: string;
      loginSessionId: string;
    }): RpcRes<HostAuthTerminalResponse>;
    sessions?(req: {
      nodeId: string;
      includeSidecar?: boolean;
      afterCatalogSeq?: number;
      waitMs?: number;
    }): RpcRes<HostSessionsListResponse>;
    sessionEvents(req: {
      nodeId: string;
      sessionId: string;
      sinceSeq?: number;
      limit?: number;
      waitMs?: number;
      includeMeta?: boolean;
      metaVersion?: string;
    }): RpcRes<HostSessionEventsResponse>;
    sessionConfig?(req: {
      nodeId: string;
      sessionId: string;
      provider?: string;
      model?: string;
      reasoningEffort?: string;
      configId?: string;
      value?: string | boolean;
    }): RpcRes<HostSessionConfigResponse>;
    sessionQuestion?(req: {
      nodeId: string;
      sessionId: string;
      requestId: string;
      action?: MetisElicitationAction;
      content?: Readonly<Record<string, unknown>>;
      answers?: Readonly<Record<string, unknown>>;
    }): RpcRes<HostSessionQuestionReplyResponse>;
    sessionFork?(req: {
      nodeId: string;
      sessionId: string;
      cursorId?: string;
      atSeq?: number;
      allowMigration?: boolean;
      title?: string;
      cwd?: string;
      additionalDirectories?: readonly string[];
      mcpServerNames?: readonly string[];
      mcpServers?: readonly unknown[];
    }): RpcRes<HostSessionForkResponse>;
    sessionRewind?(req: {
      nodeId: string;
      sessionId: string;
      cursorId?: string;
      messageId?: string;
    }): RpcRes<HostSessionRewindResponse>;
    sessionArtifactsList?(req: {
      nodeId: string;
      sessionId: string;
    }): RpcRes<HostSessionArtifactsResponse>;
    sessionArtifactRead?(req: {
      nodeId: string;
      sessionId: string;
      artifactId?: string;
      relativePath?: string;
    }): RpcRes<HostSessionArtifactReadResponse>;
    rolesList?(req: {
      nodeId: string;
    }): RpcRes<{
      readonly roles: readonly MetisRoleSpec[];
      readonly supported?: boolean;
    }>;
    roleGet?(req: {
      nodeId: string;
      id: string;
    }): RpcRes<{ readonly role: MetisRoleSpec; readonly markdown: string }>;
    roleSave?(req: {
      nodeId: string;
      spec?: MetisRoleSpec;
      patch?: MetisRoleOverridePatch;
      markdown?: string;
    }): RpcRes<{ readonly role: MetisRoleSpec; readonly markdown: string }>;
    roleDelete?(req: {
      nodeId: string;
      id: string;
    }): RpcRes<{
      readonly deleted: true;
      readonly id: string;
      readonly revertedToBuiltin: boolean;
    }>;
    skillsList?(req: {
      nodeId: string;
      cwd?: string;
      roleId?: string;
      includeDisabled?: boolean;
    }): RpcRes<RuntimeSkillsListResponse & { readonly supported?: boolean }>;
    skillGet?(req: {
      nodeId: string;
      name: string;
      cwd?: string;
    }): RpcRes<RuntimeSkillGetResponse>;
    skillMutate?(
      req: { readonly nodeId: string } & RuntimeSkillMutateRequest,
    ): RpcRes<RuntimeSkillMutateResponse>;
    skillDelete?(req: {
      nodeId: string;
      name: string;
      cwd?: string;
    }): RpcRes<RuntimeSkillDeleteResponse>;
    skillInstall?(
      req: { readonly nodeId: string } & (
        | RuntimeSkillInstallPreviewRequest
        | RuntimeSkillInstallApplyRequest
      ),
    ): RpcRes<
      RuntimeSkillInstallPreviewResponse | RuntimeSkillInstallApplyResponse
    >;
    skillCheckUpdates?(
      req: { readonly nodeId: string } & RuntimeSkillCheckUpdatesRequest,
    ): RpcRes<
      RuntimeSkillCheckUpdatesResponse & { readonly supported?: boolean }
    >;
    skillUpdate?(
      req: { readonly nodeId: string } & (
        | RuntimeSkillUpdatePreviewRequest
        | RuntimeSkillUpdateApplyRequest
      ),
    ): RpcRes<
      RuntimeSkillUpdatePreviewResponse | RuntimeSkillUpdateApplyResponse
    >;
    skillDiscoverLocal?(
      req: { readonly nodeId: string } & RuntimeSkillDiscoverLocalRequest,
    ): RpcRes<
      RuntimeSkillDiscoverLocalResponse & { readonly supported?: boolean }
    >;
    skillAudit?(
      req: { readonly nodeId: string } & RuntimeSkillAuditRequest,
    ): RpcRes<RuntimeSkillAuditResponse>;
    permissionsGet?(req: {
      nodeId: string;
    }): RpcRes<{
      readonly baseline: MetisGlobalPermissionBaseline;
      readonly supported?: boolean;
    }>;
    permissionsSave?(req: {
      nodeId: string;
      baseline: MetisGlobalPermissionBaseline;
    }): RpcRes<{ readonly baseline: MetisGlobalPermissionBaseline }>;
    envSettingsGet?(req: {
      nodeId: string;
      cwd?: string;
    }): RpcRes<MetisEnvSettingsResponse & { readonly supported?: boolean }>;
    envSettingsSave?(req: {
      nodeId: string;
      patch?: MetisUpdateEnvSettingsRequest;
      shell?: MetisShellSetting;
      direnv?: { readonly enabled?: MetisDirenvMode };
      cwd?: string;
    }): RpcRes<MetisEnvSettingsResponse>;
    getDefaultModel?(req: {
      nodeId: string;
    }): RpcRes<HostDefaultModelResponse & { readonly supported?: boolean }>;
    saveDefaultModel?(
      req: { readonly nodeId: string } & HostDefaultModelUpdateRequest,
    ): RpcRes<HostDefaultModelResponse>;
    getFastModel?(req: {
      nodeId: string;
    }): RpcRes<FastModelConfigResponse & { readonly supported?: boolean }>;
    saveFastModel?(
      req: {
        readonly nodeId: string;
        readonly config?: FastModelConfigUpdateRequest;
      } & FastModelConfigUpdateRequest,
    ): RpcRes<FastModelConfigResponse>;
    suggestFastSlots?(
      req: { readonly nodeId: string } & FastSlotsRequest,
    ): RpcRes<FastSlotsResponse>;
    sessionGrantsList?(req: {
      nodeId: string;
      sessionId: string;
    }): RpcRes<{
      readonly sessionId: string;
      readonly grants: readonly MetisSessionGrant[];
      readonly supported?: boolean;
    }>;
    sessionGrantAdd?(req: {
      nodeId: string;
      sessionId: string;
      grant: Omit<MetisSessionGrant, "id" | "createdAt"> & {
        readonly id?: string;
        readonly createdAt?: string;
      };
    }): RpcRes<{
      readonly sessionId: string;
      readonly grant: MetisSessionGrant;
      readonly grants: readonly MetisSessionGrant[];
    }>;
    sessionGrantRevoke?(req: {
      nodeId: string;
      sessionId: string;
      grantId?: string;
    }): RpcRes<{
      readonly sessionId: string;
      readonly revoked: boolean;
      readonly grants: readonly MetisSessionGrant[];
      readonly supported?: boolean;
    }>;
  };
  readonly chat?: {
    history(req: {
      nodeId: string;
      sessionId: string;
      cursor?: string;
      limit?: number;
      maxMessages?: number;
      subagent?: SubagentSessionRef;
    }): RpcRes;
    send(req: {
      nodeId: string;
      sessionId: string;
      text?: string;
      attachments?: readonly unknown[];
      resourceLinks?: readonly MetisPromptResourceLink[];
      contentParts?: readonly MetisPromptContentPart[];
      mode?: HostPromptDeliveryMode;
      requestId?: string;
      idempotencyKey?: string;
      isSubagent?: boolean;
      subagentMode?: "one-shot" | "continuable" | "external" | "unknown";
      clientTimeZone?: string;
      async?: boolean;
    }): RpcRes;
    steer(req: {
      nodeId: string;
      sessionId: string;
      text?: string;
      attachments?: readonly unknown[];
      resourceLinks?: readonly MetisPromptResourceLink[];
      contentParts?: readonly MetisPromptContentPart[];
      requestId?: string;
      isSubagent?: boolean;
      subagentMode?: "one-shot" | "continuable" | "external" | "unknown";
      clientTimeZone?: string;
    }): RpcRes;
    queue(req: {
      nodeId: string;
      sessionId: string;
      text?: string;
      attachments?: readonly unknown[];
      resourceLinks?: readonly MetisPromptResourceLink[];
      contentParts?: readonly MetisPromptContentPart[];
      requestId?: string;
      isSubagent?: boolean;
      subagentMode?: "one-shot" | "continuable" | "external" | "unknown";
      clientTimeZone?: string;
    }): RpcRes;
    abort(req: {
      nodeId: string;
      sessionId: string;
      isSubagent?: boolean;
    }): RpcRes;
    exportMarkdown(req: { nodeId: string; sessionId: string }): RpcRes;
    uploadFile?(req: {
      nodeId: string;
      sessionId?: string;
      agentId?: string;
      data: string;
      name?: string;
    }): RpcRes<{
      readonly receiptId: string;
      readonly file: {
        readonly attachmentId: string;
        readonly name?: string;
        readonly bytes: number;
      };
    }>;
  };
  readonly attention?: {
    respondApproval(req: {
      nodeId?: string;
      sessionId: string;
      approvalId?: string;
      requestId?: string;
      decision:
        | "allow_once"
        | "allow_session"
        | "reject"
        | "cancel"
        | "allow"
        | "deny"
        | "approve"
        | "always";
      optionId?: string;
      rememberSession?: boolean;
      reason?: string;
    }): RpcRes;
    respondQuestion(req: {
      nodeId: string;
      sessionId: string;
      questionId: string;
      answer: unknown;
    }): RpcRes;
  };
  readonly settings?: {
    describe(req: { nodeId: string }): RpcRes;
    update(req: {
      nodeId: string;
      namespace?: string;
      patch: Readonly<Record<string, unknown>>;
    }): RpcRes;
    mutate(req: {
      nodeId: string;
      namespace: string;
      ops: readonly unknown[];
      expectedRevision?: number;
    }): RpcRes;
  };
  readonly models?: {
    list(req: { nodeId: string }): RpcRes;
    listConfigurable(req: { nodeId: string }): RpcRes;
    discover(req: {
      nodeId: string;
      settingsNs: string;
      provider?: string;
      baseURL?: string;
      api?: string;
      apiKey?: string;
    }): RpcRes;
    select(req: {
      nodeId: string;
      sessionId?: string;
      provider?: string;
      model?: string;
      reasoningEffort?: string;
      configId?: string;
      value?: string;
    }): RpcRes;
  };
  readonly credentials?: {
    describe(req: { nodeId: string; refs: readonly string[] }): RpcRes;
    set(req: { nodeId: string; ref: string; value: string }): RpcRes;
    unset(req: { nodeId: string; ref: string }): RpcRes;
  };
  readonly permissions?: { catalog(req: { nodeId: string }): RpcRes };
  readonly mcp?: { status(req: { nodeId: string }): RpcRes };
  readonly acp?: {
    enginesList(req: { nodeId: string; probe?: boolean }): RpcRes;
    engineConnect(req: {
      nodeId: string;
      driverId: string;
      commandOverride?: string;
    }): RpcRes;
    engineDisconnect(req: { nodeId: string; driverId: string }): RpcRes;
    engineCustom(req: {
      nodeId: string;
      action?: "save" | "delete";
      id?: string;
      driverId?: string;
      displayName?: string;
      command?: string;
      args?: readonly string[] | string;
    }): RpcRes;
  };
  readonly workspace?: {
    diff(req: WorkspaceDiffRequest): RpcRes;
    files(req: {
      nodeId: string;
      sessionId?: string;
      cwd?: string;
      dir?: string;
      includeExternalSymlinks?: boolean;
      recursive?: boolean;
      query?: string;
      limit?: number;
      filesOnly?: boolean;
    }): RpcRes;
    readFile(req: {
      nodeId: string;
      sessionId?: string;
      cwd?: string;
      path: string;
      offset?: number;
      limit?: number;
      startLine?: number;
      endLine?: number;
      includeMedia?: boolean;
    }): RpcRes;
    hostFiles?(req: { nodeId: string; dir?: string }): RpcRes;
    readHostFile?(req: {
      nodeId: string;
      path: string;
      cwd?: string;
      startLine?: number;
      endLine?: number;
      includeMedia?: boolean;
    }): RpcRes;
    writeFile?(
      req: { readonly nodeId: string } & WorkspaceFileWriteRequest,
    ): RpcRes<WorkspaceFileWriteResponse>;
  };
  readonly terminal?: {
    open(req: {
      nodeId: string;
      sessionId?: string;
      cwd?: string;
      cols?: number;
      rows?: number;
    }): RpcRes;
    write(req: { nodeId: string; terminalId: string; data: string }): RpcRes;
    resize(req: {
      nodeId: string;
      terminalId: string;
      cols: number;
      rows: number;
    }): RpcRes;
    close(req: { nodeId: string; terminalId: string }): RpcRes;
  };
  readonly view?: {
    getZoom(): RpcRes<{ readonly zoomFactor: number }>;
    setZoom(req: {
      zoomFactor: number;
    }): RpcRes<{ readonly zoomFactor: number }>;
    openExternal?(req: { url: string }): RpcRes<{ readonly url: string }>;
  };
  readonly hosts?: {
    hide(req: { nodeId: string }): RpcRes<ElectronHostMutationResult>;
    unhide(req: { nodeId: string }): RpcRes<ElectronHostMutationResult>;
    remove(req: { nodeId: string }): RpcRes<ElectronHostMutationResult>;
  };
  readonly cache?: ElectronSessionCacheApi;
  readonly work?: {
    digest(
      req: { readonly nodeId: string } & WorkDigestQuery,
    ): RpcRes<WorkDigestResponse & { readonly supported?: boolean; readonly reason?: string }>;
    list(
      req: { readonly nodeId: string } & WorkListQuery,
    ): RpcRes<WorkListResponse & { readonly supported?: boolean; readonly reason?: string }>;
    get(
      req: { readonly nodeId: string } & WorkItemQuery,
    ): RpcRes<WorkDetailResponse>;
    create(
      req: { readonly nodeId: string } & WorkCreateRequest,
    ): RpcRes<WorkCreateResponse>;
    update(
      req: { readonly nodeId: string } & WorkUpdateRequest,
    ): RpcRes<WorkUpdateResponse>;
    action(
      req: { readonly nodeId: string } & WorkActionRequest,
    ): RpcRes<WorkActionResponse>;
    graph(
      req: { readonly nodeId: string } & WorkGraphQuery,
    ): RpcRes<WorkGraphResponse & { readonly supported?: boolean; readonly reason?: string }>;
    edge(
      req: { readonly nodeId: string } & WorkEdgeMutateRequest,
    ): RpcRes<WorkEdgeMutateResponse>;
    artifactRead(
      req: { readonly nodeId: string } & WorkArtifactReadQuery,
    ): RpcRes<WorkArtifactReadResponse>;
    events(
      req: { readonly nodeId: string } & WorkEventsQuery,
    ): RpcRes<WorkEventsResponse & { readonly supported?: boolean; readonly reason?: string }>;
    ask(
      req: { readonly nodeId: string } & WorkAskRequest,
    ): RpcRes<WorkAskResponse>;
    askStatus(
      req: { readonly nodeId: string } & WorkAskStatusQuery,
    ): RpcRes<WorkAskStatusResponse>;
    askPromote(
      req: { readonly nodeId: string } & WorkAskPromoteRequest,
    ): RpcRes<WorkAskPromoteResponse>;
    hygiene(
      req: { readonly nodeId: string } & WorkHygieneRequest,
    ): RpcRes<WorkHygieneResponse>;
    mount(
      req: { readonly nodeId: string } & WorkMountRequest,
    ): RpcRes<WorkMountResponse>;
    recall(
      req: { readonly nodeId: string } & WorkRecallQuery,
    ): RpcRes<WorkRecallResponse & { readonly supported?: boolean; readonly reason?: string }>;
    lens?(
      req: { readonly nodeId: string } & WorkLensQuery,
    ): RpcRes<WorkLensResponse & { readonly supported?: boolean; readonly reason?: string }>;
    checkin?(
      req: { readonly nodeId: string } & WorkLifeCheckInRequest,
    ): RpcRes<WorkLifeCheckInResponse>;
    evolve?(
      req: { readonly nodeId: string } & WorkEvolveRequest,
    ): RpcRes<WorkEvolveResponse>;
    bridge?(
      req: { readonly nodeId: string } & WorkBridgeQuery,
    ): RpcRes<
      WorkBridgeResponse & { readonly supported?: boolean; readonly reason?: string }
    >;
    bind?(
      req: { readonly nodeId: string } & WorkSessionBindRequest,
    ): RpcRes<WorkSessionBindResponse>;
    coordinator?(
      req: {
        readonly nodeId: string;
        readonly op?: "get" | "set";
      } & WorkCoordinatorQuery &
        Partial<WorkCoordinatorRequest>,
    ): RpcRes<
      WorkCoordinatorResponse & {
        readonly supported?: boolean;
        readonly reason?: string;
      }
    >;
    packs?(req: {
      readonly nodeId: string;
      readonly op?: "list" | "mutate";
      readonly action?: "install" | "uninstall";
      readonly packId?: CapabilityPackId;
    }): RpcRes<
      WorkPacksResponse & { readonly supported?: boolean; readonly reason?: string }
    >;
    stream?(
      req: { readonly nodeId: string } & WorkStreamQuery,
    ): RpcRes<
      WorkStreamResponse & { readonly supported?: boolean; readonly reason?: string }
    >;
    dispatch?(
      req: { readonly nodeId: string } & WorkDispatchRequest,
    ): RpcRes<WorkDispatchResponse>;
    autopilotGet?(req: {
      readonly nodeId: string;
    }): RpcRes<
      WorkAutopilotResponse & { readonly supported?: boolean; readonly reason?: string }
    >;
    autopilotUpdate?(
      req: { readonly nodeId: string } & WorkAutopilotUpdateRequest,
    ): RpcRes<WorkAutopilotResponse>;
    triage?(
      req: { readonly nodeId: string } & WorkTriageRequest,
    ): RpcRes<WorkTriageResponse>;
    sidecarThreads?(
      req: { readonly nodeId: string } & SidecarThreadsQuery,
    ): RpcRes<
      SidecarThreadsResponse & {
        readonly supported?: boolean;
        readonly reason?: string;
      }
    >;
    sidecarThreadGet?(
      req: { readonly nodeId: string } & SidecarThreadQuery,
    ): RpcRes<SidecarThreadDetailResponse>;
    sidecarThreadDelete?(
      req: { readonly nodeId: string } & SidecarThreadDeleteRequest,
    ): RpcRes<SidecarThreadDeleteResponse>;
    sidecarAsk?(
      req: { readonly nodeId: string } & SidecarAskRequest,
    ): RpcRes<SidecarAskResponse>;
    sidecarCancel?(
      req: { readonly nodeId: string } & SidecarCancelRequest,
    ): RpcRes<SidecarCancelResponse>;
    sidecarEvents?(
      req: { readonly nodeId: string } & SidecarEventsQuery,
    ): RpcRes<
      SidecarEventsResponse & {
        readonly supported?: boolean;
        readonly reason?: string;
      }
    >;
    sidecarPromote?(
      req: { readonly nodeId: string } & SidecarPromoteRequest,
    ): RpcRes<SidecarPromoteResponse>;
  };
  readonly stream?: {
    onBatch(listener: (batch: ElectronStreamBatch) => void): () => void;
  };
  readonly onStreamBatch?: (
    listener: (batch: ElectronStreamBatch) => void,
  ) => () => void;
  readonly copyPublicKey?: () => Promise<unknown>;
}

export function mapHostStatus(raw: string): HostStatus {
  if (raw === "online" || raw === "connected") return "online";
  if (raw === "starting") return "starting";
  if (raw === "connecting") return "connecting";
  if (raw === "reconnecting") return "reconnecting";
  if (raw === "degraded") return "degraded";
  return "offline";
}

export function mapApprovalDecision(
  decision: ApprovalDecision,
): "approve" | "always" | "deny" {
  if (decision === "allow_session") return "always";
  if (decision === "allow_once") return "approve";
  return "deny";
}

export function isNotConnected(res: ElectronIpcResult | undefined): boolean {
  return (
    !res ||
    (!res.ok && (res.error === "not_connected" || res.code === "NOT_CONNECTED"))
  );
}

export async function safeInvoke<T>(
  call: () => Promise<ElectronIpcResult<T>> | undefined,
): Promise<ElectronIpcResult<T> | undefined> {
  try {
    return await call();
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: "IPC_THROW",
    };
  }
}
