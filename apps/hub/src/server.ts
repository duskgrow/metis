import { createServer, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type {
  AuthorizedDeviceStore,
  HubLoginRequest,
  NodeRegisterPayload,
} from '@metis/protocol'
import { HubAuthGate } from './auth.js'
import {
  isExternalHttpsRequest,
  parseNodeRoute,
  proxyHttpToNode,
  proxyUpgradeToNode,
} from './proxy.js'
import { NodeRegistry } from './registry.js'
import {
  assertHubStartupSecurity,
  isLoopbackHost,
  validateUpstreamUrl,
  type UpstreamUrlValidationResult,
} from './security.js'

export {
  NodeRegistry,
  isLoopbackHost,
  validateUpstreamUrl,
  type UpstreamUrlValidationResult,
}

export interface HubServerOptions {
  readonly host?: string
  readonly port?: number
  /** Publicly advertised origin if placed behind a reverse proxy/tunnel (exposure-agnostic). */
  readonly publicUrl?: string
  /** Trust X-Forwarded-Proto / X-Forwarded-Host from an upstream reverse proxy. Default: true. */
  readonly trustProxy?: boolean
  /** Shared bearer secret required by nodes posting heartbeats (required on non-loopback Hub). */
  readonly nodeSecret?: string
  /** Explicit local-dev escape hatch disabling auth and non-loopback nodeSecret enforcement. */
  readonly disableAuth?: boolean
  /** Mark a node offline after missing heartbeats for this duration. Default: 45s. */
  readonly offlineThresholdMs?: number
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

  const registry = new NodeRegistry(options.offlineThresholdMs)
  const authGate = options.deviceStore
    ? new HubAuthGate({
        deviceStore: options.deviceStore,
        sessionSecret: options.sessionSecret,
        trustProxy: options.trustProxy,
      })
    : undefined

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, 'http://metis.hub')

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

    if (req.method === 'POST' && url.pathname === '/api/hub/nodes/heartbeat') {
      if (options.nodeSecret) {
        const expected = `Bearer ${options.nodeSecret}`
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'unauthorized-node' }))
          return
        }
      }
      try {
        const payload = await readJson<NodeRegisterPayload>(req)
        if (!payload.nodeId || !payload.upstreamUrl) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'missing-node-fields' }))
          return
        }
        const urlCheck = validateUpstreamUrl(payload.upstreamUrl)
        if (!urlCheck.ok) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'invalid-upstream-url', reason: urlCheck.reason }))
          return
        }
        const saved = registry.upsertHeartbeat({ ...payload, upstreamUrl: urlCheck.url })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, node: saved }))
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'invalid-json' }))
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
      const node = registry.get(routed.nodeId)
      if (!node || node.status === 'offline') {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'node-offline', nodeId: routed.nodeId }))
        return
      }
      const forceSecure = isExternalHttpsRequest(req, options.trustProxy ?? true)
      proxyHttpToNode(req, res, routed.nodeId, node.upstreamUrl, routed.restPath, forceSecure)
      return
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'not-found' }))
  })

  server.on('upgrade', (req, socket, head) => {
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
    const node = registry.get(routed.nodeId)
    if (!node || node.status === 'offline') {
      socket.destroy()
      return
    }
    proxyUpgradeToNode(req, socket as Socket, head, node.upstreamUrl, routed.restPath)
  })

  return { server, registry }
}
