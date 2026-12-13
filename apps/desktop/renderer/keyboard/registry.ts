import type {
  ChordHintEntry,
  CommandDefinition,
  EscapeAction,
  KeyContext,
  KeyEventLike,
} from './types'

export const CHORD_HINT_DELAY_MS = 250
export const CHORD_TIMEOUT_MS = 1500
export const ESC_STOP_WINDOW_MS = 1200

export const CHORD_HINTS: Readonly<Record<string, readonly ChordHintEntry[]>> = {
  g: [
    { key: 's', label: '会话', binding: 'g s' },
    { key: 'w', label: 'Work', binding: 'g w' },
    { key: 'a', label: '下一个待处理', binding: 'g a' },
    { key: 'd', label: 'Diff / 文件', binding: 'g d' },
    { key: 't', label: '终端', binding: 'g t' },
    { key: 'm', label: '模型', binding: 'g m' },
  ],
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Meta', 'Alt', 'OS', 'AltGraph'])

const SPECIAL_KEY_MAP: Readonly<Record<string, string>> = {
  Escape: 'escape',
  Esc: 'escape',
  Enter: 'enter',
  Tab: 'tab',
  Backspace: 'backspace',
  Delete: 'delete',
  ' ': 'space',
  Spacebar: 'space',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
}

const DISPLAY_KEY_MAP: Readonly<Record<string, string>> = {
  escape: 'Esc',
  enter: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Del',
  space: 'Space',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
}

export function isMacPlatform(platform?: string): boolean {
  if (typeof platform === 'string') return /mac|darwin|iphone|ipad/i.test(platform)
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator
  if (nav?.platform) return /mac/i.test(nav.platform)
  if (nav?.userAgent) return /macintosh|mac os x/i.test(nav.userAgent)
  const proc = (globalThis as { process?: { platform?: string } }).process
  return proc?.platform === 'darwin'
}

function formatSingleStep(step: string, isMac: boolean): string {
  const parts = step.toLowerCase().split('+').filter(Boolean)
  if (parts.length === 0) return step
  const keyPart = parts[parts.length - 1] ?? ''
  const mods = parts.slice(0, -1)

  const formatKey = (k: string): string => {
    if (k === 'backspace' && isMac) return '⌫'
    const mapped = DISPLAY_KEY_MAP[k]
    if (mapped) return mapped
    if (/^f\d{1,2}$/.test(k)) return k.toUpperCase()
    if (k.length === 1 && /[a-z]/.test(k)) return k.toUpperCase()
    return k
  }

  if (isMac) {
    const macMods = mods.map((m) =>
      m === 'mod' || m === 'meta' ? '⌘' : m === 'ctrl' ? '⌃' : m === 'alt' ? '⌥' : m === 'shift' ? '⇧' : m,
    )
    return `${macMods.join('')}${formatKey(keyPart)}`
  }

  const pcMods = mods.map((m) =>
    m === 'mod' || m === 'ctrl' ? 'Ctrl' : m === 'meta' ? 'Super' : m === 'alt' ? 'Alt' : m === 'shift' ? 'Shift' : m,
  )
  return [...pcMods, formatKey(keyPart)].join('+')
}

export function formatBinding(binding: string, isMac: boolean = isMacPlatform()): string {
  return binding
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((step) => formatSingleStep(step, isMac))
    .join(' ')
}

function resolveKeyName(e: KeyEventLike): string | null {
  if (!e.key || MODIFIER_KEYS.has(e.key) || e.key === 'Dead' || e.key === 'Process') {
    if (e.code === 'Backquote' && (e.ctrlKey || e.metaKey)) return '`'
    return null
  }
  const special = SPECIAL_KEY_MAP[e.key]
  if (special) return special
  if (/^F\d{1,2}$/i.test(e.key)) return e.key.toLowerCase()
  if (e.code === 'Backquote' && (e.ctrlKey || e.metaKey) && e.key !== '~') return '`'
  if (e.altKey && e.code) {
    const letter = /^Key([A-Z])$/.exec(e.code)
    if (letter?.[1]) return letter[1].toLowerCase()
    const digit = /^Digit([0-9])$/.exec(e.code)
    if (digit?.[1]) return digit[1]
  }
  return e.key.toLowerCase()
}

export function normalizeKeyEvent(e: KeyEventLike, isMac: boolean = isMacPlatform()): string | null {
  const key = resolveKeyName(e)
  if (!key) return null

  const hasMod = isMac ? Boolean(e.metaKey) : Boolean(e.ctrlKey)
  const hasCtrl = isMac ? Boolean(e.ctrlKey) : false
  const hasMeta = isMac ? false : Boolean(e.metaKey)
  const hasAlt = Boolean(e.altKey)
  const isShiftedSymbol =
    !hasMod && !hasCtrl && !hasMeta && !hasAlt && key.length === 1 && !/[a-z0-9]/.test(key)
  const hasShift = Boolean(e.shiftKey) && !isShiftedSymbol

  const parts: string[] = []
  if (hasMod) parts.push('mod')
  if (hasCtrl) parts.push('ctrl')
  if (hasMeta) parts.push('meta')
  if (hasAlt) parts.push('alt')
  if (hasShift) parts.push('shift')
  parts.push(key)
  return parts.join('+')
}

function canonicalizeBindingForPlatform(binding: string, isMac: boolean): string {
  return binding
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((step) => (!isMac ? step.replace(/^ctrl\+/, 'mod+') : step))
    .join(' ')
}

function isCommandAllowedInContext(
  cmd: CommandDefinition,
  effectiveKey: string,
  ctx: KeyContext,
): boolean {
  if (ctx.isComposing) return false
  if (ctx.region === 'terminal' && cmd.terminalSafe !== true) return false
  if (ctx.isTextInput && cmd.inputSafe !== true && effectiveKey !== 'escape') return false
  if (cmd.when && !cmd.when(ctx)) return false
  return true
}

export function matchCommand(
  commands: readonly CommandDefinition[],
  key: string,
  ctx: KeyContext,
  isMac: boolean = isMacPlatform(),
): CommandDefinition | null {
  if (ctx.isComposing || !key) return null
  const rawEffective = ctx.chordPrefix ? `${ctx.chordPrefix} ${key}` : key
  const effectiveKey = canonicalizeBindingForPlatform(rawEffective, isMac)

  let best: CommandDefinition | null = null
  let bestScore = -Infinity

  for (const cmd of commands) {
    const binds = cmd.defaultBindings.some(
      (b) => canonicalizeBindingForPlatform(b, isMac) === effectiveKey,
    )
    if (!binds || !isCommandAllowedInContext(cmd, effectiveKey, ctx)) continue

    const score = (cmd.when ? 100 : 0) + (cmd.priority ?? 0)
    if (score >= bestScore) {
      bestScore = score
      best = cmd
    }
  }
  return best
}

export function isChordPrefix(
  commands: readonly CommandDefinition[],
  key: string,
  ctx: KeyContext,
  isMac: boolean = isMacPlatform(),
): boolean {
  if (ctx.isComposing || ctx.chordPrefix !== null || ctx.hasOverlay || !key) return false
  const prefix = `${canonicalizeBindingForPlatform(key, isMac)} `

  for (const cmd of commands) {
    const startsChord = cmd.defaultBindings.some((b) =>
      canonicalizeBindingForPlatform(b, isMac).startsWith(prefix),
    )
    if (startsChord && isCommandAllowedInContext(cmd, key, ctx)) return true
  }
  return false
}

export function resolveEscapeLayer(
  ctx: KeyContext,
  lastEscAt: number | null,
  nowMs: number,
  confirmWindowMs: number = ESC_STOP_WINDOW_MS,
): EscapeAction {
  if (ctx.isComposing) return 'noop'
  if (ctx.hasOverlay) return 'close-overlay'
  if (ctx.chordPrefix) return 'cancel-chord'
  if (ctx.region === 'terminal') return 'noop'
  if (ctx.isTextInput) return 'blur-input'
  if (ctx.isStreaming) {
    if (lastEscAt !== null && nowMs - lastEscAt >= 0 && nowMs - lastEscAt <= confirmWindowMs) {
      return 'stop-run'
    }
    return 'confirm-stop'
  }
  return 'return-stream'
}
