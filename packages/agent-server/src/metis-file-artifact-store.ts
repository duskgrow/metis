import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveMetisArtifactsDir, resolveMetisHome } from '@metis/dsh-adapter'
import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
  MetisSessionArtifactKind,
} from '@metis/protocol'
import { expandHostCwd } from './host-runtime-env.ts'
import { isExcludedSecretPath } from './metis-search-service.ts'
import { resolveCanonicalPath } from './permission-policy.ts'
import type {
  HostSessionArtifactProvider,
  HostSessionArtifactReadTarget,
} from './session-artifacts.ts'

export const METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES = 16 * 1024 * 1024 // 16 MiB
export const METIS_FILE_ARTIFACT_MAX_TEXT_BYTES = 2 * 1024 * 1024 // 2 MiB

const MANIFEST_FILE_NAME = 'manifest.json'
const ARTIFACT_ID_PREFIX = 'metis-file:'
const SAFE_SEGMENT_CHAR_RE = /[^a-zA-Z0-9._-]/g
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

export type MetisArtifactKind = MetisSessionArtifactKind

export type MetisFileArtifactStoreErrorCode =
  | 'INVALID_SESSION_ID'
  | 'INVALID_PATH'
  | 'INVALID_CONTENT'
  | 'ARTIFACT_TOO_LARGE'
  | 'INVALID_OUTPUT_PATH'
  | 'SECRET_OUTPUT_PATH'

export class MetisFileArtifactStoreError extends Error {
  readonly code: MetisFileArtifactStoreErrorCode

  constructor(code: MetisFileArtifactStoreErrorCode, message: string) {
    super(message)
    this.name = 'MetisFileArtifactStoreError'
    this.code = code
  }
}

export interface MetisFileArtifactStoreOptions {
  readonly metisHome?: string
  readonly baseDir?: string
  readonly now?: () => number
  readonly homeDir?: string
}

export interface SaveMetisFileArtifactInput {
  readonly sessionId: string
  readonly relativePath: string
  readonly title?: string
  readonly summary?: string
  readonly artifactType?: string
  readonly kind?: MetisSessionArtifactKind
  readonly mimeType?: string
  readonly bytes?: Buffer
  readonly content?: string
  readonly originChildSessionId?: string
  readonly originRoleId?: string
}

export interface MetisFileArtifactSavedEvent {
  readonly sessionId: string
  readonly artifact: MetisSessionArtifact
  readonly bytes: Buffer
  readonly sha256: string
  readonly originChildSessionId?: string
  readonly originRoleId?: string
}

export interface MirrorArtifactsFromSessionInput {
  readonly targetSessionId: string
  readonly sourceArtifacts: readonly MetisSessionArtifact[]
  readonly readSourceArtifact: (
    artifact: MetisSessionArtifact,
  ) => Promise<MetisSessionArtifactContent | null>
  readonly originChildSessionId: string
  readonly originRoleId?: string
  readonly copyToWorkspaceOutputPath?: string
  readonly workspaceCwd?: string
  readonly allowOutsideWorkspace?: boolean
}

export interface MirrorArtifactsFromSessionResult {
  readonly mirrored: readonly MetisSessionArtifact[]
  readonly newlyMirrored: readonly MetisSessionArtifact[]
  readonly copiedToPath?: string
  readonly warnings: readonly string[]
}

export interface ValidateWorkspaceOutputPathInput {
  readonly outputPath: string
  readonly workspaceCwd?: string
  readonly allowOutsideWorkspace?: boolean
  readonly homeDir?: string
  readonly metisHome?: string
}

export interface ValidatedWorkspaceOutputPath {
  readonly canonicalTarget: string
  readonly relativeToWorkspace?: string
}

interface ArtifactFormatSpec {
  readonly kind: MetisSessionArtifactKind
  readonly mimeType: string
}

const EXTENSION_FORMATS: Readonly<Record<string, ArtifactFormatSpec>> = {
  '.md': { kind: 'markdown', mimeType: 'text/markdown' },
  '.markdown': { kind: 'markdown', mimeType: 'text/markdown' },
  '.txt': { kind: 'text', mimeType: 'text/plain' },
  '.json': { kind: 'text', mimeType: 'application/json' },
  '.yaml': { kind: 'text', mimeType: 'application/yaml' },
  '.yml': { kind: 'text', mimeType: 'application/yaml' },
  '.mermaid': { kind: 'text', mimeType: 'text/vnd.mermaid' },
  '.mmd': { kind: 'text', mimeType: 'text/vnd.mermaid' },
  '.csv': { kind: 'text', mimeType: 'text/csv' },
  '.xml': { kind: 'text', mimeType: 'application/xml' },
  '.html': { kind: 'text', mimeType: 'text/html' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.bmp': { kind: 'image', mimeType: 'image/bmp' },
  '.avif': { kind: 'image', mimeType: 'image/avif' },
  '.svg': { kind: 'image', mimeType: 'image/svg+xml' },
}

interface PersistedArtifactEntry {
  readonly id: string
  readonly sessionId: string
  readonly name: string
  readonly title?: string
  readonly summary?: string
  readonly artifactType?: string
  readonly kind: MetisSessionArtifactKind
  readonly relativePath: string
  readonly mimeType: string
  readonly bytes: number
  readonly updatedAtMs: number
  readonly revision: string
  readonly sha256: string
  readonly source: 'metis-file'
  readonly originChildSessionId?: string
  readonly originRoleId?: string
  readonly sourceArtifactId?: string
}

interface PersistedArtifactManifest {
  readonly version: 1
  readonly sessionId: string
  readonly entries: readonly PersistedArtifactEntry[]
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === code
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isStrictlyInsideDir(canonicalRoot: string, canonicalTarget: string): boolean {
  const rootCmp = normalizePathForCompare(canonicalRoot)
  const targetCmp = normalizePathForCompare(canonicalTarget)
  if (rootCmp === targetCmp) return false
  const rel = relative(rootCmp, targetCmp)
  if (!rel) return false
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

function isEqualOrInsideDir(canonicalRoot: string, canonicalTarget: string): boolean {
  const rootCmp = normalizePathForCompare(canonicalRoot)
  const targetCmp = normalizePathForCompare(canonicalTarget)
  if (rootCmp === targetCmp) return true
  return isStrictlyInsideDir(canonicalRoot, canonicalTarget)
}

function isAllowedMetisWorkspaceSubtree(
  canonicalProtectedRoot: string,
  canonicalCwd: string | undefined,
  canonicalTarget: string,
): boolean {
  if (!canonicalCwd) return false

  for (const subdir of ['workspace', 'worktrees'] as const) {
    const rawAllowedRoot = join(canonicalProtectedRoot, subdir)
    const allowedRoot = resolveCanonicalPath(rawAllowedRoot) ?? resolve(rawAllowedRoot)
    if (
      isEqualOrInsideDir(allowedRoot, canonicalCwd) &&
      isStrictlyInsideDir(allowedRoot, canonicalTarget)
    ) {
      return true
    }
  }

  const rawTmpRoot = join(canonicalProtectedRoot, 'tmp')
  const tmpRoot = resolveCanonicalPath(rawTmpRoot) ?? resolve(rawTmpRoot)
  const rawTerminalTmpRoot = join(tmpRoot, 'terminal')
  const terminalTmpRoot = resolveCanonicalPath(rawTerminalTmpRoot) ?? resolve(rawTerminalTmpRoot)
  if (
    isEqualOrInsideDir(tmpRoot, canonicalCwd) &&
    !isEqualOrInsideDir(terminalTmpRoot, canonicalCwd) &&
    isStrictlyInsideDir(tmpRoot, canonicalTarget) &&
    !isEqualOrInsideDir(terminalTmpRoot, canonicalTarget)
  ) {
    return true
  }

  return false
}

function resolveProtectedMetisRoots(options: {
  readonly metisHome?: string
  readonly homeDir?: string
}): string[] {
  const rawRoots: string[] = []
  if (typeof options.metisHome === 'string' && options.metisHome.trim().length > 0) {
    rawRoots.push(resolve(expandHostCwd(options.metisHome.trim(), options.homeDir)))
  }
  rawRoots.push(resolveMetisHome())
  rawRoots.push(resolve(join(homedir(), '.metis')))
  if (typeof options.homeDir === 'string' && options.homeDir.trim().length > 0) {
    rawRoots.push(resolve(join(options.homeDir.trim(), '.metis')))
  }

  const seen = new Set<string>()
  const canonicalRoots: string[] = []
  for (const root of rawRoots) {
    const canonical = resolveCanonicalPath(root) ?? resolve(root)
    const cmpKey = normalizePathForCompare(canonical)
    if (!seen.has(cmpKey)) {
      seen.add(cmpKey)
      canonicalRoots.push(canonical)
    }
  }
  return canonicalRoots
}

function sanitizeSessionDirSlug(sessionId: string): string {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.includes('\0')) {
    throw new MetisFileArtifactStoreError(
      'INVALID_SESSION_ID',
      'Session ID must be a non-empty string without NUL bytes',
    )
  }
  const trimmed = sessionId.trim()
  const hashSuffix = sha256Hex(trimmed).slice(0, 16)
  const rawSlug = trimmed
    .replace(SAFE_SEGMENT_CHAR_RE, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48)
  const safePrefix = rawSlug.length > 0 && rawSlug !== '.' && rawSlug !== '..' ? rawSlug : 'session'
  return `${safePrefix}-${hashSuffix}`
}

function sanitizeSlugSegment(raw: string, fallback: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .replace(SAFE_SEGMENT_CHAR_RE, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, maxLen)
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return fallback
  }
  return cleaned
}

function sanitizeFileBasename(rawName: string, fallbackExt = ''): string {
  const base = basename(rawName.replace(/\\/g, '/').trim())
  const ext = extname(base)
  const stem = ext.length > 0 ? base.slice(0, -ext.length) : base
  const safeStem = sanitizeSlugSegment(stem, 'artifact', 80)
  const safeExt = ext
    .replace(/[^a-zA-Z0-9.]/g, '')
    .toLowerCase()
    .slice(0, 16)
  const resolvedExt = safeExt.startsWith('.') && safeExt.length > 1 ? safeExt : fallbackExt
  const combined = `${safeStem}${resolvedExt}`
  if (combined === MANIFEST_FILE_NAME) {
    return `artifact-${safeStem}${resolvedExt}`
  }
  return combined
}

/**
 * Normalize and validate an artifact's POSIX relative path.
 * Rejects leading `/`, `..`, `.`, `\0`, Windows drive prefixes, and `manifest.json`.
 */
export function normalizeMetisArtifactRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    throw new MetisFileArtifactStoreError(
      'INVALID_PATH',
      'Artifact relativePath must be a non-empty string without NUL bytes',
    )
  }
  const trimmed = rawPath.trim()
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_RE.test(trimmed)
  ) {
    throw new MetisFileArtifactStoreError(
      'INVALID_PATH',
      `Artifact relativePath must be relative: ${JSON.stringify(rawPath)}`,
    )
  }

  const posixPath = trimmed.replace(/\\/g, '/')
  const rawSegments = posixPath.split('/')
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new MetisFileArtifactStoreError(
        'INVALID_PATH',
        `Artifact relativePath contains invalid path segment: ${JSON.stringify(rawPath)}`,
      )
    }
    if (/[\u0000-\u001f\u007f]/.test(seg)) {
      throw new MetisFileArtifactStoreError(
        'INVALID_PATH',
        `Artifact relativePath contains control characters: ${JSON.stringify(rawPath)}`,
      )
    }
    segments.push(seg)
  }

  const normalized = segments.join('/')
  if (normalized.toLowerCase() === MANIFEST_FILE_NAME) {
    throw new MetisFileArtifactStoreError(
      'INVALID_PATH',
      `Artifact relativePath cannot overwrite reserved "${MANIFEST_FILE_NAME}"`,
    )
  }
  return normalized
}

function inferArtifactFormat(
  relativePath: string,
  explicitKind?: MetisSessionArtifactKind,
  explicitMimeType?: string,
): ArtifactFormatSpec {
  const ext = extname(relativePath).toLowerCase()
  const byExt = EXTENSION_FORMATS[ext]
  const normalizedMime = explicitMimeType?.trim().toLowerCase()

  let kind: MetisSessionArtifactKind
  if (explicitKind) {
    kind = explicitKind
  } else if (byExt) {
    kind = byExt.kind
  } else if (normalizedMime?.startsWith('image/')) {
    kind = 'image'
  } else if (normalizedMime === 'text/markdown') {
    kind = 'markdown'
  } else {
    kind = 'text'
  }

  let mimeType: string
  if (normalizedMime && normalizedMime.length > 0) {
    mimeType = normalizedMime
  } else if (byExt) {
    mimeType = byExt.mimeType
  } else if (kind === 'image') {
    mimeType = 'application/octet-stream'
  } else if (kind === 'markdown') {
    mimeType = 'text/markdown'
  } else {
    mimeType = 'text/plain'
  }

  return { kind, mimeType }
}

/**
 * Validate a workspace output file path for mirroring/copying artifacts.
 * Enforces:
 * - No NUL bytes or empty paths
 * - Canonical `realpath` containment inside `workspaceCwd` unless `allowOutsideWorkspace === true`
 * - Rejects symlink escapes (including dangling symlinks) outside `workspaceCwd`
 * - Rejects excluded secret/VCS paths (`.env`, `.ssh`, `.pem`, `.key`, `.git`, etc.)
 * - Rejects writing onto an existing directory
 */
export function validateWorkspaceOutputPath(
  input: ValidateWorkspaceOutputPathInput,
): ValidatedWorkspaceOutputPath {
  const rawOutput = input.outputPath
  if (typeof rawOutput !== 'string' || rawOutput.trim().length === 0 || rawOutput.includes('\0')) {
    throw new MetisFileArtifactStoreError(
      'INVALID_OUTPUT_PATH',
      'output_path must be a non-empty string without NUL bytes',
    )
  }

  const trimmedOutput = rawOutput.trim()
  const expandedOutput = expandHostCwd(trimmedOutput, input.homeDir)
  const allowOutside = input.allowOutsideWorkspace === true

  let canonicalCwd: string | undefined
  if (input.workspaceCwd !== undefined && input.workspaceCwd.trim().length > 0) {
    if (input.workspaceCwd.includes('\0')) {
      throw new MetisFileArtifactStoreError(
        'INVALID_OUTPUT_PATH',
        'workspaceCwd must not contain NUL bytes',
      )
    }
    const expandedCwd = expandHostCwd(input.workspaceCwd.trim(), input.homeDir)
    canonicalCwd = resolveCanonicalPath(expandedCwd)
    if (!canonicalCwd) {
      throw new MetisFileArtifactStoreError(
        'INVALID_OUTPUT_PATH',
        `Unable to resolve canonical workspace path: ${input.workspaceCwd}`,
      )
    }
  } else if (!allowOutside) {
    throw new MetisFileArtifactStoreError(
      'INVALID_OUTPUT_PATH',
      'output_path requires a workspace directory unless outside-workspace writes are permitted',
    )
  }

  let candidateTarget: string
  if (isAbsolute(expandedOutput)) {
    candidateTarget = resolve(expandedOutput)
  } else if (canonicalCwd) {
    candidateTarget = resolve(canonicalCwd, expandedOutput)
  } else {
    throw new MetisFileArtifactStoreError(
      'INVALID_OUTPUT_PATH',
      'Relative output_path requires a workspace directory',
    )
  }

  const canonicalTarget = resolveCanonicalPath(candidateTarget)
  if (!canonicalTarget) {
    throw new MetisFileArtifactStoreError(
      'INVALID_OUTPUT_PATH',
      `Unable to resolve canonical output_path (possible symlink loop): ${rawOutput}`,
    )
  }

  let relativeToWorkspace: string | undefined
  if (canonicalCwd) {
    const inside = isStrictlyInsideDir(canonicalCwd, canonicalTarget)
    if (!inside && !allowOutside) {
      throw new MetisFileArtifactStoreError(
        'INVALID_OUTPUT_PATH',
        `output_path "${rawOutput}" resolves outside workspace "${canonicalCwd}"`,
      )
    }
    if (inside) {
      relativeToWorkspace = relative(canonicalCwd, canonicalTarget).split(sep).join('/')
    }
  }

  // Reject writing directly onto an existing directory.
  try {
    const existingStat = lstatSync(canonicalTarget)
    if (existingStat.isDirectory()) {
      throw new MetisFileArtifactStoreError(
        'INVALID_OUTPUT_PATH',
        `output_path "${rawOutput}" points to a directory`,
      )
    }
  } catch (err) {
    if (err instanceof MetisFileArtifactStoreError) throw err
    // ENOENT is expected for new files.
  }

  // Unconditionally block writes targeting $METIS_HOME or ~/.metis even when
  // allowOutsideWorkspace is true (protects permissions.json, roles/*.md, authorized_devices.json),
  // while permitting writes inside the caller's own <METIS_HOME>/{workspace,worktrees,tmp}
  // workspace subtree (excluding <METIS_HOME>/tmp/terminal).
  const protectedMetisRoots = resolveProtectedMetisRoots({
    metisHome: input.metisHome,
    homeDir: input.homeDir,
  })
  for (const protectedRoot of protectedMetisRoots) {
    if (
      isEqualOrInsideDir(protectedRoot, canonicalTarget) &&
      !isAllowedMetisWorkspaceSubtree(protectedRoot, canonicalCwd, canonicalTarget)
    ) {
      throw new MetisFileArtifactStoreError(
        'SECRET_OUTPUT_PATH',
        `output_path "${rawOutput}" targets protected Metis state directory "${protectedRoot}"`,
      )
    }
  }

  // Enforce secret & VCS path protection on both workspace-relative and full canonical paths.
  if (
    (relativeToWorkspace !== undefined &&
      isExcludedSecretPath(relativeToWorkspace, input.homeDir)) ||
    isExcludedSecretPath(canonicalTarget, input.homeDir)
  ) {
    throw new MetisFileArtifactStoreError(
      'SECRET_OUTPUT_PATH',
      `output_path "${rawOutput}" targets a protected secret or VCS path`,
    )
  }

  return {
    canonicalTarget,
    ...(relativeToWorkspace !== undefined ? { relativeToWorkspace } : {}),
  }
}

async function writeBufferAtomic(
  filePath: string,
  bytes: Buffer,
  mode: number,
): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmpPath, bytes, { mode })
    try {
      await rename(tmpPath, filePath)
    } catch (renameErr) {
      if (
        isErrnoCode(renameErr, 'EPERM') ||
        isErrnoCode(renameErr, 'EBUSY') ||
        isErrnoCode(renameErr, 'EEXIST')
      ) {
        await writeFile(filePath, bytes, { mode })
        await unlink(tmpPath).catch(() => {})
      } else {
        throw renameErr
      }
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

/**
 * Junction/symlink-safe recursive directory removal: never follows symlinks or
 * directory junctions; unlinks files/symlinks and removes empty directories bottom-up.
 */
async function removeTreeSafely(targetPath: string): Promise<void> {
  let info
  try {
    info = await lstat(targetPath)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return
    throw err
  }

  if (info.isSymbolicLink() || !info.isDirectory()) {
    await unlink(targetPath).catch((err) => {
      if (!isErrnoCode(err, 'ENOENT')) throw err
    })
    return
  }

  const entries = await readdir(targetPath, { withFileTypes: true })
  for (const entry of entries) {
    const childPath = join(targetPath, String(entry.name))
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      await unlink(childPath).catch((err) => {
        if (!isErrnoCode(err, 'ENOENT')) throw err
      })
    } else {
      await removeTreeSafely(childPath)
    }
  }

  await rmdir(targetPath).catch((err) => {
    if (!isErrnoCode(err, 'ENOENT')) throw err
  })
}

function toPublicArtifact(entry: PersistedArtifactEntry): MetisSessionArtifact {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    name: entry.name,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    ...(entry.artifactType !== undefined ? { artifactType: entry.artifactType } : {}),
    kind: entry.kind,
    relativePath: entry.relativePath,
    mimeType: entry.mimeType,
    bytes: entry.bytes,
    updatedAtMs: entry.updatedAtMs,
    revision: entry.revision,
    source: 'metis-file',
    ...(entry.originChildSessionId !== undefined
      ? { originChildSessionId: entry.originChildSessionId }
      : {}),
    ...(entry.originRoleId !== undefined ? { originRoleId: entry.originRoleId } : {}),
  }
}

function parseManifestEntry(raw: unknown): PersistedArtifactEntry | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (
    typeof raw.id !== 'string' ||
    typeof raw.sessionId !== 'string' ||
    typeof raw.name !== 'string' ||
    typeof raw.relativePath !== 'string' ||
    typeof raw.mimeType !== 'string' ||
    typeof raw.bytes !== 'number' ||
    typeof raw.updatedAtMs !== 'number' ||
    typeof raw.revision !== 'string' ||
    typeof raw.sha256 !== 'string'
  ) {
    return undefined
  }
  const kind =
    raw.kind === 'markdown' || raw.kind === 'image' || raw.kind === 'text' ? raw.kind : undefined
  if (!kind) return undefined

  return {
    id: raw.id,
    sessionId: raw.sessionId,
    name: raw.name,
    ...(typeof raw.title === 'string' && raw.title.length > 0 ? { title: raw.title } : {}),
    ...(typeof raw.summary === 'string' && raw.summary.length > 0 ? { summary: raw.summary } : {}),
    ...(typeof raw.artifactType === 'string' && raw.artifactType.length > 0
      ? { artifactType: raw.artifactType }
      : {}),
    kind,
    relativePath: raw.relativePath,
    mimeType: raw.mimeType,
    bytes: raw.bytes,
    updatedAtMs: raw.updatedAtMs,
    revision: raw.revision,
    sha256: raw.sha256,
    source: 'metis-file',
    ...(typeof raw.originChildSessionId === 'string' && raw.originChildSessionId.length > 0
      ? { originChildSessionId: raw.originChildSessionId }
      : {}),
    ...(typeof raw.originRoleId === 'string' && raw.originRoleId.length > 0
      ? { originRoleId: raw.originRoleId }
      : {}),
    ...(typeof raw.sourceArtifactId === 'string' && raw.sourceArtifactId.length > 0
      ? { sourceArtifactId: raw.sourceArtifactId }
      : {}),
  }
}

function defaultExtForMimeType(mimeType: string): string {
  const lower = mimeType.trim().toLowerCase()
  switch (lower) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    case 'image/gif':
      return '.gif'
    case 'image/svg+xml':
      return '.svg'
    case 'text/markdown':
      return '.md'
    case 'application/json':
      return '.json'
    case 'text/plain':
      return '.txt'
    default:
      return ''
  }
}

/**
 * Host-owned session artifact store rooted under `<METIS_HOME>/artifacts/<safeSessionSlug>/`.
 *
 * Security & lifecycle invariants:
 * - Strictly lazy: construction, `listArtifacts`, and `readArtifact` never create directories.
 * - Atomic `0o600` writes with canonical `realpath` containment strictly inside the session dir.
 * - Workspace copy paths (`copyToWorkspaceOutputPath`) enforce canonical workspace containment
 *   and global secret/VCS path exclusions before writing.
 */
export class MetisFileArtifactStore implements HostSessionArtifactProvider {
  readonly source = 'metis-file' as const
  readonly metisHome: string
  readonly baseDir: string
  private readonly now: () => number
  private readonly homeDir?: string
  private readonly sessionLocks = new Map<string, Promise<unknown>>()
  private readonly savedListeners = new Set<(event: MetisFileArtifactSavedEvent) => void>()

  constructor(options: MetisFileArtifactStoreOptions = {}) {
    this.homeDir = options.homeDir
    this.metisHome =
      typeof options.metisHome === 'string' && options.metisHome.trim().length > 0
        ? resolve(expandHostCwd(options.metisHome.trim(), options.homeDir))
        : resolveMetisHome()
    this.baseDir = resolve(options.baseDir ?? resolveMetisArtifactsDir(this.metisHome))
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Subscribe to newly persisted or mirrored artifacts without impacting store writes.
   * Listener exceptions are strictly isolated.
   */
  onArtifactSaved(listener: (event: MetisFileArtifactSavedEvent) => void): () => void {
    this.savedListeners.add(listener)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      this.savedListeners.delete(listener)
    }
  }

  private emitArtifactSaved(event: MetisFileArtifactSavedEvent): void {
    if (this.savedListeners.size === 0) return
    for (const listener of [...this.savedListeners]) {
      try {
        listener(event)
      } catch {
        // Isolate observer errors from file artifact store persistence.
      }
    }
  }

  private resolveSessionDir(sessionId: string): string {
    const slug = sanitizeSessionDirSlug(sessionId)
    const sessionDir = resolve(this.baseDir, slug)
    if (!isStrictlyInsideDir(this.baseDir, sessionDir)) {
      throw new MetisFileArtifactStoreError(
        'INVALID_SESSION_ID',
        'Resolved session artifact directory escapes baseDir',
      )
    }
    return sessionDir
  }

  private withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const key = sanitizeSessionDirSlug(sessionId)
    const prev = this.sessionLocks.get(key) ?? Promise.resolve()
    const run = prev.then(fn)
    const tracked = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.sessionLocks.get(key) === tracked) {
          this.sessionLocks.delete(key)
        }
      })
    this.sessionLocks.set(key, tracked)
    return run
  }

  private async readManifestEntries(sessionDir: string): Promise<PersistedArtifactEntry[]> {
    const manifestPath = join(sessionDir, MANIFEST_FILE_NAME)
    let rawText: string
    try {
      rawText = await readFile(manifestPath, 'utf8')
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return []
      throw err
    }

    try {
      const parsed: unknown = JSON.parse(rawText)
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.entries)) return []
      const entries: PersistedArtifactEntry[] = []
      for (const rawEntry of parsed.entries) {
        const entry = parseManifestEntry(rawEntry)
        if (entry) entries.push(entry)
      }
      return entries
    } catch {
      return []
    }
  }

  private async writeManifestEntries(
    sessionDir: string,
    sessionId: string,
    entries: readonly PersistedArtifactEntry[],
  ): Promise<void> {
    const payload: PersistedArtifactManifest = {
      version: 1,
      sessionId,
      entries,
    }
    const manifestPath = join(sessionDir, MANIFEST_FILE_NAME)
    const buf = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await writeBufferAtomic(manifestPath, buf, 0o600)
  }

  private async saveArtifactUnlocked(
    input: SaveMetisFileArtifactInput & { readonly sourceArtifactId?: string },
  ): Promise<{
    readonly artifact: MetisSessionArtifact
    readonly entry: PersistedArtifactEntry
    readonly bytes: Buffer
  }> {
    const sessionDir = this.resolveSessionDir(input.sessionId)
    const normalizedRelPath = normalizeMetisArtifactRelativePath(input.relativePath)

    let bytes: Buffer
    if (input.bytes !== undefined) {
      if (!Buffer.isBuffer(input.bytes)) {
        throw new MetisFileArtifactStoreError(
          'INVALID_CONTENT',
          'Artifact bytes must be a Buffer',
        )
      }
      bytes = input.bytes
    } else if (typeof input.content === 'string') {
      bytes = Buffer.from(input.content, 'utf8')
    } else {
      throw new MetisFileArtifactStoreError(
        'INVALID_CONTENT',
        'Either bytes (Buffer) or content (string) must be provided',
      )
    }

    const { kind, mimeType } = inferArtifactFormat(normalizedRelPath, input.kind, input.mimeType)
    const maxBytes =
      kind === 'image' ? METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES : METIS_FILE_ARTIFACT_MAX_TEXT_BYTES
    if (bytes.byteLength > maxBytes) {
      throw new MetisFileArtifactStoreError(
        'ARTIFACT_TOO_LARGE',
        `Artifact "${normalizedRelPath}" (${bytes.byteLength} bytes) exceeds ${maxBytes} byte limit for kind "${kind}"`,
      )
    }

    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    const realSessionDir = await realpath(sessionDir)

    const targetPath = resolve(realSessionDir, ...normalizedRelPath.split('/'))
    const canonicalTarget = resolveCanonicalPath(targetPath)
    if (!canonicalTarget || !isStrictlyInsideDir(realSessionDir, canonicalTarget)) {
      throw new MetisFileArtifactStoreError(
        'INVALID_PATH',
        `Artifact path "${normalizedRelPath}" escapes session artifact directory`,
      )
    }

    await writeBufferAtomic(canonicalTarget, bytes, 0o600)

    const realWritten = await realpath(canonicalTarget)
    if (!isStrictlyInsideDir(realSessionDir, realWritten)) {
      await unlink(realWritten).catch(() => {})
      throw new MetisFileArtifactStoreError(
        'INVALID_PATH',
        `Written artifact path "${normalizedRelPath}" escaped session artifact directory`,
      )
    }

    const digest = sha256Hex(bytes)
    const updatedAtMs = this.now()
    const id = `${ARTIFACT_ID_PREFIX}${normalizedRelPath}`
    const name = basename(normalizedRelPath)

    const entry: PersistedArtifactEntry = {
      id,
      sessionId: input.sessionId.trim(),
      name,
      ...(input.title !== undefined && input.title.trim().length > 0
        ? { title: input.title.trim() }
        : {}),
      ...(input.summary !== undefined && input.summary.trim().length > 0
        ? { summary: input.summary.trim() }
        : {}),
      ...(input.artifactType !== undefined && input.artifactType.trim().length > 0
        ? { artifactType: input.artifactType.trim() }
        : {}),
      kind,
      relativePath: normalizedRelPath,
      mimeType,
      bytes: bytes.byteLength,
      updatedAtMs,
      revision: digest,
      sha256: digest,
      source: 'metis-file',
      ...(input.originChildSessionId !== undefined && input.originChildSessionId.trim().length > 0
        ? { originChildSessionId: input.originChildSessionId.trim() }
        : {}),
      ...(input.originRoleId !== undefined && input.originRoleId.trim().length > 0
        ? { originRoleId: input.originRoleId.trim() }
        : {}),
      ...(input.sourceArtifactId !== undefined && input.sourceArtifactId.trim().length > 0
        ? { sourceArtifactId: input.sourceArtifactId.trim() }
        : {}),
    }

    const existing = await this.readManifestEntries(realSessionDir)
    const next = existing.filter((item) => item.id !== entry.id)
    next.push(entry)
    await this.writeManifestEntries(realSessionDir, input.sessionId.trim(), next)

    return {
      artifact: toPublicArtifact(entry),
      entry,
      bytes,
    }
  }

  /**
   * Persist an artifact atomically under `<baseDir>/<safeSessionDir>/<relativePath>`
   * and update the session manifest.
   */
  async saveArtifact(input: SaveMetisFileArtifactInput): Promise<MetisSessionArtifact> {
    const saved = await this.withSessionLock(input.sessionId, async () =>
      this.saveArtifactUnlocked(input),
    )
    this.emitArtifactSaved({
      sessionId: saved.entry.sessionId,
      artifact: saved.artifact,
      bytes: saved.bytes,
      sha256: saved.entry.sha256,
      ...(saved.entry.originChildSessionId
        ? { originChildSessionId: saved.entry.originChildSessionId }
        : {}),
      ...(saved.entry.originRoleId ? { originRoleId: saved.entry.originRoleId } : {}),
    })
    return saved.artifact
  }

  /**
   * Mirror artifacts produced by a child session into `targetSessionId`, deduplicating
   * idempotently by `(originChildSessionId, sourceArtifact.id, sha256)`.
   *
   * When `copyToWorkspaceOutputPath` is supplied, validates workspace containment and
   * secret-path exclusions upfront BEFORE mirroring, then atomically copies the primary
   * artifact (preferring `'image'`, else first mirrored artifact) to that path.
   */
  async mirrorArtifactsFromSession(
    input: MirrorArtifactsFromSessionInput,
  ): Promise<MirrorArtifactsFromSessionResult> {
    if (
      typeof input.originChildSessionId !== 'string' ||
      input.originChildSessionId.trim().length === 0 ||
      input.originChildSessionId.includes('\0')
    ) {
      throw new MetisFileArtifactStoreError(
        'INVALID_SESSION_ID',
        'originChildSessionId must be a non-empty string without NUL bytes',
      )
    }

    const validatedOutput =
      input.copyToWorkspaceOutputPath !== undefined
        ? validateWorkspaceOutputPath({
            outputPath: input.copyToWorkspaceOutputPath,
            workspaceCwd: input.workspaceCwd,
            allowOutsideWorkspace: input.allowOutsideWorkspace,
            homeDir: this.homeDir,
            metisHome: this.metisHome,
          })
        : undefined

    const originChildSessionId = input.originChildSessionId.trim()
    const originRoleId = input.originRoleId?.trim() || undefined

    const savedEvents: MetisFileArtifactSavedEvent[] = []
    const result = await this.withSessionLock(input.targetSessionId, async () => {
      const sessionDir = this.resolveSessionDir(input.targetSessionId)
      let existingEntries: PersistedArtifactEntry[] = []
      let realSessionDir: string | undefined
      try {
        realSessionDir = await realpath(sessionDir)
        existingEntries = await this.readManifestEntries(realSessionDir)
      } catch (err) {
        if (!isErrnoCode(err, 'ENOENT')) throw err
      }

      const shortChildSlug = `${sanitizeSlugSegment(originChildSessionId, 'child', 16)}-${sha256Hex(originChildSessionId).slice(0, 6)}`
      const mirrored: MetisSessionArtifact[] = []
      const newlyMirrored: MetisSessionArtifact[] = []
      const warnings: string[] = []
      const bytesByArtifactId = new Map<string, Buffer>()
      const usedRelPaths = new Map<string, string | undefined>()
      for (const entry of existingEntries) {
        usedRelPaths.set(entry.relativePath, entry.sourceArtifactId)
      }

      for (const sourceArtifact of input.sourceArtifacts) {
        let sourceContent: MetisSessionArtifactContent | null
        try {
          sourceContent = await input.readSourceArtifact(sourceArtifact)
        } catch (err) {
          warnings.push(
            `Failed to read source artifact "${sourceArtifact.id}": ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
          continue
        }

        if (!sourceContent) {
          warnings.push(`Source artifact "${sourceArtifact.id}" could not be read`)
          continue
        }

        const bytes =
          sourceContent.encoding === 'base64'
            ? Buffer.from(sourceContent.content, 'base64')
            : Buffer.from(sourceContent.content, 'utf8')
        const digest = sha256Hex(bytes)

        // Idempotent deduplication by (originChildSessionId, sourceArtifact.id, sha256).
        const existingDup = existingEntries.find(
          (entry) =>
            entry.originChildSessionId === originChildSessionId &&
            entry.sourceArtifactId === sourceArtifact.id &&
            entry.sha256 === digest,
        )
        if (existingDup && realSessionDir) {
          const existingFilePath = resolve(realSessionDir, ...existingDup.relativePath.split('/'))
          let fileStillExists = false
          try {
            const realFile = await realpath(existingFilePath)
            fileStillExists = isStrictlyInsideDir(realSessionDir, realFile)
          } catch {
            fileStillExists = false
          }
          if (fileStillExists) {
            const pub = toPublicArtifact(existingDup)
            mirrored.push(pub)
            bytesByArtifactId.set(pub.id, bytes)
            continue
          }
        }

        const fallbackExt = defaultExtForMimeType(sourceArtifact.mimeType)
        const rawBaseName = sourceArtifact.name || basename(sourceArtifact.relativePath) || 'artifact'
        const safeBaseName = sanitizeFileBasename(rawBaseName, fallbackExt)
        let targetRelPath = `delegated/${shortChildSlug}/${safeBaseName}`

        const occupiedBySourceId = usedRelPaths.get(targetRelPath)
        if (occupiedBySourceId !== undefined && occupiedBySourceId !== sourceArtifact.id) {
          const ext = extname(safeBaseName)
          const stem = ext.length > 0 ? safeBaseName.slice(0, -ext.length) : safeBaseName
          targetRelPath = `delegated/${shortChildSlug}/${stem}-${digest.slice(0, 8)}${ext}`
        }

        try {
          const saved = await this.saveArtifactUnlocked({
            sessionId: input.targetSessionId,
            relativePath: targetRelPath,
            title: sourceArtifact.title,
            summary: sourceArtifact.summary,
            artifactType: sourceArtifact.artifactType,
            kind: sourceArtifact.kind,
            mimeType: sourceArtifact.mimeType,
            bytes,
            originChildSessionId,
            originRoleId,
            sourceArtifactId: sourceArtifact.id,
          })
          mirrored.push(saved.artifact)
          newlyMirrored.push(saved.artifact)
          bytesByArtifactId.set(saved.artifact.id, bytes)
          savedEvents.push({
            sessionId: saved.entry.sessionId,
            artifact: saved.artifact,
            bytes: saved.bytes,
            sha256: saved.entry.sha256,
            ...(saved.entry.originChildSessionId
              ? { originChildSessionId: saved.entry.originChildSessionId }
              : {}),
            ...(saved.entry.originRoleId ? { originRoleId: saved.entry.originRoleId } : {}),
          })
          usedRelPaths.set(saved.entry.relativePath, sourceArtifact.id)
          existingEntries = existingEntries.filter((item) => item.id !== saved.entry.id)
          existingEntries.push(saved.entry)
          if (!realSessionDir) {
            realSessionDir = await realpath(sessionDir)
          }
        } catch (err) {
          warnings.push(
            `Failed to mirror source artifact "${sourceArtifact.id}": ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
      }

      let copiedToPath: string | undefined
      if (validatedOutput && mirrored.length > 0) {
        const primary = mirrored.find((item) => item.kind === 'image') ?? mirrored[0]!
        const primaryBytes = bytesByArtifactId.get(primary.id)
        if (primaryBytes) {
          // Re-verify canonical workspace containment right before writing.
          const rechecked = validateWorkspaceOutputPath({
            outputPath: input.copyToWorkspaceOutputPath!,
            workspaceCwd: input.workspaceCwd,
            allowOutsideWorkspace: input.allowOutsideWorkspace,
            homeDir: this.homeDir,
            metisHome: this.metisHome,
          })
          await writeBufferAtomic(rechecked.canonicalTarget, primaryBytes, 0o644)
          copiedToPath = rechecked.canonicalTarget
        }
      }

      return {
        mirrored,
        newlyMirrored,
        ...(copiedToPath !== undefined ? { copiedToPath } : {}),
        warnings,
      }
    })
    for (const event of savedEvents) {
      this.emitArtifactSaved(event)
    }
    return result
  }

  /**
   * List artifacts for `sessionId`, sorted by `updatedAtMs` descending.
   * Strictly lazy: returns `[]` without creating directories if absent.
   */
  async listArtifacts(sessionId: string): Promise<MetisSessionArtifact[]> {
    const sessionDir = this.resolveSessionDir(sessionId)
    let realSessionDir: string
    try {
      realSessionDir = await realpath(sessionDir)
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return []
      throw err
    }

    const entries = await this.readManifestEntries(realSessionDir)
    const verified: MetisSessionArtifact[] = []
    for (const entry of entries) {
      let normalizedRel: string
      try {
        normalizedRel = normalizeMetisArtifactRelativePath(entry.relativePath)
      } catch {
        continue
      }
      const targetPath = resolve(realSessionDir, ...normalizedRel.split('/'))
      try {
        const realFile = await realpath(targetPath)
        if (!isStrictlyInsideDir(realSessionDir, realFile)) continue
        const info = await lstat(realFile)
        if (!info.isFile()) continue
        verified.push(toPublicArtifact(entry))
      } catch {
        // Skip stale manifest entries whose underlying file was removed.
      }
    }

    verified.sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
      return a.id.localeCompare(b.id)
    })
    return verified
  }

  /**
   * Read an artifact by `artifactId` (`metis-file:<relativePath>`) or `relativePath`.
   * Strictly enforces canonical `realpath` containment and never creates directories.
   */
  async readArtifact(
    sessionId: string,
    target: HostSessionArtifactReadTarget,
  ): Promise<MetisSessionArtifactContent | null> {
    let rawRelPath: string | undefined
    if (typeof target.artifactId === 'string' && target.artifactId.trim().length > 0) {
      const trimmedId = target.artifactId.trim()
      if (!trimmedId.startsWith(ARTIFACT_ID_PREFIX)) {
        return null
      }
      rawRelPath = trimmedId.slice(ARTIFACT_ID_PREFIX.length)
    } else if (typeof target.relativePath === 'string' && target.relativePath.trim().length > 0) {
      rawRelPath = target.relativePath.trim()
    } else {
      return null
    }

    let normalizedRelPath: string
    try {
      normalizedRelPath = normalizeMetisArtifactRelativePath(rawRelPath)
    } catch {
      return null
    }

    const sessionDir = this.resolveSessionDir(sessionId)
    let realSessionDir: string
    try {
      realSessionDir = await realpath(sessionDir)
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return null
      throw err
    }

    const candidatePath = resolve(realSessionDir, ...normalizedRelPath.split('/'))
    let realFilePath: string
    try {
      realFilePath = await realpath(candidatePath)
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return null
      throw err
    }

    if (!isStrictlyInsideDir(realSessionDir, realFilePath)) {
      return null
    }

    const fileStat = await stat(realFilePath)
    if (!fileStat.isFile()) {
      return null
    }

    const entries = await this.readManifestEntries(realSessionDir)
    const canonicalId = `${ARTIFACT_ID_PREFIX}${normalizedRelPath}`
    const manifestEntry = entries.find(
      (item) => item.id === canonicalId || item.relativePath === normalizedRelPath,
    )

    const format = manifestEntry
      ? { kind: manifestEntry.kind, mimeType: manifestEntry.mimeType }
      : inferArtifactFormat(normalizedRelPath)

    const maxBytes =
      format.kind === 'image'
        ? METIS_FILE_ARTIFACT_MAX_IMAGE_BYTES
        : METIS_FILE_ARTIFACT_MAX_TEXT_BYTES
    if (fileStat.size > maxBytes) {
      throw new MetisFileArtifactStoreError(
        'ARTIFACT_TOO_LARGE',
        `Artifact "${normalizedRelPath}" (${fileStat.size} bytes) exceeds ${maxBytes} byte read limit`,
      )
    }

    const bytes = await readFile(realFilePath)
    if (bytes.byteLength > maxBytes) {
      throw new MetisFileArtifactStoreError(
        'ARTIFACT_TOO_LARGE',
        `Artifact "${normalizedRelPath}" (${bytes.byteLength} bytes) exceeds ${maxBytes} byte read limit`,
      )
    }

    const artifact: MetisSessionArtifact = manifestEntry
      ? toPublicArtifact(manifestEntry)
      : {
          id: canonicalId,
          sessionId: sessionId.trim(),
          name: basename(normalizedRelPath),
          kind: format.kind,
          relativePath: normalizedRelPath,
          mimeType: format.mimeType,
          bytes: bytes.byteLength,
          updatedAtMs: Math.floor(fileStat.mtimeMs),
          revision: sha256Hex(bytes),
          source: 'metis-file',
        }

    const encoding: 'base64' | 'utf8' = artifact.kind === 'image' ? 'base64' : 'utf8'
    return {
      artifact,
      encoding,
      content: encoding === 'base64' ? bytes.toString('base64') : bytes.toString('utf8'),
    }
  }

  /**
   * Remove all artifacts and the session directory for `sessionId` safely without
   * throwing if absent and without traversing symlinks/junctions.
   */
  async deleteSessionArtifacts(sessionId: string): Promise<void> {
    await this.withSessionLock(sessionId, async () => {
      const sessionDir = this.resolveSessionDir(sessionId)
      await removeTreeSafely(sessionDir)
    })
  }
}
