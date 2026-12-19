import { MetisClientCore, type DeviceCredentials } from '@metis/client-core'
import type { NodeDescriptor } from '@metis/protocol'
import {
  preserveDirectNodeSshMetadata,
  type DesktopConfig,
  type DesktopDirectNodeConfig,
} from './config-store.js'
import {
  buildDesktopNodeList,
  type DesktopNodeItem,
  type DesktopSnapshot,
} from './coordinator.js'
import type { DesktopConfigPatch, IpcResult } from './ipc-contract.js'
import type { LocalServerState } from './local-server.js'
import { toConfigStorePatch } from './native-ipc.js'
import {
  recoverSshConnectionFromBookmark,
  sshDirectNodeId,
  validateSshConnection,
  type SshConnectionOptions,
  type SshNodeConnection,
} from './ssh-node.js'

export type SshNodePhase = 'connecting' | 'reconnecting' | 'online' | 'offline' | 'error'

export interface SshNodeStatusState {
  readonly phase: SshNodePhase
  readonly attempt: number
  readonly error?: string
}

export const DEFAULT_RECONNECT_BACKOFF_STEPS_MS: readonly number[] = [
  1_000,
  2_000,
  4_000,
  8_000,
  15_000,
  30_000,
]

export const DEFAULT_HUB_POLL_INTERVAL_MS = 15_000
export const DEFAULT_HUB_QUICK_RETRY_DELAY_MS = 2_000
export const DEFAULT_HUB_FAILURE_THRESHOLD = 2
export const DEFAULT_LOCAL_DEDUP_GRACE_MS = 1_500
export const DEFAULT_SSH_TEARDOWN_WAIT_MS = 3_000

export interface BackoffOptions {
  readonly stepsMs?: readonly number[]
  readonly jitterRatio?: number
  readonly random?: () => number
}

/**
 * Compute capped exponential backoff delay with symmetric jitter.
 * Never gives up: attempts beyond the last step stay capped at the final step.
 */
export function computeReconnectBackoffMs(
  attempt: number,
  options: BackoffOptions = {},
): number {
  const steps = options.stepsMs && options.stepsMs.length > 0
    ? options.stepsMs
    : DEFAULT_RECONNECT_BACKOFF_STEPS_MS
  const clampedAttempt = Math.max(0, Math.floor(attempt))
  const base = steps[Math.min(clampedAttempt, steps.length - 1)] ?? 30_000
  const jitterRatio = options.jitterRatio ?? 0.2
  const rand = Math.min(1, Math.max(0, (options.random ?? Math.random)()))
  const factor = 1 + (rand * 2 - 1) * jitterRatio
  return Math.max(0, Math.round(base * factor))
}

export interface HubClientLike {
  loginToHub(device?: DeviceCredentials): Promise<string>
  listNodes(): Promise<NodeDescriptor[]>
  getHubCookieHeader?(): string | undefined
}

export interface LocalServerLike {
  getState(): LocalServerState
  start(): Promise<LocalServerState>
  reconnect(): Promise<LocalServerState>
  stop(): void
  stopAndWait(timeoutMs?: number): Promise<void>
  checkExternalLiveness(): Promise<LocalServerState>
  on(event: 'state', listener: (state: LocalServerState) => void): unknown
  on(event: 'external-probe-complete', listener: (probed: unknown) => void): unknown
  off?(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface ConfigStoreLike {
  loadOrInit(): DesktopConfig
  update(patch: Partial<Omit<DesktopConfig, 'version'>>): DesktopConfig
}

export interface HostControllerLogger {
  log(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface HostConnectionControllerDeps {
  readonly configStore: ConfigStoreLike
  readonly localServer: LocalServerLike
  readonly ensureLocalDeviceAuthorized: () => void
  readonly createHubClient?: (options: {
    readonly hubUrl: string
    readonly device: DeviceCredentials
  }) => HubClientLike
  readonly connectSsh: (
    request: SshConnectionOptions,
    config: DesktopConfig,
  ) => Promise<SshNodeConnection>
  readonly onSnapshotChanged?: () => void
  readonly onDisconnectNode?: (nodeId: string) => Promise<void> | void
  readonly onWakeVerifyConnections?: () => Promise<void> | void
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
  readonly cancel?: (handle: unknown) => void
  readonly random?: () => number
  readonly hubPollIntervalMs?: number
  readonly hubQuickRetryDelayMs?: number
  readonly hubFailureThreshold?: number
  readonly localDedupGraceMs?: number
  readonly sshTeardownWaitMs?: number
  readonly backoffStepsMs?: readonly number[]
  readonly jitterRatio?: number
  readonly logger?: HostControllerLogger
}

export interface RefreshHubOptions {
  readonly force?: boolean
}

function defaultSchedule(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delayMs)
  timer.unref?.()
  return timer
}

function defaultCancel(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

function isHubAuthError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { status?: unknown; code?: unknown }
    if (rec.status === 401 || rec.code === 'HUB_AUTH_EXPIRED') return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /\bHTTP\s+401\b|\(401\)|\bHUB_AUTH_EXPIRED\b/i.test(msg)
}

/**
 * Coordinates Desktop main-process host connectivity across Local Private Server,
 * Hub discovery polling, and SSH-tunneled direct nodes with resilient backoff,
 * cookie reuse, 2-strike hysteresis, local-vs-Hub dedup racing protection, and
 * sleep/wake recovery.
 */
export class HostConnectionController {
  private readonly configStore: ConfigStoreLike
  private readonly localServer: LocalServerLike
  private readonly ensureLocalDeviceAuthorized: () => void
  private readonly createHubClient: (options: {
    readonly hubUrl: string
    readonly device: DeviceCredentials
  }) => HubClientLike
  private readonly connectSshImpl: (
    request: SshConnectionOptions,
    config: DesktopConfig,
  ) => Promise<SshNodeConnection>
  private readonly onSnapshotChanged?: () => void
  private readonly onDisconnectNode?: (nodeId: string) => Promise<void> | void
  private readonly onWakeVerifyConnections?: () => Promise<void> | void
  private readonly schedule: (callback: () => void, delayMs: number) => unknown
  private readonly cancel: (handle: unknown) => void
  private readonly random: () => number
  private readonly hubPollIntervalMs: number
  private readonly hubQuickRetryDelayMs: number
  private readonly hubFailureThreshold: number
  private readonly localDedupGraceMs: number
  private readonly sshTeardownWaitMs: number
  private readonly backoffStepsMs: readonly number[]
  private readonly jitterRatio: number
  private readonly logger: HostControllerLogger

  private config: DesktopConfig
  private activeNodeId: string | undefined
  private hubNodes: NodeDescriptor[] = []
  private hubConnected = false
  private hubError: string | undefined
  private hubClient: HubClientLike | undefined
  private hubClientUrl: string | undefined
  private hubClientDeviceId: string | undefined
  private hubClientLoggedIn = false
  private hubRefreshInFlight: Promise<void> | undefined
  private hubGeneration = 0
  private hubConsecutiveFailures = 0
  private hubQuickRetryTimer: unknown
  private pollTimer: unknown

  private localRestartTimer: unknown
  private localRestartAttempt = 0
  private initialLocalProbePending: boolean
  private readonly localProbeWaiters = new Set<() => void>()

  private readonly sshConnections = new Map<string, SshNodeConnection>()
  private readonly sshPending = new Map<string, Promise<SshNodeConnection>>()
  private readonly sshRestartTimers = new Map<string, unknown>()
  private readonly sshRestartAttempts = new Map<string, number>()
  private readonly sshTokens = new Map<string, number>()
  private readonly sshStates = new Map<string, SshNodeStatusState>()
  private wakeInFlight: Promise<void> | undefined

  private started = false
  private disposed = false
  private readonly onLocalStateListener: (state: LocalServerState) => void
  private readonly onLocalProbeCompleteListener: () => void

  constructor(deps: HostConnectionControllerDeps) {
    this.configStore = deps.configStore
    this.localServer = deps.localServer
    this.ensureLocalDeviceAuthorized = deps.ensureLocalDeviceAuthorized
    this.createHubClient =
      deps.createHubClient ?? ((opts) => new MetisClientCore(opts))
    this.connectSshImpl = deps.connectSsh
    this.onSnapshotChanged = deps.onSnapshotChanged
    this.onDisconnectNode = deps.onDisconnectNode
    this.onWakeVerifyConnections = deps.onWakeVerifyConnections
    this.schedule = deps.schedule ?? defaultSchedule
    this.cancel = deps.cancel ?? defaultCancel
    this.random = deps.random ?? Math.random
    this.hubPollIntervalMs = deps.hubPollIntervalMs ?? DEFAULT_HUB_POLL_INTERVAL_MS
    this.hubQuickRetryDelayMs = deps.hubQuickRetryDelayMs ?? DEFAULT_HUB_QUICK_RETRY_DELAY_MS
    this.hubFailureThreshold = Math.max(1, deps.hubFailureThreshold ?? DEFAULT_HUB_FAILURE_THRESHOLD)
    this.localDedupGraceMs = Math.max(0, deps.localDedupGraceMs ?? DEFAULT_LOCAL_DEDUP_GRACE_MS)
    this.sshTeardownWaitMs = deps.sshTeardownWaitMs ?? DEFAULT_SSH_TEARDOWN_WAIT_MS
    this.backoffStepsMs = deps.backoffStepsMs ?? DEFAULT_RECONNECT_BACKOFF_STEPS_MS
    this.jitterRatio = deps.jitterRatio ?? 0.2
    this.logger = deps.logger ?? console

    this.config = this.configStore.loadOrInit()
    this.activeNodeId = this.config.lastActiveNodeId
    this.initialLocalProbePending =
      this.config.enableLocalPrivate
      && this.localServer.getState().phase !== 'ready'
      && this.localServer.getState().phase !== 'error'

    // Honest initial SSH status: saved SSH bookmarks begin in 'connecting' (never pre-seeded as 'error').
    for (const node of this.config.directNodes) {
      if (node.id.startsWith('ssh-')) {
        this.sshStates.set(node.id, { phase: 'connecting', attempt: 0 })
      }
    }

    this.onLocalProbeCompleteListener = (): void => {
      this.resolveInitialLocalProbe()
    }
    this.onLocalStateListener = (state: LocalServerState): void => {
      this.handleLocalServerState(state)
    }
    this.localServer.on('external-probe-complete', this.onLocalProbeCompleteListener)
    this.localServer.on('state', this.onLocalStateListener)
  }

  getConfig(): DesktopConfig {
    return this.config
  }

  getHubClient(): MetisClientCore | undefined {
    return this.hubClient instanceof MetisClientCore ? this.hubClient : undefined
  }

  /** Sync the shared Hub client after an external cookie refresh (e.g. node-rpc-auth). */
  setHubClient(client: HubClientLike): void {
    if (!this.config.hubUrl) return
    this.hubClient = client
    this.hubClientUrl = this.config.hubUrl
    this.hubClientDeviceId = this.config.deviceId
    this.hubClientLoggedIn = true
  }

  getLocalRestartAttempt(): number {
    return this.localRestartAttempt
  }

  getSshState(bookmarkId: string): SshNodeStatusState | undefined {
    return this.sshStates.get(bookmarkId)
  }

  getHubConsecutiveFailures(): number {
    return this.hubConsecutiveFailures
  }

  getNodes(): DesktopNodeItem[] {
    return buildDesktopNodeList({
      config: this.config,
      localState: this.localServer.getState(),
      hubNodes: this.hubNodes,
    }).map((node) => {
      if (!node.id.startsWith('direct:ssh-')) return node
      const bookmarkId = node.id.slice('direct:'.length)
      const sshState = this.sshStates.get(bookmarkId)
      if (!sshState || sshState.phase === 'online') return node
      if (sshState.phase === 'connecting') {
        return {
          ...node,
          status: 'connecting',
          detail: 'Connecting over SSH…',
        }
      }
      if (sshState.phase === 'reconnecting') {
        return {
          ...node,
          status: 'reconnecting',
          detail: sshState.error
            ? `Reconnecting over SSH (attempt ${String(sshState.attempt)}): ${sshState.error}`
            : `Reconnecting over SSH (attempt ${String(sshState.attempt)})…`,
        }
      }
      if (sshState.phase === 'offline') {
        return {
          ...node,
          status: 'offline',
          detail: sshState.error ?? node.detail,
        }
      }
      return {
        ...node,
        status: 'error',
        detail: sshState.error ?? 'SSH connection failed',
      }
    })
  }

  getSnapshot(): DesktopSnapshot {
    const localState = this.localServer.getState()
    const normalizedActiveNodeId =
      this.config.enableLocalPrivate
      && localState.phase === 'ready'
      && localState.reusedExternal === true
      && localState.nodeId
      && this.activeNodeId === `hub:${localState.nodeId}`
        ? 'local-private'
        : this.activeNodeId
    return {
      deviceId: this.config.deviceId,
      deviceLabel: this.config.deviceLabel,
      publicKeyPem: this.config.publicKeyPem,
      hubUrl: this.config.hubUrl,
      hubConnected: this.hubConnected,
      hubError: this.hubError,
      activeNodeId: normalizedActiveNodeId,
      nodes: this.getNodes(),
    }
  }

  /**
   * Kick off local server boot, initial Hub poll, SSH bookmark connections,
   * and periodic polling. Designed to run concurrently with BrowserWindow creation.
   */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true

    if (this.config.enableLocalPrivate) {
      this.initialLocalProbePending =
        this.localServer.getState().phase !== 'ready'
        && this.localServer.getState().phase !== 'error'
      this.ensureLocalDeviceAuthorized()
      void this.localServer.start()
    } else {
      this.resolveInitialLocalProbe()
    }

    if (this.config.hubUrl) {
      void this.refreshHubNodes()
    }

    this.connectSavedSshBookmarks()
    this.scheduleNextPollTick()
  }

  private scheduleNextPollTick(): void {
    if (this.disposed || this.pollTimer !== undefined || this.hubPollIntervalMs <= 0) return
    this.pollTimer = this.schedule(() => {
      this.pollTimer = undefined
      if (this.disposed) return
      if (this.config.hubUrl) {
        void this.refreshHubNodes()
      }
      const localState = this.localServer.getState()
      if (
        this.config.enableLocalPrivate
        && localState.phase === 'ready'
        && localState.reusedExternal
      ) {
        void this.localServer.checkExternalLiveness()
      }
      this.scheduleNextPollTick()
    }, this.hubPollIntervalMs)
  }

  private resolveInitialLocalProbe(): void {
    if (!this.initialLocalProbePending) return
    this.initialLocalProbePending = false
    for (const resolve of [...this.localProbeWaiters]) {
      resolve()
    }
    this.localProbeWaiters.clear()
  }

  private async waitForInitialLocalProbe(): Promise<void> {
    if (
      !this.initialLocalProbePending
      || !this.config.enableLocalPrivate
      || this.localDedupGraceMs <= 0
    ) {
      return
    }
    const phase = this.localServer.getState().phase
    if (phase === 'ready' || phase === 'error') {
      this.resolveInitialLocalProbe()
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: unknown
      const done = (): void => {
        if (settled) return
        settled = true
        this.localProbeWaiters.delete(done)
        if (timer !== undefined) this.cancel(timer)
        resolve()
      }
      this.localProbeWaiters.add(done)
      timer = this.schedule(done, this.localDedupGraceMs)
    })
  }

  private handleLocalServerState(state: LocalServerState): void {
    this.logger.log(
      '[metis-desktop] local server state:',
      state.phase,
      state.mode ?? '',
      state.originUrl ?? state.error ?? '',
    )
    if (state.phase === 'ready' || state.phase === 'error') {
      this.resolveInitialLocalProbe()
    }
    if (state.phase === 'ready') {
      this.clearLocalRestart()
      this.localRestartAttempt = 0
      if (state.reusedExternal && state.nodeId) {
        const duplicateHubId = `hub:${state.nodeId}`
        if (this.activeNodeId === duplicateHubId) this.activeNodeId = 'local-private'
        void Promise.resolve(this.onDisconnectNode?.(duplicateHubId)).catch(() => undefined)
      }
    }
    this.notifySnapshotChanged()
    if (state.phase === 'error' && !this.disposed) {
      this.scheduleLocalServerRestart(state.error ?? 'local server exited')
    }
  }

  private notifySnapshotChanged(): void {
    if (!this.disposed) {
      this.onSnapshotChanged?.()
    }
  }

  private clearLocalRestart(): void {
    if (this.localRestartTimer !== undefined) {
      this.cancel(this.localRestartTimer)
      this.localRestartTimer = undefined
    }
  }

  private scheduleLocalServerRestart(reason: string): void {
    if (this.disposed || !this.config.enableLocalPrivate || this.localRestartTimer !== undefined) return
    const delayMs = computeReconnectBackoffMs(this.localRestartAttempt, {
      stepsMs: this.backoffStepsMs,
      jitterRatio: this.jitterRatio,
      random: this.random,
    })
    this.localRestartAttempt += 1
    this.logger.warn(
      `[metis-desktop] local server exited (${reason}); restarting in ${String(delayMs)}ms `
      + `(attempt ${String(this.localRestartAttempt)})`,
    )
    this.localRestartTimer = this.schedule(() => {
      this.localRestartTimer = undefined
      if (this.disposed || !this.config.enableLocalPrivate) return
      const phase = this.localServer.getState().phase
      if (phase === 'starting' || phase === 'ready') return
      this.ensureLocalDeviceAuthorized()
      void this.localServer.start()
    }, delayMs)
  }

  private clearHubQuickRetry(): void {
    if (this.hubQuickRetryTimer !== undefined) {
      this.cancel(this.hubQuickRetryTimer)
      this.hubQuickRetryTimer = undefined
    }
  }

  private ensureHubClient(hubUrl: string): HubClientLike {
    if (
      this.hubClient !== undefined
      && this.hubClientUrl === hubUrl
      && this.hubClientDeviceId === this.config.deviceId
    ) {
      return this.hubClient
    }
    const client = this.createHubClient({
      hubUrl,
      device: {
        deviceId: this.config.deviceId,
        privateKeyPem: this.config.privateKeyPem,
      },
    })
    this.hubClient = client
    this.hubClientUrl = hubUrl
    this.hubClientDeviceId = this.config.deviceId
    this.hubClientLoggedIn = false
    return client
  }

  /**
   * Poll Hub node list with persistent client/cookie reuse, single-flight
   * coalescing, local-vs-Hub dedup race protection, and 2-strike hysteresis.
   */
  refreshHubNodes(options: RefreshHubOptions = {}): Promise<void> {
    if (this.disposed) return Promise.resolve()

    const hubUrl = this.config.hubUrl
    if (!hubUrl) {
      this.hubGeneration += 1
      this.clearHubQuickRetry()
      this.hubRefreshInFlight = undefined
      this.hubNodes = []
      this.hubConnected = false
      this.hubError = undefined
      this.hubConsecutiveFailures = 0
      this.hubClient = undefined
      this.hubClientUrl = undefined
      this.hubClientDeviceId = undefined
      this.hubClientLoggedIn = false
      this.notifySnapshotChanged()
      return Promise.resolve()
    }

    if (!options.force && this.hubRefreshInFlight !== undefined) {
      return this.hubRefreshInFlight
    }

    if (options.force) {
      this.hubGeneration += 1
      this.clearHubQuickRetry()
    }
    const generation = this.hubGeneration

    const run = (async (): Promise<void> => {
      try {
        const client = this.ensureHubClient(hubUrl)
        if (!this.hubClientLoggedIn) {
          await client.loginToHub()
          if (this.disposed || generation !== this.hubGeneration) return
          this.hubClientLoggedIn = true
        }
        let nextNodes: NodeDescriptor[]
        try {
          nextNodes = await client.listNodes()
        } catch (error) {
          if (isHubAuthError(error)) {
            this.hubClientLoggedIn = false
            await client.loginToHub()
            if (this.disposed || generation !== this.hubGeneration) return
            this.hubClientLoggedIn = true
            nextNodes = await client.listNodes()
          } else {
            throw error
          }
        }
        if (this.disposed || generation !== this.hubGeneration) return

        // Avoid emitting hub:<localNodeId> while localServer is finishing its
        // initial persistent server.json probe on startup.
        if (this.initialLocalProbePending) {
          await this.waitForInitialLocalProbe()
          if (this.disposed || generation !== this.hubGeneration) return
        }

        this.clearHubQuickRetry()
        this.hubConsecutiveFailures = 0
        this.hubNodes = nextNodes
        this.hubConnected = true
        this.hubError = undefined
        this.notifySnapshotChanged()
      } catch (error) {
        if (this.disposed || generation !== this.hubGeneration) return
        this.hubConsecutiveFailures += 1
        const message = error instanceof Error ? error.message : String(error)
        if (this.hubConsecutiveFailures < this.hubFailureThreshold) {
          // 2-strike hysteresis: keep current connected/error state on the 1st
          // transient failure and schedule a quick verification probe.
          if (this.hubQuickRetryTimer === undefined) {
            this.hubQuickRetryTimer = this.schedule(() => {
              this.hubQuickRetryTimer = undefined
              if (this.disposed || generation !== this.hubGeneration) return
              void this.refreshHubNodes()
            }, this.hubQuickRetryDelayMs)
          }
          return
        }
        this.hubConnected = false
        this.hubError = message
        this.notifySnapshotChanged()
      }
    })()

    const tracked = run.finally(() => {
      if (this.hubRefreshInFlight === tracked) {
        this.hubRefreshInFlight = undefined
      }
    })
    this.hubRefreshInFlight = tracked
    return tracked
  }

  private clearSshRestart(bookmarkId: string): void {
    const timer = this.sshRestartTimers.get(bookmarkId)
    if (timer !== undefined) {
      this.cancel(timer)
      this.sshRestartTimers.delete(bookmarkId)
    }
  }

  private nextSshToken(bookmarkId: string): number {
    const token = (this.sshTokens.get(bookmarkId) ?? 0) + 1
    this.sshTokens.set(bookmarkId, token)
    return token
  }

  private resolveSshRequest(
    bookmarkId: string,
  ): { readonly request: SshConnectionOptions; readonly node: DesktopDirectNodeConfig } | undefined {
    const node = this.config.directNodes.find((item) => item.id === bookmarkId)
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

  private scheduleSshReconnect(bookmarkId: string, reason: string, afterLiveDrop: boolean): void {
    if (this.disposed || this.sshRestartTimers.has(bookmarkId)) return
    const resolved = this.resolveSshRequest(bookmarkId)
    if (!resolved) return
    const attempts = this.sshRestartAttempts.get(bookmarkId) ?? 0
    const delayMs = computeReconnectBackoffMs(attempts, {
      stepsMs: this.backoffStepsMs,
      jitterRatio: this.jitterRatio,
      random: this.random,
    })
    const nextAttempt = attempts + 1
    this.sshRestartAttempts.set(bookmarkId, nextAttempt)
    this.sshStates.set(bookmarkId, {
      phase: afterLiveDrop ? 'reconnecting' : 'error',
      attempt: nextAttempt,
      error: reason,
    })
    this.notifySnapshotChanged()
    this.logger.warn(
      `[metis-desktop] SSH node ${bookmarkId} disconnected (${reason}); reconnecting in ${String(delayMs)}ms `
      + `(attempt ${String(nextAttempt)})`,
    )
    const timer = this.schedule(() => {
      this.sshRestartTimers.delete(bookmarkId)
      if (this.disposed) return
      const current = this.resolveSshRequest(bookmarkId)
      if (!current) return
      void this.ensureSshConnected(bookmarkId, current.request, current.node.name, {
        activate: false,
        force: false,
      }).catch(() => { /* reconnect failure is recorded and rescheduled */ })
    }, delayMs)
    this.sshRestartTimers.set(bookmarkId, timer)
  }

  private async waitForTeardown(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: unknown
    try {
      await Promise.race([
        promise.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = this.schedule(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) this.cancel(timer)
    }
  }

  async ensureSshConnected(
    bookmarkId: string,
    rawRequest: SshConnectionOptions,
    name: string,
    options: { readonly activate: boolean; readonly force: boolean },
  ): Promise<SshNodeConnection> {
    const request = validateSshConnection(rawRequest)
    if (!options.force) {
      const pending = this.sshPending.get(bookmarkId)
      if (pending) return pending
    }
    this.clearSshRestart(bookmarkId)
    if (options.force) this.sshRestartAttempts.delete(bookmarkId)
    const token = this.nextSshToken(bookmarkId)
    const priorAttempt = this.sshRestartAttempts.get(bookmarkId) ?? 0
    const nextPhase: SshNodePhase = priorAttempt > 0 ? 'reconnecting' : 'connecting'
    this.sshStates.set(bookmarkId, { phase: nextPhase, attempt: priorAttempt })
    this.notifySnapshotChanged()

    const promise = (async (): Promise<SshNodeConnection> => {
      if (options.force) {
        const existing = this.sshConnections.get(bookmarkId)
        if (existing) {
          this.sshConnections.delete(bookmarkId)
          existing.close()
          await this.waitForTeardown(existing.exited, this.sshTeardownWaitMs)
          if (this.disposed || this.sshTokens.get(bookmarkId) !== token) {
            throw new Error('SSH connection superseded')
          }
        }
      }
      try {
        const connection = await this.connectSshImpl(request, this.config)
        if (this.disposed || this.sshTokens.get(bookmarkId) !== token) {
          connection.close()
          throw new Error('SSH connection superseded')
        }
        this.sshRestartAttempts.delete(bookmarkId)
        this.sshStates.set(bookmarkId, { phase: 'online', attempt: 0 })
        const directNodes = [
          ...this.config.directNodes.filter((node) => node.id !== bookmarkId),
          { id: bookmarkId, name, url: connection.endpoint, ssh: request },
        ]
        try {
          this.config = this.configStore.update({
            directNodes,
            ...(options.activate ? { lastActiveNodeId: `direct:${bookmarkId}` } : {}),
          })
        } catch (error) {
          connection.close()
          throw error
        }
        if (options.activate) this.activeNodeId = `direct:${bookmarkId}`
        this.sshConnections.set(bookmarkId, connection)
        void connection.exited.then((exit) => {
          if (this.sshConnections.get(bookmarkId) !== connection) return
          this.sshConnections.delete(bookmarkId)
          if (!this.disposed) {
            const reason = exit.error ?? `SSH session exited (code=${String(exit.code)})`
            this.scheduleSshReconnect(bookmarkId, reason, true)
          }
        })
        this.notifySnapshotChanged()
        return connection
      } catch (error) {
        if (this.sshTokens.get(bookmarkId) === token && !this.disposed) {
          const message = error instanceof Error ? error.message : String(error)
          if (this.config.directNodes.some((node) => node.id === bookmarkId)) {
            this.scheduleSshReconnect(bookmarkId, message, false)
          } else {
            this.sshStates.set(bookmarkId, {
              phase: 'error',
              attempt: this.sshRestartAttempts.get(bookmarkId) ?? 0,
              error: message,
            })
            this.notifySnapshotChanged()
          }
        }
        throw error
      }
    })()

    this.sshPending.set(bookmarkId, promise)
    try {
      return await promise
    } finally {
      if (this.sshPending.get(bookmarkId) === promise) this.sshPending.delete(bookmarkId)
    }
  }

  private connectSavedSshBookmarks(): void {
    for (const node of this.config.directNodes) {
      if (!node.id.startsWith('ssh-')) continue
      if (this.sshConnections.has(node.id) || this.sshPending.has(node.id)) continue
      const resolved = this.resolveSshRequest(node.id)
      if (!resolved) {
        this.sshStates.set(node.id, {
          phase: 'error',
          attempt: 0,
          error: 'SSH connection details are unavailable for this bookmark',
        })
        continue
      }
      void this.ensureSshConnected(node.id, resolved.request, resolved.node.name, {
        activate: false,
        force: false,
      }).catch(() => { /* failure is recorded and rescheduled with capped backoff */ })
    }
  }

  async connectSsh(rawRequest: {
    readonly host: string
    readonly user?: string
    readonly port?: number
    readonly identityFile?: string
  }): Promise<{
    readonly nodeId: string
    readonly action: 'reuse' | 'recover' | 'bootstrap'
    readonly endpoint: string
    readonly config: DesktopConfig
    readonly snapshot: DesktopSnapshot
  }> {
    const request = validateSshConnection(rawRequest)
    const bookmarkId = sshDirectNodeId(request)
    const name = `SSH ${request.user ? `${request.user}@` : ''}${request.host}`
    const connection = await this.ensureSshConnected(bookmarkId, request, name, {
      activate: true,
      force: true,
    })
    return {
      nodeId: connection.nodeId,
      action: connection.action,
      endpoint: connection.endpoint,
      config: this.config,
      snapshot: this.getSnapshot(),
    }
  }

  async prepareNodeReconnect(nodeId: string): Promise<IpcResult<unknown>> {
    if (nodeId.startsWith('direct:ssh-')) {
      const bookmarkId = nodeId.slice('direct:'.length)
      const resolved = this.resolveSshRequest(bookmarkId)
      if (!resolved) {
        return {
          ok: false,
          error: 'SSH connection details are unavailable for this bookmark; reconnect it from Settings → Nodes',
          code: 'SSH_CONNECTION_UNAVAILABLE',
        }
      }
      try {
        await this.ensureSshConnected(bookmarkId, resolved.request, resolved.node.name, {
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
      if (!this.config.enableLocalPrivate) {
        return { ok: false, error: 'Local private server is disabled', code: 'LOCAL_DISABLED' }
      }
      const currentState = this.localServer.getState()
      if (currentState.phase !== 'ready' || currentState.reusedExternal) {
        this.clearLocalRestart()
        this.localRestartAttempt = 0
        this.ensureLocalDeviceAuthorized()
        const started = await this.localServer.reconnect()
        if (started.phase !== 'ready') {
          return {
            ok: false,
            error: started.error ?? 'Local server failed to start',
            code: 'LOCAL_START_FAILED',
          }
        }
      }
    }
    await this.refreshHubNodes({ force: true })
    return { ok: true, data: undefined }
  }

  async updateConfig(patch: DesktopConfigPatch): Promise<DesktopConfig> {
    const previousHubUrl = this.config.hubUrl
    let storePatch = toConfigStorePatch(patch)
    if ('directNodes' in patch && storePatch.directNodes !== undefined) {
      storePatch = {
        ...storePatch,
        directNodes: preserveDirectNodeSshMetadata(
          this.config.directNodes,
          storePatch.directNodes,
        ),
      }
    }
    const previousDirectIds = this.config.directNodes.map((node) => node.id)
    this.config = this.configStore.update(storePatch)
    if ('lastActiveNodeId' in patch) {
      this.activeNodeId = this.config.lastActiveNodeId
    }
    if ('directNodes' in patch) {
      const retained = new Set((patch.directNodes ?? []).map((node) => node.id))
      for (const id of new Set([
        ...previousDirectIds,
        ...this.sshConnections.keys(),
        ...this.sshPending.keys(),
        ...this.sshRestartTimers.keys(),
        ...this.sshStates.keys(),
      ])) {
        if (retained.has(id)) continue
        this.nextSshToken(id)
        this.clearSshRestart(id)
        this.sshRestartAttempts.delete(id)
        this.sshStates.delete(id)
        const connection = this.sshConnections.get(id)
        this.sshConnections.delete(id)
        connection?.close()
        void Promise.resolve(this.onDisconnectNode?.(`direct:${id}`)).catch(() => undefined)
      }
    }
    if (this.config.enableLocalPrivate && this.localServer.getState().phase === 'stopped') {
      this.clearLocalRestart()
      this.localRestartAttempt = 0
      this.ensureLocalDeviceAuthorized()
      void this.localServer.start()
    } else if (!this.config.enableLocalPrivate && this.localServer.getState().phase !== 'stopped') {
      this.clearLocalRestart()
      this.localRestartAttempt = 0
      this.resolveInitialLocalProbe()
      await this.localServer.stopAndWait()
    }
    const hubUrlChanged = 'hubUrl' in patch && this.config.hubUrl !== previousHubUrl
    if (hubUrlChanged) {
      this.hubClient = undefined
      this.hubClientUrl = undefined
      this.hubClientDeviceId = undefined
      this.hubClientLoggedIn = false
      this.hubConsecutiveFailures = 0
      this.hubNodes = []
      this.hubConnected = false
      this.hubError = undefined
      this.clearHubQuickRetry()
    }
    const needsNodeRefresh =
      'hubUrl' in patch
      || 'directNodes' in patch
      || 'enableLocalPrivate' in patch
      || 'hiddenNodeIds' in patch
      || 'deviceLabel' in patch
      || 'lastActiveNodeId' in patch
    if (needsNodeRefresh) {
      await this.refreshHubNodes({ force: hubUrlChanged })
    }
    return this.config
  }

  /**
   * Proactively recover connectivity after OS sleep/wake (`powerMonitor` `resume` /
   * `unlock-screen`): skips pending backoff timers, refreshes Hub, checks/restarts
   * local & SSH hosts, and triggers active RPC handle verification.
   */
  handleSystemWake(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.wakeInFlight !== undefined) return this.wakeInFlight
    const run = this.runSystemWake().finally(() => {
      if (this.wakeInFlight === run) {
        this.wakeInFlight = undefined
      }
    })
    this.wakeInFlight = run
    return run
  }

  private async runSystemWake(): Promise<void> {
    if (this.disposed) return
    this.logger.log('[metis-desktop] system wake detected; verifying host connections')

    // 1. Reset Hub hysteresis/quick-retry and poll immediately.
    this.clearHubQuickRetry()
    this.hubConsecutiveFailures = 0
    const tasks: Array<Promise<unknown>> = []
    if (this.config.hubUrl) {
      tasks.push(this.refreshHubNodes({ force: true }))
    }

    // 2. Skip local server backoff or check external liveness.
    if (this.config.enableLocalPrivate) {
      const localState = this.localServer.getState()
      if (localState.phase === 'error' || localState.phase === 'stopped') {
        this.clearLocalRestart()
        this.localRestartAttempt = 0
        this.ensureLocalDeviceAuthorized()
        tasks.push(this.localServer.start())
      } else if (localState.phase === 'ready' && localState.reusedExternal) {
        tasks.push(this.localServer.checkExternalLiveness())
      }
    }

    // 3. Skip pending SSH backoff timers and reconnect any non-connected SSH bookmarks.
    for (const node of this.config.directNodes) {
      if (!node.id.startsWith('ssh-')) continue
      if (this.sshConnections.has(node.id) || this.sshPending.has(node.id)) continue
      this.clearSshRestart(node.id)
      this.sshRestartAttempts.delete(node.id)
      const resolved = this.resolveSshRequest(node.id)
      if (!resolved) continue
      tasks.push(
        this.ensureSshConnected(node.id, resolved.request, resolved.node.name, {
          activate: false,
          force: false,
        }).catch(() => undefined),
      )
    }

    // 4. Verify/reconnect active RPC handles in the connection pool.
    if (this.onWakeVerifyConnections) {
      tasks.push(Promise.resolve(this.onWakeVerifyConnections()).catch(() => undefined))
    }

    await Promise.allSettled(tasks)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.resolveInitialLocalProbe()
    if (this.pollTimer !== undefined) {
      this.cancel(this.pollTimer)
      this.pollTimer = undefined
    }
    this.clearHubQuickRetry()
    this.clearLocalRestart()
    if (this.localServer.removeListener) {
      this.localServer.removeListener('state', this.onLocalStateListener as (...args: unknown[]) => void)
      this.localServer.removeListener('external-probe-complete', this.onLocalProbeCompleteListener)
    } else if (this.localServer.off) {
      this.localServer.off('state', this.onLocalStateListener as (...args: unknown[]) => void)
      this.localServer.off('external-probe-complete', this.onLocalProbeCompleteListener)
    }
    for (const id of [...this.sshRestartTimers.keys()]) this.clearSshRestart(id)
    this.sshPending.clear()
    for (const id of [...this.sshTokens.keys()]) this.nextSshToken(id)
    for (const connection of this.sshConnections.values()) connection.close()
    this.sshConnections.clear()
  }
}
