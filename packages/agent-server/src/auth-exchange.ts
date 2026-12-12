import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AuthorizedDeviceStore,
  verifyAuthExchangeRequest,
  type AuthExchangeRequest,
} from '@metis/protocol'
import { extractProcessLaunchToken, type HostConnectionLike } from '@metis/dsh-adapter'

const MAX_BODY_BYTES = 16 * 1024

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    if (size > MAX_BODY_BYTES) throw new Error('body-too-large')
    chunks.push(buf)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

class NonceCache {
  private readonly seen = new Map<string, number>()

  consume(nonce: string, now: number, ttlMs: number): boolean {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= now) this.seen.delete(key)
    }
    if (this.seen.has(nonce)) return false
    this.seen.set(nonce, now + ttlMs)
    return true
  }
}

export interface ExchangeHandlerOptions {
  readonly store: AuthorizedDeviceStore
  readonly connection: HostConnectionLike
  readonly maxSkewMs?: number
  readonly apiOnly?: boolean
  readonly env?: NodeJS.ProcessEnv
}

function isBrowserModeDisabled(options: ExchangeHandlerOptions): boolean {
  if (options.apiOnly !== undefined) return options.apiOnly
  const env = options.env ?? process.env
  return env.METIS_API_ONLY === '1' || env.METIS_SERVER_HEADLESS === '1'
}

export function createAuthExchangeHandler(options: ExchangeHandlerOptions) {
  const nonces = new NonceCache()
  const maxSkewMs = options.maxSkewMs ?? 60_000

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
      res.end('method not allowed\n')
      return
    }

    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined
    if (!host) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'missing-host' }))
      return
    }

    let body: AuthExchangeRequest
    try {
      body = (await readJsonBody(req)) as AuthExchangeRequest
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'invalid-json' }))
      return
    }

    const device = options.store.findActive(body.deviceId)
    if (!device) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'unknown-device' }))
      return
    }

    const now = Date.now()
    const check = verifyAuthExchangeRequest({
      host,
      request: body,
      publicKeyPem: device.publicKeyPem,
      now,
      maxSkewMs,
    })
    if (!check.ok) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: check.reason }))
      return
    }

    if (!nonces.consume(`${body.deviceId}:${body.nonce}`, now, maxSkewMs * 2)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'replayed-nonce' }))
      return
    }

    if (body.mode === 'browser') {
      if (isBrowserModeDisabled(options)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'browser-mode-disabled' }))
        return
      }
      const launchToken = extractProcessLaunchToken(options.connection)
      const syntheticReq = {
        method: 'GET',
        url: `/?token=${encodeURIComponent(launchToken)}`,
        headers: req.headers,
      }
      options.connection.authorizeIndex(syntheticReq, res)
      return
    }

    const launchToken = extractProcessLaunchToken(options.connection)
    const interactions = body.interactions ?? 'answer'
    const syntheticReq = {
      method: 'GET',
      url: `/connect?token=${encodeURIComponent(launchToken)}&interactions=${encodeURIComponent(interactions)}`,
      headers: req.headers,
    }
    options.connection.authorizeConnect(syntheticReq, res)
  }
}
