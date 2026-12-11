#!/usr/bin/env node
/**
 * Launches Metis Desktop with a genuine unbranded Electron binary (`electron` package
 * or explicit `METIS_ELECTRON_EXECUTABLE`).
 */
import { existsSync, realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LEAKED_DSH_ENV_KEYS } from '@metis/dsh-adapter'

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

export function resolveDesktopLaunchPlan(rawArgs, baseEnv = process.env, targetAppDir = appDir) {
  const env = { ...baseEnv }
  // Ensure the GUI host launches in Electron GUI mode, NOT ELECTRON_RUN_AS_NODE mode.
  delete env.ELECTRON_RUN_AS_NODE
  // Strip leaked host DSH_* variables so dev launches exercise the true self-contained
  // Electron runtime rather than borrowing a parent DSH shell's executable or app.asar.
  for (const key of LEAKED_DSH_ENV_KEYS) {
    delete env[key]
  }
  // Enable console logging on Windows GUI subsystem builds so errors are never silent.
  env.ELECTRON_ENABLE_LOGGING = env.ELECTRON_ENABLE_LOGGING ?? '1'

  const repoRoot = resolve(targetAppDir, '..', '..')
  const defaultDevHome = resolve(repoRoot, '.metis-dev', 'desktop')

  const passArgs = []
  let useProdHome = false
  let customDevHome

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    // pnpm forwards a standalone `--` when users invoke `pnpm run dev:desktop -- ...`.
    if (arg === '--' && passArgs.length === 0 && !useProdHome && customDevHome === undefined) {
      continue
    }
    if (arg === '--prod-home') {
      useProdHome = true
      continue
    }
    if (arg === '--dev-home') {
      const next = rawArgs[i + 1]
      if (next && !next.startsWith('-')) {
        customDevHome = resolve(next)
        i++
      } else {
        customDevHome = defaultDevHome
      }
      continue
    }
    passArgs.push(arg)
  }

  // Dev launches stay isolated from production `~/.metis` by default unless
  // METIS_HOME is explicitly provided or `--prod-home` is requested.
  if (customDevHome) {
    env.METIS_HOME = customDevHome
  } else if (!useProdHome && !env.METIS_HOME?.trim()) {
    env.METIS_HOME = defaultDevHome
  }

  const finalArgs = [
    '--enable-logging=stderr',
    '--v=0',
    ...passArgs,
    targetAppDir,
  ]

  return { env, finalArgs, passArgs }
}

function main() {
  const executable = findElectronExecutable()
  const { env, finalArgs } = resolveDesktopLaunchPlan(process.argv.slice(2), process.env, appDir)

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
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
