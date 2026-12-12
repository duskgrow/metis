import { useEffect } from 'react'
import { RotateCcw, X } from 'lucide-react'
import { formatBinding } from '../keyboard/registry'

export interface UndoToastItem {
  id: string
  sessionId: string
  title: string
}

interface UndoToastProps {
  toast: UndoToastItem
  onUndo: (sessionId: string) => void
  onDismiss: () => void
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  )
}

export function UndoToast({ toast, onUndo, onDismiss }: UndoToastProps) {
  const undoKey = formatBinding('mod+z')

  useEffect(() => {
    const timer = window.setTimeout(onDismiss, 5000)
    return () => window.clearTimeout(timer)
  }, [toast.id, onDismiss])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'z' &&
        !isEditableElement(e.target)
      ) {
        e.preventDefault()
        onUndo(toast.sessionId)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [toast.sessionId, onUndo])

  return (
    <div
      className="undo-toast"
      role="status"
      aria-live="polite"
      data-testid="archive-undo-toast"
    >
      <span className="undo-toast-text">
        已归档「<span className="undo-toast-title">{toast.title}</span>」
      </span>
      <span className="undo-toast-dot" aria-hidden="true">·</span>
      <button
        type="button"
        className="undo-toast-action"
        onClick={() => onUndo(toast.sessionId)}
      >
        <RotateCcw size={12} />
        <span>撤销</span>
        <kbd className="kbd mono">{undoKey}</kbd>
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
