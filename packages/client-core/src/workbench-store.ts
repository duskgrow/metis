import { createExternalStore, type ExternalStore } from './external-store.js'
import {
  computeReorderedWorkspaceSessions,
  isActiveSessionStatus,
  selectActiveSession,
  selectArchivedSessions,
  selectAttentionSummary,
  selectVisibleSessions,
} from './workbench-selectors.js'
import type {
  ArchiveSessionResult,
  ArchiveUndoSnapshot,
  AttentionItem,
  PrimarySurface,
  ReadingDensity,
  SessionGroupMode,
  WorkbenchNode,
  WorkbenchSession,
  WorkbenchState,
  WorkbenchWorkspace,
} from './workbench-types.js'

export {
  isActiveSessionStatus,
  selectActiveSession,
  selectArchivedSessions,
  selectAttentionSummary,
  selectVisibleSessions,
}

export interface WorkbenchStore extends ExternalStore<WorkbenchState> {
  setNodes(nodes: readonly WorkbenchNode[]): void
  setWorkspaces(workspaces: readonly WorkbenchWorkspace[]): void
  setSessions(sessions: readonly WorkbenchSession[]): void
  upsertSession(session: WorkbenchSession): void
  renameSession(sessionId: string, title: string): void
  archiveSession(sessionId: string, options?: { readonly force?: boolean }): ArchiveSessionResult
  restoreSession(target?: string | ArchiveUndoSnapshot): boolean
  togglePinSession(sessionId: string): void
  reorderSessionInWorkspace(draggedSessionId: string, targetSessionId: string): boolean
  setActiveSession(sessionId: string | null): void
  setActiveNodeScope(scope: 'all' | string): void
  setActiveSurface(surface: PrimarySurface): void
  setGroupMode(mode: SessionGroupMode): void
  setArchivedExpanded(expanded: boolean): void
  setFilterQuery(query: string): void
  setAttentionItems(items: readonly AttentionItem[]): void
  setDensity(density: ReadingDensity): void
  toggleInspector(open?: boolean): void
  toggleTerminal(open?: boolean): void
}

export function createInitialWorkbenchState(
  initial?: Partial<WorkbenchState>,
): WorkbenchState {
  return {
    nodes: initial?.nodes ? [...initial.nodes] : [],
    workspaces: initial?.workspaces ? [...initial.workspaces] : [],
    sessions: initial?.sessions ? [...initial.sessions] : [],
    attentionItems: initial?.attentionItems ? [...initial.attentionItems] : [],
    activeNodeScope: initial?.activeNodeScope ?? 'all',
    activeSurface: initial?.activeSurface ?? 'sessions',
    groupMode: initial?.groupMode ?? 'status',
    activeSessionId: initial?.activeSessionId ?? null,
    archivedExpanded: initial?.archivedExpanded ?? false,
    filterQuery: initial?.filterQuery ?? '',
    density: initial?.density ?? 'standard',
    inspectorOpen: initial?.inspectorOpen ?? false,
    terminalOpen: initial?.terminalOpen ?? false,
    lastArchivedSessionId: initial?.lastArchivedSessionId ?? null,
  }
}

export function createWorkbenchStore(initial?: Partial<WorkbenchState>): WorkbenchStore {
  const store = createExternalStore<WorkbenchState>(createInitialWorkbenchState(initial))

  const patchScalar = <K extends keyof WorkbenchState>(key: K, value: WorkbenchState[K]): void => {
    store.update((prev) => (Object.is(prev[key], value) ? prev : { ...prev, [key]: value }))
  }

  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    setState: store.setState,
    update: store.update,

    setNodes(nodes) {
      store.update((prev) => ({ ...prev, nodes: [...nodes] }))
    },
    setWorkspaces(workspaces) {
      store.update((prev) => ({ ...prev, workspaces: [...workspaces] }))
    },
    setSessions(sessions) {
      store.update((prev) => ({ ...prev, sessions: [...sessions] }))
    },
    upsertSession(session) {
      store.update((prev) => {
        const index = prev.sessions.findIndex((item) => item.id === session.id)
        if (index === -1) return { ...prev, sessions: [...prev.sessions, session] }
        const nextSessions = [...prev.sessions]
        nextSessions[index] = session
        return { ...prev, sessions: nextSessions }
      })
    },
    renameSession(sessionId, title) {
      const trimmed = title.trim()
      if (trimmed.length === 0) return
      store.update((prev) => {
        const index = prev.sessions.findIndex((item) => item.id === sessionId)
        if (index === -1) return prev
        const existing = prev.sessions[index]
        if (!existing || existing.title === trimmed) return prev
        const nextSessions = [...prev.sessions]
        nextSessions[index] = { ...existing, title: trimmed }
        return { ...prev, sessions: nextSessions }
      })
    },
    archiveSession(sessionId, options) {
      const prev = store.getSnapshot()
      const index = prev.sessions.findIndex((item) => item.id === sessionId)
      const session = index === -1 ? undefined : prev.sessions[index]
      if (!session) return { ok: false, reason: 'not_found', sessionId }
      if (isActiveSessionStatus(session.status) && options?.force !== true) {
        return { ok: false, reason: 'active_session', sessionId }
      }
      const undo: ArchiveUndoSnapshot = {
        sessionId,
        previousArchived: session.archived,
        previousActiveSessionId: prev.activeSessionId,
      }
      const nextSessions = [...prev.sessions]
      nextSessions[index] = { ...session, archived: true }
      store.setState({
        ...prev,
        sessions: nextSessions,
        lastArchivedSessionId: sessionId,
        activeSessionId: prev.activeSessionId === sessionId ? null : prev.activeSessionId,
      })
      return { ok: true, sessionId, undo }
    },
    restoreSession(target) {
      const prev = store.getSnapshot()
      const sessionId =
        typeof target === 'string'
          ? target
          : target !== undefined
            ? target.sessionId
            : prev.lastArchivedSessionId
      if (!sessionId) return false
      const index = prev.sessions.findIndex((item) => item.id === sessionId)
      const session = index === -1 ? undefined : prev.sessions[index]
      if (!session) return false
      const nextArchived = typeof target === 'object' && target !== null ? target.previousArchived : false
      const nextActiveSessionId =
        typeof target === 'object' &&
        target !== null &&
        prev.activeSessionId === null &&
        target.previousActiveSessionId === sessionId
          ? sessionId
          : prev.activeSessionId
      if (session.archived === nextArchived && prev.activeSessionId === nextActiveSessionId) {
        return false
      }
      const nextSessions = [...prev.sessions]
      nextSessions[index] = { ...session, archived: nextArchived }
      store.setState({
        ...prev,
        sessions: nextSessions,
        activeSessionId: nextActiveSessionId,
        lastArchivedSessionId: prev.lastArchivedSessionId === sessionId ? null : prev.lastArchivedSessionId,
      })
      return true
    },
    togglePinSession(sessionId) {
      store.update((prev) => {
        const index = prev.sessions.findIndex((item) => item.id === sessionId)
        const session = index === -1 ? undefined : prev.sessions[index]
        if (!session) return prev
        const nextSessions = [...prev.sessions]
        nextSessions[index] = { ...session, pinned: !session.pinned }
        return { ...prev, sessions: nextSessions }
      })
    },
    reorderSessionInWorkspace(draggedSessionId, targetSessionId) {
      const prev = store.getSnapshot()
      const nextSessions = computeReorderedWorkspaceSessions(
        prev.sessions,
        draggedSessionId,
        targetSessionId,
      )
      if (!nextSessions) return false
      store.setState({ ...prev, sessions: nextSessions })
      return true
    },
    setActiveSession: (sessionId) => patchScalar('activeSessionId', sessionId),
    setActiveNodeScope: (scope) => patchScalar('activeNodeScope', scope),
    setActiveSurface: (surface) => patchScalar('activeSurface', surface),
    setGroupMode: (mode) => patchScalar('groupMode', mode),
    setArchivedExpanded: (expanded) => patchScalar('archivedExpanded', expanded),
    setFilterQuery: (query) => patchScalar('filterQuery', query),
    setAttentionItems(items) {
      store.update((prev) => ({ ...prev, attentionItems: [...items] }))
    },
    setDensity: (density) => patchScalar('density', density),
    toggleInspector(open) {
      store.update((prev) => {
        const next = open ?? !prev.inspectorOpen
        return next === prev.inspectorOpen ? prev : { ...prev, inspectorOpen: next }
      })
    },
    toggleTerminal(open) {
      store.update((prev) => {
        const next = open ?? !prev.terminalOpen
        return next === prev.terminalOpen ? prev : { ...prev, terminalOpen: next }
      })
    },
  }
}
