import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MutableRefObject, type RefObject } from 'react'
import { AlertCircle, ArrowUp, CornerDownRight, FileDiff, FileText, Paperclip, Plus, Quote, Shield, Square, X } from 'lucide-react'
import type { ComposerAttachment, ConfigurableProviderInfo, ModelCatalogEntry, PermissionMode, ReasoningEffort, SendMessageOptions, SessionItem } from '../bridge/types'
import { isMacPlatform } from '../keyboard/registry'
import { EffortPicker, ModelPicker } from './ModelEffortPicker'
import { SessionTelemetryStrip } from './SessionTelemetryStrip'

export interface ComposerDraftOverride { text: string; attachments?: ComposerAttachment[]; nonce: number }
export type ComposerTextareaRef = MutableRefObject<HTMLTextAreaElement | null> | RefObject<HTMLTextAreaElement>
interface FloatingComposerProps {
  session: SessionItem; disabled: boolean; isLiveMode?: boolean
  onSend: (text: string, mode: 'send' | 'queue' | 'steer', opts?: SendMessageOptions) => void
  onStop: () => void; draftOverride?: ComposerDraftOverride | null; onDraftConsumed?: () => void
  diffCommentsCount?: number; onClearDiffComments?: () => void; workspaceFiles?: string[]
  textareaRef?: ComposerTextareaRef; onFocusComposer?: () => void; onOpenModelSettings?: (provider?: string) => void
  onCompactContext?: () => void
  activeModels?: readonly ModelCatalogEntry[]; configurableProviders?: readonly ConfigurableProviderInfo[]
  effortByModel?: Readonly<Record<string, string>>; activeProvider?: string
  onSelectModel?: (provider: string, model: string, effort?: string) => void
}

const PERM_OPTIONS: ReadonlyArray<{ mode: PermissionMode; label: string; desc: string }> = [
  { mode: 'plan', label: 'Plan 只读', desc: '仅读取分析并输出方案，禁止写入与命令执行' },
  { mode: 'default', label: '默认审批', desc: '写文件与执行命令前均需人工确认' },
  { mode: 'auto-edit', label: '自动编辑', desc: '自动允许工作区内文件写入，命令仍需审批' },
  { mode: 'full-access', label: '完全访问', desc: '跳过全部审批直接执行，仅限受控环境' },
]
const SLASH_CMDS = [
  { id: '/plan', label: '/plan', detail: '切换至只读规划思路并列出改动步骤' },
  { id: '/diff', label: '/diff', detail: '总结当前分支改动并检查潜在回归' },
  { id: '/test', label: '/test', detail: '运行相关测试并定位失败原因' },
  { id: '/compact', label: '/compact', detail: '压缩上下文历史并保留关键约束' },
]

export function FloatingComposer({
  session, disabled, isLiveMode = false, onSend, onStop, draftOverride, onDraftConsumed, diffCommentsCount = 0,
  onClearDiffComments, workspaceFiles = [], textareaRef: externalTaRef, onFocusComposer, onOpenModelSettings,
  onCompactContext, activeModels = [], configurableProviders = [], effortByModel = {}, activeProvider, onSelectModel,
}: FloatingComposerProps) {
  const [draft, setDraft] = useState(session.draftPrefill ?? ''); const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [openPop, setOpenPop] = useState<'attach' | 'perm' | 'model' | 'effort' | null>(null); const [confirmFull, setConfirmFull] = useState(false)
  const [permMode, setPermMode] = useState<PermissionMode>(session.permissionPreset ?? 'default')
  const [provider, setProvider] = useState<string | undefined>(session.provider ?? activeProvider)
  const [modelName, setModelName] = useState<string | undefined>(session.model); const [effort, setEffort] = useState<ReasoningEffort | undefined>(session.effort)
  const [modHeld, setModHeld] = useState(false); const [suggestIdx, setSuggestIdx] = useState(0); const [needModelWarn, setNeedModelWarn] = useState(false)
  const cardRef = useRef<HTMLDivElement | null>(null); const taRef = useRef<HTMLTextAreaElement | null>(null)
  const bindTextarea = (el: HTMLTextAreaElement | null) => { taRef.current = el; if (externalTaRef) (externalTaRef as MutableRefObject<HTMLTextAreaElement | null>).current = el }

  useEffect(() => {
    setPermMode(session.permissionPreset ?? 'default'); setProvider(session.provider ?? activeProvider)
    setModelName(session.model); setEffort(session.effort); setDraft(session.draftPrefill ?? ''); setAttachments([]); setNeedModelWarn(false)
    if (session.draftPrefill) window.setTimeout(() => taRef.current?.focus(), 0)
  }, [session.id, session.draftPrefill])
  useEffect(() => {
    if (session.provider) setProvider(session.provider); else if (activeProvider && !provider) setProvider(activeProvider)
    if (session.model) setModelName(session.model); if (session.effort) setEffort(session.effort)
  }, [session.provider, session.model, session.effort, activeProvider])
  useEffect(() => {
    if (!draftOverride) return
    setDraft(draftOverride.text); if (draftOverride.attachments) setAttachments(draftOverride.attachments)
    onDraftConsumed?.(); window.setTimeout(() => taRef.current?.focus(), 0)
  }, [draftOverride?.nonce])
  useLayoutEffect(() => {
    const el = taRef.current; if (!el) return
    el.style.height = 'auto'; el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`
  }, [draft, session.id])

  useEffect(() => {
    const kd = (e: globalThis.KeyboardEvent) => { if (e.key === 'Meta' || e.key === 'Control') setModHeld(true) }
    const ku = (e: globalThis.KeyboardEvent) => { if (e.key === 'Meta' || e.key === 'Control') setModHeld(false) }
    const bl = () => setModHeld(false)
    const md = (e: MouseEvent) => { if (cardRef.current && !cardRef.current.contains(e.target as Node)) { setOpenPop(null); setConfirmFull(false) } }
    window.addEventListener('keydown', kd); window.addEventListener('keyup', ku); window.addEventListener('blur', bl); window.addEventListener('mousedown', md)
    return () => { window.removeEventListener('keydown', kd); window.removeEventListener('keyup', ku); window.removeEventListener('blur', bl); window.removeEventListener('mousedown', md) }
  }, [])

  const configuredModelsCount = useMemo(() => activeModels.filter((m) => m.configured).length, [activeModels])
  const noModelConfigured = (isLiveMode || activeModels.length === 0) && configuredModelsCount === 0
  useEffect(() => { if (!noModelConfigured) setNeedModelWarn(false) }, [noModelConfigured])

  const activeToken = /(?:^|\s)([/@][\w./-]*)$/.exec(draft)?.[1] ?? null
  const suggestions = useMemo(() => {
    if (!activeToken) return []
    const q = activeToken.slice(1).toLowerCase()
    return activeToken.startsWith('/')
      ? SLASH_CMDS.filter((c) => c.id.slice(1).includes(q)).map((c) => ({ ...c, kind: 'cmd' as const }))
      : workspaceFiles.filter((f) => f.toLowerCase().includes(q)).slice(0, 6).map((f) => ({ id: f, label: `@${f}`, detail: '引用工作区文件', kind: 'file' as const }))
  }, [activeToken, workspaceFiles])

  const isRunning = session.status === 'running'
  const hasContent = draft.trim().length > 0 || attachments.length > 0 || diffCommentsCount > 0
  const permLabel = PERM_OPTIONS.find((p) => p.mode === permMode)?.label ?? '默认审批'
  const activeMode: 'send' | 'queue' | 'steer' = isRunning ? (modHeld ? 'steer' : 'queue') : 'send'
  const mod = isMacPlatform() ? '⌘' : 'Ctrl+'

  const applySuggestion = (item: { id: string; label: string; kind: 'cmd' | 'file' }) => {
    if (!activeToken) return
    const start = draft.lastIndexOf(activeToken)
    if (item.kind === 'file') {
      setDraft(draft.slice(0, start).trimEnd())
      setAttachments((p) => (p.some((a) => a.label === item.id) ? p : [...p, { id: `att-${Date.now()}`, kind: 'file', label: item.id }]))
    } else setDraft(`${draft.slice(0, start)}${item.label} `)
    setSuggestIdx(0); taRef.current?.focus()
  }
  const submit = (mode: 'send' | 'queue' | 'steer') => {
    const clean = draft.trim()
    if ((!clean && attachments.length === 0 && diffCommentsCount === 0) || disabled) return
    if (noModelConfigured) { setNeedModelWarn(true); return }
    const merged: ComposerAttachment[] = [...attachments, ...(diffCommentsCount > 0 ? [{ id: `diff-${Date.now()}`, kind: 'diff_comments' as const, label: `Diff 批注 (${diffCommentsCount})`, count: diffCommentsCount }] : [])]
    onSend(clean, mode, { mode, attachments: merged.length ? merged : undefined, permissionPreset: permMode, model: modelName, effort })
    setDraft(''); setAttachments([]); if (diffCommentsCount > 0) onClearDiffComments?.()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSuggestIdx((i) => (i + 1) % suggestions.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSuggestIdx((i) => (i - 1 + suggestions.length) % suggestions.length); return }
      if (e.key === 'Escape') { e.preventDefault(); setDraft((d) => `${d} `); return }
      if (e.key === 'Enter' && !e.shiftKey) { const hit = suggestions[Math.min(suggestIdx, suggestions.length - 1)]; if (hit) { e.preventDefault(); applySuggestion(hit); return } }
    }
    if (e.key === 'Escape' && openPop) { setOpenPop(null); setConfirmFull(false); return }
    if (e.key !== 'Enter' || e.shiftKey) return
    e.preventDefault(); submit(isRunning ? (e.metaKey || e.ctrlKey ? 'steer' : 'queue') : 'send')
  }
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text/plain')
    if (text.length < 260 && text.split('\n').length < 6) return
    e.preventDefault(); setAttachments((p) => [...p, { id: `paste-${Date.now()}`, kind: 'paste', label: `粘贴片段 (${text.split('\n').length} 行)`, detail: text.slice(0, 120) }])
  }
  const togglePop = (pop: 'attach' | 'perm') => { setOpenPop(openPop === pop ? null : pop); setConfirmFull(false) }
  const appendTrigger = (sym: string) => { setDraft((d) => `${d}${d && !d.endsWith(' ') ? ' ' : ''}${sym}`); setOpenPop(null); taRef.current?.focus() }
  const placeholder = disabled ? '主机已离线，重连后可继续' : noModelConfigured ? '请先配置模型后再发送消息…' : isRunning ? `继续输入… Enter 排队 · ${mod}Enter 纠偏` : '输入消息，/ 命令，@ 文件…'

  return (
    <div className="composer-inner">
      {noModelConfigured && (
        <div className={`composer-warn-bar ${needModelWarn ? 'emphasized' : ''}`} role="status" data-testid="composer-no-model-banner">
          <span className="composer-inline"><AlertCircle size={13} style={{ color: 'var(--metis-status-working)', flexShrink: 0 }} /><span>请先配置至少一个模型或 API Key</span></span>
          <button type="button" className="btn-primary composer-warn-btn" onClick={() => onOpenModelSettings?.()}>去配置模型 →</button>
        </div>
      )}
      <div className="composer-card" ref={cardRef}>
        {(attachments.length > 0 || diffCommentsCount > 0) && (
          <div className="composer-tray" data-testid="composer-tray">
            {attachments.map((att) => <span key={att.id} className="composer-att-chip mono" title={att.detail ?? att.label}>{att.kind === 'quote' ? <Quote size={11} /> : <FileText size={11} />}<span className="composer-att-label">{att.label}</span><button type="button" className="composer-att-remove" aria-label={`移除 ${att.label}`} onClick={() => setAttachments((p) => p.filter((x) => x.id !== att.id))}><X size={11} /></button></span>)}
            {diffCommentsCount > 0 && <span className="composer-att-chip diff mono"><FileDiff size={11} /><span className="composer-att-label">Diff 批注 ({diffCommentsCount})</span>{onClearDiffComments && <button type="button" className="composer-att-remove" aria-label="清空 Diff 批注" onClick={onClearDiffComments}><X size={11} /></button>}</span>}
          </div>
        )}
        <div className="composer-editor-anchor">
          {suggestions.length > 0 && (
            <div className="popover-menu composer-suggest-menu" data-testid="composer-suggest-menu">
              <div className="popover-label">{activeToken?.startsWith('/') ? '斜杠命令' : '引用工作区文件'}</div>
              {suggestions.map((item, idx) => <button key={item.id} type="button" className={`popover-item ${idx === Math.min(suggestIdx, suggestions.length - 1) ? 'active' : ''}`} onMouseDown={(e) => { e.preventDefault(); applySuggestion(item) }}><span className="mono">{item.label}</span><span className="perm-item-desc">{item.detail}</span></button>)}
            </div>
          )}
          <textarea ref={bindTextarea} className="composer-textarea" value={draft} disabled={disabled} rows={1} onFocus={onFocusComposer} onChange={(e) => { setDraft(e.target.value); setSuggestIdx(0) }} onKeyDown={onKeyDown} onPaste={onPaste} placeholder={placeholder} />
        </div>
        <div className="composer-toolbar">
          <div className="composer-left">
            <div className="pop-anchor">
              <button type="button" className="icon-btn icon-btn-sm" disabled={disabled} onClick={() => togglePop('attach')} aria-label="添加上下文或附件" title="添加文件、引用或命令"><Plus size={14} /></button>
              {openPop === 'attach' && (
                <div className="popover-menu">
                  <button type="button" className="popover-item" onClick={() => appendTrigger('@')}><span className="composer-inline"><Paperclip size={13} /> 引用工作区文件</span><span className="kbd mono">@</span></button>
                  <button type="button" className="popover-item" onClick={() => { setAttachments((p) => [...p, { id: `q-${Date.now()}`, kind: 'quote', label: `上下文引用 · ${session.branch}` }]); setOpenPop(null) }}><span className="composer-inline"><Quote size={13} /> 附加当前分支引用</span></button>
                  <button type="button" className="popover-item" onClick={() => appendTrigger('/')}><span>插入斜杠命令</span><span className="kbd mono">/</span></button>
                </div>
              )}
            </div>
            <div className="pop-anchor">
              <button type="button" className={`composer-chip ${permMode === 'full-access' ? 'danger' : ''}`} disabled={disabled} onClick={() => togglePop('perm')}><Shield size={12} /><span>{permLabel}</span></button>
              {openPop === 'perm' && (
                <div className="popover-menu perm-popover">
                  <div className="popover-label">权限模式</div>
                  {PERM_OPTIONS.map((opt) => (
                    <button key={opt.mode} type="button" className={`popover-item perm-item ${permMode === opt.mode ? 'active' : ''}`} onClick={() => { if (opt.mode === 'full-access' && permMode !== 'full-access') { setConfirmFull(true); return } setPermMode(opt.mode); setConfirmFull(false); setOpenPop(null) }}>
                      <span className="perm-item-head"><span>{opt.label}</span>{opt.mode === 'full-access' && <span className="perm-risk-tag">高风险</span>}</span>
                      <span className="perm-item-desc">{opt.desc}</span>
                    </button>
                  ))}
                  {confirmFull && (
                    <div className="perm-confirm-box" data-testid="full-access-confirm">
                      <span>切入完全访问将跳过全部命令与文件写入审批，确认继续？</span>
                      <div className="perm-confirm-actions">
                        <button type="button" className="btn-secondary" onClick={() => setConfirmFull(false)}>取消</button>
                        <button type="button" className="btn-danger" onClick={() => { setPermMode('full-access'); setConfirmFull(false); setOpenPop(null) }}>确认启用</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="composer-right">
            <ModelPicker
              models={activeModels}
              providers={configurableProviders}
              activeProvider={provider ?? activeProvider}
              activeModel={modelName}
              effortByModel={effortByModel}
              activeEffort={effort}
              disabled={disabled}
              open={openPop === 'model'}
              onOpenChange={(next) => { setOpenPop(next ? 'model' : null); setConfirmFull(false) }}
              onSelectModel={(p, m, eff) => { setProvider(p); setModelName(m); setEffort(eff); onSelectModel?.(p, m, eff) }}
              onOpenModelSettings={onOpenModelSettings}
              onReturnFocus={() => taRef.current?.focus()}
            />
            <EffortPicker
              models={activeModels}
              activeProvider={provider ?? activeProvider}
              activeModel={modelName}
              effortByModel={effortByModel}
              activeEffort={effort}
              disabled={disabled}
              open={openPop === 'effort'}
              onOpenChange={(next) => { setOpenPop(next ? 'effort' : null); setConfirmFull(false) }}
              onSelectModel={(p, m, eff) => { setProvider(p); setModelName(m); setEffort(eff); onSelectModel?.(p, m, eff) }}
              onReturnFocus={() => taRef.current?.focus()}
            />
            {isRunning && <button type="button" className="btn-danger composer-action-btn" onClick={onStop} aria-label="停止运行"><Square size={11} /><span>停止</span></button>}
            {(!isRunning || hasContent) && (
              <button type="button" className={`${activeMode === 'steer' ? 'btn-secondary' : 'btn-primary'} composer-action-btn`} disabled={disabled || !hasContent || noModelConfigured} onClick={() => submit(activeMode)} title={noModelConfigured ? '请先配置模型' : isRunning ? `Enter 排队 · ${mod}Enter 纠偏` : '发送 (Enter)'}>
                {activeMode === 'steer' ? <CornerDownRight size={13} /> : <ArrowUp size={13} />}<span>{activeMode === 'steer' ? 'Steer' : activeMode === 'queue' ? '排队' : '发送'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
      <SessionTelemetryStrip session={session} activeModelsCount={configuredModelsCount} onCompactContext={onCompactContext} onOpenModelSettings={() => onOpenModelSettings?.()} />
    </div>
  )
}
