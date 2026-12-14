import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthorizedDeviceStore, type NodeDescriptor } from '@metis/protocol'
import { MetisClientCore } from '@metis/client-core'
import { DesktopConfigStore, resolveMetisHome, type DesktopConfig } from './config-store.js'
import { PrivateLocalServerManager } from './local-server.js'
import {
  buildDesktopNodeList,
  type DesktopNodeItem,
  type DesktopSnapshot,
} from './coordinator.js'
import type { DesktopConfigPatch } from './ipc-contract.js'
import { toConfigStorePatch, type NativeIpcMain } from './native-ipc.js'
import {
  launchNativeDesktopWindow,
  type NativeBrowserWindowLike,
  type NativeDialogLike,
  type NativeThemeLike,
  type NativeWindowSession,
} from './native-window.js'
import { resolveDesktopUiMode } from './ui-mode.js'

// Minimal Electron type facade so @metis/desktop compiles cleanly without requiring
// the full Electron binary package during pure workspace builds/tests.
interface ElectronModule {
  readonly app: {
    whenReady(): Promise<void>
    quit(): void
    on(event: string, listener: (...args: unknown[]) => void): void
    setName(name: string): void
    setPath(name: string, path: string): void
  }
  readonly BrowserWindow: new (options: Record<string, unknown>) => NativeBrowserWindowLike
  readonly ipcMain: NativeIpcMain
  readonly shell: {
    openExternal(url: string): Promise<void>
    openPath(path: string): Promise<string>
  }
  readonly dialog?: NativeDialogLike
  readonly nativeTheme?: NativeThemeLike
}

const currentDir = dirname(fileURLToPath(import.meta.url))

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
  const { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme } = await loadElectron()

  console.log('[metis-desktop] main process started (electron ' + String(process.versions.electron) + ')')
  app.setName('Metis')
  const metisHome = resolveMetisHome()
  // Isolate Metis Chromium userData & GPU cache from other Electron apps.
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
  let nativeSession: NativeWindowSession | undefined
  let hubClient: MetisClientCore | undefined

  const uiMode = resolveDesktopUiMode(process.env)
  console.log('[metis-desktop] ui mode:', uiMode)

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
    nativeSession?.pushSnapshot()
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

  await app.whenReady()
  console.log('[metis-desktop] app.whenReady() settled, launching native BrowserWindow...')

  nativeSession = await launchNativeDesktopWindow({
    BrowserWindow,
    ipcMain,
    shell,
    dialog,
    nativeTheme,
    currentDir,
    configStore,
    getSnapshot,
    getHubClient: () => hubClient,
    refreshNodes: refreshHubNodes,
    onConfigUpdated: async (patch: DesktopConfigPatch) => {
      config = configStore.update(toConfigStorePatch(patch))
      if ('lastActiveNodeId' in patch) {
        activeNodeId = config.lastActiveNodeId
      }
      if (config.enableLocalPrivate && localServer.getState().phase === 'stopped') {
        void localServer.start()
      } else if (!config.enableLocalPrivate && localServer.getState().phase !== 'stopped') {
        localServer.stop()
      }
      const needsNodeRefresh =
        'hubUrl' in patch
        || 'directNodes' in patch
        || 'enableLocalPrivate' in patch
        || 'hiddenNodeIds' in patch
        || 'deviceLabel' in patch
        || 'lastActiveNodeId' in patch
      if (needsNodeRefresh) {
        await refreshHubNodes()
      }
      return config
    },
    env: process.env,
  })

  localServer.on('log', (line: string) => {
    console.log('[metis-local-server]', line)
  })
  localServer.on('state', (state) => {
    console.log('[metis-desktop] local server state:', state.phase, state.originUrl ?? state.error ?? '')
    pushSnapshot()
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
    nativeSession?.dispose()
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
