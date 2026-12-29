import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
  MAX_SIDECAR_MESSAGES_PER_THREAD,
  MAX_UNPROMOTED_SIDECAR_THREADS,
  SCHEMA_V1_SQL,
  SCHEMA_VERSION,
  type MountId,
  type SidecarMessageId,
  type SidecarThreadId,
  WorkKernelError,
  WorkStore,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

const LEGACY_V2_SEED_SQL = `
CREATE TABLE IF NOT EXISTS chief_threads (
  id                   TEXT PRIMARY KEY,
  active_session_id    TEXT,
  active_engine        TEXT,
  active_provider      TEXT,
  active_model         TEXT,
  active_effort        TEXT,
  memory_snapshot_json TEXT NOT NULL DEFAULT '{}',
  memory_updated_at    TEXT,
  memory_covered_seq   INTEGER NOT NULL DEFAULT 0,
  context_watermark    REAL NOT NULL DEFAULT 0.0,
  rollover_count       INTEGER NOT NULL DEFAULT 0,
  last_work_event_seq  INTEGER NOT NULL DEFAULT 0,
  last_ws_catalog_hash TEXT NOT NULL DEFAULT '',
  revision             INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chief_messages (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  id                 TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES chief_threads(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL,
  role               TEXT NOT NULL,
  backing_session_id TEXT,
  backing_event_seq  INTEGER,
  turn_id            TEXT,
  content_md         TEXT NOT NULL DEFAULT '',
  blocks_json        TEXT NOT NULL DEFAULT '[]',
  meta_json          TEXT NOT NULL DEFAULT '{}',
  created_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chief_messages_thread_seq
  ON chief_messages(thread_id, seq DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS chief_messages_fts USING fts5(
  content_md, blocks_json, meta_json,
  content='chief_messages', content_rowid='seq',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_chief_messages_fts_ai AFTER INSERT ON chief_messages BEGIN
  INSERT INTO chief_messages_fts(rowid, content_md, blocks_json, meta_json)
  VALUES (new.seq, new.content_md, new.blocks_json, new.meta_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_chief_messages_fts_ad AFTER DELETE ON chief_messages BEGIN
  INSERT INTO chief_messages_fts(chief_messages_fts, rowid, content_md, blocks_json, meta_json)
  VALUES ('delete', old.seq, old.content_md, old.blocks_json, old.meta_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_chief_messages_fts_au AFTER UPDATE OF content_md, blocks_json, meta_json ON chief_messages BEGIN
  INSERT INTO chief_messages_fts(chief_messages_fts, rowid, content_md, blocks_json, meta_json)
  VALUES ('delete', old.seq, old.content_md, old.blocks_json, old.meta_json);
  INSERT INTO chief_messages_fts(rowid, content_md, blocks_json, meta_json)
  VALUES (new.seq, new.content_md, new.blocks_json, new.meta_json);
END;

CREATE TABLE IF NOT EXISTS chief_rollovers (
  id                    TEXT PRIMARY KEY,
  thread_id             TEXT NOT NULL REFERENCES chief_threads(id) ON DELETE CASCADE,
  from_session_id       TEXT,
  to_session_id         TEXT NOT NULL,
  from_engine           TEXT,
  to_engine             TEXT,
  from_model            TEXT,
  to_model              TEXT,
  reason                TEXT NOT NULL,
  watermark_at_rollover REAL NOT NULL DEFAULT 0.0,
  summary_artifact_id   TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  memory_snapshot_json  TEXT NOT NULL DEFAULT '{}',
  tail_message_seq      INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chief_rollovers_thread_created
  ON chief_rollovers(thread_id, created_at DESC, id DESC);
`

describe('Sidecar Ask & Single-Jump Schema v3 Migration', () => {
  it('initializes fresh DB directly via v0 -> v1 -> v3 -> v4 with sidecar & lease tables/indexes and zero chief_* objects', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(SCHEMA_VERSION, 5)
    assert.equal(kernel.getSchemaVersion(), 5)

    const versions = kernel.store
      .all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
      .map((r) => Number(r.version))
    assert.deepEqual(versions, [1, 3, 4, 5])

    const tables = kernel.store
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
      .map((r) => r.name)
    assert.ok(tables.includes('sidecar_threads'))
    assert.ok(tables.includes('sidecar_messages'))
    assert.ok(tables.includes('execution_leases'))

    const indexes = kernel.store
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name ASC")
      .map((r) => r.name)
    assert.ok(indexes.includes('idx_sidecar_threads_updated'))
    assert.ok(indexes.includes('idx_sidecar_messages_thread_seq'))
    assert.ok(indexes.includes('idx_execution_leases_work_status'))
    assert.ok(indexes.includes('idx_execution_leases_mount_status'))

    const chiefObjects = kernel.store.all<{ type: string; name: string }>(
      "SELECT type, name FROM sqlite_master WHERE LOWER(name) LIKE '%chief%'",
    )
    assert.deepEqual(chiefObjects, [])
  })

  it('migrates seeded v1 DB cleanly to v3 while preserving existing ledger rows', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    const v1 = new DatabaseSync(dbPath)
    v1.exec('PRAGMA journal_mode = WAL;')
    v1.exec(SCHEMA_V1_SQL)
    v1.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(
      '2026-12-01T00:00:00.000Z',
    )
    v1.prepare(
      `INSERT INTO works (id, title, summary, living_spec, status, created_at, updated_at)
       VALUES ('wrk_legacy_v1', 'Legacy v1 work', 'Preserved summary', '', 'ready', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    ).run()
    v1.close()

    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-26T00:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(kernel.getSchemaVersion(), 5)
    const versions = kernel.store
      .all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
      .map((r) => Number(r.version))
    assert.deepEqual(versions, [1, 3, 4, 5])

    const preserved = kernel.getWork('wrk_legacy_v1')
    assert.ok(preserved)
    assert.equal(preserved.title, 'Legacy v1 work')

    const chiefObjects = kernel.store.all<{ type: string; name: string }>(
      "SELECT type, name FROM sqlite_master WHERE LOWER(name) LIKE '%chief%'",
    )
    assert.deepEqual(chiefObjects, [])
  })

  it('migrates seeded v2 DB containing chief_* rows, FTS5 table & triggers cleanly to v3 with 0 chief_* objects remaining', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    const v2 = new DatabaseSync(dbPath)
    v2.exec('PRAGMA foreign_keys = ON;')
    v2.exec('PRAGMA journal_mode = WAL;')
    v2.exec(SCHEMA_V1_SQL)
    v2.exec(LEGACY_V2_SEED_SQL)
    v2.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(
      '2026-12-01T00:00:00.000Z',
    )
    v2.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)').run(
      '2026-12-10T00:00:00.000Z',
    )
    // Seed core work + artifact referenced by chief_rollovers
    v2.prepare(
      `INSERT INTO works (id, title, summary, living_spec, status, created_at, updated_at)
       VALUES ('wrk_keep_1', 'Keep core work across v2->v3', 'Core summary', '', 'active', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')`,
    ).run()
    v2.prepare(
      `INSERT INTO artifacts (id, work_id, kind, title, content_hash, l1_summary, created_at)
       VALUES ('art_keep_1', 'wrk_keep_1', 'digest', 'Rollover digest', '${'a'.repeat(64)}', 'Kept artifact', '2026-12-10T00:00:00.000Z')`,
    ).run()
    // Seed chief_threads, chief_messages (fires FTS5 insert trigger), and chief_rollovers
    v2.prepare(
      `INSERT INTO chief_threads (id, active_session_id, created_at, updated_at)
       VALUES ('main', 'sess_legacy_chief', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')`,
    ).run()
    v2.prepare(
      `INSERT INTO chief_messages (id, thread_id, kind, role, content_md, created_at)
       VALUES ('cmsg_0001', 'main', 'user', 'user', 'Legacy chief message triggering FTS5 index', '2026-12-10T00:01:00.000Z')`,
    ).run()
    v2.prepare(
      `INSERT INTO chief_rollovers (id, thread_id, to_session_id, reason, summary_artifact_id, created_at)
       VALUES ('cro_0001', 'main', 'sess_legacy_chief_2', 'watermark', 'art_keep_1', '2026-12-10T00:02:00.000Z')`,
    ).run()
    v2.close()

    const kernel1 = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-26T01:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })

    assert.equal(kernel1.getSchemaVersion(), 5)
    const versions = kernel1.store
      .all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
      .map((r) => Number(r.version))
    assert.deepEqual(versions, [1, 2, 3, 4, 5])

    // Zero chief_* objects anywhere in sqlite_master (tables, triggers, indexes, FTS5 shadows)
    const chiefObjects = kernel1.store.all<{ type: string; name: string }>(
      "SELECT type, name FROM sqlite_master WHERE LOWER(name) LIKE '%chief%'",
    )
    assert.deepEqual(chiefObjects, [])

    // Core data survived untouched
    assert.equal(kernel1.getWork('wrk_keep_1')?.title, 'Keep core work across v2->v3')
    assert.equal(kernel1.getArtifact('art_keep_1')?.title, 'Rollover digest')

    // Sidecar tables are operational immediately after migration
    const thread = kernel1.createSidecarThread({ title: 'Post-migration quick ask' })
    assert.equal(thread.messageCount, 0)
    kernel1.close()

    // Reopening already-migrated v4 DB is idempotent
    const kernel2 = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-26T02:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel2.close())
    assert.equal(kernel2.getSchemaVersion(), 5)
    assert.equal(kernel2.listSidecarThreads().length, 1)
    assert.equal(kernel2.listSidecarThreads()[0]?.id, thread.id)
  })

  it('rejects future schema v6 DB in read-only preflight (both checkpointed and uncheckpointed WAL) without mutating disk', (t) => {
    const cleanup = createLifoCleanup(t)

    // Case 1: Checkpointed WAL-mode DB at MAX(version) = 6
    const dataDir1 = createTempDir(cleanup)
    const dbPath1 = join(dataDir1, 'ledger.sqlite')
    const seed1 = new DatabaseSync(dbPath1)
    seed1.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (6, '2030-01-01T00:00:00.000Z');
    `)
    seed1.close()

    assert.deepEqual(readdirSync(dataDir1), ['ledger.sqlite'])
    const beforeMtimeMs = statSync(dbPath1).mtimeMs

    assert.throws(
      () => new WorkStore({ dataDir: dataDir1, clock: createTestClock() }),
      (error: unknown) => {
        assert.ok(error instanceof WorkKernelError)
        assert.equal(error.code, 'ERR_SCHEMA_TOO_NEW')
        return true
      },
    )

    assert.deepEqual(readdirSync(dataDir1), ['ledger.sqlite'])
    assert.equal(existsSync(`${dbPath1}-wal`), false)
    assert.equal(existsSync(`${dbPath1}-shm`), false)
    assert.equal(statSync(dbPath1).mtimeMs, beforeMtimeMs)

    // Case 2: Main DB at v5 with uncheckpointed v6 residing in active non-empty -wal
    const dataDir2 = createTempDir(cleanup)
    const dbPath2 = join(dataDir2, 'ledger.sqlite')
    const writer = new DatabaseSync(dbPath2)
    cleanup.add(() => writer.close())
    writer.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (5, '2026-12-26T00:00:00.000Z');
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO schema_migrations (version, applied_at) VALUES (6, '2030-01-01T00:00:00.000Z');
    `)
    assert.ok(existsSync(`${dbPath2}-wal`) && statSync(`${dbPath2}-wal`).size > 0)

    assert.throws(
      () => new WorkStore({ dataDir: dataDir2, clock: createTestClock() }),
      (error: unknown) => error instanceof WorkKernelError && error.code === 'ERR_SCHEMA_TOO_NEW',
    )
  })

  it('enforces 30-thread FIFO eviction on unpromoted threads while preserving promoted threads and cascading deletes', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-26T00:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(MAX_UNPROMOTED_SIDECAR_THREADS, 30)

    // Create 30 threads with distinct timestamps and 1 message each
    const initialIds: SidecarThreadId[] = []
    for (let i = 1; i <= 30; i += 1) {
      clock.advanceMs(1_000)
      const thread = kernel.createSidecarThread({
        title: `Sidecar thread #${i}`,
        modelLabel: 'fast-local',
        viewport: { activeFile: `src/file-${i}.ts` },
      })
      kernel.appendSidecarMessage({
        threadId: thread.id,
        role: 'user',
        contentMd: `Question for thread #${i}`,
      })
      initialIds.push(thread.id)
    }

    assert.equal(kernel.listSidecarThreads().length, 30)

    // Promote the 2 oldest threads (#1 and #2) so they MUST survive subsequent FIFO eviction
    clock.advanceMs(1_000)
    const promo1 = kernel.promoteSidecarToWork({ threadId: initialIds[0]! })
    clock.advanceMs(1_000)
    const promo2 = kernel.promoteSidecarToWork({ threadId: initialIds[1]! })
    assert.equal(promo1.thread.promotedWorkId, promo1.work.id)
    assert.equal(promo2.thread.promotedWorkId, promo2.work.id)

    // Create 5 more unpromoted threads -> total unpromoted created = 28 + 5 = 33 -> 3 oldest unpromoted (#3, #4, #5) evicted
    const newerIds: SidecarThreadId[] = []
    for (let i = 31; i <= 35; i += 1) {
      clock.advanceMs(1_000)
      const thread = kernel.createSidecarThread({ title: `Sidecar thread #${i}` })
      kernel.appendSidecarMessage({
        threadId: thread.id,
        role: 'user',
        contentMd: `Question for thread #${i}`,
      })
      newerIds.push(thread.id)
    }

    const allThreads = kernel.listSidecarThreads()
    const unpromotedThreads = kernel.listSidecarThreads({ includePromoted: false })
    assert.equal(unpromotedThreads.length, 30)
    assert.equal(allThreads.length, 32) // 30 unpromoted + 2 promoted

    // Promoted #1 and #2 are intact
    assert.ok(kernel.getSidecarThread(initialIds[0]!))
    assert.ok(kernel.getSidecarThread(initialIds[1]!))

    // Oldest 3 unpromoted (#3, #4, #5) were evicted AND their messages were cascade-deleted
    for (const evictedId of [initialIds[2]!, initialIds[3]!, initialIds[4]!]) {
      assert.equal(kernel.getSidecarThread(evictedId), null)
      const remainingMsgs = kernel.store.get<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM sidecar_messages WHERE thread_id = ?',
        [evictedId],
      )
      assert.equal(Number(remainingMsgs?.cnt ?? 0), 0)
    }

    // Thread #6 (oldest surviving unpromoted) and #35 (newest) are present
    assert.ok(kernel.getSidecarThread(initialIds[5]!))
    assert.ok(kernel.getSidecarThread(newerIds[4]!))

    // Explicit deleteSidecarThread removes thread and cascades messages
    const targetDelete = newerIds[0]!
    assert.equal(kernel.deleteSidecarThread(targetDelete), true)
    assert.equal(kernel.deleteSidecarThread(targetDelete), false)
    assert.equal(kernel.getSidecarThread(targetDelete), null)
    const deletedMsgs = kernel.store.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM sidecar_messages WHERE thread_id = ?',
      [targetDelete],
    )
    assert.equal(Number(deletedMsgs?.cnt ?? 0), 0)
  })

  it('never self-evicts a newly created 31st unpromoted thread on backward clock step or same-ms burst', (t) => {
    const cleanup = createLifoCleanup(t)

    // Case 1: Backward NTP clock step — 31st thread has older created_at/updated_at than all 30 existing threads
    const dataDirClockStep = createTempDir(cleanup)
    const clock = createTestClock('2026-12-26T10:00:00.000Z')
    const kernelClockStep = createWorkKernel({
      dataDir: dataDirClockStep,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernelClockStep.close())

    const firstThirtyIds: SidecarThreadId[] = []
    for (let i = 1; i <= 30; i += 1) {
      clock.advanceMs(1_000)
      const thread = kernelClockStep.createSidecarThread({ title: `Clock thread #${i}` })
      firstThirtyIds.push(thread.id)
    }
    assert.equal(kernelClockStep.listSidecarThreads({ includePromoted: false }).length, 30)

    // Step clock backwards so thread #31 has an older timestamp than every existing row
    clock.setIso('2026-12-26T09:00:00.000Z')
    const backstepped = kernelClockStep.createSidecarThread({ title: 'Backstepped thread #31' })
    assert.ok(backstepped)
    assert.equal(backstepped.title, 'Backstepped thread #31')
    assert.equal(backstepped.createdAt, '2026-12-26T09:00:00.000Z')
    assert.equal(backstepped.updatedAt, '2026-12-26T09:00:00.000Z')
    assert.ok(kernelClockStep.getSidecarThread(backstepped.id))

    const survivingAfterBackstep = kernelClockStep.listSidecarThreads({ includePromoted: false })
    assert.equal(survivingAfterBackstep.length, 30)
    assert.ok(survivingAfterBackstep.some((row) => row.id === backstepped.id))
    assert.equal(kernelClockStep.getSidecarThread(firstThirtyIds[0]!), null)
    assert.ok(kernelClockStep.getSidecarThread(firstThirtyIds[1]!))

    // Case 2: Same-ms burst where newly generated ID sorts lexicographically before all 30 existing IDs
    const dataDirBurst = createTempDir(cleanup)
    const fixedClock = createTestClock('2026-12-26T12:00:00.000Z')
    let burstSeq = 0
    const burstKernel = createWorkKernel({
      dataDir: dataDirBurst,
      clock: fixedClock,
      idGen: {
        next(prefix) {
          burstSeq += 1
          if (prefix === 'sct' && burstSeq === 31) {
            return 'sct_0000_0031'
          }
          return `${prefix}_zzzz_${String(burstSeq).padStart(4, '0')}`
        },
      },
    })
    cleanup.add(() => burstKernel.close())

    const burstIds: SidecarThreadId[] = []
    for (let i = 1; i <= 30; i += 1) {
      const thread = burstKernel.createSidecarThread({ title: `Same-ms thread #${i}` })
      burstIds.push(thread.id)
    }
    assert.equal(burstKernel.listSidecarThreads({ includePromoted: false }).length, 30)

    const burst31 = burstKernel.createSidecarThread({ title: 'Same-ms thread #31 (smaller id)' })
    assert.ok(burst31)
    assert.equal(burst31.id, 'sct_0000_0031')
    assert.ok(burstKernel.getSidecarThread(burst31.id))

    const survivingAfterBurst = burstKernel.listSidecarThreads({ includePromoted: false })
    assert.equal(survivingAfterBurst.length, 30)
    assert.ok(survivingAfterBurst.some((row) => row.id === burst31.id))
    assert.equal(burstKernel.getSidecarThread(burstIds[0]!), null)
    assert.ok(burstKernel.getSidecarThread(burstIds[1]!))
  })

  it('prunes oldest messages beyond 60 per thread, maintains exact message_count parity, and supports content updates', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-26T04:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(MAX_SIDECAR_MESSAGES_PER_THREAD, 60)

    const thread = kernel.createSidecarThread({
      title: 'Long sidecar conversation',
      modelLabel: 'engine_reuse',
    })
    assert.equal(thread.messageCount, 0)

    const insertedIds: SidecarMessageId[] = []
    for (let i = 1; i <= 75; i += 1) {
      clock.advanceMs(100)
      const msg = kernel.appendSidecarMessage({
        threadId: thread.id,
        role: i % 2 === 1 ? 'user' : 'assistant',
        contentMd: `Message #${i}`,
        meta: { turnIndex: i },
      })
      insertedIds.push(msg.id)
    }

    const loaded = kernel.getSidecarThread(thread.id)
    assert.ok(loaded)
    assert.equal(loaded.messages.length, 60)
    assert.equal(loaded.thread.messageCount, 60)
    assert.equal(loaded.thread.messageCount, loaded.messages.length)
    assert.equal(loaded.messages[0]?.contentMd, 'Message #16')
    assert.equal(loaded.messages[59]?.contentMd, 'Message #75')
    assert.equal(loaded.messages[0]?.id, insertedIds[15])
    assert.equal(loaded.messages[59]?.id, insertedIds[74])

    // Strict ascending seq ordering
    for (let i = 1; i < loaded.messages.length; i += 1) {
      assert.ok(loaded.messages[i]!.seq > loaded.messages[i - 1]!.seq)
    }

    // updateSidecarMessageContent supports both (id, content, opts) and (id, { contentMd, meta })
    const lastId = loaded.messages[59]!.id
    const prevUpdatedAt = loaded.thread.updatedAt
    clock.advanceMs(5_000)
    const updated1 = kernel.updateSidecarMessageContent(lastId, 'Streamed final answer v1', {
      meta: { turnIndex: 75, finishReason: 'stop' },
    })
    assert.equal(updated1.contentMd, 'Streamed final answer v1')
    assert.deepEqual(updated1.meta, { turnIndex: 75, finishReason: 'stop' })

    const afterUpdate1 = kernel.getSidecarThread(thread.id)!
    assert.equal(afterUpdate1.thread.messageCount, 60)
    assert.ok(afterUpdate1.thread.updatedAt > prevUpdatedAt)

    clock.advanceMs(1_000)
    const updated2 = kernel.updateSidecarMessageContent(lastId, {
      contentMd: 'Streamed final answer v2',
    })
    assert.equal(updated2.contentMd, 'Streamed final answer v2')
    assert.deepEqual(updated2.meta, { turnIndex: 75, finishReason: 'stop' })

    // Validation & not-found checks
    assert.throws(
      () => kernel.createSidecarThread({ title: '   ' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.throws(
      () =>
        kernel.appendSidecarMessage({
          threadId: 'sct_missing' as SidecarThreadId,
          role: 'user',
          contentMd: 'hello',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
    )
    assert.throws(
      () =>
        kernel.appendSidecarMessage({
          threadId: thread.id,
          role: 'system' as 'user',
          contentMd: 'invalid role',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.throws(
      () => kernel.updateSidecarMessageContent('scm_missing' as SidecarMessageId, 'nope'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
    )
  })

  it('promotes a sidecar thread to Work + CAS note Artifact atomically and rolls back completely on failure', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-26T06:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const thread = kernel.createSidecarThread({
      title: 'Investigate SSE reconnect jitter',
      modelLabel: 'gpt-4o-mini',
      viewport: { workspace: '/repo/metis', activeFile: 'packages/client-core/src/sse.ts' },
    })
    kernel.appendSidecarMessage({
      threadId: thread.id,
      role: 'user',
      contentMd: 'Why does SSE reconnect fire twice on wake?',
    })
    kernel.appendSidecarMessage({
      threadId: thread.id,
      role: 'assistant',
      contentMd: 'Because both visibilitychange and online handlers schedule a reconnect timer.',
    })

    // 1. Pre-check failure (missing workspaceMountId) leaves zero partial rows
    assert.throws(
      () =>
        kernel.promoteSidecarToWork({
          threadId: thread.id,
          workspaceMountId: 'mnt_nonexistent' as MountId,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
    )
    assert.equal(kernel.listWorks().length, 0)
    assert.equal(kernel.listArtifacts().length, 0)
    assert.equal(kernel.getSidecarThread(thread.id)?.thread.promotedWorkId, null)

    // 2. Mid-transaction SQL failure on sidecar_threads UPDATE rolls back Work, Artifact, and Events atomically
    kernel.store.exec(`
      CREATE TRIGGER trg_test_abort_sidecar_promote
      BEFORE UPDATE OF promoted_work_id ON sidecar_threads
      BEGIN
        SELECT RAISE(ABORT, 'simulated promote failure');
      END;
    `)
    assert.throws(
      () =>
        kernel.promoteSidecarToWork({
          threadId: thread.id,
          projectKey: 'metis',
        }),
      /simulated promote failure/,
    )
    kernel.store.exec('DROP TRIGGER trg_test_abort_sidecar_promote;')

    assert.equal(kernel.listWorks().length, 0)
    assert.equal(kernel.listArtifacts().length, 0)
    assert.equal(kernel.listEvents({ type: 'sidecar.promoted' }).length, 0)
    assert.equal(kernel.getSidecarThread(thread.id)?.thread.promotedWorkId, null)

    // 3. Clean atomic promotion succeeds
    clock.advanceMs(2_000)
    const promoted = kernel.promoteSidecarToWork({
      threadId: thread.id,
      projectKey: 'metis',
      acceptance: ['Debounce visibilitychange and online reconnect triggers'],
      actor: 'human:owner',
    })

    assert.equal(promoted.work.title, 'Investigate SSE reconnect jitter')
    assert.equal(promoted.work.status, 'shaping')
    assert.equal(promoted.work.projectKey, 'metis')
    assert.deepEqual(promoted.work.acceptance, [
      'Debounce visibilitychange and online reconnect triggers',
    ])
    assert.equal(promoted.work.traits.promotedFromSidecarThreadId, thread.id)

    assert.equal(promoted.artifact.workId, promoted.work.id)
    assert.equal(promoted.artifact.kind, 'note')
    const casContent = kernel.readArtifactContent(promoted.artifact.id)
    assert.ok(casContent)
    assert.ok(casContent.content.includes('Investigate SSE reconnect jitter'))
    assert.ok(casContent.content.includes('Why does SSE reconnect fire twice on wake?'))
    assert.ok(
      casContent.content.includes(
        'Because both visibilitychange and online handlers schedule a reconnect timer.',
      ),
    )

    assert.equal(promoted.thread.promotedWorkId, promoted.work.id)
    assert.equal(kernel.getSidecarThread(thread.id)?.thread.promotedWorkId, promoted.work.id)

    const promoEvents = kernel.listEvents({ type: 'sidecar.promoted' })
    assert.equal(promoEvents.length, 1)
    assert.equal(promoEvents[0]?.workId, promoted.work.id)
    assert.equal(promoEvents[0]?.payload.threadId, thread.id)
    assert.equal(promoEvents[0]?.payload.artifactId, promoted.artifact.id)

    // 4. Re-promoting an already promoted thread fails with ERR_CONFLICT (zero duplicates)
    assert.throws(
      () => kernel.promoteSidecarToWork({ threadId: thread.id }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
    )
    assert.equal(kernel.listWorks().length, 1)
    assert.equal(kernel.listArtifacts({ workId: promoted.work.id }).length, 1)

    // 5. ON DELETE SET NULL clears promoted_work_id if the work is deleted
    kernel.store.run('DELETE FROM works WHERE id = ?', [promoted.work.id])
    assert.equal(kernel.getSidecarThread(thread.id)?.thread.promotedWorkId, null)
  })
})
