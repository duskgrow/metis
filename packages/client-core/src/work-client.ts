import {
  METIS_WORK_ROUTES,
  METIS_WORKSPACE_FILE_ROUTE,
  WORK_ACTION_TYPES,
  WORK_CAPABILITY_PACK_IDS,
  WORK_DISPATCH_ISOLATION_MODES,
  WORK_DISPATCH_ROLE_IDS,
  WORK_EDGE_SOURCES,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  WORK_TRIAGE_ACTIONS,
  parseCapabilityPackId,
  parseWorkActionType,
  parseWorkDispatchIsolationMode,
  parseWorkDispatchRoleId,
  parseWorkEdgeSource,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkTriageAction,
  type SidecarAskRequest,
  type SidecarAskResponse,
  type SidecarCancelRequest,
  type SidecarCancelResponse,
  type SidecarEventsQuery,
  type SidecarEventsResponse,
  type SidecarPromoteRequest,
  type SidecarPromoteResponse,
  type SidecarThreadDeleteRequest,
  type SidecarThreadDeleteResponse,
  type SidecarThreadDetailResponse,
  type SidecarThreadQuery,
  type SidecarThreadsQuery,
  type SidecarThreadsResponse,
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
  type WorkAutopilotResponse,
  type WorkAutopilotUpdateRequest,
  type WorkBridgeQuery,
  type WorkBridgeResponse,
  type WorkCoordinatorQuery,
  type WorkCoordinatorRequest,
  type WorkCoordinatorResponse,
  type WorkCreateRequest,
  type WorkCreateResponse,
  type WorkDetailResponse,
  type WorkDigestQuery,
  type WorkDigestResponse,
  type WorkDispatchRequest,
  type WorkDispatchResponse,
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
  type WorkLeaseId,
  type WorkLensKind,
  type WorkLensQuery,
  type WorkLensResponse,
  type WorkLifeCheckInRequest,
  type WorkLifeCheckInResponse,
  type WorkListQuery,
  type WorkListResponse,
  type WorkMountRequest,
  type WorkMountResponse,
  type WorkPacksMutateRequest,
  type WorkPacksResponse,
  type WorkRecallQuery,
  type WorkRecallResponse,
  type WorkRunId,
  type WorkSessionBindRequest,
  type WorkSessionBindResponse,
  type WorkStreamQuery,
  type WorkStreamResponse,
  type WorkTriageRequest,
  type WorkTriageResponse,
  type WorkspaceFileWriteRequest,
  type WorkspaceFileWriteResponse,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
} from '@metis/protocol'
import type { RuntimeJsonTransport } from './runtime-client.js'

/** Optional request options accepted by long-poll / cancellable Work HTTP client methods. */
export interface WorkRequestOptions {
  readonly signal?: AbortSignal
}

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
  getBridge(query?: WorkBridgeQuery): Promise<WorkBridgeResponse>
  bindSession(req: WorkSessionBindRequest): Promise<WorkSessionBindResponse>
  getCoordinator(query?: WorkCoordinatorQuery): Promise<WorkCoordinatorResponse>
  setCoordinator(req: WorkCoordinatorRequest): Promise<WorkCoordinatorResponse>
  listPacks(): Promise<WorkPacksResponse>
  mutatePack(req: WorkPacksMutateRequest): Promise<WorkPacksResponse>
  getStream(query?: WorkStreamQuery, opts?: WorkRequestOptions): Promise<WorkStreamResponse>
  dispatch(req: WorkDispatchRequest): Promise<WorkDispatchResponse>
  getAutopilot(opts?: WorkRequestOptions): Promise<WorkAutopilotResponse>
  updateAutopilot(
    req: WorkAutopilotUpdateRequest,
    opts?: WorkRequestOptions,
  ): Promise<WorkAutopilotResponse>
  triage(req: WorkTriageRequest): Promise<WorkTriageResponse>
  listSidecarThreads(query?: SidecarThreadsQuery): Promise<SidecarThreadsResponse>
  getSidecarThread(query: SidecarThreadQuery | string): Promise<SidecarThreadDetailResponse>
  deleteSidecarThread(
    query: SidecarThreadDeleteRequest | string,
  ): Promise<SidecarThreadDeleteResponse>
  askSidecar(req: SidecarAskRequest, opts?: WorkRequestOptions): Promise<SidecarAskResponse>
  cancelSidecar(req: SidecarCancelRequest): Promise<SidecarCancelResponse>
  getSidecarEvents(
    query?: SidecarEventsQuery,
    opts?: WorkRequestOptions,
  ): Promise<SidecarEventsResponse>
  promoteSidecar(req: SidecarPromoteRequest): Promise<SidecarPromoteResponse>
  writeWorkspaceFile(req: WorkspaceFileWriteRequest): Promise<WorkspaceFileWriteResponse>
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

function jsonPostInit(body: unknown, opts?: WorkRequestOptions): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  }
}

function getInit(opts?: WorkRequestOptions): RequestInit | undefined {
  return opts?.signal !== undefined ? { signal: opts.signal } : undefined
}

function jsonPutInit(body: unknown): RequestInit {
  return {
    method: 'PUT',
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
  if (typeof query !== 'string') {
    if (query.includeContextPreview === true) {
      params.set('includeContextPreview', '1')
    }
    const previewRoleId = nonEmptyString(query.previewRoleId)
    if (previewRoleId) {
      params.set('previewRoleId', previewRoleId)
    }
  }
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
  const offset = nonNegativeInt(query.offset)
  if (offset !== undefined) params.set('offset', String(offset))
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

export function buildWorkBridgePath(query?: WorkBridgeQuery): string {
  const params = new URLSearchParams()
  const projectKey = nonEmptyString(query?.projectKey ?? query?.project)
  if (projectKey) params.set('project', projectKey)
  if (query?.includeTerminal === true) params.set('includeTerminal', '1')
  return appendQuery(METIS_WORK_ROUTES.bridge, params)
}

export function buildWorkCoordinatorPath(query?: WorkCoordinatorQuery): string {
  const params = new URLSearchParams()
  const scopeKey = nonEmptyString(query?.scopeKey)
  if (scopeKey) params.set('scopeKey', scopeKey)
  return appendQuery(METIS_WORK_ROUTES.coordinator, params)
}

export function buildWorkStreamPath(query?: WorkStreamQuery): string {
  const params = new URLSearchParams()
  const afterSeq = nonNegativeInt(query?.afterSeq)
  if (afterSeq !== undefined) params.set('afterSeq', String(afterSeq))
  const waitMs = nonNegativeInt(query?.waitMs)
  if (waitMs !== undefined) params.set('waitMs', String(waitMs))
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  const projectKey = nonEmptyString(query?.projectKey)
  if (projectKey) params.set('projectKey', projectKey)
  return appendQuery(METIS_WORK_ROUTES.stream, params)
}

export function buildSidecarThreadsPath(query?: SidecarThreadsQuery): string {
  const params = new URLSearchParams()
  const limit = positiveInt(query?.limit)
  if (limit !== undefined) params.set('limit', String(limit))
  if (typeof query?.includePromoted === 'boolean') {
    params.set('includePromoted', query.includePromoted ? '1' : '0')
  }
  return appendQuery(METIS_WORK_ROUTES.sidecarThreads, params)
}

export function buildSidecarThreadPath(
  query: SidecarThreadQuery | SidecarThreadDeleteRequest | string,
  operation = 'getSidecarThread',
): string {
  const id = requireNonEmptyField(
    typeof query === 'string' ? query : (query.id ?? query.threadId),
    'id',
    operation,
  )
  const params = new URLSearchParams()
  params.set('id', id)
  if (typeof query !== 'string' && 'limit' in query) {
    const limit = positiveInt(query.limit)
    if (limit !== undefined) params.set('limit', String(limit))
  }
  return appendQuery(METIS_WORK_ROUTES.sidecarThread, params)
}

export function buildSidecarEventsPath(query?: SidecarEventsQuery): string {
  const params = new URLSearchParams()
  const threadId = nonEmptyString(query?.threadId)
  if (threadId) params.set('threadId', threadId)
  const turnId = nonEmptyString(query?.turnId)
  if (turnId) params.set('turnId', turnId)
  const afterSeq = nonNegativeInt(query?.afterSeq)
  if (afterSeq !== undefined) params.set('afterSeq', String(afterSeq))
  const waitMs = nonNegativeInt(query?.waitMs)
  if (waitMs !== undefined) params.set('waitMs', String(waitMs))
  return appendQuery(METIS_WORK_ROUTES.sidecarEvents, params)
}

/**
 * Safely write a workspace text file in-place via `PUT /api/metis/workspace-file`
 * with optional optimistic concurrency checks (`expectedMtimeMs` / `expectedSha256`).
 */
export async function writeWorkspaceFile(
  transport: RuntimeJsonTransport,
  req: WorkspaceFileWriteRequest,
): Promise<WorkspaceFileWriteResponse> {
  const cwd = requireNonEmptyField(req.cwd, 'cwd', 'writeWorkspaceFile')
  const path = requireNonEmptyField(req.path, 'path', 'writeWorkspaceFile')
  if (typeof req.content !== 'string') {
    throw new Error('metis-work-client: writeWorkspaceFile requires string content')
  }
  const payload: WorkspaceFileWriteRequest = {
    cwd,
    path,
    content: req.content,
    ...(req.expectedMtimeMs !== undefined ? { expectedMtimeMs: req.expectedMtimeMs } : {}),
    ...(req.expectedSha256 !== undefined ? { expectedSha256: req.expectedSha256 } : {}),
  }
  const raw = await transport.fetchJson(METIS_WORKSPACE_FILE_ROUTE, jsonPutInit(payload))
  return assertWorkOkResponse<WorkspaceFileWriteResponse>(raw, 'writeWorkspaceFile')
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
      const rawAction = requireNonEmptyField(req.action, 'action', 'performAction')
      const action = parseWorkActionType(rawAction)
      if (!action) {
        throw new Error(
          `metis-work-client: performAction requires action to be one of ${WORK_ACTION_TYPES.join(' | ')}`,
        )
      }
      const rawWorkId = nonEmptyString(req.workId ?? req.id) as WorkId | undefined
      const isStandalonePromote =
        action === 'promote_artifact' &&
        !rawWorkId &&
        Boolean(nonEmptyString(req.sessionId) && nonEmptyString(req.sessionArtifactId))
      const workId = isStandalonePromote
        ? undefined
        : (requireNonEmptyField(rawWorkId, 'workId', 'performAction') as WorkId)
      const { criterion: rawCriterion, dispatchFollowup, ...rest } = req
      const criterion = nonEmptyString(rawCriterion)
      const payload: WorkActionRequest = {
        ...rest,
        ...(workId ? { workId } : {}),
        action,
        ...(criterion !== undefined ? { criterion } : {}),
        ...(typeof dispatchFollowup === 'boolean' ? { dispatchFollowup } : {}),
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.action,
        jsonPostInit(payload),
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
      let source = req.source
      if (source !== undefined) {
        const parsed = parseWorkEdgeSource(source)
        if (!parsed) {
          throw new Error(
            `metis-work-client: mutateEdge requires source to be one of ${WORK_EDGE_SOURCES.join(' | ')}`,
          )
        }
        source = parsed
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.edges,
        jsonPostInit(source !== undefined ? { ...req, source } : req),
      )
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

    async getBridge(query?: WorkBridgeQuery): Promise<WorkBridgeResponse> {
      const raw = await transport.fetchJson(buildWorkBridgePath(query))
      return assertWorkOkResponse<WorkBridgeResponse>(raw, 'getBridge')
    },

    async bindSession(req: WorkSessionBindRequest): Promise<WorkSessionBindResponse> {
      if (req.action !== 'bind' && req.action !== 'unbind') {
        throw new Error("metis-work-client: bindSession requires action 'bind' or 'unbind'")
      }
      const sessionId = requireNonEmptyField(req.sessionId, 'sessionId', 'bindSession')
      if (req.action === 'bind') {
        const workId = requireNonEmptyField(req.workId, 'workId', 'bindSession') as WorkId
        const raw = await transport.fetchJson(
          METIS_WORK_ROUTES.bind,
          jsonPostInit({ ...req, action: 'bind', sessionId, workId }),
        )
        return assertWorkOkResponse<WorkSessionBindResponse>(raw, 'bindSession')
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.bind,
        jsonPostInit({ ...req, action: 'unbind', sessionId }),
      )
      return assertWorkOkResponse<WorkSessionBindResponse>(raw, 'bindSession')
    },

    async getCoordinator(query?: WorkCoordinatorQuery): Promise<WorkCoordinatorResponse> {
      const raw = await transport.fetchJson(buildWorkCoordinatorPath(query))
      return assertWorkOkResponse<WorkCoordinatorResponse>(raw, 'getCoordinator')
    },

    async setCoordinator(req: WorkCoordinatorRequest): Promise<WorkCoordinatorResponse> {
      const scopeKey = requireNonEmptyField(req.scopeKey, 'scopeKey', 'setCoordinator')
      const sessionId = requireNonEmptyField(req.sessionId, 'sessionId', 'setCoordinator')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.coordinator,
        jsonPostInit({ ...req, scopeKey, sessionId }),
      )
      return assertWorkOkResponse<WorkCoordinatorResponse>(raw, 'setCoordinator')
    },

    async listPacks(): Promise<WorkPacksResponse> {
      const raw = await transport.fetchJson(METIS_WORK_ROUTES.packs)
      return assertWorkOkResponse<WorkPacksResponse>(raw, 'listPacks')
    },

    async mutatePack(req: WorkPacksMutateRequest): Promise<WorkPacksResponse> {
      if (req.action !== 'install' && req.action !== 'uninstall') {
        throw new Error("metis-work-client: mutatePack requires action 'install' or 'uninstall'")
      }
      const rawPackId = requireNonEmptyField(req.packId, 'packId', 'mutatePack')
      const packId = parseCapabilityPackId(rawPackId)
      if (!packId) {
        throw new Error(
          `metis-work-client: mutatePack requires packId to be one of ${WORK_CAPABILITY_PACK_IDS.join(' | ')}`,
        )
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.packs,
        jsonPostInit({ action: req.action, packId }),
      )
      return assertWorkOkResponse<WorkPacksResponse>(raw, 'mutatePack')
    },

    async getStream(
      query?: WorkStreamQuery,
      opts?: WorkRequestOptions,
    ): Promise<WorkStreamResponse> {
      const path = buildWorkStreamPath(query)
      const init = getInit(opts)
      const raw =
        init !== undefined ? await transport.fetchJson(path, init) : await transport.fetchJson(path)
      return assertWorkOkResponse<WorkStreamResponse>(raw, 'getStream')
    },

    async dispatch(req: WorkDispatchRequest): Promise<WorkDispatchResponse> {
      const title = requireNonEmptyField(req.title, 'title', 'dispatch')
      const workId = nonEmptyString(req.workId)
      const cwd =
        workId !== undefined
          ? nonEmptyString(req.cwd)
          : requireNonEmptyField(req.cwd, 'cwd', 'dispatch')
      const handoffFromSessionId = nonEmptyString(req.handoffFromSessionId)
      const handoffSummary = nonEmptyString(req.handoffSummary)
      let roleId = req.roleId
      if (roleId !== undefined) {
        const parsed = parseWorkDispatchRoleId(roleId)
        if (!parsed) {
          throw new Error(
            `metis-work-client: dispatch requires roleId to be one of ${WORK_DISPATCH_ROLE_IDS.join(' | ')}`,
          )
        }
        roleId = parsed
      }
      let isolation = req.isolation
      if (isolation !== undefined) {
        const parsed = parseWorkDispatchIsolationMode(isolation)
        if (!parsed) {
          throw new Error(
            `metis-work-client: dispatch requires isolation to be one of ${WORK_DISPATCH_ISOLATION_MODES.join(' | ')}`,
          )
        }
        isolation = parsed
      }
      const {
        cwd: _ignoredCwd,
        handoffFromSessionId: _ignoredHandoffSession,
        handoffSummary: _ignoredHandoffSummary,
        ...rest
      } = req
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.dispatch,
        jsonPostInit({
          ...rest,
          title,
          ...(workId !== undefined ? { workId } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(handoffFromSessionId !== undefined ? { handoffFromSessionId } : {}),
          ...(handoffSummary !== undefined ? { handoffSummary } : {}),
          ...(roleId !== undefined ? { roleId } : {}),
          ...(isolation !== undefined ? { isolation } : {}),
        }),
      )
      return assertWorkOkResponse<WorkDispatchResponse>(raw, 'dispatch')
    },

    async getAutopilot(opts?: WorkRequestOptions): Promise<WorkAutopilotResponse> {
      const init = getInit(opts)
      const raw =
        init !== undefined
          ? await transport.fetchJson(METIS_WORK_ROUTES.autopilot, init)
          : await transport.fetchJson(METIS_WORK_ROUTES.autopilot)
      return assertWorkOkResponse<WorkAutopilotResponse>(raw, 'getAutopilot')
    },

    async updateAutopilot(
      req: WorkAutopilotUpdateRequest,
      opts?: WorkRequestOptions,
    ): Promise<WorkAutopilotResponse> {
      if (typeof req.paused !== 'boolean') {
        throw new Error('metis-work-client: updateAutopilot requires boolean paused')
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.autopilot,
        jsonPostInit({ ...req, paused: req.paused }, opts),
      )
      return assertWorkOkResponse<WorkAutopilotResponse>(raw, 'updateAutopilot')
    },

    async triage(req: WorkTriageRequest): Promise<WorkTriageResponse> {
      const workId = requireNonEmptyField(req.workId ?? req.id, 'workId', 'triage') as WorkId
      const rawAction = requireNonEmptyField(req.action, 'action', 'triage')
      const action = parseWorkTriageAction(rawAction)
      if (!action) {
        throw new Error(
          `metis-work-client: triage requires action to be one of ${WORK_TRIAGE_ACTIONS.join(' | ')}`,
        )
      }
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.triage,
        jsonPostInit({ ...req, workId, action }),
      )
      return assertWorkOkResponse<WorkTriageResponse>(raw, 'triage')
    },

    async listSidecarThreads(query?: SidecarThreadsQuery): Promise<SidecarThreadsResponse> {
      const raw = await transport.fetchJson(buildSidecarThreadsPath(query))
      return assertWorkOkResponse<SidecarThreadsResponse>(raw, 'listSidecarThreads')
    },

    async getSidecarThread(
      query: SidecarThreadQuery | string,
    ): Promise<SidecarThreadDetailResponse> {
      const raw = await transport.fetchJson(buildSidecarThreadPath(query, 'getSidecarThread'))
      return assertWorkOkResponse<SidecarThreadDetailResponse>(raw, 'getSidecarThread')
    },

    async deleteSidecarThread(
      query: SidecarThreadDeleteRequest | string,
    ): Promise<SidecarThreadDeleteResponse> {
      const raw = await transport.fetchJson(
        buildSidecarThreadPath(query, 'deleteSidecarThread'),
        { method: 'DELETE' },
      )
      return assertWorkOkResponse<SidecarThreadDeleteResponse>(raw, 'deleteSidecarThread')
    },

    async askSidecar(
      req: SidecarAskRequest,
      opts?: WorkRequestOptions,
    ): Promise<SidecarAskResponse> {
      const question = requireNonEmptyField(req.question, 'question', 'askSidecar')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.sidecarAsk,
        jsonPostInit({ ...req, question }, opts),
      )
      return assertWorkOkResponse<SidecarAskResponse>(raw, 'askSidecar')
    },

    async cancelSidecar(req: SidecarCancelRequest): Promise<SidecarCancelResponse> {
      const threadId = requireNonEmptyField(req.threadId, 'threadId', 'cancelSidecar')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.sidecarCancel,
        jsonPostInit({ ...req, threadId }),
      )
      return assertWorkOkResponse<SidecarCancelResponse>(raw, 'cancelSidecar')
    },

    async getSidecarEvents(
      query?: SidecarEventsQuery,
      opts?: WorkRequestOptions,
    ): Promise<SidecarEventsResponse> {
      const path = buildSidecarEventsPath(query)
      const init = getInit(opts)
      const raw =
        init !== undefined ? await transport.fetchJson(path, init) : await transport.fetchJson(path)
      return assertWorkOkResponse<SidecarEventsResponse>(raw, 'getSidecarEvents')
    },

    async promoteSidecar(req: SidecarPromoteRequest): Promise<SidecarPromoteResponse> {
      const threadId = requireNonEmptyField(req.threadId, 'threadId', 'promoteSidecar')
      const raw = await transport.fetchJson(
        METIS_WORK_ROUTES.sidecarPromote,
        jsonPostInit({ ...req, threadId }),
      )
      return assertWorkOkResponse<SidecarPromoteResponse>(raw, 'promoteSidecar')
    },

    async writeWorkspaceFile(req: WorkspaceFileWriteRequest): Promise<WorkspaceFileWriteResponse> {
      return writeWorkspaceFile(transport, req)
    },
  }
}

export type { WorkArtifactId, WorkId, WorkLeaseId, WorkRunId }
