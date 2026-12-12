import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LEAKED_DSH_ENV_KEYS } from '../packages/dsh-adapter/dist/index.js'
import {
  AuthorizedDeviceStore,
  generateDeviceKeyPair,
  signAuthExchangeRequest,
} from '../packages/protocol/dist/index.js'
import { PrivateLocalServerManager } from '../apps/desktop/dist/local-server.js'
import { unlinkMetisProfileLinks } from '../apps/server/dist/launcher.js'
import { safeRemoveTree } from './safe-rm.mjs'

function resolveDesktopRuntimeBinary() {
  if (process.env.METIS_LOCAL_SERVER_EXECUTABLE) {
    return realpathSync(process.env.METIS_LOCAL_SERVER_EXECUTABLE)
  }
  if (process.env.METIS_ELECTRON_EXECUTABLE) {
    return realpathSync(process.env.METIS_ELECTRON_EXECUTABLE)
  }
  const req = createRequire(resolve('apps/desktop/package.json'))
  const electronPath = req('electron')
  assert.equal(typeof electronPath, 'string', 'Expected electron package to export binary path')
  assert.equal(existsSync(electronPath), true, `Electron binary not found at ${electronPath}`)
  return realpathSync(electronPath)
}

const runtimeExecutable = resolveDesktopRuntimeBinary()
const tempDir = mkdtempSync(join(tmpdir(), 'metis-desktop-local-smoke-'))
const metisHome = join(tempDir, 'metis-home')
const poisonDshHome = join(tempDir, 'poison-host-dsh-home')
const profileDir = join(metisHome, 'host', 'profile')

// Strip leaked host DSH_* vars so smoke:desktop exercises the real self-contained
// Electron binary (ELECTRON_RUN_AS_NODE=1) rather than a parent shell's Node/DSH.
for (const key of LEAKED_DSH_ENV_KEYS) {
  delete process.env[key]
}
// Poison parent DSH_HOME to prove Desktop private server strictly isolates state into METIS_HOME/host.
process.env.DSH_HOME = poisonDshHome
process.env.DSH_TELEMETRY_DISABLED = '1'

const authorizedDevicesFile = join(metisHome, 'authorized_devices.json')
const deviceKeys = generateDeviceKeyPair()
const deviceStore = new AuthorizedDeviceStore(authorizedDevicesFile)
deviceStore.addOrUpdate({
  deviceId: 'smoke-desktop-device',
  label: 'Smoke Desktop Device',
  publicKeyPem: deviceKeys.publicKeyPem,
  addedAt: Date.now(),
})

const serverBinPath = resolve('apps/server/dist/bin.js')
const manager = new PrivateLocalServerManager({
  serverBinPath,
  metisHome,
  runtimeExecutable,
  profileDir,
  authorizedDevicesFile,
  host: '127.0.0.1',
  port: 0,
  startupTimeoutMs: 30_000,
})

let exitCode = 0
try {
  const state = await manager.start()
  assert.equal(state.phase, 'ready', `Expected ready state, got ${JSON.stringify(state)}`)
  assert.ok(state.originUrl, 'Expected originUrl')
  assert.equal(state.authenticatedUrl, undefined, 'API-only mode must not emit launchToken authenticatedUrl')
  assert.equal(existsSync(poisonDshHome), false, 'Desktop private server must never touch parent DSH_HOME')
  assert.equal(existsSync(join(metisHome, 'host')), true, 'Isolated runtime home must exist under METIS_HOME/host')

  const host = new URL(state.originUrl).host

  // 1. Verify the spawned private server answers /metis/health
  const healthRes = await fetch(`${state.originUrl}/metis/health`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.ok, true)

  // 2. Verify POST /metis/auth/exchange rejects mode='browser' with 403 in API-only default mode
  const browserReq = signAuthExchangeRequest({
    host,
    deviceId: 'smoke-desktop-device',
    privateKeyPem: deviceKeys.privateKeyPem,
    mode: 'browser',
  })
  const browserRes = await fetch(`${state.originUrl}/metis/auth/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(browserReq),
    redirect: 'manual',
  })
  assert.equal(browserRes.status, 403)
  assert.match(await browserRes.text(), /browser-mode-disabled/)

  // 3. Verify POST /metis/auth/exchange with mode='api' returns 302/303 + dsh-auth-* cookie
  const apiReq = signAuthExchangeRequest({
    host,
    deviceId: 'smoke-desktop-device',
    privateKeyPem: deviceKeys.privateKeyPem,
    mode: 'api',
    interactions: 'answer',
  })
  const apiRes = await fetch(`${state.originUrl}/metis/auth/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(apiReq),
    redirect: 'manual',
  })
  assert.ok(
    apiRes.status === 302 || apiRes.status === 303,
    `Expected 302/303 from mode='api' auth exchange, got ${apiRes.status}`,
  )
  const cookie = (apiRes.headers.get('set-cookie') ?? '').split(';', 1)[0]
  assert.match(cookie, /^dsh-auth-/)

  // 4. Verify GET / returns 404 (DSH Web UI is completely disabled by default)
  const pageRes = await fetch(`${state.originUrl}/`, { headers: { cookie } })
  assert.equal(pageRes.status, 404, `Expected GET / to return 404 in API-only mode, got ${pageRes.status}`)

  console.log(`[smoke:desktop-local] PASS: PrivateLocalServerManager spawned API-only Metis Server at ${state.originUrl}, verified /metis/health, 403 browser-mode rejection, ${apiRes.status} API cookie exchange, and 404 on GET /!`)
} catch (error) {
  exitCode = 1
  console.error('[smoke:desktop-local] FAIL:', error)
} finally {
  manager.stop()
  await new Promise((r) => setTimeout(r, 300))
  try {
    unlinkMetisProfileLinks(profileDir)
    safeRemoveTree(tempDir)
  } catch {}
  process.exit(exitCode)
}
