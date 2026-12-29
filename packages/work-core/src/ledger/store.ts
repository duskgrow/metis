import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  SCHEMA_V1_SQL,
  SCHEMA_V3_SQL,
  SCHEMA_V4_ARTIFACTS_REBUILD_SQL,
  SCHEMA_V4_SQL,
  SCHEMA_V5_WORKS_REBUILD_SQL,
  SCHEMA_VERSION,
} from './schema.ts'
import {
  type Clock,
  createSystemClock,
  type IdGen,
  WorkKernelError,
} from '../types.ts'

export interface WorkStoreOptions {
  readonly dataDir: string
  readonly dbPath?: string
  readonly clock?: Clock
  readonly idGen?: IdGen
}

export interface CasWriteResult {
  readonly contentHash: string
  readonly path: string
  readonly byteLength: number
}

export interface CasReadOptions {
  readonly maxBytes?: number
  readonly offset?: number
}

export interface CasReadResult {
  readonly content: string
  readonly truncated: boolean
  readonly totalBytes: number
  readonly offset: number
  readonly nextOffset?: number
}

export interface CasBinaryReadResult {
  readonly bytes: Uint8Array
  readonly byteLength: number
  readonly truncated: boolean
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  const len = buf.byteLength
  if (len === 0) return buf

  let i = len - 1
  let contCount = 0
  while (i >= 0 && contCount < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1
    contCount += 1
  }
  if (i < 0) {
    return buf.subarray(0, len - contCount)
  }

  const lead = buf[i]!
  let expectedLen = 1
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4
  } else {
    return buf.subarray(0, i)
  }

  const actualLen = len - i
  return actualLen < expectedLen ? buf.subarray(0, i) : buf
}

export function escapeLikeTerm(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

export function escapeFtsLiteral(term: string): string {
  return `"${term.replaceAll('"', '""')}"`
}

export function tokenizeSearchQuery(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
}

export function canUseFtsTrigram(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false
  return tokens.every((token) => Array.from(token).length >= 3)
}

export function buildFtsMatchQuery(
  tokens: readonly string[],
  mode: 'and' | 'or' = 'and',
): string {
  const joiner = mode === 'or' ? ' OR ' : ' '
  return tokens.map(escapeFtsLiteral).join(joiner)
}

function readMaxSchemaVersion(location: string): number | null {
  const ro = new DatabaseSync(location, { readOnly: true })
  try {
    const tableRow = ro
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get() as { name?: string } | undefined
    if (!tableRow?.name) return null

    const versionRow = ro
      .prepare('SELECT MAX(version) AS max_version FROM schema_migrations')
      .get() as { max_version?: number | bigint | null } | undefined
    return versionRow?.max_version === null || versionRow?.max_version === undefined
      ? 0
      : Number(versionRow.max_version)
  } finally {
    ro.close()
  }
}

function preflightReadOnlySchemaVersion(dbPath: string): void {
  if (dbPath === ':memory:' || !existsSync(dbPath)) return
  const resolvedPath = resolve(dbPath)
  const stat = statSync(resolvedPath)
  if (stat.size === 0) return

  const assertSupported = (maxVersion: number | null): void => {
    if (maxVersion !== null && maxVersion > SCHEMA_VERSION) {
      throw new WorkKernelError(
        'ERR_SCHEMA_TOO_NEW',
        `Ledger schema version ${maxVersion} is newer than supported version ${SCHEMA_VERSION} (${dbPath}). Upgrade Metis before opening.`,
        { foundVersion: maxVersion, supportedVersion: SCHEMA_VERSION, dbPath },
      )
    }
  }

  // 1. Inspect main DB file via ?immutable=1 URI first: zero -wal/-shm creation or DB mutation.
  const immutableUri = `${pathToFileURL(resolvedPath).href}?immutable=1`
  const immutableVersion = readMaxSchemaVersion(immutableUri)
  assertSupported(immutableVersion)

  // 2. Only if a non-empty -wal file already exists and main file looked <= SCHEMA_VERSION,
  //    perform a WAL-aware read-only check so uncheckpointed future schema bumps are caught.
  const walPath = `${resolvedPath}-wal`
  if (existsSync(walPath) && statSync(walPath).size > 0) {
    const walAwareVersion = readMaxSchemaVersion(resolvedPath)
    assertSupported(walAwareVersion)
  }
}

export class WorkStore {
  readonly dataDir: string
  readonly dbPath: string
  readonly clock: Clock
  private readonly db: DatabaseSync
  private readonly memoryCas: Map<string, Buffer> | null
  private txDepth: number
  private savepointSeq: number
  private closed: boolean

  constructor(options: WorkStoreOptions) {
    this.dataDir = options.dataDir
    this.clock = options.clock ?? createSystemClock()
    this.dbPath =
      options.dbPath ??
      (options.dataDir === ':memory:' ? ':memory:' : join(options.dataDir, 'ledger.sqlite'))
    this.memoryCas = options.dataDir === ':memory:' ? new Map<string, Buffer>() : null
    this.txDepth = 0
    this.savepointSeq = 0
    this.closed = false

    // 1. Read-only future-schema preflight BEFORE opening RW (prevents WAL recovery/mutation!)
    preflightReadOnlySchemaVersion(this.dbPath)

    // 2. Ensure state root directory exists when backed by filesystem
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true })
    }
    if (this.dataDir !== ':memory:') {
      mkdirSync(join(this.dataDir, 'artifacts'), { recursive: true })
    }

    // 3. Open RW database and configure production PRAGMAs
    this.db = new DatabaseSync(this.dbPath)
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;')
      this.db.exec('PRAGMA foreign_keys = ON;')
      this.db.exec('PRAGMA temp_store = MEMORY;')
      if (this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL;')
        this.db.exec('PRAGMA synchronous = NORMAL;')
      }

      // 4. Run sequential schema migrations atomically (v0 -> v1 -> v3 -> v4 -> v5).
      // SQLite ignores PRAGMA foreign_keys inside a transaction; toggle OFF strictly
      // outside BEGIN IMMEDIATE whenever an existing works table needs v5 rebuild so
      // ON DELETE CASCADE / SET NULL on the 6 referencing child tables is never triggered.
      const needsV5Rebuild = this.needsWorksV5Rebuild()
      if (needsV5Rebuild) {
        this.db.exec('PRAGMA foreign_keys = OFF;')
      }
      try {
        this.transaction(() => {
          this.runMigrations()
        })
      } finally {
        if (needsV5Rebuild) {
          this.db.exec('PRAGMA foreign_keys = ON;')
        }
      }
    } catch (error) {
      this.db.close()
      this.closed = true
      throw error
    }
  }

  private hasTableColumn(tableName: string, columnName: string): boolean {
    const cols = this.all<{ name: string }>(`PRAGMA table_info(${tableName})`)
    return cols.some((col) => col.name === columnName)
  }

  private addColumnIfMissing(tableName: string, columnName: string, columnDef: string): void {
    if (!this.hasTableColumn(tableName, columnName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`)
    }
  }

  private needsArtifactsV4Rebuild(): boolean {
    const row = this.get<{ sql?: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'",
    )
    const ddl = row?.sql ?? ''
    if (!ddl.includes("'review'") || !ddl.includes("'media'")) {
      return true
    }
    return (
      !this.hasTableColumn('artifacts', 'stage') ||
      !this.hasTableColumn('artifacts', 'origin_role_id') ||
      !this.hasTableColumn('artifacts', 'mime_type') ||
      !this.hasTableColumn('artifacts', 'byte_length') ||
      !this.hasTableColumn('artifacts', 'encoding') ||
      !this.hasTableColumn('artifacts', 'source_ref')
    )
  }

  private needsWorksV5Rebuild(): boolean {
    const row = this.get<{ sql?: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'",
    )
    if (!row?.sql) return false
    return !row.sql.includes("'plan_review'")
  }

  private runMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `)
    const currentVersion = this.getSchemaVersion()

    if (currentVersion < 1) {
      this.db.exec(SCHEMA_V1_SQL)
      this.run(
        'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
        [1, this.clock.nowIso()],
      )
    }

    if (currentVersion < 3) {
      this.db.exec(SCHEMA_V3_SQL)
      this.run(
        'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
        [3, this.clock.nowIso()],
      )
    }

    if (currentVersion < 4) {
      this.db.exec(SCHEMA_V4_SQL)

      // Additive columns on runs, works, and work_edges (idempotent)
      this.addColumnIfMissing('runs', 'lease_id', 'TEXT')
      this.addColumnIfMissing('runs', 'stop_reason', 'TEXT')
      this.addColumnIfMissing('runs', 'stage', 'TEXT')

      this.addColumnIfMissing('works', 'expected_outputs_json', "TEXT NOT NULL DEFAULT '[]'")
      this.addColumnIfMissing('works', 'sizing_tier', 'TEXT')

      this.addColumnIfMissing('work_edges', 'source', "TEXT NOT NULL DEFAULT 'human'")

      // Rebuild artifacts table safely to extend kind CHECK ('review', 'media') + v4 columns + FTS5
      if (this.needsArtifactsV4Rebuild()) {
        this.db.exec(SCHEMA_V4_ARTIFACTS_REBUILD_SQL)
      }

      this.run(
        'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
        [4, this.clock.nowIso()],
      )
    }

    if (currentVersion < 5) {
      if (this.needsWorksV5Rebuild()) {
        const fkRow = this.get<{ foreign_keys: number }>('PRAGMA foreign_keys')
        if (Number(fkRow?.foreign_keys ?? 1) !== 0) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            'Cannot rebuild works table for Schema v5 while PRAGMA foreign_keys is ON',
          )
        }
        this.db.exec(SCHEMA_V5_WORKS_REBUILD_SQL)
        const fkViolations = this.all<Record<string, unknown>>('PRAGMA foreign_key_check')
        if (fkViolations.length > 0) {
          throw new WorkKernelError(
            'ERR_CONFLICT',
            `Schema v5 migration failed PRAGMA foreign_key_check (${fkViolations.length} violation(s))`,
            { violationCount: fkViolations.length, sample: fkViolations.slice(0, 5) },
          )
        }
      }

      this.run(
        'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
        [5, this.clock.nowIso()],
      )
    }

    if (this.hasTableColumn('artifacts', 'source_ref')) {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_artifacts_work_source_hash ON artifacts(work_id, source_ref, content_hash);',
      )
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new WorkKernelError('ERR_INVALID_INPUT', 'WorkStore is already closed')
    }
  }

  getSchemaVersion(): number {
    this.assertOpen()
    const row = this.get<{ max_version: number | null }>(
      'SELECT MAX(version) AS max_version FROM schema_migrations',
    )
    return row?.max_version ?? 0
  }

  /**
   * Re-entrant transaction:
   * - Outer transaction acquires write lock immediately (`BEGIN IMMEDIATE`)
   * - Nested calls use `SAVEPOINT` / `RELEASE` / `ROLLBACK TO`
   */
  transaction<T>(fn: () => T): T {
    this.assertOpen()
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
      this.txDepth = 1
      try {
        const result = fn()
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // Ignore secondary rollback error
        }
        throw error
      } finally {
        this.txDepth = 0
      }
    }

    const spName = `sp_${++this.savepointSeq}`
    this.db.exec(`SAVEPOINT ${spName}`)
    this.txDepth += 1
    try {
      const result = fn()
      this.db.exec(`RELEASE SAVEPOINT ${spName}`)
      return result
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
        this.db.exec(`RELEASE SAVEPOINT ${spName}`)
      } catch {
        // Ignore secondary rollback error
      }
      throw error
    } finally {
      this.txDepth -= 1
    }
  }

  exec(sql: string): void {
    this.assertOpen()
    this.db.exec(sql)
  }

  run(sql: string, params: readonly SQLInputValue[] = []): { changes: number; lastInsertRowid: number } {
    this.assertOpen()
    const res = this.db.prepare(sql).run(...params)
    return {
      changes: Number(res.changes),
      lastInsertRowid: Number(res.lastInsertRowid),
    }
  }

  get<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SQLInputValue[] = [],
  ): T | undefined {
    this.assertOpen()
    const row = this.db.prepare(sql).get(...params)
    return row as T | undefined
  }

  all<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SQLInputValue[] = [],
  ): T[] {
    this.assertOpen()
    const rows = this.db.prepare(sql).all(...params)
    return rows as T[]
  }

  writeCasBlob(content: string | Uint8Array): CasWriteResult {
    this.assertOpen()
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
    const contentHash = createHash('sha256').update(buf).digest('hex')

    if (this.memoryCas !== null) {
      if (!this.memoryCas.has(contentHash)) {
        this.memoryCas.set(contentHash, buf)
      }
      return {
        contentHash,
        path: `memory://artifacts/${contentHash.slice(0, 2)}/${contentHash}`,
        byteLength: buf.byteLength,
      }
    }

    const shardDir = join(this.dataDir, 'artifacts', contentHash.slice(0, 2))
    const targetPath = join(shardDir, contentHash)
    if (!existsSync(targetPath)) {
      mkdirSync(shardDir, { recursive: true })
      const tmpPath = join(shardDir, `.${contentHash}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
      writeFileSync(tmpPath, buf)
      renameSync(tmpPath, targetPath)
    }

    return {
      contentHash,
      path: targetPath,
      byteLength: buf.byteLength,
    }
  }

  private readCasSlice(
    contentHash: string,
    maxBytes?: number,
    offset?: number,
  ): {
    readonly buf: Buffer
    readonly totalBytes: number
    readonly offset: number
    readonly truncated: boolean
  } | null {
    this.assertOpen()
    if (!SHA256_HEX_RE.test(contentHash)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid CAS content hash: ${contentHash}`)
    }

    const cap =
      maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes >= 0
        ? Math.trunc(maxBytes)
        : undefined
    const rawOffset =
      offset !== undefined && Number.isFinite(offset) && offset >= 0 ? Math.trunc(offset) : 0

    if (this.memoryCas !== null) {
      const full = this.memoryCas.get(contentHash)
      if (!full) return null
      const totalBytes = full.byteLength
      const startOffset = Math.min(rawOffset, totalBytes)
      const remaining = totalBytes - startOffset
      if (cap !== undefined && remaining > cap) {
        return {
          buf: full.subarray(startOffset, startOffset + cap),
          totalBytes,
          offset: startOffset,
          truncated: true,
        }
      }
      return {
        buf: startOffset > 0 ? full.subarray(startOffset) : full,
        totalBytes,
        offset: startOffset,
        truncated: false,
      }
    }

    const targetPath = join(this.dataDir, 'artifacts', contentHash.slice(0, 2), contentHash)
    let fd: number
    try {
      fd = openSync(targetPath, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw err
    }

    try {
      const totalBytes = fstatSync(fd).size
      const startOffset = Math.min(rawOffset, totalBytes)
      const remaining = totalBytes - startOffset
      const truncated = cap !== undefined && remaining > cap
      const bytesToRead = truncated ? cap! : remaining
      if (bytesToRead === 0) {
        return { buf: Buffer.alloc(0), totalBytes, offset: startOffset, truncated }
      }
      const out = Buffer.allocUnsafe(bytesToRead)
      let readPos = 0
      while (readPos < bytesToRead) {
        const bytesRead = readSync(fd, out, readPos, bytesToRead - readPos, startOffset + readPos)
        if (bytesRead <= 0) break
        readPos += bytesRead
      }
      const buf = readPos === bytesToRead ? out : out.subarray(0, readPos)
      return { buf, totalBytes, offset: startOffset, truncated }
    } finally {
      closeSync(fd)
    }
  }

  readCasBlob(contentHash: string, opts?: CasReadOptions): CasReadResult | null {
    let slice = this.readCasSlice(contentHash, opts?.maxBytes, opts?.offset)
    if (!slice) return null

    let leadSkip = 0
    if (slice.offset > 0) {
      while (
        leadSkip < 3 &&
        leadSkip < slice.buf.byteLength &&
        (slice.buf[leadSkip]! & 0xc0) === 0x80
      ) {
        leadSkip += 1
      }
    }
    let effectiveOffset = slice.offset + leadSkip
    let alignedBuf = leadSkip > 0 ? slice.buf.subarray(leadSkip) : slice.buf
    let safeBuf = slice.truncated ? trimIncompleteUtf8Tail(alignedBuf) : alignedBuf

    // If a mid-codepoint leadSkip caused a valid >= 4 B window to trim to 0 bytes, retry once
    // from the aligned codepoint start within the exact same `opts.maxBytes` cap.
    if (
      leadSkip > 0 &&
      safeBuf.byteLength === 0 &&
      slice.truncated &&
      effectiveOffset < slice.totalBytes &&
      (opts?.maxBytes === undefined || opts.maxBytes >= 4)
    ) {
      const retrySlice = this.readCasSlice(contentHash, opts?.maxBytes, effectiveOffset)
      if (retrySlice) {
        slice = retrySlice
        effectiveOffset = retrySlice.offset
        alignedBuf = retrySlice.buf
        safeBuf = retrySlice.truncated ? trimIncompleteUtf8Tail(alignedBuf) : alignedBuf
      }
    }

    const nextOffset = effectiveOffset + safeBuf.byteLength
    const truncated = slice.truncated || nextOffset < slice.totalBytes
    const canAdvance = truncated && nextOffset > slice.offset

    return {
      content: safeBuf.toString('utf8'),
      truncated,
      totalBytes: slice.totalBytes,
      offset: effectiveOffset,
      ...(canAdvance ? { nextOffset } : {}),
    }
  }

  readCasBlobBinary(
    contentHash: string,
    opts?: { readonly maxBytes?: number; readonly offset?: number },
  ): CasBinaryReadResult | null {
    const slice = this.readCasSlice(contentHash, opts?.maxBytes, opts?.offset)
    if (!slice) return null

    return {
      bytes: Uint8Array.from(slice.buf),
      byteLength: slice.totalBytes,
      truncated: slice.truncated,
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
