import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  DSH_TARGET_VERSION,
  DSH_UPSTREAM_CONTRACT,
  ELECTRON_TARGET_VERSION,
  METIS_PROFILE_BUNDLES,
} from '../packages/dsh-adapter/src/index.ts'

const root = resolve(import.meta.dirname, '..')
const workspaceYaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')

const errors: string[] = []

const catalogBlockMatch = /^catalog:\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(workspaceYaml)
const catalogBlock = catalogBlockMatch?.[1] ?? ''

// 1. Verify catalog pins match DSH_TARGET_VERSION
for (const pkg of DSH_UPSTREAM_CONTRACT.packages) {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`['"]${escaped}['"]:\\s*['"]([^'"]+)['"]`).exec(catalogBlock)
  if (!match) {
    errors.push(`pnpm-workspace.yaml catalog is missing required DSH package: ${pkg}`)
  } else if (match[1] !== DSH_TARGET_VERSION) {
    errors.push(
      `catalog version drift for ${pkg}: expected ${DSH_TARGET_VERSION}, found ${match[1]}`,
    )
  }
}

// 1b. Verify Electron is pinned to an exact version matching ELECTRON_TARGET_VERSION
// (floating ranges like ^36.0.0 can drift outside node-addon-require-builtin's ABI fingerprint table)
const electronMatch = /^[ \t]+electron:\s*['"]?([^'"\s#]+)['"]?/m.exec(catalogBlock)
if (!electronMatch || !electronMatch[1]) {
  errors.push('pnpm-workspace.yaml catalog is missing required exact pin for electron')
} else {
  const pinned = electronMatch[1]
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pinned)) {
    errors.push(
      `pnpm-workspace.yaml catalog electron must be an exact version (no range operators like ^ or ~): found ${pinned}`,
    )
  } else if (pinned !== ELECTRON_TARGET_VERSION) {
    errors.push(
      `catalog version drift for electron: expected ${ELECTRON_TARGET_VERSION}, found ${pinned}`,
    )
  }
}

// 2. Verify every local @metis/* bundle declared in METIS_PROFILE_BUNDLES has valid dsh.bundle.patch
const allBundles = new Set<string>(Object.values(METIS_PROFILE_BUNDLES).flat())
for (const bundle of allBundles) {
  if (!bundle.startsWith('@metis/')) continue
  const dirName = bundle.slice('@metis/'.length)
  const manifestPath = join(root, 'packages', dirName, 'package.json')
  if (!existsSync(manifestPath)) {
    errors.push(`declared Metis bundle ${bundle} missing package.json at ${manifestPath}`)
    continue
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    name?: string
    dsh?: { bundle?: { patch?: string | string[] } }
  }
  if (manifest.name !== bundle) {
    errors.push(`manifest name mismatch at ${manifestPath}: expected ${bundle}, got ${manifest.name}`)
  }
  const patchField = manifest.dsh?.bundle?.patch
  const patches = typeof patchField === 'string' ? [patchField] : Array.isArray(patchField) ? patchField : []
  if (patches.length === 0) {
    errors.push(`bundle ${bundle} does not declare dsh.bundle.patch`)
  }
  for (const rel of patches) {
    const patchFile = join(root, 'packages', dirName, rel)
    if (!existsSync(patchFile)) {
      errors.push(`bundle ${bundle} patch file not found: ${patchFile}`)
    }
  }
}

if (errors.length > 0) {
  console.error('[verify:contract] FAILED:')
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}

console.log(
  `[verify:contract] OK (DSH baseline ${DSH_TARGET_VERSION}, Electron ${ELECTRON_TARGET_VERSION}, ${DSH_UPSTREAM_CONTRACT.packages.length} upstream contracts, ${allBundles.size} profile bundles verified)`,
)
