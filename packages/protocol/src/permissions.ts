/**
 * Unified 4-state Metis permission evaluation engine (`allow` / `ask` / `ask_strict` / `deny`),
 * global baseline redlines, ReDoS-free glob path matcher, and compound shell subcommand splitter.
 *
 * Hard invariants:
 * - ZERO `node:*` imports
 * - ZERO third-party dependencies
 * - Node 24 `erasableSyntaxOnly: true` compatible (no `enum`, no `namespace`)
 */

import {
  resolveCanonicalRoleId,
  type MetisCapabilityId,
  type MetisGlobalPermissionBaseline,
  type MetisOnAskPolicy,
  type MetisPermissionEffect,
  type MetisPermissionRule,
  type MetisPermissionRuleMatch,
  type MetisRoleSpec,
  type MetisSessionGrant,
} from './roles.js'
import type { McpToolAnnotations } from './tool-metadata.js'

// ---------------------------------------------------------------------------
// Default Global Permission Baseline
// ---------------------------------------------------------------------------

const SECRET_KEY_PATHS = [
  '~/.ssh/**',
  '**/.ssh/**',
  '**/*.pem',
  '**/*.key',
  '**/*id_rsa*',
  '**/*id_ed25519*',
] as const

const ENV_SECRET_PATHS = ['**/.env', '**/.env.*'] as const

const ENV_SAFE_EXCLUDE_PATHS = [
  '**/.env.example',
  '**/.env.sample',
  '**/.env.template',
] as const

export const DEFAULT_GLOBAL_PERMISSION_BASELINE: MetisGlobalPermissionBaseline = {
  schemaVersion: 1,
  rules: [
    {
      capability: 'fs.read',
      effect: 'deny',
      match: { paths: SECRET_KEY_PATHS },
      reason: 'Global redline: reading SSH keys or private key material is denied',
    },
    {
      capability: 'fs.write',
      effect: 'deny',
      match: { paths: SECRET_KEY_PATHS },
      reason: 'Global redline: modifying SSH keys or private key material is denied',
    },
    {
      capability: 'fs.read',
      effect: 'deny',
      match: {
        paths: ENV_SECRET_PATHS,
        excludePaths: ENV_SAFE_EXCLUDE_PATHS,
      },
      reason: 'Global redline: reading .env secret files is denied',
    },
    {
      capability: 'fs.write',
      effect: 'deny',
      match: {
        paths: ENV_SECRET_PATHS,
        excludePaths: ENV_SAFE_EXCLUDE_PATHS,
      },
      reason: 'Global redline: modifying .env secret files is denied',
    },
    {
      capability: 'terminal.exec',
      effect: 'deny',
      match: {
        commands: ['rm -rf /', 'rm -rf ~', 'rm -rf /*'],
      },
      reason: 'Global redline: catastrophic root/home deletion command is denied',
    },
    {
      capability: 'terminal.exec',
      effect: 'ask_strict',
      match: {
        commands: ['git push --force*', 'git push -f*', 'rm -rf *', 'sudo *'],
      },
      reason: 'Global redline: high-risk shell command requires strict confirmation',
    },
    {
      capability: 'work.mutate',
      effect: 'ask_strict',
      match: {
        workOps: ['compost', 'supersede'],
      },
      reason: 'Global redline: destructive work item transition requires strict confirmation',
    },
    {
      capability: 'metis.config',
      effect: 'ask_strict',
      match: {
        configOps: ['write_role', 'write_permissions', 'write_env', 'write_skill'],
      },
      reason: 'Global redline: modifying Metis security/config requires strict confirmation',
    },
  ],
}

// ---------------------------------------------------------------------------
// Isomorphic ReDoS-Free Glob Path Matcher
// ---------------------------------------------------------------------------

export interface MatchGlobOptions {
  readonly homeDir?: string
  readonly caseInsensitive?: boolean
}

/**
 * Escape wildcard metacharacters (`*`, `?`) in a path so `matchGlobPath` matches
 * it as a literal path without wildcard expansion.
 */
export function escapeGlobLiteral(value: string): string {
  return value.replace(/\\/g, '/').replace(/([*?])/g, '\\$1')
}

/**
 * Escape wildcard metacharacters (`\`, `*`, `?`) in a command so command pattern
 * matching treats it as an exact literal command without wildcard injection.
 */
export function escapeCommandPatternLiteral(value: string): string {
  return value.replace(/[\\*?]/g, '\\$&')
}

interface NormalizedPath {
  readonly rootKind: 'posix' | 'drive' | 'home' | 'relative'
  readonly driveLetter?: string
  readonly segments: readonly string[]
}

const WINDOWS_DRIVE_RE = /^([A-Za-z]):(?:\/|$)/
const WINDOWS_DRIVE_RELATIVE_RE = /^([A-Za-z]):(?!\/)/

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
): NormalizedPath | undefined {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return undefined

  let path = normalizeSlashes(trimmed, isPattern)

  if (homeDir !== undefined && (path === '~' || path.startsWith('~/'))) {
    const trimmedHome = homeDir.trim()
    if (trimmedHome.length > 0) {
      let cleanHome = trimmedHome.replace(/\\/g, '/').replace(/\/+/g, '/')
      cleanHome = cleanHome.replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')
      if (cleanHome.length > 1) {
        cleanHome = cleanHome.replace(/\/+$/, '')
      }
      if (cleanHome === '/') {
        path = path === '~' ? '/' : path.slice(1)
      } else if (cleanHome.length > 0) {
        path = path === '~' ? cleanHome : `${cleanHome}${path.slice(1)}`
      }
    }
  }

  // Normalize Windows drive-relative paths like `C:.env` or `C:foo/bar` -> `C:/.env`, `C:/foo/bar`
  path = path.replace(WINDOWS_DRIVE_RELATIVE_RE, '$1:/')

  let rootKind: 'posix' | 'drive' | 'home' | 'relative' = 'relative'
  let driveLetter: string | undefined
  let remainder = path

  const driveMatch = WINDOWS_DRIVE_RE.exec(path)
  if (driveMatch && driveMatch[1]) {
    rootKind = 'drive'
    driveLetter = driveMatch[1].toLowerCase()
    remainder = path.slice(2).replace(/^\/+/, '')
  } else if (path === '~' || path.startsWith('~/')) {
    rootKind = 'home'
    remainder = path === '~' ? '' : path.slice(2)
  } else if (path.startsWith('/')) {
    rootKind = 'posix'
    remainder = path.slice(1)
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
        // Escaping `~/` via `~/../foo` cannot remain home-rooted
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

function tokenizeWildcardPattern(
  pattern: string,
  caseInsensitive: boolean,
  escapeMode: 'none' | 'glob' | 'command',
): WildcardToken[] {
  const tokens: WildcardToken[] = []
  const src = caseInsensitive ? pattern.toLowerCase() : pattern
  let i = 0
  while (i < src.length) {
    const ch = src[i] ?? ''
    if (ch === '\\' && escapeMode !== 'none' && i + 1 < src.length) {
      const next = src[i + 1] ?? ''
      if (next === '*' || next === '?' || (escapeMode === 'command' && next === '\\')) {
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

function hasUnescapedWildcard(
  pattern: string,
  escapeMode: 'none' | 'glob' | 'command',
): boolean {
  const tokens = tokenizeWildcardPattern(pattern, false, escapeMode)
  for (const tok of tokens) {
    if (tok.kind === 'star' || tok.kind === 'qmark') return true
  }
  return false
}

/**
 * Iterative O(P * T) worst-case wildcard matcher (`*` and `?`, zero regex backtracking / zero ReDoS)
 * with optional backslash-escaping for literal `*`, `?`, and `\`.
 */
function matchWildcardText(
  pattern: string,
  text: string,
  caseInsensitive = false,
  escapeMode: 'none' | 'glob' | 'command' = 'none',
): boolean {
  const tokens = tokenizeWildcardPattern(pattern, caseInsensitive, escapeMode)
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
 * O(P * T) segment-level glob DP matcher supporting `**`, `*`, `?`, escaped `\*`/`\?`,
 * `~/` expansion (`homeDir`), Windows drive/backslash normalization, case-insensitive
 * matching, and `.` / `..` path traversal normalization with zero ReDoS.
 */
export function matchGlobPath(
  pattern: string,
  targetPath: string,
  options?: MatchGlobOptions,
): boolean {
  if (typeof pattern !== 'string' || typeof targetPath !== 'string') return false
  const pat = normalizeGlobPath(pattern, options?.homeDir, true)
  const tgt = normalizeGlobPath(targetPath, options?.homeDir, false)
  if (!pat || !tgt) return false

  const caseInsensitive = options?.caseInsensitive === true
  let patSegs = pat.segments
  let tgtSegs = tgt.segments

  const patStartsWithGlobstar = pat.rootKind === 'relative' && patSegs[0] === '**'

  if (patStartsWithGlobstar) {
    // Leading `**/` matches relative, POSIX absolute, Windows drive, and `~/` paths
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
        if (dp[ti] && matchWildcardText(pSeg, tgtSegs[ti] ?? '', caseInsensitive, 'glob')) {
          next[ti + 1] = true
        }
      }
    }
    dp = next
  }

  return dp[tLen] ?? false
}

// ---------------------------------------------------------------------------
// Structured Shell Subcommand Splitter
// ---------------------------------------------------------------------------

export interface SplitShellSubcommandsResult {
  readonly subcommands: readonly string[]
  readonly truncated: boolean
}

const MAX_SHELL_SPLIT_DEPTH = 8
const MAX_SHELL_SUBCOMMANDS = 128

const POSIX_SHELL_WRAPPER_BASENAMES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'ksh',
  'fish',
])

const POWERSHELL_WRAPPER_BASENAMES: ReadonlySet<string> = new Set([
  'pwsh',
  'powershell',
])

const LEADING_SHELL_KEYWORDS: ReadonlySet<string> = new Set([
  '!',
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  'coproc',
])

const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-u',
  '-g',
  '-C',
  '-p',
  '-h',
  '-r',
  '-t',
  '-D',
  '-R',
  '-T',
  '-U',
  '--user',
  '--group',
  '--close-from',
  '--prompt',
  '--host',
  '--role',
  '--type',
  '--chdir',
  '--chroot',
  '--command-timeout',
  '--other-user',
])

const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-u',
  '-a',
  '--chdir',
  '--unset',
  '--argv0',
])

const POWERSHELL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-settingsfile',
  '-custompipename',
])

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

interface ShellWord {
  readonly raw: string
  readonly value: string
  readonly start: number
}

/**
 * Strip shell backslash-newline continuations (`\\\n` and `\\\r\n`) outside single quotes,
 * matching POSIX shell lexing rules so obfuscations like `r\\\nm -rf /` normalize to `rm -rf /`.
 */
function stripShellLineContinuations(command: string): string {
  if (!command.includes('\\')) return command
  let out = ''
  let inSingle = false
  let inDouble = false
  let i = 0

  while (i < command.length) {
    const ch = command[i] ?? ''
    const next = command[i + 1] ?? ''

    if (inSingle) {
      if (ch === "'") inSingle = false
      out += ch
      i += 1
      continue
    }

    if (ch === '\\') {
      if (next === '\n') {
        i += 2
        continue
      }
      if (next === '\r' && command[i + 2] === '\n') {
        i += 3
        continue
      }
      if (i + 1 < command.length) {
        out += ch + next
        i += 2
        continue
      }
      out += ch
      i += 1
      continue
    }

    if (inDouble) {
      if (ch === '"') inDouble = false
      out += ch
      i += 1
      continue
    }

    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    }
    out += ch
    i += 1
  }

  return out
}

function tokenizeShellWords(segment: string): ShellWord[] {
  const words: ShellWord[] = []
  let i = 0

  while (i < segment.length) {
    while (
      i < segment.length &&
      (segment[i] === ' ' || segment[i] === '\t' || segment[i] === '\r' || segment[i] === '\n')
    ) {
      i += 1
    }
    if (i >= segment.length) break

    const start = i
    let val = ''
    let inSingle = false
    let inDouble = false

    while (i < segment.length) {
      const ch = segment[i] ?? ''
      if (inSingle) {
        if (ch === "'") {
          inSingle = false
        } else {
          val += ch
        }
        i += 1
        continue
      }
      if (inDouble) {
        if (ch === '\\' && i + 1 < segment.length) {
          const next = segment[i + 1] ?? ''
          if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
            val += next
            i += 2
            continue
          }
        }
        if (ch === '"') {
          inDouble = false
        } else {
          val += ch
        }
        i += 1
        continue
      }

      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break
      if (ch === "'") {
        inSingle = true
        i += 1
        continue
      }
      if (ch === '"') {
        inDouble = true
        i += 1
        continue
      }
      if (ch === '\\' && i + 1 < segment.length) {
        val += segment[i + 1] ?? ''
        i += 2
        continue
      }
      val += ch
      i += 1
    }

    words.push({
      raw: segment.slice(start, i),
      value: val,
      start,
    })
  }

  return words
}

function basenameOfExecutable(word: string): string {
  const slashIdx = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'))
  return (slashIdx >= 0 ? word.slice(slashIdx + 1) : word).toLowerCase()
}

function stripExeSuffix(base: string): string {
  return base.endsWith('.exe') && base.length > 4 ? base.slice(0, -4) : base
}

function normalizedExecutableName(word: string): string {
  return stripExeSuffix(basenameOfExecutable(word))
}

const WINDOWS_DRIVE_WORD_RE = /^(?:["'])?[A-Za-z]:\\/

function normalizedExecutableNameFromWord(word: ShellWord): string {
  if (WINDOWS_DRIVE_WORD_RE.test(word.raw)) {
    const unquoted =
      (word.raw.startsWith('"') && word.raw.endsWith('"')) ||
      (word.raw.startsWith("'") && word.raw.endsWith("'"))
        ? word.raw.slice(1, -1)
        : word.raw
    return normalizedExecutableName(unquoted)
  }
  return normalizedExecutableName(word.value)
}

/**
 * Consume a single shell redirection (e.g. `2>/dev/null`, `> /dev/null`, `1>&2`,
 * `<in.txt`, `&>/dev/null`, `>>out`, `<<<"str"`, `>$(cmd)`) starting at `startIdx`
 * (after optional spaces/tabs). Returns the end index after the redirection, or `-1`
 * if no redirection starts there. Never consumes process substitutions `<(...)` / `>(...)`.
 */
function consumeOneRedirection(str: string, startIdx: number): number {
  let i = startIdx
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i += 1
  if (i >= str.length) return -1

  // Optional file descriptor digits (e.g. `2>/dev/null`, `1>&2`)
  let j = i
  while (j < str.length && (str[j] ?? '') >= '0' && (str[j] ?? '') <= '9') j += 1
  const hasFd = j > i

  let opEnd = -1
  if (!hasFd && str.startsWith('&>>', j)) {
    opEnd = j + 3
  } else if (!hasFd && str.startsWith('&>', j)) {
    opEnd = j + 2
  } else if (str.startsWith('<<<', j) || str.startsWith('<<-', j)) {
    opEnd = j + 3
  } else if (
    str.startsWith('<<', j) ||
    str.startsWith('<>', j) ||
    str.startsWith('>>', j) ||
    str.startsWith('>|', j) ||
    str.startsWith('>&', j) ||
    str.startsWith('<&', j)
  ) {
    opEnd = j + 2
  } else if ((str[j] === '>' || str[j] === '<') && str[j + 1] !== '(') {
    opEnd = j + 1
  } else {
    return -1
  }

  let k = opEnd
  while (k < str.length && (str[k] === ' ' || str[k] === '\t')) k += 1
  const wordStart = k
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let parenDepth = 0

  while (k < str.length) {
    const ch = str[k] ?? ''
    if (inSingle) {
      if (ch === "'") inSingle = false
      k += 1
      continue
    }
    if (inDouble) {
      if (ch === '\\') {
        k += 2
        continue
      }
      if (ch === '"') inDouble = false
      k += 1
      continue
    }
    if (inBacktick) {
      if (ch === '\\') {
        k += 2
        continue
      }
      if (ch === '`') inBacktick = false
      k += 1
      continue
    }
    if (ch === '\\') {
      k += 2
      continue
    }
    if (parenDepth > 0) {
      if (ch === "'") inSingle = true
      else if (ch === '"') inDouble = true
      else if (ch === '`') inBacktick = true
      else if (ch === '(') parenDepth += 1
      else if (ch === ')') parenDepth -= 1
      k += 1
      continue
    }
    if (ch === '$' && str[k + 1] === '(') {
      parenDepth += 1
      k += 2
      continue
    }
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === ';' ||
      ch === '|' ||
      ch === '&' ||
      ch === '(' ||
      ch === ')' ||
      ch === '<' ||
      ch === '>'
    ) {
      break
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '`') inBacktick = true
    k += 1
  }

  if (k === wordStart) return -1
  return k
}

function isOnlyShellRedirections(str: string): boolean {
  let pos = 0
  while (pos < str.length) {
    while (pos < str.length && (str[pos] === ' ' || str[pos] === '\t')) pos += 1
    if (pos >= str.length) return true
    const next = consumeOneRedirection(str, pos)
    if (next <= pos) return false
    pos = next
  }
  return true
}

function stripLeadingRedirectionsFromString(str: string): {
  readonly rest: string
  readonly stripped: string
} {
  let pos = 0
  while (pos < str.length) {
    const next = consumeOneRedirection(str, pos)
    if (next <= pos) break
    const afterChar = str[next]
    if (
      afterChar !== undefined &&
      afterChar !== ' ' &&
      afterChar !== '\t' &&
      afterChar !== '(' &&
      afterChar !== '{' &&
      afterChar !== '\n' &&
      afterChar !== '\r'
    ) {
      break
    }
    pos = next
  }
  return {
    stripped: str.slice(0, pos).trim(),
    rest: str.slice(pos).trim(),
  }
}

function splitTopLevelShellSegments(command: string): string[] {
  const segments: string[] = []
  let start = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let parenDepth = 0
  let braceDepth = 0
  let paramBraceDepth = 0
  let i = 0

  function pushSegment(endIdx: number): void {
    const piece = command.slice(start, endIdx).trim()
    if (piece.length > 0) segments.push(piece)
  }

  while (i < command.length) {
    const ch = command[i] ?? ''
    const next = command[i + 1] ?? ''

    if (inSingle) {
      if (ch === "'") inSingle = false
      i += 1
      continue
    }

    if (inDouble) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') {
        inDouble = false
        i += 1
        continue
      }
      if (ch === '$' && next === '(') {
        // Track nested $(...) inside double quotes
        let depth = 1
        i += 2
        let subSingle = false
        let subDouble = false
        let subBacktick = false
        while (i < command.length && depth > 0) {
          const c = command[i] ?? ''
          if (subSingle) {
            if (c === "'") subSingle = false
            i += 1
            continue
          }
          if (subDouble) {
            if (c === '\\') {
              i += 2
              continue
            }
            if (c === '"') subDouble = false
            i += 1
            continue
          }
          if (subBacktick) {
            if (c === '\\') {
              i += 2
              continue
            }
            if (c === '`') subBacktick = false
            i += 1
            continue
          }
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === "'") subSingle = true
          else if (c === '"') subDouble = true
          else if (c === '`') subBacktick = true
          else if (c === '(') depth += 1
          else if (c === ')') depth -= 1
          i += 1
        }
        continue
      }
      i += 1
      continue
    }

    if (inBacktick) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') inBacktick = false
      i += 1
      continue
    }

    if (ch === '\\') {
      i += 2
      continue
    }

    if (ch === "'") {
      inSingle = true
      i += 1
      continue
    }

    if (ch === '"') {
      inDouble = true
      i += 1
      continue
    }

    if (ch === '`') {
      inBacktick = true
      i += 1
      continue
    }

    if (ch === '(') {
      parenDepth += 1
      i += 1
      continue
    }

    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1
      i += 1
      continue
    }

    if (ch === '$' && next === '{') {
      paramBraceDepth += 1
      i += 2
      continue
    }

    if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth -= 1
      i += 1
      continue
    }

    if (
      ch === '{' &&
      (i === start || command[i - 1] === ' ' || command[i - 1] === '\t') &&
      (next === ' ' || next === '\t' || next === '\n' || next === '\r')
    ) {
      braceDepth += 1
      i += 1
      continue
    }

    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1
      i += 1
      continue
    }

    if (parenDepth === 0 && braceDepth === 0 && paramBraceDepth === 0) {
      // Unquoted shell comment starting at segment start or after whitespace
      if (ch === '#' && (i === start || command[i - 1] === ' ' || command[i - 1] === '\t')) {
        pushSegment(i)
        while (i < command.length && command[i] !== '\n') i += 1
        start = i + 1
        i += 1
        continue
      }

      if (ch === '\n' || ch === '\r') {
        pushSegment(i)
        if (ch === '\r' && next === '\n') i += 1
        start = i + 1
        i += 1
        continue
      }

      if ((ch === '&' && next === '&') || (ch === '|' && next === '|') || (ch === ';' && next === ';')) {
        pushSegment(i)
        i += 2
        start = i
        continue
      }

      if (ch === '|' && next === '&') {
        pushSegment(i)
        i += 2
        start = i
        continue
      }

      if (ch === ';' || ch === '|') {
        pushSegment(i)
        i += 1
        start = i
        continue
      }

      // Single `&` is a command separator ONLY when not part of `>&`, `<&`, or `&>`
      if (ch === '&') {
        const prev = i > 0 ? command[i - 1] : ''
        if (prev !== '>' && prev !== '<' && next !== '>') {
          pushSegment(i)
          i += 1
          start = i
          continue
        }
      }
    }

    i += 1
  }

  pushSegment(command.length)
  return segments
}

/**
 * Detect unquoted command-separator tokens (`;`, `&&`, `||`, `|`, `\n`, `\r`) inside
 * an arithmetic body so command lists disguised inside `$((...))` are never skipped.
 */
function containsShellCommandSeparator(body: string): boolean {
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let i = 0

  while (i < body.length) {
    const ch = body[i] ?? ''
    const next = body[i + 1] ?? ''
    if (inSingle) {
      if (ch === "'") inSingle = false
      i += 1
      continue
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      i += 1
      continue
    }
    if (inBacktick) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') inBacktick = false
      i += 1
      continue
    }
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === "'") {
      inSingle = true
      i += 1
      continue
    }
    if (ch === '"') {
      inDouble = true
      i += 1
      continue
    }
    if (ch === '`') {
      inBacktick = true
      i += 1
      continue
    }
    if (
      ch === ';' ||
      ch === '|' ||
      ch === '\n' ||
      ch === '\r' ||
      (ch === '&' && next === '&')
    ) {
      return true
    }
    i += 1
  }
  return false
}

function extractInlineSubstitutions(
  segment: string,
  onTruncated?: () => void,
  arithDepth = 0,
): string[] {
  const extracted: string[] = []
  let inSingle = false
  let inDouble = false
  let i = 0

  while (i < segment.length) {
    const ch = segment[i] ?? ''
    const next = segment[i + 1] ?? ''

    if (inSingle) {
      if (ch === "'") inSingle = false
      i += 1
      continue
    }

    if (ch === '\\') {
      i += 2
      continue
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      i += 1
      continue
    }

    if (ch === "'" && !inDouble) {
      inSingle = true
      i += 1
      continue
    }

    // Arithmetic expansion $((...)) OR Bash command-substitution subshell disambiguation $((cmd); other)
    if (ch === '$' && next === '(' && segment[i + 2] === '(') {
      const outerInnerStart = i + 2
      let depth = 2
      let secondParenCloseIdx = -1
      let subSingle = false
      let subDouble = false
      let subBacktick = false
      i += 3
      while (i < segment.length && depth > 0) {
        const c = segment[i] ?? ''
        if (subSingle) {
          if (c === "'") subSingle = false
          i += 1
          continue
        }
        if (subDouble) {
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === '"') subDouble = false
          i += 1
          continue
        }
        if (subBacktick) {
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === '`') subBacktick = false
          i += 1
          continue
        }
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === "'") subSingle = true
        else if (c === '"') subDouble = true
        else if (c === '`') subBacktick = true
        else if (c === '(') depth += 1
        else if (c === ')') {
          if (depth === 2 && secondParenCloseIdx === -1) {
            secondParenCloseIdx = i
          }
          depth -= 1
        }
        i += 1
      }

      if (depth === 0) {
        const outerCloseIdx = i - 1
        if (secondParenCloseIdx !== outerCloseIdx - 1) {
          // Bash disambiguation trap: `$( (cmd); other )` is a command substitution!
          const fullInner = segment.slice(outerInnerStart, outerCloseIdx).trim()
          if (fullInner.length > 0) extracted.push(fullInner)
        } else {
          // Syntactically `$(( expr ))`: scan inside for `;`, `&&`, `||`, `|`, nested `$(...)`, and backticks
          const arithBody = segment.slice(outerInnerStart + 1, outerCloseIdx - 1).trim()
          if (arithBody.length > 0) {
            if (containsShellCommandSeparator(arithBody)) {
              extracted.push(arithBody)
            } else if (arithDepth >= MAX_SHELL_SPLIT_DEPTH) {
              onTruncated?.()
              return extracted
            } else {
              const nested = extractInlineSubstitutions(arithBody, onTruncated, arithDepth + 1)
              for (const sub of nested) extracted.push(sub)
            }
          }
        }
      } else {
        // Unbalanced `$((`: fail safely by scanning remainder for embedded substitutions/commands
        const remainder = segment.slice(outerInnerStart).trim()
        if (remainder.length > 0) extracted.push(remainder)
      }
      continue
    }

    // Command substitution $(...) or unquoted process substitution <(...) / >(...)
    if (
      (ch === '$' && next === '(') ||
      (!inDouble && (ch === '<' || ch === '>') && next === '(')
    ) {
      const innerStart = i + 2
      i = innerStart
      let depth = 1
      let subSingle = false
      let subDouble = false
      let subBacktick = false
      while (i < segment.length && depth > 0) {
        const c = segment[i] ?? ''
        if (subSingle) {
          if (c === "'") subSingle = false
          i += 1
          continue
        }
        if (subDouble) {
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === '"') subDouble = false
          i += 1
          continue
        }
        if (subBacktick) {
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === '`') subBacktick = false
          i += 1
          continue
        }
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === "'") subSingle = true
        else if (c === '"') subDouble = true
        else if (c === '`') subBacktick = true
        else if (c === '(') depth += 1
        else if (c === ')') depth -= 1
        i += 1
      }
      if (depth === 0) {
        const inner = segment.slice(innerStart, i - 1).trim()
        if (inner.length > 0) extracted.push(inner)
      }
      continue
    }

    // Backtick substitution `...` (active unquoted and inside double quotes)
    if (ch === '`') {
      i += 1
      let inner = ''
      while (i < segment.length) {
        const c = segment[i] ?? ''
        if (c === '\\' && i + 1 < segment.length) {
          const escaped = segment[i + 1] ?? ''
          if (escaped === '`' || escaped === '\\' || escaped === '$') {
            inner += escaped
            i += 2
            continue
          }
        }
        if (c === '`') {
          i += 1
          break
        }
        inner += c
        i += 1
      }
      const trimmedInner = inner.trim()
      if (trimmedInner.length > 0) extracted.push(trimmedInner)
      continue
    }

    i += 1
  }

  return extracted
}

function findMatchingParenClose(str: string): number {
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i] ?? ''
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inBacktick) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '`') inBacktick = false
      continue
    }
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '`') inBacktick = true
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findMatchingBraceClose(str: string): number {
  let depth = 1
  let paramBraceDepth = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  for (let i = 1; i < str.length; i += 1) {
    const ch = str[i] ?? ''
    const next = str[i + 1] ?? ''
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inBacktick) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '`') inBacktick = false
      continue
    }
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '`') inBacktick = true
    else if (ch === '$' && next === '{') {
      paramBraceDepth += 1
      i += 1
    } else if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth -= 1
    } else if (
      ch === '{' &&
      (next === ' ' || next === '\t' || next === '\n' || next === '\r') &&
      (str[i - 1] === ' ' ||
        str[i - 1] === '\t' ||
        str[i - 1] === '\n' ||
        str[i - 1] === '\r' ||
        str[i - 1] === ';' ||
        str[i - 1] === '&' ||
        str[i - 1] === '|' ||
        str[i - 1] === '(')
    ) {
      depth += 1
    } else if (ch === '}' && paramBraceDepth === 0) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

interface UnwrappedGroupResult {
  readonly inner: string
  readonly redirParts: readonly string[]
}

function stripWrappingSubshellOrGroup(segment: string): UnwrappedGroupResult | undefined {
  const { rest, stripped: leadingRedirs } = stripLeadingRedirectionsFromString(segment)
  if (rest.length === 0) return undefined

  if (rest.startsWith('(')) {
    const closeIdx = findMatchingParenClose(rest)
    if (closeIdx > 0) {
      const trailing = rest.slice(closeIdx + 1).trim()
      if (trailing.length === 0 || isOnlyShellRedirections(trailing)) {
        const redirParts: string[] = []
        if (leadingRedirs.length > 0) redirParts.push(leadingRedirs)
        if (trailing.length > 0) redirParts.push(trailing)
        return {
          inner: rest.slice(1, closeIdx).trim(),
          redirParts,
        }
      }
    }
  }

  if (
    rest.startsWith('{') &&
    (rest[1] === ' ' || rest[1] === '\t' || rest[1] === '\n' || rest[1] === '\r')
  ) {
    const closeIdx = findMatchingBraceClose(rest)
    if (closeIdx > 0) {
      const trailing = rest.slice(closeIdx + 1).trim()
      if (trailing.length === 0 || isOnlyShellRedirections(trailing)) {
        const redirParts: string[] = []
        if (leadingRedirs.length > 0) redirParts.push(leadingRedirs)
        if (trailing.length > 0) redirParts.push(trailing)
        return {
          inner: rest.slice(1, closeIdx).trim(),
          redirParts,
        }
      }
    }
  }

  return undefined
}

function extractPosixShellScript(words: readonly ShellWord[], cmdIdx: number): string | undefined {
  let foundC = false
  let j = cmdIdx + 1
  while (j < words.length) {
    const arg = words[j]?.value ?? ''
    if (foundC) {
      if (arg === '--') {
        const nextScript = words[j + 1]?.value.trim()
        return nextScript && nextScript.length > 0 ? nextScript : undefined
      }
      const script = arg.trim()
      return script.length > 0 ? script : undefined
    }

    if (arg === '--') break
    if (arg === '--command') {
      foundC = true
      j += 1
      continue
    }
    if (arg.startsWith('--command=')) {
      const script = arg.slice('--command='.length).trim()
      return script.length > 0 ? script : undefined
    }
    if (arg === '--rcfile' || arg === '--init-file') {
      j += 2
      continue
    }
    if (arg.startsWith('--')) {
      j += 1
      continue
    }
    if (arg.startsWith('+') && arg.length > 1) {
      if (arg.slice(1).includes('o')) {
        j += 2
      } else {
        j += 1
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const cluster = arg.slice(1)
      if (cluster.includes('c')) {
        foundC = true
      }
      if (cluster.includes('o')) {
        j += 2
      } else {
        j += 1
      }
      continue
    }
    // Non-flag argument before `-c` is a script path, not inline `-c`
    break
  }
  return undefined
}

function extractPowerShellScript(words: readonly ShellWord[], cmdIdx: number): string | undefined {
  let j = cmdIdx + 1
  while (j < words.length) {
    const arg = words[j]?.value ?? ''
    const lower = arg.toLowerCase()
    if (lower === '-c' || lower === '-cmd' || lower === '-command') {
      let scriptStart = j + 1
      if (words[scriptStart]?.value === '--') scriptStart += 1
      if (scriptStart >= words.length) return undefined
      const script = words
        .slice(scriptStart)
        .map((w) => w.value)
        .join(' ')
        .trim()
      return script.length > 0 ? script : undefined
    }
    if (POWERSHELL_VALUE_FLAGS.has(lower)) {
      j += 2
      continue
    }
    if (lower.startsWith('-')) {
      j += 1
      continue
    }
    break
  }
  return undefined
}

function extractCmdExeScript(words: readonly ShellWord[], cmdIdx: number): string | undefined {
  let j = cmdIdx + 1
  while (j < words.length) {
    const raw = words[j]?.value ?? ''
    const lower = raw.toLowerCase()
    if (lower === '/c' || lower === '/k') {
      if (j + 1 >= words.length) return undefined
      const script = words
        .slice(j + 1)
        .map((w) => w.value)
        .join(' ')
        .trim()
      return script.length > 0 ? script : undefined
    }
    if ((lower.startsWith('/c') || lower.startsWith('/k')) && raw.length > 2) {
      const head = raw.slice(2)
      const tail = words
        .slice(j + 1)
        .map((w) => w.value)
        .join(' ')
      const script = (tail.length > 0 ? `${head} ${tail}` : head).trim()
      return script.length > 0 ? script : undefined
    }
    if (lower.startsWith('/')) {
      j += 1
      continue
    }
    break
  }
  return undefined
}

function extractWrappedCommands(segment: string): string[] {
  const words = tokenizeShellWords(segment)
  if (words.length === 0) return []

  const extracted: string[] = []
  let idx = 0
  let unwrappedPrefixStart = -1

  // Iteratively strip leading redirections, shell control keywords, env assignments,
  // and prefix wrappers (`sudo`, `env`, `command`, `nohup`, `time`, `exec`)
  while (idx < words.length) {
    const word = words[idx]
    if (!word) break

    // Leading redirection (e.g. `2>/dev/null rm -rf /`, `> /dev/null cmd`, `<in.txt cmd`)
    const redirEnd = consumeOneRedirection(segment, word.start)
    if (redirEnd > word.start) {
      while (idx < words.length && (words[idx]?.start ?? segment.length) < redirEnd) {
        idx += 1
      }
      unwrappedPrefixStart = idx
      continue
    }

    // Leading unquoted shell keywords (`!`, `if`, `then`, `elif`, `else`, `do`, `while`, `until`, `coproc`)
    if (word.raw === word.value && LEADING_SHELL_KEYWORDS.has(word.value)) {
      idx += 1
      if (
        word.value === 'coproc' &&
        idx + 1 < words.length &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[idx]?.value ?? '') &&
        ((words[idx + 1]?.raw ?? '').startsWith('{') || (words[idx + 1]?.raw ?? '').startsWith('('))
      ) {
        idx += 1
      }
      unwrappedPrefixStart = idx
      continue
    }

    // Leading env assignment (`FOO=bar cmd`)
    if (
      ENV_ASSIGNMENT_RE.test(word.value) &&
      !word.raw.startsWith("'") &&
      !word.raw.startsWith('"')
    ) {
      idx += 1
      unwrappedPrefixStart = idx
      continue
    }

    const base = normalizedExecutableNameFromWord(word)
    if (base === 'sudo') {
      const sudoRest = segment.slice(word.start + word.raw.length).trim()
      const normalizedSudo = sudoRest.length > 0 ? `sudo ${sudoRest}` : 'sudo'
      if (normalizedSudo !== segment) {
        extracted.push(normalizedSudo)
      }

      idx += 1
      while (idx < words.length) {
        const arg = words[idx]?.value ?? ''
        if (arg === '--') {
          idx += 1
          break
        }
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          idx += 1
          continue
        }
        if (!arg.startsWith('-') || arg === '-') break
        idx += 1
        if (SUDO_VALUE_FLAGS.has(arg)) {
          if (idx < words.length) idx += 1
          continue
        }
        if (!arg.startsWith('--') && arg.length > 2) {
          for (let k = 1; k < arg.length; k += 1) {
            const flag = `-${arg[k] ?? ''}`
            if (SUDO_VALUE_FLAGS.has(flag)) {
              if (k === arg.length - 1 && idx < words.length) {
                idx += 1
              }
              break
            }
          }
        }
      }
      unwrappedPrefixStart = idx
      continue
    }

    if (base === 'env') {
      idx += 1
      let consumedSplitString = false
      while (idx < words.length) {
        const arg = words[idx]?.value ?? ''
        if (arg === '--') {
          idx += 1
          break
        }
        if (arg === '-') {
          idx += 1
          continue
        }
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          idx += 1
          continue
        }
        if (arg === '-S' || arg === '--split-string') {
          if (idx + 1 < words.length) {
            const splitStr = words[idx + 1]?.value.trim() ?? ''
            const trailing = words
              .slice(idx + 2)
              .map((w) => w.raw)
              .join(' ')
              .trim()
            const combined = trailing.length > 0 ? `${splitStr} ${trailing}`.trim() : splitStr
            if (combined.length > 0 && combined !== segment) {
              extracted.push(combined)
            }
          }
          consumedSplitString = true
          idx = words.length
          break
        }
        if (arg.startsWith('--split-string=')) {
          const splitStr = arg.slice('--split-string='.length).trim()
          const trailing = words
            .slice(idx + 1)
            .map((w) => w.raw)
            .join(' ')
            .trim()
          const combined = trailing.length > 0 ? `${splitStr} ${trailing}`.trim() : splitStr
          if (combined.length > 0 && combined !== segment) {
            extracted.push(combined)
          }
          consumedSplitString = true
          idx = words.length
          break
        }
        if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
          let handledValue = false
          for (let k = 1; k < arg.length; k += 1) {
            const flagChar = arg[k] ?? ''
            if (flagChar === 'S') {
              const inlineSplit = arg.slice(k + 1).trim()
              if (inlineSplit.length > 0) {
                const trailing = words
                  .slice(idx + 1)
                  .map((w) => w.raw)
                  .join(' ')
                  .trim()
                const combined =
                  trailing.length > 0 ? `${inlineSplit} ${trailing}`.trim() : inlineSplit
                if (combined.length > 0 && combined !== segment) extracted.push(combined)
              } else if (idx + 1 < words.length) {
                const splitStr = words[idx + 1]?.value.trim() ?? ''
                const trailing = words
                  .slice(idx + 2)
                  .map((w) => w.raw)
                  .join(' ')
                  .trim()
                const combined = trailing.length > 0 ? `${splitStr} ${trailing}`.trim() : splitStr
                if (combined.length > 0 && combined !== segment) extracted.push(combined)
              }
              consumedSplitString = true
              idx = words.length
              handledValue = true
              break
            }
            if (flagChar === 'C' || flagChar === 'u' || flagChar === 'a') {
              idx += 1
              if (k === arg.length - 1 && idx < words.length) {
                idx += 1
              }
              handledValue = true
              break
            }
          }
          if (consumedSplitString) break
          if (!handledValue) idx += 1
          continue
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          idx += 2
          continue
        }
        if (arg.startsWith('-')) {
          idx += 1
          continue
        }
        break
      }
      if (consumedSplitString) {
        return extracted
      }
      unwrappedPrefixStart = idx
      continue
    }

    if (base === 'command' || base === 'nohup' || base === 'time' || base === 'exec') {
      idx += 1
      while (idx < words.length && (words[idx]?.value ?? '').startsWith('-')) {
        const arg = words[idx]?.value ?? ''
        idx += 1
        if (arg === '--') break
        if (base === 'exec' && arg === '-a' && idx < words.length) {
          idx += 1
        }
      }
      unwrappedPrefixStart = idx
      continue
    }

    break
  }

  if (unwrappedPrefixStart > 0 && unwrappedPrefixStart < words.length) {
    const targetWord = words[unwrappedPrefixStart]
    if (targetWord) {
      const restCmd = segment.slice(targetWord.start).trim()
      if (restCmd.length > 0 && restCmd !== segment) {
        extracted.push(restCmd)
      }
    }
  }

  const cmdWord = words[idx]
  if (!cmdWord) return extracted

  const execBase = normalizedExecutableNameFromWord(cmdWord)

  // POSIX shells (`bash -c`, `bash -ce`, `sh -euo pipefail -c`, `bash -c --`, `bash.exe -c`, ...)
  if (POSIX_SHELL_WRAPPER_BASENAMES.has(execBase)) {
    const script = extractPosixShellScript(words, idx)
    if (script) extracted.push(script)
  } else if (POWERSHELL_WRAPPER_BASENAMES.has(execBase)) {
    const script = extractPowerShellScript(words, idx)
    if (script) extracted.push(script)
  } else if (execBase === 'cmd') {
    const script = extractCmdExeScript(words, idx)
    if (script) extracted.push(script)
  } else if (execBase === 'eval' && idx + 1 < words.length) {
    const joined = words
      .slice(idx + 1)
      .map((w) => w.value)
      .join(' ')
      .trim()
    if (joined.length > 0) {
      extracted.push(joined)
    }
  }

  return extracted
}

/**
 * Split a compound shell command into every atomic command segment and report whether
 * safe parsing complexity limits (`MAX_SHELL_SPLIT_DEPTH` or `MAX_SHELL_SUBCOMMANDS`)
 * were exceeded so callers can fail closed.
 */
export function splitShellSubcommandsDetailed(command: string): SplitShellSubcommandsResult {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { subcommands: [], truncated: false }
  }

  const cleanedCommand = stripShellLineContinuations(command)
  const results: string[] = []
  const seen = new Set<string>()
  const walkedInputs = new Set<string>()
  let totalAtomicVisited = 0
  let truncated = false

  function addAtomic(cmd: string): boolean {
    const trimmed = cmd.trim()
    if (trimmed.length === 0) return true
    totalAtomicVisited += 1
    if (totalAtomicVisited > MAX_SHELL_SUBCOMMANDS) {
      truncated = true
      return false
    }
    if (seen.has(trimmed)) return true
    if (results.length >= MAX_SHELL_SUBCOMMANDS) {
      truncated = true
      return false
    }
    seen.add(trimmed)
    results.push(trimmed)
    return true
  }

  function walk(raw: string, depth: number): void {
    if (depth > MAX_SHELL_SPLIT_DEPTH) {
      truncated = true
      return
    }
    if (truncated) return

    const normalizedRaw = stripShellLineContinuations(raw).trim()
    if (normalizedRaw.length === 0) return
    if (depth > 0 && walkedInputs.has(normalizedRaw)) return
    walkedInputs.add(normalizedRaw)

    const topSegments = splitTopLevelShellSegments(normalizedRaw)

    for (const seg of topSegments) {
      if (truncated) break

      const unwrappedGroup = stripWrappingSubshellOrGroup(seg)
      if (unwrappedGroup !== undefined) {
        // Scan stripped leading/trailing redirections for embedded substitutions (e.g. `(ok) >$(rm -rf /)`)
        for (const redir of unwrappedGroup.redirParts) {
          const redirSubs = extractInlineSubstitutions(redir, () => {
            truncated = true
          })
          for (const sub of redirSubs) {
            walk(sub, depth + 1)
            if (truncated) break
          }
          if (truncated) break
        }
        if (!truncated) {
          walk(unwrappedGroup.inner, depth + 1)
        }
        continue
      }

      if (!addAtomic(seg)) break

      const substitutions = extractInlineSubstitutions(seg, () => {
        truncated = true
      })
      for (const sub of substitutions) {
        walk(sub, depth + 1)
        if (truncated) break
      }
      if (truncated) break

      const wrapped = extractWrappedCommands(seg)
      for (const inner of wrapped) {
        walk(inner, depth + 1)
        if (truncated) break
      }
    }
  }

  walk(cleanedCommand, 0)
  return { subcommands: results, truncated }
}

/**
 * Split a compound shell command into every atomic command segment across unquoted
 * `&&`, `||`, `;`, `|`, `&`, newlines, subshells `(...)`, brace groups `{ ...; }`,
 * command/arithmetic substitutions `$(...)` / `$((...))` / backticks, leading keywords
 * & redirections, prefix wrappers (`sudo`, `env`, ...), and shell wrappers
 * (`bash -c`, `sh -c`, `zsh -lc`, `pwsh -Command`, `cmd /c`, `eval`).
 */
export function splitShellSubcommands(command: string): readonly string[] {
  return splitShellSubcommandsDetailed(command).subcommands
}

// ---------------------------------------------------------------------------
// Unified 4-State Permission Evaluation Engine
// ---------------------------------------------------------------------------

export interface MetisPermissionEvalRequest {
  readonly capability: MetisCapabilityId
  readonly path?: string
  readonly inWorkspace?: boolean
  readonly command?: string
  readonly network?: 'allow' | 'deny'
  readonly background?: boolean
  readonly timeoutMs?: number
  readonly domain?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly annotations?: McpToolAnnotations
  readonly targetRole?: string
  readonly workOp?: string
  readonly configOp?: string
}

export interface EvaluateMetisPermissionInput {
  readonly role: MetisRoleSpec
  readonly request: MetisPermissionEvalRequest
  readonly globalBaseline?: MetisGlobalPermissionBaseline
  readonly sessionGrants?: readonly MetisSessionGrant[]
  readonly onAskOverride?: MetisOnAskPolicy
  readonly homeDir?: string
  readonly caseInsensitive?: boolean
}

export type MetisPermissionEvaluationSource =
  | 'global_baseline'
  | 'role_capability'
  | 'role_rule'
  | 'role_default'
  | 'capability_default'
  | 'session_grant'
  | 'on_ask_deny'

export interface MetisPermissionEvaluationResult {
  readonly effect: MetisPermissionEffect
  readonly effectiveDecision: 'allow' | 'ask' | 'ask_strict' | 'deny'
  readonly source: MetisPermissionEvaluationSource
  readonly matchedRule?: MetisPermissionRule
  readonly grantId?: string
  readonly reason?: string
}

const EFFECT_STRICTNESS: Readonly<Record<MetisPermissionEffect, number>> = {
  allow: 0,
  ask: 1,
  ask_strict: 2,
  deny: 3,
}

const SOURCE_PRIORITY_ON_TIE: Readonly<Record<MetisPermissionEvaluationSource, number>> = {
  global_baseline: 7,
  role_capability: 6,
  role_rule: 5,
  on_ask_deny: 4,
  role_default: 3,
  capability_default: 2,
  session_grant: 1,
}

function parseMcpCapabilityParts(
  capability: MetisCapabilityId,
): { readonly server?: string; readonly tool?: string } {
  if (!capability.startsWith('mcp:')) return {}
  const rest = capability.slice(4)
  if (rest === '*') return {}
  const slashIdx = rest.indexOf('/')
  if (slashIdx === -1) return { server: rest }
  const server = rest.slice(0, slashIdx)
  const tool = rest.slice(slashIdx + 1)
  return {
    server,
    ...(tool !== '*' && tool.length > 0 ? { tool } : {}),
  }
}

function resolveRequestMcpInfo(request: MetisPermissionEvalRequest): {
  readonly server?: string
  readonly tool?: string
} {
  const fromCap = parseMcpCapabilityParts(request.capability)
  return {
    server: request.mcpServer ?? fromCap.server,
    tool: request.mcpTool ?? fromCap.tool,
  }
}

/**
 * Match a rule/grant capability against a request capability, returning a capability
 * specificity score (`> 0`) when matched or `-1` when not matched.
 */
function matchCapabilitySpecificity(
  ruleCapability: MetisCapabilityId,
  request: MetisPermissionEvalRequest,
): number {
  if (ruleCapability === request.capability) {
    if (ruleCapability === 'mcp:*') return 50
    if (ruleCapability.startsWith('mcp:')) {
      const parts = parseMcpCapabilityParts(ruleCapability)
      return parts.tool !== undefined ? 350 : 200
    }
    return 100
  }

  if (!ruleCapability.startsWith('mcp:') || !request.capability.startsWith('mcp:')) {
    return -1
  }

  if (ruleCapability === 'mcp:*') {
    return 50
  }

  const ruleParts = parseMcpCapabilityParts(ruleCapability)
  const reqParts = resolveRequestMcpInfo(request)

  if (!ruleParts.server || !reqParts.server) return -1
  if (ruleParts.server.toLowerCase() !== reqParts.server.toLowerCase()) return -1

  if (ruleParts.tool === undefined) {
    // `mcp:<server>` or `mcp:<server>/*` matches any tool on that server
    return 200
  }
  if (reqParts.tool !== undefined && ruleParts.tool.toLowerCase() === reqParts.tool.toLowerCase()) {
    return 350
  }
  return -1
}

function isCapabilityAuthorizedByRole(
  roleCapabilities: readonly MetisCapabilityId[],
  request: MetisPermissionEvalRequest,
): boolean {
  for (const cap of roleCapabilities) {
    if (matchCapabilitySpecificity(cap, request) > 0) return true
  }
  return false
}

function collapseCommandWhitespace(raw: string): string {
  let out = ''
  let inSingle = false
  let inDouble = false
  let prevSpace = false

  const trimmed = raw.trim()
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? ''
    if (inSingle) {
      if (ch === "'") inSingle = false
      out += ch
      prevSpace = false
      continue
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < trimmed.length) {
        out += ch + (trimmed[i + 1] ?? '')
        i += 1
        prevSpace = false
        continue
      }
      if (ch === '"') inDouble = false
      out += ch
      prevSpace = false
      continue
    }
    if (ch === "'") {
      inSingle = true
      out += ch
      prevSpace = false
    } else if (ch === '"') {
      inDouble = true
      out += ch
      prevSpace = false
    } else if (ch === ' ' || ch === '\t') {
      if (!prevSpace) {
        out += ' '
        prevSpace = true
      }
    } else {
      out += ch
      prevSpace = false
    }
  }
  return out
}

interface NormalizedCommandArgv {
  readonly exec: string
  readonly args: readonly string[]
  readonly normalized: string
}

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
])

const GIT_PUSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--repo',
  '--receive-pack',
  '--exec',
  '-o',
  '--push-option',
])

function parseNormalizedCommandArgv(command: string): NormalizedCommandArgv | undefined {
  const cleaned = stripShellLineContinuations(command)
  const rawWords = tokenizeShellWords(cleaned)
  if (rawWords.length === 0) return undefined

  // Filter out shell redirections anywhere in the command (leading, middle, trailing)
  const words: ShellWord[] = []
  let i = 0
  while (i < rawWords.length) {
    const word = rawWords[i]
    if (!word) break
    const redirEnd = consumeOneRedirection(cleaned, word.start)
    if (redirEnd > word.start) {
      while (i < rawWords.length && (rawWords[i]?.start ?? cleaned.length) < redirEnd) {
        i += 1
      }
      continue
    }
    words.push(word)
    i += 1
  }

  // Strip any remaining leading unquoted keywords or env assignments
  let startIdx = 0
  while (startIdx < words.length) {
    const w = words[startIdx]
    if (!w) break
    if (w.raw === w.value && LEADING_SHELL_KEYWORDS.has(w.value)) {
      startIdx += 1
      continue
    }
    if (ENV_ASSIGNMENT_RE.test(w.value) && !w.raw.startsWith("'") && !w.raw.startsWith('"')) {
      startIdx += 1
      continue
    }
    break
  }

  const execWord = words[startIdx]
  if (!execWord) return undefined

  const exec = normalizedExecutableNameFromWord(execWord)
  if (exec.length === 0) return undefined

  const args = words.slice(startIdx + 1).map((w) => w.value)
  const normalized = args.length > 0 ? `${exec} ${args.join(' ')}` : exec
  return { exec, args, normalized }
}

function isCatastrophicRmTarget(rawTarget: string, homeDir?: string): boolean {
  const trimmed = rawTarget.trim()
  if (trimmed.length === 0) return false
  const unified = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/')

  if (
    unified === '/' ||
    unified === '/*' ||
    unified === '/.' ||
    unified === '~' ||
    unified === '~/' ||
    unified === '~/*' ||
    unified === '~/.' ||
    unified === '$HOME' ||
    unified === '$HOME/' ||
    unified === '$HOME/*' ||
    unified === '${HOME}' ||
    unified === '${HOME}/' ||
    unified === '${HOME}/*'
  ) {
    return true
  }

  // Resolve `.` and `..` on POSIX root or home paths (e.g. `/foo/..`, `/./*`, `~/foo/..`)
  const norm = normalizeGlobPath(unified, homeDir, false)
  if (!norm) return false

  if (norm.rootKind === 'posix') {
    if (norm.segments.length === 0) return true
    if (norm.segments.length === 1 && norm.segments[0] === '*') return true
  } else if (norm.rootKind === 'home') {
    if (norm.segments.length === 0) return true
    if (norm.segments.length === 1 && norm.segments[0] === '*') return true
  }

  if (homeDir !== undefined && homeDir.trim().length > 0) {
    const normHome = normalizeGlobPath(homeDir, undefined, false)
    if (
      normHome &&
      normHome.rootKind === norm.rootKind &&
      normHome.driveLetter === norm.driveLetter &&
      normHome.segments.length > 0
    ) {
      const samePrefix = normHome.segments.every((seg, idx) => norm.segments[idx] === seg)
      if (
        samePrefix &&
        (norm.segments.length === normHome.segments.length ||
          (norm.segments.length === normHome.segments.length + 1 &&
            norm.segments[normHome.segments.length] === '*'))
      ) {
        return true
      }
    }
  }

  return false
}

function analyzeRmCommand(
  argv: NormalizedCommandArgv,
  homeDir?: string,
): { readonly recursiveForce: boolean; readonly catastrophic: boolean } {
  if (argv.exec !== 'rm') return { recursiveForce: false, catastrophic: false }

  let hasRecursive = false
  let hasForce = false
  let endOfOptions = false
  const targets: string[] = []

  for (const arg of argv.args) {
    if (!endOfOptions) {
      if (arg === '--') {
        endOfOptions = true
        continue
      }
      if (arg === '--recursive') {
        hasRecursive = true
        continue
      }
      if (arg === '--force') {
        hasForce = true
        continue
      }
      if (arg.startsWith('--')) {
        continue
      }
      if (arg.startsWith('-') && arg.length > 1) {
        for (let k = 1; k < arg.length; k += 1) {
          const flag = arg[k]
          if (flag === 'r' || flag === 'R') hasRecursive = true
          else if (flag === 'f') hasForce = true
        }
        continue
      }
    }
    targets.push(arg)
  }

  if (!hasRecursive || !hasForce) {
    return { recursiveForce: false, catastrophic: false }
  }

  const catastrophic = targets.some((t) => isCatastrophicRmTarget(t, homeDir))
  return { recursiveForce: true, catastrophic }
}

function isGitForcePushCommand(argv: NormalizedCommandArgv): boolean {
  if (argv.exec !== 'git') return false

  let i = 0
  let subcommand: string | undefined
  while (i < argv.args.length) {
    const arg = argv.args[i] ?? ''
    if (arg === '--') break
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i += 1
      continue
    }
    subcommand = arg.toLowerCase()
    i += 1
    break
  }

  if (subcommand !== 'push') return false

  let endOfOptions = false
  while (i < argv.args.length) {
    const arg = argv.args[i] ?? ''
    if (!endOfOptions) {
      if (arg === '--') {
        endOfOptions = true
        i += 1
        continue
      }
      if (
        arg === '--force' ||
        arg === '-f' ||
        arg === '--force-with-lease' ||
        arg.startsWith('--force-with-lease=') ||
        arg === '--force-if-includes'
      ) {
        return true
      }
      if (GIT_PUSH_VALUE_FLAGS.has(arg)) {
        i += 2
        continue
      }
      if (arg.startsWith('--')) {
        i += 1
        continue
      }
      if (arg.startsWith('-') && arg.length > 1) {
        if (arg.slice(1).includes('f')) return true
        i += 1
        continue
      }
    }
    // Positional refspec with leading `+` (e.g. `git push origin +main`, `git push origin +HEAD:main`)
    if (arg.startsWith('+') && arg.length > 1) {
      return true
    }
    i += 1
  }

  return false
}

function matchesSemanticCommandPattern(
  normPat: string,
  argv: NormalizedCommandArgv,
  homeDir?: string,
): boolean {
  if (normPat === 'rm -rf /' || normPat === 'rm -rf ~' || normPat === 'rm -rf /*') {
    const rm = analyzeRmCommand(argv, homeDir)
    return rm.recursiveForce && rm.catastrophic
  }
  if (normPat === 'rm -rf *') {
    const rm = analyzeRmCommand(argv, homeDir)
    return rm.recursiveForce
  }
  if (normPat === 'git push --force*' || normPat === 'git push -f*') {
    return isGitForcePushCommand(argv)
  }
  if (normPat === 'sudo *' || normPat === 'sudo') {
    return argv.exec === 'sudo'
  }
  return false
}

interface CommandMatchOptions {
  readonly restrictive?: boolean
  readonly homeDir?: string
}

function matchCommandPattern(
  pattern: string,
  command: string,
  options?: CommandMatchOptions,
): boolean {
  const trimmedPat = pattern.trim()
  const trimmedCmd = command.trim()
  if (trimmedPat.length === 0 || trimmedCmd.length === 0) return false

  // Direct escape-aware exact/wildcard match (preserves literal grants from `escapeCommandPatternLiteral`)
  if (matchWildcardText(trimmedPat, trimmedCmd, false, 'command')) {
    return true
  }

  const normPat = collapseCommandWhitespace(trimmedPat)
  const normCmd = collapseCommandWhitespace(trimmedCmd)
  if (normPat.length === 0 || normCmd.length === 0) return false
  if (matchWildcardText(normPat, normCmd, false, 'command')) {
    return true
  }

  // For restrictive rules (`deny`, `ask_strict`, `ask`), also normalize executable path/quoting/redirections
  // and evaluate semantic redline patterns so wrappers, quotes, paths, and flag reordering cannot bypass rules.
  if (options?.restrictive) {
    const argv = parseNormalizedCommandArgv(trimmedCmd)
    if (argv) {
      if (matchWildcardText(normPat, argv.normalized, false, 'command')) {
        return true
      }
      if (matchesSemanticCommandPattern(normPat, argv, options.homeDir)) {
        return true
      }
    }
  }

  return false
}

function scorePathPattern(pattern: string): number {
  const norm = normalizeSlashes(pattern.trim(), true)
  const hasGlobstar = norm.split('/').some((seg) => seg === '**')
  const hasWildcard = hasUnescapedWildcard(norm, 'glob')
  if (!hasWildcard) {
    return 400 + norm.length
  }
  const segs = norm.split('/').filter((s) => s.length > 0)
  let concreteSegs = 0
  let literalChars = 0
  for (const seg of segs) {
    if (seg === '**') continue
    if (!hasUnescapedWildcard(seg, 'glob')) {
      concreteSegs += 1
    }
    for (const tok of tokenizeWildcardPattern(seg, false, 'glob')) {
      if (tok.kind === 'char') literalChars += 1
    }
  }
  const base = hasGlobstar ? 100 : 200
  return base + concreteSegs * 20 + literalChars
}

function scoreCommandPattern(pattern: string): number {
  const norm = collapseCommandWhitespace(pattern)
  const tokens = tokenizeWildcardPattern(norm, false, 'command')
  const hasWildcard = tokens.some((tok) => tok.kind === 'star' || tok.kind === 'qmark')
  if (!hasWildcard) {
    return 400 + tokens.length
  }
  let prefixLen = 0
  while (prefixLen < tokens.length && tokens[prefixLen]?.kind === 'char') {
    prefixLen += 1
  }
  let literalChars = 0
  for (const tok of tokens) {
    if (tok.kind === 'char') literalChars += 1
  }
  return 150 + prefixLen * 4 + literalChars
}

function matchDomainPattern(pattern: string, domain: string): boolean {
  const p = pattern.trim().toLowerCase()
  const d = domain.trim().toLowerCase()
  if (p.length === 0 || d.length === 0) return false
  if (p === '*') return true
  if (p.startsWith('*.')) {
    const suffix = p.slice(1) // `.example.com`
    return d.endsWith(suffix) && d.length > suffix.length
  }
  return matchWildcardText(p, d, true)
}

function scoreDomainPattern(pattern: string): number {
  const p = pattern.trim().toLowerCase()
  if (!p.includes('*') && !p.includes('?')) return 300 + p.length
  let literals = 0
  for (const ch of p) {
    if (ch !== '*' && ch !== '?') literals += 1
  }
  return 150 + literals
}

function matchSimplePattern(pattern: string, value: string, caseInsensitive = false): boolean {
  if (pattern === '*') return true
  return matchWildcardText(pattern, value, caseInsensitive)
}

function isScopedRuleMatch(match: MetisPermissionRuleMatch | undefined): boolean {
  if (!match) return false
  return Object.keys(match).length > 0
}

interface RuleMatchEvalOptions {
  readonly homeDir?: string
  readonly caseInsensitive?: boolean
  readonly restrictive?: boolean
}

/**
 * Evaluate whether `match` satisfies `request` and return its specificity contribution (`>= 0`),
 * or `-1` if any condition does not match.
 */
function matchRuleConditions(
  match: MetisPermissionRuleMatch | undefined,
  request: MetisPermissionEvalRequest,
  options?: RuleMatchEvalOptions,
): number {
  if (!match) return 0
  let score = 0
  const globOpts: MatchGlobOptions = {
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options?.caseInsensitive !== undefined ? { caseInsensitive: options.caseInsensitive } : {}),
  }

  if (match.scope !== undefined) {
    if (match.scope === 'workspace' && request.inWorkspace !== true) return -1
    if (match.scope === 'outside_workspace' && request.inWorkspace !== false) return -1
    score += 50
  }

  if (match.excludePaths !== undefined && match.excludePaths.length > 0 && request.path !== undefined) {
    for (const excl of match.excludePaths) {
      if (matchGlobPath(excl, request.path, globOpts)) return -1
    }
    score += 10
  }

  if (match.paths !== undefined && match.paths.length > 0) {
    if (request.path === undefined) return -1
    let bestPathScore = -1
    for (const pat of match.paths) {
      if (matchGlobPath(pat, request.path, globOpts)) {
        const s = scorePathPattern(pat)
        if (s > bestPathScore) bestPathScore = s
      }
    }
    if (bestPathScore < 0) return -1
    score += bestPathScore
  }

  if (match.commands !== undefined && match.commands.length > 0) {
    if (request.command === undefined) return -1
    let bestCmdScore = -1
    for (const pat of match.commands) {
      if (
        matchCommandPattern(pat, request.command, {
          restrictive: options?.restrictive,
          homeDir: options?.homeDir,
        })
      ) {
        const s = scoreCommandPattern(pat)
        if (s > bestCmdScore) bestCmdScore = s
      }
    }
    if (bestCmdScore < 0) return -1
    score += bestCmdScore
  }

  if (match.network !== undefined) {
    if (request.network !== match.network) return -1
    score += 40
  }

  if (match.background !== undefined) {
    if (request.background !== match.background) return -1
    score += 40
  }

  if (match.maxTimeoutMs !== undefined) {
    if (request.timeoutMs === undefined || request.timeoutMs > match.maxTimeoutMs) return -1
    score += 40
  }

  if (match.domains !== undefined && match.domains.length > 0) {
    if (request.domain === undefined) return -1
    let bestDomainScore = -1
    for (const pat of match.domains) {
      if (matchDomainPattern(pat, request.domain)) {
        const s = scoreDomainPattern(pat)
        if (s > bestDomainScore) bestDomainScore = s
      }
    }
    if (bestDomainScore < 0) return -1
    score += bestDomainScore
  }

  const reqMcp = resolveRequestMcpInfo(request)

  if (match.mcpServers !== undefined && match.mcpServers.length > 0) {
    if (reqMcp.server === undefined) return -1
    let bestServerScore = -1
    for (const pat of match.mcpServers) {
      if (matchSimplePattern(pat, reqMcp.server, true)) {
        const s = pat.includes('*') || pat.includes('?') ? 100 : 200
        if (s > bestServerScore) bestServerScore = s
      }
    }
    if (bestServerScore < 0) return -1
    score += bestServerScore
  }

  if (match.mcpTools !== undefined && match.mcpTools.length > 0) {
    if (reqMcp.tool === undefined) return -1
    let bestToolScore = -1
    for (const pat of match.mcpTools) {
      if (matchSimplePattern(pat, reqMcp.tool, true)) {
        const s =
          pat.includes('*') || pat.includes('?')
            ? 180 + pat.replace(/[*?]/g, '').length
            : 350 + pat.length
        if (s > bestToolScore) bestToolScore = s
      }
    }
    if (bestToolScore < 0) return -1
    score += bestToolScore
  }

  if (match.readOnlyHint !== undefined) {
    if (request.annotations?.readOnlyHint !== match.readOnlyHint) return -1
    score += 80
  }

  if (match.destructiveHint !== undefined) {
    if (request.annotations?.destructiveHint !== match.destructiveHint) return -1
    score += 80
  }

  if (match.roles !== undefined && match.roles.length > 0) {
    if (request.targetRole === undefined) return -1
    const canonicalTarget = resolveCanonicalRoleId(request.targetRole)
    let bestRoleScore = -1
    for (const pat of match.roles) {
      const canonicalPat = pat.includes('*') || pat.includes('?') ? pat : resolveCanonicalRoleId(pat)
      if (
        matchSimplePattern(pat, request.targetRole) ||
        matchSimplePattern(canonicalPat, canonicalTarget)
      ) {
        const s = pat === '*' || pat.includes('*') || pat.includes('?') ? 100 : 300
        if (s > bestRoleScore) bestRoleScore = s
      }
    }
    if (bestRoleScore < 0) return -1
    score += bestRoleScore
  }

  if (match.workOps !== undefined && match.workOps.length > 0) {
    if (request.workOp === undefined) return -1
    let bestWorkOpScore = -1
    for (const pat of match.workOps) {
      if (matchSimplePattern(pat, request.workOp)) {
        const s = pat === '*' || pat.includes('*') || pat.includes('?') ? 100 : 300
        if (s > bestWorkOpScore) bestWorkOpScore = s
      }
    }
    if (bestWorkOpScore < 0) return -1
    score += bestWorkOpScore
  }

  if (match.configOps !== undefined && match.configOps.length > 0) {
    if (request.configOp === undefined) return -1
    let bestConfigOpScore = -1
    for (const pat of match.configOps) {
      if (matchSimplePattern(pat, request.configOp)) {
        const s = pat === '*' || pat.includes('*') || pat.includes('?') ? 100 : 300
        if (s > bestConfigOpScore) bestConfigOpScore = s
      }
    }
    if (bestConfigOpScore < 0) return -1
    score += bestConfigOpScore
  }

  return score
}

interface MatchedCandidate {
  readonly rule: MetisPermissionRule
  readonly origin: 'role_rule' | 'global_baseline'
  readonly specificity: number
}

function matchRule(
  rule: MetisPermissionRule,
  request: MetisPermissionEvalRequest,
  origin: 'role_rule' | 'global_baseline',
  options?: { readonly homeDir?: string; readonly caseInsensitive?: boolean },
): MatchedCandidate | undefined {
  const capScore = matchCapabilitySpecificity(rule.capability, request)
  if (capScore < 0) return undefined
  // Global baseline secret/path redlines always match case-insensitively regardless of host OS;
  // normal role rules honor the caller's explicit `caseInsensitive` setting (default false).
  const caseInsensitive =
    origin === 'global_baseline' ? true : options?.caseInsensitive === true
  const restrictive = origin === 'global_baseline' || rule.effect !== 'allow'
  const condScore = matchRuleConditions(rule.match, request, {
    homeDir: options?.homeDir,
    caseInsensitive,
    restrictive,
  })
  if (condScore < 0) return undefined
  return {
    rule,
    origin,
    specificity: capScore + condScore,
  }
}

function pickBestCandidate(candidates: readonly MatchedCandidate[]): MatchedCandidate | undefined {
  let best: MatchedCandidate | undefined
  for (const cand of candidates) {
    if (!best) {
      best = cand
      continue
    }
    if (cand.specificity > best.specificity) {
      best = cand
      continue
    }
    if (cand.specificity === best.specificity) {
      const candStrict = EFFECT_STRICTNESS[cand.rule.effect]
      const bestStrict = EFFECT_STRICTNESS[best.rule.effect]
      if (candStrict > bestStrict) {
        best = cand
      }
    }
  }
  return best
}

function lookupRoleDefault(
  role: MetisRoleSpec,
  request: MetisPermissionEvalRequest,
): MetisPermissionEffect | undefined {
  const defaults = role.permissions.defaults
  if (!defaults) return undefined
  const direct = defaults[request.capability]
  if (direct !== undefined) return direct

  if (request.capability.startsWith('mcp:')) {
    const reqMcp = resolveRequestMcpInfo(request)
    if (reqMcp.server) {
      if (reqMcp.tool) {
        const exactTool = defaults[`mcp:${reqMcp.server}/${reqMcp.tool}`]
        if (exactTool !== undefined) return exactTool
      }
      const byServer = defaults[`mcp:${reqMcp.server}`]
      if (byServer !== undefined) return byServer
      const byServerStar = defaults[`mcp:${reqMcp.server}/*`]
      if (byServerStar !== undefined) return byServerStar
    }
    const wildcard = defaults['mcp:*']
    if (wildcard !== undefined) return wildcard
  }

  return undefined
}

function deriveCapabilitySafeDefault(request: MetisPermissionEvalRequest): MetisPermissionEffect {
  if (request.capability.startsWith('mcp:')) {
    if (request.annotations?.destructiveHint === true) return 'ask_strict'
    if (request.annotations?.readOnlyHint === true) return 'allow'
    return 'ask'
  }

  switch (request.capability) {
    case 'fs.read':
      return request.inWorkspace === false ? 'ask' : 'allow'
    case 'search.code':
    case 'work.read':
    case 'work.signal':
    case 'ui.ask_user':
    case 'ui.steps':
      return 'allow'
    case 'metis.config':
      return request.configOp === 'read' ? 'allow' : 'ask_strict'
    case 'fs.write':
    case 'terminal.exec':
    case 'web.search':
    case 'media.generate_image':
    case 'agents.delegate':
    case 'agents.message':
    case 'work.mutate':
    default:
      return 'ask'
  }
}

function findMatchingSessionGrant(
  grants: readonly MetisSessionGrant[] | undefined,
  request: MetisPermissionEvalRequest,
  options?: { readonly homeDir?: string; readonly caseInsensitive?: boolean },
): MetisSessionGrant | undefined {
  if (!grants || grants.length === 0) return undefined
  for (const grant of grants) {
    if (matchCapabilitySpecificity(grant.capability, request) < 0) continue
    if (
      matchRuleConditions(grant.match, request, {
        homeDir: options?.homeDir,
        caseInsensitive: options?.caseInsensitive === true,
        restrictive: false,
      }) < 0
    ) {
      continue
    }
    return grant
  }
  return undefined
}

function evaluateSinglePermission(
  role: MetisRoleSpec,
  request: MetisPermissionEvalRequest,
  globalBaseline: MetisGlobalPermissionBaseline,
  sessionGrants: readonly MetisSessionGrant[] | undefined,
  onAskOverride: MetisOnAskPolicy | undefined,
  evalOptions: { readonly homeDir?: string; readonly caseInsensitive?: boolean },
): MetisPermissionEvaluationResult {
  // Step 2: Global Baseline hard redlines (`deny` immediate, `ask_strict` floor)
  const baselineDenyCandidates: MatchedCandidate[] = []
  const baselineAskStrictCandidates: MatchedCandidate[] = []
  const baselineNonRedlineCandidates: MatchedCandidate[] = []

  for (const rule of globalBaseline.rules) {
    const matched = matchRule(rule, request, 'global_baseline', evalOptions)
    if (!matched) continue
    if (rule.effect === 'deny') {
      baselineDenyCandidates.push(matched)
    } else if (rule.effect === 'ask_strict') {
      baselineAskStrictCandidates.push(matched)
    } else {
      baselineNonRedlineCandidates.push(matched)
    }
  }

  const bestBaselineDeny = pickBestCandidate(baselineDenyCandidates)
  if (bestBaselineDeny) {
    return {
      effect: 'deny',
      effectiveDecision: 'deny',
      source: 'global_baseline',
      matchedRule: bestBaselineDeny.rule,
      ...(bestBaselineDeny.rule.reason !== undefined
        ? { reason: bestBaselineDeny.rule.reason }
        : {}),
    }
  }

  const baselineAskStrictFloor = pickBestCandidate(baselineAskStrictCandidates)

  // Match all applicable role rules upfront (needed for Step 3, 4, and 5)
  const roleRuleCandidates: MatchedCandidate[] = []
  for (const rule of role.permissions.rules ?? []) {
    const matched = matchRule(rule, request, 'role_rule', evalOptions)
    if (matched) roleRuleCandidates.push(matched)
  }

  const hasExplicitScopedRoleRule = roleRuleCandidates.some(
    (c) => c.rule.effect !== 'deny' && isScopedRuleMatch(c.rule.match),
  )

  // Step 3: Role capability gate
  if (!isCapabilityAuthorizedByRole(role.capabilities, request) && !hasExplicitScopedRoleRule) {
    return {
      effect: 'deny',
      effectiveDecision: 'deny',
      source: 'role_capability',
      reason: `Role "${role.id}" does not grant capability "${request.capability}"`,
    }
  }

  // Step 4: Sandbox physical consistency check
  const hasExplicitScopedPathRule = roleRuleCandidates.some(
    (c) =>
      c.rule.effect !== 'deny' &&
      c.rule.match?.paths !== undefined &&
      c.rule.match.paths.length > 0,
  )
  if (
    role.permissions.sandbox === 'read-only' &&
    request.capability === 'fs.write' &&
    !hasExplicitScopedPathRule
  ) {
    return {
      effect: 'deny',
      effectiveDecision: 'deny',
      source: 'role_capability',
      reason: `Role "${role.id}" has read-only sandbox; fs.write requires an explicit scoped path rule`,
    }
  }

  const hasExplicitOutsideWorkspaceWriteRule = roleRuleCandidates.some(
    (c) =>
      c.rule.effect !== 'deny' &&
      (c.rule.match?.scope === 'outside_workspace' ||
        (c.rule.match?.paths !== undefined && c.rule.match.paths.length > 0)),
  )
  if (
    role.permissions.sandbox === 'workspace-write' &&
    request.capability === 'fs.write' &&
    request.inWorkspace === false &&
    !hasExplicitOutsideWorkspaceWriteRule
  ) {
    return {
      effect: 'deny',
      effectiveDecision: 'deny',
      source: 'role_capability',
      reason: `Role "${role.id}" has workspace-write sandbox; outside-workspace fs.write requires an explicit outside_workspace or scoped path rule`,
    }
  }

  // Step 5: Match all applicable rules in role.permissions.rules + non-redline globalBaseline.rules
  const combinedCandidates = [...roleRuleCandidates, ...baselineNonRedlineCandidates]
  const winningRule = pickBestCandidate(combinedCandidates)

  let effect: MetisPermissionEffect
  let source: MetisPermissionEvaluationSource
  let matchedRule: MetisPermissionRule | undefined
  let reason: string | undefined

  if (winningRule) {
    effect = winningRule.rule.effect
    source = winningRule.origin
    matchedRule = winningRule.rule
    reason = winningRule.rule.reason
  } else {
    // Step 6: Role default or capability-specific safe default
    const roleDefault = lookupRoleDefault(role, request)
    if (roleDefault !== undefined) {
      effect = roleDefault
      source = 'role_default'
    } else {
      effect = deriveCapabilitySafeDefault(request)
      source = 'capability_default'
    }
  }

  // Apply Global Baseline `ask_strict` floor (role rules/defaults can never downgrade it,
  // and an explicit global baseline rule takes precedence over fallback defaults)
  if (
    baselineAskStrictFloor &&
    (EFFECT_STRICTNESS[effect] < EFFECT_STRICTNESS['ask_strict'] ||
      (effect === 'ask_strict' && (source === 'role_default' || source === 'capability_default')))
  ) {
    effect = 'ask_strict'
    source = 'global_baseline'
    matchedRule = baselineAskStrictFloor.rule
    reason = baselineAskStrictFloor.rule.reason
  }

  // Step 7: Session Grants overlay (ONLY when effect === 'ask'; NEVER 'deny' or 'ask_strict')
  if (effect === 'ask') {
    const grant = findMatchingSessionGrant(sessionGrants, request, evalOptions)
    if (grant) {
      return {
        effect: 'allow',
        effectiveDecision: 'allow',
        source: 'session_grant',
        grantId: grant.id,
        reason: grant.label,
      }
    }
  }

  // Step 8: `onAsk` policy
  const effectiveOnAsk: MetisOnAskPolicy = onAskOverride ?? role.permissions.onAsk ?? 'prompt'
  if ((effect === 'ask' || effect === 'ask_strict') && effectiveOnAsk === 'deny') {
    return {
      effect,
      effectiveDecision: 'deny',
      source: 'on_ask_deny',
      ...(matchedRule !== undefined ? { matchedRule } : {}),
      reason: reason ?? 'Permission prompt denied by onAsk=deny policy',
    }
  }

  return {
    effect,
    effectiveDecision: effect,
    source,
    ...(matchedRule !== undefined ? { matchedRule } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

function isStricterResult(
  candidate: MetisPermissionEvaluationResult,
  current: MetisPermissionEvaluationResult,
): boolean {
  const candDec = EFFECT_STRICTNESS[candidate.effectiveDecision]
  const curDec = EFFECT_STRICTNESS[current.effectiveDecision]
  if (candDec !== curDec) return candDec > curDec

  const candEff = EFFECT_STRICTNESS[candidate.effect]
  const curEff = EFFECT_STRICTNESS[current.effect]
  if (candEff !== curEff) return candEff > curEff

  return SOURCE_PRIORITY_ON_TIE[candidate.source] > SOURCE_PRIORITY_ON_TIE[current.source]
}

/**
 * Evaluate a Metis permission request against the Global Baseline, Role capabilities &
 * sandbox, rule specificity engine, Session Grants, and `onAsk` policy.
 */
export function evaluateMetisPermission(
  input: EvaluateMetisPermissionInput,
): MetisPermissionEvaluationResult {
  const globalBaseline = input.globalBaseline ?? DEFAULT_GLOBAL_PERMISSION_BASELINE
  const { role, request, sessionGrants, onAskOverride } = input
  const evalOptions = {
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
  }

  // Step 1: Split compound shell commands; fail closed if complexity limits were exceeded,
  // otherwise evaluate every extracted segment and take the strictest result.
  if (request.capability === 'terminal.exec' && typeof request.command === 'string') {
    const split = splitShellSubcommandsDetailed(request.command)
    if (split.truncated) {
      return {
        effect: 'deny',
        effectiveDecision: 'deny',
        source: 'global_baseline',
        reason: 'Command exceeded safe shell parsing complexity limit',
      }
    }
    const segments = split.subcommands
    if (segments.length > 1) {
      let strictest: MetisPermissionEvaluationResult | undefined
      for (const seg of segments) {
        const res = evaluateSinglePermission(
          role,
          { ...request, command: seg },
          globalBaseline,
          sessionGrants,
          onAskOverride,
          evalOptions,
        )
        if (!strictest || isStricterResult(res, strictest)) {
          strictest = res
        }
      }
      if (strictest) return strictest
    } else if (segments.length === 1 && segments[0] !== undefined) {
      return evaluateSinglePermission(
        role,
        { ...request, command: segments[0] },
        globalBaseline,
        sessionGrants,
        onAskOverride,
        evalOptions,
      )
    }
  }

  return evaluateSinglePermission(
    role,
    request,
    globalBaseline,
    sessionGrants,
    onAskOverride,
    evalOptions,
  )
}
