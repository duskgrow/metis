import { yamux } from '@libp2p/yamux'
import type { NodeRegisterPayload } from './types.js'

export const TUNNEL_PATH = '/metis/tunnel'
export const TUNNEL_CHALLENGE_PATH = `${TUNNEL_PATH}/challenge`

/**
 * Minimal duplex byte-stream shape shared by tunnel endpoints. `it-ws` duplexes
 * (and any other source/sink pair) satisfy it structurally.
 */
export interface TunnelDuplex {
  readonly source: AsyncIterable<Uint8Array>
  readonly sink: (source: AsyncIterable<Uint8Array>) => Promise<void>
}

/** Websocket-like handle used by the keepalive helper (satisfied by `ws`). */
export interface TunnelKeepaliveSocket {
  readonly readyState: number
  ping(): void
  terminate(): void
  on(event: 'pong', listener: () => void): unknown
  on(event: 'message', listener: () => void): unknown
  off(event: 'pong', listener: () => void): unknown
  off(event: 'message', listener: () => void): unknown
  addEventListener(type: 'close', listener: () => void, options?: { once?: boolean }): unknown
}

/** Minimal writable socket/stream handle for `waitForDrain`. */
export interface DrainableSocket {
  readonly destroyed?: boolean
  readonly writableEnded?: boolean
  on(event: 'drain', listener: () => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'drain', listener: () => void): unknown
  off(event: 'close', listener: () => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
}

type YamuxFactory = ReturnType<ReturnType<typeof yamux>>

/** A yamux muxer bound to one tunnel connection. */
export type TunnelMuxer = ReturnType<YamuxFactory['createStreamMuxer']>

/** A single multiplexed stream inside a tunnel connection. */
export type TunnelStream = Awaited<ReturnType<TunnelMuxer['createStream']>>

/**
 * Normalize yamux stream chunks (Uint8Array | Uint8ArrayList) to plain
 * Uint8Array views without copying when already plain.
 */
export function toUint8Array(chunk: Uint8Array | { subarray(): Uint8Array }): Uint8Array {
  return chunk instanceof Uint8Array ? chunk : chunk.subarray()
}

/** base64url-encode the registration payload carried in the tunnel handshake. */
export function encodeTunnelPayload(payload: NodeRegisterPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/** Decode a `payload` query parameter back into a registration payload. */
export function decodeTunnelPayload(raw: string): NodeRegisterPayload | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object') return undefined
    const p = parsed as Partial<NodeRegisterPayload>
    if (typeof p.nodeId !== 'string' || p.nodeId.length === 0) return undefined
    if (typeof p.name !== 'string') return undefined
    if (typeof p.platform !== 'string') return undefined
    if (typeof p.arch !== 'string') return undefined
    if (typeof p.dshVersion !== 'string') return undefined
    if (typeof p.metisVersion !== 'string') return undefined
    return parsed as NodeRegisterPayload
  } catch {
    return undefined
  }
}

/**
 * Log sink satisfying the surface `@libp2p/yamux` touches on its
 * `maConn` without importing `@libp2p/logger`.
 */
interface NoopLogger {
  (message: string, ...args: unknown[]): void
  newScope(): NoopLogger
  error(): void
  debug(): void
  trace(): void
  warn(): void
  enabled: boolean
}

function createNoopLogger(): NoopLogger {
  const log: NoopLogger = Object.assign(((): void => {}), {
    newScope: (): NoopLogger => log,
    error: (): void => {},
    debug: (): void => {},
    trace: (): void => {},
    warn: (): void => {},
    enabled: false,
  })
  return log
}

/** Event carrying raw bytes from the websocket into the muxer. */
class MessageStreamDataEvent extends Event {
  readonly data: Uint8Array
  constructor(data: Uint8Array) {
    super('message')
    this.data = data
  }
}

/** Close event with an optional error, matching the muxer's expectations. */
class MessageStreamCloseEvent extends Event {
  readonly error?: Error
  constructor(error?: Error) {
    super('close')
    this.error = error
  }
}

export type DuplexMessageStreamStatus = 'open' | 'closing' | 'closed' | 'aborted'

/**
 * Adapts a `{ source, sink }` byte duplex to the MessageStream surface
 * `@libp2p/yamux` v8 consumes (event-driven `message`/`drain`/`close`
 * plus `send`/`abort`/`close`/`direction`). This is plumbing, not framing.
 */
export class DuplexMessageStream extends EventTarget {
  readonly direction: 'inbound' | 'outbound'
  readonly log = createNoopLogger()
  status: DuplexMessageStreamStatus = 'open'
  readonly timeline: { open: number; close?: number } = { open: Date.now() }
  readableEnded = false
  readonly inactivityTimeout = 120_000
  readonly maxReadBufferLength = 4 * 1024 * 1024
  writableNeedsDrain = false

  private controller!: ReadableStreamDefaultController<Uint8Array>
  private readonly outStream: ReadableStream<Uint8Array>
  private closed = false
  private drainPending = false

  constructor(duplex: TunnelDuplex, direction: 'inbound' | 'outbound') {
    super()
    this.direction = direction
    this.outStream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller
      },
      pull: () => {
        if (this.drainPending) {
          this.drainPending = false
          this.writableNeedsDrain = false
          this.dispatchEvent(new Event('drain'))
        }
      },
      cancel: () => {
        this.finish(undefined, 'closed')
      },
    })
    void duplex
      .sink(this.outStream)
      .catch((error: unknown) => {
        this.finish(error instanceof Error ? error : new Error(String(error)), 'aborted')
      })
    void this.pump(duplex.source)
  }

  private async pump(source: AsyncIterable<Uint8Array>): Promise<void> {
    try {
      for await (const chunk of source) {
        if (this.closed) return
        this.dispatchEvent(new MessageStreamDataEvent(chunk))
      }
      this.readableEnded = true
      this.finish(undefined, 'closed')
    } catch (error) {
      this.readableEnded = true
      this.finish(error instanceof Error ? error : new Error(String(error)), 'aborted')
    }
  }

  /** Write bytes into the muxer; false means the consumer should pause. */
  send(data: Uint8Array | { subarray(): Uint8Array }): boolean {
    if (this.closed) return false
    const ok = (this.controller!.desiredSize ?? 0) > 0
    if (!ok) this.drainPending = true
    this.writableNeedsDrain = !ok
    // yamux emits Uint8ArrayList; the websocket needs a plain Uint8Array.
    this.controller!.enqueue(toUint8Array(data))
    return ok
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.status = 'closing'
    this.finish(undefined, 'closed')
  }

  abort(error: Error): void {
    this.finish(error, 'aborted', true)
  }

  private finish(
    error?: Error,
    nextStatus: 'closed' | 'aborted' = error ? 'aborted' : 'closed',
    errorController = false,
  ): void {
    if (this.closed) return
    this.closed = true
    this.status = nextStatus
    this.readableEnded = true
    this.writableNeedsDrain = false
    this.drainPending = false
    this.timeline.close = Date.now()
    try {
      if (errorController && error) {
        this.controller!.error(error)
      } else {
        this.controller!.close()
      }
    } catch {
      // Stream already finalized.
    }
    this.dispatchEvent(new MessageStreamCloseEvent(error))
  }
}

export interface CreateTunnelMuxerOptions {
  /** Invoked once when either the yamux muxer or underlying message stream closes/aborts. */
  readonly onClose?: (error?: Error) => void
}

/**
 * Create a yamux muxer over a websocket duplex. `direction` must be `'outbound'`
 * on the dialing node side and `'inbound'` on the accepting Hub side so the two
 * ends allocate disjoint stream id spaces.
 */
export function createTunnelMuxer(
  duplex: TunnelDuplex,
  direction: 'inbound' | 'outbound',
  options: CreateTunnelMuxerOptions = {},
): TunnelMuxer {
  const factory = yamux()()
  const adapter = new DuplexMessageStream(duplex, direction)
  const muxer = factory.createStreamMuxer(
    adapter as unknown as Parameters<typeof factory.createStreamMuxer>[0],
  )

  if (options.onClose) {
    const onClose = options.onClose
    let notified = false
    const notifyClose = (error?: Error): void => {
      if (notified) return
      notified = true
      onClose(error)
    }

    adapter.addEventListener('close', (evt) => {
      notifyClose((evt as { error?: Error }).error)
    })

    const origClose = muxer.close.bind(muxer)
    muxer.close = async (closeOpts) => {
      try {
        return await origClose(closeOpts)
      } finally {
        notifyClose()
      }
    }

    const origAbort = muxer.abort.bind(muxer)
    muxer.abort = (error: Error) => {
      try {
        return origAbort(error)
      } finally {
        notifyClose(error)
      }
    }

    const origOnTransportClosed = muxer.onTransportClosed.bind(muxer)
    muxer.onTransportClosed = () => {
      try {
        return origOnTransportClosed()
      } finally {
        notifyClose()
      }
    }

    if (adapter.status !== 'open' || muxer.status !== 'open') {
      notifyClose()
    }
  }

  return muxer
}

/** Wait until a paused tunnel stream drains or the stream closes. */
async function waitForStreamDrain(stream: TunnelStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onClose = (evt: Event): void => {
      cleanup()
      const error = (evt as { error?: Error }).error
      reject(error ?? new Error('tunnel stream closed while writing'))
    }
    const cleanup = (): void => {
      stream.removeEventListener('drain', onDrain)
      stream.removeEventListener('close', onClose)
    }
    stream.addEventListener('drain', onDrain)
    stream.addEventListener('close', onClose)
  })
}

/**
 * Wait until a writable socket/stream drains, racing against `'close'`,
 * `'error'`, and an optional `AbortSignal` so abrupt disconnects never hang.
 */
export function waitForDrain(socket: DrainableSocket, signal?: AbortSignal): Promise<void> {
  if (socket.destroyed || socket.writableEnded) {
    return Promise.reject(new Error('socket closed while draining'))
  }
  if (signal?.aborted) {
    return Promise.reject(new Error('drain aborted'))
  }
  return new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('socket closed while draining'))
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      cleanup()
      reject(new Error('drain aborted'))
    }
    const cleanup = (): void => {
      socket.off('drain', onDrain)
      socket.off('close', onClose)
      socket.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    socket.on('drain', onDrain)
    socket.on('close', onClose)
    socket.on('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Write all chunks to a tunnel stream, respecting yamux flow control. */
export async function writeToStream(
  stream: TunnelStream,
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): Promise<void> {
  for await (const chunk of chunks) {
    if (!stream.send(chunk)) {
      await waitForStreamDrain(stream)
    }
  }
}

export interface WsKeepaliveOptions {
  /** Ping period; must stay well under common proxy idle timeouts. Default: 15s. */
  readonly intervalMs?: number
  /** Silence threshold before declaring socket dead. Default: 40s (or 2.5x custom intervalMs). */
  readonly deadTimeoutMs?: number
  /** Clock for deterministic testing. Default: Date.now. */
  readonly now?: () => number
  /** Invoked (once) when no pong or message arrives within deadTimeoutMs. */
  readonly onDead?: (error: Error) => void
}

export type WsKeepaliveHandle = (() => void) & {
  /** Record inbound activity to refresh liveness deadline. */
  readonly markAlive: () => void
}

/**
 * WS-level ping/pong keepalive. Proxies (e.g. Cloudflare's 100s idle timeout)
 * count any websocket traffic, and any inbound message or pong proves liveness
 * while a silent socket past `deadTimeoutMs` is terminated promptly.
 */
export function startWsKeepalive(
  socket: TunnelKeepaliveSocket,
  options: WsKeepaliveOptions = {},
): WsKeepaliveHandle {
  const intervalMs = options.intervalMs ?? 15_000
  const deadTimeoutMs = options.deadTimeoutMs
    ?? (options.intervalMs !== undefined ? options.intervalMs * 2.5 : 40_000)
  const now = options.now ?? Date.now
  const onDead = options.onDead ?? ((): void => {})
  let lastActivityAt = now()
  let dead = false

  const markAlive = (): void => {
    lastActivityAt = now()
  }
  socket.on('pong', markAlive)
  socket.on('message', markAlive)

  const stop = (): void => {
    dead = true
    clearInterval(timer)
    socket.off('pong', markAlive)
    socket.off('message', markAlive)
  }

  const timer = setInterval(() => {
    if (dead) return
    const silentFor = now() - lastActivityAt
    if (silentFor > deadTimeoutMs) {
      stop()
      onDead(new Error(`tunnel keepalive: no activity within ${silentFor}ms`))
      try {
        socket.terminate()
      } catch {
        // Socket already closed.
      }
      return
    }
    if (socket.readyState === 1) {
      try {
        socket.ping()
      } catch {
        // Socket closing concurrently; the close path cleans up.
      }
    }
  }, intervalMs)
  timer.unref?.()

  return Object.assign(stop, { markAlive })
}
