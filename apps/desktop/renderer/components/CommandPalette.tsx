import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { FileDiff, Keyboard, MessageSquare, Moon, Plus, Search, Server, Settings, Sun, Terminal } from 'lucide-react'
import type { DesktopSnapshot, ThemeMode } from '../bridge/types'
import { formatBinding } from '../keyboard/registry'

export interface CommandPaletteProps {
  open: boolean
  snapshot: DesktopSnapshot
  theme: ThemeMode
  diffPanelOpen?: boolean
  terminalOpen?: boolean
  onClose: () => void
  onSelectSession: (sessionId: string) => void
  onCreateSession: (hostId: string, project: string) => void
  onToggleDiffPanel?: () => void
  onToggleTerminal?: () => void
  onOpenSettings: () => void
  onToggleTheme: () => void
  onOpenShortcuts?: () => void
}

interface PaletteEntry {
  id: string
  group: '会话' | '节点' | '操作'
  title: string
  subtitle: string
  keywords: string
  icon: 'session' | 'host' | 'new' | 'diff' | 'terminal' | 'settings' | 'theme' | 'shortcuts'
  shortcut?: string
  run: () => void
}

function EntryIcon({ icon, theme }: { icon: PaletteEntry['icon']; theme: ThemeMode }) {
  if (icon === 'session') return <MessageSquare size={14} />
  if (icon === 'host') return <Server size={14} />
  if (icon === 'new') return <Plus size={14} />
  if (icon === 'diff') return <FileDiff size={14} />
  if (icon === 'terminal') return <Terminal size={14} />
  if (icon === 'settings') return <Settings size={14} />
  if (icon === 'shortcuts') return <Keyboard size={14} />
  return theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />
}

export function CommandPalette({
  open, snapshot, theme, onClose, onSelectSession, onCreateSession,
  onToggleDiffPanel, onToggleTerminal, onOpenSettings, onToggleTheme, onOpenShortcuts,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    setQuery(''); setActiveIndex(0)
    window.setTimeout(() => inputRef.current?.focus(), 0)
  }, [open])

  const entries = useMemo<PaletteEntry[]>(() => {
    const hiddenSet = new Set(snapshot.hiddenHostIds)
    const visibleHosts = snapshot.hosts.filter((h) => !hiddenSet.has(h.id) && h.lifecycle !== 'hidden')
    const defaultHost = visibleHosts.find((h) => h.status === 'online') ?? visibleHosts[0] ?? snapshot.hosts[0]
    const defaultProj = defaultHost?.projects[0] ?? ''

    const sessions: PaletteEntry[] = snapshot.sessions.map((s) => ({
      id: `session:${s.id}`,
      group: '会话',
      title: s.title,
      subtitle: `${s.hostName} · ${s.project} · ${s.branch}${s.archived ? ' · 已归档' : ''}`,
      keywords: `${s.title} ${s.hostName} ${s.project} ${s.branch} ${s.status}`,
      icon: 'session',
      run: () => onSelectSession(s.id),
    }))

    const hosts: PaletteEntry[] = visibleHosts.map((h) => ({
      id: `host:${h.id}`,
      group: '节点',
      title: `在 ${h.name} 新建会话`,
      subtitle: `${h.status === 'online' ? '在线' : h.status === 'degraded' ? '连接异常' : '离线'} · ${h.endpoint}`,
      keywords: `${h.name} ${h.endpoint} ${h.projects.join(' ')} host node 节点`,
      icon: 'host',
      run: () => onCreateSession(h.id, h.projects[0] ?? ''),
    }))

    const actions: PaletteEntry[] = [
      {
        id: 'action:new',
        group: '操作',
        title: '新建会话',
        subtitle: defaultProj ? `${defaultHost?.name ?? '本机'} / ${defaultProj}` : `${defaultHost?.name ?? '本机'}`,
        keywords: 'new session create 新建 会话',
        icon: 'new',
        shortcut: formatBinding('mod+n'),
        run: () => { if (defaultHost) onCreateSession(defaultHost.id, defaultProj) },
      },
      ...(onToggleDiffPanel ? [{
        id: 'action:diff',
        group: '操作' as const,
        title: '切换 Diff / 文件面板',
        subtitle: '工作区改动与文件树',
        keywords: 'diff files inspector review 审查 面板',
        icon: 'diff' as const,
        shortcut: formatBinding('g d'),
        run: onToggleDiffPanel,
      }] : []),
      ...(onToggleTerminal ? [{
        id: 'action:terminal',
        group: '操作' as const,
        title: '切换底部终端',
        subtitle: '集成终端',
        keywords: 'terminal shell console 终端',
        icon: 'terminal' as const,
        shortcut: formatBinding('mod+`'),
        run: onToggleTerminal,
      }] : []),
      {
        id: 'action:settings',
        group: '操作',
        title: '打开设置',
        subtitle: '模型、外观、节点与身份',
        keywords: 'settings preferences config models 设置 模型 节点',
        icon: 'settings',
        shortcut: formatBinding('mod+,'),
        run: onOpenSettings,
      },
      {
        id: 'action:shortcuts',
        group: '操作',
        title: '快捷键',
        subtitle: '查看键盘导航与快捷键',
        keywords: 'shortcuts keyboard help 快捷键 速查 帮助',
        icon: 'shortcuts',
        shortcut: '?',
        run: () => onOpenShortcuts?.(),
      },
      {
        id: 'action:theme',
        group: '操作',
        title: theme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
        subtitle: `当前：${theme === 'dark' ? '深色' : '浅色'}`,
        keywords: 'theme dark light appearance 主题 浅色 深色',
        icon: 'theme',
        run: onToggleTheme,
      },
    ]
    return [...sessions, ...hosts, ...actions]
  }, [
    snapshot.sessions, snapshot.hosts, snapshot.hiddenHostIds, theme,
    onSelectSession, onCreateSession, onToggleDiffPanel, onToggleTerminal,
    onOpenSettings, onToggleTheme, onOpenShortcuts,
  ])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? entries.filter((item) => item.keywords.toLowerCase().includes(q)) : entries
  }, [entries, query])

  if (!open) return null
  const clampedIdx = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0
  const execute = (entry: PaletteEntry | undefined) => { if (!entry) return; onClose(); entry.run() }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') { e.preventDefault(); onClose() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); execute(filtered[clampedIdx]) }
  }

  return (
    <div className="modal-backdrop" data-testid="command-palette" onClick={onClose} role="dialog" aria-modal="true" aria-label="命令面板">
      <div className="cmdk-panel" onClick={(e) => e.stopPropagation()}>
        <div className="cmdk-input-row">
          <Search size={15} style={{ color: 'var(--metis-text-muted)', flexShrink: 0 }} />
          <input
            ref={inputRef} type="text" className="cmdk-input" value={query}
            onChange={(e) => { setQuery(e.target.value); setActiveIndex(0) }}
            onKeyDown={onKeyDown} placeholder="搜索或命令…"
          />
          <span className="kbd mono">Esc</span>
        </div>
        <div className="cmdk-list">
          {filtered.length === 0 ? (
            <div style={{ padding: '20px 12px', textAlign: 'center', color: 'var(--metis-text-muted)', fontSize: 12.5 }}>
              无匹配结果
            </div>
          ) : (
            filtered.map((item, idx) => (
              <div key={item.id}>
                {item.group !== (idx > 0 ? filtered[idx - 1]?.group : null) && (
                  <div className="cmdk-group-label">{item.group}</div>
                )}
                <button
                  type="button" className={`cmdk-item ${idx === clampedIdx ? 'active' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)} onClick={() => execute(item)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                    <span style={{ color: 'var(--metis-text-secondary)', display: 'inline-flex' }}>
                      <EntryIcon icon={item.icon} theme={theme} />
                    </span>
                    <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                      <span style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</span>
                      <span className="cmdk-item-sub mono">{item.subtitle}</span>
                    </span>
                  </span>
                  {item.shortcut && <span className="kbd mono">{item.shortcut}</span>}
                </button>
              </div>
            ))
          )}
        </div>
        <div className="cmdk-footer mono">
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
          <span>{filtered.length} 项</span>
        </div>
      </div>
    </div>
  )
}
