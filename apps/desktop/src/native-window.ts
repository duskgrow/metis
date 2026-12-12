import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { MetisClientCore } from '@metis/client-core'
import {
  DEFAULT_ZOOM_FACTOR, clampZoomFactor,
  type DesktopConfig, type DesktopConfigStore, type DesktopTheme,
} from './config-store.js'
import type { DesktopSnapshot } from './coordinator.js'
import { METIS_IPC_CHANNELS, type DesktopConfigPatch } from './ipc-contract.js'
import {
  registerNativeIpc, toPublicDesktopSnapshot,
  type NativeIpcHandle, type NativeIpcMain, type NativeNodeRpcAdapter,
} from './native-ipc.js'
import {
  createNodeRpcAdapter, type NodeConnectionPoolLike, type NodeRpcAdapterHandle,
} from './node-rpc-adapter.js'

const LIGHT_WINDOW_BG = '#fafafa'
const DARK_WINDOW_BG = '#0d0f13'
const ZOOM_STEP = 0.1

export interface NativeInputEventLike {
  readonly type?: string
  readonly key?: string
  readonly code?: string
  readonly control?: boolean
  readonly meta?: boolean
  readonly alt?: boolean
}

export interface NativeBrowserWindowLike {
  readonly webContents: {
    loadURL(url: string): Promise<void>
    send(channel: string, ...args: unknown[]): void
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
    setZoomFactor?(factor: number): void
    getZoomFactor?(): number
    on?(event: string, listener: (...args: unknown[]) => void): void
  }
  loadURL(url: string): Promise<void>
  loadFile(path: string): Promise<void>
  on(event: string, listener: (...args: unknown[]) => void): void
  once?(event: string, listener: (...args: unknown[]) => void): void
  setMenuBarVisibility?(visible: boolean): void
}

export interface NativeDialogLike {
  showOpenDialog(
    browserWindow: NativeBrowserWindowLike,
    options: { readonly title?: string; readonly defaultPath?: string; readonly properties: readonly string[] },
  ): Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>
}

export interface LaunchNativeWindowDeps {
  readonly BrowserWindow: new (options: Record<string, unknown>) => NativeBrowserWindowLike
  readonly ipcMain: NativeIpcMain
  readonly shell: { openExternal(url: string): Promise<void> }
  readonly dialog?: NativeDialogLike
  readonly pickLocalDirectory?: (opts: { readonly defaultPath?: string; readonly title?: string }) => Promise<string | null>
  readonly currentDir: string
  readonly configStore: DesktopConfigStore
  readonly getSnapshot: () => DesktopSnapshot
  readonly refreshNodes: () => Promise<void>
  readonly onConfigUpdated: (patch: DesktopConfigPatch) => Promise<DesktopConfig>
  readonly nodeRpc?: NativeNodeRpcAdapter
  readonly pool?: NodeConnectionPoolLike
  readonly getHubClient?: () => MetisClientCore | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly setApplicationMenu?: (menu: null) => void
  readonly nativeTheme?: { readonly shouldUseDarkColors: boolean }
  readonly onClosed?: () => void
}

export interface NativeWindowSession {
  readonly window: NativeBrowserWindowLike
  readonly nativeIpc: NativeIpcHandle
  readonly nodeRpc?: NodeRpcAdapterHandle
  pushSnapshot(): void
  dispose(): void
}

export function resolveWindowBackgroundColor(theme: DesktopTheme | undefined, shouldUseDarkColors: boolean): string {
  if (theme === 'light') return LIGHT_WINDOW_BG
  if (theme === 'dark') return DARK_WINDOW_BG
  return shouldUseDarkColors ? DARK_WINDOW_BG : LIGHT_WINDOW_BG
}

export function resolveZoomShortcutDelta(input: NativeInputEventLike): { readonly reset: boolean; readonly delta: number } | undefined {
  if ((input.type !== undefined && input.type !== 'keyDown') || (!input.control && !input.meta) || input.alt) return undefined
  if (input.key === '=' || input.key === '+' || input.code === 'Equal' || input.code === 'NumpadAdd') return { reset: false, delta: ZOOM_STEP }
  if (input.key === '-' || input.key === '_' || input.code === 'Minus' || input.code === 'NumpadSubtract') return { reset: false, delta: -ZOOM_STEP }
  if (input.key === '0' || input.code === 'Digit0' || input.code === 'Numpad0') return { reset: true, delta: 0 }
  return undefined
}

function loadElectronRuntimeUi(): {
  readonly setApplicationMenu?: (menu: null) => void
  readonly shouldUseDarkColors?: boolean
  readonly dialog?: NativeDialogLike
} {
  if (typeof process.versions.electron !== 'string') return {}
  try {
    const mod = createRequire(import.meta.url)('electron') as {
      readonly Menu?: { setApplicationMenu(menu: null): void }
      readonly nativeTheme?: { readonly shouldUseDarkColors: boolean }
      readonly dialog?: NativeDialogLike
    }
    return {
      setApplicationMenu: mod.Menu ? (menu) => mod.Menu?.setApplicationMenu(menu) : undefined,
      shouldUseDarkColors: mod.nativeTheme?.shouldUseDarkColors,
      dialog: mod.dialog,
    }
  } catch { return {} }
}

export async function launchNativeDesktopWindow(deps: LaunchNativeWindowDeps): Promise<NativeWindowSession> {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const preloadPath = join(deps.currentDir, 'preload-native.cjs')
  if (!existsSync(preloadPath)) {
    throw new Error(`Metis Desktop native preload missing at ${preloadPath}`)
  }

  const runtimeUi = loadElectronRuntimeUi()
  const shouldUseDark = deps.nativeTheme?.shouldUseDarkColors ?? runtimeUi.shouldUseDarkColors ?? false
  const backgroundColor = resolveWindowBackgroundColor(deps.configStore.loadOrInit().theme, shouldUseDark)

  let mainWindow: NativeBrowserWindowLike | undefined
  let nativeIpc: NativeIpcHandle | undefined

  const ownedNodeRpc = deps.nodeRpc
    ? undefined
    : createNodeRpcAdapter({
        getNodes: () => deps.getSnapshot().nodes,
        getConfig: () => deps.configStore.loadOrInit(),
        getHubClient: deps.getHubClient,
        pool: deps.pool,
        onStreamEvent: (event) => { nativeIpc?.emitStreamEvent(event) },
      })
  const activeNodeRpc: NativeNodeRpcAdapter = deps.nodeRpc ?? ownedNodeRpc!
  const cleanup = (): void => { nativeIpc?.dispose(); void ownedNodeRpc?.dispose() }

  const activeDialog = deps.dialog ?? runtimeUi.dialog
  const pickLocalDirectory = deps.pickLocalDirectory ?? (activeDialog
    ? async (opts: { readonly defaultPath?: string; readonly title?: string }): Promise<string | null> => {
        if (!mainWindow) return null
        const res = await activeDialog.showOpenDialog(mainWindow, {
          properties: ['openDirectory', 'createDirectory'],
          ...(opts.defaultPath ? { defaultPath: opts.defaultPath } : {}),
          ...(opts.title ? { title: opts.title } : {}),
        })
        return res.canceled ? null : (res.filePaths[0]?.trim() || null)
      }
    : undefined)

  nativeIpc = registerNativeIpc({
    ipcMain: deps.ipcMain, configStore: deps.configStore, getSnapshot: deps.getSnapshot,
    refreshNodes: deps.refreshNodes, onConfigUpdated: deps.onConfigUpdated,
    nodeRpc: activeNodeRpc, pickLocalDirectory,
    getZoomFactor: () => clampZoomFactor(mainWindow?.webContents.getZoomFactor?.() ?? deps.configStore.loadOrInit().zoomFactor ?? DEFAULT_ZOOM_FACTOR),
    applyZoomFactor: (factor) => { mainWindow?.webContents.setZoomFactor?.(clampZoomFactor(factor)) },
    sendStreamBatch: (batch) => { mainWindow?.webContents.send(METIS_IPC_CHANNELS.streamBatch, batch) },
  })

  try {
    if (platform !== 'darwin') (deps.setApplicationMenu ?? runtimeUi.setApplicationMenu)?.(null)
    mainWindow = new deps.BrowserWindow({
      width: 1440, height: 920, minWidth: 960, minHeight: 620, show: true, title: 'Metis', backgroundColor,
      ...(platform !== 'darwin' ? { autoHideMenuBar: true } : {}),
      webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
    })

    if (platform !== 'darwin') mainWindow.setMenuBarVisibility?.(false)

    const applySavedZoom = (): void => {
      mainWindow?.webContents.setZoomFactor?.(
        clampZoomFactor(deps.configStore.loadOrInit().zoomFactor ?? DEFAULT_ZOOM_FACTOR),
      )
    }
    applySavedZoom()
    mainWindow.once?.('ready-to-show', applySavedZoom)
    mainWindow.webContents.on?.('did-finish-load', applySavedZoom)

    mainWindow.webContents.on?.('before-input-event', (event, rawInput) => {
      if (typeof rawInput !== 'object' || rawInput === null) return
      const action = resolveZoomShortcutDelta(rawInput as NativeInputEventLike)
      if (!action) return
      ;(event as { preventDefault?: () => void } | undefined)?.preventDefault?.()
      const current = clampZoomFactor(deps.configStore.loadOrInit().zoomFactor ?? DEFAULT_ZOOM_FACTOR)
      const zoomFactor = action.reset ? DEFAULT_ZOOM_FACTOR : clampZoomFactor(current + action.delta)
      mainWindow?.webContents.setZoomFactor?.(zoomFactor)
      deps.configStore.updateConfig({ zoomFactor })
      nativeIpc?.emitStreamEvent({ type: 'view.zoom', timestamp: Date.now(), payload: { zoomFactor } })
    })

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) void deps.shell.openExternal(url)
      return { action: 'deny' }
    })

    mainWindow.on('closed', () => { mainWindow = undefined; cleanup(); deps.onClosed?.() })

    const devUrl = env.METIS_RENDERER_DEV_URL?.trim()
    if (devUrl) {
      await mainWindow.loadURL(devUrl)
      console.log('[metis-desktop] native renderer loaded from dev server:', devUrl)
    } else {
      const rendererIndex = join(deps.currentDir, 'renderer', 'index.html')
      if (!existsSync(rendererIndex)) {
        throw new Error(`Metis Desktop native renderer bundle missing at ${rendererIndex}`)
      }
      await mainWindow.loadFile(rendererIndex)
      console.log('[metis-desktop] native renderer loaded:', rendererIndex)
    }
    applySavedZoom()
  } catch (error) {
    cleanup()
    throw error
  }

  const activeIpc = nativeIpc
  return {
    window: mainWindow,
    nativeIpc: activeIpc,
    nodeRpc: ownedNodeRpc,
    pushSnapshot(): void {
      activeIpc.emitStreamEvent({
        type: 'workbench:snapshot',
        timestamp: Date.now(),
        payload: toPublicDesktopSnapshot(deps.getSnapshot()),
      })
    },
    dispose(): void { cleanup() },
  }
}
