import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertCircle, ArrowDown, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, FileText, FolderPlus, GitFork, HelpCircle, Pencil, Plus, RefreshCw, ShieldAlert, WifiOff } from 'lucide-react'
import { useMetisBridge } from '../bridge/context'
import type { AuditReceipt, ComposerAttachment, DesktopSnapshot, MessageItem, ReadingDensity, SendMessageOptions, SessionItem, WorkspaceFileNode } from '../bridge/types'
import { AssistantBlocks, SystemContextRow } from './AssistantBlocks'
import { BottomDock } from './BottomDock'
import { DeliverablesCard } from './DeliverablesCard'
import { FloatingComposer, type ComposerDraftOverride, type ComposerTextareaRef } from './FloatingComposer'
import { ThreadHeader } from './ThreadHeader'
import '../styles/stream.css'

interface ConversationPaneProps {
  snapshot: DesktopSnapshot; session: SessionItem | null; sidebarOpen: boolean
  onRenameSession: (id: string, title: string) => void; onArchiveToggle: (id: string) => void
  onCreateSession: (hostId: string, project: string) => void; onPickProjectFolder?: (hostId: string) => void; onCompactContext?: () => void
  onSendPrompt: (id: string, text: string, mode: 'send' | 'queue' | 'steer') => void; onStopRun: (id: string) => void
  onResolveApproval: (id: string, decision: 'allow' | 'deny', redirectNote?: string) => void
  onAnswerQuestion: (id: string, answer: string) => void; onReconnectHost: (hostId: string) => void
  onOpenDiffFile?: (path: string) => void; diffCommentsCount?: number; onClearDiffComments?: () => void
  draftOverride?: ComposerDraftOverride | null; onDraftConsumed?: () => void
  composerTextareaRef?: ComposerTextareaRef; onFocusComposer?: () => void
  onOpenModelSettings?: (provider?: string) => void; isRegionActive?: boolean
}

const STARTER_PROMPTS = ['梳理当前工作区结构与核心入口', '检查最近改动并排查潜在回归', '运行测试并定位失败原因'] as const
const flattenFiles = (nodes: WorkspaceFileNode[]): string[] =>
  nodes.flatMap((n) => [...(n.kind === 'file' ? [n.path] : []), ...(n.children ? flattenFiles(n.children) : [])])
const formatElapsed = (ms: number): string => {
  const s = Math.max(0, ms)
  return s < 60_000 ? `${(s / 1000).toFixed(1)}s` : `${Math.floor(s / 60_000)}m ${Math.floor((s % 60_000) / 1000)}s`
}

function ElapsedTimer({ startedAt, initialElapsedMs }: { startedAt?: number; initialElapsedMs?: number }) {
  const fallbackStart = useRef(Date.now() - (initialElapsedMs ?? 0)), origin = startedAt ?? fallbackStart.current
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let timer: number | undefined
    const schedule = (cur: number) => { timer = window.setTimeout(() => { const next = Date.now(); setNow(next); schedule(next) }, cur - origin >= 60_000 ? 1000 : 100) }
    schedule(Date.now())
    return () => { if (timer !== undefined) window.clearTimeout(timer) }
  }, [origin])
  return <span className="tnum">{formatElapsed(now - origin)}</span>
}

function AssistantFooter({ msg, isActiveTurn, isLatestCompleted, onFork }: { msg: MessageItem; isActiveTurn: boolean; isLatestCompleted: boolean; onFork: () => void }) {
  const [copied, setCopied] = useState(false), copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current) }, [])
  const hasContent = Boolean(msg.content.trim()), elapsedStr = typeof msg.elapsedMs === 'number' && msg.elapsedMs > 0 ? formatElapsed(msg.elapsedMs) : ''
  const metaText = elapsedStr && msg.timestamp ? `${elapsedStr} · ${msg.timestamp}` : (elapsedStr || msg.timestamp)
  const handleCopy = () => {
    void navigator.clipboard?.writeText(msg.content).catch(() => {})
    setCopied(true); if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
  }
  return (
    <footer className="msg-assistant-footer">
      <div className={`msg-footer-meta ${isActiveTurn ? 'msg-footer-running' : ''}`}>
        {isActiveTurn ? <><span className="status-dot dot-working msg-footer-dot" aria-hidden="true" /><ElapsedTimer startedAt={msg.startedAt} initialElapsedMs={msg.elapsedMs} /></> : metaText ? <span className="tnum">{metaText}</span> : null}
      </div>
      {hasContent && (
        <div className={`msg-hover-bar ${isLatestCompleted ? 'pinned' : ''}`}>
          <button type="button" className={`msg-action-btn ${copied ? 'copied' : ''}`} onClick={handleCopy} aria-label="复制回复">{copied ? <Check size={11} /> : <Copy size={11} />}<span>{copied ? '已复制' : '复制'}</span></button>
          {!isActiveTurn && <button type="button" className="msg-action-btn" onClick={onFork}><GitFork size={11} /><span>从此 Fork</span></button>}
        </div>
      )}
    </footer>
  )
}

function ReceiptCard({ receipt, timestamp, density = 'standard' }: { receipt: AuditReceipt; timestamp: string; density?: ReadingDensity }) {
  const denied = receipt.decision.includes('deny') || receipt.decision.includes('拒绝'), isQ = receipt.kind === 'question'
  const isCompact = density === 'compact'
  const [expanded, setExpanded] = useState(!isCompact || denied)
  useEffect(() => { setExpanded(density !== 'compact' || denied) }, [density, denied])
  const label = isQ ? `回复：${receipt.decision}` : denied ? '已拒绝' : receipt.decision.includes('allow_session') || receipt.decision.includes('本会话') ? '本会话允许' : '单次允许'
  const badge = <span className="receipt-badge">{isQ ? <HelpCircle size={13} style={{ color: 'var(--metis-accent)' }} /> : denied ? <ShieldAlert size={13} style={{ color: 'var(--metis-status-danger)' }} /> : <CheckCircle2 size={13} style={{ color: 'var(--metis-status-online)' }} />}<span>{label}</span></span>
  const stamp = <span className="dock-stamp mono">{receipt.hostLabel}{receipt.cwd ? ` · ${receipt.cwd}` : ''} · {timestamp}</span>
  const canToggle = isCompact && Boolean(receipt.detail) && !denied
  return (
    <div className={`receipt-card ${isQ ? 'question' : denied ? 'deny' : 'allow'} ${isCompact ? 'compact' : ''}`} data-testid="audit-receipt">
      {canToggle ? (
        <button type="button" className="receipt-top receipt-top-btn" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {badge}
          <span className="receipt-compact-right">
            {stamp}
            {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </span>
        </button>
      ) : (
        <div className="receipt-top">{badge}{stamp}</div>
      )}
      {receipt.detail && (!canToggle || expanded) && <div className="receipt-detail mono">{receipt.detail}</div>}
    </div>
  )
}

export function ConversationPane({
  snapshot, session, sidebarOpen, onRenameSession, onArchiveToggle, onCreateSession, onPickProjectFolder, onCompactContext,
  onSendPrompt, onStopRun, onResolveApproval, onAnswerQuestion, onReconnectHost, onOpenDiffFile, diffCommentsCount,
  onClearDiffComments, draftOverride, onDraftConsumed, composerTextareaRef, onFocusComposer, onOpenModelSettings, isRegionActive,
}: ConversationPaneProps) {
  const { bridge } = useMetisBridge()
  const [densityOverride, setDensityOverride] = useState<ReadingDensity | null>(null)
  const density: ReadingDensity = densityOverride ?? snapshot.defaultDensity ?? 'standard'
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [localDraft, setLocalDraft] = useState<ComposerDraftOverride | null>(null), [workspaceFiles, setWorkspaceFiles] = useState<string[]>([])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const columnRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const programmaticScrollUntilRef = useRef(0)
  const msgRefs = useRef<Record<string, HTMLElement | null>>({})

  const sessionId = session?.id ?? null
  const sessionMessages = sessionId ? (snapshot.messagesBySession[sessionId] ?? []) : []
  const hasMessages = sessionMessages.length > 0
  const lastSessionMsg = sessionMessages[sessionMessages.length - 1]
  const scrollSignal = `${sessionMessages.length}:${lastSessionMsg?.id ?? ''}:${lastSessionMsg?.content.length ?? 0}:${lastSessionMsg?.thinking?.length ?? 0}:${lastSessionMsg?.blocks?.length ?? 0}:${lastSessionMsg?.toolCalls?.length ?? 0}`

  const snapToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    programmaticScrollUntilRef.current = performance.now() + 80
    el.scrollTop = el.scrollHeight
    setShowJumpBottom(false)
  }, [])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    if (performance.now() < programmaticScrollUntilRef.current) {
      if (dist <= 48) {
        stickToBottomRef.current = true
        setShowJumpBottom(false)
      }
      return
    }
    stickToBottomRef.current = dist <= 48
    setShowJumpBottom(dist > 120)
  }, [])

  const handleJumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    programmaticScrollUntilRef.current = performance.now() + 500
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  useEffect(() => { setDensityOverride(null) }, [snapshot.defaultDensity, sessionId])

  useLayoutEffect(() => {
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    snapToBottom()
  }, [sessionId, snapToBottom])

  useLayoutEffect(() => {
    if (stickToBottomRef.current) {
      snapToBottom()
    } else {
      const el = scrollRef.current
      if (el) setShowJumpBottom(el.scrollHeight - el.scrollTop - el.clientHeight > 120)
    }
  }, [sessionId, scrollSignal, snapToBottom])

  useEffect(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl || typeof ResizeObserver === 'undefined') return
    const onResize = () => {
      if (stickToBottomRef.current) {
        snapToBottom()
      } else {
        const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight
        setShowJumpBottom(dist > 120)
      }
    }
    const observer = new ResizeObserver(onResize)
    observer.observe(scrollEl)
    const colEl = columnRef.current
    if (colEl) observer.observe(colEl)
    return () => observer.disconnect()
  }, [sessionId, hasMessages, snapToBottom])

  useEffect(() => {
    if (!session) return
    let alive = true
    void bridge.getWorkspaceFiles(session.hostId, '', session.id).then((nodes) => { if (alive) setWorkspaceFiles(flattenFiles(nodes)) })
    return () => { alive = false }
  }, [bridge, session?.hostId, session?.id])

  if (!session) {
    const defaultHost = snapshot.hosts.find((h) => h.status === 'online') ?? snapshot.hosts[0], defaultProj = defaultHost?.projects[0] ?? '', needsProject = Boolean(defaultHost && defaultHost.projects.length === 0)
    return (
      <section className="main-pane" data-testid="main-pane" data-region-active={isRegionActive ? 'true' : undefined}>
        <div className="empty-state">
          <div style={{ fontSize: 16, fontWeight: 600 }}>{needsProject ? '选择项目文件夹' : '新会话'}</div>
          <div style={{ maxWidth: 380, color: 'var(--metis-text-secondary)', fontSize: 13 }}>{needsProject ? `请先在 ${defaultHost?.name ?? '本机'} 选择一个项目文件夹作为工作区，随后即可直接开始会话。` : '在本机或远程节点启动持久会话，随时在多端接力协作。'}</div>
          {needsProject && defaultHost
            ? <button type="button" className="btn-primary" onClick={() => { if (onPickProjectFolder) onPickProjectFolder(defaultHost.id); else void bridge.createWorkspace(defaultHost.id) }}><FolderPlus size={14} /><span>选择项目文件夹开始</span></button>
            : <button type="button" className="btn-primary" disabled={!defaultHost || !defaultProj} onClick={() => { if (defaultHost && defaultProj) onCreateSession(defaultHost.id, defaultProj) }}><Plus size={14} /><span>{defaultProj ? `在 ${defaultHost?.name ?? '本机'} / ${defaultProj} 新建会话` : '等待节点就绪…'}</span></button>}
        </div>
      </section>
    )
  }

  const hostOffline = snapshot.hosts.find((h) => h.id === session.hostId)?.status === 'offline', messages = snapshot.messagesBySession[session.id] ?? []
  const approval = snapshot.pendingApproval?.sessionId === session.id ? snapshot.pendingApproval : null, question = snapshot.pendingQuestion?.sessionId === session.id ? snapshot.pendingQuestion : null
  const streamGap = density === 'compact' ? 8 : density === 'detailed' ? 26 : 20, nodeModels = snapshot.modelCatalogByNode[session.hostId] ?? [], nodeProviders = snapshot.providersByNode[session.hostId] ?? []
  const userTurns = messages.filter((msg) => msg.role === 'user' && !msg.systemContext && !msg.receipt)
  const lastCompletedId = (() => { for (let i = messages.length - 1; i >= 0; i--) { const m = messages[i]; if (!m || m.role !== 'assistant' || m.receipt || m.systemContext || m.streaming || (session.status === 'running' && i === messages.length - 1)) continue; return m.id } return null })()
  const handleExportMarkdown = (id: string) => {
    const md = bridge.exportMarkdown(id); if (!md) return
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = `${id}.md`; a.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const handleSend = (text: string, mode: 'send' | 'queue' | 'steer', opts?: SendMessageOptions) => {
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    snapToBottom()
    if (opts && (opts.attachments?.length || opts.model || opts.permissionPreset || opts.effort)) { void bridge.sendMessage(session.id, text, opts); return }
    onSendPrompt(session.id, text, mode)
  }
  const handleEditAndFork = (prevSeq: number, content: string, attachments?: ComposerAttachment[]) => {
    void bridge.forkSession(session.id, { atSeq: prevSeq, prefillDraft: content }).then(() => setLocalDraft({ text: content, attachments, nonce: Date.now() }))
  }

  return (
    <section className="main-pane" data-testid="main-pane" data-region-active={isRegionActive ? 'true' : undefined}>
      <ThreadHeader session={session} sidebarOpen={sidebarOpen} density={density} onChangeDensity={setDensityOverride} onRenameSession={onRenameSession} onArchiveToggle={onArchiveToggle} onExportMarkdown={handleExportMarkdown} />
      {hostOffline && (
        <div className="offline-banner" data-testid="offline-banner">
          <span className="composer-inline"><WifiOff size={14} style={{ color: 'var(--metis-status-degraded)' }} /><span><strong className="mono">{session.hostName}</strong> 已离线 · 只读浏览</span></span>
          <button type="button" className="btn-secondary" style={{ height: 26, fontSize: 12 }} onClick={() => onReconnectHost(session.hostId)}><RefreshCw size={12} /><span>重试连接</span></button>
        </div>
      )}
      <div className="thread-stage" data-density={density}>
        <div
          className="thread-scroll"
          ref={scrollRef}
          onScroll={handleScroll}
          onWheel={() => { programmaticScrollUntilRef.current = 0 }}
          onTouchStart={() => { programmaticScrollUntilRef.current = 0 }}
        >
          {messages.length === 0 ? (
            <div className="session-empty-canvas" data-testid="session-empty-canvas">
              <div className="session-empty-title">开始对话</div>
              <div className="session-empty-sub mono">{session.project} · {session.branch}</div>
              {!hostOffline && <div className="session-empty-prompts">{STARTER_PROMPTS.map((p) => <button key={p} type="button" className="session-prompt-chip" onClick={() => setLocalDraft({ text: p, nonce: Date.now() })}>{p}</button>)}</div>}
            </div>
          ) : (
            <div className="thread-column" ref={columnRef} style={density === 'compact' ? undefined : { gap: streamGap }}>
              {messages.map((msg, idx) => {
                const prevSeq = idx > 0 ? (messages[idx - 1]?.seq ?? 0) : 0
                if (msg.receipt) return <div key={msg.renderKey ?? msg.id} ref={(el) => { msgRefs.current[msg.id] = el }}><ReceiptCard receipt={msg.receipt} timestamp={msg.timestamp} density={density} /></div>
                if (msg.systemContext) {
                  return <div key={msg.renderKey ?? msg.id} ref={(el) => { msgRefs.current[msg.id] = el }}><SystemContextRow note={msg.systemContext} density={density} /></div>
                }
                if (msg.role === 'user') return (
                  <div key={msg.renderKey ?? msg.id} className="msg-user-wrap" ref={(el) => { msgRefs.current[msg.id] = el }}>
                    <div className="msg-user-box">
                      <div className="msg-user-card">
                        {msg.attachments && msg.attachments.length > 0 && <div className="msg-user-atts">{msg.attachments.map((att) => <span key={att.id} className="composer-att-chip mono"><FileText size={11} /><span>{att.label}</span></span>)}</div>}
                        <div>{msg.content}</div>
                      </div>
                      <div className="msg-hover-bar"><button type="button" className="msg-action-btn" onClick={() => handleEditAndFork(prevSeq, msg.content, msg.attachments)}><Pencil size={11} /><span>编辑并 Fork</span></button></div>
                    </div>
                  </div>
                )
                const isActiveTurn = Boolean(msg.streaming || (session.status === 'running' && idx === messages.length - 1))
                return (
                  <article key={msg.renderKey ?? msg.id} className="msg-assistant" ref={(el) => { msgRefs.current[msg.id] = el }}>
                    <AssistantBlocks msg={msg} density={density} />
                    {msg.codeSnippet && !msg.content.includes('```') && <pre className="msg-code mono">{msg.codeSnippet}</pre>}
                    {msg.deliverables && <DeliverablesCard deliverables={msg.deliverables} density={density} onOpenDiffFile={onOpenDiffFile} />}
                    <AssistantFooter msg={msg} isActiveTurn={isActiveTurn} isLatestCompleted={msg.id === lastCompletedId} onFork={() => void bridge.forkSession(session.id, { atSeq: msg.seq })} />
                  </article>
                )
              })}
            </div>
          )}
        </div>
        {userTurns.length > 1 && (
          <nav className="turn-rail" aria-label="轮次定位轨">
            {userTurns.map((msg, idx) => {
              const preview = msg.content.trim().slice(0, 28) || (msg.attachments?.length ? '附件消息' : '消息')
              return (
                <button
                  key={msg.id}
                  type="button"
                  className="turn-tick user"
                  onClick={() => msgRefs.current[msg.id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                  aria-label={`跳转到 #${idx + 1}`}
                >
                  <span className="turn-tick-tip">#{idx + 1} {preview}</span>
                </button>
              )
            })}
          </nav>
        )}
        {showJumpBottom && <button type="button" className="jump-bottom-btn" onClick={handleJumpToBottom} aria-label="回到底部"><ArrowDown size={13} /><span>回到底部</span></button>}
      </div>
      <div className="composer-dock-wrap">
        {snapshot.lastError && (
          <div className="composer-inner" style={{ marginBottom: 7 }}>
            <div className="composer-error-bar" role="alert" data-testid="composer-error-bar">
              <span className="composer-inline"><AlertCircle size={13} style={{ color: 'var(--metis-status-danger)', flexShrink: 0 }} /><span>{snapshot.lastError}</span></span>
              <span className="composer-error-actions">
                <button type="button" className="btn-secondary" onClick={() => { bridge.dismissError(); void bridge.refreshLiveState() }}>重试</button>
                <button type="button" className="btn-secondary" onClick={() => bridge.dismissError()}>关闭</button>
              </span>
            </div>
          </div>
        )}
        {approval || question ? <div className="composer-inner"><BottomDock approval={approval} question={question} onResolveApproval={onResolveApproval} onAnswerQuestion={onAnswerQuestion} onRespondApproval={(id, d, n) => void bridge.respondApproval(id, d, n)} onRespondQuestion={(id, a) => void bridge.respondQuestion(id, a)} /></div> : (
          <FloatingComposer
            session={session} disabled={Boolean(hostOffline)} isLiveMode={snapshot.isLiveMode} onSend={handleSend} onStop={() => onStopRun(session.id)}
            draftOverride={draftOverride ?? localDraft} onDraftConsumed={() => { setLocalDraft(null); onDraftConsumed?.() }}
            diffCommentsCount={diffCommentsCount} onClearDiffComments={onClearDiffComments} workspaceFiles={workspaceFiles}
            textareaRef={composerTextareaRef} onFocusComposer={onFocusComposer} onOpenModelSettings={onOpenModelSettings} onCompactContext={onCompactContext}
            activeModels={nodeModels} configurableProviders={nodeProviders} effortByModel={snapshot.effortByModel}
            activeProvider={session.provider ?? snapshot.activeProvider} onSelectModel={(p, m, eff) => void bridge.selectModel(session.hostId, p, m, eff, session.id)}
          />
        )}
      </div>
    </section>
  )
}
