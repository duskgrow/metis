import type { CookieHeaderProvider, CookieRefreshProvider } from './deferred-cookie-ws.ts'

export const DEFAULT_NODE_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_LONG_POLL_TIMEOUT_HEADROOM_MS = 15_000
export const DEFAULT_NODE_MAX_GET_RETRIES = 2
export const DEFAULT_NODE_GET_RETRY_DELAYS_MS: readonly number[] = [200, 600]

const RETRYABLE_UPSTREAM_STATUSES = new Set([502, 503, 504])
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])
const TRANSIENT_ERROR_PATTERN =
  /\bfetch\s+failed\b|\bsocket\s+hang\s+up\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEPIPE\b|\bECONNABORTED\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|\bEAI_AGAIN\b|\btimed?\s*out\b|\bother\s+side\s+closed\b|\bconnection\s+reset\b|\bUND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)\b/i
const AUTH_CODE_HINT_PATTERN = /AUTH|UNAUTH|COOKIE|SESSION|TOKEN|LOGIN/i

export interface NodeHttpResilienceOptions {
  readonly fetchImpl: typeof fetch
  readonly getCookieHeader: CookieHeaderProvider
  readonly refreshCookie?: CookieRefreshProvider
  readonly requestTimeoutMs?: number
  readonly maxGetRetries?: number
  readonly retryDelaysMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function createRequestTimeoutError(timeoutMs: number): Error {
  const err = new Error(`dsh-adapter: request timed out after ${String(timeoutMs)}ms`)
  err.name = 'TimeoutError'
  ;(err as { code?: string }).code = 'TIMEOUT'
  return err
}

/**
 * Coalesce concurrent cookie refreshes for a single node connection so a burst
 * of 401/403 responses or reconnects only triggers one auth exchange at a time.
 */
export function createSingleFlightCookieRefresh(
  refreshCookie?: CookieRefreshProvider,
): CookieRefreshProvider | undefined {
  if (refreshCookie === undefined) return undefined
  let inFlight: Promise<string> | undefined
  return (): Promise<string> => {
    if (inFlight !== undefined) return inFlight
    const req = Promise.resolve()
      .then(() => refreshCookie())
      .finally(() => {
        if (inFlight === req) inFlight = undefined
      })
    inFlight = req
    return req
  }
}

/**
 * Parse `waitMs` from a request URL when present and positive.
 */
export function parseWaitMs(url: URL): number {
  const raw = url.searchParams.get('waitMs')
  if (!raw) return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Resolve bounded request timeout. Long-polling requests with `waitMs=<N>`
 * automatically receive at least `N + 15_000` ms so they never time out before
 * the server releases the poll.
 */
export function resolveNodeRequestTimeoutMs(
  url: URL,
  baseTimeoutMs = DEFAULT_NODE_REQUEST_TIMEOUT_MS,
): number {
  if (!Number.isFinite(baseTimeoutMs) || baseTimeoutMs <= 0) return 0
  const waitMs = parseWaitMs(url)
  if (waitMs > 0) {
    return Math.max(baseTimeoutMs, waitMs + DEFAULT_LONG_POLL_TIMEOUT_HEADROOM_MS)
  }
  return baseTimeoutMs
}

function isTransientNetworkOrTimeoutError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      if (current.name === 'TimeoutError') return true
      const code = (current as { code?: unknown }).code
      if (typeof code === 'string' && TRANSIENT_ERROR_CODES.has(code)) return true
      if (TRANSIENT_ERROR_PATTERN.test(current.message)) return true
    } else if (typeof current === 'object') {
      const rec = current as Record<string, unknown>
      if (typeof rec.code === 'string' && TRANSIENT_ERROR_CODES.has(rec.code)) return true
      if (typeof rec.message === 'string' && TRANSIENT_ERROR_PATTERN.test(rec.message)) return true
    }
    current = typeof current === 'object' && current !== null ? (current as { cause?: unknown }).cause : undefined
  }
  return false
}

async function isAuthRejectionResponse(response: Response): Promise<boolean> {
  if (response.status === 401) return true
  if (response.status !== 403) return false
  // Distinguish DSH/Hub auth 403 ("forbidden") from structured domain 403s
  // (e.g. workspace-files PERMISSION_DENIED / OUTSIDE_ROOT).
  let body = ''
  try {
    body = (await response.clone().text()).trim()
  } catch {
    return true
  }
  if (body.length === 0) return true
  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>
      const code = typeof parsed.code === 'string' ? parsed.code.trim() : ''
      if (code.length > 0) {
        return AUTH_CODE_HINT_PATTERN.test(code)
      }
      const errText =
        typeof parsed.error === 'string'
          ? parsed.error
          : typeof parsed.message === 'string'
            ? parsed.message
            : ''
      if (errText.length > 0 && !AUTH_CODE_HINT_PATTERN.test(errText) && !/^forbidden$/i.test(errText.trim())) {
        return false
      }
    } catch {
      return true
    }
  }
  return true
}

async function fetchOnceWithTimeout(
  fetchImpl: typeof fetch,
  url: URL,
  init: RequestInit,
  headers: Headers,
  timeoutMs: number,
): Promise<Response> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetchImpl(url, { ...init, headers })
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(createRequestTimeoutError(timeoutMs))
  }, timeoutMs)
  timer.unref?.()
  const signal =
    init.signal !== undefined && init.signal !== null
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal
  try {
    return await fetchImpl(url, { ...init, headers, signal })
  } catch (error) {
    if (timedOut && !(init.signal?.aborted)) {
      throw createRequestTimeoutError(timeoutMs)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Execute an authenticated HTTP request against a Metis node with:
 * - Bounded timeouts (automatically extended for `waitMs=<N>` long-polls)
 * - Caller `AbortSignal` propagation via `AbortSignal.any`
 * - Short jittered retries for idempotent `GET`/`HEAD` requests (without `waitMs > 0`)
 *   on transient network errors and HTTP 502/503/504
 * - Single-flight cookie refresh & one retry on HTTP 401 (or 403 auth rejection)
 */
export async function executeResilientNodeFetch(
  url: URL,
  init: RequestInit,
  options: NodeHttpResilienceOptions,
  defaultAccept?: string,
): Promise<Response> {
  const baseTimeoutMs = options.requestTimeoutMs ?? DEFAULT_NODE_REQUEST_TIMEOUT_MS
  const timeoutMs = resolveNodeRequestTimeoutMs(url, baseTimeoutMs)
  const method = (init.method ?? 'GET').toUpperCase()
  const waitMs = parseWaitMs(url)
  const isRetryableGet = (method === 'GET' || method === 'HEAD') && waitMs === 0
  const retryDelays = options.retryDelaysMs ?? DEFAULT_NODE_GET_RETRY_DELAYS_MS
  const maxRetries = isRetryableGet
    ? Math.max(0, options.maxGetRetries ?? DEFAULT_NODE_MAX_GET_RETRIES)
    : 0
  const sleep = options.sleep ?? defaultSleep
  const random = options.random ?? (() => Math.random())

  const buildHeaders = (cookie: string): Headers => {
    const headers = new Headers(init.headers)
    if (defaultAccept && !headers.has('accept')) headers.set('accept', defaultAccept)
    const trimmed = cookie.trim()
    if (trimmed.length > 0) headers.set('cookie', trimmed)
    else headers.delete('cookie')
    return headers
  }

  let cookie = (await options.getCookieHeader()).trim()
  let authRefreshed = false

  const computeDelay = (attempt: number): number => {
    const base = retryDelays[Math.min(attempt, Math.max(0, retryDelays.length - 1))] ?? 200
    const jitter = 0.8 + 0.4 * Math.min(1, Math.max(0, random()))
    return Math.round(base * jitter)
  }

  let attempt = 0
  for (;;) {
    try {
      const response = await fetchOnceWithTimeout(
        options.fetchImpl,
        url,
        init,
        buildHeaders(cookie),
        timeoutMs,
      )

      if (!authRefreshed && options.refreshCookie !== undefined && (await isAuthRejectionResponse(response))) {
        void response.body?.cancel().catch(() => undefined)
        if (init.signal?.aborted) {
          throw init.signal.reason ?? new Error('dsh-adapter: request aborted')
        }
        cookie = (await options.refreshCookie()).trim()
        authRefreshed = true
        continue
      }

      if (RETRYABLE_UPSTREAM_STATUSES.has(response.status) && attempt < maxRetries) {
        void response.body?.cancel().catch(() => undefined)
        if (init.signal?.aborted) {
          throw init.signal.reason ?? new Error('dsh-adapter: request aborted')
        }
        await sleep(computeDelay(attempt))
        attempt += 1
        continue
      }

      return response
    } catch (error) {
      if (init.signal?.aborted) throw error
      if (attempt < maxRetries && isTransientNetworkOrTimeoutError(error)) {
        await sleep(computeDelay(attempt))
        attempt += 1
        continue
      }
      throw error
    }
  }
}
