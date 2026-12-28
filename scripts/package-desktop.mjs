import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  HEADLESS_WORKSPACE_PACKAGES,
  readBuiltServerVersion,
  readDshBaselineVersion,
  readRuntimeDependencies,
  stripWorkspaceDepsForBundle,
} from './package-host.mjs'
import { safeRemoveTree } from './safe-rm.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))

/** Platforms that can be assembled from a raw Electron runtime without native installer metadata. */
export const DESKTOP_PACKAGE_PLATFORMS = ['linux', 'win32']

/** Workspace packages included in the self-contained Electron desktop artifact. */
export const DESKTOP_WORKSPACE_PACKAGES = [
  ...HEADLESS_WORKSPACE_PACKAGES,
  { name: '@metis/client-core', relDir: 'packages/client-core', assets: ['package.json', 'dist'] },
]

/** Minimal workspace config used only to install the desktop runtime dependency closure. */
export function renderDesktopPnpmWorkspace(platform, arch) {
  if (!DESKTOP_PACKAGE_PLATFORMS.includes(platform)) {
    throw new Error(
      `Unsupported desktop platform "${platform}" (supported: ${DESKTOP_PACKAGE_PLATFORMS.join(', ')})`,
    )
  }
  const lines = [
    'packages:',
    '  - "."',
    'nodeLinker: hoisted',
    'supportedArchitectures:',
    '  os:',
    `    - ${platform}`,
    '  cpu:',
    `    - ${arch}`,
  ]
  if (platform === 'linux') {
    lines.push('  libc:', '    - glibc')
  }
  lines.push('strictPeerDependencies: false', '')
  return lines.join('\n')
}

/** Electron app manifest written to resources/app/package.json. */
export function renderDesktopRuntimeManifest({ version, dependencies, packageManager }) {
  return {
    name: 'metis-desktop-runtime',
    version,
    private: true,
    type: 'module',
    main: './dist/electron-main.js',
    ...(packageManager ? { packageManager } : {}),
    dependencies,
  }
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

export function resolveDesktopElectron(workspaceRoot = rootDir) {
  const req = createRequire(join(workspaceRoot, 'apps', 'desktop', 'package.json'))
  const packageDir = dirname(realpathSync(req.resolve('electron/package.json')))
  const packageJson = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  let localBinary
  try {
    const candidate = req('electron')
    if (typeof candidate === 'string' && existsSync(candidate)) {
      localBinary = realpathSync(candidate)
    }
  } catch {
    localBinary = undefined
  }
  return {
    packageDir,
    version: packageJson.version,
    checksums: JSON.parse(readFileSync(join(packageDir, 'checksums.json'), 'utf8')),
    localBinary,
  }
}

async function materializeElectronRuntime({ workspaceRoot, stageDir, platform, arch }) {
  const electron = resolveDesktopElectron(workspaceRoot)
  if (platform === process.platform && arch === process.arch && electron.localBinary) {
    const sourceDir = dirname(electron.localBinary)
    const recordedVersion = existsSync(join(sourceDir, 'version'))
      ? readFileSync(join(sourceDir, 'version'), 'utf8').trim()
      : electron.version
    if (recordedVersion.replace(/^v/, '') !== electron.version.replace(/^v/, '')) {
      throw new Error(
        `Installed Electron runtime at ${sourceDir} reports ${recordedVersion}, expected ${electron.version}`,
      )
    }
    cpSync(sourceDir, stageDir, { recursive: true })
    return electron
  }

  console.log(`[package:desktop] downloading Electron ${electron.version} for ${platform}-${arch}`)
  const req = createRequire(join(electron.packageDir, 'package.json'))
  const { downloadArtifact } = req('@electron/get')
  const { extract } = req('@electron-internal/extract-zip')
  const zipPath = await downloadArtifact({
    version: electron.version,
    artifactName: 'electron',
    platform,
    arch,
    checksums: electron.checksums,
  })
  mkdirSync(stageDir, { recursive: true })
  await extract(zipPath, { dir: stageDir })
  return electron
}

/**
 * Remove package-manager metadata and host-only build leftovers. The runtime
 * never reads node_modules/.bin, and cross-target installs would otherwise ship
 * POSIX symlinks and host-built koffi artifacts for the wrong platform.
 */
function pruneNodeModulesForBundle(nodeModulesDir) {
  for (const entry of ['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json', 'koffi/build']) {
    const target = join(nodeModulesDir, entry)
    if (existsSync(target)) safeRemoveTree(target)
  }
}

export async function buildDesktopPackage({
  workspaceRoot = rootDir,
  outRoot = join(rootDir, 'dist', 'release'),
  platform = process.platform,
  arch = process.arch,
  createArchive = true,
  skipRuntimeInstall = false,
} = {}) {
  if (!DESKTOP_PACKAGE_PLATFORMS.includes(platform)) {
    throw new Error(
      `package-desktop does not support platform "${platform}" yet (supported: ${DESKTOP_PACKAGE_PLATFORMS.join(', ')})`,
    )
  }

  const rootPkg = JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8'))
  const dshVersion = readDshBaselineVersion(workspaceRoot)
  const releaseVersion = readBuiltServerVersion(workspaceRoot)
  const bundleName = `metis-desktop-${platform}-${arch}`
  const stageDir = resolve(outRoot, bundleName)
  const appDir = join(stageDir, 'resources', 'app')

  // Verify compiled workspace and Desktop outputs exist before packaging.
  for (const pkg of DESKTOP_WORKSPACE_PACKAGES) {
    for (const asset of pkg.assets) {
      const src = join(workspaceRoot, pkg.relDir, asset)
      if (!existsSync(src)) {
        throw new Error(`Missing built asset ${src}. Run \`pnpm run build\` before packaging.`)
      }
    }
  }
  for (const rel of [
    'dist/electron-main.js',
    'dist/preload-native.cjs',
    'dist/renderer/index.html',
    'build/icon.png',
  ]) {
    const src = join(workspaceRoot, 'apps', 'desktop', rel)
    if (!existsSync(src)) {
      throw new Error(`Missing built Desktop asset ${src}. Run \`pnpm run build\` before packaging.`)
    }
  }

  safeRemoveTree(stageDir)
  mkdirSync(stageDir, { recursive: true })

  const electron = await materializeElectronRuntime({ workspaceRoot, stageDir, platform, arch })

  // Rename the Electron host binary to the product name; Electron still loads
  // resources/app automatically relative to the executable directory.
  const electronBinaryName = platform === 'win32' ? 'electron.exe' : 'electron'
  const desktopBinaryName = platform === 'win32' ? 'metis-desktop.exe' : 'metis-desktop'
  const electronBinary = join(stageDir, electronBinaryName)
  if (!existsSync(electronBinary)) {
    throw new Error(`Electron runtime binary missing at ${electronBinary}`)
  }
  const desktopBinary = join(stageDir, desktopBinaryName)
  renameSync(electronBinary, desktopBinary)
  if (platform !== 'win32') chmodSync(desktopBinary, 0o755)

  // resources/app: compiled Desktop main/preload/renderer, icons, runtime deps.
  mkdirSync(appDir, { recursive: true })
  cpSync(join(workspaceRoot, 'apps/desktop/dist'), join(appDir, 'dist'), {
    recursive: true,
    filter: (source) => {
      const normalized = source.replace(/\\/g, '/')
      return (
        !normalized.endsWith('.d.ts') &&
        !normalized.endsWith('.d.ts.map') &&
        !normalized.endsWith('.map')
      )
    },
  })
  cpSync(join(workspaceRoot, 'apps/desktop/build'), join(appDir, 'build'), { recursive: true })

  const runtimeDependencies = readRuntimeDependencies(
    workspaceRoot,
    DESKTOP_WORKSPACE_PACKAGES,
    dshVersion,
  )
  const appManifest = renderDesktopRuntimeManifest({
    version: releaseVersion,
    dependencies: runtimeDependencies,
    packageManager: rootPkg.packageManager,
  })
  writeFileSync(join(appDir, 'package.json'), `${JSON.stringify(appManifest, null, 2)}\n`, 'utf8')
  writeFileSync(
    join(appDir, 'pnpm-workspace.yaml'),
    renderDesktopPnpmWorkspace(platform, arch),
    'utf8',
  )

  if (!skipRuntimeInstall) {
    const pnpmRunner = process.env.METIS_PNPM_BIN || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    runOrThrow(pnpmRunner, ['install', '--prod', '--config.dangerously-allow-all-builds=true'], {
      cwd: appDir,
      shell: process.platform === 'win32',
    })
  }
  safeRemoveTree(join(appDir, 'pnpm-workspace.yaml'))

  // Copy pruned compiled @metis/* workspace packages into resources/app/node_modules.
  for (const pkg of DESKTOP_WORKSPACE_PACKAGES) {
    const [scope, name] = pkg.name.split('/')
    const destPkgDir = join(appDir, 'node_modules', scope, name)
    if (existsSync(destPkgDir)) safeRemoveTree(destPkgDir)
    mkdirSync(destPkgDir, { recursive: true })
    for (const asset of pkg.assets) {
      const src = join(workspaceRoot, pkg.relDir, asset)
      const dest = join(destPkgDir, asset)
      if (asset === 'package.json') {
        const raw = JSON.parse(readFileSync(src, 'utf8'))
        writeFileSync(
          dest,
          `${JSON.stringify(stripWorkspaceDepsForBundle(raw), null, 2)}\n`,
          'utf8',
        )
      } else {
        cpSync(src, dest, { recursive: true })
      }
    }
  }

  pruneNodeModulesForBundle(join(appDir, 'node_modules'))

  for (const rel of [
    'node_modules/@metis/server/dist/bin.js',
    'node_modules/@metis/client-core/dist/index.js',
    'node_modules/@deepseek-ai/dsh/package.json',
  ]) {
    const target = join(appDir, rel)
    if (!existsSync(target)) {
      throw new Error(`Packaged Desktop runtime is missing ${target}`)
    }
  }

  const manifest = {
    name: 'metis-desktop',
    version: releaseVersion,
    runtimeBaseline: dshVersion,
    electronVersion: electron.version,
    platform,
    arch,
    binary: desktopBinaryName,
    builtAt: new Date().toISOString(),
  }
  writeFileSync(join(stageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  let archivePath = null
  if (createArchive) {
    archivePath = resolve(outRoot, `${bundleName}.tar.gz`)
    if (existsSync(archivePath)) safeRemoveTree(archivePath)
    runOrThrow('tar', ['-czf', archivePath, '-C', dirname(stageDir), bundleName], {
      cwd: workspaceRoot,
    })
  }

  return { stageDir, archivePath, binaryPath: desktopBinary, manifest }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const result = await buildDesktopPackage({
    outRoot: getArg(argv, '--out-dir') ? resolve(getArg(argv, '--out-dir')) : undefined,
    platform: getArg(argv, '--platform') ?? process.platform,
    arch: getArg(argv, '--arch') ?? process.arch,
    createArchive: !argv.includes('--no-archive'),
    skipRuntimeInstall: argv.includes('--skip-runtime-install'),
  })
  console.log('[package:desktop] Built self-contained Electron desktop package:')
  console.log(`  Directory : ${result.stageDir}`)
  if (result.archivePath) {
    console.log(`  Archive   : ${result.archivePath}`)
  }
  console.log(`  Binary    : ${result.binaryPath}`)
  console.log(`  Manifest  : ${JSON.stringify(result.manifest)}`)
}
