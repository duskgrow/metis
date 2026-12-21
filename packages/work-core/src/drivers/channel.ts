import { createHmac, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type {
  CardActionInput,
  ChannelNotification,
  ChannelPort,
  InboundSignal,
  IngestResult,
} from '../ports/index.ts'
import {
  type CardActionId,
  type Clock,
  createSystemClock,
  type GlassBoxCard,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type WorkId,
  WorkKernelError,
} from '../types.ts'

const SIGNATURE_HEADER = 'X-Metis-Signature-256'
const SIGNATURE_PREFIX = 'sha256='
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i
const DEFAULT_TIMEOUT_MS = 10_000
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 60_000
const MIN_PAYLOAD_BYTES = 512
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024
const MAX_OUTBOUND_BYTES = 256 * 1024
const MIN_INBOUND_BYTES = 256
const DEFAULT_MAX_INBOUND_BYTES = 256 * 1024
const MAX_INBOUND_BYTES = 256 * 1024
const MAX_RESPONSE_BODY_BYTES = 64 * 1024
const MAX_ACTION_HANDLERS = 500

const VALID_INBOUND_KINDS: ReadonlySet<string> = new Set<WebhookInboundKind>([
  'quick_capture',
  'approval_reply',
  'thread_reply',
])

const VALID_CARD_ACTIONS: ReadonlySet<string> = new Set<CardActionId>([
  'approve',
  'redirect',
  'defer',
  'takeover',
  'supersede',
  'compost',
  'ask_followup',
])

export interface ValidateWebhookUrlOptions {
  readonly allowHttpLocalhost?: boolean
  readonly allowedHosts?: readonly string[]
}

export type WebhookInboundKind = 'quick_capture' | 'approval_reply' | 'thread_reply'

export interface ChannelInboundMessage {
  readonly kind: WebhookInboundKind
  readonly channelId: string
  readonly actor: string
  readonly text: string
  readonly threadKey?: string
  readonly projectKeyHint?: string
  readonly workspacePathHint?: string
  readonly externalId?: string
  readonly receivedAt: string
  readonly signal?: InboundSignal
  readonly cardAction?: CardActionInput
}

export interface ParseWebhookInboundOptions {
  readonly signatureHeader?: string | null
  readonly secret?: string
  readonly channelId?: string
  readonly nowIso?: string
  readonly maxBodyBytes?: number
}

export interface WebhookChannelDriverOptions {
  readonly id?: string
  readonly webhookUrl: string
  readonly signingSecret?: string
  readonly allowHttpLocalhost?: boolean
  readonly allowedHosts?: readonly string[]
  readonly timeoutMs?: number
  readonly maxPayloadBytes?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly http?: HttpClient
  readonly clock?: Clock
}

export interface HandleInboundWebhookResult {
  readonly message: ChannelInboundMessage
  readonly handled: boolean
  readonly ingestResult?: IngestResult
  readonly actionDispatched?: boolean
}

function sanitizeBoundedInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function clampString(text: string, maxChars: number): string {
  const trimmed = text.trim()
  const chars = Array.from(trimmed)
  if (chars.length <= maxChars) return trimmed
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    octets.push(n)
  }
  const a = octets[0]
  const b = octets[1]
  const c = octets[2]
  const d = octets[3]
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null
  return [a, b, c, d]
}

function isBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a >= 224) return true // multicast + reserved + broadcast
  return false
}

function expandIpv6Groups(rawHost: string): readonly number[] | null {
  const lower = rawHost.toLowerCase()
  if (lower.includes('%')) return null // reject zone indices outright

  // Handle dotted-quad IPv4 suffix if present (e.g. ::ffff:127.0.0.1)
  let working = lower
  const lastColon = working.lastIndexOf(':')
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = working.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return []
    const tokens = side.split(':')
    const nums: number[] = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      nums.push(Number.parseInt(tok, 16))
    }
    return nums
  }

  const left = parseSide(halves[0] ?? '')
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : []
  if (!left || !right) return null

  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isIpv6Loopback(groups: readonly number[]): boolean {
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  )
}

function isBlockedIpv6(groups: readonly number[]): boolean {
  const g0 = groups[0] ?? 0
  const g1 = groups[1] ?? 0
  const g2 = groups[2] ?? 0
  const g3 = groups[3] ?? 0
  const g4 = groups[4] ?? 0
  const g5 = groups[5] ?? 0
  const g6 = groups[6] ?? 0
  const g7 = groups[7] ?? 0

  // Unspecified (::)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) {
    return true
  }
  // Loopback (::1)
  if (isIpv6Loopback(groups)) return true
  // IPv4-mapped IPv6 (::ffff:0:0/96) & IPv4-translated (::ffff:0:0:0/96) — always blocked for SSRF safety
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return true
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return true
  }
  // Discard-only prefix (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true
  }
  // IPv4-compatible IPv6 (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true
  }
  // ULA (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true
  // Link-local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfe80) return true
  // Site-local deprecated (fec0::/10)
  if ((g0 & 0xffc0) === 0xfec0) return true
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true
  }
  // NAT64 local-use prefix (64:ff9b:1::/48, RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true
  }
  // Teredo tunneling (2001::/32, RFC 4380)
  if (g0 === 0x2001 && g1 === 0) {
    return true
  }
  // 6to4 (2002::/16)
  if (g0 === 0x2002) return true

  return false
}

function normalizeHostEntry(host: string): string {
  const trimmed = host.trim().toLowerCase()
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  return unbracketed.replace(/\.+$/, '')
}

function hostMatchesAllowed(host: string, allowedHosts: readonly string[]): boolean {
  for (const rawAllowed of allowedHosts) {
    const allowed = normalizeHostEntry(rawAllowed)
    if (allowed.length === 0) continue
    if (allowed.startsWith('*.')) {
      const suffix = allowed.slice(1) // '.example.com'
      if (host.endsWith(suffix) && host.length > suffix.length) {
        return true
      }
    } else if (host === allowed) {
      return true
    }
  }
  return false
}

/**
 * Validates an outbound webhook URL against syntactic SSRF vectors:
 * - Strictly requires `https:` unless `allowHttpLocalhost: true` AND host is loopback (`localhost`, `127.0.0.1`, `::1`).
 * - Rejects embedded URL credentials (`user:pass@`).
 * - Rejects private, loopback, link-local, cloud-metadata, ULA, NAT64, Teredo, 6to4, and `::ffff:*` IPv4-mapped IPv6 literals,
 *   as well as local/internal/metadata hostnames.
 * - Enforces `allowedHosts` allow-list when configured.
 *
 * Note: This helper performs syntactic URL and IP-literal validation only (it does not perform
 * DNS resolution or defend against DNS rebinding). Untrusted webhook URLs should always be
 * paired with `allowedHosts` (or a DNS-pinning `HttpClient`).
 */
export function validateWebhookUrl(
  rawUrl: string,
  opts: ValidateWebhookUrlOptions = {},
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Webhook URL must be a non-empty string')
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid webhook URL: ${rawUrl}`)
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'Webhook URL must not embed credentials (user:pass@)',
    )
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Unsupported webhook protocol '${parsed.protocol}'. Only https: is allowed`,
    )
  }

  const rawHost = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname
  const normalizedHost = rawHost.toLowerCase().replace(/\.+$/, '')
  if (normalizedHost.length === 0 || normalizedHost.includes('%')) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Webhook URL contains an invalid host')
  }

  const allowLoopback = opts.allowHttpLocalhost === true
  const ipKind = isIP(normalizedHost)

  let isExactLoopback = false
  if (ipKind === 4) {
    const octets = parseIpv4Octets(normalizedHost)
    if (!octets) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid IPv4 webhook host '${normalizedHost}'`)
    }
    isExactLoopback =
      octets[0] === 127 && octets[1] === 0 && octets[2] === 0 && octets[3] === 1
    if (isBlockedIpv4(octets) && !(allowLoopback && isExactLoopback)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Webhook URL host '${normalizedHost}' is blocked by SSRF protection`,
        { host: normalizedHost },
      )
    }
  } else if (ipKind === 6) {
    const groups = expandIpv6Groups(normalizedHost)
    if (!groups) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid IPv6 webhook host '${normalizedHost}'`)
    }
    isExactLoopback = isIpv6Loopback(groups)
    if (isBlockedIpv6(groups) && !(allowLoopback && isExactLoopback)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Webhook URL host '[${normalizedHost}]' is blocked by SSRF protection`,
        { host: normalizedHost },
      )
    }
  } else {
    isExactLoopback = normalizedHost === 'localhost'
    const isBlockedHostname =
      normalizedHost === 'localhost' ||
      normalizedHost === 'localhost.localdomain' ||
      normalizedHost === 'ip6-localhost' ||
      normalizedHost === 'ip6-loopback' ||
      normalizedHost === 'metadata' ||
      normalizedHost === 'metadata.google' ||
      normalizedHost.endsWith('.localhost') ||
      normalizedHost.endsWith('.localhost.localdomain') ||
      normalizedHost.endsWith('.local') ||
      normalizedHost.endsWith('.internal') ||
      normalizedHost.endsWith('.metadata.google')
    if (isBlockedHostname && !(allowLoopback && isExactLoopback)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Webhook URL hostname '${normalizedHost}' is blocked by SSRF protection`,
        { host: normalizedHost },
      )
    }
  }

  if (parsed.protocol === 'http:' && !(allowLoopback && isExactLoopback)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'Insecure http: webhook URLs are forbidden (enable allowHttpLocalhost only for loopback)',
      { protocol: parsed.protocol, host: normalizedHost },
    )
  }

  if (opts.allowedHosts && opts.allowedHosts.length > 0) {
    if (!hostMatchesAllowed(normalizedHost, opts.allowedHosts)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Webhook URL host '${normalizedHost}' is not in allowedHosts`,
        { host: normalizedHost },
      )
    }
  }

  return parsed
}

/**
 * Computes `sha256=<hex>` HMAC-SHA256 signature header value for a raw webhook payload.
 * Rejects empty secrets with `ERR_INVALID_INPUT`.
 */
export function signWebhookPayload(rawBody: string | Uint8Array, secret: string): string {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'Webhook signing secret must be a non-empty string',
    )
  }
  const hex = createHmac('sha256', secret).update(rawBody).digest('hex')
  return `${SIGNATURE_PREFIX}${hex}`
}

/**
 * Verifies an HMAC-SHA256 webhook signature header (`sha256=<hex>`) in constant time.
 * Never throws on malformed headers or length mismatches.
 */
export function verifyWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
): boolean {
  if (typeof secret !== 'string' || secret.length === 0) return false
  if (typeof signatureHeader !== 'string') return false

  const trimmed = signatureHeader.trim()
  if (!trimmed.toLowerCase().startsWith(SIGNATURE_PREFIX)) return false
  const providedHex = trimmed.slice(SIGNATURE_PREFIX.length).toLowerCase()
  if (!HEX_SHA256_RE.test(providedHex)) return false

  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex')
  const providedBuf = Buffer.from(providedHex, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (providedBuf.length !== expectedBuf.length) return false

  return timingSafeEqual(providedBuf, expectedBuf)
}

function readOptionalString(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

function parseExplicitInboundKind(
  obj: Readonly<Record<string, unknown>>,
): WebhookInboundKind | undefined {
  const rawKind = obj.kind
  const rawType = obj.type

  let parsedKind: WebhookInboundKind | undefined
  if (rawKind !== undefined) {
    if (typeof rawKind !== 'string' || !VALID_INBOUND_KINDS.has(rawKind.trim())) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Unsupported webhook inbound kind '${String(rawKind)}'. Expected quick_capture, approval_reply, or thread_reply`,
      )
    }
    parsedKind = rawKind.trim() as WebhookInboundKind
  }

  let parsedType: WebhookInboundKind | undefined
  if (rawType !== undefined) {
    if (typeof rawType !== 'string' || !VALID_INBOUND_KINDS.has(rawType.trim())) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Unsupported webhook inbound type '${String(rawType)}'. Expected quick_capture, approval_reply, or thread_reply`,
      )
    }
    parsedType = rawType.trim() as WebhookInboundKind
  }

  if (parsedKind !== undefined && parsedType !== undefined && parsedKind !== parsedType) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Conflicting webhook inbound kind '${parsedKind}' and type '${parsedType}'`,
    )
  }

  return parsedKind ?? parsedType
}

/**
 * Validates signature (when `secret` is supplied) and normalizes inbound IM/webhook
 * JSON payloads (`quick_capture`, `approval_reply`, `thread_reply`) into `ChannelInboundMessage`.
 */
export function parseWebhookInbound(
  rawBody: string | Uint8Array,
  opts: ParseWebhookInboundOptions = {},
): ChannelInboundMessage {
  const maxBodyBytes = sanitizeBoundedInt(
    opts.maxBodyBytes,
    MIN_INBOUND_BYTES,
    MAX_INBOUND_BYTES,
    DEFAULT_MAX_INBOUND_BYTES,
  )
  const byteLength =
    typeof rawBody === 'string' ? Buffer.byteLength(rawBody, 'utf8') : rawBody.byteLength
  if (byteLength > maxBodyBytes) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Webhook inbound body exceeds limit (${byteLength} > ${maxBodyBytes} bytes)`,
      { byteLength, maxBodyBytes },
    )
  }

  if (opts.secret !== undefined) {
    const valid = verifyWebhookSignature(rawBody, opts.signatureHeader, opts.secret)
    if (!valid) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'Invalid or missing webhook HMAC-SHA256 signature',
        { reason: 'invalid_signature' },
      )
    }
  }

  const bodyText =
    typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8')

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Webhook inbound body is not valid JSON')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Webhook inbound JSON must be an object')
  }

  const obj = parsed as Record<string, unknown>
  const channelId = opts.channelId ?? readOptionalString(obj, ['channelId', 'channel']) ?? 'webhook'
  const actor =
    readOptionalString(obj, ['actor', 'sender', 'user', 'author']) ?? 'webhook:anonymous'
  const rawTs = readOptionalString(obj, ['receivedAt', 'ts', 'timestamp'])
  const receivedAt =
    rawTs && Number.isFinite(Date.parse(rawTs))
      ? new Date(Date.parse(rawTs)).toISOString()
      : opts.nowIso ?? new Date().toISOString()

  const threadKey = readOptionalString(obj, ['threadKey', 'threadId', 'thread'])
  const projectKeyHint = readOptionalString(obj, ['projectKeyHint', 'projectKey', 'project'])
  const workspacePathHint = readOptionalString(obj, ['workspacePathHint', 'workspacePath'])
  const externalId = readOptionalString(obj, ['externalId', 'messageId', 'id'])

  const explicitKind = parseExplicitInboundKind(obj)
  const rawActionId = readOptionalString(obj, ['actionId', 'action'])
  const rawWorkId = readOptionalString(obj, ['workId'])
  const rawCardId = readOptionalString(obj, ['cardId'])

  let kind: WebhookInboundKind
  if (explicitKind !== undefined) {
    kind = explicitKind
  } else if (rawActionId !== undefined || rawCardId !== undefined) {
    kind = 'approval_reply'
  } else if (threadKey !== undefined) {
    kind = 'thread_reply'
  } else {
    kind = 'quick_capture'
  }

  if (kind === 'approval_reply') {
    if (!rawActionId || !VALID_CARD_ACTIONS.has(rawActionId)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `approval_reply requires a valid actionId (${[...VALID_CARD_ACTIONS].join(', ')})`,
      )
    }
    if (!rawWorkId || !rawWorkId.startsWith('wrk_')) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'approval_reply requires a valid workId (wrk_...)',
      )
    }
    if (!rawCardId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'approval_reply requires cardId')
    }
    const note = readOptionalString(obj, ['note', 'text', 'message'])
    const confirmedChecklist = Array.isArray(obj.confirmedChecklist)
      ? obj.confirmedChecklist.filter((item): item is string => typeof item === 'string')
      : undefined
    const cardAction: CardActionInput = {
      cardId: rawCardId,
      workId: rawWorkId as WorkId,
      actionId: rawActionId as CardActionId,
      actor,
      ...(note !== undefined ? { note } : {}),
      ...(confirmedChecklist !== undefined ? { confirmedChecklist } : {}),
      ts: receivedAt,
    }
    return {
      kind,
      channelId,
      actor,
      text: note ?? `${rawActionId}:${rawWorkId}`,
      ...(threadKey !== undefined ? { threadKey } : {}),
      ...(projectKeyHint !== undefined ? { projectKeyHint } : {}),
      ...(workspacePathHint !== undefined ? { workspacePathHint } : {}),
      ...(externalId !== undefined ? { externalId } : {}),
      receivedAt,
      cardAction,
    }
  }

  const text = readOptionalString(obj, ['text', 'message', 'body', 'content'])
  if (!text) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${kind} webhook payload requires non-empty text`,
    )
  }
  if (kind === 'thread_reply' && !threadKey) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'thread_reply webhook payload requires non-empty threadKey',
    )
  }

  const signal: InboundSignal = {
    channelId,
    ...(threadKey !== undefined ? { threadKey } : {}),
    actor,
    text,
    ...(projectKeyHint !== undefined ? { projectKeyHint } : {}),
    ...(workspacePathHint !== undefined ? { workspacePathHint } : {}),
    ...(externalId !== undefined ? { externalId } : {}),
    receivedAt,
  }

  return {
    kind,
    channelId,
    actor,
    text,
    ...(threadKey !== undefined ? { threadKey } : {}),
    ...(projectKeyHint !== undefined ? { projectKeyHint } : {}),
    ...(workspacePathHint !== undefined ? { workspacePathHint } : {}),
    ...(externalId !== undefined ? { externalId } : {}),
    receivedAt,
    signal,
  }
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const body = res.body
  if (!body) {
    return ''
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      const remaining = maxBytes - totalBytes
      if (remaining <= 0) {
        truncated = true
        break
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        totalBytes += remaining
        truncated = true
        break
      }
      chunks.push(value)
      totalBytes += value.byteLength
      if (totalBytes >= maxBytes) {
        truncated = true
        break
      }
    }
    if (truncated) {
      await reader.cancel().catch(() => {})
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 0) return ''
  return Buffer.concat(chunks, totalBytes).toString('utf8')
}

/**
 * Default zero-dependency `HttpClient` over Node 24 global `fetch` with abort timeout,
 * bounded response body reading, and `redirect: 'error'` so HTTP redirects cannot bypass SSRF URL validation.
 */
export function createFetchHttpClient(
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = MAX_RESPONSE_BODY_BYTES,
): HttpClient {
  const safeDefaultTimeoutMs = sanitizeBoundedInt(
    defaultTimeoutMs,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  )
  const safeMaxResponseBytes = sanitizeBoundedInt(
    maxResponseBytes,
    MIN_INBOUND_BYTES,
    MAX_RESPONSE_BODY_BYTES,
    MAX_RESPONSE_BODY_BYTES,
  )
  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      const timeoutMs = sanitizeBoundedInt(
        req.timeoutMs,
        MIN_TIMEOUT_MS,
        MAX_TIMEOUT_MS,
        safeDefaultTimeoutMs,
      )
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: 'error',
          signal: controller.signal,
        })
        const responseHeaders: Record<string, string> = {}
        res.headers.forEach((value, key) => {
          responseHeaders[key.toLowerCase()] = value
        })
        const body = await readBoundedResponseText(res, safeMaxResponseBytes)
        return {
          status: res.status,
          headers: responseHeaders,
          body,
        }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function buildCompactCardPayload(card: GlassBoxCard, includeDetails: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    cardId: card.cardId,
    workId: card.workId,
    kind: card.kind,
    attentionLevel: card.attentionLevel,
    createdAt: card.createdAt,
    l1: {
      badge: clampString(card.l1.badge, 48),
      title: clampString(card.l1.title, 80),
      deltaLine: clampString(card.l1.deltaLine, 120),
      risk: card.l1.risk,
      reversible: card.l1.reversible,
      intentionalFriction: card.l1.intentionalFriction,
      confidence: card.l1.confidence,
      actions: card.l1.actions.slice(0, 6).map((a) => ({
        id: a.id,
        label: clampString(a.label, 48),
        ...(a.primary ? { primary: true } : {}),
      })),
    },
  }
  if (includeDetails) {
    base.l2 = {
      rationale: clampString(card.l2.rationale, 500),
      testProofCount: card.l2.testProofs.length,
      seamfulBlindspots: card.l2.seamfulBlindspots.slice(0, 6).map((b) => clampString(b, 140)),
    }
    base.l3 = {
      artifactCount: card.l3.artifactRefs.length,
      runCount: card.l3.runIds.length,
      eventSeqRange: card.l3.eventSeqRange,
      ...(card.l3.externalReviewUrl ? { externalReviewUrl: card.l3.externalReviewUrl } : {}),
    }
  }
  return base
}

function serializeBoundedJson(
  payload: Record<string, unknown>,
  maxBytes: number,
  fallbackPayload: () => Record<string, unknown>,
): string {
  const primary = JSON.stringify(payload)
  if (Buffer.byteLength(primary, 'utf8') <= maxBytes) return primary
  const compact = JSON.stringify(fallbackPayload())
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) return compact
  throw new WorkKernelError(
    'ERR_INVALID_INPUT',
    `Webhook outbound payload exceeds maxPayloadBytes (${maxBytes})`,
    { maxBytes },
  )
}

function extractMessageRef(res: HttpResponse, fallback: string): string {
  for (const [k, v] of Object.entries(res.headers)) {
    const lower = k.toLowerCase()
    if ((lower === 'x-message-id' || lower === 'x-request-id') && v.trim().length > 0) {
      return v.trim()
    }
  }
  if (res.body.trim().length > 0) {
    try {
      const parsed = JSON.parse(res.body) as Record<string, unknown>
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.messageRef === 'string' && parsed.messageRef.trim().length > 0) {
          return parsed.messageRef.trim()
        }
        if (typeof parsed.id === 'string' && parsed.id.trim().length > 0) {
          return parsed.id.trim()
        }
      }
    } catch {
      // Non-JSON response body is fine
    }
  }
  return fallback
}

/**
 * Zero-dependency `ChannelPort` implementation for outbound/inbound HTTPS webhooks
 * with SSRF validation, bounded compact JSON envelopes, and HMAC-SHA256 signing.
 */
export class WebhookChannelDriver implements ChannelPort {
  readonly id: string
  readonly kind = 'webhook' as const
  readonly webhookUrl: string

  private readonly signingSecret: string | undefined
  private readonly timeoutMs: number
  private readonly maxPayloadBytes: number
  private readonly extraHeaders: Readonly<Record<string, string>>
  private readonly http: HttpClient
  private readonly clock: Clock
  private ingestSink: ((signal: InboundSignal) => Promise<IngestResult>) | null = null
  private readonly cardActionHandlers = new Map<
    string,
    {
      readonly workId: WorkId
      readonly onAction: (input: CardActionInput) => Promise<void>
    }
  >()

  constructor(opts: WebhookChannelDriverOptions) {
    const validated = validateWebhookUrl(opts.webhookUrl, {
      allowHttpLocalhost: opts.allowHttpLocalhost,
      allowedHosts: opts.allowedHosts,
    })
    if (
      opts.signingSecret !== undefined &&
      (typeof opts.signingSecret !== 'string' || opts.signingSecret.length === 0)
    ) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        'Webhook signingSecret must be a non-empty string when provided',
      )
    }
    this.id = opts.id ?? 'webhook'
    this.webhookUrl = validated.toString()
    this.signingSecret = opts.signingSecret
    this.timeoutMs = sanitizeBoundedInt(
      opts.timeoutMs,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
    )
    this.maxPayloadBytes = sanitizeBoundedInt(
      opts.maxPayloadBytes,
      MIN_PAYLOAD_BYTES,
      MAX_OUTBOUND_BYTES,
      DEFAULT_MAX_PAYLOAD_BYTES,
    )
    this.extraHeaders = opts.headers ? { ...opts.headers } : {}
    this.http = opts.http ?? createFetchHttpClient(this.timeoutMs)
    this.clock = opts.clock ?? createSystemClock()
  }

  async ingest(sink: (signal: InboundSignal) => Promise<IngestResult>): Promise<() => void> {
    this.ingestSink = sink
    return () => {
      if (this.ingestSink === sink) {
        this.ingestSink = null
      }
    }
  }

  async handleInboundWebhook(
    rawBody: string | Uint8Array,
    opts: { readonly signatureHeader?: string | null } = {},
  ): Promise<HandleInboundWebhookResult> {
    const message = parseWebhookInbound(rawBody, {
      signatureHeader: opts.signatureHeader,
      secret: this.signingSecret,
      channelId: this.id,
      nowIso: this.clock.nowIso(),
    })

    if (message.kind === 'approval_reply' && message.cardAction) {
      const entry = this.cardActionHandlers.get(message.cardAction.cardId)
      if (entry) {
        if (message.cardAction.workId !== entry.workId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Card '${message.cardAction.cardId}' is bound to work '${entry.workId}', not '${message.cardAction.workId}'`,
            {
              cardId: message.cardAction.cardId,
              expectedWorkId: entry.workId,
              providedWorkId: message.cardAction.workId,
            },
          )
        }
        await entry.onAction(message.cardAction)
        return { message, handled: true, actionDispatched: true }
      }
      return { message, handled: false, actionDispatched: false }
    }

    if (message.signal && this.ingestSink) {
      const ingestResult = await this.ingestSink(message.signal)
      return { message, handled: true, ingestResult }
    }

    return { message, handled: false }
  }

  private async postJson(body: string): Promise<HttpResponse> {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(this.extraHeaders)) {
      const lower = k.toLowerCase()
      if (lower === 'content-type' || lower === 'x-metis-signature-256') continue
      headers[k] = v
    }
    headers['Content-Type'] = 'application/json; charset=utf-8'
    if (this.signingSecret !== undefined) {
      headers[SIGNATURE_HEADER] = signWebhookPayload(body, this.signingSecret)
    }

    let response: HttpResponse
    try {
      response = await this.http.request({
        method: 'POST',
        url: this.webhookUrl,
        headers,
        body,
        timeoutMs: this.timeoutMs,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new WorkKernelError(
        'ERR_CHANNEL_FAILED',
        `Webhook delivery failed for channel '${this.id}': ${message}`,
        { channelId: this.id },
      )
    }

    if (response.status < 200 || response.status >= 300) {
      throw new WorkKernelError(
        'ERR_CHANNEL_FAILED',
        `Webhook endpoint returned HTTP ${response.status} for channel '${this.id}'`,
        { channelId: this.id, status: response.status },
      )
    }
    return response
  }

  async presentCard(
    card: GlassBoxCard,
    onAction: (input: CardActionInput) => Promise<void>,
  ): Promise<{ readonly messageRef: string }> {
    const sentAt = this.clock.nowIso()
    const body = serializeBoundedJson(
      {
        type: 'metis.card',
        channelId: this.id,
        sentAt,
        card: buildCompactCardPayload(card, true),
      },
      this.maxPayloadBytes,
      () => ({
        type: 'metis.card',
        channelId: this.id,
        sentAt,
        card: buildCompactCardPayload(card, false),
      }),
    )

    const response = await this.postJson(body)

    if (
      !this.cardActionHandlers.has(card.cardId) &&
      this.cardActionHandlers.size >= MAX_ACTION_HANDLERS
    ) {
      const oldestKey = this.cardActionHandlers.keys().next().value
      if (oldestKey !== undefined) {
        this.cardActionHandlers.delete(oldestKey)
      }
    }
    this.cardActionHandlers.set(card.cardId, {
      workId: card.workId,
      onAction,
    })

    const messageRef = extractMessageRef(response, `webhook:${this.id}:${card.cardId}`)
    return { messageRef }
  }

  async notify(notice: ChannelNotification): Promise<void> {
    const sentAt = this.clock.nowIso()
    const body = serializeBoundedJson(
      {
        type: 'metis.notification',
        channelId: this.id,
        sentAt,
        notice: {
          level: notice.level,
          title: clampString(notice.title, 200),
          summary: clampString(notice.summary, 1000),
          workId: notice.workId ?? null,
          cardId: notice.cardId ?? null,
          silent: notice.silent,
        },
      },
      this.maxPayloadBytes,
      () => ({
        type: 'metis.notification',
        channelId: this.id,
        sentAt,
        notice: {
          level: notice.level,
          title: clampString(notice.title, 80),
          summary: clampString(notice.summary, 200),
          workId: notice.workId ?? null,
          cardId: notice.cardId ?? null,
          silent: notice.silent,
        },
      }),
    )

    await this.postJson(body)
  }
}
