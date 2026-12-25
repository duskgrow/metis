import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_VERSION } from './schema.ts'
import {
  type Clock,
  createDefaultIdGen,
  createSystemClock,
  DEFAULT_CHIEF_THREAD_ID,
  type IdGen,
  normalizeChiefMemorySnapshot,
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

export interface CasReadResult {
  readonly content: string
  readonly truncated: boolean
  readonly totalBytes: number
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/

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
  private readonly idGen: IdGen
  private readonly db: DatabaseSync
  private readonly memoryCas: Map<string, Buffer> | null
  private txDepth: number
  private savepointSeq: number
  private closed: boolean

  constructor(options: WorkStoreOptions) {
    this.dataDir = options.dataDir
    this.clock = options.clock ?? createSystemClock()
    this.idGen = options.idGen ?? createDefaultIdGen()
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

      // 4. Run sequential schema migrations atomically (v0 -> v1 -> v2)
      this.transaction(() => {
        this.runMigrations()
      })
    } catch (error) {
      this.db.close()
      this.closed = true
      throw error
    }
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

    if (currentVersion < 2) {
      this.db.exec(SCHEMA_V2_SQL)
      this.migrateLegacyCoordinatorsToChief()
      this.run(
        'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
        [2, this.clock.nowIso()],
      )
    }
  }

  private migrateLegacyCoordinatorsToChief(): void {
    const legacyRows = this.all<{
      id: string
      executor_id: string
      summary: string
      started_at: string
    }>(
      `SELECT id, executor_id, summary, started_at
       FROM runs
       WHERE work_id IS NULL
         AND kind = 'router'
         AND status = 'parked'
         AND (executor_id = 'global' OR executor_id LIKE 'workspace:%')
       ORDER BY started_at DESC, id DESC`,
    )
    if (legacyRows.length === 0) return

    const nowIso = this.clock.nowIso()
    let globalSessionId: string | null = null
    let globalRunId: string | null = null
    const legacyCoordinatorRefs: Record<string, string> = {}
    const migratedRunIds: string[] = []

    for (const row of legacyRows) {
      migratedRunIds.push(row.id)
      const executorId = String(row.executor_id)
      const sessionId = typeof row.summary === 'string' ? row.summary.trim() : ''
      if (executorId === 'global') {
        if (globalSessionId === null && sessionId.length > 0) {
          globalSessionId = sessionId
          globalRunId = row.id
        }
      } else if (executorId.startsWith('workspace:')) {
        const suffix = executorId.slice('workspace:'.length).trim()
        if (suffix.length > 0 && sessionId.length > 0 && !(executorId in legacyCoordinatorRefs)) {
          legacyCoordinatorRefs[executorId] = sessionId
        }
      }
    }

    const hasWorkspaceRefs = Object.keys(legacyCoordinatorRefs).length > 0
    const memorySnapshot = normalizeChiefMemorySnapshot({
      schemaVersion: 1,
      userPreferences: [],
      activeDecisions: [],
      openThreads: [],
      recentRolloverDigest: '',
      ...(hasWorkspaceRefs ? { legacyCoordinatorRefs } : {}),
    })

    const existingMain = this.get<{ id: string }>('SELECT id FROM chief_threads WHERE id = ?', [
      DEFAULT_CHIEF_THREAD_ID,
    ])
    if (!existingMain) {
      this.run(
        `INSERT INTO chief_threads (
          id, active_session_id, active_engine, active_provider, active_model, active_effort,
          memory_snapshot_json, memory_updated_at, memory_covered_seq,
          context_watermark, rollover_count, last_work_event_seq, last_ws_catalog_hash,
          revision, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, NULL, NULL, ?, ?, 0, 0.0, 0, 0, '', 1, ?, ?)`,
        [
          DEFAULT_CHIEF_THREAD_ID,
          globalSessionId,
          JSON.stringify(memorySnapshot),
          hasWorkspaceRefs ? nowIso : null,
          nowIso,
          nowIso,
        ],
      )
    }

    for (const runId of migratedRunIds) {
      this.run(
        `UPDATE runs
         SET status = 'rotated', ended_at = COALESCE(ended_at, ?)
         WHERE id = ? AND status = 'parked'`,
        [nowIso, runId],
      )
    }

    const eventId = this.idGen.next('evt')
    this.run(
      `INSERT INTO events (id, ts, work_id, run_id, actor, type, payload_json)
       VALUES (?, ?, NULL, ?, 'kernel:migration', 'chief.migrated_from_coordinators', ?)`,
      [
        eventId,
        nowIso,
        globalRunId,
        JSON.stringify({
          threadId: DEFAULT_CHIEF_THREAD_ID,
          activeSessionId: globalSessionId,
          legacyCoordinatorRefs,
          migratedRunIds,
          migratedCount: migratedRunIds.length,
        }),
      ],
    )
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

  readCasBlob(contentHash: string, opts?: { readonly maxBytes?: number }): CasReadResult | null {
    this.assertOpen()
    if (!SHA256_HEX_RE.test(contentHash)) {
      throw new WorkKernelError('ERR_INVALID_INPUT', `Invalid CAS content hash: ${contentHash}`)
    }

    let buf: Buffer | undefined
    if (this.memoryCas !== null) {
      buf = this.memoryCas.get(contentHash)
    } else {
      const targetPath = join(this.dataDir, 'artifacts', contentHash.slice(0, 2), contentHash)
      if (existsSync(targetPath)) {
        buf = readFileSync(targetPath)
      }
    }

    if (!buf) return null

    const totalBytes = buf.byteLength
    const maxBytes = opts?.maxBytes
    if (maxBytes !== undefined && maxBytes >= 0 && totalBytes > maxBytes) {
      return {
        content: buf.subarray(0, maxBytes).toString('utf8'),
        truncated: true,
        totalBytes,
      }
    }

    return {
      content: buf.toString('utf8'),
      truncated: false,
      totalBytes,
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
