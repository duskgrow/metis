import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { NodeDescriptor } from '@metis/protocol'
import {
  DEFAULT_RECONNECT_BACKOFF_STEPS_MS,
  HostConnectionController,
  computeReconnectBackoffMs,
  defaultExchangeNodeCookie,
  registerPowerMonitorWakeHandlers,
  sshDirectNodeId,
  type ConfigStoreLike,
  type DesktopConfig,
  type HubClientLike,
  type LocalServerLike,
  type LocalServerState,
  type SshNodeConnection,
} from '../dist/main.js'

function createFakeTimerDriver() {
  let nextId = 1
  const pending = new Map<number, { delayMs: number; fn: () => void }>()
  const scheduledDelays: number[] = []
  return {
    pending,
    scheduledDelays,
    schedule(fn: () => void, delayMs: number): number {
      const id = nextId++
      pending.set(id, { delayMs, fn })
      scheduledDelays.push(delayMs)
      return id
    },
    cancel(handle: unknown): void {
      pending.delete(handle as number)
    },
    runNext(): boolean {
      const first = pending.entries().next()
      if (first.done) return false
      pending.delete(first.value[0])
      first.value[1].fn()
      return true
    },
    runMatching(predicate: (delayMs: number) => boolean): boolean {
      for (const [id, entry] of pending) {
        if (!predicate(entry.delayMs)) continue
        pending.delete(id)
        entry.fn()
        return true
      }
      return false
    },
  }
}

class FakeLocalServer extends EventEmitter implements LocalServerLike {
  state: LocalServerState
  startCalls = 0
  reconnectCalls = 0
  livenessCalls = 0
  stopCalls = 0

  constructor(initial: LocalServerState = { phase: 'stopped' }) {
    super()
    this.state = initial
  }

  getState(): LocalServerState {
    return this.state
  }

  emitState(next: LocalServerState): void {
    this.state = next
    this.emit('state', next)
  }

  emitProbeComplete(probed: unknown): void {
    this.emit('external-probe-complete', probed)
  }

  async start(): Promise<LocalServerState> {
    this.startCalls += 1
    this.emitState({ phase: 'starting' })
    return this.state
  }

  async reconnect(): Promise<LocalServerState> {
    this.reconnectCalls += 1
    return this.start()
  }

  stop(): void {
    this.stopCalls += 1
    this.emitState({ phase: 'stopped' })
  }

  async stopAndWait(): Promise<void> {
    this.stop()
  }

  async checkExternalLiveness(): Promise<LocalServerState> {
    this.livenessCalls += 1
    return this.state
  }
}

function createMemoryConfigStore(overrides: Partial<DesktopConfig> = {}): ConfigStoreLike {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  let config: DesktopConfig = {
    version: 1,
    deviceId: 'desktop-ctrl-test',
    deviceLabel: 'Ctrl Desktop',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    hubUrl: 'https://hub.example.com',
    directNodes: [],
    enableLocalPrivate: false,
    ...overrides,
  }
  return {
    loadOrInit: () => config,
    update: (patch) => {
      config = { ...config, ...patch }
      return config
    },
  }
}

function makeHubNode(nodeId: string, name = nodeId): NodeDescriptor {
  return {
    nodeId,
    name,
    platform: 'linux',
    arch: 'x64',
    dshVersion: '0.2.2-rc.5',
    metisVersion: '0.1.0',
    tags: [],
    status: 'online',
    lastSeenAt: 1_000,
  }
}

const SILENT_LOGGER = { log: () => {}, warn: () => {}, error: () => {} }

test('HostConnectionController reuses Hub cookie across polls, coalesces in-flight polls, and applies 2-strike hysteresis', async () => {
  const timers = createFakeTimerDriver()
  const configStore = createMemoryConfigStore({ enableLocalPrivate: false })
  const localServer = new FakeLocalServer({ phase: 'stopped' })

  let clientCreated = 0
  let loginCalls = 0
  let listCalls = 0
  let releaseList: (() => void) | undefined
  let nextListError: Error | undefined

  const createHubClient = (): HubClientLike => {
    clientCreated += 1
    return {
      async loginToHub() {
        loginCalls += 1
        return 'metis-hub-session=s1'
      },
      async listNodes() {
        listCalls += 1
        if (releaseList) {
          await new Promise<void>((resolve) => {
            const done = releaseList
            releaseList = () => { done?.(); resolve() }
          })
        }
        if (nextListError) throw nextListError
        return [makeHubNode('remote-gpu', 'Remote GPU')]
      },
    }
  }

  const controller = new HostConnectionController({
    configStore,
    localServer,
    ensureLocalDeviceAuthorized: () => {},
    createHubClient,
    connectSsh: async () => { throw new Error('unused') },
    schedule: timers.schedule,
    cancel: timers.cancel,
    random: () => 0.5,
    hubPollIntervalMs: 15_000,
    hubQuickRetryDelayMs: 2_000,
    hubFailureThreshold: 2,
    logger: SILENT_LOGGER,
  })

  try {
    // 1. Overlapping concurrent polls coalesce into a single in-flight call and reuse 1 client + 1 login
    let resolveSlow!: () => void
    const slowGate = new Promise<void>((r) => { resolveSlow = r })
    let gatedListCalls = 0
    const coalescedController = new HostConnectionController({
      configStore,
      localServer,
      ensureLocalDeviceAuthorized: () => {},
      createHubClient: () => ({
        async loginToHub() { loginCalls += 1; return 'metis-hub-session=c1' },
        async listNodes() {
          gatedListCalls += 1
          await slowGate
          return [makeHubNode('gpu-1')]
        },
      }),
      connectSsh: async () => { throw new Error('unused') },
      schedule: timers.schedule,
      cancel: timers.cancel,
      logger: SILENT_LOGGER,
    })
    const p1 = coalescedController.refreshHubNodes()
    const p2 = coalescedController.refreshHubNodes()
    resolveSlow()
    await Promise.all([p1, p2])
    assert.equal(gatedListCalls, 1)
    coalescedController.dispose()

    // Reset counters for main controller
    clientCreated = 0
    loginCalls = 0
    listCalls = 0

    // 2. Multiple polls reuse persistent HubClient & cookie (only 1 loginToHub!)
    await controller.refreshHubNodes()
    await controller.refreshHubNodes()
    assert.equal(clientCreated, 1)
    assert.equal(loginCalls, 1)
    assert.equal(listCalls, 2)
    assert.equal(controller.getSnapshot().hubConnected, true)
    assert.equal(controller.getSnapshot().hubError, undefined)

    // 3. 2-strike hysteresis: 1st transient failure does NOT flip hubConnected=false or set hubError,
    //    and schedules a quick 2_000ms probe retry.
    nextListError = new Error('fetch failed: ECONNRESET')
    await controller.refreshHubNodes()
    assert.equal(controller.getHubConsecutiveFailures(), 1)
    assert.equal(controller.getSnapshot().hubConnected, true)
    assert.equal(controller.getSnapshot().hubError, undefined)
    assert.equal(timers.pending.size, 1)
    assert.equal(timers.scheduledDelays.at(-1), 2_000)

    // 4. 2nd consecutive failure flips hubConnected=false and surfaces hubError.
    timers.runNext()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(controller.getHubConsecutiveFailures(), 2)
    assert.equal(controller.getSnapshot().hubConnected, false)
    assert.match(controller.getSnapshot().hubError ?? '', /ECONNRESET/u)

    // 5. Next successful poll immediately restores hubConnected=true and clears hubError.
    nextListError = undefined
    await controller.refreshHubNodes()
    assert.equal(controller.getHubConsecutiveFailures(), 0)
    assert.equal(controller.getSnapshot().hubConnected, true)
    assert.equal(controller.getSnapshot().hubError, undefined)
  } finally {
    controller.dispose()
  }
})

test('HostConnectionController guards local-vs-Hub dedup race during initial local probe', async () => {
  const timers = createFakeTimerDriver()
  const configStore = createMemoryConfigStore({ enableLocalPrivate: true })
  const localServer = new FakeLocalServer({ phase: 'starting' })
  const emittedNodeSets: string[][] = []

  const controller = new HostConnectionController({
    configStore,
    localServer,
    ensureLocalDeviceAuthorized: () => {},
    createHubClient: () => ({
      async loginToHub() { return 'metis-hub-session=ok' },
      async listNodes() {
        return [makeHubNode('local-box', 'Local Box'), makeHubNode('remote-gpu', 'Remote GPU')]
      },
    }),
    connectSsh: async () => { throw new Error('unused') },
    onSnapshotChanged: () => {
      emittedNodeSets.push(controller.getSnapshot().nodes.map((n) => n.id))
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
    localDedupGraceMs: 1_500,
    logger: SILENT_LOGGER,
  })

  try {
    const refreshPromise = controller.refreshHubNodes()
    // Give microtasks time to reach waitForInitialLocalProbe()
    await new Promise((r) => setTimeout(r, 10))
    // Hub poll has NOT emitted hub:local-box yet while localServer is still probing
    assert.equal(
      emittedNodeSets.some((ids) => ids.includes('hub:local-box')),
      false,
    )

    // Local server finishes probing and reuses external persistent local-box
    localServer.emitState({
      phase: 'ready',
      originUrl: 'http://127.0.0.1:4790',
      reusedExternal: true,
      nodeId: 'local-box',
      nodeKind: 'persistent',
    })
    localServer.emitProbeComplete({ nodeId: 'local-box' })
    await refreshPromise

    assert.equal(
      emittedNodeSets.some((ids) => ids.includes('hub:local-box')),
      false,
      'hub:local-box must never be emitted when local probe resolves within grace window',
    )
    assert.deepEqual(
      controller.getSnapshot().nodes.map((n) => n.id),
      ['local-private', 'hub:remote-gpu'],
    )
  } finally {
    controller.dispose()
  }
})

test('HostConnectionController starts saved SSH bookmarks in connecting (not error) and uses infinite capped backoff', async () => {
  const timers = createFakeTimerDriver()
  const sshReq = { host: 'gpu.lan', user: 'alice' }
  const bookmarkId = sshDirectNodeId(sshReq)
  const configStore = createMemoryConfigStore({
    hubUrl: undefined,
    enableLocalPrivate: true,
    directNodes: [
      { id: bookmarkId, name: 'SSH alice@gpu.lan', url: 'http://127.0.0.1:4000', ssh: sshReq },
    ],
  })
  const localServer = new FakeLocalServer({ phase: 'stopped' })
  let sshConnectAttempts = 0

  const controller = new HostConnectionController({
    configStore,
    localServer,
    ensureLocalDeviceAuthorized: () => {},
    connectSsh: async () => {
      sshConnectAttempts += 1
      throw new Error(`network unreachable #${String(sshConnectAttempts)}`)
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
    random: () => 0.5, // factor 1.0 -> exact step delays
    hubPollIntervalMs: 0,
    logger: SILENT_LOGGER,
  })

  try {
    // Before start(), saved SSH bookmark is honestly 'connecting' (NOT 'error')!
    const initialSshNode = controller.getNodes().find((n) => n.id === `direct:${bookmarkId}`)
    assert.equal(initialSshNode?.status, 'connecting')
    assert.equal(controller.getSshState(bookmarkId)?.phase, 'connecting')

    // Verify backoff progression caps at 30s and never stops past 10 attempts
    const expectedCurve = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000]
    for (let i = 0; i < expectedCurve.length; i += 1) {
      assert.equal(
        computeReconnectBackoffMs(i, { stepsMs: DEFAULT_RECONNECT_BACKOFF_STEPS_MS, jitterRatio: 0.2, random: () => 0.5 }),
        expectedCurve[i],
      )
    }

    // Drive 12 consecutive local server failures -> must NOT give up at 10!
    for (let i = 0; i < 12; i += 1) {
      localServer.emitState({ phase: 'error', error: `crash #${String(i + 1)}` })
      assert.equal(controller.getLocalRestartAttempt(), i + 1)
      assert.equal(timers.runNext(), true, `expected scheduled local restart at attempt ${String(i + 1)}`)
    }
    assert.equal(controller.getLocalRestartAttempt(), 12)
    assert.equal(localServer.startCalls, 12)
    assert.equal(timers.scheduledDelays.at(-1), 30_000)

    // Healthy local ready resets attempt counter to 0
    localServer.emitState({ phase: 'ready', originUrl: 'http://127.0.0.1:4790' })
    assert.equal(controller.getLocalRestartAttempt(), 0)

    // Drive 12 consecutive SSH failures -> must NOT give up at 10!
    timers.scheduledDelays.length = 0
    await assert.rejects(() =>
      controller.ensureSshConnected(bookmarkId, sshReq, 'SSH alice@gpu.lan', { activate: false, force: false }),
    )
    for (let i = 1; i < 12; i += 1) {
      assert.equal(timers.runNext(), true, `expected SSH retry timer at attempt ${String(i + 1)}`)
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(sshConnectAttempts, 12)
    assert.equal(controller.getSshState(bookmarkId)?.attempt, 12)
    assert.equal(timers.scheduledDelays.at(-1), 30_000)
  } finally {
    controller.dispose()
  }
})

test('HostConnectionController handleSystemWake skips pending backoffs, refreshes Hub/SSH/local, and wires powerMonitor events', async () => {
  const timers = createFakeTimerDriver()
  const sshReq = { host: 'lab.lan', user: 'bob' }
  const bookmarkId = sshDirectNodeId(sshReq)
  const configStore = createMemoryConfigStore({
    hubUrl: 'https://hub.example.com',
    enableLocalPrivate: true,
    directNodes: [
      { id: bookmarkId, name: 'SSH bob@lab.lan', url: 'http://127.0.0.1:4001', ssh: sshReq },
    ],
  })
  const localServer = new FakeLocalServer({ phase: 'error', error: 'slept' })
  let hubListCalls = 0
  let sshConnectCalls = 0
  let wakeVerifyCalls = 0

  const controller = new HostConnectionController({
    configStore,
    localServer,
    ensureLocalDeviceAuthorized: () => {},
    createHubClient: () => ({
      async loginToHub() { return 'metis-hub-session=wake' },
      async listNodes() {
        hubListCalls += 1
        return [makeHubNode('wake-node')]
      },
    }),
    connectSsh: async (): Promise<SshNodeConnection> => {
      sshConnectCalls += 1
      return {
        action: 'reuse',
        nodeId: 'ssh-lab',
        endpoint: 'http://127.0.0.1:45555',
        localPort: 45555,
        remotePort: 4790,
        exited: new Promise(() => {}),
        close: () => {},
      }
    },
    onWakeVerifyConnections: () => {
      wakeVerifyCalls += 1
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
    hubPollIntervalMs: 0,
    localDedupGraceMs: 0,
    logger: SILENT_LOGGER,
  })

  try {
    // Schedule a local restart backoff timer so we can verify wake cancels and bypasses it
    localServer.emitState({ phase: 'error', error: 'pre-sleep' })
    assert.equal(controller.getLocalRestartAttempt(), 1)
    assert.equal(timers.pending.size, 1)

    // Wire powerMonitor events
    const pmListeners = new Map<string, () => void>()
    const removedEvents: string[] = []
    const teardownPm = registerPowerMonitorWakeHandlers(
      {
        on(ev, fn) { pmListeners.set(ev, fn) },
        removeListener(ev) { removedEvents.push(ev); pmListeners.delete(ev) },
      },
      () => { void controller.handleSystemWake() },
    )
    assert.ok(pmListeners.has('resume'))
    assert.ok(pmListeners.has('unlock-screen'))

    await controller.handleSystemWake()
    assert.equal(hubListCalls, 1)
    assert.equal(localServer.startCalls, 1)
    assert.equal(controller.getLocalRestartAttempt(), 0)
    assert.equal(sshConnectCalls, 1)
    assert.equal(controller.getSshState(bookmarkId)?.phase, 'online')
    assert.equal(wakeVerifyCalls, 1)

    teardownPm()
    assert.deepEqual(removedEvents, ['resume', 'unlock-screen'])
  } finally {
    controller.dispose()
  }
})

test('defaultExchangeNodeCookie invokes onHubClientRefreshed when re-authenticating Hub on refresh', async () => {
  const configStore = createMemoryConfigStore({ hubUrl: 'https://hub.example.com' })
  const config = configStore.loadOrInit()
  const refreshedClients: unknown[] = []

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/api/hub/auth/login')) {
      return new Response('{}', {
        status: 200,
        headers: { 'set-cookie': 'metis-hub-session=fresh-hub-cookie; Path=/; HttpOnly' },
      })
    }
    if (url.endsWith('/metis/auth/exchange')) {
      return new Response('', {
        status: 303,
        headers: {
          location: './api/remote.mux',
          'set-cookie': 'dsh-auth-node=fresh-node-cookie; Path=/; HttpOnly',
        },
      })
    }
    return new Response('not found', { status: 404 })
  }

  const cookie = await defaultExchangeNodeCookie(
    {
      id: 'hub:gpu-1',
      name: 'GPU 1',
      kind: 'hub',
      platform: 'linux',
      status: 'online',
      tags: [],
      baseUrl: 'https://hub.example.com/nodes/gpu-1',
    },
    config,
    'refresh',
    {
      fetchImpl: mockFetch,
      onHubClientRefreshed: (client) => {
        refreshedClients.push(client)
      },
    },
  )

  assert.equal(cookie, 'metis-hub-session=fresh-hub-cookie; dsh-auth-node=fresh-node-cookie')
  assert.equal(refreshedClients.length, 1)
})

test('HostConnectionController coalesces concurrent wake events, resets hub state on hubUrl change, and disconnects removed direct nodes', async () => {
  const timers = createFakeTimerDriver()
  const configStore = createMemoryConfigStore({
    hubUrl: 'https://hub-a.example.com',
    enableLocalPrivate: false,
    directNodes: [{ id: 'lan-1', name: 'LAN 1', url: 'http://192.168.1.50:4790' }],
  })
  const localServer = new FakeLocalServer({ phase: 'stopped' })
  const disconnected: string[] = []
  let wakeVerifyCalls = 0
  let releaseWake!: () => void
  const wakeGate = new Promise<void>((resolve) => {
    releaseWake = resolve
  })

  const controller = new HostConnectionController({
    configStore,
    localServer,
    ensureLocalDeviceAuthorized: () => {},
    createHubClient: ({ hubUrl }) => ({
      async loginToHub() { return `metis-hub-session=${hubUrl}` },
      async listNodes() {
        if (hubUrl === 'https://hub-a.example.com') return [makeHubNode('node-a')]
        throw new Error('hub-b unreachable')
      },
    }),
    onDisconnectNode: (nodeId) => {
      disconnected.push(nodeId)
    },
    onWakeVerifyConnections: async () => {
      wakeVerifyCalls += 1
      await wakeGate
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
    hubPollIntervalMs: 0,
    localDedupGraceMs: 0,
    logger: SILENT_LOGGER,
  })

  try {
    await controller.refreshHubNodes()
    assert.equal(controller.getSnapshot().hubConnected, true)
    assert.ok(controller.getSnapshot().nodes.some((n) => n.id === 'hub:node-a'))

    // Concurrent resume + unlock-screen must coalesce into a single wake pass.
    const w1 = controller.handleSystemWake()
    const w2 = controller.handleSystemWake()
    releaseWake()
    await Promise.all([w1, w2])
    assert.equal(wakeVerifyCalls, 1)

    // Changing hubUrl to an unreachable Hub must clear old Hub's nodes & hubConnected immediately.
    await controller.updateConfig({ hubUrl: 'https://hub-b.example.com' })
    const snapAfterHubChange = controller.getSnapshot()
    assert.equal(snapAfterHubChange.hubConnected, false)
    assert.equal(snapAfterHubChange.nodes.some((n) => n.id === 'hub:node-a'), false)

    // Removing a direct node must trigger onDisconnectNode('direct:<id>').
    await controller.updateConfig({ directNodes: [] })
    assert.ok(disconnected.includes('direct:lan-1'))
  } finally {
    controller.dispose()
  }
})
