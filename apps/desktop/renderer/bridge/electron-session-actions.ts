import { serializePromptWithAttachments } from "./context-serialization";
import { DEFAULT_SESSION_TITLE, formatClockTime } from "./dsh-normalizers";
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
import { nextSeqFor } from "./snapshot-utils";
import type {
  DesktopSnapshot,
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
}

export type ElectronSessionActions = Pick<
  RendererBridge,
  | "createSession"
  | "renameSession"
  | "toggleArchiveSession"
  | "archiveSession"
  | "restoreSession"
  | "togglePinSession"
  | "reorderSessionInWorkspace"
  | "forkSession"
  | "stopRun"
  | "stopSession"
  | "removeQueuedMessage"
  | "sendPrompt"
  | "sendMessage"
>;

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
  } = deps;
  const materializingDrafts = new WeakSet<SessionItem>();

  const actions: ElectronSessionActions = {
    async createSession(nodeId, workspaceId) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      const trimmed = workspaceId.trim();
      const wsInfo = resolveWorkspaceInfo?.(host.id, trimmed);
      const resolvedWsId =
        wsInfo?.id ??
        (trimmed ? resolveWorkspaceId(host.id, trimmed) : undefined);
      const peerSession = state.sessions.find(
        (s) =>
          s.hostId === host.id &&
          !s.archived &&
          ((resolvedWsId && s.workspaceId === resolvedWsId) ||
            (trimmed && (s.project === trimmed || s.cwd === trimmed))),
      );
      const cwd =
        wsInfo?.path ||
        (trimmed && isFilesystemPath(trimmed) ? trimmed : "") ||
        peerSession?.cwd ||
        "";
      const project =
        wsInfo?.title ||
        (trimmed
          ? isFilesystemPath(trimmed)
            ? pathBasename(trimmed)
            : trimmed
          : "") ||
        peerSession?.project ||
        host.projects[0] ||
        host.name;
      const branch = peerSession?.branch ?? "";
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
      const draftId = `draft:${host.id}:${resolvedWsId || project || "default"}`;

      const draft: SessionItem = {
        id: draftId,
        isDraft: true,
        title: "新会话",
        hostId: host.id,
        hostName: host.name,
        isRemote: !host.isLocal,
        project,
        ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
        cwd,
        branch,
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
      state.messagesBySession[draftId] = [];
      emit();
      return structuredClone(draft);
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
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.archived = true;
        target.status = "archived";
      }
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      const undoId = `undo-${Date.now()}`;
      if (target)
        state.lastUndoArchive = { undoId, sessionId, title: target.title };
      emit();
      return { ok: true, undoId };
    },
    async restoreSession(sessionId) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return;
      const res = await safeInvoke(() =>
        api.sessions?.restore({ nodeId, sessionId }),
      );
      if (!res?.ok) {
        recordError(res, "恢复会话失败");
        return;
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.archived = false;
        target.status = "idle";
      }
      if (state.lastUndoArchive?.sessionId === sessionId)
        state.lastUndoArchive = null;
      emit();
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

      const res = await safeInvoke(() =>
        api.sessions?.stop({ nodeId, sessionId }),
      );
      if (!res?.ok) {
        const abortRes = await safeInvoke(() =>
          api.chat?.abort({ nodeId, sessionId }),
        );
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

      const nodeId = draft?.hostId ?? nodeIdFor(sessionId);
      if (!nodeId) {
        recordError(undefined, "无法确定目标宿主节点");
        return;
      }
      const catalog = state.modelCatalogByNode[nodeId];
      const configuredCount = (catalog ?? []).filter(
        (m) => m.configured,
      ).length;
      const session = draft ?? state.sessions.find((s) => s.id === sessionId);
      if (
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
          const targetProvider =
            draft.provider ??
            (isAcpProvider(state.activeProvider)
              ? state.activeProvider
              : undefined);
          if (isAcpProvider(targetProvider)) {
            const driverId = acpDriverIdFromProvider(targetProvider!);
            const cwd = draft.cwd?.trim() || "/";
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
              ...rest
            } = draft;
            const optimisticTitle = buildOptimisticSessionTitle(content);
            const initialTitle =
              (!rest.title || rest.title === DEFAULT_SESSION_TITLE) &&
              optimisticTitle
                ? optimisticTitle
                : rest.title;
            const realSession: SessionItem = {
              ...rest,
              id: newAcpId,
              title: initialTitle,
              provider: targetProvider,
              updatedLabel: "刚刚",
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
            }
            emit();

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

          const resolvedWsId =
            draft.workspaceId ??
            resolveWorkspaceId(nodeId, draft.project || draft.cwd);
          const createReq = resolvedWsId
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
          const realSession: SessionItem = {
            ...rest,
            id: realSessionId,
            title: initialTitle,
            updatedLabel: "刚刚",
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
          }
          emit();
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

      const req = {
        nodeId,
        sessionId,
        text: serializedText,
        attachments: undefined,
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
