import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Briefcase, ChevronDown, ChevronRight, Filter, MessageSquare, Plus, Settings, X } from 'lucide-react'
import { useMetisBridge } from '../bridge/context'
import type { DesktopSnapshot, MessageItem, PrimaryTab, SessionGroupBy, SessionItem } from '../bridge/types'
import { formatBinding } from '../keyboard/registry'
import { ArchiveConfirmModal } from './ArchiveConfirmModal'
import { HostScopeHeader } from './HostScopeHeader'
import { SessionContextMenu, type ContextMenuState } from './SessionContextMenu'
import { SessionPeekCard, type PeekState } from './SessionPeekCard'
import { SidebarRow, type RowDragHandlers } from './SidebarRow'
import { UndoToast, isEditableElement, type UndoToastItem } from './UndoToast'

export interface SidebarProps {
  snapshot: DesktopSnapshot
  primaryTab: PrimaryTab
  onSelectTab: (tab: PrimaryTab) => void
  onSelectSession: (id: string) => void
  onArchiveToggle: (id: string) => void
  onPinToggle: (id: string) => void
  onCreateSession: (hostId: string, project: string) => void
  onOpenSettings: () => void
  cursorSessionId?: string | null
  onCursorChange?: (id: string | null) => void
}

interface SessionGroup { key: string; label: string; items: SessionItem[]; hostId?: string; project?: string; hostOffline?: boolean }

function hasCompletedTurn(session: SessionItem, messages: MessageItem[] | undefined): boolean {
  const explicit = (session as SessionItem & { hasCompletedTurn?: boolean }).hasCompletedTurn
  return typeof explicit === 'boolean' ? explicit : (messages ?? []).some((m) => m.role === 'assistant' && !m.streaming)
}

function groupSessions(items: SessionItem[], groupBy: SessionGroupBy, offlineHosts: ReadonlySet<string>): SessionGroup[] {
  if (groupBy === 'project') {
    const map = new Map<string, SessionGroup>()
    for (const s of items) {
      const key = `${s.hostId}::${s.project}`, g = map.get(key)
      if (g) g.items.push(s)
      else map.set(key, { key, label: `${s.hostName} / ${s.project}`, items: [s], hostId: s.hostId, project: s.project, hostOffline: offlineHosts.has(s.hostId) })
    }
    return Array.from(map.values())
  }
  return [
    { key: 'attention', label: '待处理', items: items.filter((s) => s.status === 'approval' || s.status === 'question') },
    { key: 'running', label: '运行中', items: items.filter((s) => s.status === 'running') },
    { key: 'recent', label: '近期活跃', items: items.filter((s) => s.status !== 'approval' && s.status !== 'question' && s.status !== 'running').sort((a, b) => Number(b.pinned) - Number(a.pinned)) },
  ].filter((g) => g.items.length > 0)
}

export function Sidebar({
  snapshot, primaryTab, onSelectTab, onSelectSession, onPinToggle, onCreateSession, onOpenSettings,
  cursorSessionId, onCursorChange,
}: SidebarProps) {
  const { bridge } = useMetisBridge()
  const [hostScope, setHostScope] = useState('all')
  const [groupBy, setGroupBy] = useState<SessionGroupBy>('status')
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterText, setFilterText] = useState('')
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [localCursorId, setLocalCursorId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [peek, setPeek] = useState<PeekState | null>(null)
  const [archiveConfirm, setArchiveConfirm] = useState<SessionItem | null>(null)
  const [undoToast, setUndoToast] = useState<UndoToastItem | null>(null)
  const [dragSrc, setDragSrc] = useState<{ id: string; hostId: string; project: string } | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const effectiveCursorId = cursorSessionId !== undefined ? cursorSessionId : localCursorId
  const setCursor = useCallback((id: string | null) => { setLocalCursorId(id); onCursorChange?.(id) }, [onCursorChange])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isEditableElement(e.target)) {
        e.preventDefault(); setFilterOpen(true); requestAnimationFrame(() => filterRef.current?.focus())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const hiddenHostSet = useMemo(() => new Set(snapshot.hiddenHostIds), [snapshot.hiddenHostIds])
  const visibleHosts = useMemo(() => snapshot.hosts.filter((h) => !hiddenHostSet.has(h.id) && h.lifecycle !== 'hidden'), [snapshot.hosts, hiddenHostSet])
  const effectiveScope = hostScope !== 'all' && visibleHosts.some((h) => h.id === hostScope) ? hostScope : 'all'
  const offlineHosts = useMemo(() => new Set(snapshot.hosts.filter((h) => h.status === 'offline').map((h) => h.id)), [snapshot.hosts])
  const filtered = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    return snapshot.sessions.filter((s) =>
      (effectiveScope === 'all' ? !hiddenHostSet.has(s.hostId) : s.hostId === effectiveScope) &&
      (!q || s.title.toLowerCase().includes(q) || s.project.toLowerCase().includes(q) || s.hostName.toLowerCase().includes(q) || s.branch.toLowerCase().includes(q)),
    )
  }, [snapshot.sessions, effectiveScope, hiddenHostSet, filterText])

  const activeSessions = filtered.filter((s) => !s.archived)
  const archivedSessions = filtered.filter((s) => s.archived)
  const showArchived = archivedOpen || filterText.trim().length > 0
  const grouped = useMemo(() => groupSessions(activeSessions, groupBy, offlineHosts), [activeSessions, groupBy, offlineHosts])
  const orderedIds = useMemo(() => [...grouped.flatMap((g) => g.items.map((s) => s.id)), ...(showArchived ? archivedSessions.map((s) => s.id) : [])], [grouped, showArchived, archivedSessions])
  const primaryFocusId = effectiveCursorId ?? snapshot.activeSessionId ?? orderedIds[0] ?? null

  const moveCursor = useCallback((currentId: string, delta: 1 | -1) => {
    if (orderedIds.length === 0) return
    const idx = orderedIds.indexOf(currentId)
    const nextId = orderedIds[idx === -1 ? 0 : (idx + delta + orderedIds.length) % orderedIds.length]
    if (!nextId) return
    setCursor(nextId)
    listRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(nextId)}"]`)?.focus()
  }, [orderedIds, setCursor])

  const runArchive = useCallback(async (s: SessionItem, force = false) => {
    if ((s.status === 'running' || s.status === 'approval' || s.status === 'question') && !force) { setArchiveConfirm(s); return }
    setArchiveConfirm(null)
    const res = await bridge.archiveSession(s.id, force ? { force: true } : undefined)
    if (res.requiresConfirm) { setArchiveConfirm(s); return }
    if (res.ok) setUndoToast({ id: res.undoId ?? `${s.id}-${Date.now()}`, sessionId: s.id, title: s.title })
  }, [bridge])

  const restoreSession = useCallback((sid: string) => { setUndoToast((c) => (c?.sessionId === sid ? null : c)); void bridge.restoreSession(sid) }, [bridge])
  const handleEmptyCreate = () => {
    const target = visibleHosts.find((h) => h.id === effectiveScope) ?? visibleHosts.find((h) => h.status === 'online') ?? visibleHosts[0]
    if (!target) return
    if (target.projects[0]) onCreateSession(target.id, target.projects[0])
    else void bridge.createWorkspace(target.id)
  }

  const sameWs = (s: SessionItem) => Boolean(dragSrc && dragSrc.id !== s.id && dragSrc.hostId === s.hostId && dragSrc.project === s.project)
  const projectDrag: RowDragHandlers = {
    onStart: (s, e) => { setDragSrc({ id: s.id, hostId: s.hostId, project: s.project }); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', s.id) },
    onOver: (s, e) => { if (!sameWs(s)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dragOverId !== s.id) setDragOverId(s.id) },
    onLeave: (sid) => setDragOverId((c) => (c === sid ? null : c)),
    onDrop: (s, e) => { e.preventDefault(); if (dragSrc && sameWs(s)) void bridge.reorderSessionInWorkspace(s.project, dragSrc.id, s.id); setDragSrc(null); setDragOverId(null) },
    onEnd: () => { setDragSrc(null); setDragOverId(null) },
  }
  const noopDrag: RowDragHandlers = { onStart: () => {}, onOver: () => {}, onLeave: () => {}, onDrop: () => {}, onEnd: () => {} }

  const renderRow = (s: SessionItem, allowDrag: boolean) => (
    <SidebarRow
      key={s.id} session={s} active={s.id === snapshot.activeSessionId}
      isCursor={effectiveCursorId === s.id} isPrimaryFocus={primaryFocusId === s.id} groupBy={groupBy}
      isRenaming={renamingId === s.id} draggable={allowDrag} isDragOver={allowDrag && dragOverId === s.id}
      onSelect={(id) => { setCursor(id); onSelectSession(id) }} onFocusRow={setCursor} onMoveCursor={(d) => moveCursor(s.id, d)}
      onRequestArchive={(item) => void runArchive(item)} onRestore={(item) => restoreSession(item.id)} onPinToggle={onPinToggle}
      onFork={(item) => { if (hasCompletedTurn(item, snapshot.messagesBySession[item.id])) void bridge.forkSession(item.id) }}
      onStartRename={(id) => { setPeek(null); setRenamingId(id) }}
      onCommitRename={(id, title) => { setRenamingId(null); void bridge.renameSession(id, title) }} onCancelRename={() => setRenamingId(null)}
      onOpenContextMenu={(item, x, y) => { setPeek(null); setContextMenu({ session: item, x, y, hasCompletedTurn: hasCompletedTurn(item, snapshot.messagesBySession[item.id]) }) }}
      onShowPeek={(item, rect, source) => setPeek({ session: item, top: rect.top, left: rect.right + 10, source })}
      onHidePeek={(sid) => setPeek((c) => (c?.session.id === sid ? null : c))}
      onToggleSpacePeek={(item, rect) => setPeek((c) => (c?.session.id === item.id ? null : { session: item, top: rect.top, left: rect.right + 10, source: 'keyboard' }))}
      drag={allowDrag ? projectDrag : noopDrag}
    />
  )

  return (
    <aside className="sidebar" data-testid="sidebar" data-focus-region="sidebar">
      <div className="sidebar-tabs" role="tablist" aria-label="一级视图">
        <button type="button" role="tab" aria-selected={primaryTab === 'sessions'} className={`sidebar-tab ${primaryTab === 'sessions' ? 'active' : ''}`} onClick={() => onSelectTab('sessions')}><MessageSquare size={13} /><span>会话</span></button>
        <button type="button" role="tab" aria-selected={primaryTab === 'work'} className={`sidebar-tab ${primaryTab === 'work' ? 'active' : ''}`} onClick={() => onSelectTab('work')}><Briefcase size={13} /><span>Work</span></button>
      </div>
      <HostScopeHeader hosts={snapshot.hosts} hostScope={effectiveScope} onChangeHostScope={setHostScope} onCreateSession={onCreateSession} hiddenHostIds={snapshot.hiddenHostIds} onUnhideHost={(id) => void bridge.unhideHost(id)} onAddWorkspace={(id) => void bridge.createWorkspace(id)} />
      <div className="sidebar-controls">
        <div className="segmented-mini" role="group" aria-label="会话分组方式">
          <button type="button" className={groupBy === 'status' ? 'active' : ''} onClick={() => setGroupBy('status')}>按状态</button>
          <button type="button" className={groupBy === 'project' ? 'active' : ''} onClick={() => setGroupBy('project')}>按项目</button>
        </div>
        <button type="button" className={`icon-btn icon-btn-sm ${filterOpen ? 'active' : ''}`} onClick={() => { setFilterOpen((v) => !v); if (!filterOpen) requestAnimationFrame(() => filterRef.current?.focus()) }} aria-label="筛选会话" title="筛选 (/)"><Filter size={13} /></button>
      </div>
      {filterOpen && (
        <div className="sidebar-filter-box">
          <input ref={filterRef} type="text" value={filterText} onChange={(e) => setFilterText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { if (filterText) setFilterText(''); else setFilterOpen(false) } }} placeholder="筛选会话、项目或分支…" className="sidebar-filter-input" aria-label="筛选会话" />
          {filterText && <button type="button" className="icon-btn icon-btn-sm" onClick={() => setFilterText('')} aria-label="清空筛选"><X size={12} /></button>}
        </div>
      )}
      <div className="session-scroll" ref={listRef} onScroll={() => { setPeek(null); setContextMenu(null) }}>
        {activeSessions.length === 0 && archivedSessions.length === 0 ? (
          <div className="sidebar-empty">
            <span>{filterText.trim() ? '无匹配会话' : '暂无会话'}</span>
            {filterText.trim() ? <button type="button" className="sidebar-empty-btn" onClick={() => setFilterText('')}>清空筛选</button> : <button type="button" className="sidebar-empty-btn" onClick={handleEmptyCreate}><Plus size={12} /><span>新建会话</span></button>}
          </div>
        ) : grouped.map((g) => (
          <div key={g.key} className="session-group">
            <div className="session-group-head">
              <span className="session-group-title">{g.label}</span>
              <span className="session-group-right">
                <span className="tnum">{g.items.length}</span>
                {groupBy === 'project' && g.hostId && g.project && <button type="button" className="icon-btn group-add-btn" disabled={g.hostOffline} onClick={() => { if (g.hostId && g.project) onCreateSession(g.hostId, g.project) }} aria-label={`在 ${g.label} 新建会话`} title={g.hostOffline ? '主机离线' : '新建会话'}><Plus size={12} /></button>}
              </span>
            </div>
            {g.items.map((s) => renderRow(s, groupBy === 'project'))}
          </div>
        ))}
        {archivedSessions.length > 0 && (
          <div className="archived-section" data-testid="archived-section">
            <button type="button" className="archived-toggle" aria-expanded={showArchived} onClick={() => setArchivedOpen((v) => !v)}>{showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<span>已归档 ({archivedSessions.length})</span></button>
            {showArchived && <div className="archived-list">{archivedSessions.map((s) => renderRow(s, false))}</div>}
          </div>
        )}
      </div>
      <div className="sidebar-footer">
        <button type="button" className="settings-trigger" onClick={onOpenSettings} data-testid="unified-settings-trigger" aria-label="打开设置" title={`设置 (${formatBinding('mod+,')})`}><Settings size={13} /><span>设置</span></button>
      </div>
      {contextMenu && <SessionContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} onRename={(s) => setRenamingId(s.id)} onTogglePin={(s) => onPinToggle(s.id)} onFork={(s) => void bridge.forkSession(s.id)} onStopRun={(s) => void bridge.stopSession(s.id)} onArchive={(s) => void runArchive(s)} onRestore={(s) => restoreSession(s.id)} />}
      {peek && !contextMenu && <SessionPeekCard peek={peek} messages={snapshot.messagesBySession[peek.session.id] ?? []} />}
      {archiveConfirm && <ArchiveConfirmModal session={archiveConfirm} onCancel={() => setArchiveConfirm(null)} onConfirm={(s) => void runArchive(s, true)} />}
      {undoToast && <UndoToast toast={undoToast} onUndo={restoreSession} onDismiss={() => setUndoToast(null)} />}
    </aside>
  )
}
