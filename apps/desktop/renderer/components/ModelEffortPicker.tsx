import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronRight, Cpu, Eye, Search, SlidersHorizontal, Sparkles } from 'lucide-react'
import type { ConfigurableProviderInfo, ModelCatalogEntry } from '../bridge/types'
import { isMacPlatform } from '../keyboard/registry'
import { ProviderGlyph, resolveProviderGlyphKind } from './ProviderGlyph'

export interface ModelPickerProps {
  models: readonly ModelCatalogEntry[]
  providers: readonly ConfigurableProviderInfo[]
  activeProvider?: string
  activeModel?: string
  effortByModel: Readonly<Record<string, string>>
  activeEffort?: string
  disabled?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onSelectModel: (provider: string, model: string, effort?: string) => void
  onOpenModelSettings?: (provider?: string) => void
  onReturnFocus?: () => void
}

export interface EffortPickerProps {
  models: readonly ModelCatalogEntry[]
  activeProvider?: string
  activeModel?: string
  activeEffort?: string
  disabled?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onSelectModel: (provider: string, model: string, effort?: string) => void
  onReturnFocus?: () => void
}

const OFF_SET = new Set(['off', 'false', 'none', 'disabled'])

function ModelProviderGlyph({
  provider,
  providerName,
}: {
  provider: string
  providerName: string
}) {
  const kind = resolveProviderGlyphKind({
    providerId: provider,
    sourceKey: providerName,
  })
  if (kind !== 'fallback') {
    return (
      <ProviderGlyph
        providerId={provider}
        sourceKey={providerName}
        size={12}
        className="mep-glyph-icon"
      />
    )
  }
  return (
    <Cpu
      size={12}
      strokeWidth={1.7}
      className="mep-glyph-icon"
      aria-hidden="true"
    />
  )
}

const fmtCtx = (n?: number): string | null =>
  !n || !Number.isFinite(n) || n <= 0
    ? null
    : n >= 1_000_000
      ? `${Math.round(n / 100_000) / 10}M`
      : `${Math.round(n / 1000)}K`

function fuzzyMatch(haystack: string, needle: string): boolean {
  const q = needle.toLowerCase().trim()
  if (!q) return true
  const h = haystack.toLowerCase()
  if (h.includes(q)) return true
  let hi = 0
  for (const ch of q) {
    const i = h.indexOf(ch, hi)
    if (i === -1) return false
    hi = i + 1
  }
  return true
}

export function resolveActiveModelEntry(
  models: readonly ModelCatalogEntry[],
  activeProvider?: string,
  activeModel?: string,
): ModelCatalogEntry | null {
  const trimmedModel = activeModel?.trim()
  if (trimmedModel && trimmedModel.toLowerCase() !== 'default') {
    const matched =
      models.find(
        (m) =>
          m.id.toLowerCase() === trimmedModel.toLowerCase() &&
          (!activeProvider || m.provider.toLowerCase() === activeProvider.toLowerCase()),
      ) ??
      (!activeProvider
        ? models.find((m) => m.id.toLowerCase() === trimmedModel.toLowerCase())
        : undefined)
    return matched ?? null
  }
  return (
    (activeProvider
      ? models.find(
          (m) => m.configured && m.provider.toLowerCase() === activeProvider.toLowerCase(),
        )
      : undefined) ??
    models.find((m) => m.configured) ??
    models[0] ??
    null
  )
}

/**
 * Resolve the displayed reasoning effort for an existing session strictly from
 * that session's own `sessionEffort` (falling back to the model's own default,
 * never to global `effortByModel` preferences).
 */
export function resolveSessionEffort(
  m: ModelCatalogEntry,
  sessionEffort?: string,
): string | undefined {
  const r = m.reasoning
  if (r.kind === 'none') return undefined
  if (r.kind === 'toggle') {
    return !sessionEffort
      ? (r.defaultEnabled ? 'on' : 'off')
      : OFF_SET.has(sessionEffort.toLowerCase())
        ? 'off'
        : 'on'
  }
  return sessionEffort && r.levels.some((l) => l.id === sessionEffort)
    ? sessionEffort
    : r.defaultLevel
}

/**
 * Resolve the initial effort preference when creating a new draft or explicitly
 * switching a session to a different model. Never use this for displaying an
 * existing session's current effort.
 */
export function resolveEffort(
  m: ModelCatalogEntry,
  map: Readonly<Record<string, string>>,
  fallback?: string,
): string | undefined {
  return resolveSessionEffort(m, map[`${m.provider}/${m.id}`] ?? fallback)
}

function secondaryEffortDescription(label: string, fullLabel?: string): string | null {
  const clean = fullLabel?.trim()
  if (!clean) return null
  if (clean.toLowerCase() === label.trim().toLowerCase()) return null
  return clean
}

export function ModelPicker({
  models,
  providers,
  activeProvider,
  activeModel,
  effortByModel,
  activeEffort,
  disabled,
  open: controlledOpen,
  onOpenChange,
  onSelectModel,
  onOpenModelSettings,
  onReturnFocus,
}: ModelPickerProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [hiIdx, setHiIdx] = useState(0)
  const [showUnconf, setShowUnconf] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const isOpen = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next)
    else setUncontrolledOpen(next)
  }

  const activeEntry = useMemo(
    () => resolveActiveModelEntry(models, activeProvider, activeModel),
    [models, activeModel, activeProvider],
  )

  const grouped = useMemo(() => {
    const list: Array<{ provider: string; providerName: string; items: ModelCatalogEntry[] }> = []
    const map = new Map<string, { provider: string; providerName: string; items: ModelCatalogEntry[] }>()
    for (const m of models) {
      if (!m.configured || !fuzzyMatch(`${m.displayName} ${m.id} ${m.providerName} ${m.provider}`, query)) continue
      let g = map.get(m.provider)
      if (!g) {
        g = { provider: m.provider, providerName: m.providerName, items: [] }
        map.set(m.provider, g)
        list.push(g)
      }
      g.items.push(m)
    }
    return list
  }, [models, query])

  const unconfigured = useMemo(() => {
    const seen = new Set<string>()
    const out: Array<{ provider: string; displayName: string }> = []
    for (const p of providers) {
      if (p.hasKey || seen.has(p.provider)) continue
      if (
        fuzzyMatch(
          `${p.displayName} ${p.provider} ${(p.models ?? []).map((m) => `${m.id} ${m.name ?? ''}`).join(' ')}`,
          query,
        )
      ) {
        seen.add(p.provider)
        out.push({ provider: p.provider, displayName: p.displayName })
      }
    }
    for (const m of models) {
      if (m.configured || seen.has(m.provider)) continue
      if (fuzzyMatch(`${m.providerName} ${m.provider} ${m.displayName} ${m.id}`, query)) {
        seen.add(m.provider)
        out.push({ provider: m.provider, displayName: m.providerName })
      }
    }
    return out
  }, [providers, models, query])

  const flat = useMemo(() => grouped.flatMap((g) => g.items), [grouped])
  const clampedIdx = flat.length > 0 ? Math.min(hiIdx, flat.length - 1) : -1
  const highlighted = clampedIdx >= 0 ? (flat[clampedIdx] ?? null) : null

  useEffect(() => {
    if (!isOpen) return
    setQuery('')
    const idx = activeEntry
      ? models.filter((m) => m.configured).findIndex((m) => m.provider === activeEntry.provider && m.id === activeEntry.id)
      : 0
    setHiIdx(idx >= 0 ? idx : 0)
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0)
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('mousedown', onDown)
    }
  }, [isOpen])

  if (models.length === 0) {
    return (
      <button
        type="button"
        className="composer-chip"
        disabled={disabled}
        data-testid="model-picker-trigger"
        onClick={() => onOpenModelSettings?.()}
        title="前往设置配置模型与 API 密钥"
      >
        <SlidersHorizontal size={12} className="mep-glyph-icon" aria-hidden="true" />
        <span>配置模型</span>
      </button>
    )
  }

  const closeAndFocus = () => {
    setOpen(false)
    window.setTimeout(() => onReturnFocus?.(), 0)
  }

  const commit = (m: ModelCatalogEntry) => {
    const isSameModel = Boolean(
      activeModel &&
        activeEntry &&
        activeEntry.provider === m.provider &&
        activeEntry.id === m.id &&
        (!activeProvider || activeProvider === m.provider),
    )
    if (isSameModel && activeProvider === m.provider) {
      closeAndFocus()
      return
    }
    const nextEffort = isSameModel
      ? activeEffort
      : resolveEffort(m, effortByModel)
    onSelectModel(m.provider, m.id, nextEffort)
    closeAndFocus()
  }

  const onPopoverKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeAndFocus()
      return
    }
    if (e.key === 'ArrowDown' && flat.length > 0) {
      e.preventDefault()
      setHiIdx((i) => (i + 1) % flat.length)
      return
    }
    if (e.key === 'ArrowUp' && flat.length > 0) {
      e.preventDefault()
      setHiIdx((i) => (i - 1 + flat.length) % flat.length)
      return
    }
    if (e.key === 'Enter' && highlighted) {
      e.preventDefault()
      commit(highlighted)
    }
  }

  const expandUnconf = showUnconf || flat.length === 0 || query.trim().length > 0
  const tooltip = activeEntry ? `${activeEntry.providerName} · ${activeEntry.displayName}` : '选择模型'

  return (
    <div className="pop-anchor" ref={rootRef}>
      <button
        type="button"
        className="composer-chip mep-trigger"
        disabled={disabled}
        data-testid="model-picker-trigger"
        onClick={() => setOpen(!isOpen)}
        title={tooltip}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
      >
        {activeEntry && (
          <ModelProviderGlyph
            provider={activeEntry.provider}
            providerName={activeEntry.providerName}
          />
        )}
        <span className="mep-name">{activeEntry?.displayName ?? activeModel ?? '选择模型'}</span>
        <ChevronDown size={11} className="mep-chevron" aria-hidden="true" />
      </button>
      {isOpen && (
        <div
          className="popover-menu align-right mep-popover"
          data-testid="model-picker-popover"
          onKeyDown={onPopoverKeyDown}
        >
          <div className="model-search-box">
            <Search size={12} style={{ color: 'var(--metis-text-muted)', flexShrink: 0 }} />
            <input
              ref={searchRef}
              type="text"
              className="model-search-input"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setHiIdx(0)
              }}
              placeholder="搜索模型或 Provider…"
            />
          </div>
          <div className="mep-list" role="listbox" aria-label="可用模型">
            {grouped.map((grp) => (
              <div key={grp.provider}>
                <div className="popover-label">{grp.providerName}</div>
                {grp.items.map((m) => {
                  const idx = flat.indexOf(m)
                  const ctx = fmtCtx(m.contextWindow)
                  const isSel = activeEntry?.provider === m.provider && activeEntry?.id === m.id
                  return (
                    <button
                      key={`${m.provider}/${m.id}`}
                      type="button"
                      role="option"
                      aria-selected={isSel}
                      className={`popover-item ${idx === clampedIdx ? 'active' : ''}`}
                      onMouseEnter={() => setHiIdx(idx)}
                      onClick={() => commit(m)}
                    >
                      <span className="mep-row-main">
                        <ModelProviderGlyph
                          provider={m.provider}
                          providerName={m.providerName}
                        />
                        <span className="mep-row-name">{m.displayName}</span>
                      </span>
                      <span className="mep-row-meta mono">
                        {m.supportsTools === false && <span className="mep-warn-tag">无工具</span>}
                        {m.supportsVision && (
                          <span title="支持视觉">
                            <Eye size={11} />
                          </span>
                        )}
                        {m.reasoning.kind !== 'none' && (
                          <span title="支持推理">
                            <Sparkles size={11} />
                          </span>
                        )}
                        {ctx && <span>{ctx}</span>}
                        {isSel && <Check size={12} style={{ color: 'var(--metis-accent)' }} />}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))}
            {unconfigured.length > 0 && (
              <div>
                <button
                  type="button"
                  className="mep-unconf-toggle"
                  onClick={() => setShowUnconf((v) => !v)}
                >
                  <span>未配置 Provider ({unconfigured.length})</span>
                  {expandUnconf ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
                {expandUnconf &&
                  unconfigured.map((p) => (
                    <div key={p.provider} className="mep-unconf-row">
                      <span className="mep-row-main">
                        <ModelProviderGlyph
                          provider={p.provider}
                          providerName={p.displayName}
                        />
                        <span>{p.displayName}</span>
                      </span>
                      <button
                        type="button"
                        className="mep-cfg-btn"
                        onClick={() => {
                          setOpen(false)
                          onOpenModelSettings?.(p.provider)
                        }}
                      >
                        配置密钥 →
                      </button>
                    </div>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function EffortPicker({
  models,
  activeProvider,
  activeModel,
  activeEffort,
  disabled,
  open: controlledOpen,
  onOpenChange,
  onSelectModel,
  onReturnFocus,
}: EffortPickerProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [hiIdx, setHiIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const isOpen = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next)
    else setUncontrolledOpen(next)
  }

  const activeEntry = useMemo(
    () => resolveActiveModelEntry(models, activeProvider, activeModel),
    [models, activeModel, activeProvider],
  )

  const activeEff = activeEntry ? resolveSessionEffort(activeEntry, activeEffort) : undefined
  const levels = activeEntry?.reasoning.kind === 'levels' ? activeEntry.reasoning.levels : []

  useEffect(() => {
    if (!isOpen || !activeEntry || activeEntry.reasoning.kind !== 'levels') return
    const curIdx = activeEff !== undefined
      ? activeEntry.reasoning.levels.findIndex((l) => l.id === activeEff)
      : -1
    setHiIdx(curIdx >= 0 ? curIdx : -1)
    const timer = window.setTimeout(() => popoverRef.current?.focus(), 0)
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('mousedown', onDown)
    }
  }, [isOpen, activeEntry?.provider, activeEntry?.id, activeEff])

  if (!activeEntry || activeEntry.reasoning.kind === 'none') return null

  const shortcut = isMacPlatform() ? '⌘⇧E' : 'Ctrl+Shift+E'

  if (activeEntry.reasoning.kind === 'toggle') {
    const isOn = activeEff ? !OFF_SET.has(activeEff.toLowerCase()) : activeEntry.reasoning.defaultEnabled
    const toggleLabel = activeEntry.reasoning.label ?? 'thinking'
    return (
      <button
        type="button"
        className={`composer-chip effort-chip ${isOn ? 'on' : ''}`}
        disabled={disabled}
        data-testid="effort-picker-trigger"
        aria-pressed={isOn}
        title={`${toggleLabel}: ${isOn ? 'on' : 'off'} · ${shortcut}`}
        onClick={() => onSelectModel(activeEntry.provider, activeEntry.id, isOn ? 'off' : 'on')}
      >
        <Sparkles size={12} className="effort-chip-icon" aria-hidden="true" />
        <span className="effort-chip-label">{isOn ? toggleLabel : 'off'}</span>
      </button>
    )
  }

  if (levels.length === 0) return null

  const defaultLevel = activeEntry.reasoning.defaultLevel
  const currentOpt = activeEff !== undefined ? levels.find((l) => l.id === activeEff) : undefined
  const clampedIdx = hiIdx < 0 ? -1 : Math.min(hiIdx, levels.length - 1)

  const closeAndFocus = () => {
    setOpen(false)
    window.setTimeout(() => onReturnFocus?.(), 0)
  }

  const commitLevel = (levelId: string) => {
    onSelectModel(activeEntry.provider, activeEntry.id, levelId)
    closeAndFocus()
  }

  const onPopoverKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeAndFocus()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      e.preventDefault()
      setHiIdx((i) => (i < 0 ? 0 : (i + 1) % levels.length))
      return
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault()
      setHiIdx((i) => (i < 0 ? levels.length - 1 : (i - 1 + levels.length) % levels.length))
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      const target = clampedIdx >= 0 ? levels[clampedIdx] : undefined
      if (!target) return
      e.preventDefault()
      commitLevel(target.id)
    }
  }

  const chipLabel = currentOpt?.label ?? 'default'
  const descTitle = currentOpt ? secondaryEffortDescription(currentOpt.label, currentOpt.fullLabel) : null
  const triggerTooltip = descTitle
    ? `${chipLabel} · ${descTitle} · ${shortcut}`
    : `${chipLabel} · ${shortcut}`

  return (
    <div className="pop-anchor" ref={rootRef}>
      <button
        type="button"
        className={`composer-chip effort-chip ${!currentOpt ? 'muted' : ''}`}
        disabled={disabled}
        data-testid="effort-picker-trigger"
        onClick={() => setOpen(!isOpen)}
        title={triggerTooltip}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
      >
        <Sparkles size={12} className="effort-chip-icon" aria-hidden="true" />
        <span className="effort-chip-label">{chipLabel}</span>
        <ChevronDown size={11} className="mep-chevron" aria-hidden="true" />
      </button>
      {isOpen && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          role="listbox"
          aria-label="推理强度"
          className="popover-menu align-right effort-popover"
          data-testid="effort-picker-popover"
          onKeyDown={onPopoverKeyDown}
        >
          <div className="popover-label effort-popover-head">
            <span>Effort</span>
            <span className="kbd mono">{shortcut}</span>
          </div>
          {levels.map((lvl, idx) => {
            const selected = currentOpt !== undefined && lvl.id === currentOpt.id
            const isDefault = defaultLevel !== undefined && lvl.id === defaultLevel
            const desc = secondaryEffortDescription(lvl.label, lvl.fullLabel)
            return (
              <button
                key={lvl.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`popover-item effort-option ${idx === clampedIdx ? 'active' : ''}`}
                onMouseEnter={() => setHiIdx(idx)}
                onClick={() => commitLevel(lvl.id)}
              >
                <span className="effort-option-main">
                  <span className="effort-option-head">
                    <span className="effort-option-label">{lvl.label}</span>
                    {isDefault && <span className="effort-hint-tag">default</span>}
                  </span>
                  {desc && <span className="effort-option-desc">{desc}</span>}
                </span>
                {selected && <Check size={12} className="effort-option-check" aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
