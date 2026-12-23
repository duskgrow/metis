import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AuthorizedDeviceStore } from '@metis/protocol'
import { createAuthExchangeHandler, startNodeTunnelClient } from '@metis/agent-server'
import { createHubServer } from '../../hub/dist/server.js'
import {
  DesktopConfigStore,
  buildDesktopNodeList,
  generateDesktopDeviceId,
  preserveDirectNodeSshMetadata,
  parseSetCookieHeader,
  prepareNodeNavigation,
  resolveLocalServerExecutable,
} from '../dist/main.js'

test('DesktopConfigStore generates persistent Ed25519 identity and preserves updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-desktop-cfg-'))
  try {
    const store = new DesktopConfigStore(join(dir, 'desktop-config.json'))
    const first = store.loadOrInit()
    assert.match(first.deviceId, /^metis-([0-9a-f]{2}:){5}[0-9a-f]{2}$/)
    assert.match(first.publicKeyPem, /BEGIN PUBLIC KEY/)
    assert.match(first.privateKeyPem, /BEGIN PRIVATE KEY/)
    assert.equal(first.enableLocalPrivate, true)

    const updated = store.updateConfig({
      hubUrl: 'https://metis.example.com',
      lastActiveNodeId: 'local-private',
      zoomFactor: 3.5,
      theme: 'dark',
      defaultDensity: 'detailed',
      hiddenNodeIds: [' hub:a ', 'hub:a', '', 'direct:b'],
      effortByModel: { 'deepseek/r1': 'high', '': 'ignored' },
    })
    const reloaded = store.loadOrInit()
    assert.equal(reloaded.deviceId, first.deviceId)
    assert.equal(reloaded.publicKeyPem, first.publicKeyPem)
    assert.equal(reloaded.hubUrl, 'https://metis.example.com')
    assert.equal(updated.lastActiveNodeId, 'local-private')
    assert.equal(reloaded.zoomFactor, 2)
    assert.equal(reloaded.theme, 'dark')
    assert.equal(reloaded.defaultDensity, 'detailed')
    assert.deepEqual(reloaded.hiddenNodeIds, ['hub:a', 'direct:b'])
    assert.deepEqual(reloaded.effortByModel, { 'deepseek/r1': 'high' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DesktopConfigStore persists SSH bookmark metadata and preserves it across direct-node edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-desktop-ssh-'))
  try {
    const store = new DesktopConfigStore(join(dir, 'desktop-config.json'))
    store.loadOrInit()
    const ssh = { host: 'box.lan', user: 'me', port: 2222, identityFile: '/keys/id' }
    const saved = store.update({
      directNodes: [{ id: 'ssh-abc', name: 'SSH me@box.lan', url: 'http://127.0.0.1:4000', ssh }],
    })
    assert.deepEqual(saved.directNodes[0]?.ssh, ssh)
    assert.deepEqual(store.loadOrInit().directNodes[0]?.ssh, ssh)
    const merged = preserveDirectNodeSshMetadata(saved.directNodes, [
      { id: 'ssh-abc', name: 'SSH me@box.lan', url: 'http://127.0.0.1:4100' },
      { id: 'direct-1', name: 'Lab', url: 'http://10.0.0.5:4781' },
    ])
    assert.deepEqual(merged[0]?.ssh, ssh)
    assert.equal(merged[1]?.ssh, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('generateDesktopDeviceId generates MAC-like random ids and supports METIS_DEVICE_ID', () => {
  const first = generateDesktopDeviceId('', Buffer.from([0x0a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f]))
  const second = generateDesktopDeviceId('', Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]))
  assert.equal(first, 'metis-0a:1b:2c:3d:4e:5f')
  assert.equal(second, 'metis-aa:bb:cc:dd:ee:ff')
  assert.notEqual(first, second)
  assert.equal(generateDesktopDeviceId('work laptop/1', Buffer.alloc(6)), 'work-laptop-1')
  assert.equal(generateDesktopDeviceId('---', Buffer.from([1, 2, 3, 4, 5, 6])), 'metis-01:02:03:04:05:06')
  assert.throws(() => generateDesktopDeviceId('', Buffer.alloc(5)), /6 random bytes/)
})

test('parseSetCookieHeader extracts cookie name, value, path, httpOnly, and secure flags', () => {
  const parsed = parseSetCookieHeader(
    'dsh-auth-abc=v1.payload.sig; Max-Age=2592000; Path=/nodes/home-mac/; HttpOnly; SameSite=Strict; Secure',
  )
  assert.deepEqual(parsed, {
    name: 'dsh-auth-abc',
    value: 'v1.payload.sig',
    path: '/nodes/home-mac/',
    httpOnly: true,
    secure: true,
  })
})

test('prepareNodeNavigation prepares local-private URL and Hub-proxied remote cookies end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-desktop-nav-'))
  try {
    const configStore = new DesktopConfigStore(join(dir, 'desktop-config.json'))
    const config = configStore.loadOrInit()

    // Register Desktop's public key in shared AuthorizedDeviceStore
    const devices = new AuthorizedDeviceStore(join(dir, 'authorized_devices.json'))
    devices.addOrUpdate({
      deviceId: config.deviceId,
      label: config.deviceLabel,
      publicKeyPem: config.publicKeyPem,
      addedAt: Date.now(),
    })

    // Mock remote node with real @metis/agent-server exchange handler
    const exchangeHandler = createAuthExchangeHandler({
      store: devices,
      env: {},
      connection: {
        authenticatedUrl: (base) => `${base}?token=remote-token`,
        authorizeIndex: (_req: any, res: any) => {
          res.writeHead(303, {
            location: './',
            'set-cookie': 'dsh-auth-remote=v1.browser.sig; Path=/; HttpOnly; SameSite=Strict',
          })
          res.end()
          return false
        },
        authorizeConnect: () => {},
      },
    })

    const mockNode = createServer(async (req, res) => {
      if (req.url === '/metis/auth/exchange') {
        await exchangeHandler(req, res)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockNode.listen(0, '127.0.0.1', resolve))
    const nodePort = (mockNode.address() as AddressInfo).port

    const { server: hub, registry } = createHubServer({
      nodeSecret: 'nav-secret',
      deviceStore: devices,
      offlineGraceMs: 200,
    })
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
    const hubPort = (hub.address() as AddressInfo).port
    const hubUrl = `http://127.0.0.1:${hubPort}`

    let tunnelClient: ReturnType<typeof startNodeTunnelClient> | undefined
    try {
      // Register the mock node with the Hub over its outbound tunnel (ADR 0009).
      tunnelClient = startNodeTunnelClient({
        hubUrl,
        hubToken: 'nav-secret',
        register: {
          nodeId: 'lab-linux',
          name: 'Lab Linux',
          platform: 'linux',
          arch: 'x64',
          dshVersion: '0.2.2-rc.5',
          metisVersion: '0.1.0',
          tags: ['gpu'],
        },
        localOrigin: () => `http://127.0.0.1:${nodePort}`,
      })
      for (let i = 0; i < 100 && registry.list().length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(registry.list().length, 1)

      const fullConfig = configStore.update({ hubUrl })
      const nodes = buildDesktopNodeList({
        config: fullConfig,
        localState: {
          phase: 'ready',
          originUrl: 'http://127.0.0.1:41000',
          authenticatedUrl: 'http://127.0.0.1:41000/?token=local-secret',
        },
        hubNodes: [
          {
            nodeId: 'lab-linux',
            name: 'Lab Linux',
            platform: 'linux',
            arch: 'x64',
            dshVersion: '0.2.2-rc.5',
            metisVersion: '0.1.0',
            tags: ['gpu'],
            status: 'online',
            lastSeenAt: Date.now(),
          },
        ],
      })

      assert.equal(nodes.length, 2)
      const localNav = await prepareNodeNavigation({ node: nodes[0]!, config: fullConfig })
      assert.equal(localNav.targetUrl, 'http://127.0.0.1:41000/?token=local-secret')
      assert.equal(localNav.cookiesToInject.length, 0)

      const remoteNav = await prepareNodeNavigation({ node: nodes[1]!, config: fullConfig })
      assert.equal(remoteNav.targetUrl, `${hubUrl}/nodes/lab-linux/`)
      const names = remoteNav.cookiesToInject.map((c) => c.cookie.name)
      assert.ok(names.includes('metis-hub-session'))
      assert.ok(names.includes('dsh-auth-remote'))
    } finally {
      tunnelClient?.close()
      hub.close()
      mockNode.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveLocalServerExecutable stays self-contained on Electron and ignores leaked DSH_NODE_EXECUTABLE', () => {
  // 1. Under Electron without explicit override, always reuse process.execPath with ELECTRON_RUN_AS_NODE=1
  //    (never scan system PATH or obey leaked host DSH_NODE_EXECUTABLE)
  assert.deepEqual(
    resolveLocalServerExecutable({
      env: {
        PATH: '/usr/bin',
        DSH_NODE_EXECUTABLE: 'D:\\app\\dsh\\DeepSeek Harness.exe',
      },
      currentExecPath: 'C:\\app\\electron.exe',
      isElectronHost: true,
    }),
    { executable: 'C:\\app\\electron.exe', useElectronRunAsNode: true },
  )

  // 2. Explicit METIS_LOCAL_SERVER_EXECUTABLE overrides with plain node (no ELECTRON_RUN_AS_NODE)
  assert.deepEqual(
    resolveLocalServerExecutable({
      env: { METIS_LOCAL_SERVER_EXECUTABLE: '/opt/node24/bin/node' },
      currentExecPath: '/app/electron',
      isElectronHost: true,
    }),
    { executable: '/opt/node24/bin/node', useElectronRunAsNode: false },
  )

  // 3. Explicit Electron runtimeExecutable sets ELECTRON_RUN_AS_NODE=1 even when invoked from plain Node
  assert.deepEqual(
    resolveLocalServerExecutable({
      explicitExecutable: 'C:\\app\\electron.exe',
      env: {},
      currentExecPath: 'C:\\nodejs\\node.exe',
      isElectronHost: false,
    }),
    { executable: 'C:\\app\\electron.exe', useElectronRunAsNode: true },
  )

  // 4. Non-Electron host uses process.execPath directly without ELECTRON_RUN_AS_NODE
  assert.deepEqual(
    resolveLocalServerExecutable({
      env: {},
      currentExecPath: '/usr/local/bin/node',
      isElectronHost: false,
    }),
    { executable: '/usr/local/bin/node', useElectronRunAsNode: false },
  )
})
