import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const devHome = resolve(process.env.METIS_DEV_HOME || join(rootDir, '.metis-dev'))
const hubHost = process.env.METIS_DEV_HUB_HOST || '127.0.0.1'
const hubPort = process.env.METIS_DEV_HUB_PORT || '4781'
const serverPort = process.env.METIS_DEV_SERVER_PORT || '4791'
const hubUrl = `http://${hubHost}:${hubPort}`
const hubToken = process.env.METIS_DEV_HUB_TOKEN || randomBytes(16).toString('hex')

const hubBin = join(rootDir, 'apps', 'hub', 'dist', 'bin.js')
const serverBin = join(rootDir, 'apps', 'server', 'dist', 'bin.js')

if (!existsSync(hubBin) || !existsSync(serverBin)) {
  console.error('[dev:stack] Missing built artifacts. Run `pnpm run build` first.')
  process.exit(1)
}

mkdirSync(devHome, { recursive: true })
const authorizedDevicesFile = join(devHome, 'authorized_devices.json')

const sharedEnv = {
  ...process.env,
  METIS_HOME: devHome,
  METIS_AUTHORIZED_DEVICES_FILE: authorizedDevicesFile,
}

console.log('[dev:stack] Starting isolated development stack (production ~/.metis is untouched)')
console.log(`  METIS_HOME : ${devHome}`)
console.log(`  Hub URL    : ${hubUrl}`)
console.log(`  Server URL : http://127.0.0.1:${serverPort}`)
console.log(`  Tip        : launch Desktop against this stack via:`)
console.log(`               METIS_HOME="${devHome}" METIS_HUB_URL="${hubUrl}" pnpm run dev:desktop\n`)

const hub = spawn(
  process.execPath,
  [hubBin, '--host', hubHost, '--port', hubPort, '--node-secret', hubToken],
  { cwd: rootDir, env: sharedEnv, stdio: 'inherit' },
)

const server = spawn(
  process.execPath,
  [
    serverBin,
    'start',
    '--host',
    '127.0.0.1',
    '--port',
    serverPort,
    '--node-id',
    'dev-local',
    '--node-name',
    'Dev Local Node',
    '--hub-url',
    hubUrl,
    '--hub-token',
    hubToken,
  ],
  { cwd: rootDir, env: sharedEnv, stdio: 'inherit' },
)

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`\n[dev:stack] Received ${signal}, stopping dev Hub and dev Server...`)
  for (const child of [server, hub]) {
    if (!child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already exited child.
      }
    }
  }
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

hub.on('exit', (code) => {
  if (!shuttingDown) {
    console.error(`[dev:stack] Dev Hub exited unexpectedly (code=${String(code)})`)
    shutdown('hub-exit')
    process.exitCode = code ?? 1
  }
})

server.on('exit', (code) => {
  if (!shuttingDown) {
    console.error(`[dev:stack] Dev Server exited unexpectedly (code=${String(code)})`)
    shutdown('server-exit')
    process.exitCode = code ?? 1
  }
})
