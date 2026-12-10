import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type {
  AuthorizedDeviceStore,
  HubLoginRequest,
  NodeDescriptor,
  NodeRegisterPayload,
} from '@metis/protocol'
import {
  HubAuthGate,
  scopeLocationToNode,
  scopeSetCookieToNode,
  stripHubSessionCookie,
} from './auth.js'

export interface HubServerOptions {
  readonly host?: string
  readonly port?: number
  /** Publicly advertised origin if placed behind a reverse proxy/tunnel (exposure-agnostic). */
  readonly publicUrl?: string
  /** Trust X-Forwarded-Proto / X-Forwarded-Host from an upstream reverse proxy. Default: true. */
  readonly trustProxy?: boolean
  /** Shared bearer secret required by nodes posting heartbeats (optional in local dev). */
  readonly nodeSecret?: string
  /** Mark a node offline after missing heartbeats for this duration. Default: 45s. */
  readonly offlineThresholdMs?: number
  /**
   * Authorized device store enabling self-contained Ed25519 Hub authentication.
   * Strongly recommended whenever Hub is reachable beyond loopback.
   */
  readonly deviceStore?: AuthorizedDeviceStore
  /** Optional explicit HMAC secret for Hub session cookies. */
  readonly sessionSecret?: Buffer
}

export class NodeRegistry {
  private readonly nodes = new Map<string, NodeDescriptor>()
  private readonly offlineThresholdMs: number

  constructor(offlineThresholdMs = 45_000) {
    this.offlineThresholdMs = offlineThresholdMs
  }

  upsertHeartbeat(payload: NodeRegisterPayload, now = Date.now()): NodeDescriptor {
    const descriptor: NodeDescriptor = {
      nodeId: payload.nodeId,
      name: payload.name,
      platform: payload.platform,
      arch: payload.arch,
      dshVersion: payload.dshVersion,
      metisVersion: payload.metisVersion,
      upstreamUrl: payload.upstreamUrl.replace(/\/+$/, ''),
      tags: payload.tags ?? [],
      status: 'online',
      lastSeenAt: now,
      activeSessions: payload.activeSessions,
      pendingApprovals: payload.pendingApprovals,
    }
    this.nodes.set(descriptor.nodeId, descriptor)
    return descriptor
  }

  get(nodeId: string, now = Date.now()): NodeDescriptor | undefined {
    const item = this.nodes.get(nodeId)
    if (!item) return undefined
    const status = now - item.lastSeenAt > this.offlineThresholdMs ? 'offline' : item.status
    return { ...item, status }
  }

  list(now = Date.now()): NodeDescriptor[] {
    return Array.from(this.nodes.keys())
      .map((id) => this.get(id, now)!)
      .sort((a, b) => a.name.localeCompare(b.name))
  }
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

function parseNodeRoute(rawUrl: string): { nodeId: string; restPath: string; missingTrailingSlash: boolean } | undefined {
  const exactMatch = /^\/nodes\/([^/?#]+)(\?.*)?$/u.exec(rawUrl)
  if (exactMatch && exactMatch[1]) {
    return {
      nodeId: decodeURIComponent(exactMatch[1]),
      restPath: `/${exactMatch[2] ?? ''}`,
      missingTrailingSlash: true,
    }
  }
  const match = /^\/nodes\/([^/]+)(\/.*)$/u.exec(rawUrl)
  if (!match || !match[1] || !match[2]) return undefined
  return {
    nodeId: decodeURIComponent(match[1]),
    restPath: match[2],
    missingTrailingSlash: false,
  }
}

function isExternalHttpsRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if (trustProxy) {
    const proto = req.headers['x-forwarded-proto']
    if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
      return true
    }
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted)
}

function proxyHttpToNode(
  req: IncomingMessage,
  res: ServerResponse,
  nodeId: string,
  upstreamBase: string,
  restPath: string,
  forceSecureCookie: boolean,
): void {
  const upstream = new URL(restPath, `${upstreamBase}/`)
  const isHttps = upstream.protocol === 'https:'
  const doRequest = isHttps ? httpsRequest : httpRequest

  const headers: Record<string, string | string[] | undefined> = { ...req.headers }
  // Preserve original public Host so DSH's Host/Origin fence and Cookie authority align.
  headers['x-forwarded-host'] = req.headers.host
  headers['x-forwarded-proto'] = (req.headers['x-forwarded-proto'] as string | undefined) ?? 'https'

  const filteredCookie = stripHubSessionCookie(
    typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
  )
  if (filteredCookie) {
    headers.cookie = filteredCookie
  } else {
    delete headers.cookie
  }

  const upstreamReq = doRequest(
    {
      hostname: upstream.hostname,
      port: upstream.port || (isHttps ? 443 : 80),
      path: `${upstream.pathname}${upstream.search}`,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const responseHeaders: Record<string, string | string[] | undefined> = {
        ...upstreamRes.headers,
      }
      const scopedCookie = scopeSetCookieToNode(
        upstreamRes.headers['set-cookie'],
        nodeId,
        forceSecureCookie,
      )
      if (scopedCookie !== undefined) {
        responseHeaders['set-cookie'] = scopedCookie
      }
      if (typeof upstreamRes.headers.location === 'string') {
        responseHeaders.location = scopeLocationToNode(upstreamRes.headers.location, nodeId)
      }
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders)
      upstreamRes.pipe(res)
    },
  )

  upstreamReq.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'upstream-unreachable', detail: error.message }))
    } else {
      res.destroy()
    }
  })

  req.pipe(upstreamReq)
}

function proxyUpgradeToNode(
  req: IncomingMessage,
  clientSocket: Socket,
  head: Buffer,
  upstreamBase: string,
  restPath: string,
): void {
  const upstream = new URL(restPath, `${upstreamBase}/`)
  const isHttps = upstream.protocol === 'https:'
  const port = Number(upstream.port || (isHttps ? 443 : 80))

  const upstreamSocket = isHttps
    ? tlsConnect({ host: upstream.hostname, port, servername: upstream.hostname })
    : netConnect({ host: upstream.hostname, port })

  upstreamSocket.on('connect', () => {
    const headerLines = [
      `${req.method ?? 'GET'} ${upstream.pathname}${upstream.search} HTTP/1.1`,
    ]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]
      const v = req.rawHeaders[i + 1]
      if (k === undefined || v === undefined) continue
      if (k.toLowerCase() === 'cookie') {
        const filtered = stripHubSessionCookie(v)
        if (filtered) headerLines.push(`${k}: ${filtered}`)
        continue
      }
      headerLines.push(`${k}: ${v}`)
    }
    headerLines.push('', '')
    upstreamSocket.write(headerLines.join('\r\n'))
    if (head.length > 0) upstreamSocket.write(head)
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
  })

  upstreamSocket.on('error', () => {
    clientSocket.destroy()
  })
  clientSocket.on('error', () => {
    upstreamSocket.destroy()
  })
}

export function createHubServer(options: HubServerOptions = {}) {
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

    // Minimal liveness probe (never leaks node inventory or internal URLs).
    if (req.method === 'GET' && url.pathname === '/api/hub/health') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({
        ok: true,
        service: 'metis-hub',
        authEnabled: authGate !== undefined,
      }))
      return
    }

    // Hub device login / logout endpoints.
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

    // Node-to-Hub heartbeat uses nodeSecret (separate from human/client device auth).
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
        const saved = registry.upsertHeartbeat(payload)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, node: saved }))
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'invalid-json' }))
      }
      return
    }

    // Everything below (node list & all proxied node routes) is gated by HubAuthGate when enabled.
    if (authGate) {
      const session = authGate.authenticateRequest(req)
      if (!session) {
        res.writeHead(401, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ ok: false, error: 'hub-authentication-required' }))
        return
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/hub/nodes') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({
        publicUrl: options.publicUrl,
        nodes: registry.list(),
      }))
      return
    }

    const routed = parseNodeRoute(rawUrl)
    if (routed) {
      // Canonicalize `/nodes/<id>` -> `/nodes/<id>/` so relative DSH assets (`./`, `plugins/...`) resolve cleanly.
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
