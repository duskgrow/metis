import type { SQLInputValue } from 'node:sqlite'
import {
  buildFtsMatchQuery,
  canUseFtsTrigram,
  type CasBinaryReadResult,
  type CasReadOptions,
  type CasReadResult,
  escapeLikeTerm,
  SHA256_HEX_RE,
  tokenizeSearchQuery,
  WorkStore,
} from './store.ts'
import {
  type AppendSidecarMessageInput,
  type Artifact,
  type ArtifactEncoding,
  type ArtifactFreshness,
  type ArtifactId,
  type ArtifactKind,
  type AutonomyLevel,
  type CadenceState,
  type CreateSidecarThreadInput,
  type EdgeKind,
  type EventId,
  type ExecutionLease,
  type IdGen,
  isActiveWorkStatus,
  isMainlineWorkStatus,
  type LeaseId,
  type ListSidecarThreadsFilter,
  type MainlineWorkStatus,
  MAX_SIDECAR_MESSAGES_PER_THREAD,
  MAX_UNPROMOTED_SIDECAR_THREADS,
  type MountId,
  type OutboxId,
  type OutboxItem,
  type OutboxStatus,
  type PromoteSidecarToWorkInput,
  type PromoteSidecarToWorkResult,
  type RealityAnchor,
  type Run,
  type RunId,
  type RunKind,
  type RunStatus,
  SIDECAR_MESSAGE_ROLES,
  type SidecarMessage,
  type SidecarMessageId,
  type SidecarMessageRole,
  type SidecarThread,
  type SidecarThreadId,
  type SidecarThreadWithMessages,
  type Subscription,
  type SubscriptionId,
  type SubscriptionMode,
  type UpdateSidecarMessageContentInput,
  type Work,
  WORK_STATUSES,
  type WorkCadence,
  type WorkEdge,
  type WorkEdgeSource,
  type WorkEvent,
  type WorkExpectedOutput,
  type WorkId,
  WorkKernelError,
  type WorkSizingTier,
  WORKSPACE_ISOLATION_KINDS,
  WORKSPACE_LEASE_ACCESS_MODES,
  WORKSPACE_LEASE_STATUSES,
  type WorkspaceDriverKind,
  type WorkspaceIsolationKind,
  type WorkspaceLeaseAccess,
  type WorkspaceLeaseStatus,
  type WorkspaceMount,
  type WorkStatus,
  type WorkStopReason,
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
  readonly expectedOutputs?: readonly WorkExpectedOutput[]
  readonly sizingTier?: WorkSizingTier | null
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
  readonly expectedOutputs?: readonly WorkExpectedOutput[]
  readonly sizingTier?: WorkSizingTier | null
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
  readonly leaseId?: LeaseId | null
  readonly stopReason?: WorkStopReason | null
  readonly stage?: WorkStatus | null
}

export interface UpdateRunRecordInput {
  readonly status?: RunStatus
  readonly inputsDelivered?: number
  readonly inputsRead?: number
  readonly spawnsUsed?: number
  readonly contextWatermark?: number
  readonly summary?: string
  readonly leaseId?: LeaseId | null
  readonly stopReason?: WorkStopReason | null
  readonly stage?: WorkStatus | null
  readonly endedAt?: string | null
}

export interface CreateArtifactRecordInput {
  readonly id?: ArtifactId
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
  readonly stage?: WorkStatus | null
  readonly originRoleId?: string | null
  readonly mimeType?: string | null
  readonly byteLength?: number | null
  readonly encoding?: ArtifactEncoding | null
  readonly sourceRef?: string | null
}

export interface ArtifactContentReadResult extends CasReadResult {
  readonly contentHash: string
  readonly encoding: ArtifactEncoding
  readonly mimeType?: string
}

export interface CreateExecutionLeaseInput {
  readonly mountId: MountId
  readonly workId: WorkId
  readonly runId?: RunId | null
  readonly checkoutPath: string
  readonly isolationKind: WorkspaceIsolationKind
  readonly access?: WorkspaceLeaseAccess
  readonly status?: WorkspaceLeaseStatus
  readonly baseRef?: string | null
  readonly refName?: string | null
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ListExecutionLeasesFilter {
  readonly workId?: WorkId
  readonly mountId?: MountId
  readonly runId?: RunId | null
  readonly status?: WorkspaceLeaseStatus
  readonly statuses?: readonly WorkspaceLeaseStatus[]
  readonly access?: WorkspaceLeaseAccess
  readonly limit?: number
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

function mapExecutionLeaseRow(row: Record<string, unknown>): ExecutionLease {
  return {
    id: String(row.id) as LeaseId,
    mountId: String(row.mount_id) as MountId,
    workId: String(row.work_id) as WorkId,
    runId: row.run_id === null || row.run_id === undefined ? null : (String(row.run_id) as RunId),
    checkoutPath: String(row.checkout_path),
    isolationKind: String(row.isolation_kind) as WorkspaceIsolationKind,
    access: String(row.access) as WorkspaceLeaseAccess,
    status: String(row.status) as WorkspaceLeaseStatus,
    baseRef: row.base_ref === null || row.base_ref === undefined ? null : String(row.base_ref),
    refName: row.ref_name === null || row.ref_name === undefined ? null : String(row.ref_name),
    metadata: parseJsonObject(row.metadata_json),
    createdAt: String(row.created_at),
    releasedAt:
      row.released_at === null || row.released_at === undefined ? null : String(row.released_at),
  }
}

function parseExpectedOutputs(raw: unknown): readonly WorkExpectedOutput[] {
  const arr = parseJsonArray<unknown>(raw)
  const out: WorkExpectedOutput[] = []
  for (const item of arr) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push({ title: item.trim() })
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      if (typeof obj.title === 'string' && obj.title.trim().length > 0) {
        out.push({
          title: obj.title,
          ...(typeof obj.kind === 'string' ? { kind: obj.kind } : {}),
          ...(typeof obj.path === 'string' ? { path: obj.path } : {}),
          ...(typeof obj.verification === 'string' ? { verification: obj.verification } : {}),
        })
      }
    }
  }
  return out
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
    expectedOutputs: parseExpectedOutputs(row.expected_outputs_json),
    sizingTier:
      row.sizing_tier === null || row.sizing_tier === undefined
        ? null
        : (String(row.sizing_tier) as WorkSizingTier),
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
    source:
      typeof row.source === 'string' && row.source.length > 0
        ? (row.source as WorkEdgeSource)
        : 'human',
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
    leaseId:
      row.lease_id === null || row.lease_id === undefined ? null : (String(row.lease_id) as LeaseId),
    stopReason:
      row.stop_reason === null || row.stop_reason === undefined
        ? null
        : (String(row.stop_reason) as WorkStopReason),
    stage:
      row.stage === null || row.stage === undefined ? null : (String(row.stage) as WorkStatus),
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
    stage:
      row.stage === null || row.stage === undefined ? null : (String(row.stage) as WorkStatus),
    originRoleId:
      row.origin_role_id === null || row.origin_role_id === undefined
        ? null
        : String(row.origin_role_id),
    mimeType:
      row.mime_type === null || row.mime_type === undefined ? null : String(row.mime_type),
    byteLength:
      row.byte_length === null || row.byte_length === undefined ? null : Number(row.byte_length),
    encoding:
      row.encoding === null || row.encoding === undefined
        ? null
        : (String(row.encoding) as ArtifactEncoding),
    sourceRef:
      row.source_ref === null || row.source_ref === undefined ? null : String(row.source_ref),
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

function assertValidSidecarMessageRole(role: string): asserts role is SidecarMessageRole {
  if (!(SIDECAR_MESSAGE_ROLES as readonly string[]).includes(role)) {
    throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid sidecar message role: ${role}`)
  }
}

function assertPositiveInt(value: number, fieldName: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `${fieldName} must be a positive integer, got ${String(value)}`,
    )
  }
  return value
}

function mapSidecarThreadRow(row: Record<string, unknown>): SidecarThread {
  return {
    id: String(row.id) as SidecarThreadId,
    title: String(row.title),
    modelLabel:
      row.model_label === null || row.model_label === undefined ? null : String(row.model_label),
    viewport: parseJsonObject(row.viewport_json),
    promotedWorkId:
      row.promoted_work_id === null || row.promoted_work_id === undefined
        ? null
        : (String(row.promoted_work_id) as WorkId),
    messageCount: Number(row.message_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function mapSidecarMessageRow(row: Record<string, unknown>): SidecarMessage {
  return {
    seq: Number(row.seq),
    id: String(row.id) as SidecarMessageId,
    threadId: String(row.thread_id) as SidecarThreadId,
    role: String(row.role) as SidecarMessageRole,
    contentMd: String(row.content_md ?? ''),
    meta: parseJsonObject(row.meta_json),
    createdAt: String(row.created_at),
  }
}

function buildSidecarTranscriptMarkdown(
  thread: SidecarThread,
  messages: readonly SidecarMessage[],
): string {
  const lines: string[] = [
    `# ${thread.title}`,
    '',
    `- Sidecar Thread: \`${thread.id}\``,
    `- Created At: \`${thread.createdAt}\``,
  ]
  if (thread.modelLabel) {
    lines.push(`- Model: \`${thread.modelLabel}\``)
  }
  if (Object.keys(thread.viewport).length > 0) {
    lines.push(`- Viewport: \`${JSON.stringify(thread.viewport)}\``)
  }
  lines.push('', '## Conversation', '')

  if (messages.length === 0) {
    lines.push('_No messages recorded._')
  } else {
    for (const msg of messages) {
      const roleLabel = msg.role === 'user' ? 'User' : 'Assistant'
      lines.push(`### ${roleLabel} (${msg.createdAt})`, '', msg.contentMd, '')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}

function deriveSidecarPromotionSummary(
  thread: SidecarThread,
  messages: readonly SidecarMessage[],
): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.contentMd.trim().length > 0)
  const raw = firstUser ? firstUser.contentMd.replace(/\s+/g, ' ').trim() : thread.title
  return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw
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
  // Execution Leases (Schema v4, 1:N Workspace Isolation Leases)
  // --------------------------------------------------------------------------

  createLease(input: CreateExecutionLeaseInput): ExecutionLease {
    const checkoutPath = typeof input.checkoutPath === 'string' ? input.checkoutPath.trim() : ''
    if (checkoutPath.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Execution lease checkoutPath must not be empty')
    }
    if (!(WORKSPACE_ISOLATION_KINDS as readonly string[]).includes(input.isolationKind)) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `Invalid isolationKind '${String(input.isolationKind)}'`,
      )
    }
    const access: WorkspaceLeaseAccess = input.access ?? 'read_write'
    if (!(WORKSPACE_LEASE_ACCESS_MODES as readonly string[]).includes(access)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid lease access '${String(access)}'`)
    }
    const status: WorkspaceLeaseStatus = input.status ?? 'active'
    if (!(WORKSPACE_LEASE_STATUSES as readonly string[]).includes(status)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid lease status '${String(status)}'`)
    }

    return this.store.transaction(() => {
      if (!this.getMount(input.mountId)) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Workspace mount not found: ${input.mountId}`, {
          mountId: input.mountId,
        })
      }
      this.requireWork(input.workId)
      if (input.runId !== undefined && input.runId !== null) {
        this.requireRun(input.runId)
      }

      const id = this.idGen.next('lse') as LeaseId
      const now = this.store.clock.nowIso()
      const releasedAt = status === 'released' ? now : null
      this.store.run(
        `INSERT INTO execution_leases (
          id, mount_id, work_id, run_id, checkout_path, isolation_kind,
          access, status, base_ref, ref_name, metadata_json, created_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.mountId,
          input.workId,
          input.runId ?? null,
          checkoutPath,
          input.isolationKind,
          access,
          status,
          input.baseRef ?? null,
          input.refName ?? null,
          JSON.stringify(input.metadata ?? {}),
          now,
          releasedAt,
        ],
      )
      return this.getLease(id)!
    })
  }

  getLease(id: LeaseId): ExecutionLease | null {
    const row = this.store.get('SELECT * FROM execution_leases WHERE id = ?', [id])
    return row ? mapExecutionLeaseRow(row) : null
  }

  requireLease(id: LeaseId): ExecutionLease {
    const lease = this.getLease(id)
    if (!lease) {
      throw new WorkKernelError('ERR_NOT_FOUND', `Execution lease not found: ${id}`, {
        leaseId: id,
      })
    }
    return lease
  }

  listLeases(filter: ListExecutionLeasesFilter = {}): ExecutionLease[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.workId !== undefined) {
      clauses.push('work_id = ?')
      params.push(filter.workId)
    }
    if (filter.mountId !== undefined) {
      clauses.push('mount_id = ?')
      params.push(filter.mountId)
    }
    if (filter.runId !== undefined) {
      if (filter.runId === null) {
        clauses.push('run_id IS NULL')
      } else {
        clauses.push('run_id = ?')
        params.push(filter.runId)
      }
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
      params.push(...filter.statuses)
    }
    if (filter.access !== undefined) {
      clauses.push('access = ?')
      params.push(filter.access)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) {
      params.push(filter.limit)
    }
    return this.store
      .all(
        `SELECT * FROM execution_leases ${where} ORDER BY created_at DESC, id DESC ${limitSql}`,
        params,
      )
      .map(mapExecutionLeaseRow)
  }

  findActiveWriteLeaseForWork(workId: WorkId, mountId?: MountId): ExecutionLease | null {
    const row = mountId
      ? this.store.get(
          `SELECT * FROM execution_leases
           WHERE work_id = ? AND mount_id = ? AND status = 'active' AND access = 'read_write'
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [workId, mountId],
        )
      : this.store.get(
          `SELECT * FROM execution_leases
           WHERE work_id = ? AND status = 'active' AND access = 'read_write'
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [workId],
        )
    return row ? mapExecutionLeaseRow(row) : null
  }

  updateLeaseMetadata(
    id: LeaseId,
    metadataPatch: Readonly<Record<string, unknown>>,
  ): ExecutionLease {
    return this.store.transaction(() => {
      const current = this.requireLease(id)
      const nextMetadata: Record<string, unknown> = {
        ...current.metadata,
        ...metadataPatch,
      }
      this.store.run(
        `UPDATE execution_leases
         SET metadata_json = ?
         WHERE id = ?`,
        [JSON.stringify(nextMetadata), id],
      )
      return this.requireLease(id)
    })
  }

  releaseLease(
    id: LeaseId,
    opts?: { readonly metadata?: Readonly<Record<string, unknown>> },
  ): ExecutionLease {
    return this.store.transaction(() => {
      const current = this.requireLease(id)
      const now = this.store.clock.nowIso()
      const nextMetadata = opts?.metadata
        ? { ...current.metadata, ...opts.metadata }
        : current.metadata
      const releasedAt = current.releasedAt ?? now
      this.store.run(
        `UPDATE execution_leases
         SET status = 'released', released_at = ?, metadata_json = ?
         WHERE id = ?`,
        [releasedAt, JSON.stringify(nextMetadata), id],
      )
      return this.requireLease(id)
    })
  }

  markLeaseOrphaned(
    id: LeaseId,
    opts?: { readonly reason?: string; readonly metadata?: Readonly<Record<string, unknown>> },
  ): ExecutionLease {
    return this.store.transaction(() => {
      const current = this.requireLease(id)
      const nextMetadata: Record<string, unknown> = {
        ...current.metadata,
        ...(opts?.metadata ?? {}),
      }
      if (opts?.reason !== undefined) {
        nextMetadata.orphanReason = opts.reason
      }
      this.store.run(
        `UPDATE execution_leases
         SET status = 'orphaned', metadata_json = ?
         WHERE id = ?`,
        [JSON.stringify(nextMetadata), id],
      )
      return this.requireLease(id)
    })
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
        acceptance_json, anchors_json, traits_json, expected_outputs_json, sizing_tier,
        priority_score, ttl_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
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
        JSON.stringify(input.expectedOutputs ?? []),
        input.sizingTier ?? null,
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

      const nextStatus = patch.status ?? current.status
      let resolvedTraits: Readonly<Record<string, unknown>> = patch.traits ?? current.traits
      const enteringBlockedFromMainline =
        nextStatus === 'blocked' &&
        current.status !== 'blocked' &&
        isMainlineWorkStatus(current.status)
      const leavingBlockedToMainline =
        current.status === 'blocked' &&
        isMainlineWorkStatus(nextStatus) &&
        resolvedTraits.blockedFromStage !== undefined
      const clearingDiscussing =
        nextStatus !== 'shaping' &&
        current.status !== nextStatus &&
        resolvedTraits.discussing === true

      if (
        enteringBlockedFromMainline ||
        leavingBlockedToMainline ||
        clearingDiscussing
      ) {
        const mutableTraits: Record<string, unknown> = { ...resolvedTraits }
        const callerExplicitlyChangedBlockedFrom =
          patch.traits !== undefined &&
          'blockedFromStage' in patch.traits &&
          patch.traits.blockedFromStage !== current.traits.blockedFromStage
        if (enteringBlockedFromMainline && !callerExplicitlyChangedBlockedFrom) {
          mutableTraits.blockedFromStage = current.status
        }
        if (leavingBlockedToMainline) {
          delete mutableTraits.blockedFromStage
        }
        if (clearingDiscussing) {
          delete mutableTraits.discussing
        }
        resolvedTraits = mutableTraits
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
          expected_outputs_json = ?,
          sizing_tier = ?,
          priority_score = ?,
          ttl_at = ?,
          revision = revision + 1,
          updated_at = ?
        WHERE id = ?`,
        [
          nextTitle,
          patch.summary ?? current.summary,
          patch.livingSpec ?? current.livingSpec,
          nextStatus,
          patch.cadence ?? current.cadence,
          JSON.stringify(patch.cadenceState ?? current.cadenceState),
          patch.autonomy ?? current.autonomy,
          (patch.prototypeMode ?? current.prototypeMode) ? 1 : 0,
          patch.workspaceMountId !== undefined ? patch.workspaceMountId : current.workspaceMountId,
          patch.projectKey !== undefined ? patch.projectKey : current.projectKey,
          JSON.stringify(patch.acceptance ?? current.acceptance),
          JSON.stringify(patch.anchors ?? current.anchors),
          JSON.stringify(resolvedTraits),
          JSON.stringify(patch.expectedOutputs ?? current.expectedOutputs),
          patch.sizingTier !== undefined ? patch.sizingTier : current.sizingTier,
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
      plan_review: 0,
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
    readonly source?: WorkEdgeSource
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
        const nextReason =
          input.reason !== undefined ? input.reason : String(existing.reason ?? '')
        const nextSource =
          input.source !== undefined
            ? input.source
            : String(existing.source ?? 'human')
        if (
          nextReason !== String(existing.reason ?? '') ||
          nextSource !== String(existing.source ?? 'human')
        ) {
          this.store.run(
            'UPDATE work_edges SET reason = ?, source = ? WHERE from_id = ? AND to_id = ? AND kind = ?',
            [nextReason, nextSource, input.fromId, input.toId, input.kind],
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
        `INSERT INTO work_edges (from_id, to_id, kind, reason, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [input.fromId, input.toId, input.kind, input.reason ?? '', input.source ?? 'human', now],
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
        summary, lease_id, stop_reason, stage, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0.0, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        input.workId ?? null,
        input.kind,
        input.executorId,
        input.status ?? 'queued',
        input.summary ?? '',
        input.leaseId ?? null,
        input.stopReason ?? null,
        input.stage ?? null,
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
          lease_id = ?,
          stop_reason = ?,
          stage = ?,
          ended_at = ?
        WHERE id = ?`,
        [
          nextStatus,
          patch.inputsDelivered ?? current.inputsDelivered,
          patch.inputsRead ?? current.inputsRead,
          patch.spawnsUsed ?? current.spawnsUsed,
          patch.contextWatermark ?? current.contextWatermark,
          patch.summary ?? current.summary,
          patch.leaseId !== undefined ? patch.leaseId : current.leaseId,
          patch.stopReason !== undefined ? patch.stopReason : current.stopReason,
          patch.stage !== undefined ? patch.stage : current.stage,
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
      const work = this.requireWork(input.workId)
      if (input.runId) {
        this.requireRun(input.runId)
      }

      const resolvedStage: MainlineWorkStatus =
        input.stage !== undefined && input.stage !== null && isMainlineWorkStatus(input.stage)
          ? input.stage
          : resolveMainlineStageForWork(this, work)

      if (input.contentHash !== undefined && !SHA256_HEX_RE.test(input.contentHash)) {
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Invalid artifact contentHash '${input.contentHash}': expected 64 lowercase hex SHA-256 characters`,
        )
      }

      let contentHash = input.contentHash
      let computedByteLength: number | null = input.byteLength ?? null
      let computedEncoding: ArtifactEncoding | null = input.encoding ?? null
      if (input.content !== undefined) {
        const writeRes = this.store.writeCasBlob(input.content)
        contentHash = writeRes.contentHash
        if (computedByteLength === null) {
          computedByteLength = writeRes.byteLength
        }
        if (computedEncoding === null) {
          computedEncoding = typeof input.content === 'string' ? 'utf8' : 'binary'
        }
      } else if (!contentHash) {
        const writeRes = this.store.writeCasBlob(
          input.l1Summary ?? JSON.stringify(input.l2Detail ?? {}),
        )
        contentHash = writeRes.contentHash
        if (computedByteLength === null) {
          computedByteLength = writeRes.byteLength
        }
        if (computedEncoding === null) {
          computedEncoding = 'utf8'
        }
      }

      if (input.id !== undefined && (!input.id.startsWith('art_') || input.id.length <= 4)) {
        throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid artifact id '${input.id}'`)
      }
      const id = input.id ?? (this.idGen.next('art') as ArtifactId)
      const now = this.store.clock.nowIso()
      this.store.run(
        `INSERT INTO artifacts (
          id, work_id, run_id, kind, title, content_hash,
          dep_anchors_json, freshness, l1_summary, l2_detail_json,
          stage, origin_role_id, mime_type, byte_length, encoding, source_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          resolvedStage,
          input.originRoleId ?? null,
          input.mimeType ?? null,
          computedByteLength,
          computedEncoding,
          input.sourceRef ?? null,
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

  findArtifactBySourceRefAndHash(
    workId: WorkId,
    sourceRef: string,
    contentHash: string,
  ): Artifact | null {
    const row = this.store.get(
      `SELECT * FROM artifacts
       WHERE work_id = ? AND source_ref = ? AND content_hash = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [workId, sourceRef, contentHash],
    )
    return row ? mapArtifactRow(row) : null
  }

  listArtifacts(
    filter: {
      readonly workId?: WorkId
      readonly kinds?: readonly ArtifactKind[]
      readonly freshness?: ArtifactFreshness
      readonly stage?: WorkStatus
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
    if (filter.stage !== undefined) {
      clauses.push('stage = ?')
      params.push(filter.stage)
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

  readArtifactContent(
    id: ArtifactId,
    opts?: CasReadOptions,
  ): ArtifactContentReadResult | null {
    const artifact = this.getArtifact(id)
    if (!artifact) return null
    const cas = this.store.readCasBlob(artifact.contentHash, opts)
    if (!cas) return null
    return {
      ...cas,
      contentHash: artifact.contentHash,
      encoding: artifact.encoding ?? 'utf8',
      ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
    }
  }

  readArtifactBinary(
    id: ArtifactId,
    opts?: { readonly maxBytes?: number },
  ): CasBinaryReadResult | null {
    const artifact = this.getArtifact(id)
    if (!artifact) return null
    return this.store.readCasBlobBinary(artifact.contentHash, opts)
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
  // Bounded Sidecar Ask Threads & Messages (Schema v3)
  // --------------------------------------------------------------------------

  listSidecarThreads(filter: ListSidecarThreadsFilter = {}): SidecarThread[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []

    if (filter.includePromoted === false) {
      clauses.push('promoted_work_id IS NULL')
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limitSql = filter.limit !== undefined ? 'LIMIT ?' : ''
    if (filter.limit !== undefined) {
      const limit = Math.min(500, assertPositiveInt(Math.trunc(filter.limit), 'limit'))
      params.push(limit)
    }

    return this.store
      .all(`SELECT * FROM sidecar_threads ${where} ORDER BY updated_at DESC, id DESC ${limitSql}`, params)
      .map(mapSidecarThreadRow)
  }

  getSidecarThreadRecord(threadId: SidecarThreadId): SidecarThread | null {
    const row = this.store.get('SELECT * FROM sidecar_threads WHERE id = ?', [threadId])
    return row ? mapSidecarThreadRow(row) : null
  }

  getSidecarThread(threadId: SidecarThreadId): SidecarThreadWithMessages | null {
    const thread = this.getSidecarThreadRecord(threadId)
    if (!thread) return null
    const messages = this.store
      .all('SELECT * FROM sidecar_messages WHERE thread_id = ? ORDER BY seq ASC', [threadId])
      .map(mapSidecarMessageRow)
    return { thread, messages }
  }

  createSidecarThread(input: CreateSidecarThreadInput): SidecarThread {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (title.length === 0) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Sidecar thread title must not be empty')
    }
    const maxUnpromoted =
      input.maxUnpromotedThreads !== undefined
        ? assertPositiveInt(input.maxUnpromotedThreads, 'maxUnpromotedThreads')
        : MAX_UNPROMOTED_SIDECAR_THREADS
    const modelLabel =
      typeof input.modelLabel === 'string' && input.modelLabel.trim().length > 0
        ? input.modelLabel.trim()
        : null

    return this.store.transaction(() => {
      const id = this.idGen.next('sct') as SidecarThreadId
      const now = this.store.clock.nowIso()

      this.store.run(
        `INSERT INTO sidecar_threads (
          id, title, model_label, viewport_json, promoted_work_id,
          message_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, 0, ?, ?)`,
        [id, title, modelLabel, JSON.stringify(input.viewport ?? {}), now, now],
      )

      // FIFO eviction of oldest unpromoted threads beyond maxUnpromoted (default 30);
      // exclude the newly inserted row so same-ms bursts or backward clock steps never self-evict.
      // promoted_work_id IS NOT NULL rows are preserved and ON DELETE CASCADE clears child messages.
      this.store.run(
        `DELETE FROM sidecar_threads
         WHERE promoted_work_id IS NULL
           AND id <> ?
           AND id NOT IN (
             SELECT id FROM sidecar_threads
             WHERE promoted_work_id IS NULL
               AND id <> ?
             ORDER BY updated_at DESC, id DESC
             LIMIT ?
           )`,
        [id, id, Math.max(0, maxUnpromoted - 1)],
      )

      return this.getSidecarThreadRecord(id)!
    })
  }

  appendSidecarMessage(input: AppendSidecarMessageInput): SidecarMessage {
    assertValidSidecarMessageRole(input.role)
    if (typeof input.contentMd !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Sidecar message contentMd must be a string')
    }
    const maxMessages =
      input.maxMessagesPerThread !== undefined
        ? assertPositiveInt(input.maxMessagesPerThread, 'maxMessagesPerThread')
        : MAX_SIDECAR_MESSAGES_PER_THREAD

    return this.store.transaction(() => {
      const existing = this.getSidecarThreadRecord(input.threadId)
      if (!existing) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Sidecar thread not found: ${input.threadId}`, {
          threadId: input.threadId,
        })
      }

      const id = this.idGen.next('scm') as SidecarMessageId
      const now = this.store.clock.nowIso()
      const createdAt = input.createdAt ?? now

      const res = this.store.run(
        `INSERT INTO sidecar_messages (
          id, thread_id, role, content_md, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.threadId,
          input.role,
          input.contentMd,
          JSON.stringify(input.meta ?? {}),
          createdAt,
        ],
      )

      // Prune oldest messages beyond maxMessages (default 60) for this thread
      this.store.run(
        `DELETE FROM sidecar_messages
         WHERE thread_id = ?
           AND seq NOT IN (
             SELECT seq FROM sidecar_messages
             WHERE thread_id = ?
             ORDER BY seq DESC
             LIMIT ?
           )`,
        [input.threadId, input.threadId, maxMessages],
      )

      // Recompute exact message_count and touch updated_at atomically
      this.store.run(
        `UPDATE sidecar_threads
         SET message_count = (SELECT COUNT(*) FROM sidecar_messages WHERE thread_id = ?),
             updated_at = ?
         WHERE id = ?`,
        [input.threadId, now, input.threadId],
      )

      const row = this.store.get('SELECT * FROM sidecar_messages WHERE seq = ?', [
        res.lastInsertRowid,
      ])
      return mapSidecarMessageRow(row!)
    })
  }

  updateSidecarMessageContent(
    id: SidecarMessageId,
    contentOrPatch: string | UpdateSidecarMessageContentInput,
    opts?: { readonly meta?: Readonly<Record<string, unknown>> },
  ): SidecarMessage {
    const contentMd = typeof contentOrPatch === 'string' ? contentOrPatch : contentOrPatch.contentMd
    const nextMeta =
      typeof contentOrPatch === 'string' ? opts?.meta : (contentOrPatch.meta ?? opts?.meta)

    if (typeof contentMd !== 'string') {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'Sidecar message contentMd must be a string')
    }

    return this.store.transaction(() => {
      const existingRow = this.store.get('SELECT * FROM sidecar_messages WHERE id = ?', [id])
      if (!existingRow) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Sidecar message not found: ${id}`, {
          messageId: id,
        })
      }
      const current = mapSidecarMessageRow(existingRow)
      const now = this.store.clock.nowIso()

      this.store.run(
        `UPDATE sidecar_messages
         SET content_md = ?, meta_json = ?
         WHERE id = ?`,
        [contentMd, JSON.stringify(nextMeta ?? current.meta), id],
      )

      this.store.run('UPDATE sidecar_threads SET updated_at = ? WHERE id = ?', [
        now,
        current.threadId,
      ])

      return mapSidecarMessageRow(this.store.get('SELECT * FROM sidecar_messages WHERE id = ?', [id])!)
    })
  }

  deleteSidecarThread(threadId: SidecarThreadId): boolean {
    const res = this.store.run('DELETE FROM sidecar_threads WHERE id = ?', [threadId])
    return res.changes > 0
  }

  promoteSidecarToWork(input: PromoteSidecarToWorkInput): PromoteSidecarToWorkResult {
    const actor = input.actor ?? 'human'
    if (
      input.status !== undefined &&
      !(WORK_STATUSES as readonly string[]).includes(input.status)
    ) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid work status: ${String(input.status)}`)
    }

    return this.store.transaction(() => {
      const loaded = this.getSidecarThread(input.threadId)
      if (!loaded) {
        throw new WorkKernelError('ERR_NOT_FOUND', `Sidecar thread not found: ${input.threadId}`, {
          threadId: input.threadId,
        })
      }
      if (loaded.thread.promotedWorkId !== null) {
        throw new WorkKernelError(
          'ERR_CONFLICT',
          `Sidecar thread ${input.threadId} is already promoted to work ${loaded.thread.promotedWorkId}`,
          { threadId: input.threadId, promotedWorkId: loaded.thread.promotedWorkId },
        )
      }

      const title = (input.title ?? loaded.thread.title).trim()
      if (title.length === 0) {
        throw new WorkKernelError('ERR_INVALID_INPUT', 'Promoted work title must not be empty')
      }

      if (input.workspaceMountId !== undefined && input.workspaceMountId !== null) {
        if (!this.getMount(input.workspaceMountId)) {
          throw new WorkKernelError(
            'ERR_NOT_FOUND',
            `Workspace mount not found: ${input.workspaceMountId}`,
            { workspaceMountId: input.workspaceMountId },
          )
        }
      }

      const work = this.createWork({
        title,
        summary: input.summary ?? deriveSidecarPromotionSummary(loaded.thread, loaded.messages),
        livingSpec: input.livingSpec ?? '',
        status: input.status ?? 'shaping',
        projectKey: input.projectKey ?? null,
        workspaceMountId: input.workspaceMountId ?? null,
        acceptance: input.acceptance ?? [],
        traits: {
          ...(input.traits ?? {}),
          promotedFromSidecarThreadId: loaded.thread.id,
        },
      })

      const transcriptMd = buildSidecarTranscriptMarkdown(loaded.thread, loaded.messages)
      const artifact = this.createArtifact({
        workId: work.id,
        kind: 'note',
        title: `Sidecar note: ${work.title}`,
        content: transcriptMd,
        l1Summary: `Promoted from sidecar thread ${loaded.thread.id} (${loaded.messages.length} messages)`,
        l2Detail: {
          source: 'sidecar',
          threadId: loaded.thread.id,
          modelLabel: loaded.thread.modelLabel,
          messageCount: loaded.messages.length,
          viewport: loaded.thread.viewport,
        },
      })

      const now = this.store.clock.nowIso()
      this.store.run(
        `UPDATE sidecar_threads
         SET promoted_work_id = ?, updated_at = ?
         WHERE id = ?`,
        [work.id, now, loaded.thread.id],
      )

      this.appendEvent({
        workId: work.id,
        actor,
        type: 'work.created',
        payload: {
          title: work.title,
          status: work.status,
          source: 'sidecar',
          sidecarThreadId: loaded.thread.id,
        },
      })
      this.appendEvent({
        workId: work.id,
        actor,
        type: 'artifact.recorded',
        payload: {
          artifactId: artifact.id,
          kind: artifact.kind,
          title: artifact.title,
          contentHash: artifact.contentHash,
        },
      })
      this.appendEvent({
        workId: work.id,
        actor,
        type: 'sidecar.promoted',
        payload: {
          threadId: loaded.thread.id,
          workId: work.id,
          artifactId: artifact.id,
          messageCount: loaded.messages.length,
        },
      })

      const thread = this.getSidecarThreadRecord(loaded.thread.id)!
      return { thread, work, artifact }
    })
  }
}

/**
 * Resolve the canonical mainline stage (`shaping | plan_review | ready | active | review | done`)
 * for a Work at artifact write time:
 * - Mainline status -> use directly.
 * - `blocked` -> inspect `work.traits.blockedFromStage`, else most recent `work.status_changed`
 *   event's mainline stage (`from` when transitioning to `blocked`, else `to` / `from`), fallback `'active'`.
 * - Terminal (`composted` | `superseded`) -> most recent mainline stage from `work.status_changed`
 *   (or `blockedFromStage`), fallback `'done'`.
 */
export function resolveMainlineStageForWork(repo: WorkRepo, work: Work): MainlineWorkStatus {
  if (isMainlineWorkStatus(work.status)) {
    return work.status
  }
  if (work.status === 'blocked') {
    if (isMainlineWorkStatus(work.traits.blockedFromStage)) {
      return work.traits.blockedFromStage
    }
    const statusEvents = repo.listEvents({
      workId: work.id,
      type: 'work.status_changed',
      order: 'desc',
      limit: 30,
    })
    for (const ev of statusEvents) {
      if (ev.payload.to === 'blocked' && isMainlineWorkStatus(ev.payload.from)) {
        return ev.payload.from
      }
      if (isMainlineWorkStatus(ev.payload.to)) {
        return ev.payload.to
      }
      if (isMainlineWorkStatus(ev.payload.from)) {
        return ev.payload.from
      }
    }
    return 'active'
  }
  const statusEvents = repo.listEvents({
    workId: work.id,
    type: 'work.status_changed',
    order: 'desc',
    limit: 30,
  })
  for (const ev of statusEvents) {
    if (isMainlineWorkStatus(ev.payload.to)) {
      return ev.payload.to
    }
    if (isMainlineWorkStatus(ev.payload.from)) {
      return ev.payload.from
    }
  }
  if (isMainlineWorkStatus(work.traits.blockedFromStage)) {
    return work.traits.blockedFromStage
  }
  return 'done'
}
