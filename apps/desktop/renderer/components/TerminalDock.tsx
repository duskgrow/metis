import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal as XTerm, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { Plus, Server, Terminal as TerminalIcon, X } from 'lucide-react'
import type { ElectronStreamBatch } from '../bridge/electron-ipc-types'
import type { TerminalTab, ThemeMode } from '../bridge/types'

interface TerminalDockProps {
  nodeId: string; hostName: string; sessionId?: string; cwd: string; theme: ThemeMode; onClose: () => void
}

interface LiveTerminalWindowApi {
  readonly terminal?: {
    open(req: { nodeId: string; sessionId?: string; cwd?: string; cols?: number; rows?: number }): Promise<{ ok: boolean; data?: unknown; error?: string }>
    write(req: { nodeId: string; terminalId: string; data: string }): Promise<{ ok: boolean }>
    resize(req: { nodeId: string; terminalId: string; cols: number; rows: number }): Promise<{ ok: boolean }>
    close(req: { nodeId: string; terminalId: string }): Promise<{ ok: boolean }>
  }
  readonly stream?: { onBatch(listener: (batch: ElectronStreamBatch) => void): () => void }
  readonly onStreamBatch?: (listener: (batch: ElectronStreamBatch) => void) => () => void
}

const MIN_HEIGHT = 180
const MAX_HEIGHT = 420

function buildXtermTheme(theme: ThemeMode): ITheme {
  return theme === 'light'
    ? { background: '#ffffff', foreground: '#242733', cursor: '#5865f2', selectionBackground: 'rgba(88, 101, 242, 0.22)', black: '#242733', red: '#c93c37', green: '#2b8a57', yellow: '#a16b08', blue: '#3b66d4', magenta: '#8246af', cyan: '#1b7f8c', white: '#e9ecf2' }
    : { background: '#191b22', foreground: '#ebeef5', cursor: '#8c9eff', selectionBackground: 'rgba(140, 158, 255, 0.28)', black: '#1f232d', red: '#e06c75', green: '#6bc48e', yellow: '#e5c07b', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#56b6c2', white: '#d8dee9' }
}

function readLiveApi(): LiveTerminalWindowApi | undefined {
  return (window as unknown as { metisDesktop?: LiveTerminalWindowApi }).metisDesktop
}

function extractTerminalId(data: unknown): string | null {
  if (typeof data === 'string' && data.trim()) return data.trim()
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>
    if (typeof rec.terminalId === 'string' && rec.terminalId) return rec.terminalId
    if (typeof rec.id === 'string' && rec.id) return rec.id
  }
  return null
}

function extractStreamText(payload: unknown): string {
  if (typeof payload === 'string') return payload
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>
    for (const key of ['data', 'chunk', 'text'] as const) if (typeof rec[key] === 'string') return rec[key]
  }
  return ''
}

export function TerminalDock({ nodeId, hostName, sessionId, cwd, theme, onClose }: TerminalDockProps) {
  const [height, setHeight] = useState(236)
  const [dragging, setDragging] = useState(false)
  const dragStartRef = useRef<{ y: number; height: number } | null>(null)
  const seqRef = useRef(1)
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [{ id: 'term-1', nodeId, title: 'shell 1', cwd, status: 'open' }])
  const [activeTabId, setActiveTabId] = useState('term-1')
  const containerRef = useRef<HTMLDivElement | null>(null)
  const xtermRef = useRef<XTerm | null>(null)
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null

  useEffect(() => { if (xtermRef.current) xtermRef.current.options.theme = buildXtermTheme(theme) }, [theme])

  useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current
      if (start) setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, start.height + (start.y - e.clientY))))
    }
    const onUp = () => { setDragging(false); dragStartRef.current = null }
    document.body.style.cursor = 'row-resize'; document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp)
    return () => { document.body.style.cursor = ''; document.body.style.userSelect = ''; window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [dragging])

  useEffect(() => {
    const el = containerRef.current
    if (!el || !activeTab) return
    const term = new XTerm({
      cursorBlink: true, fontSize: 12, lineHeight: 1.35,
      fontFamily: "'JetBrains Mono', 'SF Mono', ui-monospace, Menlo, Consolas, monospace",
      theme: buildXtermTheme(theme),
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon); term.open(el); xtermRef.current = term
    const safeFit = () => { try { fitAddon.fit() } catch { /* zero-size frame */ } }
    safeFit()

    let disposed = false; let remoteId: string | null = null; let lineBuf = ''
    const prompt = `\x1b[32mmetis@${hostName}\x1b[0m:\x1b[34m~\x1b[0m$ `
    const api = readLiveApi()

    const startMockShell = () => { term.writeln(`\x1b[90m# Metis 节点终端预览 (${hostName} · ${activeTab.cwd})\x1b[0m`); term.write(prompt) }
    const runMockCommand = (cmd: string) => {
      if (!cmd) return
      if (cmd === 'clear') { term.clear(); return }
      if (cmd === 'pwd') { term.writeln(activeTab.cwd); return }
      if (cmd === 'whoami') { term.writeln(`metis (${hostName})`); return }
      if (cmd === 'help') { term.writeln('可用预览命令: help, pwd, whoami, ls, clear'); return }
      if (cmd === 'ls') { term.writeln('apps/  packages/  docs/  package.json  README.md'); return }
      term.writeln(`[preview:${hostName}] $ ${cmd}`)
    }

    const onDataDisp = term.onData((data) => {
      if (remoteId && api?.terminal) { void api.terminal.write({ nodeId: activeTab.nodeId, terminalId: remoteId, data }); return }
      if (data === '\r') { term.write('\r\n'); runMockCommand(lineBuf.trim()); lineBuf = ''; term.write(prompt) }
      else if (data === '\u0003') { lineBuf = ''; term.write('^C\r\n' + prompt) }
      else if (data === '\u000c') { term.clear(); term.write(prompt + lineBuf) }
      else if (data === '\u007f') { if (lineBuf.length > 0) { lineBuf = lineBuf.slice(0, -1); term.write('\b \b') } }
      else if (data >= ' ') { lineBuf += data; term.write(data) }
    })

    const onResizeDisp = term.onResize(({ cols, rows }) => {
      if (remoteId && api?.terminal) void api.terminal.resize({ nodeId: activeTab.nodeId, terminalId: remoteId, cols, rows })
    })

    const unsubStream = (api?.stream?.onBatch ?? api?.onStreamBatch)?.((batch) => {
      if (!remoteId) return
      for (const ev of batch.events) {
        if (ev.terminalId !== remoteId) continue
        if (ev.type.includes('data') || ev.type.includes('output')) term.write(extractStreamText(ev.payload))
        else if (ev.type.includes('exit')) term.writeln('\r\n\x1b[90m[进程已退出]\x1b[0m')
      }
    })

    if (api?.terminal) {
      const terminalApi = api.terminal
      void terminalApi.open({ nodeId: activeTab.nodeId, sessionId, cwd: activeTab.cwd, cols: term.cols, rows: term.rows })
        .then((res) => {
          const id = res.ok ? extractTerminalId(res.data) : null
          if (disposed) {
            if (id) void terminalApi.close({ nodeId: activeTab.nodeId, terminalId: id })
            return
          }
          if (id) remoteId = id
          else startMockShell()
        })
        .catch(() => { if (!disposed) startMockShell() })
    } else startMockShell()

    const ro = new ResizeObserver(() => safeFit())
    ro.observe(el)
    return () => {
      disposed = true; ro.disconnect(); onDataDisp.dispose(); onResizeDisp.dispose(); unsubStream?.()
      if (remoteId && api?.terminal) void api.terminal.close({ nodeId: activeTab.nodeId, terminalId: remoteId })
      xtermRef.current = null; term.dispose()
    }
  }, [activeTab?.id, activeTab?.nodeId, activeTab?.cwd, hostName, sessionId])

  const addTab = () => {
    seqRef.current += 1; const id = `term-${seqRef.current}`
    setTabs((prev) => [...prev, { id, nodeId, title: `shell ${seqRef.current}`, cwd, status: 'open' }])
    setActiveTabId(id)
  }

  const closeTab = (id: string) => {
    const next = tabs.filter((t) => t.id !== id)
    if (next.length === 0) { onClose(); return }
    setTabs(next)
    if (activeTabId === id && next[0]) setActiveTabId(next[0].id)
  }

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault(); dragStartRef.current = { y: e.clientY, height }; setDragging(true)
  }

  return (
    <>
      <div className={`terminal-resizer ${dragging ? 'dragging' : ''}`} role="separator" aria-orientation="horizontal" aria-label="调整底部终端高度" onMouseDown={startResize} />
      <section className="terminal-dock" style={{ height }} data-testid="terminal-dock" aria-label="底部节点终端">
        <header className="terminal-header">
          <div className="terminal-meta">
            <span className="terminal-host-badge mono"><Server size={11} /><span>{hostName}</span></span>
            <span className="terminal-cwd mono" title={activeTab?.cwd ?? cwd}>{activeTab?.cwd ?? cwd}</span>
            <div className="terminal-tabs" role="tablist" aria-label="终端标签页">
              {tabs.map((tab) => (
                <div key={tab.id} className={`terminal-tab mono ${tab.id === activeTab?.id ? 'active' : ''}`}>
                  <button type="button" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} onClick={() => setActiveTabId(tab.id)}>
                    <TerminalIcon size={11} /><span>{tab.title}</span>
                  </button>
                  <button type="button" className="terminal-tab-close" aria-label={`关闭 ${tab.title}`} onClick={() => closeTab(tab.id)}><X size={11} /></button>
                </div>
              ))}
              <button type="button" className="icon-btn icon-btn-sm" onClick={addTab} aria-label="新建终端标签页" title="新建终端标签页"><Plus size={13} /></button>
            </div>
          </div>
          <button type="button" className="icon-btn icon-btn-sm" onClick={onClose} aria-label="收起底部终端" title="收起底部终端 (Cmd/Ctrl+`)"><X size={14} /></button>
        </header>
        <div ref={containerRef} className="terminal-xterm-host" data-testid="terminal-xterm-host" />
      </section>
    </>
  )
}
