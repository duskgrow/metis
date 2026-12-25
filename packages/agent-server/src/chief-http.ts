import {
  METIS_CHIEF_ROUTES,
  type ChiefCancelRequest,
  type ChiefConfigRequest,
  type ChiefEventsQuery,
  type ChiefMemorySnapshot,
  type ChiefMemoryUpdateRequest,
  type ChiefRolloverReason,
  type ChiefRolloverRequest,
  type ChiefSendRequest,
  type ChiefTimelineQuery,
  type ChiefViewportHint,
  type HostPromptDeliveryMode,
} from '@metis/protocol'
import { CHIEF_ROLLOVER_REASONS, WorkKernelError } from '@metis/work-core'
import { ChiefServiceError, type MetisChiefService } from './chief-service.ts'
import { HostRuntimeError } from './host-runtime.ts'

/** Dedicated 2 MiB JSON request body cap for Metis Chief HTTP routes. */
export const MAX_CHIEF_HTTP_BODY_BYTES = 2 * 1024 * 1024

export interface ChiefRouteDef {
  readonly path: string
  readonly methods: readonly string[]
}

/** Exact static route table & allowed methods for Metis Chief (8 routes). */
export const METIS_CHIEF_ROUTE_DEFS: readonly ChiefRouteDef[] = [
  { path: METIS_CHIEF_ROUTES.state, methods: ['GET'] },
  { path: METIS_CHIEF_ROUTES.timeline, methods: ['GET'] },
  { path: METIS_CHIEF_ROUTES.send, methods: ['POST'] },
  { path: METIS_CHIEF_ROUTES.config, methods: ['POST'] },
  { path: METIS_CHIEF_ROUTES.cancel, methods: ['POST'] },
  { path: METIS_CHIEF_ROUTES.events, methods: ['GET'] },
  { path: METIS_CHIEF_ROUTES.memory, methods: ['GET', 'POST'] },
  { path: METIS_CHIEF_ROUTES.rollover, methods: ['POST'] },
]

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseOptionalIntParam(raw: string | null, name: string): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', `Invalid query param '${name}'`)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) {
    throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', `Invalid query param '${name}'`)
  }
  return parsed
}

function parseOptionalObjectArray<T>(raw: unknown, name: string): T[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', `${name} must be an array`)
  }
  for (const entry of raw) {
    if (!isRecord(entry)) {
      throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', `Invalid ${name} entry`)
    }
  }
  return raw as T[]
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declaredLen = request.headers.get('content-length')
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new ChiefServiceError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
  }

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new ChiefServiceError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
    }
    return new TextDecoder().decode(buf)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new ChiefServiceError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonObject(
  request: Request,
  options?: { readonly allowEmpty?: boolean },
): Promise<Record<string, unknown>> {
  const rawText = await readBoundedText(request, MAX_CHIEF_HTTP_BODY_BYTES)
  if (options?.allowEmpty && rawText.trim().length === 0) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'Invalid JSON body')
  }
  if (!isRecord(parsed)) {
    throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'JSON body must be an object')
  }
  return parsed
}

function mapChiefErrorToResponse(error: unknown): Response {
  if (error instanceof ChiefServiceError) {
    return jsonResponse(
      {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      error.status,
    )
  }
  if (error instanceof HostRuntimeError) {
    return jsonResponse(
      {
        ok: false,
        code: error.code,
        error: error.message,
      },
      error.status,
    )
  }
  if (error instanceof WorkKernelError) {
    const status =
      error.code === 'ERR_NOT_FOUND'
        ? 404
        : error.code === 'ERR_CONFLICT'
          ? 409
          : error.code === 'ERR_INVALID_INPUT'
            ? 400
            : 500
    return jsonResponse(
      {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      status,
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  return jsonResponse({ ok: false, code: 'INTERNAL_ERROR', error: message }, 500)
}

function parseViewportHint(raw: unknown): ChiefViewportHint | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (!isRecord(raw)) {
    throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'viewportHint must be an object or null')
  }
  return {
    ...(optStr(raw.hostId) ? { hostId: optStr(raw.hostId) } : {}),
    ...(optStr(raw.workspace) ? { workspace: optStr(raw.workspace) } : {}),
    ...(optStr(raw.path) ? { path: optStr(raw.path) } : {}),
    ...(optStr(raw.branch) ? { branch: optStr(raw.branch) } : {}),
    ...(optStr(raw.sessionId) ? { sessionId: optStr(raw.sessionId) } : {}),
    ...(optStr(raw.sessionTitle) ? { sessionTitle: optStr(raw.sessionTitle) } : {}),
    ...(optStr(raw.workId) ? { workId: optStr(raw.workId) } : {}),
    ...(optStr(raw.workTitle) ? { workTitle: optStr(raw.workTitle) } : {}),
    ...(optStr(raw.activeFile) ? { activeFile: optStr(raw.activeFile) } : {}),
  }
}

/**
 * Create a Fetch API handler serving all 8 exact static routes in `METIS_CHIEF_ROUTES`.
 */
export function createChiefHttpFetchHandler(
  service: MetisChiefService,
): (request: Request) => Promise<Response> {
  const allowedMethodsByPath = new Map<string, ReadonlySet<string>>(
    METIS_CHIEF_ROUTE_DEFS.map((def) => [def.path, new Set(def.methods)]),
  )

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    const allowedMethods = allowedMethodsByPath.get(pathname)
    if (!allowedMethods) {
      return jsonResponse(
        { ok: false, code: 'NOT_FOUND', error: `Unknown Chief route: ${pathname}` },
        404,
      )
    }
    if (!allowedMethods.has(method)) {
      return jsonResponse(
        { ok: false, code: 'METHOD_NOT_ALLOWED', error: `Method ${method} not allowed on ${pathname}` },
        405,
      )
    }

    try {
      if (pathname === METIS_CHIEF_ROUTES.state && method === 'GET') {
        return jsonResponse(await service.getState())
      }

      if (pathname === METIS_CHIEF_ROUTES.timeline && method === 'GET') {
        const query: ChiefTimelineQuery = {
          beforeSeq: parseOptionalIntParam(url.searchParams.get('beforeSeq'), 'beforeSeq'),
          afterSeq: parseOptionalIntParam(url.searchParams.get('afterSeq'), 'afterSeq'),
          limit: parseOptionalIntParam(url.searchParams.get('limit'), 'limit'),
        }
        return jsonResponse(await service.getTimeline(query))
      }

      if (pathname === METIS_CHIEF_ROUTES.send && method === 'POST') {
        const body = await readJsonObject(request)
        if ('cwd' in body || 'workspaceId' in body) {
          throw new ChiefServiceError(
            400,
            'ERR_INVALID_INPUT',
            'Metis Chief operates in a neutral root and does not accept cwd or workspaceId',
          )
        }
        const modeRaw = optStr(body.mode)
        const mode: HostPromptDeliveryMode | undefined =
          modeRaw === 'queue' || modeRaw === 'steer' ? modeRaw : undefined
        const contentParts = parseOptionalObjectArray<
          NonNullable<ChiefSendRequest['contentParts']>[number]
        >(body.contentParts, 'contentParts')
        const attachments = parseOptionalObjectArray<
          NonNullable<ChiefSendRequest['attachments']>[number]
        >(body.attachments, 'attachments')
        const resourceLinks = parseOptionalObjectArray<
          NonNullable<ChiefSendRequest['resourceLinks']>[number]
        >(body.resourceLinks, 'resourceLinks')
        const req: ChiefSendRequest = {
          text: typeof body.text === 'string' ? body.text : '',
          ...(contentParts !== undefined ? { contentParts } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(resourceLinks !== undefined ? { resourceLinks } : {}),
          ...(mode ? { mode } : {}),
          ...(body.viewportHint !== undefined ? { viewportHint: parseViewportHint(body.viewportHint) } : {}),
          ...(optStr(body.idempotencyKey) ? { idempotencyKey: optStr(body.idempotencyKey) } : {}),
        }
        return jsonResponse(await service.send(req))
      }

      if (pathname === METIS_CHIEF_ROUTES.config && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const req: ChiefConfigRequest = {
          ...(body.provider !== undefined ? { provider: optStr(body.provider) } : {}),
          ...(body.model !== undefined ? { model: optStr(body.model) } : {}),
          ...(body.effort !== undefined ? { effort: optStr(body.effort) } : {}),
        }
        return jsonResponse(await service.updateConfig(req))
      }

      if (pathname === METIS_CHIEF_ROUTES.cancel && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const req: ChiefCancelRequest = {
          ...(optStr(body.childSessionId) ? { childSessionId: optStr(body.childSessionId) } : {}),
        }
        return jsonResponse(await service.cancel(req))
      }

      if (pathname === METIS_CHIEF_ROUTES.events && method === 'GET') {
        const query: ChiefEventsQuery = {
          afterSeq: parseOptionalIntParam(url.searchParams.get('afterSeq'), 'afterSeq'),
          waitMs: parseOptionalIntParam(url.searchParams.get('waitMs'), 'waitMs'),
        }
        return jsonResponse(await service.getEvents(query, request.signal))
      }

      if (pathname === METIS_CHIEF_ROUTES.memory && method === 'GET') {
        return jsonResponse(await service.getMemory())
      }

      if (pathname === METIS_CHIEF_ROUTES.memory && method === 'POST') {
        const body = await readJsonObject(request)
        const action = optStr(body.action)
        if (
          action !== 'replace' &&
          action !== 'add_preference' &&
          action !== 'remove_preference' &&
          action !== 'remove_decision' &&
          action !== 'remove_thread' &&
          action !== 'clear_digest'
        ) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'Invalid memory update action')
        }
        if (body.snapshot !== undefined && !isRecord(body.snapshot)) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'snapshot must be an object')
        }
        const req: ChiefMemoryUpdateRequest = {
          action,
          ...(body.snapshot !== undefined
            ? { snapshot: body.snapshot as unknown as ChiefMemorySnapshot }
            : {}),
          ...(typeof body.preference === 'string' ? { preference: body.preference } : {}),
          ...(typeof body.index === 'number' ? { index: body.index } : {}),
        }
        return jsonResponse(await service.updateMemory(req))
      }

      if (pathname === METIS_CHIEF_ROUTES.rollover && method === 'POST') {
        const body = await readJsonObject(request, { allowEmpty: true })
        const rawReason = optStr(body.reason)
        const reason: ChiefRolloverReason =
          rawReason && (CHIEF_ROLLOVER_REASONS as readonly string[]).includes(rawReason)
            ? (rawReason as ChiefRolloverReason)
            : 'manual'
        const req: ChiefRolloverRequest = { reason }
        return jsonResponse(await service.rollover(req.reason))
      }

      return jsonResponse({ ok: false, code: 'NOT_FOUND', error: `Unknown Chief route: ${pathname}` }, 404)
    } catch (error) {
      return mapChiefErrorToResponse(error)
    }
  }
}
