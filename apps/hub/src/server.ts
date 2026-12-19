import { createServer, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AuthorizedDeviceStore, HubLoginRequest } from '@metis/protocol'
import { HubAuthGate, loadOrCreateHubSessionSecret } from './auth.js'
import {
  isExternalHttpsRequest,
  parseNodeRoute,
  proxyHttpToNode,
  proxyUpgradeToNode,
  type ProxyHttpOptions,
} from './proxy.js'
import { NodeRegistry } from './registry.js'
import { assertHubStartupSecurity, isLoopbackHost } from './security.js'
import { TUNNEL_CHALLENGE_PATH, TUNNEL_PATH, TunnelRegistry } from './tunnel.js'

export {
  NodeRegistry,
  TUNNEL_CHALLENGE_PATH,
  TUNNEL_PATH,
  TunnelRegistry,
  isLoopbackHost,
  loadOrCreateHubSessionSecret,
}

export interface HubServerOptions {
  readonly host?: string
  readonly port?: number
  /** Publicly advertised origin if placed behind a reverse proxy/tunnel (exposure-agnostic). */
  readonly publicUrl?: string
  /** Trust X-Forwarded-Proto / X-Forwarded-Host from an upstream reverse proxy. Default: true. */
  readonly trustProxy?: boolean
  /** Shared bearer secret required on the node tunnel handshake (required on non-loopback Hub). */
  readonly nodeSecret?: string
  /** Persistent state root (`METIS_HOME`) used for Hub state such as `hub/session-secret`. */
  readonly stateDir?: string
  /** TOFU nodeId/public-key pins. Defaults to `<METIS_HOME>/hub-nodes.json`. */
  readonly nodePinsFile?: string
  /** Grace between a node tunnel closing and the node being listed offline. Default: 8s. */
  readonly offlineGraceMs?: number
  /** How long requests wait for a reconnecting node inside its grace window. Default: 4s. */
  readonly reconnectHoldMs?: number
  /** Optional proxy timeout / body limit overrides (useful in tests). */
  readonly proxyHeaderTimeoutMs?: number
  readonly proxyIdleTimeoutMs?: number
  readonly proxyMaxChunkedBodyBytes?: number
  /** Optional WS keepalive overrides (useful in tests). */
  readonly keepaliveIntervalMs?: number
  readonly keepaliveDeadTimeoutMs?: number
  /** Explicit local-dev escape hatch disabling auth and non-loopback nodeSecret enforcement. */
  readonly disableAuth?: boolean
  /** Authorized device store enabling self-contained Ed25519 Hub authentication. */
  readonly deviceStore?: AuthorizedDeviceStore
  /** Optional explicit HMAC secret for Hub session cookies. */
  readonly sessionSecret?: Buffer
}

async function readJson<T>(req: IncomingMessage, maxBytes = 64 * 1024): Promise<T> {
  const chunks: Buffer[] = []
  let received = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    received += buf.byteLength
    if (received > maxBytes) throw new Error('body-too-large')
    chunks.push(buf)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
}

export function createHubServer(options: HubServerOptions = {}) {
  assertHubStartupSecurity(options)

  const registry = new NodeRegistry()
  const metisHome = options.stateDir ?? (process.env.METIS_HOME?.trim() || join(homedir(), '.metis'))
  const nodePinsFile = options.nodePinsFile
    ?? (options.deviceStore
      ? join(dirname(options.deviceStore.path), 'hub-nodes.json')
      : join(metisHome, 'hub-nodes.json'))
  const tunnels = new TunnelRegistry({
    nodeSecret: options.nodeSecret,
    nodePinsFile,
    registry,
    offlineGraceMs: options.offlineGraceMs,
    reconnectHoldMs: options.reconnectHoldMs,
    keepaliveIntervalMs: options.keepaliveIntervalMs,
    keepaliveDeadTimeoutMs: options.keepaliveDeadTimeoutMs,
  })
  const sessionSecret = options.sessionSecret
    ?? (options.deviceStore && options.stateDir
      ? loadOrCreateHubSessionSecret(options.stateDir)
      : undefined)
  const authGate = options.deviceStore
    ? new HubAuthGate({
        deviceStore: options.deviceStore,
        sessionSecret,
        trustProxy: options.trustProxy,
      })
    : undefined
  const proxyOptions: ProxyHttpOptions = {
    headerTimeoutMs: options.proxyHeaderTimeoutMs,
    idleTimeoutMs: options.proxyIdleTimeoutMs,
    maxChunkedBodyBytes: options.proxyMaxChunkedBodyBytes,
  }

  const server = createServer((req, res) => {
    void (async () => {
      const rawUrl = req.url ?? '/'
      let url: URL
      try {
        url = new URL(rawUrl, 'http://metis.hub')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'bad-request' }))
        return
      }

      // Node challenges use the shared bearer, independently of client sessions.
      if (tunnels.handleChallenge(req, res)) return

      if (req.method === 'GET' && url.pathname === '/api/hub/health') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ ok: true, service: 'metis-hub', authEnabled: authGate !== undefined }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/hub/auth/login') {
        if (!authGate) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, authEnabled: false }))
          return
        }
        try {
          const body = await readJson<HubLoginRequest>(req)
          authGate.handleLogin(req, res, body)
        } catch {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'invalid-json' }))
        }
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/hub/auth/logout') {
        if (authGate) {
          authGate.handleLogout(req, res)
        } else {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true }))
        }
        return
      }

      if (authGate && !authGate.authenticateRequest(req)) {
        res.writeHead(401, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ ok: false, error: 'hub-authentication-required' }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/api/hub/nodes') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ publicUrl: options.publicUrl, nodes: registry.list() }))
        return
      }

      const routed = parseNodeRoute(rawUrl)
      if (routed) {
        if (routed.missingTrailingSlash) {
          const suffix = url.search || ''
          res.writeHead(308, {
            location: `/nodes/${encodeURIComponent(routed.nodeId)}/${suffix}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        let tunnel = tunnels.get(routed.nodeId)
        if (!tunnel) {
          const ac = new AbortController()
          const onClientClose = (): void => {
            if (!res.writableEnded) ac.abort()
          }
          res.once('close', onClientClose)
          req.once('aborted', onClientClose)
          try {
            tunnel = await tunnels.waitForTunnel(routed.nodeId, options.reconnectHoldMs, ac.signal)
          } finally {
            res.off('close', onClientClose)
            req.off('aborted', onClientClose)
          }
          if (res.destroyed || res.writableEnded) return
        }
        if (!tunnel) {
          res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'node-offline', nodeId: routed.nodeId }))
          return
        }
        const forceSecure = isExternalHttpsRequest(req, options.trustProxy ?? true)
        void proxyHttpToNode(req, res, tunnel, routed.restPath, forceSecure, {
          ...proxyOptions,
          waitForReconnect: (signal) =>
            tunnels.waitForTunnel(routed.nodeId, options.reconnectHoldMs, signal),
        })
        return
      }

      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'not-found' }))
    })().catch(() => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'internal-error' }))
      } else if (!res.destroyed) {
        res.destroy()
      }
    })
  })

  // Keep connections alive longer than typical reverse-proxy (Cloudflare/Nginx/Caddy)
  // 60s idle pools so proxies never race on a half-closed socket.
  server.keepAliveTimeout = 70_000
  server.headersTimeout = 75_000

  server.on('upgrade', (req, socket, head) => {
    // Outbound node tunnels authenticate with the shared node secret instead of
    // Hub session cookies, so they are handled before the client auth gate.
    if (tunnels.handleUpgrade(req, socket, head)) return
    if (authGate && !authGate.authenticateRequest(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const routed = parseNodeRoute(req.url ?? '/')
    if (!routed || routed.missingTrailingSlash) {
      socket.destroy()
      return
    }
    void (async () => {
      let tunnel = tunnels.get(routed.nodeId)
      if (!tunnel) {
        const ac = new AbortController()
        const onSocketClose = (): void => {
          ac.abort()
        }
        socket.once('close', onSocketClose)
        socket.once('error', onSocketClose)
        try {
          tunnel = await tunnels.waitForTunnel(routed.nodeId, options.reconnectHoldMs, ac.signal)
        } finally {
          socket.off('close', onSocketClose)
          socket.off('error', onSocketClose)
        }
      }
      if (socket.destroyed) return
      if (!tunnel) {
        if (socket.writable) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        }
        socket.destroy()
        return
      }
      await proxyUpgradeToNode(req, socket as Socket, head, tunnel, routed.restPath)
    })()
  })

  return { server, registry, tunnels, nodePinsFile }
}
