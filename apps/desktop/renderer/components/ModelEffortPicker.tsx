import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronRight, Eye, Search, SlidersHorizontal, Sparkles } from 'lucide-react'
import type { ConfigurableProviderInfo, ModelCatalogEntry, ReasoningCapability } from '../bridge/types'
import { isMacPlatform } from '../keyboard/registry'

export interface ModelEffortPickerProps {
  models: readonly ModelCatalogEntry[]; providers: readonly ConfigurableProviderInfo[]
  activeProvider?: string; activeModel?: string; effortByModel: Readonly<Record<string, string>>
  activeEffort?: string; disabled?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void
  onSelectModel: (provider: string, model: string, effort?: string) => void; onOpenModelSettings?: (provider?: string) => void
}

const OFF_SET = new Set(['off', 'false', 'none', 'disabled'])
const GLYPHS: Readonly<Record<string, string>> = { anthropic: 'A', openai: 'O', google: 'G', kimi: 'K', deepseek: 'D', ollama: 'L' }
const glyphOf = (p: string, name: string): string => GLYPHS[p.toLowerCase()] ?? (name.trim()[0] ?? p.trim()[0] ?? 'M').toUpperCase()
const fmtCtx = (n?: number): string | null =>
  !n || !Number.isFinite(n) || n <= 0 ? null : n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}K`

function fuzzyMatch(haystack: string, needle: string): boolean {
  const q = needle.toLowerCase().trim(); if (!q) return true
  const h = haystack.toLowerCase(); if (h.includes(q)) return true
  let hi = 0; for (const ch of q) { const i = h.indexOf(ch, hi); if (i === -1) return false; hi = i + 1 }
  return true
}

function resolveEffort(m: ModelCatalogEntry, map: Readonly<Record<string, string>>, fallback?: string): string | undefined {
  const raw = map[`${m.provider}/${m.id}`] ?? fallback; const r = m.reasoning
  if (r.kind === 'none') return undefined
  if (r.kind === 'toggle') return !raw ? (r.defaultEnabled ? 'on' : 'off') : OFF_SET.has(raw.toLowerCase()) ? 'off' : 'on'
  return raw && r.levels.some((l) => l.id === raw) ? raw : r.defaultLevel
}

function EffortSignalGlyph({ reasoning, effort }: { reasoning: ReasoningCapability; effort?: string }) {
  if (reasoning.kind === 'none') return null
  if (reasoning.kind === 'toggle') {
    const on = effort ? !OFF_SET.has(effort.toLowerCase()) : reasoning.defaultEnabled
    return <span className={`mep-spark ${on ? 'on' : ''}`} aria-hidden="true">✦</span>
  }
  const { levels } = reasoning; if (levels.length === 0) return null
  const idx = Math.max(0, levels.findIndex((l) => l.id === effort)); const opt = levels[idx]
  const fill = (opt?.hint === 'intensive' || opt?.id === 'max' || opt?.id === 'xhigh') ? 'var(--metis-accent)' : 'currentColor'
  const w = levels.length * 3.5 - 1.5
  return (
    <span className="mep-bars" aria-hidden="true">
      <svg width={w} height={11} viewBox={`0 0 ${w} 11`}>
        {levels.map((lvl, i) => { const h = Math.round(3.5 + ((i + 1) / levels.length) * 6.5); return <rect key={lvl.id} x={i * 3.5} y={11 - h} width={2} height={h} rx={0.8} fill={i <= idx ? fill : 'var(--metis-border-strong)'} /> })}
      </svg>
    </span>
  )
}

export function ModelEffortPicker({
  models, providers, activeProvider, activeModel, effortByModel, activeEffort,
  disabled, open: controlledOpen, onOpenChange, onSelectModel, onOpenModelSettings,
}: ModelEffortPickerProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [query, setQuery] = useState(''); const [hiIdx, setHiIdx] = useState(0)
  const [navMode, setNavMode] = useState(false); const [showUnconf, setShowUnconf] = useState(false)
  const [draftEffort, setDraftEffort] = useState<Record<string, string>>({})
  const rootRef = useRef<HTMLDivElement | null>(null); const searchRef = useRef<HTMLInputElement | null>(null)
  const isOpen = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => { if (onOpenChange) onOpenChange(next); else setUncontrolledOpen(next) }

  const activeEntry = useMemo(() => (
    models.find((m) => m.id === activeModel && (!activeProvider || m.provider === activeProvider))
    ?? models.find((m) => m.id === activeModel) ?? models.find((m) => m.configured) ?? models[0] ?? null
  ), [models, activeModel, activeProvider])

  const grouped = useMemo(() => {
    const list: Array<{ provider: string; providerName: string; items: ModelCatalogEntry[] }> = []
    const map = new Map<string, { provider: string; providerName: string; items: ModelCatalogEntry[] }>()
    for (const m of models) {
      if (!m.configured || !fuzzyMatch(`${m.displayName} ${m.id} ${m.providerName} ${m.provider}`, query)) continue
      let g = map.get(m.provider)
      if (!g) { g = { provider: m.provider, providerName: m.providerName, items: [] }; map.set(m.provider, g); list.push(g) }
      g.items.push(m)
    }
    return list
  }, [models, query])

  const unconfigured = useMemo(() => {
    const seen = new Set<string>(); const out: Array<{ provider: string; displayName: string }> = []
    for (const p of providers) {
      if (p.hasKey || seen.has(p.provider)) continue
      if (fuzzyMatch(`${p.displayName} ${p.provider} ${(p.models ?? []).map((m) => `${m.id} ${m.name ?? ''}`).join(' ')}`, query)) { seen.add(p.provider); out.push({ provider: p.provider, displayName: p.displayName }) }
    }
    for (const m of models) {
      if (m.configured || seen.has(m.provider)) continue
      if (fuzzyMatch(`${m.providerName} ${m.provider} ${m.displayName} ${m.id}`, query)) { seen.add(m.provider); out.push({ provider: m.provider, displayName: m.providerName }) }
    }
    return out
  }, [providers, models, query])

  const flat = useMemo(() => grouped.flatMap((g) => g.items), [grouped])
  const clampedIdx = flat.length > 0 ? Math.min(hiIdx, flat.length - 1) : -1
  const highlighted = clampedIdx >= 0 ? (flat[clampedIdx] ?? null) : activeEntry

  useEffect(() => {
    if (!isOpen) return
    setQuery(''); setDraftEffort({}); setNavMode(false)
    const idx = activeEntry ? models.filter((m) => m.configured).findIndex((m) => m.provider === activeEntry.provider && m.id === activeEntry.id) : 0
    setHiIdx(idx >= 0 ? idx : 0); window.setTimeout(() => searchRef.current?.focus(), 0)
    const onDown = (e: MouseEvent) => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false) }
    window.addEventListener('mousedown', onDown); return () => window.removeEventListener('mousedown', onDown)
  }, [isOpen])

  if (models.length === 0) return (
    <button type="button" className="composer-chip" disabled={disabled} data-testid="model-effort-trigger" onClick={() => onOpenModelSettings?.()} title="前往设置配置模型与 API 密钥">
      <SlidersHorizontal size={12} /><span>配置模型</span>
    </button>
  )

  const getEffort = (m: ModelCatalogEntry): string | undefined =>
    draftEffort[`${m.provider}/${m.id}`] ?? resolveEffort(m, effortByModel, m.id === activeEntry?.id ? activeEffort : undefined)
  const commit = (m: ModelCatalogEntry, eff?: string) => { onSelectModel(m.provider, m.id, eff ?? getEffort(m)); setOpen(false) }

  const stepEffort = (m: ModelCatalogEntry, dir: -1 | 1) => {
    const r = m.reasoning; const key = `${m.provider}/${m.id}`; const isAct = activeEntry?.provider === m.provider && activeEntry?.id === m.id
    if (r.kind === 'toggle') {
      const next = getEffort(m) === 'on' ? 'off' : 'on'
      setDraftEffort((p) => ({ ...p, [key]: next })); if (isAct) onSelectModel(m.provider, m.id, next)
    } else if (r.kind === 'levels' && r.levels.length > 0) {
      const nextLvl = r.levels[Math.max(0, Math.min(r.levels.length - 1, Math.max(0, r.levels.findIndex((l) => l.id === getEffort(m))) + dir))]
      if (!nextLvl) return
      setDraftEffort((p) => ({ ...p, [key]: nextLvl.id })); if (isAct) onSelectModel(m.provider, m.id, nextLvl.id)
    }
  }

  const onPopoverKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); return }
    if (e.key === 'ArrowDown' && flat.length > 0) { e.preventDefault(); setNavMode(true); setHiIdx((i) => (i + 1) % flat.length); return }
    if (e.key === 'ArrowUp' && flat.length > 0) { e.preventDefault(); setNavMode(true); setHiIdx((i) => (i - 1 + flat.length) % flat.length); return }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && highlighted && (query === '' || navMode)) { e.preventDefault(); stepEffort(highlighted, e.key === 'ArrowRight' ? 1 : -1); return }
    if (e.key === 'Enter' && highlighted) { e.preventDefault(); commit(highlighted) }
  }

  const activeEff = activeEntry ? resolveEffort(activeEntry, effortByModel, activeEffort) : undefined
  const shortcut = isMacPlatform() ? '⌘⇧E' : 'Ctrl+Shift+E'
  const tooltip = !activeEntry ? shortcut
    : activeEntry.reasoning.kind === 'levels'
      ? `${activeEntry.displayName} · Effort: ${(activeEntry.reasoning.levels.find((l) => l.id === activeEff) ?? activeEntry.reasoning.levels[0])?.fullLabel ?? activeEff ?? ''} · ${shortcut}`
      : activeEntry.reasoning.kind === 'toggle'
        ? `${activeEntry.displayName} · ${activeEntry.reasoning.label ?? '思考'}: ${activeEff === 'on' ? '开' : '关'} · ${shortcut}`
        : `${activeEntry.displayName} · ${shortcut}`
  const hiEff = highlighted ? getEffort(highlighted) : undefined
  const expandUnconf = showUnconf || flat.length === 0 || query.trim().length > 0

  return (
    <div className="pop-anchor" ref={rootRef}>
      <button type="button" className="composer-chip mep-trigger" disabled={disabled} data-testid="model-effort-trigger" onClick={() => setOpen(!isOpen)} title={tooltip} aria-expanded={isOpen}>
        {activeEntry && <span className="mep-glyph mono">{glyphOf(activeEntry.provider, activeEntry.providerName)}</span>}
        <span className="mep-name">{activeEntry?.displayName ?? activeModel ?? '选择模型'}</span>
        {activeEntry && <EffortSignalGlyph reasoning={activeEntry.reasoning} effort={activeEff} />}
      </button>
      {isOpen && (
        <div className="popover-menu align-right mep-popover" data-testid="model-effort-popover" onKeyDown={onPopoverKeyDown}>
          <div className="model-search-box">
            <Search size={12} style={{ color: 'var(--metis-text-muted)', flexShrink: 0 }} />
            <input ref={searchRef} type="text" className="model-search-input" value={query} onChange={(e) => { setQuery(e.target.value); setHiIdx(0); setNavMode(false) }} placeholder="搜索模型或 Provider…" />
          </div>
          <div className="mep-list">
            {grouped.map((grp) => (
              <div key={grp.provider}>
                <div className="popover-label">{grp.providerName}</div>
                {grp.items.map((m) => {
                  const idx = flat.indexOf(m); const ctx = fmtCtx(m.contextWindow)
                  const isSel = activeEntry?.provider === m.provider && activeEntry?.id === m.id
                  return (
                    <button key={`${m.provider}/${m.id}`} type="button" className={`popover-item ${idx === clampedIdx ? 'active' : ''}`} onMouseEnter={() => setHiIdx(idx)} onClick={() => commit(m)}>
                      <span className="mep-row-main"><span className="mep-glyph mono">{glyphOf(m.provider, m.providerName)}</span><span className="mep-row-name">{m.displayName}</span></span>
                      <span className="mep-row-meta mono">
                        {m.supportsTools === false && <span className="mep-warn-tag">无工具</span>}
                        {m.supportsVision && <span title="支持视觉"><Eye size={11} /></span>}
                        {m.reasoning.kind !== 'none' && <span title="支持推理"><Sparkles size={11} /></span>}
                        {ctx && <span>{ctx}</span>}{isSel && <Check size={12} style={{ color: 'var(--metis-accent)' }} />}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))}
            {unconfigured.length > 0 && (
              <div>
                <button type="button" className="mep-unconf-toggle" onClick={() => setShowUnconf((v) => !v)}><span>未配置 Provider ({unconfigured.length})</span>{expandUnconf ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</button>
                {expandUnconf && unconfigured.map((p) => (
                  <div key={p.provider} className="mep-unconf-row">
                    <span className="mep-row-main"><span className="mep-glyph mono">{glyphOf(p.provider, p.displayName)}</span><span>{p.displayName}</span></span>
                    <button type="button" className="mep-cfg-btn" onClick={() => { setOpen(false); onOpenModelSettings?.(p.provider) }}>配置密钥 →</button>
                  </div>
                ))}
              </div>
            )}
          </div>
          {highlighted && highlighted.reasoning.kind !== 'none' && (
            <div className="mep-effort-footer">
              {highlighted.reasoning.kind === 'toggle' ? (
                <div className="mep-effort-head"><span>{highlighted.reasoning.label ?? '思考'}</span><button type="button" className={`mep-toggle-pill ${hiEff === 'on' ? 'on' : ''}`} onClick={() => commit(highlighted, hiEff === 'on' ? 'off' : 'on')}>{hiEff === 'on' ? '✦ 开启' : '关闭'}</button></div>
              ) : (
                <>
                  <div className="mep-effort-head"><span>推理强度</span><span className="mono">{highlighted.displayName}</span></div>
                  <div className="effort-segment">{highlighted.reasoning.levels.map((lvl) => <button key={lvl.id} type="button" title={lvl.fullLabel ?? lvl.label} className={`effort-btn ${hiEff === lvl.id ? 'active' : ''} ${lvl.hint === 'intensive' ? 'intensive' : ''}`} onClick={() => commit(highlighted, lvl.id)}>{lvl.label}</button>)}</div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
