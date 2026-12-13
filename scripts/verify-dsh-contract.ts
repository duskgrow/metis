import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DSH_TARGET_VERSION,
  DSH_UPSTREAM_CONTRACT,
  ELECTRON_TARGET_VERSION,
  METIS_PROFILE_BUNDLES,
} from '../packages/dsh-adapter/src/index.ts'

export interface ForbiddenImportViolation {
  readonly file: string
  readonly line: number
  readonly specifier: string
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.metis-dev'])
const FORBIDDEN_PKG = '@deepseek-ai\\/(?:dsh[^\\s\'"`]*|cordis(?:[-/][^\\s\'"`]*)?|schemastery(?:[-/][^\\s\'"`]*)?)'
const FORBIDDEN_ACP_PKG = '@agentclientprotocol\\/(?:[^\\s\'"`]+)'

function makeImportPatterns(pkgPattern: string): readonly RegExp[] {
  return [
    new RegExp(`\\bfrom\\s+['"](${pkgPattern})['"]`, 'g'),
    new RegExp(`(?:^|[;\\s])import\\s+['"](${pkgPattern})['"]`, 'g'),
    new RegExp(`\\b(?:import|require(?:\\.resolve)?|import\\.meta\\.resolve)\\s*\\(\\s*['"\`](${pkgPattern})['"\`]`, 'g'),
  ]
}

const IMPORT_PATTERNS: readonly RegExp[] = makeImportPatterns(FORBIDDEN_PKG)
const ACP_IMPORT_PATTERNS: readonly RegExp[] = makeImportPatterns(FORBIDDEN_ACP_PKG)

function stripLineComments(line: string, inBlockComment: boolean): { code: string; inBlockComment: boolean } {
  let active = line
  let block = inBlockComment
  if (block) {
    const end = active.indexOf('*/')
    if (end === -1) return { code: '', inBlockComment: true }
    active = active.slice(end + 2)
    block = false
  }
  active = active.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const blockStart = active.indexOf('/*')
  if (blockStart !== -1) {
    active = active.slice(0, blockStart)
    block = true
  }
  const lineComment = /(?:^|[^:])\/\//.exec(active)
  if (lineComment) {
    const cut = lineComment.index + (lineComment[0].startsWith('//') ? 0 : 1)
    active = active.slice(0, cut)
  }
  return { code: active, inBlockComment: block }
}

function findMatchingImportsInSource(
  source: string,
  relFile: string,
  prefixMarker: string,
  patterns: readonly RegExp[],
): ForbiddenImportViolation[] {
  const violations: ForbiddenImportViolation[] = []
  const lines = source.split(/\r?\n/)
  let inBlockComment = false
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''
    const stripped = stripLineComments(rawLine, inBlockComment)
    inBlockComment = stripped.inBlockComment
    if (!stripped.code.includes(prefixMarker)) continue
    const seenOnLine = new Set<string>()
    for (const pattern of patterns) {
      pattern.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = pattern.exec(stripped.code)) !== null) {
        const specifier = match[1]
        if (specifier && !seenOnLine.has(specifier)) {
          seenOnLine.add(specifier)
          violations.push({ file: relFile, line: i + 1, specifier })
        }
      }
    }
  }
  return violations
}

export function findForbiddenImportsInSource(source: string, relFile: string): ForbiddenImportViolation[] {
  return findMatchingImportsInSource(source, relFile, '@deepseek-ai/', IMPORT_PATTERNS)
}

export function findForbiddenAcpImportsInSource(source: string, relFile: string): ForbiddenImportViolation[] {
  return findMatchingImportsInSource(source, relFile, '@agentclientprotocol/', ACP_IMPORT_PATTERNS)
}

function scanPackageBoundary(
  rootDir: string,
  allowedDir: string,
  prefixMarker: string,
  patterns: readonly RegExp[],
): {
  readonly scannedFiles: number
  readonly violations: readonly ForbiddenImportViolation[]
} {
  const violations: ForbiddenImportViolation[] = []
  let scannedFiles = 0

  const walk = (dir: string): void => {
    if (!existsSync(dir) || resolve(dir) === allowedDir) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        walk(join(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name))) continue
      const fullPath = join(dir, entry.name)
      scannedFiles += 1
      const relFile = relative(rootDir, fullPath).replaceAll('\\', '/')
      const source = readFileSync(fullPath, 'utf8')
      if (!source.includes(prefixMarker)) continue
      violations.push(...findMatchingImportsInSource(source, relFile, prefixMarker, patterns))
    }
  }

  walk(join(rootDir, 'packages'))
  walk(join(rootDir, 'apps'))
  return { scannedFiles, violations }
}

export function scanForbiddenDshImports(rootDir: string): {
  readonly scannedFiles: number
  readonly violations: readonly ForbiddenImportViolation[]
} {
  return scanPackageBoundary(rootDir, resolve(rootDir, 'packages', 'dsh-adapter'), '@deepseek-ai/', IMPORT_PATTERNS)
}

export function scanForbiddenAcpImports(rootDir: string): {
  readonly scannedFiles: number
  readonly violations: readonly ForbiddenImportViolation[]
} {
  return scanPackageBoundary(
    rootDir,
    resolve(rootDir, 'packages', 'acp-runtime'),
    '@agentclientprotocol/',
    ACP_IMPORT_PATTERNS,
  )
}

function runContractVerification(): void {
  const root = resolve(import.meta.dirname, '..')
  const workspaceYaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const errors: string[] = []
  const catalogBlock = /^catalog:\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(workspaceYaml)?.[1] ?? ''

  // 1. Verify catalog pins match DSH_TARGET_VERSION
  for (const pkg of DSH_UPSTREAM_CONTRACT.packages) {
    const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(`['"]${escaped}['"]:\\s*['"]([^'"]+)['"]`).exec(catalogBlock)
    if (!match) {
      errors.push(`pnpm-workspace.yaml catalog is missing required DSH package: ${pkg}`)
    } else if (match[1] !== DSH_TARGET_VERSION) {
      errors.push(`catalog version drift for ${pkg}: expected ${DSH_TARGET_VERSION}, found ${match[1]}`)
    }
  }

  // 1b. Verify Electron is pinned to an exact version matching ELECTRON_TARGET_VERSION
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
      errors.push(`catalog version drift for electron: expected ${ELECTRON_TARGET_VERSION}, found ${pinned}`)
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

  // 3. Enforce ADR 0002: no @deepseek-ai/dsh*, cordis, or schemastery imports outside packages/dsh-adapter
  const importScan = scanForbiddenDshImports(root)
  for (const v of importScan.violations) {
    errors.push(`${v.file}:${v.line}: forbidden import "${v.specifier}" (ADR 0002: isolate inside packages/dsh-adapter)`)
  }

  // 4. Enforce ADR 0008: no @agentclientprotocol/* imports outside packages/acp-runtime
  const acpScan = scanForbiddenAcpImports(root)
  for (const v of acpScan.violations) {
    errors.push(`${v.file}:${v.line}: forbidden import "${v.specifier}" (ADR 0008: isolate inside packages/acp-runtime)`)
  }

  if (errors.length > 0) {
    console.error('[verify:contract] FAILED:')
    for (const err of errors) console.error(`  - ${err}`)
    process.exit(1)
  }

  console.log(
    `[verify:contract] OK (DSH baseline ${DSH_TARGET_VERSION}, Electron ${ELECTRON_TARGET_VERSION}, ${DSH_UPSTREAM_CONTRACT.packages.length} upstream contracts, ${allBundles.size} profile bundles, ${importScan.scannedFiles} source files clean)`,
  )
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectRun) {
  runContractVerification()
}
