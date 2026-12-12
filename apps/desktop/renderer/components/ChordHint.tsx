import { useMemo } from 'react'
import { useKeyboard } from '../keyboard/context'
import { CHORD_HINTS, formatBinding } from '../keyboard/registry'
import type { ChordHintEntry } from '../keyboard/types'

export interface ChordHintProps {
  pendingChord?: string | null
  visible?: boolean
}

export function ChordHint({ pendingChord: chordProp, visible: visibleProp }: ChordHintProps) {
  const kb = useKeyboard()
  const prefix = chordProp !== undefined ? chordProp : kb.pendingChord
  const isVisible = visibleProp !== undefined ? visibleProp : kb.showChordHint

  const entries = useMemo<readonly ChordHintEntry[]>(() => {
    if (!prefix) return []
    const preset = CHORD_HINTS[prefix]
    if (preset && preset.length > 0) return preset

    const matchPrefix = `${prefix.toLowerCase()} `
    const dynamic: ChordHintEntry[] = []
    const seen = new Set<string>()
    for (const cmd of kb.commands) {
      for (const binding of cmd.defaultBindings) {
        const lower = binding.toLowerCase()
        if (!lower.startsWith(matchPrefix)) continue
        const key = lower.slice(matchPrefix.length).trim()
        if (!key || seen.has(key)) continue
        seen.add(key)
        dynamic.push({ key, label: cmd.title, binding })
      }
    }
    return dynamic
  }, [kb.commands, prefix])

  if (!isVisible || !prefix || entries.length === 0) return null

  return (
    <div className="chord-hint" role="status" aria-live="polite" aria-label={`快捷键前缀 ${prefix}`}>
      <div className="chord-hint-head">
        <kbd className="kbd mono">{formatBinding(prefix, kb.isMac)}</kbd>
        <span>等待后续按键…（Esc 取消）</span>
      </div>
      <div className="chord-hint-grid">
        {entries.map((entry) => (
          <div key={entry.binding} className="chord-hint-item">
            <kbd className="kbd mono">{formatBinding(entry.key, kb.isMac)}</kbd>
            <span>{entry.label}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
