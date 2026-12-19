import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { createGzip } from 'node:zlib'
import { toUint8Array, waitForDrain, writeToStream, type TunnelStream } from '@metis/protocol/tunnel'
import {
  scopeLocationToNode,
  scopeSetCookieToNode,
  stripHubSessionCookie,
} from './auth.js'
import type { HubTunnel } from './tunnel.js'

const DEFAULT_HEADER_TIMEOUT_MS = 45_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_MAX_CHUNKED_BODY_BYTES = 32 * 1024 * 1024
const GZIP_MIN_BYTES = 1_024
const MAX_INTERIM_RESPONSES = 8

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'proxy-connection',
  'te',
  'trailer',
])

class PayloadTooLargeError extends Error {
  readonly maxBytes: number
  constructor(maxBytes: number) {
    super(`chunked request body exceeded ${maxBytes} bytes`)
    this.maxBytes = maxBytes
  }
}

class ProxyTimeoutError extends Error {
  constructor(message: string) {
    super(message)
  }
}

class ProxyAbortedError extends Error {
  constructor(message = 'client disconnected') {
    super(message)
  }
}

export interface ProxyHttpOptions {
  /** Maximum time to wait for upstream response headers. Default: 45s. */
  readonly headerTimeoutMs?: number
  /** Maximum idle time between response body chunks (0 disables). Default: 60s (disabled for SSE). */
  readonly idleTimeoutMs?: number
  /** Maximum buffered bytes for chunked request bodies. Default: 32 MiB. */
  readonly maxChunkedBodyBytes?: number
  /**
   * Optional reconnect waiter used when the tunnel closes before upstream
   * response headers arrive (retrying once for idempotent GET/HEAD requests,
   * or returning 503 node-offline otherwise).
   */
  readonly waitForReconnect?: (signal: AbortSignal) => Promise<HubTunnel | undefined>
}

export interface ParsedNodeRoute {
  readonly nodeId: string
  readonly restPath: string
  readonly missingTrailingSlash: boolean
}

export function parseNodeRoute(rawUrl: string): ParsedNodeRoute | undefined {
  const exactMatch = /^\/nodes\/([^/?#]+)(\?.*)?$/u.exec(rawUrl)
  if (exactMatch && exactMatch[1]) {
    let nodeId: string
    try {
      nodeId = decodeURIComponent(exactMatch[1])
    } catch {
      return undefined
    }
    return {
      nodeId,
      restPath: `/${exactMatch[2] ?? ''}`,
      missingTrailingSlash: true,
    }
  }
  const match = /^\/nodes\/([^/]+)(\/.*)$/u.exec(rawUrl)
  if (!match || !match[1] || !match[2]) return undefined
  let nodeId: string
  try {
    nodeId = decodeURIComponent(match[1])
  } catch {
    return undefined
  }
  return {
    nodeId,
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

async function bufferChunkedBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_CHUNKED_BODY_BYTES,
): Promise<Buffer | undefined> {
  if (!/\bchunked\b/iu.test(req.headers['transfer-encoding'] ?? '')) return undefined
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buf.byteLength
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError(maxBytes)
    }
    chunks.push(buf)
  }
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
    } else if (headers[name] !== undefined && name !== 'content-length') {
      const existing = headers[name]
      headers[name] = Array.isArray(existing)
        ? `${existing.join(', ')}, ${value}`
        : `${existing}, ${value}`
    } else {
      headers[name] = value
    }
  }
  return { statusCode: Number(match[1]), headers }
}

function clientAcceptsGzip(req: IncomingMessage): boolean {
  const header = req.headers['accept-encoding']
  if (typeof header !== 'string') return false
  for (const part of header.split(',')) {
    const segments = part.split(';').map((s) => s.trim().toLowerCase())
    const coding = segments[0]
    if (coding !== 'gzip' && coding !== 'x-gzip') continue
    let q = 1
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i] ?? ''
      if (seg.startsWith('q=')) {
        const parsed = Number(seg.slice(2))
        q = Number.isFinite(parsed) ? parsed : 0
      }
    }
    if (q > 0) return true
  }
  return false
}

function extractMediaType(contentType: string | string[] | undefined): string {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType
  if (!raw) return ''
  return raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

function isCompressibleMediaType(mediaType: string): boolean {
  if (!mediaType || mediaType === 'text/event-stream') return false
  return (
    mediaType.startsWith('text/')
    || mediaType === 'application/json'
    || mediaType === 'application/javascript'
    || mediaType === 'application/xml'
    || mediaType.endsWith('+json')
    || mediaType.endsWith('+xml')
  )
}

function shouldGzipResponse(
  req: IncomingMessage,
  statusCode: number,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  if (!clientAcceptsGzip(req)) return false
  if ((req.method ?? 'GET').toUpperCase() === 'HEAD') return false
  if (statusCode < 200 || statusCode === 204 || statusCode === 206 || statusCode === 304) return false
  if (headers['content-encoding'] !== undefined || headers['content-range'] !== undefined) return false

  const mediaType = extractMediaType(headers['content-type'])
  if (!isCompressibleMediaType(mediaType)) return false

  const rawLength = headers['content-length']
  if (typeof rawLength === 'string' && rawLength.trim().length > 0) {
    const parsedLen = Number(rawLength)
    if (Number.isFinite(parsedLen) && parsedLen < GZIP_MIN_BYTES) {
      return false
    }
  }
  return true
}

function appendVaryAcceptEncoding(
  headers: Record<string, string | string[] | undefined>,
): void {
  const existing = headers.vary
  if (typeof existing === 'string' && existing.trim().length > 0) {
    if (!/\baccept-encoding\b/iu.test(existing)) {
      headers.vary = `${existing}, Accept-Encoding`
    }
  } else if (Array.isArray(existing)) {
    if (!existing.some((v) => /\baccept-encoding\b/iu.test(v))) {
      headers.vary = [...existing, 'Accept-Encoding']
    }
  } else {
    headers.vary = 'Accept-Encoding'
  }
}

function stripHopByHopHeaders(
  headers: Record<string, string | string[] | undefined>,
): void {
  const connectionHeader = headers.connection
  if (typeof connectionHeader === 'string') {
    for (const token of connectionHeader.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) delete headers[name]
    }
  }
  for (const name of HOP_BY_HOP_HEADERS) {
    delete headers[name]
  }
}

/** Reads the HTTP response head off a tunnel stream, then yields the body. */
class TunnelResponseReader {
  private readonly iterator: AsyncIterator<Uint8Array | { subarray(): Uint8Array }>
  private pending?: Uint8Array

  constructor(stream: TunnelStream) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  private async nextChunk(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<IteratorResult<Uint8Array | { subarray(): Uint8Array }>> {
    if (signal?.aborted) throw new ProxyAbortedError()
    const nextPromise = this.iterator.next()
    if (timeoutMs <= 0 && !signal) {
      return nextPromise
    }

    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    try {
      return await new Promise<IteratorResult<Uint8Array | { subarray(): Uint8Array }>>(
        (resolve, reject) => {
          let settled = false
          const done = (fn: () => void): void => {
            if (settled) return
            settled = true
            fn()
          }

          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              done(() => reject(new ProxyTimeoutError(`upstream read timed out after ${timeoutMs}ms`)))
            }, timeoutMs)
            timer.unref?.()
          }
          if (signal) {
            onAbort = (): void => {
              done(() => reject(new ProxyAbortedError()))
            }
            signal.addEventListener('abort', onAbort, { once: true })
          }

          nextPromise.then(
            (result) => done(() => resolve(result)),
            (error) => done(() => reject(error)),
          )
        },
      )
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async readHead(
    maxBytes = 64 * 1024,
    deadlineMs?: number,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    let buffer: Buffer = this.pending ? Buffer.from(this.pending) : Buffer.alloc(0)
    this.pending = undefined
    for (;;) {
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx !== -1) {
        const rest = buffer.subarray(idx + 4)
        this.pending = rest.length > 0 ? Buffer.from(rest) : undefined
        return Buffer.from(buffer.subarray(0, idx))
      }
      if (buffer.length > maxBytes) return undefined
      const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : 0
      if (deadlineMs !== undefined && remainingMs <= 0) {
        throw new ProxyTimeoutError('upstream response headers timed out')
      }
      const next = await this.nextChunk(deadlineMs !== undefined ? remainingMs : 0, signal)
      if (next.done) return undefined
      buffer = Buffer.concat([buffer, Buffer.from(toUint8Array(next.value))])
    }
  }

  async *rest(idleTimeoutMs = 0, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    if (this.pending) {
      yield this.pending
      this.pending = undefined
    }
    for (;;) {
      const next = await this.nextChunk(idleTimeoutMs, signal)
      if (next.done) return
      yield toUint8Array(next.value)
    }
  }
}

function writeJsonError(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  })
  res.end(JSON.stringify(body))
}

function writeUpstreamUnreachable(res: ServerResponse, detail: string): void {
  writeJsonError(res, 502, { ok: false, error: 'upstream-unreachable', detail })
}

function abortTunnelStream(stream: TunnelStream, error: Error): void {
  try {
    stream.abort(error)
  } catch {
    // Stream already closed.
  }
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
  options: ProxyHttpOptions = {},
): Promise<void> {
  const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS
  const maxChunkedBodyBytes = options.maxChunkedBodyBytes ?? DEFAULT_MAX_CHUNKED_BODY_BYTES

  let bufferedBody: Buffer | undefined
  try {
    bufferedBody = await bufferChunkedBody(req, maxChunkedBodyBytes)
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      writeJsonError(
        res,
        413,
        { ok: false, error: 'payload-too-large', maxBytes: error.maxBytes },
        { connection: 'close' },
      )
      return
    }
    writeUpstreamUnreachable(res, 'client request aborted')
    return
  }

  const handlePreHeaderTunnelClosed = async (
    signal: AbortSignal,
  ): Promise<'retried' | 'offline'> => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (
      options.waitForReconnect
      && (method === 'GET' || method === 'HEAD')
      && !signal.aborted
      && !res.destroyed
    ) {
      const replacement = await options.waitForReconnect(signal)
      if (replacement && !signal.aborted && !res.destroyed && !res.headersSent) {
        await proxyHttpToNode(req, res, replacement, restPath, forceSecureCookie, {
          ...options,
          waitForReconnect: undefined,
        })
        return 'retried'
      }
    }
    writeJsonError(res, 503, { ok: false, error: 'node-offline', nodeId: tunnel.nodeId })
    return 'offline'
  }

  let stream: TunnelStream
  try {
    stream = await tunnel.openStream()
  } catch (error) {
    if (tunnel.closed) {
      const ac = new AbortController()
      const onEarlyClose = (): void => {
        if (!res.writableEnded) ac.abort()
      }
      res.once('close', onEarlyClose)
      req.once('aborted', onEarlyClose)
      try {
        await handlePreHeaderTunnelClosed(ac.signal)
      } finally {
        res.off('close', onEarlyClose)
        req.off('aborted', onEarlyClose)
      }
      return
    }
    writeUpstreamUnreachable(res, error instanceof Error ? error.message : String(error))
    return
  }

  let responseComplete = false
  let clientAborted = false
  const abortController = new AbortController()
  const onClientDisconnect = (): void => {
    if (!res.writableEnded) {
      clientAborted = true
      abortController.abort()
      abortTunnelStream(stream, new Error('client disconnected'))
    }
  }
  res.on('close', onClientDisconnect)
  req.on('aborted', onClientDisconnect)

  try {
    if (res.destroyed) {
      clientAborted = true
      abortController.abort()
      abortTunnelStream(stream, new Error('client disconnected'))
      return
    }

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
        if (!responseComplete && !clientAborted) {
          abortTunnelStream(stream, new Error('client request aborted'))
        }
      }
    })()

    const reader = new TunnelResponseReader(stream)
    const headerDeadline = headerTimeoutMs > 0 ? Date.now() + headerTimeoutMs : undefined
    let parsed: ParsedResponseHead | undefined

    try {
      for (let interim = 0; interim < MAX_INTERIM_RESPONSES; interim++) {
        const head = await reader.readHead(64 * 1024, headerDeadline, abortController.signal)
        if (!head) {
          if (clientAborted) return
          abortTunnelStream(stream, new Error('empty response head'))
          if (tunnel.closed) {
            await handlePreHeaderTunnelClosed(abortController.signal)
            return
          }
          writeUpstreamUnreachable(res, 'empty response head')
          return
        }
        const candidate = parseResponseHead(head)
        if (!candidate) {
          abortTunnelStream(stream, new Error('malformed response head'))
          writeUpstreamUnreachable(res, 'malformed response head')
          return
        }
        // Skip 1xx interim responses (e.g. 100 Continue, 103 Early Hints).
        if (candidate.statusCode >= 100 && candidate.statusCode < 200) {
          continue
        }
        parsed = candidate
        break
      }
    } catch (error) {
      if (clientAborted || error instanceof ProxyAbortedError) {
        abortTunnelStream(stream, new Error('client disconnected'))
        return
      }
      const failure = error instanceof Error ? error : new Error(String(error))
      abortTunnelStream(stream, failure)
      if (tunnel.closed) {
        await handlePreHeaderTunnelClosed(abortController.signal)
        return
      }
      if (error instanceof ProxyTimeoutError) {
        writeJsonError(res, 504, { ok: false, error: 'upstream-timeout', detail: failure.message })
        return
      }
      writeUpstreamUnreachable(res, failure.message)
      return
    }

    if (!parsed) {
      abortTunnelStream(stream, new Error('too many interim responses'))
      writeUpstreamUnreachable(res, 'too many interim responses')
      return
    }

    const responseHeaders: Record<string, string | string[] | undefined> = { ...parsed.headers }
    // Strip hop-by-hop headers (notably upstream `connection: close` from the
    // HTTP/1.0 tunnel leg) so Hub preserves HTTP/1.1 Keep-Alive toward clients.
    stripHopByHopHeaders(responseHeaders)

    const scopedCookie = scopeSetCookieToNode(parsed.headers['set-cookie'], tunnel.nodeId, forceSecureCookie)
    if (scopedCookie !== undefined) {
      responseHeaders['set-cookie'] = scopedCookie
    }
    if (typeof parsed.headers.location === 'string') {
      responseHeaders.location = scopeLocationToNode(parsed.headers.location, tunnel.nodeId)
    }

    const mediaType = extractMediaType(responseHeaders['content-type'])
    const effectiveIdleTimeoutMs = options.idleTimeoutMs !== undefined
      ? options.idleTimeoutMs
      : mediaType === 'text/event-stream'
        ? 0
        : DEFAULT_IDLE_TIMEOUT_MS

    const useGzip = shouldGzipResponse(req, parsed.statusCode, responseHeaders)
    if (useGzip) {
      delete responseHeaders['content-length']
      delete responseHeaders['accept-ranges']
      if (typeof responseHeaders.etag === 'string' && !responseHeaders.etag.startsWith('W/')) {
        responseHeaders.etag = `W/${responseHeaders.etag}`
      }
      responseHeaders['content-encoding'] = 'gzip'
      appendVaryAcceptEncoding(responseHeaders)
    }

    if (clientAborted || res.destroyed) {
      abortTunnelStream(stream, new Error('client disconnected'))
      return
    }

    res.writeHead(parsed.statusCode, responseHeaders)

    if (useGzip) {
      const gzip = createGzip()
      const onGzipAbort = (): void => {
        gzip.unpipe(res)
        gzip.destroy()
      }
      abortController.signal.addEventListener('abort', onGzipAbort, { once: true })

      let cleanupGzipDone: (() => void) | undefined
      const gzipDone = new Promise<void>((resolve, reject) => {
        const onFinish = (): void => {
          cleanup()
          resolve()
        }
        const onClose = (): void => {
          cleanup()
          resolve()
        }
        const onError = (err: Error): void => {
          cleanup()
          reject(err)
        }
        const cleanup = (): void => {
          res.off('finish', onFinish)
          res.off('close', onClose)
          gzip.off('error', onError)
        }
        cleanupGzipDone = cleanup
        res.on('finish', onFinish)
        res.on('close', onClose)
        gzip.on('error', onError)
      })
      // Avoid unhandled rejection if we exit early before awaiting gzipDone.
      gzipDone.catch(() => {})

      gzip.pipe(res)
      try {
        for await (const chunk of reader.rest(effectiveIdleTimeoutMs, abortController.signal)) {
          if (clientAborted || res.destroyed || gzip.destroyed) {
            abortTunnelStream(stream, new Error('client response closed'))
            gzip.unpipe(res)
            gzip.destroy()
            if (!res.destroyed) res.destroy()
            return
          }
          if (!gzip.write(chunk)) {
            await waitForDrain(gzip, abortController.signal)
          }
        }
        gzip.end()
        await gzipDone
      } catch (error) {
        gzip.unpipe(res)
        gzip.destroy()
        abortTunnelStream(stream, error instanceof Error ? error : new Error(String(error)))
        if (!res.destroyed) res.destroy()
        return
      } finally {
        cleanupGzipDone?.()
        abortController.signal.removeEventListener('abort', onGzipAbort)
      }
    } else {
      try {
        for await (const chunk of reader.rest(effectiveIdleTimeoutMs, abortController.signal)) {
          if (clientAborted || res.destroyed) {
            abortTunnelStream(stream, new Error('client response closed'))
            return
          }
          if (!res.write(chunk)) {
            await waitForDrain(res, abortController.signal)
          }
        }
        res.end()
      } catch (error) {
        abortTunnelStream(stream, error instanceof Error ? error : new Error(String(error)))
        if (!res.destroyed) res.destroy()
        return
      }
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
  } finally {
    res.off('close', onClientDisconnect)
    req.off('aborted', onClientDisconnect)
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

  const onSocketClosed = (): void => {
    abortTunnelStream(stream, new Error('client socket closed'))
  }
  clientSocket.on('error', onSocketClosed)
  clientSocket.on('close', onSocketClosed)

  void (async () => {
    try {
      stream.send(buildRequestHead(req, restPath, true))
      if (head.length > 0) stream.send(head)
      await writeToStream(stream, clientSocket)
      await stream.close()
    } catch {
      abortTunnelStream(stream, new Error('client upgrade aborted'))
    }
  })()

  try {
    for await (const chunk of stream) {
      if (clientSocket.destroyed) return
      if (!clientSocket.write(toUint8Array(chunk))) {
        await waitForDrain(clientSocket)
      }
    }
    clientSocket.end()
  } catch {
    clientSocket.destroy()
  } finally {
    clientSocket.off('error', onSocketClosed)
    clientSocket.off('close', onSocketClosed)
  }
}
