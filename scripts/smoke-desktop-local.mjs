import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PrivateLocalServerManager } from '../apps/desktop/dist/local-server.js'
import { unlinkMetisProfileLinks } from '../apps/server/dist/launcher.js'
import { safeRemoveTree } from './safe-rm.mjs'

const tempDir = mkdtempSync(join(tmpdir(), 'metis-desktop-local-smoke-'))
const metisHome = join(tempDir, 'metis-home')
const poisonDshHome = join(tempDir, 'poison-host-dsh-home')
const profileDir = join(metisHome, 'host', 'profile')

// Poison parent DSH_HOME to prove Desktop private server strictly isolates state into METIS_HOME/host.
process.env.DSH_HOME = poisonDshHome
process.env.DSH_TELEMETRY_DISABLED = '1'

const serverBinPath = resolve('apps/server/dist/bin.js')
const manager = new PrivateLocalServerManager({
  serverBinPath,
  metisHome,
  runtimeExecutable: process.env.DSH_NODE_EXECUTABLE || process.execPath,
  dshInstallDir: process.env.DSH_INSTALL_DIR,
  profileDir,
  authorizedDevicesFile: join(metisHome, 'authorized_devices.json'),
  host: '127.0.0.1',
  port: 0,
  startupTimeoutMs: 30_000,
})

let exitCode = 0
try {
  const state = await manager.start()
  assert.equal(state.phase, 'ready', `Expected ready state, got ${JSON.stringify(state)}`)
  assert.ok(state.authenticatedUrl, 'Expected authenticatedUrl')
  assert.ok(state.originUrl, 'Expected originUrl')
  assert.equal(existsSync(poisonDshHome), false, 'Desktop private server must never touch parent DSH_HOME')
  assert.equal(existsSync(join(metisHome, 'host')), true, 'Isolated runtime home must exist under METIS_HOME/host')

  // Verify the spawned private server answers /metis/health
  const healthRes = await fetch(`${state.originUrl}/metis/health`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.ok, true)

  // Verify the authenticated URL exchanges token -> DSH Browser Cookie (303 redirect to ./)
  const authRes = await fetch(state.authenticatedUrl, { redirect: 'manual' })
  assert.equal(authRes.status, 303)
  const cookie = (authRes.headers.get('set-cookie') ?? '').split(';', 1)[0]
  assert.match(cookie, /^dsh-auth-/)

  // Verify DSH Web UI HTML loads with the cookie and includes @metis/ui-web-plugins
  const pageRes = await fetch(`${state.originUrl}/`, { headers: { cookie } })
  assert.equal(pageRes.status, 200)
  const html = await pageRes.text()
  assert.match(html, /__DSH_BOOT__/i)
  assert.match(html, /@metis\/ui-web-plugins/)

  console.log(`[smoke:desktop-local] PASS: PrivateLocalServerManager spawned real Metis Server at ${state.originUrl}, verified /metis/health + DSH auth + Web UI!`)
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
