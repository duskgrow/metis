import { Context, type Plugin } from '@deepseek-ai/cordis'
import {
  installConnection,
  type ConnectionHandle,
  type RpcFetch,
} from '@deepseek-ai/dsh-client-connection/client'
import { createDeferredCookieWebSocketClass } from './deferred-cookie-ws.ts'
import { loadDshClientRuntimeModules, normalizeNodeBaseUrl } from './dsh-remotes-loader.ts'
import {
  ManagedNodeHandle,
  MetisRemoteInvokeError,
  resolveNodeUrl,
  type MetisNodeHandle,
  type MetisRemoteStream,
  type MetisWaterfallHandler,
  type MetisWaterfallMeta,
  type NodeConnectionConfig,
  type NodeConnectionState,
} from './node-handle.ts'
import {
  createSingleFlightCookieRefresh,
  executeResilientNodeFetch,
} from './node-http.ts'
import { extractAgentId, METIS_AGENT_ID_SYMBOL } from './node-streams.ts'

export {
  MetisRemoteInvokeError,
  type MetisNodeHandle,
  type MetisRemoteStream,
  type MetisWaterfallHandler,
  type MetisWaterfallMeta,
  type NodeConnectionConfig,
  type NodeConnectionState,
}

interface TypertClientRegistryLike {
  readonly contexts?: {
    registerClient?: (
      key: string,
      adapter: {
        identity: (candidate: unknown) => string | undefined
        resolve: (id: string) => unknown
      },
    ) => unknown
  }
}

function registerAgentClientContext(ctx: Context): void {
  const typert = ctx.get('typert') as TypertClientRegistryLike | undefined
  typert?.contexts?.registerClient?.('agent', {
    identity: (candidate: unknown) => extractAgentId(candidate),
    resolve: (agentId: string) =>
      ctx.extend({
        [METIS_AGENT_ID_SYMBOL]: agentId,
        [Context.filter](listenerCtx: Context): boolean {
          const tag = extractAgentId(listenerCtx)
          return tag === undefined || tag === agentId
        },
      }),
  })
}

export class MetisNodeConnectionPool {
  private readonly handles = new Map<string, ManagedNodeHandle>()
  private disposed = false

  async connectNode(config: NodeConnectionConfig): Promise<MetisNodeHandle> {
    if (this.disposed) {
      throw new Error('dsh-adapter: MetisNodeConnectionPool has been disposed')
    }
    if (config.nodeId.trim().length === 0) {
      throw new Error('dsh-adapter: nodeId must not be empty')
    }
    if (this.handles.has(config.nodeId)) {
      await this.disconnectNode(config.nodeId)
    }

    const normalizedBaseUrl = normalizeNodeBaseUrl(config.baseUrl)
    const fetchImpl = config.fetchImpl ?? globalThis.fetch
    const coalescedRefreshCookie = createSingleFlightCookieRefresh(config.refreshCookie)
    const modules = await loadDshClientRuntimeModules()
    const ctx = new Context()

    const handle = new ManagedNodeHandle(
      config,
      normalizedBaseUrl,
      ctx,
      (detached) => {
        if (this.handles.get(detached.nodeId) === detached) {
          this.handles.delete(detached.nodeId)
        }
      },
      coalescedRefreshCookie,
    )

    const rpcFetch: RpcFetch = async (input, init) => {
      const target = typeof input === 'string' ? input : input.toString()
      const url = resolveNodeUrl(target, normalizedBaseUrl)
      return executeResilientNodeFetch(url, init, {
        fetchImpl,
        getCookieHeader: config.getCookieHeader,
        refreshCookie: coalescedRefreshCookie,
        requestTimeoutMs: config.requestTimeoutMs,
        maxGetRetries: config.maxGetRetries,
        retryDelaysMs: config.retryDelaysMs,
        sleep: config.sleep,
        random: config.random,
      })
    }

    const NodeWebSocket = createDeferredCookieWebSocketClass(
      config.getCookieHeader,
      coalescedRefreshCookie,
      config.webSocketImpl === undefined ? {} : { BaseWebSocket: config.webSocketImpl },
    )

    try {
      await ctx.plugin(modules.typertRegistry as Plugin)
      registerAgentClientContext(ctx)
      installConnection(ctx, {
        interactions: 'answer',
        transport: {
          fetch: rpcFetch,
          createWebSocket: (url) => new NodeWebSocket(url),
          streamBaseUrl: normalizedBaseUrl,
        },
      })
      const connection = ctx.get('connection') as ConnectionHandle | undefined
      if (connection !== undefined) {
        handle.attachConnectionState(connection)
      }
      await ctx.plugin(modules.apiGateway as Plugin)
      await ctx.plugin(modules.apiRemotes as Plugin)
    } catch (error) {
      await handle.dispose()
      throw error
    }

    if (this.disposed) {
      await handle.dispose()
      throw new Error('dsh-adapter: MetisNodeConnectionPool was disposed while connecting')
    }

    const superseded = this.handles.get(config.nodeId)
    if (superseded !== undefined) {
      this.handles.delete(config.nodeId)
      await superseded.dispose()
      if (this.disposed) {
        await handle.dispose()
        throw new Error('dsh-adapter: MetisNodeConnectionPool was disposed while connecting')
      }
    }

    this.handles.set(config.nodeId, handle)
    return handle
  }

  getNode(nodeId: string): MetisNodeHandle | undefined {
    return this.handles.get(nodeId)
  }

  listNodeIds(): string[] {
    return [...this.handles.keys()]
  }

  async disconnectNode(nodeId: string): Promise<void> {
    const existing = this.handles.get(nodeId)
    if (existing === undefined) return
    this.handles.delete(nodeId)
    await existing.dispose()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.handles.values()]
    this.handles.clear()
    await Promise.all(active.map((handle) => handle.dispose()))
  }
}
