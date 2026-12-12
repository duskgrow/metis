import { Bell, Columns2, PanelLeft, Search, Terminal } from 'lucide-react'
import type { DesktopSnapshot, PrimaryTab, SessionItem } from '../bridge/types'
import { formatBinding } from '../keyboard/registry'

interface TopBarProps {
  snapshot: DesktopSnapshot
  activeSession: SessionItem | null
  primaryTab: PrimaryTab
  sidebarOpen: boolean
  diffPanelOpen: boolean
  terminalOpen: boolean
  onToggleSidebar: () => void
  onToggleDiffPanel: () => void
  onToggleTerminal: () => void
  onOpenCommandPalette: () => void
  onFocusAttention: () => void
}

export function TopBar({
  snapshot,
  activeSession,
  primaryTab,
  sidebarOpen,
  diffPanelOpen,
  terminalOpen,
  onToggleSidebar,
  onToggleDiffPanel,
  onToggleTerminal,
  onOpenCommandPalette,
  onFocusAttention,
}: TopBarProps) {
  const pendingCount =
    (snapshot.pendingApproval ? 1 : 0) + (snapshot.pendingQuestion ? 1 : 0)
  const runningCount = snapshot.sessions.filter((s) => s.status === 'running').length
  const hasActivity = pendingCount > 0 || runningCount > 0

  const sidebarKey = formatBinding('mod+b')
  const cmdkKey = formatBinding('mod+k')
  const termKey = formatBinding('mod+`')

  return (
    <header className="topbar" data-testid="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className={`icon-btn ${sidebarOpen ? 'active' : ''}`}
          onClick={onToggleSidebar}
          aria-label="切换左侧栏"
          title={`切换左侧栏 (${sidebarKey})`}
        >
          <PanelLeft size={15} />
        </button>

        <nav className="breadcrumb" aria-label="当前位置">
          {primaryTab === 'work' ? (
            <span className="breadcrumb-current">Work</span>
          ) : activeSession ? (
            <>
              <span>{activeSession.hostName}</span>
              <span className="breadcrumb-sep">/</span>
              <span>{activeSession.project}</span>
              <span className="breadcrumb-sep">/</span>
              <span className="breadcrumb-current">{activeSession.title}</span>
            </>
          ) : (
            <span className="breadcrumb-current">Metis</span>
          )}
        </nav>
      </div>

      <div className="topbar-center">
        <button
          type="button"
          className="cmdk-trigger"
          onClick={onOpenCommandPalette}
          aria-label="全局命令与搜索"
          title={`搜索或命令 (${cmdkKey})`}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Search size={13} />
            <span>搜索或命令…</span>
          </span>
          <span className="kbd mono">{cmdkKey}</span>
        </button>
      </div>

      <div className="topbar-right">
        {hasActivity ? (
          <button
            type="button"
            className={`attention-pill ${pendingCount > 0 ? 'has-approval' : 'has-working'}`}
            onClick={onFocusAttention}
            aria-label={pendingCount > 0 ? `待处理 ${pendingCount}` : `运行中 ${runningCount}`}
            title="跳转到活跃任务"
          >
            {pendingCount > 0 ? (
              <>
                <Bell size={13} />
                <span className="tnum">待处理 {pendingCount}</span>
                {runningCount > 0 && (
                  <span className="tnum" style={{ color: 'var(--metis-text-muted)' }}>· {runningCount}</span>
                )}
              </>
            ) : (
              <>
                <span className="status-dot dot-working pulse-dot" />
                <span className="tnum">{runningCount}</span>
              </>
            )}
          </button>
        ) : (
          <button
            type="button"
            className="icon-btn"
            onClick={onFocusAttention}
            aria-label="无待处理项"
            title="无待处理项"
          >
            <Bell size={14} style={{ color: 'var(--metis-text-muted)' }} />
          </button>
        )}

        <div className="layout-toggles" role="group" aria-label="面板开关">
          <button
            type="button"
            className={`icon-btn ${diffPanelOpen ? 'active' : ''}`}
            onClick={onToggleDiffPanel}
            aria-label="切换 Diff / 文件面板"
            title="Diff / 文件面板"
          >
            <Columns2 size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn ${terminalOpen ? 'active' : ''}`}
            onClick={onToggleTerminal}
            aria-label="切换底部终端"
            title={`终端 (${termKey})`}
          >
            <Terminal size={14} />
          </button>
        </div>
      </div>
    </header>
  )
}
