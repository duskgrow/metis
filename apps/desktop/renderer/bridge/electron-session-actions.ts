import { serializePromptWithAttachments } from "./context-serialization";
import { DEFAULT_SESSION_TITLE, formatClockTime } from "./dsh-normalizers";
import {
  formatDisplayBranch,
  validateWorktreeBranchName,
  workspaceGitKey,
} from "./electron-actions";
import {
  acpDriverIdFromProvider,
  isAcpProvider,
  isAcpSessionId,
  type AcpSessionPoller,
} from "./electron-acp";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { markStepEnded } from "./electron-stream";
import { formatUserError } from "./error-messages";
import {
  isLikelyManagedWorktreePath,
  pathBaseName,
  sameWorkspacePath,
} from "./path-utils";
import {
  nextSeqFor,
  normalizeDraftGitConfig,
  reconcileActiveSession,
  upsertWorktreeCacheEntry,
  type ReconcileActiveSessionResult,
} from "./snapshot-utils";
import type {
  DesktopSnapshot,
  DraftGitConfig,
  MessageItem,
  PermissionMode,
  QueuedMessageItem,
  RendererBridge,
  SessionItem,
} from "./types";

export interface WorkspaceInfo {
  readonly id: string;
  readonly title: string;
  readonly path: string;
}

export interface ElectronSessionActionDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly recordError: (
    res: ElectronIpcResult | undefined,
    fallback: string,
  ) => void;
  readonly nodeIdFor: (sessionId: string) => string | undefined;
  readonly resolveWorkspaceId: (
    nodeId: string,
    ref: string,
  ) => string | undefined;
  readonly resolveWorkspaceInfo?: (
    nodeId: string,
    ref: string,
  ) => WorkspaceInfo | undefined;
  readonly followActive: (nodeId: string, sessionId: string) => Promise<void>;
  readonly hydrateAndSync: (nodeId: string) => Promise<void>;
  readonly acpPoller?: AcpSessionPoller;
  readonly abortingSessions?: Map<string, number>;
  readonly optimisticRunningUntil?: Map<string, number>;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
  readonly onWorktreeListRefresh?: (hostId: string, cwd: string) => void;
  readonly onActiveSessionTransition?: (
    result: ReconcileActiveSessionResult,
  ) => void;
}

export type ElectronSessionActions = Pick<
  RendererBridge,
  | "createSession"
  | "setDraftGitConfig"
  | "renameSession"
  | "toggleArchiveSession"
  | "archiveSession"
  | "restoreSession"
  | "deleteSession"
  | "undoArchiveSession"
  | "togglePinSession"
  | "reorderSessionInWorkspace"
  | "forkSession"
  | "stopRun"
  | "stopSession"
  | "removeQueuedMessage"
  | "sendPrompt"
  | "sendMessage"
>;

type MutableSessionArchiveFields = {
  archived: boolean;
  status: SessionItem["status"];
  archivedAtMs?: number;
  cwdExists?: boolean;
  updatedAtMs?: number;
};

function extractCreatedSessionId(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const rec = data as Record<string, unknown>;
  if (typeof rec.sessionId === "string") return rec.sessionId;
  if (typeof rec.id === "string") return rec.id;
  return undefined;
}

function isFilesystemPath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

function pathBasename(value: string): string {
  return (
    value
      .replace(/[/\\]+$/, "")
      .split(/[/\\]/)
      .filter(Boolean)
      .pop() ?? value
  );
}

function buildOptimisticSessionTitle(content: string): string | undefined {
  const singleLine = content.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  const chars = Array.from(singleLine);
  if (chars.length <= 28) return singleLine;
  return `${chars.slice(0, 28).join("")}…`;
}

function resolveDefaultModelSelection(
  state: DesktopSnapshot,
  nodeId: string,
): { provider?: string; model?: string; effort?: string } {
  const catalog = state.modelCatalogByNode[nodeId] ?? [];
  const configured = catalog.filter((m) => m.configured);
  const pick =
    (state.activeProvider
      ? configured.find((m) => m.provider === state.activeProvider)
      : undefined) ?? configured[0];
  if (!pick) {
    return state.activeProvider ? { provider: state.activeProvider } : {};
  }
  const savedEffort = state.effortByModel[`${pick.provider}/${pick.id}`];
  const fallbackEffort =
    pick.reasoning.kind === "levels"
      ? pick.reasoning.defaultLevel
      : pick.reasoning.kind === "toggle"
        ? pick.reasoning.defaultEnabled
          ? "on"
          : "off"
        : undefined;
  return {
    provider: pick.provider,
    model: pick.id,
    effort: savedEffort ?? fallbackEffort,
  };
}

export function createElectronSessionActions(
  deps: ElectronSessionActionDeps,
): ElectronSessionActions {
  const {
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
    onGitRefresh,
    onWorktreeListRefresh,
    onActiveSessionTransition,
  } = deps;
  const materializingDrafts = new WeakSet<SessionItem>();

  const actions: ElectronSessionActions = {
    async createSession(nodeId, workspaceId = "", initialDraftGit) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      const trimmed = (workspaceId ?? "").trim();
      const wsInfo = resolveWorkspaceInfo?.(host.id, trimmed);
      const resolvedWsId =
        wsInfo?.id ??
        (trimmed ? resolveWorkspaceId(host.id, trimmed) : undefined);
      const peerSession = state.sessions.find(
        (s) =>
          s.hostId === host.id &&
          !s.archived &&
          !s.isWorktree &&
          ((resolvedWsId && s.workspaceId === resolvedWsId) ||
            (trimmed && (s.project === trimmed || s.cwd === trimmed))),
      );
      const wsEntry = host.workspaceEntries?.find(
        (e) =>
          (resolvedWsId && e.id === resolvedWsId) ||
          (trimmed &&
            (e.id === trimmed || e.project === trimmed || e.cwd === trimmed)),
      );
      const cwd =
        wsInfo?.path ||
        wsEntry?.cwd ||
        (trimmed && isFilesystemPath(trimmed) ? trimmed : "") ||
        peerSession?.cwd ||
        "";
      const project =
        wsInfo?.title ||
        wsEntry?.project ||
        (trimmed
          ? isFilesystemPath(trimmed)
            ? pathBasename(trimmed)
            : trimmed
          : "") ||
        peerSession?.project ||
        host.projects[0] ||
        host.name;
      const cachedGit = cwd
        ? state.gitStatusByCwd[workspaceGitKey(host.id, cwd)]
        : undefined;
      const branch =
        (cachedGit ? formatDisplayBranch(cachedGit) : undefined) ||
        wsEntry?.branch ||
        peerSession?.branch ||
        "";
      const activeMcp = (state.mcpServersByNode[host.id] ?? []).filter(
        (m) => m.status === "connected",
      ).length;
      const prevDraft = state.draftSession;
      const keepPrevModel = Boolean(
        prevDraft &&
        prevDraft.hostId === host.id &&
        (prevDraft.provider || prevDraft.model),
      );
      const defaults = keepPrevModel
        ? {
            provider: prevDraft?.provider,
            model: prevDraft?.model,
            effort: prevDraft?.effort,
          }
        : resolveDefaultModelSelection(state, host.id);
      const draftId = `draft:${host.id}:${resolvedWsId || wsEntry?.id || project || "default"}`;
      const mainRepoRoot =
        cachedGit?.mainRepoRoot ??
        wsEntry?.mainRepoRoot ??
        (!cachedGit?.isWorktree ? cachedGit?.repoRoot : undefined);
      const draftGit = normalizeDraftGitConfig(initialDraftGit);

      const draft: SessionItem = {
        id: draftId,
        isDraft: true,
        title: "新会话",
        hostId: host.id,
        hostName: host.name,
        isRemote: !host.isLocal,
        project,
        ...(resolvedWsId || wsEntry?.id
          ? { workspaceId: resolvedWsId ?? wsEntry?.id }
          : {}),
        cwd,
        branch,
        ...(cachedGit?.isWorktree !== undefined
          ? { isWorktree: cachedGit.isWorktree }
          : wsEntry?.isWorktree !== undefined
            ? { isWorktree: wsEntry.isWorktree }
            : {}),
        ...(cachedGit?.repoRoot ? { repoRoot: cachedGit.repoRoot } : {}),
        ...(mainRepoRoot ? { mainRepoRoot } : {}),
        draftGit,
        status: "idle",
        unread: false,
        pinned: false,
        archived: false,
        updatedLabel: "草稿",
        ...(defaults.provider ? { provider: defaults.provider } : {}),
        ...(defaults.model ? { model: defaults.model } : {}),
        ...(defaults.effort ? { effort: defaults.effort } : {}),
        permissionPreset:
          prevDraft?.hostId === host.id
            ? (prevDraft.permissionPreset ?? "default")
            : "default",
        telemetry: {
          hostName: host.name,
          branch,
          mcpConnected: activeMcp,
          backgroundJobs: 0,
          tokPerSec: 0,
          cacheHitPct: 0,
          contextPct: 0,
          contextTokens: "",
        },
      };

      if (prevDraft && prevDraft.id !== draftId) {
        delete state.messagesBySession[prevDraft.id];
      }
      state.draftSession = draft;
      state.activeSessionId = null;
      state.activeWorkspace = {
        hostId: draft.hostId,
        project: draft.project,
        cwd: draft.cwd,
        ...(draftGit.mode === "existing-worktree" && draftGit.worktreePath
          ? { worktreePath: draftGit.worktreePath }
          : {}),
      };
      state.messagesBySession[draftId] = [];
      emit();
      if (cwd) onGitRefresh?.(host.id, cwd);
      if (
        draftGit.mode === "existing-worktree" &&
        draftGit.worktreePath &&
        !sameWorkspacePath(draftGit.worktreePath, cwd)
      ) {
        onGitRefresh?.(host.id, draftGit.worktreePath);
      }
      return structuredClone(draft);
    },
    setDraftGitConfig(config) {
      if (!state.draftSession) return;
      const next = normalizeDraftGitConfig(config);
      (state.draftSession as { draftGit?: DraftGitConfig }).draftGit = next;
      state.activeWorkspace = {
        hostId: state.draftSession.hostId,
        project: state.draftSession.project,
        cwd: state.draftSession.cwd,
        ...(next.mode === "existing-worktree" && next.worktreePath
          ? { worktreePath: next.worktreePath }
          : {}),
      };
      emit();
      if (
        next.mode === "existing-worktree" &&
        next.worktreePath &&
        !sameWorkspacePath(next.worktreePath, state.draftSession.cwd)
      ) {
        onGitRefresh?.(state.draftSession.hostId, next.worktreePath);
      }
    },
    async renameSession(sessionId, title) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId || !title.trim()) return;
      const res = await safeInvoke(() =>
        api.sessions?.rename({ nodeId, sessionId, title: title.trim() }),
      );
      if (!res?.ok) {
        recordError(res, "重命名会话失败");
        return;
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.title = title.trim();
        emit();
      }
    },
    async toggleArchiveSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      if (target.archived) await actions.restoreSession(sessionId);
      else await actions.archiveSession(sessionId, { force: true });
    },
    async archiveSession(sessionId, opts) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return { ok: false };
      if (isAcpSessionId(sessionId)) {
        const target = state.sessions.find((s) => s.id === sessionId);
        const busy = Boolean(
          target &&
            (target.status === "running" ||
              target.status === "approval" ||
              target.status === "question"),
        );
        if (busy && !opts?.force) {
          return { ok: false, requiresConfirm: true };
        }
        acpPoller?.stopPolling(sessionId);
        const archiveRes = await safeInvoke(() =>
          api.acp?.sessionArchive?.({
            nodeId: target?.hostId ?? nodeId,
            sessionId,
            ...(opts?.force ? { force: true } : {}),
          }),
        );
        if (!archiveRes?.ok || (archiveRes.data && archiveRes.data.ok === false)) {
          const errCode = archiveRes?.code ?? archiveRes?.data?.code;
          if (!opts?.force && errCode === "SESSION_BUSY") {
            return { ok: false, requiresConfirm: true };
          }
          recordError(archiveRes, "归档外部引擎会话失败");
          return { ok: false };
        }
        const resSession =
          archiveRes.data &&
          typeof archiveRes.data === "object" &&
          "session" in archiveRes.data &&
          typeof archiveRes.data.session === "object" &&
          archiveRes.data.session !== null
            ? (archiveRes.data.session as Record<string, unknown>)
            : undefined;
        const archivedAtMs =
          typeof resSession?.archivedAtMs === "number" &&
          Number.isFinite(resSession.archivedAtMs)
            ? resSession.archivedAtMs
            : Date.now();
        const prevActiveId = state.activeSessionId;
        const prevSessions = [...state.sessions];
        if (target) {
          const mutable = target as MutableSessionArchiveFields;
          mutable.archived = true;
          mutable.status = "archived";
          mutable.archivedAtMs = archivedAtMs;
        }
        delete state.pendingApprovalsBySession[sessionId];
        delete state.pendingQuestionsBySession[sessionId];
        if (state.queuedMessagesBySession) {
          delete state.queuedMessagesBySession[sessionId];
        }
        const undoId = `undo-${Date.now()}`;
        if (target) {
          state.lastUndoArchive = {
            undoId,
            sessionId,
            title: target.title,
            wasActive: prevActiveId === sessionId,
            previousActiveSessionId: prevActiveId,
          };
        }
        const transition = reconcileActiveSession(state, {
          affectedSessionIds: new Set([sessionId]),
          prevSessions,
        });
        if (transition.changed && transition.nextActiveSession) {
          transition.nextActiveSession.unread = false;
        }
        emit();
        if (transition.changed) {
          if (onActiveSessionTransition) {
            onActiveSessionTransition(transition);
          } else {
            const next = transition.nextActiveSession;
            if (next) {
              void followActive(next.hostId, next.id);
              if (next.hostId && next.cwd) {
                onGitRefresh?.(next.hostId, next.cwd, next.id);
              }
            }
          }
        }
        return { ok: true, undoId };
      }
      const res = await safeInvoke(() =>
        api.sessions?.archive({ nodeId, sessionId, stopActivity: opts?.force }),
      );
      if (!res?.ok) {
        if (
          !opts?.force &&
          (res?.code === "workspace/session-active" ||
            res?.error?.includes("session-active"))
        ) {
          return { ok: false, requiresConfirm: true };
        }
        recordError(res, "归档会话失败");
        return { ok: false };
      }
      const prevActiveId = state.activeSessionId;
      const prevSessions = [...state.sessions];
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        const mutable = target as MutableSessionArchiveFields;
        mutable.archived = true;
        mutable.status = "archived";
        mutable.archivedAtMs = Date.now();
      }
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      if (state.queuedMessagesBySession) {
        delete state.queuedMessagesBySession[sessionId];
      }
      const undoId = `undo-${Date.now()}`;
      if (target) {
        state.lastUndoArchive = {
          undoId,
          sessionId,
          title: target.title,
          wasActive: prevActiveId === sessionId,
          previousActiveSessionId: prevActiveId,
        };
      }
      const transition = reconcileActiveSession(state, {
        affectedSessionIds: new Set([sessionId]),
        prevSessions,
      });
      if (transition.changed && transition.nextActiveSession) {
        transition.nextActiveSession.unread = false;
      }
      emit();
      if (transition.changed) {
        if (onActiveSessionTransition) {
          onActiveSessionTransition(transition);
        } else {
          if (transition.previousActiveId) {
            if (isAcpSessionId(transition.previousActiveId)) {
              acpPoller?.stopPolling(transition.previousActiveId);
            } else {
              void safeInvoke(() =>
                api.sessions?.unfollow?.({
                  nodeId:
                    transition.previousActiveSession?.hostId ?? nodeId,
                  sessionId: transition.previousActiveId!,
                }),
              );
            }
          }
          const next = transition.nextActiveSession;
          if (next) {
            void followActive(next.hostId, next.id);
            if (next.hostId && next.cwd) {
              onGitRefresh?.(next.hostId, next.cwd, next.id);
            }
          }
        }
      }
      return { ok: true, undoId };
    },
    async restoreSession(sessionId) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) {
        return {
          ok: false,
          code: "SESSION_NOT_FOUND",
          error: "未找到对应会话或主机节点",
        };
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      if (isAcpSessionId(sessionId)) {
        const res = await safeInvoke(() =>
          api.acp?.sessionRestore?.({
            nodeId: target?.hostId ?? nodeId,
            sessionId,
          }),
        );
        if (!res?.ok || (res.data && res.data.ok === false)) {
          const code = res?.code ?? res?.data?.code;
          const rawErr = res?.error ?? res?.data?.error;
          if (code === "CWD_MISSING") {
            if (target) {
              (target as MutableSessionArchiveFields).cwdExists = false;
              emit();
            }
            const errMsg = rawErr || "原目录或 Worktree 已不存在，无法恢复";
            return { ok: false, code: "CWD_MISSING", error: errMsg };
          }
          recordError(res, "恢复外部引擎会话失败");
          return {
            ok: false,
            ...(code ? { code } : {}),
            error: rawErr ? formatUserError(rawErr) : "恢复外部引擎会话失败",
          };
        }
        const matchingUndo =
          state.lastUndoArchive?.sessionId === sessionId
            ? state.lastUndoArchive
            : null;
        const shouldActivate =
          Boolean(matchingUndo?.wasActive) ||
          (state.activeSessionId === null && !state.draftSession);
        if (target) {
          const mutable = target as MutableSessionArchiveFields;
          mutable.archived = false;
          mutable.status = "idle";
          mutable.archivedAtMs = undefined;
          mutable.cwdExists = true;
          mutable.updatedAtMs = Date.now();
        }
        if (state.lastUndoArchive?.sessionId === sessionId)
          state.lastUndoArchive = null;
        if (target && shouldActivate) {
          if (state.draftSession) {
            delete state.messagesBySession[state.draftSession.id];
            state.draftSession = null;
          }
          state.activeSessionId = sessionId;
          target.unread = false;
          emit();
          await followActive(target.hostId, sessionId);
          if (target.hostId && target.cwd) {
            onGitRefresh?.(target.hostId, target.cwd, sessionId);
          }
          return { ok: true };
        }
        emit();
        return { ok: true };
      }
      const res = await safeInvoke(() =>
        api.sessions?.restore({ nodeId, sessionId }),
      );
      if (!res?.ok) {
        recordError(res, "恢复会话失败");
        return {
          ok: false,
          ...(res?.code ? { code: res.code } : {}),
          error: res?.error ? formatUserError(res.error) : "恢复会话失败",
        };
      }
      const matchingUndo =
        state.lastUndoArchive?.sessionId === sessionId
          ? state.lastUndoArchive
          : null;
      const shouldActivate =
        Boolean(matchingUndo?.wasActive) ||
        (state.activeSessionId === null && !state.draftSession);
      if (target) {
        const mutable = target as MutableSessionArchiveFields;
        mutable.archived = false;
        mutable.status = "idle";
        mutable.archivedAtMs = undefined;
      }
      if (state.lastUndoArchive?.sessionId === sessionId)
        state.lastUndoArchive = null;
      if (target && shouldActivate) {
        if (state.draftSession) {
          delete state.messagesBySession[state.draftSession.id];
          state.draftSession = null;
        }
        state.activeSessionId = sessionId;
        target.unread = false;
        emit();
        await followActive(target.hostId, sessionId);
        if (target.hostId && target.cwd) {
          onGitRefresh?.(target.hostId, target.cwd, sessionId);
        }
        return { ok: true };
      }
      emit();
      return { ok: true };
    },
    async deleteSession(sessionId, opts) {
      if (!isAcpSessionId(sessionId)) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "原生会话暂不支持永久删除，请保留在已归档中",
        };
      }
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) {
        return {
          ok: false,
          code: "SESSION_NOT_FOUND",
          error: "未找到对应会话或主机节点",
        };
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      const busy = Boolean(
        target &&
          (target.status === "running" ||
            target.status === "approval" ||
            target.status === "question"),
      );
      if (busy && !opts?.force) {
        return {
          ok: false,
          code: "SESSION_BUSY",
          error: "会话正在运行，请先停止或确认强制删除",
        };
      }
      acpPoller?.stopPolling(sessionId);
      const res = await safeInvoke(() =>
        api.acp?.sessionDelete?.({
          nodeId: target?.hostId ?? nodeId,
          sessionId,
          ...(opts?.force ? { force: true } : {}),
        }),
      );
      if (!res?.ok || (res.data && res.data.ok === false)) {
        const code = res?.code ?? res?.data?.code;
        const rawErr = res?.error ?? res?.data?.error;
        if (code !== "SESSION_BUSY") {
          recordError(res, "永久删除外部引擎会话失败");
        }
        return {
          ok: false,
          ...(code ? { code } : {}),
          error: rawErr ? formatUserError(rawErr) : "永久删除外部引擎会话失败",
        };
      }
      const prevSessions = [...state.sessions];
      state.sessions = state.sessions.filter((s) => s.id !== sessionId);
      delete state.messagesBySession[sessionId];
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      if (state.queuedMessagesBySession) {
        delete state.queuedMessagesBySession[sessionId];
      }
      if (state.lastUndoArchive?.sessionId === sessionId) {
        state.lastUndoArchive = null;
      }
      const transition = reconcileActiveSession(state, {
        affectedSessionIds: new Set([sessionId]),
        prevSessions,
      });
      if (transition.changed && transition.nextActiveSession) {
        transition.nextActiveSession.unread = false;
      }
      emit();
      if (transition.changed) {
        if (onActiveSessionTransition) {
          onActiveSessionTransition(transition);
        } else {
          const next = transition.nextActiveSession;
          if (next) {
            void followActive(next.hostId, next.id);
            if (next.hostId && next.cwd) {
              onGitRefresh?.(next.hostId, next.cwd, next.id);
            }
          }
        }
      }
      return { ok: true };
    },
    async undoArchiveSession() {
      const sid = state.lastUndoArchive?.sessionId;
      if (!sid) return;
      await actions.restoreSession(sid);
    },
    async togglePinSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      const nextPinned = !target.pinned;
      const res = await safeInvoke(() =>
        api.sessions?.pin({
          nodeId: target.hostId,
          sessionId,
          pinned: nextPinned,
        }),
      );
      if (!res?.ok) {
        recordError(res, "置顶操作失败");
        return;
      }
      target.pinned = nextPinned;
      emit();
    },
    async reorderSessionInWorkspace(workspaceId, fromSessionId, toSessionId) {
      const nodeId = nodeIdFor(fromSessionId);
      if (!nodeId || fromSessionId === toSessionId) return;
      const realWsId =
        resolveWorkspaceId(nodeId, workspaceId) ??
        state.sessions.find((s) => s.id === fromSessionId)?.workspaceId ??
        workspaceId;
      const res = await safeInvoke(() =>
        api.sessions?.reorder({
          nodeId,
          workspaceId: realWsId,
          sessionId: fromSessionId,
          beforeSessionId: toSessionId,
        }),
      );
      if (!res?.ok) {
        recordError(res, "调整会话排序失败");
        return;
      }
      await hydrateAndSync(nodeId);
    },
    async forkSession(sessionId, opts) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return null;
      const res = await safeInvoke(() =>
        api.sessions?.fork({ nodeId, sessionId, atSeq: opts?.atSeq }),
      );
      if (!res?.ok) {
        recordError(res, "分叉会话失败");
        return null;
      }
      await hydrateAndSync(nodeId);
      const newId = extractCreatedSessionId(res.data);
      const created = newId
        ? (state.sessions.find((s) => s.id === newId) ?? null)
        : null;
      if (created) {
        if (state.draftSession) {
          delete state.messagesBySession[state.draftSession.id];
          state.draftSession = null;
        }
        state.activeSessionId = created.id;
        emit();
        await followActive(nodeId, created.id);
      }
      return created ? structuredClone(created) : null;
    },
    async stopRun(sessionId) {
      await actions.stopSession(sessionId);
    },
    async stopSession(sessionId) {
      if (state.draftSession?.id === sessionId) return;
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return;

      abortingSessions?.set(sessionId, Date.now() + 15_000);
      optimisticRunningUntil?.delete(sessionId);

      const queuedMap =
        state.queuedMessagesBySession ??
        ((
          state as {
            queuedMessagesBySession?: Record<
              string,
              readonly QueuedMessageItem[]
            >;
          }
        ).queuedMessagesBySession = {});
      const existingQueue = queuedMap[sessionId] ?? [];
      const backendQueueItemIds = existingQueue
        .map((item) => item.id)
        .filter((id) => Boolean(id) && !id.startsWith("opt-"));

      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      markStepEnded(state, sessionId);
      queuedMap[sessionId] = [];
      const target = state.sessions.find((s) => s.id === sessionId);
      const prevStatus = target?.status;
      if (
        target &&
        (target.status === "running" ||
          target.status === "approval" ||
          target.status === "question")
      ) {
        target.status = "idle";
      }
      if (target) target.queuedCount = 0;
      emit();

      if (isAcpSessionId(sessionId)) {
        acpPoller?.stopPolling(sessionId);
        const res = await safeInvoke(() =>
          api.acp?.sessionCancel({ nodeId, sessionId }),
        );
        if (!res?.ok) {
          if (res?.code === "SUBAGENT_NOT_CANCELLABLE") {
            abortingSessions?.delete(sessionId);
            if (target && prevStatus) {
              target.status = prevStatus;
              emit();
            }
            if (prevStatus === "running" || prevStatus === "approval") {
              acpPoller?.startPolling(nodeId, sessionId);
            }
          }
          recordError(res, "停止外部引擎会话失败");
          return;
        }
        return;
      }

      if (backendQueueItemIds.length > 0 && api.sessions?.updateQueue) {
        await Promise.allSettled(
          backendQueueItemIds.map((itemId) =>
            safeInvoke(() =>
              api.sessions?.updateQueue?.({
                nodeId,
                sessionId,
                itemId,
                action: { kind: "remove" },
              }),
            ),
          ),
        );
      }

      const isSubagent = target?.origin === "subagent";
      const stopReq = {
        nodeId,
        sessionId,
        ...(isSubagent ? { isSubagent: true } : {}),
      };
      const res = await safeInvoke(() => api.sessions?.stop(stopReq));
      if (!res?.ok) {
        const abortRes = await safeInvoke(() => api.chat?.abort(stopReq));
        if (!abortRes?.ok) {
          recordError(abortRes ?? res, "停止运行失败");
          return;
        }
      }
    },
    async removeQueuedMessage(sessionId, itemId) {
      const queuedMap =
        state.queuedMessagesBySession ??
        ((
          state as {
            queuedMessagesBySession?: Record<
              string,
              readonly QueuedMessageItem[]
            >;
          }
        ).queuedMessagesBySession = {});
      const prev = queuedMap[sessionId] ?? [];
      const next = prev.filter((item) => item.id !== itemId);
      queuedMap[sessionId] = next;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) target.queuedCount = next.length;
      emit();

      if (itemId.startsWith("opt-")) return;
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId || !api.sessions?.updateQueue) return;

      const res = await safeInvoke(() =>
        api.sessions?.updateQueue?.({
          nodeId,
          sessionId,
          itemId,
          action: { kind: "remove" },
        }),
      );
      if (!res?.ok) {
        const code = res?.code ?? "";
        const err = res?.error ?? "";
        if (
          code.includes("queue-item-not-found") ||
          err.includes("queue-item-not-found") ||
          err.includes("no longer pending")
        ) {
          return;
        }
        queuedMap[sessionId] = prev;
        if (target) target.queuedCount = prev.length;
        recordError(res, "移除排队消息失败");
      }
    },
    async sendPrompt(sessionId, text, mode) {
      await actions.sendMessage(sessionId, text, { mode });
    },
    async sendMessage(sessionId, content, opts) {
      const draft =
        state.draftSession?.id === sessionId ? state.draftSession : null;
      if (draft && materializingDrafts.has(draft)) return;

      const session = draft ?? state.sessions.find((s) => s.id === sessionId);
      if (!draft && session?.archived) {
        const error = "该会话已归档，请先恢复后再发送消息";
        state.lastError = error;
        emit();
        return { ok: false, error };
      }

      const nodeId = draft?.hostId ?? nodeIdFor(sessionId);
      if (!nodeId) {
        recordError(undefined, "无法确定目标宿主节点");
        return;
      }
      const isSubagentSession = session?.origin === "subagent";
      const catalog = state.modelCatalogByNode[nodeId];
      const configuredCount = (catalog ?? []).filter(
        (m) => m.configured,
      ).length;
      if (
        !isSubagentSession &&
        configuredCount === 0 &&
        (catalog !== undefined || !(session?.provider && session?.model))
      ) {
        state.lastError = formatUserError("has no provider/model");
        emit();
        return;
      }
      const attachments =
        opts?.attachments && opts.attachments.length > 0
          ? structuredClone(opts.attachments)
          : undefined;
      const serializedText = serializePromptWithAttachments(
        content,
        attachments,
      );
      const mode = opts?.mode ?? "send";

      if (draft) {
        materializingDrafts.add(draft);
        if (opts?.model && !draft.model) draft.model = opts.model;
        if (opts?.effort && !draft.effort) draft.effort = opts.effort;
        if (opts?.permissionPreset)
          draft.permissionPreset = opts.permissionPreset as PermissionMode;
        const optimisticMsg: MessageItem = {
          id: `u-${Date.now()}`,
          seq: nextSeqFor(state.messagesBySession[draft.id] ?? []),
          role: "user",
          content,
          ...(attachments ? { attachments } : {}),
          timestamp: formatClockTime(Date.now()),
          createdAt: Date.now(),
          mode,
        };
        const draftMsgs = state.messagesBySession[draft.id] ?? [];
        draftMsgs.push(optimisticMsg);
        state.messagesBySession[draft.id] = draftMsgs;
        draft.status = "running";
        draft.draftPrefill = undefined;
        state.lastError = null;
        emit();

        const rollbackDraft = (): void => {
          if (state.draftSession === draft) {
            const list = state.messagesBySession[draft.id];
            if (list) {
              const idx = list.findIndex((m) => m.id === optimisticMsg.id);
              if (idx >= 0) list.splice(idx, 1);
            }
          }
          draft.status = "idle";
          draft.draftPrefill = content;
        };

        try {
          let worktreeResult:
            | {
                readonly worktreePath: string;
                readonly branch: string;
                readonly repoRoot: string;
                readonly isManagedWorktree: boolean;
                readonly createdNew: boolean;
              }
            | undefined;

          if (draft.draftGit?.mode === "existing-worktree") {
            const targetCwd = draft.draftGit.worktreePath?.trim() ?? "";
            if (!targetCwd) {
              rollbackDraft();
              const error = "请选择有效的 Worktree";
              state.lastError = error;
              emit();
              return { ok: false, error };
            }
            const draftGitStatus = draft.cwd.trim()
              ? state.gitStatusByCwd[workspaceGitKey(nodeId, draft.cwd.trim())]
              : undefined;
            const targetGitStatus =
              state.gitStatusByCwd[workspaceGitKey(nodeId, targetCwd)];
            const mainRepoRoot =
              draft.mainRepoRoot?.trim() ||
              draftGitStatus?.mainRepoRoot?.trim() ||
              draft.repoRoot?.trim() ||
              targetGitStatus?.mainRepoRoot?.trim() ||
              draft.cwd.trim();
            const cachedBucket = mainRepoRoot
              ? state.worktreesByRepo[workspaceGitKey(nodeId, mainRepoRoot)]
              : undefined;
            const cachedWtEntry = cachedBucket?.worktrees.find((w) =>
              sameWorkspacePath(w.path, targetCwd),
            );
            const wtBranch =
              draft.draftGit.worktreeBranch?.trim() ||
              targetGitStatus?.branch?.trim() ||
              cachedWtEntry?.branch?.trim() ||
              "";
            const isManagedWorktree =
              draft.draftGit.isManagedWorktree ??
              cachedWtEntry?.isManaged ??
              isLikelyManagedWorktreePath(targetCwd, cachedBucket?.managedRoot);
            worktreeResult = {
              worktreePath: targetCwd,
              branch: wtBranch,
              repoRoot: mainRepoRoot,
              isManagedWorktree,
              createdNew: false,
            };
          } else if (draft.draftGit?.mode === "worktree" && draft.cwd.trim()) {
            const customBranchName = draft.draftGit?.branchName?.trim();
            if (customBranchName) {
              const branchErr = validateWorktreeBranchName(customBranchName);
              if (branchErr) {
                rollbackDraft();
                recordError(undefined, branchErr);
                return;
              }
            }
            if (!api.workspaces?.gitWorktreeCreate) {
              rollbackDraft();
              recordError(
                undefined,
                "当前宿主暂不支持创建 Git Worktree，已取消发送",
              );
              return;
            }
            const baseRef = draft.draftGit?.baseBranch?.trim();
            const wtRes = await safeInvoke(() =>
              api.workspaces?.gitWorktreeCreate?.({
                nodeId,
                cwd: draft.cwd.trim(),
                ...(baseRef ? { baseRef } : {}),
                ...(customBranchName ? { branchName: customBranchName } : {}),
              }),
            );
            const wtPath = wtRes?.ok ? wtRes.data?.worktreePath?.trim() : "";
            if (!wtRes?.ok || !wtRes.data?.ok || !wtPath) {
              rollbackDraft();
              recordError(
                wtRes,
                "创建 Git Worktree 失败，已取消发送以避免在主仓库中执行",
              );
              return;
            }
            const wtBranch = wtRes.data.branch?.trim() || draft.branch;
            const wtRepoRoot =
              wtRes.data.git?.mainRepoRoot?.trim() ||
              wtRes.data.repoRoot?.trim() ||
              draft.mainRepoRoot?.trim() ||
              draft.repoRoot?.trim() ||
              draft.cwd.trim();
            if (wtRes.data.git) {
              state.gitStatusByCwd[workspaceGitKey(nodeId, wtPath)] = {
                ...wtRes.data.git,
                isWorktree: true,
                mainRepoRoot:
                  wtRes.data.git.mainRepoRoot?.trim() || wtRepoRoot,
              };
            }
            upsertWorktreeCacheEntry(state, nodeId, {
              repoRoot: wtRepoRoot,
              entry: {
                path: wtPath,
                branch: wtBranch,
                ...(wtRes.data.git?.headSha
                  ? { headSha: wtRes.data.git.headSha }
                  : {}),
                detached: wtRes.data.git?.detached ?? false,
                isMain: false,
                isManaged: true,
                pathExists: true,
                dirtyCount: wtRes.data.git?.dirtyCount ?? 0,
                prunable: false,
              },
            });
            onWorktreeListRefresh?.(nodeId, wtRepoRoot);
            worktreeResult = {
              worktreePath: wtPath,
              branch: wtBranch,
              repoRoot: wtRepoRoot,
              isManagedWorktree: true,
              createdNew: true,
            };
          }

          const targetProvider =
            draft.provider ??
            (isAcpProvider(state.activeProvider)
              ? state.activeProvider
              : undefined);
          if (isAcpProvider(targetProvider)) {
            const driverId = acpDriverIdFromProvider(targetProvider!);
            const cwd =
              worktreeResult?.worktreePath ?? (draft.cwd?.trim() || "/");
            const created = await safeInvoke(() =>
              api.acp?.sessionCreate({ nodeId, driverId, cwd }),
            );
            const createdSess =
              created?.ok &&
              typeof created.data === "object" &&
              created.data !== null
                ? ((created.data as Record<string, unknown>).session as
                    Record<string, unknown> | undefined)
                : undefined;
            const newAcpId =
              typeof createdSess?.sessionId === "string"
                ? createdSess.sessionId
                : undefined;
            if (!created?.ok || !newAcpId) {
              rollbackDraft();
              recordError(created, "启动外部引擎会话失败");
              return;
            }

            const cfgTasks: Promise<unknown>[] = [];
            if (draft.model && draft.model !== "default") {
              cfgTasks.push(
                safeInvoke(() =>
                  api.acp?.sessionConfig({
                    nodeId,
                    sessionId: newAcpId,
                    configId: "model",
                    value: draft.model!,
                  }),
                ),
              );
            }
            if (draft.effort) {
              cfgTasks.push(
                safeInvoke(() =>
                  api.acp?.sessionConfig({
                    nodeId,
                    sessionId: newAcpId,
                    configId: "thought_level",
                    value: draft.effort!,
                  }),
                ),
              );
            }
            if (cfgTasks.length > 0) await Promise.all(cfgTasks);

            const {
              isDraft: _dropDraft,
              draftPrefill: _dropPrefill,
              draftGit: _dropDraftGit,
              workspaceId: prevWorkspaceId,
              ...rest
            } = draft;
            const optimisticTitle = buildOptimisticSessionTitle(content);
            const initialTitle =
              (!rest.title || rest.title === DEFAULT_SESSION_TITLE) &&
              optimisticTitle
                ? optimisticTitle
                : rest.title;
            const effectiveBranch = worktreeResult
              ? worktreeResult.branch
              : rest.branch;
            const wtHost = state.hosts.find((h) => h.id === nodeId);
            const wtMainWs = worktreeResult
              ? (wtHost?.workspaceEntries?.find(
                  (e) =>
                    !e.isWorktree &&
                    sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
                ) ??
                wtHost?.workspaceEntries?.find((e) =>
                  sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
                ))
              : undefined;
            const effectiveProject = worktreeResult
              ? wtMainWs?.project ||
                rest.project ||
                pathBaseName(worktreeResult.repoRoot)
              : rest.project;
            const realSession: SessionItem = {
              ...rest,
              project: effectiveProject,
              ...(worktreeResult
                ? {
                    cwd: worktreeResult.worktreePath,
                    branch: effectiveBranch,
                    isWorktree: true,
                    isManagedWorktree: worktreeResult.isManagedWorktree,
                    ...(effectiveBranch
                      ? { baselineBranch: effectiveBranch }
                      : {}),
                    repoRoot: worktreeResult.repoRoot,
                    mainRepoRoot: worktreeResult.repoRoot,
                    telemetry: { ...rest.telemetry, branch: effectiveBranch },
                  }
                : {
                    ...(prevWorkspaceId
                      ? { workspaceId: prevWorkspaceId }
                      : {}),
                    ...(!rest.isWorktree && effectiveBranch
                      ? { baselineBranch: effectiveBranch }
                      : {}),
                  }),
              id: newAcpId,
              title: initialTitle,
              provider: targetProvider,
              engineLabel: driverId,
              cwdExists: true,
              updatedLabel: "刚刚",
              updatedAtMs: Date.now(),
              status: "running",
            };
            const existingIdx = state.sessions.findIndex(
              (s) => s.id === newAcpId,
            );
            if (existingIdx >= 0)
              state.sessions[existingIdx] = {
                ...state.sessions[existingIdx]!,
                ...realSession,
              };
            else state.sessions.unshift(realSession);
            const wasActiveDraft = state.draftSession === draft;
            const draftMsgsForAcp = wasActiveDraft
              ? (state.messagesBySession[draft.id] ?? [optimisticMsg])
              : [optimisticMsg];
            state.messagesBySession[newAcpId] = draftMsgsForAcp;
            if (wasActiveDraft) {
              delete state.messagesBySession[draft.id];
              state.draftSession = null;
              state.activeSessionId = newAcpId;
              state.activeWorkspace = {
                hostId: realSession.hostId,
                project: realSession.project,
                cwd: realSession.cwd,
                ...(realSession.isWorktree
                  ? { worktreePath: realSession.cwd }
                  : {}),
              };
            }
            emit();
            if (worktreeResult && !worktreeResult.createdNew) {
              onGitRefresh?.(nodeId, worktreeResult.worktreePath, newAcpId);
            }

            const promptRes = await safeInvoke(() =>
              api.acp?.sessionPrompt({
                nodeId,
                sessionId: newAcpId,
                text: serializedText,
                async: true,
              }),
            );
            if (!promptRes?.ok) {
              const curMsgs = state.messagesBySession[newAcpId];
              if (curMsgs) {
                state.messagesBySession[newAcpId] = curMsgs.filter(
                  (m) => m.id !== optimisticMsg.id,
                );
              }
              const targetAcp = state.sessions.find((s) => s.id === newAcpId);
              if (targetAcp) {
                targetAcp.status = "idle";
                targetAcp.draftPrefill = content;
              }
              state.lastError = promptRes?.error?.trim()
                ? formatUserError(promptRes.error)
                : "发送消息到外部引擎失败";
              emit();
              return;
            }
            acpPoller?.startPolling(nodeId, newAcpId);
            return;
          }

          const resolvedWsId = worktreeResult
            ? undefined
            : (draft.workspaceId ??
              resolveWorkspaceId(nodeId, draft.project || draft.cwd));
          const createReq = worktreeResult
            ? { nodeId, cwd: worktreeResult.worktreePath }
            : resolvedWsId
              ? { nodeId, workspaceId: resolvedWsId }
              : draft.cwd && isFilesystemPath(draft.cwd)
                ? { nodeId, cwd: draft.cwd }
                : { nodeId };
          const createdRes = await safeInvoke(() =>
            api.sessions?.create(createReq),
          );
          const realSessionId = createdRes?.ok
            ? extractCreatedSessionId(createdRes.data)
            : undefined;
          if (!createdRes?.ok || !realSessionId) {
            rollbackDraft();
            recordError(createdRes, "创建会话失败");
            return;
          }

          if (draft.provider && draft.model) {
            await safeInvoke(() =>
              api.models?.select({
                nodeId,
                sessionId: realSessionId,
                provider: draft.provider!,
                model: draft.model!,
                ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
              }),
            );
          }

          const req = {
            nodeId,
            sessionId: realSessionId,
            text: serializedText,
            attachments: undefined,
          };
          const sendRes = await safeInvoke(() =>
            mode === "steer"
              ? api.chat?.steer(req)
              : mode === "queue"
                ? api.chat?.queue(req)
                : api.chat?.send(req),
          );

          const {
            isDraft: _dropDraft,
            draftPrefill: _dropPrefill,
            draftGit: _dropDraftGit,
            workspaceId: prevWorkspaceId,
            ...rest
          } = draft;
          const optimisticTitle = sendRes?.ok
            ? buildOptimisticSessionTitle(content)
            : undefined;
          const initialTitle =
            (!rest.title || rest.title === DEFAULT_SESSION_TITLE) &&
            optimisticTitle
              ? optimisticTitle
              : rest.title;
          const effectiveBranch = worktreeResult
            ? worktreeResult.branch
            : rest.branch;
          const wtHost = state.hosts.find((h) => h.id === nodeId);
          const wtMainWs = worktreeResult
            ? (wtHost?.workspaceEntries?.find(
                (e) =>
                  !e.isWorktree &&
                  sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
              ) ??
              wtHost?.workspaceEntries?.find((e) =>
                sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
              ))
            : undefined;
          const effectiveProject = worktreeResult
            ? wtMainWs?.project ||
              rest.project ||
              pathBaseName(worktreeResult.repoRoot)
            : rest.project;
          const realSession: SessionItem = {
            ...rest,
            project: effectiveProject,
            ...(worktreeResult
              ? {
                  cwd: worktreeResult.worktreePath,
                  branch: effectiveBranch,
                  isWorktree: true,
                  isManagedWorktree: worktreeResult.isManagedWorktree,
                  ...(effectiveBranch
                    ? { baselineBranch: effectiveBranch }
                    : {}),
                  repoRoot: worktreeResult.repoRoot,
                  mainRepoRoot: worktreeResult.repoRoot,
                  telemetry: { ...rest.telemetry, branch: effectiveBranch },
                }
              : {
                  ...(prevWorkspaceId ? { workspaceId: prevWorkspaceId } : {}),
                  ...(!rest.isWorktree && effectiveBranch
                    ? { baselineBranch: effectiveBranch }
                    : {}),
                }),
            id: realSessionId,
            title: initialTitle,
            cwdExists: true,
            updatedLabel: "刚刚",
            updatedAtMs: Date.now(),
            status: sendRes?.ok ? "running" : "idle",
            ...(!sendRes?.ok ? { draftPrefill: content } : {}),
          };
          const existingIdx = state.sessions.findIndex(
            (s) => s.id === realSessionId,
          );
          if (existingIdx >= 0)
            state.sessions[existingIdx] = {
              ...state.sessions[existingIdx]!,
              ...realSession,
            };
          else state.sessions.unshift(realSession);

          const wasActiveDraft = state.draftSession === draft;
          const prevMsgs = wasActiveDraft
            ? (state.messagesBySession[draft.id] ?? [])
            : [optimisticMsg];
          if (sendRes?.ok) {
            abortingSessions?.delete(realSessionId);
            optimisticRunningUntil?.set(realSessionId, Date.now() + 8_000);
            state.messagesBySession[realSessionId] = prevMsgs;
          } else {
            state.messagesBySession[realSessionId] = prevMsgs.filter(
              (m) => m.id !== optimisticMsg.id,
            );
            state.lastError = sendRes?.error?.trim()
              ? formatUserError(sendRes.error)
              : "发送消息失败";
          }
          if (wasActiveDraft) {
            delete state.messagesBySession[draft.id];
            state.draftSession = null;
            state.activeSessionId = realSessionId;
            state.activeWorkspace = {
              hostId: realSession.hostId,
              project: realSession.project,
              cwd: realSession.cwd,
              ...(realSession.isWorktree
                ? { worktreePath: realSession.cwd }
                : {}),
            };
          }
          emit();
          if (worktreeResult && !worktreeResult.createdNew) {
            onGitRefresh?.(nodeId, worktreeResult.worktreePath, realSessionId);
          }
          if (wasActiveDraft) void followActive(nodeId, realSessionId);
          void hydrateAndSync(nodeId);
          return;
        } finally {
          materializingDrafts.delete(draft);
        }
      }

      abortingSessions?.delete(sessionId);

      // Route to external ACP engine when the session is bound to an `acp:*` provider or `acp-*` session
      const targetProvider =
        session?.provider ??
        (isAcpProvider(state.activeProvider)
          ? state.activeProvider
          : undefined);
      if (isAcpSessionId(sessionId) || isAcpProvider(targetProvider)) {
        // Optimistically append user message & enter running state immediately so the
        // UI transitions into the conversation view with zero perceived freeze while
        // the external ACP subprocess cold-starts in the background.
        const initialList = state.messagesBySession[sessionId] ?? [];
        const userMsgId = `u-${Date.now()}`;
        initialList.push({
          id: userMsgId,
          seq: nextSeqFor(initialList),
          role: "user",
          content,
          ...(attachments ? { attachments } : {}),
          timestamp: formatClockTime(Date.now()),
          createdAt: Date.now(),
          mode,
        });
        state.messagesBySession[sessionId] = initialList;
        if (session && !session.archived) session.status = "running";
        emit();

        let activeAcpId = sessionId;
        if (!isAcpSessionId(activeAcpId)) {
          const driverId = acpDriverIdFromProvider(targetProvider!);
          const cwd = session?.cwd?.trim() || "/";
          const created = await safeInvoke(() =>
            api.acp?.sessionCreate({ nodeId, driverId, cwd }),
          );
          const createdSess =
            created?.ok &&
            typeof created.data === "object" &&
            created.data !== null
              ? ((created.data as Record<string, unknown>).session as
                  Record<string, unknown> | undefined)
              : undefined;
          const newAcpId =
            typeof createdSess?.sessionId === "string"
              ? createdSess.sessionId
              : undefined;
          if (!created?.ok || !newAcpId) {
            if (session) session.status = "idle";
            recordError(created, "启动外部引擎会话失败");
            return;
          }
          // Apply chosen model & reasoning effort if specified (in parallel to minimize latency)
          const cfgTasks: Promise<unknown>[] = [];
          if (session?.model && session.model !== "default") {
            cfgTasks.push(
              safeInvoke(() =>
                api.acp?.sessionConfig({
                  nodeId,
                  sessionId: newAcpId,
                  configId: "model",
                  value: session.model!,
                }),
              ),
            );
          }
          if (session?.effort) {
            cfgTasks.push(
              safeInvoke(() =>
                api.acp?.sessionConfig({
                  nodeId,
                  sessionId: newAcpId,
                  configId: "thought_level",
                  value: session.effort!,
                }),
              ),
            );
          }
          if (cfgTasks.length > 0) await Promise.all(cfgTasks);

          activeAcpId = newAcpId;
          if (session) {
            const oldId = session.id;
            session.id = newAcpId;
            session.provider = targetProvider;
            if (state.activeSessionId === oldId)
              state.activeSessionId = newAcpId;
            const prevMsgs = state.messagesBySession[oldId];
            if (prevMsgs) {
              state.messagesBySession[newAcpId] = prevMsgs;
              delete state.messagesBySession[oldId];
            }
            emit();
          }
        }

        const promptRes = await safeInvoke(() =>
          api.acp?.sessionPrompt({
            nodeId,
            sessionId: activeAcpId,
            text: serializedText,
            async: true,
          }),
        );
        if (!promptRes?.ok) {
          if (session) session.status = "idle";
          state.lastError = promptRes?.error?.trim()
            ? formatUserError(promptRes.error)
            : "发送消息到外部引擎失败";
          emit();
          return;
        }
        abortingSessions?.delete(activeAcpId);
        optimisticRunningUntil?.set(activeAcpId, Date.now() + 8_000);
        acpPoller?.startPolling(nodeId, activeAcpId);
        return;
      }

      const isBusy = Boolean(
        session &&
        (session.status === "running" ||
          session.status === "approval" ||
          session.status === "question"),
      );
      const shouldQueue = isBusy || mode === "queue";
      const displayText = content.trim() || serializedText.trim();
      const prevRealQueuedCount = shouldQueue
        ? (state.queuedMessagesBySession?.[sessionId] ?? []).filter(
            (q) => !q.id.startsWith("opt-") && q.text.trim() === displayText,
          ).length
        : 0;

      const isSubagent = session?.origin === "subagent";
      const clientTimeZone = isSubagent
        ? (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone;
            } catch {
              return undefined;
            }
          })()
        : undefined;
      const req = {
        nodeId,
        sessionId,
        text: serializedText,
        attachments: undefined,
        ...(isSubagent
          ? {
              isSubagent: true,
              subagentMode: session?.subagentMode ?? ("unknown" as const),
              ...(clientTimeZone ? { clientTimeZone } : {}),
            }
          : {}),
      };
      const res = await safeInvoke(() =>
        mode === "steer"
          ? api.chat?.steer(req)
          : mode === "queue"
            ? api.chat?.queue(req)
            : api.chat?.send(req),
      );
      if (!res?.ok) {
        state.lastError = res?.error?.trim()
          ? formatUserError(res.error)
          : "发送消息失败";
        emit();
        return;
      }
      if (shouldQueue) {
        const queuedMap =
          state.queuedMessagesBySession ??
          ((
            state as {
              queuedMessagesBySession?: Record<
                string,
                readonly QueuedMessageItem[]
              >;
            }
          ).queuedMessagesBySession = {});
        const curQueue = queuedMap[sessionId] ?? [];
        const curRealQueuedCount = curQueue.filter(
          (q) => !q.id.startsWith("opt-") && q.text.trim() === displayText,
        ).length;
        if (curRealQueuedCount <= prevRealQueuedCount) {
          const optItem: QueuedMessageItem = {
            id: `opt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            queue: mode === "steer" ? "next-step" : "next-turn",
            text: displayText || "[附件]",
            createdAt: Date.now(),
          };
          const nextQueue = [...curQueue, optItem];
          queuedMap[sessionId] = nextQueue;
          if (session) session.queuedCount = nextQueue.length;
        }
        emit();
        return;
      }
      const list = state.messagesBySession[sessionId] ?? [];
      list.push({
        id: `u-${Date.now()}`,
        seq: nextSeqFor(list),
        role: "user",
        content,
        ...(attachments ? { attachments } : {}),
        timestamp: formatClockTime(Date.now()),
        createdAt: Date.now(),
        mode,
      });
      state.messagesBySession[sessionId] = list;
      if (session && !session.archived) {
        if (!session.title || session.title === DEFAULT_SESSION_TITLE) {
          const optimisticTitle = buildOptimisticSessionTitle(content);
          if (optimisticTitle) session.title = optimisticTitle;
        }
        session.status = "running";
        optimisticRunningUntil?.set(sessionId, Date.now() + 8_000);
      }
      emit();
    },
  };

  return actions;
}
