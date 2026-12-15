import { once } from 'node:events'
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
  writeToStream,
  type TunnelDuplex,
  type TunnelKeepaliveSocket,
  type TunnelStream,
} from '@metis/protocol/tunnel'

const INITIAL_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 30_000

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
  readonly signal?: AbortSignal
}

export interface NodeTunnelClient {
  /** Stop the reconnect loop and terminate the live websocket, if any. */
  readonly close: () => void
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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
): Promise<TunnelHandshake> {
  const challengeUrl = new URL(options.hubUrl)
  challengeUrl.pathname = TUNNEL_CHALLENGE_PATH
  challengeUrl.search = `nodeId=${encodeURIComponent(options.register.nodeId)}`
  const authorization = options.hubToken ? `Bearer ${options.hubToken}` : undefined
  const response = await fetch(challengeUrl, {
    headers: authorization ? { authorization } : undefined,
    cache: 'no-store',
    signal,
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

/**
 * One connected tunnel session: handshake, muxer wiring, keepalive, and stream
 * relay to the local webServer. Resolves when the websocket closes.
 */
async function runTunnelSession(
  options: NodeTunnelClientOptions,
  duplex: TunnelSessionDuplex,
): Promise<void> {
  // Fail the session (and trigger backoff) when the handshake is rejected.
  await duplex.connected().catch((error: unknown) => {
    duplex.destroy()
    throw error instanceof Error ? error : new Error(String(error))
  })

  const muxer = createTunnelMuxer(duplex, 'outbound')
  const stopKeepalive = startWsKeepalive(duplex.socket, {
    onDead: () => {
      duplex.destroy()
    },
  })

  muxer.addEventListener('stream', (evt) => {
    const stream = (evt as CustomEvent<TunnelStream>).detail
    void relayStreamToLocal(stream, options.localOrigin)
  })

  options.onStatusChange?.(true)

  try {
    await new Promise<void>((resolve) => {
      duplex.socket.addEventListener('close', () => resolve(), { once: true })
    })
  } finally {
    options.onStatusChange?.(false)
    stopKeepalive()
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
        if (!socket.write(toUint8Array(chunk))) await once(socket, 'drain')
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
 * handshake, reconnects with exponential backoff, and relays every hub-opened
 * stream to the local webServer.
 */
export function startNodeTunnelClient(options: NodeTunnelClientOptions): NodeTunnelClient {
  const controller = new AbortController()
  const signal = controller.signal
  let currentDuplex: TunnelSessionDuplex | undefined
  const identity = options.identity ?? generateDeviceKeyPair()

  const onExternalAbort = (): void => {
    controller.abort()
  }
  options.signal?.addEventListener('abort', onExternalAbort)
  const onInternalAbort = (): void => {
    currentDuplex?.destroy()
  }
  signal.addEventListener('abort', onInternalAbort)

  const loop = async (): Promise<void> => {
    let delayMs = INITIAL_RECONNECT_DELAY_MS
    while (!signal.aborted) {
      let duplex: TunnelSessionDuplex | undefined
      try {
        // URL parsing and challenge acquisition belong to the guarded attempt so
        // malformed configuration follows the same logging/backoff path as I/O.
        const handshake = await createTunnelHandshake(options, identity, signal)
        duplex = wsConnect(handshake.url, {
          closeOnEnd: false,
          websocket: { headers: handshake.headers },
        })
        currentDuplex = duplex
        await runTunnelSession(options, duplex)
        delayMs = INITIAL_RECONNECT_DELAY_MS // reset after a clean session
      } catch (error) {
        duplex?.destroy()
        if (!signal.aborted) {
          options.onError?.(error instanceof Error ? error : new Error(String(error)))
        }
      } finally {
        if (currentDuplex === duplex) currentDuplex = undefined
      }
      if (signal.aborted) return
      try {
        await sleep(delayMs, signal)
      } catch {
        return
      }
      delayMs = Math.min(delayMs * 2, MAX_RECONNECT_DELAY_MS)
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
