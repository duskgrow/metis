import {
  normalizeChatHistory,
  normalizeHostNodes,
} from "./dsh-event-normalizers";
import type { NormalizedWorkspaceData } from "./dsh-normalizers";
import { createElectronExtraActions } from "./electron-actions";
import { createAcpSessionPoller, isAcpSessionId } from "./electron-acp";
import {
  applyPublicConfig,
  buildInitialLiveSnapshot,
  hydrateNodeData,
  hydrateNodeModelsAndSettings,
} from "./electron-hydrate";
import {
  mapApprovalDecision,
  safeInvoke,
  type CoordinatorSnapshot,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { createElectronSessionActions } from "./electron-session-actions";
import { applyElectronStreamBatch } from "./electron-stream";
import { formatUserError } from "./error-messages";
import { formatSessionMarkdown, recomputeHostCounts } from "./snapshot-utils";
import type { DesktopSnapshot, RendererBridge } from "./types";

export type { ElectronDesktopApi } from "./electron-ipc-types";

export function createElectronBridge(api: ElectronDesktopApi): RendererBridge {
  const state = buildInitialLiveSnapshot();
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  const workspacesByNode = new Map<string, NormalizedWorkspaceData>();
  const abortingSessions = new Map<string, number>();
  const optimisticRunningUntil = new Map<string, number>();
  let followed: { nodeId: string; sessionId: string } | null = null;

  const emit = (): void => {
    recomputeHostCounts(state);
    const copy = structuredClone(state);
    listeners.forEach((fn) => fn(copy));
  };

  const recordError = (
    res: ElectronIpcResult | undefined,
    fallback: string,
  ): void => {
    const raw = res?.error?.trim() || res?.code?.trim();
    state.lastError = raw ? formatUserError(raw) : fallback;
    emit();
  };

  const nodeIdFor = (sessionId: string): string | undefined =>
    (state.draftSession?.id === sessionId
      ? state.draftSession.hostId
      : undefined) ??
    state.sessions.find((s) => s.id === sessionId)?.hostId ??
    state.hosts.find((h) => h.status === "online" && h.lifecycle !== "hidden")
      ?.id;

  const acpPoller = createAcpSessionPoller({ api, state, emit });

  const followActive = async (
    nodeId: string,
    sessionId: string,
  ): Promise<void> => {
    if (isAcpSessionId(sessionId)) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target?.status === "running" || target?.status === "approval") {
        acpPoller.startPolling(nodeId, sessionId);
      } else {
        await acpPoller.pollOnce(nodeId, sessionId);
      }
      return;
    }
    if (
      followed &&
      (followed.nodeId !== nodeId || followed.sessionId !== sessionId)
    ) {
      const prev = followed;
      followed = null;
      void safeInvoke(() => api.sessions?.unfollow(prev));
    }
    followed = { nodeId, sessionId };
    const [followRes, histRes] = await Promise.all([
      safeInvoke(() => api.sessions?.follow({ nodeId, sessionId })),
      safeInvoke(() => api.chat?.history({ nodeId, sessionId, limit: 100 })),
    ]);
    if (histRes?.ok && histRes.data !== undefined) {
      const existing = state.messagesBySession[sessionId];
      if (!existing || existing.length === 0) {
        const session = state.sessions.find((s) => s.id === sessionId);
        const msgs = normalizeChatHistory(histRes.data, session?.telemetry);
        if (msgs.length > 0 || !existing)
          state.messagesBySession[sessionId] = msgs;
      }
    }
    if (followRes && !followRes.ok && followRes.code !== "UNSUPPORTED_METHOD") {
      state.lastError = followRes.error
        ? formatUserError(followRes.error)
        : "会话订阅失败";
    }
    emit();
  };

  const hydrateAndSync = async (nodeId: string): Promise<void> => {
    const wsData = await hydrateNodeData(api, state, nodeId, {
      abortingSessions,
      optimisticRunningUntil,
    });
    if (wsData) workspacesByNode.set(nodeId, wsData);
    if (!state.activeSessionId && !state.draftSession) {
      const first = state.sessions.find((s) => !s.archived);
      if (first) {
        state.activeSessionId = first.id;
        void followActive(first.hostId, first.id);
      }
    }
    emit();
  };

  const resolveWorkspaceInfo = (
    nodeId: string,
    ref: string,
  ):
    | { readonly id: string; readonly title: string; readonly path: string }
    | undefined => {
    const trimmed = ref.trim();
    const entries = workspacesByNode.get(nodeId)?.entries ?? [];
    if (!trimmed) return entries[0];
    return entries.find(
      (e) => e.id === trimmed || e.title === trimmed || e.path === trimmed,
    );
  };

  const resolveWorkspaceId = (
    nodeId: string,
    ref: string,
  ): string | undefined => {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    return resolveWorkspaceInfo(nodeId, trimmed)?.id;
  };

  const applyCoordinator = (
    coord: CoordinatorSnapshot,
    hydrateNew = false,
  ): void => {
    const prevOnline = new Set(
      state.hosts.filter((h) => h.status === "online").map((h) => h.id),
    );
    state.hosts = normalizeHostNodes(coord, state.hiddenHostIds, state.hosts);
    if (coord.hubUrl !== undefined) state.hubUrl = coord.hubUrl;
    state.hubConnected = coord.hubConnected;
    if (coord.publicKeyPem) state.publicKeyPem = coord.publicKeyPem;
    if (coord.deviceId)
      state.identityFingerprint = `ed25519:${coord.deviceId.slice(0, 19)}`;
    emit();
    if (hydrateNew) {
      for (const h of state.hosts) {
        if (
          h.status === "online" &&
          h.lifecycle !== "hidden" &&
          !prevOnline.has(h.id)
        ) {
          void hydrateAndSync(h.id);
        }
      }
    }
  };

  const refreshLiveState = async (): Promise<void> => {
    const [snapRes, cfgRes, zoomRes] = await Promise.all([
      safeInvoke(() => api.workbench?.snapshot()),
      safeInvoke(() => api.config?.get()),
      safeInvoke(() => api.view?.getZoom()),
    ]);
    if (cfgRes?.ok && cfgRes.data) applyPublicConfig(state, cfgRes.data);
    else if (cfgRes && !cfgRes.ok)
      state.lastError = cfgRes.error
        ? formatUserError(cfgRes.error)
        : "加载配置失败";
    if (
      zoomRes?.ok &&
      zoomRes.data &&
      Number.isFinite(zoomRes.data.zoomFactor)
    ) {
      state.zoomFactor = zoomRes.data.zoomFactor;
    }
    if (snapRes?.ok && snapRes.data) applyCoordinator(snapRes.data, false);
    else {
      if (snapRes && !snapRes.ok)
        state.lastError = snapRes.error
          ? formatUserError(snapRes.error)
          : "获取工作台状态失败";
      emit();
    }

    const onlineVisible = state.hosts.filter(
      (h) => h.status === "online" && h.lifecycle !== "hidden",
    );
    await Promise.all(onlineVisible.map((h) => hydrateAndSync(h.id)));
  };

  (api.stream?.onBatch ?? api.onStreamBatch)?.((batch) => {
    const changed = applyElectronStreamBatch(batch, state, {
      abortingSessions,
      optimisticRunningUntil,
      onCoordinator: (coord) => applyCoordinator(coord, true),
      onHydrateNode: (nodeId) => {
        void hydrateAndSync(nodeId);
      },
      onRefreshModelsAndSettings: (nodeId) => {
        void hydrateNodeModelsAndSettings(api, state, nodeId).then(emit);
      },
    });
    if (changed) emit();
  });

  void refreshLiveState();

  const extra = createElectronExtraActions({
    api,
    state,
    emit,
    recordError,
    applyCoordinator,
    hydrateAndSync,
    refreshLiveState,
  });
  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit,
    recordError,
    nodeIdFor,
    resolveWorkspaceId,
    resolveWorkspaceInfo,
    followActive,
    hydrateAndSync,
    acpPoller,
    abortingSessions,
    optimisticRunningUntil,
  });

  const bridge: RendererBridge = {
    ...extra,
    ...sessionActions,
    async getSnapshot() {
      return structuredClone(state);
    },
    refreshLiveState,
    async selectSession(sessionId) {
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = sessionId;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) target.unread = false;
      emit();
      const nid = target?.hostId ?? nodeIdFor(sessionId);
      if (nid) await followActive(nid, sessionId);
    },
    async resolveApproval(id, decision, note) {
      return await bridge.respondApproval(
        id,
        decision === "allow" ? "allow_once" : "deny",
        note,
      );
    },
    async respondApproval(itemId, decision, redirectNote) {
      const matched = Object.values(state.pendingApprovalsBySession).find(
        (ap) => ap.id === itemId,
      );
      const sid = matched?.sessionId ?? state.activeSessionId;
      const nodeId = sid ? nodeIdFor(sid) : undefined;
      if (!sid || !nodeId) return false;

      const prevApproval = state.pendingApprovalsBySession[sid];
      const target = state.sessions.find((s) => s.id === sid);
      const prevStatus = target?.status;

      // Optimistically dismiss approval card and return to running (or remaining question) immediately
      if (prevApproval?.id === itemId) {
        delete state.pendingApprovalsBySession[sid];
      }
      abortingSessions.delete(sid);
      if (target && target.status === "approval") {
        const nextStatus = state.pendingQuestionsBySession[sid]
          ? "question"
          : "running";
        target.status = nextStatus;
        if (nextStatus === "running") {
          optimisticRunningUntil.set(sid, Date.now() + 8_000);
        }
      }
      emit();

      const rollback = (
        res: ElectronIpcResult | undefined,
        fallback: string,
      ): boolean => {
        if (prevApproval && !state.pendingApprovalsBySession[sid]) {
          state.pendingApprovalsBySession[sid] = prevApproval;
        }
        if (
          target &&
          prevStatus !== undefined &&
          target.status !== "archived"
        ) {
          target.status = prevStatus;
        }
        optimisticRunningUntil.delete(sid);
        recordError(res, fallback);
        return false;
      };

      if (isAcpSessionId(sid)) {
        const optionId = acpPoller.resolvePermissionOptionId(itemId, decision);
        const res = await safeInvoke(() =>
          api.acp?.sessionPermission({
            nodeId,
            sessionId: sid,
            requestId: itemId,
            ...(optionId ? { optionId } : {}),
            cancel: decision === "deny" && !optionId,
          }),
        );
        if (!res?.ok) {
          return rollback(res, "提交外部引擎审批决定失败");
        }
        acpPoller.clearPermissionOptions?.(itemId);
        acpPoller.startPolling(nodeId, sid);
        return true;
      }
      const res = await safeInvoke(() =>
        api.attention?.respondApproval({
          nodeId,
          sessionId: sid,
          approvalId: itemId,
          decision: mapApprovalDecision(decision),
          reason: redirectNote,
        }),
      );
      if (!res?.ok) {
        return rollback(res, "提交审批决定失败");
      }
      return true;
    },
    async answerQuestion(id, answer) {
      return await bridge.respondQuestion(id, answer);
    },
    async respondQuestion(itemId, answer) {
      const matched = Object.values(state.pendingQuestionsBySession).find(
        (q) => q.id === itemId,
      );
      const sid = matched?.sessionId ?? state.activeSessionId;
      const nodeId = sid ? nodeIdFor(sid) : undefined;
      if (!sid || !nodeId) return false;

      const prevQuestion = state.pendingQuestionsBySession[sid];
      const target = state.sessions.find((s) => s.id === sid);
      const prevStatus = target?.status;

      // Optimistically dismiss question card and resume running (or remaining approval) immediately
      if (prevQuestion?.id === itemId) {
        delete state.pendingQuestionsBySession[sid];
      }
      abortingSessions.delete(sid);
      if (target && target.status === "question") {
        const nextStatus = state.pendingApprovalsBySession[sid]
          ? "approval"
          : "running";
        target.status = nextStatus;
        if (nextStatus === "running") {
          optimisticRunningUntil.set(sid, Date.now() + 8_000);
        }
      }
      emit();

      const res = await safeInvoke(() =>
        api.attention?.respondQuestion({
          nodeId,
          sessionId: sid,
          questionId: itemId,
          answer,
        }),
      );
      if (!res?.ok) {
        if (prevQuestion && !state.pendingQuestionsBySession[sid]) {
          state.pendingQuestionsBySession[sid] = prevQuestion;
        }
        if (
          target &&
          prevStatus !== undefined &&
          target.status !== "archived"
        ) {
          target.status = prevStatus;
        }
        optimisticRunningUntil.delete(sid);
        recordError(res, "提交问题回答失败");
        return false;
      }
      return true;
    },
    exportMarkdown(sessionId) {
      return formatSessionMarkdown(state, sessionId);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return bridge;
}
