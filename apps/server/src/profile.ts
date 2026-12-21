import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { DSH_WEB_UI_DISABLED_ROW_IDS, METIS_PROFILE_BUNDLES } from '@metis/dsh-adapter'

export interface EnsureMetisServerProfileOptions {
  readonly headless?: boolean
}

const DEFAULT_PATCH = '# User overrides for this Metis server profile (survives Metis/DSH upgrades).\n[]\n'
export const API_ONLY_PATCH_FILENAME = 'metis.api-only.patch.yml'
export const EXTRA_PROFILE_PACKAGES = [
  '@metis/protocol',
  '@metis/dsh-adapter',
  '@metis/acp-runtime',
  '@metis/work-core',
] as const

/** Build YAML patch entries disabling all browser DSH Web UI rows for API-only headless mode. */
export function buildApiOnlyPatchContent(): string {
  const rows = DSH_WEB_UI_DISABLED_ROW_IDS.map((id) => `- id: ${id}\n  disabled: true`).join('\n')
  return `# Managed by Metis API-only headless profile (disables browser DSH Web UI rows).\n${rows}\n`
}

/**
 * Resolve the DSH profile bundle list for `@metis/server`.
 *
 * - Default (`headless = true`): API-only headless mode — keeps `@deepseek-ai/dsh-web-app`
 *   + `@metis/agent-server` for HTTP/WS + `/api/remote.mux` + API controllers while
 *   disabling browser UI rows via patch.
 * - Legacy (`headless = false`): keeps the same HTTP/WS bundles without disabling browser UI rows.
 */
export function resolveServerProfileBundles(headless = true): readonly string[] {
  return headless ? METIS_PROFILE_BUNDLES.headless : METIS_PROFILE_BUNDLES.server
}

function resolveMetisBundleDirs(bundles: readonly string[]): Map<string, string> {
  const req = createRequire(import.meta.url)
  const map = new Map<string, string>()
  for (const name of bundles) {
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
      if (currentTarget === expectedTarget) return
      unlinkScopedSymlink(nodeModulesDir, pkgName)
    } else {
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
      rmdirSync(linkPath)
    } catch {
      // Non-empty real directory: leave untouched.
    }
  }
}

/** Write a dedicated API-only patch overlay file inside `profileDir` and return its path. */
export function ensureApiOnlyPatchFile(profileDir: string): string {
  const absDir = resolve(profileDir)
  mkdirSync(absDir, { recursive: true })
  const overlayPath = join(absDir, API_ONLY_PATCH_FILENAME)
  writeFileSync(overlayPath, buildApiOnlyPatchContent(), 'utf8')
  return overlayPath
}

/**
 * Initialize (or refresh) the Metis server's application-owned DSH profile directory.
 * Writes `package.json` with the selected bundle list, manages `cordis.patch.yml` for
 * API-only headless mode (while preserving user-customized patches), and links local
 * `@metis/*` bundles into `<profileDir>/node_modules`.
 */
export function ensureMetisServerProfile(
  profileDir: string,
  options: EnsureMetisServerProfileOptions = {},
): string {
  const absDir = resolve(profileDir)
  const headless = options.headless ?? true
  const bundles = resolveServerProfileBundles(headless)
  mkdirSync(absDir, { recursive: true })

  const manifestPath = join(absDir, 'package.json')
  const manifest = {
    name: 'metis-server-profile',
    private: true,
    type: 'module',
    dependencies: {},
    dsh: {
      profile: {
        bundles: [...bundles],
      },
    },
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  const patchPath = join(absDir, 'cordis.patch.yml')
  const apiOnlyPatch = buildApiOnlyPatchContent()
  const desiredPatch = headless ? apiOnlyPatch : DEFAULT_PATCH
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, desiredPatch, 'utf8')
  } else {
    const existing = readFileSync(patchPath, 'utf8')
    if (existing === DEFAULT_PATCH || existing === apiOnlyPatch) {
      writeFileSync(patchPath, desiredPatch, 'utf8')
    }
  }

  const nodeModulesDir = join(absDir, 'node_modules')
  for (const [pkgName, targetDir] of resolveMetisBundleDirs(bundles)) {
    ensureScopedSymlink(nodeModulesDir, pkgName, targetDir)
  }
  const req = createRequire(import.meta.url)
  for (const extra of EXTRA_PROFILE_PACKAGES) {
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
  const knownPackages = new Set<string>([
    ...METIS_PROFILE_BUNDLES.server,
    ...METIS_PROFILE_BUNDLES.headless,
    ...EXTRA_PROFILE_PACKAGES,
  ])
  for (const name of knownPackages) {
    if (!name.startsWith('@metis/')) continue
    unlinkScopedSymlink(nodeModulesDir, name)
  }
}
