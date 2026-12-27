import type {
  BridgePendingInteractionDto,
  WorkBridgeResponse,
  WorkDigestResponse,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
} from '@metis/protocol'
import type {
  AttentionItem,
  AttentionSummary,
  SessionRunStatus,
  WorkbenchSession,
  WorkbenchState,
} from './workbench-types.js'

const STATUS_PRIORITY: Readonly<Record<SessionRunStatus, number>> = {
  needs_approval: 0,
  needs_input: 1,
  running: 2,
  error: 3,
  idle: 4,
}

export function isActiveSessionStatus(status: SessionRunStatus): boolean {
  return status === 'running' || status === 'needs_approval' || status === 'needs_input'
}

export function comparePinnedOrderUpdated(a: WorkbenchSession, b: WorkbenchSession): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  const orderA = a.orderIndex ?? Number.POSITIVE_INFINITY
  const orderB = b.orderIndex ?? Number.POSITIVE_INFINITY
  if (orderA !== orderB) return orderA - orderB
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  return a.id.localeCompare(b.id)
}

function compareByStatus(a: WorkbenchSession, b: WorkbenchSession): number {
  const statusDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
  if (statusDiff !== 0) return statusDiff
  return comparePinnedOrderUpdated(a, b)
}

function buildNodeLabelMap(state: WorkbenchState): Map<string, string> {
  const labels = new Map<string, string>()
  for (const node of state.nodes) {
    labels.set(node.id, node.label.toLowerCase())
  }
  return labels
}

function matchesSessionFilters(
  session: WorkbenchSession,
  state: WorkbenchState,
  query: string,
  nodeLabels: Map<string, string>,
): boolean {
  if (state.activeNodeScope !== 'all' && session.nodeId !== state.activeNodeScope) {
    return false
  }
  if (query.length === 0) return true

  const hostLabel = nodeLabels.get(session.nodeId) ?? ''
  return (
    session.title.toLowerCase().includes(query) ||
    session.workspaceName.toLowerCase().includes(query) ||
    session.workspacePath.toLowerCase().includes(query) ||
    (session.branch?.toLowerCase().includes(query) ?? false) ||
    (session.previewText?.toLowerCase().includes(query) ?? false) ||
    hostLabel.includes(query)
  )
}

/**
 * Returns non-archived sessions filtered by `activeNodeScope` and `filterQuery`,
 * sorted by status priority (in `status` mode) or pinned + orderIndex / updatedAt (in `project` mode).
 */
export function selectVisibleSessions(state: WorkbenchState): WorkbenchSession[] {
  const query = state.filterQuery.trim().toLowerCase()
  const nodeLabels = query.length > 0 ? buildNodeLabelMap(state) : new Map<string, string>()
  const visible = state.sessions.filter(
    (session) => !session.archived && matchesSessionFilters(session, state, query, nodeLabels),
  )
  const comparator = state.groupMode === 'status' ? compareByStatus : comparePinnedOrderUpdated
  return visible.sort(comparator)
}

/**
 * Returns archived sessions filtered by `activeNodeScope` and `filterQuery`.
 * Orthogonal to `groupMode`: archived sessions stay separated in both `status` and `project` views.
 */
export function selectArchivedSessions(state: WorkbenchState): WorkbenchSession[] {
  const query = state.filterQuery.trim().toLowerCase()
  const nodeLabels = query.length > 0 ? buildNodeLabelMap(state) : new Map<string, string>()
  return state.sessions
    .filter((session) => session.archived && matchesSessionFilters(session, state, query, nodeLabels))
    .sort((a, b) => (b.updatedAt !== a.updatedAt ? b.updatedAt - a.updatedAt : a.id.localeCompare(b.id)))
}

/**
 * Aggregates approval, question, running, and total attention counts across hosts.
 * Pass `scope` to narrow to a single node; defaults to `'all'` (multi-host global summary).
 */
export function selectAttentionSummary(
  state: WorkbenchState,
  scope: 'all' | string = 'all',
): AttentionSummary {
  let approvalCount = 0
  let questionCount = 0
  for (const item of state.attentionItems) {
    if (scope !== 'all' && item.nodeId !== scope) continue
    if (item.kind === 'approval') approvalCount += 1
    else if (item.kind === 'question') questionCount += 1
  }

  let runningCount = 0
  const nodesWithLoadedSessions = new Set<string>()
  for (const session of state.sessions) {
    if (scope !== 'all' && session.nodeId !== scope) continue
    nodesWithLoadedSessions.add(session.nodeId)
    if (!session.archived && session.status === 'running') {
      runningCount += 1
    }
  }

  for (const node of state.nodes) {
    if (scope !== 'all' && node.id !== scope) continue
    if (!nodesWithLoadedSessions.has(node.id) && node.runningCount > 0) {
      runningCount += node.runningCount
    }
  }

  return {
    approvalCount,
    questionCount,
    runningCount,
    totalAttention: approvalCount + questionCount,
  }
}

export function selectActiveSession(state: WorkbenchState): WorkbenchSession | null {
  if (state.activeSessionId === null) return null
  return state.sessions.find((session) => session.id === state.activeSessionId) ?? null
}

/**
 * Pure helper that reorders `draggedSessionId` to the slot of `targetSessionId`
 * within the same host and workspace. Returns `null` when the move is invalid or a no-op.
 */
export function computeReorderedWorkspaceSessions(
  sessions: readonly WorkbenchSession[],
  draggedSessionId: string,
  targetSessionId: string,
): WorkbenchSession[] | null {
  if (draggedSessionId === targetSessionId) return null
  const dragged = sessions.find((item) => item.id === draggedSessionId)
  const target = sessions.find((item) => item.id === targetSessionId)
  if (!dragged || !target || dragged.archived || target.archived) return null
  if (dragged.nodeId !== target.nodeId || dragged.workspaceId !== target.workspaceId) return null

  const inWorkspace = sessions
    .filter(
      (item) =>
        !item.archived && item.nodeId === dragged.nodeId && item.workspaceId === dragged.workspaceId,
    )
    .sort(comparePinnedOrderUpdated)
  const fromIndex = inWorkspace.findIndex((item) => item.id === draggedSessionId)
  const toIndex = inWorkspace.findIndex((item) => item.id === targetSessionId)
  if (fromIndex === -1 || toIndex === -1) return null

  const [moved] = inWorkspace.splice(fromIndex, 1)
  if (!moved) return null
  inWorkspace.splice(toIndex, 0, moved)

  const orderById = new Map<string, number>()
  for (let i = 0; i < inWorkspace.length; i += 1) {
    const item = inWorkspace[i]
    if (item) orderById.set(item.id, i)
  }
  return sessions.map((item) => {
    const nextOrder = orderById.get(item.id)
    if (nextOrder === undefined) return item
    return {
      ...item,
      orderIndex: nextOrder,
      pinned: item.id === draggedSessionId ? target.pinned : item.pinned,
    }
  })
}

// ---------------------------------------------------------------------------
// Phase 2 · Unified Decision Queue, Live Activity Strip & Bounded Nav Stack
// ---------------------------------------------------------------------------

export type UnifiedDecisionKind =
  | 'approval'
  | 'question'
  | 'elicitation'
  | 'work_conflict'
  | 'work_review'
  | 'work_triage'

export type UnifiedDecisionSource = 'session' | 'work'

export type UnifiedDecisionRisk =
  | 'destructive'
  | 'high'
  | 'medium'
  | 'write'
  | 'low'
  | 'read'

export interface UnifiedDecisionItem {
  readonly id: string
  readonly source: UnifiedDecisionSource
  readonly kind: UnifiedDecisionKind
  readonly blocking: boolean
  readonly hostId: string
  readonly hostLabel: string
  readonly project: string
  readonly title: string
  readonly summary: string
  readonly riskLevel?: UnifiedDecisionRisk
  readonly sessionId?: string
  readonly workId?: WorkId
  readonly createdAtMs: number
  readonly isActive: boolean
}

export interface UnifiedDecisionQueueResult {
  readonly items: readonly UnifiedDecisionItem[]
  readonly totalCount: number
  readonly blockingCount: number
  readonly approvalCount: number
  readonly questionCount: number
  readonly reviewCount: number
  readonly conflictCount: number
  readonly triageCount: number
  readonly hostScope: 'all' | string
  readonly projectFilter: string
}

export interface DecisionQueueSessionLike {
  readonly id: string
  readonly nodeId?: string
  readonly hostId?: string
  readonly hostName?: string
  readonly workspaceName?: string
  readonly workspacePath?: string
  readonly project?: string
  readonly cwd?: string
  readonly title: string
  readonly status: string
  readonly archived?: boolean
  readonly isDraft?: boolean
  readonly origin?: string
  readonly updatedAt?: number
  readonly updatedAtMs?: number
  readonly elapsed?: string
  readonly roleId?: string
  readonly roleName?: string
  readonly pendingWorkId?: WorkId
}

export interface DecisionQueueApprovalLike {
  readonly id: string
  readonly sessionId: string
  readonly hostId?: string
  readonly hostName?: string
  readonly cwd?: string
  readonly toolName?: string
  readonly command?: string
  readonly reason?: string
  readonly riskLevel?: string
  readonly receivedAtMs?: number
}

export interface DecisionQueueQuestionLike {
  readonly id: string
  readonly sessionId: string
  readonly prompt?: string
  readonly mode?: string
  readonly title?: string
  readonly message?: string
  readonly receivedAtMs?: number
}

export interface DecisionQueueWorkHostLike {
  readonly status?: string
  readonly digest?: Pick<WorkDigestResponse, 'conflictCards' | 'pendingReviewCards'> | null
  readonly works?: readonly WorkRecordDto[]
  readonly bridge?: Pick<
    WorkBridgeResponse,
    'pendingInteractions' | 'sessionBindings'
  > | null
}

/**
 * Structural input contract accepted directly by both `WorkbenchState`
 * (`@metis/client-core`) and Desktop `DesktopSnapshot` without casts.
 */
export interface UnifiedDecisionQueueInput {
  readonly nodes?: readonly { readonly id: string; readonly label: string }[]
  readonly hosts?: readonly {
    readonly id: string
    readonly name: string
    readonly lifecycle?: string
  }[]
  readonly hiddenHostIds?: readonly string[]
  readonly activeSessionId?: string | null
  readonly sessions?: readonly DecisionQueueSessionLike[]
  readonly attentionItems?: readonly AttentionItem[]
  readonly pendingApprovalsBySession?: Readonly<
    Record<string, DecisionQueueApprovalLike | undefined>
  >
  readonly pendingQuestionsBySession?: Readonly<
    Record<string, DecisionQueueQuestionLike | undefined>
  >
  readonly workByNode?: Readonly<
    Record<string, DecisionQueueWorkHostLike | undefined>
  >
  readonly works?: readonly WorkRecordDto[]
  readonly conflictCards?: readonly WorkGlassBoxCardDto[]
  readonly pendingReviewCards?: readonly WorkGlassBoxCardDto[]
  readonly pendingInteractions?: readonly BridgePendingInteractionDto[]
  readonly defaultHostId?: string
}

function compareCodePoint(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function parseTimestampMs(raw: string | number | undefined | null): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

function normalizeProjectToken(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase()
}

function inferProjectFromPath(pathValue: string | undefined): string {
  if (!pathValue) return ''
  const cleaned = pathValue.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

function resolveSessionHostId(
  session: DecisionQueueSessionLike,
  fallbackHostId: string,
): string {
  return session.hostId ?? session.nodeId ?? fallbackHostId
}

function resolveSessionProject(session: DecisionQueueSessionLike): string {
  const direct = session.project ?? session.workspaceName ?? ''
  if (direct.trim().length > 0) return direct.trim()
  return inferProjectFromPath(session.cwd ?? session.workspacePath)
}

function resolveSessionUpdatedAtMs(session: DecisionQueueSessionLike): number {
  if (typeof session.updatedAtMs === 'number' && Number.isFinite(session.updatedAtMs)) {
    return session.updatedAtMs
  }
  if (typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)) {
    return session.updatedAt
  }
  return 0
}

function normalizeRiskLevel(raw: string | undefined): UnifiedDecisionRisk | undefined {
  switch (raw) {
    case 'destructive':
    case 'critical':
      return 'destructive'
    case 'high':
      return 'high'
    case 'medium':
      return 'medium'
    case 'write':
      return 'write'
    case 'low':
      return 'low'
    case 'read':
      return 'read'
    default:
      return undefined
  }
}

function getDecisionPriorityRank(item: UnifiedDecisionItem): number {
  if (
    item.kind === 'approval' &&
    (item.riskLevel === 'destructive' || item.riskLevel === 'high')
  ) {
    return 0
  }
  switch (item.kind) {
    case 'approval':
      return 1
    case 'question':
    case 'elicitation':
      return 2
    case 'work_conflict':
      return 3
    case 'work_review':
      return 4
    case 'work_triage':
      return 5
  }
}

function compareDecisionItems(a: UnifiedDecisionItem, b: UnifiedDecisionItem): number {
  if (a.blocking !== b.blocking) return a.blocking ? -1 : 1
  const rankDiff = getDecisionPriorityRank(a) - getDecisionPriorityRank(b)
  if (rankDiff !== 0) return rankDiff

  const tsA = a.createdAtMs > 0 ? a.createdAtMs : Number.POSITIVE_INFINITY
  const tsB = b.createdAtMs > 0 ? b.createdAtMs : Number.POSITIVE_INFINITY
  if (tsA !== tsB) return tsA - tsB

  return compareCodePoint(a.id, b.id)
}

function buildHostMetadata(input: UnifiedDecisionQueueInput): {
  readonly hiddenHosts: ReadonlySet<string>
  readonly hostLabels: ReadonlyMap<string, string>
  readonly fallbackHostId: string
} {
  const hiddenHosts = new Set<string>(input.hiddenHostIds ?? [])
  const hostLabels = new Map<string, string>()

  for (const node of input.nodes ?? []) {
    hostLabels.set(node.id, node.label)
  }
  for (const host of input.hosts ?? []) {
    hostLabels.set(host.id, host.name)
    if (host.lifecycle === 'hidden') {
      hiddenHosts.add(host.id)
    }
  }

  const fallbackHostId =
    input.defaultHostId ??
    input.hosts?.[0]?.id ??
    input.nodes?.[0]?.id ??
    'local'

  return { hiddenHosts, hostLabels, fallbackHostId }
}

function matchesScopeAndProject(
  hostId: string,
  project: string,
  hostScope: 'all' | string,
  normalizedProjectFilter: string,
  hiddenHosts: ReadonlySet<string>,
): boolean {
  if (hiddenHosts.has(hostId)) return false
  if (hostScope !== 'all' && hostId !== hostScope) return false
  if (normalizedProjectFilter.length === 0) return true
  const normalizedItemProject = normalizeProjectToken(project)
  if (normalizedItemProject === normalizedProjectFilter) return true
  const basename = normalizeProjectToken(inferProjectFromPath(project))
  return basename.length > 0 && basename === normalizedProjectFilter
}

function formatApprovalSummaryText(approval: DecisionQueueApprovalLike): string {
  const tool = approval.toolName?.trim() ?? ''
  const cmd = approval.command?.trim() ?? ''
  if (tool && cmd) return `${tool}: ${cmd}`
  if (cmd) return cmd
  if (tool) return tool
  return approval.reason?.trim() || '等待操作审批'
}

interface IntakeTriageTraitLike {
  readonly state?: string
  readonly reason?: string
  readonly summary?: string
  readonly candidateWorkId?: string
  readonly suggestedProjectKey?: string
}

function extractIntakeTriageTrait(work: WorkRecordDto): IntakeTriageTraitLike | null {
  const raw = work.traits?.intakeTriage
  if (!raw || typeof raw !== 'object') return null
  return raw as IntakeTriageTraitLike
}

/**
 * Selects the unified cross-host / cross-project decision queue (approvals, questions,
 * elicitations, work conflicts, pending reviews, and shaping triage proposals),
 * deterministically sorted by urgency and wait time.
 *
 * Accepts either `@metis/client-core` `WorkbenchState` or Desktop `DesktopSnapshot`.
 */
export function selectUnifiedDecisionQueue(
  input: UnifiedDecisionQueueInput,
  hostScope: 'all' | string = 'all',
  projectFilter = '',
): UnifiedDecisionQueueResult {
  const normalizedProjectFilter = normalizeProjectToken(projectFilter)
  const { hiddenHosts, hostLabels, fallbackHostId } = buildHostMetadata(input)
  const activeSessionId = input.activeSessionId ?? null

  const sessions = input.sessions ?? []
  const sessionsById = new Map<string, DecisionQueueSessionLike>()
  for (const session of sessions) {
    sessionsById.set(session.id, session)
  }

  const items: UnifiedDecisionItem[] = []
  const seenIds = new Set<string>()
  const seenSessionApproval = new Set<string>()
  const seenSessionQuestion = new Set<string>()
  const seenWorkConflict = new Set<string>()
  const seenWorkReview = new Set<string>()
  const seenWorkTriage = new Set<string>()

  const isHostInScope = (hostId: string): boolean =>
    !hiddenHosts.has(hostId) && (hostScope === 'all' || hostId === hostScope)

  const pushItem = (candidate: UnifiedDecisionItem): boolean => {
    if (
      !matchesScopeAndProject(
        candidate.hostId,
        candidate.project,
        hostScope,
        normalizedProjectFilter,
        hiddenHosts,
      )
    ) {
      return false
    }
    if (seenIds.has(candidate.id)) return false
    seenIds.add(candidate.id)
    items.push(candidate)
    return true
  }

  const ingestBridgeInteraction = (
    hostId: string,
    entry: BridgePendingInteractionDto,
    worksById: ReadonlyMap<WorkId, WorkRecordDto>,
  ): void => {
    if (!isHostInScope(hostId)) return

    const sid = entry.source.subagentId ?? entry.source.sessionId
    const session = sid ? sessionsById.get(sid) : undefined
    if (session?.archived || session?.status === 'archived') return

    const work = entry.source.workId ? worksById.get(entry.source.workId) : undefined
    const kind: UnifiedDecisionKind =
      entry.kind === 'work_conflict'
        ? 'work_conflict'
        : entry.kind === 'work_review'
          ? 'work_review'
          : entry.kind === 'session_elicitation'
            ? 'elicitation'
            : entry.kind === 'session_question'
              ? 'question'
              : 'approval'

    const source: UnifiedDecisionSource =
      kind === 'work_conflict' || kind === 'work_review' ? 'work' : 'session'

    const workKey = entry.source.workId ? `${hostId}:${entry.source.workId}` : null
    if (source === 'session' && sid) {
      if (kind === 'approval') {
        if (seenSessionApproval.has(sid)) return
      } else {
        if (seenSessionQuestion.has(sid)) return
      }
    } else if (workKey) {
      if (kind === 'work_conflict') {
        if (seenWorkConflict.has(workKey)) return
      } else if (kind === 'work_review') {
        if (seenWorkReview.has(workKey)) return
      }
    }

    const rawRisk =
      entry.payload.kind === 'approval' ? entry.payload.riskLevel : undefined
    const riskLevel = normalizeRiskLevel(rawRisk)
    const project =
      work?.projectKey ??
      entry.source.workspaceLabel ??
      (session ? resolveSessionProject(session) : '')
    const title =
      entry.source.workTitle ??
      entry.source.subagentTitle ??
      entry.source.sessionTitle ??
      session?.title ??
      (source === 'work' ? '待确认事项' : '待处理会话')

    if (
      !pushItem({
        id: `${hostId}:bridge:${entry.id}`,
        source,
        kind,
        blocking: entry.blocking,
        hostId,
        hostLabel: hostLabels.get(hostId) ?? session?.hostName ?? hostId,
        project,
        title,
        summary: entry.prompt.trim() || entry.impact.trim() || title,
        ...(riskLevel ? { riskLevel } : {}),
        ...(sid ? { sessionId: sid } : {}),
        ...(entry.source.workId ? { workId: entry.source.workId } : {}),
        createdAtMs: parseTimestampMs(entry.createdAt),
        isActive: Boolean(sid && sid === activeSessionId),
      })
    ) {
      return
    }

    if (source === 'session' && sid) {
      if (kind === 'approval') {
        seenSessionApproval.add(sid)
      } else {
        seenSessionQuestion.add(sid)
      }
    } else if (workKey) {
      if (kind === 'work_conflict') {
        seenWorkConflict.add(workKey)
      } else if (kind === 'work_review') {
        seenWorkReview.add(workKey)
      }
    }
  }

  const ingestWorkCardsAndTriage = (
    hostId: string,
    works: readonly WorkRecordDto[],
    conflictCards: readonly WorkGlassBoxCardDto[],
    pendingReviewCards: readonly WorkGlassBoxCardDto[],
  ): void => {
    if (!isHostInScope(hostId)) return

    const worksById = new Map<WorkId, WorkRecordDto>()
    for (const work of works) {
      worksById.set(work.id, work)
    }

    for (const card of conflictCards) {
      const workKey = `${hostId}:${card.workId}`
      if (seenWorkConflict.has(workKey)) continue
      const work = worksById.get(card.workId)
      const riskLevel = normalizeRiskLevel(card.l1.risk)
      if (
        pushItem({
          id: `${hostId}:work_conflict:${card.workId}`,
          source: 'work',
          kind: 'work_conflict',
          blocking: true,
          hostId,
          hostLabel: hostLabels.get(hostId) ?? hostId,
          project: work?.projectKey ?? '',
          title: card.l1.title || work?.title || '存在方案分歧',
          summary: card.l1.deltaLine || '存在方案分歧，等待确认',
          ...(riskLevel ? { riskLevel } : {}),
          workId: card.workId,
          createdAtMs: parseTimestampMs(card.createdAt),
          isActive: false,
        })
      ) {
        seenWorkConflict.add(workKey)
      }
    }

    for (const card of pendingReviewCards) {
      const workKey = `${hostId}:${card.workId}`
      if (seenWorkReview.has(workKey)) continue
      const work = worksById.get(card.workId)
      const riskLevel = normalizeRiskLevel(card.l1.risk)
      if (
        pushItem({
          id: `${hostId}:work_review:${card.workId}`,
          source: 'work',
          kind: 'work_review',
          blocking: false,
          hostId,
          hostLabel: hostLabels.get(hostId) ?? hostId,
          project: work?.projectKey ?? '',
          title: card.l1.title || work?.title || '待确认成果',
          summary: card.l1.deltaLine || '阶段成果等待确认',
          ...(riskLevel ? { riskLevel } : {}),
          workId: card.workId,
          createdAtMs: parseTimestampMs(card.createdAt),
          isActive: false,
        })
      ) {
        seenWorkReview.add(workKey)
      }
    }

    for (const work of works) {
      if (work.status !== 'shaping') continue
      const triage = extractIntakeTriageTrait(work)
      if (!triage) continue
      const workKey = `${hostId}:${work.id}`
      if (triage.state === 'suggested_conflict') {
        if (seenWorkConflict.has(workKey)) continue
        if (
          pushItem({
            id: `${hostId}:triage_conflict:${work.id}`,
            source: 'work',
            kind: 'work_conflict',
            blocking: false,
            hostId,
            hostLabel: hostLabels.get(hostId) ?? hostId,
            project: work.projectKey ?? triage.suggestedProjectKey ?? '',
            title: work.title,
            summary: triage.summary ?? triage.reason ?? '检测到疑似方案冲突，待确认',
            workId: work.id,
            createdAtMs: parseTimestampMs(work.updatedAt || work.createdAt),
            isActive: false,
          })
        ) {
          seenWorkConflict.add(workKey)
        }
      } else if (triage.state === 'suggested_merge') {
        if (seenWorkTriage.has(workKey)) continue
        if (
          pushItem({
            id: `${hostId}:work_triage:${work.id}`,
            source: 'work',
            kind: 'work_triage',
            blocking: false,
            hostId,
            hostLabel: hostLabels.get(hostId) ?? hostId,
            project: work.projectKey ?? triage.suggestedProjectKey ?? '',
            title: work.title,
            summary: triage.summary ?? triage.reason ?? '建议合并到已有事项',
            workId: work.id,
            createdAtMs: parseTimestampMs(work.updatedAt || work.createdAt),
            isActive: false,
          })
        ) {
          seenWorkTriage.add(workKey)
        }
      }
    }
  }

  // 1. Per-host work state (`workByNode` from DesktopSnapshot).
  if (input.workByNode) {
    const hostIds = Object.keys(input.workByNode).sort(compareCodePoint)
    for (const hostId of hostIds) {
      if (!isHostInScope(hostId)) continue
      const hostWork = input.workByNode[hostId]
      if (!hostWork || (hostWork.status !== undefined && hostWork.status !== 'ready')) {
        continue
      }
      const works = hostWork.works ?? []
      const worksById = new Map<WorkId, WorkRecordDto>(works.map((w) => [w.id, w]))
      if (hostWork.bridge?.pendingInteractions) {
        for (const entry of hostWork.bridge.pendingInteractions) {
          ingestBridgeInteraction(hostId, entry, worksById)
        }
      }
      ingestWorkCardsAndTriage(
        hostId,
        works,
        hostWork.digest?.conflictCards ?? [],
        hostWork.digest?.pendingReviewCards ?? [],
      )
    }
  }

  // 2. Top-level direct work inputs (optional convenience for direct callers & tests).
  if (
    isHostInScope(fallbackHostId) &&
    (input.pendingInteractions ||
      input.works ||
      input.conflictCards ||
      input.pendingReviewCards)
  ) {
    const directWorks = input.works ?? []
    const directWorksById = new Map<WorkId, WorkRecordDto>(
      directWorks.map((w) => [w.id, w]),
    )
    for (const entry of input.pendingInteractions ?? []) {
      ingestBridgeInteraction(fallbackHostId, entry, directWorksById)
    }
    ingestWorkCardsAndTriage(
      fallbackHostId,
      directWorks,
      input.conflictCards ?? [],
      input.pendingReviewCards ?? [],
    )
  }

  // 3. `WorkbenchState.attentionItems`
  for (const att of input.attentionItems ?? []) {
    if (!isHostInScope(att.nodeId)) continue
    const session = sessionsById.get(att.sessionId)
    if (session?.archived || session?.status === 'archived') continue
    if (att.kind === 'approval') {
      if (seenSessionApproval.has(att.sessionId)) continue
    } else {
      if (seenSessionQuestion.has(att.sessionId)) continue
    }
    const riskLevel = normalizeRiskLevel(att.riskTier)
    const project = session
      ? resolveSessionProject(session)
      : inferProjectFromPath(att.cwd)
    if (
      pushItem({
        id: `${att.nodeId}:attention:${att.id}`,
        source: 'session',
        kind: att.kind,
        blocking: true,
        hostId: att.nodeId,
        hostLabel: hostLabels.get(att.nodeId) ?? att.hostLabel,
        project,
        title: att.title || session?.title || (att.kind === 'approval' ? '待审批会话' : '待回复会话'),
        summary: att.summary || att.command || att.title,
        ...(riskLevel ? { riskLevel } : {}),
        sessionId: att.sessionId,
        ...(session?.pendingWorkId ? { workId: session.pendingWorkId } : {}),
        createdAtMs: parseTimestampMs(att.createdAt),
        isActive: att.sessionId === activeSessionId,
      })
    ) {
      if (att.kind === 'approval') seenSessionApproval.add(att.sessionId)
      else seenSessionQuestion.add(att.sessionId)
    }
  }

  // 4. Desktop `pendingApprovalsBySession`
  if (input.pendingApprovalsBySession) {
    const keys = Object.keys(input.pendingApprovalsBySession).sort(compareCodePoint)
    for (const key of keys) {
      const approval = input.pendingApprovalsBySession[key]
      if (!approval) continue
      const session = sessionsById.get(approval.sessionId)
      if (session?.archived || session?.status === 'archived') continue
      const hostId = session
        ? resolveSessionHostId(session, fallbackHostId)
        : (approval.hostId ?? fallbackHostId)
      if (!isHostInScope(hostId)) continue
      if (seenSessionApproval.has(approval.sessionId)) continue

      const riskLevel = normalizeRiskLevel(approval.riskLevel)
      const project = session
        ? resolveSessionProject(session)
        : inferProjectFromPath(approval.cwd)

      if (
        pushItem({
          id: `${hostId}:approval:${approval.sessionId}:${approval.id}`,
          source: 'session',
          kind: 'approval',
          blocking: true,
          hostId,
          hostLabel:
            hostLabels.get(hostId) ?? session?.hostName ?? approval.hostName ?? hostId,
          project,
          title: session?.title || approval.toolName || '待审批会话',
          summary: formatApprovalSummaryText(approval),
          ...(riskLevel ? { riskLevel } : {}),
          sessionId: approval.sessionId,
          ...(session?.pendingWorkId ? { workId: session.pendingWorkId } : {}),
          createdAtMs: parseTimestampMs(approval.receivedAtMs),
          isActive: approval.sessionId === activeSessionId,
        })
      ) {
        seenSessionApproval.add(approval.sessionId)
      }
    }
  }

  // 5. Desktop `pendingQuestionsBySession`
  if (input.pendingQuestionsBySession) {
    const keys = Object.keys(input.pendingQuestionsBySession).sort(compareCodePoint)
    for (const key of keys) {
      const question = input.pendingQuestionsBySession[key]
      if (!question) continue
      const session = sessionsById.get(question.sessionId)
      if (session?.archived || session?.status === 'archived') continue
      const hostId = session
        ? resolveSessionHostId(session, fallbackHostId)
        : fallbackHostId
      if (!isHostInScope(hostId)) continue
      if (seenSessionQuestion.has(question.sessionId)) continue

      const kind: UnifiedDecisionKind =
        question.mode === 'form' || question.mode === 'url'
          ? 'elicitation'
          : 'question'
      const project = session ? resolveSessionProject(session) : ''

      if (
        pushItem({
          id: `${hostId}:${kind}:${question.sessionId}:${question.id}`,
          source: 'session',
          kind,
          blocking: true,
          hostId,
          hostLabel: hostLabels.get(hostId) ?? session?.hostName ?? hostId,
          project,
          title: session?.title || question.title || '待回复会话',
          summary:
            question.prompt?.trim() ||
            question.message?.trim() ||
            '等待你的回复',
          sessionId: question.sessionId,
          ...(session?.pendingWorkId ? { workId: session.pendingWorkId } : {}),
          createdAtMs: parseTimestampMs(question.receivedAtMs),
          isActive: question.sessionId === activeSessionId,
        })
      ) {
        seenSessionQuestion.add(question.sessionId)
      }
    }
  }

  // 6. Session status fallbacks (`needs_approval` / `approval` / `needs_input` / `question`).
  for (const session of sessions) {
    if (
      session.archived ||
      session.status === 'archived' ||
      session.isDraft ||
      session.origin === 'sidecar'
    ) {
      continue
    }
    const hostId = resolveSessionHostId(session, fallbackHostId)
    if (!isHostInScope(hostId)) continue
    const isApproval =
      session.status === 'approval' || session.status === 'needs_approval'
    const isQuestion =
      session.status === 'question' || session.status === 'needs_input'
    if (!isApproval && !isQuestion) continue
    if (isApproval && seenSessionApproval.has(session.id)) continue
    if (isQuestion && seenSessionQuestion.has(session.id)) continue

    const kind: UnifiedDecisionKind = isApproval ? 'approval' : 'question'
    if (
      pushItem({
        id: `${hostId}:status:${session.id}:${kind}`,
        source: 'session',
        kind,
        blocking: true,
        hostId,
        hostLabel: hostLabels.get(hostId) ?? session.hostName ?? hostId,
        project: resolveSessionProject(session),
        title: session.title,
        summary: isApproval ? '等待操作审批' : '等待你的回复',
        sessionId: session.id,
        ...(session.pendingWorkId ? { workId: session.pendingWorkId } : {}),
        createdAtMs: resolveSessionUpdatedAtMs(session),
        isActive: session.id === activeSessionId,
      })
    ) {
      if (isApproval) seenSessionApproval.add(session.id)
      else seenSessionQuestion.add(session.id)
    }
  }

  items.sort(compareDecisionItems)

  let blockingCount = 0
  let approvalCount = 0
  let questionCount = 0
  let reviewCount = 0
  let conflictCount = 0
  let triageCount = 0

  for (const item of items) {
    if (item.blocking) blockingCount += 1
    switch (item.kind) {
      case 'approval':
        approvalCount += 1
        break
      case 'question':
      case 'elicitation':
        questionCount += 1
        break
      case 'work_review':
        reviewCount += 1
        break
      case 'work_conflict':
        conflictCount += 1
        break
      case 'work_triage':
        triageCount += 1
        break
    }
  }

  return {
    items,
    totalCount: items.length,
    blockingCount,
    approvalCount,
    questionCount,
    reviewCount,
    conflictCount,
    triageCount,
    hostScope,
    projectFilter: projectFilter.trim(),
  }
}

export type LiveActivityStatus = 'approval' | 'question' | 'running'

export interface LiveActivityStripItem {
  readonly sessionId: string
  readonly hostId: string
  readonly hostLabel: string
  readonly title: string
  readonly project: string
  readonly status: LiveActivityStatus
  readonly roleLabel?: string
  readonly elapsed?: string
  readonly workId?: WorkId
  readonly updatedAtMs: number
  readonly isActive: boolean
}

export interface LiveActivityStripResult {
  readonly items: readonly LiveActivityStripItem[]
  readonly totalActiveCount: number
  readonly overflowCount: number
  readonly visible: boolean
}

export type LiveActivityStripInput = Pick<
  UnifiedDecisionQueueInput,
  | 'nodes'
  | 'hosts'
  | 'hiddenHostIds'
  | 'activeSessionId'
  | 'sessions'
  | 'attentionItems'
  | 'pendingApprovalsBySession'
  | 'pendingQuestionsBySession'
  | 'defaultHostId'
>

const LIVE_ACTIVITY_STATUS_PRIORITY: Readonly<Record<LiveActivityStatus, number>> = {
  approval: 0,
  question: 1,
  running: 2,
}

/**
 * Selects top-N active or waiting-for-decision sessions for the Sidebar `正在发生` strip.
 * Sorted strictly by `approval > question > running`, then most recent update, then sessionId.
 */
export function selectLiveActivityStrip(
  input: LiveActivityStripInput,
  hostScope: 'all' | string = 'all',
  maxItems = 5,
): LiveActivityStripResult {
  const { hiddenHosts, hostLabels, fallbackHostId } = buildHostMetadata(input)
  const activeSessionId = input.activeSessionId ?? null
  const limit = Number.isFinite(maxItems) ? Math.max(0, Math.floor(maxItems)) : 5

  const attentionKindBySession = new Map<string, 'approval' | 'question'>()
  for (const att of input.attentionItems ?? []) {
    const prev = attentionKindBySession.get(att.sessionId)
    if (!prev || (att.kind === 'approval' && prev !== 'approval')) {
      attentionKindBySession.set(att.sessionId, att.kind)
    }
  }

  const candidates: LiveActivityStripItem[] = []
  for (const session of input.sessions ?? []) {
    if (
      session.archived ||
      session.status === 'archived' ||
      session.isDraft ||
      session.origin === 'sidecar'
    ) {
      continue
    }

    const hostId = resolveSessionHostId(session, fallbackHostId)
    if (hiddenHosts.has(hostId)) continue
    if (hostScope !== 'all' && hostId !== hostScope) continue

    let liveStatus: LiveActivityStatus | null = null
    if (
      session.status === 'approval' ||
      session.status === 'needs_approval' ||
      Boolean(input.pendingApprovalsBySession?.[session.id]) ||
      attentionKindBySession.get(session.id) === 'approval'
    ) {
      liveStatus = 'approval'
    } else if (
      session.status === 'question' ||
      session.status === 'needs_input' ||
      Boolean(input.pendingQuestionsBySession?.[session.id]) ||
      attentionKindBySession.get(session.id) === 'question'
    ) {
      liveStatus = 'question'
    } else if (session.status === 'running') {
      liveStatus = 'running'
    }

    if (liveStatus === null) continue

    const roleLabel = session.roleName ?? session.roleId
    candidates.push({
      sessionId: session.id,
      hostId,
      hostLabel: hostLabels.get(hostId) ?? session.hostName ?? hostId,
      title: session.title,
      project: resolveSessionProject(session),
      status: liveStatus,
      ...(roleLabel ? { roleLabel } : {}),
      ...(session.elapsed ? { elapsed: session.elapsed } : {}),
      ...(session.pendingWorkId ? { workId: session.pendingWorkId } : {}),
      updatedAtMs: resolveSessionUpdatedAtMs(session),
      isActive: session.id === activeSessionId,
    })
  }

  candidates.sort((a, b) => {
    const statusDiff =
      LIVE_ACTIVITY_STATUS_PRIORITY[a.status] -
      LIVE_ACTIVITY_STATUS_PRIORITY[b.status]
    if (statusDiff !== 0) return statusDiff
    if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
    return compareCodePoint(a.sessionId, b.sessionId)
  })

  const visibleItems = candidates.slice(0, limit)
  const totalActiveCount = candidates.length
  const overflowCount = Math.max(0, totalActiveCount - visibleItems.length)

  return {
    items: visibleItems,
    totalActiveCount,
    overflowCount,
    visible: visibleItems.length > 0,
  }
}

// ---------------------------------------------------------------------------
// Deterministic Bounded Navigation Return Stack & Graph Viewport Memory
// ---------------------------------------------------------------------------

export const MAX_WORKBENCH_NAV_STACK = 32

export type WorkbenchLedgerTab = 'graph' | 'list' | 'board' | 'lenses'

export interface GraphViewportMemory {
  readonly panX: number
  readonly panY: number
  readonly zoom: number
  readonly projectFilter: string
  readonly includeTerminal: boolean
  readonly direction: 'LR' | 'TD'
  readonly selectedNodeId: WorkId | null
  readonly highlightedNodeIds?: readonly WorkId[]
}

export type WorkbenchNavStop =
  | {
      readonly layer: 'L0_overview'
      readonly hostId: string
      readonly ledgerTab: WorkbenchLedgerTab
      readonly viewport: GraphViewportMemory
    }
  | {
      readonly layer: 'L2_work'
      readonly hostId: string
      readonly workId: WorkId
    }
  | {
      readonly layer: 'L3_session'
      readonly hostId: string
      readonly sessionId: string
      readonly workId?: WorkId | null
    }

export type WorkbenchNavStopMatcher =
  | number
  | ((stop: WorkbenchNavStop, index: number) => boolean)
  | {
      readonly layer: WorkbenchNavStop['layer']
      readonly hostId?: string
      readonly ledgerTab?: WorkbenchLedgerTab
      readonly workId?: WorkId
      readonly sessionId?: string
    }

export interface PopWorkbenchNavStopResult {
  readonly stop: WorkbenchNavStop | null
  readonly stack: readonly WorkbenchNavStop[]
}

export interface TruncateWorkbenchNavStackResult {
  readonly stop: WorkbenchNavStop | null
  readonly stack: readonly WorkbenchNavStop[]
  readonly matchedIndex: number
}

export function createDefaultGraphViewportMemory(
  overrides?: Partial<GraphViewportMemory>,
): GraphViewportMemory {
  return {
    panX: 0,
    panY: 0,
    zoom: 1,
    projectFilter: '',
    includeTerminal: false,
    direction: 'LR',
    selectedNodeId: null,
    ...overrides,
  }
}

function cloneViewportMemory(viewport: GraphViewportMemory): GraphViewportMemory {
  return {
    panX: viewport.panX,
    panY: viewport.panY,
    zoom: viewport.zoom,
    projectFilter: viewport.projectFilter,
    includeTerminal: viewport.includeTerminal,
    direction: viewport.direction,
    selectedNodeId: viewport.selectedNodeId,
    ...(viewport.highlightedNodeIds !== undefined
      ? { highlightedNodeIds: [...viewport.highlightedNodeIds] }
      : {}),
  }
}

function cloneNavStop(stop: WorkbenchNavStop): WorkbenchNavStop {
  if (stop.layer === 'L0_overview') {
    return {
      layer: 'L0_overview',
      hostId: stop.hostId,
      ledgerTab: stop.ledgerTab,
      viewport: cloneViewportMemory(stop.viewport),
    }
  }
  if (stop.layer === 'L2_work') {
    return {
      layer: 'L2_work',
      hostId: stop.hostId,
      workId: stop.workId,
    }
  }
  return {
    layer: 'L3_session',
    hostId: stop.hostId,
    sessionId: stop.sessionId,
    ...(stop.workId !== undefined ? { workId: stop.workId } : {}),
  }
}

function areHighlightedIdsEqual(
  a: readonly WorkId[] | undefined,
  b: readonly WorkId[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function areViewportsEqual(a: GraphViewportMemory, b: GraphViewportMemory): boolean {
  return (
    a.panX === b.panX &&
    a.panY === b.panY &&
    a.zoom === b.zoom &&
    a.projectFilter === b.projectFilter &&
    a.includeTerminal === b.includeTerminal &&
    a.direction === b.direction &&
    a.selectedNodeId === b.selectedNodeId &&
    areHighlightedIdsEqual(a.highlightedNodeIds, b.highlightedNodeIds)
  )
}

function isSameNavStopTarget(a: WorkbenchNavStop, b: WorkbenchNavStop): boolean {
  if (a.layer !== b.layer || a.hostId !== b.hostId) return false
  if (a.layer === 'L0_overview' && b.layer === 'L0_overview') {
    return a.ledgerTab === b.ledgerTab
  }
  if (a.layer === 'L2_work' && b.layer === 'L2_work') {
    return a.workId === b.workId
  }
  if (a.layer === 'L3_session' && b.layer === 'L3_session') {
    return a.sessionId === b.sessionId
  }
  return false
}

function areNavStopsDeepEqual(a: WorkbenchNavStop, b: WorkbenchNavStop): boolean {
  if (!isSameNavStopTarget(a, b)) return false
  if (a.layer === 'L0_overview' && b.layer === 'L0_overview') {
    return areViewportsEqual(a.viewport, b.viewport)
  }
  if (a.layer === 'L3_session' && b.layer === 'L3_session') {
    return (a.workId ?? null) === (b.workId ?? null)
  }
  return true
}

/**
 * Pushes a navigation stop onto the bounded workbench return stack.
 *
 * - Coalesces consecutive stops targeting the same layer/entity (updating metadata
 *   such as L0 `viewport` in place without duplicating stack depth, or returning the
 *   exact same stack reference when deeply identical).
 * - Evicts the oldest frames when exceeding `maxDepth` (default `MAX_WORKBENCH_NAV_STACK = 32`).
 */
export function pushWorkbenchNavStop(
  stack: readonly WorkbenchNavStop[],
  stop: WorkbenchNavStop,
  maxDepth = MAX_WORKBENCH_NAV_STACK,
): readonly WorkbenchNavStop[] {
  const cap = Number.isFinite(maxDepth)
    ? Math.max(1, Math.floor(maxDepth))
    : MAX_WORKBENCH_NAV_STACK
  const top = stack.length > 0 ? stack[stack.length - 1] : undefined

  if (top && isSameNavStopTarget(top, stop)) {
    if (areNavStopsDeepEqual(top, stop)) {
      return stack.length <= cap ? stack : stack.slice(stack.length - cap)
    }
    const replaced = [...stack.slice(0, -1), cloneNavStop(stop)]
    return replaced.length <= cap ? replaced : replaced.slice(replaced.length - cap)
  }

  const next = [...stack, cloneNavStop(stop)]
  if (next.length > cap) {
    return next.slice(next.length - cap)
  }
  return next
}

/**
 * Pops the top navigation stop from the workbench return stack (`Mod+[` / `Ctrl+O`).
 */
export function popWorkbenchNavStop(
  stack: readonly WorkbenchNavStop[],
): PopWorkbenchNavStopResult {
  if (stack.length === 0) {
    return { stop: null, stack }
  }
  const stop = stack[stack.length - 1] ?? null
  return {
    stop: stop ? cloneNavStop(stop) : null,
    stack: stack.slice(0, -1),
  }
}

function matchesNavStopDescriptor(
  stop: WorkbenchNavStop,
  matcher: Exclude<WorkbenchNavStopMatcher, number | ((s: WorkbenchNavStop, i: number) => boolean)>,
): boolean {
  if (stop.layer !== matcher.layer) return false
  if (matcher.hostId !== undefined && stop.hostId !== matcher.hostId) return false
  if (matcher.ledgerTab !== undefined) {
    if (stop.layer !== 'L0_overview' || stop.ledgerTab !== matcher.ledgerTab) return false
  }
  if (matcher.workId !== undefined) {
    if (stop.layer === 'L2_work') {
      if (stop.workId !== matcher.workId) return false
    } else if (stop.layer === 'L3_session') {
      if (stop.workId !== matcher.workId) return false
    } else {
      return false
    }
  }
  if (matcher.sessionId !== undefined) {
    if (stop.layer !== 'L3_session' || stop.sessionId !== matcher.sessionId) return false
  }
  return true
}

/**
 * Truncates the navigation stack back to an ancestor frame (e.g. clicking a breadcrumb in
 * `ThreadHeader` or `WorkItemHomeView`). Returns the matched ancestor stop to activate and
 * the remaining stack preceding that frame.
 */
export function truncateWorkbenchNavStackTo(
  stack: readonly WorkbenchNavStop[],
  target: WorkbenchNavStopMatcher,
): TruncateWorkbenchNavStackResult {
  if (typeof target === 'number') {
    if (!Number.isInteger(target) || target < 0 || target >= stack.length) {
      return { stop: null, stack, matchedIndex: -1 }
    }
    const matched = stack[target]
    if (!matched) return { stop: null, stack, matchedIndex: -1 }
    return {
      stop: cloneNavStop(matched),
      stack: stack.slice(0, target),
      matchedIndex: target,
    }
  }

  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const candidate = stack[i]
    if (!candidate) continue
    const matched =
      typeof target === 'function'
        ? target(candidate, i)
        : matchesNavStopDescriptor(candidate, target)
    if (matched) {
      return {
        stop: cloneNavStop(candidate),
        stack: stack.slice(0, i),
        matchedIndex: i,
      }
    }
  }

  return { stop: null, stack, matchedIndex: -1 }
}

/**
 * Finds the most recent `L0_overview` `GraphViewportMemory` recorded in the stack
 * (optionally narrowed to a specific `hostId`), for `g m` direct overview return.
 */
export function findLatestOverviewViewport(
  stack: readonly WorkbenchNavStop[],
  hostId?: string,
): GraphViewportMemory | null {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const stop = stack[i]
    if (!stop || stop.layer !== 'L0_overview') continue
    if (hostId !== undefined && stop.hostId !== hostId) continue
    return cloneViewportMemory(stop.viewport)
  }
  return null
}
