import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import createWsDuplex from 'it-ws/duplex'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  createAuthNonce,
  decodeNodeTunnelPublicKey,
  verifyNodeTunnelChallenge,
  type NodeRegisterPayload,
} from '@metis/protocol'
import {
  createTunnelMuxer,
  decodeTunnelPayload,
  startWsKeepalive,
  TUNNEL_CHALLENGE_PATH,
  TUNNEL_PATH,
  type TunnelMuxer,
  type TunnelStream,
} from '@metis/protocol/tunnel'
import { HubNodePinStore } from './node-pins.js'
import { NodeRegistry } from './registry.js'

export { TUNNEL_CHALLENGE_PATH, TUNNEL_PATH }

const CHALLENGE_TTL_MS = 60_000

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

/** A live multiplexed tunnel to one node, as consumed by the proxy layer. */
export interface HubTunnel {
  readonly nodeId: string
  readonly closed: boolean
  openStream(): Promise<TunnelStream>
}

interface TunnelEntry {
  readonly nodeId: string
  readonly fingerprint: string
  readonly muxer: TunnelMuxer
  readonly ws: WebSocket
  readonly stopKeepalive: () => void
  closed: boolean
  openStream(): Promise<TunnelStream>
}

export interface TunnelRegistryOptions {
  /** Shared bearer secret required on the tunnel handshake when configured. */
  readonly nodeSecret?: string
  /** Persistent TOFU store; omit only for an explicitly in-memory registry. */
  readonly nodePinsFile?: string
  readonly registry: NodeRegistry
  /** Delay between tunnel close and marking the node offline (reconnect grace). */
  readonly offlineGraceMs?: number
}

/**
 * Hub endpoint of the outbound-tunnel transport: accepts node WSS upgrades on
 * `/metis/tunnel`, authenticates the node, registers it online, and exposes
 * per-node yamux muxers. A reconnect supersedes the previous tunnel.
 */
export class TunnelRegistry {
  private readonly wss = new WebSocketServer({ noServer: true })
  private readonly tunnels = new Map<string, TunnelEntry>()
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>()
  private readonly challenges = new Map<string, { nodeId: string; expiresAt: number }>()
  private readonly pins: HubNodePinStore
  private readonly options: TunnelRegistryOptions

  constructor(options: TunnelRegistryOptions) {
    this.options = options
    this.pins = new HubNodePinStore(options.nodePinsFile)
  }

  /** Issue a short-lived, node-bound, single-use proof-of-possession challenge. */
  handleChallenge(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? '/', 'http://metis.hub')
    if (url.pathname !== TUNNEL_CHALLENGE_PATH) return false
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', connection: 'close' })
      res.end()
      return true
    }
    if (!this.hasValidBearer(req)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'node-authentication-required' }))
      return true
    }

    const nodeId = url.searchParams.get('nodeId') ?? ''
    if (!nodeId) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'node-id-required' }))
      return true
    }

    const now = Date.now()
    for (const [challenge, pending] of this.challenges) {
      if (pending.expiresAt <= now) this.challenges.delete(challenge)
    }
    const challenge = createAuthNonce(32)
    const expiresAt = now + CHALLENGE_TTL_MS
    this.challenges.set(challenge, { nodeId, expiresAt })
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify({ challenge, expiresAt }))
    return true
  }

  /**
   * Handle an HTTP Upgrade on the Hub's main server. Returns true when the
   * request targeted the tunnel endpoint (and was accepted or rejected);
   * returns false so callers can fall through to their other upgrade routes.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://metis.hub')
    if (url.pathname !== TUNNEL_PATH) return false

    if (!this.hasValidBearer(req)) {
      rejectUpgrade(socket, '401 Unauthorized')
      return true
    }

    const payload = decodeTunnelPayload(url.searchParams.get('payload') ?? '')
    if (!payload) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return true
    }

    const fingerprint = this.authenticateProof(payload.nodeId, req)
    if (!fingerprint) {
      rejectUpgrade(socket, '401 Unauthorized')
      return true
    }
    const previous = this.tunnels.get(payload.nodeId)
    if (previous && previous.fingerprint !== fingerprint) {
      rejectUpgrade(socket, '409 Conflict')
      return true
    }

    const remoteAddress = req.socket.remoteAddress
    const remotePort = req.socket.remotePort
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.accept(payload, ws, remoteAddress, remotePort, fingerprint)
    })
    return true
  }

  get(nodeId: string): HubTunnel | undefined {
    return this.tunnels.get(nodeId)
  }

  /** Close every live tunnel and cancel pending offline transitions. */
  close(): void {
    for (const entry of Array.from(this.tunnels.values())) {
      this.disposeEntry(entry)
    }
    this.tunnels.clear()
    for (const timer of this.offlineTimers.values()) {
      clearTimeout(timer)
    }
    this.offlineTimers.clear()
    this.challenges.clear()
  }

  private hasValidBearer(req: IncomingMessage): boolean {
    return !this.options.nodeSecret
      || req.headers.authorization === `Bearer ${this.options.nodeSecret}`
  }

  private authenticateProof(nodeId: string, req: IncomingMessage): string | undefined {
    const challenge = req.headers['x-metis-node-challenge']
    const encodedKey = req.headers['x-metis-node-public-key']
    const signature = req.headers['x-metis-node-signature']
    if (
      typeof challenge !== 'string'
      || typeof encodedKey !== 'string'
      || typeof signature !== 'string'
    ) {
      return undefined
    }

    const pending = this.challenges.get(challenge)
    this.challenges.delete(challenge)
    if (!pending || pending.nodeId !== nodeId || pending.expiresAt <= Date.now()) return undefined

    try {
      const publicKeyPem = decodeNodeTunnelPublicKey(encodedKey)
      if (!verifyNodeTunnelChallenge({ nodeId, challenge, publicKeyPem, signature })) {
        return undefined
      }
      const pin = this.pins.verifyOrPin(nodeId, publicKeyPem)
      return pin.ok ? pin.fingerprint : undefined
    } catch {
      return undefined
    }
  }

  private accept(
    payload: NodeRegisterPayload,
    ws: WebSocket,
    remoteAddress: string | undefined,
    remotePort: number | undefined,
    fingerprint: string,
  ): void {
    const nodeId = payload.nodeId

    // Only the pinned identity may replace an existing tunnel for this node.
    const previous = this.tunnels.get(nodeId)
    if (previous && previous.fingerprint !== fingerprint) {
      ws.terminate()
      return
    }
    if (previous) this.disposeEntry(previous)
    const pendingOffline = this.offlineTimers.get(nodeId)
    if (pendingOffline) {
      clearTimeout(pendingOffline)
      this.offlineTimers.delete(nodeId)
    }

    if (remoteAddress === undefined || remotePort === undefined) {
      ws.terminate()
      return
    }

    this.options.registry.register(payload)
    const wsDuplex = createWsDuplex(ws, {
      remoteAddress,
      remotePort,
      closeOnEnd: false,
    })
    const muxer = createTunnelMuxer(wsDuplex, 'inbound')
    // The node never opens streams in this protocol; reset any it sends.
    muxer.addEventListener('stream', (evt) => {
      const stream = (evt as CustomEvent<TunnelStream>).detail
      stream.abort(new Error('unexpected inbound tunnel stream'))
    })

    const entry: TunnelEntry = {
      nodeId,
      fingerprint,
      muxer,
      ws,
      stopKeepalive: startWsKeepalive(ws, {
        onDead: () => {
          this.disposeEntry(entry)
        },
      }),
      closed: false,
      openStream: () => muxer.createStream(),
    }
    this.tunnels.set(nodeId, entry)

    ws.on('close', () => {
      if (this.tunnels.get(nodeId) !== entry) return // superseded by a reconnect
      this.tunnels.delete(nodeId)
      entry.stopKeepalive()
      this.scheduleOffline(nodeId)
    })
  }

  private scheduleOffline(nodeId: string): void {
    const graceMs = this.options.offlineGraceMs ?? 3_000
    const existing = this.offlineTimers.get(nodeId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.offlineTimers.delete(nodeId)
      if (this.tunnels.has(nodeId)) return // reconnected within the grace
      this.options.registry.markOffline(nodeId)
    }, graceMs)
    timer.unref?.()
    this.offlineTimers.set(nodeId, timer)
  }

  private disposeEntry(entry: TunnelEntry): void {
    if (entry.closed) return
    entry.closed = true
    entry.stopKeepalive()
    void entry.muxer.close().catch(() => {})
    try {
      entry.ws.terminate()
    } catch {
      // Socket already closed.
    }
    this.tunnels.delete(entry.nodeId)
    this.scheduleOffline(entry.nodeId)
  }
}
