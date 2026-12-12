import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import {
  scopeLocationToNode,
  scopeSetCookieToNode,
  stripHubSessionCookie,
} from './auth.js'

export interface ParsedNodeRoute {
  readonly nodeId: string
  readonly restPath: string
  readonly missingTrailingSlash: boolean
}

export function parseNodeRoute(rawUrl: string): ParsedNodeRoute | undefined {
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

export function isExternalHttpsRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if (trustProxy) {
    const proto = req.headers['x-forwarded-proto']
    if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
      return true
    }
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted)
}

export function proxyHttpToNode(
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

export function proxyUpgradeToNode(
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
