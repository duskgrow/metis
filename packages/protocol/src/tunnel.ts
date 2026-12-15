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
  off(event: 'pong', listener: () => void): unknown
  addEventListener(type: 'close', listener: () => void, options?: { once?: boolean }): unknown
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

/**
 * Adapts a `{ source, sink }` byte duplex to the MessageStream surface
 * `@libp2p/yamux` v8 consumes (event-driven `message`/`drain`/`close`
 * plus `send`/`abort`/`direction`). This is plumbing, not framing.
 */
class DuplexMessageStream extends EventTarget {
  readonly direction: 'inbound' | 'outbound'
  readonly log = createNoopLogger()
  readonly status = 'open'
  readonly timeline = { open: Date.now() }
  readonly readableEnded = false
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
        this.closed = true
      },
    })
    void duplex
      .sink(this.outStream)
      .catch((error: unknown) => {
        this.finish(error instanceof Error ? error : new Error(String(error)))
      })
    void this.pump(duplex.source)
  }

  private async pump(source: AsyncIterable<Uint8Array>): Promise<void> {
    try {
      for await (const chunk of source) {
        if (this.closed) return
        this.dispatchEvent(new MessageStreamDataEvent(chunk))
      }
      this.finish()
    } catch (error) {
      this.finish(error instanceof Error ? error : new Error(String(error)))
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

  abort(error: Error): void {
    this.finish(error)
    try {
      this.controller!.error(error)
    } catch {
      // Stream already finalized.
    }
  }

  private finish(error?: Error): void {
    if (this.closed) return
    this.closed = true
    try {
      this.controller!.close()
    } catch {
      // Stream already finalized.
    }
    this.dispatchEvent(new MessageStreamCloseEvent(error))
  }
}

/**
 * Create a yamux muxer over a websocket duplex. `direction` must be `'outbound'`
 * on the dialing node side and `'inbound'` on the accepting Hub side so the two
 * ends allocate disjoint stream id spaces.
 */
export function createTunnelMuxer(
  duplex: TunnelDuplex,
  direction: 'inbound' | 'outbound',
): TunnelMuxer {
  const factory = yamux()()
  const adapter = new DuplexMessageStream(duplex, direction)
  return factory.createStreamMuxer(
    adapter as unknown as Parameters<typeof factory.createStreamMuxer>[0],
  )
}

/** Wait until a paused stream drains or the stream closes. */
async function waitForDrain(stream: TunnelStream): Promise<void> {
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

/** Write all chunks to a tunnel stream, respecting yamux flow control. */
export async function writeToStream(
  stream: TunnelStream,
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): Promise<void> {
  for await (const chunk of chunks) {
    if (!stream.send(chunk)) {
      await waitForDrain(stream)
    }
  }
}

export interface WsKeepaliveOptions {
  /** Ping period; must stay well under common proxy idle timeouts. Default: 30s. */
  readonly intervalMs?: number
  /** Invoked (once) when no pong arrives within three ping periods. */
  readonly onDead?: (error: Error) => void
}

/**
 * WS-level ping/pong keepalive. Proxies (e.g. Cloudflare's 100s idle timeout)
 * count any websocket traffic, and a missing pong reveals a dead connection
 * even when no tunnel traffic flows.
 */
export function startWsKeepalive(
  socket: TunnelKeepaliveSocket,
  options: WsKeepaliveOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 30_000
  const onDead = options.onDead ?? ((): void => {})
  let lastPongAt = Date.now()
  let dead = false

  const onPong = (): void => {
    lastPongAt = Date.now()
  }
  socket.on('pong', onPong)

  const timer = setInterval(() => {
    if (dead) return
    const silentFor = Date.now() - lastPongAt
    if (silentFor > intervalMs * 3) {
      dead = true
      onDead(new Error(`tunnel keepalive: no pong within ${silentFor}ms`))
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

  return () => {
    dead = true
    clearInterval(timer)
    socket.off('pong', onPong)
  }
}
