import { sanitizeExternalElicitationUrl } from "@metis/protocol/runtime";
import {
  normalizeChatHistory,
  normalizeHostNodes,
} from "./dsh-event-normalizers";
import {
  clearSessionUnreadOnSelect,
  stripOfflineWorkspacePathStatus,
  type NormalizedWorkspaceData,
} from "./dsh-normalizers";
import { mergeFallbackTelemetry } from "./dsh-telemetry";
import { createElectronExtraActions } from "./electron-actions";
import {
  createAcpSessionPoller,
  isAcpProvider,
  isAcpSessionId,
  normalizeAcpConfigOptions,
} from "./electron-acp";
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
import {
  createDefaultSessionRuntimeRegistry,
} from "./session-runtime";
import {
  applyElectronStreamBatch,
  mergeSnapshotMessages,
} from "./electron-stream";
import { formatUserError } from "./error-messages";
import { buildSafeImageDataUrl } from "./media-attachments";
import { isOptimisticUserMessage } from "./optimistic-matching";
import { sameWorkspacePath } from "./path-utils";
import {
  effectiveDraftCwd,
  FALLBACK_METIS_PLATFORM_COMMANDS,
  isOptimisticCommandReceipt,
  slashCommandCacheKeyForSession,
  slashCommandsSignature,
} from "./slash-commands";
import {
  formatSessionMarkdown,
  reconcileActiveSession,
  recomputeHostCounts,
  type ReconcileActiveSessionResult,
} from "./snapshot-utils";
import type {
  ActiveWorkspaceContext,
  DesktopSnapshot,
  RendererBridge,
  SessionItem,
  WorkspaceEntry,
} from "./types";

export type { ElectronDesktopApi } from "./electron-ipc-types";

function sessionMatchesTargetWorkspace(
  session: SessionItem,
  hostId: string,
  targetCwd: string,
): boolean {
  return (
    session.hostId === hostId &&
    Boolean(session.cwd) &&
    sameWorkspacePath(session.cwd, targetCwd)
  );
}

function sessionOrAncestorMatchesWorkspace(
  sessions: readonly SessionItem[],
  session: SessionItem,
  hostId: string,
  targetCwd: string,
): boolean {
  let cur: SessionItem | undefined = session;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (sessionMatchesTargetWorkspace(cur, hostId, targetCwd)) return true;
    if (!cur.parentSessionId) break;
    cur = sessions.find((s) => s.id === cur!.parentSessionId);
  }
  return false;
}

export function createElectronBridge(api: ElectronDesktopApi): RendererBridge {
  const state = buildInitialLiveSnapshot();
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  const workspacesByNode = new Map<string, NormalizedWorkspaceData>();
  const abortingSessions = new Map<string, number>();
  const optimisticRunningUntil = new Map<string, number>();
  const commandFetchSeq = new Map<string, number>();
  const attachmentDataUrlCache = new Map<string, string>();
  const attachmentInFlight = new Map<
    string,
    Promise<{ dataUrl: string } | null>
  >();
  const MAX_ATTACHMENT_CACHE_ENTRIES = 64;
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

  const refreshCommandsForSession = async (
    target: SessionItem | null | undefined,
  ): Promise<void> => {
    if (!target) return;
    const nodeId = target.hostId;
    if (!nodeId) return;
    const host = state.hosts.find((h) => h.id === nodeId);
    if (host && host.status !== "online") return;
    const cacheKey = slashCommandCacheKeyForSession(
      target,
      state.activeProvider,
    );
    const seq = (commandFetchSeq.get(cacheKey) ?? 0) + 1;
    commandFetchSeq.set(cacheKey, seq);

    if (!api.commands?.list) {
      if (!state.commandsBySessionKey?.[cacheKey]) {
        if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
        state.commandsBySessionKey[cacheKey] = [
          ...FALLBACK_METIS_PLATFORM_COMMANDS,
        ];
        emit();
      }
      return;
    }

    const isDraft = Boolean(target.isDraft || target.id.startsWith("draft:"));
    const draftProvider = target.provider ?? state.activeProvider;
    const draftCwd = effectiveDraftCwd(target);
    const req = isDraft
      ? {
          nodeId,
          ...(draftProvider ? { provider: draftProvider } : {}),
          ...(draftCwd ? { cwd: draftCwd } : {}),
        }
      : {
          nodeId,
          sessionId: target.id,
          ...(target.provider ? { provider: target.provider } : {}),
          ...(target.cwd?.trim() ? { cwd: target.cwd.trim() } : {}),
        };

    const res = await safeInvoke(() => api.commands?.list(req));
    if (commandFetchSeq.get(cacheKey) !== seq) return;

    if (res?.ok && Array.isArray(res.data?.commands)) {
      const next = res.data.commands;
      if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
      const prev = state.commandsBySessionKey[cacheKey];
      if (
        !prev ||
        slashCommandsSignature(prev) !== slashCommandsSignature(next)
      ) {
        state.commandsBySessionKey[cacheKey] = [...next];
        emit();
      }
      return;
    }

    if (!state.commandsBySessionKey?.[cacheKey]) {
      if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
      state.commandsBySessionKey[cacheKey] = [
        ...FALLBACK_METIS_PLATFORM_COMMANDS,
      ];
      emit();
    }
  };

  const refreshActiveCommands = (nodeId?: string): void => {
    const active =
      (state.activeSessionId
        ? state.sessions.find((s) => s.id === state.activeSessionId)
        : undefined) ?? state.draftSession;
    if (!active) return;
    if (nodeId && active.hostId !== nodeId) return;
    void refreshCommandsForSession(active);
  };

  const acpPoller = createAcpSessionPoller({
    api,
    state,
    emit,
    abortingSessions,
    onGitRefresh: (hostId, cwd, sessionId) => {
      void extra.refreshWorkspaceGit(hostId, cwd, {
        mode: "head",
        ...(sessionId ? { sessionId } : {}),
      });
    },
    onCommandsChanged: (_nodeId, sessionId) => {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) void refreshCommandsForSession(target);
    },
  });
  const runtimeRegistry = createDefaultSessionRuntimeRegistry({
    api,
    acpPoller,
  });

  const unfollowSession = (
    nodeId: string | undefined,
    sessionId: string,
  ): void => {
    const adapter = runtimeRegistry.adapterForSession(
      sessionId,
      state.sessions.find((s) => s.id === sessionId),
    );
    if (adapter.stopTracking) {
      adapter.stopTracking([sessionId]);
      return;
    }
    if (followed && followed.sessionId === sessionId) {
      const prev = followed;
      followed = null;
      void safeInvoke(() => api.sessions?.unfollow(prev));
    } else if (nodeId && followed === null) {
      void safeInvoke(() => api.sessions?.unfollow({ nodeId, sessionId }));
    }
  };

  const followActive = async (
    nodeId: string,
    sessionId: string,
  ): Promise<void> => {
    if (isAcpSessionId(sessionId)) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (
        !target?.archived &&
        (target?.status === "running" || target?.status === "approval")
      ) {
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
    const targetSession = state.sessions.find((s) => s.id === sessionId);
    const subagent =
      targetSession?.origin === "subagent" && targetSession.parentSessionId
        ? {
            parentSessionId: targetSession.parentSessionId,
            mode: targetSession.subagentMode ?? ("unknown" as const),
          }
        : undefined;
    const [followRes, histRes] = await Promise.all([
      safeInvoke(() =>
        api.sessions?.follow({
          nodeId,
          sessionId,
          ...(subagent ? { subagent } : {}),
        }),
      ),
      safeInvoke(() =>
        api.chat?.history({
          nodeId,
          sessionId,
          limit: 2000,
          ...(subagent ? { subagent } : {}),
        }),
      ),
    ]);
    if (!state.sessionErrorsBySession) state.sessionErrorsBySession = {};
    if (histRes?.ok && histRes.data !== undefined) {
      delete state.sessionErrorsBySession[sessionId];
      const existing = state.messagesBySession[sessionId];
      const session = state.sessions.find((s) => s.id === sessionId);
      const histTelemetry = session
        ? {
            hostName: session.telemetry.hostName,
            branch: session.telemetry.branch,
            mcpConnected: 0,
            backgroundJobs: 0,
            tokPerSec: 0,
            cacheHitPct: 0,
            contextPct: 0,
            contextTokens: "",
          }
        : undefined;
      const msgs = normalizeChatHistory(histRes.data, histTelemetry);
      if (session && histTelemetry) {
        mergeFallbackTelemetry(session.telemetry, histTelemetry);
      }
      const onlyOptimisticExisting = Boolean(
        existing &&
          existing.length > 0 &&
          existing.every(
            (m) =>
              isOptimisticUserMessage(m) || isOptimisticCommandReceipt(m),
          ),
      );
      if (!existing || existing.length === 0) {
        if (msgs.length > 0 || !existing)
          state.messagesBySession[sessionId] = msgs;
      } else if (onlyOptimisticExisting && msgs.length > 0) {
        state.messagesBySession[sessionId] = mergeSnapshotMessages(
          existing,
          msgs,
        );
      } else if (msgs.length > 0) {
        const firstExistingSeq = existing[0]?.seq ?? 0;
        const firstHistSeq = msgs[0]?.seq ?? 0;
        if (firstHistSeq > 0 && firstExistingSeq > firstHistSeq) {
          const existingIds = new Set(existing.map((m) => m.id));
          const earlier = msgs.filter(
            (m) => m.seq > 0 && m.seq < firstExistingSeq && !existingIds.has(m.id),
          );
          if (earlier.length > 0) {
            state.messagesBySession[sessionId] = [...earlier, ...existing];
          }
        }
      }
    } else if (histRes && !histRes.ok) {
      const errRaw = histRes.error?.trim() || histRes.code?.trim();
      state.sessionErrorsBySession[sessionId] = errRaw
        ? formatUserError(errRaw)
        : "加载会话历史失败";
    }
    if (followRes && !followRes.ok && followRes.code !== "UNSUPPORTED_METHOD") {
      const followErr = followRes.error
        ? formatUserError(followRes.error)
        : "会话订阅失败";
      state.lastError = followErr;
      if (!state.sessionErrorsBySession[sessionId]) {
        state.sessionErrorsBySession[sessionId] = followErr;
      }
    }
    emit();
  };

  const transitionActiveSession = (
    result: ReconcileActiveSessionResult,
  ): void => {
    if (!result.changed) return;
    if (result.previousActiveId) {
      const prevNodeId =
        result.previousActiveSession?.hostId ??
        nodeIdFor(result.previousActiveId);
      unfollowSession(prevNodeId, result.previousActiveId);
    }
    const next = result.nextActiveSession;
    if (next) {
      clearSessionUnreadOnSelect(state.sessions, next);
      state.activeWorkspace = {
        hostId: next.hostId,
        project: next.project,
        cwd: next.cwd,
      };
      void followActive(next.hostId, next.id);
      void refreshCommandsForSession(next);
      if (next.hostId && next.cwd) {
        void extra.refreshWorkspaceGit(next.hostId, next.cwd, {
          mode: "head",
          sessionId: next.id,
        });
      }
    }
  };

  const hydrateAndSync = async (nodeId: string): Promise<void> => {
    const prevSessions = [...state.sessions];
    const wsData = await hydrateNodeData(api, state, nodeId, {
      abortingSessions,
      optimisticRunningUntil,
    });
    if (wsData) workspacesByNode.set(nodeId, wsData);
    // Defensive reconciliation: if activeSessionId was deleted remotely, transition cleanly;
    // if activeSessionId is empty and activeWorkspace is explicitly set, preserve workspace-only view;
    // only auto-select a fallback when both activeSessionId and activeWorkspace are empty (and no draft).
    const transition = reconcileActiveSession(state, { prevSessions });
    if (transition.changed) {
      transitionActiveSession(transition);
    }
    emit();
    refreshActiveCommands(nodeId);
    const hydratedHost = state.hosts.find((h) => h.id === nodeId);
    if (
      hydratedHost?.status === "online" &&
      hydratedHost.workspaceEntries?.some(
        (entry) => Boolean(entry.cwd) && entry.isGitRepo === undefined,
      )
    ) {
      void extra.checkWorkspacePaths(nodeId);
    }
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
    const prevById = new Map(state.hosts.map((h) => [h.id, h]));
    const prevOnline = new Set(
      state.hosts.filter((h) => h.status === "online").map((h) => h.id),
    );
    state.hosts = normalizeHostNodes(
      coord,
      state.hiddenHostIds,
      state.hosts,
    ).map((h) => {
      const prevEntries = prevById.get(h.id)?.workspaceEntries;
      if (!prevEntries) return h;
      const workspaceEntries: readonly WorkspaceEntry[] | undefined =
        h.status === "online"
          ? prevEntries.map((e) => ({ ...e }))
          : stripOfflineWorkspacePathStatus(prevEntries);
      return {
        ...h,
        ...(workspaceEntries ? { workspaceEntries } : {}),
      };
    });
    if (coord.hubUrl !== undefined) state.hubUrl = coord.hubUrl;
    state.hubConnected = coord.hubConnected;
    if (coord.publicKeyPem) state.publicKeyPem = coord.publicKeyPem;
    if (coord.deviceId) {
      state.deviceId = coord.deviceId;
      state.identityFingerprint = `ed25519:${coord.deviceId.slice(0, 19)}`;
    }
    if (coord.deviceLabel !== undefined) state.deviceLabel = coord.deviceLabel;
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

  const extra = createElectronExtraActions({
    api,
    state,
    emit,
    recordError,
    applyCoordinator,
    hydrateAndSync,
    refreshLiveState,
    followActive,
    acpPoller,
    runtimeRegistry,
    createSession: (nodeId, workspaceId, initialDraftGit) =>
      sessionActions.createSession(nodeId, workspaceId, initialDraftGit),
    onRefreshCommands: (target) => {
      void refreshCommandsForSession(target);
    },
    onActiveSessionTransition: transitionActiveSession,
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
    runtimeRegistry,
    abortingSessions,
    optimisticRunningUntil,
    onGitRefresh: (hostId, cwd, sessionId) => {
      void extra.refreshWorkspaceGit(hostId, cwd, {
        mode: "head",
        ...(sessionId ? { sessionId } : {}),
      });
    },
    onWorktreeListRefresh: (hostId, cwd) => {
      void extra.listWorkspaceWorktrees(hostId, cwd);
    },
    onRefreshCommands: (target) => {
      void refreshCommandsForSession(target);
    },
    onActiveSessionTransition: transitionActiveSession,
  });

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
      onGitRefresh: (hostId, cwd, _reason, sessionId) => {
        void extra.refreshWorkspaceGit(hostId, cwd, {
          mode: "head",
          ...(sessionId ? { sessionId } : {}),
        });
      },
      onSessionRemoved: (sessionId, nodeId) => {
        unfollowSession(nodeId, sessionId);
      },
      onActiveSessionTransition: transitionActiveSession,
    });
    if (changed) emit();
  });

  void refreshLiveState();

  const bridge: RendererBridge = {
    ...extra,
    ...sessionActions,
    async getSnapshot() {
      return structuredClone(state);
    },
    refreshLiveState,
    async connectSshNode(request) {
      const res = await safeInvoke(() => api.ssh?.connect(request));
      if (!res?.ok || !res.data) {
        const error = res?.error || res?.code || "SSH 节点连接失败";
        recordError(res, "SSH 节点连接失败");
        return { ok: false, error };
      }
      applyPublicConfig(state, res.data.config);
      applyCoordinator(res.data.snapshot, false);
      await refreshLiveState();
      return { ok: true };
    },
    async selectSession(sessionId) {
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = sessionId;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        clearSessionUnreadOnSelect(state.sessions, target);
        state.activeWorkspace = {
          hostId: target.hostId,
          project: target.project,
          cwd: target.cwd,
        };
      }
      emit();
      if (target) {
        void refreshCommandsForSession(target);
      }
      if (target?.hostId && target?.cwd) {
        void extra.refreshWorkspaceGit(target.hostId, target.cwd, {
          mode: "head",
          sessionId,
        });
      }
      const nid = target?.hostId ?? nodeIdFor(sessionId);
      if (nid) await followActive(nid, sessionId);
    },
    async selectWorkspace(ctx: ActiveWorkspaceContext, opts) {
      const nextWorkspace: ActiveWorkspaceContext = {
        hostId: ctx.hostId,
        project: ctx.project,
        cwd: ctx.cwd,
        ...(ctx.worktreePath ? { worktreePath: ctx.worktreePath } : {}),
      };
      const targetCwd = ctx.worktreePath || ctx.cwd;
      if (opts?.selectRecentSession !== false) {
        const currentActive = state.activeSessionId
          ? state.sessions.find((s) => s.id === state.activeSessionId)
          : undefined;
        if (
          currentActive &&
          !currentActive.archived &&
          sessionOrAncestorMatchesWorkspace(
            state.sessions,
            currentActive,
            ctx.hostId,
            targetCwd,
          )
        ) {
          state.activeWorkspace = nextWorkspace;
          emit();
          if (ctx.hostId && targetCwd) {
            void extra.refreshWorkspaceGit(ctx.hostId, targetCwd, {
              mode: "head",
              sessionId: currentActive.id,
            });
          }
          return;
        }
        const matching = state.sessions.filter(
          (s) =>
            !s.archived &&
            !s.isDraft &&
            s.origin !== "subagent" &&
            sessionMatchesTargetWorkspace(s, ctx.hostId, targetCwd),
        );
        if (matching.length > 0) {
          const best = [...matching].sort(
            (a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0),
          )[0]!;
          state.activeWorkspace = nextWorkspace;
          await bridge.selectSession(best.id);
          if (ctx.worktreePath) {
            state.activeWorkspace = nextWorkspace;
            emit();
          }
          return;
        }
      }

      const prevActiveId = state.activeSessionId;
      if (prevActiveId) {
        const prevNodeId = nodeIdFor(prevActiveId);
        unfollowSession(prevNodeId, prevActiveId);
      }
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = "";
      state.activeWorkspace = nextWorkspace;
      emit();
      if (ctx.hostId && targetCwd) {
        void extra.refreshWorkspaceGit(ctx.hostId, targetCwd, { mode: "head" });
      }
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
            ...(decision === "allow_session" ? { rememberSession: true } : {}),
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
    async respondElicitation(itemId, reply) {
      const matched = Object.values(state.pendingQuestionsBySession).find(
        (q) => q.id === itemId,
      );
      const sid = matched?.sessionId ?? state.activeSessionId;
      const nodeId = sid ? nodeIdFor(sid) : undefined;
      if (!sid || !nodeId) return false;

      const prevQuestion = state.pendingQuestionsBySession[sid];
      const target = state.sessions.find((s) => s.id === sid);
      const prevStatus = target?.status;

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

      let res: ElectronIpcResult<unknown> | undefined = api.runtime
        ?.sessionQuestion
        ? await safeInvoke(() =>
            api.runtime?.sessionQuestion?.({
              nodeId,
              sessionId: sid,
              requestId: itemId,
              action: reply.action,
              ...(reply.content !== undefined ? { content: reply.content } : {}),
            }),
          )
        : undefined;
      if (
        (!res || (!res.ok && res.code === "UNSUPPORTED_METHOD")) &&
        api.acp?.sessionElicitation
      ) {
        res = await safeInvoke(() =>
          api.acp?.sessionElicitation?.({
            nodeId,
            sessionId: sid,
            requestId: itemId,
            action: reply.action,
            ...(reply.content !== undefined ? { content: reply.content } : {}),
          }),
        );
      }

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
        recordError(res, "提交交互回复失败");
        return false;
      }
      if (isAcpSessionId(sid)) {
        acpPoller.startPolling(nodeId, sid);
      }
      return true;
    },
    async respondQuestion(itemId, answer) {
      const matched = Object.values(state.pendingQuestionsBySession).find(
        (q) => q.id === itemId,
      );
      if (
        matched &&
        (matched.source === "acp" ||
          matched.mode === "form" ||
          matched.mode === "url")
      ) {
        return await bridge.respondElicitation!(itemId, {
          action: "accept",
          content: { answer },
        });
      }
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
    async setSessionConfigOption(sessionId, configId, value) {
      const target =
        state.draftSession?.id === sessionId
          ? state.draftSession
          : state.sessions.find((s) => s.id === sessionId);
      if (!target) {
        return { ok: false, error: "未找到对应会话" };
      }
      const prevOptions = target.configOptions
        ? [...target.configOptions]
        : undefined;
      if (prevOptions) {
        target.configOptions = prevOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        );
        emit();
      }
      if (target.isDraft) {
        return { ok: true };
      }
      const nodeId = target.hostId || nodeIdFor(sessionId);
      if (!nodeId) {
        if (prevOptions !== undefined) {
          target.configOptions = prevOptions;
          emit();
        }
        return { ok: false, error: "节点不可用" };
      }
      let res: ElectronIpcResult<unknown> | undefined = api.runtime?.sessionConfig
        ? await safeInvoke(() =>
            api.runtime?.sessionConfig?.({
              nodeId,
              sessionId,
              configId,
              value,
            }),
          )
        : undefined;
      if (
        (!res || (!res.ok && res.code === "UNSUPPORTED_METHOD")) &&
        api.acp?.sessionConfig
      ) {
        res = await safeInvoke(() =>
          api.acp?.sessionConfig({
            nodeId,
            sessionId,
            configId,
            value,
          }),
        );
      }
      if (!res?.ok) {
        target.configOptions = prevOptions;
        emit();
        const message = res?.error
          ? formatUserError(res.error)
          : "更新会话选项失败";
        return { ok: false, error: message };
      }
      if (
        res.data &&
        typeof res.data === "object" &&
        !Array.isArray(res.data)
      ) {
        const rawOpts = (res.data as Record<string, unknown>).configOptions;
        const normalized = normalizeAcpConfigOptions(rawOpts);
        if (normalized !== undefined) {
          target.configOptions = normalized;
          emit();
        }
      }
      return { ok: true };
    },
    async openExternalUrl(url) {
      const check = sanitizeExternalElicitationUrl(url);
      if (!check.safe || !check.url) {
        return { ok: false, error: check.reason ?? "不安全的外部链接" };
      }
      if (api.view?.openExternal) {
        const res = await safeInvoke(() =>
          api.view?.openExternal?.({ url: check.url! }),
        );
        if (res?.ok) return { ok: true };
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "无法打开外部链接",
        };
      }
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(check.url, "_blank", "noopener,noreferrer");
        return { ok: true };
      }
      return { ok: false, error: "当前环境不支持打开外部浏览器" };
    },
    exportMarkdown(sessionId) {
      return formatSessionMarkdown(state, sessionId);
    },
    async getSessionAttachment(hostId, sessionId, attachment) {
      const cacheKey = `${hostId}:${sessionId}:${attachment.attachmentId}`;
      const cached = attachmentDataUrlCache.get(cacheKey);
      if (cached) {
        // Refresh LRU order
        attachmentDataUrlCache.delete(cacheKey);
        attachmentDataUrlCache.set(cacheKey, cached);
        return { dataUrl: cached };
      }
      const existingFlight = attachmentInFlight.get(cacheKey);
      if (existingFlight) return existingFlight;

      const task = (async (): Promise<{ dataUrl: string } | null> => {
        if (!api.sessions?.getAttachment) return null;
        const targetSession = state.sessions.find((s) => s.id === sessionId);
        const isAcp =
          isAcpSessionId(sessionId) ||
          sessionId.startsWith("acp:") ||
          isAcpProvider(targetSession?.provider);
        const res = await safeInvoke(() =>
          api.sessions?.getAttachment?.({
            nodeId: hostId,
            sessionId,
            engine: isAcp ? "acp" : "dsh",
            attachment,
          }),
        );
        if (!res?.ok || !res.data || typeof res.data.data !== "string") {
          return null;
        }
        const mediaType =
          res.data.attachment?.mediaType?.trim() ||
          attachment.mediaType ||
          "image/png";
        const dataUrl = buildSafeImageDataUrl(res.data.data, mediaType);
        if (!dataUrl) return null;
        if (attachmentDataUrlCache.size >= MAX_ATTACHMENT_CACHE_ENTRIES) {
          const oldest = attachmentDataUrlCache.keys().next().value;
          if (oldest !== undefined) attachmentDataUrlCache.delete(oldest);
        }
        attachmentDataUrlCache.set(cacheKey, dataUrl);
        return { dataUrl };
      })();

      attachmentInFlight.set(cacheKey, task);
      try {
        return await task;
      } finally {
        attachmentInFlight.delete(cacheKey);
      }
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
