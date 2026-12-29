import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { inflateSync } from 'node:zlib'
import {
  resolveUserShell,
  type MetisProjectEnvResolverLike,
  type MetisResolvedProjectEnv,
  type ResolvedUserShell,
} from '@metis/dsh-adapter'
import {
  createDefaultMetisEnvSettings,
  type MetisDirenvMode,
  type MetisEnvDirenvStatus,
  type MetisEnvSettings,
  type MetisEnvSettingsResponse,
  type MetisEnvShellStatus,
} from '@metis/protocol'
import type { EnvSettingsStore } from './env-settings.ts'
import { appendNixProfileFallbackPaths, expandHostCwd } from './host-runtime-env.ts'
import { resolveCanonicalPath } from './permission-policy.ts'

export interface DirenvWatchEntry {
  readonly path: string
  readonly modtime?: number
  readonly exists?: boolean
}

export interface WatchPathStatSnapshot {
  readonly path: string
  readonly exists: boolean
  readonly mtimeMs?: number
  readonly size?: number
  readonly isDirectory?: boolean
}

export interface DirenvBinaryProbeResult {
  readonly available: boolean
  readonly binaryPath?: string
  readonly version?: string
}

export interface DirenvExportJsonOptions {
  readonly binaryPath: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}

export interface DirenvExportJsonResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
  readonly timedOut?: boolean
  readonly errorCode?: string
}

export interface ProjectEnvResolution extends MetisResolvedProjectEnv {
  readonly env: NodeJS.ProcessEnv
  readonly shell: ResolvedUserShell
  readonly warnings: string[]
  readonly watchGeneration: number
  readonly direnvActive: boolean
  readonly direnvBlocked: boolean
  readonly envrcPath?: string
}

export interface ProjectEnvResolverOptions {
  readonly envSettingsStore?: EnvSettingsStore
  readonly getSettings?: () => MetisEnvSettings
  readonly platform?: NodeJS.Platform
  readonly baseHostEnv?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly metisHome?: string
  readonly now?: () => number
  readonly maxCacheEntries?: number
  readonly direnvTimeoutMs?: number
  readonly probeBinaryTtlMs?: number
  readonly pathExists?: (candidate: string) => boolean
  readonly statPath?: (targetPath: string) => Promise<WatchPathStatSnapshot>
  readonly findNearestEnvrc?: (cwd: string) => Promise<string | undefined>
  readonly probeDirenvBinary?: (env: NodeJS.ProcessEnv) => Promise<DirenvBinaryProbeResult>
  readonly runDirenvExportJson?: (options: DirenvExportJsonOptions) => Promise<DirenvExportJsonResult>
  readonly logger?: {
    warn?(message: string): void
  }
}

const DEFAULT_MAX_CACHE_ENTRIES = 64
const DEFAULT_DIRENV_TIMEOUT_MS = 15_000
const DEFAULT_PROBE_BINARY_TTL_MS = 30_000
const DIRENV_PROBE_TIMEOUT_MS = 3_000
const MAX_DIRENV_WATCHES_INFLATE_BYTES = 2 * 1024 * 1024
const MAX_DIRENV_EXPORT_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_TAMPER_GUARD_ENVRC_BYTES = 1024 * 1024
const DIRENV_BLOCKED_RE = /is blocked/i

const DIRENV_STATE_KEYS = [
  'DIRENV_DIR',
  'DIRENV_FILE',
  'DIRENV_WATCHES',
  'DIRENV_DIFF',
] as const

const INHERITED_STRIPPED_ENV_KEYS = [
  'DIRENV_DIR',
  'DIRENV_FILE',
  'DIRENV_WATCHES',
  'DIRENV_DIFF',
  'PWD',
] as const

type DirenvStateKey = (typeof DIRENV_STATE_KEYS)[number]

interface DirenvInternalState {
  DIRENV_DIR?: string
  DIRENV_FILE?: string
  DIRENV_WATCHES?: string
  /** Strictly memory-only. NEVER logged, persisted, returned in child env, or exposed in status. */
  DIRENV_DIFF?: string
}

interface MainRepoWatchContext {
  readonly mainCwd: string
  readonly mainRoot: string
  readonly mainNearestEnvrcPath?: string
}

interface LinkedWorktreeInfo {
  readonly worktreeRoot: string
  readonly mainRepoRoot: string
  readonly dotGitFilePath: string
  readonly gitDirPath: string
  readonly commonDirFilePath: string
  readonly mappedMainCwd: string
}

type MetisPathClassification =
  | { readonly kind: 'blocked' }
  | { readonly kind: 'managed_worktree'; readonly worktreeRoot: string }
  | { readonly kind: 'external' }

interface CachedDirenvEntry {
  readonly cacheKey: string
  readonly normalizedCwd: string
  readonly cwd: string
  readonly direnvMode: MetisDirenvMode
  readonly binaryAvailable: boolean
  readonly binaryPath?: string
  readonly envrcSearchBoundary?: string
  readonly nearestEnvrcPath?: string
  readonly envrcPath?: string
  readonly inheritedFromMain?: boolean
  readonly skippedWorktreeFallback?: boolean
  readonly mainWatchContext?: MainRepoWatchContext
  readonly direnvState: DirenvInternalState
  readonly appliedDelta: Record<string, string | null>
  readonly watchSnapshots: readonly WatchPathStatSnapshot[]
  readonly watchedCount: number
  readonly active: boolean
  readonly blocked: boolean
  readonly warnings: readonly string[]
  readonly error?: string
  readonly watchGeneration: number
  readonly updatedAt: number
}

interface CachedBinaryProbe {
  readonly pathKey: string
  readonly checkedAt: number
  readonly result: DirenvBinaryProbeResult
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDirenvStateKey(key: string): key is DirenvStateKey {
  return (
    key === 'DIRENV_DIR' ||
    key === 'DIRENV_FILE' ||
    key === 'DIRENV_WATCHES' ||
    key === 'DIRENV_DIFF'
  )
}

/**
 * Decode a `DIRENV_WATCHES` payload (`base64url` + `zlib.inflateSync` -> JSON array)
 * into normalized watch entries. Never throws on malformed input.
 */
export function decodeDirenvWatches(encoded: string): DirenvWatchEntry[] {
  if (typeof encoded !== 'string') return []
  const trimmed = encoded.trim()
  if (trimmed.length === 0) return []

  try {
    const standardB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/')
    const remainder = standardB64.length % 4
    if (remainder === 1) return []
    const padded = remainder === 0 ? standardB64 : `${standardB64}${'='.repeat(4 - remainder)}`
    const compressed = Buffer.from(padded, 'base64')
    if (compressed.length === 0) return []

    const inflated = inflateSync(compressed, {
      maxOutputLength: MAX_DIRENV_WATCHES_INFLATE_BYTES,
    })
    const parsed: unknown = JSON.parse(inflated.toString('utf8'))
    if (!Array.isArray(parsed)) return []

    const entries: DirenvWatchEntry[] = []
    for (const item of parsed) {
      if (!isPlainRecord(item)) continue
      const rawPath = item.path ?? item.Path
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) continue
      const rawModtime = item.modtime ?? item.ModTime ?? item.Modtime
      const rawExists = item.exists ?? item.Exists
      entries.push({
        path: rawPath,
        ...(typeof rawModtime === 'number' && Number.isFinite(rawModtime)
          ? { modtime: rawModtime }
          : {}),
        ...(typeof rawExists === 'boolean' ? { exists: rawExists } : {}),
      })
    }
    return entries
  } catch {
    return []
  }
}

async function defaultStatPath(targetPath: string): Promise<WatchPathStatSnapshot> {
  try {
    const info = await stat(targetPath)
    return {
      path: targetPath,
      exists: true,
      mtimeMs: info.mtimeMs,
      size: info.size,
      isDirectory: info.isDirectory(),
    }
  } catch {
    return {
      path: targetPath,
      exists: false,
    }
  }
}

function findEnvKey(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (typeof env[key] === 'string') return key
  if (platform !== 'win32') return undefined
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return k
  }
  return undefined
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const matchedKey = findEnvKey(env, key, platform)
  return matchedKey ? env[matchedKey] : undefined
}

function deleteEnvKeys(
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
  platform: NodeJS.Platform,
): void {
  if (platform !== 'win32') {
    for (const key of keys) {
      delete env[key]
    }
    return
  }
  const lowerSet = new Set(keys.map((k) => k.toLowerCase()))
  for (const existing of Object.keys(env)) {
    if (lowerSet.has(existing.toLowerCase())) {
      delete env[existing]
    }
  }
}

async function computeFileSha256(filePath: string): Promise<string | undefined> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_TAMPER_GUARD_ENVRC_BYTES) {
      return undefined
    }
    const buf = await readFile(filePath)
    return createHash('sha256').update(buf).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * Remap any absolute `PATH` entries located at or underneath `mainRepoRoot` to
 * their corresponding path inside `worktreeRoot`, preserving ordering and all
 * external toolchain entries (e.g. `/nix/store/...`) verbatim.
 */
export function remapWorktreePathValue(
  pathValue: string,
  mainRepoRoot: string,
  worktreeRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const delimiter = platform === 'win32' ? ';' : ':'
  const useWin32Path =
    platform === 'win32' ||
    /^[A-Za-z]:[\\/]/.test(mainRepoRoot) ||
    mainRepoRoot.includes('\\')
  const pathApi = useWin32Path ? win32 : posix
  const caseInsensitive = platform === 'win32' || useWin32Path

  const normalizedMainRoots: string[] = []
  const seenRoots = new Set<string>()
  const addMainRoot = (candidate: string | undefined): void => {
    if (!candidate) return
    const resolved = pathApi.resolve(candidate)
    const key = caseInsensitive ? resolved.toLowerCase() : resolved
    if (seenRoots.has(key)) return
    seenRoots.add(key)
    normalizedMainRoots.push(resolved)
  }
  addMainRoot(mainRepoRoot)
  if (!useWin32Path || process.platform === 'win32') {
    addMainRoot(resolveCanonicalPath(mainRepoRoot))
  }

  const resolvedWorktreeRoot = pathApi.resolve(worktreeRoot)

  return pathValue
    .split(delimiter)
    .map((rawSegment) => {
      if (rawSegment.length === 0) return rawSegment
      const wasQuoted =
        platform === 'win32' &&
        rawSegment.length >= 2 &&
        rawSegment.startsWith('"') &&
        rawSegment.endsWith('"')
      const cleaned = wasQuoted ? rawSegment.slice(1, -1) : rawSegment
      if (!cleaned || !pathApi.isAbsolute(cleaned)) {
        return rawSegment
      }
      const normalizedSeg = pathApi.resolve(cleaned)
      const segCmp = caseInsensitive ? normalizedSeg.toLowerCase() : normalizedSeg

      for (const candidateRoot of normalizedMainRoots) {
        const rootCmp = caseInsensitive ? candidateRoot.toLowerCase() : candidateRoot
        if (segCmp === rootCmp) {
          return wasQuoted ? `"${resolvedWorktreeRoot}"` : resolvedWorktreeRoot
        }
        const relCmp = pathApi.relative(rootCmp, segCmp)
        if (
          relCmp &&
          relCmp !== '..' &&
          !relCmp.startsWith(`..${pathApi.sep}`) &&
          !relCmp.startsWith('../') &&
          !relCmp.startsWith('..\\') &&
          !pathApi.isAbsolute(relCmp)
        ) {
          const rawRel = pathApi.relative(candidateRoot, normalizedSeg)
          const remapped = pathApi.join(resolvedWorktreeRoot, rawRel)
          return wasQuoted ? `"${remapped}"` : remapped
        }
      }
      return rawSegment
    })
    .join(delimiter)
}

function resolveDirenvAllowDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
): string {
  const xdgDataHome = getEnvValue(env, 'XDG_DATA_HOME', platform)?.trim()
  if (xdgDataHome) {
    return join(xdgDataHome, 'direnv', 'allow')
  }
  if (platform === 'win32') {
    const localAppData = getEnvValue(env, 'LOCALAPPDATA', platform)?.trim()
    if (localAppData) {
      return join(localAppData, 'direnv', 'allow')
    }
  }
  return join(homeDir, '.local', 'share', 'direnv', 'allow')
}

function findExecutableOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const rawPath = getEnvValue(env, 'PATH', platform)
  if (!rawPath) return undefined
  const delimiter = platform === 'win32' ? ';' : ':'
  const names =
    platform === 'win32'
      ? [binaryName.endsWith('.exe') ? binaryName : `${binaryName}.exe`, binaryName]
      : [binaryName]

  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      try {
        accessSync(candidate, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
        return candidate
      } catch {
        // Continue searching PATH entries.
      }
    }
  }
  return undefined
}

function execFileCapture(
  binaryPath: string,
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly maxBuffer: number
  },
): Promise<DirenvExportJsonResult> {
  return new Promise((resolvePromise) => {
    execFile(
      binaryPath,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        encoding: 'utf8',
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            exitCode: 0,
          })
          return
        }
        const execErr = err as NodeJS.ErrnoException & {
          readonly killed?: boolean
          readonly signal?: NodeJS.Signals | null
          readonly code?: string | number
        }
        const numericExitCode = typeof execErr.code === 'number' ? execErr.code : null
        const errorCode = typeof execErr.code === 'string' ? execErr.code : undefined
        const timedOut = execErr.killed === true && execErr.signal === 'SIGTERM'
        resolvePromise({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          exitCode: numericExitCode,
          ...(timedOut ? { timedOut: true } : {}),
          ...(errorCode ? { errorCode } : {}),
        })
      },
    )
  })
}

function defaultProbeDirenvBinary(
  platform: NodeJS.Platform,
  homeDir: string,
  pathExists?: (candidate: string) => boolean,
): (env: NodeJS.ProcessEnv) => Promise<DirenvBinaryProbeResult> {
  return async (env: NodeJS.ProcessEnv): Promise<DirenvBinaryProbeResult> => {
    const rawPath = getEnvValue(env, 'PATH', platform)
    const probePath = appendNixProfileFallbackPaths(rawPath, {
      platform,
      homeDir,
      env,
      ...(pathExists ? { pathExists } : {}),
    })
    const probeEnv: NodeJS.ProcessEnv =
      probePath && probePath !== rawPath ? { ...env, PATH: probePath } : env
    const resolvedPath = findExecutableOnPath('direnv', probeEnv, platform)
    const targetBinary = resolvedPath ?? (platform === 'win32' ? 'direnv.exe' : 'direnv')
    const result = await execFileCapture(targetBinary, ['--version'], {
      env: probeEnv,
      timeoutMs: DIRENV_PROBE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    })
    if (result.exitCode !== 0) {
      return { available: false }
    }
    const version = result.stdout.trim().split(/\r?\n/)[0]?.trim()
    return {
      available: true,
      binaryPath: resolvedPath ?? targetBinary,
      ...(version ? { version } : {}),
    }
  }
}

function defaultRunDirenvExportJson(
  options: DirenvExportJsonOptions,
): Promise<DirenvExportJsonResult> {
  return execFileCapture(options.binaryPath, ['export', 'json'], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    maxBuffer: MAX_DIRENV_EXPORT_BUFFER_BYTES,
  })
}

function stripDirenvKeys(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...source }
  for (const key of DIRENV_STATE_KEYS) {
    delete copy[key]
  }
  return copy
}

function computeBaseEnvFingerprint(cleanBase: NodeJS.ProcessEnv): string {
  const hash = createHash('sha256')
  const keys = Object.keys(cleanBase).sort()
  for (const key of keys) {
    if (isDirenvStateKey(key)) continue
    const value = cleanBase[key]
    if (typeof value !== 'string') continue
    hash.update(`${key.length}:${key}=${value.length}:${value}\0`)
  }
  return hash.digest('hex')
}

function applyDeltaToEnv(
  baseEnv: NodeJS.ProcessEnv,
  delta: Readonly<Record<string, string | null>>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv }
  for (const [key, value] of Object.entries(delta)) {
    if (key === 'DIRENV_DIFF') continue
    if (value === null) {
      delete out[key]
    } else {
      out[key] = value
    }
  }
  delete out.DIRENV_DIFF
  return out
}

function deltasEqual(
  a: Readonly<Record<string, string | null>>,
  b: Readonly<Record<string, string | null>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (a[key] !== b[key]) return false
  }
  return true
}

function snapshotsEqual(
  cached: WatchPathStatSnapshot,
  current: WatchPathStatSnapshot,
): boolean {
  if (cached.exists !== current.exists) return false
  if (!cached.exists) return true
  return cached.mtimeMs === current.mtimeMs && cached.size === current.size
}

function watchSnapshotListsEqual(
  a: readonly WatchPathStatSnapshot[],
  b: readonly WatchPathStatSnapshot[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (left.path !== right.path || !snapshotsEqual(left, right)) {
      return false
    }
  }
  return true
}

function parseDirenvExportPayload(
  stdout: string,
): Record<string, string | null> | undefined {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed)) return undefined
  const out: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null) {
      out[key] = null
    } else if (typeof value === 'string') {
      out[key] = value
    }
  }
  return out
}

/**
 * Host-side project environment & user shell resolver with a two-level
 * dynamic `direnv` cache:
 * - L1 (~0.02 ms): ancestor `.envrc` discovery + `stat()` comparison on all
 *   decoded `DIRENV_WATCHES` paths (and `.envrc` / allow dir when blocked).
 * - L2 (authoritative): single-flight `direnv export json` reload/unload
 *   preserving `DIRENV_DIFF` strictly in memory and never leaking it into
 *   child environments, logs, disk, or status responses.
 */
export class ProjectEnvResolver implements MetisProjectEnvResolverLike {
  private readonly envSettingsStore?: EnvSettingsStore
  private readonly getSettingsHook?: () => MetisEnvSettings
  private readonly platform: NodeJS.Platform
  private readonly baseHostEnv: NodeJS.ProcessEnv
  private readonly homeDir: string
  private readonly metisHomeDir?: string
  private readonly now: () => number
  private readonly maxCacheEntries: number
  private readonly direnvTimeoutMs: number
  private readonly probeBinaryTtlMs: number
  private readonly pathExistsHook?: (candidate: string) => boolean
  private readonly statPathHook: (targetPath: string) => Promise<WatchPathStatSnapshot>
  private readonly findNearestEnvrcHook?: (cwd: string) => Promise<string | undefined>
  private readonly probeDirenvBinaryHook: (
    env: NodeJS.ProcessEnv,
  ) => Promise<DirenvBinaryProbeResult>
  private readonly runDirenvExportJsonHook: (
    options: DirenvExportJsonOptions,
  ) => Promise<DirenvExportJsonResult>
  private readonly logger?: { warn?(message: string): void }

  private readonly cache = new Map<string, CachedDirenvEntry>()
  private readonly inFlight = new Map<string, Promise<CachedDirenvEntry>>()
  private cachedProbe?: CachedBinaryProbe
  private cacheEpoch = 0
  private globalGeneration = 0
  private unsubscribeSettings?: () => void

  constructor(options: ProjectEnvResolverOptions = {}) {
    this.envSettingsStore = options.envSettingsStore
    this.getSettingsHook = options.getSettings
    this.platform = options.platform ?? process.platform
    this.baseHostEnv = options.baseHostEnv ?? process.env
    this.homeDir =
      options.homeDir ??
      getEnvValue(this.baseHostEnv, 'HOME', this.platform)?.trim() ??
      getEnvValue(this.baseHostEnv, 'USERPROFILE', this.platform)?.trim() ??
      homedir()
    const rawMetisHome = options.metisHome?.trim()
    this.metisHomeDir = rawMetisHome
      ? resolve(expandHostCwd(rawMetisHome, this.baseHostEnv))
      : undefined
    this.now = options.now ?? (() => Date.now())
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES)
    this.direnvTimeoutMs = Math.max(500, options.direnvTimeoutMs ?? DEFAULT_DIRENV_TIMEOUT_MS)
    this.probeBinaryTtlMs = Math.max(0, options.probeBinaryTtlMs ?? DEFAULT_PROBE_BINARY_TTL_MS)
    this.pathExistsHook = options.pathExists
    this.statPathHook = options.statPath ?? defaultStatPath
    this.findNearestEnvrcHook = options.findNearestEnvrc
    this.probeDirenvBinaryHook =
      options.probeDirenvBinary ??
      defaultProbeDirenvBinary(this.platform, this.homeDir, this.pathExistsHook)
    this.runDirenvExportJsonHook = options.runDirenvExportJson ?? defaultRunDirenvExportJson
    this.logger = options.logger

    if (this.envSettingsStore) {
      this.unsubscribeSettings = this.envSettingsStore.subscribe(() => {
        this.clearCache()
      })
    }
  }

  /** Clear all cached L1/L2 entries and binary probe results. */
  clearCache(): void {
    this.cacheEpoch += 1
    this.cache.clear()
    this.inFlight.clear()
    this.cachedProbe = undefined
  }

  /** Unsubscribe from `EnvSettingsStore` and release cached in-memory state. */
  dispose(): void {
    this.unsubscribeSettings?.()
    this.unsubscribeSettings = undefined
    this.clearCache()
  }

  private readSettings(): MetisEnvSettings {
    if (this.envSettingsStore) return this.envSettingsStore.getSettings()
    if (this.getSettingsHook) return this.getSettingsHook()
    return createDefaultMetisEnvSettings()
  }

  private normalizeCwd(rawCwd: string): {
    readonly cwd: string
    readonly normalizedCwd: string
  } {
    const expanded = expandHostCwd(rawCwd, this.baseHostEnv)
    const cwd = resolve(expanded || '.')
    const normalizedCwd = this.platform === 'win32' ? cwd.toLowerCase() : cwd
    return { cwd, normalizedCwd }
  }

  private makeCacheKey(normalizedCwd: string, cleanBase: NodeJS.ProcessEnv): string {
    return `${normalizedCwd}\0${computeBaseEnvFingerprint(cleanBase)}`
  }

  private findLatestEntryForCwd(normalizedCwd: string): CachedDirenvEntry | undefined {
    let latest: CachedDirenvEntry | undefined
    for (const entry of this.cache.values()) {
      if (entry.normalizedCwd !== normalizedCwd) continue
      if (
        !latest ||
        entry.watchGeneration > latest.watchGeneration ||
        (entry.watchGeneration === latest.watchGeneration && entry.updatedAt >= latest.updatedAt)
      ) {
        latest = entry
      }
    }
    return latest
  }

  private pathsEqual(a: string, b: string): boolean {
    const normA = resolve(a)
    const normB = resolve(b)
    return this.platform === 'win32'
      ? normA.toLowerCase() === normB.toLowerCase()
      : normA === normB
  }

  private isCanonicalPathEqualOrInside(canonicalRoot: string, canonicalTarget: string): boolean {
    const rootCmp = this.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
    const targetCmp = this.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget
    if (rootCmp === targetCmp) return true
    const rel = relative(rootCmp, targetCmp)
    if (!rel) return true
    return (
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel)
    )
  }

  /**
   * Classify `cwd` relative to `$METIS_HOME`:
   * - Internal control paths (`$METIS_HOME`, `work/sidecar`, `work/scratch`, `acp-cwd`,
   *   `worktrees`, `worktrees/<repo>`, etc.) are strictly blocked from `.envrc` resolution.
   * - Managed Git worktrees (`$METIS_HOME/worktrees/<repo>/<slug>` and subdirectories)
   *   are explicitly allowed with upward lookup hard-bounded at `<slug>`.
   * - Paths outside `$METIS_HOME` are classified as `external`.
   */
  private classifyMetisPath(cwd: string): MetisPathClassification {
    if (!this.metisHomeDir) {
      return { kind: 'external' }
    }
    const canonicalRoot = resolveCanonicalPath(this.metisHomeDir)
    const canonicalTarget = resolveCanonicalPath(cwd)
    if (!canonicalRoot || !canonicalTarget) {
      // Fail closed on unresolvable symlink cycles when a metisHome fence is active.
      return { kind: 'blocked' }
    }
    if (!this.isCanonicalPathEqualOrInside(canonicalRoot, canonicalTarget)) {
      return { kind: 'external' }
    }
    const relRaw = relative(canonicalRoot, canonicalTarget)
    if (!relRaw) {
      return { kind: 'blocked' }
    }
    const segments = relRaw.split(/[\\/]+/).filter(Boolean)
    const firstSeg = segments[0]
    const isWorktreesRoot =
      firstSeg !== undefined &&
      (this.platform === 'win32' ? firstSeg.toLowerCase() === 'worktrees' : firstSeg === 'worktrees')
    if (isWorktreesRoot && segments.length >= 3) {
      return {
        kind: 'managed_worktree',
        worktreeRoot: join(canonicalRoot, segments[0]!, segments[1]!, segments[2]!),
      }
    }
    return { kind: 'blocked' }
  }

  private pickInnerBoundary(a?: string, b?: string): string | undefined {
    if (!a) return b
    if (!b) return a
    const canonA = resolveCanonicalPath(a) ?? resolve(a)
    const canonB = resolveCanonicalPath(b) ?? resolve(b)
    if (this.isCanonicalPathEqualOrInside(canonA, canonB)) return canonB
    return canonA
  }

  private normalizeRelativeInsideRoot(root: string, filePath: string): string | undefined {
    const canonicalRoot = resolveCanonicalPath(root)
    const canonicalFile = resolveCanonicalPath(filePath)
    if (!canonicalRoot || !canonicalFile) return undefined
    const rel = relative(canonicalRoot, canonicalFile)
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith('../') ||
      rel.startsWith('..\\') ||
      isAbsolute(rel)
    ) {
      return undefined
    }
    const portable = rel.replace(/\\/g, '/')
    return this.platform === 'win32' ? portable.toLowerCase() : portable
  }

  private async findNearestEnvrc(
    cwd: string,
    explicitBoundaryRoot?: string,
  ): Promise<string | undefined> {
    const metisPath = this.classifyMetisPath(cwd)
    if (metisPath.kind === 'blocked') {
      return undefined
    }
    const effectiveBoundary = this.pickInnerBoundary(
      metisPath.kind === 'managed_worktree' ? metisPath.worktreeRoot : undefined,
      explicitBoundaryRoot,
    )
    const canonicalBoundary = effectiveBoundary
      ? (resolveCanonicalPath(effectiveBoundary) ?? resolve(effectiveBoundary))
      : undefined

    if (this.findNearestEnvrcHook) {
      const candidate = await this.findNearestEnvrcHook(cwd)
      if (!candidate) return undefined
      if (canonicalBoundary) {
        const canonicalCandidate = resolveCanonicalPath(candidate) ?? resolve(candidate)
        if (!this.isCanonicalPathEqualOrInside(canonicalBoundary, canonicalCandidate)) {
          return undefined
        }
      }
      return candidate
    }

    let current = resolve(cwd)
    while (true) {
      const candidate = join(current, '.envrc')
      const info = await this.statPathHook(candidate)
      if (info.exists && info.isDirectory !== true) {
        return candidate
      }
      if (canonicalBoundary) {
        const canonicalCurrent = resolveCanonicalPath(current) ?? current
        if (this.pathsEqual(canonicalCurrent, canonicalBoundary)) {
          return undefined
        }
      }
      const parent = dirname(current)
      if (parent === current) {
        return undefined
      }
      if (canonicalBoundary) {
        const canonicalParent = resolveCanonicalPath(parent) ?? parent
        if (!this.isCanonicalPathEqualOrInside(canonicalBoundary, canonicalParent)) {
          return undefined
        }
      }
      current = parent
    }
  }

  /**
   * Zero-subprocess detection of a Linked Git Worktree (`.git` file -> `gitdir:` ->
   * `commondir` -> main repository working tree root), hard-bounded by `stopAtBoundary`
   * when provided. Returns `null` for main repos, submodules, bare repos, or non-git paths.
   */
  private async detectLinkedWorktree(
    cwd: string,
    stopAtBoundary?: string,
  ): Promise<LinkedWorktreeInfo | null> {
    const canonicalBoundary = stopAtBoundary
      ? (resolveCanonicalPath(stopAtBoundary) ?? resolve(stopAtBoundary))
      : undefined
    let current = resolve(cwd)
    const canonicalCwd = resolveCanonicalPath(cwd) ?? current

    while (true) {
      const dotGitPath = join(current, '.git')
      let dotGitInfo: Awaited<ReturnType<typeof stat>> | undefined
      try {
        dotGitInfo = await stat(dotGitPath)
      } catch {
        dotGitInfo = undefined
      }

      if (dotGitInfo) {
        if (dotGitInfo.isDirectory()) {
          const gitDir = resolve(dotGitPath)
          const commonDirFilePath = join(gitDir, 'commondir')
          let rawCommon: string
          try {
            rawCommon = (await readFile(commonDirFilePath, 'utf8')).trim()
          } catch {
            // Standard main repository `.git/` directory without `commondir`.
            return null
          }
          if (!rawCommon) return null
          const commonDir = resolve(gitDir, rawCommon)
          if (this.pathsEqual(commonDir, gitDir)) {
            return null
          }
          return this.buildLinkedWorktreeInfo({
            worktreeRoot: current,
            canonicalCwd,
            dotGitFilePath: dotGitPath,
            gitDirPath: gitDir,
            commonDirFilePath,
            commonDir,
          })
        }

        if (dotGitInfo.isFile()) {
          let content: string
          try {
            content = await readFile(dotGitPath, 'utf8')
          } catch {
            return null
          }
          const match = /^gitdir:\s*(.+)$/mu.exec(content)
          const rawGitDir = match?.[1]?.trim()
          if (!rawGitDir) return null
          const gitDir = resolve(current, rawGitDir)
          try {
            const gitDirInfo = await stat(gitDir)
            if (!gitDirInfo.isDirectory()) return null
          } catch {
            return null
          }

          const commonDirFilePath = join(gitDir, 'commondir')
          let rawCommon: string
          try {
            rawCommon = (await readFile(commonDirFilePath, 'utf8')).trim()
          } catch {
            // Submodule or standalone gitfile without `commondir`.
            return null
          }
          if (!rawCommon) return null
          const commonDir = resolve(gitDir, rawCommon)
          if (this.pathsEqual(commonDir, gitDir)) {
            return null
          }

          return this.buildLinkedWorktreeInfo({
            worktreeRoot: current,
            canonicalCwd,
            dotGitFilePath: dotGitPath,
            gitDirPath: gitDir,
            commonDirFilePath,
            commonDir,
          })
        }

        return null
      }

      if (canonicalBoundary) {
        const canonicalCurrent = resolveCanonicalPath(current) ?? current
        if (this.pathsEqual(canonicalCurrent, canonicalBoundary)) {
          return null
        }
      }

      const parent = dirname(current)
      if (parent === current) {
        return null
      }
      if (canonicalBoundary) {
        const canonicalParent = resolveCanonicalPath(parent) ?? parent
        if (!this.isCanonicalPathEqualOrInside(canonicalBoundary, canonicalParent)) {
          return null
        }
      }
      current = parent
    }
  }

  private async buildLinkedWorktreeInfo(params: {
    readonly worktreeRoot: string
    readonly canonicalCwd: string
    readonly dotGitFilePath: string
    readonly gitDirPath: string
    readonly commonDirFilePath: string
    readonly commonDir: string
  }): Promise<LinkedWorktreeInfo | null> {
    const normalizedCommon = resolve(params.commonDir)
    if (basename(normalizedCommon).toLowerCase() !== '.git') {
      // Bare repository without a main working tree.
      return null
    }
    const candidateMain = dirname(normalizedCommon)
    if (!candidateMain || candidateMain === normalizedCommon) {
      return null
    }
    try {
      const info = await stat(candidateMain)
      if (!info.isDirectory()) return null
    } catch {
      return null
    }

    const canonicalWorktreeRoot =
      resolveCanonicalPath(params.worktreeRoot) ?? resolve(params.worktreeRoot)
    const canonicalMainRoot = resolveCanonicalPath(candidateMain) ?? resolve(candidateMain)
    if (this.pathsEqual(canonicalWorktreeRoot, canonicalMainRoot)) {
      return null
    }
    if (this.classifyMetisPath(candidateMain).kind === 'blocked') {
      return null
    }

    const relSubdir = relative(canonicalWorktreeRoot, params.canonicalCwd)
    let mappedMainCwd = candidateMain
    if (
      relSubdir &&
      relSubdir !== '.' &&
      relSubdir !== '..' &&
      !relSubdir.startsWith(`..${sep}`) &&
      !relSubdir.startsWith('../') &&
      !relSubdir.startsWith('..\\') &&
      !isAbsolute(relSubdir)
    ) {
      let probeDir = resolve(candidateMain, relSubdir)
      while (true) {
        const canonicalProbe = resolveCanonicalPath(probeDir) ?? probeDir
        if (!this.isCanonicalPathEqualOrInside(canonicalMainRoot, canonicalProbe)) {
          mappedMainCwd = candidateMain
          break
        }
        try {
          const probeInfo = await stat(probeDir)
          if (probeInfo.isDirectory()) {
            mappedMainCwd = probeDir
            break
          }
        } catch {
          // Walk up until an existing ancestor directory inside mainRepoRoot is found.
        }
        const parent = dirname(probeDir)
        if (parent === probeDir || this.pathsEqual(canonicalProbe, canonicalMainRoot)) {
          mappedMainCwd = candidateMain
          break
        }
        probeDir = parent
      }
    }

    return {
      worktreeRoot: params.worktreeRoot,
      mainRepoRoot: candidateMain,
      dotGitFilePath: params.dotGitFilePath,
      gitDirPath: params.gitDirPath,
      commonDirFilePath: params.commonDirFilePath,
      mappedMainCwd,
    }
  }

  private materializeEntryEnv(
    baseEnv: NodeJS.ProcessEnv,
    entry: CachedDirenvEntry,
  ): NodeJS.ProcessEnv {
    const out = applyDeltaToEnv(baseEnv, entry.appliedDelta)
    if (entry.inheritedFromMain) {
      deleteEnvKeys(out, INHERITED_STRIPPED_ENV_KEYS, this.platform)
    } else {
      delete out.DIRENV_DIFF
    }
    return out
  }

  private async probeDirenv(env: NodeJS.ProcessEnv): Promise<DirenvBinaryProbeResult> {
    const pathKey = getEnvValue(env, 'PATH', this.platform) ?? ''
    const nowMs = this.now()
    if (
      this.cachedProbe &&
      this.cachedProbe.pathKey === pathKey &&
      nowMs - this.cachedProbe.checkedAt < this.probeBinaryTtlMs
    ) {
      return this.cachedProbe.result
    }
    const result = await this.probeDirenvBinaryHook(env)
    this.cachedProbe = {
      pathKey,
      checkedAt: nowMs,
      result,
    }
    return result
  }

  /** Resolve the active user shell using stored override settings and host environment. */
  getResolvedShell(baseEnv?: NodeJS.ProcessEnv): ResolvedUserShell {
    const settings = this.readSettings()
    return resolveUserShell({
      platform: this.platform,
      env: baseEnv ?? this.baseHostEnv,
      shellOverride: settings.shell,
      ...(this.pathExistsHook ? { pathExists: this.pathExistsHook } : {}),
    })
  }

  private getLruEntry(cacheKey: string): CachedDirenvEntry | undefined {
    const entry = this.cache.get(cacheKey)
    if (!entry) return undefined
    this.cache.delete(cacheKey)
    this.cache.set(cacheKey, entry)
    return entry
  }

  private setLruEntry(entry: CachedDirenvEntry): void {
    this.cache.delete(entry.cacheKey)
    this.cache.set(entry.cacheKey, entry)
    while (this.cache.size > this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey === undefined) break
      this.cache.delete(oldestKey)
    }
  }

  private async checkL1Freshness(
    entry: CachedDirenvEntry,
    expectedMode: MetisDirenvMode,
    binaryAvailable: boolean,
  ): Promise<boolean> {
    if (entry.direnvMode !== expectedMode) return false
    if (entry.binaryAvailable !== binaryAvailable) return false

    const nearestEnvrc = await this.findNearestEnvrc(entry.cwd, entry.envrcSearchBoundary)
    if (nearestEnvrc !== entry.nearestEnvrcPath) {
      return false
    }

    if (entry.mainWatchContext) {
      const mainNearest = await this.findNearestEnvrc(
        entry.mainWatchContext.mainCwd,
        entry.mainWatchContext.mainRoot,
      )
      if (mainNearest !== entry.mainWatchContext.mainNearestEnvrcPath) {
        return false
      }
    }

    if (entry.watchSnapshots.length === 0) {
      return true
    }

    const currentStats = await Promise.all(
      entry.watchSnapshots.map((snapshot) => this.statPathHook(snapshot.path)),
    )
    for (let i = 0; i < entry.watchSnapshots.length; i += 1) {
      const cached = entry.watchSnapshots[i]!
      const current = currentStats[i]!
      if (!snapshotsEqual(cached, current)) {
        return false
      }
    }
    return true
  }

  private async snapshotWatchPaths(paths: Iterable<string>): Promise<WatchPathStatSnapshot[]> {
    const unique: string[] = []
    const seen = new Set<string>()
    for (const raw of paths) {
      const cleaned = raw.trim()
      if (!cleaned) continue
      const key = this.platform === 'win32' ? cleaned.toLowerCase() : cleaned
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(cleaned)
    }
    return Promise.all(unique.map((target) => this.statPathHook(target)))
  }

  private computeWatchGeneration(params: {
    readonly prev?: CachedDirenvEntry
    readonly normalizedCwd: string
    readonly nextDelta: Readonly<Record<string, string | null>>
    readonly active: boolean
    readonly blocked: boolean
    readonly nearestEnvrc?: string
    readonly envrcPath?: string
    readonly watchSnapshots: readonly WatchPathStatSnapshot[]
  }): number {
    const { prev, normalizedCwd, nextDelta, active, blocked, nearestEnvrc, envrcPath, watchSnapshots } =
      params
    if (prev !== undefined) {
      const deltaChanged = !deltasEqual(prev.appliedDelta, nextDelta)
      const stateChanged =
        prev.active !== active || prev.blocked !== blocked || prev.envrcPath !== envrcPath
      return deltaChanged || stateChanged ? ++this.globalGeneration : prev.watchGeneration
    }
    const hasInitialEffect = active || blocked || Object.keys(nextDelta).length > 0
    if (!hasInitialEffect) {
      return 0
    }
    const existingForCwd = this.findLatestEntryForCwd(normalizedCwd)
    const matchesExistingCwdSnapshot =
      existingForCwd !== undefined &&
      existingForCwd.watchGeneration > 0 &&
      existingForCwd.active === active &&
      existingForCwd.blocked === blocked &&
      existingForCwd.nearestEnvrcPath === nearestEnvrc &&
      existingForCwd.envrcPath === envrcPath &&
      watchSnapshotListsEqual(existingForCwd.watchSnapshots, watchSnapshots)
    return matchesExistingCwdSnapshot ? existingForCwd.watchGeneration : ++this.globalGeneration
  }

  private async resolveEntryInternal(params: {
    readonly cwd: string
    readonly normalizedCwd: string
    readonly baseEnv: NodeJS.ProcessEnv
    readonly cleanBase: NodeJS.ProcessEnv
    readonly settings: MetisEnvSettings
    readonly probe: DirenvBinaryProbeResult
    readonly managedWorktreeRoot?: string
    readonly allowWorktreeFallback: boolean
  }): Promise<CachedDirenvEntry> {
    const {
      cwd,
      normalizedCwd,
      baseEnv,
      cleanBase,
      settings,
      probe,
      managedWorktreeRoot,
      allowWorktreeFallback,
    } = params
    const cacheKey = this.makeCacheKey(normalizedCwd, cleanBase)

    const cached = this.getLruEntry(cacheKey)
    if (
      cached &&
      (!allowWorktreeFallback || !cached.skippedWorktreeFallback) &&
      (await this.checkL1Freshness(cached, settings.direnv.enabled, probe.available))
    ) {
      return cached
    }

    let pending = this.inFlight.get(cacheKey)
    if (!pending) {
      const epoch = this.cacheEpoch
      pending = this.runL2Reload({
        cacheKey,
        normalizedCwd,
        cwd,
        settings,
        probe,
        baseEnv,
        prev: cached,
        epoch,
        managedWorktreeRoot,
        allowWorktreeFallback,
      })
      this.inFlight.set(cacheKey, pending)
      pending.finally(() => {
        if (this.inFlight.get(cacheKey) === pending) {
          this.inFlight.delete(cacheKey)
        }
      })
    }

    return pending
  }

  private async tryResolveLinkedWorktreeFallback(params: {
    readonly cacheKey: string
    readonly normalizedCwd: string
    readonly cwd: string
    readonly settings: MetisEnvSettings
    readonly probe: DirenvBinaryProbeResult
    readonly baseEnv: NodeJS.ProcessEnv
    readonly cleanBase: NodeJS.ProcessEnv
    readonly prev?: CachedDirenvEntry
    readonly epoch: number
    readonly allowDir: string
    readonly searchBoundary?: string
    readonly nearestEnvrc?: string
    readonly localBlocked: boolean
    readonly localBlockedWarning?: string
    readonly localWatchPaths: readonly string[]
  }): Promise<CachedDirenvEntry | undefined> {
    const {
      cacheKey,
      normalizedCwd,
      cwd,
      settings,
      probe,
      baseEnv,
      cleanBase,
      prev,
      epoch,
      allowDir,
      searchBoundary,
      nearestEnvrc,
      localBlocked,
      localBlockedWarning,
      localWatchPaths,
    } = params

    const wtInfo = await this.detectLinkedWorktree(cwd, searchBoundary)
    if (!wtInfo) {
      return undefined
    }

    const wtEnvrc = await this.findNearestEnvrc(cwd, wtInfo.worktreeRoot)
    const mainEnvrc = await this.findNearestEnvrc(wtInfo.mappedMainCwd, wtInfo.mainRepoRoot)
    const mainWatchContext: MainRepoWatchContext = {
      mainCwd: wtInfo.mappedMainCwd,
      mainRoot: wtInfo.mainRepoRoot,
      ...(mainEnvrc ? { mainNearestEnvrcPath: mainEnvrc } : {}),
    }

    // SHA-256 Tamper Guard (I3): if the worktree contains an unapproved `.envrc`,
    // require an exact match on BOTH relative path AND SHA-256 bytes against the
    // main repository's corresponding `.envrc`; otherwise fail closed.
    if (wtEnvrc !== undefined) {
      let tamperGuardMatched = false
      if (mainEnvrc !== undefined) {
        const wtRel = this.normalizeRelativeInsideRoot(wtInfo.worktreeRoot, wtEnvrc)
        const mainRel = this.normalizeRelativeInsideRoot(wtInfo.mainRepoRoot, mainEnvrc)
        if (wtRel !== undefined && mainRel !== undefined && wtRel === mainRel) {
          const [wtHash, mainHash] = await Promise.all([
            computeFileSha256(wtEnvrc),
            computeFileSha256(mainEnvrc),
          ])
          if (wtHash !== undefined && mainHash !== undefined && wtHash === mainHash) {
            tamperGuardMatched = true
          }
        }
      }

      if (!tamperGuardMatched) {
        const warning = `direnv: .envrc is blocked in ${wtEnvrc} (differs from main repository .envrc); run 'direnv allow' in this worktree to approve its content`
        const watchPaths: string[] = [
          allowDir,
          wtEnvrc,
          wtInfo.dotGitFilePath,
          wtInfo.commonDirFilePath,
          ...localWatchPaths,
        ]
        if (mainEnvrc) watchPaths.push(mainEnvrc)
        const watchSnapshots = await this.snapshotWatchPaths(watchPaths)
        const watchGeneration = this.computeWatchGeneration({
          prev,
          normalizedCwd,
          nextDelta: {},
          active: false,
          blocked: true,
          nearestEnvrc,
          envrcPath: wtEnvrc,
          watchSnapshots,
        })
        const entry: CachedDirenvEntry = {
          cacheKey,
          normalizedCwd,
          cwd,
          direnvMode: settings.direnv.enabled,
          binaryAvailable: true,
          binaryPath: probe.binaryPath,
          ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
          ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc } : {}),
          envrcPath: wtEnvrc,
          mainWatchContext,
          direnvState: {},
          appliedDelta: {},
          watchSnapshots,
          watchedCount: 1,
          active: false,
          blocked: true,
          warnings: [warning],
          error: warning,
          watchGeneration,
          updatedAt: this.now(),
        }
        if (epoch === this.cacheEpoch) {
          this.setLruEntry(entry)
        }
        return entry
      }
    }

    // Neither worktree nor main repo has an `.envrc` (unless a custom hook overrides discovery).
    if (mainEnvrc === undefined && !this.findNearestEnvrcHook) {
      if (localBlocked) {
        return undefined
      }
      const watchPaths: string[] = [
        wtInfo.dotGitFilePath,
        wtInfo.commonDirFilePath,
        ...localWatchPaths,
      ]
      const watchSnapshots = await this.snapshotWatchPaths(watchPaths)
      const watchGeneration = this.computeWatchGeneration({
        prev,
        normalizedCwd,
        nextDelta: {},
        active: false,
        blocked: false,
        nearestEnvrc,
        watchSnapshots,
      })
      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc } : {}),
        mainWatchContext,
        direnvState: {},
        appliedDelta: {},
        watchSnapshots,
        watchedCount: 0,
        active: false,
        blocked: false,
        warnings: [],
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    // 1-hop fallback (I2): reuse main repository's L1/L2 cache with `allowWorktreeFallback: false`.
    const normalizedMain = this.normalizeCwd(wtInfo.mappedMainCwd)
    const mainMetisPath = this.classifyMetisPath(normalizedMain.cwd)
    if (mainMetisPath.kind === 'blocked') {
      return undefined
    }
    const mainEntry = await this.resolveEntryInternal({
      cwd: normalizedMain.cwd,
      normalizedCwd: normalizedMain.normalizedCwd,
      baseEnv,
      cleanBase,
      settings,
      probe,
      managedWorktreeRoot:
        mainMetisPath.kind === 'managed_worktree' ? mainMetisPath.worktreeRoot : undefined,
      allowWorktreeFallback: false,
    })

    const compositeWatchPaths: string[] = [
      allowDir,
      wtInfo.dotGitFilePath,
      wtInfo.commonDirFilePath,
      ...localWatchPaths,
    ]
    if (wtEnvrc) compositeWatchPaths.push(wtEnvrc)
    if (mainEnvrc) compositeWatchPaths.push(mainEnvrc)
    for (const snap of mainEntry.watchSnapshots) {
      compositeWatchPaths.push(snap.path)
    }
    const watchSnapshots = await this.snapshotWatchPaths(compositeWatchPaths)

    if (mainEntry.active && !mainEntry.inheritedFromMain) {
      const inheritedDelta: Record<string, string | null> = {}
      for (const [key, value] of Object.entries(mainEntry.appliedDelta)) {
        const cmpKey = this.platform === 'win32' ? key.toUpperCase() : key
        if (
          cmpKey === 'DIRENV_DIR' ||
          cmpKey === 'DIRENV_FILE' ||
          cmpKey === 'DIRENV_WATCHES' ||
          cmpKey === 'DIRENV_DIFF' ||
          cmpKey === 'PWD'
        ) {
          continue
        }
        inheritedDelta[key] = value
      }

      // Explicitly strip directory-coupled keys (I4) even when present in caller baseEnv.
      for (const strippedKey of INHERITED_STRIPPED_ENV_KEYS) {
        if (strippedKey === 'DIRENV_DIFF') continue
        inheritedDelta[strippedKey] = null
      }

      // Remap any mainRepoRoot-prefixed PATH entries -> worktreeRoot (I4).
      const deltaPathKey = findEnvKey(inheritedDelta as NodeJS.ProcessEnv, 'PATH', this.platform)
      const basePathKey = findEnvKey(cleanBase, 'PATH', this.platform)
      const effectivePathKey = deltaPathKey ?? basePathKey ?? 'PATH'
      const rawEffectivePath =
        (deltaPathKey ? inheritedDelta[deltaPathKey] : undefined) ??
        (basePathKey ? cleanBase[basePathKey] : undefined)
      if (typeof rawEffectivePath === 'string') {
        const remappedPath = remapWorktreePathValue(
          rawEffectivePath,
          wtInfo.mainRepoRoot,
          wtInfo.worktreeRoot,
          this.platform,
        )
        if (remappedPath !== rawEffectivePath || deltaPathKey !== undefined) {
          if (basePathKey && deltaPathKey && basePathKey !== deltaPathKey) {
            inheritedDelta[basePathKey] = null
          }
          inheritedDelta[effectivePathKey] = remappedPath
        }
      }

      delete inheritedDelta.DIRENV_DIFF
      const effectiveEnvrcPath = mainEntry.envrcPath ?? mainEnvrc
      const watchGeneration = this.computeWatchGeneration({
        prev,
        normalizedCwd,
        nextDelta: inheritedDelta,
        active: true,
        blocked: false,
        nearestEnvrc,
        envrcPath: effectiveEnvrcPath,
        watchSnapshots,
      })

      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc } : {}),
        ...(effectiveEnvrcPath ? { envrcPath: effectiveEnvrcPath } : {}),
        inheritedFromMain: true,
        mainWatchContext,
        direnvState: {},
        appliedDelta: inheritedDelta,
        watchSnapshots,
        watchedCount: mainEntry.watchedCount + (wtEnvrc ? 1 : 0),
        active: true,
        blocked: false,
        warnings: [...mainEntry.warnings],
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    // Main repo did not activate (blocked or error): surface honest state with composite watches.
    if (mainEntry.blocked || localBlocked) {
      const effectiveEnvrcPath = wtEnvrc ?? mainEntry.envrcPath ?? mainEnvrc
      const warning =
        localBlockedWarning ??
        mainEntry.warnings[0] ??
        `direnv: .envrc is blocked in ${effectiveEnvrcPath ?? join(cwd, '.envrc')}; run 'direnv allow' to enable project environment`
      const watchGeneration = this.computeWatchGeneration({
        prev,
        normalizedCwd,
        nextDelta: {},
        active: false,
        blocked: true,
        nearestEnvrc,
        envrcPath: effectiveEnvrcPath,
        watchSnapshots,
      })
      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc } : {}),
        ...(effectiveEnvrcPath ? { envrcPath: effectiveEnvrcPath } : {}),
        mainWatchContext,
        direnvState: {},
        appliedDelta: {},
        watchSnapshots,
        watchedCount: effectiveEnvrcPath ? 1 : 0,
        active: false,
        blocked: true,
        warnings: [warning],
        error: warning,
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    const effectiveEnvrcPath = mainEntry.envrcPath ?? mainEnvrc ?? nearestEnvrc
    const watchGeneration = this.computeWatchGeneration({
      prev,
      normalizedCwd,
      nextDelta: {},
      active: false,
      blocked: false,
      nearestEnvrc,
      envrcPath: effectiveEnvrcPath,
      watchSnapshots,
    })
    const entry: CachedDirenvEntry = {
      cacheKey,
      normalizedCwd,
      cwd,
      direnvMode: settings.direnv.enabled,
      binaryAvailable: true,
      binaryPath: probe.binaryPath,
      ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
      ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc } : {}),
      ...(effectiveEnvrcPath ? { envrcPath: effectiveEnvrcPath } : {}),
      mainWatchContext,
      direnvState: {},
      appliedDelta: {},
      watchSnapshots,
      watchedCount: mainEntry.watchedCount,
      active: false,
      blocked: false,
      warnings: [...mainEntry.warnings],
      ...(mainEntry.error ? { error: mainEntry.error } : {}),
      watchGeneration,
      updatedAt: this.now(),
    }
    if (epoch === this.cacheEpoch) {
      this.setLruEntry(entry)
    }
    return entry
  }

  private async runL2Reload(params: {
    readonly cacheKey: string
    readonly normalizedCwd: string
    readonly cwd: string
    readonly settings: MetisEnvSettings
    readonly probe: DirenvBinaryProbeResult
    readonly baseEnv: NodeJS.ProcessEnv
    readonly prev?: CachedDirenvEntry
    readonly epoch: number
    readonly managedWorktreeRoot?: string
    readonly allowWorktreeFallback: boolean
  }): Promise<CachedDirenvEntry> {
    const {
      cacheKey,
      normalizedCwd,
      cwd,
      settings,
      probe,
      baseEnv,
      prev,
      epoch,
      managedWorktreeRoot,
      allowWorktreeFallback,
    } = params
    const searchBoundary = managedWorktreeRoot
    const nearestEnvrc = await this.findNearestEnvrc(cwd, searchBoundary)
    const allowDir = resolveDirenvAllowDir(baseEnv, this.platform, this.homeDir)
    const cleanBase = stripDirenvKeys(baseEnv)

    // Invariant I1: inside a managed worktree (`$METIS_HOME/worktrees/<repo>/<slug>`),
    // when no `.envrc` exists inside `<slug>`, NEVER invoke local `direnv export json`
    // because direnv would otherwise walk upward out of `<slug>` into `$METIS_HOME` or `$HOME`.
    if (managedWorktreeRoot !== undefined && nearestEnvrc === undefined) {
      if (allowWorktreeFallback) {
        const inherited = await this.tryResolveLinkedWorktreeFallback({
          cacheKey,
          normalizedCwd,
          cwd,
          settings,
          probe,
          baseEnv,
          cleanBase,
          prev,
          epoch,
          allowDir,
          searchBoundary,
          nearestEnvrc,
          localBlocked: false,
          localWatchPaths: [],
        })
        if (inherited) {
          return inherited
        }
      }

      const watchSnapshots = await this.snapshotWatchPaths([])
      const watchGeneration = this.computeWatchGeneration({
        prev,
        normalizedCwd,
        nextDelta: {},
        active: false,
        blocked: false,
        nearestEnvrc: undefined,
        watchSnapshots,
      })
      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(!allowWorktreeFallback ? { skippedWorktreeFallback: true } : {}),
        direnvState: {},
        appliedDelta: {},
        watchSnapshots,
        watchedCount: 0,
        active: false,
        blocked: false,
        warnings: [],
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    // Pass clean baseEnv + previously applied local delta + the 4 cached DIRENV_* state keys
    // so direnv computes accurate incremental reloads AND unloads. Never seed inherited
    // main-repo deltas into local direnv export calls.
    const localPrev = prev && !prev.inheritedFromMain ? prev : undefined
    const exportInputEnv: NodeJS.ProcessEnv = localPrev
      ? applyDeltaToEnv(cleanBase, localPrev.appliedDelta)
      : { ...cleanBase }
    if (localPrev) {
      for (const key of DIRENV_STATE_KEYS) {
        const val = localPrev.direnvState[key]
        if (val !== undefined) {
          exportInputEnv[key] = val
        }
      }
    }

    const result = await this.runDirenvExportJsonHook({
      binaryPath: probe.binaryPath ?? (this.platform === 'win32' ? 'direnv.exe' : 'direnv'),
      cwd,
      env: exportInputEnv,
      timeoutMs: this.direnvTimeoutMs,
    })

    const isBlocked = DIRENV_BLOCKED_RE.test(result.stderr)
    if (isBlocked) {
      const envrcDisplay = nearestEnvrc ?? join(cwd, '.envrc')
      const warning = `direnv: .envrc is blocked in ${envrcDisplay}; run 'direnv allow' to enable project environment`
      const watchPaths: string[] = [allowDir]
      if (nearestEnvrc) watchPaths.push(nearestEnvrc)

      if (allowWorktreeFallback) {
        const fallback = await this.tryResolveLinkedWorktreeFallback({
          cacheKey,
          normalizedCwd,
          cwd,
          settings,
          probe,
          baseEnv,
          cleanBase,
          prev,
          epoch,
          allowDir,
          searchBoundary,
          nearestEnvrc,
          localBlocked: true,
          localBlockedWarning: warning,
          localWatchPaths: watchPaths,
        })
        if (fallback) {
          return fallback
        }
      }

      const watchSnapshots = await this.snapshotWatchPaths(watchPaths)
      const changed =
        !prev ||
        !prev.blocked ||
        prev.active ||
        Object.keys(prev.appliedDelta).length > 0 ||
        prev.envrcPath !== nearestEnvrc
      const watchGeneration = changed ? ++this.globalGeneration : prev.watchGeneration

      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc, envrcPath: nearestEnvrc } : {}),
        ...(!allowWorktreeFallback ? { skippedWorktreeFallback: true } : {}),
        direnvState: {},
        appliedDelta: {},
        watchSnapshots,
        watchedCount: nearestEnvrc ? 1 : 0,
        active: false,
        blocked: true,
        warnings: [warning],
        error: warning,
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    if (result.timedOut || result.exitCode !== 0) {
      const errorMessage = result.timedOut
        ? `direnv: export timed out after ${this.direnvTimeoutMs}ms`
        : `direnv: export failed${result.exitCode !== null ? ` (exit ${result.exitCode})` : ''}`
      this.logger?.warn?.(`[project-env-resolver] ${errorMessage} for ${cwd}`)

      const watchPaths: string[] = [allowDir]
      if (nearestEnvrc) watchPaths.push(nearestEnvrc)
      if (prev) {
        for (const snap of prev.watchSnapshots) {
          watchPaths.push(snap.path)
        }
      }
      const watchSnapshots = await this.snapshotWatchPaths(watchPaths)
      const changed =
        !prev || prev.active || prev.blocked || Object.keys(prev.appliedDelta).length > 0
      const watchGeneration = changed ? ++this.globalGeneration : prev.watchGeneration

      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc, envrcPath: nearestEnvrc } : {}),
        ...(!allowWorktreeFallback ? { skippedWorktreeFallback: true } : {}),
        direnvState: {},
        appliedDelta: {},
        watchSnapshots,
        watchedCount: nearestEnvrc ? 1 : 0,
        active: false,
        blocked: false,
        warnings: [errorMessage],
        error: errorMessage,
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    const parsedJson = parseDirenvExportPayload(result.stdout)
    if (parsedJson === undefined) {
      const errorMessage = 'direnv: export returned malformed JSON'
      this.logger?.warn?.(`[project-env-resolver] ${errorMessage} for ${cwd}`)
      const watchPaths: string[] = [allowDir]
      if (nearestEnvrc) watchPaths.push(nearestEnvrc)
      const watchSnapshots = await this.snapshotWatchPaths(watchPaths)
      const changed =
        !prev || prev.active || prev.blocked || Object.keys(prev.appliedDelta).length > 0
      const watchGeneration = changed ? ++this.globalGeneration : prev.watchGeneration
      const entry: CachedDirenvEntry = {
        cacheKey,
        normalizedCwd,
        cwd,
        direnvMode: settings.direnv.enabled,
        binaryAvailable: true,
        binaryPath: probe.binaryPath,
        ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
        ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc, envrcPath: nearestEnvrc } : {}),
        ...(!allowWorktreeFallback ? { skippedWorktreeFallback: true } : {}),
        direnvState: {},
        appliedDelta: {},
        watchSnapshots,
        watchedCount: nearestEnvrc ? 1 : 0,
        active: false,
        blocked: false,
        warnings: [errorMessage],
        error: errorMessage,
        watchGeneration,
        updatedAt: this.now(),
      }
      if (epoch === this.cacheEpoch) {
        this.setLruEntry(entry)
      }
      return entry
    }

    const nextDirenvState: DirenvInternalState = localPrev ? { ...localPrev.direnvState } : {}
    for (const key of DIRENV_STATE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(parsedJson, key)) continue
      const val = parsedJson[key]
      if (val === null || val === undefined) {
        delete nextDirenvState[key]
      } else {
        nextDirenvState[key] = val
      }
    }

    const direnvActive = Boolean(nextDirenvState.DIRENV_DIR || nextDirenvState.DIRENV_FILE)
    if (!direnvActive && allowWorktreeFallback) {
      const fallbackWatchPaths: string[] = []
      if (nearestEnvrc) fallbackWatchPaths.push(nearestEnvrc)
      const fallback = await this.tryResolveLinkedWorktreeFallback({
        cacheKey,
        normalizedCwd,
        cwd,
        settings,
        probe,
        baseEnv,
        cleanBase,
        prev,
        epoch,
        allowDir,
        searchBoundary,
        nearestEnvrc,
        localBlocked: false,
        localWatchPaths: fallbackWatchPaths,
      })
      if (fallback) {
        return fallback
      }
    }

    const nextDelta: Record<string, string | null> = localPrev ? { ...localPrev.appliedDelta } : {}

    for (const [key, value] of Object.entries(parsedJson)) {
      if (key === 'DIRENV_DIFF') {
        // Strictly never placed into appliedDelta or returned child env.
        continue
      }
      if (isDirenvStateKey(key)) {
        if (value === null) {
          delete nextDelta[key]
        } else {
          nextDelta[key] = value
        }
        continue
      }
      if (value === null) {
        if (cleanBase[key] === undefined) {
          delete nextDelta[key]
        } else {
          nextDelta[key] = null
        }
      } else {
        if (cleanBase[key] === value) {
          delete nextDelta[key]
        } else {
          nextDelta[key] = value
        }
      }
    }

    // Never allow DIRENV_DIFF inside appliedDelta under any circumstance.
    delete nextDelta.DIRENV_DIFF

    const decodedWatches = nextDirenvState.DIRENV_WATCHES
      ? decodeDirenvWatches(nextDirenvState.DIRENV_WATCHES)
      : []
    const effectiveEnvrcPath = nearestEnvrc ?? nextDirenvState.DIRENV_FILE

    const watchPathsToStat: string[] = []
    for (const watchEntry of decodedWatches) {
      watchPathsToStat.push(watchEntry.path)
    }
    if (effectiveEnvrcPath) {
      watchPathsToStat.push(effectiveEnvrcPath)
    }
    if (direnvActive || effectiveEnvrcPath) {
      watchPathsToStat.push(allowDir)
    }
    const watchSnapshots = await this.snapshotWatchPaths(watchPathsToStat)

    const watchGeneration = this.computeWatchGeneration({
      prev,
      normalizedCwd,
      nextDelta,
      active: direnvActive,
      blocked: false,
      nearestEnvrc,
      envrcPath: effectiveEnvrcPath,
      watchSnapshots,
    })

    const entry: CachedDirenvEntry = {
      cacheKey,
      normalizedCwd,
      cwd,
      direnvMode: settings.direnv.enabled,
      binaryAvailable: true,
      binaryPath: probe.binaryPath,
      ...(searchBoundary ? { envrcSearchBoundary: searchBoundary } : {}),
      ...(nearestEnvrc ? { nearestEnvrcPath: nearestEnvrc } : {}),
      ...(effectiveEnvrcPath ? { envrcPath: effectiveEnvrcPath } : {}),
      ...(!allowWorktreeFallback && !direnvActive ? { skippedWorktreeFallback: true } : {}),
      direnvState: nextDirenvState,
      appliedDelta: nextDelta,
      watchSnapshots,
      watchedCount: decodedWatches.length,
      active: direnvActive,
      blocked: false,
      warnings: [],
      watchGeneration,
      updatedAt: this.now(),
    }

    if (epoch === this.cacheEpoch) {
      this.setLruEntry(entry)
    }
    return entry
  }

  /**
   * Resolve the effective project environment and user shell for `cwd`, using
   * L1 stat-based cache validation (~0.02 ms) and single-flight L2 `direnv export json`.
   */
  async resolveProjectEnv(options: {
    readonly cwd: string
    readonly baseEnv?: NodeJS.ProcessEnv
  }): Promise<ProjectEnvResolution> {
    const settings = this.readSettings()
    const effectiveBaseEnv = options.baseEnv ?? this.baseHostEnv
    const cleanBase = stripDirenvKeys(effectiveBaseEnv)
    const shell = this.getResolvedShell(effectiveBaseEnv)
    const { cwd, normalizedCwd } = this.normalizeCwd(options.cwd)

    const metisPath = this.classifyMetisPath(cwd)
    if (metisPath.kind === 'blocked') {
      const env = { ...effectiveBaseEnv }
      delete env.DIRENV_DIFF
      return {
        env,
        shell,
        warnings: [],
        watchGeneration: 0,
        direnvActive: false,
        direnvBlocked: false,
      }
    }

    if (settings.direnv.enabled === false) {
      const env = { ...effectiveBaseEnv }
      delete env.DIRENV_DIFF
      return {
        env,
        shell,
        warnings: [],
        watchGeneration: 0,
        direnvActive: false,
        direnvBlocked: false,
      }
    }

    const probe = await this.probeDirenv(effectiveBaseEnv)
    if (!probe.available) {
      const env = { ...effectiveBaseEnv }
      delete env.DIRENV_DIFF
      const warnings =
        settings.direnv.enabled === true
          ? ["direnv: enabled in settings, but 'direnv' binary was not found on PATH"]
          : []
      return {
        env,
        shell,
        warnings,
        watchGeneration: 0,
        direnvActive: false,
        direnvBlocked: false,
      }
    }

    const entry = await this.resolveEntryInternal({
      cwd,
      normalizedCwd,
      baseEnv: effectiveBaseEnv,
      cleanBase,
      settings,
      probe,
      managedWorktreeRoot:
        metisPath.kind === 'managed_worktree' ? metisPath.worktreeRoot : undefined,
      allowWorktreeFallback: true,
    })

    return {
      env: this.materializeEntryEnv(effectiveBaseEnv, entry),
      shell,
      warnings: [...entry.warnings],
      watchGeneration: entry.watchGeneration,
      direnvActive: entry.active,
      direnvBlocked: entry.blocked,
      ...(entry.envrcPath ? { envrcPath: entry.envrcPath } : {}),
    }
  }

  /**
   * Pure L1 staleness check (0 subprocesses): returns `true` when `cwd` has
   * advanced past `sinceGeneration` OR watched files / nearest `.envrc` changed on disk.
   */
  async isEnvStale(cwd: string, sinceGeneration: number): Promise<boolean> {
    const settings = this.readSettings()
    if (settings.direnv.enabled === false) {
      return sinceGeneration > 0
    }

    const { cwd: resolvedCwd, normalizedCwd } = this.normalizeCwd(cwd)
    const metisPath = this.classifyMetisPath(resolvedCwd)
    if (metisPath.kind === 'blocked') {
      return sinceGeneration > 0
    }
    const entry = this.findLatestEntryForCwd(normalizedCwd)
    if (!entry) {
      if (sinceGeneration > 0) return true
      const searchBoundary =
        metisPath.kind === 'managed_worktree' ? metisPath.worktreeRoot : undefined
      let nearestEnvrc = await this.findNearestEnvrc(resolvedCwd, searchBoundary)
      if (!nearestEnvrc) {
        const wtInfo = await this.detectLinkedWorktree(resolvedCwd, searchBoundary)
        if (wtInfo) {
          nearestEnvrc = await this.findNearestEnvrc(wtInfo.mappedMainCwd, wtInfo.mainRepoRoot)
        }
      }
      if (!nearestEnvrc) return false
      const probe = await this.probeDirenv(this.baseHostEnv)
      return probe.available
    }

    if (entry.watchGeneration > sinceGeneration) {
      return true
    }

    const probe = await this.probeDirenv(this.baseHostEnv)
    const fresh = await this.checkL1Freshness(
      entry,
      settings.direnv.enabled,
      probe.available,
    )
    return !fresh
  }

  /**
   * Return sanitized shell & direnv status for the Metis Settings API.
   * Never exposes environment variable values or `DIRENV_DIFF`.
   */
  async getStatus(cwd?: string): Promise<MetisEnvSettingsResponse> {
    const settings = this.readSettings()
    const resolvedShell = this.getResolvedShell(this.baseHostEnv)
    const shell: MetisEnvShellStatus = {
      configured: settings.shell,
      resolved: resolvedShell.executable,
      dialect: resolvedShell.dialect,
      source: resolvedShell.source,
    }

    const probe = await this.probeDirenv(this.baseHostEnv)

    let normalizedCwd: string | undefined
    let activeForCwd: boolean | undefined
    let blockedForCwd: boolean | undefined
    let envrcPath: string | undefined
    let watchedCount: number | undefined
    let stale: boolean | undefined
    let error: string | undefined

    if (settings.direnv.enabled === true && !probe.available) {
      error = "direnv: enabled in settings, but 'direnv' binary was not found on PATH"
    }

    if (cwd !== undefined && cwd.trim().length > 0) {
      const normalized = this.normalizeCwd(cwd)
      normalizedCwd = normalized.cwd

      if (settings.direnv.enabled === false || !probe.available) {
        envrcPath = await this.findNearestEnvrc(normalized.cwd)
        activeForCwd = false
        blockedForCwd = false
        watchedCount = 0
        stale = false
      } else {
        const hostCacheKey = this.makeCacheKey(
          normalized.normalizedCwd,
          stripDirenvKeys(this.baseHostEnv),
        )
        const cached =
          this.cache.get(hostCacheKey) ?? this.findLatestEntryForCwd(normalized.normalizedCwd)
        if (cached) {
          const isFresh = await this.checkL1Freshness(
            cached,
            settings.direnv.enabled,
            probe.available,
          )
          activeForCwd = cached.active
          blockedForCwd = cached.blocked
          envrcPath = cached.envrcPath
          watchedCount = cached.watchedCount
          stale = !isFresh
          error = cached.error
        } else {
          await this.resolveProjectEnv({ cwd: normalized.cwd })
          const loaded =
            this.cache.get(hostCacheKey) ?? this.findLatestEntryForCwd(normalized.normalizedCwd)
          activeForCwd = loaded?.active ?? false
          blockedForCwd = loaded?.blocked ?? false
          envrcPath = loaded?.envrcPath
          watchedCount = loaded?.watchedCount ?? 0
          stale = false
          error = loaded?.error
        }
      }
    }

    const direnv: MetisEnvDirenvStatus = {
      available: probe.available,
      ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      mode: settings.direnv.enabled,
      ...(activeForCwd !== undefined ? { activeForCwd } : {}),
      ...(blockedForCwd !== undefined ? { blockedForCwd } : {}),
      ...(envrcPath ? { envrcPath } : {}),
      ...(watchedCount !== undefined ? { watchedCount } : {}),
      ...(stale !== undefined ? { stale } : {}),
      ...(error ? { error } : {}),
    }

    return {
      settings,
      shell,
      direnv,
      ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
    }
  }
}
