import { randomUUID } from 'node:crypto'
import type { MetisClientCore } from '@metis/client-core'
import {
  MetisNodeConnectionPool,
  normalizeNodeBaseUrl,
  type MetisNodeHandle,
  type NodeConnectionConfig,
  type NodeConnectionState,
} from '@metis/dsh-adapter'
import type { DesktopConfig } from './config-store.js'
import type { DesktopNodeItem } from './coordinator.js'
import type { IpcResult, StreamEvent } from './ipc-contract.js'
import type { NativeNodeRpcAdapter } from './native-ipc.js'
import {
  defaultExchangeNodeCookie,
  subscribeNodeEvents,
  type NodeCookieExchanger,
} from './node-rpc-auth.js'
import { abortSessionCatalogPoll, abortWorkStreamPoll, dispatchNodeRpc } from './node-rpc-dispatch.js'
import { NodeStreamManager } from './node-rpc-streams.js'
import { NodeWaterfallRegistry } from './node-rpc-waterfall.js'

export type { NodeCookieExchanger } from './node-rpc-auth.js'

export interface NodeConnectionPoolLike {
  connectNode(config: NodeConnectionConfig): Promise<MetisNodeHandle>
  getNode(nodeId: string): MetisNodeHandle | undefined
  listNodeIds(): string[]
  disconnectNode(nodeId: string): Promise<void>
  dispose(): Promise<void>
}

export interface CreateNodeRpcAdapterDeps {
  readonly getNodes: () => readonly DesktopNodeItem[]
  readonly getConfig: () => DesktopConfig
  readonly onStreamEvent?: (event: StreamEvent) => void
  readonly pool?: NodeConnectionPoolLike
  readonly getHubClient?: () => MetisClientCore | undefined
  readonly onHubClientRefreshed?: (client: MetisClientCore) => void
  readonly exchangeCookie?: NodeCookieExchanger
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly nextId?: () => string
  readonly reconnectTimeoutMs?: number
}

export interface NodeRpcReconnectResult {
  readonly nodeId: string
  readonly state: NodeConnectionState
}

export interface NodeRpcAdapterHandle extends NativeNodeRpcAdapter {
  connectNode(nodeId: string): Promise<IpcResult<{ readonly nodeId: string; readonly state: NodeConnectionState }>>
  refreshNode(nodeId: string): Promise<IpcResult<NodeRpcReconnectResult>>
  verifyConnectionsOnWake(): Promise<void>
  disconnectNode(nodeId: string): Promise<void>
  dispose(): Promise<void>
}

interface CachedNodeEntry {
  handle: MetisNodeHandle
  baseUrl: string
  readonly streams: NodeStreamManager
  readonly waterfalls: NodeWaterfallRegistry
  unsubs: Array<() => void>
}

interface PerNodeCookieState {
  cookie?: string
  inFlight?: Promise<string>
}

interface PendingConnection {
  readonly baseUrl: string
  readonly promise: Promise<CachedNodeEntry>
}

type EnsureEntryResult =
  | { readonly ok: true; readonly entry: CachedNodeEntry }
  | { readonly ok: false; readonly error: string; readonly code: string }

const DEFAULT_RECONNECT_TIMEOUT_MS = 10_000

function waitForConnected(
  handle: MetisNodeHandle,
  timeoutMs: number,
): Promise<NodeConnectionState> {
  const initial = handle.getState()
  if (initial === 'connected' || initial === 'disconnected' || initial === 'error') {
    return Promise.resolve(initial)
  }
  return new Promise((resolve) => {
    let settled = false
    let unsub: (() => void) | undefined
    const finish = (state: NodeConnectionState): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { unsub?.() } catch { /* ignore */ }
      resolve(state)
    }
    const timer = setTimeout(() => finish(handle.getState()), timeoutMs)
    unsub = handle.onStateChange((state) => {
      if (state === 'connected' || state === 'disconnected' || state === 'error') finish(state)
    })
  })
}

export function createNodeRpcAdapter(deps: CreateNodeRpcAdapterDeps): NodeRpcAdapterHandle {
  const pool: NodeConnectionPoolLike = deps.pool ?? new MetisNodeConnectionPool()
  const now = deps.now ?? (() => Date.now())
  const nextId = deps.nextId ?? (() => randomUUID())
  const reconnectTimeoutMs = deps.reconnectTimeoutMs ?? DEFAULT_RECONNECT_TIMEOUT_MS
  const exchangeCookie: NodeCookieExchanger =
    deps.exchangeCookie ?? ((node, config, reason) => defaultExchangeNodeCookie(node, config, reason, deps))

  const entries = new Map<string, CachedNodeEntry>()
  const connecting = new Map<string, PendingConnection>()
  const cookieStates = new Map<string, PerNodeCookieState>()
  const nodeTokens = new Map<string, number>()
  let disposed = false
  let disposePromise: Promise<void> | undefined

  const emit = (event: StreamEvent): void => {
    if (!disposed) deps.onStreamEvent?.(event)
  }

  const disconnectUnsubs = (entry: CachedNodeEntry): void => {
    for (const unsub of entry.unsubs) {
      try { unsub() } catch { /* best-effort listener teardown */ }
    }
    entry.unsubs = []
  }

  const wireEntry = (nodeId: string, entry: CachedNodeEntry): void => {
    disconnectUnsubs(entry)
    let lastState = entry.handle.getState()
    entry.unsubs.push(entry.handle.onStateChange((state) => {
      if (state === 'connected' && lastState !== 'connected') {
        entry.streams.handleConnectionRestored(entry.handle)
      }
      lastState = state
    }))
    entry.unsubs.push(...subscribeNodeEvents(nodeId, entry.handle, emit, now))
  }

  const disposeEntryResources = (entry: CachedNodeEntry): void => {
    disconnectUnsubs(entry)
    entry.streams.dispose()
    entry.waterfalls.dispose()
  }

  const detachEntry = (nodeId: string): void => {
    abortWorkStreamPoll(nodeId)
    abortSessionCatalogPoll(nodeId)
    const entry = entries.get(nodeId)
    if (!entry) return
    entries.delete(nodeId)
    disposeEntryResources(entry)
  }

  const nextToken = (nodeId: string): number => {
    const token = (nodeTokens.get(nodeId) ?? 0) + 1
    nodeTokens.set(nodeId, token)
    return token
  }

  const startConnection = (
    node: DesktopNodeItem,
    baseUrl: string,
    existingEntry?: CachedNodeEntry,
  ): Promise<CachedNodeEntry> => {
    const nodeId = node.id
    const token = nextToken(nodeId)
    const cookieState: PerNodeCookieState = {}
    cookieStates.set(nodeId, cookieState)
    const resolveCookie = (reason: 'initial' | 'refresh'): Promise<string> => {
      if (reason === 'initial' && cookieState.cookie !== undefined) return Promise.resolve(cookieState.cookie)
      if (reason === 'refresh') cookieState.cookie = undefined
      if (cookieState.inFlight !== undefined) return cookieState.inFlight
      const latestNode = deps.getNodes().find((n) => n.id === nodeId)
      // During a local server restart the node snapshot temporarily loses its
      // baseUrl; keep using the last known node so cookie exchange can recover.
      const exchangeNode = latestNode?.baseUrl ? latestNode : node
      const req = exchangeCookie(exchangeNode, deps.getConfig(), reason)
        .then((cookie) => { cookieState.cookie = cookie; return cookie })
        .finally(() => { if (cookieState.inFlight === req) cookieState.inFlight = undefined })
      cookieState.inFlight = req
      return req
    }
    const config: NodeConnectionConfig = {
      nodeId,
      baseUrl,
      getCookieHeader: () => resolveCookie('initial'),
      refreshCookie: () => resolveCookie('refresh'),
      fetchImpl: deps.fetchImpl,
    }

    const promise = (async (): Promise<CachedNodeEntry> => {
      if (existingEntry !== undefined) {
        await pool.disconnectNode(nodeId)
      }
      const handle = await pool.connectNode(config)
      if (disposed) {
        await handle.dispose().catch(() => undefined)
        throw new Error('adapter_disposed')
      }
      if (nodeTokens.get(nodeId) !== token) {
        await handle.dispose().catch(() => undefined)
        throw new Error('reconnect_superseded')
      }
      const current = entries.get(nodeId)
      if (existingEntry !== undefined && current === existingEntry) {
        existingEntry.handle = handle
        existingEntry.baseUrl = baseUrl
        existingEntry.waterfalls.rebind(handle)
        wireEntry(nodeId, existingEntry)
        if (handle.getState() === 'connected') existingEntry.streams.handleConnectionRestored(handle)
        return existingEntry
      }
      const entry: CachedNodeEntry = {
        handle,
        baseUrl,
        streams: new NodeStreamManager(nodeId, emit, now),
        waterfalls: new NodeWaterfallRegistry(nodeId, handle, emit, now, nextId),
        unsubs: [],
      }
      wireEntry(nodeId, entry)
      entries.set(nodeId, entry)
      if (handle.getState() === 'connected') entry.streams.handleConnectionRestored(handle)
      return entry
    })()

    const pending: PendingConnection = { baseUrl, promise }
    connecting.set(nodeId, pending)
    void promise.then(
      () => { if (connecting.get(nodeId) === pending) connecting.delete(nodeId) },
      () => { if (connecting.get(nodeId) === pending) connecting.delete(nodeId) },
    )
    return promise
  }

  const disconnectNode = async (nodeId: string): Promise<void> => {
    detachEntry(nodeId)
    cookieStates.delete(nodeId)
    nextToken(nodeId)
    connecting.delete(nodeId)
    await pool.disconnectNode(nodeId)
  }

  const ensureEntry = async (nodeId: string): Promise<EnsureEntryResult> => {
    if (disposed) return { ok: false, error: 'adapter_disposed', code: 'ADAPTER_DISPOSED' }
    const node = deps.getNodes().find((n) => n.id === nodeId)
    if (!node) {
      if (entries.has(nodeId)) await disconnectNode(nodeId)
      return { ok: false, error: `Unknown node: ${nodeId}`, code: 'NODE_NOT_FOUND' }
    }
    // Align with `refreshNode`: a Hub-proxied node may still look offline in a
    // stale 15s poll snapshot even while its tunnel is up or reconnecting.
    if (!node.baseUrl || (node.status !== 'online' && node.kind !== 'hub')) {
      return { ok: false, error: `Node ${nodeId} is ${node.status}`, code: 'NODE_OFFLINE' }
    }

    const baseUrl = normalizeNodeBaseUrl(node.baseUrl)
    const cached = entries.get(nodeId)
    if (cached && cached.baseUrl === baseUrl && pool.getNode(nodeId) === cached.handle) {
      const cachedState = cached.handle.getState()
      if (cachedState !== 'disconnected' && cachedState !== 'error') {
        return { ok: true, entry: cached }
      }
    }

    let pending = connecting.get(nodeId)
    if (pending && pending.baseUrl === baseUrl) {
      try {
        return { ok: true, entry: await pending.promise }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'CONNECT_ERROR' }
      }
    }
    if (pending) {
      try { await pending.promise } catch { /* superseded */ }
      pending = undefined
    }

    try {
      const entry = await startConnection(node, baseUrl, entries.get(nodeId) ?? cached)
      return { ok: true, entry }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'CONNECT_ERROR' }
    }
  }

  const refreshNode = async (nodeId: string): Promise<IpcResult<NodeRpcReconnectResult>> => {
    if (disposed) return { ok: false, error: 'adapter_disposed', code: 'ADAPTER_DISPOSED' }
    const node = deps.getNodes().find((n) => n.id === nodeId)
    if (!node) return { ok: false, error: `Unknown node: ${nodeId}`, code: 'NODE_NOT_FOUND' }
    // A Hub-proxied node can be momentarily offline in the last polled list
    // while its tunnel is reconnecting; force the connection attempt instead
    // of failing immediately so recovery does not wait for the next poll.
    if (!node.baseUrl || (node.status !== 'online' && node.kind !== 'hub')) {
      return { ok: false, error: `Node ${nodeId} is ${node.status}`, code: 'NODE_OFFLINE' }
    }
    const baseUrl = normalizeNodeBaseUrl(node.baseUrl)
    const pending = connecting.get(nodeId)
    if (pending) {
      try { await pending.promise } catch { /* superseded */ }
    }
    try {
      const entry = await startConnection(node, baseUrl, entries.get(nodeId))
      const state = await waitForConnected(entry.handle, reconnectTimeoutMs)
      if (state !== 'connected') {
        return {
          ok: false,
          error: `Node ${nodeId} did not reconnect (state: ${state})`,
          code: 'RECONNECT_FAILED',
        }
      }
      return { ok: true, data: { nodeId, state } }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'CONNECT_ERROR' }
    }
  }

  const verifyConnectionsOnWake = async (): Promise<void> => {
    if (disposed) return
    const cachedIds = [...entries.keys()]
    await Promise.allSettled(
      cachedIds.map(async (nodeId) => {
        if (disposed) return
        const entry = entries.get(nodeId)
        if (!entry) return
        const state = entry.handle.getState()
        if (state !== 'connected') {
          await refreshNode(nodeId)
          return
        }
        const node = deps.getNodes().find((n) => n.id === nodeId)
        if (node && node.kind !== 'local-private') {
          try {
            await entry.handle.fetchJson('/metis/health')
          } catch {
            await refreshNode(nodeId)
          }
        }
      }),
    )
  }

  return {
    async call<T = unknown>(nodeId: string, method: string, params: unknown): Promise<IpcResult<T>> {
      const resolved = await ensureEntry(nodeId)
      if (!resolved.ok) return resolved
      const { handle, streams, waterfalls } = resolved.entry
      return (await dispatchNodeRpc({ handle, streams, waterfalls, nextId }, method, params)) as IpcResult<T>
    },
    async connectNode(nodeId: string) {
      const resolved = await ensureEntry(nodeId)
      if (!resolved.ok) return resolved
      return { ok: true, data: { nodeId, state: resolved.entry.handle.getState() } }
    },
    refreshNode,
    verifyConnectionsOnWake,
    disconnectNode,
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise
      disposed = true
      for (const id of new Set([...entries.keys(), ...connecting.keys()])) {
        nextToken(id)
      }
      for (const id of [...entries.keys()]) detachEntry(id)
      connecting.clear()
      cookieStates.clear()
      disposePromise = pool.dispose()
      return disposePromise
    },
  }
}
