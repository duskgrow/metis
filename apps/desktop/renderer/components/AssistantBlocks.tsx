import { useEffect, useState } from 'react'
import { AlertCircle, ChevronDown, ChevronRight, Layers, Loader2, Sparkles } from 'lucide-react'
import { formatTokenCount } from '../bridge/dsh-telemetry'
import type { AssistantBlock, MessageItem, ReadingDensity, SystemContextNote, ToolCallItem } from '../bridge/types'
import { MarkdownBody } from './MarkdownBody'
import { ToolTimeline } from './ToolTimeline'

function formatTraceDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.max(0, Math.round(ms))}ms`
}

export function SystemContextRow({ note, density }: { note: SystemContextNote; density: ReadingDensity }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  useEffect(() => { setUserOpen(null) }, [density])
  if (density === 'compact') return null
  const open = userOpen ?? (density === 'detailed')
  return (
    <div className="sys-ctx-row">
      <button type="button" className="sys-ctx-btn" aria-expanded={open} onClick={() => setUserOpen(!open)}>
        <Layers size={12} className="sys-ctx-icon" />
        <span className="sys-ctx-label">{note.label}</span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && <pre className="sys-ctx-detail mono">{note.detail}</pre>}
    </div>
  )
}

function ReasoningBlockView({
  text, reasoningTokens, streaming, density, compactInline = false,
}: { text: string; reasoningTokens?: number; streaming?: boolean; density: ReadingDensity; compactInline?: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  useEffect(() => { setUserOpen(null) }, [density])
  const open = userOpen ?? (density === 'detailed')
  const preview = text.replace(/\s+/g, ' ').trim()
  const tokenLabel = !streaming && reasoningTokens != null && reasoningTokens > 0 ? `${formatTokenCount(reasoningTokens)} tok` : ''

  if (density === 'compact' && !compactInline) {
    return (
      <div className={`reasoning-card compact ${open ? 'open' : ''}`}>
        <button type="button" className="reasoning-pill" aria-expanded={open} onClick={() => setUserOpen(!open)}>
          {streaming
            ? <Loader2 size={11} className="spin-icon" style={{ color: 'var(--metis-status-working)', flexShrink: 0 }} />
            : <Sparkles size={11} className="reasoning-icon" />}
          <span>{streaming ? '思考中…' : tokenLabel ? '思考' : '已思考'}</span>
          {tokenLabel && <span className="mono tnum">{tokenLabel}</span>}
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
        {open && <div className="reasoning-body">{text}</div>}
      </div>
    )
  }

  return (
    <div className={`reasoning-card ${open ? 'open' : ''}`}>
      <button type="button" className="reasoning-btn" aria-expanded={open} onClick={() => setUserOpen(!open)}>
        <span className="reasoning-head">
          {streaming
            ? <Loader2 size={12} className="spin-icon" style={{ color: 'var(--metis-status-working)', flexShrink: 0 }} />
            : <Sparkles size={12} className="reasoning-icon" />}
          <span>{streaming ? '思考中…' : '思考过程'}</span>
          {!open && preview && density !== 'compact' && <span className="reasoning-preview">{preview.slice(0, 72)}{preview.length > 72 ? '…' : ''}</span>}
        </span>
        <span className="reasoning-meta tnum">
          {tokenLabel && <span className="mono">{tokenLabel}</span>}
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>
      {open && <div className="reasoning-body">{text}</div>}
    </div>
  )
}

type TraceBlock = Extract<AssistantBlock, { kind: 'reasoning' | 'tools' }>

function CompactTraceGroup({ blocks, streaming, density }: { blocks: TraceBlock[]; streaming?: boolean; density: ReadingDensity }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { setOpen(false) }, [density])

  let hasReasoning = false
  let totalReasoningTokens = 0
  const allTools: ToolCallItem[] = []
  for (const blk of blocks) {
    if (blk.kind === 'reasoning') {
      hasReasoning = true
      if (blk.reasoningTokens && blk.reasoningTokens > 0) totalReasoningTokens += blk.reasoningTokens
    } else {
      allTools.push(...blk.tools)
    }
  }

  const totalMs = allTools.reduce((sum, item) => sum + item.durationMs, 0)
  const runningTool = [...allTools].reverse().find((item) => item.status === 'running')
  const hasError = allTools.some((item) => item.status === 'error')
  const isRunning = Boolean(streaming || runningTool)

  const summaryParts: string[] = []
  if (isRunning) {
    if (runningTool) {
      summaryParts.push(runningTool.name)
      if (allTools.length > 1) summaryParts.push(`${allTools.length} 次工具调用`)
    } else {
      summaryParts.push('思考中…')
    }
  } else {
    if (hasReasoning) {
      summaryParts.push(totalReasoningTokens > 0 ? `思考 ${formatTokenCount(totalReasoningTokens)} tok` : '已思考')
    }
    if (allTools.length > 0) summaryParts.push(`${allTools.length} 次工具调用`)
    if (totalMs > 0) summaryParts.push(formatTraceDuration(totalMs))
  }

  return (
    <div className="trace-compact-wrap" data-testid="compact-trace-group">
      <button type="button" className="trace-compact-bar" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {isRunning ? (
          <Loader2 size={11} className="spin-icon" style={{ color: 'var(--metis-status-working)', flexShrink: 0 }} />
        ) : hasError ? (
          <AlertCircle size={11} style={{ color: 'var(--metis-status-danger)', flexShrink: 0 }} />
        ) : (
          <Sparkles size={11} className="reasoning-icon" />
        )}
        <span className="trace-compact-summary mono tnum">{summaryParts.join(' · ')}</span>
        {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
      </button>
      {open && (
        <div className="trace-compact-expanded">
          {blocks.map((blk, i) =>
            blk.kind === 'reasoning' ? (
              <ReasoningBlockView
                key={`cr-${i}`}
                text={blk.text}
                reasoningTokens={blk.reasoningTokens}
                streaming={Boolean(streaming && i === blocks.length - 1)}
                density={density}
                compactInline
              />
            ) : (
              <ToolTimeline key={`ct-${i}`} tools={blk.tools} density={density} inlineExpanded />
            ),
          )}
        </div>
      )}
    </div>
  )
}

function deriveBlocks(msg: MessageItem): AssistantBlock[] {
  if (msg.blocks && msg.blocks.length > 0) return msg.blocks
  const out: AssistantBlock[] = []
  if (msg.thinking) out.push({ kind: 'reasoning', text: msg.thinking })
  const tools = msg.toolCalls ?? msg.tools ?? []
  if (tools.length > 0) out.push({ kind: 'tools', tools })
  if (msg.content) out.push({ kind: 'text', text: msg.content })
  return out
}

export function AssistantBlocks({ msg, density }: { msg: MessageItem; density: ReadingDensity }) {
  const blocks = deriveBlocks(msg)
  const lastIdx = blocks.length - 1

  if (density === 'compact') {
    const nodes: React.ReactNode[] = []
    let i = 0
    while (i < blocks.length) {
      const block = blocks[i]!
      if (block.kind === 'text') {
        nodes.push(<MarkdownBody key={`m-${i}`} content={block.text} />)
        i += 1
        continue
      }
      const start = i
      const run: TraceBlock[] = []
      while (i < blocks.length && blocks[i]!.kind !== 'text') {
        run.push(blocks[i]! as TraceBlock)
        i += 1
      }
      const endsAtLast = i - 1 === lastIdx
      if (run.length > 1) {
        nodes.push(
          <CompactTraceGroup
            key={`tg-${start}`}
            blocks={run}
            streaming={Boolean(msg.streaming && endsAtLast)}
            density={density}
          />,
        )
      } else {
        const single = run[0]!
        if (single.kind === 'reasoning') {
          nodes.push(
            <ReasoningBlockView
              key={`r-${start}`}
              text={single.text}
              reasoningTokens={single.reasoningTokens}
              streaming={Boolean(msg.streaming && endsAtLast)}
              density={density}
            />,
          )
        } else {
          nodes.push(<ToolTimeline key={`t-${start}`} tools={single.tools} density={density} />)
        }
      }
    }
    return <>{nodes}</>
  }

  return (
    <>
      {blocks.map((block, idx) => {
        if (block.kind === 'reasoning') {
          return (
            <ReasoningBlockView
              key={`r-${idx}`}
              text={block.text}
              reasoningTokens={block.reasoningTokens}
              streaming={Boolean(msg.streaming && idx === lastIdx)}
              density={density}
            />
          )
        }
        if (block.kind === 'tools') {
          return <ToolTimeline key={`t-${idx}`} tools={block.tools} density={density} />
        }
        return <MarkdownBody key={`m-${idx}`} content={block.text} />
      })}
    </>
  )
}
