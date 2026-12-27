import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  type AcpSessionIndexRow,
  AcpSessionIndexStore,
  CURRENT_ACP_INDEX_SCHEMA_VERSION,
  isSqliteCorruptError,
  type PersistedAcpSessionMeta,
} from '../src/acp-session-index.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeSampleMeta(sessionId: string, overrides?: Partial<PersistedAcpSessionMeta>): PersistedAcpSessionMeta {
  return {
    version: 1,
    sessionId,
    driverId: 'mock-driver',
    driverName: 'Mock Driver',
    cwd: '/workspace/demo',
    createdAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_005_000,
    archived: false,
    configOptions: [],
    availableCommands: [],
    nextSeq: 3,
    hasPriorUserMessage: true,
    ...overrides,
  }
}

function makeRow(
  sessionId: string,
  overrides?: Partial<AcpSessionIndexRow>,
): AcpSessionIndexRow {
  return {
    sessionId,
    fileName: `${sessionId}.json`,
    fileMtimeMs: 1_700_000_001_000,
    fileSizeBytes: 4096,
    slimVersion: 1,
    metaDirty: false,
    eventCount: 10,
    updatedAtMs: 1_700_000_002_000,
    metaJson: JSON.stringify(makeSampleMeta(sessionId)),
    ...overrides,
  }
}

describe('AcpSessionIndexStore', () => {
  it('stays completely lazy in read_if_exists mode without creating directories or index.sqlite', () => {
    const root = makeTempDir('metis-acp-index-lazy-')
    const missingDir = join(root, 'nested', 'acp-sessions')
    const store = new AcpSessionIndexStore(missingDir)
    try {
      assert.equal(store.dbPath, join(missingDir, 'index.sqlite'))
      assert.equal(store.isBypassed(), false)

      assert.deepEqual(store.loadAllRows(), [])
      store.deleteBySessionId('missing-session')
      store.deleteByFileNames(['missing.json', 'other.json'])
      assert.deepEqual(store.listSlimmingCandidates({ minBytes: 0, limit: 10 }), [])
      assert.equal(
        store.updateMetadataOnly({
          sessionId: 'missing-session',
          metaJson: '{}',
          updatedAtMs: 1_700_000_000_000,
        }),
        false,
      )
      store.upsertBatch([])

      assert.equal(existsSync(missingDir), false)
      assert.equal(existsSync(store.dbPath), false)
    } finally {
      store.close()
      safeRemoveTree(root)
    }
  })

  it('treats an empty directory and a zero-byte index.sqlite with no WAL as empty in read_if_exists mode', () => {
    const root = makeTempDir('metis-acp-index-empty-')
    const emptyDir = join(root, 'empty-dir')
    mkdirSync(emptyDir, { recursive: true })
    const zeroByteDir = join(root, 'zero-byte-dir')
    mkdirSync(zeroByteDir, { recursive: true })
    writeFileSync(join(zeroByteDir, 'index.sqlite'), '')

    const emptyStore = new AcpSessionIndexStore(emptyDir)
    const zeroStore = new AcpSessionIndexStore(zeroByteDir)
    try {
      assert.deepEqual(emptyStore.loadAllRows(), [])
      assert.deepEqual(readdirSync(emptyDir), [])

      assert.deepEqual(zeroStore.loadAllRows(), [])
      assert.equal(
        zeroStore.updateMetadataOnly({ sessionId: 's1', metaJson: '{}', updatedAtMs: 100 }),
        false,
      )
      assert.deepEqual(zeroStore.listSlimmingCandidates({ minBytes: 0, limit: 5 }), [])
      assert.deepEqual(readdirSync(zeroByteDir), ['index.sqlite'])
      assert.equal(statSync(zeroStore.dbPath).size, 0)
    } finally {
      emptyStore.close()
      zeroStore.close()
      safeRemoveTree(root)
    }
  })

  it('round-trips upsertOne/upsertBatch/loadAllRows with integer Math.floor(mtimeMs), updateMetadataOnly, and deletes', () => {
    const root = makeTempDir('metis-acp-index-roundtrip-')
    const sessionsDir = join(root, 'acp-sessions')
    const store = new AcpSessionIndexStore(sessionsDir)
    let reopened: AcpSessionIndexStore | undefined
    try {
      const rowA = makeRow('sess-a', {
        fileMtimeMs: 1_700_000_001_234.89,
        fileSizeBytes: 12_345,
        slimVersion: 1,
        metaDirty: false,
        eventCount: 15,
        updatedAtMs: 1_700_000_009_999.7,
      })
      store.upsertOne(rowA)

      const rowB = makeRow('sess-b', {
        fileMtimeMs: 1_700_000_002_567.42,
        fileSizeBytes: 98_765,
        slimVersion: 2,
        metaDirty: false,
        eventCount: 42,
        updatedAtMs: 1_700_000_010_001.3,
        metaJson: JSON.stringify(makeSampleMeta('sess-b', { slimVersion: 2, archived: true })),
      })
      const rowC = makeRow('sess-c', {
        fileMtimeMs: 1_700_000_003_000.99,
        fileSizeBytes: 512,
        slimVersion: 1,
        metaDirty: true,
        eventCount: 2,
        updatedAtMs: 1_700_000_010_002.1,
      })
      store.upsertBatch([rowB, rowC])

      const loaded = new Map(store.loadAllRows().map((r) => [r.sessionId, r]))
      assert.equal(loaded.size, 3)
      assert.deepEqual(loaded.get('sess-a'), {
        ...rowA,
        fileMtimeMs: Math.floor(rowA.fileMtimeMs),
        updatedAtMs: Math.floor(rowA.updatedAtMs),
      })
      assert.deepEqual(loaded.get('sess-b'), {
        ...rowB,
        fileMtimeMs: Math.floor(rowB.fileMtimeMs),
        updatedAtMs: Math.floor(rowB.updatedAtMs),
      })
      assert.equal(loaded.get('sess-c')?.metaDirty, true)

      // updateMetadataOnly returns true for existing row and marks meta_dirty = 1
      const updatedMetaJson = JSON.stringify(makeSampleMeta('sess-a', { archived: true, title: 'Renamed' }))
      assert.equal(
        store.updateMetadataOnly({
          sessionId: 'sess-a',
          metaJson: updatedMetaJson,
          updatedAtMs: 1_700_000_050_555.9,
        }),
        true,
      )
      assert.equal(
        store.updateMetadataOnly({
          sessionId: 'sess-does-not-exist',
          metaJson: '{}',
          updatedAtMs: 1_700_000_050_555,
        }),
        false,
      )

      // Delete by sessionId and fileName
      store.deleteBySessionId('sess-c')
      store.deleteByFileNames(['sess-b.json', 'nonexistent.json'])

      // Reopen fresh handle to verify durability across close/reopen
      store.close()
      reopened = new AcpSessionIndexStore(sessionsDir)
      const persisted = reopened.loadAllRows()
      assert.equal(persisted.length, 1)
      assert.deepEqual(persisted[0], {
        sessionId: 'sess-a',
        fileName: 'sess-a.json',
        fileMtimeMs: 1_700_000_001_234,
        fileSizeBytes: 12_345,
        slimVersion: 1,
        metaDirty: true,
        eventCount: 15,
        updatedAtMs: 1_700_000_050_555,
        metaJson: updatedMetaJson,
      })
    } finally {
      store.close()
      reopened?.close()
      safeRemoveTree(root)
    }
  })

  it('heals file_name UNIQUE conflicts cleanly in both upsertOne and upsertBatch', () => {
    const root = makeTempDir('metis-acp-index-conflict-')
    const sessionsDir = join(root, 'acp-sessions')
    const store = new AcpSessionIndexStore(sessionsDir)
    try {
      store.upsertOne(makeRow('sess-old', { fileName: 'shared.json', eventCount: 5 }))

      // upsertOne with a different sessionId claiming the same fileName succeeds without throwing
      store.upsertOne(makeRow('sess-new', { fileName: 'shared.json', eventCount: 9 }))
      let rows = store.loadAllRows()
      assert.equal(rows.length, 1)
      assert.equal(rows[0]?.sessionId, 'sess-new')
      assert.equal(rows[0]?.fileName, 'shared.json')
      assert.equal(rows[0]?.eventCount, 9)

      // upsertBatch conflicting with an existing DB row AND containing an intra-batch file_name conflict
      store.upsertBatch([
        makeRow('sess-batch-1', { fileName: 'shared.json', eventCount: 11 }),
        makeRow('sess-batch-a', { fileName: 'dup-in-batch.json', eventCount: 1 }),
        makeRow('sess-batch-b', { fileName: 'dup-in-batch.json', eventCount: 2 }),
      ])

      rows = store.loadAllRows()
      const byId = new Map(rows.map((r) => [r.sessionId, r]))
      assert.equal(byId.size, 2)
      assert.equal(byId.has('sess-new'), false)
      assert.equal(byId.has('sess-batch-a'), false)
      assert.equal(byId.get('sess-batch-1')?.fileName, 'shared.json')
      assert.equal(byId.get('sess-batch-b')?.fileName, 'dup-in-batch.json')
      assert.equal(byId.get('sess-batch-b')?.eventCount, 2)
    } finally {
      store.close()
      safeRemoveTree(root)
    }
  })

  it('filters slimming candidates accurately and avoids head-of-line starvation with large excludeSessionIds', () => {
    const root = makeTempDir('metis-acp-index-slimming-')
    const sessionsDir = join(root, 'acp-sessions')
    const store = new AcpSessionIndexStore(sessionsDir)
    try {
      const minBytes = 256 * 1024
      store.upsertBatch([
        makeRow('unslimmed-large', { slimVersion: 1, fileSizeBytes: 600_000, metaDirty: false }),
        makeRow('unslimmed-small', { slimVersion: 1, fileSizeBytes: 100_000, metaDirty: false }),
        makeRow('slimmed-clean-huge', { slimVersion: 2, fileSizeBytes: 900_000, metaDirty: false }),
        makeRow('slimmed-dirty-tiny', { slimVersion: 2, fileSizeBytes: 1_024, metaDirty: true }),
        makeRow('unslimmed-dirty-small', { slimVersion: 1, fileSizeBytes: 2_048, metaDirty: true }),
      ])

      const allEligible = store.listSlimmingCandidates({ minBytes, limit: 10 })
      assert.deepEqual(
        allEligible.map((c) => c.sessionId),
        ['unslimmed-large', 'unslimmed-dirty-small', 'slimmed-dirty-tiny'],
      )
      assert.equal(allEligible[0]?.fileSizeBytes, 600_000)
      assert.equal(allEligible[2]?.metaDirty, true)
      assert.equal(allEligible[2]?.slimVersion, 2)

      // Respect limit
      assert.deepEqual(
        store.listSlimmingCandidates({ minBytes, limit: 2 }).map((c) => c.sessionId),
        ['unslimmed-large', 'unslimmed-dirty-small'],
      )
      assert.deepEqual(store.listSlimmingCandidates({ minBytes, limit: 0 }), [])

      // Exclude > 1000 top-sized hot/skipped sessions -> zero head-of-line starvation & no SQL variable limit error
      const manyHotRows: AcpSessionIndexRow[] = []
      const exclude = new Set<string>(['unslimmed-large', 'unslimmed-dirty-small', 'slimmed-dirty-tiny'])
      for (let i = 0; i < 1_100; i += 1) {
        const id = `hot-${String(i).padStart(4, '0')}`
        exclude.add(id)
        manyHotRows.push(
          makeRow(id, {
            slimVersion: 1,
            fileSizeBytes: 1_000_000 + i,
            metaDirty: false,
          }),
        )
      }
      // Add 4 smaller eligible cold sessions ranked behind all 1,100 excluded hot sessions
      manyHotRows.push(
        makeRow('cold-1', { slimVersion: 1, fileSizeBytes: 400_000, metaDirty: false }),
        makeRow('cold-2', { slimVersion: 1, fileSizeBytes: 350_000, metaDirty: false }),
        makeRow('cold-3', { slimVersion: 1, fileSizeBytes: 300_000, metaDirty: false }),
        makeRow('cold-4', { slimVersion: 1, fileSizeBytes: 280_000, metaDirty: false }),
      )
      store.upsertBatch(manyHotRows)

      const coldCandidates = store.listSlimmingCandidates({
        minBytes,
        limit: 3,
        excludeSessionIds: exclude,
      })
      assert.deepEqual(
        coldCandidates.map((c) => c.sessionId),
        ['cold-1', 'cold-2', 'cold-3'],
      )
    } finally {
      store.close()
      safeRemoveTree(root)
    }
  })

  it('recognizes SQLite corruption errors accurately via isSqliteCorruptError', () => {
    assert.equal(
      isSqliteCorruptError({
        code: 'ERR_SQLITE_ERROR',
        errcode: 26,
        errstr: 'file is not a database',
        message: 'file is not a database',
      }),
      true,
    )
    assert.equal(
      isSqliteCorruptError({
        code: 'ERR_SQLITE_ERROR',
        errcode: 11,
        errstr: 'database disk image is malformed',
        message: 'database disk image is malformed',
      }),
      true,
    )
    assert.equal(isSqliteCorruptError({ errcode: 11 | (1 << 8) }), true)
    assert.equal(isSqliteCorruptError(new Error('SQLITE_CORRUPT: btree page invalid')), true)
    assert.equal(isSqliteCorruptError(new Error('database disk image is malformed')), true)

    assert.equal(
      isSqliteCorruptError({
        code: 'ERR_SQLITE_ERROR',
        errcode: 5,
        errstr: 'database is locked',
        message: 'database is locked',
      }),
      false,
    )
    assert.equal(isSqliteCorruptError(new Error('UNIQUE constraint failed')), false)
    assert.equal(isSqliteCorruptError(null), false)
    assert.equal(isSqliteCorruptError('corrupt'), false)
  })

  it('self-heals header corruption (SQLITE_NOTADB / errcode 26) and rebuilds a fresh empty index', () => {
    const root = makeTempDir('metis-acp-index-hdr-corrupt-')
    const sessionsDir = join(root, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const dbPath = join(sessionsDir, 'index.sqlite')
    writeFileSync(dbPath, 'totally corrupted header payload not sqlite!!')
    writeFileSync(`${dbPath}-wal`, 'stale-wal-garbage')
    writeFileSync(`${dbPath}-shm`, 'stale-shm-garbage')

    const store = new AcpSessionIndexStore(sessionsDir)
    try {
      assert.deepEqual(store.loadAllRows(), [])
      assert.equal(store.isBypassed(), false)

      // Fresh rebuilt index accepts writes and reads back cleanly
      store.upsertOne(makeRow('recovered-1'))
      assert.equal(store.loadAllRows().length, 1)
      assert.equal(store.loadAllRows()[0]?.sessionId, 'recovered-1')

      store.close()
      const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const uv = verifyDb.prepare('PRAGMA user_version').get() as { user_version?: number }
        assert.equal(Number(uv.user_version), CURRENT_ACP_INDEX_SCHEMA_VERSION)
      } finally {
        verifyDb.close()
      }
    } finally {
      store.close()
      safeRemoveTree(root)
    }
  })

  it('self-heals table page corruption (Page 2+, SQLITE_CORRUPT / errcode 11) triggered during loadAllRows()', () => {
    const root = makeTempDir('metis-acp-index-page2-corrupt-')
    const sessionsDir = join(root, 'acp-sessions')
    const seedStore = new AcpSessionIndexStore(sessionsDir)
    let corruptStore: AcpSessionIndexStore | undefined
    try {
      // Seed enough rows (~40 KiB) to span multiple 4096-byte pages in the main DB file
      const rows: AcpSessionIndexRow[] = []
      const padding = 'x'.repeat(1_024)
      for (let i = 0; i < 40; i += 1) {
        rows.push(
          makeRow(`page-row-${String(i).padStart(2, '0')}`, {
            metaJson: JSON.stringify(makeSampleMeta(`page-row-${i}`, { title: padding })),
          }),
        )
      }
      seedStore.upsertBatch(rows)
      seedStore.close()

      // Verify Page 1 is intact and DB spans multiple pages, then corrupt Page 2+ (bytes 4096..8192)
      const bytes = readFileSync(seedStore.dbPath)
      assert.ok(bytes.byteLength >= 8192, `expected multi-page DB, got ${bytes.byteLength} bytes`)
      bytes.fill(0xff, 4096, Math.min(bytes.byteLength, 8192))
      writeFileSync(seedStore.dbPath, bytes)

      // Reopen: preflight passes (Page 1 user_version = 1 is intact), loadAllRows() hits Page 2 corruption
      // and must cleanly close handle, delete DB files, rebuild empty table, and return [].
      corruptStore = new AcpSessionIndexStore(sessionsDir)
      assert.deepEqual(corruptStore.loadAllRows(), [])
      assert.equal(corruptStore.isBypassed(), false)

      // Rebuilt DB must be fully operational
      corruptStore.upsertOne(makeRow('post-heal-session'))
      const afterHeal = corruptStore.loadAllRows()
      assert.equal(afterHeal.length, 1)
      assert.equal(afterHeal[0]?.sessionId, 'post-heal-session')
    } finally {
      seedStore.close()
      corruptStore?.close()
      safeRemoveTree(root)
    }
  })

  it('bypasses future user_version = 99 main DB via ?immutable=1 preflight without creating -wal/-shm or mutating DB', () => {
    const root = makeTempDir('metis-acp-index-future-main-')
    const sessionsDir = join(root, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const dbPath = join(sessionsDir, 'index.sqlite')

    const futureDb = new DatabaseSync(dbPath)
    futureDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE future_table (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      INSERT INTO future_table (id, payload) VALUES ('keep-me', 'future-v99-data');
      PRAGMA user_version = 99;
    `)
    futureDb.close()

    assert.deepEqual(readdirSync(sessionsDir), ['index.sqlite'])
    const beforeMtimeMs = statSync(dbPath).mtimeMs
    const beforeBytes = readFileSync(dbPath)

    const store = new AcpSessionIndexStore(sessionsDir)
    const writeFirstStore = new AcpSessionIndexStore(sessionsDir)
    try {
      assert.deepEqual(store.loadAllRows(), [])
      assert.equal(store.isBypassed(), true)

      // All write/read operations must silently no-op in bypass mode
      store.upsertOne(makeRow('should-not-write'))
      store.upsertBatch([makeRow('should-not-write-batch')])
      assert.equal(
        store.updateMetadataOnly({ sessionId: 'keep-me', metaJson: '{}', updatedAtMs: 999 }),
        false,
      )
      store.deleteBySessionId('keep-me')
      store.deleteByFileNames(['keep-me.json'])
      assert.deepEqual(store.listSlimmingCandidates({ minBytes: 0, limit: 10 }), [])

      // Even if a write is the very first call on a fresh store instance, preflight enters bypass safely
      writeFirstStore.upsertOne(makeRow('first-call-write-blocked'))
      assert.equal(writeFirstStore.isBypassed(), true)
      assert.equal(
        writeFirstStore.updateMetadataOnly({ sessionId: 'keep-me', metaJson: '{}', updatedAtMs: 999 }),
        false,
      )

      // Crucial: zero -wal/-shm creation, zero DB mutation, mtime & bytes identical
      assert.deepEqual(readdirSync(sessionsDir), ['index.sqlite'])
      assert.equal(existsSync(`${dbPath}-wal`), false)
      assert.equal(existsSync(`${dbPath}-shm`), false)
      assert.equal(statSync(dbPath).mtimeMs, beforeMtimeMs)
      assert.deepEqual(readFileSync(dbPath), beforeBytes)
    } finally {
      store.close()
      writeFirstStore.close()
      safeRemoveTree(root)
    }
  })

  it('detects uncheckpointed user_version = 99 residing in an active non-empty -wal file and enters read-only bypass', () => {
    const root = makeTempDir('metis-acp-index-future-wal-')
    const sessionsDir = join(root, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const dbPath = join(sessionsDir, 'index.sqlite')

    const writer = new DatabaseSync(dbPath)
    const store = new AcpSessionIndexStore(sessionsDir)
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        PRAGMA user_version = 1;
        CREATE TABLE future_wal_table (id TEXT PRIMARY KEY);
        INSERT INTO future_wal_table (id) VALUES ('v1-base');
        PRAGMA wal_checkpoint(TRUNCATE);
        PRAGMA user_version = 99;
        INSERT INTO future_wal_table (id) VALUES ('v99-uncheckpointed');
      `)
      assert.ok(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0)

      // Store preflights main file (sees 1 via ?immutable=1), then checks WAL-aware read-only (sees 99)
      assert.deepEqual(store.loadAllRows(), [])
      assert.equal(store.isBypassed(), true)

      // All mutations silently no-op and must not disturb the future DB or its WAL
      store.upsertOne(makeRow('blocked-write'))
      assert.equal(
        store.updateMetadataOnly({ sessionId: 'blocked-write', metaJson: '{}', updatedAtMs: 123 }),
        false,
      )
      store.deleteBySessionId('v1-base')
      store.deleteByFileNames(['v1-base.json'])
      assert.deepEqual(store.listSlimmingCandidates({ minBytes: 0, limit: 10 }), [])

      // Confirm writer still sees user_version = 99 and intact future rows
      const uv = writer.prepare('PRAGMA user_version').get() as { user_version?: number }
      assert.equal(Number(uv.user_version), 99)
      const rows = writer.prepare('SELECT id FROM future_wal_table ORDER BY id').all() as Array<{
        id: string
      }>
      assert.deepEqual(
        rows.map((r) => r.id),
        ['v1-base', 'v99-uncheckpointed'],
      )
    } finally {
      store.close()
      writer.close()
      safeRemoveTree(root)
    }
  })

  it('releases handles cleanly on close() (idempotently) so temp directory cleanup succeeds immediately', () => {
    const root = makeTempDir('metis-acp-index-close-')
    const sessionsDir = join(root, 'acp-sessions')
    const store = new AcpSessionIndexStore(sessionsDir)
    try {
      store.upsertOne(makeRow('close-1', { fileSizeBytes: 512 * 1024 }))
      assert.equal(store.loadAllRows().length, 1)
      assert.equal(
        store.updateMetadataOnly({ sessionId: 'close-1', metaJson: '{}', updatedAtMs: 2_000 }),
        true,
      )
      assert.equal(store.listSlimmingCandidates({ minBytes: 0, limit: 5 }).length, 1)
      store.deleteBySessionId('close-1')
      store.deleteByFileNames(['close-1.json'])

      store.close()
      assert.equal(store.isClosed(), true)
      // Idempotent second close must not throw
      store.close()

      // P0-2: Closed store MUST NOT reopen SQLite on subsequent read/write/delete calls
      assert.deepEqual(store.loadAllRows(), [])
      assert.equal(
        store.updateMetadataOnly({ sessionId: 'close-1', metaJson: '{}', updatedAtMs: 3_000 }),
        false,
      )
      assert.deepEqual(store.listSlimmingCandidates({ minBytes: 0, limit: 5 }), [])
      store.upsertOne(makeRow('post-close-must-not-open'))
      store.deleteBySessionId('close-1')
      store.deleteByFileNames(['close-1.json'])
    } finally {
      safeRemoveTree(root)
    }
    assert.equal(existsSync(root), false)
  })

  it('recovers cleanly from an orphan index.sqlite-wal when main index.sqlite is absent (P1-3)', () => {
    const root = makeTempDir('metis-acp-index-orphan-wal-')
    const sessionsDir = join(root, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const walPath = join(sessionsDir, 'index.sqlite-wal')
    writeFileSync(walPath, Buffer.from('stale orphan wal bytes without main db'))

    const store = new AcpSessionIndexStore(sessionsDir)
    try {
      // read_if_exists must NOT throw SQLITE_CANTOPEN on orphan -wal without main DB
      assert.deepEqual(store.loadAllRows(), [])
      assert.equal(existsSync(store.dbPath), false)

      // ensure_writable cleans orphan -wal and initializes a healthy DB
      store.upsertOne(makeRow('after-orphan-wal'))
      const rows = store.loadAllRows()
      assert.equal(rows.length, 1)
      assert.equal(rows[0]?.sessionId, 'after-orphan-wal')
    } finally {
      store.close()
      safeRemoveTree(root)
    }
  })
})
