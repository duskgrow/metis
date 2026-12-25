import {
  METIS_CHIEF_ROUTES,
  type ChiefCancelRequest,
  type ChiefCancelResponse,
  type ChiefConfigRequest,
  type ChiefConfigResponse,
  type ChiefEventsQuery,
  type ChiefEventsResponse,
  type ChiefMemoryGetResponse,
  type ChiefMemoryUpdateRequest,
  type ChiefMemoryUpdateResponse,
  type ChiefRolloverRequest,
  type ChiefRolloverResponse,
  type ChiefSendRequest,
  type ChiefSendResponse,
  type ChiefStateResponse,
  type ChiefTimelineQuery,
  type ChiefTimelineResponse,
  type WorkErrorResponse,
} from '@metis/protocol'
import type { RuntimeJsonTransport } from './runtime-client.js'

/** Request options accepted by Metis Chief HTTP client methods. */
export interface ChiefRequestOptions {
  readonly signal?: AbortSignal
}

/** Typed error thrown when a Metis Chief HTTP endpoint returns `{ ok: false, ... }`. */
export class MetisChiefClientError extends Error {
  readonly code: string
  readonly payload: WorkErrorResponse

  constructor(operation: string, payload: WorkErrorResponse) {
    const detail = payload.error.trim()
    super(
      detail.length > 0
        ? `metis-chief-client: ${operation} failed (${payload.code}): ${detail}`
        : `metis-chief-client: ${operation} failed (${payload.code})`,
    )
    this.name = 'MetisChiefClientError'
    this.code = payload.code
    this.payload = payload
  }
}

export interface MetisChiefClient {
  getState(opts?: ChiefRequestOptions): Promise<ChiefStateResponse>
  getTimeline(
    query?: ChiefTimelineQuery,
    opts?: ChiefRequestOptions,
  ): Promise<ChiefTimelineResponse>
  send(req: ChiefSendRequest, opts?: ChiefRequestOptions): Promise<ChiefSendResponse>
  updateConfig(req: ChiefConfigRequest, opts?: ChiefRequestOptions): Promise<ChiefConfigResponse>
  cancel(req?: ChiefCancelRequest, opts?: ChiefRequestOptions): Promise<ChiefCancelResponse>
  getEvents(query?: ChiefEventsQuery, opts?: ChiefRequestOptions): Promise<ChiefEventsResponse>
  getMemory(opts?: ChiefRequestOptions): Promise<ChiefMemoryGetResponse>
  updateMemory(
    req: ChiefMemoryUpdateRequest,
    opts?: ChiefRequestOptions,
  ): Promise<ChiefMemoryUpdateResponse>
  rollover(req?: ChiefRolloverRequest, opts?: ChiefRequestOptions): Promise<ChiefRolloverResponse>
}

const CHIEF_MEMORY_UPDATE_ACTIONS: ReadonlySet<string> = new Set<
  ChiefMemoryUpdateRequest['action']
>([
  'replace',
  'add_preference',
  'remove_preference',
  'remove_decision',
  'remove_thread',
  'clear_digest',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const truncated = Math.floor(value)
  return truncated > 0 ? truncated : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const truncated = Math.floor(value)
  return truncated >= 0 ? truncated : undefined
}

function appendQuery(basePath: string, params: URLSearchParams): string {
  const qs = params.toString()
  return qs.length > 0 ? `${basePath}?${qs}` : basePath
}

function getInit(opts?: ChiefRequestOptions): RequestInit | undefined {
  return opts?.signal !== undefined ? { signal: opts.signal } : undefined
}

function jsonPostInit(body: unknown, opts?: ChiefRequestOptions): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  }
}

async function fetchJsonGet(
  transport: RuntimeJsonTransport,
  path: string,
  opts?: ChiefRequestOptions,
): Promise<unknown> {
  const init = getInit(opts)
  return init !== undefined ? transport.fetchJson(path, init) : transport.fetchJson(path)
}

function assertChiefOkResponse<T>(raw: unknown, operation: string): T {
  if (!isRecord(raw)) {
    throw new Error(`metis-chief-client: ${operation} returned a non-object response`)
  }
  if (raw.ok === false) {
    const code = nonEmptyString(raw.code) ?? 'CHIEF_ERROR'
    const error = nonEmptyString(raw.error) ?? nonEmptyString(raw.message) ?? 'Request failed'
    const payload: WorkErrorResponse = {
      ...(raw as unknown as WorkErrorResponse),
      ok: false,
      code,
      error,
    }
    throw new MetisChiefClientError(operation, payload)
  }
  return raw as unknown as T
}

function parseHttpErrorPayloadFromMessage(message: string): {
  readonly status?: number
  readonly code?: string
} {
  const statusMatch = /\bHTTP\s+(\d{3})\b/iu.exec(message)
  if (!statusMatch) return {}
  const status = Number.parseInt(statusMatch[1] ?? '', 10)
  const afterStatus = message.slice(statusMatch.index + statusMatch[0].length)
  const jsonStart = afterStatus.indexOf('{')
  if (jsonStart !== -1) {
    const rawSnippet = afterStatus.slice(jsonStart).trim()
    try {
      const parsed: unknown = JSON.parse(rawSnippet)
      if (isRecord(parsed)) {
        return {
          status,
          code: nonEmptyString(parsed.code),
        }
      }
    } catch {
      // Non-JSON or truncated 404 body — treat as uncoded HTTP status.
    }
  }
  return { status }
}

/**
 * Return `true` only when `error` represents an uncoded HTTP 404 (or router-level
 * `code: 'NOT_FOUND'`) from an older server that does not expose `/api/metis/chief/*`.
 * Structured errors (`MetisChiefClientError`, `ERR_NOT_FOUND`, `400`, `409`, `503`, etc.)
 * always return `false`.
 */
export function isLegacyChiefRouteNotFound(error: unknown): boolean {
  if (error instanceof MetisChiefClientError) return false
  if (!isRecord(error) && !(error instanceof Error)) return false

  let status: number | undefined
  let code: string | undefined

  if (isRecord(error)) {
    const rawStatus = error.status ?? error.statusCode
    if (typeof rawStatus === 'number' && Number.isInteger(rawStatus)) {
      status = rawStatus
    }
    code = nonEmptyString(error.code)
  }

  if (error instanceof Error) {
    const parsed = parseHttpErrorPayloadFromMessage(error.message)
    if (status === undefined && parsed.status !== undefined) {
      status = parsed.status
    }
    if (code === undefined && parsed.code !== undefined) {
      code = parsed.code
    }
  }

  if (status !== 404) return false
  return code === undefined || code === 'NOT_FOUND'
}

// ---------------------------------------------------------------------------
// Deterministic Query Path Builders
// ---------------------------------------------------------------------------

export function buildChiefTimelinePath(query?: ChiefTimelineQuery): string {
  const params = new URLSearchParams()
  const beforeSeq = nonNegativeInt(query?.beforeSeq)
  if (beforeSeq !== undefined) params.set('beforeSeq', String(beforeSeq))
  const afterSeq = nonNegativeInt(query?.afterSeq)
  if (afterSeq !== undefined) params.set('afterSeq', String(afterSeq))
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  return appendQuery(METIS_CHIEF_ROUTES.timeline, params)
}

export function buildChiefEventsPath(query?: ChiefEventsQuery): string {
  const params = new URLSearchParams()
  const afterSeq = nonNegativeInt(query?.afterSeq)
  if (afterSeq !== undefined) params.set('afterSeq', String(afterSeq))
  const waitMs = nonNegativeInt(query?.waitMs)
  if (waitMs !== undefined) params.set('waitMs', String(waitMs))
  return appendQuery(METIS_CHIEF_ROUTES.events, params)
}

// ---------------------------------------------------------------------------
// Shared Typed Metis Chief HTTP Client
// ---------------------------------------------------------------------------

/**
 * Create a typed Metis Chief HTTP client over any `RuntimeJsonTransport`
 * (Desktop node RPC handle, CLI local server transport, TUI, or Mobile).
 */
export function createMetisChiefClient(transport: RuntimeJsonTransport): MetisChiefClient {
  return {
    async getState(opts?: ChiefRequestOptions): Promise<ChiefStateResponse> {
      const raw = await fetchJsonGet(transport, METIS_CHIEF_ROUTES.state, opts)
      return assertChiefOkResponse<ChiefStateResponse>(raw, 'getState')
    },

    async getTimeline(
      query?: ChiefTimelineQuery,
      opts?: ChiefRequestOptions,
    ): Promise<ChiefTimelineResponse> {
      const raw = await fetchJsonGet(transport, buildChiefTimelinePath(query), opts)
      return assertChiefOkResponse<ChiefTimelineResponse>(raw, 'getTimeline')
    },

    async send(req: ChiefSendRequest, opts?: ChiefRequestOptions): Promise<ChiefSendResponse> {
      if (typeof req.text !== 'string') {
        throw new Error('metis-chief-client: send requires string text')
      }
      const hasRichInput =
        (Array.isArray(req.contentParts) && req.contentParts.length > 0) ||
        (Array.isArray(req.attachments) && req.attachments.length > 0) ||
        (Array.isArray(req.resourceLinks) && req.resourceLinks.length > 0)
      if (!nonEmptyString(req.text) && !hasRichInput) {
        throw new Error('metis-chief-client: send requires non-empty text or attachments')
      }
      const raw = await transport.fetchJson(METIS_CHIEF_ROUTES.send, jsonPostInit(req, opts))
      return assertChiefOkResponse<ChiefSendResponse>(raw, 'send')
    },

    async updateConfig(
      req: ChiefConfigRequest,
      opts?: ChiefRequestOptions,
    ): Promise<ChiefConfigResponse> {
      const raw = await transport.fetchJson(METIS_CHIEF_ROUTES.config, jsonPostInit(req, opts))
      return assertChiefOkResponse<ChiefConfigResponse>(raw, 'updateConfig')
    },

    async cancel(
      req?: ChiefCancelRequest,
      opts?: ChiefRequestOptions,
    ): Promise<ChiefCancelResponse> {
      const raw = await transport.fetchJson(
        METIS_CHIEF_ROUTES.cancel,
        jsonPostInit(req ?? {}, opts),
      )
      return assertChiefOkResponse<ChiefCancelResponse>(raw, 'cancel')
    },

    async getEvents(
      query?: ChiefEventsQuery,
      opts?: ChiefRequestOptions,
    ): Promise<ChiefEventsResponse> {
      const raw = await fetchJsonGet(transport, buildChiefEventsPath(query), opts)
      return assertChiefOkResponse<ChiefEventsResponse>(raw, 'getEvents')
    },

    async getMemory(opts?: ChiefRequestOptions): Promise<ChiefMemoryGetResponse> {
      const raw = await fetchJsonGet(transport, METIS_CHIEF_ROUTES.memory, opts)
      return assertChiefOkResponse<ChiefMemoryGetResponse>(raw, 'getMemory')
    },

    async updateMemory(
      req: ChiefMemoryUpdateRequest,
      opts?: ChiefRequestOptions,
    ): Promise<ChiefMemoryUpdateResponse> {
      if (typeof req.action !== 'string' || !CHIEF_MEMORY_UPDATE_ACTIONS.has(req.action)) {
        throw new Error(
          `metis-chief-client: updateMemory requires action to be one of ${[...CHIEF_MEMORY_UPDATE_ACTIONS].join(' | ')}`,
        )
      }
      const raw = await transport.fetchJson(METIS_CHIEF_ROUTES.memory, jsonPostInit(req, opts))
      return assertChiefOkResponse<ChiefMemoryUpdateResponse>(raw, 'updateMemory')
    },

    async rollover(
      req?: ChiefRolloverRequest,
      opts?: ChiefRequestOptions,
    ): Promise<ChiefRolloverResponse> {
      const raw = await transport.fetchJson(
        METIS_CHIEF_ROUTES.rollover,
        jsonPostInit(req ?? {}, opts),
      )
      return assertChiefOkResponse<ChiefRolloverResponse>(raw, 'rollover')
    },
  }
}
