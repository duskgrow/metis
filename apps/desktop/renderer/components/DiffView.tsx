import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { MessageSquarePlus, Plus, Send, X } from 'lucide-react'
import { useMetisBridge } from '../bridge/context'
import type { DiffFileEntry, DiffLine, InlineDiffComment } from '../bridge/types'

interface DiffViewProps {
  nodeId: string
  workspaceId: string
  focusedFilePath?: string | null
  inlineComments: InlineDiffComment[]
  onAddComment: (comment: Omit<InlineDiffComment, 'id'>) => void
  onRemoveComment: (id: string) => void
  onSendComments: () => void
}

const STATUS_BADGE: Record<DiffFileEntry['status'], string> = {
  modified: 'M', added: 'A', deleted: 'D', renamed: 'R',
}

function lineAnchorNumber(line: DiffLine): number {
  return line.newLine ?? line.oldLine ?? 1
}

function lineMatchesComment(line: DiffLine, commentLine: number): boolean {
  return line.newLine !== undefined ? line.newLine === commentLine : line.oldLine === commentLine
}

export function DiffView({
  nodeId, workspaceId, focusedFilePath, inlineComments,
  onAddComment, onRemoveComment, onSendComments,
}: DiffViewProps) {
  const { bridge } = useMetisBridge()
  const [files, setFiles] = useState<DiffFileEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedPath, setSelectedPath] = useState<string | null>(focusedFilePath ?? null)
  const [composerKey, setComposerKey] = useState<string | null>(null)
  const [draftBody, setDraftBody] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    void bridge.getWorkspaceDiff(nodeId, workspaceId).then((entries) => {
      if (!alive) return
      setFiles(entries)
      setLoading(false)
    })
    return () => { alive = false }
  }, [bridge, nodeId, workspaceId])

  useEffect(() => {
    if (focusedFilePath) setSelectedPath(focusedFilePath)
  }, [focusedFilePath])

  const totals = useMemo(() => files.reduce(
    (acc, f) => ({ added: acc.added + f.added, removed: acc.removed + f.removed }),
    { added: 0, removed: 0 },
  ), [files])

  const visibleFiles = useMemo(() => {
    if (!selectedPath) return files
    const matched = files.filter((f) => f.path === selectedPath)
    return matched.length > 0 ? matched : files
  }, [files, selectedPath])

  const submitComment = (filePath: string, line: number) => {
    const clean = draftBody.trim()
    if (!clean) return
    onAddComment({ filePath, line, body: clean })
    setDraftBody('')
    setComposerKey(null)
  }

  const handleInputKey = (e: KeyboardEvent<HTMLTextAreaElement>, filePath: string, line: number) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') { e.preventDefault(); setComposerKey(null); setDraftBody(''); return }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitComment(filePath, line) }
  }

  if (loading) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>正在加载工作区 Diff…</div>
  if (files.length === 0) return <div className="empty-state" style={{ color: 'var(--metis-text-muted)' }}>当前工作区暂无未提交变更</div>

  return (
    <div className="diff-shell" data-testid="diff-view">
      <div className="diff-toolbar">
        <div className="diff-summary-meta">
          <span>变更文件 ({files.length})</span>
          <span className="mono tnum" style={{ display: 'inline-flex', gap: 6, fontSize: 11.5 }}>
            <span className="stat-add">+{totals.added}</span>
            <span className="stat-del">-{totals.removed}</span>
          </span>
          {selectedPath && (
            <button type="button" className="inspector-tab" onClick={() => setSelectedPath(null)}>查看全部</button>
          )}
        </div>
        {inlineComments.length > 0 && (
          <button
            type="button" className="btn-primary" style={{ height: 25, padding: '0 9px', fontSize: 11.5 }}
            onClick={onSendComments} data-testid="diff-batch-send"
          >
            <Send size={12} /><span>汇总至输入框 ({inlineComments.length})</span>
          </button>
        )}
      </div>

      <div className="diff-file-strip" role="list" aria-label="变更文件列表">
        {files.map((file) => {
          const commentCount = inlineComments.filter((c) => c.filePath === file.path).length
          const active = selectedPath === file.path
          return (
            <button
              key={file.path} type="button" className={`diff-file-btn mono ${active ? 'active' : ''}`}
              onClick={() => setSelectedPath(active ? null : file.path)} title={file.path}
            >
              <span className="diff-file-name">
                <span className={`deliverables-badge ${file.status === 'renamed' ? 'modified' : file.status}`}>
                  {STATUS_BADGE[file.status]}
                </span>
                <span className="diff-file-path">{file.path}</span>
              </span>
              <span className="diff-file-stats tnum">
                {commentCount > 0 && <span className="inspector-badge">{commentCount}</span>}
                <span className="stat-add">+{file.added}</span>
                <span className="stat-del">-{file.removed}</span>
              </span>
            </button>
          )
        })}
      </div>

      <div className="diff-hunks-scroll">
        {visibleFiles.map((file) => (
          <article key={file.path} className="diff-file-card">
            <div className="diff-file-card-head mono">
              <span className="diff-file-path">{file.path}</span>
              <span className="diff-file-stats tnum">
                <span className="stat-add">+{file.added}</span>
                <span className="stat-del">-{file.removed}</span>
              </span>
            </div>
            {file.hunks.map((hunk, hIdx) => (
              <div key={`${file.path}-h${hIdx}`}>
                <div className="diff-hunk-head mono">{hunk.header}</div>
                {hunk.lines.map((line, lIdx) => {
                  const rowKey = `${file.path}:${hIdx}:${lIdx}`
                  const anchorLine = lineAnchorNumber(line)
                  const lineComments = inlineComments.filter(
                    (c) => c.filePath === file.path && lineMatchesComment(line, c.line),
                  )
                  const sig = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
                  return (
                    <div key={rowKey}>
                      <div className={`diff-line mono ${line.type}`}>
                        <button
                          type="button" className="diff-line-add-btn"
                          aria-label={`在第 ${anchorLine} 行添加批注`} title="添加行内批注"
                          onClick={() => { setComposerKey(composerKey === rowKey ? null : rowKey); setDraftBody('') }}
                        >
                          <Plus size={12} />
                        </button>
                        <span className="diff-ln tnum">{line.oldLine ?? ''}</span>
                        <span className="diff-ln tnum">{line.newLine ?? ''}</span>
                        <span className="diff-sig">{sig}</span>
                        <span className="diff-code">{line.content || ' '}</span>
                      </div>
                      {lineComments.map((c) => (
                        <div key={c.id} className="diff-comment-chip" data-testid="diff-comment-chip">
                          <div className="diff-comment-body">
                            <span className="diff-comment-loc mono">
                              <MessageSquarePlus size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />L{c.line}
                            </span>
                            <span>{c.body}</span>
                          </div>
                          <button type="button" className="icon-btn icon-btn-sm" aria-label="删除行内批注" onClick={() => onRemoveComment(c.id)}>
                            <X size={12} />
                          </button>
                        </div>
                      ))}
                      {composerKey === rowKey && (
                        <div className="diff-comment-box" data-testid="diff-comment-composer">
                          <textarea
                            className="diff-comment-input" autoFocus value={draftBody}
                            onChange={(e) => setDraftBody(e.target.value)}
                            onKeyDown={(e) => handleInputKey(e, file.path, anchorLine)}
                            placeholder={`添加行内批注 (${file.path}:${anchorLine})，Enter 保存…`}
                          />
                          <div className="diff-comment-actions">
                            <button type="button" className="btn-secondary" style={{ height: 24, padding: '0 8px', fontSize: 11.5 }} onClick={() => { setComposerKey(null); setDraftBody('') }}>取消</button>
                            <button type="button" className="btn-primary" style={{ height: 24, padding: '0 9px', fontSize: 11.5 }} disabled={!draftBody.trim()} onClick={() => submitComment(file.path, anchorLine)}>添加批注</button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
          </article>
        ))}
      </div>
    </div>
  )
}
