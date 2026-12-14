import { createMockProviderActions } from "./mock-provider-actions";
import { buildNodeSettingsSchemas } from "./mock-settings";
import {
  getMockWorkspaceDiff,
  getMockWorkspaceFiles,
  readMockWorkspaceFile,
} from "./mock-workspace";
import {
  formatSessionMarkdown,
  nextSeqFor,
  recomputeHostCounts,
  writeClipboardText,
} from "./snapshot-utils";
import type {
  ApprovalDecision,
  AuditReceipt,
  DesktopSnapshot,
  HostNode,
  RendererBridge,
  SessionItem,
} from "./types";

export {
  formatSessionMarkdown,
  nextSeqFor,
  recomputeHostCounts,
  writeClipboardText,
};

export const APPROVAL_LABEL: Record<ApprovalDecision, string> = {
  allow_once: "批准本次执行 (allow_once)",
  allow_session: "本会话内允许 (allow_session)",
  deny: "已拒绝执行 (deny)",
};

export function buildNewSession(
  id: string,
  host: HostNode,
  workspaceId: string,
): SessionItem {
  return {
    id,
    title: `${workspaceId} 新会话`,
    hostId: host.id,
    hostName: host.name,
    isRemote: !host.isLocal,
    project: workspaceId,
    cwd: host.isLocal ? `~/project/${workspaceId}` : `/srv/${workspaceId}`,
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    permissionPreset: "default",
    effort: "high",
    telemetry: {
      hostName: host.name,
      branch: "main",
      mcpConnected: 2,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 4,
      contextTokens: "5.1k / 200k",
    },
  };
}

export function appendReceiptMessage(
  state: DesktopSnapshot,
  sessionId: string,
  id: string,
  content: string,
  receipt: AuditReceipt,
): void {
  const list = state.messagesBySession[sessionId] ?? [];
  list.push({
    id,
    seq: nextSeqFor(list),
    role: "assistant",
    timestamp: "刚刚",
    content,
    receipt,
  });
  state.messagesBySession[sessionId] = list;
}

export type MockExtraActions = Pick<
  RendererBridge,
  | "createWorkspace"
  | "selectModel"
  | "saveProviderConfig"
  | "saveCustomProvider"
  | "deleteCustomProvider"
  | "discoverProviderModels"
  | "browseRemoteDirectory"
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

export function createMockExtraActions(
  state: DesktopSnapshot,
  emit: () => void,
): MockExtraActions {
  return {
    ...createMockProviderActions(state, emit),
    async createWorkspace(nodeId, path) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return { ok: false };
      const trimmedPath = path?.trim();
      const name =
        trimmedPath?.split(/[/\\]/).filter(Boolean).pop() ||
        `workspace-${host.projects.length + 1}`;
      const existed = host.projects.includes(name);
      if (!existed) host.projects.push(name);
      const cwd =
        trimmedPath || (host.isLocal ? `~/project/${name}` : `/srv/${name}`);
      emit();
      return {
        ok: true,
        project: name,
        workspaceId: name,
        cwd,
        created: !existed,
      };
    },
    async selectModel(_nodeId, provider, model, reasoningEffort, sessionId) {
      state.activeProvider = provider;
      const sid = sessionId ?? state.activeSessionId ?? state.draftSession?.id;
      const target =
        (sid && state.draftSession?.id === sid
          ? state.draftSession
          : undefined) ??
        (sid ? state.sessions.find((s) => s.id === sid) : undefined);
      if (target) {
        const modelChanged =
          target.provider !== provider || target.model !== model;
        target.provider = provider;
        target.model = model;
        if (reasoningEffort) target.effort = reasoningEffort;
        else if (modelChanged) target.effort = undefined;
      }
      if (reasoningEffort)
        state.effortByModel[`${provider}/${model}`] = reasoningEffort;
      emit();
      return true;
    },
    async saveProviderConfig(nodeId, input) {
      const list = state.providersByNode[nodeId] ?? [];
      state.providersByNode[nodeId] = list.map((p) => {
        if (
          p.settingsNs !== input.settingsNs ||
          p.settingsPath.join(".") !== input.settingsPath.join(".")
        )
          return p;
        const hasKey = input.unsetApiKey
          ? false
          : input.apiKey
            ? true
            : p.hasKey;
        return {
          ...p,
          hasKey,
          baseURL:
            input.baseURL !== undefined
              ? input.baseURL.trim() || undefined
              : p.baseURL,
        };
      });
      const cat = state.modelCatalogByNode[nodeId] ?? [];
      const provKey = state.providersByNode[nodeId]?.find(
        (p) =>
          p.settingsNs === input.settingsNs &&
          p.settingsPath.join(".") === input.settingsPath.join("."),
      );
      if (provKey) {
        state.modelCatalogByNode[nodeId] = cat.map((m) =>
          m.provider === provKey.provider
            ? { ...m, configured: provKey.hasKey }
            : m,
        );
      }
      emit();
      return { ok: true };
    },
    async updateSettingsNamespace(
      nodeId,
      namespace,
      values,
      _expectedRevision,
    ) {
      const list =
        state.settingsByNode[nodeId] ?? buildNodeSettingsSchemas(nodeId);
      const target = list.find((s) => s.namespace === namespace);
      if (target) {
        target.values = { ...target.values, ...structuredClone(values) };
        target.revision = (target.revision ?? 0) + 1;
      }
      state.settingsByNode[nodeId] = list;
      emit();
    },
    async updateHubConfig(patch) {
      if (patch.hubUrl !== undefined) {
        state.hubUrl = patch.hubUrl.trim();
        state.hubConnected = Boolean(state.hubUrl);
      }
      if (patch.directNodes !== undefined) {
        state.directNodes = patch.directNodes.map((n, i) => ({
          id: n.id ?? `direct-${i + 1}`,
          label: n.label,
          url: n.url,
        }));
      }
      emit();
    },
    async setZoomFactor(zoom) {
      state.zoomFactor = Math.min(
        2,
        Math.max(0.75, Math.round(zoom * 100) / 100),
      );
      emit();
    },
    async setThemePreference(theme) {
      state.themePreference = theme;
      emit();
    },
    async setDefaultDensity(density) {
      state.defaultDensity = density;
      emit();
    },
    async hideHost(hostId) {
      if (!state.hiddenHostIds.includes(hostId))
        state.hiddenHostIds.push(hostId);
      const host = state.hosts.find((h) => h.id === hostId);
      if (host) host.lifecycle = "hidden";
      emit();
    },
    async unhideHost(hostId) {
      state.hiddenHostIds = state.hiddenHostIds.filter((id) => id !== hostId);
      const host = state.hosts.find((h) => h.id === hostId);
      if (host) host.lifecycle = "active";
      emit();
    },
    async removeHost(hostId) {
      state.hosts = state.hosts.filter((h) => h.id !== hostId);
      state.hiddenHostIds = state.hiddenHostIds.filter((id) => id !== hostId);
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
      emit();
    },
    dismissError() {
      state.lastError = null;
      emit();
    },
    async getWorkspaceDiff(nodeId, workspaceId, opts) {
      const sid = opts?.sessionId ?? state.activeSessionId;
      const project =
        workspaceId ??
        state.sessions.find((s) => s.id === sid)?.project ??
        "metis";
      const allFiles = getMockWorkspaceDiff(nodeId, project).map(
        (file, index) => ({
          ...file,
          fileIndex: index,
        }),
      );
      let selected = allFiles;
      if (opts?.path) {
        selected = allFiles.filter((f) => f.path === opts.path);
      } else if (opts?.fileIndex !== undefined) {
        const byIdx = allFiles[opts.fileIndex];
        selected = byIdx ? [byIdx] : [];
      }
      const files = opts?.summaryOnly
        ? selected.map((f) => ({ ...f, hunks: [], hunksLoaded: false }))
        : selected.map((f) => ({ ...f, hunksLoaded: true }));
      const scope =
        opts?.mode ?? (opts?.seq !== undefined ? "turn" : "working-tree");
      return {
        scope,
        baseSha: "mock123",
        ...(scope === "turn" && opts?.seq !== undefined
          ? { turnSeq: opts.seq }
          : {}),
        isGitRepo: true,
        files,
      };
    },
    async getWorkspaceFiles(nodeId, dir, sessionId) {
      const sid = sessionId ?? state.activeSessionId;
      const project =
        state.sessions.find((s) => s.id === sid)?.project ?? "metis";
      const trimmed =
        typeof dir === "string" ? dir.trim().replace(/^\/+|\/+$/g, "") : "";
      return getMockWorkspaceFiles(
        nodeId,
        !trimmed || trimmed === "." ? project : trimmed,
      );
    },
    async readWorkspaceFile(nodeId, path, _sessionId) {
      return readMockWorkspaceFile(nodeId, path);
    },
    async reconnectHost(hostId) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (host) host.status = "online";
      emit();
    },
    async copyPublicKey() {
      await writeClipboardText(state.publicKeyPem ?? state.identityFingerprint);
      return true;
    },
  };
}
