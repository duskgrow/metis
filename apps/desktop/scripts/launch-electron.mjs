#!/usr/bin/env node
/**
 * Launches Metis Desktop with a genuine unbranded Electron binary (`electron` package
 * or explicit `METIS_ELECTRON_EXECUTABLE`).
 */
import { existsSync, realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const appDir = resolve(scriptDir, '..')

function findElectronExecutable() {
  if (process.env.METIS_ELECTRON_EXECUTABLE) {
    return realpathSync(process.env.METIS_ELECTRON_EXECUTABLE)
  }
  try {
    const req = createRequire(import.meta.url)
    const electronPath = req('electron')
    if (typeof electronPath === 'string' && existsSync(electronPath)) {
      // Resolve pnpm NTFS junction to its canonical real path on Windows so
      // Chromium's sandbox/child-process path validation matches cleanly.
      return realpathSync(electronPath)
    }
  } catch {
    // electron binary not installed or postinstall skipped
  }
  throw new Error(
    [
      'No standalone Electron binary found for @metis/desktop.',
      'Please install Electron (allow its postinstall script to download the binary):',
      '  pnpm --filter @metis/desktop add -D electron',
      '  (or run: node apps/desktop/node_modules/electron/install.js)',
      'Or set METIS_ELECTRON_EXECUTABLE to an unbranded electron.exe / Electron binary.',
    ].join('\n'),
  )
}

const executable = findElectronExecutable()
const env = { ...process.env }
// Ensure the GUI host launches in Electron GUI mode, NOT ELECTRON_RUN_AS_NODE mode.
delete env.ELECTRON_RUN_AS_NODE
// Enable console logging on Windows GUI subsystem builds so errors are never silent.
env.ELECTRON_ENABLE_LOGGING = env.ELECTRON_ENABLE_LOGGING ?? '1'

const rawArgs = process.argv.slice(2)
const useDevHome = rawArgs.includes('--dev-home')
const passArgs = rawArgs.filter((arg) => arg !== '--dev-home')
if (useDevHome && !env.METIS_HOME) {
  env.METIS_HOME = resolve(appDir, '..', '..', '.metis-data', 'dev-home')
}

const finalArgs = [
  '--enable-logging=stderr',
  '--v=0',
  ...passArgs,
  appDir,
]
console.log(`[metis-desktop] launching Electron via ${executable}`)
console.log(`[metis-desktop] appDir: ${appDir}`)
if (env.METIS_HOME) {
  console.log(`[metis-desktop] METIS_HOME: ${env.METIS_HOME}`)
}

const child = spawn(executable, finalArgs, {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
})

child.stdout?.on('data', (chunk) => process.stdout.write(chunk))
child.stderr?.on('data', (chunk) => process.stderr.write(chunk))

child.on('error', (err) => {
  console.error('[metis-desktop] failed to spawn electron:', err)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  console.log(`[metis-desktop] Electron exited (code=${String(code)}, signal=${String(signal)})`)
  process.exit(code ?? 0)
})
