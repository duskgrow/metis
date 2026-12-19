import { open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, sep, win32 } from 'node:path'
import { getDefaultAgyBrainDir } from './agy-subagent-bridge.ts'
import type {
  AcpSessionArtifactContent,
  AcpSessionArtifactEntry,
  AcpSessionArtifactKind,
} from './types.ts'

export type AgyArtifactErrorCode =
  | 'INVALID_SESSION_ID'
  | 'INVALID_PATH'
  | 'PATH_ESCAPE'
  | 'ARTIFACT_TOO_LARGE'
  | 'UNSUPPORTED_TYPE'

export class AgyArtifactError extends Error {
  readonly code: AgyArtifactErrorCode

  constructor(code: AgyArtifactErrorCode, message: string) {
    super(message)
    this.name = 'AgyArtifactError'
    this.code = code
  }
}

export interface AgyArtifactListOptions {
  readonly brainDir?: string
  readonly maxDepth?: number
  readonly maxArtifacts?: number
}

export interface AgyArtifactReadOptions {
  readonly brainDir?: string
  readonly maxTextBytes?: number
  readonly maxBinaryBytes?: number
}

const DEFAULT_MAX_DEPTH = 3
const DEFAULT_MAX_ARTIFACTS = 200
const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_BINARY_BYTES = 5 * 1024 * 1024
const HEADING_PEEK_BYTES = 4096
const MAX_METADATA_SIDECAR_BYTES = 64 * 1024

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const SKIPPED_DIR_NAMES = new Set(['.system_generated', 'scratch'])
const READ_CHUNK_BYTES = 64 * 1024

function normalizePositiveInt(value: number | undefined, fallback: number, min = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.floor(value))
}

interface ArtifactFormatInfo {
  readonly kind: AcpSessionArtifactKind
  readonly mimeType: string
}

const EXTENSION_FORMATS: Readonly<Record<string, ArtifactFormatInfo>> = {
  '.md': { kind: 'markdown', mimeType: 'text/markdown' },
  '.markdown': { kind: 'markdown', mimeType: 'text/markdown' },
  '.txt': { kind: 'text', mimeType: 'text/plain' },
  '.json': { kind: 'text', mimeType: 'application/json' },
  '.yaml': { kind: 'text', mimeType: 'application/yaml' },
  '.yml': { kind: 'text', mimeType: 'application/yaml' },
  '.mermaid': { kind: 'text', mimeType: 'text/vnd.mermaid' },
  '.mmd': { kind: 'text', mimeType: 'text/vnd.mermaid' },
  '.csv': { kind: 'text', mimeType: 'text/csv' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.svg': { kind: 'image', mimeType: 'image/svg+xml' },
}

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === code
  )
}

function isMetadataSidecarName(name: string): boolean {
  return name.toLowerCase().endsWith('.metadata.json')
}

function classifyArtifactFormat(fileName: string): ArtifactFormatInfo | undefined {
  if (isMetadataSidecarName(fileName)) return undefined
  const ext = extname(fileName).toLowerCase()
  return EXTENSION_FORMATS[ext]
}

function validateDriverSessionId(driverSessionId: string): string {
  if (
    typeof driverSessionId !== 'string' ||
    driverSessionId.length === 0 ||
    driverSessionId.includes('\0') ||
    driverSessionId.includes('/') ||
    driverSessionId.includes('\\') ||
    driverSessionId.includes('..') ||
    driverSessionId.startsWith('.') ||
    !SAFE_SESSION_ID_RE.test(driverSessionId)
  ) {
    throw new AgyArtifactError(
      'INVALID_SESSION_ID',
      `Invalid agy driver session ID: ${String(driverSessionId)}`,
    )
  }
  return driverSessionId
}

function validateRelativeArtifactPath(relativePath: string): readonly string[] {
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    CONTROL_CHAR_RE.test(relativePath) ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/') ||
    WINDOWS_DRIVE_PREFIX_RE.test(relativePath) ||
    isAbsolute(relativePath) ||
    win32.isAbsolute(relativePath)
  ) {
    throw new AgyArtifactError(
      'INVALID_PATH',
      `Invalid artifact relative path: ${String(relativePath)}`,
    )
  }

  const segments = relativePath.split('/')
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (
      seg.length === 0 ||
      seg === '.' ||
      seg === '..' ||
      seg.startsWith('.') ||
      seg.includes(':') ||
      SKIPPED_DIR_NAMES.has(seg.toLowerCase())
    ) {
      throw new AgyArtifactError(
        'INVALID_PATH',
        `Disallowed path segment "${seg}" in artifact path: ${relativePath}`,
      )
    }
  }

  const leaf = segments[segments.length - 1]!
  if (isMetadataSidecarName(leaf)) {
    throw new AgyArtifactError(
      'INVALID_PATH',
      `Metadata sidecar files cannot be read as artifacts: ${relativePath}`,
    )
  }

  return segments
}

function getRelativeInsideRoot(rootReal: string, targetReal: string): string | null {
  const rel = relative(rootReal, targetReal)
  if (!rel || rel === '.') return null
  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\')
  ) {
    return null
  }
  if (isAbsolute(rel) || win32.isAbsolute(rel)) return null
  return rel
}

function isPathInsideRoot(rootReal: string, targetReal: string): boolean {
  return getRelativeInsideRoot(rootReal, targetReal) !== null
}

function isSafeResolvedPathInsideSession(
  sessionRootReal: string,
  targetReal: string,
  kind: 'dir' | 'artifact' | 'sidecar',
): boolean {
  const rel = getRelativeInsideRoot(sessionRootReal, targetReal)
  if (!rel) return false
  const segments = rel.split(/[\\/]+/)
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === '.' ||
      seg === '..' ||
      seg.startsWith('.') ||
      SKIPPED_DIR_NAMES.has(seg.toLowerCase())
    ) {
      return false
    }
  }
  const leaf = segments[segments.length - 1]!
  if (kind === 'artifact') {
    if (isMetadataSidecarName(leaf)) return false
    if (!classifyArtifactFormat(leaf)) return false
  }
  return true
}

async function readBoundedRegularFile(
  realFilePath: string,
  maxBytes: number,
): Promise<
  | { readonly status: 'ok'; readonly buffer: Buffer; readonly mtimeMs: number }
  | { readonly status: 'too_large'; readonly bytes: number }
  | { readonly status: 'not_file' }
  | { readonly status: 'missing' }
> {
  // Pre-check with stat so we avoid opening non-regular files (e.g. FIFOs that could block on open).
  let preInfo: Awaited<ReturnType<typeof stat>>
  try {
    preInfo = await stat(realFilePath)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return { status: 'missing' }
    }
    throw err
  }
  if (!preInfo.isFile()) return { status: 'not_file' }
  if (preInfo.size > maxBytes) {
    return { status: 'too_large', bytes: preInfo.size }
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(realFilePath, 'r')
    const info = await handle.stat()
    if (!info.isFile()) return { status: 'not_file' }
    if (info.size > maxBytes) {
      return { status: 'too_large', bytes: info.size }
    }

    const chunks: Buffer[] = []
    let totalRead = 0
    const limitWithSentinel = maxBytes + 1
    while (totalRead < limitWithSentinel) {
      const remaining = limitWithSentinel - totalRead
      const toRead = Math.min(READ_CHUNK_BYTES, remaining)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead)
      if (bytesRead <= 0) break
      totalRead += bytesRead
      if (totalRead > maxBytes) {
        return { status: 'too_large', bytes: totalRead }
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
    }

    return {
      status: 'ok',
      buffer: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead),
      mtimeMs: info.mtimeMs,
    }
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return { status: 'missing' }
    }
    throw err
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
    }
  }
}

async function resolveSessionRootRealpath(
  brainDir: string,
  driverSessionId: string,
): Promise<string | null> {
  validateDriverSessionId(driverSessionId)

  let realBrainDir: string
  try {
    realBrainDir = await realpath(brainDir)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return null
    }
    throw err
  }

  const candidateSessionDir = join(realBrainDir, driverSessionId)
  let realSessionDir: string
  try {
    realSessionDir = await realpath(candidateSessionDir)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return null
    }
    throw err
  }

  if (!isPathInsideRoot(realBrainDir, realSessionDir)) {
    throw new AgyArtifactError(
      'PATH_ESCAPE',
      `Session directory escapes agy brain root: ${driverSessionId}`,
    )
  }

  try {
    const info = await stat(realSessionDir)
    if (!info.isDirectory()) return null
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return null
    }
    throw err
  }

  return realSessionDir
}

interface ParsedSidecarMetadata {
  readonly title?: string
  readonly summary?: string
  readonly artifactType?: string
  readonly updatedAtMs?: number
  readonly version?: string
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return Math.round(parsed)
  }
  return undefined
}

async function readSidecarMetadata(
  sessionRootReal: string,
  fileLogicalPath: string,
): Promise<ParsedSidecarMetadata> {
  const sidecarPath = `${fileLogicalPath}.metadata.json`
  let realSidecarPath: string
  try {
    realSidecarPath = await realpath(sidecarPath)
  } catch {
    return {}
  }

  if (!isSafeResolvedPathInsideSession(sessionRootReal, realSidecarPath, 'sidecar')) {
    return {}
  }

  try {
    const readRes = await readBoundedRegularFile(realSidecarPath, MAX_METADATA_SIDECAR_BYTES)
    if (readRes.status !== 'ok') {
      return {}
    }
    const parsed: unknown = JSON.parse(readRes.buffer.toString('utf8'))
    if (!isRec(parsed)) return {}
    const title = str(parsed.title)
    const summary = str(parsed.summary)
    const artifactType = str(parsed.artifactType) ?? str(parsed.artifact_type)
    const updatedAtMs = parseTimestampMs(parsed.updatedAt ?? parsed.updated_at)
    const version =
      str(parsed.version) ??
      (typeof parsed.version === 'number' && Number.isFinite(parsed.version)
        ? String(parsed.version)
        : undefined)
    return {
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(artifactType ? { artifactType } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(version ? { version } : {}),
    }
  } catch {
    return {}
  }
}

function extractFirstMarkdownHeading(text: string): string | undefined {
  const cleaned = text.replace(/^\uFEFF/, '')
  const lines = cleaned.split(/\r?\n/)
  let idx = 0

  // Skip optional YAML frontmatter at top of document.
  if (lines[0]?.trim() === '---') {
    for (let j = 1; j < lines.length; j += 1) {
      const trimmed = lines[j]!.trim()
      if (trimmed === '---' || trimmed === '...') {
        idx = j + 1
        break
      }
    }
  }

  let inFence = false
  for (let i = idx; i < lines.length; i += 1) {
    const line = lines[i]!
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^\s*#\s+(.+?)\s*#*$/.exec(line)
    if (match?.[1]) {
      const heading = match[1].trim()
      if (heading) return heading
    }
  }
  return undefined
}

async function peekMarkdownHeading(realFilePath: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(realFilePath, 'r')
    const buf = Buffer.allocUnsafe(HEADING_PEEK_BYTES)
    const { bytesRead } = await handle.read(buf, 0, HEADING_PEEK_BYTES, 0)
    if (bytesRead <= 0) return undefined
    return extractFirstMarkdownHeading(buf.subarray(0, bytesRead).toString('utf8'))
  } catch {
    return undefined
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
    }
  }
}

async function buildArtifactEntry(params: {
  readonly sessionRootReal: string
  readonly logicalPath: string
  readonly realFilePath: string
  readonly relativePath: string
  readonly format: ArtifactFormatInfo
  readonly bytes: number
  readonly mtimeMs: number
  readonly prefetchedText?: string
}): Promise<AcpSessionArtifactEntry> {
  const metadata = await readSidecarMetadata(params.sessionRootReal, params.logicalPath)
  let title = metadata.title
  if (!title && params.format.kind === 'markdown') {
    title =
      params.prefetchedText !== undefined
        ? extractFirstMarkdownHeading(params.prefetchedText.slice(0, HEADING_PEEK_BYTES))
        : await peekMarkdownHeading(params.realFilePath)
  }

  const updatedAtMs = metadata.updatedAtMs ?? Math.floor(params.mtimeMs)
  const revision = `${Math.floor(params.mtimeMs)}:${params.bytes}`

  return {
    id: params.relativePath,
    name: basename(params.relativePath),
    ...(title ? { title } : {}),
    ...(metadata.summary ? { summary: metadata.summary } : {}),
    ...(metadata.artifactType ? { artifactType: metadata.artifactType } : {}),
    kind: params.format.kind,
    relativePath: params.relativePath,
    mimeType: params.format.mimeType,
    bytes: params.bytes,
    updatedAtMs,
    revision,
    source: 'agy-brain',
  }
}

/**
 * Read-only listing of user-facing artifacts stored in an `agy` brain session directory.
 * Enforces session-root confinement, skips internal/hidden/scratch/metadata files, and
 * bounds traversal depth and count. Returns `[]` cleanly if the session directory does not exist.
 */
export async function listAgySessionArtifacts(
  driverSessionId: string,
  opts?: AgyArtifactListOptions,
): Promise<readonly AcpSessionArtifactEntry[]> {
  const brainDir = opts?.brainDir ?? getDefaultAgyBrainDir()
  const maxDepth = normalizePositiveInt(opts?.maxDepth, DEFAULT_MAX_DEPTH, 0)
  const maxArtifacts = normalizePositiveInt(opts?.maxArtifacts, DEFAULT_MAX_ARTIFACTS, 1)

  const sessionRootReal = await resolveSessionRootRealpath(brainDir, driverSessionId)
  if (!sessionRootReal) return []

  const entries: AcpSessionArtifactEntry[] = []
  const visitedDirs = new Set<string>([sessionRootReal])

  const walk = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (entries.length >= maxArtifacts) return

    let names: string[]
    try {
      names = await readdir(dirPath)
    } catch {
      return
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    for (const name of names) {
      if (entries.length >= maxArtifacts) return
      if (!name || name.startsWith('.') || SKIPPED_DIR_NAMES.has(name.toLowerCase())) continue
      if (isMetadataSidecarName(name)) continue

      const childLogicalPath = join(dirPath, name)
      const childRelPath = relPrefix ? `${relPrefix}/${name}` : name

      let childRealPath: string
      try {
        childRealPath = await realpath(childLogicalPath)
      } catch {
        continue
      }

      // Reject any symlink escaping outside the session directory or into hidden/skipped dirs.
      if (!isSafeResolvedPathInsideSession(sessionRootReal, childRealPath, 'dir')) {
        continue
      }

      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(childRealPath)
      } catch {
        continue
      }

      if (info.isDirectory()) {
        if (depth < maxDepth && !visitedDirs.has(childRealPath)) {
          visitedDirs.add(childRealPath)
          await walk(childRealPath, childRelPath, depth + 1)
        }
        continue
      }

      if (!info.isFile()) continue
      if (!isSafeResolvedPathInsideSession(sessionRootReal, childRealPath, 'artifact')) continue
      const format = classifyArtifactFormat(name)
      if (!format) continue

      const entry = await buildArtifactEntry({
        sessionRootReal,
        logicalPath: childLogicalPath,
        realFilePath: childRealPath,
        relativePath: childRelPath,
        format,
        bytes: info.size,
        mtimeMs: info.mtimeMs,
      })
      entries.push(entry)
    }
  }

  await walk(sessionRootReal, '', 0)

  entries.sort(
    (a, b) =>
      b.updatedAtMs - a.updatedAtMs ||
      (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0),
  )

  return entries
}

/**
 * Read-only fetch of a single `agy` brain session artifact.
 * Strictly validates `driverSessionId` and `relativePath`, enforces `realpath` confinement
 * inside the session directory, and enforces configurable UTF-8 / binary byte caps.
 * Returns `null` when the session directory or target artifact does not exist.
 */
export async function readAgySessionArtifact(
  driverSessionId: string,
  relativePath: string,
  opts?: AgyArtifactReadOptions,
): Promise<AcpSessionArtifactContent | null> {
  const brainDir = opts?.brainDir ?? getDefaultAgyBrainDir()
  const maxTextBytes = normalizePositiveInt(opts?.maxTextBytes, DEFAULT_MAX_TEXT_BYTES, 1)
  const maxBinaryBytes = normalizePositiveInt(opts?.maxBinaryBytes, DEFAULT_MAX_BINARY_BYTES, 1)

  const segments = validateRelativeArtifactPath(relativePath)
  const normalizedRelPath = segments.join('/')
  const leafName = segments[segments.length - 1]!
  const format = classifyArtifactFormat(leafName)
  if (!format) {
    throw new AgyArtifactError(
      'UNSUPPORTED_TYPE',
      `Unsupported artifact file extension: ${normalizedRelPath}`,
    )
  }

  const sessionRootReal = await resolveSessionRootRealpath(brainDir, driverSessionId)
  if (!sessionRootReal) return null

  const candidateLogicalPath = join(sessionRootReal, ...segments)
  let realFilePath: string
  try {
    realFilePath = await realpath(candidateLogicalPath)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return null
    }
    throw err
  }

  if (!isSafeResolvedPathInsideSession(sessionRootReal, realFilePath, 'dir')) {
    throw new AgyArtifactError(
      'PATH_ESCAPE',
      `Artifact path escapes session directory: ${normalizedRelPath}`,
    )
  }

  try {
    const preInfo = await stat(realFilePath)
    if (!preInfo.isFile()) return null
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return null
    }
    throw err
  }

  if (!isSafeResolvedPathInsideSession(sessionRootReal, realFilePath, 'artifact')) {
    throw new AgyArtifactError(
      'PATH_ESCAPE',
      `Artifact target resolves to a disallowed file: ${normalizedRelPath}`,
    )
  }

  const byteCap = format.kind === 'image' ? maxBinaryBytes : maxTextBytes
  const readRes = await readBoundedRegularFile(realFilePath, byteCap)
  if (readRes.status === 'missing' || readRes.status === 'not_file') {
    return null
  }
  if (readRes.status === 'too_large') {
    throw new AgyArtifactError(
      'ARTIFACT_TOO_LARGE',
      `Artifact "${normalizedRelPath}" (${readRes.bytes} bytes) exceeds ${byteCap} byte limit`,
    )
  }

  const rawBuffer = readRes.buffer
  const encoding: 'utf8' | 'base64' = format.kind === 'image' ? 'base64' : 'utf8'
  const content = encoding === 'base64' ? rawBuffer.toString('base64') : rawBuffer.toString('utf8')

  const entry = await buildArtifactEntry({
    sessionRootReal,
    logicalPath: candidateLogicalPath,
    realFilePath,
    relativePath: normalizedRelPath,
    format,
    bytes: rawBuffer.length,
    mtimeMs: readRes.mtimeMs,
    ...(encoding === 'utf8' ? { prefetchedText: content } : {}),
  })

  return {
    entry,
    encoding,
    content,
  }
}
