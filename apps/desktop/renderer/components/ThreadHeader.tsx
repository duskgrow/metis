import { useEffect, useRef, useState } from 'react'
import { Archive, Check, Download, GitFork, MoreHorizontal } from 'lucide-react'
import type { ReadingDensity, SessionItem } from '../bridge/types'

interface ThreadHeaderProps {
  session: SessionItem
  sidebarOpen: boolean
  density: ReadingDensity
  onChangeDensity: (d: ReadingDensity) => void
  onRenameSession: (id: string, title: string) => void
  onArchiveToggle: (id: string) => void
  onExportMarkdown?: (id: string) => void
}

export function ThreadHeader({
  session,
  sidebarOpen,
  density,
  onChangeDensity,
  onRenameSession,
  onArchiveToggle,
  onExportMarkdown,
}: ThreadHeaderProps) {
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [exported, setExported] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const exportTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (exportTimerRef.current !== null) window.clearTimeout(exportTimerRef.current)
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const startRename = () => {
    setTitleDraft(session.title)
    setEditingTitle(true)
  }

  const commitRename = () => {
    setEditingTitle(false)
    const next = titleDraft.trim()
    if (next && next !== session.title) onRenameSession(session.id, next)
  }

  const triggerExport = () => {
    onExportMarkdown?.(session.id)
    if (exportTimerRef.current !== null) window.clearTimeout(exportTimerRef.current)
    setExported(true)
    exportTimerRef.current = window.setTimeout(() => { exportTimerRef.current = null; setExported(false) }, 1500)
    setMenuOpen(false)
  }

  return (
    <div className="thread-header">
      <div className="thread-header-left">
        {editingTitle ? (
          <input
            className="thread-title-input"
            value={titleDraft}
            autoFocus
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') commitRename()
              if (e.key === 'Escape') setEditingTitle(false)
            }}
          />
        ) : (
          <button
            type="button"
            className="thread-title-btn"
            onClick={startRename}
            title="点击原地重命名会话"
          >
            {session.title}
          </button>
        )}
        {session.parentSessionId && (
          <span className="thread-fork-pill mono" title={`分叉自 ${session.parentSessionId}`}>
            <GitFork size={11} />
            <span>分支{session.forkedAtSeq !== undefined ? ` #${session.forkedAtSeq}` : ''}</span>
          </span>
        )}
      </div>

      {/* Strictly reading density + Export Markdown + collapsed-sidebar Archive fallback */}
      <div className="pop-anchor" ref={menuRef}>
        <button
          type="button"
          className="icon-btn"
          onClick={() => setMenuOpen((v) => !v)}
          aria-label="当前会话视图与导出菜单"
          title="显示密度与导出"
        >
          <MoreHorizontal size={15} />
        </button>
        {menuOpen && (
          <div className="popover-menu drop-down align-right">
            <div className="popover-label">显示密度</div>
            {(
              [
                ['compact', '精简'],
                ['standard', '标准'],
                ['detailed', '详细'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`popover-item ${density === key ? 'active' : ''}`}
                onClick={() => {
                  onChangeDensity(key)
                  setMenuOpen(false)
                }}
              >
                <span>{label}</span>
                {density === key && <Check size={12} />}
              </button>
            ))}
            <div className="popover-sep" />
            <button type="button" className="popover-item" onClick={triggerExport}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Download size={13} /> {exported ? '已导出 Markdown' : '导出 Markdown'}
              </span>
            </button>
            {!sidebarOpen && (
              <>
                <div className="popover-sep" />
                <button
                  type="button"
                  className="popover-item"
                  onClick={() => {
                    onArchiveToggle(session.id)
                    setMenuOpen(false)
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Archive size={13} /> {session.archived ? '恢复此会话' : '归档此会话'}
                  </span>
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
