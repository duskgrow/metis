import { useState } from 'react'
import { ChevronDown, ChevronRight, Layers, Sparkles } from 'lucide-react'
import type { AssistantBlock, MessageItem, ReadingDensity, SystemContextNote } from '../bridge/types'
import { MarkdownBody } from './MarkdownBody'
import { ToolTimeline } from './ToolTimeline'

export function SystemContextRow({ note, density }: { note: SystemContextNote; density: ReadingDensity }) {
  const [open, setOpen] = useState(density === 'detailed')
  if (density === 'compact') return null
  return (
    <div className="sys-ctx-row">
      <button type="button" className="sys-ctx-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Layers size={12} className="sys-ctx-icon" />
        <span className="sys-ctx-label">{note.label}</span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && <pre className="sys-ctx-detail mono">{note.detail}</pre>}
    </div>
  )
}

function ReasoningBlockView({ text, streaming, density }: { text: string; streaming?: boolean; density: ReadingDensity }) {
  const [open, setOpen] = useState(density === 'detailed')
  const preview = text.replace(/\s+/g, ' ').trim()
  const charCount = text.trim().length
  return (
    <div className={`reasoning-card ${open ? 'open' : ''}`}>
      <button type="button" className="reasoning-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="reasoning-head">
          <Sparkles size={12} className="reasoning-icon" />
          <span>{streaming ? '思考中…' : '思考过程'}</span>
          {!open && preview && density !== 'compact' && <span className="reasoning-preview">{preview.slice(0, 72)}{preview.length > 72 ? '…' : ''}</span>}
        </span>
        <span className="reasoning-meta tnum">
          {charCount > 0 && <span>{charCount} 字</span>}
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>
      {open && <div className="reasoning-body">{text}</div>}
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
  return (
    <>
      {blocks.map((block, idx) => {
        if (block.kind === 'reasoning') {
          return (
            <ReasoningBlockView
              key={`r-${idx}`}
              text={block.text}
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
