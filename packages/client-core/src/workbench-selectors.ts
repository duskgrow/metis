import type {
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
