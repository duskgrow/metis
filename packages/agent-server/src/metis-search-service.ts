import { spawn } from 'node:child_process'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_GLOBAL_PERMISSION_BASELINE, matchGlobPath } from '@metis/protocol'
import { expandHostCwd } from './host-runtime-env.ts'
import type { ProjectEnvResolution } from './project-env-resolver.ts'

export const MAX_SEARCH_JSON_BYTES = Math.floor(8.5 * 1024) // 8,704 B (strict <= 8.5 KiB)
export const DEFAULT_SEARCH_FILES_MAX_RESULTS = 50
export const MAX_SEARCH_FILES_MAX_RESULTS = 200
export const DEFAULT_SEARCH_CONTENT_MAX_RESULTS = 50
export const MAX_SEARCH_CONTENT_MAX_RESULTS = 100
export const MAX_SEARCH_LINE_CHARS = 240
export const MAX_NODE_SCAN_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB
export const DEFAULT_RG_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_RG_STDOUT_BYTES = 8 * 1024 * 1024 // 8 MiB
export const DEFAULT_MAX_NODE_SCAN_FILES = 50_000
const MAX_NODE_REGEX_LENGTH = 2048

const BINARY_SNIFF_BYTES = 8_192

const EXCLUDED_SEGMENT_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.ssh',
  '.gnupg',
])

const EXCLUDED_SECRET_BASENAMES: ReadonlySet<string> = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
])

const ALLOWED_ENV_TEMPLATE_BASENAMES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
])

const EXCLUDED_SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks'] as const

const EXCLUDED_SECRET_SUBSTRINGS = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as const

const EXTRA_SECRET_PATH_GLOBS = [
  '**/.aws/credentials',
  '**/.aws/config',
  '**/.docker/config.json',
  '**/.kube/config',
  '**/.gnupg/**',
] as const

const BASELINE_FS_READ_DENY_RULES = DEFAULT_GLOBAL_PERMISSION_BASELINE.rules.filter(
  (rule) =>
    rule.capability === 'fs.read' &&
    rule.effect === 'deny' &&
    rule.match?.paths &&
    rule.match.paths.length > 0,
)

/**
 * Negative `--iglob` patterns passed to ripgrep AFTER any user-provided `--glob`
 * so ripgrep's last-match-wins evaluation avoids scanning `.git`, `node_modules`,
 * and common secret files off disk while leaving `.env.example`/`.env.sample`/
 * `.env.template` searchable. Every returned path is still post-filtered through
 * `isExcludedSecretPath(...)` so custom `.env.*` secret files never leak.
 */
const RG_SECRET_EXCLUDE_GLOBS = [
  '!.git',
  '!.git/**',
  '!**/.git',
  '!**/.git/**',
  '!node_modules',
  '!node_modules/**',
  '!**/node_modules',
  '!**/node_modules/**',
  '!.ssh',
  '!.ssh/**',
  '!**/.ssh',
  '!**/.ssh/**',
  '!.gnupg',
  '!.gnupg/**',
  '!**/.gnupg',
  '!**/.gnupg/**',
  '!.env',
  '!**/.env',
  '!.env.local',
  '!**/.env.local',
  '!.env.development*',
  '!**/.env.development*',
  '!.env.production*',
  '!**/.env.production*',
  '!.env.staging*',
  '!**/.env.staging*',
  '!.env.test*',
  '!**/.env.test*',
  '!.env.secret*',
  '!**/.env.secret*',
  '!.env.private*',
  '!**/.env.private*',
  '!.env.*.local',
  '!**/.env.*.local',
  '!*.pem',
  '!**/*.pem',
  '!*.key',
  '!**/*.key',
  '!*.p12',
  '!**/*.p12',
  '!*.pfx',
  '!**/*.pfx',
  '!*.jks',
  '!**/*.jks',
  '!*id_rsa*',
  '!**/*id_rsa*',
  '!*id_ed25519*',
  '!**/*id_ed25519*',
  '!*id_ecdsa*',
  '!**/*id_ecdsa*',
  '!*id_dsa*',
  '!**/*id_dsa*',
  '!.aws/credentials',
  '!**/.aws/credentials',
  '!.aws/config',
  '!**/.aws/config',
  '!.npmrc',
  '!**/.npmrc',
  '!.pypirc',
  '!**/.pypirc',
  '!.netrc',
  '!**/.netrc',
  '!.htpasswd',
  '!**/.htpasswd',
  '!.docker/config.json',
  '!**/.docker/config.json',
  '!.kube/config',
  '!**/.kube/config',
] as const

const RG_SECRET_EXCLUDE_ARGS: readonly string[] = RG_SECRET_EXCLUDE_GLOBS.flatMap((glob) => [
  '--iglob',
  glob,
])

export type MetisSearchServiceErrorCode =
  | 'INVALID_INPUT'
  | 'CWD_NOT_FOUND'
  | 'PATH_NOT_FOUND'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'SEARCH_TIMEOUT'

export class MetisSearchServiceError extends Error {
  readonly code: MetisSearchServiceErrorCode

  constructor(code: MetisSearchServiceErrorCode, message: string) {
    super(message)
    this.name = 'MetisSearchServiceError'
    this.code = code
  }
}

export interface MetisSearchEnvResolverLike {
  resolveProjectEnv(options: {
    readonly cwd: string
    readonly baseEnv?: NodeJS.ProcessEnv
  }): Promise<Pick<ProjectEnvResolution, 'env'>>
}

export interface MetisSearchServiceOptions {
  readonly envResolver?: MetisSearchEnvResolverLike
  readonly baseHostEnv?: NodeJS.ProcessEnv
  readonly rgBinaryPath?: string
  readonly forceEngine?: 'auto' | 'rg' | 'node'
  readonly maxJsonBytes?: number
  readonly rgTimeoutMs?: number
  readonly maxRgStdoutBytes?: number
  readonly maxNodeScanFiles?: number
  readonly homeDir?: string
}

export interface MetisSearchFilesInput {
  readonly cwd: string
  readonly pattern: string
  readonly path?: string
  readonly maxResults?: number
}

export interface MetisSearchFilesResult {
  readonly query: string
  readonly scope: string
  readonly engine: 'rg' | 'node'
  readonly totalMatches: number
  readonly truncated: boolean
  readonly files: readonly string[]
}

export interface MetisSearchContentInput {
  readonly cwd: string
  readonly query: string
  readonly path?: string
  readonly glob?: string
  readonly isRegex?: boolean
  readonly caseSensitive?: boolean
  readonly maxResults?: number
}

export interface MetisSearchContentMatch {
  readonly line: number
  readonly column?: number
  readonly text: string
}

export interface MetisSearchContentGroup {
  readonly path: string
  readonly matches: readonly MetisSearchContentMatch[]
}

export interface MetisSearchContentResult {
  readonly query: string
  readonly scope: string
  readonly engine: 'rg' | 'node'
  readonly totalMatches: number
  readonly truncated: boolean
  readonly groups: readonly MetisSearchContentGroup[]
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPathEqualOrInside(canonicalRoot: string, canonicalTarget: string): boolean {
  const rootCmp = normalizePathForCompare(canonicalRoot)
  const targetCmp = normalizePathForCompare(canonicalTarget)
  if (rootCmp === targetCmp) return true
  const rel = relative(rootCmp, targetCmp)
  if (!rel) return true
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  ) {
    return false
  }
  return true
}

function toPosixRelPath(rootPath: string, targetPath: string): string {
  const rel = relative(rootPath, targetPath)
  if (!rel || rel === '.') return ''
  return rel.split(sep).join('/')
}

/**
 * Check whether a workspace-relative path must be strictly excluded from search
 * results (`.git`, `node_modules`, Global Permission Baseline secret globs, and
 * explicit credential/key basenames).
 */
export function isExcludedSecretPath(rawRelPath: string, homeDir?: string): boolean {
  const normalized = rawRelPath
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
  if (normalized.length === 0) return false

  const segments = normalized.split('/')
  for (const seg of segments) {
    if (EXCLUDED_SEGMENT_NAMES.has(seg.toLowerCase())) {
      return true
    }
  }

  const base = (segments[segments.length - 1] ?? '').toLowerCase()
  if (EXCLUDED_SECRET_BASENAMES.has(base)) {
    return true
  }
  if (base.startsWith('.env.') && !ALLOWED_ENV_TEMPLATE_BASENAMES.has(base)) {
    return true
  }
  for (const ext of EXCLUDED_SECRET_EXTENSIONS) {
    if (base.endsWith(ext)) return true
  }
  for (const needle of EXCLUDED_SECRET_SUBSTRINGS) {
    if (base.includes(needle)) return true
  }

  for (const glob of EXTRA_SECRET_PATH_GLOBS) {
    if (matchGlobPath(glob, normalized, { caseInsensitive: true, homeDir })) {
      return true
    }
  }

  for (const rule of BASELINE_FS_READ_DENY_RULES) {
    const paths = rule.match?.paths
    if (!paths) continue
    const matched = paths.some((pattern) =>
      matchGlobPath(pattern, normalized, { caseInsensitive: true, homeDir }),
    )
    if (!matched) continue
    const excludePaths = rule.match?.excludePaths
    const exempted =
      excludePaths?.some((pattern) =>
        matchGlobPath(pattern, normalized, { caseInsensitive: true, homeDir }),
      ) ?? false
    if (!exempted) return true
  }

  return false
}

function matchesFilePattern(relPath: string, scopeRelPath: string, rawPattern: string): boolean {
  const trimmed = rawPattern.trim().replace(/\\/g, '/')
  if (trimmed.length === 0 || trimmed === '*' || trimmed === '**') {
    return true
  }

  const caseInsensitive = trimmed === trimmed.toLowerCase()
  const hasGlobMeta = trimmed.includes('*') || trimmed.includes('?')

  if (hasGlobMeta) {
    if (!trimmed.includes('/')) {
      return matchGlobPath(`**/${trimmed}`, relPath, { caseInsensitive })
    }
    if (matchGlobPath(trimmed, relPath, { caseInsensitive })) {
      return true
    }
    if (scopeRelPath && scopeRelPath !== relPath) {
      return matchGlobPath(trimmed, scopeRelPath, { caseInsensitive })
    }
    return false
  }

  if (caseInsensitive) {
    return relPath.toLowerCase().includes(trimmed)
  }
  return relPath.includes(trimmed)
}

function matchesContentGlob(relPath: string, scopeRelPath: string, rawGlob: string): boolean {
  const trimmed = rawGlob.trim().replace(/\\/g, '/')
  if (trimmed.length === 0) return true
  const caseInsensitive = process.platform === 'win32'
  if (!trimmed.includes('/')) {
    return matchGlobPath(`**/${trimmed}`, relPath, { caseInsensitive })
  }
  return (
    matchGlobPath(trimmed, relPath, { caseInsensitive }) ||
    (scopeRelPath.length > 0 && matchGlobPath(trimmed, scopeRelPath, { caseInsensitive }))
  )
}

function truncateSearchLine(line: string): string {
  const cleaned = line.replace(/\r?\n$/, '')
  if (cleaned.length <= MAX_SEARCH_LINE_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_SEARCH_LINE_CHARS - 1)}…`
}

interface ParsedQuantifier {
  readonly min: number
  readonly max: number
  readonly endIndex: number
}

function readRegexQuantifier(pattern: string, start: number): ParsedQuantifier | undefined {
  const ch = pattern[start]
  if (ch === '*') {
    const lazy = pattern[start + 1] === '?' ? 1 : 0
    return { min: 0, max: Number.POSITIVE_INFINITY, endIndex: start + lazy }
  }
  if (ch === '+') {
    const lazy = pattern[start + 1] === '?' ? 1 : 0
    return { min: 1, max: Number.POSITIVE_INFINITY, endIndex: start + lazy }
  }
  if (ch === '?') {
    const lazy = pattern[start + 1] === '?' ? 1 : 0
    return { min: 0, max: 1, endIndex: start + lazy }
  }
  if (ch === '{') {
    const closeIdx = pattern.indexOf('}', start + 1)
    if (closeIdx === -1) return undefined
    const body = pattern.slice(start + 1, closeIdx)
    const match = /^(\d+)(?:,(\d*))?$/.exec(body)
    if (!match) return undefined
    const min = Number.parseInt(match[1]!, 10)
    const max =
      match[2] === undefined
        ? min
        : match[2].length === 0
          ? Number.POSITIVE_INFINITY
          : Number.parseInt(match[2], 10)
    const lazy = pattern[closeIdx + 1] === '?' ? 1 : 0
    return { min, max, endIndex: closeIdx + lazy }
  }
  return undefined
}

/**
 * Static safety check against catastrophic backtracking (ReDoS) when compiling
 * user-provided regexes for the pure-Node RegExp fallback engine.
 */
function hasUnsafeNodeRegexBacktracking(pattern: string): boolean {
  if (pattern.length > MAX_NODE_REGEX_LENGTH) return true

  interface GroupFrame {
    hasRepeatQuantifier: boolean
    hasOptionalQuantifier: boolean
    hasAlternation: boolean
  }

  const stack: GroupFrame[] = []
  let inCharClass = false

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false
      }
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') {
      stack.push({
        hasRepeatQuantifier: false,
        hasOptionalQuantifier: false,
        hasAlternation: false,
      })
      // Skip non-capturing / lookaround / named-group header tokens so '?' is not treated as a quantifier.
      if (pattern[i + 1] === '?') {
        const next2 = pattern[i + 2]
        if (next2 === ':' || next2 === '=' || next2 === '!') {
          i += 2
        } else if (next2 === '<') {
          const next3 = pattern[i + 3]
          if (next3 === '=' || next3 === '!') {
            i += 3
          } else {
            const nameEnd = pattern.indexOf('>', i + 3)
            if (nameEnd !== -1) {
              i = nameEnd
            }
          }
        }
      }
      continue
    }
    if (ch === '|') {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasAlternation = true
      }
      continue
    }
    if (ch === ')') {
      const group = stack.pop()
      if (!group) continue
      const q = i + 1 < pattern.length ? readRegexQuantifier(pattern, i + 1) : undefined
      if (q) {
        i = q.endIndex
        const isRepeating = q.max >= 2
        if (isRepeating && group.hasRepeatQuantifier) {
          return true
        }
        if (group.hasOptionalQuantifier && q.max >= 10) {
          return true
        }
        if (group.hasAlternation && q.max >= 10) {
          return true
        }
      }
      const parent = stack[stack.length - 1]
      if (parent) {
        if (group.hasRepeatQuantifier || (q !== undefined && q.max >= 2)) {
          parent.hasRepeatQuantifier = true
        }
        if (group.hasOptionalQuantifier || (q !== undefined && q.min === 0 && q.max === 1)) {
          parent.hasOptionalQuantifier = true
        }
      }
      continue
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      const q = readRegexQuantifier(pattern, i)
      if (!q) continue
      i = q.endIndex
      const current = stack[stack.length - 1]
      if (current) {
        if (q.max >= 2) {
          current.hasRepeatQuantifier = true
        } else if (q.min === 0 && q.max === 1) {
          current.hasOptionalQuantifier = true
        }
      }
    }
  }

  return false
}

function compileSafeNodeRegex(pattern: string, caseSensitive: boolean): RegExp {
  if (hasUnsafeNodeRegexBacktracking(pattern)) {
    throw new MetisSearchServiceError(
      'INVALID_INPUT',
      'Unsafe regex pattern with nested or catastrophic backtracking quantifiers is rejected in Node fallback mode',
    )
  }
  try {
    return new RegExp(pattern, caseSensitive ? '' : 'i')
  } catch (err) {
    throw new MetisSearchServiceError(
      'INVALID_INPUT',
      `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

interface ResolvedSearchTarget {
  readonly realCwd: string
  readonly realTarget: string
  readonly scope: string
  readonly isFile: boolean
  readonly excluded: boolean
}

interface RgSpawnOutcome {
  readonly available: boolean
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly scanTruncated: boolean
}

function runRgProcess(
  binaryPath: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly maxStdoutBytes: number
  },
): Promise<RgSpawnOutcome> {
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binaryPath, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EACCES') {
        resolvePromise({
          available: false,
          stdout: '',
          stderr: '',
          exitCode: null,
          timedOut: false,
          scanTruncated: false,
        })
        return
      }
      resolvePromise({
        available: true,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 2,
        timedOut: false,
        scanTruncated: false,
      })
      return
    }

    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrText = ''
    let settled = false
    let timedOut = false
    let cappedKill = false

    const finish = (outcome: RgSpawnOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(outcome)
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore already exited process.
      }
    }, options.timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < options.maxStdoutBytes) {
        const remaining = options.maxStdoutBytes - stdoutBytes
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        stdoutChunks.push(slice)
        stdoutBytes += slice.length
      }
      if (stdoutBytes >= options.maxStdoutBytes && !cappedKill) {
        cappedKill = true
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore already exited process.
        }
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderrText.length < 16 * 1024) {
        stderrText += chunk
      }
    })

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EACCES') {
        finish({
          available: false,
          stdout: '',
          stderr: '',
          exitCode: null,
          timedOut: false,
          scanTruncated: false,
        })
        return
      }
      finish({
        available: true,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: err.message,
        exitCode: 2,
        timedOut: false,
        scanTruncated: cappedKill,
      })
    })

    child.on('close', (code) => {
      finish({
        available: true,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: stderrText,
        exitCode: cappedKill && code === null ? 0 : code,
        timedOut,
        scanTruncated: cappedKill,
      })
    })
  })
}

function packFilesWithinBudget(params: {
  readonly query: string
  readonly scope: string
  readonly engine: 'rg' | 'node'
  readonly matchedFiles: readonly string[]
  readonly maxResults: number
  readonly maxJsonBytes: number
  readonly scanTruncated: boolean
}): MetisSearchFilesResult {
  const { query, scope, engine, matchedFiles, maxResults, maxJsonBytes, scanTruncated } = params
  const totalMatches = matchedFiles.length
  const files: string[] = []
  let truncated = scanTruncated

  for (const file of matchedFiles) {
    if (files.length >= maxResults) {
      truncated = true
      break
    }
    files.push(file)
    const candidate: MetisSearchFilesResult = {
      query,
      scope,
      engine,
      totalMatches,
      truncated: truncated || files.length < totalMatches,
      files,
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxJsonBytes) {
      files.pop()
      truncated = true
      break
    }
  }

  if (files.length < totalMatches) {
    truncated = true
  }

  let result: MetisSearchFilesResult = {
    query,
    scope,
    engine,
    totalMatches,
    truncated,
    files,
  }

  while (files.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > maxJsonBytes) {
    files.pop()
    result = {
      query,
      scope,
      engine,
      totalMatches,
      truncated: true,
      files,
    }
  }

  return result
}

function packContentGroupsWithinBudget(params: {
  readonly query: string
  readonly scope: string
  readonly engine: 'rg' | 'node'
  readonly rawGroups: readonly MetisSearchContentGroup[]
  readonly totalMatches: number
  readonly maxResults: number
  readonly maxJsonBytes: number
  readonly scanTruncated: boolean
}): MetisSearchContentResult {
  const { query, scope, engine, rawGroups, totalMatches, maxResults, maxJsonBytes, scanTruncated } =
    params

  const groups: Array<{ readonly path: string; readonly matches: MetisSearchContentMatch[] }> = []
  let includedMatches = 0
  let truncated = scanTruncated

  outer: for (const rawGroup of rawGroups) {
    if (rawGroup.matches.length === 0) continue
    const groupEntry = { path: rawGroup.path, matches: [] as MetisSearchContentMatch[] }
    groups.push(groupEntry)

    for (const match of rawGroup.matches) {
      if (includedMatches >= maxResults) {
        truncated = true
        break outer
      }
      groupEntry.matches.push(match)
      includedMatches += 1
      const candidate: MetisSearchContentResult = {
        query,
        scope,
        engine,
        totalMatches,
        truncated: truncated || includedMatches < totalMatches,
        groups,
      }
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxJsonBytes) {
        groupEntry.matches.pop()
        includedMatches -= 1
        truncated = true
        break outer
      }
    }
  }

  // Drop any empty trailing group left after breaking on budget.
  while (groups.length > 0 && groups[groups.length - 1]!.matches.length === 0) {
    groups.pop()
  }

  if (includedMatches < totalMatches) {
    truncated = true
  }

  let result: MetisSearchContentResult = {
    query,
    scope,
    engine,
    totalMatches,
    truncated,
    groups,
  }

  while (groups.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > maxJsonBytes) {
    const lastGroup = groups[groups.length - 1]!
    if (lastGroup.matches.length > 1) {
      lastGroup.matches.pop()
    } else {
      groups.pop()
    }
    result = {
      query,
      scope,
      engine,
      totalMatches,
      truncated: true,
      groups,
    }
  }

  return result
}

/**
 * Host-side, read-only, workspace-confined search service supporting `searchFiles`
 * and `searchContent` with automatic ripgrep (`rg`) acceleration, pure-Node
 * fallback, strict secret path exclusion, symlink-escape rejection, and a hard
 * `<= 8.5 KiB` serialized JSON payload budget.
 */
export class MetisSearchService {
  private readonly envResolver?: MetisSearchEnvResolverLike
  private readonly baseHostEnv: NodeJS.ProcessEnv
  private readonly rgBinaryPath: string
  private readonly forceEngine: 'auto' | 'rg' | 'node'
  private readonly maxJsonBytes: number
  private readonly rgTimeoutMs: number
  private readonly maxRgStdoutBytes: number
  private readonly maxNodeScanFiles: number
  private readonly homeDir?: string

  constructor(options: MetisSearchServiceOptions = {}) {
    this.envResolver = options.envResolver
    this.baseHostEnv = options.baseHostEnv ?? process.env
    this.rgBinaryPath = options.rgBinaryPath ?? (process.platform === 'win32' ? 'rg.exe' : 'rg')
    this.forceEngine = options.forceEngine ?? 'auto'
    this.maxJsonBytes = Math.max(
      1024,
      Math.min(MAX_SEARCH_JSON_BYTES, options.maxJsonBytes ?? MAX_SEARCH_JSON_BYTES),
    )
    this.rgTimeoutMs = Math.max(500, options.rgTimeoutMs ?? DEFAULT_RG_TIMEOUT_MS)
    this.maxRgStdoutBytes = Math.max(
      128,
      options.maxRgStdoutBytes ?? DEFAULT_MAX_RG_STDOUT_BYTES,
    )
    this.maxNodeScanFiles = Math.max(100, options.maxNodeScanFiles ?? DEFAULT_MAX_NODE_SCAN_FILES)
    this.homeDir = options.homeDir
  }

  private async resolveToolEnv(realCwd: string): Promise<NodeJS.ProcessEnv> {
    if (!this.envResolver) {
      const copy = { ...this.baseHostEnv }
      delete copy.DIRENV_DIFF
      return copy
    }
    try {
      const resolved = await this.envResolver.resolveProjectEnv({
        cwd: realCwd,
        baseEnv: this.baseHostEnv,
      })
      const copy = { ...resolved.env }
      delete copy.DIRENV_DIFF
      return copy
    } catch {
      const copy = { ...this.baseHostEnv }
      delete copy.DIRENV_DIFF
      return copy
    }
  }

  private async resolveSearchTarget(
    rawCwdInput: string,
    rawSubPath?: string,
  ): Promise<ResolvedSearchTarget> {
    const expandedCwd = expandHostCwd(rawCwdInput || '', this.baseHostEnv)
    if (!expandedCwd || expandedCwd.includes('\0')) {
      throw new MetisSearchServiceError('INVALID_INPUT', 'Invalid or missing cwd')
    }
    const resolvedCwd = resolve(expandedCwd)
    let cwdStat
    try {
      cwdStat = await stat(resolvedCwd)
    } catch {
      throw new MetisSearchServiceError('CWD_NOT_FOUND', `Workspace cwd not found: ${resolvedCwd}`)
    }
    if (!cwdStat.isDirectory()) {
      throw new MetisSearchServiceError('CWD_NOT_FOUND', `Workspace cwd is not a directory: ${resolvedCwd}`)
    }

    const realCwd = await realpath(resolvedCwd)
    const subPath = rawSubPath?.trim() ?? '.'
    if (subPath.includes('\0')) {
      throw new MetisSearchServiceError('INVALID_INPUT', 'Search path must not contain null bytes')
    }

    const candidateTarget = resolve(realCwd, subPath || '.')
    if (!isPathEqualOrInside(realCwd, candidateTarget)) {
      throw new MetisSearchServiceError(
        'PATH_OUTSIDE_WORKSPACE',
        `Search path escapes workspace root: ${subPath}`,
      )
    }

    let realTarget: string
    let targetStat
    try {
      realTarget = await realpath(candidateTarget)
      targetStat = await stat(realTarget)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new MetisSearchServiceError('PATH_NOT_FOUND', `Search path not found: ${subPath}`)
      }
      throw err
    }

    if (!isPathEqualOrInside(realCwd, realTarget)) {
      throw new MetisSearchServiceError(
        'PATH_OUTSIDE_WORKSPACE',
        `Resolved search path escapes workspace root: ${subPath}`,
      )
    }

    const relScope = toPosixRelPath(realCwd, realTarget)
    const excluded = relScope.length > 0 && isExcludedSecretPath(relScope, this.homeDir)
    return {
      realCwd,
      realTarget,
      scope: relScope || '.',
      isFile: targetStat.isFile(),
      excluded,
    }
  }

  private async walkWorkspaceFilesNode(
    target: ResolvedSearchTarget,
  ): Promise<{ readonly files: readonly string[]; readonly truncated: boolean }> {
    if (target.excluded) {
      return { files: [], truncated: false }
    }
    if (target.isFile) {
      const relPath = toPosixRelPath(target.realCwd, target.realTarget)
      if (!relPath || isExcludedSecretPath(relPath, this.homeDir)) {
        return { files: [], truncated: false }
      }
      return { files: [relPath], truncated: false }
    }

    const files: string[] = []
    const visitedDirs = new Set<string>([normalizePathForCompare(target.realTarget)])
    const queue: Array<{ readonly dir: string; readonly relPrefix: string }> = [
      {
        dir: target.realTarget,
        relPrefix: target.scope === '.' ? '' : target.scope,
      },
    ]
    let head = 0
    let scanned = 0
    let truncated = false

    while (head < queue.length) {
      const current = queue[head]!
      head += 1

      let entries
      try {
        entries = await readdir(current.dir, { withFileTypes: true })
      } catch {
        continue
      }

      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

      for (const entry of entries) {
        const name = entry.name
        const relPath = current.relPrefix ? `${current.relPrefix}/${name}` : name
        if (isExcludedSecretPath(relPath, this.homeDir)) {
          continue
        }

        const fullPath = join(current.dir, name)

        if (entry.isSymbolicLink()) {
          // Only follow symlinks that strictly remain inside `realCwd` and are not secret paths.
          let realEntryPath: string
          try {
            realEntryPath = await realpath(fullPath)
          } catch {
            continue
          }
          if (!isPathEqualOrInside(target.realCwd, realEntryPath)) {
            continue
          }
          const realRel = toPosixRelPath(target.realCwd, realEntryPath)
          if (!realRel || isExcludedSecretPath(realRel, this.homeDir)) {
            continue
          }
          let linkStat
          try {
            linkStat = await stat(realEntryPath)
          } catch {
            continue
          }
          if (linkStat.isDirectory()) {
            const normDir = normalizePathForCompare(realEntryPath)
            if (!visitedDirs.has(normDir)) {
              visitedDirs.add(normDir)
              queue.push({ dir: realEntryPath, relPrefix: relPath })
            }
          } else if (linkStat.isFile()) {
            scanned += 1
            if (scanned > this.maxNodeScanFiles) {
              truncated = true
              break
            }
            files.push(relPath)
          }
          continue
        }

        if (entry.isDirectory()) {
          const normDir = normalizePathForCompare(fullPath)
          if (!visitedDirs.has(normDir)) {
            visitedDirs.add(normDir)
            queue.push({ dir: fullPath, relPrefix: relPath })
          }
        } else if (entry.isFile()) {
          scanned += 1
          if (scanned > this.maxNodeScanFiles) {
            truncated = true
            break
          }
          files.push(relPath)
        }
      }

      if (truncated) break
    }

    return { files, truncated }
  }

  /**
   * Search workspace files by glob or substring pattern, strictly excluding
   * `.git`, `node_modules`, secret files, and paths outside `cwd`.
   */
  async searchFiles(input: MetisSearchFilesInput): Promise<MetisSearchFilesResult> {
    if (typeof input.pattern !== 'string') {
      throw new MetisSearchServiceError('INVALID_INPUT', 'pattern must be a string')
    }
    const maxResults = clampInt(
      input.maxResults ?? DEFAULT_SEARCH_FILES_MAX_RESULTS,
      1,
      MAX_SEARCH_FILES_MAX_RESULTS,
    )
    const target = await this.resolveSearchTarget(input.cwd, input.path)

    if (target.excluded) {
      return {
        query: input.pattern,
        scope: target.scope,
        engine: this.forceEngine === 'node' ? 'node' : 'rg',
        totalMatches: 0,
        truncated: false,
        files: [],
      }
    }

    if (target.isFile) {
      const relPath = toPosixRelPath(target.realCwd, target.realTarget)
      const matched =
        relPath.length > 0 &&
        !isExcludedSecretPath(relPath, this.homeDir) &&
        matchesFilePattern(relPath, relPath, input.pattern)
      return packFilesWithinBudget({
        query: input.pattern,
        scope: target.scope,
        engine: this.forceEngine === 'node' ? 'node' : 'rg',
        matchedFiles: matched ? [relPath] : [],
        maxResults,
        maxJsonBytes: this.maxJsonBytes,
        scanTruncated: false,
      })
    }

    if (this.forceEngine !== 'node') {
      const env = await this.resolveToolEnv(target.realCwd)
      const rgOutcome = await runRgProcess(
        this.rgBinaryPath,
        ['--files', '--hidden', '--color', 'never', ...RG_SECRET_EXCLUDE_ARGS],
        {
          cwd: target.realTarget,
          env,
          timeoutMs: this.rgTimeoutMs,
          maxStdoutBytes: this.maxRgStdoutBytes,
        },
      )

      if (rgOutcome.timedOut) {
        throw new MetisSearchServiceError(
          'SEARCH_TIMEOUT',
          `searchFiles timed out after ${this.rgTimeoutMs}ms`,
        )
      }

      if (rgOutcome.available) {
        const prefix = target.scope === '.' ? '' : target.scope
        const matched: string[] = []
        const lines = rgOutcome.stdout.split(/\r?\n/)
        // Drop any trailing partial path if stdout was hard-capped mid-line so a
        // truncated secret filename can never slip past `isExcludedSecretPath`.
        if (rgOutcome.scanTruncated && !rgOutcome.stdout.endsWith('\n')) {
          lines.pop()
        }

        for (const rawLine of lines) {
          const cleaned = rawLine.trim().replace(/\\/g, '/').replace(/^\.\//, '')
          if (!cleaned) continue
          const relPath = prefix ? `${prefix}/${cleaned}` : cleaned
          if (isExcludedSecretPath(relPath, this.homeDir)) continue
          const candidateFull = resolve(target.realCwd, relPath)
          if (!isPathEqualOrInside(target.realCwd, candidateFull)) continue
          if (!matchesFilePattern(relPath, cleaned, input.pattern)) continue
          matched.push(relPath)
        }

        matched.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        return packFilesWithinBudget({
          query: input.pattern,
          scope: target.scope,
          engine: 'rg',
          matchedFiles: matched,
          maxResults,
          maxJsonBytes: this.maxJsonBytes,
          scanTruncated: rgOutcome.scanTruncated,
        })
      }
    }

    const walked = await this.walkWorkspaceFilesNode(target)
    const prefixWithSlash = target.scope === '.' ? '' : `${target.scope}/`
    const matched: string[] = []
    for (const relPath of walked.files) {
      if (isExcludedSecretPath(relPath, this.homeDir)) continue
      const scopeRel =
        prefixWithSlash && relPath.startsWith(prefixWithSlash)
          ? relPath.slice(prefixWithSlash.length)
          : relPath
      if (!matchesFilePattern(relPath, scopeRel, input.pattern)) continue
      matched.push(relPath)
    }
    matched.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    return packFilesWithinBudget({
      query: input.pattern,
      scope: target.scope,
      engine: 'node',
      matchedFiles: matched,
      maxResults,
      maxJsonBytes: this.maxJsonBytes,
      scanTruncated: walked.truncated,
    })
  }

  /**
   * Search file contents within workspace boundaries using ripgrep (`rg --json`)
   * with automatic pure-Node fallback, strict secret exclusion, and `<= 8.5 KiB` cap.
   */
  async searchContent(input: MetisSearchContentInput): Promise<MetisSearchContentResult> {
    if (typeof input.query !== 'string' || input.query.length === 0 || input.query.includes('\0')) {
      throw new MetisSearchServiceError('INVALID_INPUT', 'query must be a non-empty string')
    }
    const isRegex = input.isRegex === true
    const caseSensitive = input.caseSensitive === true
    const maxResults = clampInt(
      input.maxResults ?? DEFAULT_SEARCH_CONTENT_MAX_RESULTS,
      1,
      MAX_SEARCH_CONTENT_MAX_RESULTS,
    )

    const target = await this.resolveSearchTarget(input.cwd, input.path)
    if (target.excluded) {
      return {
        query: input.query,
        scope: target.scope,
        engine: this.forceEngine === 'node' ? 'node' : 'rg',
        totalMatches: 0,
        truncated: false,
        groups: [],
      }
    }

    if (this.forceEngine !== 'node') {
      const env = await this.resolveToolEnv(target.realCwd)
      const userGlobArgs =
        input.glob && input.glob.trim().length > 0 ? ['--glob', input.glob.trim()] : []
      const rgArgs = [
        '--json',
        '--hidden',
        '--color',
        'never',
        '--max-columns',
        String(MAX_SEARCH_LINE_CHARS),
        '--max-columns-preview',
        ...(!isRegex ? ['--fixed-strings'] : []),
        ...(caseSensitive ? ['--case-sensitive'] : ['--ignore-case']),
        // User glob FIRST, secret exclusions AFTER so last-match-wins always blocks secrets.
        ...userGlobArgs,
        ...RG_SECRET_EXCLUDE_ARGS,
        '--',
        input.query,
        ...(target.isFile ? [target.realTarget] : ['.']),
      ]

      const rgOutcome = await runRgProcess(this.rgBinaryPath, rgArgs, {
        cwd: target.isFile ? target.realCwd : target.realTarget,
        env,
        timeoutMs: this.rgTimeoutMs,
        maxStdoutBytes: this.maxRgStdoutBytes,
      })

      if (rgOutcome.timedOut) {
        throw new MetisSearchServiceError(
          'SEARCH_TIMEOUT',
          `searchContent timed out after ${this.rgTimeoutMs}ms`,
        )
      }

      if (rgOutcome.available) {
        if (
          rgOutcome.exitCode === 2 &&
          rgOutcome.stdout.trim().length === 0 &&
          /regex parse error|error parsing regex/i.test(rgOutcome.stderr)
        ) {
          throw new MetisSearchServiceError(
            'INVALID_INPUT',
            `Invalid regex pattern: ${rgOutcome.stderr.trim()}`,
          )
        }

        const byFile = new Map<string, MetisSearchContentMatch[]>()
        const prefix = target.isFile || target.scope === '.' ? '' : target.scope
        let totalMatches = 0

        const lines = rgOutcome.stdout.split(/\r?\n/)
        if (rgOutcome.scanTruncated && !rgOutcome.stdout.endsWith('\n')) {
          lines.pop()
        }

        for (const rawLine of lines) {
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(trimmed)
          } catch {
            continue
          }
          if (!parsed || typeof parsed !== 'object') continue
          const rec = parsed as Record<string, unknown>
          if (rec.type !== 'match' || !rec.data || typeof rec.data !== 'object') continue
          const data = rec.data as Record<string, unknown>
          const pathObj = data.path as Record<string, unknown> | undefined
          const rawMatchPath =
            typeof pathObj?.text === 'string'
              ? pathObj.text
              : typeof pathObj?.bytes === 'string'
                ? Buffer.from(pathObj.bytes, 'base64').toString('utf8')
                : undefined
          if (!rawMatchPath) continue

          let relPath: string
          if (isAbsolute(rawMatchPath)) {
            if (!isPathEqualOrInside(target.realCwd, rawMatchPath)) continue
            relPath = toPosixRelPath(target.realCwd, rawMatchPath)
          } else {
            const cleanRel = rawMatchPath.replace(/\\/g, '/').replace(/^\.\//, '')
            relPath = prefix ? `${prefix}/${cleanRel}` : cleanRel
          }
          if (!relPath || isExcludedSecretPath(relPath, this.homeDir)) continue
          const absMatch = resolve(target.realCwd, relPath)
          if (!isPathEqualOrInside(target.realCwd, absMatch)) continue

          const lineNum =
            typeof data.line_number === 'number' && Number.isFinite(data.line_number)
              ? Math.floor(data.line_number)
              : 1
          const linesObj = data.lines as Record<string, unknown> | undefined
          const lineText =
            typeof linesObj?.text === 'string'
              ? linesObj.text
              : typeof linesObj?.bytes === 'string'
                ? Buffer.from(linesObj.bytes, 'base64').toString('utf8')
                : ''

          let column: number | undefined
          if (Array.isArray(data.submatches) && data.submatches.length > 0) {
            const first = data.submatches[0] as Record<string, unknown> | undefined
            if (typeof first?.start === 'number' && Number.isFinite(first.start) && first.start >= 0) {
              column = Math.floor(first.start) + 1
            }
          }

          let list = byFile.get(relPath)
          if (!list) {
            list = []
            byFile.set(relPath, list)
          }
          list.push({
            line: lineNum,
            ...(column !== undefined ? { column } : {}),
            text: truncateSearchLine(lineText),
          })
          totalMatches += 1
        }

        const rawGroups: MetisSearchContentGroup[] = [...byFile.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([path, matches]) => ({ path, matches }))

        return packContentGroupsWithinBudget({
          query: input.query,
          scope: target.scope,
          engine: 'rg',
          rawGroups,
          totalMatches,
          maxResults,
          maxJsonBytes: this.maxJsonBytes,
          scanTruncated: rgOutcome.scanTruncated,
        })
      }
    }

    // Pure-Node fallback content scanner (only compile JS RegExp here, with ReDoS guard).
    const compiledRegex = isRegex ? compileSafeNodeRegex(input.query, caseSensitive) : undefined
    const nodeDeadline = Date.now() + this.rgTimeoutMs

    const walked = await this.walkWorkspaceFilesNode(target)
    const prefixWithSlash = target.scope === '.' ? '' : `${target.scope}/`
    const queryNeedle = caseSensitive ? input.query : input.query.toLowerCase()
    const rawGroups: MetisSearchContentGroup[] = []
    let totalMatches = 0
    let scanTruncated = walked.truncated

    const sortedFiles = [...walked.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    for (const relPath of sortedFiles) {
      if (Date.now() > nodeDeadline) {
        throw new MetisSearchServiceError(
          'SEARCH_TIMEOUT',
          `searchContent timed out after ${this.rgTimeoutMs}ms`,
        )
      }
      if (isExcludedSecretPath(relPath, this.homeDir)) continue
      if (input.glob && input.glob.trim().length > 0) {
        const scopeRel =
          prefixWithSlash && relPath.startsWith(prefixWithSlash)
            ? relPath.slice(prefixWithSlash.length)
            : relPath
        if (!matchesContentGlob(relPath, scopeRel, input.glob)) continue
      }

      const fullPath = join(target.realCwd, relPath)
      let fileInfo
      try {
        fileInfo = await lstat(fullPath)
        if (fileInfo.isSymbolicLink()) {
          const realFile = await realpath(fullPath)
          if (!isPathEqualOrInside(target.realCwd, realFile)) continue
          fileInfo = await stat(realFile)
        }
      } catch {
        continue
      }
      if (!fileInfo.isFile() || fileInfo.size > MAX_NODE_SCAN_FILE_BYTES) continue

      let contentBuf: Buffer
      try {
        contentBuf = await readFile(fullPath)
      } catch {
        continue
      }

      const sniffLen = Math.min(contentBuf.length, BINARY_SNIFF_BYTES)
      if (sniffLen > 0 && contentBuf.subarray(0, sniffLen).includes(0)) {
        continue
      }

      const text = contentBuf.toString('utf8')
      const lines = text.split(/\r?\n/)
      const matches: MetisSearchContentMatch[] = []

      for (let i = 0; i < lines.length; i += 1) {
        if ((i & 255) === 255 && Date.now() > nodeDeadline) {
          throw new MetisSearchServiceError(
            'SEARCH_TIMEOUT',
            `searchContent timed out after ${this.rgTimeoutMs}ms`,
          )
        }
        const line = lines[i] ?? ''
        let matchIndex = -1
        if (compiledRegex) {
          const m = compiledRegex.exec(line)
          if (m && m.index !== undefined) {
            matchIndex = m.index
          }
        } else {
          const haystack = caseSensitive ? line : line.toLowerCase()
          matchIndex = haystack.indexOf(queryNeedle)
        }

        if (matchIndex >= 0) {
          totalMatches += 1
          matches.push({
            line: i + 1,
            column: matchIndex + 1,
            text: truncateSearchLine(line),
          })
        }
      }

      if (matches.length > 0) {
        rawGroups.push({ path: relPath, matches })
      }

      // Stop scanning once we've gathered well above `maxResults` to avoid scanning giant trees unnecessarily.
      if (totalMatches >= maxResults * 4) {
        scanTruncated = true
        break
      }
    }

    return packContentGroupsWithinBudget({
      query: input.query,
      scope: target.scope,
      engine: 'node',
      rawGroups,
      totalMatches,
      maxResults,
      maxJsonBytes: this.maxJsonBytes,
      scanTruncated,
    })
  }
}
