import { buildFixtureSnapshot } from './mock-fixtures'
import {
  APPROVAL_LABEL,
  appendReceiptMessage,
  buildNewSession,
  createMockExtraActions,
  formatSessionMarkdown,
  nextSeqFor,
  recomputeHostCounts,
} from './mock-helpers'
import type { DesktopSnapshot, FixtureName, PermissionMode, RendererBridge, SessionItem } from './types'

export function createMockBridge(fixture: FixtureName): RendererBridge {
  const state = buildFixtureSnapshot(fixture)
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>()
  let seqCounter = 100
  const nextId = (prefix: string): string => `${prefix}-${++seqCounter}`

  const emit = (): void => {
    recomputeHostCounts(state)
    const copy = structuredClone(state)
    listeners.forEach((fn) => fn(copy))
  }

  const extra = createMockExtraActions(state, emit)

  const bridge: RendererBridge = {
    ...extra,
    async getSnapshot() { return structuredClone(state) },
    async refreshLiveState() { emit() },
    async selectSession(sessionId) {
      state.activeSessionId = sessionId
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target) target.unread = false
      emit()
    },
    async createSession(nodeId, workspaceId) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0]
      if (!host) return null
      const id = nextId('s')
      const created = buildNewSession(id, host, workspaceId)
      state.sessions.unshift(created)
      state.messagesBySession[id] = []
      state.activeSessionId = id
      emit()
      return structuredClone(created)
    },
    async renameSession(sessionId, title) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target && title.trim()) { target.title = title.trim(); emit() }
    },
    async toggleArchiveSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return
      if (target.archived) await bridge.restoreSession(sessionId)
      else await bridge.archiveSession(sessionId, { force: true })
    },
    async archiveSession(sessionId, opts) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return { ok: false }
      const busy = target.status === 'running' || target.status === 'approval' || target.status === 'question'
      if (busy && !opts?.force) return { ok: false, requiresConfirm: true }
      target.archived = true
      target.status = 'archived'
      target.elapsed = undefined
      if (state.pendingApproval?.sessionId === sessionId) state.pendingApproval = null
      if (state.pendingQuestion?.sessionId === sessionId) state.pendingQuestion = null
      const undoId = nextId('undo')
      state.lastUndoArchive = { undoId, sessionId, title: target.title }
      emit()
      return { ok: true, undoId }
    },
    async restoreSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return
      target.archived = false
      target.status = 'idle'
      if (state.lastUndoArchive?.sessionId === sessionId) state.lastUndoArchive = null
      emit()
    },
    async togglePinSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return
      target.pinned = !target.pinned
      emit()
    },
    async reorderSessionInWorkspace(workspaceId, fromSessionId, toSessionId) {
      if (fromSessionId === toSessionId) return
      const inWs = (s: SessionItem) => s.project === workspaceId || s.cwd === workspaceId
      const fromIdx = state.sessions.findIndex((s) => s.id === fromSessionId && inWs(s))
      const toIdx = state.sessions.findIndex((s) => s.id === toSessionId && inWs(s))
      if (fromIdx < 0 || toIdx < 0) return
      const [moved] = state.sessions.splice(fromIdx, 1)
      if (!moved) return
      state.sessions.splice(toIdx, 0, moved)
      emit()
    },
    async forkSession(sessionId, opts) {
      const src = state.sessions.find((s) => s.id === sessionId)
      if (!src) return null
      const id = nextId('s-fork')
      const cloned: SessionItem = {
        ...structuredClone(src),
        id,
        title: `${src.title} (分支)`,
        status: 'idle',
        unread: false,
        pinned: false,
        archived: false,
        elapsed: undefined,
        updatedLabel: '刚刚',
        parentSessionId: src.id,
        forkedAtSeq: opts?.atSeq,
        draftPrefill: opts?.prefillDraft,
      }
      const srcMessages = state.messagesBySession[sessionId] ?? []
      const atSeq = opts?.atSeq
      state.messagesBySession[id] = structuredClone(
        atSeq !== undefined ? srcMessages.filter((m) => m.seq <= atSeq) : srcMessages,
      )
      const srcIdx = state.sessions.findIndex((s) => s.id === sessionId)
      state.sessions.splice(srcIdx >= 0 ? srcIdx + 1 : 0, 0, cloned)
      state.activeSessionId = id
      emit()
      return structuredClone(cloned)
    },
    async stopRun(sessionId) { await bridge.stopSession(sessionId) },
    async stopSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target) { target.status = 'idle'; target.elapsed = undefined }
      for (const msg of state.messagesBySession[sessionId] ?? []) {
        if (msg.streaming) msg.streaming = false
        for (const tc of msg.toolCalls ?? msg.tools ?? []) if (tc.status === 'running') tc.status = 'done'
        if (msg.tools && msg.toolCalls) msg.tools = msg.toolCalls.map((t) => ({ ...t }))
      }
      emit()
    },
    async sendPrompt(sessionId, text, mode) { await bridge.sendMessage(sessionId, text, { mode }) },
    async sendMessage(sessionId, content, opts) {
      const trimmed = content.trim()
      if (!trimmed && (!opts?.attachments || opts.attachments.length === 0)) return
      const list = state.messagesBySession[sessionId] ?? []
      const mode = opts?.mode ?? 'send'
      const attachments = opts?.attachments && opts.attachments.length > 0 ? structuredClone(opts.attachments) : undefined
      list.push({
        id: nextId('m'),
        seq: nextSeqFor(list),
        role: 'user',
        content: mode === 'steer' ? (trimmed ? `[即时纠偏] ${trimmed}` : '[即时纠偏]') : trimmed,
        timestamp: '刚刚',
        mode,
        attachments,
      })
      state.messagesBySession[sessionId] = list
      const session = state.sessions.find((s) => s.id === sessionId)
      if (session) {
        session.updatedLabel = '刚刚'
        if (opts?.model) session.model = opts.model
        if (opts?.permissionPreset) session.permissionPreset = opts.permissionPreset as PermissionMode
        if (opts?.effort) session.effort = opts.effort
        if (mode === 'queue') session.queuedCount = (session.queuedCount ?? 0) + 1
      }
      emit()
    },
    async resolveApproval(id, decision, note) {
      await bridge.respondApproval(id, decision === 'allow' ? 'allow_once' : 'deny', note)
    },
    async respondApproval(itemId, decision, redirectNote) {
      const ap = state.pendingApproval
      if (!ap || ap.id !== itemId) return
      state.pendingApproval = null
      const target = state.sessions.find((s) => s.id === ap.sessionId)
      if (target) target.status = 'idle'
      const note = redirectNote?.trim()
      appendReceiptMessage(
        state,
        ap.sessionId,
        nextId('m-ap'),
        `审计回执：${APPROVAL_LABEL[decision]}${note ? `（补充指引：${note}）` : ''}。`,
        { kind: 'approval', decision: APPROVAL_LABEL[decision], detail: note || ap.command, hostLabel: ap.hostName, cwd: ap.cwd },
      )
      emit()
    },
    async answerQuestion(id, answer) { await bridge.respondQuestion(id, answer) },
    async respondQuestion(itemId, answer) {
      const q = state.pendingQuestion
      if (!q || q.id !== itemId) return
      state.pendingQuestion = null
      const target = state.sessions.find((s) => s.id === q.sessionId)
      if (target) target.status = 'idle'
      appendReceiptMessage(
        state,
        q.sessionId,
        nextId('m-q'),
        `审计回执：已确认问题答复「${answer}」，将继续按该策略推进。`,
        { kind: 'question', decision: answer, detail: q.prompt, hostLabel: target?.hostName ?? 'local-mac', cwd: target?.cwd },
      )
      emit()
    },
    exportMarkdown(sessionId) { return formatSessionMarkdown(state, sessionId) },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return bridge
}
