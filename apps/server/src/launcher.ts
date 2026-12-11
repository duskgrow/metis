import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import {
  DSH_TARGET_VERSION,
  METIS_PROFILE_BUNDLES,
  applyIsolatedRuntimeEnv,
  loadDshProfileRuntime,
  resolveMetisHome,
} from '@metis/dsh-adapter'

export interface MetisServerLaunchOptions {
  readonly metisHome?: string
  readonly profileDir?: string
  readonly host?: string
  readonly port?: number
  readonly publicUrl?: string
  readonly trustedHosts?: readonly string[]
  readonly openBrowser?: boolean
  readonly dshInstallDir?: string
  readonly nodeId?: string
  readonly nodeName?: string
  readonly hubUrl?: string
  readonly hubToken?: string
  readonly authorizedDevicesFile?: string
  readonly patchFiles?: readonly string[]
}

const DEFAULT_PATCH = `# User overrides for this Metis server profile (survives Metis/DSH upgrades).\n[]\n`

/**
 * Resolve absolute directories for workspace-local `@metis/*` bundle packages
 * so DSH's profile loader can resolve them from the application-owned profile directory.
 */
function resolveMetisBundleDirs(): Map<string, string> {
  const req = createRequire(import.meta.url)
  const map = new Map<string, string>()
  for (const name of METIS_PROFILE_BUNDLES.server) {
    if (!name.startsWith('@metis/')) continue
    const pkgJson = req.resolve(`${name}/package.json`)
    map.set(name, dirname(pkgJson))
  }
  return map
}

function normalizeTargetPath(pathValue: string): string {
  const cleaned = pathValue.replace(/^\\\\\?\\/, '')
  try {
    return realpathSync(cleaned)
  } catch {
    return resolve(cleaned)
  }
}

function ensureScopedSymlink(nodeModulesDir: string, pkgName: string, targetDir: string): void {
  const parts = pkgName.split('/')
  const linkPath = join(nodeModulesDir, ...parts)
  const expectedTarget = normalizeTargetPath(targetDir)

  let stat
  try {
    stat = lstatSync(linkPath)
  } catch {
    stat = undefined
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      let currentTarget: string | undefined
      try {
        const rawTarget = readlinkSync(linkPath).replace(/^\\\\\?\\/, '')
        const absCurrent = resolve(dirname(linkPath), rawTarget)
        if (existsSync(linkPath)) {
          currentTarget = normalizeTargetPath(absCurrent)
        }
      } catch {
        currentTarget = undefined
      }

      if (currentTarget === expectedTarget) {
        return
      }
      unlinkScopedSymlink(nodeModulesDir, pkgName)
    } else {
      // Preserve real directories/files placed manually or by external bundlers.
      return
    }
  }

  mkdirSync(dirname(linkPath), { recursive: true })
  symlinkSync(expectedTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

function unlinkScopedSymlink(nodeModulesDir: string, pkgName: string): void {
  const parts = pkgName.split('/')
  const linkPath = join(nodeModulesDir, ...parts)
  let stat
  try {
    stat = lstatSync(linkPath)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(linkPath)
    } catch {
      rmdirSync(linkPath)
    }
    return
  }
  if (stat.isDirectory()) {
    try {
      // Removes a Windows NTFS junction atomically without touching its target.
      rmdirSync(linkPath)
    } catch {
      // Non-empty real directory: leave untouched.
    }
  }
}

/**
 * Initialize (or refresh) the Metis server's application-owned DSH profile directory.
 * Writes `package.json` with `METIS_PROFILE_BUNDLES.server`, an empty user `cordis.patch.yml`
 * if absent, and links local `@metis/*` bundles into `<profileDir>/node_modules`.
 */
export function ensureMetisServerProfile(profileDir: string): string {
  const absDir = resolve(profileDir)
  mkdirSync(absDir, { recursive: true })

  const manifestPath = join(absDir, 'package.json')
  const manifest = {
    name: 'metis-server-profile',
    private: true,
    type: 'module',
    dependencies: {},
    dsh: {
      profile: {
        bundles: [...METIS_PROFILE_BUNDLES.server],
      },
    },
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  const patchPath = join(absDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, DEFAULT_PATCH, 'utf8')
  }

  const nodeModulesDir = join(absDir, 'node_modules')
  for (const [pkgName, targetDir] of resolveMetisBundleDirs()) {
    ensureScopedSymlink(nodeModulesDir, pkgName, targetDir)
  }
  // Also link workspace runtime dependencies consumed by @metis/* bundles
  // (@metis/protocol, @metis/dsh-adapter) so DSH's runtime resolution finds them cleanly.
  const req = createRequire(import.meta.url)
  for (const extra of ['@metis/protocol', '@metis/dsh-adapter']) {
    try {
      const target = dirname(req.resolve(`${extra}/package.json`))
      ensureScopedSymlink(nodeModulesDir, extra, target)
    } catch {
      // Optional in standalone pre-bundled builds.
    }
  }

  return absDir
}

/**
 * Unlink all `@metis/*` junctions/symlinks inside a profile's `node_modules`.
 * Always call before removing temporary test profile directories on Windows.
 */
export function unlinkMetisProfileLinks(profileDir: string): void {
  const nodeModulesDir = join(resolve(profileDir), 'node_modules')
  for (const name of [...METIS_PROFILE_BUNDLES.server, '@metis/protocol', '@metis/dsh-adapter']) {
    if (!name.startsWith('@metis/')) continue
    unlinkScopedSymlink(nodeModulesDir, name)
  }
}

/**
 * Boot a Metis Server instance backed by an isolated underlying runtime under
 * `$METIS_HOME/host` so host `~/.dsh` and `~/.agents` are never touched.
 */
export async function startMetisServer(options: MetisServerLaunchOptions = {}) {
  const metisHome = options.metisHome ? resolve(options.metisHome) : resolveMetisHome()
  const dshInstallDir = options.dshInstallDir ?? process.env.DSH_INSTALL_DIR

  // Enforce strict product state isolation before loading runtime env or profiles.
  const isolated = applyIsolatedRuntimeEnv({ metisHome, dshInstallDir })
  mkdirSync(isolated.hostHome, { recursive: true })
  mkdirSync(isolated.agentsHome, { recursive: true })

  const profileDir = ensureMetisServerProfile(
    options.profileDir ?? join(isolated.hostHome, 'profile'),
  )

  if (options.nodeId) process.env.METIS_NODE_ID = options.nodeId
  if (options.nodeName) process.env.METIS_NODE_NAME = options.nodeName
  if (options.hubUrl) process.env.METIS_HUB_URL = options.hubUrl
  if (options.hubToken) process.env.METIS_HUB_TOKEN = options.hubToken
  if (options.authorizedDevicesFile) {
    process.env.METIS_AUTHORIZED_DEVICES_FILE = options.authorizedDevicesFile
  }

  const runtime = await loadDshProfileRuntime(dshInstallDir)

  const profile = runtime.loadProfileDirectory('metis-server', profileDir, runtime.installAnchor)
  runtime.reportSkippedBundles('metis-server', profile)

  const webArgs: string[] = []
  if (!options.openBrowser) webArgs.push('--no-open')
  if (options.host) webArgs.push('--host', options.host)
  if (options.port !== undefined) webArgs.push('--port', String(options.port))
  if (options.publicUrl) webArgs.push('--public-url', options.publicUrl)
  for (const th of options.trustedHosts ?? []) {
    webArgs.push('--trusted-host', th)
  }

  console.log(`[metis-server] booting runtime (baseline ${DSH_TARGET_VERSION})`)
  console.log(`[metis-server] state root: ${isolated.metisHome} (isolated host dir: ${isolated.hostHome})`)
  console.log(`[metis-server] profile dir: ${profileDir}`)

  return runtime.runProfile({
    environment: runtime.loadLayeredEnv('metis-server'),
    profile: 'metis-server',
    resolvedProfile: {
      profile,
      installAnchor: runtime.installAnchor,
    },
    patchFiles: options.patchFiles ?? [],
    args: webArgs,
  })
}
