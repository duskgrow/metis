import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react'
import type { ReadingDensity, TurnDeliverable } from '../bridge/types'

interface DeliverablesCardProps {
  deliverables: TurnDeliverable[]
  density?: ReadingDensity
  onOpenDiffFile?: (path: string) => void
}

const STATUS_LETTER: Record<TurnDeliverable['status'], string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
}

export function DeliverablesCard({ deliverables, density = 'standard', onOpenDiffFile }: DeliverablesCardProps) {
  const isCompact = density === 'compact'
  const [expanded, setExpanded] = useState(!isCompact)
  useEffect(() => { setExpanded(density !== 'compact') }, [density])

  if (deliverables.length === 0) return null

  const totalAdded = deliverables.reduce((sum, item) => sum + item.added, 0)
  const totalRemoved = deliverables.reduce((sum, item) => sum + item.removed, 0)

  return (
    <div className={`deliverables-card ${isCompact ? 'compact' : ''} ${expanded ? 'open' : ''}`} data-testid="deliverables-card">
      {isCompact ? (
        <button
          type="button"
          className="deliverables-header deliverables-header-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
            <FileDiff size={12} />
            <span>本轮变更 {deliverables.length} 个文件</span>
          </span>
          <span className="mono tnum" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
            <span className="stat-add">+{totalAdded}</span>
            <span className="stat-del">-{totalRemoved}</span>
            {expanded ? <ChevronDown size={12} style={{ color: 'var(--metis-text-muted)' }} /> : <ChevronRight size={12} style={{ color: 'var(--metis-text-muted)' }} />}
          </span>
        </button>
      ) : (
        <div className="deliverables-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
            <FileDiff size={13} />
            <span>本轮变更文件 ({deliverables.length})</span>
          </span>
          <span className="mono tnum" style={{ display: 'inline-flex', gap: 6, fontSize: 11.5 }}>
            <span className="stat-add">+{totalAdded}</span>
            <span className="stat-del">-{totalRemoved}</span>
          </span>
        </div>
      )}

      {(!isCompact || expanded) && (
        <div className="deliverables-list">
          {deliverables.map((item) => (
            <button
              key={item.path}
              type="button"
              className="deliverables-row mono"
              onClick={() => onOpenDiffFile?.(item.path)}
              title={onOpenDiffFile ? `在 Diff 面板中查看 ${item.path}` : item.path}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <span className={`deliverables-badge ${item.status}`}>
                  {STATUS_LETTER[item.status]}
                </span>
                <span className="deliverables-path">{item.path}</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <span className="tnum" style={{ display: 'inline-flex', gap: 6, fontSize: 11.5 }}>
                  <span className="stat-add">+{item.added}</span>
                  <span className="stat-del">-{item.removed}</span>
                </span>
                {onOpenDiffFile && (
                  <ChevronRight size={13} style={{ color: 'var(--metis-text-muted)' }} />
                )}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
