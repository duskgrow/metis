import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { expandHostCwd, resolveHostCommandEnv } from './host-runtime-env.ts'
import { probeWorkspaceGitHead } from './workspace-git.ts'

export const WORKSPACE_DIFF_PATH = '/api/metis/workspace-diff'

export class WorkspaceDiffError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'WorkspaceDiffError'
    this.status = status
    this.code = code
  }
}

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const DEFAULT_MAX_FILES = 60
const DEFAULT_MAX_FILE_BYTES = 200 * 1024
const DEFAULT_TIMEOUT_MS = 15_000
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024
const BINARY_SNIFF_BYTES = 8 * 1024
const MAX_FINGERPRINT_STAT_FILES = 512
const FINGERPRINT_STAT_CONCURRENCY = 32

export interface WorkingTreeDiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export interface WorkingTreeDiffFile {
  path: string
  oldPath?: string
  status: 'modified' | 'added' | 'deleted' | 'renamed'
  added: number
  deleted: number
  kind: 'text' | 'binary' | 'oversized'
  hunks: WorkingTreeDiffHunk[]
  hunksLoaded?: boolean
}

export interface WorkingTreeDiffWireResponse {
  scope: 'working-tree'
  baseSha?: string
  isGitRepo: boolean
  fingerprint?: string
  fingerprintOnly?: boolean
  total: number
  added: number
  deleted: number
  truncated?: boolean
  files: WorkingTreeDiffFile[]
}

export interface DiffGitExecResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  readonly code?: string | number
}

export type DiffGitCommandRunner = (
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<DiffGitExecResult>

export interface ComputeWorkspaceGitDiffOptions {
  readonly pathFilter?: string
  readonly oldPathFilter?: string
  readonly summaryOnly?: boolean
  readonly fingerprintOnly?: boolean
  readonly maxFiles?: number
  readonly maxFileBytes?: number
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly userShellPathResolver?: () => Promise<string | undefined>
  readonly runGit?: DiffGitCommandRunner
}

async function defaultRunDiffGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  envOptions?: {
    readonly baseEnv?: NodeJS.ProcessEnv
    readonly userShellPathResolver?: () => Promise<string | undefined>
  },
): Promise<DiffGitExecResult> {
  const env = await resolveHostCommandEnv({
    baseEnv: envOptions?.baseEnv,
    userShellPathResolver: envOptions?.userShellPathResolver,
    extraEnv: {
      LC_MESSAGES: 'C',
      LANGUAGE: 'C',
      LANG: 'C',
      GIT_TERMINAL_PROMPT: '0',
    },
    deleteKeys: ['LC_ALL'],
  })
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: timeoutMs,
        windowsHide: true,
        env,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : ''
        const err = typeof stderr === 'string' ? stderr : ''
        if (error) {
          const code = (error as NodeJS.ErrnoException).code
          resolvePromise({
            ok: false,
            stdout: out,
            stderr: err || error.message,
            code,
          })
          return
        }
        resolvePromise({ ok: true, stdout: out, stderr: err })
      },
    )
  })
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1)
    const bytes: number[] = []
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1]
        if (next !== undefined && next >= '0' && next <= '7') {
          const oct = inner.slice(i + 1, i + 4)
          if (/^[0-7]{3}$/u.test(oct)) {
            bytes.push(Number.parseInt(oct, 8))
            i += 3
            continue
          }
        }
        const escaped: Record<string, number> = {
          a: 7,
          b: 8,
          f: 12,
          n: 10,
          r: 13,
          t: 9,
          v: 11,
          '\\': 92,
          '"': 34,
        }
        if (next !== undefined && escaped[next] !== undefined) {
          bytes.push(escaped[next])
          i += 1
          continue
        }
      }
      const chunk = Buffer.from(ch ?? '', 'utf8')
      for (const b of chunk) bytes.push(b)
    }
    return Buffer.from(bytes).toString('utf8')
  }
  return trimmed
}

function stripGitPrefix(filePath: string, prefix: 'a/' | 'b/'): string {
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath
}

function parseDiffGitHeaderPaths(line: string): { oldPath?: string; newPath?: string } {
  const rest = line.slice('diff --git '.length).trim()
  if (!rest) return {}

  // Quoted paths: "a/..." "b/..."
  if (rest.startsWith('"')) {
    const match = /^("(?:\\.|[^"\\])*")\s+("(?:\\.|[^"\\])*")$/u.exec(rest)
    if (match && match[1] && match[2]) {
      return {
        oldPath: stripGitPrefix(unquoteGitPath(match[1]), 'a/'),
        newPath: stripGitPrefix(unquoteGitPath(match[2]), 'b/'),
      }
    }
  }

  // Common case where old and new paths are identical (even with spaces): a/<P> b/<P>
  if (rest.startsWith('a/')) {
    let searchFrom = 2
    while (searchFrom < rest.length) {
      const idx = rest.indexOf(' b/', searchFrom)
      if (idx === -1) break
      const candidateOld = rest.slice(2, idx)
      const candidateNew = rest.slice(idx + 3)
      if (candidateOld === candidateNew) {
        return { oldPath: candidateOld, newPath: candidateNew }
      }
      searchFrom = idx + 1
    }
    const splitIdx = rest.indexOf(' b/')
    if (splitIdx !== -1) {
      return {
        oldPath: rest.slice(2, splitIdx),
        newPath: rest.slice(splitIdx + 3),
      }
    }
  }

  const parts = rest.split(' ')
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return {
      oldPath: stripGitPrefix(unquoteGitPath(parts[0]), 'a/'),
      newPath: stripGitPrefix(unquoteGitPath(parts[1]), 'b/'),
    }
  }
  return {}
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u

export function parseUnifiedGitDiff(
  diffOutput: string,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
): WorkingTreeDiffFile[] {
  if (!diffOutput) return []
  const rawLines = diffOutput.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }

  const files: WorkingTreeDiffFile[] = []
  interface FileBuilder {
    diffOldPath?: string
    diffNewPath?: string
    headerOldPath?: string
    headerNewPath?: string
    renameFrom?: string
    renameTo?: string
    status: 'modified' | 'added' | 'deleted' | 'renamed'
    isBinary: boolean
    isOversized: boolean
    hunkBytes: number
    added: number
    deleted: number
    hunks: WorkingTreeDiffHunk[]
  }

  let current: FileBuilder | undefined
  let currentHunk: WorkingTreeDiffHunk | undefined

  const flushFile = (): void => {
    if (!current) return
    const status = current.status
    const path =
      status === 'deleted'
        ? (current.headerOldPath ?? current.diffOldPath ?? '')
        : status === 'renamed'
          ? (current.renameTo ?? current.headerNewPath ?? current.diffNewPath ?? '')
          : (current.headerNewPath ?? current.diffNewPath ?? current.headerOldPath ?? current.diffOldPath ?? '')
    if (!path) {
      current = undefined
      currentHunk = undefined
      return
    }
    const oldPath =
      status === 'renamed'
        ? (current.renameFrom ?? current.headerOldPath ?? current.diffOldPath)
        : undefined
    const kind: WorkingTreeDiffFile['kind'] = current.isBinary
      ? 'binary'
      : current.isOversized
        ? 'oversized'
        : 'text'
    const entry: WorkingTreeDiffFile = {
      path,
      ...(oldPath ? { oldPath } : {}),
      status,
      added: current.isBinary ? 0 : current.added,
      deleted: current.isBinary ? 0 : current.deleted,
      kind,
      hunks: kind === 'text' ? current.hunks : [],
      hunksLoaded: true,
    }
    files.push(entry)
    current = undefined
    currentHunk = undefined
  }

  for (const rawLine of rawLines) {
    const line = stripTrailingCr(rawLine)
    if (line.startsWith('diff --git ')) {
      flushFile()
      const parsed = parseDiffGitHeaderPaths(line)
      current = {
        diffOldPath: parsed.oldPath,
        diffNewPath: parsed.newPath,
        status: 'modified',
        isBinary: false,
        isOversized: false,
        hunkBytes: 0,
        added: 0,
        deleted: 0,
        hunks: [],
      }
      currentHunk = undefined
      continue
    }

    if (!current) continue

    const hunkMatch = HUNK_HEADER_RE.exec(line)
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1])
      const oldLines = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1
      const newStart = Number(hunkMatch[3])
      const newLines = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
      }
      if (!current.isOversized && !current.isBinary) {
        current.hunks.push(currentHunk)
      }
      continue
    }

    if (currentHunk) {
      const prefix = line[0]
      if (prefix === '+' || prefix === '-' || prefix === ' ') {
        if (prefix === '+') current.added += 1
        else if (prefix === '-') current.deleted += 1
        if (!current.isOversized) {
          current.hunkBytes += Buffer.byteLength(line, 'utf8') + 1
          if (current.hunkBytes > maxFileBytes) {
            current.isOversized = true
            current.hunks = []
          } else {
            currentHunk.lines.push(line)
          }
        }
        continue
      }
      if (prefix === '\\') {
        // "\ No newline at end of file" is metadata, not a diff content line.
        continue
      }
    }

    // Header lines before hunks
    if (line.startsWith('new file mode ')) {
      if (current.status !== 'renamed') current.status = 'added'
    } else if (line.startsWith('deleted file mode ')) {
      if (current.status !== 'renamed') current.status = 'deleted'
    } else if (line.startsWith('rename from ')) {
      current.status = 'renamed'
      current.renameFrom = unquoteGitPath(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) {
      current.status = 'renamed'
      current.renameTo = unquoteGitPath(line.slice('rename to '.length))
    } else if (line.startsWith('copy to ')) {
      current.status = 'added'
      current.headerNewPath = unquoteGitPath(line.slice('copy to '.length))
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      current.isBinary = true
    } else if (line.startsWith('--- ')) {
      const rawOld = line.slice(4)
      if (rawOld === '/dev/null') {
        if (current.status !== 'renamed') current.status = 'added'
      } else {
        current.headerOldPath = stripGitPrefix(unquoteGitPath(rawOld), 'a/')
      }
    } else if (line.startsWith('+++ ')) {
      const rawNew = line.slice(4)
      if (rawNew === '/dev/null') {
        if (current.status !== 'renamed') current.status = 'deleted'
      } else {
        current.headerNewPath = stripGitPrefix(unquoteGitPath(rawNew), 'b/')
      }
    }
  }

  flushFile()
  return files
}

interface NumstatEntry {
  readonly path: string
  readonly oldPath?: string
  readonly added: number
  readonly deleted: number
  readonly isBinary: boolean
}

function parseNumstatZ(stdout: string): NumstatEntry[] {
  if (!stdout) return []
  const tokens = stdout.split('\0')
  const entries: NumstatEntry[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token) continue
    const firstTab = token.indexOf('\t')
    if (firstTab === -1) continue
    const secondTab = token.indexOf('\t', firstTab + 1)
    if (secondTab === -1) continue
    const addedRaw = token.slice(0, firstTab)
    const deletedRaw = token.slice(firstTab + 1, secondTab)
    const pathPart = token.slice(secondTab + 1)
    const isBinary = addedRaw === '-' && deletedRaw === '-'
    let path = pathPart
    let oldPath: string | undefined
    if (path === '' && i + 2 < tokens.length) {
      oldPath = tokens[i + 1]
      path = tokens[i + 2] ?? ''
      i += 2
    }
    if (!path) continue
    const added = isBinary ? 0 : Number.parseInt(addedRaw, 10) || 0
    const deleted = isBinary ? 0 : Number.parseInt(deletedRaw, 10) || 0
    entries.push({ path, ...(oldPath ? { oldPath } : {}), added, deleted, isBinary })
  }
  return entries
}

interface NameStatusEntry {
  readonly path: string
  readonly oldPath?: string
  readonly status: WorkingTreeDiffFile['status']
}

function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  if (!stdout) return []
  const tokens = stdout.split('\0')
  const entries: NameStatusEntry[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i]
    if (!code) continue
    const lead = code[0]
    if (lead === 'R' || lead === 'C') {
      const oldPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      i += 2
      if (!newPath) continue
      entries.push({
        path: newPath,
        ...(lead === 'R' && oldPath ? { oldPath } : {}),
        status: lead === 'R' ? 'renamed' : 'added',
      })
      continue
    }
    const filePath = tokens[i + 1]
    i += 1
    if (!filePath) continue
    const status: WorkingTreeDiffFile['status'] =
      lead === 'A'
        ? 'added'
        : lead === 'D'
          ? 'deleted'
          : 'modified'
    entries.push({ path: filePath, status })
  }
  return entries
}

function buildSummaryFiles(numstatStdout: string, nameStatusStdout: string): WorkingTreeDiffFile[] {
  const numstats = parseNumstatZ(numstatStdout)
  const nameStatuses = parseNameStatusZ(nameStatusStdout)
  const statusByPath = new Map<string, NameStatusEntry>()
  for (const item of nameStatuses) {
    statusByPath.set(item.path, item)
  }

  if (numstats.length > 0) {
    return numstats.map((item) => {
      const matched = statusByPath.get(item.path)
      const status: WorkingTreeDiffFile['status'] =
        matched?.status ?? (item.oldPath ? 'renamed' : 'modified')
      const oldPath = status === 'renamed' ? (matched?.oldPath ?? item.oldPath) : undefined
      return {
        path: item.path,
        ...(oldPath ? { oldPath } : {}),
        status,
        added: item.isBinary ? 0 : item.added,
        deleted: item.isBinary ? 0 : item.deleted,
        kind: item.isBinary ? 'binary' : 'text',
        hunks: [],
        hunksLoaded: false,
      }
    })
  }

  return nameStatuses.map((item) => ({
    path: item.path,
    ...(item.oldPath ? { oldPath: item.oldPath } : {}),
    status: item.status,
    added: 0,
    deleted: 0,
    kind: 'text',
    hunks: [],
    hunksLoaded: false,
  }))
}

function parseNumstatFallback(stdout: string): WorkingTreeDiffFile[] {
  return parseNumstatZ(stdout).map((item) => ({
    path: item.path,
    ...(item.oldPath ? { oldPath: item.oldPath } : {}),
    status: item.oldPath ? 'renamed' : 'modified',
    added: item.added,
    deleted: item.deleted,
    kind: item.isBinary ? 'binary' : 'oversized',
    hunks: [],
    hunksLoaded: true,
  }))
}

function countBufferLines(buf: Buffer): number {
  if (buf.byteLength === 0) return 0
  const end = buf[buf.byteLength - 1] === 0x0a ? buf.byteLength - 1 : buf.byteLength
  let lines = 1
  for (let i = 0; i < end; i += 1) {
    if (buf[i] === 0x0a) lines += 1
  }
  return lines
}

function normalizePathFilter(pathFilter: string | undefined): string | undefined {
  if (!pathFilter) return undefined
  const cleaned = pathFilter
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
  if (!cleaned || cleaned === '.' || cleaned.includes('\0')) return undefined
  return cleaned
}

async function buildUntrackedFileEntry(
  topLevel: string,
  relPath: string,
  maxFileBytes: number,
  summaryOnly = false,
): Promise<WorkingTreeDiffFile | undefined> {
  const fullPath = join(topLevel, relPath)
  let info
  try {
    info = await lstat(fullPath)
  } catch {
    return undefined
  }
  if (!info.isFile()) return undefined

  if (info.size > maxFileBytes) {
    return {
      path: relPath,
      status: 'added',
      added: 0,
      deleted: 0,
      kind: 'oversized',
      hunks: [],
      hunksLoaded: !summaryOnly,
    }
  }

  let buf: Buffer
  try {
    buf = await readFile(fullPath)
  } catch {
    return undefined
  }

  if (buf.subarray(0, Math.min(buf.byteLength, BINARY_SNIFF_BYTES)).includes(0)) {
    return {
      path: relPath,
      status: 'added',
      added: 0,
      deleted: 0,
      kind: 'binary',
      hunks: [],
      hunksLoaded: !summaryOnly,
    }
  }

  if (summaryOnly) {
    return {
      path: relPath,
      status: 'added',
      added: countBufferLines(buf),
      deleted: 0,
      kind: 'text',
      hunks: [],
      hunksLoaded: false,
    }
  }

  const text = buf.toString('utf8')
  if (text.length === 0) {
    return {
      path: relPath,
      status: 'added',
      added: 0,
      deleted: 0,
      kind: 'text',
      hunks: [],
      hunksLoaded: true,
    }
  }

  const withoutTrailingNewline = text.endsWith('\n') ? text.slice(0, -1) : text
  const rawLines = withoutTrailingNewline.split('\n').map(stripTrailingCr)
  return {
    path: relPath,
    status: 'added',
    added: rawLines.length,
    deleted: 0,
    kind: 'text',
    hunks: [
      {
        header: `@@ -0,0 +1,${String(rawLines.length)} @@`,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: rawLines.length,
        lines: rawLines.map((line) => `+${line}`),
      },
    ],
    hunksLoaded: true,
  }
}

function nthSpaceIndex(text: string, count: number): number {
  let pos = -1
  for (let n = 0; n < count; n += 1) {
    pos = text.indexOf(' ', pos + 1)
    if (pos === -1) return -1
  }
  return pos
}

function parsePorcelainV2Paths(stdout: string): string[] {
  if (!stdout) return []
  const tokens = stdout.split('\0')
  const paths: string[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token) continue
    const tag = token[0]
    if (tag === '?') {
      const p = token.slice(2)
      if (p) paths.push(p)
    } else if (tag === '1') {
      const idx = nthSpaceIndex(token, 8)
      if (idx !== -1) {
        const p = token.slice(idx + 1)
        if (p) paths.push(p)
      }
    } else if (tag === '2') {
      const idx = nthSpaceIndex(token, 9)
      if (idx !== -1) {
        const p = token.slice(idx + 1)
        if (p) paths.push(p)
      }
      // Next NUL-delimited token is origPath.
      i += 1
    } else if (tag === 'u') {
      const idx = nthSpaceIndex(token, 10)
      if (idx !== -1) {
        const p = token.slice(idx + 1)
        if (p) paths.push(p)
      }
    }
  }
  return paths
}

async function computeWorkingTreeFingerprint(
  topLevel: string,
  headFullSha: string | undefined,
  pathSpecArgs: readonly string[],
  timeoutMs: number,
  runGit: DiffGitCommandRunner,
): Promise<{ readonly fingerprint?: string; readonly dirtyCount: number }> {
  const statusRes = await runGit(
    topLevel,
    [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=all',
      ...pathSpecArgs,
    ],
    timeoutMs,
  )
  if (!statusRes.ok) {
    return { dirtyCount: 0 }
  }
  const dirtyPaths = parsePorcelainV2Paths(statusRes.stdout)
  const hash = createHash('sha256')
  hash.update(`head:${headFullSha ?? 'UNBORN'}\0`)
  hash.update(`status:${statusRes.stdout}\0`)
  hash.update(`count:${String(dirtyPaths.length)}\0`)

  const statTargets = dirtyPaths.slice(0, MAX_FINGERPRINT_STAT_FILES)
  for (let offset = 0; offset < statTargets.length; offset += FINGERPRINT_STAT_CONCURRENCY) {
    const chunk = statTargets.slice(offset, offset + FINGERPRINT_STAT_CONCURRENCY)
    const metas = await Promise.all(
      chunk.map(async (relPath) => {
        try {
          const info = await lstat(join(topLevel, relPath), { bigint: true })
          return `${relPath}\0${String(info.size)}\0${String(info.mtimeNs)}\0${String(info.ino)}\0${String(info.mode)}\0`
        } catch {
          return `${relPath}\0MISSING\0`
        }
      }),
    )
    for (const meta of metas) {
      hash.update(meta)
    }
  }

  return {
    fingerprint: `v1:${hash.digest('hex').slice(0, 24)}`,
    dirtyCount: dirtyPaths.length,
  }
}

export async function computeWorkspaceGitDiff(
  cwd: string,
  opts: ComputeWorkspaceGitDiffOptions = {},
): Promise<WorkingTreeDiffWireResponse> {
  const expandedCwd = expandHostCwd(cwd, opts.env)
  const maxFiles = opts.maxFiles !== undefined && opts.maxFiles > 0 ? opts.maxFiles : DEFAULT_MAX_FILES
  const maxFileBytes =
    opts.maxFileBytes !== undefined && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES
  const timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS
  const summaryOnly = Boolean(opts.summaryOnly)
  const fingerprintOnly = Boolean(opts.fingerprintOnly)
  const nonGitResponse = (): WorkingTreeDiffWireResponse => ({
    scope: 'working-tree',
    isGitRepo: false,
    ...(fingerprintOnly ? { fingerprintOnly: true } : {}),
    total: 0,
    added: 0,
    deleted: 0,
    files: [],
  })
  const runGit: DiffGitCommandRunner =
    opts.runGit ??
    ((dir, args, tMs) =>
      defaultRunDiffGit(dir, args, tMs, {
        baseEnv: opts.env,
        userShellPathResolver: opts.userShellPathResolver,
      }))

  const revParse = await runGit(expandedCwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], timeoutMs)
  if (!revParse.ok) {
    if (revParse.code === 'ENOENT') {
      const cwdExists = await stat(expandedCwd)
        .then((info) => info.isDirectory())
        .catch(() => false)
      if (!cwdExists) {
        return nonGitResponse()
      }
      throw new WorkspaceDiffError(
        503,
        'GIT_NOT_FOUND',
        'Host could not find the `git` executable in PATH; ensure Git is installed and available on the remote host.',
      )
    }
    if (/detected dubious ownership|safe\.directory/iu.test(revParse.stderr)) {
      throw new WorkspaceDiffError(
        403,
        'GIT_DUBIOUS_OWNERSHIP',
        revParse.stderr.trim() ||
          `Git rejected repository at ${expandedCwd} due to dubious ownership (configure git safe.directory on the host).`,
      )
    }
    if (/not a git repository/iu.test(revParse.stderr)) {
      return nonGitResponse()
    }
    const headProbe = await probeWorkspaceGitHead(expandedCwd).catch(() => undefined)
    if (headProbe?.isGitRepo) {
      throw new WorkspaceDiffError(
        500,
        'GIT_EXEC_FAILED',
        revParse.stderr.trim() || `git rev-parse failed in repository ${expandedCwd}`,
      )
    }
    return nonGitResponse()
  }
  const revLines = revParse.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (revLines[0] !== 'true' || !revLines[1]) {
    return nonGitResponse()
  }
  const topLevel = resolve(revLines[1])
  const [realTopLevel, realCwd] = await Promise.all([
    realpath(topLevel).catch(() => topLevel),
    realpath(expandedCwd).catch(() => resolve(expandedCwd)),
  ])

  const headRes = await runGit(topLevel, ['rev-parse', 'HEAD', '--short', 'HEAD'], timeoutMs)
  const headLines = headRes.ok
    ? headRes.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : []
  const headFullSha = headLines[0]
  const baseSha = headLines[1] ?? headLines[0]
  const diffBase = baseSha ? 'HEAD' : EMPTY_TREE_SHA

  const normalizedFilter = normalizePathFilter(opts.pathFilter)
  const normalizedOldFilter = normalizePathFilter(opts.oldPathFilter)
  const subDir = relative(realTopLevel, realCwd).replaceAll('\\', '/')
  const expandSpecs = (rel: string): string[] => {
    const out = [rel]
    if (subDir && !subDir.startsWith('..') && !rel.startsWith(`${subDir}/`) && rel !== subDir) {
      out.push(`${subDir}/${rel}`)
    }
    return out
  }
  const pathSpecSet = new Set<string>()
  if (normalizedFilter) {
    for (const spec of expandSpecs(normalizedFilter)) pathSpecSet.add(spec)
  }
  if (normalizedOldFilter) {
    for (const spec of expandSpecs(normalizedOldFilter)) pathSpecSet.add(spec)
  }
  const pathSpecs = [...pathSpecSet]
  const pathSpecArgs = pathSpecs.length > 0 ? ['--', ...pathSpecs] : []
  const untrackedSpecs = normalizedFilter ? expandSpecs(normalizedFilter) : pathSpecs
  const untrackedPathSpecArgs = untrackedSpecs.length > 0 ? ['--', ...untrackedSpecs] : []

  if (fingerprintOnly) {
    const fp = await computeWorkingTreeFingerprint(
      topLevel,
      headFullSha,
      pathSpecArgs,
      timeoutMs,
      runGit,
    )
    return {
      scope: 'working-tree',
      ...(baseSha ? { baseSha } : {}),
      isGitRepo: true,
      ...(fp.fingerprint ? { fingerprint: fp.fingerprint } : {}),
      fingerprintOnly: true,
      total: fp.dirtyCount,
      added: 0,
      deleted: 0,
      files: [],
    }
  }

  let truncated = false
  let trackedFiles: WorkingTreeDiffFile[]
  let untrackedRes: DiffGitExecResult
  const fingerprintPromise = computeWorkingTreeFingerprint(
    topLevel,
    headFullSha,
    pathSpecArgs,
    timeoutMs,
    runGit,
  )

  if (summaryOnly) {
    const [numstatRes, nameStatusRes, lsRes] = await Promise.all([
      runGit(
        topLevel,
        ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--numstat', '-z', '--find-renames', diffBase, ...pathSpecArgs],
        timeoutMs,
      ),
      runGit(
        topLevel,
        ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--name-status', '-z', '--find-renames', diffBase, ...pathSpecArgs],
        timeoutMs,
      ),
      runGit(
        topLevel,
        ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z', ...untrackedPathSpecArgs],
        timeoutMs,
      ),
    ])
    trackedFiles = buildSummaryFiles(
      numstatRes.ok ? numstatRes.stdout : '',
      nameStatusRes.ok ? nameStatusRes.stdout : '',
    )
    untrackedRes = lsRes
  } else {
    const [diffRes, lsRes] = await Promise.all([
      runGit(
        topLevel,
        ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-color', '-U3', '--find-renames', diffBase, ...pathSpecArgs],
        timeoutMs,
      ),
      runGit(
        topLevel,
        ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z', ...untrackedPathSpecArgs],
        timeoutMs,
      ),
    ])

    if (diffRes.ok) {
      trackedFiles = parseUnifiedGitDiff(diffRes.stdout, maxFileBytes)
    } else if (diffRes.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      truncated = true
      const numstatRes = await runGit(
        topLevel,
        ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--numstat', '-z', '--find-renames', diffBase, ...pathSpecArgs],
        timeoutMs,
      )
      trackedFiles = numstatRes.ok ? parseNumstatFallback(numstatRes.stdout) : []
    } else {
      trackedFiles = []
    }
    untrackedRes = lsRes
  }

  const fp = await fingerprintPromise

  const trackedPathSet = new Set(trackedFiles.map((file) => file.path))
  const untrackedPaths = untrackedRes.ok
    ? untrackedRes.stdout
        .split('\0')
        .filter((entry) => entry.length > 0 && !trackedPathSet.has(entry))
    : []

  const totalDetected = trackedFiles.length + untrackedPaths.length
  const files: WorkingTreeDiffFile[] = []

  for (const file of trackedFiles) {
    if (files.length >= maxFiles) {
      truncated = true
      break
    }
    files.push(file)
  }

  let skippedUntracked = 0
  for (const relPath of untrackedPaths) {
    if (files.length >= maxFiles) {
      truncated = true
      break
    }
    const entry = await buildUntrackedFileEntry(topLevel, relPath, maxFileBytes, summaryOnly)
    if (entry) files.push(entry)
    else skippedUntracked += 1
  }

  let totalAdded = 0
  let totalDeleted = 0
  for (const file of files) {
    totalAdded += file.added
    totalDeleted += file.deleted
  }

  return {
    scope: 'working-tree',
    ...(baseSha ? { baseSha } : {}),
    isGitRepo: true,
    ...(fp.fingerprint ? { fingerprint: fp.fingerprint } : {}),
    total: Math.max(files.length, totalDetected - skippedUntracked),
    added: totalAdded,
    deleted: totalDeleted,
    ...(truncated ? { truncated: true } : {}),
    files,
  }
}

function isInvalidPathFilter(pathFilter: string): boolean {
  if (pathFilter.includes('\0')) return true
  if (isAbsolute(pathFilter) || /^[A-Za-z]:[\\/]/u.test(pathFilter)) return true
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(pathFilter)) return true
  return false
}

export function createWorkspaceDiffFetchHandler(
  computeDiff: typeof computeWorkspaceGitDiff = computeWorkspaceGitDiff,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') {
      return Response.json(
        { ok: false, error: 'method-not-allowed' },
        { status: 405, headers: { allow: 'GET', 'cache-control': 'no-store' } },
      )
    }

    const url = new URL(request.url)
    const rawCwdParam = url.searchParams.get('cwd')?.trim()
    if (!rawCwdParam) {
      return Response.json(
        { ok: false, error: 'missing-cwd' },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    }
    const rawCwd = expandHostCwd(rawCwdParam)
    if (rawCwd.includes('\0') || !isAbsolute(rawCwd)) {
      return Response.json(
        { ok: false, error: 'invalid-cwd' },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    }

    try {
      const info = await stat(rawCwd)
      if (!info.isDirectory()) {
        return Response.json(
          { ok: false, error: 'cwd-not-directory' },
          { status: 400, headers: { 'cache-control': 'no-store' } },
        )
      }
    } catch {
      return Response.json(
        { ok: false, error: 'cwd-not-found' },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    }

    const rawPathFilter = url.searchParams.get('path')?.trim() || undefined
    if (rawPathFilter && isInvalidPathFilter(rawPathFilter)) {
      return Response.json(
        { ok: false, error: 'invalid-path-filter' },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    }

    const rawOldPathFilter = url.searchParams.get('oldPath')?.trim() || undefined
    if (rawOldPathFilter && isInvalidPathFilter(rawOldPathFilter)) {
      return Response.json(
        { ok: false, error: 'invalid-old-path-filter' },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    }

    const rawSummary = url.searchParams.get('summary')?.trim().toLowerCase()
    const summaryOnly = rawSummary === '1' || rawSummary === 'true'
    const rawFingerprintOnly = url.searchParams.get('fingerprintOnly')?.trim().toLowerCase()
    const fingerprintOnly = rawFingerprintOnly === '1' || rawFingerprintOnly === 'true'

    try {
      const payload = await computeDiff(rawCwd, {
        ...(rawPathFilter ? { pathFilter: rawPathFilter } : {}),
        ...(rawOldPathFilter ? { oldPathFilter: rawOldPathFilter } : {}),
        ...(summaryOnly ? { summaryOnly: true } : {}),
        ...(fingerprintOnly ? { fingerprintOnly: true } : {}),
      })
      return Response.json(payload, {
        status: 200,
        headers: { 'cache-control': 'no-store' },
      })
    } catch (error) {
      if (error instanceof WorkspaceDiffError) {
        return Response.json(
          { ok: false, code: error.code, error: error.message },
          { status: error.status, headers: { 'cache-control': 'no-store' } },
        )
      }
      const message = error instanceof Error ? error.message : String(error)
      return Response.json(
        { ok: false, code: 'INTERNAL_ERROR', error: message },
        { status: 500, headers: { 'cache-control': 'no-store' } },
      )
    }
  }
}
