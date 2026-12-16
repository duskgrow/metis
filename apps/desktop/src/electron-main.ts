import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthorizedDeviceStore, type NodeDescriptor } from '@metis/protocol'
import { METIS_VERSION } from '@metis/server/dist/version.generated.js'
import { MetisClientCore } from '@metis/client-core'
import {
  DesktopConfigStore,
  preserveDirectNodeSshMetadata,
  resolveMetisHome,
  type DesktopConfig,
  type DesktopDirectNodeConfig,
} from './config-store.js'
import { PrivateLocalServerManager } from './local-server.js'
import {
  SystemSshRunner,
  connectSshNode,
  recoverSshConnectionFromBookmark,
  sshDirectNodeId,
  validateSshConnection,
  type SshConnectionOptions,
  type SshNodeConnection,
} from './ssh-node.js'
import {
  buildDesktopNodeList,
  type DesktopNodeItem,
  type DesktopSnapshot,
} from './coordinator.js'
import type { DesktopConfigPatch, IpcResult } from './ipc-contract.js'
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
interface ElectronAppLike {
  whenReady(): Promise<void>
  quit(): void
  on(event: string, listener: (...args: unknown[]) => void): void
  setName(name: string): void
  setPath(name: string, path: string): void
  requestSingleInstanceLock?(): boolean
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
}

const SSH_TEARDOWN_WAIT_MS = 3_000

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

  let nativeSession: NativeWindowSession | undefined
  if (!acquireDesktopSingleInstanceLock(app, () => nativeSession?.window, process.env)) {
    console.log('[metis-desktop] another instance is already running for this METIS_HOME; exiting')
    return
  }

  const configStore = new DesktopConfigStore(process.env.METIS_DESKTOP_CONFIG || undefined)
  let config: DesktopConfig = configStore.loadOrInit()

  // Auto-authorize Desktop's own Ed25519 key in the local authorized_devices.json
  const localDevicesFile =
    process.env.METIS_AUTHORIZED_DEVICES_FILE
    ?? join(metisHome, 'authorized_devices.json')
  const localDeviceStore = new AuthorizedDeviceStore(localDevicesFile)
  const ensureLocalDeviceAuthorized = (): void => {
    localDeviceStore.addOrUpdate({
      deviceId: config.deviceId,
      label: config.deviceLabel,
      publicKeyPem: config.publicKeyPem,
      addedAt: Date.now(),
    })
  }
  ensureLocalDeviceAuthorized()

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
  let hubClient: MetisClientCore | undefined
  const sshConnections = new Map<string, SshNodeConnection>()
  const sshPending = new Map<string, Promise<SshNodeConnection>>()
  const sshRestartTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const sshRestartAttempts = new Map<string, number>()
  const sshTokens = new Map<string, number>()
  const sshErrors = new Map<string, string>(
    config.directNodes
      .filter((node) => node.id.startsWith('ssh-'))
      .map((node) => [node.id, 'SSH session is not running; connecting or click reconnect']),
  )
  let quitting = false
  let localRestartTimer: ReturnType<typeof setTimeout> | undefined
  let localRestartAttempt = 0
  const MAX_LOCAL_RESTART_ATTEMPTS = 10
  const MAX_SSH_RESTART_ATTEMPTS = 10

  const clearLocalRestart = (): void => {
    if (localRestartTimer !== undefined) {
      clearTimeout(localRestartTimer)
      localRestartTimer = undefined
    }
  }

  const scheduleLocalServerRestart = (reason: string): void => {
    if (quitting || !config.enableLocalPrivate || localRestartTimer !== undefined) return
    if (localRestartAttempt >= MAX_LOCAL_RESTART_ATTEMPTS) {
      console.error(`[metis-desktop] local server restart limit reached: ${reason}`)
      return
    }
    const delayMs = Math.min(10_000, 500 * 2 ** localRestartAttempt)
    localRestartAttempt += 1
    console.warn(
      `[metis-desktop] local server exited (${reason}); restarting in ${String(delayMs)}ms `
      + `(attempt ${String(localRestartAttempt)}/${String(MAX_LOCAL_RESTART_ATTEMPTS)})`,
    )
    localRestartTimer = setTimeout(() => {
      localRestartTimer = undefined
      if (quitting || !config.enableLocalPrivate) return
      const phase = localServer.getState().phase
      if (phase === 'starting' || phase === 'ready') return
      ensureLocalDeviceAuthorized()
      void localServer.start()
    }, delayMs)
  }

  const uiMode = resolveDesktopUiMode(process.env)
  console.log('[metis-desktop] ui mode:', uiMode)

  const getNodes = (): DesktopNodeItem[] =>
    buildDesktopNodeList({
      config,
      localState: localServer.getState(),
      hubNodes,
    }).map((node) => {
      if (!node.id.startsWith('direct:ssh-')) return node
      const error = sshErrors.get(node.id.slice('direct:'.length))
      return error ? { ...node, status: 'error', detail: error } : node
    })

  const getSnapshot = (): DesktopSnapshot => {
    const localState = localServer.getState()
    const normalizedActiveNodeId =
      config.enableLocalPrivate
      && localState.phase === 'ready'
      && localState.reusedExternal === true
      && localState.nodeId
      && activeNodeId === `hub:${localState.nodeId}`
        ? 'local-private'
        : activeNodeId
    return {
      deviceId: config.deviceId,
      deviceLabel: config.deviceLabel,
      publicKeyPem: config.publicKeyPem,
      hubUrl: config.hubUrl,
      hubConnected,
      hubError,
      activeNodeId: normalizedActiveNodeId,
      nodes: getNodes(),
    }
  }

  const pushSnapshot = (): void => {
    nativeSession?.pushSnapshot()
  }

  const clearSshRestart = (bookmarkId: string): void => {
    const timer = sshRestartTimers.get(bookmarkId)
    if (timer !== undefined) {
      clearTimeout(timer)
      sshRestartTimers.delete(bookmarkId)
    }
  }

  const nextSshToken = (bookmarkId: string): number => {
    const token = (sshTokens.get(bookmarkId) ?? 0) + 1
    sshTokens.set(bookmarkId, token)
    return token
  }

  const resolveSshRequest = (
    bookmarkId: string,
  ): { readonly request: SshConnectionOptions; readonly node: DesktopDirectNodeConfig } | undefined => {
    const node = config.directNodes.find((item) => item.id === bookmarkId)
    if (!node) return undefined
    if (node.ssh) {
      try {
        return { request: validateSshConnection(node.ssh), node }
      } catch {
        return undefined
      }
    }
    const recovered = recoverSshConnectionFromBookmark(node)
    return recovered ? { request: recovered, node } : undefined
  }

  const scheduleSshReconnect = (bookmarkId: string, reason: string): void => {
    if (quitting || sshRestartTimers.has(bookmarkId)) return
    const resolved = resolveSshRequest(bookmarkId)
    if (!resolved) return
    const attempts = sshRestartAttempts.get(bookmarkId) ?? 0
    if (attempts >= MAX_SSH_RESTART_ATTEMPTS) {
      console.error(`[metis-desktop] SSH reconnect limit reached for ${bookmarkId}: ${reason}`)
      return
    }
    const delayMs = Math.min(10_000, 500 * 2 ** attempts)
    sshRestartAttempts.set(bookmarkId, attempts + 1)
    console.warn(
      `[metis-desktop] SSH node ${bookmarkId} disconnected (${reason}); reconnecting in ${String(delayMs)}ms `
      + `(attempt ${String(attempts + 1)}/${String(MAX_SSH_RESTART_ATTEMPTS)})`,
    )
    const timer = setTimeout(() => {
      sshRestartTimers.delete(bookmarkId)
      if (quitting) return
      const current = resolveSshRequest(bookmarkId)
      if (!current) return
      void ensureSshConnected(bookmarkId, current.request, current.node.name, {
        activate: false,
        force: false,
      }).catch(() => { /* reconnect failure is recorded and rescheduled */ })
    }, delayMs)
    sshRestartTimers.set(bookmarkId, timer)
  }

  const ensureSshConnected = async (
    bookmarkId: string,
    rawRequest: SshConnectionOptions,
    name: string,
    options: { readonly activate: boolean; readonly force: boolean },
  ): Promise<SshNodeConnection> => {
    const request = validateSshConnection(rawRequest)
    if (!options.force) {
      const pending = sshPending.get(bookmarkId)
      if (pending) return pending
    }
    clearSshRestart(bookmarkId)
    if (options.force) sshRestartAttempts.delete(bookmarkId)
    const token = nextSshToken(bookmarkId)
    const promise = (async (): Promise<SshNodeConnection> => {
      if (options.force) {
        const existing = sshConnections.get(bookmarkId)
        if (existing) {
          sshConnections.delete(bookmarkId)
          existing.close()
          await waitWithTimeout(existing.exited, SSH_TEARDOWN_WAIT_MS)
          if (quitting || sshTokens.get(bookmarkId) !== token) {
            throw new Error('SSH connection superseded')
          }
        }
      }
      try {
        const connection = await connectSshNode({
          runner: new SystemSshRunner(request),
          device: {
            deviceId: config.deviceId,
            deviceLabel: config.deviceLabel,
            publicKeyPem: config.publicKeyPem,
          },
          releaseBaseUrl: process.env.METIS_RELEASE_BASE_URL || undefined,
          releaseVersion: METIS_VERSION,
        })
        if (quitting || sshTokens.get(bookmarkId) !== token) {
          connection.close()
          throw new Error('SSH connection superseded')
        }
        sshRestartAttempts.delete(bookmarkId)
        sshErrors.delete(bookmarkId)
        const directNodes = [
          ...config.directNodes.filter((node) => node.id !== bookmarkId),
          { id: bookmarkId, name, url: connection.endpoint, ssh: request },
        ]
        try {
          config = configStore.update({
            directNodes,
            ...(options.activate ? { lastActiveNodeId: `direct:${bookmarkId}` } : {}),
          })
        } catch (error) {
          connection.close()
          throw error
        }
        if (options.activate) activeNodeId = `direct:${bookmarkId}`
        sshConnections.set(bookmarkId, connection)
        void connection.exited.then((exit) => {
          if (sshConnections.get(bookmarkId) !== connection) return
          sshConnections.delete(bookmarkId)
          if (!quitting) {
            const reason = exit.error ?? `SSH session exited (code=${String(exit.code)})`
            sshErrors.set(bookmarkId, reason)
            pushSnapshot()
            scheduleSshReconnect(bookmarkId, reason)
          }
        })
        pushSnapshot()
        return connection
      } catch (error) {
        if (sshTokens.get(bookmarkId) === token) {
          const message = error instanceof Error ? error.message : String(error)
          sshErrors.set(bookmarkId, message)
          pushSnapshot()
          if (config.directNodes.some((node) => node.id === bookmarkId)) {
            scheduleSshReconnect(bookmarkId, message)
          }
        }
        throw error
      }
    })()
    sshPending.set(bookmarkId, promise)
    try {
      return await promise
    } finally {
      if (sshPending.get(bookmarkId) === promise) sshPending.delete(bookmarkId)
    }
  }

  const connectSsh = async (rawRequest: {
    readonly host: string
    readonly user?: string
    readonly port?: number
    readonly identityFile?: string
  }) => {
    const request = validateSshConnection(rawRequest)
    const bookmarkId = sshDirectNodeId(request)
    const name = `SSH ${request.user ? `${request.user}@` : ''}${request.host}`
    const connection = await ensureSshConnected(bookmarkId, request, name, {
      activate: true,
      force: true,
    })
    return {
      nodeId: connection.nodeId,
      action: connection.action,
      endpoint: connection.endpoint,
      config,
      snapshot: getSnapshot(),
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

  const prepareNodeReconnect = async (nodeId: string): Promise<IpcResult<unknown>> => {
    if (nodeId.startsWith('direct:ssh-')) {
      const bookmarkId = nodeId.slice('direct:'.length)
      const resolved = resolveSshRequest(bookmarkId)
      if (!resolved) {
        return {
          ok: false,
          error: 'SSH connection details are unavailable for this bookmark; reconnect it from Settings → Nodes',
          code: 'SSH_CONNECTION_UNAVAILABLE',
        }
      }
      try {
        await ensureSshConnected(bookmarkId, resolved.request, resolved.node.name, {
          activate: false,
          force: true,
        })
        return { ok: true, data: undefined }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          code: 'SSH_RECONNECT_FAILED',
        }
      }
    }
    if (nodeId === 'local-private') {
      if (!config.enableLocalPrivate) {
        return { ok: false, error: 'Local private server is disabled', code: 'LOCAL_DISABLED' }
      }
      const currentState = localServer.getState()
      if (currentState.phase !== 'ready' || currentState.reusedExternal) {
        clearLocalRestart()
        localRestartAttempt = 0
        ensureLocalDeviceAuthorized()
        const started = await localServer.reconnect()
        if (started.phase !== 'ready') {
          return {
            ok: false,
            error: started.error ?? 'Local server failed to start',
            code: 'LOCAL_START_FAILED',
          }
        }
      }
    }
    await refreshHubNodes()
    return { ok: true, data: undefined }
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
    prepareNodeReconnect,
    connectSshNode: connectSsh,
    onConfigUpdated: async (patch: DesktopConfigPatch) => {
      let storePatch = toConfigStorePatch(patch)
      if ('directNodes' in patch && storePatch.directNodes !== undefined) {
        storePatch = {
          ...storePatch,
          directNodes: preserveDirectNodeSshMetadata(
            config.directNodes,
            storePatch.directNodes,
          ),
        }
      }
      config = configStore.update(storePatch)
      if ('lastActiveNodeId' in patch) {
        activeNodeId = config.lastActiveNodeId
      }
      if ('directNodes' in patch) {
        const retained = new Set((patch.directNodes ?? []).map((node) => node.id))
        for (const id of new Set([...sshConnections.keys(), ...sshPending.keys()])) {
          if (retained.has(id)) continue
          nextSshToken(id)
          clearSshRestart(id)
          sshRestartAttempts.delete(id)
          const connection = sshConnections.get(id)
          sshConnections.delete(id)
          connection?.close()
          sshErrors.delete(id)
        }
        for (const id of [...sshRestartTimers.keys()]) {
          if (retained.has(id)) continue
          clearSshRestart(id)
          sshRestartAttempts.delete(id)
          sshErrors.delete(id)
        }
        for (const id of [...sshErrors.keys()]) {
          if (retained.has(id)) continue
          sshErrors.delete(id)
        }
      }
      if (config.enableLocalPrivate && localServer.getState().phase === 'stopped') {
        clearLocalRestart()
        localRestartAttempt = 0
        ensureLocalDeviceAuthorized()
        void localServer.start()
      } else if (!config.enableLocalPrivate && localServer.getState().phase !== 'stopped') {
        clearLocalRestart()
        localRestartAttempt = 0
        await localServer.stopAndWait()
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
    console.log(
      '[metis-desktop] local server state:',
      state.phase,
      state.mode ?? '',
      state.originUrl ?? state.error ?? '',
    )
    if (state.phase === 'ready') {
      localRestartAttempt = 0
      if (state.reusedExternal && state.nodeId) {
        const duplicateHubId = `hub:${state.nodeId}`
        if (activeNodeId === duplicateHubId) activeNodeId = 'local-private'
        void nativeSession?.nodeRpc?.disconnectNode(duplicateHubId)
      }
    }
    pushSnapshot()
    if (state.phase === 'error' && !quitting) {
      scheduleLocalServerRestart(state.error ?? 'local server exited')
    }
  })

  if (config.enableLocalPrivate) {
    ensureLocalDeviceAuthorized()
    void localServer.start()
  }
  if (config.hubUrl) {
    void refreshHubNodes()
  }
  for (const node of config.directNodes) {
    if (!node.id.startsWith('ssh-')) continue
    const resolved = resolveSshRequest(node.id)
    if (!resolved) continue
    void ensureSshConnected(node.id, resolved.request, resolved.node.name, {
      activate: false,
      force: false,
    }).catch(() => { /* startup failure is recorded and retried with backoff */ })
  }

  const pollTimer = setInterval(() => {
    if (config.hubUrl) {
      void refreshHubNodes()
    }
    if (
      config.enableLocalPrivate
      && localServer.getState().phase === 'ready'
      && localServer.getState().reusedExternal
    ) {
      void localServer.checkExternalLiveness()
    }
  }, 15_000)

  app.on('before-quit', () => {
    quitting = true
    clearInterval(pollTimer)
    clearLocalRestart()
    nativeSession?.dispose()
    localServer.stop()
    for (const id of [...sshRestartTimers.keys()]) clearSshRestart(id)
    sshPending.clear()
    for (const id of [...sshTokens.keys()]) nextSshToken(id)
    for (const connection of sshConnections.values()) connection.close()
    sshConnections.clear()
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
