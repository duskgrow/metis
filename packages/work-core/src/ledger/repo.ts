import type { SQLInputValue } from 'node:sqlite'
import {
  buildFtsMatchQuery,
  canUseFtsTrigram,
  type CasReadResult,
  escapeLikeTerm,
  SHA256_HEX_RE,
  tokenizeSearchQuery,
  WorkStore,
} from './store.ts'
import {
  type AppendChiefMessageInput,
  type Artifact,
  type ArtifactFreshness,
  type ArtifactId,
  type ArtifactKind,
  type AutonomyLevel,
  type CadenceState,
  CHIEF_MESSAGE_KINDS,
  CHIEF_MESSAGE_ROLES,
  CHIEF_ROLLOVER_REASONS,
  type ChiefMessageId,
  type ChiefMessageKind,
  type ChiefMessageRecord,
  type ChiefMessageRole,
  type ChiefRolloverId,
  type ChiefRolloverReason,
  type ChiefRolloverRecord,
  type ChiefThreadRecord,
  DEFAULT_CHIEF_MEMORY_SNAPSHOT,
  DEFAULT_CHIEF_THREAD_ID,
  type EdgeKind,
  type EventId,
  type IdGen,
  isActiveWorkStatus,
  type ListChiefMessagesQuery,
  type ListChiefMessagesResult,
  type MountId,
  normalizeChiefMemorySnapshot,
  type OutboxId,
  type OutboxItem,
  type OutboxStatus,
  type RealityAnchor,
  type RecallChiefMessagesQuery,
  type RecordChiefRolloverInput,
  type RecordChiefRolloverResult,
  type Run,
  type RunId,
  type RunKind,
  type RunStatus,
  type ScoredChiefMessageHit,
  type Subscription,
  type SubscriptionId,
  type SubscriptionMode,
  type UpdateChiefMessageInput,
  type UpdateChiefThreadInput,
  type Work,
  type WorkCadence,
  type WorkEdge,
  type WorkEvent,
  type WorkId,
  WorkKernelError,
  type WorkspaceDriverKind,
  type WorkspaceMount,
  type WorkStatus,
} from '../types.ts'

export interface CreateWorkRecordInput {
  readonly title: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly status?: WorkStatus
  readonly cadence?: WorkCadence
  readonly cadenceState?: CadenceState
  readonly autonomy?: AutonomyLevel
  readonly prototypeMode?: boolean
  readonly workspaceMountId?: MountId | null
  readonly projectKey?: string | null
  readonly acceptance?: readonly string[]
  readonly anchors?: readonly RealityAnchor[]
  readonly traits?: Readonly<Record<string, unknown>>
  readonly priorityScore?: number
  readonly ttlAt?: string | null
}

export interface UpdateWorkRecordInput {
  readonly title?: string
  readonly summary?: string
  readonly livingSpec?: string
  readonly status?: WorkStatus
  readonly cadence?: WorkCadence
  readonly cadenceState?: CadenceState
  readonly autonomy?: AutonomyLevel
  readonly prototypeMode?: boolean
  readonly workspaceMountId?: MountId | null
  readonly projectKey?: string | null
  readonly acceptance?: readonly string[]
  readonly anchors?: readonly RealityAnchor[]
  readonly traits?: Readonly<Record<string, unknown>>
  readonly priorityScore?: number
  readonly ttlAt?: string | null
  readonly expectedRevision?: number
}

export interface ListWorksFilter {
  readonly statuses?: readonly WorkStatus[]
  readonly projectKey?: string | null
  readonly cadence?: WorkCadence
  readonly workspaceMountId?: MountId | null
  readonly limit?: number
}

export interface SearchWorksOptions {
  readonly excludeStatuses?: readonly WorkStatus[]
  readonly excludeStale?: boolean
  readonly filterProjectKey?: string | null
  readonly projectKey?: string | null
  readonly projectBoost?: number
  readonly matchMode?: 'and' | 'or'
  readonly limit?: number
}

export interface ScoredWorkHit {
  readonly work: Work
  readonly score: number
  readonly matchedVia: 'id' | 'fts5' | 'like'
}

export interface ScoredArtifactHit {
  readonly artifact: Artifact
  readonly score: number
  readonly matchedVia: 'id' | 'fts5' | 'like'
}

export interface SearchArtifactsOptions {
  readonly workId?: WorkId
  readonly projectKey?: string | null
  readonly kinds?: readonly ArtifactKind[]
  readonly excludeFreshness?: readonly ArtifactFreshness[]
  readonly limit?: number
}

export interface ListRunsFilter {
  readonly workId?: WorkId | null
  readonly kind?: RunKind
  readonly executorId?: string
  readonly statuses?: readonly RunStatus[]
  readonly limit?: number
  readonly includeCoordinatorRuns?: boolean
}

export interface CreateRunRecordInput {
  readonly workId?: WorkId | null
  readonly kind: RunKind
  readonly executorId: string
  readonly status?: RunStatus
  readonly summary?: string
}

export interface UpdateRunRecordInput {
  readonly status?: RunStatus
  readonly inputsDelivered?: number
  readonly inputsRead?: number
  readonly spawnsUsed?: number
  readonly contextWatermark?: number
  readonly summary?: string
  readonly endedAt?: string | null
}

export interface CreateArtifactRecordInput {
  readonly workId: WorkId
  readonly runId?: RunId | null
  readonly kind: ArtifactKind
  readonly title: string
  readonly content?: string | Uint8Array
  readonly contentHash?: string
  readonly depAnchors?: readonly RealityAnchor[]
  readonly freshness?: ArtifactFreshness
  readonly l1Summary?: string
  readonly l2Detail?: Readonly<Record<string, unknown>>
}

export interface AppendEventInput {
  readonly workId?: WorkId | null
  readonly runId?: RunId | null
  readonly actor: string
  readonly type: string
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface EnqueueOutboxInput {
  readonly eventSeq: number
  readonly target: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly nextRetryAt?: string
}

export interface UpsertSubscriptionInput {
  readonly channelId: string
  readonly threadKey: string
  readonly workId: WorkId
  readonly runId?: RunId | null
  readonly mode?: SubscriptionMode
  readonly active?: boolean
}

function parseJsonObject(raw: unknown): Readonly<Record<string, unknown>> {
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fallback to empty object on corrupted legacy JSON
  }
  return {}
}

function parseJsonArray<T>(raw: unknown): readonly T[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed as T[]
    }
  } catch {
    // Fallback to empty array
  }
  return []
}

function mapMountRow(row: Record<string, unknown>): WorkspaceMount {
  return {
    id: String(row.id) as MountId,
    driver: String(row.driver) as WorkspaceDriverKind,
    rootPath: String(row.root_path),
    config: parseJsonObject(row.config_json),
    createdAt: String(row.created_at),
  }
}

function mapWorkRow(row: Record<string, unknown>): Work {
  return {
    id: String(row.id) as WorkId,
    title: String(row.title),
    summary: String(row.summary ?? ''),
    livingSpec: String(row.living_spec ?? ''),
    status: String(row.status) as WorkStatus,
    cadence: String(row.cadence) as WorkCadence,
    cadenceState: parseJsonObject(row.cadence_state_json),
    autonomy: String(row.autonomy) as AutonomyLevel,
    prototypeMode: Number(row.prototype_mode ?? 0) === 1,
    workspaceMountId:
      row.workspace_mount_id === null || row.workspace_mount_id === undefined
        ? null
        : (String(row.workspace_mount_id) as MountId),
    projectKey:
      row.project_key === null || row.project_key === undefined ? null : String(row.project_key),
    acceptance: parseJsonArray<string>(row.acceptance_json),
    anchors: parseJsonArray<RealityAnchor>(row.anchors_json),
    traits: parseJsonObject(row.traits_json),
    priorityScore: Number(row.priority_score ?? 50),
    ttlAt: row.ttl_at === null || row.ttl_at === undefined ? null : String(row.ttl_at),
    revision: Number(row.revision ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function mapEdgeRow(row: Record<string, unknown>): WorkEdge {
  return {
    fromId: String(row.from_id) as WorkId,
    toId: String(row.to_id) as WorkId,
    kind: String(row.kind) as EdgeKind,
    reason: String(row.reason ?? ''),
    createdAt: String(row.created_at),
  }
}

function mapRunRow(row: Record<string, unknown>): Run {
  return {
    id: String(row.id) as RunId,
    workId: row.work_id === null || row.work_id === undefined ? null : (String(row.work_id) as WorkId),
    kind: String(row.kind) as RunKind,
    executorId: String(row.executor_id),
    status: String(row.status) as RunStatus,
    inputsDelivered: Number(row.inputs_delivered ?? 0),
    inputsRead: Number(row.inputs_read ?? 0),
    spawnsUsed: Number(row.spawns_used ?? 0),
    contextWatermark: Number(row.context_watermark ?? 0),
    summary: String(row.summary ?? ''),
    startedAt: String(row.started_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : String(row.ended_at),
  }
}

function mapArtifactRow(row: Record<string, unknown>): Artifact {
  return {
    id: String(row.id) as ArtifactId,
    workId: String(row.work_id) as WorkId,
    runId: row.run_id === null || row.run_id === undefined ? null : (String(row.run_id) as RunId),
    kind: String(row.kind) as ArtifactKind,
    title: String(row.title),
    contentHash: String(row.content_hash),
    depAnchors: parseJsonArray<RealityAnchor>(row.dep_anchors_json),
    freshness: String(row.freshness) as ArtifactFreshness,
    l1Summary: String(row.l1_summary ?? ''),
    l2Detail: parseJsonObject(row.l2_detail_json),
    createdAt: String(row.created_at),
  }
}

function mapEventRow(row: Record<string, unknown>): WorkEvent {
  return {
    seq: Number(row.seq),
    id: String(row.id) as EventId,
    ts: String(row.ts),
    workId: row.work_id === null || row.work_id === undefined ? null : (String(row.work_id) as WorkId),
    runId: row.run_id === null || row.run_id === undefined ? null : (String(row.run_id) as RunId),
    actor: String(row.actor),
    type: String(row.type),
    payload: parseJsonObject(row.payload_json),
  }
}

function mapOutboxRow(row: Record<string, unknown>): OutboxItem {
  return {
    id: String(row.id) as OutboxId,
    eventSeq: Number(row.event_seq),
    target: String(row.target),
    payload: parseJsonObject(row.payload_json),
    status: String(row.status) as OutboxStatus,
    attempts: Number(row.attempts ?? 0),
    nextRetryAt: String(row.next_retry_at),
  }
}

function mapSubscriptionRow(row: Record<string, unknown>): Subscription {
  return {
    id: String(row.id) as SubscriptionId,
    channelId: String(row.channel_id),
    threadKey: String(row.thread_key),
    workId: String(row.work_id) as WorkId,
    runId: row.run_id === null || row.run_id === undefined ? null : (String(row.run_id) as RunId),
    mode: String(row.mode) as SubscriptionMode,
    active: Number(row.active ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function normalizeChiefThreadId(raw?: string): string {
  if (raw === undefined) return DEFAULT_CHIEF_THREAD_ID
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new WorkKernelError('ERR_INVALID_INPUT', 'Chief threadId must not be empty')
  }
  return trimmed
}

function assertValidWatermark(value: number, fieldName: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${fieldName} must be a finite number in [0, 1], got ${String(value)}`,
    )
  }
}

function assertNonNegativeInt(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${fieldName} must be a non-negative integer, got ${String(value)}`,
    )
  }
}

function assertValidChiefMessageKind(kind: string): asserts kind is ChiefMessageKind {
  if (!(CHIEF_MESSAGE_KINDS as readonly string[]).includes(kind)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid chief message kind: ${kind}`)
  }
}

function assertValidChiefMessageRole(role: string): asserts role is ChiefMessageRole {
  if (!(CHIEF_MESSAGE_ROLES as readonly string[]).includes(role)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid chief message role: ${role}`)
  }
}

function assertValidChiefRolloverReason(reason: string): asserts reason is ChiefRolloverReason {
  if (!(CHIEF_ROLLOVER_REASONS as readonly string[]).includes(reason)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid chief rollover reason: ${reason}`)
  }
}

function mapChiefThreadRow(row: Record<string, unknown>): ChiefThreadRecord {
  return {
    id: String(row.id),
    activeSessionId:
      row.active_session_id === null || row.active_session_id === undefined
        ? null
        : String(row.active_session_id),
    activeEngine:
      row.active_engine === null || row.active_engine === undefined
        ? null
        : String(row.active_engine),
    activeProvider:
      row.active_provider === null || row.active_provider === undefined
        ? null
        : String(row.active_provider),
    activeModel:
      row.active_model === null || row.active_model === undefined
        ? null
        : String(row.active_model),
    activeEffort:
      row.active_effort === null || row.active_effort === undefined
        ? null
        : String(row.active_effort),
    memorySnapshot: normalizeChiefMemorySnapshot(parseJsonObject(row.memory_snapshot_json)),
    memoryUpdatedAt:
      row.memory_updated_at === null || row.memory_updated_at === undefined
        ? null
        : String(row.memory_updated_at),
    memoryCoveredSeq: Number(row.memory_covered_seq ?? 0),
    contextWatermark: Number(row.context_watermark ?? 0),
    rolloverCount: Number(row.rollover_count ?? 0),
    lastWorkEventSeq: Number(row.last_work_event_seq ?? 0),
    lastWsCatalogHash: String(row.last_ws_catalog_hash ?? ''),
    revision: Number(row.revision ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function mapChiefMessageRow(row: Record<string, unknown>): ChiefMessageRecord {
  return {
    seq: Number(row.seq),
    id: String(row.id) as ChiefMessageId,
    threadId: String(row.thread_id),
    kind: String(row.kind) as ChiefMessageKind,
    role: String(row.role) as ChiefMessageRole,
    backingSessionId:
      row.backing_session_id === null || row.backing_session_id === undefined
        ? null
        : String(row.backing_session_id),
    backingEventSeq:
      row.backing_event_seq === null || row.backing_event_seq === undefined
        ? null
        : Number(row.backing_event_seq),
    turnId: row.turn_id === null || row.turn_id === undefined ? null : String(row.turn_id),
    contentMd: String(row.content_md ?? ''),
    blocks: parseJsonArray<unknown>(row.blocks_json),
    meta: parseJsonObject(row.meta_json),
    createdAt: String(row.created_at),
  }
}

function mapChiefRolloverRow(row: Record<string, unknown>): ChiefRolloverRecord {
  return {
    id: String(row.id) as ChiefRolloverId,
    threadId: String(row.thread_id),
    fromSessionId:
      row.from_session_id === null || row.from_session_id === undefined
        ? null
        : String(row.from_session_id),
    toSessionId: String(row.to_session_id),
    fromEngine:
      row.from_engine === null || row.from_engine === undefined ? null : String(row.from_engine),
    toEngine: row.to_engine === null || row.to_engine === undefined ? null : String(row.to_engine),
    fromModel:
      row.from_model === null || row.from_model === undefined ? null : String(row.from_model),
    toModel: row.to_model === null || row.to_model === undefined ? null : String(row.to_model),
    reason: String(row.reason) as ChiefRolloverReason,
    watermarkAtRollover: Number(row.watermark_at_rollover ?? 0),
    summaryArtifactId:
      row.summary_artifact_id === null || row.summary_artifact_id === undefined
        ? null
        : (String(row.summary_artifact_id) as ArtifactId),
    memorySnapshot: normalizeChiefMemorySnapshot(parseJsonObject(row.memory_snapshot_json)),
    tailMessageSeq: Number(row.tail_message_seq ?? 0),
    createdAt: String(row.created_at),
  }
}

export class WorkRepo {
  readonly store: WorkStore
  readonly idGen: IdGen

  constructor(store: WorkStore, idGen: IdGen) {
    this.store = store
    this.idGen = idGen
  }

  // --------------------------------------------------------------------------
  // Workspace Mounts
  // --------------------------------------------------------------------------

  upsertMount(input: {
    readonly driver: WorkspaceDriverKind
    readonly rootPath: string
    readonly config?: Readonly<Record<string, unknown>>
  }): WorkspaceMount {
    return this.store.transaction(() => {
      const existing = this.findMountByDriverPath(input.driver, input.rootPath)
      if (existing) {
        if (input.config !== undefined) {
          this.store.run('UPDATE workspace_mounts SET config_json = ? WHERE id = ?', [
            JSON.stringify(input.config),
            existing.id,
          ])
          return this.getMount(existing.id)!
        }
        return existing
      }

      const id = this.idGen.next('mnt') as MountId
      const now = this.store.clock.nowIso()
      this.store.run(
        `INSERT INTO workspace_mounts (id, driver, root_path, config_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [id, input.driver, input.rootPath, JSON.stringify(input.config ?? {}), now],
      )
      return this.getMount(id)!
    })
  }

  getMount(id: MountId): WorkspaceMount | null {
    const row = this.store.get('SELECT * FROM workspace_mounts WHERE id = ?', [id])
    return row ? mapMountRow(row) : null
  }

  findMountByDriverPath(driver: WorkspaceDriverKind, rootPath: string): WorkspaceMount | null {
    const row = this.store.get(
      'SELECT * FROM workspace_mounts WHERE driver = ? AND root_path = ?',
      [driver, rootPath],
    )
    return row ? mapMountRow(row) : null
  }

  listMounts(): WorkspaceMount[] {
    return this.store.all('SELECT * FROM workspace_mounts ORDER BY created_at ASC').map(mapMountRow)
  }

  deleteMount(id: MountId): boolean {
    const res = this.store.run('DELETE FROM workspace_mounts WHERE id = ?', [id])
    return res.changes > 0
  }

  // --------------------------------------------------------------------------
  // Works
  // --------------------------------------------------------------------------

  createWork(input: CreateWorkRecordInput): Work {
    const title = input.title.trim()
    if (title.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Work title must not be empty')
    }
    const id = this.idGen.next('wrk') as WorkId
    const now = this.store.clock.nowIso()

    this.store.run(
      `INSERT INTO works (
        id, title, summary, living_spec, status, cadence, cadence_state_json,
        autonomy, prototype_mode, workspace_mount_id, project_key,
        acceptance_json, anchors_json, traits_json, priority_score,
        ttl_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        id,
        title,
        input.summary ?? '',
        input.livingSpec ?? '',
        input.status ?? 'shaping',
        input.cadence ?? 'once',
        JSON.stringify(input.cadenceState ?? {}),
        input.autonomy ?? 'observe',
        input.prototypeMode ? 1 : 0,
        input.workspaceMountId ?? null,
        input.projectKey ?? null,
        JSON.stringify(input.acceptance ?? []),
        JSON.stringify(input.anchors ?? []),
        JSON.stringify(input.traits ?? {}),
        input.priorityScore ?? 50.0,
        input.ttlAt ?? null,
        now,
        now,
      ],
    )
    return this.getWork(id)!
  }

  getWork(id: WorkId): Work | null {
    const row = this.store.get('SELECT * FROM works WHERE id = ?', [id])
    return row ? mapWorkRow(row) : null
  }

  requireWork(id: WorkId): Work {
    const work = this.getWork(id)
    if (!work) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Work not found: ${id}`, { workId: id })
    }
    return work
  }

  listWorks(filter: ListWorksFilter = {}): Work[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []

    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
      params.push(...filter.statuses)
    }
    if (filter.projectKey !== undefined) {
      if (filter.projectKey === null) {
        clauses.push('project_key IS NULL')
      } else {
        clauses.push('project_key = ?')
        params.push(filter.projectKey)
      }
    }
    if (filter.cadence !== undefined) {
      clauses.push('cadence = ?')
      params.push(filter.cadence)
    }
    if (filter.workspaceMountId !== undefined) {
      if (filter.workspaceMountId === null) {
        clauses.push('workspace_mount_id IS NULL')
      } else {
        clauses.push('workspace_mount_id = ?')
        params.push(filter.workspaceMountId)
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) {
      params.push(filter.limit)
    }

    const rows = this.store.all(
      `SELECT * FROM works ${where} ORDER BY priority_score DESC, updated_at DESC, id ASC ${limitSql}`,
      params,
    )
    return rows.map(mapWorkRow)
  }

  updateWork(id: WorkId, patch: UpdateWorkRecordInput): Work {
    return this.store.transaction(() => {
      const current = this.requireWork(id)
      if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) {
        throw new WorkKernelError(
          'ERR_CONFLICT',
          `Revision conflict for ${id}: expected ${patch.expectedRevision}, found ${current.revision}`,
          { workId: id, expectedRevision: patch.expectedRevision, actualRevision: current.revision },
        )
      }

      const nextTitle = patch.title !== undefined ? patch.title.trim() : current.title
      if (nextTitle.length === 0) {
        throw new WorkKernelError('ERR_INVALID_INPUT', 'Work title must not be empty')
      }

      const now = this.store.clock.nowIso()
      this.store.run(
        `UPDATE works SET
          title = ?,
          summary = ?,
          living_spec = ?,
          status = ?,
          cadence = ?,
          cadence_state_json = ?,
          autonomy = ?,
          prototype_mode = ?,
          workspace_mount_id = ?,
          project_key = ?,
          acceptance_json = ?,
          anchors_json = ?,
          traits_json = ?,
          priority_score = ?,
          ttl_at = ?,
          revision = revision + 1,
          updated_at = ?
        WHERE id = ?`,
        [
          nextTitle,
          patch.summary ?? current.summary,
          patch.livingSpec ?? current.livingSpec,
          patch.status ?? current.status,
          patch.cadence ?? current.cadence,
          JSON.stringify(patch.cadenceState ?? current.cadenceState),
          patch.autonomy ?? current.autonomy,
          (patch.prototypeMode ?? current.prototypeMode) ? 1 : 0,
          patch.workspaceMountId !== undefined ? patch.workspaceMountId : current.workspaceMountId,
          patch.projectKey !== undefined ? patch.projectKey : current.projectKey,
          JSON.stringify(patch.acceptance ?? current.acceptance),
          JSON.stringify(patch.anchors ?? current.anchors),
          JSON.stringify(patch.traits ?? current.traits),
          patch.priorityScore ?? current.priorityScore,
          patch.ttlAt !== undefined ? patch.ttlAt : current.ttlAt,
          now,
          id,
        ],
      )
      return this.requireWork(id)
    })
  }

  countWorksByStatus(): Readonly<Record<WorkStatus, number>> {
    const counts: Record<WorkStatus, number> = {
      shaping: 0,
      ready: 0,
      active: 0,
      blocked: 0,
      review: 0,
      done: 0,
      superseded: 0,
      composted: 0,
    }
    const rows = this.store.all<{ status: WorkStatus; cnt: number }>(
      'SELECT status, COUNT(*) AS cnt FROM works GROUP BY status',
    )
    for (const row of rows) {
      counts[row.status] = Number(row.cnt)
    }
    return counts
  }

  countReadyWorks(): number {
    const row = this.store.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM works WHERE status = 'ready'",
    )
    return Number(row?.cnt ?? 0)
  }

  searchWorks(query: string, opts: SearchWorksOptions = {}): ScoredWorkHit[] {
    const trimmed = query.trim()
    if (trimmed.length === 0) return []
    const limit = opts.limit ?? 20
    const excludeStatuses = opts.excludeStatuses ?? []
    const boostProject = opts.projectKey
    const projectBoost = opts.projectBoost ?? 1.0

    const applyBoost = (work: Work, baseScore: number): number => {
      if (boostProject && projectBoost !== 1.0 && work.projectKey === boostProject) {
        return baseScore * projectBoost
      }
      return baseScore
    }

    const filterClauses: string[] = []
    const filterParams: SQLInputValue[] = []
    if (excludeStatuses.length > 0) {
      filterClauses.push(`w.status NOT IN (${excludeStatuses.map(() => '?').join(', ')})`)
      filterParams.push(...excludeStatuses)
    }
    if (opts.filterProjectKey !== undefined) {
      if (opts.filterProjectKey === null) {
        filterClauses.push('w.project_key IS NULL')
      } else {
        filterClauses.push('w.project_key = ?')
        filterParams.push(opts.filterProjectKey)
      }
    }
    if (opts.excludeStale === true) {
      filterClauses.push(
        "NOT (json_valid(w.traits_json) AND json_type(w.traits_json, '$.stale') IS 'true')",
      )
    }
    const filterSql = filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : ''

    // 1. Exact or prefix ID hit
    if (trimmed.startsWith('wrk_')) {
      const escaped = escapeLikeTerm(trimmed)
      const idRows = this.store.all(
        `SELECT w.* FROM works w
         WHERE (w.id = ? OR w.id LIKE ? ESCAPE '\\')
         ${filterSql}
         ORDER BY CASE WHEN w.id = ? THEN 0 ELSE 1 END, w.id ASC
         LIMIT ?`,
        [trimmed, `${escaped}%`, ...filterParams, trimmed, limit],
      )
      const idHits = idRows
        .map(mapWorkRow)
        .map((work): ScoredWorkHit => ({
          work,
          score: applyBoost(work, work.id === trimmed ? 100 : 50),
          matchedVia: 'id',
        }))
      if (idHits.length > 0) return idHits
    }

    const tokens = tokenizeSearchQuery(trimmed)
    if (tokens.length === 0) return []
    const matchMode = opts.matchMode ?? 'and'

    // 2. FTS5 trigram path (ONLY when every token has >= 3 code points!)
    if (canUseFtsTrigram(tokens)) {
      const ftsQuery = buildFtsMatchQuery(tokens, matchMode)
      try {
        const rows = this.store.all(
          `SELECT w.*, bm25(works_fts) AS rank_score
           FROM works_fts
           JOIN works w ON w.rowid = works_fts.rowid
           WHERE works_fts MATCH ?
           ${filterSql}
           ORDER BY rank_score ASC, w.priority_score DESC, w.id ASC
           LIMIT ?`,
          [ftsQuery, ...filterParams, limit * 2],
        )
        const hits: ScoredWorkHit[] = rows.map((row) => {
          const work = mapWorkRow(row)
          const rawRank = Number(row.rank_score ?? 0)
          const positiveScore = 1 + Math.abs(rawRank)
          return {
            work,
            score: applyBoost(work, positiveScore),
            matchedVia: 'fts5',
          }
        })
        hits.sort((a, b) => b.score - a.score || a.work.id.localeCompare(b.work.id))
        return hits.slice(0, limit)
      } catch {
        // Fall through cleanly to escaped LIKE fallback on any FTS syntax anomaly
      }
    }

    // 3. Mandatory escaped LIKE fallback (handles 1-2 char CJK/EN tokens like "学习", "记忆", "锁")
    const likeClauses: string[] = []
    const likeParams: SQLInputValue[] = []
    for (const token of tokens) {
      const escaped = `%${escapeLikeTerm(token)}%`
      likeClauses.push(
        "(w.title LIKE ? ESCAPE '\\' OR w.summary LIKE ? ESCAPE '\\' OR w.living_spec LIKE ? ESCAPE '\\')",
      )
      likeParams.push(escaped, escaped, escaped)
    }

    const likeJoiner = matchMode === 'or' ? ' OR ' : ' AND '
    const rows = this.store.all(
      `SELECT w.*
       FROM works w
       WHERE (${likeClauses.join(likeJoiner)})
       ${filterSql}
       ORDER BY w.priority_score DESC, w.updated_at DESC, w.id ASC
       LIMIT ?`,
      [...likeParams, ...filterParams, limit * 2],
    )

    const lowerTokens = tokens.map((t) => t.toLowerCase())
    const hits: ScoredWorkHit[] = rows.map((row) => {
      const work = mapWorkRow(row)
      const lowerTitle = work.title.toLowerCase()
      const lowerSummary = work.summary.toLowerCase()
      const lowerSpec = work.livingSpec.toLowerCase()
      let baseScore = 0.5
      for (const tok of lowerTokens) {
        if (lowerTitle.includes(tok)) baseScore += 2.0
        else if (lowerSummary.includes(tok)) baseScore += 1.0
        else if (lowerSpec.includes(tok)) baseScore += 0.5
      }
      return {
        work,
        score: applyBoost(work, baseScore),
        matchedVia: 'like',
      }
    })
    hits.sort((a, b) => b.score - a.score || a.work.id.localeCompare(b.work.id))
    return hits.slice(0, limit)
  }

  // --------------------------------------------------------------------------
  // Directed Typed Edges + Cycle / Ancestry Helpers
  // --------------------------------------------------------------------------

  hasDirectedPath(startId: WorkId, targetId: WorkId, kind: EdgeKind): boolean {
    if (startId === targetId) return true
    const visited = new Set<WorkId>([startId])
    const queue: WorkId[] = [startId]
    while (queue.length > 0) {
      const current = queue.shift()!
      const nextRows = this.store.all<{ to_id: string }>(
        'SELECT to_id FROM work_edges WHERE from_id = ? AND kind = ?',
        [current, kind],
      )
      for (const row of nextRows) {
        const nextId = row.to_id as WorkId
        if (nextId === targetId) return true
        if (!visited.has(nextId)) {
          visited.add(nextId)
          queue.push(nextId)
        }
      }
    }
    return false
  }

  addEdge(input: {
    readonly fromId: WorkId
    readonly toId: WorkId
    readonly kind: EdgeKind
    readonly reason?: string
  }): WorkEdge {
    if (input.fromId === input.toId) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Self-loop edge is forbidden on ${input.fromId}`)
    }

    return this.store.transaction(() => {
      this.requireWork(input.fromId)
      this.requireWork(input.toId)

      if (input.kind === 'parent_of' || input.kind === 'blocks') {
        if (this.hasDirectedPath(input.toId, input.fromId, input.kind)) {
          throw new WorkKernelError(
            'ERR_CYCLE_DETECTED',
            `Adding ${input.kind} edge ${input.fromId} -> ${input.toId} would create a cycle`,
            { fromId: input.fromId, toId: input.toId, kind: input.kind },
          )
        }
      }

      const existing = this.store.get(
        'SELECT * FROM work_edges WHERE from_id = ? AND to_id = ? AND kind = ?',
        [input.fromId, input.toId, input.kind],
      )
      if (existing) {
        if (input.reason !== undefined && input.reason !== String(existing.reason ?? '')) {
          this.store.run(
            'UPDATE work_edges SET reason = ? WHERE from_id = ? AND to_id = ? AND kind = ?',
            [input.reason, input.fromId, input.toId, input.kind],
          )
          return mapEdgeRow(
            this.store.get(
              'SELECT * FROM work_edges WHERE from_id = ? AND to_id = ? AND kind = ?',
              [input.fromId, input.toId, input.kind],
            )!,
          )
        }
        return mapEdgeRow(existing)
      }

      const now = this.store.clock.nowIso()
      this.store.run(
        `INSERT INTO work_edges (from_id, to_id, kind, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [input.fromId, input.toId, input.kind, input.reason ?? '', now],
      )
      return mapEdgeRow(
        this.store.get(
          'SELECT * FROM work_edges WHERE from_id = ? AND to_id = ? AND kind = ?',
          [input.fromId, input.toId, input.kind],
        )!,
      )
    })
  }

  removeEdge(fromId: WorkId, toId: WorkId, kind: EdgeKind): boolean {
    const res = this.store.run(
      'DELETE FROM work_edges WHERE from_id = ? AND to_id = ? AND kind = ?',
      [fromId, toId, kind],
    )
    return res.changes > 0
  }

  listEdges(
    workId: WorkId,
    opts: { readonly direction?: 'in' | 'out' | 'both'; readonly kind?: EdgeKind } = {},
  ): WorkEdge[] {
    const direction = opts.direction ?? 'both'
    const params: SQLInputValue[] = []
    let sql = 'SELECT * FROM work_edges WHERE '

    if (direction === 'out') {
      sql += 'from_id = ?'
      params.push(workId)
    } else if (direction === 'in') {
      sql += 'to_id = ?'
      params.push(workId)
    } else {
      sql += '(from_id = ? OR to_id = ?)'
      params.push(workId, workId)
    }

    if (opts.kind !== undefined) {
      sql += ' AND kind = ?'
      params.push(opts.kind)
    }

    sql += ' ORDER BY created_at ASC, from_id ASC, to_id ASC'
    return this.store.all(sql, params).map(mapEdgeRow)
  }

  getDepth(workId: WorkId): number {
    // Maximum ancestor depth via parent_of edges (root = 0)
    const visited = new Set<WorkId>([workId])
    let maxDepth = 0
    const dfs = (current: WorkId, depth: number): void => {
      if (depth > maxDepth) maxDepth = depth
      const parentRows = this.store.all<{ from_id: string }>(
        "SELECT from_id FROM work_edges WHERE to_id = ? AND kind = 'parent_of'",
        [current],
      )
      for (const row of parentRows) {
        const parentId = row.from_id as WorkId
        if (!visited.has(parentId)) {
          visited.add(parentId)
          dfs(parentId, depth + 1)
          visited.delete(parentId)
        }
      }
    }
    dfs(workId, 0)
    return maxDepth
  }

  getSubtreeHeight(workId: WorkId): number {
    // Maximum descendant depth below workId via parent_of edges (leaf = 0)
    const visited = new Set<WorkId>([workId])
    let maxHeight = 0
    const dfs = (current: WorkId, height: number): void => {
      if (height > maxHeight) maxHeight = height
      const childRows = this.store.all<{ to_id: string }>(
        "SELECT to_id FROM work_edges WHERE from_id = ? AND kind = 'parent_of'",
        [current],
      )
      for (const row of childRows) {
        const childId = row.to_id as WorkId
        if (!visited.has(childId)) {
          visited.add(childId)
          dfs(childId, height + 1)
          visited.delete(childId)
        }
      }
    }
    dfs(workId, 0)
    return maxHeight
  }

  getDirectParents(workId: WorkId): Work[] {
    const rows = this.store.all(
      `SELECT w.* FROM work_edges e
       JOIN works w ON w.id = e.from_id
       WHERE e.to_id = ? AND e.kind = 'parent_of'
       ORDER BY w.created_at ASC, w.id ASC`,
      [workId],
    )
    return rows.map(mapWorkRow)
  }

  getDirectChildren(parentId: WorkId): Work[] {
    const rows = this.store.all(
      `SELECT w.* FROM work_edges e
       JOIN works w ON w.id = e.to_id
       WHERE e.from_id = ? AND e.kind = 'parent_of'
       ORDER BY w.created_at ASC, w.id ASC`,
      [parentId],
    )
    return rows.map(mapWorkRow)
  }

  countActiveChildren(parentId: WorkId): number {
    return this.getDirectChildren(parentId).filter((child) => isActiveWorkStatus(child.status))
      .length
  }

  getDescendantWorks(rootId: WorkId, kinds: readonly EdgeKind[] = ['parent_of']): Work[] {
    const visited = new Set<WorkId>([rootId])
    const result: Work[] = []
    const queue: WorkId[] = [rootId]
    const kindPlaceholders = kinds.map(() => '?').join(', ')

    while (queue.length > 0) {
      const current = queue.shift()!
      const rows = this.store.all(
        `SELECT DISTINCT w.*
         FROM work_edges e
         JOIN works w ON w.id = e.to_id
         WHERE e.from_id = ? AND e.kind IN (${kindPlaceholders})
         ORDER BY w.created_at ASC, w.id ASC`,
        [current, ...kinds],
      )
      for (const row of rows) {
        const work = mapWorkRow(row)
        if (!visited.has(work.id)) {
          visited.add(work.id)
          result.push(work)
          queue.push(work.id)
        }
      }
    }
    return result
  }

  getOneHopNeighborIds(workId: WorkId): Set<WorkId> {
    const neighbors = new Set<WorkId>()
    const edges = this.listEdges(workId, { direction: 'both' })
    for (const edge of edges) {
      neighbors.add(edge.fromId === workId ? edge.toId : edge.fromId)
    }
    return neighbors
  }

  // --------------------------------------------------------------------------
  // Runs
  // --------------------------------------------------------------------------

  createRun(input: CreateRunRecordInput): Run {
    if (input.workId !== undefined && input.workId !== null) {
      this.requireWork(input.workId)
    } else if (input.kind !== 'router' && input.kind !== 'hygiene') {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Run of kind '${input.kind}' requires a workId`,
      )
    }

    const id = this.idGen.next('run') as RunId
    const now = this.store.clock.nowIso()
    this.store.run(
      `INSERT INTO runs (
        id, work_id, kind, executor_id, status,
        inputs_delivered, inputs_read, spawns_used, context_watermark,
        summary, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0.0, ?, ?, NULL)`,
      [
        id,
        input.workId ?? null,
        input.kind,
        input.executorId,
        input.status ?? 'queued',
        input.summary ?? '',
        now,
      ],
    )
    return this.getRun(id)!
  }

  getRun(id: RunId): Run | null {
    const row = this.store.get('SELECT * FROM runs WHERE id = ?', [id])
    return row ? mapRunRow(row) : null
  }

  requireRun(id: RunId): Run {
    const run = this.getRun(id)
    if (!run) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Run not found: ${id}`, { runId: id })
    }
    return run
  }

  listRuns(filter: ListRunsFilter = {}): Run[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.workId !== undefined) {
      if (filter.workId === null) {
        clauses.push('work_id IS NULL')
      } else {
        clauses.push('work_id = ?')
        params.push(filter.workId)
      }
    }
    if (filter.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(filter.kind)
    }
    if (filter.executorId !== undefined) {
      clauses.push('executor_id = ?')
      params.push(filter.executorId)
    }
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
      params.push(...filter.statuses)
    }
    if (!filter.includeCoordinatorRuns) {
      clauses.push("NOT (kind = 'router' AND work_id IS NULL)")
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) params.push(filter.limit)
    return this.store
      .all(`SELECT * FROM runs ${where} ORDER BY started_at DESC, id DESC ${limitSql}`, params)
      .map(mapRunRow)
  }

  updateRun(id: RunId, patch: UpdateRunRecordInput): Run {
    return this.store.transaction(() => {
      const current = this.requireRun(id)
      const nextStatus = patch.status ?? current.status
      const isTerminal =
        nextStatus === 'completed' ||
        nextStatus === 'failed' ||
        nextStatus === 'cancelled' ||
        nextStatus === 'rotated'
      const endedAt =
        patch.endedAt !== undefined
          ? patch.endedAt
          : isTerminal && current.endedAt === null
            ? this.store.clock.nowIso()
            : current.endedAt

      this.store.run(
        `UPDATE runs SET
          status = ?,
          inputs_delivered = ?,
          inputs_read = ?,
          spawns_used = ?,
          context_watermark = ?,
          summary = ?,
          ended_at = ?
        WHERE id = ?`,
        [
          nextStatus,
          patch.inputsDelivered ?? current.inputsDelivered,
          patch.inputsRead ?? current.inputsRead,
          patch.spawnsUsed ?? current.spawnsUsed,
          patch.contextWatermark ?? current.contextWatermark,
          patch.summary ?? current.summary,
          endedAt,
          id,
        ],
      )
      return this.requireRun(id)
    })
  }

  incrementRunSpawns(runId: RunId): Run {
    return this.store.transaction(() => {
      this.requireRun(runId)
      this.store.run('UPDATE runs SET spawns_used = spawns_used + 1 WHERE id = ?', [runId])
      return this.requireRun(runId)
    })
  }

  incrementRunInputsDelivered(runId: RunId, delta = 1): Run {
    if (!Number.isSafeInteger(delta) || delta < 1) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `delta must be a positive integer, got ${delta}`)
    }
    return this.store.transaction(() => {
      this.requireRun(runId)
      this.store.run('UPDATE runs SET inputs_delivered = inputs_delivered + ? WHERE id = ?', [
        delta,
        runId,
      ])
      return this.requireRun(runId)
    })
  }

  ackRunInputsRead(runId: RunId, count: number): Run {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `ackRunInputsRead count must be a non-negative integer, got ${count}`,
      )
    }
    return this.store.transaction(() => {
      const current = this.requireRun(runId)
      const clamped = Math.min(current.inputsDelivered, Math.max(current.inputsRead, count))
      if (clamped === current.inputsRead) return current
      this.store.run('UPDATE runs SET inputs_read = ? WHERE id = ?', [clamped, runId])
      return this.requireRun(runId)
    })
  }

  // --------------------------------------------------------------------------
  // Artifacts (Inline L1/L2 + CAS L3)
  // --------------------------------------------------------------------------

  createArtifact(input: CreateArtifactRecordInput): Artifact {
    return this.store.transaction(() => {
      this.requireWork(input.workId)
      if (input.runId) {
        this.requireRun(input.runId)
      }

      if (input.contentHash !== undefined && !SHA256_HEX_RE.test(input.contentHash)) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Invalid artifact contentHash '${input.contentHash}': expected 64 lowercase hex SHA-256 characters`,
        )
      }

      let contentHash = input.contentHash
      if (input.content !== undefined) {
        contentHash = this.store.writeCasBlob(input.content).contentHash
      } else if (!contentHash) {
        contentHash = this.store.writeCasBlob(
          input.l1Summary ?? JSON.stringify(input.l2Detail ?? {}),
        ).contentHash
      }

      const id = this.idGen.next('art') as ArtifactId
      const now = this.store.clock.nowIso()
      this.store.run(
        `INSERT INTO artifacts (
          id, work_id, run_id, kind, title, content_hash,
          dep_anchors_json, freshness, l1_summary, l2_detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.workId,
          input.runId ?? null,
          input.kind,
          input.title,
          contentHash,
          JSON.stringify(input.depAnchors ?? []),
          input.freshness ?? 'fresh',
          input.l1Summary ?? '',
          JSON.stringify(input.l2Detail ?? {}),
          now,
        ],
      )
      return this.getArtifact(id)!
    })
  }

  getArtifact(id: ArtifactId): Artifact | null {
    const row = this.store.get('SELECT * FROM artifacts WHERE id = ?', [id])
    return row ? mapArtifactRow(row) : null
  }

  listArtifacts(
    filter: {
      readonly workId?: WorkId
      readonly kinds?: readonly ArtifactKind[]
      readonly freshness?: ArtifactFreshness
      readonly limit?: number
    } = {},
  ): Artifact[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.workId !== undefined) {
      clauses.push('work_id = ?')
      params.push(filter.workId)
    }
    if (filter.kinds && filter.kinds.length > 0) {
      clauses.push(`kind IN (${filter.kinds.map(() => '?').join(', ')})`)
      params.push(...filter.kinds)
    }
    if (filter.freshness !== undefined) {
      clauses.push('freshness = ?')
      params.push(filter.freshness)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) params.push(filter.limit)
    return this.store
      .all(`SELECT * FROM artifacts ${where} ORDER BY created_at DESC, id DESC ${limitSql}`, params)
      .map(mapArtifactRow)
  }

  updateArtifactFreshness(id: ArtifactId, freshness: ArtifactFreshness): Artifact {
    const current = this.getArtifact(id)
    if (!current) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Artifact not found: ${id}`, { artifactId: id })
    }
    if (current.freshness === freshness) return current
    this.store.run('UPDATE artifacts SET freshness = ? WHERE id = ?', [freshness, id])
    return this.getArtifact(id)!
  }

  readArtifactContent(id: ArtifactId, opts?: { readonly maxBytes?: number }): CasReadResult | null {
    const artifact = this.getArtifact(id)
    if (!artifact) return null
    return this.store.readCasBlob(artifact.contentHash, opts)
  }

  searchArtifacts(query: string, opts: SearchArtifactsOptions = {}): ScoredArtifactHit[] {
    const trimmed = query.trim()
    if (trimmed.length === 0) return []
    const limit = opts.limit ?? 20
    const kinds = opts.kinds ?? []
    const excludeFreshness = opts.excludeFreshness ?? []

    const joinWorksSql = opts.projectKey !== undefined ? 'JOIN works w ON w.id = a.work_id' : ''
    const extraClauses: string[] = []
    const extraParams: SQLInputValue[] = []
    if (opts.workId) {
      extraClauses.push('a.work_id = ?')
      extraParams.push(opts.workId)
    }
    if (opts.projectKey !== undefined) {
      if (opts.projectKey === null) {
        extraClauses.push('w.project_key IS NULL')
      } else {
        extraClauses.push('w.project_key = ?')
        extraParams.push(opts.projectKey)
      }
    }
    if (kinds.length > 0) {
      extraClauses.push(`a.kind IN (${kinds.map(() => '?').join(', ')})`)
      extraParams.push(...kinds)
    }
    if (excludeFreshness.length > 0) {
      extraClauses.push(`a.freshness NOT IN (${excludeFreshness.map(() => '?').join(', ')})`)
      extraParams.push(...excludeFreshness)
    }
    const extraSql = extraClauses.length > 0 ? `AND ${extraClauses.join(' AND ')}` : ''

    if (trimmed.startsWith('art_')) {
      const escaped = escapeLikeTerm(trimmed)
      const idRows = this.store.all(
        `SELECT a.* FROM artifacts a
         ${joinWorksSql}
         WHERE (a.id = ? OR a.id LIKE ? ESCAPE '\\')
         ${extraSql}
         ORDER BY CASE WHEN a.id = ? THEN 0 ELSE 1 END, a.id ASC
         LIMIT ?`,
        [trimmed, `${escaped}%`, ...extraParams, trimmed, limit],
      )
      const hits = idRows
        .map(mapArtifactRow)
        .map((artifact): ScoredArtifactHit => ({
          artifact,
          score: artifact.id === trimmed ? 100 : 50,
          matchedVia: 'id',
        }))
      if (hits.length > 0) return hits
    }

    const tokens = tokenizeSearchQuery(trimmed)
    if (tokens.length === 0) return []

    if (canUseFtsTrigram(tokens)) {
      const ftsQuery = buildFtsMatchQuery(tokens)
      try {
        const rows = this.store.all(
          `SELECT a.*, bm25(artifacts_fts) AS rank_score
           FROM artifacts_fts
           JOIN artifacts a ON a.rowid = artifacts_fts.rowid
           ${joinWorksSql}
           WHERE artifacts_fts MATCH ?
           ${extraSql}
           ORDER BY rank_score ASC, a.created_at DESC, a.id ASC
           LIMIT ?`,
          [ftsQuery, ...extraParams, limit],
        )
        return rows.map((row) => ({
          artifact: mapArtifactRow(row),
          score: 1 + Math.abs(Number(row.rank_score ?? 0)),
          matchedVia: 'fts5',
        }))
      } catch {
        // Fall back to LIKE
      }
    }

    const likeClauses: string[] = []
    const likeParams: SQLInputValue[] = []
    for (const token of tokens) {
      const escaped = `%${escapeLikeTerm(token)}%`
      likeClauses.push(
        "(a.title LIKE ? ESCAPE '\\' OR a.l1_summary LIKE ? ESCAPE '\\' OR a.l2_detail_json LIKE ? ESCAPE '\\')",
      )
      likeParams.push(escaped, escaped, escaped)
    }

    const rows = this.store.all(
      `SELECT a.*
       FROM artifacts a
       ${joinWorksSql}
       WHERE ${likeClauses.join(' AND ')}
       ${extraSql}
       ORDER BY a.created_at DESC, a.id ASC
       LIMIT ?`,
      [...likeParams, ...extraParams, limit],
    )

    const lowerTokens = tokens.map((t) => t.toLowerCase())
    return rows.map((row) => {
      const artifact = mapArtifactRow(row)
      const lowerTitle = artifact.title.toLowerCase()
      const lowerSummary = artifact.l1Summary.toLowerCase()
      let score = 1.0
      for (const tok of lowerTokens) {
        if (lowerTitle.includes(tok)) score += 2.0
        if (lowerSummary.includes(tok)) score += 0.5
      }
      return { artifact, score, matchedVia: 'like' }
    })
  }

  // --------------------------------------------------------------------------
  // Append-Only Events
  // --------------------------------------------------------------------------

  appendEvent(input: AppendEventInput): WorkEvent {
    const id = this.idGen.next('evt') as EventId
    const ts = this.store.clock.nowIso()
    const res = this.store.run(
      `INSERT INTO events (id, ts, work_id, run_id, actor, type, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        ts,
        input.workId ?? null,
        input.runId ?? null,
        input.actor,
        input.type,
        JSON.stringify(input.payload ?? {}),
      ],
    )
    const row = this.store.get('SELECT * FROM events WHERE seq = ?', [res.lastInsertRowid])
    return mapEventRow(row!)
  }

  listEvents(
    filter: {
      readonly workId?: WorkId
      readonly runId?: RunId
      readonly type?: string
      readonly types?: readonly string[]
      readonly afterSeq?: number
      readonly order?: 'asc' | 'desc'
      readonly limit?: number
    } = {},
  ): WorkEvent[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.workId !== undefined) {
      clauses.push('work_id = ?')
      params.push(filter.workId)
    }
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?')
      params.push(filter.runId)
    }
    if (filter.type !== undefined) {
      clauses.push('type = ?')
      params.push(filter.type)
    }
    if (filter.types && filter.types.length > 0) {
      clauses.push(`type IN (${filter.types.map(() => '?').join(', ')})`)
      params.push(...filter.types)
    }
    if (filter.afterSeq !== undefined) {
      clauses.push('seq > ?')
      params.push(filter.afterSeq)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const direction = filter.order === 'desc' ? 'DESC' : 'ASC'
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) params.push(filter.limit)
    return this.store
      .all(`SELECT * FROM events ${where} ORDER BY seq ${direction} ${limitSql}`, params)
      .map(mapEventRow)
  }

  getEventSeqRange(workId: WorkId): readonly [number, number] {
    const row = this.store.get<{ min_seq: number | null; max_seq: number | null }>(
      'SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM events WHERE work_id = ?',
      [workId],
    )
    if (!row || row.min_seq === null || row.max_seq === null) return [0, 0]
    return [Number(row.min_seq), Number(row.max_seq)]
  }

  // --------------------------------------------------------------------------
  // Transactional Outbox
  // --------------------------------------------------------------------------

  enqueueOutbox(input: EnqueueOutboxInput): OutboxItem {
    return this.store.transaction(() => {
      const existing = this.store.get(
        'SELECT * FROM outbox WHERE event_seq = ? AND target = ?',
        [input.eventSeq, input.target],
      )
      if (existing) return mapOutboxRow(existing)

      const id = this.idGen.next('obx') as OutboxId
      const nextRetryAt = input.nextRetryAt ?? this.store.clock.nowIso()
      this.store.run(
        `INSERT INTO outbox (id, event_seq, target, payload_json, status, attempts, next_retry_at)
         VALUES (?, ?, ?, ?, 'pending', 0, ?)`,
        [id, input.eventSeq, input.target, JSON.stringify(input.payload), nextRetryAt],
      )
      return mapOutboxRow(this.store.get('SELECT * FROM outbox WHERE id = ?', [id])!)
    })
  }

  listOutbox(
    filter: {
      readonly status?: OutboxStatus
      readonly target?: string
      readonly limit?: number
    } = {},
  ): OutboxItem[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (filter.target !== undefined) {
      clauses.push('target = ?')
      params.push(filter.target)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) params.push(filter.limit)
    return this.store
      .all(`SELECT * FROM outbox ${where} ORDER BY event_seq ASC, id ASC ${limitSql}`, params)
      .map(mapOutboxRow)
  }

  listDueOutbox(
    nowIso: string,
    filter:
      | {
          readonly target?: string
          readonly limit?: number
        }
      | number = {},
  ): OutboxItem[] {
    const normalizedFilter = typeof filter === 'number' ? { limit: filter } : filter
    const clauses = ["(status = 'pending' OR status = 'processing')", 'next_retry_at <= ?']
    const params: SQLInputValue[] = [nowIso]
    if (normalizedFilter.target !== undefined) {
      clauses.push('target = ?')
      params.push(normalizedFilter.target)
    }
    const limitSql = normalizedFilter.limit !== undefined ? 'LIMIT ?' : ''
    if (normalizedFilter.limit !== undefined) params.push(normalizedFilter.limit)
    return this.store
      .all(
        `SELECT * FROM outbox WHERE ${clauses.join(' AND ')} ORDER BY event_seq ASC, id ASC ${limitSql}`,
        params,
      )
      .map(mapOutboxRow)
  }

  claimOutboxItem(
    id: OutboxId,
    nowIso: string = this.store.clock.nowIso(),
    leaseUntilIso?: string,
  ): OutboxItem | null {
    const parsedNowMs = Date.parse(nowIso)
    const baseMs = Number.isFinite(parsedNowMs) ? parsedNowMs : this.store.clock.nowMs()
    const effectiveLeaseUntil = leaseUntilIso ?? new Date(baseMs + 60_000).toISOString()

    return this.store.transaction(() => {
      const res = this.store.run(
        `UPDATE outbox
         SET status = 'processing', next_retry_at = ?
         WHERE id = ?
           AND (status = 'pending' OR (status = 'processing' AND next_retry_at <= ?))`,
        [effectiveLeaseUntil, id, nowIso],
      )
      if (res.changes === 0) return null
      const row = this.store.get('SELECT * FROM outbox WHERE id = ?', [id])
      return row ? mapOutboxRow(row) : null
    })
  }

  markOutboxStatus(
    id: OutboxId,
    status: OutboxStatus,
    nextRetryAt?: string,
    opts?: { readonly incrementAttempts?: boolean },
  ): OutboxItem {
    const current = this.store.get('SELECT * FROM outbox WHERE id = ?', [id])
    if (!current) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Outbox item not found: ${id}`)
    }
    const inc = opts?.incrementAttempts !== false ? 1 : 0
    this.store.run(
      `UPDATE outbox SET status = ?, attempts = attempts + ?, next_retry_at = ? WHERE id = ?`,
      [status, inc, nextRetryAt ?? String(current.next_retry_at), id],
    )
    return mapOutboxRow(this.store.get('SELECT * FROM outbox WHERE id = ?', [id])!)
  }

  // --------------------------------------------------------------------------
  // Subscriptions
  // --------------------------------------------------------------------------

  upsertSubscription(input: UpsertSubscriptionInput): Subscription {
    return this.store.transaction(() => {
      this.requireWork(input.workId)
      if (input.runId) this.requireRun(input.runId)

      const existing = this.store.get(
        'SELECT * FROM subscriptions WHERE channel_id = ? AND thread_key = ?',
        [input.channelId, input.threadKey],
      )
      const now = this.store.clock.nowIso()
      if (existing) {
        this.store.run(
          `UPDATE subscriptions SET work_id = ?, run_id = ?, mode = ?, active = ?, updated_at = ?
           WHERE id = ?`,
          [
            input.workId,
            input.runId ?? null,
            input.mode ?? String(existing.mode),
            (input.active ?? true) ? 1 : 0,
            now,
            String(existing.id),
          ],
        )
        return mapSubscriptionRow(
          this.store.get('SELECT * FROM subscriptions WHERE id = ?', [String(existing.id)])!,
        )
      }

      const id = this.idGen.next('sub') as SubscriptionId
      this.store.run(
        `INSERT INTO subscriptions (id, channel_id, thread_key, work_id, run_id, mode, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.channelId,
          input.threadKey,
          input.workId,
          input.runId ?? null,
          input.mode ?? 'direct',
          (input.active ?? true) ? 1 : 0,
          now,
          now,
        ],
      )
      return mapSubscriptionRow(this.store.get('SELECT * FROM subscriptions WHERE id = ?', [id])!)
    })
  }

  getSubscriptionByThread(channelId: string, threadKey: string): Subscription | null {
    const row = this.store.get(
      'SELECT * FROM subscriptions WHERE channel_id = ? AND thread_key = ?',
      [channelId, threadKey],
    )
    return row ? mapSubscriptionRow(row) : null
  }

  listSubscriptions(
    filter: {
      readonly workId?: WorkId
      readonly channelId?: string
      readonly activeOnly?: boolean
    } = {},
  ): Subscription[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.workId !== undefined) {
      clauses.push('work_id = ?')
      params.push(filter.workId)
    }
    if (filter.channelId !== undefined) {
      clauses.push('channel_id = ?')
      params.push(filter.channelId)
    }
    if (filter.activeOnly) {
      clauses.push('active = 1')
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.store
      .all(`SELECT * FROM subscriptions ${where} ORDER BY updated_at DESC, id ASC`, params)
      .map(mapSubscriptionRow)
  }

  deactivateSubscriptionsByWork(workId: WorkId): number {
    const now = this.store.clock.nowIso()
    const res = this.store.run(
      'UPDATE subscriptions SET active = 0, updated_at = ? WHERE work_id = ? AND active = 1',
      [now, workId],
    )
    return res.changes
  }

  deactivateSubscription(channelId: string, threadKey: string): boolean {
    const now = this.store.clock.nowIso()
    const res = this.store.run(
      'UPDATE subscriptions SET active = 0, updated_at = ? WHERE channel_id = ? AND thread_key = ? AND active = 1',
      [now, channelId, threadKey],
    )
    return res.changes > 0
  }

  deactivateSubscriptionsByRun(runId: RunId): number {
    const now = this.store.clock.nowIso()
    const res = this.store.run(
      'UPDATE subscriptions SET active = 0, updated_at = ? WHERE run_id = ? AND active = 1',
      [now, runId],
    )
    return res.changes
  }

  rebindSubscriptionsRun(oldRunId: RunId, newRunId: RunId): number {
    const now = this.store.clock.nowIso()
    const res = this.store.run(
      'UPDATE subscriptions SET run_id = ?, updated_at = ? WHERE run_id = ? AND active = 1',
      [newRunId, now, oldRunId],
    )
    return res.changes
  }

  // --------------------------------------------------------------------------
  // Unified Chief Thread, Timeline Messages & Rollovers (Schema v2)
  // --------------------------------------------------------------------------

  getChiefThread(threadId: string = DEFAULT_CHIEF_THREAD_ID): ChiefThreadRecord | null {
    const cleanId = normalizeChiefThreadId(threadId)
    const row = this.store.get('SELECT * FROM chief_threads WHERE id = ?', [cleanId])
    return row ? mapChiefThreadRow(row) : null
  }

  getOrCreateChiefThread(threadId: string = DEFAULT_CHIEF_THREAD_ID): ChiefThreadRecord {
    const cleanId = normalizeChiefThreadId(threadId)
    return this.store.transaction(() => {
      const existing = this.getChiefThread(cleanId)
      if (existing) return existing
      const now = this.store.clock.nowIso()
      this.store.run(
        `INSERT INTO chief_threads (
          id, active_session_id, active_engine, active_provider, active_model, active_effort,
          memory_snapshot_json, memory_updated_at, memory_covered_seq,
          context_watermark, rollover_count, last_work_event_seq, last_ws_catalog_hash,
          revision, created_at, updated_at
        ) VALUES (?, NULL, NULL, NULL, NULL, NULL, ?, NULL, 0, 0.0, 0, 0, '', 1, ?, ?)`,
        [cleanId, JSON.stringify(DEFAULT_CHIEF_MEMORY_SNAPSHOT), now, now],
      )
      return this.getChiefThread(cleanId)!
    })
  }

  updateChiefThread(threadId: string, patch: UpdateChiefThreadInput): ChiefThreadRecord {
    const cleanId = normalizeChiefThreadId(threadId)
    return this.store.transaction(() => {
      const current = this.getChiefThread(cleanId)
      if (!current) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Chief thread not found: ${cleanId}`, {
          threadId: cleanId,
        })
      }
      if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) {
        throw new WorkKernelError(
          'ERR_CONFLICT',
          `Revision conflict for chief thread ${cleanId}: expected ${patch.expectedRevision}, found ${current.revision}`,
          {
            threadId: cleanId,
            expectedRevision: patch.expectedRevision,
            actualRevision: current.revision,
          },
        )
      }
      if (patch.contextWatermark !== undefined) {
        assertValidWatermark(patch.contextWatermark, 'contextWatermark')
      }
      if (patch.rolloverCount !== undefined) {
        assertNonNegativeInt(patch.rolloverCount, 'rolloverCount')
      }
      if (patch.memoryCoveredSeq !== undefined) {
        assertNonNegativeInt(patch.memoryCoveredSeq, 'memoryCoveredSeq')
      }
      if (patch.lastWorkEventSeq !== undefined) {
        assertNonNegativeInt(patch.lastWorkEventSeq, 'lastWorkEventSeq')
      }

      const now = this.store.clock.nowIso()
      const nextMemorySnapshot =
        patch.memorySnapshot !== undefined
          ? normalizeChiefMemorySnapshot(patch.memorySnapshot)
          : current.memorySnapshot
      const nextMemoryUpdatedAt =
        patch.memoryUpdatedAt !== undefined
          ? patch.memoryUpdatedAt
          : patch.memorySnapshot !== undefined
            ? now
            : current.memoryUpdatedAt

      this.store.run(
        `UPDATE chief_threads SET
          active_session_id = ?,
          active_engine = ?,
          active_provider = ?,
          active_model = ?,
          active_effort = ?,
          memory_snapshot_json = ?,
          memory_updated_at = ?,
          memory_covered_seq = ?,
          context_watermark = ?,
          rollover_count = ?,
          last_work_event_seq = ?,
          last_ws_catalog_hash = ?,
          revision = revision + 1,
          updated_at = ?
        WHERE id = ?`,
        [
          patch.activeSessionId !== undefined ? patch.activeSessionId : current.activeSessionId,
          patch.activeEngine !== undefined ? patch.activeEngine : current.activeEngine,
          patch.activeProvider !== undefined ? patch.activeProvider : current.activeProvider,
          patch.activeModel !== undefined ? patch.activeModel : current.activeModel,
          patch.activeEffort !== undefined ? patch.activeEffort : current.activeEffort,
          JSON.stringify(nextMemorySnapshot),
          nextMemoryUpdatedAt,
          patch.memoryCoveredSeq ?? current.memoryCoveredSeq,
          patch.contextWatermark ?? current.contextWatermark,
          patch.rolloverCount ?? current.rolloverCount,
          patch.lastWorkEventSeq ?? current.lastWorkEventSeq,
          patch.lastWsCatalogHash ?? current.lastWsCatalogHash,
          now,
          cleanId,
        ],
      )
      return this.getChiefThread(cleanId)!
    })
  }

  appendChiefMessage(input: AppendChiefMessageInput): ChiefMessageRecord {
    assertValidChiefMessageKind(input.kind)
    assertValidChiefMessageRole(input.role)
    if (
      input.backingEventSeq !== undefined &&
      input.backingEventSeq !== null &&
      !Number.isSafeInteger(input.backingEventSeq)
    ) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `backingEventSeq must be an integer, got ${String(input.backingEventSeq)}`,
      )
    }

    const threadId = normalizeChiefThreadId(input.threadId)
    const cleanTurnId =
      input.turnId !== undefined && input.turnId !== null && input.turnId.trim().length > 0
        ? input.turnId.trim()
        : null

    return this.store.transaction(() => {
      this.getOrCreateChiefThread(threadId)

      if (input.dedupeByTurn === true && cleanTurnId !== null) {
        const existing = this.store.get(
          `SELECT * FROM chief_messages
           WHERE thread_id = ? AND turn_id = ? AND kind = ? AND role = ?
           ORDER BY seq ASC LIMIT 1`,
          [threadId, cleanTurnId, input.kind, input.role],
        )
        if (existing) return mapChiefMessageRow(existing)
      }

      const id = this.idGen.next('cmsg') as ChiefMessageId
      const createdAt = input.createdAt ?? this.store.clock.nowIso()
      const res = this.store.run(
        `INSERT INTO chief_messages (
          id, thread_id, kind, role, backing_session_id, backing_event_seq,
          turn_id, content_md, blocks_json, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          threadId,
          input.kind,
          input.role,
          input.backingSessionId ?? null,
          input.backingEventSeq ?? null,
          cleanTurnId,
          input.contentMd,
          JSON.stringify(input.blocks ?? []),
          JSON.stringify(input.meta ?? {}),
          createdAt,
        ],
      )
      const row = this.store.get('SELECT * FROM chief_messages WHERE seq = ?', [
        res.lastInsertRowid,
      ])
      return mapChiefMessageRow(row!)
    })
  }

  updateChiefMessage(id: ChiefMessageId, patch: UpdateChiefMessageInput): ChiefMessageRecord {
    if (
      patch.backingEventSeq !== undefined &&
      patch.backingEventSeq !== null &&
      !Number.isSafeInteger(patch.backingEventSeq)
    ) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `backingEventSeq must be an integer, got ${String(patch.backingEventSeq)}`,
      )
    }

    return this.store.transaction(() => {
      const existingRow = this.store.get('SELECT * FROM chief_messages WHERE id = ?', [id])
      if (!existingRow) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Chief message not found: ${id}`, {
          messageId: id,
        })
      }
      const current = mapChiefMessageRow(existingRow)
      this.store.run(
        `UPDATE chief_messages SET
          content_md = ?,
          blocks_json = ?,
          meta_json = ?,
          backing_session_id = ?,
          backing_event_seq = ?,
          turn_id = ?
        WHERE id = ?`,
        [
          patch.contentMd ?? current.contentMd,
          JSON.stringify(patch.blocks ?? current.blocks),
          JSON.stringify(patch.meta ?? current.meta),
          patch.backingSessionId !== undefined ? patch.backingSessionId : current.backingSessionId,
          patch.backingEventSeq !== undefined ? patch.backingEventSeq : current.backingEventSeq,
          patch.turnId !== undefined ? patch.turnId : current.turnId,
          id,
        ],
      )
      return mapChiefMessageRow(this.store.get('SELECT * FROM chief_messages WHERE id = ?', [id])!)
    })
  }

  getMaxChiefBackingEventSeq(
    backingSessionId: string,
    threadId: string = DEFAULT_CHIEF_THREAD_ID,
  ): number {
    const cleanThreadId = normalizeChiefThreadId(threadId)
    const row = this.store.get<{ max_seq: number }>(
      `SELECT COALESCE(MAX(backing_event_seq), 0) AS max_seq
       FROM chief_messages
       WHERE thread_id = ? AND backing_session_id = ? AND backing_event_seq IS NOT NULL`,
      [cleanThreadId, backingSessionId],
    )
    return Number(row?.max_seq ?? 0)
  }

  listChiefMessages(query: ListChiefMessagesQuery = {}): ListChiefMessagesResult {
    const threadId = normalizeChiefThreadId(query.threadId)
    const rawLimit = query.limit ?? 50
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 50

    const latestRow = this.store.get<{ latest_seq: number }>(
      'SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM chief_messages WHERE thread_id = ?',
      [threadId],
    )
    const latestSeq = Number(latestRow?.latest_seq ?? 0)

    if (query.afterSeq !== undefined) {
      const clauses = ['thread_id = ?', 'seq > ?']
      const params: SQLInputValue[] = [threadId, query.afterSeq]
      if (query.beforeSeq !== undefined) {
        clauses.push('seq < ?')
        params.push(query.beforeSeq)
      }
      params.push(limit)
      const rows = this.store.all(
        `SELECT * FROM chief_messages WHERE ${clauses.join(' AND ')} ORDER BY seq ASC LIMIT ?`,
        params,
      )
      const messages = rows.map(mapChiefMessageRow)
      const boundaryRow =
        messages.length > 0
          ? this.store.get<{ found: number }>(
              'SELECT 1 AS found FROM chief_messages WHERE thread_id = ? AND seq < ? LIMIT 1',
              [threadId, messages[0]!.seq],
            )
          : this.store.get<{ found: number }>(
              'SELECT 1 AS found FROM chief_messages WHERE thread_id = ? AND seq <= ? LIMIT 1',
              [threadId, query.afterSeq],
            )
      return {
        threadId,
        messages,
        hasMoreBefore: boundaryRow !== undefined,
        latestSeq,
      }
    }

    const clauses = ['thread_id = ?']
    const params: SQLInputValue[] = [threadId]
    if (query.beforeSeq !== undefined) {
      clauses.push('seq < ?')
      params.push(query.beforeSeq)
    }
    params.push(limit + 1)

    const descRows = this.store.all(
      `SELECT * FROM chief_messages WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`,
      params,
    )
    const hasMoreBefore = descRows.length > limit
    const messages = descRows.slice(0, limit).reverse().map(mapChiefMessageRow)
    return {
      threadId,
      messages,
      hasMoreBefore,
      latestSeq,
    }
  }

  recallChiefMessages(query: RecallChiefMessagesQuery): ScoredChiefMessageHit[] {
    const trimmed = query.query.trim()
    if (trimmed.length === 0) return []
    const threadId = normalizeChiefThreadId(query.threadId)
    const rawLimit = query.limit ?? 20
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 20

    const extraClauses: string[] = ['m.thread_id = ?']
    const extraParams: SQLInputValue[] = [threadId]
    if (query.kinds && query.kinds.length > 0) {
      extraClauses.push(`m.kind IN (${query.kinds.map(() => '?').join(', ')})`)
      extraParams.push(...query.kinds)
    }
    if (query.roles && query.roles.length > 0) {
      extraClauses.push(`m.role IN (${query.roles.map(() => '?').join(', ')})`)
      extraParams.push(...query.roles)
    }
    const extraSql = `AND ${extraClauses.join(' AND ')}`

    const tokens = tokenizeSearchQuery(trimmed)
    if (tokens.length === 0) return []

    // FTS5 trigram path when every token has >= 3 code points
    if (canUseFtsTrigram(tokens)) {
      const ftsQuery = buildFtsMatchQuery(tokens)
      try {
        const rows = this.store.all(
          `SELECT m.*, bm25(chief_messages_fts) AS rank_score
           FROM chief_messages_fts
           JOIN chief_messages m ON m.seq = chief_messages_fts.rowid
           WHERE chief_messages_fts MATCH ?
           ${extraSql}
           ORDER BY rank_score ASC, m.seq DESC
           LIMIT ?`,
          [ftsQuery, ...extraParams, limit],
        )
        return rows.map((row) => ({
          message: mapChiefMessageRow(row),
          score: 1 + Math.abs(Number(row.rank_score ?? 0)),
          matchedVia: 'fts5',
        }))
      } catch {
        // Fall back to escaped LIKE on any FTS syntax anomaly
      }
    }

    // Parameterized escaped LIKE fallback (handles 1-2 char CJK/EN tokens)
    const likeClauses: string[] = []
    const likeParams: SQLInputValue[] = []
    for (const token of tokens) {
      const escaped = `%${escapeLikeTerm(token)}%`
      likeClauses.push(
        "(m.content_md LIKE ? ESCAPE '\\' OR m.blocks_json LIKE ? ESCAPE '\\' OR m.meta_json LIKE ? ESCAPE '\\')",
      )
      likeParams.push(escaped, escaped, escaped)
    }

    const rows = this.store.all(
      `SELECT m.*
       FROM chief_messages m
       WHERE (${likeClauses.join(' AND ')})
       ${extraSql}
       ORDER BY m.seq DESC
       LIMIT ?`,
      [...likeParams, ...extraParams, limit * 2],
    )

    const lowerTokens = tokens.map((t) => t.toLowerCase())
    const hits: ScoredChiefMessageHit[] = rows.map((row) => {
      const message = mapChiefMessageRow(row)
      const lowerContent = message.contentMd.toLowerCase()
      const lowerBlocks = String(row.blocks_json ?? '').toLowerCase()
      const lowerMeta = String(row.meta_json ?? '').toLowerCase()
      let score = 1.0
      for (const tok of lowerTokens) {
        if (lowerContent.includes(tok)) score += 2.0
        if (lowerBlocks.includes(tok) || lowerMeta.includes(tok)) score += 0.5
      }
      return {
        message,
        score,
        matchedVia: 'like',
      }
    })
    hits.sort((a, b) => b.score - a.score || b.message.seq - a.message.seq)
    return hits.slice(0, limit)
  }

  recordChiefRollover(input: RecordChiefRolloverInput): RecordChiefRolloverResult {
    assertValidChiefRolloverReason(input.reason)
    const cleanToSessionId = typeof input.toSessionId === 'string' ? input.toSessionId.trim() : ''
    if (cleanToSessionId.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Rollover toSessionId must not be empty')
    }
    if (input.watermarkAtRollover !== undefined) {
      assertValidWatermark(input.watermarkAtRollover, 'watermarkAtRollover')
    }
    if (input.memoryCoveredSeq !== undefined) {
      assertNonNegativeInt(input.memoryCoveredSeq, 'memoryCoveredSeq')
    }
    if (input.tailMessageSeq !== undefined) {
      assertNonNegativeInt(input.tailMessageSeq, 'tailMessageSeq')
    }

    const threadId = normalizeChiefThreadId(input.threadId)
    return this.store.transaction(() => {
      if (input.summaryArtifactId !== undefined && input.summaryArtifactId !== null) {
        if (!this.getArtifact(input.summaryArtifactId)) {
          throw new WorkKernelError(
            'ERR_NOT_FOUND',
            `Summary artifact not found: ${input.summaryArtifactId}`,
            { artifactId: input.summaryArtifactId },
          )
        }
      }

      const current = this.getOrCreateChiefThread(threadId)
      const now = this.store.clock.nowIso()
      const rolloverId = this.idGen.next('cro') as ChiefRolloverId

      const fromSessionId =
        input.fromSessionId !== undefined ? input.fromSessionId : current.activeSessionId
      const fromEngine = input.fromEngine !== undefined ? input.fromEngine : current.activeEngine
      const toEngine = input.toEngine !== undefined ? input.toEngine : current.activeEngine
      const fromModel = input.fromModel !== undefined ? input.fromModel : current.activeModel
      const toModel = input.toModel !== undefined ? input.toModel : current.activeModel
      const watermarkAtRollover = input.watermarkAtRollover ?? current.contextWatermark
      const nextMemorySnapshot =
        input.memorySnapshot !== undefined
          ? normalizeChiefMemorySnapshot(input.memorySnapshot)
          : current.memorySnapshot
      const nextMemoryUpdatedAt =
        input.memorySnapshot !== undefined ? now : current.memoryUpdatedAt
      const nextMemoryCoveredSeq = input.memoryCoveredSeq ?? current.memoryCoveredSeq

      let tailMessageSeq = input.tailMessageSeq
      if (tailMessageSeq === undefined) {
        const latestRow = this.store.get<{ latest_seq: number }>(
          'SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM chief_messages WHERE thread_id = ?',
          [threadId],
        )
        tailMessageSeq = Number(latestRow?.latest_seq ?? 0)
      }

      this.store.run(
        `INSERT INTO chief_rollovers (
          id, thread_id, from_session_id, to_session_id,
          from_engine, to_engine, from_model, to_model,
          reason, watermark_at_rollover, summary_artifact_id,
          memory_snapshot_json, tail_message_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          rolloverId,
          threadId,
          fromSessionId,
          cleanToSessionId,
          fromEngine,
          toEngine,
          fromModel,
          toModel,
          input.reason,
          watermarkAtRollover,
          input.summaryArtifactId ?? null,
          JSON.stringify(nextMemorySnapshot),
          tailMessageSeq,
          now,
        ],
      )

      this.store.run(
        `UPDATE chief_threads SET
          active_session_id = ?,
          active_engine = ?,
          active_provider = ?,
          active_model = ?,
          active_effort = ?,
          memory_snapshot_json = ?,
          memory_updated_at = ?,
          memory_covered_seq = ?,
          context_watermark = 0.0,
          rollover_count = rollover_count + 1,
          revision = revision + 1,
          updated_at = ?
        WHERE id = ?`,
        [
          cleanToSessionId,
          toEngine,
          input.activeProvider !== undefined ? input.activeProvider : current.activeProvider,
          toModel,
          input.activeEffort !== undefined ? input.activeEffort : current.activeEffort,
          JSON.stringify(nextMemorySnapshot),
          nextMemoryUpdatedAt,
          nextMemoryCoveredSeq,
          now,
          threadId,
        ],
      )

      this.appendEvent({
        workId: null,
        runId: null,
        actor: input.actor ?? 'chief',
        type: 'chief.rolled_over',
        payload: {
          rolloverId,
          threadId,
          fromSessionId,
          toSessionId: cleanToSessionId,
          fromEngine,
          toEngine,
          fromModel,
          toModel,
          reason: input.reason,
          watermarkAtRollover,
          summaryArtifactId: input.summaryArtifactId ?? null,
          tailMessageSeq,
        },
      })

      const rollover = mapChiefRolloverRow(
        this.store.get('SELECT * FROM chief_rollovers WHERE id = ?', [rolloverId])!,
      )
      const thread = this.getChiefThread(threadId)!
      return { rollover, thread }
    })
  }

  listChiefRollovers(
    opts: { readonly threadId?: string; readonly limit?: number } = {},
  ): ChiefRolloverRecord[] {
    const threadId = normalizeChiefThreadId(opts.threadId)
    const params: SQLInputValue[] = [threadId]
    const limitSql = opts.limit !== undefined ? 'LIMIT ?' : ''
    if (opts.limit !== undefined) {
      params.push(Math.min(500, Math.max(1, Math.trunc(opts.limit))))
    }
    return this.store
      .all(
        `SELECT * FROM chief_rollovers WHERE thread_id = ? ORDER BY created_at DESC, id DESC ${limitSql}`,
        params,
      )
      .map(mapChiefRolloverRow)
  }
}
