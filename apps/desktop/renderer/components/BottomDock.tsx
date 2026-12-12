import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, HelpCircle, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import type { ApprovalDecision, PendingApproval, PendingQuestion } from '../bridge/types'

interface BottomDockProps {
  approval: PendingApproval | null
  question: PendingQuestion | null
  onResolveApproval: (id: string, decision: 'allow' | 'deny', redirectNote?: string) => void
  onAnswerQuestion: (id: string, answer: string) => void
  onRespondApproval?: (id: string, decision: ApprovalDecision, redirectNote?: string) => void
  onRespondQuestion?: (id: string, answer: string) => void
}

function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  const tag = el?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el?.isContentEditable)
}

export function BottomDock({
  approval, question, onResolveApproval, onAnswerQuestion, onRespondApproval, onRespondQuestion,
}: BottomDockProps) {
  const [redirectNote, setRedirectNote] = useState('')
  const [customAnswer, setCustomAnswer] = useState('')
  const [selectedOpt, setSelectedOpt] = useState<string | null>(null)
  const [folded, setFolded] = useState(false)
  const redirectInputRef = useRef<HTMLInputElement | null>(null)
  const customInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => { setRedirectNote('') }, [approval?.id])
  useEffect(() => { setCustomAnswer(''); setSelectedOpt(null); setFolded(false) }, [question?.id])

  const submitApproval = (id: string, decision: ApprovalDecision, note?: string) => {
    if (onRespondApproval) onRespondApproval(id, decision, note)
    else onResolveApproval(id, decision === 'deny' ? 'deny' : 'allow', note)
  }

  const submitQuestion = (id: string, answer: string) => {
    if (onRespondQuestion) onRespondQuestion(id, answer)
    else onAnswerQuestion(id, answer)
  }

  useEffect(() => {
    if (!approval) return
    const isDestructive = approval.riskLevel === 'destructive'
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || isEditable(e.target)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'n') { e.preventDefault(); submitApproval(approval.id, 'deny', redirectNote); return }
      if (key === 'r') { e.preventDefault(); redirectInputRef.current?.focus(); return }
      if (isDestructive) {
        if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); submitApproval(approval.id, 'allow_once') }
        return
      }
      if (key === '1' || key === 'y') { e.preventDefault(); submitApproval(approval.id, 'allow_once') }
      else if (key === '2') { e.preventDefault(); submitApproval(approval.id, 'allow_session') }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [approval, redirectNote, onRespondApproval, onResolveApproval])

  useEffect(() => {
    if (!question) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || isEditable(e.target)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Tab') { e.preventDefault(); setFolded((v) => !v); return }
      if (folded) return
      const key = e.key.toLowerCase()
      if (key === 'o') { e.preventDefault(); customInputRef.current?.focus(); return }
      if (e.key >= '1' && e.key <= '4') {
        const hit = question.options.find((opt) => opt.key === e.key)
        if (hit) { e.preventDefault(); setSelectedOpt(hit.label); setCustomAnswer('') }
      } else if (e.key === 'Enter' && selectedOpt) {
        e.preventDefault(); submitQuestion(question.id, selectedOpt)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [question, folded, selectedOpt, onRespondQuestion, onAnswerQuestion])

  if (approval) {
    const isDestructive = approval.riskLevel === 'destructive'
    return (
      <div className="dock-card approval" data-testid="approval-dock">
        <div className="dock-head">
          <div className="dock-title approval">
            <ShieldAlert size={15} />
            <span>{isDestructive ? '权限审批 · 高危' : '权限审批 · 写入'} ({approval.toolName})</span>
          </div>
          <span className="dock-stamp mono">{approval.hostName} · {approval.cwd}</span>
        </div>

        <pre className="msg-code mono">{approval.command}</pre>
        <div style={{ fontSize: 12, color: 'var(--metis-text-secondary)' }}>{approval.reason}</div>

        <div className="dock-actions">
          <div className="dock-input-wrap">
            <input
              ref={redirectInputRef} type="text" className="dock-input" value={redirectNote}
              onChange={(e) => setRedirectNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Escape') { e.currentTarget.blur(); return }
                if (e.key === 'Enter') { e.preventDefault(); submitApproval(approval.id, 'deny', redirectNote) }
              }}
              placeholder="拒绝并补充指引（可选）…"
            />
            <span className="kbd mono" title="按 R 聚焦指引输入框">R</span>
          </div>
          <button type="button" className="btn-secondary" onClick={() => submitApproval(approval.id, 'deny', redirectNote)}>
            <X size={13} />
            <span>{redirectNote.trim() ? '拒绝并补充指引' : '拒绝'}</span>
            <kbd className="dock-kbd">N</kbd>
          </button>
          {!isDestructive && (
            <button type="button" className="btn-secondary" onClick={() => submitApproval(approval.id, 'allow_session')}>
              <ShieldCheck size={13} />
              <span>本会话允许</span>
              <kbd className="dock-kbd">2</kbd>
            </button>
          )}
          <button type="button" className={isDestructive ? 'btn-danger' : 'btn-primary'} onClick={() => submitApproval(approval.id, 'allow_once')}>
            <Check size={13} />
            <span>允许一次</span>
            <kbd className="dock-kbd">{isDestructive ? '⇧↵' : '1'}</kbd>
          </button>
        </div>
      </div>
    )
  }

  if (question) {
    const chosen = selectedOpt ?? customAnswer.trim()
    return (
      <div className="dock-card question" data-testid="question-dock">
        <div className="dock-head">
          <div className="dock-title question">
            <HelpCircle size={15} />
            <span>等待你的确认</span>
            <span className="dock-subhint">1–4 选择 · O 自定义</span>
          </div>
          <button
            type="button" className="dock-fold-btn" onClick={() => setFolded((v) => !v)}
            aria-label={folded ? '展开问题卡' : '折叠问题卡以查看上下文'}
            title={folded ? '展开问题卡 (Tab)' : '临时折叠对照上下文 (Tab)'}
          >
            <span className="kbd mono">Tab</span>
            {folded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>

        <div style={{ fontSize: 13, fontWeight: 500 }}>{question.prompt}</div>

        {!folded && (
          <>
            <div className="dock-options">
              {question.options.map((opt) => (
                <button
                  key={opt.key} type="button"
                  className={`dock-option ${selectedOpt === opt.label ? 'selected' : ''}`}
                  onClick={() => { setSelectedOpt(opt.label); setCustomAnswer('') }}
                >
                  <span className="kbd mono">{opt.key}</span>
                  <span className="dock-opt-copy">
                    <span style={{ fontWeight: 500 }}>{opt.label}</span>
                    <span className="dock-opt-detail">{opt.detail}</span>
                  </span>
                </button>
              ))}
            </div>

            <div className="dock-actions">
              <div className="dock-input-wrap">
                <input
                  ref={customInputRef} type="text" className="dock-input" value={customAnswer}
                  onChange={(e) => { setCustomAnswer(e.target.value); if (e.target.value.trim()) setSelectedOpt(null) }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Escape') { e.currentTarget.blur(); return }
                    if (e.key === 'Enter' && chosen) { e.preventDefault(); submitQuestion(question.id, chosen) }
                  }}
                  placeholder="或输入自定义回答…"
                />
                <span className="kbd mono" title="按 O 聚焦自定义回答">O</span>
              </div>
              <button type="button" className="btn-primary" disabled={!chosen} onClick={() => { if (chosen) submitQuestion(question.id, chosen) }}>
                <span>提交回答</span>
                <kbd className="dock-kbd">↵</kbd>
              </button>
            </div>
          </>
        )}
      </div>
    )
  }

  return null
}
