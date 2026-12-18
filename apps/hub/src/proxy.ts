import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { toUint8Array, writeToStream, type TunnelStream } from '@metis/protocol/tunnel'
import {
  scopeLocationToNode,
  scopeSetCookieToNode,
  stripHubSessionCookie,
} from './auth.js'
import type { HubTunnel } from './tunnel.js'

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

/**
 * Serialize an inbound client request as an HTTP head sent over the tunnel
 * stream, rewriting the path into the node-local path and applying the same
 * cookie filtering / forwarding-header rules the old dial-out proxy used.
 * Plain requests are relayed as HTTP/1.0 with `Connection: close` so the
 * node's local server never chunk-encodes its response: the body is delimited
 * by socket close, which is exactly what terminates the raw relay. Upgrades
 * stay HTTP/1.1 and keep their own Connection/Upgrade headers.
 */
function buildRequestHead(
  req: IncomingMessage,
  restPath: string,
  isUpgrade: boolean,
  bufferedBodyLength?: number,
): Buffer {
  const version = isUpgrade ? 'HTTP/1.1' : 'HTTP/1.0'
  const lines = [`${req.method ?? 'GET'} ${restPath} ${version}`]
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = req.rawHeaders[i]
    const v = req.rawHeaders[i + 1]
    if (k === undefined || v === undefined) continue
    const lower = k.toLowerCase()
    if (
      bufferedBodyLength !== undefined
      && (lower === 'transfer-encoding' || lower === 'content-length')
    ) {
      continue
    }
    if (lower === 'cookie') {
      const filtered = stripHubSessionCookie(v)
      if (filtered) lines.push(`${k}: ${filtered}`)
      continue
    }
    if (lower === 'connection' || lower === 'proxy-connection') continue
    if (lower === 'x-forwarded-host' || lower === 'x-forwarded-proto') continue
    // Never ask the node's local server to compress: responses travel over
    // loopback, and the DSH webserver drops HTTP/1.0 requests that advertise
    // gzip support.
    if (lower === 'accept-encoding') continue
    lines.push(`${k}: ${v}`)
  }
  if (bufferedBodyLength !== undefined) lines.push(`content-length: ${bufferedBodyLength}`)
  lines.push(`x-forwarded-host: ${req.headers.host ?? ''}`)
  lines.push(
    `x-forwarded-proto: ${(req.headers['x-forwarded-proto'] as string | undefined) ?? 'https'}`,
  )
  lines.push(isUpgrade ? 'connection: upgrade' : 'connection: close')
  lines.push('', '')
  return Buffer.from(lines.join('\r\n'), 'utf8')
}

async function bufferChunkedBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (!/\bchunked\b/iu.test(req.headers['transfer-encoding'] ?? '')) return undefined
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

interface ParsedResponseHead {
  readonly statusCode: number
  readonly headers: Record<string, string | string[]>
}

function parseResponseHead(head: Buffer): ParsedResponseHead | undefined {
  const lines = head.toString('latin1').split('\r\n')
  const match = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? '')
  if (!match) return undefined
  const headers: Record<string, string | string[]> = {}
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (name === 'set-cookie') {
      const existing = headers[name]
      headers[name] = existing === undefined
        ? [value]
        : [...(Array.isArray(existing) ? existing : [existing]), value]
    } else {
      headers[name] = value
    }
  }
  return { statusCode: Number(match[1]), headers }
}

/** Reads the HTTP response head off a tunnel stream, then yields the body. */
class TunnelResponseReader {
  private readonly iterator: AsyncIterator<Uint8Array | { subarray(): Uint8Array }>
  private pending?: Uint8Array

  constructor(stream: TunnelStream) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  async readHead(maxBytes = 64 * 1024): Promise<Buffer | undefined> {
    let buffer = Buffer.alloc(0)
    for (;;) {
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx !== -1) {
        const rest = buffer.subarray(idx + 4)
        this.pending = rest.length > 0 ? Buffer.from(rest) : undefined
        return Buffer.from(buffer.subarray(0, idx))
      }
      if (buffer.length > maxBytes) return undefined
      const next = await this.iterator.next()
      if (next.done) return undefined
      buffer = Buffer.concat([buffer, Buffer.from(toUint8Array(next.value))])
    }
  }

  async *rest(): AsyncIterable<Uint8Array> {
    if (this.pending) {
      yield this.pending
      this.pending = undefined
    }
    for (;;) {
      const next = await this.iterator.next()
      if (next.done) return
      yield toUint8Array(next.value)
    }
  }
}

function writeUpstreamUnreachable(res: ServerResponse, detail: string): void {
  res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: false, error: 'upstream-unreachable', detail }))
}

function abortTunnelStream(stream: TunnelStream, error: Error): void {
  try {
    stream.abort(error)
  } catch {
    // Stream already closed.
  }
}

/** Resolves true once the response drains, false when the client disconnects. */
function waitForResponseDrain(res: ServerResponse): Promise<boolean> {
  return new Promise((resolve) => {
    const onDrain = (): void => {
      cleanup()
      resolve(true)
    }
    const onClose = (): void => {
      cleanup()
      resolve(false)
    }
    const cleanup = (): void => {
      res.off('drain', onDrain)
      res.off('close', onClose)
    }
    res.on('drain', onDrain)
    res.on('close', onClose)
  })
}

/**
 * Forward one client HTTP request to a node over its live tunnel: the request
 * (head + body) fills one yamux stream, and the node's raw HTTP response is
 * re-scoped (Cookie Path / Location) before reaching the client.
 */
export async function proxyHttpToNode(
  req: IncomingMessage,
  res: ServerResponse,
  tunnel: HubTunnel,
  restPath: string,
  forceSecureCookie: boolean,
): Promise<void> {
  let bufferedBody: Buffer | undefined
  try {
    bufferedBody = await bufferChunkedBody(req)
  } catch {
    writeUpstreamUnreachable(res, 'client request aborted')
    return
  }

  let stream: TunnelStream
  try {
    stream = await tunnel.openStream()
  } catch (error) {
    writeUpstreamUnreachable(res, error instanceof Error ? error.message : String(error))
    return
  }

  let responseComplete = false

  void (async () => {
    try {
      stream.send(buildRequestHead(req, restPath, false, bufferedBody?.length))
      const body = bufferedBody === undefined
        ? req
        : bufferedBody.length > 0 ? [bufferedBody] : []
      await writeToStream(stream, body)
      // Do NOT close the request stream here: a FIN makes the node relay
      // half-close the local HTTP socket before the response is written, and
      // Node's HTTP server drops async responses after a client half-close.
      // The node closes the stream after the local response finishes instead.
    } catch {
      if (!responseComplete) {
        abortTunnelStream(stream, new Error('client request aborted'))
      }
    }
  })()

  let head: Buffer
  const reader = new TunnelResponseReader(stream)
  try {
    const result = await reader.readHead()
    if (!result) {
      abortTunnelStream(stream, new Error('empty response head'))
      writeUpstreamUnreachable(res, 'empty response head')
      return
    }
    head = result
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    abortTunnelStream(stream, failure)
    writeUpstreamUnreachable(res, failure.message)
    return
  }

  const parsed = parseResponseHead(head)
  if (!parsed) {
    abortTunnelStream(stream, new Error('malformed response head'))
    writeUpstreamUnreachable(res, 'malformed response head')
    return
  }

  const responseHeaders: Record<string, string | string[] | undefined> = { ...parsed.headers }
  const scopedCookie = scopeSetCookieToNode(parsed.headers['set-cookie'], tunnel.nodeId, forceSecureCookie)
  if (scopedCookie !== undefined) {
    responseHeaders['set-cookie'] = scopedCookie
  }
  if (typeof parsed.headers.location === 'string') {
    responseHeaders.location = scopeLocationToNode(parsed.headers.location, tunnel.nodeId)
  }

  res.writeHead(parsed.statusCode, responseHeaders)
  try {
    for await (const chunk of reader.rest()) {
      if (res.destroyed) {
        abortTunnelStream(stream, new Error('client response closed'))
        return
      }
      if (!res.write(chunk) && !(await waitForResponseDrain(res))) {
        abortTunnelStream(stream, new Error('client response closed'))
        return
      }
    }
    res.end()
  } catch (error) {
    abortTunnelStream(stream, error instanceof Error ? error : new Error(String(error)))
    res.destroy()
    return
  }

  responseComplete = true
  // The node closed its write side with the response FIN; close ours as well
  // so both yamux muxers retire the stream. Otherwise every proxied HTTP
  // request leaks one outbound stream on the Hub until the default 1000-stream
  // quota is exhausted ("max outbound streams exceeded").
  try {
    await stream.close()
  } catch {
    // Response already delivered; only stream cleanup failed.
  }
}

/**
 * Forward a client WebSocket upgrade to a node over its live tunnel. The
 * upgrade bytes ride one yamux stream and the nested WS flows bidirectionally;
 * the node relays it to its local webServer, so no protocol distinction is
 * needed here.
 */
export async function proxyUpgradeToNode(
  req: IncomingMessage,
  clientSocket: Socket,
  head: Buffer,
  tunnel: HubTunnel,
  restPath: string,
): Promise<void> {
  let stream: TunnelStream
  try {
    stream = await tunnel.openStream()
  } catch {
    clientSocket.destroy()
    return
  }

  clientSocket.on('error', () => {
    try {
      stream.abort(new Error('client socket closed'))
    } catch {
      // Stream already closed.
    }
  })

  void (async () => {
    try {
      stream.send(buildRequestHead(req, restPath, true))
      if (head.length > 0) stream.send(head)
      await writeToStream(stream, clientSocket)
      await stream.close()
    } catch {
      try {
        stream.abort(new Error('client upgrade aborted'))
      } catch {
        // Stream already closed.
      }
    }
  })()

  try {
    for await (const chunk of stream) {
      if (clientSocket.destroyed) return
      if (!clientSocket.write(toUint8Array(chunk))) await once(clientSocket, 'drain')
    }
    clientSocket.end()
  } catch {
    clientSocket.destroy()
  }
}
