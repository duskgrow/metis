import {
  METIS_WORK_ROUTES,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  type WorkActionRequest,
  type WorkActionResponse,
  type WorkArtifactId,
  type WorkArtifactReadQuery,
  type WorkArtifactReadResponse,
  type WorkAskPromoteRequest,
  type WorkAskPromoteResponse,
  type WorkAskRequest,
  type WorkAskResponse,
  type WorkAskStatusQuery,
  type WorkAskStatusResponse,
  type WorkCreateRequest,
  type WorkCreateResponse,
  type WorkDetailResponse,
  type WorkDigestQuery,
  type WorkDigestResponse,
  type WorkEdgeMutateRequest,
  type WorkEdgeMutateResponse,
  type WorkErrorResponse,
  type WorkEventsQuery,
  type WorkEventsResponse,
  type WorkEvolveRequest,
  type WorkEvolveResponse,
  type WorkGraphQuery,
  type WorkGraphResponse,
  type WorkHygieneRequest,
  type WorkHygieneResponse,
  type WorkId,
  type WorkItemQuery,
  type WorkLensKind,
  type WorkLensQuery,
  type WorkLensResponse,
  type WorkLifeCheckInRequest,
  type WorkLifeCheckInResponse,
  type WorkListQuery,
  type WorkListResponse,
  type WorkMountRequest,
  type WorkMountResponse,
  type WorkRecallQuery,
  type WorkRecallResponse,
  type WorkRunId,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
} from '@metis/protocol'
import type { RuntimeJsonTransport } from './runtime-client.js'

/** Typed error thrown when a Metis Work HTTP endpoint returns `{ ok: false, ... }`. */
export class MetisWorkClientError extends Error {
  readonly code: string
  readonly payload: WorkErrorResponse

  constructor(operation: string, payload: WorkErrorResponse) {
    const detail = payload.error.trim()
    super(
      detail.length > 0
        ? `metis-work-client: ${operation} failed (${payload.code}): ${detail}`
        : `metis-work-client: ${operation} failed (${payload.code})`,
    )
    this.name = 'MetisWorkClientError'
    this.code = payload.code
    this.payload = payload
  }
}

export interface MetisWorkClient {
  getDigest(query?: WorkDigestQuery): Promise<WorkDigestResponse>
  listItems(query?: WorkListQuery): Promise<WorkListResponse>
  getItem(query: WorkItemQuery | WorkId): Promise<WorkDetailResponse>
  createItem(req: WorkCreateRequest): Promise<WorkCreateResponse>
  updateItem(req: WorkUpdateRequest): Promise<WorkUpdateResponse>
  performAction(req: WorkActionRequest): Promise<WorkActionResponse>
  getGraph(query?: WorkGraphQuery): Promise<WorkGraphResponse>
  mutateEdge(req: WorkEdgeMutateRequest): Promise<WorkEdgeMutateResponse>
  readArtifact(query: WorkArtifactReadQuery): Promise<WorkArtifactReadResponse>
  listEvents(query?: WorkEventsQuery): Promise<WorkEventsResponse>
  askWork(req: WorkAskRequest): Promise<WorkAskResponse>
  getAskStatus(query: WorkAskStatusQuery | WorkRunId): Promise<WorkAskStatusResponse>
  promoteAsk(req: WorkAskPromoteRequest): Promise<WorkAskPromoteResponse>
  runHygiene(req?: WorkHygieneRequest): Promise<WorkHygieneResponse>
  mutateMount(req: WorkMountRequest): Promise<WorkMountResponse>
  recall(query: WorkRecallQuery): Promise<WorkRecallResponse>
  getLens(
    query: 'learning' | (WorkLensQuery & { readonly kind: 'learning' }),
  ): Promise<Extract<WorkLensResponse, { readonly kind: 'learning' }>>
  getLens(
    query: 'life' | (WorkLensQuery & { readonly kind: 'life' }),
  ): Promise<Extract<WorkLensResponse, { readonly kind: 'life' }>>
  getLens(
    query: 'evolution' | (WorkLensQuery & { readonly kind: 'evolution' }),
  ): Promise<Extract<WorkLensResponse, { readonly kind: 'evolution' }>>
  getLens(query: WorkLensQuery | WorkLensKind): Promise<WorkLensResponse>
  recordLifeCheckIn(req: WorkLifeCheckInRequest): Promise<WorkLifeCheckInResponse>
  evolve(req?: WorkEvolveRequest): Promise<WorkEvolveResponse>
}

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

function requireNonEmptyField(value: unknown, field: string, operation: string): string {
  const normalized = nonEmptyString(value)
  if (!normalized) {
    throw new Error(`metis-work-client: ${operation} requires a non-empty ${field}`)
  }
  return normalized
}

function appendQuery(basePath: string, params: URLSearchParams): string {
  const qs = params.toString()
  return qs.length > 0 ? `${basePath}?${qs}` : basePath
}

function jsonPostInit(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function assertWorkOkResponse<T>(raw: unknown, operation: string): T {
  if (!isRecord(raw)) {
    throw new Error(`metis-work-client: ${operation} returned a non-object response`)
  }
  if (raw.ok === false) {
    const code = nonEmptyString(raw.code) ?? 'WORK_ERROR'
    const error = nonEmptyString(raw.error) ?? nonEmptyString(raw.message) ?? 'Request failed'
    const payload: WorkErrorResponse = {
      ...(raw as unknown as WorkErrorResponse),
      ok: false,
      code,
      error,
    }
    throw new MetisWorkClientError(operation, payload)
  }
  return raw as unknown as T
}

// ---------------------------------------------------------------------------
// Deterministic Query Path Builders
// ---------------------------------------------------------------------------

export function buildWorkDigestPath(query?: WorkDigestQuery): string {
  const params = new URLSearchParams()
  const projectKey = nonEmptyString(query?.projectKey ?? query?.project)
  if (projectKey) params.set('project', projectKey)
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  return appendQuery(METIS_WORK_ROUTES.digest, params)
}

export function buildWorkItemsPath(query?: WorkListQuery): string {
  const params = new URLSearchParams()
  if (query?.status !== undefined) {
    const statuses = Array.isArray(query.status) ? query.status : [query.status]
    const cleaned = statuses
      .map((s) => nonEmptyString(s))
      .filter((s): s is string => s !== undefined)
    if (cleaned.length > 0) {
      params.set('status', cleaned.join(','))
    }
  }
  const projectKey = nonEmptyString(query?.projectKey ?? query?.project)
  if (projectKey) params.set('projectKey', projectKey)
  const cadence = nonEmptyString(query?.cadence)
  if (cadence) params.set('cadence', cadence)
  const lens = nonEmptyString(query?.lens)
  if (lens) params.set('lens', lens)
  if (typeof query?.stale === 'boolean') {
    params.set('stale', query.stale ? '1' : '0')
  }
  const q = nonEmptyString(query?.q)
  if (q) params.set('q', q)
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  if (typeof query?.includeCards === 'boolean') {
    params.set('includeCards', query.includeCards ? '1' : '0')
  }
  return appendQuery(METIS_WORK_ROUTES.items, params)
}

export function buildWorkItemPath(query: WorkItemQuery | WorkId): string {
  const id = requireNonEmptyField(
    typeof query === 'string' ? query : (query.id ?? query.workId),
    'id',
    'getItem',
  )
  const params = new URLSearchParams()
  params.set('id', id)
  return appendQuery(METIS_WORK_ROUTES.item, params)
}

export function buildWorkGraphPath(query?: WorkGraphQuery): string {
  const params = new URLSearchParams()
  const workId = nonEmptyString(query?.workId)
  if (workId) params.set('workId', workId)
  const projectKey = nonEmptyString(query?.projectKey ?? query?.project)
  if (projectKey) params.set('project', projectKey)
  if (query?.includeTerminal === true) params.set('includeTerminal', '1')
  if (query?.direction === 'LR' || query?.direction === 'TD') {
    params.set('direction', query.direction)
  }
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  return appendQuery(METIS_WORK_ROUTES.graph, params)
}

export function buildWorkArtifactPath(query: WorkArtifactReadQuery): string {
  const id = requireNonEmptyField(query.id ?? query.artifactId, 'id', 'readArtifact')
  const params = new URLSearchParams()
  params.set('id', id)
  const layer = nonEmptyString(query.layer)
  if (layer) params.set('layer', layer)
  const maxBytes = positiveInt(query.maxBytes)
  if (maxBytes !== undefined) params.set('maxBytes', String(maxBytes))
  return appendQuery(METIS_WORK_ROUTES.artifact, params)
}

export function buildWorkEventsPath(query?: WorkEventsQuery): string {
  const params = new URLSearchParams()
  const workId = nonEmptyString(query?.workId)
  if (workId) params.set('workId', workId)
  const runId = nonEmptyString(query?.runId)
  if (runId) params.set('runId', runId)
  const type = nonEmptyString(query?.type)
  if (type) params.set('type', type)
  const afterSeq = nonNegativeInt(query?.afterSeq)
  if (afterSeq !== undefined) params.set('afterSeq', String(afterSeq))
  if (query?.order === 'asc' || query?.order === 'desc') {
    params.set('order', query.order)
  }
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  return appendQuery(METIS_WORK_ROUTES.events, params)
}

export function buildWorkAskStatusPath(query: WorkAskStatusQuery | WorkRunId): string {
  const runId = requireNonEmptyField(
    typeof query === 'string' ? query : query.runId,
    'runId',
    'getAskStatus',
  )
  const params = new URLSearchParams()
  params.set('runId', runId)
  return appendQuery(METIS_WORK_ROUTES.askStatus, params)
}

export function buildWorkRecallPath(query: WorkRecallQuery): string {
  const q = requireNonEmptyField(query.q, 'q', 'recall')
  const params = new URLSearchParams()
  params.set('q', q)
  const workId = nonEmptyString(query.workId)
  if (workId) params.set('workId', workId)
  const projectKey = nonEmptyString(query.projectKey ?? query.project)
  if (projectKey) params.set('project', projectKey)
  if (Array.isArray(query.kinds) && query.kinds.length > 0) {
    const cleaned = query.kinds
      .map((k) => nonEmptyString(k))
      .filter((k): k is string => k !== undefined)
    if (cleaned.length > 0) params.set('kinds', cleaned.join(','))
  }
  if (query.all === true || query.onlyFresh === false) {
    params.set('onlyFresh', '0')
  } else if (query.onlyFresh === true) {
    params.set('onlyFresh', '1')
  }
  if (typeof query.includeWorks === 'boolean') {
    params.set('includeWorks', query.includeWorks ? '1' : '0')
  }
  const limit = positiveInt(query.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  return appendQuery(METIS_WORK_ROUTES.recall, params)
}

export function buildWorkLensPath(query: WorkLensQuery | WorkLensKind): string {
  const rawKind = typeof query === 'string' ? query : query.kind
  const nonEmptyKind = requireNonEmptyField(rawKind, 'kind', 'getLens')
  const kind = parseWorkLensKind(nonEmptyKind)
  if (!kind) {
    throw new Error(
      `metis-work-client: getLens requires kind to be one of ${WORK_LENS_KINDS.join(' | ')}`,
    )
  }
  const params = new URLSearchParams()
  params.set('kind', kind)
  if (typeof query !== 'string') {
    const windowDays = positiveInt(query.windowDays)
    if (windowDays !== undefined) params.set('windowDays', String(windowDays))
    const minOccurrences = positiveInt(query.minOccurrences)
    if (minOccurrences !== undefined) params.set('minOccurrences', String(minOccurrences))
  }
  return appendQuery(METIS_WORK_ROUTES.lens, params)
}

// ---------------------------------------------------------------------------
// Shared Typed Metis Work HTTP Client
// ---------------------------------------------------------------------------

/**
 * Create a typed Metis Work OS HTTP client over any `RuntimeJsonTransport`
 * (Desktop node RPC handle, CLI local server transport, TUI, or Mobile).
 */
export function createMetisWorkClient(transport: RuntimeJsonTransport): MetisWorkClient {
  return {
    async getDigest(query?: WorkDigestQuery): Promise<WorkDigestResponse> {
      const raw = await transport.fetchJson(buildWorkDigestPath(query))
      return assertWorkOkResponse<WorkDigestResponse>(raw, 'getDigest')
    },

    async listItems(query?: WorkListQuery): Promise<WorkListResponse> {
      const raw = await transport.fetchJson(buildWorkItemsPath(query))
      return assertWorkOkResponse<WorkListResponse>(raw, 'listItems')
    },

    async getItem(query: WorkItemQuery | WorkId): Promise<WorkDetailResponse> {
      const raw = await transport.fetchJson(buildWorkItemPath(query))
      return assertWorkOkResponse<WorkDetailResponse>(raw, 'getItem')
    },

    async createItem(req: WorkCreateRequest): Promise<WorkCreateResponse> {
      requireNonEmptyField(req.title, 'title', 'createItem')
      const raw = await transport.fetchJson(METIS_WORK_ROUTES.items, jsonPostInit(req))
      return assertWorkOkResponse<WorkCreateResponse>(raw, 'createItem')
    },

    async updateItem(req: WorkUpdateRequest): Promise<WorkUpdateResponse> {
      const workId = requireNonEmptyField(req.workId ?? req.id, 'workId', 'updateItem') as WorkId
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.itemUpdate,
        jsonPostInit({ ...req, workId }),
      )
      return assertWorkOkResponse<WorkUpdateResponse>(raw, 'updateItem')
    },

    async performAction(req: WorkActionRequest): Promise<WorkActionResponse> {
      const workId = requireNonEmptyField(req.workId ?? req.id, 'workId', 'performAction') as WorkId
      requireNonEmptyField(req.action, 'action', 'performAction')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.action,
        jsonPostInit({ ...req, workId }),
      )
      return assertWorkOkResponse<WorkActionResponse>(raw, 'performAction')
    },

    async getGraph(query?: WorkGraphQuery): Promise<WorkGraphResponse> {
      const raw = await transport.fetchJson(buildWorkGraphPath(query))
      return assertWorkOkResponse<WorkGraphResponse>(raw, 'getGraph')
    },

    async mutateEdge(req: WorkEdgeMutateRequest): Promise<WorkEdgeMutateResponse> {
      requireNonEmptyField(req.fromId, 'fromId', 'mutateEdge')
      requireNonEmptyField(req.toId, 'toId', 'mutateEdge')
      requireNonEmptyField(req.kind, 'kind', 'mutateEdge')
      const raw = await transport.fetchJson(METIS_WORK_ROUTES.edges, jsonPostInit(req))
      return assertWorkOkResponse<WorkEdgeMutateResponse>(raw, 'mutateEdge')
    },

    async readArtifact(query: WorkArtifactReadQuery): Promise<WorkArtifactReadResponse> {
      const raw = await transport.fetchJson(buildWorkArtifactPath(query))
      return assertWorkOkResponse<WorkArtifactReadResponse>(raw, 'readArtifact')
    },

    async listEvents(query?: WorkEventsQuery): Promise<WorkEventsResponse> {
      const raw = await transport.fetchJson(buildWorkEventsPath(query))
      return assertWorkOkResponse<WorkEventsResponse>(raw, 'listEvents')
    },

    async askWork(req: WorkAskRequest): Promise<WorkAskResponse> {
      const workId = requireNonEmptyField(req.workId ?? req.id, 'workId', 'askWork') as WorkId
      requireNonEmptyField(req.question, 'question', 'askWork')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.ask,
        jsonPostInit({ ...req, workId }),
      )
      return assertWorkOkResponse<WorkAskResponse>(raw, 'askWork')
    },

    async getAskStatus(query: WorkAskStatusQuery | WorkRunId): Promise<WorkAskStatusResponse> {
      const raw = await transport.fetchJson(buildWorkAskStatusPath(query))
      return assertWorkOkResponse<WorkAskStatusResponse>(raw, 'getAskStatus')
    },

    async promoteAsk(req: WorkAskPromoteRequest): Promise<WorkAskPromoteResponse> {
      const workId = requireNonEmptyField(req.workId ?? req.id, 'workId', 'promoteAsk') as WorkId
      requireNonEmptyField(req.title, 'title', 'promoteAsk')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.askPromote,
        jsonPostInit({ ...req, workId }),
      )
      return assertWorkOkResponse<WorkAskPromoteResponse>(raw, 'promoteAsk')
    },

    async runHygiene(req?: WorkHygieneRequest): Promise<WorkHygieneResponse> {
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.hygiene,
        jsonPostInit(req ?? {}),
      )
      return assertWorkOkResponse<WorkHygieneResponse>(raw, 'runHygiene')
    },

    async mutateMount(req: WorkMountRequest): Promise<WorkMountResponse> {
      const workId = requireNonEmptyField(req.workId ?? req.id, 'workId', 'mutateMount') as WorkId
      requireNonEmptyField(req.op, 'op', 'mutateMount')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.mount,
        jsonPostInit({ ...req, workId }),
      )
      return assertWorkOkResponse<WorkMountResponse>(raw, 'mutateMount')
    },

    async recall(query: WorkRecallQuery): Promise<WorkRecallResponse> {
      const raw = await transport.fetchJson(buildWorkRecallPath(query))
      return assertWorkOkResponse<WorkRecallResponse>(raw, 'recall')
    },

    getLens: (async (query: WorkLensQuery | WorkLensKind): Promise<WorkLensResponse> => {
      const raw = await transport.fetchJson(buildWorkLensPath(query))
      return assertWorkOkResponse<WorkLensResponse>(raw, 'getLens')
    }) as MetisWorkClient['getLens'],

    async recordLifeCheckIn(req: WorkLifeCheckInRequest): Promise<WorkLifeCheckInResponse> {
      const workId = requireNonEmptyField(
        req.workId ?? req.id,
        'workId',
        'recordLifeCheckIn',
      ) as WorkId
      const rawOutcome = requireNonEmptyField(req.outcome, 'outcome', 'recordLifeCheckIn')
      const outcome = parseWorkLifeCheckInOutcome(rawOutcome)
      if (!outcome) {
        throw new Error(
          `metis-work-client: recordLifeCheckIn requires outcome to be one of ${WORK_LIFE_CHECKIN_OUTCOMES.join(' | ')}`,
        )
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.checkin,
        jsonPostInit({ ...req, workId, outcome }),
      )
      return assertWorkOkResponse<WorkLifeCheckInResponse>(raw, 'recordLifeCheckIn')
    },

    async evolve(req?: WorkEvolveRequest): Promise<WorkEvolveResponse> {
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.evolve,
        jsonPostInit(req ?? {}),
      )
      return assertWorkOkResponse<WorkEvolveResponse>(raw, 'evolve')
    },
  }
}

export type { WorkArtifactId, WorkId, WorkRunId }
