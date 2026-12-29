import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { safeRemoveTree } from './safe-rm.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))

/** Workspace packages included in the self-contained headless host artifact. */
export const HEADLESS_WORKSPACE_PACKAGES = [
  { name: '@metis/protocol', relDir: 'packages/protocol', assets: ['package.json', 'dist'] },
  { name: '@metis/acp-runtime', relDir: 'packages/acp-runtime', assets: ['package.json', 'dist'] },
  { name: '@metis/dsh-adapter', relDir: 'packages/dsh-adapter', assets: ['package.json', 'dist'] },
  { name: '@metis/work-core', relDir: 'packages/work-core', assets: ['package.json', 'dist'] },
  {
    name: '@metis/agent-base',
    relDir: 'packages/agent-base',
    assets: ['package.json', 'cordis.patch.yml', 'dist', 'locale'],
  },
  {
    name: '@metis/agent-server',
    relDir: 'packages/agent-server',
    assets: ['package.json', 'cordis.patch.yml', 'dist', 'locale'],
  },
  { name: '@metis/hub', relDir: 'apps/hub', assets: ['package.json', 'dist'] },
  { name: '@metis/server', relDir: 'apps/server', assets: ['package.json', 'dist'] },
]

export function renderPosixLauncher() {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'SCRIPT_PATH="$0"',
    'if command -v readlink >/dev/null 2>&1; then',
    '  RESOLVED="$(readlink -f "$SCRIPT_PATH" 2>/dev/null || true)"',
    '  if [ -n "$RESOLVED" ]; then SCRIPT_PATH="$RESOLVED"; fi',
    'fi',
    'ROOT_DIR="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"',
    'export DSH_INSTALL_DIR="$ROOT_DIR/app/node_modules/@deepseek-ai/dsh"',
    'exec "$ROOT_DIR/runtime/node" "$ROOT_DIR/app/node_modules/@metis/server/dist/bin.js" "$@"',
    '',
  ].join('\n')
}

export function renderWindowsLauncher() {
  return [
    '@echo off',
    'setlocal',
    'set "ROOT_DIR=%~dp0.."',
    'set "DSH_INSTALL_DIR=%ROOT_DIR%\\app\\node_modules\\@deepseek-ai\\dsh"',
    '"%ROOT_DIR%\\runtime\\node.exe" "%ROOT_DIR%\\app\\node_modules\\@metis\\server\\dist\\bin.js" %*',
    '',
  ].join('\r\n')
}

export function readDshBaselineVersion(workspaceRoot = rootDir) {
  const workspaceYaml = readFileSync(join(workspaceRoot, 'pnpm-workspace.yaml'), 'utf8')
  const match = /['"]@deepseek-ai\/dsh['"]:\s*['"]([^'"]+)['"]/.exec(workspaceYaml)
  if (!match || !match[1]) {
    throw new Error('Cannot determine @deepseek-ai/dsh baseline version from pnpm-workspace.yaml')
  }
  return match[1]
}

/**
 * The version string the bundled CLI was built with, read from the generated
 * constant in apps/server/src/version.generated.ts (written by
 * scripts/gen-version.mjs during `pnpm run build`). Using the generated file
 * keeps the release manifest identical to `metis --version` output for both
 * stable and nightly builds.
 */
export function readBuiltServerVersion(workspaceRoot = rootDir) {
  const genFile = join(workspaceRoot, 'apps', 'server', 'src', 'version.generated.ts')
  let source
  try {
    source = readFileSync(genFile, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`Missing ${genFile} — run \`pnpm run build\` to generate it (scripts/gen-version.mjs)`)
    }
    throw error
  }
  const match = /export const METIS_VERSION = '([^']+)'/.exec(source)
  if (!match || !match[1]) {
    throw new Error(`Cannot parse METIS_VERSION from ${genFile} (run \`pnpm run build\` to regenerate it)`)
  }
  return match[1]
}

export function stripWorkspaceDepsForBundle(pkgJson) {
  const cleaned = { ...pkgJson }
  delete cleaned.devDependencies
  delete cleaned.scripts
  if (cleaned.dependencies && typeof cleaned.dependencies === 'object') {
    const nextDeps = {}
    for (const [dep, version] of Object.entries(cleaned.dependencies)) {
      if (String(version).startsWith('workspace:')) continue
      nextDeps[dep] = version
    }
    cleaned.dependencies = nextDeps
  }
  return cleaned
}

/** Merge the external runtime dependency closure declared by all bundled workspaces. */
export function mergeRuntimeDependencies(packageJsons, { dshVersion, resolveCatalogVersion } = {}) {
  const merged = new Map()

  const addDependency = (dep, range, source) => {
    if (String(range).startsWith('workspace:')) return
    let resolvedRange = range
    if (range === 'catalog:') {
      resolvedRange = resolveCatalogVersion?.(dep)
      if (!resolvedRange) {
        throw new Error(`Cannot resolve ${dep} "catalog:" required by ${source} from pnpm-workspace.yaml`)
      }
    }
    const existing = merged.get(dep)
    if (existing && existing.range !== resolvedRange) {
      throw new Error(
        `Conflicting runtime dependency ranges for ${dep}: ${existing.source} requires "${existing.range}", but ${source} requires "${resolvedRange}"`,
      )
    }
    merged.set(dep, {
      range: resolvedRange,
      source: existing?.source ?? source,
    })
  }

  addDependency('@deepseek-ai/dsh', dshVersion, 'pinned runtime baseline')
  for (const pkg of packageJsons) {
    const source = pkg.name || 'unnamed workspace package'
    for (const [dep, range] of Object.entries(pkg.dependencies ?? {})) {
      addDependency(dep, range, source)
    }
  }

  return Object.fromEntries(
    [...merged.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([dep, entry]) => [dep, entry.range]),
  )
}

export function readRuntimeDependencies(
  workspaceRoot = rootDir,
  workspacePackages = HEADLESS_WORKSPACE_PACKAGES,
  dshVersion = readDshBaselineVersion(workspaceRoot),
) {
  const workspaceYaml = readFileSync(join(workspaceRoot, 'pnpm-workspace.yaml'), 'utf8')
  const packageJsons = workspacePackages.map((pkg) =>
    JSON.parse(readFileSync(join(workspaceRoot, pkg.relDir, 'package.json'), 'utf8')),
  )
  return mergeRuntimeDependencies(packageJsons, {
    dshVersion,
    resolveCatalogVersion: (dep) => {
      const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const match = new RegExp(
        `^\\s*(?:["']${escaped}["']|${escaped})\\s*:\\s*(?:["']([^"']+)["']|([^#\\s][^#]*?))\\s*(?:#.*)?$`,
        'm',
      ).exec(workspaceYaml)
      return (match?.[1] ?? match?.[2])?.trim()
    },
  })
}

export function readHeadlessRuntimeDependencies(
  workspaceRoot = rootDir,
  dshVersion = readDshBaselineVersion(workspaceRoot),
) {
  return readRuntimeDependencies(workspaceRoot, HEADLESS_WORKSPACE_PACKAGES, dshVersion)
}

function getArg(argv, flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

function runOrThrow(command, args, opts) {
  const res = spawnSync(command, args, { stdio: 'inherit', ...opts })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${command} ${args.join(' ')}`)
  }
}

export function buildHostPackage({
  workspaceRoot = rootDir,
  outRoot = join(rootDir, 'dist', 'release'),
  nodeBin = process.execPath,
  platform = process.platform,
  arch = process.arch,
  createArchive = true,
  skipRuntimeInstall = false,
} = {}) {
  const rootPkg = JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8'))
  const dshVersion = readDshBaselineVersion(workspaceRoot)
  const releaseVersion = readBuiltServerVersion(workspaceRoot)
  const bundleName = `metis-host-${platform}-${arch}`
  const stageDir = resolve(outRoot, bundleName)
  const appDir = join(stageDir, 'app')
  const binDir = join(stageDir, 'bin')
  const runtimeDir = join(stageDir, 'runtime')

  // Verify compiled workspace outputs exist before packaging.
  for (const pkg of HEADLESS_WORKSPACE_PACKAGES) {
    for (const asset of pkg.assets) {
      const src = join(workspaceRoot, pkg.relDir, asset)
      if (!existsSync(src)) {
        throw new Error(`Missing built asset ${src}. Run \`pnpm run build\` before packaging.`)
      }
    }
  }

  safeRemoveTree(stageDir)
  mkdirSync(appDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(runtimeDir, { recursive: true })

  // 1. Bundle the verified Node.js executable (follow symlinks so the archive is self-contained).
  const resolvedNodeBin = realpathSync(nodeBin)
  const targetNodeName = platform === 'win32' ? 'node.exe' : 'node'
  const targetNodePath = join(runtimeDir, targetNodeName)
  copyFileSync(resolvedNodeBin, targetNodePath)
  if (platform !== 'win32') {
    chmodSync(targetNodePath, 0o755)
  }

  const nodeVersionProbe = spawnSync(targetNodePath, ['-v'], { encoding: 'utf8' })
  const bundledNodeVersion = (nodeVersionProbe.stdout || process.version).trim().replace(/^v/, '')

  // 2. Install the pinned upstream runtime plus every external dependency declared by the bundled workspaces.
  const appManifest = {
    name: 'metis-host-runtime',
    version: rootPkg.version,
    private: true,
    type: 'module',
    dependencies: readHeadlessRuntimeDependencies(workspaceRoot, dshVersion),
  }
  writeFileSync(join(appDir, 'package.json'), `${JSON.stringify(appManifest, null, 2)}\n`, 'utf8')

  if (!skipRuntimeInstall) {
    const pnpmRunner = process.env.METIS_PNPM_BIN || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    // Use hoisted node_modules so the packaged archive is completely flat, portable, and read-only safe.
    writeFileSync(
      join(appDir, '.npmrc'),
      'node-linker=hoisted\nstrict-peer-dependencies=false\n',
      'utf8',
    )
    runOrThrow(pnpmRunner, ['install', '--prod', '--config.dangerously-allow-all-builds=true'], {
      cwd: appDir,
      shell: process.platform === 'win32',
    })
  }

  // 3. Copy pruned compiled @metis/* packages directly into app/node_modules/@metis/*.
  for (const pkg of HEADLESS_WORKSPACE_PACKAGES) {
    const [scope, name] = pkg.name.split('/')
    const destPkgDir = join(appDir, 'node_modules', scope, name)
    mkdirSync(destPkgDir, { recursive: true })
    for (const asset of pkg.assets) {
      const src = join(workspaceRoot, pkg.relDir, asset)
      const dest = join(destPkgDir, asset)
      if (asset === 'package.json') {
        const raw = JSON.parse(readFileSync(src, 'utf8'))
        const cleaned = stripWorkspaceDepsForBundle(raw)
        writeFileSync(dest, `${JSON.stringify(cleaned, null, 2)}\n`, 'utf8')
      } else {
        cpSync(src, dest, { recursive: true })
      }
    }
  }

  // 4. Write POSIX & Windows launchers.
  const posixBin = join(binDir, 'metis')
  writeFileSync(posixBin, renderPosixLauncher(), 'utf8')
  if (platform !== 'win32') {
    chmodSync(posixBin, 0o755)
  }
  writeFileSync(join(binDir, 'metis.cmd'), renderWindowsLauncher(), 'utf8')

  // 5. Write release manifest.
  const manifest = {
    name: 'metis-host',
    version: releaseVersion,
    runtimeBaseline: dshVersion,
    nodeVersion: bundledNodeVersion,
    platform,
    arch,
    builtAt: new Date().toISOString(),
  }
  writeFileSync(join(stageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // 6. Optionally pack into a single portable .tar.gz archive.
  let archivePath = null
  if (createArchive) {
    archivePath = resolve(outRoot, `${bundleName}.tar.gz`)
    if (existsSync(archivePath)) safeRemoveTree(archivePath)
    runOrThrow('tar', ['-czf', archivePath, '-C', dirname(stageDir), bundleName], {
      cwd: workspaceRoot,
    })
  }

  return { stageDir, archivePath, manifest }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const result = buildHostPackage({
    outRoot: getArg(argv, '--out-dir') ? resolve(getArg(argv, '--out-dir')) : undefined,
    nodeBin: getArg(argv, '--node-bin') ?? process.env.METIS_PACKAGE_NODE_BIN ?? process.execPath,
    createArchive: !argv.includes('--no-archive'),
    skipRuntimeInstall: argv.includes('--skip-runtime-install'),
  })
  console.log('[package:host] Built self-contained headless host package:')
  console.log(`  Directory : ${result.stageDir}`)
  if (result.archivePath) {
    console.log(`  Archive   : ${result.archivePath}`)
  }
  console.log(`  Manifest  : ${JSON.stringify(result.manifest)}`)
}
