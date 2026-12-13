import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { useMetisBridge } from './bridge/context'
import type { ComposerAttachment, DesktopSnapshot, HostNode, InlineDiffComment, PrimaryTab, ThemeMode, ThemePreference } from './bridge/types'
import type { DiffCommentPayload } from './bridge/types-session'
import { ChordHint } from './components/ChordHint'
import { CommandPalette } from './components/CommandPalette'
import { ConversationPane, type FocusedMessageTarget } from './components/ConversationPane'
import { GlobalStatusBar } from './components/GlobalStatusBar'
import { InspectorPane, type AvailableTurn, type FocusedDiffTarget, type FocusedFileTarget, type InspectorTab } from './components/InspectorPane'
import { RemoteDirModal } from './components/RemoteDirModal'
import { installSelectionEnvironment } from './components/selection-utils'
import { SettingsModal, type SettingsTab } from './components/SettingsModal'
import { ShortcutSheet } from './components/ShortcutSheet'
import { Sidebar } from './components/Sidebar'
import { TerminalDock } from './components/TerminalDock'
import { TopBar } from './components/TopBar'
import { WorkView } from './components/WorkView'
import { KeyboardProvider, useKeyboard } from './keyboard/context'
import type { ApprovalRiskLevel, FocusRegionId } from './keyboard/types'
import { pickNextAttentionSessionId, useDesktopCommands, useSyncFocusRegions } from './useDesktopCommands'
import './styles/workbench-panels.css'

interface ShellProps {
  snapshot: DesktopSnapshot; cmdOpen: boolean; setCmdOpen: (next: boolean | ((v: boolean) => boolean)) => void
  settingsOpen: boolean; setSettingsOpen: (next: boolean | ((v: boolean) => boolean)) => void
  settingsTarget: { tab: SettingsTab; provider?: string }; setSettingsTarget: (target: { tab: SettingsTab; provider?: string }) => void
  composerRef: MutableRefObject<HTMLTextAreaElement | null>
}

function DesktopWorkspace({
  snapshot, cmdOpen, setCmdOpen, settingsOpen, setSettingsOpen, settingsTarget, setSettingsTarget, composerRef,
}: ShellProps) {
  const { bridge, theme, setTheme } = useMetisBridge()
  const kb = useKeyboard()
  const [primaryTab, setPrimaryTab] = useState<PrimaryTab>('sessions'); const [sidebarOpen, setSidebarOpen] = useState(true)
  const [diffOpen, setDiffOpen] = useState(false); const [inspectorMounted, setInspectorMounted] = useState(false); const [inspectorTab, setInspectorTab] = useState<InspectorTab>('diff')
  const [inspectorFull, setInspectorFull] = useState(false)
  const [focusedFileTarget, setFocusedFileTarget] = useState<FocusedFileTarget | null>(null)
  const [focusedDiffTarget, setFocusedDiffTarget] = useState<FocusedDiffTarget | null>(null)
  const [focusedMessageTarget, setFocusedMessageTarget] = useState<FocusedMessageTarget | null>(null)
  const [comments, setComments] = useState<InlineDiffComment[]>([])
  const [incomingAttachment, setIncomingAttachment] = useState<{ item: ComposerAttachment; nonce: number } | null>(null)
  const [terminalOpen, setTerminalOpen] = useState(false); const [terminalMounted, setTerminalMounted] = useState(false); const [remoteDirHost, setRemoteDirHost] = useState<HostNode | null>(null)
  const commentSeqRef = useRef(0)
  const attachmentSeqRef = useRef(0)
  const jumpSeqRef = useRef(0)

  useEffect(() => { if (diffOpen) setInspectorMounted(true) }, [diffOpen])
  useEffect(() => { if (terminalOpen) setTerminalMounted(true) }, [terminalOpen])

  useEffect(() => {
    setFocusedFileTarget(null)
    setFocusedDiffTarget(null)
    setFocusedMessageTarget(null)
    setComments([])
    setIncomingAttachment(null)
  }, [snapshot.activeSessionId])

  const hiddenSet = useMemo(() => new Set(snapshot.hiddenHostIds), [snapshot.hiddenHostIds])
  const visibleHosts = useMemo(() => snapshot.hosts.filter((h) => !hiddenSet.has(h.id) && h.lifecycle !== 'hidden'), [snapshot.hosts, hiddenSet])
  const activeSession = snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ?? null
  const fallbackHost = visibleHosts.find((h) => h.status === 'online') ?? visibleHosts[0] ?? snapshot.hosts[0] ?? null
  const activeNodeId = activeSession?.hostId ?? fallbackHost?.id ?? ''
  const activeHost = snapshot.hosts.find((h) => h.id === activeNodeId) ?? fallbackHost
  const activeHostName = activeSession?.hostName ?? activeHost?.name ?? '本机'
  const activeWorkspaceId = activeSession?.project ?? activeHost?.projects[0] ?? ''
  const activeCwd = activeSession?.cwd ?? (activeWorkspaceId ? `~/${activeWorkspaceId}` : '~')
  const availableTurns = useMemo<AvailableTurn[]>(() => {
    if (!activeSession) return []
    const byTurn = new Map<number, AvailableTurn>()
    const seenSeqs = new Set<number>()
    if (activeSession.turnChanges) {
      for (const entry of activeSession.turnChanges) {
        if (typeof entry.seq === 'number' && typeof entry.turn === 'number') {
          byTurn.set(entry.turn, { seq: entry.seq, turn: entry.turn })
          seenSeqs.add(entry.seq)
        }
      }
    }
    const sessionMsgs = snapshot.messagesBySession[activeSession.id] ?? []
    let runningTurn = 0
    for (const msg of sessionMsgs) {
      if (!msg.receipt && !msg.systemContext && msg.role === 'user') runningTurn += 1
      if (typeof msg.turnChangesSeq === 'number') {
        const turn = typeof msg.turnNumber === 'number' ? msg.turnNumber : (runningTurn > 0 ? runningTurn : 1)
        if (!byTurn.has(turn) && !seenSeqs.has(msg.turnChangesSeq)) {
          byTurn.set(turn, { seq: msg.turnChangesSeq, turn })
          seenSeqs.add(msg.turnChangesSeq)
        }
      }
    }
    return Array.from(byTurn.values()).sort((a, b) => a.turn - b.turn)
  }, [activeSession, snapshot.messagesBySession])

  const openSettings = useCallback((tab: SettingsTab = 'models', provider?: string) => {
    setCmdOpen(false); kb.setShortcutSheetOpen(false); setSettingsTarget({ tab, provider }); setSettingsOpen(true)
  }, [kb, setCmdOpen, setSettingsOpen, setSettingsTarget])
  const toggleSettings = useCallback(() => { if (settingsOpen) setSettingsOpen(false); else openSettings('models') }, [openSettings, setSettingsOpen, settingsOpen])
  const toggleCommandPalette = useCallback(() => { setSettingsOpen(false); kb.setShortcutSheetOpen(false); setCmdOpen((v) => !v) }, [kb, setCmdOpen, setSettingsOpen])
  const openShortcuts = useCallback(() => { setCmdOpen(false); setSettingsOpen(false); kb.setShortcutSheetOpen(true) }, [kb, setCmdOpen, setSettingsOpen])
  const toggleShortcutSheet = useCallback(() => { setCmdOpen(false); setSettingsOpen(false); kb.setShortcutSheetOpen(!kb.shortcutSheetOpen) }, [kb, setCmdOpen, setSettingsOpen])
  const selectAttentionSession = useCallback((id: string) => {
    setPrimaryTab('sessions'); void bridge.selectSession(id); kb.focusRegion('stream')
  }, [bridge, kb])
  const focusNextAttention = useCallback(() => {
    const id = pickNextAttentionSessionId(snapshot)
    if (id) selectAttentionSession(id)
  }, [selectAttentionSession, snapshot])

  useSyncFocusRegions(kb.activeRegion, [sidebarOpen, diffOpen, terminalOpen, primaryTab, snapshot.activeSessionId], composerRef)
  useDesktopCommands({
    bridge, snapshot, activeSession, activeNodeId, activeWorkspaceId, primaryTab,
    sidebarOpen, diffPanelOpen: diffOpen, terminalOpen, composerTextareaRef: composerRef,
    setPrimaryTab, setSidebarOpen, setDiffPanelOpen: setDiffOpen, setInspectorFullWidth: setInspectorFull,
    setTerminalOpen, toggleCommandPalette, openSettings, toggleSettings, toggleShortcutSheet, focusNextAttention,
  })

  const toggleDiff = () => setDiffOpen((open) => { if (open) setInspectorFull(false); return !open })
  const openDiffFile = useCallback((path: string, turnSeq?: number) => {
    jumpSeqRef.current += 1
    setFocusedDiffTarget({ path, turnSeq: turnSeq ?? null, nonce: jumpSeqRef.current })
    setInspectorTab('diff')
    setDiffOpen(true)
  }, [])
  const addComment = useCallback((c: Omit<InlineDiffComment, 'id'>) => {
    commentSeqRef.current += 1
    setComments((p) => [...p, { ...c, id: `cmt-${commentSeqRef.current}` }])
  }, [])
  const removeComment = useCallback((id: string) => {
    setComments((p) => p.filter((c) => c.id !== id))
  }, [])
  const handleJumpToAttachment = useCallback((att: ComposerAttachment, specificComment?: DiffCommentPayload) => {
    jumpSeqRef.current += 1
    const nonce = jumpSeqRef.current
    if (att.kind === 'quote' && att.sourceMessageId) {
      setPrimaryTab('sessions')
      setFocusedMessageTarget({ messageId: att.sourceMessageId, nonce })
      return
    }
    if ((att.kind === 'file_snippet' || att.kind === 'file') && att.filePath) {
      setDiffOpen(true)
      setInspectorTab('files')
      setFocusedFileTarget({
        path: att.filePath,
        startLine: att.startLine,
        endLine: att.endLine,
        nonce,
      })
      return
    }
    if (att.kind === 'diff_snippet' && att.filePath) {
      setDiffOpen(true)
      setInspectorTab('diff')
      setFocusedDiffTarget({
        path: att.filePath,
        line: att.startLine,
        turnSeq: null,
        nonce,
      })
      return
    }
    if (att.kind === 'diff_comments') {
      const target = specificComment ?? att.comments?.[0]
      if (target?.filePath) {
        setDiffOpen(true)
        setInspectorTab('diff')
        setFocusedDiffTarget({
          path: target.filePath,
          line: target.endLine ?? target.line,
          turnSeq: null,
          nonce,
        })
      }
    }
  }, [])
  const addComposerAttachment = useCallback((item: ComposerAttachment) => {
    attachmentSeqRef.current += 1
    setIncomingAttachment({ item, nonce: attachmentSeqRef.current })
    setPrimaryTab('sessions')
  }, [])
  const handleIncomingAttachmentConsumed = useCallback(() => {
    setIncomingAttachment(null)
  }, [])
  const sendComments = () => {
    if (comments.length === 0) return
    setInspectorFull(false)
    setPrimaryTab('sessions')
    requestAnimationFrame(() => kb.focusRegion('composer'))
  }
  const selectSession = (id: string) => { setPrimaryTab('sessions'); void bridge.selectSession(id) }
  const createSession = (hostId: string, project: string) => { setPrimaryTab('sessions'); void bridge.createSession(hostId, project) }
  const finishWorkspacePick = async (hostId: string, path?: string) => {
    const ok = await bridge.createWorkspace(hostId, path)
    if (!ok) return
    const next = await bridge.getSnapshot()
    const host = next.hosts.find((h) => h.id === hostId)
    const proj = host?.projects[host.projects.length - 1]
    if (proj && !next.sessions.some((s) => s.hostId === hostId && s.project === proj && !s.archived)) createSession(hostId, proj)
  }
  const pickProjectFolder = (hostId: string) => {
    const host = snapshot.hosts.find((h) => h.id === hostId)
    if (!host) return
    if (!host.isLocal) { setRemoteDirHost(host); return }
    void finishWorkspacePick(host.id)
  }
  const selectHost = (hostId: string) => {
    const hit = snapshot.sessions.find((s) => s.hostId === hostId && !s.archived)
    if (hit) { selectSession(hit.id); return }
    const host = snapshot.hosts.find((h) => h.id === hostId)
    if (host?.projects[0]) createSession(host.id, host.projects[0])
  }
  const applyThemePref = (pref: ThemePreference) => {
    const resolved: ThemeMode = pref === 'light' || pref === 'dark' ? pref : (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    setTheme(resolved); void bridge.setThemePreference(pref)
  }
  const toggleTheme = () => applyThemePref(theme === 'dark' ? 'light' : 'dark')
  const compactContext = () => { if (activeSession) void bridge.sendMessage(activeSession.id, '/compact', { mode: 'send' }) }

  return (
    <div className="metis-shell">
      <TopBar
        snapshot={snapshot} activeSession={activeSession} primaryTab={primaryTab}
        sidebarOpen={sidebarOpen} diffPanelOpen={diffOpen} terminalOpen={terminalOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)} onToggleDiffPanel={toggleDiff}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onOpenCommandPalette={() => { setSettingsOpen(false); kb.setShortcutSheetOpen(false); setCmdOpen(true) }}
        onSelectAttentionSession={selectAttentionSession}
      />
      <div className={`workspace-body ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
        {sidebarOpen && (
          <Sidebar
            snapshot={snapshot} primaryTab={primaryTab} onSelectTab={setPrimaryTab}
            onSelectSession={selectSession} onArchiveToggle={(id) => void bridge.toggleArchiveSession(id)}
            onPinToggle={(id) => void bridge.togglePinSession(id)} onCreateSession={createSession}
            onOpenSettings={() => openSettings('models')}
            cursorSessionId={kb.sidebarCursorId} onCursorChange={kb.setSidebarCursorId}
          />
        )}
        <div className="workbench-stage">
          <div className="workbench-upper">
            {primaryTab === 'work' ? <WorkView snapshot={snapshot} /> : (
              <ConversationPane
                snapshot={snapshot} session={activeSession} sidebarOpen={sidebarOpen}
                onRenameSession={(id, title) => void bridge.renameSession(id, title)}
                onArchiveToggle={(id) => void bridge.toggleArchiveSession(id)}
                onCreateSession={createSession} onPickProjectFolder={pickProjectFolder} onCompactContext={compactContext}
                onSendPrompt={(id, text, mode) => void bridge.sendPrompt(id, text, mode)}
                onStopRun={(id) => void bridge.stopSession(id)}
                onResolveApproval={(id, d, n) => void bridge.resolveApproval(id, d, n)}
                onAnswerQuestion={(id, a) => void bridge.answerQuestion(id, a)}
                onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
                onOpenDiffFile={openDiffFile} diffComments={comments} diffCommentsCount={comments.length}
                onClearDiffComments={() => setComments([])} onRemoveDiffComment={removeComment}
                focusedMessageTarget={focusedMessageTarget} onJumpToAttachment={handleJumpToAttachment}
                incomingAttachment={incomingAttachment} onIncomingAttachmentConsumed={handleIncomingAttachmentConsumed}
                composerTextareaRef={composerRef} onFocusComposer={() => kb.focusRegion('composer')}
                onOpenModelSettings={(provider) => openSettings('models', provider)}
                isRegionActive={kb.activeRegion === 'stream'}
              />
            )}
            {(inspectorMounted || diffOpen) && (
              <InspectorPane
                visible={diffOpen}
                nodeId={activeNodeId} workspaceId={activeWorkspaceId} sessionId={activeSession?.id} hostName={activeHostName}
                activeTab={inspectorTab} onChangeTab={setInspectorTab}
                focusedDiffTarget={focusedDiffTarget} focusedFileTarget={focusedFileTarget}
                availableTurns={availableTurns}
                inlineComments={comments} onAddComment={addComment}
                onRemoveComment={removeComment}
                onSendComments={sendComments} fullWidth={inspectorFull}
                onToggleFullWidth={() => setInspectorFull((v) => !v)}
                onAddAttachment={addComposerAttachment}
                onClose={() => { setDiffOpen(false); setInspectorFull(false) }}
              />
            )}
          </div>
          {(terminalMounted || terminalOpen) && (
            <TerminalDock key={activeNodeId || 'local'} nodeId={activeNodeId} hostName={activeHostName} sessionId={activeSession?.id} cwd={activeCwd} theme={theme} visible={terminalOpen} onClose={() => setTerminalOpen(false)} />
          )}
        </div>
      </div>
      <div data-testid="global-statusbar" style={{ flexShrink: 0 }}>
        <GlobalStatusBar
          hosts={visibleHosts} activeHost={activeHost} activeSession={activeSession}
          mcpServers={activeNodeId ? snapshot.mcpServersByNode[activeNodeId] : undefined}
          zoomFactor={snapshot.zoomFactor} theme={theme} themePreference={snapshot.themePreference}
          pendingChord={kb.pendingChord} escStopHint={kb.escStopHint}
          onSelectHost={selectHost} onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)}
          onOpenSettings={() => openSettings('hosts')}
          onResetZoom={() => void bridge.setZoomFactor(1)} onToggleTheme={toggleTheme}
          onSelectThemePreference={applyThemePref} onOpenShortcuts={openShortcuts}
        />
      </div>
      <CommandPalette
        open={cmdOpen} snapshot={snapshot} theme={theme} diffPanelOpen={diffOpen} terminalOpen={terminalOpen}
        onClose={() => setCmdOpen(false)} onSelectSession={selectSession} onCreateSession={createSession}
        onToggleDiffPanel={toggleDiff} onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onOpenSettings={() => openSettings('models')} onToggleTheme={toggleTheme} onOpenShortcuts={openShortcuts}
      />
      {settingsOpen && <SettingsModal snapshot={snapshot} theme={theme} onChangeTheme={setTheme} onReconnectHost={(hostId) => void bridge.reconnectHost(hostId)} onCopyPublicKey={() => bridge.copyPublicKey()} onClose={() => setSettingsOpen(false)} initialTab={settingsTarget.tab} initialProvider={settingsTarget.provider} initialNodeId={activeNodeId || undefined} />}
      {remoteDirHost && <RemoteDirModal nodeId={remoteDirHost.id} hostName={remoteDirHost.name} onSelectPath={(path) => finishWorkspacePick(remoteDirHost.id, path)} onClose={() => setRemoteDirHost(null)} />}
      <ShortcutSheet /><ChordHint />
    </div>
  )
}

export function App() {
  const { bridge, snapshot } = useMetisBridge()
  const [cmdOpen, setCmdOpen] = useState(false); const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTarget, setSettingsTarget] = useState<{ tab: SettingsTab; provider?: string }>({ tab: 'models' })
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const activeSession = snapshot?.sessions.find((s) => s.id === snapshot.activeSessionId) ?? null
  const activeApproval = snapshot?.pendingApproval?.sessionId === snapshot?.activeSessionId ? snapshot?.pendingApproval ?? null : null
  const activeQuestion = snapshot?.pendingQuestion?.sessionId === snapshot?.activeSessionId ? snapshot?.pendingQuestion ?? null : null
  const approvalRisk: ApprovalRiskLevel = activeApproval?.riskLevel === 'destructive' ? 'destructive' : activeApproval ? 'standard' : 'none'
  const closeOverlay = useCallback(() => { if (cmdOpen) setCmdOpen(false); else if (settingsOpen) setSettingsOpen(false) }, [cmdOpen, settingsOpen])
  const onFocusRegion = useCallback((region: FocusRegionId) => { if (region === 'composer') composerRef.current?.focus({ preventScroll: true }) }, [])

  useEffect(() => installSelectionEnvironment(), [])

  if (!snapshot) return <div className="metis-shell" style={{ alignItems: 'center', justifyContent: 'center' }}><span style={{ color: 'var(--metis-text-muted)' }}>正在初始化 Metis 工作台…</span></div>
  return (
    <KeyboardProvider hasOverlay={cmdOpen || settingsOpen} hasPendingApproval={Boolean(activeApproval)} approvalRisk={approvalRisk} hasPendingQuestion={Boolean(activeQuestion)} isStreaming={activeSession?.status === 'running'} onCloseOverlay={closeOverlay} onStopRun={() => { if (activeSession) void bridge.stopSession(activeSession.id) }} onFocusRegion={onFocusRegion}>
      <DesktopWorkspace snapshot={snapshot} cmdOpen={cmdOpen} setCmdOpen={setCmdOpen} settingsOpen={settingsOpen} setSettingsOpen={setSettingsOpen} settingsTarget={settingsTarget} setSettingsTarget={setSettingsTarget} composerRef={composerRef} />
    </KeyboardProvider>
  )
}
