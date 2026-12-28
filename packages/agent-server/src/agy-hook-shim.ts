/**
 * Zero-dependency fail-closed PreToolUse hook shim for Antigravity (`agy`) ACP sessions.
 *
 * Hard invariants:
 * - ZERO external/workspace imports (`node:*` builtins ONLY) so it runs directly via
 *   `node dist/agy-hook-shim.js` or `node --experimental-strip-types src/agy-hook-shim.ts`.
 * - Fail-closed on empty/malformed stdin, missing `--policies-dir`, corrupt policy JSON,
 *   schema mismatch, symlink escape, unreadable policy file, missing target paths on
 *   governed file tools, or any unexpected runtime error.
 * - Cross-platform: accepts `--policies-dir <dir>` CLI flag with fallback to
 *   `process.env.METIS_AGY_POLICIES_DIR`.
 */

import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface AgyHookPathRule {
  readonly paths: readonly string[]
  readonly excludePaths?: readonly string[]
}

export interface AgySessionHookPolicyFile {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly roleId: string
  readonly cwd?: string
  readonly homeDir?: string
  readonly deniedTools: readonly string[]
  readonly deniedSubagentTypes?: readonly string[]
  readonly allowedSubagentTypes?: readonly string[]
  readonly baselineReadDenyRules: readonly AgyHookPathRule[]
  readonly baselineWriteDenyRules: readonly AgyHookPathRule[]
  readonly roleReadDenyRules: readonly AgyHookPathRule[]
  readonly roleWriteAllowRules: readonly AgyHookPathRule[]
  readonly roleWriteDenyRules: readonly AgyHookPathRule[]
}

export interface AgyPreToolUseHookDecision {
  readonly decision: 'allow' | 'deny'
  readonly reason?: string
}

export interface MatchAgyHookGlobOptions {
  readonly homeDir?: string
  readonly caseInsensitive?: boolean
}

const FILE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'view_file',
  'read',
  'open_file',
  'read_many_files',
  'read_notebook',
  'notebook_read',
])

const FILE_MOVE_TOOLS: ReadonlySet<string> = new Set([
  'move',
  'move_file',
  'rename_file',
  'rename',
])

const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write',
  'edit',
  'apply_patch',
  'delete_file',
  'delete',
  'move_file',
  'move',
  'rename_file',
  'rename',
  'create_file',
  'notebook_edit',
])

const PATH_ARG_KEYS = [
  'Path',
  'AbsolutePath',
  'TargetFile',
  'FilePath',
  'TargetPath',
  'file_path',
  'filePath',
  'target_file',
  'targetFile',
  'target_path',
  'targetPath',
  'path',
  'file',
  'filename',
] as const

const PATH_ARRAY_ARG_KEYS = [
  'Paths',
  'paths',
  'files',
  'Files',
  'file_paths',
  'filePaths',
  'FilePaths',
  'targets',
  'Targets',
] as const

const MOVE_SOURCE_ARG_KEYS = [
  'source',
  'Source',
  'source_path',
  'sourcePath',
  'SourcePath',
  'from',
  'From',
  'old_path',
  'oldPath',
  'OldPath',
  'path',
  'Path',
  'file_path',
  'filePath',
  'FilePath',
  'AbsolutePath',
] as const

const MOVE_DEST_ARG_KEYS = [
  'destination',
  'Destination',
  'dest',
  'Dest',
  'destination_path',
  'destinationPath',
  'DestinationPath',
  'to',
  'To',
  'new_path',
  'newPath',
  'NewPath',
  'target',
  'Target',
  'target_path',
  'targetPath',
  'TargetPath',
  'TargetFile',
] as const

const PATCH_TEXT_ARG_KEYS = ['patch', 'Patch', 'input', 'Input', 'diff', 'Diff'] as const

const SUBAGENT_TYPE_ARG_KEYS = [
  'TypeName',
  'typeName',
  'subagentType',
  'subagent_type',
  'role',
  'roleId',
] as const

const WINDOWS_DRIVE_RE = /^([A-Za-z]):(?:\/|$)/
const WINDOWS_DRIVE_RELATIVE_RE = /^([A-Za-z]):(?!\/)/
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9._-]+$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const BUILTIN_METIS_MCP_PREFIX_RE =
  /^(?:metis[-_](?:terminal|search|work|agents|config|skills))[:/.]/i

function isMcpPrefixLower(lower: string): boolean {
  return (
    lower.startsWith('mcp__') ||
    lower.startsWith('mcp_') ||
    lower.startsWith('mcp:') ||
    lower.startsWith('mcp/') ||
    BUILTIN_METIS_MCP_PREFIX_RE.test(lower)
  )
}

export function stripAgyToolNamespace(rawName: string): string {
  let current = rawName.trim()
  while (current.length > 0) {
    if (isMcpPrefixLower(current.toLowerCase())) {
      return current.toLowerCase()
    }
    let earliest = -1
    for (const ch of [':', '/', '.'] as const) {
      const idx = current.indexOf(ch)
      if (idx >= 0 && idx < current.length - 1 && (earliest === -1 || idx < earliest)) {
        earliest = idx
      }
    }
    if (earliest === -1) break
    current = current.slice(earliest + 1).trim()
  }
  return current.toLowerCase()
}

interface NormalizedGlobPath {
  readonly rootKind: 'posix' | 'drive' | 'home' | 'relative'
  readonly driveLetter?: string
  readonly segments: readonly string[]
}

function normalizeSlashes(raw: string, preserveWildcardEscapes: boolean): string {
  if (!preserveWildcardEscapes) {
    return raw.replace(/\\/g, '/').replace(/\/+/g, '/')
  }
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? ''
    if (ch === '\\') {
      const next = raw[i + 1] ?? ''
      if (next === '*' || next === '?') {
        out += `\\${next}`
        i += 1
      } else {
        out += '/'
      }
    } else {
      out += ch
    }
  }
  return out.replace(/\/+/g, '/')
}

function normalizeGlobPath(
  rawPath: string,
  homeDir?: string,
  isPattern = false,
): NormalizedGlobPath | undefined {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return undefined

  let pathStr = normalizeSlashes(trimmed, isPattern)

  if (homeDir !== undefined && (pathStr === '~' || pathStr.startsWith('~/'))) {
    const trimmedHome = homeDir.trim()
    if (trimmedHome.length > 0) {
      let cleanHome = trimmedHome.replace(/\\/g, '/').replace(/\/+/g, '/')
      cleanHome = cleanHome.replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
      if (cleanHome.length > 1) {
        cleanHome = cleanHome.replace(/\/+$/, '')
      }
      if (cleanHome === '/') {
        pathStr = pathStr === '~' ? '/' : pathStr.slice(1)
      } else if (cleanHome.length > 0) {
        pathStr = pathStr === '~' ? cleanHome : `${cleanHome}${pathStr.slice(1)}`
      }
    }
  }

  // Normalize Windows drive-relative paths like `C:.env` or `C:foo/bar` -> `C:/.env`, `C:/foo/bar`
  pathStr = pathStr.replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')

  let rootKind: 'posix' | 'drive' | 'home' | 'relative' = 'relative'
  let driveLetter: string | undefined
  let remainder = pathStr

  const driveMatch = WINDOWS_DRIVE_RE.exec(pathStr)
  if (driveMatch && driveMatch[1]) {
    rootKind = 'drive'
    driveLetter = driveMatch[1].toLowerCase()
    remainder = pathStr.slice(2).replace(/^\/+/, '')
  } else if (pathStr === '~' || pathStr.startsWith('~/')) {
    rootKind = 'home'
    remainder = pathStr === '~' ? '' : pathStr.slice(2)
  } else if (pathStr.startsWith('/')) {
    rootKind = 'posix'
    remainder = pathStr.slice(1)
  }

  const rawParts = remainder.length > 0 ? remainder.split('/') : []
  const stack: string[] = []
  for (const part of rawParts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (rootKind === 'relative') {
        stack.push('..')
      } else if (rootKind === 'home') {
        rootKind = 'relative'
        stack.push('..')
      }
      continue
    }
    stack.push(part)
  }

  return {
    rootKind,
    ...(driveLetter !== undefined ? { driveLetter } : {}),
    segments: stack,
  }
}

interface WildcardToken {
  readonly kind: 'star' | 'qmark' | 'char'
  readonly ch: string
}

function tokenizeGlobSegment(pattern: string, caseInsensitive: boolean): WildcardToken[] {
  const tokens: WildcardToken[] = []
  const src = caseInsensitive ? pattern.toLowerCase() : pattern
  let i = 0
  while (i < src.length) {
    const ch = src[i] ?? ''
    if (ch === '\\' && i + 1 < src.length) {
      const next = src[i + 1] ?? ''
      if (next === '*' || next === '?') {
        tokens.push({ kind: 'char', ch: next })
        i += 2
        continue
      }
    }
    if (ch === '*') {
      if (tokens.length === 0 || tokens[tokens.length - 1]?.kind !== 'star') {
        tokens.push({ kind: 'star', ch: '*' })
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'qmark', ch: '?' })
    } else {
      tokens.push({ kind: 'char', ch })
    }
    i += 1
  }
  return tokens
}

function matchWildcardText(pattern: string, text: string, caseInsensitive = false): boolean {
  const tokens = tokenizeGlobSegment(pattern, caseInsensitive)
  const t = caseInsensitive ? text.toLowerCase() : text

  let pi = 0
  let ti = 0
  let starIdx = -1
  let matchIdx = 0

  while (ti < t.length) {
    const tok = tokens[pi]
    if (tok !== undefined && (tok.kind === 'qmark' || (tok.kind === 'char' && tok.ch === t[ti]))) {
      pi += 1
      ti += 1
    } else if (tok !== undefined && tok.kind === 'star') {
      starIdx = pi
      matchIdx = ti
      pi += 1
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx += 1
      ti = matchIdx
    } else {
      return false
    }
  }

  while (pi < tokens.length && tokens[pi]?.kind === 'star') {
    pi += 1
  }
  return pi === tokens.length
}

/**
 * ReDoS-free O(P * T) segment-level glob matcher matching `@metis/protocol`'s semantics.
 */
export function matchAgyHookGlobPath(
  pattern: string,
  targetPath: string,
  options?: string | MatchAgyHookGlobOptions,
): boolean {
  const homeDir = typeof options === 'string' ? options : options?.homeDir
  const caseInsensitive = typeof options === 'object' && options?.caseInsensitive === true

  const pat = normalizeGlobPath(pattern, homeDir, true)
  const tgt = normalizeGlobPath(targetPath, homeDir, false)
  if (!pat || !tgt) return false

  const patSegs = pat.segments
  let tgtSegs = tgt.segments
  const patStartsWithGlobstar = pat.rootKind === 'relative' && patSegs[0] === '**'

  if (patStartsWithGlobstar) {
    if (tgt.rootKind === 'home') {
      tgtSegs = ['~', ...tgtSegs]
    } else if (tgt.rootKind === 'drive' && tgt.driveLetter) {
      tgtSegs = [`${tgt.driveLetter}:`, ...tgtSegs]
    }
  } else {
    if (pat.rootKind !== tgt.rootKind) return false
    if (pat.rootKind === 'drive' && pat.driveLetter !== tgt.driveLetter) return false
  }

  const pLen = patSegs.length
  const tLen = tgtSegs.length
  if (pLen === 0 && tLen === 0) return true

  let dp = new Array<boolean>(tLen + 1).fill(false)
  dp[0] = true

  for (let pi = 0; pi < pLen; pi += 1) {
    const pSeg = patSegs[pi] ?? ''
    const next = new Array<boolean>(tLen + 1).fill(false)
    if (pSeg === '**') {
      for (let ti = 0; ti <= tLen; ti += 1) {
        next[ti] = (dp[ti] ?? false) || (ti > 0 && (next[ti - 1] ?? false))
      }
    } else {
      for (let ti = 0; ti < tLen; ti += 1) {
        if (dp[ti] && matchWildcardText(pSeg, tgtSegs[ti] ?? '', caseInsensitive)) {
          next[ti + 1] = true
        }
      }
    }
    dp = next
  }

  return dp[tLen] ?? false
}

function scoreGlobSpecificity(pattern: string): number {
  const norm = normalizeSlashes(pattern.trim(), true)
  const segs = norm.split('/').filter((s) => s.length > 0)
  let hasGlobstar = false
  let hasWildcard = false
  let concreteSegs = 0
  let literalChars = 0

  for (const seg of segs) {
    if (seg === '**') {
      hasGlobstar = true
      hasWildcard = true
      continue
    }
    const tokens = tokenizeGlobSegment(seg, false)
    let segHasWild = false
    for (const tok of tokens) {
      if (tok.kind === 'star' || tok.kind === 'qmark') {
        segHasWild = true
        hasWildcard = true
      } else {
        literalChars += 1
      }
    }
    if (!segHasWild) {
      concreteSegs += 1
    }
  }

  if (!hasWildcard) return 400 + literalChars + Math.max(0, segs.length - 1)
  return (hasGlobstar ? 100 : 200) + concreteSegs * 20 + literalChars
}

function scorePathRuleMatch(
  rule: AgyHookPathRule,
  candidates: readonly string[],
  options: { readonly homeDir: string; readonly caseInsensitive: boolean },
): number {
  if (rule.excludePaths && rule.excludePaths.length > 0) {
    for (const excl of rule.excludePaths) {
      for (const candidate of candidates) {
        if (matchAgyHookGlobPath(excl, candidate, options)) {
          return -1
        }
      }
    }
  }

  let best = -1
  for (const pat of rule.paths) {
    for (const candidate of candidates) {
      if (matchAgyHookGlobPath(pat, candidate, options)) {
        const s = scoreGlobSpecificity(pat)
        if (s > best) best = s
      }
    }
  }
  if (best < 0) return -1
  return best + (rule.excludePaths && rule.excludePaths.length > 0 ? 10 : 0)
}

function bestMatchingPathRuleScore(
  rules: readonly AgyHookPathRule[] | undefined,
  candidates: readonly string[],
  options: { readonly homeDir: string; readonly caseInsensitive: boolean },
): number {
  if (!rules || rules.length === 0) return -1
  let best = -1
  for (const rule of rules) {
    const score = scorePathRuleMatch(rule, candidates, options)
    if (score > best) best = score
  }
  return best
}

function buildPathCandidates(rawPath: string, cwd: string | undefined, homeDir: string): string[] {
  const trimmed = rawPath.trim()
  if (!trimmed) return []

  const candidates = new Set<string>()

  let expanded = trimmed
  if (trimmed === '~') {
    expanded = homeDir
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const cleanHome = homeDir.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    const rest = trimmed.slice(2).replace(/\\/g, '/')
    expanded = cleanHome === '/' ? `/${rest}` : `${cleanHome}/${rest}`
  }

  // Handle Windows drive paths (including drive-relative like `C:.env` -> `C:/.env`
  // or `~/` expanded against a Windows homeDir) safely on ALL platforms without
  // resolving them under a POSIX cwd.
  if (WINDOWS_DRIVE_PREFIX_RE.test(expanded)) {
    const normalizedDrive = expanded
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
    candidates.add(normalizedDrive)
    if (cwd && WINDOWS_DRIVE_PREFIX_RE.test(cwd.trim())) {
      const normCwd = cwd
        .trim()
        .replace(/\\/g, '/')
        .replace(/\/+/g, '/')
        .replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
        .replace(/\/+$/, '')
      const prefix = `${normCwd.toLowerCase()}/`
      if (normalizedDrive.toLowerCase().startsWith(prefix)) {
        const rel = normalizedDrive.slice(prefix.length)
        if (rel.length > 0) candidates.add(rel)
      }
    }
    return [...candidates]
  }

  const resolvedAbs =
    cwd && !isAbsolute(expanded) ? resolve(cwd, expanded) : resolve(expanded)
  candidates.add(resolvedAbs.replace(/\\/g, '/'))

  if (cwd) {
    const resolvedCwd = resolve(cwd)
    const rel = relative(resolvedCwd, resolvedAbs)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      const normRel = rel.replace(/\\/g, '/')
      if (normRel.length > 0) {
        candidates.add(normRel)
      }
    }
  } else if (!isAbsolute(trimmed)) {
    candidates.add(trimmed.replace(/\\/g, '/'))
  }

  return [...candidates]
}

function parsePathRulesArray(value: unknown, field: string): readonly AgyHookPathRule[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new Error(`Policy file ${field} must be an array of path rules`)
  }
  const rules: AgyHookPathRule[] = []
  for (const item of value) {
    if (!isPlainRecord(item)) {
      throw new Error(`Policy file ${field} entry must be an object`)
    }
    if (!Array.isArray(item.paths) || item.paths.some((p) => typeof p !== 'string' || p.trim().length === 0)) {
      throw new Error(`Policy file ${field} entry paths must be a non-empty string array`)
    }
    let excludePaths: readonly string[] | undefined
    if (item.excludePaths !== undefined) {
      if (
        !Array.isArray(item.excludePaths) ||
        item.excludePaths.some((p) => typeof p !== 'string' || p.trim().length === 0)
      ) {
        throw new Error(`Policy file ${field} entry excludePaths must be a string array`)
      }
      if (item.excludePaths.length > 0) {
        excludePaths = item.excludePaths
      }
    }
    rules.push({
      paths: item.paths,
      ...(excludePaths !== undefined ? { excludePaths } : {}),
    })
  }
  return rules
}

function parsePolicyFile(raw: unknown): AgySessionHookPolicyFile {
  if (!isPlainRecord(raw)) {
    throw new Error('Policy file root must be a JSON object')
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported policy schemaVersion: ${String(raw.schemaVersion)}`)
  }
  const sessionId = nonEmptyString(raw.sessionId)
  const roleId = nonEmptyString(raw.roleId)
  if (!sessionId || !roleId) {
    throw new Error('Policy file missing sessionId or roleId')
  }
  if (!Array.isArray(raw.deniedTools) || raw.deniedTools.some((t) => typeof t !== 'string')) {
    throw new Error('Policy file deniedTools must be a string array')
  }
  if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
    throw new Error('Policy file cwd must be a string')
  }
  if (raw.homeDir !== undefined && typeof raw.homeDir !== 'string') {
    throw new Error('Policy file homeDir must be a string')
  }

  const readOptStringArray = (value: unknown, field: string): readonly string[] | undefined => {
    if (value === undefined) return undefined
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
      throw new Error(`Policy file ${field} must be a string array`)
    }
    return value
  }

  const cwd = nonEmptyString(raw.cwd)
  const policyHomeDir = nonEmptyString(raw.homeDir)
  const deniedSubagentTypes = readOptStringArray(raw.deniedSubagentTypes, 'deniedSubagentTypes')
  const allowedSubagentTypes = readOptStringArray(raw.allowedSubagentTypes, 'allowedSubagentTypes')
  const baselineReadDenyRules = parsePathRulesArray(
    raw.baselineReadDenyRules,
    'baselineReadDenyRules',
  )
  const baselineWriteDenyRules = parsePathRulesArray(
    raw.baselineWriteDenyRules,
    'baselineWriteDenyRules',
  )
  const roleReadDenyRules = parsePathRulesArray(raw.roleReadDenyRules, 'roleReadDenyRules')
  const roleWriteAllowRules = parsePathRulesArray(raw.roleWriteAllowRules, 'roleWriteAllowRules')
  const roleWriteDenyRules = parsePathRulesArray(raw.roleWriteDenyRules, 'roleWriteDenyRules')

  return {
    schemaVersion: 1,
    sessionId,
    roleId,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(policyHomeDir !== undefined ? { homeDir: policyHomeDir } : {}),
    deniedTools: raw.deniedTools,
    ...(deniedSubagentTypes !== undefined ? { deniedSubagentTypes } : {}),
    ...(allowedSubagentTypes !== undefined ? { allowedSubagentTypes } : {}),
    baselineReadDenyRules,
    baselineWriteDenyRules,
    roleReadDenyRules,
    roleWriteAllowRules,
    roleWriteDenyRules,
  }
}

function extractToolArgs(rawArgs: unknown): {
  readonly record: Record<string, unknown>
  readonly rawString?: string
} {
  if (isPlainRecord(rawArgs)) return { record: rawArgs }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isPlainRecord(parsed)) return { record: parsed, rawString: rawArgs }
      } catch {
        return { record: {}, rawString: rawArgs }
      }
    }
    return { record: {}, rawString: rawArgs }
  }
  return { record: {} }
}

function pickFirstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = nonEmptyString(record[key])
    if (val !== undefined) return val
  }
  return undefined
}

function extractPatchTargetPaths(patchText: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const lines = patchText.split(/\r?\n/)
  for (const line of lines) {
    const fileMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/.exec(line)
    if (fileMatch && fileMatch[1]) {
      const p = fileMatch[1].trim()
      if (p && !seen.has(p)) {
        seen.add(p)
        paths.push(p)
      }
      continue
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s+(.+?)\s*$/.exec(line)
    if (moveMatch && moveMatch[1]) {
      const p = moveMatch[1].trim()
      if (p && !seen.has(p)) {
        seen.add(p)
        paths.push(p)
      }
    }
  }
  return paths
}

function extractArrayPaths(args: Record<string, unknown>): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const add = (p: string | undefined): void => {
    if (!p || seen.has(p)) return
    seen.add(p)
    paths.push(p)
  }

  for (const key of PATH_ARRAY_ARG_KEYS) {
    const list = args[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string') {
        add(nonEmptyString(item))
      } else if (isPlainRecord(item)) {
        add(pickFirstString(item, PATH_ARG_KEYS))
      }
    }
  }
  return paths
}

function extractFileReadPaths(args: Record<string, unknown>): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const add = (p: string | undefined): void => {
    if (!p || seen.has(p)) return
    seen.add(p)
    paths.push(p)
  }

  add(pickFirstString(args, PATH_ARG_KEYS))
  for (const p of extractArrayPaths(args)) {
    add(p)
  }
  return paths
}

function extractFileWriteTargets(
  normalizedTool: string,
  args: Record<string, unknown>,
  rawArgsString?: string,
): {
  readonly readPaths: readonly string[]
  readonly writePaths: readonly string[]
  readonly incompleteMove?: boolean
} {
  if (normalizedTool === 'apply_patch') {
    const patchText = pickFirstString(args, PATCH_TEXT_ARG_KEYS) ?? nonEmptyString(rawArgsString)
    const patchPaths = patchText ? extractPatchTargetPaths(patchText) : []
    return { readPaths: [], writePaths: patchPaths }
  }

  if (FILE_MOVE_TOOLS.has(normalizedTool)) {
    const src = pickFirstString(args, MOVE_SOURCE_ARG_KEYS)
    const dst = pickFirstString(args, MOVE_DEST_ARG_KEYS)
    const readPaths: string[] = []
    const writePaths: string[] = []
    if (src) {
      readPaths.push(src)
      writePaths.push(src)
    }
    if (dst && !writePaths.includes(dst)) {
      writePaths.push(dst)
    }
    return {
      readPaths,
      writePaths,
      ...(!src || !dst ? { incompleteMove: true } : {}),
    }
  }

  const writePaths: string[] = []
  const seen = new Set<string>()
  const add = (p: string | undefined): void => {
    if (!p || seen.has(p)) return
    seen.add(p)
    writePaths.push(p)
  }

  add(pickFirstString(args, PATH_ARG_KEYS))
  for (const p of extractArrayPaths(args)) {
    add(p)
  }
  return { readPaths: [], writePaths }
}

function evaluateReadPath(
  policy: AgySessionHookPolicyFile,
  rawPath: string,
  effectiveCwd: string | undefined,
  homeDir: string,
  roleCaseInsensitive: boolean,
): AgyPreToolUseHookDecision | undefined {
  const candidates = buildPathCandidates(rawPath, effectiveCwd, homeDir)
  if (candidates.length === 0) {
    return {
      decision: 'deny',
      reason: `Blocked by Metis role policy (${policy.roleId}): unable to resolve read target path.`,
    }
  }

  // 1. Global Baseline read deny rules run UNCONDITIONALLY FIRST (always case-insensitive).
  if (
    bestMatchingPathRuleScore(policy.baselineReadDenyRules, candidates, {
      homeDir,
      caseInsensitive: true,
    }) >= 0
  ) {
    return {
      decision: 'deny',
      reason: `Blocked by Metis Global Baseline (${policy.roleId}): reading '${rawPath}' is denied.`,
    }
  }

  // 2. Role read deny rules.
  if (
    bestMatchingPathRuleScore(policy.roleReadDenyRules, candidates, {
      homeDir,
      caseInsensitive: roleCaseInsensitive,
    }) >= 0
  ) {
    return {
      decision: 'deny',
      reason: `Blocked by Metis role policy (${policy.roleId}): reading '${rawPath}' is denied.`,
    }
  }

  return undefined
}

function evaluateWritePath(
  policy: AgySessionHookPolicyFile,
  rawPath: string,
  effectiveCwd: string | undefined,
  homeDir: string,
  roleCaseInsensitive: boolean,
): AgyPreToolUseHookDecision | undefined {
  const candidates = buildPathCandidates(rawPath, effectiveCwd, homeDir)
  if (candidates.length === 0) {
    return {
      decision: 'deny',
      reason: `Blocked by Metis role policy (${policy.roleId}): unable to resolve write target path.`,
    }
  }

  // 1. Global Baseline write deny rules run UNCONDITIONALLY FIRST (always case-insensitive).
  //    Role allow rules or Role excludePaths can NEVER override Global Baseline deny.
  if (
    bestMatchingPathRuleScore(policy.baselineWriteDenyRules, candidates, {
      homeDir,
      caseInsensitive: true,
    }) >= 0
  ) {
    return {
      decision: 'deny',
      reason: `Blocked by Metis Global Baseline (${policy.roleId}): modifying '${rawPath}' is denied.`,
    }
  }

  // 2. Role write rules: compare specificity of roleWriteDenyRules vs roleWriteAllowRules;
  //    strictness tie-break -> deny wins.
  const roleOpts = { homeDir, caseInsensitive: roleCaseInsensitive }
  const denyScore = bestMatchingPathRuleScore(policy.roleWriteDenyRules, candidates, roleOpts)
  if (denyScore >= 0) {
    const allowScore = bestMatchingPathRuleScore(policy.roleWriteAllowRules, candidates, roleOpts)
    if (allowScore < 0 || denyScore >= allowScore) {
      const allowedPatterns = policy.roleWriteAllowRules.flatMap((r) => r.paths)
      const hint =
        allowedPatterns.length > 0
          ? ` Only paths matching [${allowedPatterns.join(', ')}] may be written by role '${policy.roleId}'; hand off other edits to 'orchestrator' or 'worker'.`
          : ` Role '${policy.roleId}' is read-only on the workspace; do not attempt file edits.`
      return {
        decision: 'deny',
        reason: `Blocked by Metis role policy (${policy.roleId}): write to '${rawPath}' is denied.${hint}`,
      }
    }
  }

  return undefined
}

export function evaluateAgyPolicyDecision(
  policy: AgySessionHookPolicyFile,
  toolCall: { readonly name: string; readonly args?: Record<string, unknown> | string },
  options?: {
    readonly cwd?: string
    readonly homeDir?: string
    readonly caseInsensitive?: boolean
  },
): AgyPreToolUseHookDecision {
  const normalizedTool = stripAgyToolNamespace(toolCall.name)
  const extractedArgs = extractToolArgs(toolCall.args)
  const args = extractedArgs.record
  const homeDir = options?.homeDir ?? policy.homeDir ?? homedir()
  const effectiveCwd = options?.cwd ?? policy.cwd
  const roleCaseInsensitive = options?.caseInsensitive === true

  const deniedSet = new Set(policy.deniedTools.map((t) => stripAgyToolNamespace(t)))
  if (deniedSet.has(normalizedTool)) {
    return {
      decision: 'deny',
      reason: `Blocked by Metis role policy (${policy.roleId}): tool '${normalizedTool}' is disabled for this role; stay within your declared role boundaries.`,
    }
  }

  if (normalizedTool === 'invoke_subagent') {
    const subagentType = pickFirstString(args, SUBAGENT_TYPE_ARG_KEYS)?.toLowerCase()

    if (policy.deniedSubagentTypes && policy.deniedSubagentTypes.length > 0) {
      const deniedTypes = new Set(policy.deniedSubagentTypes.map((t) => t.trim().toLowerCase()))
      if (deniedTypes.has('*') || (subagentType && deniedTypes.has(subagentType))) {
        return {
          decision: 'deny',
          reason: `Blocked by Metis role policy (${policy.roleId}): subagent type '${subagentType ?? 'unknown'}' is disabled.`,
        }
      }
    }

    if (policy.allowedSubagentTypes !== undefined) {
      const allowedTypes = new Set(
        policy.allowedSubagentTypes.map((t) => t.trim().toLowerCase()).filter(Boolean),
      )
      if (!allowedTypes.has('*')) {
        if (!subagentType || !allowedTypes.has(subagentType)) {
          return {
            decision: 'deny',
            reason: `Blocked by Metis role policy (${policy.roleId}): subagent type '${subagentType ?? 'unknown'}' is not in allowedSubagentTypes.`,
          }
        }
      }
    }
  }

  const isFileRead = FILE_READ_TOOLS.has(normalizedTool)
  const isFileWrite = FILE_WRITE_TOOLS.has(normalizedTool)

  const hasReadPathRules =
    policy.baselineReadDenyRules.length > 0 || policy.roleReadDenyRules.length > 0
  const hasWritePathRules =
    policy.baselineWriteDenyRules.length > 0 ||
    policy.roleWriteDenyRules.length > 0 ||
    policy.roleWriteAllowRules.length > 0

  if (isFileRead) {
    const readPaths = extractFileReadPaths(args)
    if (readPaths.length === 0) {
      if (hasReadPathRules) {
        return {
          decision: 'deny',
          reason: `Blocked by Metis role policy (${policy.roleId}): '${normalizedTool}' missing target path (fail-closed).`,
        }
      }
      return { decision: 'allow' }
    }
    for (const rawPath of readPaths) {
      const denied = evaluateReadPath(policy, rawPath, effectiveCwd, homeDir, roleCaseInsensitive)
      if (denied) return denied
    }
  }

  if (isFileWrite) {
    const targets = extractFileWriteTargets(normalizedTool, args, extractedArgs.rawString)
    const anyApplicableRules =
      hasWritePathRules || (FILE_MOVE_TOOLS.has(normalizedTool) && hasReadPathRules)

    if (targets.writePaths.length === 0 || (targets.incompleteMove && anyApplicableRules)) {
      if (anyApplicableRules) {
        return {
          decision: 'deny',
          reason: `Blocked by Metis role policy (${policy.roleId}): '${normalizedTool}' missing required target path(s) (fail-closed).`,
        }
      }
      return { decision: 'allow' }
    }

    for (const srcPath of targets.readPaths) {
      const denied = evaluateReadPath(policy, srcPath, effectiveCwd, homeDir, roleCaseInsensitive)
      if (denied) return denied
    }
    for (const rawPath of targets.writePaths) {
      const denied = evaluateWritePath(policy, rawPath, effectiveCwd, homeDir, roleCaseInsensitive)
      if (denied) return denied
    }
  }

  return { decision: 'allow' }
}

function loadPolicyForConversation(
  policiesDir: string,
  candidateIds: readonly string[],
): AgySessionHookPolicyFile | undefined {
  const resolvedRoot = resolve(policiesDir)
  let realRoot: string
  try {
    realRoot = realpathSync(resolvedRoot)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw err
  }

  const realRootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
  const resolvedRootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`

  for (const rawId of candidateIds) {
    const id = rawId.trim()
    if (!id) continue
    if (!SAFE_CONVERSATION_ID_RE.test(id) || id.includes('..')) {
      throw new Error(`Unsafe conversation id: ${JSON.stringify(id)}`)
    }
    const target = resolve(resolvedRoot, `${id}.json`)
    if (!target.startsWith(resolvedRootPrefix)) {
      throw new Error('Policy file path escapes policiesDir')
    }

    let lstat: ReturnType<typeof lstatSync>
    try {
      lstat = lstatSync(target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue
      }
      throw err
    }

    if (!lstat.isFile() && !lstat.isSymbolicLink()) {
      throw new Error('Policy file is not a regular file')
    }

    const realTarget = realpathSync(target)
    if (!realTarget.startsWith(realRootPrefix)) {
      throw new Error('Policy file symlink escapes policiesDir')
    }
    if (!statSync(realTarget).isFile()) {
      throw new Error('Policy file target is not a regular file')
    }

    const rawText = readFileSync(realTarget, 'utf8')
    const parsed: unknown = JSON.parse(rawText)
    return parsePolicyFile(parsed)
  }
  return undefined
}

export function evaluateAgyHookInput(
  stdinText: string,
  policiesDir: string | undefined,
  homeDir?: string,
): AgyPreToolUseHookDecision {
  try {
    if (!policiesDir || policiesDir.trim().length === 0) {
      return {
        decision: 'deny',
        reason: 'Metis policy hook failed closed due to missing --policies-dir',
      }
    }

    const trimmed = stdinText.trim()
    if (trimmed.length === 0) {
      return {
        decision: 'deny',
        reason: 'Metis policy hook failed closed due to empty stdin payload',
      }
    }

    const payload: unknown = JSON.parse(trimmed)
    if (!isPlainRecord(payload)) {
      return {
        decision: 'deny',
        reason: 'Metis policy hook failed closed due to invalid stdin payload',
      }
    }

    const candidateIds: string[] = []
    const rawIds = [
      nonEmptyString(payload.rootConversationId),
      nonEmptyString(payload.root_conversation_id),
      nonEmptyString(payload.conversationId),
      nonEmptyString(payload.conversation_id),
      nonEmptyString(payload.sessionId),
      nonEmptyString(payload.session_id),
    ]
    for (const id of rawIds) {
      if (id && !candidateIds.includes(id)) {
        candidateIds.push(id)
      }
    }

    if (candidateIds.length === 0) {
      return {
        decision: 'deny',
        reason: 'Metis policy hook failed closed due to missing conversationId',
      }
    }

    const policy = loadPolicyForConversation(policiesDir, candidateIds)
    if (!policy) {
      return { decision: 'allow' }
    }

    const toolCallObj = isPlainRecord(payload.toolCall)
      ? payload.toolCall
      : isPlainRecord(payload.tool_call)
        ? payload.tool_call
        : undefined
    const toolName =
      nonEmptyString(toolCallObj?.name) ??
      nonEmptyString(payload.tool_name) ??
      nonEmptyString(payload.toolName)
    if (!toolName) {
      return {
        decision: 'deny',
        reason: 'Metis policy hook failed closed due to missing toolCall.name',
      }
    }

    const rawArgsValue =
      toolCallObj?.args !== undefined
        ? toolCallObj.args
        : payload.tool_input !== undefined
          ? payload.tool_input
          : payload.args
    const cwd = nonEmptyString(payload.cwd) ?? policy.cwd

    return evaluateAgyPolicyDecision(
      policy,
      {
        name: toolName,
        ...(isPlainRecord(rawArgsValue) || typeof rawArgsValue === 'string'
          ? { args: rawArgsValue }
          : {}),
      },
      { ...(cwd !== undefined ? { cwd } : {}), ...(homeDir !== undefined ? { homeDir } : {}) },
    )
  } catch {
    return {
      decision: 'deny',
      reason: 'Metis policy hook failed closed due to policy error',
    }
  }
}

function parsePoliciesDirFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--policies-dir' && i + 1 < argv.length) {
      return nonEmptyString(argv[i + 1])
    }
    if (arg && arg.startsWith('--policies-dir=')) {
      return nonEmptyString(arg.slice('--policies-dir='.length))
    }
  }
  return nonEmptyString(process.env.METIS_AGY_POLICIES_DIR)
}

function isInvokedAsMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const selfPath = fileURLToPath(import.meta.url)
    try {
      return realpathSync(entry) === realpathSync(selfPath)
    } catch {
      return resolve(entry) === resolve(selfPath)
    }
  } catch {
    return false
  }
}

if (isInvokedAsMain()) {
  try {
    const policiesDir = parsePoliciesDirFromArgv(process.argv.slice(2))
    const stdinText = readFileSync(0, 'utf8')
    const decision = evaluateAgyHookInput(stdinText, policiesDir)
    process.stdout.write(`${JSON.stringify(decision)}\n`)
    process.exit(0)
  } catch {
    process.stdout.write(
      `${JSON.stringify({ decision: 'deny', reason: 'Metis PreToolUse hook error (fail-closed)' })}\n`,
    )
    process.exit(0)
  }
}
