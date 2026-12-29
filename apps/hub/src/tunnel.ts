import { timingSafeEqual } from 'node:crypto'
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
const DEFAULT_OFFLINE_GRACE_MS = 15_000
const DEFAULT_RECONNECT_HOLD_MS = 10_000
const MIN_RECONNECT_HOLD_MS = 1_000
const MAX_RECONNECT_HOLD_MS = 40_000

function resolveDefaultReconnectHoldMs(): number {
  const raw = process.env.METIS_HUB_RECONNECT_HOLD_MS
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return DEFAULT_RECONNECT_HOLD_MS
  }
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RECONNECT_HOLD_MS
  }
  return Math.max(MIN_RECONNECT_HOLD_MS, Math.min(MAX_RECONNECT_HOLD_MS, Math.trunc(parsed)))
}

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
  /** Delay between tunnel close and marking the node offline (reconnect grace). Default: 15s. */
  readonly offlineGraceMs?: number
  /** Default time `waitForTunnel` holds a request during a reconnect grace window. Default: 10s (override via METIS_HUB_RECONNECT_HOLD_MS). */
  readonly reconnectHoldMs?: number
  /** Optional WS keepalive interval override (for deterministic tests). */
  readonly keepaliveIntervalMs?: number
  /** Optional WS keepalive dead threshold override (for deterministic tests). */
  readonly keepaliveDeadTimeoutMs?: number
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
  private readonly tunnelWaiters = new Map<string, Set<(tunnel: HubTunnel | undefined) => void>>()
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
    const entry = this.tunnels.get(nodeId)
    if (!entry) return undefined
    if (entry.closed || entry.muxer.status !== 'open') {
      this.disposeEntry(entry)
      return undefined
    }
    return entry
  }

  /**
   * Return an active tunnel for `nodeId` immediately, or—if the node is
   * currently inside its reconnect grace window—wait up to `holdMs` for a
   * replacement tunnel to arrive. Genuinely offline nodes fail fast.
   */
  async waitForTunnel(
    nodeId: string,
    holdMs = this.options.reconnectHoldMs ?? resolveDefaultReconnectHoldMs(),
    signal?: AbortSignal,
  ): Promise<HubTunnel | undefined> {
    const live = this.get(nodeId)
    if (live) return live
    if (!this.offlineTimers.has(nodeId)) return undefined
    if (holdMs <= 0 || signal?.aborted) return undefined

    return new Promise<HubTunnel | undefined>((resolve) => {
      let settled = false
      const finish = (tunnel: HubTunnel | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const set = this.tunnelWaiters.get(nodeId)
        if (set) {
          set.delete(finish)
          if (set.size === 0) this.tunnelWaiters.delete(nodeId)
        }
        resolve(tunnel)
      }
      const onAbort = (): void => {
        finish(undefined)
      }
      const timer = setTimeout(() => {
        finish(undefined)
      }, holdMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })

      let set = this.tunnelWaiters.get(nodeId)
      if (!set) {
        set = new Set()
        this.tunnelWaiters.set(nodeId, set)
      }
      set.add(finish)
    })
  }

  /** Close every live tunnel and cancel pending offline transitions. */
  close(): void {
    for (const entry of Array.from(this.tunnels.values())) {
      this.disposeEntry(entry, false)
    }
    this.tunnels.clear()
    for (const timer of this.offlineTimers.values()) {
      clearTimeout(timer)
    }
    this.offlineTimers.clear()
    for (const nodeId of Array.from(this.tunnelWaiters.keys())) {
      this.resolveWaiters(nodeId, undefined)
    }
    this.challenges.clear()
  }

  private hasValidBearer(req: IncomingMessage): boolean {
    if (!this.options.nodeSecret) return true
    const expected = Buffer.from(`Bearer ${this.options.nodeSecret}`, 'utf8')
    const actual = Buffer.from(req.headers.authorization ?? '', 'utf8')
    return expected.length === actual.length && timingSafeEqual(expected, actual)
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
    if (remoteAddress === undefined || remotePort === undefined) {
      ws.terminate()
      return
    }

    const nodeId = payload.nodeId

    // Only the pinned identity may replace an existing tunnel for this node.
    const previous = this.tunnels.get(nodeId)
    if (previous && previous.fingerprint !== fingerprint) {
      ws.terminate()
      return
    }
    if (previous) this.disposeEntry(previous, false)
    const pendingOffline = this.offlineTimers.get(nodeId)
    if (pendingOffline) {
      clearTimeout(pendingOffline)
      this.offlineTimers.delete(nodeId)
    }

    this.options.registry.register(payload)
    const wsDuplex = createWsDuplex(ws, {
      remoteAddress,
      remotePort,
      closeOnEnd: false,
    })

    let entry: TunnelEntry | undefined
    const muxer = createTunnelMuxer(wsDuplex, 'inbound', {
      onClose: () => {
        if (entry) this.disposeEntry(entry)
      },
    })
    // The node never opens streams in this protocol; reset any it sends.
    muxer.addEventListener('stream', (evt) => {
      const stream = (evt as CustomEvent<TunnelStream>).detail
      stream.abort(new Error('unexpected inbound tunnel stream'))
    })

    entry = {
      nodeId,
      fingerprint,
      muxer,
      ws,
      stopKeepalive: startWsKeepalive(ws, {
        intervalMs: this.options.keepaliveIntervalMs,
        deadTimeoutMs: this.options.keepaliveDeadTimeoutMs,
        onDead: () => {
          if (entry) this.disposeEntry(entry)
        },
      }),
      closed: false,
      openStream: async () => {
        if (!entry || entry.closed || muxer.status !== 'open') {
          if (entry) this.disposeEntry(entry)
          throw new Error('tunnel muxer closed')
        }
        try {
          return await muxer.createStream()
        } catch (error) {
          if (muxer.status !== 'open') {
            this.disposeEntry(entry)
          }
          throw error
        }
      },
    }
    this.tunnels.set(nodeId, entry)

    ws.on('close', () => {
      if (entry) this.disposeEntry(entry)
    })
    ws.on('error', () => {
      if (entry) this.disposeEntry(entry)
    })

    if (muxer.status !== 'open' || ws.readyState !== 1) {
      this.disposeEntry(entry)
      return
    }

    this.resolveWaiters(nodeId, entry)
  }

  private scheduleOffline(nodeId: string): void {
    const graceMs = this.options.offlineGraceMs ?? DEFAULT_OFFLINE_GRACE_MS
    const existing = this.offlineTimers.get(nodeId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.offlineTimers.delete(nodeId)
      if (this.tunnels.has(nodeId)) return // reconnected within the grace
      this.resolveWaiters(nodeId, undefined)
      this.options.registry.markOffline(nodeId)
    }, graceMs)
    timer.unref?.()
    this.offlineTimers.set(nodeId, timer)
  }

  private resolveWaiters(nodeId: string, tunnel: HubTunnel | undefined): void {
    const set = this.tunnelWaiters.get(nodeId)
    if (!set) return
    this.tunnelWaiters.delete(nodeId)
    for (const finish of Array.from(set)) {
      finish(tunnel)
    }
  }

  private disposeEntry(entry: TunnelEntry, scheduleOffline = true): void {
    if (entry.closed) return
    entry.closed = true
    entry.stopKeepalive()
    const wasCurrent = this.tunnels.get(entry.nodeId) === entry
    if (wasCurrent) {
      this.tunnels.delete(entry.nodeId)
    }
    void entry.muxer.close().catch(() => {})
    try {
      entry.ws.terminate()
    } catch {
      // Socket already closed.
    }
    if (wasCurrent && scheduleOffline) {
      this.scheduleOffline(entry.nodeId)
    }
  }
}
