import { useMemo } from "react";
import { useKeyboard } from "../keyboard/context";
import { formatBinding, getChordHints } from "../keyboard/registry";
import type { ChordHintEntry } from "../keyboard/types";

export interface ChordHintProps {
  pendingChord?: string | null;
  visible?: boolean;
}

const CHORD_PREFIX_LABELS: Readonly<Record<string, string>> = {
  g: "前往",
  z: "视图",
  b: "会话",
  w: "窗口",
};

export function ChordHint({
  pendingChord: chordProp,
  visible: visibleProp,
}: ChordHintProps) {
  const kb = useKeyboard();
  const prefix = chordProp !== undefined ? chordProp : kb.pendingChord;
  const isVisible = visibleProp !== undefined ? visibleProp : kb.showChordHint;

  const entries = useMemo<readonly ChordHintEntry[]>(
    () =>
      prefix ? getChordHints(kb.commands, prefix, undefined, kb.isMac) : [],
    [kb.commands, kb.isMac, prefix],
  );

  if (!isVisible || !prefix || entries.length === 0) return null;

  const prefixLabel =
    CHORD_PREFIX_LABELS[prefix.trim().toLowerCase()] ?? "后续按键";

  return (
    <div
      className="chord-hint"
      role="status"
      aria-live="polite"
      aria-label={`快捷键前缀 ${prefix}`}
    >
      <div className="chord-hint-head">
        <span className="chord-hint-prefix">
          <kbd className="kbd mono">{formatBinding(prefix, kb.isMac)}</kbd>
          <span className="chord-hint-title">{prefixLabel}</span>
        </span>
        <span className="chord-hint-cancel">
          <kbd className="kbd mono">Esc</kbd>
          <span>取消</span>
        </span>
      </div>
      <div className="chord-hint-grid">
        {entries.map((entry) => (
          <div key={entry.binding} className="chord-hint-item">
            <span className="chord-hint-key-slot">
              <kbd className="kbd mono">
                {formatBinding(entry.key, kb.isMac)}
              </kbd>
            </span>
            <span className="chord-hint-label">{entry.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
