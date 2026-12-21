import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, posix, relative, resolve } from 'node:path'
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

export interface WorkCoreManifestViolation {
  readonly file: string
  readonly field: string
  readonly message: string
}

export interface WorkCoreIsolationResult {
  readonly present: boolean
  readonly scannedFiles: number
  readonly manifestViolations: readonly WorkCoreManifestViolation[]
  readonly importViolations: readonly ForbiddenImportViolation[]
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

interface SourceToken {
  readonly kind: 'ident' | 'string' | 'template' | 'number' | 'regex' | 'punct'
  readonly value: string
  readonly line: number
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do',
  'export',
  'default',
])

const NON_REGEX_PRECEDING_PUNCT = new Set([')', ']', '}', '++', '--'])

function canPrecedeRegex(prev: SourceToken | undefined): boolean {
  if (!prev) return true
  if (prev.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value)
  if (prev.kind === 'punct') return !NON_REGEX_PRECEDING_PUNCT.has(prev.value)
  return false
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return isIdentStart(ch) || (code >= 48 && code <= 57)
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function tokenizeJsSource(source: string): SourceToken[] {
  const tokens: SourceToken[] = []
  const templateBraceDepths: number[] = []
  const len = source.length
  let i = 0
  let line = 1

  if (source.startsWith('#!')) {
    while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1
  }

  const scanTemplateChunk = (startLine: number, isHead: boolean): void => {
    let raw = ''
    while (i < len) {
      const ch = source[i] ?? ''
      if (ch === '\\') {
        const next = source[i + 1] ?? ''
        if (next === '\r' && source[i + 2] === '\n') {
          line += 1
          i += 3
          continue
        }
        if (next === '\n' || next === '\r') {
          line += 1
          i += 2
          continue
        }
        raw += next
        i += 2
        continue
      }
      if (ch === '`') {
        i += 1
        if (isHead) {
          tokens.push({ kind: 'template', value: raw, line: startLine })
        } else {
          tokens.push({ kind: 'punct', value: '`', line })
        }
        return
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2
        tokens.push({ kind: 'punct', value: '${', line })
        templateBraceDepths.push(0)
        return
      }
      if (ch === '\r') {
        if (source[i + 1] === '\n') i += 1
        line += 1
        raw += '\n'
        i += 1
        continue
      }
      if (ch === '\n') line += 1
      raw += ch
      i += 1
    }
  }

  while (i < len) {
    const ch = source[i] ?? ''

    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i += 1
      continue
    }
    if (ch === '\r') {
      if (source[i + 1] === '\n') i += 1
      line += 1
      i += 1
      continue
    }
    if (ch === '\n') {
      line += 1
      i += 1
      continue
    }

    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1
      continue
    }

    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2
          break
        }
        if (source[i] === '\r') {
          if (source[i + 1] === '\n') i += 1
          line += 1
        } else if (source[i] === '\n') {
          line += 1
        }
        i += 1
      }
      continue
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch
      const startLine = line
      i += 1
      let value = ''
      while (i < len) {
        const cur = source[i] ?? ''
        if (cur === '\\') {
          const next = source[i + 1] ?? ''
          if (next === '\r' && source[i + 2] === '\n') {
            line += 1
            i += 3
            continue
          }
          if (next === '\n' || next === '\r') {
            line += 1
            i += 2
            continue
          }
          value += next
          i += 2
          continue
        }
        if (cur === quote) {
          i += 1
          break
        }
        if (cur === '\n' || cur === '\r') {
          break
        }
        value += cur
        i += 1
      }
      tokens.push({ kind: 'string', value, line: startLine })
      continue
    }

    if (ch === '`') {
      const startLine = line
      i += 1
      scanTemplateChunk(startLine, true)
      continue
    }

    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] =
        (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1
      tokens.push({ kind: 'punct', value: '{', line })
      i += 1
      continue
    }
    if (ch === '}' && templateBraceDepths.length > 0) {
      const depth = templateBraceDepths[templateBraceDepths.length - 1] ?? 0
      if (depth === 0) {
        templateBraceDepths.pop()
        tokens.push({ kind: 'punct', value: '}', line })
        i += 1
        scanTemplateChunk(line, false)
        continue
      }
      templateBraceDepths[templateBraceDepths.length - 1] = depth - 1
      tokens.push({ kind: 'punct', value: '}', line })
      i += 1
      continue
    }

    if (ch === '/' && canPrecedeRegex(tokens[tokens.length - 1])) {
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < len) {
        const cur = source[j] ?? ''
        if (cur === '\\') {
          if (source[j + 1] === '\n' || source[j + 1] === '\r') break
          j += 2
          continue
        }
        if (cur === '\n' || cur === '\r') break
        if (cur === '[') {
          inClass = true
          j += 1
          continue
        }
        if (cur === ']') {
          inClass = false
          j += 1
          continue
        }
        if (cur === '/' && !inClass) {
          closed = true
          j += 1
          while (j < len && isIdentPart(source[j] ?? '')) j += 1
          break
        }
        j += 1
      }
      if (closed) {
        tokens.push({ kind: 'regex', value: source.slice(i, j), line })
        i = j
        continue
      }
    }

    if (isIdentStart(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(source[i] ?? '')) i += 1
      tokens.push({ kind: 'ident', value: source.slice(start, i), line })
      continue
    }

    if (isDigit(ch)) {
      const start = i
      i += 1
      while (i < len && (isIdentPart(source[i] ?? '') || source[i] === '.')) i += 1
      tokens.push({ kind: 'number', value: source.slice(start, i), line })
      continue
    }

    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      tokens.push({ kind: 'punct', value: ch + ch, line })
      i += 2
      continue
    }

    tokens.push({ kind: 'punct', value: ch, line })
    i += 1
  }

  return tokens
}

function isAllowedWorkCoreSpecifier(specifier: string, relFile: string): boolean {
  if (specifier.startsWith('node:') && specifier.length > 'node:'.length) return true
  if (specifier.includes('\\')) return false
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return false
  const normalizedFile = relFile.replaceAll('\\', '/')
  const resolved = posix.normalize(posix.join(posix.dirname(normalizedFile), specifier))
  if (normalizedFile.startsWith('packages/work-core/')) {
    return resolved.startsWith('packages/work-core/')
  }
  return !resolved.startsWith('../') && resolved !== '..'
}

function isStringLikeToken(token: SourceToken | undefined): token is SourceToken {
  return token !== undefined && (token.kind === 'string' || token.kind === 'template')
}

export function findWorkCoreImportViolationsInSource(source: string, relFile: string): ForbiddenImportViolation[] {
  const tokens = tokenizeJsSource(source)
  const violations: ForbiddenImportViolation[] = []
  const seen = new Set<string>()

  const checkSpecifier = (token: SourceToken | undefined): void => {
    if (!token) return
    const specifier = token.value
    if (isAllowedWorkCoreSpecifier(specifier, relFile)) return
    const key = `${token.line}:${specifier}`
    if (seen.has(key)) return
    seen.add(key)
    violations.push({ file: relFile, line: token.line, specifier })
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token || token.kind !== 'ident') continue
    const prev = tokens[i - 1]
    if (prev && prev.kind === 'punct' && prev.value === '.') continue

    if (token.value === 'import') {
      const next = tokens[i + 1]
      if (!next) continue

      // Side-effect import: import 'specifier'
      if (next.kind === 'string') {
        checkSpecifier(next)
        continue
      }

      // Dynamic import: import('specifier') or import(`specifier`)
      if (next.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2]
        if (isStringLikeToken(arg)) checkSpecifier(arg)
        continue
      }

      // import.meta.resolve('specifier')
      if (
        next.kind === 'punct' &&
        next.value === '.' &&
        tokens[i + 2]?.kind === 'ident' &&
        tokens[i + 2]?.value === 'meta' &&
        tokens[i + 3]?.kind === 'punct' &&
        tokens[i + 3]?.value === '.' &&
        tokens[i + 4]?.kind === 'ident' &&
        tokens[i + 4]?.value === 'resolve' &&
        tokens[i + 5]?.kind === 'punct' &&
        tokens[i + 5]?.value === '('
      ) {
        const arg = tokens[i + 6]
        if (isStringLikeToken(arg)) checkSpecifier(arg)
        continue
      }

      // Static import ... from 'specifier'
      if (next.kind === 'ident' || (next.kind === 'punct' && (next.value === '{' || next.value === '*'))) {
        let braceDepth = 0
        for (let j = i + 1; j < tokens.length; j += 1) {
          const cur = tokens[j]
          if (!cur) break
          if (cur.kind === 'punct' && cur.value === '{') {
            braceDepth += 1
            continue
          }
          if (cur.kind === 'punct' && cur.value === '}') {
            if (braceDepth === 0) break
            braceDepth -= 1
            continue
          }
          if (braceDepth === 0) {
            if (cur.kind === 'ident' && cur.value === 'from' && tokens[j + 1]?.kind === 'string') {
              checkSpecifier(tokens[j + 1])
              break
            }
            const allowedTop = cur.kind === 'ident' || (cur.kind === 'punct' && (cur.value === '*' || cur.value === ','))
            if (!allowedTop) break
          } else {
            const allowedBrace =
              cur.kind === 'ident' || cur.kind === 'string' || (cur.kind === 'punct' && cur.value === ',')
            if (!allowedBrace) break
          }
        }
      }
      continue
    }

    if (token.value === 'export') {
      let j = i + 1
      if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'type') {
        j += 1
      }
      const head = tokens[j]
      if (!head || head.kind !== 'punct') continue

      if (head.value === '*') {
        j += 1
        if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'as') {
          j += 2
        }
        if (tokens[j]?.kind === 'ident' && tokens[j]?.value === 'from' && tokens[j + 1]?.kind === 'string') {
          checkSpecifier(tokens[j + 1])
        }
        continue
      }

      if (head.value === '{') {
        let braceDepth = 1
        j += 1
        while (j < tokens.length && braceDepth > 0) {
          const cur = tokens[j]
          if (!cur) break
          if (cur.kind === 'punct' && cur.value === '{') braceDepth += 1
          else if (cur.kind === 'punct' && cur.value === '}') braceDepth -= 1
          j += 1
        }
        if (
          braceDepth === 0 &&
          tokens[j]?.kind === 'ident' &&
          tokens[j]?.value === 'from' &&
          tokens[j + 1]?.kind === 'string'
        ) {
          checkSpecifier(tokens[j + 1])
        }
      }
      continue
    }

    if (token.value === 'require') {
      if (prev && prev.kind === 'ident' && prev.value === 'function') continue
      const next = tokens[i + 1]
      if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2]
        if (isStringLikeToken(arg)) checkSpecifier(arg)
        continue
      }
      if (
        next?.kind === 'punct' &&
        next.value === '.' &&
        tokens[i + 2]?.kind === 'ident' &&
        tokens[i + 2]?.value === 'resolve' &&
        tokens[i + 3]?.kind === 'punct' &&
        tokens[i + 3]?.value === '('
      ) {
        const arg = tokens[i + 4]
        if (isStringLikeToken(arg)) checkSpecifier(arg)
      }
    }
  }

  return violations
}

const WORK_CORE_FORBIDDEN_DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const

export function scanWorkCoreIsolation(rootDir: string): WorkCoreIsolationResult {
  const workCoreDir = resolve(rootDir, 'packages', 'work-core')
  if (!existsSync(workCoreDir)) {
    return {
      present: false,
      scannedFiles: 0,
      manifestViolations: [],
      importViolations: [],
    }
  }

  const manifestViolations: WorkCoreManifestViolation[] = []
  const importViolations: ForbiddenImportViolation[] = []
  let scannedFiles = 0

  const manifestPath = join(workCoreDir, 'package.json')
  const relManifest = 'packages/work-core/package.json'
  if (!existsSync(manifestPath)) {
    manifestViolations.push({
      file: relManifest,
      field: 'package.json',
      message: 'missing packages/work-core/package.json',
    })
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      manifestViolations.push({
        file: relManifest,
        field: 'package.json',
        message: 'invalid JSON in packages/work-core/package.json',
      })
      parsed = null
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const manifest = parsed as Record<string, unknown>
      for (const field of WORK_CORE_FORBIDDEN_DEP_FIELDS) {
        const raw = manifest[field]
        if (raw === undefined) continue
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          manifestViolations.push({
            file: relManifest,
            field,
            message: `${field} must be an empty object or omitted`,
          })
          continue
        }
        const deps = Object.keys(raw as Record<string, unknown>)
        if (deps.length > 0) {
          manifestViolations.push({
            file: relManifest,
            field,
            message: `${field} must be empty (found: ${deps.join(', ')})`,
          })
        }
      }
      if (Object.hasOwn(manifest, 'bin') && manifest.bin !== undefined) {
        manifestViolations.push({
          file: relManifest,
          field: 'bin',
          message: 'standalone "bin" field is forbidden (expose CLI exclusively via `metis work`)',
        })
      }
    } else if (parsed !== null) {
      manifestViolations.push({
        file: relManifest,
        field: 'package.json',
        message: 'package.json root must be a JSON object',
      })
    }
  }

  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        walk(join(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name))) continue
      const fullPath = join(dir, entry.name)
      scannedFiles += 1
      const relFile = relative(rootDir, fullPath).replaceAll('\\', '/')
      const source = readFileSync(fullPath, 'utf8')
      importViolations.push(...findWorkCoreImportViolationsInSource(source, relFile))
    }
  }

  walk(workCoreDir)

  return {
    present: true,
    scannedFiles,
    manifestViolations,
    importViolations,
  }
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

  // 5. Enforce ADR 0012: packages/work-core zero-dependency & host-isolation boundary
  const workCoreScan = scanWorkCoreIsolation(root)
  for (const v of workCoreScan.manifestViolations) {
    errors.push(`${v.file}: ${v.message} (ADR 0012: packages/work-core zero-dependency kernel boundary)`)
  }
  for (const v of workCoreScan.importViolations) {
    errors.push(
      `${v.file}:${v.line}: forbidden import "${v.specifier}" (ADR 0012: packages/work-core may only import relative in-package modules or node:*)`,
    )
  }

  if (errors.length > 0) {
    console.error('[verify:contract] FAILED:')
    for (const err of errors) console.error(`  - ${err}`)
    process.exit(1)
  }

  const workCoreSummary = workCoreScan.present ? `, ${workCoreScan.scannedFiles} work-core files isolated` : ''
  console.log(
    `[verify:contract] OK (DSH baseline ${DSH_TARGET_VERSION}, Electron ${ELECTRON_TARGET_VERSION}, ${DSH_UPSTREAM_CONTRACT.packages.length} upstream contracts, ${allBundles.size} profile bundles, ${importScan.scannedFiles} source files clean${workCoreSummary})`,
  )
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectRun) {
  runContractVerification()
}
