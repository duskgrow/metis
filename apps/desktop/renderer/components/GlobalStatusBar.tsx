import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, GitBranch, HelpCircle, Layers, Moon, RefreshCw, Settings, Sun } from 'lucide-react'
import type { HostNode, McpServerSummary, SessionItem, ThemeMode, ThemePreference } from '../bridge/types'

export interface GlobalStatusBarProps {
  hosts: readonly HostNode[]
  activeHost: HostNode | null
  activeSession: SessionItem | null
  mcpServers?: readonly McpServerSummary[]
  zoomFactor: number
  theme: ThemeMode
  themePreference: ThemePreference
  pendingChord: string | null
  escStopHint: boolean
  onSelectHost: (hostId: string) => void
  onReconnectHost: (hostId: string) => void
  onOpenSettings: () => void
  onResetZoom: () => void
  onToggleTheme: () => void
  onSelectThemePreference: (pref: ThemePreference) => void
  onOpenShortcuts: () => void
}

type PopoverSlot = 'host' | 'workspace' | 'mcp' | 'theme'

const THEME_OPTIONS: readonly [ThemePreference, string][] = [['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']]

const mcpDotClass = (s: McpServerSummary['status']) =>
  s === 'connected' ? 'online' : s === 'connecting' ? 'degraded' : 'offline'

export function GlobalStatusBar({
  hosts, activeHost, activeSession, mcpServers, zoomFactor, theme, themePreference,
  pendingChord, escStopHint, onSelectHost, onReconnectHost, onOpenSettings,
  onResetZoom, onToggleTheme, onSelectThemePreference, onOpenShortcuts,
}: GlobalStatusBarProps) {
  const [openSlot, setOpenSlot] = useState<PopoverSlot | null>(null)
  const barRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!openSlot) return
    const onPointer = (e: MouseEvent) => { if (barRef.current && !barRef.current.contains(e.target as Node)) setOpenSlot(null) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenSlot(null) }
    window.addEventListener('mousedown', onPointer)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('mousedown', onPointer); window.removeEventListener('keydown', onKey) }
  }, [openSlot])

  const toggle = (slot: PopoverSlot) => setOpenSlot((cur) => (cur === slot ? null : slot))
  const visibleHosts = hosts.filter((h) => h.lifecycle !== 'hidden')
  const alertHosts = visibleHosts.filter((h) => h.lifecycle !== 'discovered')
  const alertHost = alertHosts.find((h) => h.status === 'offline') ?? alertHosts.find((h) => h.status === 'degraded') ?? null
  const hostClass = alertHost ? (alertHost.status === 'offline' ? 'sb-host-offline' : 'sb-host-degraded') : ''

  const mcpCount = mcpServers ? mcpServers.length : (activeSession?.telemetry.mcpConnected ?? 0)
  const jobsCount = activeSession?.telemetry.backgroundJobs ?? 0
  const zoomPct = Math.round(zoomFactor * 100)

  return (
    <footer ref={barRef} className="global-statusbar" aria-label="全局状态栏">
      <div className="sb-left">
        <div className="sb-anchor">
          <button type="button" className={`sb-slot ${hostClass} ${openSlot === 'host' ? 'open' : ''}`} onClick={() => toggle('host')} aria-expanded={openSlot === 'host'} aria-label="主机健康状态">
            {alertHost ? <AlertTriangle size={12} /> : <span className="sb-dot online" />}
            <span className="sb-truncate">
              {alertHost ? `${alertHost.name} · ${alertHost.status === 'offline' ? '离线' : '降级'}` : (activeHost?.name ?? '本机')}
            </span>
          </button>
          {openSlot === 'host' && (
            <div className="sb-popover" role="dialog" aria-label="主机列表">
              <div className="sb-pop-title">主机连接</div>
              {visibleHosts.map((h) => (
                <div key={h.id} className={`sb-pop-row ${activeHost?.id === h.id ? 'active' : ''}`}>
                  <button type="button" className="sb-pop-inline" style={{ flex: 1 }} onClick={() => { onSelectHost(h.id); setOpenSlot(null) }}>
                    <span className={`sb-dot ${h.status}`} /><span className="sb-truncate">{h.name}</span>
                  </button>
                  {h.status !== 'online' && (
                    <button type="button" className="sb-pop-action" onClick={() => { onReconnectHost(h.id); setOpenSlot(null) }}><RefreshCw size={10} />重连</button>
                  )}
                </div>
              ))}
              <div className="sb-pop-sep" />
              <button type="button" className="sb-pop-row" onClick={() => { onOpenSettings(); setOpenSlot(null) }}>
                <span className="sb-pop-inline"><Settings size={12} />主机设置</span>
              </button>
            </div>
          )}
        </div>

        {activeSession && (
          <div className="sb-anchor">
            <button type="button" className={`sb-slot ${openSlot === 'workspace' ? 'open' : ''}`} onClick={() => toggle('workspace')} aria-expanded={openSlot === 'workspace'}>
              <GitBranch size={11} /><span className="sb-truncate">{activeSession.project} · {activeSession.branch}</span>
            </button>
            {openSlot === 'workspace' && (
              <div className="sb-popover" role="dialog" aria-label="工作区详情">
                <div className="sb-pop-title">工作区信息</div>
                <div className="sb-pop-row"><span>项目</span><span className="sb-pop-meta">{activeSession.project}</span></div>
                <div className="sb-pop-row"><span>分支</span><span className="sb-pop-meta mono">{activeSession.branch}</span></div>
                <div className="sb-pop-row"><span>路径</span><span className="sb-pop-meta mono">{activeSession.cwd}</span></div>
              </div>
            )}
          </div>
        )}

        {(mcpCount > 0 || jobsCount > 0) && (
          <div className="sb-anchor">
            <button type="button" className={`sb-slot ${openSlot === 'mcp' ? 'open' : ''}`} onClick={() => toggle('mcp')} aria-expanded={openSlot === 'mcp'}>
              <Layers size={11} /><span>MCP {mcpCount}{jobsCount > 0 ? ` · Jobs ${jobsCount}` : ''}</span>
            </button>
            {openSlot === 'mcp' && (
              <div className="sb-popover" role="dialog" aria-label="MCP 与后台任务">
                <div className="sb-pop-title">MCP 服务 ({mcpCount})</div>
                {mcpServers?.length ? mcpServers.map((s) => (
                  <div key={s.name} className="sb-pop-row">
                    <span className="sb-pop-inline"><span className={`sb-dot ${mcpDotClass(s.status)}`} />{s.name}</span>
                    {s.toolsCount !== undefined && <span className="sb-pop-meta">{s.toolsCount} tools</span>}
                  </div>
                )) : <div className="sb-pop-row"><span>已连接服务</span><span className="sb-pop-meta">{mcpCount}</span></div>}
                {jobsCount > 0 && (<><div className="sb-pop-sep" /><div className="sb-pop-row"><span>后台任务</span><span className="sb-pop-meta">{jobsCount} 运行中</span></div></>)}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="sb-center" role="status" aria-live="polite">
        {escStopHint ? <span className="sb-hint sb-hint-stop">再按一次 Esc 停止</span>
          : pendingChord ? <span className="sb-hint">{pendingChord.toUpperCase()} …</span> : null}
      </div>

      <div className="sb-right">
        {zoomPct !== 100 && (
          <button type="button" className="sb-slot mono sb-zoom-badge" onClick={onResetZoom} title="点击重置缩放至 100%">{zoomPct}%</button>
        )}

        <div className="sb-anchor sb-shed-3">
          <button type="button" className={`sb-slot sb-slot-icon ${openSlot === 'theme' ? 'open' : ''}`} onClick={onToggleTheme} onContextMenu={(e) => { e.preventDefault(); toggle('theme') }} aria-label="切换明暗主题" title="点击切换主题，右键选择跟随系统">
            {theme === 'dark' ? <Sun size={12} /> : <Moon size={12} />}
          </button>
          {openSlot === 'theme' && (
            <div className="sb-popover align-right" role="menu" aria-label="主题偏好">
              <div className="sb-pop-title">外观主题</div>
              {THEME_OPTIONS.map(([pref, label]) => (
                <button key={pref} type="button" className={`sb-pop-row ${themePreference === pref ? 'active' : ''}`} onClick={() => { onSelectThemePreference(pref); setOpenSlot(null) }}>
                  <span>{label}</span>{themePreference === pref && <Check size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>

        <button type="button" className="sb-slot sb-slot-icon" onClick={onOpenShortcuts} aria-label="快捷键速查表" title="快捷键速查表 (?)">
          <HelpCircle size={12} />
        </button>
      </div>
    </footer>
  )
}
