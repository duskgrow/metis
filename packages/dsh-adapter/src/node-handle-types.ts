import type {
  CookieHeaderProvider,
  CookieRefreshProvider,
  WebSocketConstructorLike,
} from './deferred-cookie-ws.ts'
import type {
  MetisRemoteStream,
  MetisWaterfallHandler,
  MetisWaterfallMeta,
} from './node-streams.ts'

export type { MetisRemoteStream, MetisWaterfallHandler, MetisWaterfallMeta }

export type NodeConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error'

export interface NodeConnectionConfig {
  readonly nodeId: string
  readonly baseUrl: string
  readonly getCookieHeader: CookieHeaderProvider
  readonly refreshCookie?: CookieRefreshProvider
  readonly fetchImpl?: typeof fetch
  readonly webSocketImpl?: WebSocketConstructorLike
  readonly requestTimeoutMs?: number
  readonly maxGetRetries?: number
  readonly retryDelaysMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
}

export class MetisRemoteInvokeError extends Error {
  readonly code: string
  readonly details?: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'MetisRemoteInvokeError'
    this.code = code
    this.details = details
  }
}

export interface MetisNodeHandle {
  readonly nodeId: string
  getState(): NodeConnectionState
  onStateChange(cb: (state: NodeConnectionState) => void): () => void
  invoke<T = unknown>(service: string, method: string, args?: readonly unknown[]): Promise<T>
  openStream<TOut = unknown, TIn = unknown>(
    service: string,
    method: string,
    args?: readonly unknown[],
  ): MetisRemoteStream<TOut, TIn>
  onEvent(eventName: string, cb: (...args: unknown[]) => void): () => void
  onWaterfall<TReq = unknown, TRes = unknown>(
    eventName: string,
    handler: MetisWaterfallHandler<TReq, TRes>,
  ): () => void
  fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T>
  fetchText(path: string, init?: RequestInit): Promise<string>
  dispose(): Promise<void>
}

export interface InternalContextLike {
  get(key: string): unknown
  readonly fiber: { dispose(): Promise<void> | void }
}

export interface InternalConnectionStateSource {
  readonly state: {
    getSnapshot(): 'connected' | 'disconnected' | 'connecting' | undefined
    subscribe(listener: () => void): () => void
  }
}

export interface RemoteResultOk {
  readonly ok: true
  readonly value: unknown
}

export interface RemoteResultErr {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly details?: unknown }
}

export interface RemoteServiceLike {
  $on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void
}

export function isRemoteResultEnvelope(value: unknown): value is RemoteResultOk | RemoteResultErr {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false
  const c = value as Record<string, unknown>
  if (c.ok === true) return 'value' in c
  if (c.ok === false && typeof c.error === 'object' && c.error !== null) {
    const err = c.error as Record<string, unknown>
    return typeof err.code === 'string' && typeof err.message === 'string'
  }
  return false
}

export function resolveNodeUrl(target: string, normalizedBaseUrl: string): URL {
  if (/^https?:\/\//i.test(target)) return new URL(target)
  return new URL(target.replace(/^\/+/u, ''), normalizedBaseUrl)
}

export function mapConnectionState(
  dshState: 'connected' | 'disconnected' | 'connecting' | undefined,
  hasEverConnected: boolean,
  isDisposed: boolean,
): NodeConnectionState {
  if (isDisposed) return 'disconnected'
  if (dshState === 'connected') return 'connected'
  if (dshState === 'disconnected') return 'disconnected'
  return hasEverConnected ? 'reconnecting' : 'connecting'
}
