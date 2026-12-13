import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, FileText, Folder, Loader2, RefreshCw } from 'lucide-react'
import { useMetisBridge } from '../bridge/context'
import type { WorkspaceFileNode } from '../bridge/types'

interface FilesViewProps {
  nodeId: string
  workspaceId: string
  sessionId?: string
  wide?: boolean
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

function findFirstFile(nodes: WorkspaceFileNode[]): string | null {
  for (const node of nodes) {
    if (node.kind === 'file') return node.path
    if (node.children) {
      const hit = findFirstFile(node.children)
      if (hit) return hit
    }
  }
  return null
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
  const [tree, setTree] = useState<WorkspaceFileNode[]>([])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [content, setContent] = useState<string | null>(null)
  const [loadingTree, setLoadingTree] = useState(true)
  const [loadingFile, setLoadingFile] = useState(false)
  const [treeError, setTreeError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [fileReloadTick, setFileReloadTick] = useState(0)

  const missingLiveSession = Boolean(snapshot?.isLiveMode) && !effectiveSessionId

  useEffect(() => {
    if (missingLiveSession) {
      setTree([])
      setExpanded({})
      setLoadingDirs({})
      setSelectedPath(null)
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
        setSelectedPath(findFirstFile(nodes))
        setLoadingTree(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setTree([])
        setExpanded({})
        setSelectedPath(null)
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
  if (loadingTree) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>正在加载文件树…</div>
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
  if (tree.length === 0) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>当前工作区目录为空</div>

  const lines = content !== null ? content.split('\n') : []

  return (
    <div className={`files-shell ${wide ? 'wide' : ''}`} data-testid="files-view">
      <div className="files-tree" role="tree" aria-label="工作区文件树">
        {treeError && (
          <div style={{ padding: '6px 8px', fontSize: 11.5, color: 'var(--metis-danger, var(--metis-text-muted))' }}>
            {treeError}
          </div>
        )}
        <TreeRows
          nodes={tree} depth={0} expanded={expanded} loadingDirs={loadingDirs} selectedPath={selectedPath}
          onToggleDir={handleToggleDir}
          onSelectFile={setSelectedPath}
        />
      </div>
      <div className="files-viewer">
        <div className="files-viewer-head mono">
          <span className="diff-file-path">{selectedPath ?? '未选择文件'}</span>
          {selectedPath && !loadingFile && content !== null && (
            <span className="tnum" style={{ color: 'var(--metis-text-muted)', flexShrink: 0 }}>{lines.length} 行</span>
          )}
        </div>
        <div className="files-code-scroll">
          {!selectedPath ? (
            <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>选择文件以查看只读源码</div>
          ) : loadingFile ? (
            <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>正在读取文件…</div>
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
    </div>
  )
}
