export type CookieHeaderProvider = () => string | Promise<string>
export type CookieRefreshProvider = () => Promise<string>

export interface WebSocketLikeEventMap {
  readonly open: object
  readonly error: object
  readonly close: object
  readonly message: { readonly data: unknown }
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener<K extends keyof WebSocketLikeEventMap>(
    event: K,
    listener: (event: WebSocketLikeEventMap[K]) => void,
    options?: { readonly once?: boolean },
  ): void
  removeEventListener<K extends keyof WebSocketLikeEventMap>(
    event: K,
    listener: (event: WebSocketLikeEventMap[K]) => void,
  ): void
}

export interface NodeWebSocketInit {
  readonly headers?: Record<string, string>
  readonly protocols?: string | readonly string[]
}

export type WebSocketConstructorLike = new (
  url: string,
  options?: NodeWebSocketInit,
) => WebSocketLike

export interface DeferredCookieWebSocketOptions {
  readonly BaseWebSocket?: WebSocketConstructorLike
}

const WS_CONNECTING = 0
const WS_OPEN = 1
const WS_CLOSING = 2
const WS_CLOSED = 3

interface ListenerEntry<E> {
  readonly listener: (event: E) => void
  readonly once: boolean
}

type ListenerBuckets = {
  readonly [K in keyof WebSocketLikeEventMap]: Set<ListenerEntry<WebSocketLikeEventMap[K]>>
}

function defaultBaseWebSocket(): WebSocketConstructorLike {
  const ctor = globalThis.WebSocket as unknown as WebSocketConstructorLike | undefined
  if (typeof ctor !== 'function') {
    throw new Error('dsh-adapter: globalThis.WebSocket is unavailable in this Node runtime')
  }
  return ctor
}

/**
 * Create a `WebSocket`-compatible class that resolves per-node cookie headers
 * asynchronously before opening the underlying Node 24 WebSocket.
 *
 * The first socket uses `getCookieHeader()`. Every subsequent socket (reconnect)
 * calls `onReconnectRefresh()` when supplied so single-socket-lifetime DSH
 * `mode: 'api'` cookies are renewed before the upgrade handshake.
 */
export function createDeferredCookieWebSocketClass(
  getCookieHeader: CookieHeaderProvider,
  onReconnectRefresh?: CookieRefreshProvider,
  options: DeferredCookieWebSocketOptions = {},
): new (url: string) => WebSocketLike {
  const BaseWebSocket = options.BaseWebSocket ?? defaultBaseWebSocket()
  let socketAttempt = 0

  return class DeferredCookieWebSocket implements WebSocketLike {
    static readonly CONNECTING = WS_CONNECTING
    static readonly OPEN = WS_OPEN
    static readonly CLOSING = WS_CLOSING
    static readonly CLOSED = WS_CLOSED

    private readonly url: string
    private readonly isReconnect: boolean
    private inner: WebSocketLike | undefined
    private localState: number = WS_CONNECTING
    private closedBeforeInner = false
    private pendingClose: { readonly code?: number; readonly reason?: string } | undefined
    private readonly pendingSends: string[] = []
    private readonly listeners: ListenerBuckets = {
      open: new Set(),
      error: new Set(),
      close: new Set(),
      message: new Set(),
    }

    constructor(url: string) {
      this.url = url
      this.isReconnect = socketAttempt > 0
      socketAttempt += 1
      void this.openUnderlying()
    }

    get readyState(): number {
      return this.inner !== undefined ? this.inner.readyState : this.localState
    }

    send(data: string): void {
      if (this.inner !== undefined) {
        this.inner.send(data)
        return
      }
      if (this.localState !== WS_CONNECTING) {
        throw new Error('dsh-adapter: cannot send on a closed WebSocket')
      }
      this.pendingSends.push(data)
    }

    close(code?: number, reason?: string): void {
      if (this.inner !== undefined) {
        if (this.inner.readyState === WS_CLOSED) return
        this.localState = WS_CLOSING
        this.inner.close(code, reason)
        return
      }
      if (this.localState === WS_CLOSED) return
      this.closedBeforeInner = true
      this.localState = WS_CLOSED
      this.pendingClose = { code, reason }
      this.pendingSends.length = 0
      queueMicrotask(() => {
        this.dispatch('close', {
          code: code ?? 1000,
          reason: reason ?? '',
          wasClean: true,
        })
      })
    }

    addEventListener<K extends keyof WebSocketLikeEventMap>(
      event: K,
      listener: (event: WebSocketLikeEventMap[K]) => void,
      listenerOptions?: { readonly once?: boolean },
    ): void {
      const bucket = this.listeners[event]
      bucket.add({ listener, once: listenerOptions?.once === true })
    }

    removeEventListener<K extends keyof WebSocketLikeEventMap>(
      event: K,
      listener: (event: WebSocketLikeEventMap[K]) => void,
    ): void {
      const bucket = this.listeners[event]
      for (const entry of bucket) {
        if (entry.listener === listener) {
          bucket.delete(entry)
        }
      }
    }

    private dispatch<K extends keyof WebSocketLikeEventMap>(
      event: K,
      payload: WebSocketLikeEventMap[K],
    ): void {
      const bucket = this.listeners[event]
      for (const entry of [...bucket]) {
        if (entry.once) {
          bucket.delete(entry)
        }
        entry.listener(payload)
      }
    }

    private async openUnderlying(): Promise<void> {
      try {
        await Promise.resolve()
        if (this.closedBeforeInner) return
        const rawCookie =
          this.isReconnect && onReconnectRefresh !== undefined
            ? await onReconnectRefresh()
            : await getCookieHeader()

        if (this.closedBeforeInner) {
          return
        }

        const cookie = rawCookie.trim()
        const socket =
          cookie.length > 0
            ? new BaseWebSocket(this.url, { headers: { cookie } })
            : new BaseWebSocket(this.url)

        this.inner = socket
        this.bindInner(socket)

        if (this.pendingClose !== undefined) {
          socket.close(this.pendingClose.code, this.pendingClose.reason)
          return
        }
        if (socket.readyState === WS_OPEN) {
          this.flushPendingSends(socket)
        }
      } catch (error) {
        if (this.closedBeforeInner || this.localState === WS_CLOSED) {
          return
        }
        this.localState = WS_CLOSED
        this.pendingSends.length = 0
        this.dispatch('error', { error })
        this.dispatch('close', {
          code: 1006,
          reason: error instanceof Error ? error.message : String(error),
          wasClean: false,
        })
      }
    }

    private bindInner(socket: WebSocketLike): void {
      socket.addEventListener('open', (event) => {
        this.localState = WS_OPEN
        this.flushPendingSends(socket)
        this.dispatch('open', event)
      })
      socket.addEventListener('message', (event) => {
        this.dispatch('message', event)
      })
      socket.addEventListener('error', (event) => {
        this.dispatch('error', event)
      })
      socket.addEventListener('close', (event) => {
        this.localState = WS_CLOSED
        this.pendingSends.length = 0
        this.dispatch('close', event)
      })
    }

    private flushPendingSends(socket: WebSocketLike): void {
      if (this.pendingSends.length === 0) return
      const queued = this.pendingSends.splice(0, this.pendingSends.length)
      for (const frame of queued) {
        socket.send(frame)
      }
    }
  }
}
