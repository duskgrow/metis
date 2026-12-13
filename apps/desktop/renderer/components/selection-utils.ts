/**
 * Pure DOM selection helpers & global selection discipline guard.
 * - Tracks window focus/blur (`data-window-focused`) for inactive `::selection` dimming
 * - Locks cross-pane drag-bleed (`data-select-drag-scope`) during primary-button drags
 * - Scopes `Mod+A` to the active `[data-select-scope]` so it never selects the whole app window
 * - Provides safe Range rect, Chromium triple-click line normalization, and bounded snippet extraction
 */

export const MAX_SNIPPET_LINES = 400
export const MAX_SNIPPET_CHARS = 32_768

const NATIVE_SELECT_ALL_SELECTOR =
  'input, textarea, [contenteditable="true"], [contenteditable=""], .xterm, [data-focus-region="terminal"]'

function toElement(target: EventTarget | Node | null): Element | null {
  if (!target) return null
  if (target instanceof Element) return target
  if (target instanceof Node) return target.parentElement
  return null
}

function findClosestScope(target: EventTarget | Node | null): HTMLElement | null {
  const el = toElement(target)
  if (!el) return null
  const scope = el.closest('[data-select-scope]')
  return scope instanceof HTMLElement ? scope : null
}

function isUsableScope(el: HTMLElement | null): el is HTMLElement {
  return Boolean(el && el.isConnected && el.getClientRects().length > 0)
}

function isNativeSelectAllTarget(target: EventTarget | null): boolean {
  const el = toElement(target)
  if (!el) return false
  if (el.closest(NATIVE_SELECT_ALL_SELECTOR)) return true
  return el instanceof HTMLElement && el.isContentEditable
}

function createDomRect(left: number, top: number, width: number, height: number): DOMRect {
  if (typeof DOMRect === 'function') {
    return new DOMRect(left, top, width, height)
  }
  const right = left + width
  const bottom = top + height
  return {
    x: left,
    y: top,
    left,
    top,
    right,
    bottom,
    width,
    height,
    toJSON: () => ({ x: left, y: top, left, top, right, bottom, width, height }),
  } as DOMRect
}

export function installSelectionEnvironment(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }

  const root = document.documentElement
  root.dataset.windowFocused = document.hasFocus() ? 'true' : 'false'

  let lastEnteredScope: HTMLElement | null = null

  const clearDragScope = () => {
    delete root.dataset.selectDragScope
  }

  const onWindowFocus = () => {
    root.dataset.windowFocused = 'true'
  }

  const onWindowBlur = () => {
    root.dataset.windowFocused = 'false'
    clearDragScope()
  }

  const onPointerOver = (e: PointerEvent) => {
    const scope = findClosestScope(e.target)
    if (scope) {
      lastEnteredScope = scope
    }
  }

  const onPointerDown = (e: PointerEvent) => {
    const scope = findClosestScope(e.target)
    if (scope) {
      lastEnteredScope = scope
      if (e.button === 0) {
        const scopeName = scope.getAttribute('data-select-scope')
        if (scopeName) {
          root.dataset.selectDragScope = scopeName
        }
      }
    } else {
      clearDragScope()
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
    if (e.key.toLowerCase() !== 'a') return

    if (isNativeSelectAllTarget(e.target) || isNativeSelectAllTarget(document.activeElement)) {
      return
    }

    const selection = window.getSelection()
    const anchorScope =
      selection && selection.rangeCount > 0 ? findClosestScope(selection.anchorNode) : null
    const focusScope = findClosestScope(document.activeElement) ?? findClosestScope(e.target)
    const activeScope =
      (isUsableScope(anchorScope) ? anchorScope : null) ??
      (isUsableScope(focusScope) ? focusScope : null) ??
      (isUsableScope(lastEnteredScope) ? lastEnteredScope : null)

    e.preventDefault()
    if (!activeScope || !selection) return

    const target = activeScope.querySelector<HTMLElement>('[data-select-all-root]') ?? activeScope
    selection.selectAllChildren(target)
  }

  window.addEventListener('focus', onWindowFocus)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('pointerup', clearDragScope)
  window.addEventListener('pointercancel', clearDragScope)
  document.addEventListener('pointerover', onPointerOver, { passive: true })
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('keydown', onKeyDown)

  return () => {
    window.removeEventListener('focus', onWindowFocus)
    window.removeEventListener('blur', onWindowBlur)
    window.removeEventListener('pointerup', clearDragScope)
    window.removeEventListener('pointercancel', clearDragScope)
    document.removeEventListener('pointerover', onPointerOver)
    document.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('keydown', onKeyDown)
    clearDragScope()
    delete root.dataset.windowFocused
    lastEnteredScope = null
  }
}

export function getSelectionRect(range: Range): DOMRect | null {
  const rawRects = Array.from(range.getClientRects())
  const visibleRects = rawRects.filter((r) => r.width > 0 && r.height > 0)
  const rects =
    visibleRects.length > 0
      ? visibleRects
      : rawRects.filter((r) => r.width > 0 || r.height > 0)

  if (rects.length > 0) {
    let left = Infinity
    let top = Infinity
    let right = -Infinity
    let bottom = -Infinity
    for (const rect of rects) {
      if (rect.left < left) left = rect.left
      if (rect.top < top) top = rect.top
      if (rect.right > right) right = rect.right
      if (rect.bottom > bottom) bottom = rect.bottom
    }
    if (Number.isFinite(left) && Number.isFinite(top)) {
      return createDomRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
    }
  }

  const fallback = range.getBoundingClientRect()
  if (fallback.width === 0 && fallback.height === 0) return null
  return fallback
}

function parseLineNumber(el: Element | null, rowAttr: string): number | null {
  if (!el) return null
  const raw = el.getAttribute(rowAttr)
  if (raw === null) return null
  const num = Number.parseInt(raw, 10)
  return Number.isInteger(num) && num > 0 ? num : null
}

function resolveBoundaryLine(
  container: Node,
  offset: number,
  edge: 'start' | 'end',
  rowAttr: string,
): { line: number; insideRow: boolean } | null {
  const selector = `[${rowAttr}]`
  const directEl = toElement(container)
  const closestRow = directEl?.closest(selector) ?? null
  const closestLine = parseLineNumber(closestRow, rowAttr)
  if (closestLine !== null) {
    return { line: closestLine, insideRow: true }
  }

  // Container-level selection (e.g., Mod+A selectAllChildren on the scroll container)
  if (container instanceof Element) {
    const children = container.childNodes
    if (edge === 'start') {
      for (let i = Math.max(0, offset); i < children.length; i += 1) {
        const child = children[i]
        if (!(child instanceof Element)) continue
        const row = child.matches(selector) ? child : child.querySelector(selector)
        const line = parseLineNumber(row, rowAttr)
        if (line !== null) return { line, insideRow: false }
      }
    } else {
      for (let i = Math.min(children.length - 1, offset - 1); i >= 0; i -= 1) {
        const child = children[i]
        if (!(child instanceof Element)) continue
        if (child.matches(selector)) {
          const line = parseLineNumber(child, rowAttr)
          if (line !== null) return { line, insideRow: false }
        }
        const nested = child.querySelectorAll(selector)
        const lastNested = nested.length > 0 ? nested[nested.length - 1] ?? null : null
        const line = parseLineNumber(lastNested, rowAttr)
        if (line !== null) return { line, insideRow: false }
      }
    }
  }

  return null
}

export function normalizeCodeLineRange(
  range: Range,
  rowAttr = 'data-line-number',
): { startLine: number; endLine: number } | null {
  const startInfo = resolveBoundaryLine(range.startContainer, range.startOffset, 'start', rowAttr)
  const endInfo = resolveBoundaryLine(range.endContainer, range.endOffset, 'end', rowAttr)
  if (!startInfo || !endInfo) return null

  let startLine = startInfo.line
  let endLine = endInfo.line

  // Chromium triple-click off-by-one: endContainer lands at offset 0 of the next line row.
  if (endInfo.insideRow && range.endOffset === 0 && endLine > startLine) {
    endLine -= 1
  }

  if (endLine < startLine) {
    const swapped = startLine
    startLine = endLine
    endLine = swapped
  }

  return { startLine, endLine }
}

export function buildSnippetContent(
  lines: readonly string[],
  startLine: number,
  endLine: number,
): { content: string; truncated: boolean } {
  if (lines.length === 0) return { content: '', truncated: false }

  const rawStart = Math.min(startLine, endLine)
  const rawEnd = Math.max(startLine, endLine)
  const startIdx = Math.max(0, Math.floor(rawStart) - 1)
  const endIdx = Math.min(lines.length, Math.floor(rawEnd))
  if (startIdx >= endIdx) return { content: '', truncated: false }

  let truncated = false
  let slice = lines.slice(startIdx, endIdx)

  if (slice.length > MAX_SNIPPET_LINES) {
    slice = slice.slice(0, MAX_SNIPPET_LINES)
    truncated = true
  }

  let content = slice.join('\n')
  if (content.length > MAX_SNIPPET_CHARS) {
    let cut = MAX_SNIPPET_CHARS
    const lastCode = content.charCodeAt(cut - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1
    }
    content = content.slice(0, cut)
    truncated = true
  }

  return { content, truncated }
}
