import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, FileText, Folder } from 'lucide-react'
import { useMetisBridge } from '../bridge/context'
import type { WorkspaceFileNode } from '../bridge/types'

interface FilesViewProps {
  nodeId: string
  workspaceId: string
  wide?: boolean
}

function collectInitialDirs(nodes: WorkspaceFileNode[], out: Record<string, boolean> = {}): Record<string, boolean> {
  for (const node of nodes) {
    if (node.kind === 'dir') {
      out[node.path] = true
      if (node.children) collectInitialDirs(node.children, out)
    }
  }
  return out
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
  selectedPath: string | null
  onToggleDir: (path: string) => void
  onSelectFile: (path: string) => void
}

function TreeRows({ nodes, depth, expanded, selectedPath, onToggleDir, onSelectFile }: TreeRowsProps) {
  return (
    <>
      {nodes.map((node) => {
        const isDir = node.kind === 'dir'
        const isOpen = Boolean(expanded[node.path])
        const isSelected = !isDir && selectedPath === node.path
        return (
          <div key={node.path}>
            <button
              type="button"
              className={`files-node-btn ${isSelected ? 'active' : ''}`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => (isDir ? onToggleDir(node.path) : onSelectFile(node.path))}
              title={node.path}
            >
              {isDir ? (
                <>
                  {isOpen ? <ChevronDown size={12} style={{ flexShrink: 0 }} /> : <ChevronRight size={12} style={{ flexShrink: 0 }} />}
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
                nodes={node.children} depth={depth + 1} expanded={expanded}
                selectedPath={selectedPath} onToggleDir={onToggleDir} onSelectFile={onSelectFile}
              />
            )}
          </div>
        )
      })}
    </>
  )
}

export function FilesView({ nodeId, workspaceId, wide = false }: FilesViewProps) {
  const { bridge } = useMetisBridge()
  const [tree, setTree] = useState<WorkspaceFileNode[]>([])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [content, setContent] = useState<string | null>(null)
  const [loadingTree, setLoadingTree] = useState(true)
  const [loadingFile, setLoadingFile] = useState(false)

  useEffect(() => {
    let alive = true
    setLoadingTree(true)
    void bridge.getWorkspaceFiles(nodeId, workspaceId).then((nodes) => {
      if (!alive) return
      setTree(nodes)
      setExpanded(collectInitialDirs(nodes))
      setSelectedPath(findFirstFile(nodes))
      setLoadingTree(false)
    })
    return () => { alive = false }
  }, [bridge, nodeId, workspaceId])

  useEffect(() => {
    if (!selectedPath) { setContent(null); return }
    let alive = true
    setLoadingFile(true)
    void bridge.readWorkspaceFile(nodeId, selectedPath).then((text) => {
      if (!alive) return
      setContent(text)
      setLoadingFile(false)
    })
    return () => { alive = false }
  }, [bridge, nodeId, selectedPath])

  if (loadingTree) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>正在加载文件树…</div>
  if (tree.length === 0) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>当前工作区暂无可预览文件</div>

  const lines = content !== null ? content.split('\n') : []

  return (
    <div className={`files-shell ${wide ? 'wide' : ''}`} data-testid="files-view">
      <div className="files-tree" role="tree" aria-label="工作区文件树">
        <TreeRows
          nodes={tree} depth={0} expanded={expanded} selectedPath={selectedPath}
          onToggleDir={(path) => setExpanded((prev) => ({ ...prev, [path]: !prev[path] }))}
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
