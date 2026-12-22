import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthorizedDeviceStore } from '@metis/protocol'
import { METIS_VERSION } from '@metis/server/dist/version.generated.js'
import {
  DesktopConfigStore,
  resolveMetisHome,
  type DesktopConfig,
} from './config-store.js'
import { HostConnectionController } from './host-connection-controller.js'
import { PrivateLocalServerManager } from './local-server.js'
import {
  SystemSshRunner,
  connectSshNode,
  type SshConnectionOptions,
} from './ssh-node.js'
import type { DesktopConfigPatch } from './ipc-contract.js'
import {
  setDefaultComposerDraftStore,
  type NativeIpcMain,
} from './native-ipc.js'
import {
  launchNativeDesktopWindow,
  resolveDesktopAppIconPath,
  type NativeBrowserWindowLike,
  type NativeDialogLike,
  type NativeThemeLike,
  type NativeWindowSession,
} from './native-window.js'
import { resolveDesktopUiMode } from './ui-mode.js'
import { SessionHistoryCacheStore } from './session-history-cache-store.js'
import { ComposerDraftStore } from './composer-draft-store.js'

// Minimal Electron type facade so @metis/desktop compiles cleanly without requiring
// the full Electron binary package during pure workspace builds/tests.
interface ElectronAppLike {
  whenReady(): Promise<void>
  quit(): void
  on(event: string, listener: (...args: unknown[]) => void): void
  setName(name: string): void
  setPath(name: string, path: string): void
  requestSingleInstanceLock?(): boolean
  readonly dock?: {
    setIcon?(icon: string): void
  }
}

export interface ElectronPowerMonitorLike {
  on(event: string, listener: () => void): void
  removeListener?(event: string, listener: () => void): void
  off?(event: string, listener: () => void): void
}

interface ElectronModule {
  readonly app: ElectronAppLike
  readonly BrowserWindow: new (options: Record<string, unknown>) => NativeBrowserWindowLike
  readonly ipcMain: NativeIpcMain
  readonly shell: {
    openExternal(url: string): Promise<void>
    openPath(path: string): Promise<string>
  }
  readonly dialog?: NativeDialogLike
  readonly nativeTheme?: NativeThemeLike
  readonly powerMonitor?: ElectronPowerMonitorLike
}

/** Await a promise up to `timeoutMs`, swallowing rejections so teardown never throws. */
export async function waitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, timeoutMs)
      }),
    ])
    return !timedOut
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Acquire Electron's per-userData single-instance lock (unless explicitly bypassed
 * for multi-instance testing) and focus the existing window on `second-instance`.
 */
export function acquireDesktopSingleInstanceLock(
  app: Pick<ElectronAppLike, 'requestSingleInstanceLock' | 'quit' | 'on'>,
  getWindow: () => NativeBrowserWindowLike | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const allowMultiInstance =
    env.METIS_DESKTOP_ALLOW_MULTI_INSTANCE === '1'
    || env.NODE_TEST_CONTEXT !== undefined
  if (allowMultiInstance || typeof app.requestSingleInstanceLock !== 'function') {
    return true
  }
  const acquired = app.requestSingleInstanceLock()
  if (!acquired) {
    app.quit()
    return false
  }
  app.on('second-instance', () => {
    const win = getWindow()
    if (!win) return
    if (win.isMinimized?.()) win.restore?.()
    win.show?.()
    win.focus?.()
  })
  return true
}

/**
 * Subscribe to Electron `powerMonitor` wake events (`resume`, `unlock-screen`)
 * and return an idempotent teardown callback.
 */
export function registerPowerMonitorWakeHandlers(
  powerMonitor: ElectronPowerMonitorLike | undefined,
  onWake: () => void,
): () => void {
  if (!powerMonitor) return () => {}
  const events = ['resume', 'unlock-screen'] as const
  for (const event of events) {
    powerMonitor.on(event, onWake)
  }
  let removed = false
  return (): void => {
    if (removed) return
    removed = true
    for (const event of events) {
      if (powerMonitor.removeListener) {
        powerMonitor.removeListener(event, onWake)
      } else {
        powerMonitor.off?.(event, onWake)
      }
    }
  }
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
  const { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, powerMonitor } = await loadElectron()

  console.log('[metis-desktop] main process started (electron ' + String(process.versions.electron) + ')')
  app.setName('Metis')
  const metisHome = resolveMetisHome()
  // Isolate Metis Chromium userData & GPU cache from other Electron apps.
  const userDataDir = process.env.METIS_DESKTOP_USER_DATA || join(metisHome, 'electron-data')
  app.setPath('userData', userDataDir)

  let nativeSession: NativeWindowSession | undefined
  if (!acquireDesktopSingleInstanceLock(app, () => nativeSession?.window, process.env)) {
    console.log('[metis-desktop] another instance is already running for this METIS_HOME; exiting')
    return
  }

  const configStore = new DesktopConfigStore(process.env.METIS_DESKTOP_CONFIG || undefined)
  const initialConfig: DesktopConfig = configStore.loadOrInit()

  // Auto-authorize Desktop's own Ed25519 key in the local authorized_devices.json
  const localDevicesFile =
    process.env.METIS_AUTHORIZED_DEVICES_FILE
    ?? join(metisHome, 'authorized_devices.json')
  const localDeviceStore = new AuthorizedDeviceStore(localDevicesFile)
  const ensureLocalDeviceAuthorized = (): void => {
    const current = configStore.loadOrInit()
    localDeviceStore.addOrUpdate({
      deviceId: current.deviceId,
      label: current.deviceLabel,
      publicKeyPem: current.publicKeyPem,
      addedAt: Date.now(),
    })
  }
  ensureLocalDeviceAuthorized()

  const localServer = new PrivateLocalServerManager({
    serverBinPath: resolveServerBinPath(),
    metisHome,
    ownerDeviceId: initialConfig.deviceId,
    runtimeExecutable: process.env.METIS_LOCAL_SERVER_EXECUTABLE || undefined,
    dshInstallDir: process.env.METIS_DSH_INSTALL_DIR || undefined,
    profileDir: join(metisHome, 'host', 'profile'),
    authorizedDevicesFile: localDevicesFile,
    host: '127.0.0.1',
    port: 0,
  })
  localServer.on('log', (line: string) => {
    console.log('[metis-local-server]', line)
  })

  const controller = new HostConnectionController({
    configStore,
    localServer,
    ensureLocalDeviceAuthorized,
    connectSsh: (request: SshConnectionOptions, currentConfig: DesktopConfig) =>
      connectSshNode({
        runner: new SystemSshRunner(request),
        device: {
          deviceId: currentConfig.deviceId,
          deviceLabel: currentConfig.deviceLabel,
          publicKeyPem: currentConfig.publicKeyPem,
        },
        releaseBaseUrl: process.env.METIS_RELEASE_BASE_URL || undefined,
        releaseVersion: METIS_VERSION,
      }),
    onSnapshotChanged: () => {
      nativeSession?.pushSnapshot()
    },
    onDisconnectNode: (nodeId: string) => nativeSession?.nodeRpc?.disconnectNode(nodeId),
    onWakeVerifyConnections: () => nativeSession?.nodeRpc?.verifyConnectionsOnWake(),
  })

  const uiMode = resolveDesktopUiMode(process.env)
  console.log('[metis-desktop] ui mode:', uiMode)

  await app.whenReady()
  if (process.platform === 'darwin' && typeof app.dock?.setIcon === 'function') {
    const dockIconPath = resolveDesktopAppIconPath(currentDir, 'darwin')
    if (dockIconPath) {
      try {
        app.dock.setIcon(dockIconPath)
      } catch {
        // Ignore headless/dev dock icon errors.
      }
    }
  }
  console.log('[metis-desktop] app.whenReady() settled, starting hosts & launching native BrowserWindow...')

  // Kick off local server boot, initial Hub poll, and SSH bookmark connects
  // concurrently with BrowserWindow creation & renderer HTML/JS load.
  controller.start()

  const removePowerMonitor = registerPowerMonitorWakeHandlers(powerMonitor, () => {
    void controller.handleSystemWake()
  })

  const sessionHistoryCacheStore = new SessionHistoryCacheStore({ metisHome })
  const composerDraftStore = new ComposerDraftStore({ metisHome })

  setDefaultComposerDraftStore(composerDraftStore)
  try {
    nativeSession = await launchNativeDesktopWindow({
      BrowserWindow,
      ipcMain,
      shell,
      dialog,
      nativeTheme,
      currentDir,
      configStore,
      sessionHistoryCacheStore,
      getSnapshot: () => controller.getSnapshot(),
      getHubClient: () => controller.getHubClient(),
      onHubClientRefreshed: (client) => {
        controller.setHubClient(client)
      },
      refreshNodes: () => controller.refreshHubNodes(),
      prepareNodeReconnect: (nodeId) => controller.prepareNodeReconnect(nodeId),
      connectSshNode: (req) => controller.connectSsh(req),
      onConfigUpdated: (patch: DesktopConfigPatch) => controller.updateConfig(patch),
      env: process.env,
    })
  } finally {
    setDefaultComposerDraftStore(undefined)
  }

  // Push latest host snapshot in case local server / Hub / SSH progressed while renderer loaded.
  nativeSession.pushSnapshot()

  app.on('before-quit', () => {
    removePowerMonitor()
    controller.dispose()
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
