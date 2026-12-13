import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface SelectionPopoverAction {
  id: string
  label: string
  shortcut?: string
  icon?: ReactNode
  primary?: boolean
  onSelect: () => void
}

export interface SelectionPopoverProps {
  /** Anchor rect in viewport coordinates (e.g. from Range or gutter row) */
  rect: DOMRect | null
  /** Optional bounding viewport rect (e.g. scroll container) to clamp & hide if scrolled out */
  boundsRect?: DOMRect | null
  actions: readonly SelectionPopoverAction[]
  onDismiss: () => void
  testId?: string
}

const POPOVER_GAP = 8
const FLIP_TOP_THRESHOLD = 48
const VIEWPORT_EDGE_PAD = 10
const VIEWPORT_TOP_PAD = 8
const DEFAULT_POPOVER_HEIGHT = 30

function isRectScrolledOut(rect: DOMRect, boundsRect: DOMRect): boolean {
  return (
    rect.bottom <= boundsRect.top ||
    rect.top >= boundsRect.bottom ||
    rect.right <= boundsRect.left ||
    rect.left >= boundsRect.right
  )
}

function computePopoverPosition(
  rect: DOMRect,
  boundsRect: DOMRect | null | undefined,
  popoverWidth: number,
  popoverHeight: number,
): { left: number; top: number } {
  const effectiveTop = boundsRect ? Math.max(rect.top, boundsRect.top) : rect.top
  const effectiveBottom = boundsRect ? Math.min(rect.bottom, boundsRect.bottom) : rect.bottom
  const effectiveLeft = boundsRect ? Math.max(rect.left, boundsRect.left) : rect.left
  const effectiveRight = boundsRect ? Math.min(rect.right, boundsRect.right) : rect.right

  const topLimit = boundsRect ? Math.max(0, boundsRect.top) : 0
  const shouldFlipBelow =
    effectiveTop - topLimit < FLIP_TOP_THRESHOLD ||
    effectiveTop - popoverHeight - POPOVER_GAP < Math.max(VIEWPORT_TOP_PAD, topLimit)

  const rawTop = shouldFlipBelow
    ? effectiveBottom + POPOVER_GAP
    : effectiveTop - popoverHeight - POPOVER_GAP

  const maxTop = Math.max(VIEWPORT_TOP_PAD, window.innerHeight - popoverHeight - VIEWPORT_TOP_PAD)
  const top = Math.min(Math.max(VIEWPORT_TOP_PAD, rawTop), maxTop)

  const centerX = (effectiveLeft + effectiveRight) / 2
  const rawLeft = centerX - popoverWidth / 2
  const maxLeft = Math.max(VIEWPORT_EDGE_PAD, window.innerWidth - popoverWidth - VIEWPORT_EDGE_PAD)
  const left = Math.min(Math.max(VIEWPORT_EDGE_PAD, rawLeft), maxLeft)

  return { left: Math.round(left), top: Math.round(top) }
}

export function SelectionPopover({
  rect,
  boundsRect,
  actions,
  onDismiss,
  testId,
}: SelectionPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  const hidden =
    !rect ||
    actions.length === 0 ||
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    (boundsRect ? isRectScrolledOut(rect, boundsRect) : false)

  const rectLeft = rect?.left ?? 0
  const rectTop = rect?.top ?? 0
  const rectRight = rect?.right ?? 0
  const rectBottom = rect?.bottom ?? 0
  const boundsLeft = boundsRect?.left ?? 0
  const boundsTop = boundsRect?.top ?? 0
  const boundsRight = boundsRect?.right ?? 0
  const boundsBottom = boundsRect?.bottom ?? 0
  const hasBounds = Boolean(boundsRect)
  const actionKey = actions.map((a) => `${a.id}:${a.label}:${a.shortcut ?? ''}`).join('|')

  useLayoutEffect(() => {
    if (hidden || !rect) {
      setPos(null)
      return
    }
    const updatePosition = () => {
      const el = popoverRef.current
      if (!el) return
      const measured = el.getBoundingClientRect()
      const width = measured.width > 0 ? measured.width : 140
      const height = measured.height > 0 ? measured.height : DEFAULT_POPOVER_HEIGHT
      setPos(computePopoverPosition(rect, boundsRect, width, height))
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('resize', updatePosition)
    }
  }, [
    hidden,
    rect,
    boundsRect,
    rectLeft,
    rectTop,
    rectRight,
    rectBottom,
    hasBounds,
    boundsLeft,
    boundsTop,
    boundsRight,
    boundsBottom,
    actionKey,
  ])

  useEffect(() => {
    if (hidden) return

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onDismiss()
    }

    const onPointerDown = (e: PointerEvent) => {
      const el = popoverRef.current
      if (el && e.target instanceof Node && el.contains(e.target)) return
      onDismiss()
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [hidden, onDismiss])

  if (hidden || !rect) return null

  const fallbackPos = computePopoverPosition(rect, boundsRect, 140, DEFAULT_POPOVER_HEIGHT)
  const resolved = pos ?? fallbackPos
  const rootTestId = testId ?? 'selection-popover'

  return createPortal(
    <div
      ref={popoverRef}
      className="selection-popover"
      role="toolbar"
      aria-label="选中文本操作"
      data-testid={rootTestId}
      data-non-selectable="true"
      style={{
        left: resolved.left,
        top: resolved.top,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onMouseDown={(e) => {
        e.preventDefault()
      }}
    >
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          className={`selection-popover-btn ${action.primary ? 'primary' : ''}`.trim()}
          data-testid={`${rootTestId}-action-${action.id}`}
          onMouseDown={(e) => {
            e.preventDefault()
          }}
          onClick={() => {
            action.onSelect()
          }}
        >
          {action.icon}
          <span>{action.label}</span>
          {action.shortcut && <kbd className="selection-popover-kbd mono">{action.shortcut}</kbd>}
        </button>
      ))}
    </div>,
    document.body,
  )
}
