import type {
  DesktopDensity,
  DesktopDirectNodeConfig,
  DesktopTheme,
} from "./config-store.js";
import type { DesktopNodeItem, DesktopSnapshot } from "./coordinator.js";

export const METIS_IPC_CHANNELS = {
  workbenchSnapshot: "metis:workbench:snapshot",
  nodesRefresh: "metis:nodes:refresh",
  configGet: "metis:config:get",
  configUpdate: "metis:config:update",

  workspacesList: "metis:workspaces:list",
  workspacesCreate: "metis:workspaces:create",
  workspacesPickDir: "metis:workspaces:pickDir",
  workspacesBrowseDir: "metis:workspaces:browseDir",
  workspacesOpenPath: "metis:workspaces:openPath",

  sessionsList: "metis:sessions:list",
  sessionsCreate: "metis:sessions:create",
  sessionsRename: "metis:sessions:rename",
  sessionsArchive: "metis:sessions:archive",
  sessionsRestore: "metis:sessions:restore",
  sessionsPin: "metis:sessions:pin",
  sessionsFork: "metis:sessions:fork",
  sessionsStop: "metis:sessions:stop",
  sessionsFollow: "metis:sessions:follow",
  sessionsUnfollow: "metis:sessions:unfollow",
  sessionsReorder: "metis:sessions:reorder",
  sessionsUpdateQueue: "metis:sessions:updateQueue",

  chatHistory: "metis:chat:history",
  chatSend: "metis:chat:send",
  chatSteer: "metis:chat:steer",
  chatQueue: "metis:chat:queue",
  chatAbort: "metis:chat:abort",
  chatExportMarkdown: "metis:chat:exportMarkdown",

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
  acpQuota: "metis:acp:quota",
  acpSessionsList: "metis:acp:sessionsList",
  acpSessionCreate: "metis:acp:sessionCreate",
  acpSessionEvents: "metis:acp:sessionEvents",
  acpSessionPrompt: "metis:acp:sessionPrompt",
  acpSessionConfig: "metis:acp:sessionConfig",
  acpSessionCancel: "metis:acp:sessionCancel",
  acpSessionPermission: "metis:acp:sessionPermission",
  acpSessionClose: "metis:acp:sessionClose",

  workspaceDiff: "metis:workspace:diff",
  workspaceFiles: "metis:workspace:files",
  workspaceReadFile: "metis:workspace:readFile",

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
  hostsHide: "metis:hosts:hide",
  hostsUnhide: "metis:hosts:unhide",
  hostsRemove: "metis:hosts:remove",

  streamBatch: "metis:stream:batch",
} as const;

export type MetisIpcChannels = typeof METIS_IPC_CHANNELS;
export type MetisIpcChannel = MetisIpcChannels[keyof MetisIpcChannels];

export type IpcResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly code?: string };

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
  readonly defaultDensity?: DesktopDensity;
  readonly hiddenNodeIds?: readonly string[];
  readonly effortByModel?: Readonly<Record<string, string>>;
}

export interface ViewZoomPayload {
  readonly zoomFactor: number;
}
export interface WorkspaceOpenPathResult {
  readonly path: string;
}
export interface HostMutationResult {
  readonly config: DesktopPublicConfig;
  readonly snapshot: DesktopPublicSnapshot;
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
export interface WorkspacePickDirRequest extends NodeScopedRequest {
  readonly defaultPath?: string;
  readonly dir?: string;
  readonly title?: string;
}
export interface WorkspaceBrowseDirRequest extends NodeScopedRequest {
  readonly path?: string;
}
export interface SessionCreateRequest extends NodeScopedRequest {
  readonly title?: string;
  readonly cwd?: string;
  readonly workspaceId?: string;
  readonly model?: string;
}
export interface SessionRenameRequest extends SessionScopedRequest {
  readonly title: string;
}
export interface SessionPinRequest extends SessionScopedRequest {
  readonly pinned: boolean;
}
export interface SessionForkRequest extends SessionScopedRequest {
  readonly atSeq?: number;
  readonly messageId?: string;
  readonly title?: string;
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
    };
export interface SessionUpdateQueueRequest extends SessionScopedRequest {
  readonly itemId: string;
  readonly action: SessionQueueAction;
}
export interface ChatHistoryRequest extends SessionScopedRequest {
  readonly cursor?: string;
  readonly limit?: number;
}
export interface ChatMessageRequest extends SessionScopedRequest {
  readonly text: string;
  readonly attachments?: readonly unknown[];
}
export interface ApprovalResponseRequest extends SessionScopedRequest {
  readonly approvalId: string;
  readonly decision: "approve" | "deny" | "always";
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
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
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
export interface WorkspaceDiffRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly path?: string;
  readonly oldPath?: string;
  readonly seq?: number;
  readonly mode?: "working-tree" | "turn";
  readonly summaryOnly?: boolean;
  readonly fileIndex?: number;
}
export interface WorkspaceFilesRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly dir?: string;
}
export interface WorkspaceReadFileRequest extends NodeScopedRequest {
  readonly sessionId?: string;
  readonly path: string;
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
export interface AcpQuotaRequest extends NodeScopedRequest {
  readonly driverId?: string;
}
export interface AcpSessionCreateRequest extends NodeScopedRequest {
  readonly driverId: string;
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServers?: readonly unknown[];
}
export interface AcpSessionEventsRequest extends SessionScopedRequest {
  readonly sinceSeq?: number;
}
export interface AcpSessionPromptRequest extends SessionScopedRequest {
  readonly text?: string;
  readonly blocks?: readonly unknown[];
  readonly idempotencyKey?: string;
  readonly async?: boolean;
}
export interface AcpSessionConfigRequest extends SessionScopedRequest {
  readonly configId: string;
  readonly value: string;
}
export interface AcpSessionPermissionRequest extends SessionScopedRequest {
  readonly requestId: string;
  readonly optionId?: string;
  readonly cancel?: boolean;
}

export interface MetisDesktopBridge {
  readonly platform: string;
  readonly workbench: { snapshot(): Promise<IpcResult<DesktopPublicSnapshot>> };
  readonly nodes: { refresh(): Promise<IpcResult<DesktopPublicSnapshot>> };
  readonly config: {
    get(): Promise<IpcResult<DesktopPublicConfig>>;
    update(patch: DesktopConfigPatch): Promise<IpcResult<DesktopPublicConfig>>;
  };
  readonly workspaces: {
    list(req: NodeScopedRequest): RpcRes;
    create(req: WorkspaceCreateRequest): RpcRes;
    pickDir(req: WorkspacePickDirRequest): RpcRes;
    browseDir(req: WorkspaceBrowseDirRequest): RpcRes;
    openPath(localPath: string): Promise<IpcResult<WorkspaceOpenPathResult>>;
  };
  readonly sessions: {
    list(req: NodeScopedRequest): RpcRes;
    create(req: SessionCreateRequest): RpcRes;
    rename(req: SessionRenameRequest): RpcRes;
    archive(req: SessionScopedRequest): RpcRes;
    restore(req: SessionScopedRequest): RpcRes;
    pin(req: SessionPinRequest): RpcRes;
    fork(req: SessionForkRequest): RpcRes;
    stop(req: SessionScopedRequest): RpcRes;
    follow(req: SessionScopedRequest): RpcRes;
    unfollow(req: SessionScopedRequest): RpcRes;
    reorder(req: SessionReorderRequest): RpcRes;
    updateQueue(req: SessionUpdateQueueRequest): RpcRes;
  };
  readonly chat: {
    history(req: ChatHistoryRequest): RpcRes;
    send(req: ChatMessageRequest): RpcRes;
    steer(req: ChatMessageRequest): RpcRes;
    queue(req: ChatMessageRequest): RpcRes;
    abort(req: SessionScopedRequest): RpcRes;
    exportMarkdown(req: SessionScopedRequest): RpcRes;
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
    quota(req: AcpQuotaRequest): RpcRes;
    sessionsList(req: NodeScopedRequest): RpcRes;
    sessionCreate(req: AcpSessionCreateRequest): RpcRes;
    sessionEvents(req: AcpSessionEventsRequest): RpcRes;
    sessionPrompt(req: AcpSessionPromptRequest): RpcRes;
    sessionConfig(req: AcpSessionConfigRequest): RpcRes;
    sessionCancel(req: SessionScopedRequest): RpcRes;
    sessionPermission(req: AcpSessionPermissionRequest): RpcRes;
    sessionClose(req: SessionScopedRequest): RpcRes;
  };
  readonly workspace: {
    diff(req: WorkspaceDiffRequest): RpcRes;
    files(req: WorkspaceFilesRequest): RpcRes;
    readFile(req: WorkspaceReadFileRequest): RpcRes;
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
  };
  readonly hosts: {
    hide(req: NodeScopedRequest): Promise<IpcResult<HostMutationResult>>;
    unhide(req: NodeScopedRequest): Promise<IpcResult<HostMutationResult>>;
    remove(req: NodeScopedRequest): Promise<IpcResult<HostMutationResult>>;
  };
  readonly stream: {
    onBatch(listener: (batch: StreamEventBatch) => void): () => void;
  };
}
