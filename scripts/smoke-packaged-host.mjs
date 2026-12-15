import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildHostPackage } from './package-host.mjs'
import { safeRemoveTree } from './safe-rm.mjs'

const NODE_ID = 'smoke-packaged-host'
const NODE_SECRET = 'smoke-packaged-secret'
const TIMEOUT_MS = 120_000
const RUNTIME_TEMP_PREFIXES = ['dsh-spill-', 'node-addon-native-custom-loader-']

const delay = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function runOrThrow(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(' ')}`)
  }
}

async function findAvailablePort() {
  const server = createServer()
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not allocate a loopback port')
  const { port } = address
  await new Promise((resolveClose) => server.close(resolveClose))
  return port
}

function listRuntimeTempEntries() {
  return readdirSync(tmpdir())
    .filter((name) => RUNTIME_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix)))
    .sort()
}

function extractArchive(archivePath, unpackDir) {
  mkdirSync(unpackDir, { recursive: true })
  runOrThrow('tar', ['-xzf', archivePath, '-C', unpackDir])
  const entries = readdirSync(unpackDir, { withFileTypes: true })
  if (entries.length !== 1 || !entries[0].isDirectory()) {
    throw new Error(`Expected one top-level directory in ${archivePath}`)
  }
  return join(unpackDir, entries[0].name)
}

function quoteWindowsArg(value) {
  return `"${value.replaceAll('"', '""')}"`
}

function spawnLauncher(launcher, args, env) {
  if (process.platform !== 'win32') {
    return spawn(launcher, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const commandLine = `"${[launcher, ...args].map(quoteWindowsArg).join(' ')}"`
  return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', commandLine], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsVerbatimArguments: true,
  })
}

function trackProcess(name, child) {
  const tracked = { name, child, error: null }
  child.once('error', (error) => {
    tracked.error = error
  })
  child.stdout.on('data', (chunk) => process.stdout.write(`[${name}] ${chunk}`))
  child.stderr.on('data', (chunk) => process.stderr.write(`[${name}] ${chunk}`))
  return tracked
}

function assertRunning(processes) {
  for (const tracked of processes) {
    if (tracked.error) throw tracked.error
    if (tracked.child.exitCode !== null || tracked.child.signalCode !== null) {
      throw new Error(`${tracked.name} exited before the smoke test completed`)
    }
  }
}

async function waitFor(label, check, processes) {
  const deadline = Date.now() + TIMEOUT_MS
  let lastError
  while (Date.now() < deadline) {
    assertRunning(processes)
    try {
      return await check()
    } catch (error) {
      lastError = error
    }
    await delay(250)
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? 'no result'}`)
}

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${text}`)
  return JSON.parse(text)
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    delay(timeoutMs),
  ])
}

async function stopProcess(tracked) {
  const { child } = tracked
  if (tracked.error || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
  } else {
    child.kill('SIGTERM')
  }
  await waitForExit(child, 5_000)
  if (process.platform !== 'win32' && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await waitForExit(child, 5_000)
  }
}

export async function smokePackagedHost({ archivePath } = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'metis-packaged-smoke-'))
  const processes = []
  try {
    const resolvedArchive = archivePath ? resolve(archivePath) : buildHostPackage().archivePath
    if (!resolvedArchive) throw new Error('No host archive was produced')
    console.log(`[smoke:packaged] Testing ${resolvedArchive}`)

    const packageRoot = extractArchive(resolvedArchive, join(tempDir, 'unpack'))
    const launcher = join(packageRoot, 'bin', process.platform === 'win32' ? 'metis.cmd' : 'metis')
    if (!existsSync(launcher)) throw new Error(`Packaged launcher is missing: ${launcher}`)

    const hubPort = await findAvailablePort()
    const hubUrl = `http://127.0.0.1:${hubPort}`
    const env = {
      ...process.env,
      METIS_HOME: join(tempDir, 'metis-home'),
      DSH_TELEMETRY_DISABLED: '1',
    }
    const start = (name, args) => {
      const tracked = trackProcess(name, spawnLauncher(launcher, args, env))
      processes.push(tracked)
    }
    const externalTempBefore = new Set(listRuntimeTempEntries())

    start('packaged-hub', [
      'hub',
      '--host',
      '127.0.0.1',
      '--port',
      String(hubPort),
      '--node-secret',
      NODE_SECRET,
      '--disable-auth',
    ])
    await waitFor('packaged hub health', async () => {
      const health = await fetchJson(`${hubUrl}/api/hub/health`)
      if (!health.ok) throw new Error('Hub health check returned ok=false')
    }, processes)

    start('packaged-server', [
      'server',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--node-id',
      NODE_ID,
      '--node-name',
      NODE_ID,
      '--hub-url',
      hubUrl,
      '--hub-token',
      NODE_SECRET,
      '--trusted-host',
      `127.0.0.1:${hubPort}`,
    ])
    await waitFor('node registration over the tunnel', async () => {
      const listing = await fetchJson(`${hubUrl}/api/hub/nodes`)
      const node = listing.nodes?.find((candidate) => candidate.nodeId === NODE_ID)
      if (node?.status !== 'online') throw new Error(`${NODE_ID} is not online yet`)
    }, processes)

    const health = await waitFor('proxied /metis/health', async () => {
      const result = await fetchJson(`${hubUrl}/nodes/${encodeURIComponent(NODE_ID)}/metis/health`)
      if (!result.ok || result.nodeId !== NODE_ID) {
        throw new Error(`Unexpected health payload: ${JSON.stringify(result)}`)
      }
      return result
    }, processes)
    const leakedTempEntries = listRuntimeTempEntries().filter((name) => !externalTempBefore.has(name))
    if (leakedTempEntries.length > 0) {
      throw new Error(`Runtime temp files escaped METIS_HOME: ${leakedTempEntries.join(', ')}`)
    }
    const metisTempDir = join(env.METIS_HOME, 'tmp')
    if (!existsSync(metisTempDir)) throw new Error(`Runtime temp directory is missing: ${metisTempDir}`)
    const containedTempEntries = readdirSync(metisTempDir)
    if (
      process.platform !== 'win32'
      && !containedTempEntries.some((name) => name.startsWith('node-addon-native-custom-loader-'))
    ) {
      throw new Error(`Native addon cache was not found under ${metisTempDir}`)
    }
    console.log(`[smoke:packaged] PASS: runtime temp isolated under ${metisTempDir}; no new external DSH/native temp entries`)
    console.log(`[smoke:packaged] PASS: packaged ${NODE_ID} registered over the tunnel; health ok=${health.ok}`)
  } finally {
    for (const tracked of [...processes].reverse()) {
      await stopProcess(tracked)
    }
    safeRemoveTree(tempDir)
  }
}

function getArg(argv, flag) {
  const index = argv.indexOf(flag)
  return index >= 0 ? argv[index + 1] : undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await smokePackagedHost({ archivePath: getArg(process.argv.slice(2), '--archive') })
  } catch (error) {
    console.error('[smoke:packaged] FAIL:', error)
    process.exitCode = 1
  }
}
