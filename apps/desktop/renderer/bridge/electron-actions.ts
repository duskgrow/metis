import {
  normalizeWorkspaceDiff,
  normalizeWorkspaceFiles,
  normalizeWorkspaceFileText,
} from "./dsh-normalizers";
import { isAcpProvider, isAcpSessionId } from "./electron-acp";
import {
  applyPublicConfig,
  hydrateNodeModelsAndSettings,
} from "./electron-hydrate";
import {
  safeInvoke,
  type CoordinatorSnapshot,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { createElectronProviderActions } from "./electron-provider-actions";
import { formatUserError } from "./error-messages";
import { isDraftSessionId, writeClipboardText } from "./snapshot-utils";
import type { DesktopSnapshot, RendererBridge } from "./types";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const pathBase = (p: string): string =>
  p
    .replace(/[/\\]+$/, "")
    .split(/[/\\]/)
    .filter(Boolean)
    .pop() ?? p;

export interface ElectronActionDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly recordError: (
    res: ElectronIpcResult | undefined,
    fallback: string,
  ) => void;
  readonly applyCoordinator: (
    coord: CoordinatorSnapshot,
    hydrateNew?: boolean,
  ) => void;
  readonly hydrateAndSync: (nodeId: string) => Promise<void>;
  readonly refreshLiveState: () => Promise<void>;
}

export type ElectronExtraActions = Pick<
  RendererBridge,
  | "createWorkspace"
  | "selectModel"
  | "saveProviderConfig"
  | "saveCustomProvider"
  | "deleteCustomProvider"
  | "discoverProviderModels"
  | "browseRemoteDirectory"
  | "listExternalEngines"
  | "connectExternalEngine"
  | "disconnectExternalEngine"
  | "saveCustomExternalEngine"
  | "deleteCustomExternalEngine"
  | "refreshExternalQuota"
  | "updateSettingsNamespace"
  | "updateHubConfig"
  | "setZoomFactor"
  | "setThemePreference"
  | "setDefaultDensity"
  | "hideHost"
  | "unhideHost"
  | "removeHost"
  | "dismissError"
  | "getWorkspaceDiff"
  | "getWorkspaceFiles"
  | "readWorkspaceFile"
  | "reconnectHost"
  | "copyPublicKey"
>;

export function createElectronExtraActions(
  deps: ElectronActionDeps,
): ElectronExtraActions {
  const {
    api,
    state,
    emit,
    recordError,
    applyCoordinator,
    hydrateAndSync,
    refreshLiveState,
  } = deps;
  const providerActions = createElectronProviderActions({
    api,
    state,
    emit,
    recordError,
  });

  return {
    ...providerActions,
    async createWorkspace(nodeId, explicitPath) {
      let targetPath = explicitPath?.trim();
      if (!targetPath) {
        const picked = await safeInvoke(() =>
          api.workspaces?.pickDir({ nodeId }),
        );
        if (!picked?.ok) {
          recordError(picked, "选择工作区目录失败");
          return { ok: false };
        }
        const rec = isRec(picked.data) ? picked.data : null;
        targetPath =
          typeof picked.data === "string"
            ? picked.data.trim()
            : typeof rec?.path === "string"
              ? rec.path.trim()
              : undefined;
        if (!targetPath) return { ok: false };
      }
      const prevProjects = new Set(
        state.hosts.find((h) => h.id === nodeId)?.projects ?? [],
      );
      const res = await safeInvoke(() =>
        api.workspaces?.create({ nodeId, path: targetPath }),
      );
      if (!res?.ok) {
        recordError(res, "创建工作区失败");
        return { ok: false };
      }
      const resData = isRec(res.data) ? res.data : null;
      const wsObj =
        resData && isRec(resData.workspace) ? resData.workspace : resData;
      const workspaceId = str(wsObj?.workspaceId) ?? str(wsObj?.id);
      const cwd = str(wsObj?.path) ?? str(wsObj?.cwd) ?? targetPath;
      const rawTitle = str(wsObj?.title) ?? str(wsObj?.name);
      const created =
        typeof resData?.created === "boolean"
          ? resData.created
          : typeof wsObj?.created === "boolean"
            ? wsObj.created
            : undefined;

      await hydrateAndSync(nodeId);

      const host = state.hosts.find((h) => h.id === nodeId);
      const hostProjects = host?.projects ?? [];
      const baseName = cwd ? pathBase(cwd) : undefined;
      const matchedSession = state.sessions.find(
        (s) =>
          s.hostId === nodeId &&
          ((workspaceId !== undefined && s.workspaceId === workspaceId) ||
            (cwd !== undefined && s.cwd === cwd)),
      );
      const addedProject = hostProjects.find((p) => !prevProjects.has(p));
      const project =
        (rawTitle &&
        (hostProjects.length === 0 || hostProjects.includes(rawTitle))
          ? rawTitle
          : undefined) ??
        (baseName && hostProjects.includes(baseName) ? baseName : undefined) ??
        matchedSession?.project ??
        addedProject ??
        rawTitle ??
        baseName ??
        workspaceId;

      return {
        ok: true,
        ...(project ? { project } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(created !== undefined ? { created } : {}),
      };
    },
    async selectModel(nodeId, provider, model, reasoningEffort, sessionId) {
      const sid =
        sessionId ??
        state.activeSessionId ??
        state.draftSession?.id ??
        undefined;
      if (sid && state.draftSession?.id === sid) {
        state.activeProvider = provider;
        const modelChanged =
          state.draftSession.provider !== provider ||
          state.draftSession.model !== model;
        state.draftSession.provider = provider;
        state.draftSession.model = model;
        if (reasoningEffort) state.draftSession.effort = reasoningEffort;
        else if (modelChanged) state.draftSession.effort = undefined;
        if (reasoningEffort) {
          state.effortByModel[`${provider}/${model}`] = reasoningEffort;
          void safeInvoke(() =>
            api.config?.update({ effortByModel: state.effortByModel }),
          );
        }
        emit();
        return true;
      }
      if (isAcpProvider(provider)) {
        if (sid && isAcpSessionId(sid)) {
          if (model !== "default") {
            const r = await safeInvoke(() =>
              api.acp?.sessionConfig({
                nodeId,
                sessionId: sid,
                configId: "model",
                value: model,
              }),
            );
            if (r && !r.ok) {
              recordError(r, "切换外部引擎模型失败");
              return false;
            }
          }
          if (reasoningEffort) {
            const r = await safeInvoke(() =>
              api.acp?.sessionConfig({
                nodeId,
                sessionId: sid,
                configId: "thought_level",
                value: reasoningEffort,
              }),
            );
            if (r && !r.ok) {
              recordError(r, "切换思考强度失败");
              return false;
            }
          }
        }
        state.activeProvider = provider;
        const target = sid
          ? state.sessions.find((s) => s.id === sid)
          : undefined;
        if (target) {
          target.provider = provider;
          target.model = model;
          if (reasoningEffort) target.effort = reasoningEffort;
        }
        if (reasoningEffort) {
          state.effortByModel[`${provider}/${model}`] = reasoningEffort;
          void safeInvoke(() =>
            api.config?.update({ effortByModel: state.effortByModel }),
          );
        }
        emit();
        return true;
      }

      const res = await safeInvoke(() =>
        api.models?.select({
          nodeId,
          provider,
          model,
          reasoningEffort,
          sessionId: sid,
        }),
      );
      if (!res?.ok) {
        recordError(res, "切换模型失败");
        return false;
      }
      state.activeProvider = provider;
      const target = sid ? state.sessions.find((s) => s.id === sid) : undefined;
      if (target) {
        target.provider = provider;
        target.model = model;
        if (reasoningEffort) target.effort = reasoningEffort;
      }
      if (reasoningEffort) {
        state.effortByModel[`${provider}/${model}`] = reasoningEffort;
        void safeInvoke(() =>
          api.config?.update({ effortByModel: state.effortByModel }),
        );
      }
      emit();
      return true;
    },
    async updateSettingsNamespace(nodeId, namespace, values, expectedRevision) {
      const req: {
        nodeId: string;
        namespace: string;
        patch: Readonly<Record<string, unknown>>;
        expectedRevision?: number;
      } =
        expectedRevision !== undefined
          ? { nodeId, namespace, patch: values, expectedRevision }
          : { nodeId, namespace, patch: values };
      const res = await safeInvoke(() => api.settings?.update(req));
      if (!res?.ok) {
        recordError(res, "保存宿主设置失败");
        return;
      }
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
    },
    async updateHubConfig(patch) {
      const ipcPatch: Record<string, unknown> = {};
      if (patch.hubUrl !== undefined) ipcPatch.hubUrl = patch.hubUrl;
      if (patch.directNodes !== undefined) {
        ipcPatch.directNodes = patch.directNodes.map((n, i) => ({
          id: n.id ?? `direct-${i + 1}`,
          name: n.label,
          url: n.url,
        }));
      }
      const res = await safeInvoke(() => api.config?.update(ipcPatch));
      if (!res?.ok) {
        recordError(res, "更新 Hub 配置失败");
        return;
      }
      await refreshLiveState();
    },
    async setZoomFactor(zoom) {
      const res = await safeInvoke(() =>
        api.view?.setZoom({ zoomFactor: zoom }),
      );
      if (!res?.ok) {
        recordError(res, "调整缩放比例失败");
        return;
      }
      state.zoomFactor = res.data?.zoomFactor ?? zoom;
      emit();
    },
    async setThemePreference(theme) {
      const res = await safeInvoke(() => api.config?.update({ theme }));
      if (!res?.ok) {
        recordError(res, "保存主题偏好失败");
        return;
      }
      state.themePreference = theme;
      emit();
    },
    async setDefaultDensity(density) {
      const res = await safeInvoke(() =>
        api.config?.update({ defaultDensity: density }),
      );
      if (!res?.ok) {
        recordError(res, "保存阅读密度偏好失败");
        return;
      }
      state.defaultDensity = density;
      emit();
    },
    async hideHost(hostId) {
      const res = await safeInvoke(() => api.hosts?.hide({ nodeId: hostId }));
      if (!res?.ok || !res.data) {
        recordError(res, "隐藏宿主失败");
        return;
      }
      applyPublicConfig(state, res.data.config);
      applyCoordinator(res.data.snapshot, false);
    },
    async unhideHost(hostId) {
      const res = await safeInvoke(() => api.hosts?.unhide({ nodeId: hostId }));
      if (!res?.ok || !res.data) {
        recordError(res, "恢复显示宿主失败");
        return;
      }
      applyPublicConfig(state, res.data.config);
      applyCoordinator(res.data.snapshot, false);
      await hydrateAndSync(hostId);
    },
    async removeHost(hostId) {
      const res = await safeInvoke(() => api.hosts?.remove({ nodeId: hostId }));
      if (!res?.ok || !res.data) {
        recordError(res, "移除宿主失败");
        return;
      }
      applyPublicConfig(state, res.data.config);
      for (const s of state.sessions) {
        if (s.hostId === hostId) {
          delete state.pendingApprovalsBySession[s.id];
          delete state.pendingQuestionsBySession[s.id];
        }
      }
      state.sessions = state.sessions.filter((s) => s.hostId !== hostId);
      if (state.draftSession?.hostId === hostId) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      if (
        state.activeSessionId &&
        !state.sessions.some((s) => s.id === state.activeSessionId)
      ) {
        state.activeSessionId =
          state.sessions.find((s) => !s.archived)?.id ?? null;
      }
      applyCoordinator(res.data.snapshot, false);
    },
    dismissError() {
      state.lastError = null;
      emit();
    },
    async getWorkspaceDiff(nodeId, _workspaceId, opts) {
      const rawSid =
        opts?.sessionId ??
        (opts?.cwd ? undefined : (state.activeSessionId ?? undefined));
      const sid = rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const mode =
        opts?.mode ?? (opts?.seq !== undefined ? "turn" : "working-tree");
      const req = {
        nodeId,
        ...(sid ? { sessionId: sid } : {}),
        ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        seq: opts?.seq,
        mode,
        path: opts?.path,
        oldPath: opts?.oldPath,
        summaryOnly: opts?.summaryOnly,
        fileIndex: opts?.fileIndex,
      };
      const res = await safeInvoke(() => api.workspace?.diff(req));
      if (!res?.ok)
        throw new Error(
          res?.error ? formatUserError(res.error) : "获取工作区变更失败",
        );
      return normalizeWorkspaceDiff(res.data);
    },
    async getWorkspaceFiles(nodeId, dir, sessionId) {
      const rawSid = sessionId ?? state.activeSessionId ?? undefined;
      const sid = rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const trimmed =
        typeof dir === "string" ? dir.trim().replace(/^\/+|\/+$/g, "") : "";
      const relDir = !trimmed || trimmed === "." ? "" : trimmed;
      const res = await safeInvoke(() =>
        api.workspace?.files({ nodeId, sessionId: sid, dir: relDir }),
      );
      if (!res?.ok) throw new Error(formatUserError(res?.error));
      return normalizeWorkspaceFiles(res.data);
    },
    async readWorkspaceFile(nodeId, path, sessionId) {
      const rawSid = sessionId ?? state.activeSessionId ?? undefined;
      const sid = rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const res = await safeInvoke(() =>
        api.workspace?.readFile({ nodeId, sessionId: sid, path }),
      );
      if (!res?.ok) throw new Error(formatUserError(res?.error));
      return normalizeWorkspaceFileText(res.data);
    },
    async reconnectHost(hostId) {
      const res = await safeInvoke(() => api.nodes?.refresh());
      if (res?.ok && res.data) applyCoordinator(res.data, false);
      if (api.reloadNode) await api.reloadNode(hostId).catch(() => undefined);
      await hydrateAndSync(hostId);
    },
    async copyPublicKey() {
      if (api.copyPublicKey) {
        await api.copyPublicKey().catch(() => undefined);
        return true;
      }
      if (state.publicKeyPem) return writeClipboardText(state.publicKeyPem);
      return false;
    },
  };
}
