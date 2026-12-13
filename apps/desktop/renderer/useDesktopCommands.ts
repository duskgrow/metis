import { useEffect, useRef, type MutableRefObject } from 'react'
import type { DesktopSnapshot, ModelCatalogEntry, PrimaryTab, RendererBridge, SessionItem } from './bridge/types'
import type { SettingsTab } from './components/SettingsModal'
import { useKeyboard, type KeyboardContextValue } from './keyboard/context'
import type { CommandDefinition, FocusRegionId } from './keyboard/types'

const OFF_EFFORT_SET = new Set(['off', 'false', 'none', 'disabled'])

export interface DesktopCommandBindings {
  bridge: RendererBridge
  snapshot: DesktopSnapshot
  activeSession: SessionItem | null
  activeNodeId: string
  activeWorkspaceId: string
  primaryTab: PrimaryTab
  sidebarOpen: boolean
  diffPanelOpen: boolean
  terminalOpen: boolean
  composerTextareaRef: MutableRefObject<HTMLTextAreaElement | null>
  setPrimaryTab: (tab: PrimaryTab) => void
  setSidebarOpen: (next: boolean | ((v: boolean) => boolean)) => void
  setDiffPanelOpen: (next: boolean | ((v: boolean) => boolean)) => void
  setInspectorFullWidth: (next: boolean) => void
  setTerminalOpen: (next: boolean | ((v: boolean) => boolean)) => void
  toggleCommandPalette: () => void
  openSettings: (tab?: SettingsTab, provider?: string) => void
  toggleSettings: () => void
  toggleShortcutSheet: () => void
  focusNextAttention: () => void
}

export function pickNextAttentionSessionId(snapshot: DesktopSnapshot): string | null {
  const ids: string[] = []
  const push = (id?: string | null) => { if (id && !ids.includes(id)) ids.push(id) }
  push(snapshot.pendingApproval?.sessionId)
  push(snapshot.pendingQuestion?.sessionId)
  for (const s of snapshot.sessions) {
    if (!s.archived && (s.status === 'approval' || s.status === 'question')) push(s.id)
  }
  if (ids.length === 0) return snapshot.sessions.find((s) => !s.archived && s.status === 'running')?.id ?? null
  const curIdx = snapshot.activeSessionId ? ids.indexOf(snapshot.activeSessionId) : -1
  return ids[(curIdx + 1) % ids.length] ?? ids[0] ?? null
}

function cycleActiveEffort(snapshot: DesktopSnapshot, session: SessionItem | null, bridge: RendererBridge): void {
  if (!session) return
  const models = snapshot.modelCatalogByNode[session.hostId] ?? []
  const entry: ModelCatalogEntry | undefined =
    models.find((m) => m.id === session.model && (!session.provider || m.provider === session.provider))
    ?? models.find((m) => m.id === session.model) ?? models.find((m) => m.configured) ?? models[0]
  if (!entry || entry.reasoning.kind === 'none') return
  const raw = snapshot.effortByModel[`${entry.provider}/${entry.id}`] ?? session.effort
  if (entry.reasoning.kind === 'toggle') {
    const isOn = !raw ? entry.reasoning.defaultEnabled : !OFF_EFFORT_SET.has(raw.toLowerCase())
    void bridge.selectModel(session.hostId, entry.provider, entry.id, isOn ? 'off' : 'on', session.id)
    return
  }
  const { levels, defaultLevel } = entry.reasoning
  if (levels.length === 0) return
  const curId = raw && levels.some((l) => l.id === raw) ? raw : defaultLevel
  const idx = curId !== undefined ? levels.findIndex((l) => l.id === curId) : -1
  const next = idx >= 0 ? levels[(idx + 1) % levels.length] : levels[0]
  if (next) void bridge.selectModel(session.hostId, entry.provider, entry.id, next.id, session.id)
}

export function useSyncFocusRegions(
  activeRegion: FocusRegionId,
  deps: readonly unknown[],
  composerTextareaRef: MutableRefObject<HTMLTextAreaElement | null>,
): void {
  useEffect(() => {
    const syncEl = (selector: string, region: FocusRegionId, manageActive: boolean) => {
      const el = document.querySelector<HTMLElement>(selector)
      if (!el) return
      if (!el.dataset.focusRegion) el.dataset.focusRegion = region
      if (!el.hasAttribute('tabindex') && region !== 'sidebar') el.tabIndex = -1
      if (manageActive) {
        if (activeRegion === region) el.dataset.regionActive = 'true'
        else delete el.dataset.regionActive
      }
    }
    syncEl('[data-testid="sidebar"]', 'sidebar', true)
    syncEl('[data-testid="main-pane"]', 'stream', false)
    syncEl('[data-testid="inspector-pane"]', 'inspector', true)
    syncEl('[data-testid="terminal-dock"]', 'terminal', true)
    if (composerTextareaRef.current) composerTextareaRef.current.dataset.focusRegion = 'composer'
  }, [activeRegion, composerTextareaRef, ...deps])
}

export function useDesktopCommands(bindings: DesktopCommandBindings): void {
  const kb = useKeyboard()
  const ref = useRef<DesktopCommandBindings & { kb: KeyboardContextValue }>({ ...bindings, kb })
  ref.current = { ...bindings, kb }

  useEffect(() => {
    const toggleInspector = (focusOnlyWhenOpen: boolean) => {
      const s = ref.current
      if (!s.diffPanelOpen) {
        s.setDiffPanelOpen(true)
        requestAnimationFrame(() => s.kb.focusRegion('inspector'))
      } else if (focusOnlyWhenOpen && s.kb.activeRegion !== 'inspector') {
        s.kb.focusRegion('inspector')
      } else {
        s.setDiffPanelOpen(false)
        s.setInspectorFullWidth(false)
        s.kb.focusRegion('stream')
      }
    }
    const toggleTerminal = (focusOnlyWhenOpen: boolean) => {
      const s = ref.current
      if (!s.terminalOpen) {
        s.setTerminalOpen(true)
        requestAnimationFrame(() => s.kb.focusRegion('terminal'))
      } else if (focusOnlyWhenOpen && s.kb.activeRegion !== 'terminal') {
        s.kb.focusRegion('terminal')
      } else {
        s.setTerminalOpen(false)
        s.kb.focusRegion('stream')
      }
    }
    const focusComposer = () => {
      const s = ref.current
      s.setPrimaryTab('sessions')
      s.kb.focusRegion('composer')
      if (s.composerTextareaRef.current) s.composerTextareaRef.current.focus()
      else requestAnimationFrame(() => s.composerTextareaRef.current?.focus())
    }
    const stepZoom = (delta: number) => {
      const s = ref.current
      const next = Math.min(2, Math.max(0.75, Math.round((s.snapshot.zoomFactor + delta) * 100) / 100))
      void s.bridge.setZoomFactor(next)
    }

    const cmds: CommandDefinition[] = [
      { id: 'app.command-palette', title: '打开命令面板', category: '导航', defaultBindings: ['mod+k', 'mod+shift+p'], inputSafe: true, run: () => ref.current.toggleCommandPalette() },
      { id: 'view.shortcuts-toggle', title: '切换快捷键', category: '视图', defaultBindings: ['mod+/'], inputSafe: true, run: () => ref.current.toggleShortcutSheet() },
      { id: 'app.settings', title: '打开设置', category: '视图', defaultBindings: ['mod+,'], inputSafe: true, run: () => ref.current.toggleSettings() },
      {
        id: 'nav.focus-sidebar', title: '聚焦侧边栏', category: '导航', defaultBindings: ['mod+1'], inputSafe: true, regions: ['sidebar'],
        run: () => {
          const s = ref.current
          if (!s.kb.sidebarCursorId && s.snapshot.activeSessionId) s.kb.setSidebarCursorId(s.snapshot.activeSessionId)
          if (!s.sidebarOpen) { s.setSidebarOpen(true); requestAnimationFrame(() => s.kb.focusRegion('sidebar')); return }
          s.kb.toggleFocus('sidebar', 'stream')
        },
      },
      {
        id: 'nav.focus-stream', title: '聚焦对话流 / 输入框', category: '导航', defaultBindings: ['mod+2'], inputSafe: true, regions: ['stream', 'composer'],
        run: () => {
          const s = ref.current
          s.setPrimaryTab('sessions')
          if (s.kb.activeRegion === 'stream' && s.composerTextareaRef.current) focusComposer()
          else s.kb.focusRegion('stream')
        },
      },
      { id: 'nav.toggle-inspector', title: '切换 / 聚焦 Diff 审阅面板', category: '审阅', defaultBindings: ['mod+3'], inputSafe: true, regions: ['inspector'], run: () => toggleInspector(true) },
      { id: 'nav.toggle-terminal', title: '切换 / 聚焦终端', category: '视图', defaultBindings: ['mod+4', 'ctrl+`'], inputSafe: true, terminalSafe: true, regions: ['terminal'], run: () => toggleTerminal(true) },
      { id: 'view.toggle-sidebar', title: '折叠 / 展开侧边栏', category: '视图', defaultBindings: ['mod+b'], inputSafe: true, run: () => ref.current.setSidebarOpen((v) => !v) },
      {
        id: 'session.new', title: '新建会话', category: '会话', defaultBindings: ['mod+n'], inputSafe: true,
        run: () => {
          const s = ref.current
          if (!s.activeNodeId) return
          s.setPrimaryTab('sessions')
          void s.bridge.createSession(s.activeNodeId, s.activeWorkspaceId)
        },
      },
      { id: 'approval.next', title: '跳转到下一个待处理', category: '审批', defaultBindings: ['mod+shift+a'], inputSafe: true, run: () => ref.current.focusNextAttention() },
      { id: 'input.cycle-effort', title: '切换推理强度', category: '输入', defaultBindings: ['mod+shift+e'], inputSafe: true, run: () => cycleActiveEffort(ref.current.snapshot, ref.current.activeSession, ref.current.bridge) },
      {
        id: 'input.quote-selection',
        title: '引用选中内容 / 中断当前运行',
        category: '输入',
        defaultBindings: ['mod+.'],
        inputSafe: true,
        regions: ['stream', 'inspector'],
        run: () => {
          const quoteEvent = new CustomEvent('metis:quote-selection', { cancelable: true })
          window.dispatchEvent(quoteEvent)
          if (quoteEvent.defaultPrevented) return
          const s = ref.current
          if (s.activeSession?.status === 'running') {
            void s.bridge.stopSession(s.activeSession.id)
            return
          }
          focusComposer()
        },
      },
      { id: 'input.focus-composer', title: '聚焦输入框', category: '输入', defaultBindings: ['i'], when: (ctx) => !ctx.hasOverlay && !ctx.isTextInput, regions: ['stream', 'composer'], run: focusComposer },
      { id: 'chord.sessions', title: '前往会话视图', category: '导航', defaultBindings: ['g s'], when: (ctx) => !ctx.hasOverlay, run: () => { ref.current.setPrimaryTab('sessions'); ref.current.kb.focusRegion('stream') } },
      { id: 'chord.work', title: '前往 Work 视图', category: '导航', defaultBindings: ['g w'], when: (ctx) => !ctx.hasOverlay, run: () => ref.current.setPrimaryTab('work') },
      { id: 'chord.approval', title: '跳转到下一个待处理', category: '审批', defaultBindings: ['g a'], when: (ctx) => !ctx.hasOverlay, run: () => ref.current.focusNextAttention() },
      { id: 'chord.diff', title: '切换 Diff / 文件面板', category: '审阅', defaultBindings: ['g d'], when: (ctx) => !ctx.hasOverlay, run: () => toggleInspector(false) },
      { id: 'chord.terminal', title: '切换底部终端', category: '视图', defaultBindings: ['g t'], when: (ctx) => !ctx.hasOverlay, run: () => toggleTerminal(false) },
      { id: 'chord.models', title: '打开模型设置', category: '视图', defaultBindings: ['g m'], when: (ctx) => !ctx.hasOverlay, run: () => ref.current.openSettings('models') },
      { id: 'view.zoom-in', title: '放大界面', category: '视图', defaultBindings: ['mod+=', 'mod++'], inputSafe: true, run: () => stepZoom(0.1) },
      { id: 'view.zoom-out', title: '缩小界面', category: '视图', defaultBindings: ['mod+-'], inputSafe: true, run: () => stepZoom(-0.1) },
      { id: 'view.zoom-reset', title: '重置界面缩放', category: '视图', defaultBindings: ['mod+0'], inputSafe: true, run: () => void ref.current.bridge.setZoomFactor(1) },
      {
        id: 'nav.cycle-region', title: '循环切换焦点区域', category: '导航', defaultBindings: ['f6'], inputSafe: true, terminalSafe: true,
        run: () => {
          const s = ref.current
          const regions: FocusRegionId[] = []
          if (s.sidebarOpen) regions.push('sidebar')
          regions.push('stream')
          if (s.primaryTab === 'sessions' && s.composerTextareaRef.current) regions.push('composer')
          if (s.diffPanelOpen) regions.push('inspector')
          if (s.terminalOpen) regions.push('terminal')
          const idx = regions.indexOf(s.kb.activeRegion)
          const next = regions[(idx + 1) % regions.length] ?? 'stream'
          if (next === 'sidebar' && !s.kb.sidebarCursorId && s.snapshot.activeSessionId) {
            s.kb.setSidebarCursorId(s.snapshot.activeSessionId)
          }
          s.kb.focusRegion(next)
        },
      },
    ]

    return kb.registerCommands(cmds)
  }, [kb.registerCommands])
}
