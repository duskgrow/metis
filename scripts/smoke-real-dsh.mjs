import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthorizedDeviceStore, generateDeviceKeyPair } from '../packages/protocol/dist/index.js'
import { MetisClientCore } from '../packages/client-core/dist/index.js'
import { createHubServer } from '../apps/hub/dist/server.js'
import { startMetisServer, unlinkMetisProfileLinks } from '../apps/server/dist/launcher.js'
import { safeRemoveTree } from './safe-rm.mjs'

const tempDir = mkdtempSync(join(tmpdir(), 'metis-real-dsh-e2e-'))
const metisHome = join(tempDir, 'metis-home')
const poisonDshHome = join(tempDir, 'poison-host-dsh-home')
const devicesFile = join(metisHome, 'authorized_devices.json')
const profileDir = join(metisHome, 'host', 'profile')

// Poison parent DSH_HOME to prove startMetisServer overrides it with <METIS_HOME>/host.
process.env.DSH_HOME = poisonDshHome
process.env.DSH_TELEMETRY_DISABLED = '1'

const deviceStore = new AuthorizedDeviceStore(devicesFile)
const keys = generateDeviceKeyPair()
deviceStore.addOrUpdate({
  deviceId: 'smoke-device',
  label: 'Smoke Test Device',
  publicKeyPem: keys.publicKeyPem,
  addedAt: Date.now(),
})

const { server: hub } = createHubServer({
  nodeSecret: 'smoke-secret',
  deviceStore,
})
await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve))
const hubPort = hub.address().port
const hubUrl = `http://127.0.0.1:${hubPort}`

let booted
let exitCode = 0

try {
  booted = await startMetisServer({
    metisHome,
    profileDir,
    host: '127.0.0.1',
    port: 0,
    trustedHosts: [`127.0.0.1:${hubPort}`],
    openBrowser: false,
    nodeId: 'local-smoke',
    nodeName: 'Local Smoke Node',
    hubUrl,
    hubToken: 'smoke-secret',
    authorizedDevicesFile: devicesFile,
  })
  assert.equal(existsSync(poisonDshHome), false, 'Metis must never read or create parent DSH_HOME')
  assert.equal(existsSync(join(metisHome, 'host')), true, 'Isolated runtime home must live under METIS_HOME/host')

  const client = new MetisClientCore({
    hubUrl,
    device: { deviceId: 'smoke-device', privateKeyPem: keys.privateKeyPem },
  })
  await client.loginToHub()

  let nodes = await client.listNodes()
  for (let i = 0; i < 30 && nodes.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 150))
    nodes = await client.listNodes()
  }
  assert.equal(nodes.length, 1, 'Expected real DSH node to register with Hub via heartbeat')
  assert.equal(nodes[0]?.nodeId, 'local-smoke')

  // 1. Check /metis/health proxied through Hub -> real DSH webServer
  const nodeBase = client.nodeBaseUrl('local-smoke')
  const health = await client.checkHealth(nodeBase)
  assert.equal(health.ok, true)
  assert.equal(health.nodeId, 'local-smoke')

  // 2. Exchange Ed25519 signature for a real DSH API v2 Cookie through Hub
  const apiSession = await client.exchangeSessionCookie({
    baseUrl: nodeBase,
    mode: 'api',
    interactions: 'answer',
  })
  assert.match(apiSession.cookieHeader, /dsh-auth-/)

  // 3. Exchange Ed25519 signature for a real DSH Browser v1 Cookie through Hub
  const browserSession = await client.exchangeSessionCookie({
    baseUrl: nodeBase,
    mode: 'browser',
  })
  assert.match(browserSession.cookieHeader, /dsh-auth-/)

  // 4. Verify real DSH Web UI root `/` loads with the exchanged Browser Cookie (200 HTML)
  const indexRes = await fetch(`${nodeBase}/`, {
    headers: { cookie: browserSession.cookieHeader },
  })
  assert.equal(indexRes.status, 200, `Expected DSH Web UI index 200, got ${indexRes.status}`)
  const html = await indexRes.text()
  assert.match(html, /__DSH_BOOT__/i)
  assert.match(html, /@metis\/ui-web-plugins/)

  console.log('[smoke:real-dsh] PASS: real DSH 0.2.2-rc.5 booted with @metis bundles, registered with Hub, exchanged Ed25519 -> DSH cookies, and served Web UI with @metis/ui-web-plugins!')
} catch (error) {
  exitCode = 1
  console.error('[smoke:real-dsh] FAIL:', error)
} finally {
  try {
    await booted?.ctx?.fiber?.dispose?.()
  } catch {}
  hub.close()
  unlinkMetisProfileLinks(profileDir)
  safeRemoveTree(tempDir)
  process.exit(exitCode)
}
