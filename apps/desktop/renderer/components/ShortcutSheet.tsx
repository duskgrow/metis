import { useEffect, useMemo, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import { useKeyboard } from '../keyboard/context'
import { formatBinding } from '../keyboard/registry'
import type { CommandCategory, CommandDefinition, FocusRegionId, KeyContext } from '../keyboard/types'

export interface ShortcutSheetProps {
  open?: boolean
  onClose?: () => void
}

const CATEGORY_ORDER: readonly CommandCategory[] = ['导航', '会话', '输入', '审批', '审阅', '视图', '连接与同步']

export const REGION_LABELS: Readonly<Record<FocusRegionId, string>> = {
  sidebar: '侧边栏',
  stream: '对话流',
  composer: '输入框',
  'bottom-dock': '底部面板',
  inspector: '审阅面板',
  terminal: '终端',
  'quick-summon': '随手唤起',
  'sidecar-ask': '便签问答',
}

function makeProbeContext(region: FocusRegionId): KeyContext {
  return {
    region,
    isTextInput: region === 'composer',
    isComposing: false,
    hasOverlay: false,
    hasPendingApproval: false,
    approvalRisk: 'none',
    hasPendingQuestion: false,
    isStreaming: false,
    chordPrefix: null,
  }
}

function isCommandForRegion(cmd: CommandDefinition, region: FocusRegionId): boolean {
  if (cmd.regions?.includes(region)) return true
  if (!cmd.when) return false
  const probe = makeProbeContext(region)
  if (!cmd.when(probe)) return false
  const altRegion: FocusRegionId = region === 'stream' ? 'sidebar' : 'stream'
  return !cmd.when(makeProbeContext(altRegion))
}

export function ShortcutSheet({ open: openProp, onClose }: ShortcutSheetProps) {
  const { activeRegion, commands, isMac, shortcutSheetOpen, setShortcutSheetOpen } = useKeyboard()
  const isOpen = openProp ?? shortcutSheetOpen
  const handleClose = onClose ?? (() => setShortcutSheetOpen(false))

  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!isOpen) return
    setQuery('')
    window.setTimeout(() => inputRef.current?.focus(), 0)
  }, [isOpen])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return commands
    return commands.filter((cmd) => {
      const bindingsText = cmd.defaultBindings.map((b) => formatBinding(b, isMac)).join(' ')
      return `${cmd.title} ${cmd.category} ${cmd.id} ${bindingsText}`.toLowerCase().includes(q)
    })
  }, [commands, isMac, query])

  const pinnedRegionCommands = useMemo(
    () => filtered.filter((cmd) => isCommandForRegion(cmd, activeRegion)),
    [activeRegion, filtered],
  )

  const grouped = useMemo(() => {
    const pinnedIds = new Set(pinnedRegionCommands.map((c) => c.id))
    return CATEGORY_ORDER.map((category) => ({
      category,
      items: filtered.filter((c) => c.category === category && !pinnedIds.has(c.id)),
    })).filter((g) => g.items.length > 0)
  }, [filtered, pinnedRegionCommands])

  if (!isOpen) return null

  const renderRow = (cmd: CommandDefinition) => (
    <div key={cmd.id} className="shortcut-row">
      <span>{cmd.title}</span>
      <span className="shortcut-keys">
        {cmd.defaultBindings.map((b) => (
          <kbd key={b} className="kbd mono">
            {formatBinding(b, isMac)}
          </kbd>
        ))}
      </span>
    </div>
  )

  return (
    <div className="modal-backdrop" onMouseDown={handleClose} role="presentation">
      <div
        className="shortcut-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="快捷键"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="shortcut-sheet-head">
          <Search size={14} style={{ color: 'var(--metis-text-muted)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            className="shortcut-sheet-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索快捷键或命令…"
            aria-label="搜索快捷键"
          />
          <button type="button" className="icon-btn icon-btn-sm" onClick={handleClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <div className="shortcut-sheet-body">
          {pinnedRegionCommands.length > 0 && (
            <section>
              <div className="shortcut-group-title">
                <span>当前区域 · {REGION_LABELS[activeRegion]}</span>
              </div>
              <div className="shortcut-grid">{pinnedRegionCommands.map(renderRow)}</div>
            </section>
          )}

          {grouped.map(({ category, items }) => (
            <section key={category}>
              <div className="shortcut-group-title">{category}</div>
              <div className="shortcut-grid">{items.map(renderRow)}</div>
            </section>
          ))}

          {pinnedRegionCommands.length === 0 && grouped.length === 0 && (
            <div style={{ padding: '20px 0', textAlign: 'center', color: 'var(--metis-text-muted)', fontSize: 12 }}>
              未找到匹配的快捷键
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
