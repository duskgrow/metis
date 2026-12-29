import type {
    IpcResult,
    MetisDesktopBridge,
    MetisIpcChannels,
    StreamEventBatch,
} from "./ipc-contract.js";

interface ElectronPreloadModule {
    readonly contextBridge: {
        exposeInMainWorld(apiKey: string, api: unknown): void;
    };
    readonly ipcRenderer: {
        invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
        on(
            channel: string,
            listener: (_event: unknown, ...args: unknown[]) => void,
        ): void;
        removeListener(
            channel: string,
            listener: (_event: unknown, ...args: unknown[]) => void,
        ): void;
    };
}

// Keep channel literals inline (type-checked against `MetisIpcChannels`) so this
// preload script emits zero relative `require()` calls and runs under `sandbox: true`.
const CHANNELS: MetisIpcChannels = {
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
};

const { contextBridge, ipcRenderer } =
    require("electron") as ElectronPreloadModule;

const desktopPlatform =
    typeof process !== "undefined" && typeof process.platform === "string"
        ? process.platform
        : "";

interface PreloadDocumentLike {
    readonly documentElement?: {
        readonly dataset: Record<string, string | undefined>;
    } | null;
    addEventListener?(
        type: string,
        listener: () => void,
        options?: { readonly once?: boolean },
    ): void;
}

function applyPlatformDataset(): void {
    if (!desktopPlatform) return;
    const doc = (globalThis as { readonly document?: PreloadDocumentLike })
        .document;
    if (!doc) return;
    const apply = (): void => {
        if (doc.documentElement) {
            doc.documentElement.dataset.platform = desktopPlatform;
        }
    };
    if (doc.documentElement) {
        apply();
    } else {
        doc.addEventListener?.("readystatechange", apply, { once: true });
        doc.addEventListener?.("DOMContentLoaded", apply, { once: true });
    }
}

applyPlatformDataset();

function call<T = unknown>(
    channel: string,
    payload?: unknown,
): Promise<IpcResult<T>> {
    return payload === undefined
        ? ipcRenderer.invoke<IpcResult<T>>(channel)
        : ipcRenderer.invoke<IpcResult<T>>(channel, payload);
}

const api: MetisDesktopBridge = {
    platform: desktopPlatform,
    workbench: { snapshot: () => call(CHANNELS.workbenchSnapshot) },
    nodes: {
        refresh: () => call(CHANNELS.nodesRefresh),
        reconnect: (nodeId) => call(CHANNELS.nodesReconnect, { nodeId }),
    },
    ssh: { connect: (req) => call(CHANNELS.sshNodeConnect, req) },
    config: {
        get: () => call(CHANNELS.configGet),
        update: (patch) => call(CHANNELS.configUpdate, patch),
    },
    workspaces: {
        list: (req) => call(CHANNELS.workspacesList, req),
        create: (req) => call(CHANNELS.workspacesCreate, req),
        delete: (req) => call(CHANNELS.workspacesDelete, req),
        checkPaths: (req) => call(CHANNELS.workspacesCheckPaths, req),
        gitStatus: (req) => call(CHANNELS.workspaceGit, req),
        gitCheckout: (req) => call(CHANNELS.workspaceGitCheckout, req),
        gitWorktreeCreate: (req) =>
            call(CHANNELS.workspaceGitWorktreeCreate, req),
        gitWorktrees: (req) => call(CHANNELS.workspaceGitWorktrees, req),
        gitWorktreeRemove: (req) =>
            call(CHANNELS.workspaceGitWorktreeRemove, req),
        pickDir: (req) => call(CHANNELS.workspacesPickDir, req),
        pickFile: (req) => call(CHANNELS.workspacesPickFile, req),
        browseDir: (req) => call(CHANNELS.workspacesBrowseDir, req),
        openPath: (localPath) => call(CHANNELS.workspacesOpenPath, localPath),
    },
    sessions: {
        list: (req) => call(CHANNELS.sessionsList, req),
        create: (req) => call(CHANNELS.sessionsCreate, req),
        rename: (req) => call(CHANNELS.sessionsRename, req),
        archive: (req) => call(CHANNELS.sessionsArchive, req),
        restore: (req) => call(CHANNELS.sessionsRestore, req),
        delete: (req) => call(CHANNELS.sessionsDelete, req),
        pin: (req) => call(CHANNELS.sessionsPin, req),
        fork: (req) => call(CHANNELS.sessionsFork, req),
        stop: (req) => call(CHANNELS.sessionsStop, req),
        follow: (req) => call(CHANNELS.sessionsFollow, req),
        unfollow: (req) => call(CHANNELS.sessionsUnfollow, req),
        reorder: (req) => call(CHANNELS.sessionsReorder, req),
        updateQueue: (req) => call(CHANNELS.sessionsUpdateQueue, req),
        setPermission: (req) => call(CHANNELS.sessionsSetPermission, req),
        getAttachment: (req) => call(CHANNELS.sessionsAttachment, req),
    },
    commands: {
        list: (req) => call(CHANNELS.commandsList, req),
        execute: (req) => call(CHANNELS.commandsExecute, req),
    },
    runtime: {
        engines: (req) => call(CHANNELS.runtimeEngines, req),
        quotas: (req) => call(CHANNELS.runtimeQuotas, req),
        quotaRefresh: (req) => call(CHANNELS.runtimeQuotaRefresh, req),
        mcpCatalog: (req) => call(CHANNELS.runtimeMcpCatalog, req),
        setEngineMcpDefaults: (req) =>
            call(CHANNELS.runtimeSetEngineMcpDefaults, req),
        engineAuthStatus: (req) => call(CHANNELS.runtimeEngineAuthStatus, req),
        engineAuthenticate: (req) =>
            call(CHANNELS.runtimeEngineAuthenticate, req),
        engineLogout: (req) => call(CHANNELS.runtimeEngineLogout, req),
        authTerminalPoll: (req) => call(CHANNELS.runtimeAuthTerminalPoll, req),
        authTerminalWrite: (req) =>
            call(CHANNELS.runtimeAuthTerminalWrite, req),
        authTerminalCancel: (req) =>
            call(CHANNELS.runtimeAuthTerminalCancel, req),
        sessions: (req) => call(CHANNELS.runtimeSessions, req),
        sessionEvents: (req) => call(CHANNELS.runtimeSessionEvents, req),
        sessionConfig: (req) => call(CHANNELS.runtimeSessionConfig, req),
        sessionQuestion: (req) => call(CHANNELS.runtimeSessionQuestion, req),
        sessionFork: (req) => call(CHANNELS.runtimeSessionFork, req),
        sessionRewind: (req) => call(CHANNELS.runtimeSessionRewind, req),
        sessionArtifactsList: (req) =>
            call(CHANNELS.runtimeSessionArtifactsList, req),
        sessionArtifactRead: (req) =>
            call(CHANNELS.runtimeSessionArtifactRead, req),
        rolesList: (req) => call(CHANNELS.runtimeRolesList, req),
        roleGet: (req) => call(CHANNELS.runtimeRoleGet, req),
        roleSave: (req) => call(CHANNELS.runtimeRoleSave, req),
        roleDelete: (req) => call(CHANNELS.runtimeRoleDelete, req),
        skillsList: (req) => call(CHANNELS.runtimeSkillsList, req),
        skillGet: (req) => call(CHANNELS.runtimeSkillGet, req),
        skillMutate: (req) => call(CHANNELS.runtimeSkillMutate, req),
        skillDelete: (req) => call(CHANNELS.runtimeSkillDelete, req),
        skillInstall: (req) => call(CHANNELS.runtimeSkillInstall, req),
        skillCheckUpdates: (req) =>
            call(CHANNELS.runtimeSkillCheckUpdates, req),
        skillUpdate: (req) => call(CHANNELS.runtimeSkillUpdate, req),
        skillDiscoverLocal: (req) =>
            call(CHANNELS.runtimeSkillDiscoverLocal, req),
        skillAudit: (req) => call(CHANNELS.runtimeSkillAudit, req),
        permissionsGet: (req) => call(CHANNELS.runtimePermissionsGet, req),
        permissionsSave: (req) => call(CHANNELS.runtimePermissionsSave, req),
        envSettingsGet: (req) => call(CHANNELS.runtimeEnvSettingsGet, req),
        envSettingsSave: (req) => call(CHANNELS.runtimeEnvSettingsSave, req),
        getDefaultModel: (req) => call(CHANNELS.runtimeGetDefaultModel, req),
        saveDefaultModel: (req) => call(CHANNELS.runtimeSaveDefaultModel, req),
        getFastModel: (req) => call(CHANNELS.runtimeGetFastModel, req),
        saveFastModel: (req) => call(CHANNELS.runtimeSaveFastModel, req),
        suggestFastSlots: (req) => call(CHANNELS.runtimeSuggestFastSlots, req),
        sessionGrantsList: (req) =>
            call(CHANNELS.runtimeSessionGrantsList, req),
        sessionGrantAdd: (req) => call(CHANNELS.runtimeSessionGrantAdd, req),
        sessionGrantRevoke: (req) =>
            call(CHANNELS.runtimeSessionGrantRevoke, req),
    },
    chat: {
        history: (req) => call(CHANNELS.chatHistory, req),
        send: (req) => call(CHANNELS.chatSend, req),
        steer: (req) => call(CHANNELS.chatSteer, req),
        queue: (req) => call(CHANNELS.chatQueue, req),
        abort: (req) => call(CHANNELS.chatAbort, req),
        exportMarkdown: (req) => call(CHANNELS.chatExportMarkdown, req),
        uploadFile: (req) => call(CHANNELS.chatUploadFile, req),
    },
    attention: {
        respondApproval: (req) => call(CHANNELS.attentionRespondApproval, req),
        respondQuestion: (req) => call(CHANNELS.attentionRespondQuestion, req),
    },
    settings: {
        describe: (req) => call(CHANNELS.settingsDescribe, req),
        update: (req) => call(CHANNELS.settingsUpdate, req),
        mutate: (req) => call(CHANNELS.settingsMutate, req),
    },
    models: {
        list: (req) => call(CHANNELS.modelsList, req),
        listConfigurable: (req) => call(CHANNELS.modelsListConfigurable, req),
        discover: (req) => call(CHANNELS.modelsDiscover, req),
        select: (req) => call(CHANNELS.modelsSelect, req),
    },
    credentials: {
        describe: (req) => call(CHANNELS.credentialsDescribe, req),
        set: (req) => call(CHANNELS.credentialsSet, req),
        unset: (req) => call(CHANNELS.credentialsUnset, req),
    },
    permissions: { catalog: (req) => call(CHANNELS.permissionsCatalog, req) },
    mcp: { status: (req) => call(CHANNELS.mcpStatus, req) },
    acp: {
        enginesList: (req) => call(CHANNELS.acpEnginesList, req),
        engineConnect: (req) => call(CHANNELS.acpEngineConnect, req),
        engineDisconnect: (req) => call(CHANNELS.acpEngineDisconnect, req),
        engineCustom: (req) => call(CHANNELS.acpEngineCustom, req),
    },
    workspace: {
        diff: (req) => call(CHANNELS.workspaceDiff, req),
        files: (req) => call(CHANNELS.workspaceFiles, req),
        readFile: (req) => call(CHANNELS.workspaceReadFile, req),
        writeFile: (req) => call(CHANNELS.workspaceWriteFile, req),
        hostFiles: (req) => call(CHANNELS.workspaceHostFiles, req),
        readHostFile: (req) => call(CHANNELS.workspaceReadHostFile, req),
    },
    terminal: {
        open: (req) => call(CHANNELS.terminalOpen, req),
        list: (req) => call(CHANNELS.terminalList, req),
        attach: (req) => call(CHANNELS.terminalAttach, req),
        retain: (req) => call(CHANNELS.terminalRetain, req),
        shells: (req) => call(CHANNELS.terminalShells, req),
        rename: (req) => call(CHANNELS.terminalRename, req),
        write: (req) => call(CHANNELS.terminalWrite, req),
        resize: (req) => call(CHANNELS.terminalResize, req),
        close: (req) => call(CHANNELS.terminalClose, req),
    },
    view: {
        getZoom: () => call(CHANNELS.viewGetZoom),
        setZoom: (req) => call(CHANNELS.viewSetZoom, req),
        openExternal: (req) => call(CHANNELS.viewOpenExternal, req),
    },
    hosts: {
        hide: (req) => call(CHANNELS.hostsHide, req),
        unhide: (req) => call(CHANNELS.hostsUnhide, req),
        remove: (req) => call(CHANNELS.hostsRemove, req),
    },
    cache: {
        readSession: (req) => call(CHANNELS.cacheReadSession, req),
        writeSession: (entry) => call(CHANNELS.cacheWriteSession, entry),
        deleteSession: (req) => call(CHANNELS.cacheDeleteSession, req),
        clearHost: (req) => call(CHANNELS.cacheClearHost, req),
    },
    drafts: {
        read: (req) => call(CHANNELS.draftsRead, req),
        write: (req) => call(CHANNELS.draftsWrite, req),
        delete: (req) => call(CHANNELS.draftsDelete, req),
        clearHost: (req) => call(CHANNELS.draftsClearHost, req),
    },
    work: {
        digest: (req) => call(CHANNELS.workDigest, req),
        list: (req) => call(CHANNELS.workList, req),
        get: (req) => call(CHANNELS.workGet, req),
        create: (req) => call(CHANNELS.workCreate, req),
        update: (req) => call(CHANNELS.workUpdate, req),
        action: (req) => call(CHANNELS.workAction, req),
        graph: (req) => call(CHANNELS.workGraph, req),
        edge: (req) => call(CHANNELS.workEdge, req),
        artifactRead: (req) => call(CHANNELS.workArtifactRead, req),
        events: (req) => call(CHANNELS.workEvents, req),
        ask: (req) => call(CHANNELS.workAsk, req),
        askStatus: (req) => call(CHANNELS.workAskStatus, req),
        askPromote: (req) => call(CHANNELS.workAskPromote, req),
        hygiene: (req) => call(CHANNELS.workHygiene, req),
        mount: (req) => call(CHANNELS.workMount, req),
        recall: (req) => call(CHANNELS.workRecall, req),
        lens: (req) => call(CHANNELS.workLens, req),
        checkin: (req) => call(CHANNELS.workCheckin, req),
        evolve: (req) => call(CHANNELS.workEvolve, req),
        bridge: (req) => call(CHANNELS.workBridge, req),
        bind: (req) => call(CHANNELS.workBind, req),
        coordinator: (req) => call(CHANNELS.workCoordinator, req),
        packs: (req) => call(CHANNELS.workPacks, req),
        stream: (req) => call(CHANNELS.workStream, req),
        dispatch: (req) => call(CHANNELS.workDispatch, req),
        autopilotGet: (req) => call(CHANNELS.workAutopilotGet, req),
        autopilotUpdate: (req) => call(CHANNELS.workAutopilotUpdate, req),
        triage: (req) => call(CHANNELS.workTriage, req),
        sidecarThreads: (req) => call(CHANNELS.workSidecarThreads, req),
        sidecarThreadGet: (req) => call(CHANNELS.workSidecarThreadGet, req),
        sidecarThreadDelete: (req) => call(CHANNELS.workSidecarThreadDelete, req),
        sidecarAsk: (req) => call(CHANNELS.workSidecarAsk, req),
        sidecarCancel: (req) => call(CHANNELS.workSidecarCancel, req),
        sidecarEvents: (req) => call(CHANNELS.workSidecarEvents, req),
        sidecarPromote: (req) => call(CHANNELS.workSidecarPromote, req),
    },
    stream: {
        onBatch: (listener) => {
            const wrapped = (_event: unknown, batch: unknown): void => {
                listener(batch as StreamEventBatch);
            };
            ipcRenderer.on(CHANNELS.streamBatch, wrapped);
            return () => {
                ipcRenderer.removeListener(CHANNELS.streamBatch, wrapped);
            };
        },
    },
};

contextBridge.exposeInMainWorld("metisDesktop", api);
