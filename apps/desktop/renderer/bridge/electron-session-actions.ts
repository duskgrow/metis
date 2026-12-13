import { serializePromptWithAttachments } from './context-serialization'
import { formatClockTime } from './dsh-normalizers'
import { safeInvoke, type ElectronDesktopApi, type ElectronIpcResult } from './electron-ipc-types'
import { formatUserError } from './error-messages'
import { nextSeqFor } from './snapshot-utils'
import type { DesktopSnapshot, RendererBridge, SessionItem } from './types'

export interface ElectronSessionActionDeps {
  readonly api: ElectronDesktopApi
  readonly state: DesktopSnapshot
  readonly emit: () => void
  readonly recordError: (res: ElectronIpcResult | undefined, fallback: string) => void
  readonly nodeIdFor: (sessionId: string) => string | undefined
  readonly resolveWorkspaceId: (nodeId: string, ref: string) => string | undefined
  readonly followActive: (nodeId: string, sessionId: string) => Promise<void>
  readonly hydrateAndSync: (nodeId: string) => Promise<void>
}

export type ElectronSessionActions = Pick<
  RendererBridge,
  | 'createSession'
  | 'renameSession'
  | 'toggleArchiveSession'
  | 'archiveSession'
  | 'restoreSession'
  | 'togglePinSession'
  | 'reorderSessionInWorkspace'
  | 'forkSession'
  | 'stopRun'
  | 'stopSession'
  | 'sendPrompt'
  | 'sendMessage'
>

function extractCreatedSessionId(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const rec = data as Record<string, unknown>
  if (typeof rec.sessionId === 'string') return rec.sessionId
  if (typeof rec.id === 'string') return rec.id
  return undefined
}

function isFilesystemPath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:[\\/]/.test(value)
}

export function createElectronSessionActions(deps: ElectronSessionActionDeps): ElectronSessionActions {
  const { api, state, emit, recordError, nodeIdFor, resolveWorkspaceId, followActive, hydrateAndSync } = deps

  const actions: ElectronSessionActions = {
    async createSession(nodeId, workspaceId) {
      const trimmed = workspaceId.trim()
      const resolvedWsId = resolveWorkspaceId(nodeId, trimmed)
      const createReq = resolvedWsId
        ? { nodeId, workspaceId: resolvedWsId }
        : trimmed && isFilesystemPath(trimmed)
          ? { nodeId, cwd: trimmed }
          : { nodeId }
      const res = await safeInvoke(() => api.sessions?.create(createReq))
      if (!res?.ok) { recordError(res, '创建会话失败'); return null }
      await hydrateAndSync(nodeId)
      const newId = extractCreatedSessionId(res.data)
      const created: SessionItem | null =
        (newId
          ? state.sessions.find((s) => s.id === newId)
          : state.sessions.find((s) => s.hostId === nodeId && !s.archived)) ?? null
      if (created) {
        state.activeSessionId = created.id
        emit()
        await followActive(nodeId, created.id)
      }
      return created ? structuredClone(created) : null
    },
    async renameSession(sessionId, title) {
      const nodeId = nodeIdFor(sessionId)
      if (!nodeId || !title.trim()) return
      const res = await safeInvoke(() => api.sessions?.rename({ nodeId, sessionId, title: title.trim() }))
      if (!res?.ok) { recordError(res, '重命名会话失败'); return }
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target) { target.title = title.trim(); emit() }
    },
    async toggleArchiveSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return
      if (target.archived) await actions.restoreSession(sessionId)
      else await actions.archiveSession(sessionId, { force: true })
    },
    async archiveSession(sessionId, opts) {
      const nodeId = nodeIdFor(sessionId)
      if (!nodeId) return { ok: false }
      const res = await safeInvoke(() => api.sessions?.archive({ nodeId, sessionId, stopActivity: opts?.force }))
      if (!res?.ok) {
        if (!opts?.force && (res?.code === 'workspace/session-active' || res?.error?.includes('session-active'))) {
          return { ok: false, requiresConfirm: true }
        }
        recordError(res, '归档会话失败')
        return { ok: false }
      }
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target) { target.archived = true; target.status = 'archived' }
      const undoId = `undo-${Date.now()}`
      if (target) state.lastUndoArchive = { undoId, sessionId, title: target.title }
      emit()
      return { ok: true, undoId }
    },
    async restoreSession(sessionId) {
      const nodeId = nodeIdFor(sessionId)
      if (!nodeId) return
      const res = await safeInvoke(() => api.sessions?.restore({ nodeId, sessionId }))
      if (!res?.ok) { recordError(res, '恢复会话失败'); return }
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target) { target.archived = false; target.status = 'idle' }
      if (state.lastUndoArchive?.sessionId === sessionId) state.lastUndoArchive = null
      emit()
    },
    async togglePinSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (!target) return
      const nextPinned = !target.pinned
      const res = await safeInvoke(() => api.sessions?.pin({ nodeId: target.hostId, sessionId, pinned: nextPinned }))
      if (!res?.ok) { recordError(res, '置顶操作失败'); return }
      target.pinned = nextPinned
      emit()
    },
    async reorderSessionInWorkspace(workspaceId, fromSessionId, toSessionId) {
      const nodeId = nodeIdFor(fromSessionId)
      if (!nodeId || fromSessionId === toSessionId) return
      const realWsId = resolveWorkspaceId(nodeId, workspaceId)
        ?? state.sessions.find((s) => s.id === fromSessionId)?.workspaceId
        ?? workspaceId
      const res = await safeInvoke(() =>
        api.sessions?.reorder({ nodeId, workspaceId: realWsId, sessionId: fromSessionId, beforeSessionId: toSessionId }),
      )
      if (!res?.ok) { recordError(res, '调整会话排序失败'); return }
      await hydrateAndSync(nodeId)
    },
    async forkSession(sessionId, opts) {
      const nodeId = nodeIdFor(sessionId)
      if (!nodeId) return null
      const res = await safeInvoke(() => api.sessions?.fork({ nodeId, sessionId, atSeq: opts?.atSeq }))
      if (!res?.ok) { recordError(res, '分叉会话失败'); return null }
      await hydrateAndSync(nodeId)
      const newId = extractCreatedSessionId(res.data)
      const created = newId ? (state.sessions.find((s) => s.id === newId) ?? null) : null
      if (created) {
        state.activeSessionId = created.id
        emit()
        await followActive(nodeId, created.id)
      }
      return created ? structuredClone(created) : null
    },
    async stopRun(sessionId) { await actions.stopSession(sessionId) },
    async stopSession(sessionId) {
      const nodeId = nodeIdFor(sessionId)
      if (!nodeId) return
      const res = await safeInvoke(() => api.sessions?.stop({ nodeId, sessionId }))
      if (!res?.ok) {
        const abortRes = await safeInvoke(() => api.chat?.abort({ nodeId, sessionId }))
        if (!abortRes?.ok) { recordError(abortRes ?? res, '停止运行失败'); return }
      }
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target && target.status === 'running') target.status = 'idle'
      emit()
    },
    async sendPrompt(sessionId, text, mode) {
      await actions.sendMessage(sessionId, text, { mode })
    },
    async sendMessage(sessionId, content, opts) {
      const nodeId = nodeIdFor(sessionId)
      if (!nodeId) { recordError(undefined, '无法确定目标宿主节点'); return }
      const catalog = state.modelCatalogByNode[nodeId]
      const configuredCount = (catalog ?? []).filter((m) => m.configured).length
      const session = state.sessions.find((s) => s.id === sessionId)
      if (configuredCount === 0 && (catalog !== undefined || !(session?.provider && session?.model))) {
        state.lastError = formatUserError('has no provider/model')
        emit()
        return
      }
      const attachments = opts?.attachments && opts.attachments.length > 0 ? structuredClone(opts.attachments) : undefined
      const serializedText = serializePromptWithAttachments(content, attachments)
      const req = { nodeId, sessionId, text: serializedText, attachments: undefined }
      const mode = opts?.mode ?? 'send'
      const res = await safeInvoke(() =>
        mode === 'steer' ? api.chat?.steer(req) : mode === 'queue' ? api.chat?.queue(req) : api.chat?.send(req),
      )
      if (!res?.ok) {
        state.lastError = res?.error?.trim() ? formatUserError(res.error) : '发送消息失败'
        emit()
        return
      }
      const list = state.messagesBySession[sessionId] ?? []
      list.push({
        id: `u-${Date.now()}`,
        seq: nextSeqFor(list),
        role: 'user',
        content,
        ...(attachments ? { attachments } : {}),
        timestamp: formatClockTime(Date.now()),
        createdAt: Date.now(),
        mode,
      })
      state.messagesBySession[sessionId] = list
      if (session && !session.archived) session.status = 'running'
      emit()
    },
  }

  return actions
}
