import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Check, Eye, EyeOff, RotateCcw, X } from 'lucide-react'
import type { SchemaFieldDescriptor, SettingsNamespaceSchema } from '../bridge/types'
import { MetisSelect, MetisSwitch } from './primitives/index'

export interface SchemaFormProps {
  schema: SettingsNamespaceSchema
  onSave: (patch: Record<string, unknown>, expectedRevision?: number) => Promise<void> | void
}

function toJsonString(value: unknown): string {
  try { return JSON.stringify(value ?? {}, null, 2) } catch { return '{}' }
}

function isSameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

export function SchemaForm({ schema, onSave }: SchemaFormProps) {
  const baselineJson = useMemo(() => JSON.stringify(schema.values), [schema.values])
  const [draft, setDraft] = useState<Record<string, unknown>>(() => structuredClone(schema.values))
  const [jsonText, setJsonText] = useState<Record<string, string>>({})
  const [jsonErrors, setJsonErrors] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [chipDrafts, setChipDrafts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearSavedTimer = () => {
    if (savedTimerRef.current !== null) { clearTimeout(savedTimerRef.current); savedTimerRef.current = null }
  }

  useEffect(() => () => clearSavedTimer(), [])
  useEffect(() => {
    clearSavedTimer()
    setDraft(structuredClone(schema.values)); setJsonText({}); setJsonErrors({}); setChipDrafts({}); setSaved(false)
  }, [schema.namespace, baselineJson])

  const readOnly = schema.writable === false
  const secretFieldKeys = useMemo(
    () => new Set(schema.fields.filter((f) => f.type === 'secret').map((f) => f.key)),
    [schema.fields],
  )
  const dirtyPatch = useMemo(() => {
    const patch: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(draft)) {
      if (secretFieldKeys.has(key)) {
        if (typeof val === 'string' && val.length > 0 && val !== schema.values[key]) patch[key] = val
        continue
      }
      if (!isSameValue(val, schema.values[key])) patch[key] = val
    }
    return patch
  }, [draft, schema.values, secretFieldKeys])

  const hasErrors = Object.keys(jsonErrors).length > 0
  const isDirty = !readOnly && (hasErrors || Object.keys(dirtyPatch).length > 0)

  const setField = (key: string, value: unknown) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
    setSaved(false)
  }

  const commitChips = (field: SchemaFieldDescriptor, raw: string) => {
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length === 0) return
    const current = Array.isArray(draft[field.key]) ? [...(draft[field.key] as unknown[])] : []
    for (const part of parts) {
      const item: unknown = field.itemType === 'number' ? Number(part) : part
      if (field.itemType === 'number' && Number.isNaN(item as number)) continue
      if (!current.includes(item)) current.push(item)
    }
    setField(field.key, current)
    setChipDrafts((prev) => ({ ...prev, [field.key]: '' }))
  }

  const removeChip = (key: string, idx: number) => {
    const current = Array.isArray(draft[key]) ? [...(draft[key] as unknown[])] : []
    current.splice(idx, 1)
    setField(key, current)
  }

  const updateJson = (key: string, raw: string) => {
    setJsonText((prev) => ({ ...prev, [key]: raw }))
    setSaved(false)
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        setJsonErrors((prev) => ({ ...prev, [key]: '请输入合法的 JSON 对象（例如 {"key": 1}）' }))
        return
      }
      setDraft((prev) => ({ ...prev, [key]: parsed }))
      setJsonErrors((prev) => { const next = { ...prev }; delete next[key]; return next })
    } catch {
      setJsonErrors((prev) => ({ ...prev, [key]: 'JSON 语法错误，修正后方可保存' }))
    }
  }

  const handleReset = () => {
    clearSavedTimer()
    setDraft(structuredClone(schema.values))
    setJsonText({}); setJsonErrors({}); setChipDrafts({}); setSaved(false)
  }

  const handleSave = async () => {
    if (readOnly || !isDirty || hasErrors || saving) return
    setSaving(true)
    try {
      await onSave(structuredClone(dirtyPatch), schema.revision)
      clearSavedTimer()
      setSaved(true)
      savedTimerRef.current = setTimeout(() => { savedTimerRef.current = null; setSaved(false) }, 2200)
    } finally { setSaving(false) }
  }

  const renderControl = (field: SchemaFieldDescriptor) => {
    const val = field.key in draft ? draft[field.key] : field.defaultValue
    if (field.type === 'boolean') {
      const checked = Boolean(val)
      return (
        <MetisSwitch
          checked={checked}
          disabled={readOnly}
          aria-label={field.label}
          onChange={(next) => !readOnly && setField(field.key, next)}
        />
      )
    }
    if (field.type === 'select') {
      return (
        <MetisSelect
          className="st-select"
          aria-label={field.label}
          size="sm"
          disabled={readOnly}
          value={typeof val === 'string' ? val : ''}
          options={(field.options ?? []).map((opt) => ({
            value: opt.value,
            label: opt.label,
          }))}
          onChange={(nextVal) => setField(field.key, nextVal)}
        />
      )
    }
    if (field.type === 'number') {
      const numVal = typeof val === 'number' && Number.isFinite(val) ? String(val) : ''
      return (
        <input type="number" className="st-input st-input-num tnum" aria-label={field.label} disabled={readOnly} value={numVal}
          min={field.min} max={field.max} step={field.step ?? 1}
          onChange={(e) => {
            if (e.target.value === '') { setField(field.key, undefined); return }
            const parsed = Number(e.target.value)
            if (Number.isFinite(parsed)) setField(field.key, parsed)
          }} />
      )
    }
    if (field.type === 'secret') {
      const shown = Boolean(revealed[field.key])
      const isConfigured = schema.secretStates?.[field.key] === true
      const placeholder = field.placeholder ?? (isConfigured ? '已配置（留空保持不变）' : undefined)
      return (
        <div className="st-secret-wrap">
          <input type={shown ? 'text' : 'password'} className="st-input mono" aria-label={field.label} disabled={readOnly}
            placeholder={placeholder} value={typeof val === 'string' ? val : ''}
            onChange={(e) => setField(field.key, e.target.value)} />
          <button type="button" className="icon-btn icon-btn-sm st-secret-btn" disabled={readOnly}
            aria-label={shown ? `隐藏 ${field.label}` : `显示 ${field.label}`} title={shown ? '隐藏密钥' : '显示密钥'}
            onClick={() => setRevealed((p) => ({ ...p, [field.key]: !p[field.key] }))}>
            {shown ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
        </div>
      )
    }
    if (field.type === 'array') {
      const items = Array.isArray(val) ? val : []
      const inputVal = chipDrafts[field.key] ?? ''
      return (
        <div className="st-chip-box">
          {items.map((item, idx) => (
            <span key={`${String(item)}-${idx}`} className="st-chip mono">
              <span>{String(item)}</span>
              {!readOnly && <button type="button" aria-label={`移除 ${String(item)}`} onClick={() => removeChip(field.key, idx)}><X size={11} /></button>}
            </span>
          ))}
          <input type="text" className="st-chip-input" aria-label={`添加 ${field.label}`} disabled={readOnly} placeholder={readOnly ? '' : '回车或逗号添加'}
            value={inputVal}
            onChange={(e) => {
              const next = e.target.value
              if (next.includes(',')) commitChips(field, next)
              else setChipDrafts((prev) => ({ ...prev, [field.key]: next }))
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && inputVal.trim()) { e.preventDefault(); commitChips(field, inputVal) }
              else if (e.key === 'Backspace' && !inputVal && items.length > 0) removeChip(field.key, items.length - 1)
            }}
            onBlur={() => { if (inputVal.trim()) commitChips(field, inputVal) }} />
        </div>
      )
    }
    return (
      <input type="text" className="st-input" aria-label={field.label} disabled={readOnly} placeholder={field.placeholder}
        value={typeof val === 'string' ? val : ''} onChange={(e) => setField(field.key, e.target.value)} />
    )
  }

  return (
    <div className="st-section">
      <div>
        <div className="st-section-title">{schema.title}</div>
        {schema.description && <div className="st-row-desc">{schema.description}</div>}
      </div>
      {readOnly && <div className="st-hint-banner">当前节点配置为只读模式，仅可查看，无法修改保存。</div>}
      {schema.fields.length === 0 ? (
        <div className="st-muted">该配置分组暂无可调整字段。</div>
      ) : (
        <>
          <div className="st-list">
            {schema.fields.map((field) => {
              const isObj = field.type === 'object'
              const rawJson = jsonText[field.key] ?? toJsonString(draft[field.key] ?? field.defaultValue)
              const err = jsonErrors[field.key]
              return (
                <div key={field.key} className={`st-row ${isObj || field.type === 'array' ? 'align-start' : ''}`}>
                  {isObj ? (
                    <div className="st-field-stack">
                      <div className="st-row-meta"><span className="st-row-label">{field.label}</span>{field.description && <span className="st-row-desc">{field.description}</span>}</div>
                      <textarea className="st-textarea mono" aria-label={field.label} disabled={readOnly} value={rawJson} onChange={(e) => updateJson(field.key, e.target.value)} />
                      {err && <div className="st-error"><AlertCircle size={12} /><span>{err}</span></div>}
                    </div>
                  ) : (
                    <>
                      <div className="st-row-meta"><span className="st-row-label">{field.label}</span>{field.description && <span className="st-row-desc">{field.description}</span>}</div>
                      <div className="st-row-ctrl">{renderControl(field)}</div>
                    </>
                  )}
                </div>
              )
            })}
          </div>
          <div className="st-action-bar">
            <div>
              {readOnly ? <span className="st-muted">只读</span>
                : saved ? <span className="st-saved-badge"><Check size={13} /><span>已保存</span></span>
                : isDirty ? <span className="st-muted">未保存</span>
                : <span className="st-muted">已同步</span>}
            </div>
            <div className="st-row-ctrl">
              <button type="button" className="btn-secondary" disabled={readOnly || !isDirty || saving} onClick={handleReset}><RotateCcw size={12} /><span>重置</span></button>
              <button type="button" className="btn-primary" disabled={readOnly || !isDirty || hasErrors || saving} onClick={() => void handleSave()}><Check size={12} /><span>{saving ? '保存中…' : '保存'}</span></button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
