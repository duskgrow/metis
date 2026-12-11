import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { AuthorizedDeviceStore, type NodeDescriptor } from '@metis/protocol'
import { MetisClientCore } from '@metis/client-core'
import { DesktopConfigStore, resolveMetisHome, type DesktopConfig } from './config-store.js'
import { PrivateLocalServerManager } from './local-server.js'
import {
  buildDesktopNodeList,
  prepareNodeNavigation,
  type DesktopNodeItem,
  type DesktopSnapshot,
} from './coordinator.js'

const RAIL_WIDTH_PX = 232
const TOPBAR_HEIGHT_PX = 40

// Minimal Electron type facade so @metis/desktop compiles cleanly without requiring
// the full 100MB electron binary package during pure workspace builds/tests.
interface ElectronWebContents {
  loadURL(url: string): Promise<void>
  reload(): void
  send(channel: string, ...args: unknown[]): void
  openDevTools(opts?: { mode?: string }): void
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
  readonly session: {
    cookies: {
      set(details: {
        url: string
        name: string
        value: string
        path?: string
        httpOnly?: boolean
        secure?: boolean
      }): Promise<void>
    }
  }
}

interface ElectronWebContentsView {
  readonly webContents: ElectronWebContents
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void
  setVisible(visible: boolean): void
}

interface ElectronBrowserWindow {
  readonly contentView: {
    addChildView(view: ElectronWebContentsView): void
    removeChildView(view: ElectronWebContentsView): void
  }
  readonly webContents: ElectronWebContents
  getContentSize(): [number, number]
  loadFile(path: string): Promise<void>
  on(event: string, listener: (...args: unknown[]) => void): void
}

interface ElectronModule {
  readonly app: {
    whenReady(): Promise<void>
    quit(): void
    on(event: string, listener: (...args: unknown[]) => void): void
    setName(name: string): void
    setPath(name: string, path: string): void
  }
  readonly BrowserWindow: new (options: Record<string, unknown>) => ElectronBrowserWindow
  readonly WebContentsView: new (options?: Record<string, unknown>) => ElectronWebContentsView
  readonly ipcMain: {
    handle(channel: string, listener: (_event: unknown, ...args: any[]) => unknown): void
  }
  readonly shell: {
    openExternal(url: string): Promise<void>
  }
  readonly clipboard: {
    writeText(text: string): void
  }
}

const currentDir = dirname(fileURLToPath(import.meta.url))
const appRoot = resolve(currentDir, '..')

function resolveServerBinPath(): string {
  const req = createRequire(import.meta.url)
  const serverPkg = req.resolve('@metis/server/package.json')
  return join(dirname(serverPkg), 'dist', 'bin.js')
}

async function loadElectron(): Promise<ElectronModule> {
  const req = createRequire(import.meta.url)
  return req('electron') as ElectronModule
}

export async function runDesktopApp(): Promise<void> {
  const electron = await loadElectron()
  const { app, BrowserWindow, WebContentsView, ipcMain, shell, clipboard } = electron

  console.log('[metis-desktop] main process started (electron ' + String(process.versions.electron) + ')')
  app.setName('Metis')
  const metisHome = resolveMetisHome()
  // Isolate Metis Chromium userData & GPU cache from DSH Desktop or any other Electron app.
  const userDataDir = process.env.METIS_DESKTOP_USER_DATA || join(metisHome, 'electron-data')
  app.setPath('userData', userDataDir)

  const configStore = new DesktopConfigStore(process.env.METIS_DESKTOP_CONFIG || undefined)
  let config: DesktopConfig = configStore.loadOrInit()

  // Auto-authorize Desktop's own Ed25519 key in the local authorized_devices.json
  const localDevicesFile =
    process.env.METIS_AUTHORIZED_DEVICES_FILE
    ?? join(metisHome, 'authorized_devices.json')
  const localDeviceStore = new AuthorizedDeviceStore(localDevicesFile)
  localDeviceStore.addOrUpdate({
    deviceId: config.deviceId,
    label: config.deviceLabel,
    publicKeyPem: config.publicKeyPem,
    addedAt: Date.now(),
  })

  const localServer = new PrivateLocalServerManager({
    serverBinPath: resolveServerBinPath(),
    metisHome,
    runtimeExecutable: process.env.METIS_LOCAL_SERVER_EXECUTABLE || undefined,
    dshInstallDir: process.env.METIS_DSH_INSTALL_DIR || undefined,
    profileDir: join(metisHome, 'host', 'profile'),
    authorizedDevicesFile: localDevicesFile,
    host: '127.0.0.1',
    port: 0,
  })

  let hubNodes: NodeDescriptor[] = []
  let hubConnected = false
  let hubError: string | undefined
  let activeNodeId: string | undefined = config.lastActiveNodeId
  let mainWindow: ElectronBrowserWindow | undefined
  let hubClient: MetisClientCore | undefined
  let stageHiddenForModal = false

  // One isolated WebContentsView per nodeId so switching machines preserves open tabs/scroll/state.
  const nodeViews = new Map<string, ElectronWebContentsView>()

  const getNodes = (): DesktopNodeItem[] =>
    buildDesktopNodeList({
      config,
      localState: localServer.getState(),
      hubNodes,
    })

  const getSnapshot = (): DesktopSnapshot => ({
    deviceId: config.deviceId,
    deviceLabel: config.deviceLabel,
    publicKeyPem: config.publicKeyPem,
    hubUrl: config.hubUrl,
    hubConnected,
    hubError,
    activeNodeId,
    nodes: getNodes(),
  })

  const pushSnapshot = (): void => {
    mainWindow?.webContents.send('metis:snapshot', getSnapshot())
  }

  const layoutActiveView = (): void => {
    if (!mainWindow) return
    const [width, height] = mainWindow.getContentSize()
    const stageBounds = {
      x: RAIL_WIDTH_PX,
      y: TOPBAR_HEIGHT_PX,
      width: Math.max(0, width - RAIL_WIDTH_PX),
      height: Math.max(0, height - TOPBAR_HEIGHT_PX),
    }
    for (const [id, view] of nodeViews) {
      const visible = !stageHiddenForModal && id === activeNodeId
      view.setVisible(visible)
      if (visible) {
        view.setBounds(stageBounds)
      }
    }
  }

  const refreshHubNodes = async (): Promise<void> => {
    if (!config.hubUrl) {
      hubNodes = []
      hubConnected = false
      hubError = undefined
      hubClient = undefined
      pushSnapshot()
      return
    }
    try {
      const client = new MetisClientCore({
        hubUrl: config.hubUrl,
        device: { deviceId: config.deviceId, privateKeyPem: config.privateKeyPem },
      })
      await client.loginToHub()
      hubClient = client
      hubNodes = await client.listNodes()
      hubConnected = true
      hubError = undefined
    } catch (error) {
      hubConnected = false
      hubError = error instanceof Error ? error.message : String(error)
    }
    pushSnapshot()
  }

  const openOrFocusNode = async (nodeId: string, forceReload = false): Promise<{ ok: boolean; error?: string }> => {
    const node = getNodes().find((n) => n.id === nodeId)
    if (!node) {
      return { ok: false, error: `Unknown node: ${nodeId}` }
    }
    activeNodeId = nodeId
    config = configStore.update({ lastActiveNodeId: nodeId })
    pushSnapshot()

    if (!mainWindow) {
      return { ok: true }
    }

    let view = nodeViews.get(nodeId)
    const isNew = !view
    if (!view) {
      // Dedicated Chromium storage partition per node guarantees zero Cookie/localStorage cross-talk.
      const safePartition = `persist:metis-node-${nodeId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      view = new WebContentsView({
        webPreferences: {
          partition: safePartition,
          contextIsolation: true,
          nodeIntegration: false,
        },
      })
      view.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('http://') || url.startsWith('https://')) {
          void shell.openExternal(url)
        }
        return { action: 'deny' }
      })
      mainWindow.contentView.addChildView(view)
      nodeViews.set(nodeId, view)
    }

    layoutActiveView()

    if (isNew || forceReload) {
      try {
        const nav = await prepareNodeNavigation({
          node,
          config,
          client: node.kind === 'hub' ? hubClient : undefined,
        })
        for (const item of nav.cookiesToInject) {
          await view.webContents.session.cookies.set({
            url: item.url,
            name: item.cookie.name,
            value: item.cookie.value,
            path: item.cookie.path,
            httpOnly: item.cookie.httpOnly,
            secure: item.cookie.secure,
          })
        }
        await view.webContents.loadURL(nav.targetUrl)
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    return { ok: true }
  }

  // Register IPC handlers before opening window
  ipcMain.handle('metis:get-snapshot', () => getSnapshot())
  ipcMain.handle('metis:select-node', async (_evt, nodeId: string) => openOrFocusNode(nodeId, false))
  ipcMain.handle('metis:reload-node', async (_evt, nodeId?: string) => {
    const target = nodeId ?? activeNodeId
    if (!target) return { ok: false, error: 'No active node' }
    return openOrFocusNode(target, true)
  })
  ipcMain.handle('metis:refresh-hub', async () => {
    await refreshHubNodes()
    return getSnapshot()
  })
  ipcMain.handle('metis:set-modal-open', (_evt, open: boolean) => {
    stageHiddenForModal = Boolean(open)
    layoutActiveView()
    return { ok: true }
  })
  ipcMain.handle('metis:save-settings', async (_evt, payload: {
    hubUrl?: string
    enableLocalPrivate?: boolean
    directNodes?: DesktopConfig['directNodes']
  }) => {
    const cleanHub = payload.hubUrl?.trim() || undefined
    config = configStore.update({
      hubUrl: cleanHub,
      enableLocalPrivate: payload.enableLocalPrivate ?? config.enableLocalPrivate,
      directNodes: payload.directNodes ?? config.directNodes,
    })
    if (config.enableLocalPrivate && localServer.getState().phase === 'stopped') {
      void localServer.start()
    } else if (!config.enableLocalPrivate && localServer.getState().phase !== 'stopped') {
      localServer.stop()
    }
    await refreshHubNodes()
    return getSnapshot()
  })
  ipcMain.handle('metis:copy-public-key', () => {
    clipboard.writeText(JSON.stringify({
      deviceId: config.deviceId,
      label: config.deviceLabel,
      publicKeyPem: config.publicKeyPem,
    }, null, 2))
    return { ok: true }
  })
  ipcMain.handle('metis:open-devtools', () => {
    const view = activeNodeId ? nodeViews.get(activeNodeId) : undefined
    view?.webContents.openDevTools({ mode: 'detach' })
    return { ok: true }
  })

  await app.whenReady()
  console.log('[metis-desktop] app.whenReady() settled, creating BrowserWindow...')

  const preloadPath = join(appRoot, 'shell', 'preload.cjs')
  const indexHtmlPath = join(appRoot, 'shell', 'index.html')
  if (!existsSync(preloadPath) || !existsSync(indexHtmlPath)) {
    throw new Error(`Metis Desktop shell assets missing under ${join(appRoot, 'shell')}`)
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    show: true,
    title: 'Metis',
    backgroundColor: '#0f172a',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  mainWindow.on('resize', () => layoutActiveView())
  mainWindow.on('closed', () => {
    mainWindow = undefined
    nodeViews.clear()
  })

  await mainWindow.loadFile(indexHtmlPath)
  console.log('[metis-desktop] shell UI loaded:', indexHtmlPath)

  localServer.on('log', (line: string) => {
    console.log('[metis-local-server]', line)
  })
  localServer.on('state', (state) => {
    console.log('[metis-desktop] local server state:', state.phase, state.originUrl ?? state.error ?? '')
    pushSnapshot()
    if (state.phase === 'ready' && (!activeNodeId || activeNodeId === 'local-private')) {
      void openOrFocusNode('local-private', true)
    }
  })

  if (config.enableLocalPrivate) {
    void localServer.start()
  }
  if (config.hubUrl) {
    void refreshHubNodes()
  }

  const pollTimer = setInterval(() => {
    if (config.hubUrl) {
      void refreshHubNodes()
    }
  }, 15_000)

  app.on('before-quit', () => {
    clearInterval(pollTimer)
    localServer.stop()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}

// Auto-run when launched directly as the Electron app entrypoint.
if (typeof process.versions.electron === 'string' && process.env.ELECTRON_RUN_AS_NODE !== '1') {
  runDesktopApp().catch((error: unknown) => {
    console.error('[metis-desktop] fatal:', error)
    process.exit(1)
  })
}
