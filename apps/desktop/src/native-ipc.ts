import { sanitizeExternalElicitationUrl } from '@metis/protocol'
import {
  DEFAULT_ZOOM_FACTOR, clampZoomFactor, sanitizeAtmosphere, sanitizeDensity, sanitizeDirectNodes,
  sanitizeEffortByModel, sanitizeFontPreset, sanitizeHiddenNodeIds, sanitizeTheme,
  type DesktopConfig, type DesktopConfigStore, type DesktopTheme,
} from './config-store.js'
import type { DesktopSnapshot } from './coordinator.js'
import {
  METIS_IPC_CHANNELS, type DesktopConfigPatch, type DesktopPublicConfig,
  type DesktopPublicSnapshot, type HostMutationResult, type IpcResult,
  type SshNodeConnectRequest, type SshNodeConnectResult,
  type StreamEvent, type StreamEventBatch,
} from './ipc-contract.js'
import {
  sanitizeSessionHistoryCacheEntry,
  type SessionHistoryCacheStore,
} from './session-history-cache-store.js'
import {
  sanitizeComposerDraftWriteRequest,
  type ComposerDraftStore,
} from './composer-draft-store.js'
import { StreamCoalescer } from './stream-coalescer.js'

let defaultComposerDraftStore: ComposerDraftStore | undefined

export function setDefaultComposerDraftStore(store: ComposerDraftStore | undefined): void {
  defaultComposerDraftStore = store
}

export interface NativeIpcMain {
  handle(channel: string, listener: (_event: unknown, ...args: unknown[]) => unknown): void
  removeHandler(channel: string): void
}

export interface NativeNodeRpcAdapter {
  call<T = unknown>(nodeId: string, method: string, params: unknown): Promise<IpcResult<T>>
  refreshNode?: (nodeId: string) => Promise<IpcResult<unknown>>
}

export interface NativeIpcDeps {
  readonly ipcMain: NativeIpcMain
  readonly configStore: DesktopConfigStore
  readonly getSnapshot: () => DesktopSnapshot
  readonly refreshNodes: () => Promise<void>
  readonly prepareNodeReconnect?: (nodeId: string) => Promise<IpcResult<unknown>>
  readonly connectSshNode?: (request: SshNodeConnectRequest) => Promise<Omit<SshNodeConnectResult, 'config' | 'snapshot'> & {
    readonly config: DesktopConfig
    readonly snapshot: DesktopSnapshot
  }>
  readonly onConfigUpdated?: (patch: DesktopConfigPatch) => Promise<DesktopConfig> | DesktopConfig
  readonly nodeRpc?: NativeNodeRpcAdapter
  readonly sessionHistoryCacheStore?: SessionHistoryCacheStore
  readonly composerDraftStore?: ComposerDraftStore
  readonly pickLocalDirectory?: (opts: { readonly defaultPath?: string; readonly title?: string }) => Promise<string | null>
  readonly pickLocalFile?: (opts: { readonly defaultPath?: string; readonly title?: string }) => Promise<string | null>
  readonly openLocalPath?: (localPath: string) => Promise<string | void>
  readonly openExternalUrl?: (url: string) => Promise<void>
  readonly sendStreamBatch?: (batch: StreamEventBatch) => void
  readonly getZoomFactor?: () => number
  readonly applyZoomFactor?: (zoomFactor: number) => void
  readonly applyTheme?: (theme: DesktopTheme) => void
  readonly coalesceWindowMs?: number
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
  readonly cancel?: (handle: unknown) => void
  readonly now?: () => number
}

export interface NativeIpcHandle {
  readonly channels: readonly string[]
  emitStreamEvent(event: StreamEvent): void
  flushStream(): void
  dispose(): void
}

const NON_RPC_CHANNELS = new Set<string>([
  METIS_IPC_CHANNELS.workbenchSnapshot, METIS_IPC_CHANNELS.nodesRefresh,
  METIS_IPC_CHANNELS.nodesReconnect,
  METIS_IPC_CHANNELS.sshNodeConnect,
  METIS_IPC_CHANNELS.configGet, METIS_IPC_CHANNELS.configUpdate,
  METIS_IPC_CHANNELS.viewGetZoom, METIS_IPC_CHANNELS.viewSetZoom, METIS_IPC_CHANNELS.viewOpenExternal,
  METIS_IPC_CHANNELS.hostsHide, METIS_IPC_CHANNELS.hostsUnhide, METIS_IPC_CHANNELS.hostsRemove,
  METIS_IPC_CHANNELS.cacheReadSession, METIS_IPC_CHANNELS.cacheWriteSession,
  METIS_IPC_CHANNELS.cacheDeleteSession, METIS_IPC_CHANNELS.cacheClearHost,
  METIS_IPC_CHANNELS.draftsRead, METIS_IPC_CHANNELS.draftsWrite,
  METIS_IPC_CHANNELS.draftsDelete, METIS_IPC_CHANNELS.draftsClearHost,
  METIS_IPC_CHANNELS.workspacesPickDir, METIS_IPC_CHANNELS.workspacesPickFile, METIS_IPC_CHANNELS.workspacesOpenPath, METIS_IPC_CHANNELS.streamBatch,
])

const OPTIONAL_NODE_ID_RPC_CHANNELS = new Set<string>([
  METIS_IPC_CHANNELS.attentionRespondApproval,
  METIS_IPC_CHANNELS.sessionsArchive,
  METIS_IPC_CHANNELS.sessionsRestore,
  METIS_IPC_CHANNELS.sessionsDelete,
])

const NODE_RPC_ROUTES: ReadonlyArray<readonly [channel: string, method: string]> = Object.values(METIS_IPC_CHANNELS)
  .filter((channel) => !NON_RPC_CHANNELS.has(channel))
  .map((channel) => [channel, channel.replace(/^metis:/, '')] as const)

export function toPublicDesktopConfig(config: DesktopConfig): DesktopPublicConfig {
  const { privateKeyPem: _redacted, ...pub } = config
  return pub
}

export function toPublicDesktopSnapshot(snapshot: DesktopSnapshot): DesktopPublicSnapshot {
  return {
    ...snapshot,
    nodes: snapshot.nodes.map(({ authenticatedUrl: _redacted, ...node }) => node),
  }
}

type MutableConfigPatch = { -readonly [K in keyof Omit<DesktopConfig, 'version'>]?: DesktopConfig[K] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const extractNodeId = (p: unknown): string => (isRecord(p) && typeof p.nodeId === 'string' ? p.nodeId.trim() : '')
const optStr = (r: Record<string, unknown>, k: string): string | undefined =>
  typeof r[k] === 'string' && (r[k] as string).trim() ? (r[k] as string).trim() : undefined
const INVALID_REQ: IpcResult<never> = { ok: false, error: 'invalid_request', code: 'INVALID_REQUEST' }

function sanitizeSshNodeConnectRequest(raw: unknown): SshNodeConnectRequest | undefined {
  if (!isRecord(raw)) return undefined
  const host = optStr(raw, 'host')
  if (!host) return undefined
  const rawPort = raw.port
  const port = rawPort === undefined || rawPort === '' ? undefined : Number(rawPort)
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return undefined
  const user = optStr(raw, 'user')
  const identityFile = optStr(raw, 'identityFile')
  return {
    host,
    ...(user ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(identityFile ? { identityFile } : {}),
  }
}

function sanitizeConfigPatch(raw: unknown): DesktopConfigPatch {
  if (!isRecord(raw)) return {}
  const patch: MutableConfigPatch = {}
  const label = optStr(raw, 'deviceLabel'); if (label) patch.deviceLabel = label
  if ('hubUrl' in raw) patch.hubUrl = typeof raw.hubUrl === 'string' ? raw.hubUrl.trim() || undefined : undefined
  if ('directNodes' in raw) { const n = sanitizeDirectNodes(raw.directNodes); if (n) patch.directNodes = n }
  if (typeof raw.enableLocalPrivate === 'boolean') patch.enableLocalPrivate = raw.enableLocalPrivate
  if ('lastActiveNodeId' in raw) patch.lastActiveNodeId = typeof raw.lastActiveNodeId === 'string' ? raw.lastActiveNodeId.trim() || undefined : undefined
  if (typeof raw.zoomFactor === 'number' && Number.isFinite(raw.zoomFactor)) patch.zoomFactor = clampZoomFactor(raw.zoomFactor)
  if ('theme' in raw) { const t = sanitizeTheme(raw.theme); if (t) patch.theme = t }
  if ('atmosphere' in raw) { const a = sanitizeAtmosphere(raw.atmosphere); if (a) patch.atmosphere = a }
  if ('fontPreset' in raw) { const f = sanitizeFontPreset(raw.fontPreset); if (f) patch.fontPreset = f }
  if ('defaultDensity' in raw) { const d = sanitizeDensity(raw.defaultDensity); if (d) patch.defaultDensity = d }
  if ('hiddenNodeIds' in raw) { const h = sanitizeHiddenNodeIds(raw.hiddenNodeIds); if (h) patch.hiddenNodeIds = h }
  if ('effortByModel' in raw) { const e = sanitizeEffortByModel(raw.effortByModel); if (e) patch.effortByModel = e }
  return patch
}

export function toConfigStorePatch(patch: DesktopConfigPatch): MutableConfigPatch {
  const next: MutableConfigPatch = {}
  if (patch.deviceLabel !== undefined) next.deviceLabel = patch.deviceLabel
  if ('hubUrl' in patch) next.hubUrl = patch.hubUrl
  if (patch.directNodes !== undefined) next.directNodes = [...patch.directNodes]
  if (patch.enableLocalPrivate !== undefined) next.enableLocalPrivate = patch.enableLocalPrivate
  if ('lastActiveNodeId' in patch) next.lastActiveNodeId = patch.lastActiveNodeId
  if (patch.zoomFactor !== undefined) next.zoomFactor = clampZoomFactor(patch.zoomFactor)
  if (patch.theme !== undefined) next.theme = patch.theme
  if (patch.atmosphere !== undefined) next.atmosphere = patch.atmosphere
  if (patch.fontPreset !== undefined) next.fontPreset = patch.fontPreset
  if (patch.defaultDensity !== undefined) next.defaultDensity = patch.defaultDensity
  if (patch.hiddenNodeIds !== undefined) next.hiddenNodeIds = [...patch.hiddenNodeIds]
  if (patch.effortByModel !== undefined) next.effortByModel = { ...patch.effortByModel }
  return next
}

export function registerNativeIpc(deps: NativeIpcDeps): NativeIpcHandle {
  const registeredChannels: string[] = []
  const now = deps.now ?? (() => Date.now())
  const composerDraftStore = deps.composerDraftStore ?? defaultComposerDraftStore
  let batchSeq = 0
  let disposed = false

  const coalescer = new StreamCoalescer<StreamEvent>({
    windowMs: deps.coalesceWindowMs, schedule: deps.schedule, cancel: deps.cancel,
    onFlush: (events) => {
      if (!deps.sendStreamBatch) return
      batchSeq += 1
      try {
        deps.sendStreamBatch({ seq: batchSeq, flushedAt: now(), events })
      } catch {
        // Stream batches are best-effort; a renderer that crashed or is
        // mid-reload must not make the coalescer timer throw every window.
      }
    },
  })

  const bind = (channel: string, handler: (payload: unknown) => Promise<IpcResult<unknown>> | IpcResult<unknown>): void => {
    deps.ipcMain.handle(channel, async (_event, payload) => {
      try { return await handler(payload) }
      catch (error) { return { ok: false, error: errorMessage(error), code: 'INTERNAL_ERROR' } }
    })
    registeredChannels.push(channel)
  }

  const applyHostMutation = async (patch: DesktopConfigPatch): Promise<IpcResult<HostMutationResult>> => {
    const updated = deps.onConfigUpdated ? await deps.onConfigUpdated(patch) : deps.configStore.updateConfig(toConfigStorePatch(patch))
    if (!deps.onConfigUpdated) await deps.refreshNodes()
    return { ok: true, data: { config: toPublicDesktopConfig(updated), snapshot: toPublicDesktopSnapshot(deps.getSnapshot()) } }
  }

  bind(METIS_IPC_CHANNELS.workbenchSnapshot, () => ({ ok: true, data: toPublicDesktopSnapshot(deps.getSnapshot()) }))
  bind(METIS_IPC_CHANNELS.nodesRefresh, async () => { await deps.refreshNodes(); return { ok: true, data: toPublicDesktopSnapshot(deps.getSnapshot()) } })
  bind(METIS_IPC_CHANNELS.nodesReconnect, async (payload) => {
    const nodeId = extractNodeId(payload)
    if (!nodeId) return INVALID_REQ
    if (deps.prepareNodeReconnect) {
      const prepared = await deps.prepareNodeReconnect(nodeId)
      if (!prepared.ok) return prepared
    } else {
      await deps.refreshNodes()
    }
    if (!deps.nodeRpc) return { ok: false, error: 'not_connected', code: 'NOT_CONNECTED' }
    if (deps.nodeRpc.refreshNode) {
      const refreshed = await deps.nodeRpc.refreshNode(nodeId)
      if (!refreshed.ok) return refreshed
      // A reconnect can wait for a reconnecting Hub node tunnel to come back;
      // refresh the coordinator snapshot so the renderer immediately sees it online.
      await deps.refreshNodes()
    }
    return { ok: true, data: toPublicDesktopSnapshot(deps.getSnapshot()) }
  })
  bind(METIS_IPC_CHANNELS.sshNodeConnect, async (payload) => {
    if (!deps.connectSshNode) return { ok: false, error: 'ssh_unavailable', code: 'UNAVAILABLE' }
    const request = sanitizeSshNodeConnectRequest(payload)
    if (!request) return INVALID_REQ
    const connected = await deps.connectSshNode(request)
    return {
      ok: true,
      data: {
        nodeId: connected.nodeId,
        action: connected.action,
        endpoint: connected.endpoint,
        config: toPublicDesktopConfig(connected.config),
        snapshot: toPublicDesktopSnapshot(connected.snapshot),
      },
    }
  })
  bind(METIS_IPC_CHANNELS.configGet, () => ({ ok: true, data: toPublicDesktopConfig(deps.configStore.loadOrInit()) }))
  bind(METIS_IPC_CHANNELS.configUpdate, async (payload) => {
    const patch = sanitizeConfigPatch(payload)
    const updated = deps.onConfigUpdated
      ? await deps.onConfigUpdated(patch)
      : deps.configStore.updateConfig(toConfigStorePatch(patch))
    if (patch.zoomFactor !== undefined) {
      const zoomFactor = clampZoomFactor(updated.zoomFactor ?? patch.zoomFactor)
      deps.applyZoomFactor?.(zoomFactor)
      coalescer.push({ type: 'view.zoom', timestamp: now(), payload: { zoomFactor } })
    }
    if (patch.theme !== undefined) {
      deps.applyTheme?.(updated.theme ?? patch.theme)
    }
    return { ok: true, data: toPublicDesktopConfig(updated) }
  })

  bind(METIS_IPC_CHANNELS.viewGetZoom, () => ({
    ok: true,
    data: { zoomFactor: clampZoomFactor(deps.getZoomFactor?.() ?? deps.configStore.loadOrInit().zoomFactor ?? DEFAULT_ZOOM_FACTOR) },
  }))
  bind(METIS_IPC_CHANNELS.viewSetZoom, (payload) => {
    if (!isRecord(payload) || typeof payload.zoomFactor !== 'number' || !Number.isFinite(payload.zoomFactor)) {
      return { ok: false, error: 'invalid_zoom_factor', code: 'INVALID_REQUEST' }
    }
    const zoomFactor = clampZoomFactor(payload.zoomFactor)
    deps.applyZoomFactor?.(zoomFactor)
    deps.configStore.updateConfig({ zoomFactor })
    coalescer.push({ type: 'view.zoom', timestamp: now(), payload: { zoomFactor } })
    return { ok: true, data: { zoomFactor } }
  })
  bind(METIS_IPC_CHANNELS.viewOpenExternal, async (payload) => {
    const rawUrl = typeof payload === 'string'
      ? payload
      : isRecord(payload) && typeof payload.url === 'string'
        ? payload.url
        : ''
    const check = sanitizeExternalElicitationUrl(rawUrl)
    if (!check.safe || !check.url) {
      return { ok: false, error: check.reason ?? 'unsafe_external_url', code: 'UNSAFE_URL' }
    }
    if (!deps.openExternalUrl) {
      return { ok: false, error: 'open_external_unavailable', code: 'UNAVAILABLE' }
    }
    try {
      await deps.openExternalUrl(check.url)
      return { ok: true, data: { url: check.url } }
    } catch (error) {
      return { ok: false, error: errorMessage(error), code: 'OPEN_EXTERNAL_FAILED' }
    }
  })

  bind(METIS_IPC_CHANNELS.hostsHide, async (payload) => {
    const nodeId = extractNodeId(payload)
    if (!nodeId) return INVALID_REQ
    const cur = deps.configStore.loadOrInit()
    return applyHostMutation({ hiddenNodeIds: [...new Set([...(cur.hiddenNodeIds ?? []), nodeId])] })
  })
  bind(METIS_IPC_CHANNELS.hostsUnhide, async (payload) => {
    const nodeId = extractNodeId(payload)
    if (!nodeId) return INVALID_REQ
    const cur = deps.configStore.loadOrInit()
    return applyHostMutation({ hiddenNodeIds: (cur.hiddenNodeIds ?? []).filter((id) => id !== nodeId) })
  })
  bind(METIS_IPC_CHANNELS.hostsRemove, async (payload) => {
    const nodeId = extractNodeId(payload)
    if (!nodeId) return INVALID_REQ
    const cur = deps.configStore.loadOrInit()
    const directId = nodeId.startsWith('direct:') ? nodeId.slice('direct:'.length) : nodeId
    const directNodes = cur.directNodes.filter((n) => n.id !== directId && `direct:${n.id}` !== nodeId)
    const removedDirect = directNodes.length !== cur.directNodes.length
    const baseHidden = (cur.hiddenNodeIds ?? []).filter((id) => id !== nodeId && id !== `direct:${directId}`)
    const hiddenNodeIds = removedDirect ? baseHidden : [...new Set([...baseHidden, nodeId])]
    const patch: MutableConfigPatch = { directNodes, hiddenNodeIds }
    if (cur.lastActiveNodeId === nodeId || (removedDirect && cur.lastActiveNodeId === `direct:${directId}`)) {
      patch.lastActiveNodeId = undefined
    }
    if (deps.sessionHistoryCacheStore) {
      await deps.sessionHistoryCacheStore.clearHost(nodeId).catch(() => undefined)
      if (removedDirect && directId !== nodeId) {
        await deps.sessionHistoryCacheStore.clearHost(directId).catch(() => undefined)
        await deps.sessionHistoryCacheStore.clearHost(`direct:${directId}`).catch(() => undefined)
      }
    }
    if (composerDraftStore) {
      await composerDraftStore.clearHost(nodeId).catch(() => undefined)
      if (removedDirect && directId !== nodeId) {
        await composerDraftStore.clearHost(directId).catch(() => undefined)
        await composerDraftStore.clearHost(`direct:${directId}`).catch(() => undefined)
      }
    }
    return applyHostMutation(patch)
  })

  bind(METIS_IPC_CHANNELS.cacheReadSession, async (payload) => {
    if (!isRecord(payload)) return INVALID_REQ
    const hostId = optStr(payload, 'hostId')
    const sessionId = optStr(payload, 'sessionId')
    if (!hostId || !sessionId) return INVALID_REQ
    if (!deps.sessionHistoryCacheStore) return { ok: true, data: null }
    const entry = await deps.sessionHistoryCacheStore.readSession(hostId, sessionId)
    return { ok: true, data: entry }
  })
  bind(METIS_IPC_CHANNELS.cacheWriteSession, async (payload) => {
    const entry = sanitizeSessionHistoryCacheEntry(payload)
    if (!entry) return INVALID_REQ
    if (!deps.sessionHistoryCacheStore) return { ok: true, data: { written: false } }
    const written = await deps.sessionHistoryCacheStore.writeSession(entry)
    return { ok: true, data: { written } }
  })
  bind(METIS_IPC_CHANNELS.cacheDeleteSession, async (payload) => {
    if (!isRecord(payload)) return INVALID_REQ
    const hostId = optStr(payload, 'hostId')
    const sessionId = optStr(payload, 'sessionId')
    if (!hostId || !sessionId) return INVALID_REQ
    if (!deps.sessionHistoryCacheStore) return { ok: true, data: { deleted: false } }
    const deleted = await deps.sessionHistoryCacheStore.deleteSession(hostId, sessionId)
    return { ok: true, data: { deleted } }
  })
  bind(METIS_IPC_CHANNELS.cacheClearHost, async (payload) => {
    if (!isRecord(payload)) return INVALID_REQ
    const hostId = optStr(payload, 'hostId')
    if (!hostId) return INVALID_REQ
    if (!deps.sessionHistoryCacheStore) return { ok: true, data: { cleared: 0 } }
    const cleared = await deps.sessionHistoryCacheStore.clearHost(hostId)
    return { ok: true, data: { cleared } }
  })

  bind(METIS_IPC_CHANNELS.draftsRead, async (payload) => {
    if (!isRecord(payload)) return INVALID_REQ
    const hostId = optStr(payload, 'hostId')
    const draftKey = optStr(payload, 'draftKey')
    if (!hostId || !draftKey) return INVALID_REQ
    if (!composerDraftStore) return { ok: true, data: null }
    const entry = await composerDraftStore.read(hostId, draftKey)
    return { ok: true, data: entry }
  })
  bind(METIS_IPC_CHANNELS.draftsWrite, async (payload) => {
    const req = sanitizeComposerDraftWriteRequest(payload)
    if (!req) return INVALID_REQ
    if (!composerDraftStore) return { ok: true, data: { written: false } }
    const written = await composerDraftStore.write(req.hostId, req.draftKey, req)
    return { ok: true, data: { written } }
  })
  bind(METIS_IPC_CHANNELS.draftsDelete, async (payload) => {
    if (!isRecord(payload)) return INVALID_REQ
    const hostId = optStr(payload, 'hostId')
    const draftKey = optStr(payload, 'draftKey')
    if (!hostId || !draftKey) return INVALID_REQ
    if (!composerDraftStore) return { ok: true, data: { deleted: false } }
    const deleted = await composerDraftStore.delete(hostId, draftKey)
    return { ok: true, data: { deleted } }
  })
  bind(METIS_IPC_CHANNELS.draftsClearHost, async (payload) => {
    if (!isRecord(payload)) return INVALID_REQ
    const hostId = optStr(payload, 'hostId')
    if (!hostId) return INVALID_REQ
    if (!composerDraftStore) return { ok: true, data: { cleared: 0 } }
    const cleared = await composerDraftStore.clearHost(hostId)
    return { ok: true, data: { cleared } }
  })

  bind(METIS_IPC_CHANNELS.workspacesPickDir, async (payload) => {
    const nodeId = extractNodeId(payload)
    if (!nodeId) return INVALID_REQ
    if (nodeId === 'local-private' && deps.pickLocalDirectory) {
      const rec = isRecord(payload) ? payload : {}
      const defaultPath = optStr(rec, 'defaultPath') ?? optStr(rec, 'dir')
      const title = optStr(rec, 'title')
      const selectedPath = await deps.pickLocalDirectory({ ...(defaultPath ? { defaultPath } : {}), ...(title ? { title } : {}) })
      return { ok: true, data: { path: selectedPath } }
    }
    if (!deps.nodeRpc) return { ok: false, error: 'not_connected', code: 'NOT_CONNECTED' }
    const res = await deps.nodeRpc.call(nodeId, 'workspaces:pickDir', payload)
    if (!res.ok && nodeId !== 'local-private' && res.code !== 'NODE_OFFLINE' && res.code !== 'NODE_NOT_FOUND') {
      return { ok: false, code: 'BROWSE_REQUIRED', error: 'REMOTE_BROWSE_REQUIRED' }
    }
    return res
  })

  bind(METIS_IPC_CHANNELS.workspacesPickFile, async (payload) => {
    const nodeId = extractNodeId(payload)
    if (!nodeId) return INVALID_REQ
    if (nodeId !== 'local-private') {
      return { ok: false, error: 'local_file_picker_only', code: 'LOCAL_ONLY' }
    }
    if (!deps.pickLocalFile) {
      return { ok: false, error: 'pick_file_unavailable', code: 'UNAVAILABLE' }
    }
    const rec = isRecord(payload) ? payload : {}
    const defaultPath = optStr(rec, 'defaultPath')
    const title = optStr(rec, 'title')
    const selectedPath = await deps.pickLocalFile({
      ...(defaultPath ? { defaultPath } : {}),
      ...(title ? { title } : {}),
    })
    return { ok: true, data: { path: selectedPath } }
  })

  bind(METIS_IPC_CHANNELS.workspacesOpenPath, async (payload) => {
    const localPath = typeof payload === 'string' ? payload.trim() : ''
    if (!localPath) return { ok: false, error: 'invalid_path', code: 'INVALID_REQUEST' }
    if (!deps.openLocalPath) return { ok: false, error: 'open_path_unavailable', code: 'UNAVAILABLE' }
    try {
      const openError = await deps.openLocalPath(localPath)
      if (typeof openError === 'string' && openError.trim()) {
        return { ok: false, error: openError.trim(), code: 'OPEN_PATH_FAILED' }
      }
      return { ok: true, data: { path: localPath } }
    } catch (error) {
      return { ok: false, error: errorMessage(error), code: 'OPEN_PATH_FAILED' }
    }
  })

  for (const [channel, method] of NODE_RPC_ROUTES) {
    bind(channel, async (payload) => {
      let nodeId = extractNodeId(payload)
      if (!nodeId && OPTIONAL_NODE_ID_RPC_CHANNELS.has(channel)) {
        nodeId = deps.getSnapshot().activeNodeId?.trim() || 'local-private'
      }
      if (!nodeId) return INVALID_REQ
      if (!deps.nodeRpc) return { ok: false, error: 'not_connected', code: 'NOT_CONNECTED' }
      return deps.nodeRpc.call(nodeId, method, payload)
    })
  }

  return {
    channels: registeredChannels,
    emitStreamEvent(event: StreamEvent): void { coalescer.push(event) },
    flushStream(): void { coalescer.flush() },
    dispose(): void {
      if (disposed) return
      disposed = true; coalescer.dispose()
      for (const channel of registeredChannels) deps.ipcMain.removeHandler(channel)
    },
  }
}
