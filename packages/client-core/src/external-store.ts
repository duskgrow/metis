export type StoreListener = () => void

export interface ExternalStore<T> {
  getSnapshot(): T
  subscribe(listener: StoreListener): () => void
  setState(next: T): void
  update(updater: (prev: T) => T): void
}

/**
 * Zero-dependency external store compatible with React 18 `useSyncExternalStore`.
 * Preserves snapshot referential stability when updates resolve to `Object.is` equal values.
 */
export function createExternalStore<T>(initial: T): ExternalStore<T> {
  let state = initial
  const listeners = new Set<StoreListener>()

  const getSnapshot = (): T => state

  const subscribe = (listener: StoreListener): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const setState = (next: T): void => {
    if (Object.is(state, next)) return
    state = next
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener()
      }
    }
  }

  const update = (updater: (prev: T) => T): void => {
    setState(updater(state))
  }

  return { getSnapshot, subscribe, setState, update }
}
