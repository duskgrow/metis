import { useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Loader2, Wrench } from 'lucide-react'
import type { ReadingDensity, ToolCallItem } from '../bridge/types'

interface ToolTimelineProps {
  tools: ToolCallItem[]
  density: ReadingDensity
  inlineExpanded?: boolean
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.max(0, Math.round(ms))}ms`
}

function ToolStatusIcon({ status }: { status: ToolCallItem['status'] }) {
  if (status === 'running') {
    return <Loader2 size={12} className="spin-icon" style={{ color: 'var(--metis-status-working)', flexShrink: 0 }} />
  }
  if (status === 'error') {
    return <AlertCircle size={12} style={{ color: 'var(--metis-status-danger)', flexShrink: 0 }} />
  }
  return <CheckCircle2 size={12} style={{ color: 'var(--metis-status-online)', flexShrink: 0 }} />
}

export function ToolTimeline({ tools, density, inlineExpanded = false }: ToolTimelineProps) {
  const [compactOpen, setCompactOpen] = useState(false)
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({})

  useEffect(() => {
    setCompactOpen(false)
    setExpandedMap({})
  }, [density])

  if (tools.length === 0) return null

  const totalMs = tools.reduce((sum, item) => sum + item.durationMs, 0)
  const hasRunning = tools.some((item) => item.status === 'running')
  const activeTool = hasRunning ? [...tools].reverse().find((item) => item.status === 'running') : undefined
  const hasError = tools.some((item) => item.status === 'error')
  const aggregateStatus: ToolCallItem['status'] = hasRunning
    ? 'running'
    : hasError
      ? 'error'
      : 'done'

  const defaultRowExpanded = inlineExpanded ? false : density === 'detailed'

  const toggleRow = (id: string) => {
    setExpandedMap((prev) => {
      const current = prev[id] ?? defaultRowExpanded
      return { ...prev, [id]: !current }
    })
  }

  if (density === 'compact' && !compactOpen && !inlineExpanded) {
    return (
      <div className="tool-timeline" data-testid="tool-timeline">
        <button
          type="button"
          className="tool-compact-pill mono"
          onClick={() => setCompactOpen(true)}
          aria-expanded={false}
          title="展开调用记录"
        >
          <ToolStatusIcon status={aggregateStatus} />
          <Wrench size={11} />
          <span>{activeTool ? activeTool.name : `${tools.length} 次调用`}</span>
          {!hasRunning && totalMs > 0 && (
            <span className="tnum" style={{ color: 'var(--metis-text-muted)' }}>
              {formatDuration(totalMs)}
            </span>
          )}
          <ChevronRight size={12} />
        </button>
      </div>
    )
  }

  return (
    <div className={`tool-timeline ${inlineExpanded ? 'inline' : ''}`} data-testid="tool-timeline">
      {density === 'compact' && !inlineExpanded && (
        <button
          type="button"
          className="tool-compact-pill mono"
          onClick={() => setCompactOpen(false)}
          aria-expanded={true}
          title="收起调用记录"
        >
          <ToolStatusIcon status={aggregateStatus} />
          <span>收起</span>
          <ChevronDown size={12} />
        </button>
      )}

      {tools.map((tool) => {
        const hasDetail = Boolean(tool.inputPreview || tool.outputPreview)
        const isExpanded = expandedMap[tool.id] ?? defaultRowExpanded
        return (
          <div key={tool.id} className="tool-row-card">
            <button
              type="button"
              className="tool-row-btn mono"
              onClick={() => {
                if (hasDetail) toggleRow(tool.id)
              }}
              aria-expanded={hasDetail ? isExpanded : undefined}
              disabled={!hasDetail}
            >
              <span className="tool-row-main">
                <ToolStatusIcon status={tool.status} />
                <span style={{ color: 'var(--metis-text-primary)', fontWeight: 500 }}>
                  {tool.name}
                </span>
                <span className="tool-row-summary">{tool.summary}</span>
              </span>
              <span className="tool-row-meta tnum">
                <span>{formatDuration(tool.durationMs)}</span>
                {hasDetail && (isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
              </span>
            </button>

            {hasDetail && isExpanded && (
              <div className="tool-row-detail mono">
                {tool.inputPreview && (
                  <div className="tool-io-block">
                    <span className="tool-io-label">Input</span>
                    <pre className="tool-io-pre">{tool.inputPreview}</pre>
                  </div>
                )}
                {tool.outputPreview && (
                  <div className="tool-io-block">
                    <span className="tool-io-label">Output</span>
                    <pre className="tool-io-pre">{tool.outputPreview}</pre>
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
