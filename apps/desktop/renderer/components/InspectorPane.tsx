import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { FileDiff, FolderTree, Maximize2, Minimize2, X } from 'lucide-react'
import type { InlineDiffComment } from '../bridge/types'
import { DiffView } from './DiffView'
import { FilesView } from './FilesView'

export type InspectorTab = 'diff' | 'files'

interface InspectorPaneProps {
  nodeId: string
  workspaceId: string
  sessionId?: string
  hostName: string
  activeTab: InspectorTab
  onChangeTab: (tab: InspectorTab) => void
  focusedFilePath?: string | null
  inlineComments: InlineDiffComment[]
  onAddComment: (comment: Omit<InlineDiffComment, 'id'>) => void
  onRemoveComment: (id: string) => void
  onSendComments: () => void
  fullWidth: boolean
  onToggleFullWidth: () => void
  onClose: () => void
}

const MIN_WIDTH = 320
const MAX_WIDTH = 680

export function InspectorPane({
  nodeId, workspaceId, sessionId, hostName, activeTab, onChangeTab, focusedFilePath,
  inlineComments, onAddComment, onRemoveComment, onSendComments,
  fullWidth, onToggleFullWidth, onClose,
}: InspectorPaneProps) {
  const [width, setWidth] = useState(440)
  const [dragging, setDragging] = useState(false)
  const dragStartRef = useRef<{ x: number; width: number } | null>(null)

  useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current
      if (start) setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, start.width + (start.x - e.clientX))))
    }
    const onUp = () => { setDragging(false); dragStartRef.current = null }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragging])

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragStartRef.current = { x: e.clientX, width }
    setDragging(true)
  }

  return (
    <>
      {!fullWidth && (
        <div
          className={`inspector-resizer ${dragging ? 'dragging' : ''}`}
          role="separator" aria-orientation="vertical" aria-label="调整右侧审查面板宽度"
          onMouseDown={startResize}
        />
      )}

      <aside
        className={`inspector-pane ${fullWidth ? 'full-width' : ''}`}
        style={fullWidth ? undefined : { width }}
        data-testid="inspector-pane" aria-label="右侧 Diff 与文件审查面板"
      >
        <header className="inspector-header">
          <div className="inspector-tabs" role="tablist" aria-label="审查面板视图">
            <button
              type="button" role="tab" aria-selected={activeTab === 'diff'}
              className={`inspector-tab ${activeTab === 'diff' ? 'active' : ''}`}
              onClick={() => onChangeTab('diff')}
            >
              <FileDiff size={13} />
              <span>Diff</span>
              {inlineComments.length > 0 && <span className="inspector-badge tnum">{inlineComments.length}</span>}
            </button>
            <button
              type="button" role="tab" aria-selected={activeTab === 'files'}
              className={`inspector-tab ${activeTab === 'files' ? 'active' : ''}`}
              onClick={() => onChangeTab('files')}
            >
              <FolderTree size={13} /><span>Files</span>
            </button>
          </div>

          <div className="inspector-actions">
            <span className="inspector-host-tag mono" title={`${hostName} / ${workspaceId}`}>{hostName}/{workspaceId}</span>
            <button
              type="button" className={`inspector-fullwidth-btn ${fullWidth ? 'active' : ''}`}
              onClick={onToggleFullWidth}
              aria-label={fullWidth ? '退出全宽审阅' : '进入全宽审阅'}
              title={fullWidth ? '恢复分栏视图' : '展开为全宽代码审阅视图'}
              data-testid="inspector-fullwidth-toggle"
            >
              {fullWidth ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              <span>{fullWidth ? '退出全宽' : '全宽审阅'}</span>
            </button>
            <button type="button" className="icon-btn icon-btn-sm" onClick={onClose} aria-label="关闭审查面板" title="关闭审查面板">
              <X size={14} />
            </button>
          </div>
        </header>

        <div className="inspector-body">
          {activeTab === 'diff' ? (
            <DiffView
              nodeId={nodeId} workspaceId={workspaceId} focusedFilePath={focusedFilePath}
              inlineComments={inlineComments} onAddComment={onAddComment}
              onRemoveComment={onRemoveComment} onSendComments={onSendComments}
            />
          ) : (
            <FilesView nodeId={nodeId} workspaceId={workspaceId} sessionId={sessionId} wide={fullWidth || width >= 540} />
          )}
        </div>
      </aside>
    </>
  )
}
