import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { connect as wsConnect } from 'it-ws/client'
import {
  encodeNodeTunnelPublicKey,
  generateDeviceKeyPair,
  signNodeTunnelChallenge,
  type DeviceKeyPair,
  type NodeRegisterPayload,
} from '@metis/protocol'
import {
  createTunnelMuxer,
  encodeTunnelPayload,
  startWsKeepalive,
  toUint8Array,
  TUNNEL_CHALLENGE_PATH,
  waitForDrain,
  writeToStream,
  type TunnelDuplex,
  type TunnelKeepaliveSocket,
  type TunnelStream,
} from '@metis/protocol/tunnel'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_HEALTHY_SESSION_MS = 15_000
const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 1_000
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000
const DEFAULT_FAST_RECONNECT_RANGE_MS: readonly [number, number] = [50, 200]

export interface NodeTunnelClientOptions {
  /** Hub base URL (http/https); the client dials `<hub>/metis/tunnel` over WS. */
  readonly hubUrl: string
  /** Shared bearer secret sent as `Authorization: Bearer <token>` on the handshake. */
  readonly hubToken?: string
  /** Registration payload carried in the handshake (replaces polling heartbeats). */
  readonly register: NodeRegisterPayload
  /** Persistent node identity; low-level embedders may omit it for an ephemeral key. */
  readonly identity?: DeviceKeyPair
  /** Resolves the local webServer origin (`http://host:port`) for each relayed stream. */
  readonly localOrigin: () => string | undefined
  /** Lifecycle logging hook, e.g. `(online) => console.log(...)`. */
  readonly onStatusChange?: (online: boolean) => void
  /** Connection/handshake errors are reported before reconnect backoff. */
  readonly onError?: (error: Error) => void
  /** Timeout (ms) for challenge fetch and WebSocket handshake. Default: 10_000. */
  readonly handshakeTimeoutMs?: number
  /** Minimum session duration (ms) treated as healthy for fast-reconnect. Default: 15_000. */
  readonly healthySessionMs?: number
  /** Base exponential backoff delay (ms) for rapid drops or failed handshakes. Default: 1_000. */
  readonly initialReconnectDelayMs?: number
  /** Maximum exponential backoff delay (ms). Default: 30_000. */
  readonly maxReconnectDelayMs?: number
  /** Fast-reconnect jitter range `[minMs, maxMs]` after a healthy session drops. Default: [50, 200]. */
  readonly fastReconnectRangeMs?: readonly [number, number]
  /** Optional WS keepalive interval override (useful in tests). */
  readonly keepaliveIntervalMs?: number
  /** Optional WS keepalive dead threshold override (useful in tests). */
  readonly keepaliveDeadTimeoutMs?: number
  /** Clock for deterministic testing. Default: Date.now. */
  readonly now?: () => number
  /** Random generator `[0, 1)` for deterministic jitter testing. Default: Math.random. */
  readonly random?: () => number
  /** Custom sleep implementation for deterministic testing. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Custom fetch implementation for deterministic testing. */
  readonly fetch?: typeof globalThis.fetch
  /** Custom WebSocket dialer for deterministic testing. */
  readonly connectWs?: (
    url: string,
    options: { readonly headers: Record<string, string>; readonly handshakeTimeout: number },
  ) => TunnelSessionDuplex
  readonly signal?: AbortSignal
}

export interface NodeTunnelClient {
  /** Stop the reconnect loop and terminate the live websocket, if any. */
  readonly close: () => void
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      cleanup()
      reject(new Error('aborted'))
    }
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort)
  })
}

export interface TunnelSessionDuplex extends TunnelDuplex {
  readonly destroy: () => void
  readonly socket: TunnelKeepaliveSocket
  connected(): Promise<void>
}

/** Build the tunnel handshake URL for a hub base URL. */
export function buildTunnelUrl(hubUrl: string, register: NodeRegisterPayload): string {
  const tunnelUrl = new URL(hubUrl)
  tunnelUrl.protocol = tunnelUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  tunnelUrl.pathname = '/metis/tunnel'
  tunnelUrl.search = `payload=${encodeTunnelPayload(register)}`
  return tunnelUrl.toString()
}

interface TunnelHandshake {
  readonly url: string
  readonly headers: Record<string, string>
}

async function createTunnelHandshake(
  options: NodeTunnelClientOptions,
  identity: DeviceKeyPair,
  signal: AbortSignal,
  handshakeTimeoutMs: number,
): Promise<TunnelHandshake> {
  const challengeUrl = new URL(options.hubUrl)
  challengeUrl.pathname = TUNNEL_CHALLENGE_PATH
  challengeUrl.search = `nodeId=${encodeURIComponent(options.register.nodeId)}`
  const authorization = options.hubToken ? `Bearer ${options.hubToken}` : undefined
  const fetchFn = options.fetch ?? fetch
  const timeoutSignal = handshakeTimeoutMs > 0
    ? AbortSignal.any([signal, AbortSignal.timeout(handshakeTimeoutMs)])
    : signal
  const response = await fetchFn(challengeUrl, {
    headers: authorization ? { authorization } : undefined,
    cache: 'no-store',
    signal: timeoutSignal,
  })
  if (!response.ok) throw new Error(`tunnel challenge failed: HTTP ${response.status}`)
  const body = await response.json() as { challenge?: unknown }
  if (typeof body.challenge !== 'string' || body.challenge.length === 0) {
    throw new Error('tunnel challenge failed: malformed response')
  }

  const headers: Record<string, string> = {
    'x-metis-node-challenge': body.challenge,
    'x-metis-node-public-key': encodeNodeTunnelPublicKey(identity.publicKeyPem),
    'x-metis-node-signature': signNodeTunnelChallenge({
      nodeId: options.register.nodeId,
      challenge: body.challenge,
      privateKeyPem: identity.privateKeyPem,
    }),
  }
  if (authorization) headers.authorization = authorization
  return { url: buildTunnelUrl(options.hubUrl, options.register), headers }
}

async function waitForConnectedWithTimeout(
  duplex: TunnelSessionDuplex,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    duplex.destroy()
    throw new Error('aborted')
  }
  const connectPromise = duplex.connected()
  // Prevent unhandled rejection if timeout/abort wins the race before connectPromise settles.
  connectPromise.catch(() => {})

  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        fn()
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          duplex.destroy()
          settle(() => reject(new Error(`tunnel websocket handshake timed out after ${timeoutMs}ms`)))
        }, timeoutMs)
        timer.unref?.()
      }

      onAbort = (): void => {
        duplex.destroy()
        settle(() => reject(new Error('aborted')))
      }
      signal.addEventListener('abort', onAbort, { once: true })

      connectPromise.then(
        () => settle(() => resolve()),
        (error) => {
          duplex.destroy()
          settle(() => reject(error instanceof Error ? error : new Error(String(error))))
        },
      )
    })
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Prime `duplex.source` immediately (before `connected()` resolves) so
 * `it-ws`'s `EventIterator` attaches its `'message'` listener before the
 * WebSocket `'open'` event fires. Without priming, yamux frames sent by the
 * Hub immediately upon accepting a reconnecting tunnel can arrive before the
 * node enters `createTunnelMuxer` and be silently dropped.
 */
function primeTunnelSource(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]()
  const firstNext = iterator.next()
  // Suppress unhandled rejection if the handshake fails before the muxer consumes `source`.
  firstNext.catch(() => {})
  return {
    [Symbol.asyncIterator]() {
      let consumedFirst = false
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          if (!consumedFirst) {
            consumedFirst = true
            return firstNext
          }
          return iterator.next()
        },
        return(): Promise<IteratorResult<Uint8Array>> {
          return iterator.return?.() ?? Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
}

/**
 * One connected tunnel session: handshake, muxer wiring, keepalive, and stream
 * relay to the local webServer. Resolves when either the websocket OR the yamux
 * muxer closes/aborts so zombie tunnels can never persist.
 */
async function runTunnelSession(
  options: NodeTunnelClientOptions,
  duplex: TunnelSessionDuplex,
  handshakeTimeoutMs: number,
  signal: AbortSignal,
  onConnected: () => void,
): Promise<void> {
  const primedSource = primeTunnelSource(duplex.source)

  // Fail the session (and trigger backoff) when the handshake is rejected or times out.
  await waitForConnectedWithTimeout(duplex, handshakeTimeoutMs, signal)

  let sessionClosed = false
  let resolveClosed!: () => void
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const closeSession = (): void => {
    if (sessionClosed) return
    sessionClosed = true
    try {
      duplex.destroy()
    } catch {
      // Duplex already destroyed.
    }
    resolveClosed()
  }

  const muxer = createTunnelMuxer(
    { source: primedSource, sink: duplex.sink },
    'outbound',
    { onClose: closeSession },
  )
  const stopKeepalive = startWsKeepalive(duplex.socket, {
    intervalMs: options.keepaliveIntervalMs,
    deadTimeoutMs: options.keepaliveDeadTimeoutMs,
    now: options.now,
    onDead: closeSession,
  })

  muxer.addEventListener('stream', (evt) => {
    const stream = (evt as CustomEvent<TunnelStream>).detail
    void relayStreamToLocal(stream, options.localOrigin)
  })

  duplex.socket.addEventListener('close', closeSession, { once: true })
  if (muxer.status !== 'open' || signal.aborted) {
    closeSession()
  }

  onConnected()
  options.onStatusChange?.(true)

  try {
    await closedPromise
  } finally {
    options.onStatusChange?.(false)
    stopKeepalive()
    void muxer.close().catch(() => {})
    try {
      duplex.destroy()
    } catch {
      // Duplex already destroyed.
    }
  }
}

/** Bridge one tunnel stream to the node's local webServer over raw TCP. */
async function relayStreamToLocal(
  stream: TunnelStream,
  localOrigin: () => string | undefined,
): Promise<void> {
  const origin = localOrigin()
  if (!origin) {
    stream.abort(new Error('local webServer origin unavailable'))
    return
  }

  let socket: Socket
  try {
    socket = connectToOrigin(origin)
  } catch (error) {
    stream.abort(error instanceof Error ? error : new Error(String(error)))
    return
  }

  socket.on('error', () => {
    try {
      stream.abort(new Error('local webServer socket error'))
    } catch {
      // Stream already closed.
    }
  })
  socket.on('close', () => {
    void stream.close().catch(() => {})
  })

  // Tunnel stream -> local server: end the socket when the hub's write side closes.
  void (async () => {
    try {
      for await (const chunk of stream) {
        if (socket.destroyed) break
        if (!socket.write(toUint8Array(chunk))) {
          await waitForDrain(socket)
        }
      }
    } catch {
      socket.destroy()
    }
    socket.end()
  })()

  // Local server -> tunnel stream: close the stream when the server hangs up.
  try {
    await writeToStream(stream, socket)
    await stream.close()
  } catch {
    socket.destroy()
  }
}

function connectToOrigin(origin: string): Socket {
  const url = new URL(origin)
  const host = url.hostname
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (url.protocol === 'https:') {
    // Local listener; the node's own TLS settings are trusted by definition.
    return tlsConnect({ host, port, servername: host, rejectUnauthorized: false })
  }
  return netConnect({ host, port })
}

/**
 * Persistent outbound-tunnel client (ADR 0009): connects with the registration
 * handshake, reconnects quickly after a healthy session drops (landing inside
 * Hub's reconnect hold window) and uses jittered exponential backoff when
 * handshakes fail or tunnels flap, relaying every hub-opened stream locally.
 */
export function startNodeTunnelClient(options: NodeTunnelClientOptions): NodeTunnelClient {
  const controller = new AbortController()
  const signal = controller.signal
  let currentDuplex: TunnelSessionDuplex | undefined
  const identity = options.identity ?? generateDeviceKeyPair()
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const healthySessionMs = options.healthySessionMs ?? DEFAULT_HEALTHY_SESSION_MS
  const initialReconnectDelayMs = options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS
  const maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS
  const [fastMinMs, fastMaxMs] = options.fastReconnectRangeMs ?? DEFAULT_FAST_RECONNECT_RANGE_MS
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const sleepFn = options.sleep ?? defaultSleep
  const connectWs = options.connectWs ?? ((url, wsOpts) => wsConnect(url, {
    closeOnEnd: false,
    websocket: {
      headers: wsOpts.headers,
      handshakeTimeout: wsOpts.handshakeTimeout,
    },
  }))

  const onExternalAbort = (): void => {
    controller.abort()
  }
  if (options.signal?.aborted) {
    controller.abort()
  } else {
    options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  }
  const onInternalAbort = (): void => {
    currentDuplex?.destroy()
  }
  signal.addEventListener('abort', onInternalAbort)

  const loop = async (): Promise<void> => {
    let consecutiveFailures = 0
    while (!signal.aborted) {
      let duplex: TunnelSessionDuplex | undefined
      let connectedAt: number | undefined
      try {
        // URL parsing and challenge acquisition belong to the guarded attempt so
        // malformed configuration follows the same logging/backoff path as I/O.
        const handshake = await createTunnelHandshake(options, identity, signal, handshakeTimeoutMs)
        duplex = connectWs(handshake.url, {
          headers: handshake.headers,
          handshakeTimeout: handshakeTimeoutMs,
        })
        currentDuplex = duplex
        await runTunnelSession(options, duplex, handshakeTimeoutMs, signal, () => {
          connectedAt = now()
        })
      } catch (error) {
        duplex?.destroy()
        if (!signal.aborted) {
          options.onError?.(error instanceof Error ? error : new Error(String(error)))
        }
      } finally {
        if (currentDuplex === duplex) currentDuplex = undefined
      }
      if (signal.aborted) return

      const sessionDurationMs = connectedAt !== undefined ? Math.max(0, now() - connectedAt) : 0
      let delayMs: number
      if (connectedAt !== undefined && sessionDurationMs >= healthySessionMs) {
        // Brief drop after a healthy session: fast-reconnect with small jitter so
        // in-flight requests land inside Hub's reconnect hold window.
        consecutiveFailures = 0
        const jitter = Math.max(0, Math.min(1, random()))
        delayMs = Math.round(fastMinMs + jitter * Math.max(0, fastMaxMs - fastMinMs))
      } else {
        // Rapid drop or failed handshake: exponential backoff with equal jitter.
        const cap = Math.min(
          initialReconnectDelayMs * 2 ** consecutiveFailures,
          maxReconnectDelayMs,
        )
        const jitter = Math.max(0, Math.min(1, random()))
        delayMs = Math.round(cap * (0.5 + 0.5 * jitter))
        consecutiveFailures = Math.min(consecutiveFailures + 1, 20)
      }

      try {
        await sleepFn(delayMs, signal)
      } catch {
        return
      }
    }
  }

  void loop()

  return {
    close: () => {
      controller.abort()
      options.signal?.removeEventListener('abort', onExternalAbort)
    },
  }
}
