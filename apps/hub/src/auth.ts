import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import {
  AuthorizedDeviceStore,
  verifyHubLoginRequest,
  type HubLoginRequest,
} from '@metis/protocol'

export const HUB_SESSION_COOKIE_NAME = 'metis-hub-session'

const SESSION_SECRET_BYTES = 32
const SESSION_SECRET_HEX_RE = /^[0-9a-f]{64}$/iu

function readExistingHubSessionSecret(secretPath: string): Buffer {
  const raw = readFileSync(secretPath, 'utf8').trim()
  if (!SESSION_SECRET_HEX_RE.test(raw)) {
    throw new Error(`metis: malformed hub session secret at ${secretPath}`)
  }
  return Buffer.from(raw, 'hex')
}

/**
 * Load or atomically create a persistent 32-byte HMAC secret under
 * `<stateDir>/hub/session-secret` with mode `0600`, so Hub restarts do not
 * invalidate active client session cookies.
 */
export function loadOrCreateHubSessionSecret(stateDir: string): Buffer {
  const secretPath = join(stateDir, 'hub', 'session-secret')
  try {
    return readExistingHubSessionSecret(secretPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  const secret = randomBytes(SESSION_SECRET_BYTES)
  mkdirSync(dirname(secretPath), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(secretPath, `${secret.toString('hex')}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    return secret
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return readExistingHubSessionSecret(secretPath)
    }
    throw error
  }
}

interface HubSessionPayload {
  readonly v: 1
  readonly deviceId: string
  readonly host: string
  readonly iat: number
  readonly exp: number
}

export interface HubAuthOptions {
  readonly deviceStore: AuthorizedDeviceStore
  /** Signing secret for Hub session cookies. Defaults to ephemeral random bytes if omitted. */
  readonly sessionSecret?: Buffer
  readonly sessionTtlMs?: number
  readonly maxSkewMs?: number
  /** Whether to honor X-Forwarded-Proto: https when setting the Secure cookie attribute. */
  readonly trustProxy?: boolean
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim()
    }
  }
  return undefined
}

function signToken(payload: HubSessionPayload, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `v1.${body}.${sig}`
}

function verifyToken(token: string, secret: Buffer, expectedHost: string, now: number): HubSessionPayload | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return undefined
  const expectedSig = createHmac('sha256', secret).update(parts[1]).digest()
  let actualSig: Buffer
  try {
    actualSig = Buffer.from(parts[2], 'base64url')
  } catch {
    return undefined
  }
  if (actualSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(actualSig, expectedSig)) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const p = parsed as Partial<HubSessionPayload>
  if (
    p.v !== 1
    || typeof p.deviceId !== 'string'
    || typeof p.host !== 'string'
    || typeof p.iat !== 'number'
    || typeof p.exp !== 'number'
  ) {
    return undefined
  }
  if (p.host.toLowerCase() !== expectedHost.toLowerCase()) return undefined
  if (p.iat > now || p.exp <= now) return undefined
  return p as HubSessionPayload
}

/**
 * Self-contained Ed25519 authentication & HMAC session cookie gate for @metis/hub.
 * Keeps the Hub secure regardless of which external ingress/exposure mechanism is used.
 */
export class HubAuthGate {
  private readonly store: AuthorizedDeviceStore
  private readonly secret: Buffer
  private readonly sessionTtlMs: number
  private readonly maxSkewMs: number
  private readonly trustProxy: boolean
  private readonly seenNonces = new Map<string, number>()

  constructor(options: HubAuthOptions) {
    this.store = options.deviceStore
    this.secret = options.sessionSecret ?? randomBytes(32)
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000
    this.maxSkewMs = options.maxSkewMs ?? 60_000
    this.trustProxy = options.trustProxy ?? true
  }

  private consumeNonce(key: string, now: number): boolean {
    for (const [k, exp] of this.seenNonces) {
      if (exp <= now) this.seenNonces.delete(k)
    }
    if (this.seenNonces.has(key)) return false
    this.seenNonces.set(key, now + this.maxSkewMs * 2)
    return true
  }

  private isSecureRequest(req: IncomingMessage): boolean {
    if (this.trustProxy) {
      const proto = req.headers['x-forwarded-proto']
      if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
        return true
      }
    }
    return Boolean((req.socket as { encrypted?: boolean }).encrypted)
  }

  /** Verify Hub session cookie on any HTTP or WebSocket Upgrade request. */
  authenticateRequest(req: IncomingMessage, now = Date.now()): { readonly deviceId: string } | undefined {
    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined
    if (!host) return undefined
    const rawCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
    const token = readCookieValue(rawCookie, HUB_SESSION_COOKIE_NAME)
    if (!token) return undefined
    const payload = verifyToken(token, this.secret, host, now)
    if (!payload) return undefined
    // Live check against AuthorizedDeviceStore so revoked devices lose access immediately.
    const active = this.store.findActive(payload.deviceId)
    if (!active) return undefined
    return { deviceId: payload.deviceId }
  }

  /** Handle `POST /api/hub/auth/login` with an Ed25519-signed HubLoginRequest. */
  handleLogin(req: IncomingMessage, res: ServerResponse, body: HubLoginRequest, now = Date.now()): void {
    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined
    if (!host) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'missing-host' }))
      return
    }
    const device = this.store.findActive(body.deviceId)
    if (!device) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'unknown-device' }))
      return
    }
    const check = verifyHubLoginRequest({
      host,
      request: body,
      publicKeyPem: device.publicKeyPem,
      now,
      maxSkewMs: this.maxSkewMs,
    })
    if (!check.ok) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: check.reason }))
      return
    }
    if (!this.consumeNonce(`${body.deviceId}:${body.nonce}`, now)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'replayed-nonce' }))
      return
    }

    const exp = now + this.sessionTtlMs
    const token = signToken(
      { v: 1, deviceId: device.deviceId, host, iat: now, exp },
      this.secret,
    )
    const maxAgeSec = Math.floor(this.sessionTtlMs / 1000)
    const secureAttr = this.isSecureRequest(req) ? '; Secure' : ''
    const cookie = `${HUB_SESSION_COOKIE_NAME}=${token}; Max-Age=${maxAgeSec}; Path=/; HttpOnly; SameSite=Strict${secureAttr}`

    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': cookie,
    })
    res.end(JSON.stringify({
      ok: true,
      deviceId: device.deviceId,
      expiresAt: exp,
    }))
  }

  /** Handle `POST /api/hub/auth/logout` by expiring the Hub session cookie. */
  handleLogout(req: IncomingMessage, res: ServerResponse): void {
    const secureAttr = this.isSecureRequest(req) ? '; Secure' : ''
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': `${HUB_SESSION_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict${secureAttr}`,
    })
    res.end(JSON.stringify({ ok: true }))
  }
}

/**
 * Strip the Hub's own session cookie from the Cookie header before forwarding
 * to downstream Agent nodes, so nodes never see Hub credentials.
 */
export function stripHubSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined
  const kept = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith(`${HUB_SESSION_COOKIE_NAME}=`))
  return kept.length > 0 ? kept.join('; ') : undefined
}

/**
 * Rewrite Set-Cookie `Path=...` attributes emitted by a downstream node so that
 * each node's DSH cookies are scoped to `/nodes/<nodeId>/` and never collide
 * when multiple machines are open in the same browser/GUI under one domain.
 * When `forceSecure` is true (external HTTPS ingress), ensures `; Secure` is set.
 */
export function scopeSetCookieToNode(
  setCookie: string | string[] | undefined,
  nodeId: string,
  forceSecure = false,
): string | string[] | undefined {
  if (setCookie === undefined) return undefined
  const scopedPath = `/nodes/${encodeURIComponent(nodeId)}/`
  const rewriteOne = (raw: string): string => {
    let next = /;\s*path=/iu.test(raw)
      ? raw.replace(/;\s*path=[^;]*/iu, `; Path=${scopedPath}`)
      : `${raw}; Path=${scopedPath}`
    if (forceSecure && !/;\s*secure(?:\s*;|$)/iu.test(next)) {
      next = `${next}; Secure`
    }
    return next
  }
  return Array.isArray(setCookie) ? setCookie.map(rewriteOne) : rewriteOne(setCookie)
}

/**
 * Rewrite root-relative Location redirects (e.g. `Location: /foo`) emitted by
 * a downstream node so the browser stays inside `/nodes/<nodeId>/`.
 * Relative redirects like `./` or `./api/remote.mux` (used by DSH) are preserved intact.
 */
export function scopeLocationToNode(location: string | undefined, nodeId: string): string | undefined {
  if (!location) return undefined
  if (location.startsWith('/') && !location.startsWith('//')) {
    return `/nodes/${encodeURIComponent(nodeId)}${location}`
  }
  return location
}
