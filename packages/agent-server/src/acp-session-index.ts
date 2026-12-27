import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { PersistedAcpSessionFile } from './acp-service.ts'

export const CURRENT_ACP_INDEX_SCHEMA_VERSION = 1

export type PersistedAcpSessionMeta = Omit<PersistedAcpSessionFile, 'events'> & {
  readonly slimVersion?: 2
  readonly hasPriorUserMessage?: boolean
}

export interface AcpSessionIndexRow {
  readonly sessionId: string
  readonly fileName: string
  readonly fileMtimeMs: number
  readonly fileSizeBytes: number
  readonly slimVersion: number
  readonly metaDirty: boolean
  readonly eventCount: number
  readonly updatedAtMs: number
  readonly metaJson: string
}

export interface AcpSlimmingCandidate {
  readonly sessionId: string
  readonly fileName: string
  readonly fileMtimeMs: number
  readonly fileSizeBytes: number
  readonly slimVersion: number
  readonly metaDirty: boolean
  readonly eventCount: number
}

type OpenMode = 'read_if_exists' | 'ensure_writable'

interface CachedStatements {
  readonly selectAll: StatementSync
  readonly deleteConflictFileName: StatementSync
  readonly upsertRow: StatementSync
  readonly updateMetadataOnly: StatementSync
  readonly deleteBySessionId: StatementSync
  readonly deleteByFileName: StatementSync
  readonly selectSlimmingCandidates: StatementSync
}

interface RawIndexRow {
  readonly session_id: unknown
  readonly file_name: unknown
  readonly file_mtime_ms: unknown
  readonly file_size_bytes: unknown
  readonly slim_version: unknown
  readonly meta_dirty: unknown
  readonly event_count: unknown
  readonly updated_at_ms: unknown
  readonly meta_json: unknown
}

interface RawSlimmingCandidateRow {
  readonly session_id: unknown
  readonly file_name: unknown
  readonly file_mtime_ms: unknown
  readonly file_size_bytes: unknown
  readonly slim_version: unknown
  readonly meta_dirty: unknown
  readonly event_count: unknown
}

const ACP_SESSION_INDEX_DDL = `
  CREATE TABLE IF NOT EXISTS acp_session_index (
    session_id TEXT PRIMARY KEY,
    file_name TEXT NOT NULL UNIQUE,
    file_mtime_ms INTEGER NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    slim_version INTEGER NOT NULL DEFAULT 1,
    meta_dirty INTEGER NOT NULL DEFAULT 0,
    event_count INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL,
    meta_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_acp_session_slim_candidates
    ON acp_session_index (slim_version, meta_dirty, file_size_bytes DESC);
`

const SQLITE_CORRUPT_MESSAGE_RE = /not a database|malformed|corrupt|disk image/i

export function isSqliteCorruptError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false
  }
  const candidate = err as {
    readonly errcode?: unknown
    readonly errstr?: unknown
    readonly message?: unknown
  }
  if (
    typeof candidate.errcode === 'number' &&
    Number.isInteger(candidate.errcode) &&
    candidate.errcode > 0
  ) {
    const primaryCode = candidate.errcode & 0xff
    if (primaryCode === 11 || primaryCode === 26) {
      return true
    }
  }
  if (typeof candidate.errstr === 'string' && SQLITE_CORRUPT_MESSAGE_RE.test(candidate.errstr)) {
    return true
  }
  if (typeof candidate.message === 'string' && SQLITE_CORRUPT_MESSAGE_RE.test(candidate.message)) {
    return true
  }
  return false
}

function toSafeInt(value: number): number {
  return Number.isFinite(value) ? Math.floor(value) : 0
}

function getFileSize(filePath: string): number | null {
  if (!existsSync(filePath)) return null
  try {
    return statSync(filePath).size
  } catch {
    return null
  }
}

function readUserVersionReadOnly(location: string): number {
  const ro = new DatabaseSync(location, { readOnly: true })
  try {
    const row = ro.prepare('PRAGMA user_version').get() as
      | { readonly user_version?: number | bigint | null }
      | undefined
    if (row?.user_version === null || row?.user_version === undefined) {
      return 0
    }
    return Number(row.user_version)
  } finally {
    ro.close()
  }
}

function preflightReadOnlyUserVersion(
  dbPath: string,
): { readonly kind: 'ok'; readonly version: number } | { readonly kind: 'bypass'; readonly version: number } {
  const resolvedPath = resolve(dbPath)
  const mainSize = getFileSize(resolvedPath)
  if (mainSize === null) {
    return { kind: 'ok', version: 0 }
  }
  const walSize = getFileSize(`${resolvedPath}-wal`)
  const walHasData = walSize !== null && walSize > 0

  if (mainSize === 0 && !walHasData) {
    return { kind: 'ok', version: 0 }
  }

  let version = 0

  // 1. Inspect main DB file via ?immutable=1 URI first: zero -wal/-shm creation or DB mutation.
  if (mainSize > 0) {
    const immutableUri = `${pathToFileURL(resolvedPath).href}?immutable=1`
    version = readUserVersionReadOnly(immutableUri)
    if (version > CURRENT_ACP_INDEX_SCHEMA_VERSION) {
      return { kind: 'bypass', version }
    }
  }

  // 2. If a non-empty -wal file exists and main file looked <= supported version,
  //    perform a WAL-aware read-only check so uncheckpointed future schema bumps are caught.
  if (walHasData) {
    const walAwareVersion = readUserVersionReadOnly(resolvedPath)
    if (walAwareVersion > CURRENT_ACP_INDEX_SCHEMA_VERSION) {
      return { kind: 'bypass', version: walAwareVersion }
    }
    version = Math.max(version, walAwareVersion)
  }

  return { kind: 'ok', version }
}

export class AcpSessionIndexStore {
  private readonly sessionsDir: string
  readonly dbPath: string
  private db: DatabaseSync | null
  private stmts: CachedStatements | null
  private readOnlyBypass: boolean
  private closed: boolean

  constructor(sessionsDir: string) {
    this.sessionsDir = sessionsDir
    this.dbPath = join(sessionsDir, 'index.sqlite')
    this.db = null
    this.stmts = null
    this.readOnlyBypass = false
    this.closed = false
  }

  isBypassed(): boolean {
    return this.readOnlyBypass
  }

  isClosed(): boolean {
    return this.closed
  }

  loadAllRows(): ReadonlyArray<AcpSessionIndexRow> {
    const db = this.ensureOpen('read_if_exists')
    if (db === null || this.stmts === null) {
      return []
    }
    try {
      const rawRows = this.stmts.selectAll.all() as unknown as RawIndexRow[]
      return rawRows.map((row) => ({
        sessionId: String(row.session_id),
        fileName: String(row.file_name),
        fileMtimeMs: Number(row.file_mtime_ms),
        fileSizeBytes: Number(row.file_size_bytes),
        slimVersion: Number(row.slim_version),
        metaDirty: Number(row.meta_dirty) !== 0,
        eventCount: Number(row.event_count),
        updatedAtMs: Number(row.updated_at_ms),
        metaJson: String(row.meta_json),
      }))
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.rebuildFreshDatabase(err)
        return []
      }
      throw err
    }
  }

  upsertBatch(rows: ReadonlyArray<AcpSessionIndexRow>): void {
    if (rows.length === 0 || this.readOnlyBypass) {
      return
    }
    let db = this.ensureOpen('ensure_writable')
    if (db === null || this.stmts === null) {
      return
    }
    const writeAll = (activeDb: DatabaseSync, stmts: CachedStatements): void => {
      this.runInTransaction(activeDb, () => {
        for (const row of rows) {
          this.execUpsertRow(stmts, row)
        }
      })
    }
    try {
      writeAll(db, this.stmts)
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        db = this.rebuildFreshDatabase(err)
        if (this.stmts !== null) {
          writeAll(db, this.stmts)
        }
        return
      }
      throw err
    }
  }

  upsertOne(row: AcpSessionIndexRow): void {
    this.upsertBatch([row])
  }

  updateMetadataOnly(params: {
    readonly sessionId: string
    readonly metaJson: string
    readonly updatedAtMs: number
  }): boolean {
    if (this.readOnlyBypass) {
      return false
    }
    const db = this.ensureOpen('read_if_exists')
    if (db === null || this.stmts === null) {
      return false
    }
    try {
      const result = this.stmts.updateMetadataOnly.run(
        params.metaJson,
        toSafeInt(params.updatedAtMs),
        params.sessionId,
      )
      return Number(result.changes) > 0
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.rebuildFreshDatabase(err)
        return false
      }
      throw err
    }
  }

  deleteBySessionId(sessionId: string): void {
    if (this.readOnlyBypass) {
      return
    }
    const db = this.ensureOpen('read_if_exists')
    if (db === null || this.stmts === null) {
      return
    }
    try {
      this.stmts.deleteBySessionId.run(sessionId)
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.rebuildFreshDatabase(err)
        return
      }
      throw err
    }
  }

  deleteByFileNames(fileNames: readonly string[]): void {
    if (fileNames.length === 0 || this.readOnlyBypass) {
      return
    }
    const db = this.ensureOpen('read_if_exists')
    if (db === null || this.stmts === null) {
      return
    }
    const stmts = this.stmts
    try {
      this.runInTransaction(db, () => {
        for (const fileName of fileNames) {
          stmts.deleteByFileName.run(fileName)
        }
      })
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.rebuildFreshDatabase(err)
        return
      }
      throw err
    }
  }

  listSlimmingCandidates(opts: {
    readonly minBytes: number
    readonly limit: number
    readonly excludeSessionIds?: ReadonlySet<string>
  }): ReadonlyArray<AcpSlimmingCandidate> {
    if (this.readOnlyBypass) {
      return []
    }
    const maxResults =
      opts.limit === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Number.isFinite(opts.limit)
          ? Math.floor(opts.limit)
          : 0
    if (maxResults <= 0) {
      return []
    }

    const db = this.ensureOpen('read_if_exists')
    if (db === null || this.stmts === null) {
      return []
    }

    const minBytesIsInfinite = opts.minBytes === Number.POSITIVE_INFINITY
    const minBytesParam = minBytesIsInfinite
      ? Number.MAX_SAFE_INTEGER
      : opts.minBytes === Number.NEGATIVE_INFINITY || Number.isNaN(opts.minBytes)
        ? 0
        : Math.max(0, Math.floor(opts.minBytes))
    const exclude = opts.excludeSessionIds

    try {
      const results: AcpSlimmingCandidate[] = []
      for (const raw of this.stmts.selectSlimmingCandidates.iterate(minBytesParam)) {
        const row = raw as unknown as RawSlimmingCandidateRow
        const sessionId = String(row.session_id)
        if (exclude !== undefined && exclude.has(sessionId)) {
          continue
        }
        const metaDirty = Number(row.meta_dirty) !== 0
        if (minBytesIsInfinite && !metaDirty) {
          continue
        }
        results.push({
          sessionId,
          fileName: String(row.file_name),
          fileMtimeMs: Number(row.file_mtime_ms),
          fileSizeBytes: Number(row.file_size_bytes),
          slimVersion: Number(row.slim_version),
          metaDirty,
          eventCount: Number(row.event_count),
        })
        if (results.length >= maxResults) {
          break
        }
      }
      return results
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        this.rebuildFreshDatabase(err)
        return []
      }
      throw err
    }
  }

  close(): void {
    this.closed = true
    this.stmts = null
    if (this.db !== null) {
      try {
        this.db.close()
      } finally {
        this.db = null
      }
    }
  }

  private ensureOpen(mode: OpenMode): DatabaseSync | null {
    if (this.closed || this.readOnlyBypass) {
      return null
    }
    if (this.db !== null) {
      return this.db
    }

    const mainSize = getFileSize(this.dbPath)
    const walSize = getFileSize(`${this.dbPath}-wal`)
    const hasExistingData =
      mainSize !== null && (mainSize > 0 || (walSize !== null && walSize > 0))

    if (mode === 'read_if_exists' && !hasExistingData) {
      return null
    }

    if (hasExistingData) {
      try {
        const preflight = preflightReadOnlyUserVersion(this.dbPath)
        if (preflight.kind === 'bypass') {
          this.readOnlyBypass = true
          console.warn(
            `[metis-acp] ACP session index (${this.dbPath}) has newer schema user_version=${preflight.version} > supported=${CURRENT_ACP_INDEX_SCHEMA_VERSION}; bypassing SQLite index without modifying DB.`,
          )
          return null
        }
      } catch (err) {
        if (isSqliteCorruptError(err)) {
          return this.rebuildFreshDatabase(err)
        }
        throw err
      }
    }

    if (mode === 'ensure_writable') {
      mkdirSync(this.sessionsDir, { recursive: true })
      if (mainSize === null) {
        // Remove any orphan -wal/-shm left behind without a main index.sqlite before creating fresh DB.
        for (const suffix of ['-wal', '-shm']) {
          const orphanPath = `${this.dbPath}${suffix}`
          try {
            if (existsSync(orphanPath)) {
              unlinkSync(orphanPath)
            }
          } catch {
            // Best-effort orphan WAL cleanup
          }
        }
      }
    }

    try {
      return this.openWritableAndInitSchema()
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        return this.rebuildFreshDatabase(err)
      }
      throw err
    }
  }

  private openWritableAndInitSchema(): DatabaseSync {
    const db = new DatabaseSync(this.dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000;')
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('PRAGMA synchronous = NORMAL;')
      db.exec('PRAGMA temp_store = MEMORY;')
      db.exec(ACP_SESSION_INDEX_DDL)
      const uvRow = db.prepare('PRAGMA user_version').get() as
        | { readonly user_version?: number | bigint | null }
        | undefined
      const currentVersion =
        uvRow?.user_version === null || uvRow?.user_version === undefined
          ? 0
          : Number(uvRow.user_version)
      if (currentVersion < CURRENT_ACP_INDEX_SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${CURRENT_ACP_INDEX_SCHEMA_VERSION};`)
      }
      this.db = db
      this.stmts = this.prepareStatements(db)
      return db
    } catch (err) {
      this.stmts = null
      this.db = null
      try {
        db.close()
      } catch {
        // Best-effort close on failed init
      }
      throw err
    }
  }

  private prepareStatements(db: DatabaseSync): CachedStatements {
    return {
      selectAll: db.prepare(`
        SELECT
          session_id,
          file_name,
          file_mtime_ms,
          file_size_bytes,
          slim_version,
          meta_dirty,
          event_count,
          updated_at_ms,
          meta_json
        FROM acp_session_index
      `),
      deleteConflictFileName: db.prepare(`
        DELETE FROM acp_session_index
        WHERE file_name = ? AND session_id != ?
      `),
      upsertRow: db.prepare(`
        INSERT INTO acp_session_index (
          session_id,
          file_name,
          file_mtime_ms,
          file_size_bytes,
          slim_version,
          meta_dirty,
          event_count,
          updated_at_ms,
          meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          file_name = excluded.file_name,
          file_mtime_ms = excluded.file_mtime_ms,
          file_size_bytes = excluded.file_size_bytes,
          slim_version = excluded.slim_version,
          meta_dirty = excluded.meta_dirty,
          event_count = excluded.event_count,
          updated_at_ms = excluded.updated_at_ms,
          meta_json = excluded.meta_json
      `),
      updateMetadataOnly: db.prepare(`
        UPDATE acp_session_index
        SET meta_json = ?, meta_dirty = 1, updated_at_ms = ?
        WHERE session_id = ?
      `),
      deleteBySessionId: db.prepare(`
        DELETE FROM acp_session_index
        WHERE session_id = ?
      `),
      deleteByFileName: db.prepare(`
        DELETE FROM acp_session_index
        WHERE file_name = ?
      `),
      selectSlimmingCandidates: db.prepare(`
        SELECT
          session_id,
          file_name,
          file_mtime_ms,
          file_size_bytes,
          slim_version,
          meta_dirty,
          event_count
        FROM acp_session_index
        WHERE (slim_version < 2 AND file_size_bytes >= ?) OR meta_dirty = 1
        ORDER BY file_size_bytes DESC, session_id ASC
      `),
    }
  }

  private execUpsertRow(stmts: CachedStatements, row: AcpSessionIndexRow): void {
    stmts.deleteConflictFileName.run(row.fileName, row.sessionId)
    stmts.upsertRow.run(
      row.sessionId,
      row.fileName,
      toSafeInt(row.fileMtimeMs),
      toSafeInt(row.fileSizeBytes),
      toSafeInt(row.slimVersion),
      row.metaDirty ? 1 : 0,
      toSafeInt(row.eventCount),
      toSafeInt(row.updatedAtMs),
      row.metaJson,
    )
  }

  private runInTransaction(db: DatabaseSync, fn: () => void): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure on corrupt/closed handle
      }
      throw err
    }
  }

  private closeHandleBestEffort(): void {
    this.stmts = null
    if (this.db !== null) {
      try {
        this.db.close()
      } catch {
        // Best-effort close before removing corrupt DB files
      }
      this.db = null
    }
  }

  private removeDatabaseFiles(): void {
    for (const suffix of ['', '-wal', '-shm']) {
      const target = `${this.dbPath}${suffix}`
      try {
        if (existsSync(target)) {
          unlinkSync(target)
        }
      } catch {
        // Best-effort cleanup
      }
    }
  }

  private rebuildFreshDatabase(reason: unknown): DatabaseSync {
    console.warn(
      `[metis-acp] Recovering corrupt ACP session index (${this.dbPath}):`,
      reason instanceof Error ? reason.message : String(reason),
    )
    this.closeHandleBestEffort()
    this.removeDatabaseFiles()
    mkdirSync(this.sessionsDir, { recursive: true })
    return this.openWritableAndInitSchema()
  }
}
