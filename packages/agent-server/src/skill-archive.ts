import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'

export const MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024 // 50 MiB
export const MAX_SKILL_ARCHIVE_ENTRIES = 512

export class SkillArchiveError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SkillArchiveError'
    this.code = code
  }
}

export interface ExtractedArchiveEntry {
  readonly path: string
  readonly data: Buffer
}

export interface ExtractArchiveOptions {
  readonly maxBytes?: number
  readonly maxEntries?: number
}

const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

function validateArchiveEntryPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID_PATH', 'Archive entry contains empty or NUL path')
  }
  const slashed = rawPath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (
    slashed.startsWith('/') ||
    isAbsolute(slashed) ||
    /^[A-Za-z]:/.test(slashed) ||
    slashed.includes(':')
  ) {
    throw new SkillArchiveError(
      'SKILL_ARCHIVE_PATH_ESCAPE',
      `Archive entry uses forbidden absolute or colon path: ${rawPath}`,
    )
  }
  const normalized = posix.normalize(slashed)
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new SkillArchiveError(
      'SKILL_ARCHIVE_PATH_ESCAPE',
      `Archive entry attempts Zip-Slip / Tar-Slip traversal: ${rawPath}`,
    )
  }
  for (const segment of normalized.split('/')) {
    if (WINDOWS_RESERVED_BASENAME_RE.test(segment)) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_INVALID_PATH',
        `Archive entry uses Windows reserved device name: ${rawPath}`,
      )
    }
  }
  return normalized
}

function readTarNullTermString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8')
}

function parseTarOctal(buf: Buffer, start: number, len: number): number {
  const raw = readTarNullTermString(buf, start, len).trim()
  if (!raw) return 0
  if ((buf[start]! & 0x80) !== 0) {
    // Base-256 GNU binary size encoding
    let value = 0
    for (let i = 1; i < len; i += 1) {
      value = value * 256 + buf[start + i]!
    }
    return value
  }
  const parsed = Number.parseInt(raw, 8)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function parsePaxRecords(buf: Buffer): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  let offset = 0
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset)
    if (spaceIdx <= offset) break
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii')
    if (!/^\d+$/.test(lenStr)) break
    const len = Number.parseInt(lenStr, 10)
    const minLen = spaceIdx - offset + 2
    if (!Number.isFinite(len) || len < minLen || offset + len > buf.length) break
    let recordEnd = offset + len
    if (buf[recordEnd - 1] === 0x0a) {
      recordEnd -= 1
    }
    const recordBuf = buf.subarray(spaceIdx + 1, recordEnd)
    const eqIdx = recordBuf.indexOf(0x3d)
    if (eqIdx > 0) {
      const key = recordBuf.subarray(0, eqIdx).toString('utf8')
      const value = recordBuf.subarray(eqIdx + 1).toString('utf8')
      map.set(key, value)
    }
    offset += len
  }
  return map
}

/**
 * Pure TypeScript USTAR / GNU / PAX `.tar` archive extractor.
 * Rejects symlinks, hardlinks, special device nodes, path traversal, and decompression bombs.
 */
export function extractTarBuffer(
  tarBuf: Buffer,
  options: ExtractArchiveOptions = {},
): readonly ExtractedArchiveEntry[] {
  const maxBytes = options.maxBytes ?? MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES
  const maxEntries = options.maxEntries ?? MAX_SKILL_ARCHIVE_ENTRIES
  const entries: ExtractedArchiveEntry[] = []
  let totalBytes = 0
  let offset = 0
  let nextLongName: string | undefined
  let paxHeaders: ReadonlyMap<string, string> | undefined

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const namePart = readTarNullTermString(header, 0, 100)
    const prefixPart = readTarNullTermString(header, 345, 155)
    const typeFlag = String.fromCharCode(header[156] ?? 0)
    const headerSize = parseTarOctal(header, 124, 12)
    const paxSizeRaw = paxHeaders?.get('size')
    if (paxSizeRaw !== undefined && !/^\d+$/.test(paxSizeRaw.trim())) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'Invalid PAX entry size')
    }
    const size = paxSizeRaw !== undefined ? Number.parseInt(paxSizeRaw.trim(), 10) : headerSize

    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (!Number.isFinite(size) || size < 0 || dataEnd > tarBuf.length) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'Truncated or invalid tar entry size')
    }
    const paddedNext = dataStart + Math.ceil(size / 512) * 512

    if (typeFlag === 'L') {
      // GNU long filename header
      nextLongName = tarBuf.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/, '')
      offset = paddedNext
      continue
    }
    if (typeFlag === 'x' || typeFlag === 'g') {
      // PAX extended header
      const parsed = parsePaxRecords(tarBuf.subarray(dataStart, dataEnd))
      if (typeFlag === 'x') paxHeaders = parsed
      offset = paddedNext
      continue
    }

    const rawPath =
      paxHeaders?.get('path') ??
      nextLongName ??
      (prefixPart ? `${prefixPart}/${namePart}` : namePart)
    nextLongName = undefined
    paxHeaders = undefined

    if (typeFlag === '2' || typeFlag === '1') {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_SYMLINK_REJECTED',
        `Archive contains forbidden symlink or hardlink entry: ${rawPath}`,
      )
    }
    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_SPECIAL_NODE_REJECTED',
        `Archive contains forbidden device or FIFO entry: ${rawPath}`,
      )
    }

    // Directories ('5') and regular files ('0' or '\0')
    if (typeFlag === '5' || rawPath.endsWith('/')) {
      if (rawPath && rawPath !== '.' && rawPath !== './') {
        validateArchiveEntryPath(rawPath.replace(/\/+$/, ''))
      }
      offset = paddedNext
      continue
    }

    if (typeFlag === '0' || typeFlag === '\0') {
      const safePath = validateArchiveEntryPath(rawPath)
      if (entries.length >= maxEntries) {
        throw new SkillArchiveError(
          'SKILL_ARCHIVE_TOO_MANY_FILES',
          `Archive exceeds maximum ${maxEntries} files`,
        )
      }
      totalBytes += size
      if (totalBytes > maxBytes) {
        throw new SkillArchiveError(
          'SKILL_ARCHIVE_TOO_LARGE',
          `Archive uncompressed size exceeds ${maxBytes} bytes`,
        )
      }
      entries.push({
        path: safePath,
        data: Buffer.from(tarBuf.subarray(dataStart, dataEnd)),
      })
    }

    offset = paddedNext
  }

  return entries
}

/** Extract a `.tar.gz` / `.tgz` buffer safely with bounded decompression. */
export function extractTarGzBuffer(
  tgzBuf: Buffer,
  options: ExtractArchiveOptions = {},
): readonly ExtractedArchiveEntry[] {
  const maxBytes = options.maxBytes ?? MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES
  let tarBuf: Buffer
  try {
    tarBuf = gunzipSync(tgzBuf, { maxOutputLength: maxBytes + 2 * 1024 * 1024 })
  } catch (err) {
    throw new SkillArchiveError(
      'SKILL_ARCHIVE_DECOMPRESS_FAILED',
      `Failed to decompress gzip archive: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return extractTarBuffer(tarBuf, options)
}

const ZIP_EOCD_SIG = 0x06054b50
const ZIP_CD_SIG = 0x02014b50
const ZIP_LFH_SIG = 0x04034b50

/**
 * Pure TypeScript `.zip` / `.skill` extractor using EOCD + Central Directory + `node:zlib`.
 * Rejects Unix symlinks, Zip-Slip path escapes, unsupported methods, and zip bombs.
 */
export function extractZipBuffer(
  zipBuf: Buffer,
  options: ExtractArchiveOptions = {},
): readonly ExtractedArchiveEntry[] {
  const maxBytes = options.maxBytes ?? MAX_SKILL_ARCHIVE_UNCOMPRESSED_BYTES
  const maxEntries = options.maxEntries ?? MAX_SKILL_ARCHIVE_ENTRIES

  if (zipBuf.length < 22) {
    throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP archive is too small')
  }

  // Locate End of Central Directory (EOCD) scanning backwards up to 64 KiB + 22 bytes
  const minSearchPos = Math.max(0, zipBuf.length - 65557)
  let eocdOffset = -1
  for (let i = zipBuf.length - 22; i >= minSearchPos; i -= 1) {
    if (zipBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'Missing ZIP End-of-Central-Directory record')
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10)
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12)
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP64 archives are not supported for skill packages')
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP Central Directory out of bounds')
  }

  const entries: ExtractedArchiveEntry[] = []
  let totalUncompressed = 0
  let pos = cdOffset

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'Truncated ZIP Central Directory entry')
    }
    if (zipBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'Invalid ZIP Central Directory signature')
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4)
    const compressionMethod = zipBuf.readUInt16LE(pos + 10)
    const compressedSize = zipBuf.readUInt32LE(pos + 20)
    const uncompressedSize = zipBuf.readUInt32LE(pos + 24)
    const nameLen = zipBuf.readUInt16LE(pos + 28)
    const extraLen = zipBuf.readUInt16LE(pos + 30)
    const commentLen = zipBuf.readUInt16LE(pos + 32)
    const externalAttrs = zipBuf.readUInt32LE(pos + 38)
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42)

    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    // Reject Unix symlinks (versionMadeBy upper byte === 3 -> Unix, S_IFLNK = 0o120000)
    const madeByHost = (versionMadeBy >>> 8) & 0xff
    const unixMode = (externalAttrs >>> 16) & 0o170000
    if (madeByHost === 3 && unixMode === 0o120000) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_SYMLINK_REJECTED',
        `ZIP archive contains forbidden symlink entry: ${rawName}`,
      )
    }

    if (rawName.endsWith('/')) {
      const stripped = rawName.replace(/\/+$/, '')
      if (stripped) validateArchiveEntryPath(stripped)
      continue
    }

    const safePath = validateArchiveEntryPath(rawName)
    if (entries.length >= maxEntries) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_TOO_MANY_FILES',
        `ZIP archive exceeds maximum ${maxEntries} files`,
      )
    }
    if (totalUncompressed + uncompressedSize > maxBytes) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_TOO_LARGE',
        `ZIP archive uncompressed size exceeds ${maxBytes} bytes`,
      )
    }

    if (localHeaderOffset + 30 > zipBuf.length) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP local file header out of bounds')
    }
    if (zipBuf.readUInt32LE(localHeaderOffset) !== ZIP_LFH_SIG) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'Invalid ZIP local file header signature')
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP64 entry fields are not supported')
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28)
    const localNameEnd = localHeaderOffset + 30 + localNameLen
    if (localNameEnd > zipBuf.length) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP local file header name out of bounds')
    }
    const localRawName = zipBuf.subarray(localHeaderOffset + 30, localNameEnd).toString('utf8')
    if (localRawName !== rawName) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_CORRUPT',
        `ZIP local header filename mismatch: ${localRawName} !== ${rawName}`,
      )
    }
    const dataStart = localNameEnd + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > zipBuf.length) {
      throw new SkillArchiveError('SKILL_ARCHIVE_CORRUPT', 'ZIP entry data out of bounds')
    }

    const compressed = zipBuf.subarray(dataStart, dataEnd)
    let data: Buffer
    if (compressionMethod === 0) {
      data = Buffer.from(compressed)
    } else if (compressionMethod === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: maxBytes - totalUncompressed + 1 })
      } catch (err) {
        throw new SkillArchiveError(
          'SKILL_ARCHIVE_DECOMPRESS_FAILED',
          `Failed to inflate ZIP entry ${safePath}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    } else {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_UNSUPPORTED_METHOD',
        `Unsupported ZIP compression method ${compressionMethod} for ${safePath}`,
      )
    }

    totalUncompressed += data.byteLength
    if (totalUncompressed > maxBytes) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_TOO_LARGE',
        `ZIP archive decompressed size exceeds ${maxBytes} bytes`,
      )
    }
    entries.push({ path: safePath, data })
  }

  return entries
}

/** Auto-detect `.zip`/`.skill` vs `.tar.gz`/`.tgz` vs raw `.tar` from magic bytes and extract safely. */
export function extractSkillArchiveBuffer(
  buf: Buffer,
  options: ExtractArchiveOptions = {},
): readonly ExtractedArchiveEntry[] {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
    return extractZipBuffer(buf, options)
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return extractTarGzBuffer(buf, options)
  }
  return extractTarBuffer(buf, options)
}

/** Materialize validated archive entries into `targetDir` with canonical containment checks. */
export function writeArchiveEntriesToDir(
  entries: readonly ExtractedArchiveEntry[],
  targetDir: string,
): void {
  const absRoot = resolve(targetDir)
  mkdirSync(absRoot, { recursive: true, mode: 0o700 })
  for (const entry of entries) {
    const safePath = validateArchiveEntryPath(entry.path)
    const dest = resolve(absRoot, ...safePath.split('/'))
    if (dest !== absRoot && !dest.startsWith(`${absRoot}/`) && !dest.startsWith(`${absRoot}\\`)) {
      throw new SkillArchiveError('SKILL_ARCHIVE_PATH_ESCAPE', `Resolved path escapes target: ${safePath}`)
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    writeFileSync(dest, entry.data, { mode: 0o600 })
  }
}

/** Helper to synthesize a valid `.tar.gz` archive (primarily for deterministic unit tests). */
export function buildTarGzBuffer(
  files: readonly { readonly path: string; readonly content: string | Buffer; readonly typeFlag?: string }[],
): Buffer {
  const blocks: Buffer[] = []
  for (const f of files) {
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(f.path.slice(0, 100), 0, 'utf8')
    header.write('0000644\0', 100, 'ascii')
    header.write('0000000\0', 108, 'ascii')
    header.write('0000000\0', 116, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii')
    header.write('        ', 148, 'ascii')
    header.write(f.typeFlag ?? '0', 156, 'ascii')
    header.write('ustar\0', 257, 'ascii')
    header.write('00', 263, 'ascii')
    let checksum = 0
    for (let i = 0; i < 512; i += 1) checksum += header[i]!
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    blocks.push(header)
    if (data.length > 0) {
      blocks.push(data)
      const rem = data.length % 512
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

/** Helper to synthesize a valid `.zip` / `.skill` archive (primarily for deterministic unit tests). */
export function buildZipBuffer(
  files: readonly {
    readonly path: string
    readonly content: string | Buffer
    readonly isSymlink?: boolean
    readonly compress?: boolean
  }[],
): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const f of files) {
    const raw = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, 'utf8')
    const useDeflate = f.compress !== false && raw.length > 0
    const comp = useDeflate ? deflateRawSync(raw) : raw
    const method = useDeflate ? 8 : 0
    const nameBuf = Buffer.from(f.path, 'utf8')

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(ZIP_LFH_SIG, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt32LE(0, 14) // crc32 omitted in test builder
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(raw.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    localParts.push(lfh, nameBuf, comp)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(ZIP_CD_SIG, 0)
    cd.writeUInt16LE((3 << 8) | 20, 4) // Unix
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(0, 16)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    const unixMode = f.isSymlink ? 0o120777 : 0o100644
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)

    offset += lfh.length + nameBuf.length + comp.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}
