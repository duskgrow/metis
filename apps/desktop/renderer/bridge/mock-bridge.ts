import { buildFixtureSnapshot } from "./mock-fixtures";
import {
  APPROVAL_LABEL,
  appendReceiptMessage,
  buildNewSession,
  createMockExtraActions,
  formatSessionMarkdown,
  nextSeqFor,
  recomputeHostCounts,
} from "./mock-helpers";
import type {
  DesktopSnapshot,
  FixtureName,
  PermissionMode,
  RendererBridge,
  SessionItem,
} from "./types";

export function createMockBridge(fixture: FixtureName): RendererBridge {
  const state = buildFixtureSnapshot(fixture);
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  let seqCounter = 100;
  const nextId = (prefix: string): string => `${prefix}-${++seqCounter}`;

  const emit = (): void => {
    recomputeHostCounts(state);
    const copy = structuredClone(state);
    listeners.forEach((fn) => fn(copy));
  };

  const extra = createMockExtraActions(state, emit);

  const bridge: RendererBridge = {
    ...extra,
    async getSnapshot() {
      return structuredClone(state);
    },
    async refreshLiveState() {
      emit();
    },
    async selectSession(sessionId) {
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = sessionId;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) target.unread = false;
      emit();
    },
    async createSession(nodeId, workspaceId) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      const proj = workspaceId.trim() || host.projects[0] || "metis";
      const draftId = `draft:${host.id}:${proj}`;
      const prevDraft = state.draftSession;
      const base = buildNewSession(draftId, host, proj);
      const draft: SessionItem = {
        ...base,
        isDraft: true,
        title: "新会话",
        updatedLabel: "草稿",
        ...(prevDraft && prevDraft.hostId === host.id
          ? {
              provider: prevDraft.provider ?? base.provider,
              model: prevDraft.model ?? base.model,
              effort: prevDraft.effort ?? base.effort,
              permissionPreset:
                prevDraft.permissionPreset ?? base.permissionPreset,
            }
          : {}),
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
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target && title.trim()) {
        target.title = title.trim();
        emit();
      }
    },
    async toggleArchiveSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      if (target.archived) await bridge.restoreSession(sessionId);
      else await bridge.archiveSession(sessionId, { force: true });
    },
    async archiveSession(sessionId, opts) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return { ok: false };
      const busy =
        target.status === "running" ||
        target.status === "approval" ||
        target.status === "question";
      if (busy && !opts?.force) return { ok: false, requiresConfirm: true };
      target.archived = true;
      target.status = "archived";
      target.elapsed = undefined;
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      const undoId = nextId("undo");
      state.lastUndoArchive = { undoId, sessionId, title: target.title };
      emit();
      return { ok: true, undoId };
    },
    async restoreSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      target.archived = false;
      target.status = "idle";
      if (state.lastUndoArchive?.sessionId === sessionId)
        state.lastUndoArchive = null;
      emit();
    },
    async togglePinSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      target.pinned = !target.pinned;
      emit();
    },
    async reorderSessionInWorkspace(workspaceId, fromSessionId, toSessionId) {
      if (fromSessionId === toSessionId) return;
      const inWs = (s: SessionItem) =>
        s.project === workspaceId || s.cwd === workspaceId;
      const fromIdx = state.sessions.findIndex(
        (s) => s.id === fromSessionId && inWs(s),
      );
      const toIdx = state.sessions.findIndex(
        (s) => s.id === toSessionId && inWs(s),
      );
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = state.sessions.splice(fromIdx, 1);
      if (!moved) return;
      state.sessions.splice(toIdx, 0, moved);
      emit();
    },
    async forkSession(sessionId, opts) {
      const src = state.sessions.find((s) => s.id === sessionId);
      if (!src) return null;
      const id = nextId("s-fork");
      const cloned: SessionItem = {
        ...structuredClone(src),
        id,
        title: `${src.title} (分支)`,
        status: "idle",
        unread: false,
        pinned: false,
        archived: false,
        elapsed: undefined,
        updatedLabel: "刚刚",
        parentSessionId: src.id,
        forkedAtSeq: opts?.atSeq,
        draftPrefill: opts?.prefillDraft,
      };
      const srcMessages = state.messagesBySession[sessionId] ?? [];
      const atSeq = opts?.atSeq;
      state.messagesBySession[id] = structuredClone(
        atSeq !== undefined
          ? srcMessages.filter((m) => m.seq <= atSeq)
          : srcMessages,
      );
      const srcIdx = state.sessions.findIndex((s) => s.id === sessionId);
      state.sessions.splice(srcIdx >= 0 ? srcIdx + 1 : 0, 0, cloned);
      if (state.draftSession) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      state.activeSessionId = id;
      emit();
      return structuredClone(cloned);
    },
    async stopRun(sessionId) {
      await bridge.stopSession(sessionId);
    },
    async stopSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      state.queuedMessagesBySession[sessionId] = [];
      if (target) {
        target.status = "idle";
        target.elapsed = undefined;
        target.queuedCount = 0;
      }
      for (const msg of state.messagesBySession[sessionId] ?? []) {
        if (msg.streaming) msg.streaming = false;
        for (const tc of msg.toolCalls ?? msg.tools ?? [])
          if (tc.status === "running") tc.status = "done";
        if (msg.tools && msg.toolCalls)
          msg.tools = msg.toolCalls.map((t) => ({ ...t }));
      }
      emit();
    },
    async removeQueuedMessage(sessionId, itemId) {
      const prev = state.queuedMessagesBySession[sessionId] ?? [];
      const next = prev.filter((item) => item.id !== itemId);
      state.queuedMessagesBySession[sessionId] = next;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) target.queuedCount = next.length;
      emit();
    },
    async sendPrompt(sessionId, text, mode) {
      await bridge.sendMessage(sessionId, text, { mode });
    },
    async sendMessage(sessionId, content, opts) {
      const trimmed = content.trim();
      if (!trimmed && (!opts?.attachments || opts.attachments.length === 0))
        return;
      let targetSessionId = sessionId;
      const draft =
        state.draftSession?.id === sessionId ? state.draftSession : null;
      if (draft) {
        const realId = nextId("s");
        const {
          isDraft: _dropDraft,
          draftPrefill: _dropPrefill,
          ...rest
        } = draft;
        const materialized: SessionItem = {
          ...rest,
          id: realId,
          title: trimmed ? trimmed.slice(0, 36) : `${draft.project} 新会话`,
          updatedLabel: "刚刚",
        };
        state.sessions.unshift(materialized);
        delete state.messagesBySession[draft.id];
        state.draftSession = null;
        state.activeSessionId = realId;
        targetSessionId = realId;
      }
      const mode = opts?.mode ?? "send";
      const session = state.sessions.find((s) => s.id === targetSessionId);
      const isBusy = Boolean(
        session &&
        (session.status === "running" ||
          session.status === "approval" ||
          session.status === "question"),
      );
      if (isBusy || mode === "queue") {
        const prev = state.queuedMessagesBySession[targetSessionId] ?? [];
        const next = [
          ...prev,
          {
            id: nextId("q"),
            queue: (mode === "steer" ? "next-step" : "next-turn") as
              "next-turn" | "next-step",
            text: trimmed || "[附件]",
            createdAt: Date.now(),
          },
        ];
        state.queuedMessagesBySession[targetSessionId] = next;
        if (session) {
          session.updatedLabel = "刚刚";
          session.queuedCount = next.length;
        }
        emit();
        return;
      }
      const list = state.messagesBySession[targetSessionId] ?? [];
      const attachments =
        opts?.attachments && opts.attachments.length > 0
          ? structuredClone(opts.attachments)
          : undefined;
      list.push({
        id: nextId("m"),
        seq: nextSeqFor(list),
        role: "user",
        content:
          mode === "steer"
            ? trimmed
              ? `[即时纠偏] ${trimmed}`
              : "[即时纠偏]"
            : trimmed,
        timestamp: "刚刚",
        mode,
        attachments,
      });
      state.messagesBySession[targetSessionId] = list;
      if (session) {
        session.updatedLabel = "刚刚";
        if (opts?.model) session.model = opts.model;
        if (opts?.permissionPreset)
          session.permissionPreset = opts.permissionPreset as PermissionMode;
        if (opts?.effort) session.effort = opts.effort;
      }
      emit();
    },
    async resolveApproval(id, decision, note) {
      return await bridge.respondApproval(
        id,
        decision === "allow" ? "allow_once" : "deny",
        note,
      );
    },
    async respondApproval(itemId, decision, redirectNote) {
      const ap = Object.values(state.pendingApprovalsBySession).find(
        (item) => item.id === itemId,
      );
      if (!ap) return false;
      delete state.pendingApprovalsBySession[ap.sessionId];
      const target = state.sessions.find((s) => s.id === ap.sessionId);
      if (target)
        target.status = state.pendingQuestionsBySession[ap.sessionId]
          ? "question"
          : "idle";
      const note = redirectNote?.trim();
      appendReceiptMessage(
        state,
        ap.sessionId,
        nextId("m-ap"),
        `审计回执：${APPROVAL_LABEL[decision]}${note ? `（补充指引：${note}）` : ""}。`,
        {
          kind: "approval",
          decision: APPROVAL_LABEL[decision],
          detail: note || ap.command,
          hostLabel: ap.hostName,
          cwd: ap.cwd,
        },
      );
      emit();
      return true;
    },
    async answerQuestion(id, answer) {
      return await bridge.respondQuestion(id, answer);
    },
    async respondQuestion(itemId, answer) {
      const q = Object.values(state.pendingQuestionsBySession).find(
        (item) => item.id === itemId,
      );
      if (!q) return false;
      delete state.pendingQuestionsBySession[q.sessionId];
      const target = state.sessions.find((s) => s.id === q.sessionId);
      if (target)
        target.status = state.pendingApprovalsBySession[q.sessionId]
          ? "approval"
          : "idle";
      appendReceiptMessage(
        state,
        q.sessionId,
        nextId("m-q"),
        `审计回执：已确认问题答复「${answer}」，将继续按该策略推进。`,
        {
          kind: "question",
          decision: answer,
          detail: q.prompt,
          hostLabel: target?.hostName ?? "local-mac",
          cwd: target?.cwd,
        },
      );
      emit();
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
