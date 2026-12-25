import { useCallback, useEffect, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import { formatBinding, isMacPlatform } from '../keyboard/registry'
import type { RendererBridge, WorkId } from '../bridge/types'

export interface GenericUndoToastItem {
  readonly id: string
  readonly label: string
  readonly actionLabel?: string
  readonly onUndo: () => void
  readonly testId?: string
}

export type UndoToastItem = GenericUndoToastItem

export interface UndoToastProps {
  readonly toast: UndoToastItem
  readonly onDismiss: () => void
  readonly durationMs?: number
  readonly isMac?: boolean
}

export interface QueuedCaptureResolvedTarget {
  readonly workId: WorkId
  readonly nodeId: string
}

export interface QueuedCaptureRegistration {
  readonly onOptimisticRemove?: () => void
  readonly onPerformRemoteUndo: (
    target: QueuedCaptureResolvedTarget & { readonly clientRequestId: string },
  ) => Promise<void> | void
}

export type QueuedCaptureUndoResult =
  | { readonly status: 'executed' }
  | { readonly status: 'queued' }
  | { readonly status: 'already_undone' }
  | { readonly status: 'unknown' }

export interface QueuedCaptureUndoController {
  registerPending(
    clientRequestId: string,
    registration: QueuedCaptureRegistration,
  ): void
  resolveCreated(
    clientRequestId: string,
    target: QueuedCaptureResolvedTarget,
  ): Promise<boolean>
  rejectPending(clientRequestId: string): void
  dismiss(clientRequestId: string): void
  requestUndo(clientRequestId: string): Promise<QueuedCaptureUndoResult>
  hasPending(clientRequestId: string): boolean
  isUndoQueued(clientRequestId: string): boolean
}

const MAX_PENDING_CAPTURE_ENTRIES = 64

interface PendingCaptureUndoEntry {
  readonly registration: QueuedCaptureRegistration
  resolvedTarget: QueuedCaptureResolvedTarget | null
  undoRequested: boolean
  remoteUndoDispatched: boolean
}

/**
 * Coordinates 5 s optimistic fast-capture undo when the user clicks Undo or
 * presses Mod+Z before `POST /api/metis/work/items` returns a `wrk_` ID.
 */
export function createQueuedCaptureUndoController(
  maxEntries: number = MAX_PENDING_CAPTURE_ENTRIES,
): QueuedCaptureUndoController {
  const entries = new Map<string, PendingCaptureUndoEntry>()
  const capacity = Math.max(1, Math.floor(maxEntries))

  const evictIfNeeded = () => {
    while (entries.size >= capacity) {
      let victimKey: string | null = null
      for (const [key, entry] of entries.entries()) {
        if (!entry.undoRequested || entry.remoteUndoDispatched) {
          victimKey = key
          break
        }
      }
      if (victimKey === null) {
        victimKey = entries.keys().next().value ?? null
      }
      if (victimKey === null) break
      entries.delete(victimKey)
    }
  }

  const dispatchRemoteUndo = async (
    clientRequestId: string,
    entry: PendingCaptureUndoEntry,
  ): Promise<boolean> => {
    if (!entry.resolvedTarget || entry.remoteUndoDispatched) return false
    entry.remoteUndoDispatched = true
    const target = entry.resolvedTarget
    entries.delete(clientRequestId)
    await entry.registration.onPerformRemoteUndo({
      ...target,
      clientRequestId,
    })
    return true
  }

  return {
    registerPending(clientRequestId, registration) {
      if (!entries.has(clientRequestId)) {
        evictIfNeeded()
      }
      entries.set(clientRequestId, {
        registration,
        resolvedTarget: null,
        undoRequested: false,
        remoteUndoDispatched: false,
      })
    },

    async resolveCreated(clientRequestId, target) {
      const entry = entries.get(clientRequestId)
      if (!entry) return false
      entry.resolvedTarget = target
      if (entry.undoRequested) {
        return await dispatchRemoteUndo(clientRequestId, entry)
      }
      return false
    },

    rejectPending(clientRequestId) {
      entries.delete(clientRequestId)
    },

    dismiss(clientRequestId) {
      const entry = entries.get(clientRequestId)
      if (!entry) return
      // Never drop an in-flight queued undo before `resolveCreated` dispatches it.
      if (entry.undoRequested && !entry.remoteUndoDispatched) return
      entries.delete(clientRequestId)
    },

    async requestUndo(clientRequestId) {
      const entry = entries.get(clientRequestId)
      if (!entry) return { status: 'unknown' }
      if (entry.undoRequested) return { status: 'already_undone' }
      entry.undoRequested = true
      entry.registration.onOptimisticRemove?.()
      if (entry.resolvedTarget) {
        await dispatchRemoteUndo(clientRequestId, entry)
        return { status: 'executed' }
      }
      return { status: 'queued' }
    },

    hasPending(clientRequestId) {
      return entries.has(clientRequestId)
    },

    isUndoQueued(clientRequestId) {
      const entry = entries.get(clientRequestId)
      return Boolean(entry && entry.undoRequested && !entry.remoteUndoDispatched)
    },
  }
}

export async function performFastCaptureUndoAction(
  bridge: Pick<RendererBridge, 'performWorkAction'>,
  nodeId: string,
  workId: WorkId,
): Promise<boolean> {
  if (!bridge.performWorkAction) return false
  const res = await bridge.performWorkAction(nodeId, {
    workId,
    action: 'compost',
    skipFrictionWithinUndoGrace: true,
    reason: 'owner_fast_capture_undo',
  })
  return Boolean(res?.ok)
}

interface ElementLike {
  readonly tagName?: string
  readonly isContentEditable?: boolean
  readonly className?: string
  readonly parentElement?: ElementLike | null
  getAttribute?(name: string): string | null
  closest?(selector: string): unknown
  classList?: { contains?(token: string): boolean }
}

function asElementLike(target: unknown): ElementLike | null {
  if (!target || typeof target !== 'object') return null
  const candidate = target as ElementLike
  if (typeof candidate.tagName !== 'string') return null
  return candidate
}

function hasClassToken(el: ElementLike, token: string): boolean {
  if (el.classList?.contains?.(token)) return true
  if (typeof el.className === 'string' && el.className.length > 0) {
    return el.className.split(/\s+/).includes(token)
  }
  const attr = el.getAttribute?.('class')
  if (typeof attr === 'string' && attr.length > 0) {
    return attr.split(/\s+/).includes(token)
  }
  return false
}

function hasSuppressedAncestor(el: ElementLike): boolean {
  if (typeof el.closest === 'function') {
    try {
      if (
        el.closest(
          '.cm-editor, [data-focus-region="terminal"], .xterm, [contenteditable="true"]',
        )
      ) {
        return true
      }
    } catch {
      // Fall back to manual parent walk for lightweight DOM harnesses.
    }
  }
  let cur: ElementLike | null | undefined = el
  while (cur) {
    if (
      hasClassToken(cur, 'cm-editor') ||
      hasClassToken(cur, 'xterm') ||
      cur.getAttribute?.('data-focus-region') === 'terminal' ||
      cur.isContentEditable === true ||
      cur.getAttribute?.('contenteditable') === 'true' ||
      cur.getAttribute?.('contenteditable') === ''
    ) {
      return true
    }
    cur = cur.parentElement ?? null
  }
  return false
}

export function isEditableElement(target: EventTarget | null): boolean {
  const el = asElementLike(target)
  if (!el) return false
  const tag = (el.tagName ?? '').toUpperCase()
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable === true ||
    el.getAttribute?.('contenteditable') === 'true' ||
    el.getAttribute?.('contenteditable') === ''
  )
}

/**
 * Returns true when Mod+Z belongs to a native text control, CodeMirror editor,
 * or terminal PTY, so UndoToast must neither intercept Mod+Z nor display the
 * Mod+Z keycap hint.
 */
export function isUndoShortcutSuppressedElement(
  target: EventTarget | null,
): boolean {
  const el = asElementLike(target)
  if (!el) return false
  if (isEditableElement(target)) return true
  return hasSuppressedAncestor(el)
}

export function isStrictUndoShortcutEvent(
  e: Pick<
    KeyboardEvent,
    'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'keyCode'
  >,
  isMac: boolean = isMacPlatform(),
): boolean {
  if (e.isComposing || e.keyCode === 229) return false
  const modMatches = isMac
    ? Boolean(e.metaKey) && !e.ctrlKey
    : Boolean(e.ctrlKey) && !e.metaKey
  return (
    modMatches &&
    !e.shiftKey &&
    !e.altKey &&
    typeof e.key === 'string' &&
    e.key.toLowerCase() === 'z'
  )
}

function readActiveElementSuppressed(): boolean {
  if (typeof document === 'undefined') return false
  return isUndoShortcutSuppressedElement(document.activeElement)
}

export function UndoToast({
  toast,
  onDismiss,
  durationMs = 5000,
  isMac,
}: UndoToastProps) {
  const resolvedIsMac = isMac ?? isMacPlatform()
  const undoKey = formatBinding('mod+z', resolvedIsMac)
  const [suppressShortcutHint, setSuppressShortcutHint] = useState<boolean>(() =>
    readActiveElementSuppressed(),
  )

  const triggerUndo = useCallback(() => {
    toast.onUndo()
  }, [toast])

  useEffect(() => {
    const timer = window.setTimeout(onDismiss, durationMs)
    return () => window.clearTimeout(timer)
  }, [toast.id, onDismiss, durationMs])

  useEffect(() => {
    setSuppressShortcutHint(readActiveElementSuppressed())
    if (typeof document === 'undefined') return
    let disposed = false
    const syncFocusState = (event?: Event) => {
      if (disposed) return
      const target =
        event?.type === 'focusin'
          ? (event.target ?? document.activeElement)
          : document.activeElement
      setSuppressShortcutHint(isUndoShortcutSuppressedElement(target))
    }
    const onFocusOut = (event: Event) => {
      if (disposed) return
      const relatedTarget = (event as FocusEvent).relatedTarget
      if (relatedTarget !== undefined) {
        setSuppressShortcutHint(isUndoShortcutSuppressedElement(relatedTarget))
        if (relatedTarget === null) {
          const blurredTarget = event.target
          queueMicrotask(() => {
            if (disposed) return
            if (
              document.activeElement &&
              document.activeElement !== blurredTarget
            ) {
              setSuppressShortcutHint(readActiveElementSuppressed())
            }
          })
        }
        return
      }
      setSuppressShortcutHint(readActiveElementSuppressed())
      queueMicrotask(() => {
        if (!disposed) {
          setSuppressShortcutHint(readActiveElementSuppressed())
        }
      })
    }
    document.addEventListener('focusin', syncFocusState, true)
    document.addEventListener('focusout', onFocusOut, true)
    return () => {
      disposed = true
      document.removeEventListener('focusin', syncFocusState, true)
      document.removeEventListener('focusout', onFocusOut, true)
    }
  }, [toast.id])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return
      if (!isStrictUndoShortcutEvent(e, resolvedIsMac)) return
      const activeSuppressed =
        typeof document !== 'undefined' &&
        isUndoShortcutSuppressedElement(document.activeElement)
      if (isUndoShortcutSuppressedElement(e.target) || activeSuppressed) {
        return
      }
      e.preventDefault()
      triggerUndo()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [resolvedIsMac, triggerUndo])

  const actionLabel = toast.actionLabel ?? '撤销'
  const testId = toast.testId ?? 'undo-toast'

  return (
    <div
      className="undo-toast"
      role="status"
      aria-live="polite"
      data-testid={testId}
      data-shortcut-suppressed={suppressShortcutHint ? 'true' : 'false'}
    >
      <span className="undo-toast-text">{toast.label}</span>
      <span className="undo-toast-dot" aria-hidden="true">
        ·
      </span>
      <button
        type="button"
        className="undo-toast-action"
        data-testid="undo-toast-action-btn"
        onClick={triggerUndo}
      >
        <RotateCcw size={12} />
        <span>{actionLabel}</span>
        {!suppressShortcutHint && (
          <kbd className="kbd mono" data-testid="undo-toast-kbd">
            {undoKey}
          </kbd>
        )}
      </button>
      <button
        type="button"
        className="icon-btn icon-btn-sm undo-toast-close"
        onClick={onDismiss}
        aria-label="关闭提示"
      >
        <X size={12} />
      </button>
    </div>
  )
}
