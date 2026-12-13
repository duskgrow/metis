import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { ChevronDown, ChevronRight, FileText, Folder, Loader2, RefreshCw, X } from 'lucide-react'
import { useMetisBridge } from '../bridge/context'
import type { WorkspaceFileNode } from '../bridge/types'

interface FilesViewProps {
  nodeId: string
  workspaceId: string
  sessionId?: string
  wide?: boolean
}

const RESIZER_SIZE = 7
const DEFAULT_TREE_H = 220
const MIN_TREE_H = 96
const MIN_VIEWER_H = 120
const DEFAULT_TREE_W = 240
const MIN_TREE_W = 150
const MAX_TREE_W = 480
const MIN_VIEWER_W = 200
const KEYBOARD_NUDGE = 20

function clampTreeSize(next: number, isWide: boolean, containerSize: number): number {
  if (isWide) {
    const max = containerSize > 0
      ? Math.max(MIN_TREE_W, Math.min(MAX_TREE_W, containerSize - RESIZER_SIZE - MIN_VIEWER_W))
      : MAX_TREE_W
    return Math.min(max, Math.max(MIN_TREE_W, Math.round(next)))
  }
  const max = containerSize > 0
    ? Math.max(MIN_TREE_H, containerSize - RESIZER_SIZE - MIN_VIEWER_H)
    : Math.max(MIN_TREE_H, Math.round(next))
  return Math.min(max, Math.max(MIN_TREE_H, Math.round(next)))
}

function collectInitialDirs(nodes: WorkspaceFileNode[], out: Record<string, boolean> = {}): Record<string, boolean> {
  for (const node of nodes) {
    if (node.kind === 'dir' && node.children !== undefined) {
      out[node.path] = true
      collectInitialDirs(node.children, out)
    }
  }
  return out
}

function setDirChildren(nodes: WorkspaceFileNode[], targetPath: string, children: WorkspaceFileNode[]): WorkspaceFileNode[] {
  return nodes.map((node) => {
    if (node.kind !== 'dir') return node
    if (node.path === targetPath) return { ...node, children }
    if (node.children) return { ...node, children: setDirChildren(node.children, targetPath, children) }
    return node
  })
}

interface TreeRowsProps {
  nodes: WorkspaceFileNode[]
  depth: number
  expanded: Record<string, boolean>
  loadingDirs: Record<string, boolean>
  selectedPath: string | null
  onToggleDir: (node: WorkspaceFileNode) => void
  onSelectFile: (path: string) => void
}

function TreeRows({ nodes, depth, expanded, loadingDirs, selectedPath, onToggleDir, onSelectFile }: TreeRowsProps) {
  return (
    <>
      {nodes.map((node) => {
        const isDir = node.kind === 'dir'
        const isOpen = Boolean(expanded[node.path])
        const isLoading = Boolean(loadingDirs[node.path])
        const isSelected = !isDir && selectedPath === node.path
        return (
          <div key={node.path}>
            <button
              type="button"
              className={`files-node-btn ${isSelected ? 'active' : ''}`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => (isDir ? onToggleDir(node) : onSelectFile(node.path))}
              title={node.path}
              data-file-path={isDir ? undefined : node.path}
            >
              {isDir ? (
                <>
                  {isLoading
                    ? <Loader2 size={12} style={{ flexShrink: 0 }} />
                    : isOpen ? <ChevronDown size={12} style={{ flexShrink: 0 }} /> : <ChevronRight size={12} style={{ flexShrink: 0 }} />}
                  <Folder size={13} style={{ flexShrink: 0, color: 'var(--metis-text-muted)' }} />
                </>
              ) : (
                <>
                  <span style={{ width: 12, flexShrink: 0 }} />
                  <FileText size={13} style={{ flexShrink: 0, color: 'var(--metis-text-muted)' }} />
                </>
              )}
              <span className="diff-file-path mono">{node.name}</span>
            </button>
            {isDir && isOpen && node.children && node.children.length > 0 && (
              <TreeRows
                nodes={node.children} depth={depth + 1} expanded={expanded} loadingDirs={loadingDirs}
                selectedPath={selectedPath} onToggleDir={onToggleDir} onSelectFile={onSelectFile}
              />
            )}
          </div>
        )
      })}
    </>
  )
}

export function FilesView({ nodeId, sessionId, wide = false }: FilesViewProps) {
  const { bridge, snapshot } = useMetisBridge()
  const effectiveSessionId = sessionId ?? snapshot?.activeSessionId ?? undefined
  const scopeKey = `${nodeId}\0${effectiveSessionId ?? ''}`
  const [tree, setTree] = useState<WorkspaceFileNode[]>([])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  const [selectedState, setSelectedState] = useState<{ scope: string; path: string } | null>(null)
  const [content, setContent] = useState<string | null>(null)
  const [loadingTree, setLoadingTree] = useState(true)
  const [loadingFile, setLoadingFile] = useState(false)
  const [treeError, setTreeError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [fileReloadTick, setFileReloadTick] = useState(0)
  const [treeHeight, setTreeHeight] = useState(DEFAULT_TREE_H)
  const [treeWidth, setTreeWidth] = useState(DEFAULT_TREE_W)
  const [dragging, setDragging] = useState(false)

  const shellRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const dragStartRef = useRef<{ wide: boolean; startPos: number; startSize: number; containerSize: number } | null>(null)
  const restoreFocusRafRef = useRef<number | null>(null)

  const selectedPath = selectedState && selectedState.scope === scopeKey ? selectedState.path : null
  const missingLiveSession = Boolean(snapshot?.isLiveMode) && !effectiveSessionId

  const handleSelectFile = useCallback((path: string) => {
    setSelectedState({ scope: scopeKey, path })
  }, [scopeKey])

  const closePreview = useCallback(() => {
    const prevPath = selectedPath
    setDragging(false)
    dragStartRef.current = null
    setSelectedState(null)
    if (restoreFocusRafRef.current !== null) {
      window.cancelAnimationFrame(restoreFocusRafRef.current)
    }
    restoreFocusRafRef.current = window.requestAnimationFrame(() => {
      restoreFocusRafRef.current = null
      const treeEl = treeRef.current
      if (!treeEl || !treeEl.isConnected) return
      let targetBtn: HTMLButtonElement | null = null
      if (prevPath) {
        const buttons = treeEl.querySelectorAll<HTMLButtonElement>('button[data-file-path]')
        for (const btn of buttons) {
          if (btn.dataset.filePath === prevPath) {
            targetBtn = btn
            break
          }
        }
      }
      if (!targetBtn) {
        targetBtn = treeEl.querySelector<HTMLButtonElement>('button.files-node-btn')
      }
      if (targetBtn) {
        targetBtn.focus({ preventScroll: true })
      } else {
        treeEl.focus({ preventScroll: true })
      }
    })
  }, [selectedPath])

  useEffect(() => () => {
    if (restoreFocusRafRef.current !== null) {
      window.cancelAnimationFrame(restoreFocusRafRef.current)
    }
  }, [])

  useEffect(() => {
    setSelectedState(null)
    setDragging(false)
    dragStartRef.current = null
  }, [scopeKey])

  useEffect(() => {
    setDragging(false)
    dragStartRef.current = null
  }, [wide])

  useEffect(() => {
    if (missingLiveSession) {
      setTree([])
      setExpanded({})
      setLoadingDirs({})
      setSelectedState(null)
      setContent(null)
      setTreeError(null)
      setLoadingTree(false)
      return
    }
    let alive = true
    setLoadingTree(true)
    setTreeError(null)
    setLoadingDirs({})
    void bridge.getWorkspaceFiles(nodeId, '', effectiveSessionId)
      .then((nodes) => {
        if (!alive) return
        setTree(nodes)
        setExpanded(collectInitialDirs(nodes))
        setLoadingTree(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setTree([])
        setExpanded({})
        setSelectedState(null)
        setTreeError(err instanceof Error && err.message ? err.message : '加载工作区文件列表失败')
        setLoadingTree(false)
      })
    return () => { alive = false }
  }, [bridge, nodeId, effectiveSessionId, missingLiveSession, reloadTick])

  useEffect(() => {
    if (!selectedPath) { setContent(null); setFileError(null); return }
    let alive = true
    setLoadingFile(true)
    setFileError(null)
    void bridge.readWorkspaceFile(nodeId, selectedPath, effectiveSessionId)
      .then((text) => {
        if (!alive) return
        setContent(text)
        setLoadingFile(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setContent(null)
        setFileError(err instanceof Error && err.message ? err.message : '读取文件内容失败')
        setLoadingFile(false)
      })
    return () => { alive = false }
  }, [bridge, nodeId, selectedPath, effectiveSessionId, fileReloadTick])

  useEffect(() => {
    if (!dragging || !selectedPath) return
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current
      if (!start) return
      const delta = (start.wide ? e.clientX : e.clientY) - start.startPos
      const next = clampTreeSize(start.startSize + delta, start.wide, start.containerSize)
      if (start.wide) setTreeWidth(next)
      else setTreeHeight(next)
    }
    const onUp = () => {
      setDragging(false)
      dragStartRef.current = null
    }
    document.body.style.cursor = wide ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
    }
  }, [dragging, wide, selectedPath])

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const shellRect = shellRef.current?.getBoundingClientRect()
    const treeRect = treeRef.current?.getBoundingClientRect()
    const measuredTree = wide
      ? (treeRect && treeRect.width > 0 ? treeRect.width : treeWidth)
      : (treeRect && treeRect.height > 0 ? treeRect.height : treeHeight)
    const measuredContainer = wide
      ? (shellRect?.width ?? 0)
      : (shellRect?.height ?? 0)
    dragStartRef.current = {
      wide,
      startPos: wide ? e.clientX : e.clientY,
      startSize: measuredTree,
      containerSize: measuredContainer,
    }
    setDragging(true)
  }

  const handleResizerDoubleClick = () => {
    if (wide) setTreeWidth(DEFAULT_TREE_W)
    else setTreeHeight(DEFAULT_TREE_H)
  }

  const handleResizerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    let delta = 0
    if (wide) {
      if (e.key === 'ArrowLeft') delta = -KEYBOARD_NUDGE
      else if (e.key === 'ArrowRight') delta = KEYBOARD_NUDGE
    } else {
      if (e.key === 'ArrowUp') delta = -KEYBOARD_NUDGE
      else if (e.key === 'ArrowDown') delta = KEYBOARD_NUDGE
    }
    if (delta === 0) return
    e.preventDefault()
    const shellRect = shellRef.current?.getBoundingClientRect()
    const treeRect = treeRef.current?.getBoundingClientRect()
    const current = wide
      ? (treeRect && treeRect.width > 0 ? treeRect.width : treeWidth)
      : (treeRect && treeRect.height > 0 ? treeRect.height : treeHeight)
    const containerSize = wide ? (shellRect?.width ?? 0) : (shellRect?.height ?? 0)
    const next = clampTreeSize(current + delta, wide, containerSize)
    if (wide) setTreeWidth(next)
    else setTreeHeight(next)
  }

  const handleShellKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key !== 'Escape' || !selectedPath) return
    if (e.metaKey || e.ctrlKey || e.altKey) return
    e.preventDefault()
    e.stopPropagation()
    closePreview()
  }

  const handleToggleDir = (dirNode: WorkspaceFileNode) => {
    const isOpen = Boolean(expanded[dirNode.path])
    if (isOpen) {
      setExpanded((prev) => ({ ...prev, [dirNode.path]: false }))
      return
    }
    setExpanded((prev) => ({ ...prev, [dirNode.path]: true }))
    if (dirNode.children !== undefined || loadingDirs[dirNode.path]) return
    setLoadingDirs((prev) => ({ ...prev, [dirNode.path]: true }))
    void bridge.getWorkspaceFiles(nodeId, dirNode.path, effectiveSessionId)
      .then((children) => {
        setTree((prev) => setDirChildren(prev, dirNode.path, children))
      })
      .catch((err: unknown) => {
        setExpanded((prev) => ({ ...prev, [dirNode.path]: false }))
        setTreeError(err instanceof Error && err.message ? err.message : `加载目录 ${dirNode.path} 失败`)
      })
      .finally(() => {
        setLoadingDirs((prev) => {
          const next = { ...prev }
          delete next[dirNode.path]
          return next
        })
      })
  }

  if (missingLiveSession) {
    return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>当前暂无活跃会话，选择或新建会话后可浏览工作区文件</div>
  }
  if (loadingTree) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>加载文件树…</div>
  if (treeError && tree.length === 0) {
    return (
      <div className="empty-state" style={{ color: 'var(--metis-text-muted)', display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center' }}>
        <span>{treeError}</span>
        <button type="button" className="btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
          <RefreshCw size={12} /><span>重试</span>
        </button>
      </div>
    )
  }
  if (tree.length === 0) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>工作区为空</div>

  const lines = content !== null ? content.split('\n') : []
  const isSolo = selectedPath === null
  const shellClass = ['files-shell', wide ? 'wide' : '', isSolo ? 'solo' : ''].filter(Boolean).join(' ')
  const treeStyle = isSolo ? undefined : (wide ? { width: treeWidth } : { height: treeHeight })

  return (
    <div
      ref={shellRef}
      className={shellClass}
      data-testid="files-view"
      onKeyDown={handleShellKeyDown}
    >
      <div
        ref={treeRef}
        className="files-tree"
        style={treeStyle}
        role="tree"
        aria-label="工作区文件树"
        tabIndex={-1}
      >
        {treeError && (
          <div style={{ padding: '6px 8px', fontSize: 11.5, color: 'var(--metis-danger, var(--metis-text-muted))' }}>
            {treeError}
          </div>
        )}
        <TreeRows
          nodes={tree} depth={0} expanded={expanded} loadingDirs={loadingDirs} selectedPath={selectedPath}
          onToggleDir={handleToggleDir}
          onSelectFile={handleSelectFile}
        />
      </div>
      {selectedPath !== null && (
        <>
          <div
            className={`files-resizer ${dragging ? 'dragging' : ''}`}
            role="separator"
            tabIndex={0}
            aria-orientation={wide ? 'vertical' : 'horizontal'}
            aria-label={wide ? '调整文件树宽度' : '调整文件树高度'}
            aria-valuemin={wide ? MIN_TREE_W : MIN_TREE_H}
            aria-valuenow={Math.round(wide ? treeWidth : treeHeight)}
            title={wide ? '拖拽调整宽度，双击恢复默认' : '拖拽调整高度，双击恢复默认'}
            data-testid="files-resizer"
            onMouseDown={startResize}
            onDoubleClick={handleResizerDoubleClick}
            onKeyDown={handleResizerKeyDown}
          />
          <div className="files-viewer" tabIndex={-1}>
            <div className="files-viewer-head mono">
              <span className="diff-file-path" title={selectedPath}>{selectedPath}</span>
              <div className="files-viewer-head-actions">
                {!loadingFile && content !== null && (
                  <span className="tnum" style={{ color: 'var(--metis-text-muted)', flexShrink: 0 }}>{lines.length} 行</span>
                )}
                <button
                  type="button"
                  className="icon-btn icon-btn-sm files-viewer-close"
                  onClick={closePreview}
                  aria-label="关闭文件预览"
                  title="关闭文件预览 (Esc)"
                  data-testid="files-preview-close"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
            <div className="files-code-scroll">
              {loadingFile ? (
                <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>读取中…</div>
              ) : fileError ? (
                <div className="empty-state" style={{ color: 'var(--metis-text-muted)', display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center' }}>
                  <span>{fileError}</span>
                  <button type="button" className="btn-secondary" onClick={() => setFileReloadTick((n) => n + 1)}>
                    <RefreshCw size={12} /><span>重试</span>
                  </button>
                </div>
              ) : content === null ? (
                <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>无法读取该文件内容</div>
              ) : (
                lines.map((line, idx) => (
                  <div key={idx} className="files-code-row mono">
                    <span className="files-line-no tnum">{idx + 1}</span>
                    <span className="files-line-text">{line || ' '}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
