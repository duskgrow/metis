import type { CookieHeaderProvider } from './deferred-cookie-ws.ts'
import {
  isRemoteResultEnvelope,
  mapConnectionState,
  MetisRemoteInvokeError,
  resolveNodeUrl,
  type InternalConnectionStateSource,
  type InternalContextLike,
  type MetisNodeHandle,
  type MetisRemoteStream,
  type MetisWaterfallHandler,
  type MetisWaterfallMeta,
  type NodeConnectionConfig,
  type NodeConnectionState,
  type RemoteServiceLike,
} from './node-handle-types.ts'
import { wrapRemoteStream, wrapWaterfallListener } from './node-streams.ts'

export {
  MetisRemoteInvokeError,
  resolveNodeUrl,
  type InternalConnectionStateSource,
  type InternalContextLike,
  type MetisNodeHandle,
  type MetisRemoteStream,
  type MetisWaterfallHandler,
  type MetisWaterfallMeta,
  type NodeConnectionConfig,
  type NodeConnectionState,
}

export class ManagedNodeHandle implements MetisNodeHandle {
  readonly nodeId: string
  private readonly normalizedBaseUrl: string
  private readonly getCookieHeader: CookieHeaderProvider
  private readonly fetchImpl: typeof fetch
  private readonly ctx: InternalContextLike
  private readonly onPoolDetach: (handle: ManagedNodeHandle) => void
  private readonly stateListeners = new Set<(state: NodeConnectionState) => void>()
  private readonly activeDisposers = new Set<() => void>()
  private unsubscribeConnectionState: (() => void) | undefined
  private state: NodeConnectionState = 'connecting'
  private hasEverConnected = false
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(
    config: NodeConnectionConfig,
    normalizedBaseUrl: string,
    ctx: InternalContextLike,
    onPoolDetach: (handle: ManagedNodeHandle) => void,
  ) {
    this.nodeId = config.nodeId
    this.normalizedBaseUrl = normalizedBaseUrl
    this.getCookieHeader = config.getCookieHeader
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    this.ctx = ctx
    this.onPoolDetach = onPoolDetach
  }

  attachConnectionState(connection: InternalConnectionStateSource): void {
    const sync = (): void => {
      const snapshot = connection.state.getSnapshot()
      if (snapshot === 'connected') this.hasEverConnected = true
      this.transitionState(mapConnectionState(snapshot, this.hasEverConnected, this.disposed))
    }
    this.unsubscribeConnectionState = connection.state.subscribe(sync)
    sync()
  }

  getState(): NodeConnectionState {
    return this.state
  }

  onStateChange(cb: (state: NodeConnectionState) => void): () => void {
    this.stateListeners.add(cb)
    return () => {
      this.stateListeners.delete(cb)
    }
  }

  async invoke<T = unknown>(
    service: string,
    method: string,
    args: readonly unknown[] = [],
  ): Promise<T> {
    this.assertActive()
    const { namespace, fn } = this.resolveRemoteMethod(service, method)
    const raw = await fn.apply(namespace, [...args])
    if (isRemoteResultEnvelope(raw)) {
      if (raw.ok) return raw.value as T
      throw new MetisRemoteInvokeError(raw.error.code, raw.error.message, raw.error.details)
    }
    return raw as T
  }

  openStream<TOut = unknown, TIn = unknown>(
    service: string,
    method: string,
    args: readonly unknown[] = [],
  ): MetisRemoteStream<TOut, TIn> {
    this.assertActive()
    const { namespace, fn } = this.resolveRemoteMethod(service, method)
    const raw = fn.apply(namespace, [...args])
    const release = (): void => {
      this.activeDisposers.delete(disposeStream)
    }
    const stream = wrapRemoteStream<TOut, TIn>(raw, `${service}/${method}`, this.nodeId, release)
    const disposeStream = (): void => {
      stream.dispose()
    }
    this.activeDisposers.add(disposeStream)
    return stream
  }

  onEvent(eventName: string, cb: (...args: unknown[]) => void): () => void {
    return this.registerRemoteListener(eventName, cb)
  }

  onWaterfall<TReq = unknown, TRes = unknown>(
    eventName: string,
    handler: MetisWaterfallHandler<TReq, TRes>,
  ): () => void {
    return this.registerRemoteListener(eventName, wrapWaterfallListener(handler))
  }

  async fetchJson<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchAuthenticated('fetchJson', path, init, 'application/json')
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  }

  async fetchText(path: string, init: RequestInit = {}): Promise<string> {
    const response = await this.fetchAuthenticated(
      'fetchText',
      path,
      init,
      'text/plain, text/markdown, */*;q=0.8',
    )
    return response.text()
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposed = true
    this.onPoolDetach(this)
    this.disposePromise = (async () => {
      this.unsubscribeConnectionState?.()
      this.unsubscribeConnectionState = undefined
      for (const release of [...this.activeDisposers]) {
        try { release() } catch { /* best-effort teardown */ }
      }
      this.activeDisposers.clear()
      this.transitionState('disconnected')
      this.stateListeners.clear()
      await this.ctx.fiber.dispose()
    })()
    return this.disposePromise
  }

  private resolveRemoteMethod(
    service: string,
    method: string,
  ): { readonly namespace: object; readonly fn: (...params: unknown[]) => unknown } {
    const remote = this.ctx.get('remote') as Record<string, unknown> | undefined
    const namespace =
      this.ctx.get(`remote.${service}`)
      ?? (remote !== undefined ? Reflect.get(remote, service) : undefined)
    const fn =
      typeof namespace === 'object' && namespace !== null
        ? Reflect.get(namespace, method)
        : undefined
    if (typeof namespace !== 'object' || namespace === null || typeof fn !== 'function') {
      throw new Error(
        `dsh-adapter: remote method "${service}/${method}" is not available on node "${this.nodeId}"`,
      )
    }
    return { namespace, fn: fn as (...params: unknown[]) => unknown }
  }

  private registerRemoteListener(
    eventName: string,
    listener: (...args: unknown[]) => unknown,
  ): () => void {
    this.assertActive()
    const remote = this.ctx.get('remote') as RemoteServiceLike | undefined
    if (remote === undefined || typeof remote.$on !== 'function') {
      throw new Error(`dsh-adapter: remote event bus is not mounted on node "${this.nodeId}"`)
    }
    const off = remote.$on(eventName, listener)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.activeDisposers.delete(release)
      off()
    }
    this.activeDisposers.add(release)
    return release
  }

  private async fetchAuthenticated(
    methodName: 'fetchJson' | 'fetchText',
    path: string,
    init: RequestInit,
    defaultAccept: string,
  ): Promise<Response> {
    this.assertActive()
    const url = resolveNodeUrl(path, this.normalizedBaseUrl)
    const headers = new Headers(init.headers)
    if (!headers.has('accept')) headers.set('accept', defaultAccept)
    const cookie = (await this.getCookieHeader()).trim()
    if (cookie.length > 0) headers.set('cookie', cookie)
    const response = await this.fetchImpl(url, { ...init, headers })
    if (!response.ok) {
      const bodySnippet = await response.text().then((t) => t.slice(0, 2048), () => '')
      const suffix = bodySnippet.length > 0 ? `: ${bodySnippet}` : ''
      throw new Error(
        `dsh-adapter: ${methodName}(${url.pathname}) failed on node "${this.nodeId}" with HTTP ${String(response.status)}${suffix}`,
      )
    }
    return response
  }

  private assertActive(): void {
    if (this.disposed) throw new Error(`dsh-adapter: node handle "${this.nodeId}" has been disposed`)
  }

  private transitionState(next: NodeConnectionState): void {
    if (this.state === next) return
    this.state = next
    for (const listener of [...this.stateListeners]) {
      try { listener(next) } catch { /* isolate consumer errors */ }
    }
  }
}
