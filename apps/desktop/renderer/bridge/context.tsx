import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createElectronBridge, type ElectronDesktopApi } from './electron-bridge'
import { createMockBridge } from './mock-bridge'
import type { DesktopSnapshot, FixtureName, RendererBridge, ThemeMode, ThemePreference } from './types'

declare global {
  interface Window {
    metisDesktop?: ElectronDesktopApi
  }
}

const VALID_FIXTURES: ReadonlySet<string> = new Set([
  'normal',
  'empty',
  'running',
  'approval',
  'question',
  'offline',
  'hydrating',
])

function readSystemTheme(): ThemeMode {
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

function resolveTheme(pref: ThemePreference): ThemeMode {
  return pref === 'light' || pref === 'dark' ? pref : readSystemTheme()
}

function readQueryConfig(): { fixture: FixtureName; initialTheme: ThemeMode; hasExplicitTheme: boolean } {
  const params = new URLSearchParams(window.location.search)
  const rawFixture = params.get('fixture') ?? 'normal'
  const fixture: FixtureName = VALID_FIXTURES.has(rawFixture)
    ? (rawFixture as FixtureName)
    : 'normal'

  const rawTheme = params.get('theme')
  if (rawTheme === 'light' || rawTheme === 'dark') {
    return { fixture, initialTheme: rawTheme, hasExplicitTheme: true }
  }
  return { fixture, initialTheme: readSystemTheme(), hasExplicitTheme: false }
}

function createBridge(fixture: FixtureName): RendererBridge {
  const electronApi = window.metisDesktop
  if (electronApi) {
    return createElectronBridge(electronApi)
  }
  return createMockBridge(fixture)
}

function applyThemeToDocument(next: ThemeMode, withTransitionLock: boolean): void {
  const root = document.documentElement
  if (root.dataset.theme === next) return
  if (!withTransitionLock) {
    root.dataset.theme = next
    return
  }
  root.dataset.themeSwitching = 'true'
  root.dataset.theme = next
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      delete root.dataset.themeSwitching
    })
  })
}

interface BridgeContextValue {
  bridge: RendererBridge
  snapshot: DesktopSnapshot | null
  theme: ThemeMode
  setTheme: (next: ThemeMode) => void
}

export const MetisBridgeContext = createContext<BridgeContextValue | null>(null)

export function MetisBridgeProvider({ children }: { children: ReactNode }) {
  const { fixture, initialTheme, hasExplicitTheme } = useMemo(() => readQueryConfig(), [])
  const bridge = useMemo(() => createBridge(fixture), [fixture])
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null)
  const [theme, setThemeState] = useState<ThemeMode>(initialTheme)
  const mountedRef = useRef(false)

  useEffect(() => {
    applyThemeToDocument(theme, mountedRef.current)
    mountedRef.current = true
  }, [theme])

  useEffect(() => {
    if (hasExplicitTheme || !snapshot) return
    const pref = snapshot.themePreference
    setThemeState(resolveTheme(pref))
    if (pref !== 'system' || !window.matchMedia) return
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = (event: MediaQueryListEvent): void => {
      setThemeState(event.matches ? 'light' : 'dark')
    }
    media.addEventListener('change', onChange)
    return () => { media.removeEventListener('change', onChange) }
  }, [hasExplicitTheme, snapshot?.themePreference])

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState((prev) => {
      if (prev === next) return prev
      applyThemeToDocument(next, true)
      return next
    })
  }, [])

  useEffect(() => {
    let active = true
    void bridge.getSnapshot().then((initial) => {
      if (active) setSnapshot(initial)
    })
    const unsub = bridge.subscribe((next) => {
      if (active) setSnapshot(next)
    })
    return () => {
      active = false
      unsub()
    }
  }, [bridge])

  const value = useMemo(
    () => ({ bridge, snapshot, theme, setTheme }),
    [bridge, snapshot, theme, setTheme],
  )

  return <MetisBridgeContext.Provider value={value}>{children}</MetisBridgeContext.Provider>
}

export function useMetisBridge(): BridgeContextValue {
  const ctx = useContext(MetisBridgeContext)
  if (!ctx) throw new Error('useMetisBridge must be used inside MetisBridgeProvider')
  return ctx
}
