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
import { dispatchNodeRpc } from './node-rpc-dispatch.js'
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
  readonly exchangeCookie?: NodeCookieExchanger
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly nextId?: () => string
}

export interface NodeRpcAdapterHandle extends NativeNodeRpcAdapter {
  connectNode(nodeId: string): Promise<IpcResult<{ readonly nodeId: string; readonly state: NodeConnectionState }>>
  refreshNode(nodeId: string): Promise<void>
  disconnectNode(nodeId: string): Promise<void>
  dispose(): Promise<void>
}

interface CachedNodeEntry {
  readonly handle: MetisNodeHandle
  readonly baseUrl: string
  readonly streams: NodeStreamManager
  readonly waterfalls: NodeWaterfallRegistry
  readonly unsubs: Array<() => void>
}

interface PerNodeCookieState {
  cookie?: string
  inFlight?: Promise<string>
}

type EnsureEntryResult =
  | { readonly ok: true; readonly entry: CachedNodeEntry }
  | { readonly ok: false; readonly error: string; readonly code: string }

export function createNodeRpcAdapter(deps: CreateNodeRpcAdapterDeps): NodeRpcAdapterHandle {
  const pool: NodeConnectionPoolLike = deps.pool ?? new MetisNodeConnectionPool()
  const now = deps.now ?? (() => Date.now())
  const nextId = deps.nextId ?? (() => randomUUID())
  const exchangeCookie: NodeCookieExchanger =
    deps.exchangeCookie ?? ((node, config, reason) => defaultExchangeNodeCookie(node, config, reason, deps))

  const entries = new Map<string, CachedNodeEntry>()
  const connecting = new Map<string, Promise<CachedNodeEntry>>()
  const cookieStates = new Map<string, PerNodeCookieState>()
  let disposed = false
  let disposePromise: Promise<void> | undefined

  const emit = (event: StreamEvent): void => {
    if (!disposed) deps.onStreamEvent?.(event)
  }

  const detachEntry = (nodeId: string): void => {
    const entry = entries.get(nodeId)
    if (!entry) return
    entries.delete(nodeId)
    entry.streams.dispose()
    entry.waterfalls.dispose()
    for (const unsub of entry.unsubs) {
      try { unsub() } catch { /* best-effort listener teardown */ }
    }
  }

  const disconnectNode = async (nodeId: string): Promise<void> => {
    detachEntry(nodeId)
    cookieStates.delete(nodeId)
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
    if (node.status !== 'online' || !node.baseUrl) {
      return { ok: false, error: `Node ${nodeId} is ${node.status}`, code: 'NODE_OFFLINE' }
    }

    const baseUrl = normalizeNodeBaseUrl(node.baseUrl)
    const cached = entries.get(nodeId)
    if (cached && cached.baseUrl === baseUrl && pool.getNode(nodeId) === cached.handle) {
      return { ok: true, entry: cached }
    }
    if (cached) await disconnectNode(nodeId)

    let pending = connecting.get(nodeId)
    if (!pending) {
      const cookieState: PerNodeCookieState = {}
      cookieStates.set(nodeId, cookieState)
      const resolveCookie = (reason: 'initial' | 'refresh'): Promise<string> => {
        if (reason === 'initial' && cookieState.cookie !== undefined) return Promise.resolve(cookieState.cookie)
        if (reason === 'refresh') cookieState.cookie = undefined
        if (cookieState.inFlight !== undefined) return cookieState.inFlight
        const latestNode = deps.getNodes().find((n) => n.id === nodeId) ?? node
        const req = exchangeCookie(latestNode, deps.getConfig(), reason)
          .then((cookie) => { cookieState.cookie = cookie; return cookie })
          .finally(() => { if (cookieState.inFlight === req) cookieState.inFlight = undefined })
        cookieState.inFlight = req
        return req
      }
      pending = pool.connectNode({
        nodeId,
        baseUrl,
        getCookieHeader: () => resolveCookie('initial'),
        refreshCookie: () => resolveCookie('refresh'),
        fetchImpl: deps.fetchImpl,
      }).then((handle) => {
        if (disposed) {
          void handle.dispose()
          throw new Error('adapter_disposed')
        }
        const entry: CachedNodeEntry = {
          handle,
          baseUrl,
          streams: new NodeStreamManager(nodeId, emit, now),
          waterfalls: new NodeWaterfallRegistry(nodeId, handle, emit, now, nextId),
          unsubs: subscribeNodeEvents(nodeId, handle, emit, now),
        }
        entries.set(nodeId, entry)
        return entry
      }).finally(() => {
        if (connecting.get(nodeId) === pending) connecting.delete(nodeId)
      })
      connecting.set(nodeId, pending)
    }

    try {
      return { ok: true, entry: await pending }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'CONNECT_ERROR' }
    }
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
    async refreshNode(nodeId: string): Promise<void> {
      await disconnectNode(nodeId)
      await ensureEntry(nodeId)
    },
    disconnectNode,
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise
      disposed = true
      for (const id of [...entries.keys()]) detachEntry(id)
      connecting.clear()
      cookieStates.clear()
      disposePromise = pool.dispose()
      return disposePromise
    },
  }
}
