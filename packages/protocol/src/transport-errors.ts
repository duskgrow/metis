export const METIS_TRANSPORT_ERROR_CODES = {
  TRANSIENT_NETWORK: 'TRANSIENT_NETWORK',
  TIMEOUT: 'TIMEOUT',
  UPSTREAM_UNAVAILABLE: 'UPSTREAM_UNAVAILABLE',
  NODE_OFFLINE: 'NODE_OFFLINE',
  SESSION_AUTH_EXPIRED: 'SESSION_AUTH_EXPIRED',
  HUB_AUTH_EXPIRED: 'HUB_AUTH_EXPIRED',
  PROVIDER_API_KEY: 'PROVIDER_API_KEY',
} as const

export type MetisTransportErrorCode =
  (typeof METIS_TRANSPORT_ERROR_CODES)[keyof typeof METIS_TRANSPORT_ERROR_CODES]

export interface ClassifyTransportErrorOptions {
  readonly status?: number
  readonly source?: 'hub' | 'node' | 'provider'
}

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(METIS_TRANSPORT_ERROR_CODES))

const TIMEOUT_ERRNO_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
])

const TRANSIENT_NETWORK_ERRNO_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_DESTROYED',
])

const PROVIDER_API_KEY_PATTERN =
  /\bPROVIDER_API_KEY\b|\bMISSING_CREDENTIAL\b|\binvalid[\s_-]*api[\s_-]*key\b|\bincorrect\s+api[\s_-]*key\b|\bapi[\s_-]*key\b|\bauthentication_error\b|has\s+no\s+provider\/model|\bno\s+provider\/model\b|(?:provider|model|llm|openai|anthropic|deepseek|gemini).{0,40}\b(?:401|unauthorized)\b|\b(?:401|unauthorized)\b.{0,40}(?:provider|model|llm|credential)/i

const HUB_AUTH_HINT_PATTERN =
  /\bHUB_AUTH_EXPIRED\b|hub-authentication-required|\/api\/hub\/|\bHub\s+(?:login|listNodes|auth)\b|metis-hub-session/i

const SESSION_AUTH_HINT_PATTERN =
  /\bSESSION_AUTH_EXPIRED\b|\bauth\s+exchange\s+failed\b|session\s+cookie\s+expired|dsh-adapter:.*\bHTTP\s+401\b/i

const NODE_OFFLINE_PATTERN =
  /\bNODE_OFFLINE\b|\bnode-offline\b|\bNODE_NOT_FOUND\b|\bnot_connected\b|\bECONNREFUSED\b|node\s+is\s+offline|tunnel\s+(?:disconnected|closed|offline)/i

const TIMEOUT_PATTERN =
  /\bTIMEOUT\b|\bETIMEDOUT\b|\btimed?\s*out\b|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT/i

const UPSTREAM_UNAVAILABLE_PATTERN =
  /\bUPSTREAM_UNAVAILABLE\b|\bHTTP\s+(?:502|503|504)\b|\b(?:502|503|504)\s+(?:Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)\b|\bBad\s+Gateway\b|\bService\s+Unavailable\b|\bGateway\s+Timeout\b/i

const TRANSIENT_NETWORK_PATTERN =
  /\bTRANSIENT_NETWORK\b|\bfetch\s+failed\b|\bsocket\s+hang\s+up\b|\bECONNRESET\b|\bEPIPE\b|\bECONNABORTED\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|\bENETDOWN\b|\bEAI_AGAIN\b|\bENOTFOUND\b|\bother\s+side\s+closed\b|\bconnection\s+reset\b|\bnetwork\s+error\b|\bUND_ERR_SOCKET\b/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function extractMessage(err: unknown): string {
  if (typeof err === 'string') return err
  if (err instanceof Error) return err.message
  if (isRecord(err)) {
    if (typeof err.message === 'string') return err.message
    if (typeof err.error === 'string') return err.error
  }
  return ''
}

function extractName(err: unknown): string {
  if (err instanceof Error) return err.name
  if (isRecord(err) && typeof err.name === 'string') return err.name
  return ''
}

function extractStringCode(err: unknown): string | undefined {
  if (isRecord(err) && typeof err.code === 'string' && err.code.trim().length > 0) {
    return err.code.trim()
  }
  return undefined
}

function extractNumericStatus(err: unknown, message: string, explicit?: number): number | undefined {
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 100 && explicit <= 599) {
    return explicit
  }
  if (isRecord(err)) {
    for (const key of ['status', 'statusCode'] as const) {
      const candidate = err[key]
      if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
        return candidate
      }
    }
  }
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(message)
  if (httpMatch?.[1]) return Number(httpMatch[1])
  const parenMatch = /\bfailed\s*\((\d{3})\)/i.exec(message)
  if (parenMatch?.[1]) return Number(parenMatch[1])
  return undefined
}

function collectCauseChain(err: unknown): unknown[] {
  const chain: unknown[] = []
  let current: unknown = err
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    chain.push(current)
    current = isRecord(current) ? current.cause : undefined
  }
  return chain
}

/**
 * Classify a transport, authentication, or provider error into a canonical
 * `MetisTransportErrorCode` so callers and UI layers never confuse session/Hub
 * 401s with missing LLM provider API keys or conflate transient network blips
 * with permanent offline states.
 */
export function classifyTransportError(
  err: unknown,
  opts: ClassifyTransportErrorOptions = {},
): MetisTransportErrorCode | undefined {
  const chain = collectCauseChain(err)
  const messages = chain.map(extractMessage).filter((m) => m.length > 0)
  const combinedMessage = messages.join(' | ')
  const codes = chain.map(extractStringCode).filter((c): c is string => c !== undefined)
  const names = chain.map(extractName).filter((n) => n.length > 0)

  // 1. Explicit canonical codes take precedence.
  for (const code of codes) {
    if (KNOWN_CODES.has(code)) {
      return code as MetisTransportErrorCode
    }
  }

  const status = extractNumericStatus(err, combinedMessage, opts.status)

  // 2. Provider API key errors (explicit provider source or API key indicators).
  if (
    codes.includes('MISSING_CREDENTIAL')
    || codes.includes('INVALID_API_KEY')
    || PROVIDER_API_KEY_PATTERN.test(combinedMessage)
    || (opts.source === 'provider' && (status === 401 || status === 403))
  ) {
    return METIS_TRANSPORT_ERROR_CODES.PROVIDER_API_KEY
  }

  // 3. Hub or Node session authentication expiration.
  if (HUB_AUTH_HINT_PATTERN.test(combinedMessage)) {
    if (
      status === 401
      || status === 403
      || /\bHUB_AUTH_EXPIRED\b|hub-authentication-required|401|unauthorized/i.test(combinedMessage)
    ) {
      return METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED
    }
  }
  if (SESSION_AUTH_HINT_PATTERN.test(combinedMessage)) {
    return METIS_TRANSPORT_ERROR_CODES.SESSION_AUTH_EXPIRED
  }
  if (status === 401) {
    return opts.source === 'hub'
      ? METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED
      : METIS_TRANSPORT_ERROR_CODES.SESSION_AUTH_EXPIRED
  }

  // 4. Explicit node offline / connection refused (checked before generic 503 so
  //    Hub's `503 { error: 'node-offline' }` is not misclassified as retryable).
  if (codes.includes('ECONNREFUSED') || codes.includes('NOT_CONNECTED') || NODE_OFFLINE_PATTERN.test(combinedMessage)) {
    return METIS_TRANSPORT_ERROR_CODES.NODE_OFFLINE
  }

  // 5. Upstream gateway / proxy unavailability (502/503/504).
  if (status === 502 || status === 503 || status === 504 || UPSTREAM_UNAVAILABLE_PATTERN.test(combinedMessage)) {
    return METIS_TRANSPORT_ERROR_CODES.UPSTREAM_UNAVAILABLE
  }

  // 6. Timeouts.
  if (
    names.includes('TimeoutError')
    || codes.some((c) => TIMEOUT_ERRNO_CODES.has(c))
    || (names.includes('AbortError') && TIMEOUT_PATTERN.test(combinedMessage))
    || TIMEOUT_PATTERN.test(combinedMessage)
  ) {
    return METIS_TRANSPORT_ERROR_CODES.TIMEOUT
  }

  // 7. Transient network transport errors.
  if (
    codes.some((c) => TRANSIENT_NETWORK_ERRNO_CODES.has(c))
    || TRANSIENT_NETWORK_PATTERN.test(combinedMessage)
  ) {
    return METIS_TRANSPORT_ERROR_CODES.TRANSIENT_NETWORK
  }

  return undefined
}

/**
 * Returns `true` when an error represents a transient network, timeout, or
 * upstream availability failure that is safe to retry for idempotent requests.
 */
export function isTransientTransportError(
  err: unknown,
  opts?: ClassifyTransportErrorOptions,
): boolean {
  const code = classifyTransportError(err, opts)
  return (
    code === METIS_TRANSPORT_ERROR_CODES.TRANSIENT_NETWORK
    || code === METIS_TRANSPORT_ERROR_CODES.TIMEOUT
    || code === METIS_TRANSPORT_ERROR_CODES.UPSTREAM_UNAVAILABLE
  )
}

/**
 * Returns `true` when an error indicates an expired Hub or Node session cookie
 * (as opposed to a missing/invalid LLM provider API key).
 */
export function isSessionAuthError(
  err: unknown,
  opts?: ClassifyTransportErrorOptions,
): boolean {
  const code = classifyTransportError(err, opts)
  return (
    code === METIS_TRANSPORT_ERROR_CODES.SESSION_AUTH_EXPIRED
    || code === METIS_TRANSPORT_ERROR_CODES.HUB_AUTH_EXPIRED
  )
}
