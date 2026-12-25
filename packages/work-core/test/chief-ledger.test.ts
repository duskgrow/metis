import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
  DEFAULT_CHIEF_THREAD_ID,
  MAX_CHIEF_MEMORY_DECISIONS,
  MAX_CHIEF_MEMORY_DIGEST_BYTES,
  MAX_CHIEF_MEMORY_OPEN_THREADS,
  MAX_CHIEF_MEMORY_PREFERENCES,
  MAX_CHIEF_MEMORY_SNAPSHOT_BYTES,
  normalizeChiefMemorySnapshot,
  SCHEMA_V1_SQL,
  SCHEMA_VERSION,
  WorkKernelError,
  WorkStore,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Chief Ledger: Schema v2, v1->v2 migration, timeline, recall, memory cap & rollover', () => {
  it('initializes fresh schema v2 with chief tables, FTS5 virtual table, triggers, and zero spurious migration events', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(SCHEMA_VERSION, 2)
    assert.equal(kernel.getSchemaVersion(), 2)

    const versions = kernel.store
      .all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
      .map((r) => Number(r.version))
    assert.deepEqual(versions, [1, 2])

    const tables = kernel.store
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC",
      )
      .map((r) => r.name)
    for (const required of [
      'chief_threads',
      'chief_messages',
      'chief_messages_fts',
      'chief_rollovers',
    ]) {
      assert.ok(tables.includes(required), `Missing v2 table: ${required}`)
    }

    const triggers = kernel.store
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name ASC",
      )
      .map((r) => r.name)
    for (const required of [
      'trg_chief_messages_fts_ai',
      'trg_chief_messages_fts_ad',
      'trg_chief_messages_fts_au',
    ]) {
      assert.ok(triggers.includes(required), `Missing v2 trigger: ${required}`)
    }

    assert.equal(kernel.getChiefThread(), null)
    assert.equal(kernel.listEvents({ type: 'chief.migrated_from_coordinators' }).length, 0)

    const main1 = kernel.getOrCreateChiefThread()
    const main2 = kernel.getOrCreateChiefThread(DEFAULT_CHIEF_THREAD_ID)
    assert.equal(main1.id, 'main')
    assert.equal(main2.id, 'main')
    assert.equal(main1.revision, 1)
    assert.equal(main1.rolloverCount, 0)
    assert.equal(main1.contextWatermark, 0)
    assert.deepEqual(main1.memorySnapshot, {
      schemaVersion: 1,
      userPreferences: [],
      activeDecisions: [],
      openThreads: [],
      recentRolloverDigest: '',
    })
  })

  it('rejects future schema v3 DB in read-only preflight without creating -wal/-shm or mutating file', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    const seed = new DatabaseSync(dbPath)
    seed.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (3, '2030-01-01T00:00:00.000Z');
    `)
    seed.close()

    assert.deepEqual(readdirSync(dataDir), ['ledger.sqlite'])
    const beforeMtimeMs = statSync(dbPath).mtimeMs

    assert.throws(
      () => new WorkStore({ dataDir, clock: createTestClock() }),
      (error: unknown) => {
        assert.ok(error instanceof WorkKernelError)
        assert.equal(error.code, 'ERR_SCHEMA_TOO_NEW')
        return true
      },
    )

    assert.deepEqual(readdirSync(dataDir), ['ledger.sqlite'])
    assert.equal(existsSync(`${dbPath}-wal`), false)
    assert.equal(existsSync(`${dbPath}-shm`), false)
    assert.equal(statSync(dbPath).mtimeMs, beforeMtimeMs)
  })

  it('migrates legacy v1 parked coordinator rows to chief_threads(main) with zero data loss and idempotency', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    // Seed an authentic schema v1 WAL-mode database with legacy coordinator runs and history
    const v1 = new DatabaseSync(dbPath)
    v1.exec('PRAGMA journal_mode = WAL;')
    v1.exec(SCHEMA_V1_SQL)
    v1.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(
      '2026-12-01T00:00:00.000Z',
    )
    const insertRun = v1.prepare(
      `INSERT INTO runs (
        id, work_id, kind, executor_id, status,
        inputs_delivered, inputs_read, spawns_used, context_watermark,
        summary, started_at, ended_at
      ) VALUES (?, NULL, 'router', ?, ?, 0, 0, 0, 0.0, ?, ?, ?)`,
    )
    insertRun.run('run_g_old', 'global', 'parked', 'sess_global_old', '2026-12-01T01:00:00.000Z', null)
    insertRun.run('run_g_new', 'global', 'parked', 'sess_global_new', '2026-12-05T02:00:00.000Z', null)
    insertRun.run(
      'run_ws_a_old',
      'workspace:/repo/alpha',
      'parked',
      'sess_alpha_old',
      '2026-12-02T01:00:00.000Z',
      null,
    )
    insertRun.run(
      'run_ws_a_new',
      'workspace:/repo/alpha',
      'parked',
      'sess_alpha_new',
      '2026-12-06T03:00:00.000Z',
      null,
    )
    insertRun.run(
      'run_ws_b',
      'workspace:/repo/beta',
      'parked',
      'sess_beta',
      '2026-12-04T04:00:00.000Z',
      null,
    )
    insertRun.run(
      'run_non_coord',
      'custom_router',
      'parked',
      'keep_parked',
      '2026-12-04T05:00:00.000Z',
      null,
    )
    insertRun.run(
      'run_prev_rot',
      'global',
      'rotated',
      'sess_already_rotated',
      '2026-11-01T00:00:00.000Z',
      '2026-11-15T00:00:00.000Z',
    )
    v1.prepare(
      `INSERT INTO events (id, ts, work_id, run_id, actor, type, payload_json)
       VALUES (?, ?, NULL, ?, 'human', 'coordinator.updated', ?)`,
    ).run(
      'evt_legacy_1',
      '2026-12-05T02:00:00.000Z',
      'run_g_new',
      JSON.stringify({ scopeKey: 'global', sessionId: 'sess_global_new' }),
    )
    v1.close()

    const migrationClock = createTestClock('2026-12-20T08:00:00.000Z')
    const kernel1 = createWorkKernel({
      dataDir,
      clock: migrationClock,
      idGen: createSequentialIdGen(),
    })

    assert.equal(kernel1.getSchemaVersion(), 2)
    const thread = kernel1.getChiefThread('main')
    assert.ok(thread)
    assert.equal(thread.activeSessionId, 'sess_global_new')
    assert.deepEqual(thread.memorySnapshot.legacyCoordinatorRefs, {
      'workspace:/repo/alpha': 'sess_alpha_new',
      'workspace:/repo/beta': 'sess_beta',
    })
    assert.equal(thread.memoryUpdatedAt, '2026-12-20T08:00:00.000Z')

    // All matched parked coordinator rows are rotated while preserving summary & history
    for (const [id, expectedSummary] of [
      ['run_g_old', 'sess_global_old'],
      ['run_g_new', 'sess_global_new'],
      ['run_ws_a_old', 'sess_alpha_old'],
      ['run_ws_a_new', 'sess_alpha_new'],
      ['run_ws_b', 'sess_beta'],
    ] as const) {
      const row = kernel1.store.get<{ status: string; ended_at: string | null; summary: string }>(
        'SELECT status, ended_at, summary FROM runs WHERE id = ?',
        [id],
      )
      assert.equal(row?.status, 'rotated', `Expected ${id} to be rotated`)
      assert.equal(row?.ended_at, '2026-12-20T08:00:00.000Z')
      assert.equal(row?.summary, expectedSummary)
    }

    // Non-coordinator router run remains parked; already-rotated row keeps its original ended_at
    assert.equal(
      kernel1.store.get<{ status: string }>('SELECT status FROM runs WHERE id = ?', [
        'run_non_coord',
      ])?.status,
      'parked',
    )
    assert.equal(
      kernel1.store.get<{ ended_at: string }>('SELECT ended_at FROM runs WHERE id = ?', [
        'run_prev_rot',
      ])?.ended_at,
      '2026-11-15T00:00:00.000Z',
    )

    // Legacy events preserved + single immutable migration event appended
    assert.equal(kernel1.listEvents({ type: 'coordinator.updated' }).length, 1)
    const migrationEvents = kernel1.listEvents({ type: 'chief.migrated_from_coordinators' })
    assert.equal(migrationEvents.length, 1)
    assert.equal(migrationEvents[0]?.runId, 'run_g_new')
    assert.equal(migrationEvents[0]?.payload.migratedCount, 5)
    assert.equal(migrationEvents[0]?.payload.activeSessionId, 'sess_global_new')
    assert.deepEqual(migrationEvents[0]?.payload.legacyCoordinatorRefs, {
      'workspace:/repo/alpha': 'sess_alpha_new',
      'workspace:/repo/beta': 'sess_beta',
    })

    // Legacy coordinator APIs remain operational on v2
    const legacySet = kernel1.setCoordinatorSession('global', 'sess_compat_check')
    assert.equal(legacySet.sessionId, 'sess_compat_check')
    assert.equal(kernel1.getCoordinatorSession('global')?.sessionId, 'sess_compat_check')
    assert.equal(kernel1.listCoordinatorSessions().length, 1)

    kernel1.close()

    // Reopening already-migrated v2 DB is strictly idempotent
    const kernel2 = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-21T00:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel2.close())

    assert.equal(kernel2.getSchemaVersion(), 2)
    assert.equal(kernel2.listEvents({ type: 'chief.migrated_from_coordinators' }).length, 1)
    assert.equal(kernel2.getChiefThread('main')?.activeSessionId, 'sess_global_new')
  })

  it('supports chief thread updates with optimistic revision checks and validation', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-20T00:00:00.000Z')
    const kernel = createWorkKernel({ dataDir, clock, idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())

    assert.throws(
      () => kernel.updateChiefThread('missing', { activeEngine: 'dsh' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
    )

    const created = kernel.getOrCreateChiefThread()
    clock.advanceMs(5_000)
    const updated = kernel.updateChiefThread(created.id, {
      activeSessionId: 'sess_1',
      activeEngine: 'dsh',
      activeProvider: 'deepseek',
      activeModel: 'deepseek-reasoner',
      activeEffort: 'high',
      contextWatermark: 0.42,
      lastWorkEventSeq: 7,
      lastWsCatalogHash: 'abc123',
      expectedRevision: 1,
    })

    assert.equal(updated.revision, 2)
    assert.equal(updated.activeSessionId, 'sess_1')
    assert.equal(updated.activeEngine, 'dsh')
    assert.equal(updated.activeProvider, 'deepseek')
    assert.equal(updated.activeModel, 'deepseek-reasoner')
    assert.equal(updated.activeEffort, 'high')
    assert.equal(updated.contextWatermark, 0.42)
    assert.equal(updated.lastWorkEventSeq, 7)
    assert.equal(updated.lastWsCatalogHash, 'abc123')

    assert.throws(
      () => kernel.updateChiefThread(created.id, { contextWatermark: 0.5, expectedRevision: 1 }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
    )
    assert.throws(
      () => kernel.updateChiefThread(created.id, { contextWatermark: 1.5 }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.throws(
      () => kernel.updateChiefThread(created.id, { contextWatermark: -0.1 }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
  })

  it('appends, deduplicates by turn, updates, and paginates chief messages in ascending seq order', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-20T01:00:00.000Z')
    const kernel = createWorkKernel({ dataDir, clock, idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())

    const m1 = kernel.appendChiefMessage({
      kind: 'user',
      role: 'user',
      turnId: 'turn_1',
      contentMd: 'First message',
      dedupeByTurn: true,
    })
    assert.ok(m1.id.startsWith('cmsg_'))

    // Idempotent duplicate on same (threadId, turnId, kind, role)
    const m1Dup = kernel.appendChiefMessage({
      kind: 'user',
      role: 'user',
      turnId: 'turn_1',
      contentMd: 'Duplicate should be ignored',
      dedupeByTurn: true,
    })
    assert.equal(m1Dup.id, m1.id)
    assert.equal(m1Dup.seq, m1.seq)
    assert.equal(m1Dup.contentMd, 'First message')

    // Different kind/role on same turnId is allowed
    const m2 = kernel.appendChiefMessage({
      kind: 'assistant',
      role: 'assistant',
      turnId: 'turn_1',
      contentMd: 'Assistant reply for turn 1',
      dedupeByTurn: true,
    })
    const m3 = kernel.appendChiefMessage({
      kind: 'system_notice',
      role: 'system',
      contentMd: 'Notice 3',
    })
    const m4 = kernel.appendChiefMessage({
      kind: 'work_card',
      role: 'assistant',
      contentMd: 'Work card 4',
      blocks: [{ type: 'work', workId: 'wrk_0001' }],
    })
    const m5 = kernel.appendChiefMessage({
      kind: 'assistant',
      role: 'assistant',
      turnId: 'turn_1',
      contentMd: 'Extra non-deduped assistant note',
      dedupeByTurn: false,
    })

    const m2Updated = kernel.updateChiefMessage(m2.id, {
      contentMd: 'Updated assistant reply for turn 1',
      meta: { edited: true },
    })
    assert.equal(m2Updated.contentMd, 'Updated assistant reply for turn 1')
    assert.deepEqual(m2Updated.meta, { edited: true })

    // Tail page (latest 2)
    const tail = kernel.listChiefMessages({ limit: 2 })
    assert.deepEqual(
      tail.messages.map((m) => m.seq),
      [m4.seq, m5.seq],
    )
    assert.equal(tail.hasMoreBefore, true)
    assert.equal(tail.latestSeq, m5.seq)

    // Scroll older (before m4.seq)
    const prev = kernel.listChiefMessages({ beforeSeq: m4.seq, limit: 2 })
    assert.deepEqual(
      prev.messages.map((m) => m.seq),
      [m2.seq, m3.seq],
    )
    assert.equal(prev.hasMoreBefore, true)
    assert.equal(prev.latestSeq, m5.seq)

    // Oldest page
    const oldest = kernel.listChiefMessages({ beforeSeq: m2.seq, limit: 2 })
    assert.deepEqual(
      oldest.messages.map((m) => m.seq),
      [m1.seq],
    )
    assert.equal(oldest.hasMoreBefore, false)

    // Catch-up forward (after m3.seq)
    const forward = kernel.listChiefMessages({ afterSeq: m3.seq, limit: 10 })
    assert.deepEqual(
      forward.messages.map((m) => m.seq),
      [m4.seq, m5.seq],
    )
    assert.equal(forward.hasMoreBefore, true)
    assert.equal(forward.latestSeq, m5.seq)

    // Forward from 0 returns all messages without hasMoreBefore
    const fromStart = kernel.listChiefMessages({ afterSeq: 0, limit: 10 })
    assert.equal(fromStart.messages.length, 5)
    assert.equal(fromStart.hasMoreBefore, false)

    assert.throws(
      () => kernel.updateChiefMessage('cmsg_nonexistent', { contentMd: 'nope' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
    )
  })

  it('recalls chief messages via escaped LIKE for 1-2 char CJK tokens and FTS5 trigram for >=3 char tokens, staying synced on update/delete', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const mMem = kernel.appendChiefMessage({
      kind: 'assistant',
      role: 'assistant',
      contentMd: '优化记忆曲线与长期上下文回滚策略，进度 100%_完成',
    })
    const mLock = kernel.appendChiefMessage({
      kind: 'system_notice',
      role: 'system',
      contentMd: 'SQLite 锁竞争已通过 BEGIN IMMEDIATE 缓解',
      meta: { topic: 'concurrency_rollover' },
    })
    const mOtherThread = kernel.appendChiefMessage({
      threadId: 'secondary',
      kind: 'assistant',
      role: 'assistant',
      contentMd: 'secondary 线程的记忆曲线测试消息',
    })

    // 2-char Chinese -> parameterized LIKE fallback
    const memHits = kernel.recallChiefMessages({ query: '记忆' })
    assert.equal(memHits.length, 1)
    assert.equal(memHits[0]?.message.id, mMem.id)
    assert.equal(memHits[0]?.matchedVia, 'like')

    // 1-char Chinese -> parameterized LIKE fallback
    const lockHits = kernel.recallChiefMessages({ query: '锁' })
    assert.equal(lockHits.length, 1)
    assert.equal(lockHits[0]?.message.id, mLock.id)
    assert.equal(lockHits[0]?.matchedVia, 'like')

    // Literal wildcard escaping (% and _)
    const wildcardHits = kernel.recallChiefMessages({ query: '100%_完' })
    assert.equal(wildcardHits.length, 1)
    assert.equal(wildcardHits[0]?.message.id, mMem.id)
    assert.equal(kernel.recallChiefMessages({ query: '%%%' }).length, 0)

    // >=3-char Chinese -> FTS5 trigram
    const ftsCjk = kernel.recallChiefMessages({ query: '记忆曲线' })
    assert.equal(ftsCjk.length, 1)
    assert.equal(ftsCjk[0]?.message.id, mMem.id)
    assert.equal(ftsCjk[0]?.matchedVia, 'fts5')

    // >=3-char ASCII token in meta_json -> FTS5 trigram
    const ftsMeta = kernel.recallChiefMessages({ query: 'rollover' })
    assert.equal(ftsMeta.length, 1)
    assert.equal(ftsMeta[0]?.message.id, mLock.id)
    assert.equal(ftsMeta[0]?.matchedVia, 'fts5')

    // Thread isolation + kind/role filter
    const secondaryHits = kernel.recallChiefMessages({ threadId: 'secondary', query: '记忆曲线' })
    assert.equal(secondaryHits.length, 1)
    assert.equal(secondaryHits[0]?.message.id, mOtherThread.id)
    assert.equal(
      kernel.recallChiefMessages({ query: '记忆曲线', kinds: ['system_notice'] }).length,
      0,
    )
    assert.equal(kernel.recallChiefMessages({ query: '锁', roles: ['user'] }).length, 0)

    // Update trigger sync: old term gone, new term searchable via FTS5
    kernel.updateChiefMessage(mMem.id, { contentMd: '全新索引关键词校验通过' })
    assert.equal(kernel.recallChiefMessages({ query: '记忆曲线' }).length, 0)
    const updatedHits = kernel.recallChiefMessages({ query: '索引关键词' })
    assert.equal(updatedHits.length, 1)
    assert.equal(updatedHits[0]?.message.id, mMem.id)
    assert.equal(updatedHits[0]?.matchedVia, 'fts5')

    // Delete trigger sync
    kernel.store.run('DELETE FROM chief_messages WHERE id = ?', [mMem.id])
    assert.equal(kernel.recallChiefMessages({ query: '索引关键词' }).length, 0)
  })

  it('enforces 2560 B UTF-8 cap and field limits in normalizeChiefMemorySnapshot without corrupting CJK', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.deepEqual(normalizeChiefMemorySnapshot(null), {
      schemaVersion: 1,
      userPreferences: [],
      activeDecisions: [],
      openThreads: [],
      recentRolloverDigest: '',
    })

    const oversized = normalizeChiefMemorySnapshot({
      schemaVersion: 1,
      userPreferences: Array.from({ length: 16 }, (_, i) => `偏好_${i + 1}_简洁直接`),
      activeDecisions: Array.from({ length: 18 }, (_, i) => ({
        workId: `wrk_${i}`,
        summary: `决策_${i}_采用统一首席对话架构并保持零依赖账本内核设计方案${'长'.repeat(60)}`,
        decidedAt: '2026-12-20T00:00:00.000Z',
      })),
      openThreads: Array.from({ length: 18 }, (_, i) => ({
        topic: `待办议题_${i}_${'详'.repeat(50)}`,
        status: 'open',
      })),
      recentRolloverDigest: '回滚摘要'.repeat(400),
      legacyCoordinatorRefs: { 'workspace:/repo/a': 'sess_ws_a' },
    })

    assert.ok(oversized.userPreferences.length <= MAX_CHIEF_MEMORY_PREFERENCES)
    assert.ok(oversized.activeDecisions.length <= MAX_CHIEF_MEMORY_DECISIONS)
    assert.ok(oversized.openThreads.length <= MAX_CHIEF_MEMORY_OPEN_THREADS)
    assert.ok(
      Buffer.byteLength(oversized.recentRolloverDigest, 'utf8') <= MAX_CHIEF_MEMORY_DIGEST_BYTES,
    )
    assert.equal(oversized.recentRolloverDigest.includes('\uFFFD'), false)
    assert.ok(
      Buffer.byteLength(JSON.stringify(oversized), 'utf8') <= MAX_CHIEF_MEMORY_SNAPSHOT_BYTES,
    )

    // Field-level cap check when total stays under 2560 B
    const fieldCapped = normalizeChiefMemorySnapshot({
      schemaVersion: 1,
      userPreferences: Array.from({ length: 15 }, (_, i) => `p${i}`),
      activeDecisions: Array.from({ length: 15 }, (_, i) => ({
        summary: `d${i}`,
        decidedAt: '2026-12-20',
      })),
      openThreads: Array.from({ length: 15 }, (_, i) => ({ topic: `t${i}`, status: 'open' })),
      recentRolloverDigest: '中'.repeat(400), // 1200 UTF-8 bytes > 900 B cap
    })
    assert.equal(fieldCapped.userPreferences.length, 10)
    assert.equal(fieldCapped.activeDecisions.length, 12)
    assert.equal(fieldCapped.openThreads.length, 12)
    assert.equal(Buffer.byteLength(fieldCapped.recentRolloverDigest, 'utf8'), 900)
    assert.equal(fieldCapped.recentRolloverDigest.includes('\uFFFD'), false)

    // Persistence enforces cap automatically
    const main = kernel.getOrCreateChiefThread()
    const saved = kernel.updateChiefThread(main.id, { memorySnapshot: fieldCapped })
    assert.ok(
      Buffer.byteLength(JSON.stringify(saved.memorySnapshot), 'utf8') <=
        MAX_CHIEF_MEMORY_SNAPSHOT_BYTES,
    )
    assert.equal(saved.memorySnapshot.userPreferences.length, 10)
    assert.ok(saved.memoryUpdatedAt !== null)
  })

  it('records atomic chief rollovers, resets watermark, increments counters, emits event, and rolls back on failure', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-20T10:00:00.000Z')
    const kernel = createWorkKernel({ dataDir, clock, idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'Chief rollover summary anchor work' })).work
    const summaryArt = kernel.recordArtifact({
      workId: work.id,
      kind: 'digest',
      title: 'Rollover Digest #1',
      l1Summary: 'Compressed chief context before rollover',
    })

    const thread0 = kernel.getOrCreateChiefThread()
    kernel.updateChiefThread(thread0.id, {
      activeSessionId: 'sess_v1',
      activeEngine: 'dsh',
      activeProvider: 'deepseek',
      activeModel: 'deepseek-chat',
      activeEffort: 'medium',
      contextWatermark: 0.87,
    })
    const lastMsg = kernel.appendChiefMessage({
      kind: 'assistant',
      role: 'assistant',
      contentMd: 'Message before rollover',
    })

    const beforeFail = kernel.getChiefThread()!
    assert.throws(
      () =>
        kernel.recordChiefRollover({
          toSessionId: 'sess_should_rollback',
          reason: 'watermark',
          summaryArtifactId: 'art_missing',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
    )
    const afterFail = kernel.getChiefThread()!
    assert.equal(afterFail.activeSessionId, beforeFail.activeSessionId)
    assert.equal(afterFail.contextWatermark, 0.87)
    assert.equal(afterFail.rolloverCount, 0)
    assert.equal(afterFail.revision, beforeFail.revision)
    assert.equal(kernel.listChiefRollovers().length, 0)
    assert.equal(kernel.listEvents({ type: 'chief.rolled_over' }).length, 0)

    clock.advanceMs(10_000)
    const nextSnapshot = normalizeChiefMemorySnapshot({
      schemaVersion: 1,
      userPreferences: ['中文交流'],
      activeDecisions: [{ workId: work.id, summary: 'Adopt v2 schema', decidedAt: clock.nowIso() }],
      openThreads: [],
      recentRolloverDigest: 'Context compacted cleanly.',
    })
    const res1 = kernel.recordChiefRollover({
      toSessionId: 'sess_v2',
      toEngine: 'dsh',
      toModel: 'deepseek-reasoner',
      activeEffort: 'high',
      reason: 'watermark',
      summaryArtifactId: summaryArt.id,
      memorySnapshot: nextSnapshot,
      memoryCoveredSeq: lastMsg.seq,
    })

    assert.ok(res1.rollover.id.startsWith('cro_'))
    assert.equal(res1.rollover.fromSessionId, 'sess_v1')
    assert.equal(res1.rollover.toSessionId, 'sess_v2')
    assert.equal(res1.rollover.fromModel, 'deepseek-chat')
    assert.equal(res1.rollover.toModel, 'deepseek-reasoner')
    assert.equal(res1.rollover.watermarkAtRollover, 0.87)
    assert.equal(res1.rollover.tailMessageSeq, lastMsg.seq)
    assert.equal(res1.rollover.summaryArtifactId, summaryArt.id)

    assert.equal(res1.thread.activeSessionId, 'sess_v2')
    assert.equal(res1.thread.activeModel, 'deepseek-reasoner')
    assert.equal(res1.thread.activeEffort, 'high')
    assert.equal(res1.thread.contextWatermark, 0)
    assert.equal(res1.thread.rolloverCount, 1)
    assert.equal(res1.thread.revision, beforeFail.revision + 1)
    assert.equal(res1.thread.memoryCoveredSeq, lastMsg.seq)
    assert.deepEqual(res1.thread.memorySnapshot, nextSnapshot)

    clock.advanceMs(5_000)
    const res2 = kernel.recordChiefRollover({
      toSessionId: 'sess_v3',
      reason: 'manual',
    })
    assert.equal(res2.thread.rolloverCount, 2)
    assert.equal(res2.thread.revision, beforeFail.revision + 2)
    assert.equal(res2.rollover.fromSessionId, 'sess_v2')

    const rollovers = kernel.listChiefRollovers({ limit: 10 })
    assert.deepEqual(
      rollovers.map((r) => r.id),
      [res2.rollover.id, res1.rollover.id],
    )

    const events = kernel.listEvents({ type: 'chief.rolled_over' })
    assert.equal(events.length, 2)
    assert.equal(events[0]?.payload.rolloverId, res1.rollover.id)
    assert.equal(events[1]?.payload.rolloverId, res2.rollover.id)
  })
})
