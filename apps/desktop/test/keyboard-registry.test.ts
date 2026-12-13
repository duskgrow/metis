import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHORD_HINTS,
  ESC_STOP_WINDOW_MS,
  formatBinding,
  isChordPrefix,
  isMacPlatform,
  matchCommand,
  normalizeKeyEvent,
  resolveEscapeLayer,
} from '../renderer/keyboard/registry.ts'
import type { CommandDefinition, KeyContext } from '../renderer/keyboard/types.ts'

function baseCtx(overrides: Partial<KeyContext> = {}): KeyContext {
  return {
    region: 'stream',
    isTextInput: false,
    isComposing: false,
    hasOverlay: false,
    hasPendingApproval: false,
    approvalRisk: 'none',
    hasPendingQuestion: false,
    isStreaming: false,
    chordPrefix: null,
    ...overrides,
  }
}

function cmd(
  id: string,
  defaultBindings: readonly string[],
  extra: Partial<CommandDefinition> = {},
): CommandDefinition {
  return {
    id,
    title: id,
    category: '导航',
    defaultBindings,
    run: () => {},
    ...extra,
  }
}

test('isMacPlatform detects macOS vs Linux/Windows accurately', () => {
  assert.equal(isMacPlatform('MacIntel'), true)
  assert.equal(isMacPlatform('darwin'), true)
  assert.equal(isMacPlatform('Linux x86_64'), false)
  assert.equal(isMacPlatform('Win32'), false)
})

test('formatBinding renders macOS glyphs and Linux/Windows labels plus chords', () => {
  assert.equal(formatBinding('mod+k', true), '⌘K')
  assert.equal(formatBinding('mod+shift+e', true), '⌘⇧E')
  assert.equal(formatBinding('ctrl+`', true), '⌃`')
  assert.equal(formatBinding('mod+k', false), 'Ctrl+K')
  assert.equal(formatBinding('mod+shift+e', false), 'Ctrl+Shift+E')
  assert.equal(formatBinding('ctrl+`', false), 'Ctrl+`')
  assert.equal(formatBinding('g s', true), 'G S')
  assert.equal(formatBinding('g s', false), 'G S')
  assert.equal(formatBinding('escape', false), 'Esc')
  assert.equal(formatBinding('f2', true), 'F2')
})

test('normalizeKeyEvent produces canonical tokens across platforms', () => {
  assert.equal(normalizeKeyEvent({ key: 'k', metaKey: true }, true), 'mod+k')
  assert.equal(normalizeKeyEvent({ key: 'k', ctrlKey: true }, false), 'mod+k')
  assert.equal(normalizeKeyEvent({ key: 'E', metaKey: true, shiftKey: true }, true), 'mod+shift+e')
  assert.equal(normalizeKeyEvent({ key: 'E', ctrlKey: true, shiftKey: true }, false), 'mod+shift+e')
  assert.equal(normalizeKeyEvent({ key: '`', ctrlKey: true }, true), 'ctrl+`')
  assert.equal(normalizeKeyEvent({ key: 'Escape' }, true), 'escape')
  assert.equal(normalizeKeyEvent({ key: 'g' }, false), 'g')
  assert.equal(normalizeKeyEvent({ key: '?', shiftKey: true }, false), '?')
  assert.equal(normalizeKeyEvent({ key: '/' }, false), '/')
  assert.equal(normalizeKeyEvent({ key: 'F6' }, false), 'f6')
  assert.equal(normalizeKeyEvent({ key: 'Shift', shiftKey: true }, false), null)
})

test('IME composition guard blocks all commands and chord prefixes', () => {
  const cmds = [
    cmd('palette', ['mod+k'], { inputSafe: true, terminalSafe: true }),
    cmd('go-sessions', ['g s']),
  ]
  const composingCtx = baseCtx({ isComposing: true })
  assert.equal(matchCommand(cmds, 'mod+k', composingCtx, true), null)
  assert.equal(matchCommand(cmds, 's', baseCtx({ isComposing: true, chordPrefix: 'g' }), true), null)
  assert.equal(isChordPrefix(cmds, 'g', composingCtx, true), false)
})

test('Terminal PTY pass-through only allows terminalSafe commands', () => {
  const cmds = [
    cmd('palette', ['mod+k'], { inputSafe: true }),
    cmd('next-item', ['j']),
    cmd('go-sessions', ['g s']),
    cmd('toggle-terminal', ['ctrl+`'], { terminalSafe: true, inputSafe: true }),
  ]
  const termCtx = baseCtx({ region: 'terminal' })
  assert.equal(matchCommand(cmds, 'mod+k', termCtx, true), null)
  assert.equal(matchCommand(cmds, 'j', termCtx, true), null)
  assert.equal(isChordPrefix(cmds, 'g', termCtx, true), false)
  assert.equal(matchCommand(cmds, 'ctrl+`', termCtx, true)?.id, 'toggle-terminal')
  // On Linux/Win Ctrl+` normalizes to mod+` and still matches ctrl+` binding
  assert.equal(matchCommand(cmds, 'mod+`', termCtx, false)?.id, 'toggle-terminal')
})

test('Text input protection blocks plain shortcuts while allowing inputSafe and escape', () => {
  const cmds = [
    cmd('next-item', ['j']),
    cmd('go-sessions', ['g s']),
    cmd('palette', ['mod+k'], { inputSafe: true }),
    cmd('esc-cmd', ['escape']),
  ]
  const inputCtx = baseCtx({ region: 'composer', isTextInput: true })
  assert.equal(matchCommand(cmds, 'j', inputCtx, false), null)
  assert.equal(isChordPrefix(cmds, 'g', inputCtx, false), false)
  assert.equal(matchCommand(cmds, 'mod+k', inputCtx, false)?.id, 'palette')
  assert.equal(matchCommand(cmds, 'escape', inputCtx, false)?.id, 'esc-cmd')
})

test('resolveEscapeLayer enforces deterministic layered unwind and 1.2s double-Esc stop', () => {
  assert.equal(
    resolveEscapeLayer(baseCtx({ isComposing: true, hasOverlay: true, isStreaming: true }), null, 1000),
    'noop',
  )
  assert.equal(
    resolveEscapeLayer(baseCtx({ hasOverlay: true, isTextInput: true, chordPrefix: 'g' }), null, 1000),
    'close-overlay',
  )
  assert.equal(
    resolveEscapeLayer(baseCtx({ chordPrefix: 'g', isTextInput: true }), null, 1000),
    'cancel-chord',
  )
  // Terminal PTY pass-through: Esc passes through to shell/TUI unless an overlay or chord is active
  assert.equal(
    resolveEscapeLayer(baseCtx({ region: 'terminal', isTextInput: true, isStreaming: true }), 900, 1000),
    'noop',
  )
  assert.equal(
    resolveEscapeLayer(baseCtx({ region: 'terminal', hasOverlay: true }), null, 1000),
    'close-overlay',
  )
  // Typing while agent streams: single Esc blurs input, NEVER kills the active run
  assert.equal(
    resolveEscapeLayer(baseCtx({ isTextInput: true, isStreaming: true }), 900, 1000),
    'blur-input',
  )
  // Streaming outside text input: 1st Esc confirms, 2nd Esc within 1200ms stops
  assert.equal(resolveEscapeLayer(baseCtx({ isStreaming: true }), null, 1000), 'confirm-stop')
  assert.equal(
    resolveEscapeLayer(baseCtx({ isStreaming: true }), 1000, 1000 + ESC_STOP_WINDOW_MS),
    'stop-run',
  )
  assert.equal(
    resolveEscapeLayer(baseCtx({ isStreaming: true }), 1000, 1000 + ESC_STOP_WINDOW_MS + 1),
    'confirm-stop',
  )
  // Idle fallback returns focus to stream
  assert.equal(resolveEscapeLayer(baseCtx({ region: 'sidebar' }), null, 1000), 'return-stream')
})

test('Command precedence favors contextual when-predicates and supports chords', () => {
  const globalEnter = cmd('global.enter', ['enter'])
  const approvalEnter = cmd('approval.allow', ['enter'], {
    when: (c) => c.hasPendingApproval && c.approvalRisk !== 'destructive',
  })
  const chordCmd = cmd('nav.sessions', ['g s'])

  const approvalCtx = baseCtx({ hasPendingApproval: true, approvalRisk: 'standard' })
  assert.equal(matchCommand([globalEnter, approvalEnter], 'enter', approvalCtx, false)?.id, 'approval.allow')
  assert.equal(matchCommand([approvalEnter, globalEnter], 'enter', approvalCtx, false)?.id, 'approval.allow')
  assert.equal(
    matchCommand([globalEnter, approvalEnter], 'enter', baseCtx({ hasPendingApproval: true, approvalRisk: 'destructive' }), false)?.id,
    'global.enter',
  )

  assert.equal(isChordPrefix([chordCmd], 'g', baseCtx(), false), true)
  assert.equal(matchCommand([chordCmd], 's', baseCtx({ chordPrefix: 'g' }), false)?.id, 'nav.sessions')
  assert.deepEqual(
    CHORD_HINTS.g?.map((e) => e.key),
    ['s', 'w', 'a', 'd', 't', 'm'],
  )
})
