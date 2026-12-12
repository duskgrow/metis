import type {
  NodeWebSocketInit,
  WebSocketLike,
  WebSocketLikeEventMap,
} from '../dist/index.js'

type Listener<K extends keyof WebSocketLikeEventMap> = {
  fn: (event: WebSocketLikeEventMap[K]) => void
  once: boolean
}

export class MockWebSocket implements WebSocketLike {
  readonly url: string
  readonly options: NodeWebSocketInit | undefined
  readonly sent: string[] = []
  readyState = 0
  private readonly listeners: {
    [K in keyof WebSocketLikeEventMap]: Set<Listener<K>>
  } = { open: new Set(), error: new Set(), close: new Set(), message: new Set() }

  constructor(url: string, options?: NodeWebSocketInit) {
    this.url = url
    this.options = options
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return
    this.readyState = 3
    queueMicrotask(() => this.emit('close', { code, reason, wasClean: true }))
  }

  addEventListener<K extends keyof WebSocketLikeEventMap>(
    event: K,
    listener: (event: WebSocketLikeEventMap[K]) => void,
    options?: { readonly once?: boolean },
  ): void {
    this.listeners[event].add({ fn: listener, once: options?.once === true })
  }

  removeEventListener<K extends keyof WebSocketLikeEventMap>(
    event: K,
    listener: (event: WebSocketLikeEventMap[K]) => void,
  ): void {
    for (const entry of this.listeners[event]) {
      if (entry.fn === listener) this.listeners[event].delete(entry)
    }
  }

  triggerOpen(): void {
    this.readyState = 1
    this.emit('open', {})
  }

  triggerMessage(payload: unknown): void {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  triggerDrop(): void {
    this.readyState = 3
    this.emit('close', { code: 1006, reason: 'drop', wasClean: false })
  }

  private emit<K extends keyof WebSocketLikeEventMap>(
    event: K,
    payload: WebSocketLikeEventMap[K],
  ): void {
    for (const entry of [...this.listeners[event]]) {
      if (entry.once) this.listeners[event].delete(entry)
      entry.fn(payload)
    }
  }
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 10))
  }
}
