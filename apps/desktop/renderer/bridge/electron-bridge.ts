import { normalizeChatHistory, normalizeHostNodes } from './dsh-event-normalizers'
import type { NormalizedWorkspaceData } from './dsh-normalizers'
import { createElectronExtraActions } from './electron-actions'
import { createAcpSessionPoller, isAcpSessionId } from './electron-acp'
import {
  applyPublicConfig,
  buildInitialLiveSnapshot,
  hydrateNodeData,
  hydrateNodeModelsAndSettings,
} from './electron-hydrate'
import {
  mapApprovalDecision,
  safeInvoke,
  type CoordinatorSnapshot,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from './electron-ipc-types'
import { createElectronSessionActions } from './electron-session-actions'
import { applyElectronStreamBatch } from './electron-stream'
import { formatUserError } from './error-messages'
import { formatSessionMarkdown, recomputeHostCounts } from './snapshot-utils'
import type { DesktopSnapshot, RendererBridge } from './types'

export type { ElectronDesktopApi } from './electron-ipc-types'

export function createElectronBridge(api: ElectronDesktopApi): RendererBridge {
  const state = buildInitialLiveSnapshot()
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>()
  const workspacesByNode = new Map<string, NormalizedWorkspaceData>()
  let followed: { nodeId: string; sessionId: string } | null = null

  const emit = (): void => {
    recomputeHostCounts(state)
    const copy = structuredClone(state)
    listeners.forEach((fn) => fn(copy))
  }

  const recordError = (res: ElectronIpcResult | undefined, fallback: string): void => {
    const raw = res?.error?.trim() || res?.code?.trim()
    state.lastError = raw ? formatUserError(raw) : fallback
    emit()
  }

  const nodeIdFor = (sessionId: string): string | undefined =>
    state.sessions.find((s) => s.id === sessionId)?.hostId
    ?? state.hosts.find((h) => h.status === 'online' && h.lifecycle !== 'hidden')?.id

  const acpPoller = createAcpSessionPoller({ api, state, emit })

  const followActive = async (nodeId: string, sessionId: string): Promise<void> => {
    if (isAcpSessionId(sessionId)) {
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target?.status === 'running' || target?.status === 'approval') {
        acpPoller.startPolling(nodeId, sessionId)
      } else {
        await acpPoller.pollOnce(nodeId, sessionId)
      }
      return
    }
    if (followed && (followed.nodeId !== nodeId || followed.sessionId !== sessionId)) {
      const prev = followed
      followed = null
      void safeInvoke(() => api.sessions?.unfollow(prev))
    }
    followed = { nodeId, sessionId }
    const [followRes, histRes] = await Promise.all([
      safeInvoke(() => api.sessions?.follow({ nodeId, sessionId })),
      safeInvoke(() => api.chat?.history({ nodeId, sessionId, limit: 100 })),
    ])
    if (histRes?.ok && histRes.data !== undefined) {
      const existing = state.messagesBySession[sessionId]
      if (!existing || existing.length === 0) {
        const session = state.sessions.find((s) => s.id === sessionId)
        const msgs = normalizeChatHistory(histRes.data, session?.telemetry)
        if (msgs.length > 0 || !existing) state.messagesBySession[sessionId] = msgs
      }
    }
    if (followRes && !followRes.ok && followRes.code !== 'UNSUPPORTED_METHOD') {
      state.lastError = followRes.error ? formatUserError(followRes.error) : '会话订阅失败'
    }
    emit()
  }

  const hydrateAndSync = async (nodeId: string): Promise<void> => {
    const wsData = await hydrateNodeData(api, state, nodeId)
    if (wsData) workspacesByNode.set(nodeId, wsData)
    if (!state.activeSessionId) {
      const first = state.sessions.find((s) => !s.archived)
      if (first) {
        state.activeSessionId = first.id
        void followActive(first.hostId, first.id)
      }
    }
    emit()
  }

  const resolveWorkspaceId = (nodeId: string, ref: string): string | undefined => {
    const trimmed = ref.trim()
    if (!trimmed) return undefined
    const entries = workspacesByNode.get(nodeId)?.entries ?? []
    const matched = entries.find((e) => e.id === trimmed || e.title === trimmed || e.path === trimmed)
    return matched?.id
  }

  const applyCoordinator = (coord: CoordinatorSnapshot, hydrateNew = false): void => {
    const prevOnline = new Set(state.hosts.filter((h) => h.status === 'online').map((h) => h.id))
    state.hosts = normalizeHostNodes(coord, state.hiddenHostIds, state.hosts)
    if (coord.hubUrl !== undefined) state.hubUrl = coord.hubUrl
    state.hubConnected = coord.hubConnected
    if (coord.publicKeyPem) state.publicKeyPem = coord.publicKeyPem
    if (coord.deviceId) state.identityFingerprint = `ed25519:${coord.deviceId.slice(0, 19)}`
    emit()
    if (hydrateNew) {
      for (const h of state.hosts) {
        if (h.status === 'online' && h.lifecycle !== 'hidden' && !prevOnline.has(h.id)) {
          void hydrateAndSync(h.id)
        }
      }
    }
  }

  const refreshLiveState = async (): Promise<void> => {
    const [snapRes, cfgRes, zoomRes] = await Promise.all([
      safeInvoke(() => api.workbench?.snapshot()),
      safeInvoke(() => api.config?.get()),
      safeInvoke(() => api.view?.getZoom()),
    ])
    if (cfgRes?.ok && cfgRes.data) applyPublicConfig(state, cfgRes.data)
    else if (cfgRes && !cfgRes.ok) state.lastError = cfgRes.error ? formatUserError(cfgRes.error) : '加载配置失败'
    if (zoomRes?.ok && zoomRes.data && Number.isFinite(zoomRes.data.zoomFactor)) {
      state.zoomFactor = zoomRes.data.zoomFactor
    }
    if (snapRes?.ok && snapRes.data) applyCoordinator(snapRes.data, false)
    else {
      if (snapRes && !snapRes.ok) state.lastError = snapRes.error ? formatUserError(snapRes.error) : '获取工作台状态失败'
      emit()
    }

    const onlineVisible = state.hosts.filter((h) => h.status === 'online' && h.lifecycle !== 'hidden')
    await Promise.all(onlineVisible.map((h) => hydrateAndSync(h.id)))
  }

  ;(api.stream?.onBatch ?? api.onStreamBatch)?.((batch) => {
    const changed = applyElectronStreamBatch(batch, state, {
      onCoordinator: (coord) => applyCoordinator(coord, true),
      onHydrateNode: (nodeId) => { void hydrateAndSync(nodeId) },
      onRefreshModelsAndSettings: (nodeId) => { void hydrateNodeModelsAndSettings(api, state, nodeId).then(emit) },
    })
    if (changed) emit()
  })

  void refreshLiveState()

  const extra = createElectronExtraActions({
    api, state, emit, recordError, applyCoordinator, hydrateAndSync, refreshLiveState,
  })
  const sessionActions = createElectronSessionActions({
    api, state, emit, recordError, nodeIdFor, resolveWorkspaceId, followActive, hydrateAndSync, acpPoller,
  })

  const bridge: RendererBridge = {
    ...extra,
    ...sessionActions,
    async getSnapshot() { return structuredClone(state) },
    refreshLiveState,
    async selectSession(sessionId) {
      state.activeSessionId = sessionId
      const target = state.sessions.find((s) => s.id === sessionId)
      if (target) target.unread = false
      emit()
      const nid = target?.hostId ?? nodeIdFor(sessionId)
      if (nid) await followActive(nid, sessionId)
    },
    async resolveApproval(id, decision, note) {
      await bridge.respondApproval(id, decision === 'allow' ? 'allow_once' : 'deny', note)
    },
    async respondApproval(itemId, decision, redirectNote) {
      const sid = state.pendingApproval?.sessionId ?? state.activeSessionId
      const nodeId = sid ? nodeIdFor(sid) : undefined
      if (!sid || !nodeId) return
      if (isAcpSessionId(sid)) {
        const optionId = acpPoller.resolvePermissionOptionId(itemId, decision)
        const res = await safeInvoke(() =>
          api.acp?.sessionPermission({
            nodeId,
            sessionId: sid,
            requestId: itemId,
            ...(optionId ? { optionId } : {}),
            cancel: decision === 'deny' && !optionId,
          }),
        )
        if (!res?.ok) { recordError(res, '提交外部引擎审批决定失败'); return }
        if (state.pendingApproval?.id === itemId) state.pendingApproval = null
        const target = state.sessions.find((s) => s.id === sid)
        if (target && target.status === 'approval') target.status = 'running'
        emit()
        acpPoller.startPolling(nodeId, sid)
        return
      }
      const res = await safeInvoke(() =>
        api.attention?.respondApproval({
          nodeId, sessionId: sid, approvalId: itemId, decision: mapApprovalDecision(decision), reason: redirectNote,
        }),
      )
      if (!res?.ok) { recordError(res, '提交审批决定失败'); return }
      if (state.pendingApproval?.id === itemId) state.pendingApproval = null
      const target = state.sessions.find((s) => s.id === sid)
      if (target && target.status === 'approval') target.status = 'idle'
      emit()
    },
    async answerQuestion(id, answer) { await bridge.respondQuestion(id, answer) },
    async respondQuestion(itemId, answer) {
      const sid = state.pendingQuestion?.sessionId ?? state.activeSessionId
      const nodeId = sid ? nodeIdFor(sid) : undefined
      if (!sid || !nodeId) return
      const res = await safeInvoke(() =>
        api.attention?.respondQuestion({ nodeId, sessionId: sid, questionId: itemId, answer }),
      )
      if (!res?.ok) { recordError(res, '提交问题回答失败'); return }
      if (state.pendingQuestion?.id === itemId) state.pendingQuestion = null
      const target = state.sessions.find((s) => s.id === sid)
      if (target && target.status === 'question') target.status = 'idle'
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
