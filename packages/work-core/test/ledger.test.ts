import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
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

describe('Ledger: SQLite WAL, read-only preflight, immutability, CAS & CJK search', () => {
  it('initializes schema v4 in WAL mode with all core + sidecar + lease tables and 2 FTS5 virtual tables', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const store = new WorkStore({ dataDir, clock })
    cleanup.add(() => store.close())

    assert.equal(SCHEMA_VERSION, 5)
    assert.equal(store.getSchemaVersion(), SCHEMA_VERSION)
    const modeRow = store.get<{ journal_mode: string }>('PRAGMA journal_mode;')
    assert.equal(modeRow?.journal_mode?.toLowerCase(), 'wal')

    const tables = store
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC",
      )
      .map((r) => r.name)

    for (const required of [
      'schema_migrations',
      'workspace_mounts',
      'execution_leases',
      'works',
      'work_edges',
      'runs',
      'artifacts',
      'events',
      'outbox',
      'subscriptions',
      'sidecar_threads',
      'sidecar_messages',
      'works_fts',
      'artifacts_fts',
    ]) {
      assert.ok(tables.includes(required), `Missing required table: ${required}`)
    }
  })

  it('rejects future schema versions in WAL-mode DB during read-only preflight without leaking -wal/-shm or mutating DB', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    // Seed a REAL WAL-mode future-schema DB and close cleanly
    const seed = new DatabaseSync(dbPath)
    seed.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (99, '2030-01-01T00:00:00.000Z');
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

    // Crucial (P0 #4): read-only ?immutable=1 preflight must leak ZERO -wal or -shm files and preserve DB mtime
    assert.deepEqual(readdirSync(dataDir), ['ledger.sqlite'])
    assert.equal(existsSync(`${dbPath}-wal`), false)
    assert.equal(existsSync(`${dbPath}-shm`), false)
    assert.equal(statSync(dbPath).mtimeMs, beforeMtimeMs)
  })

  it('detects uncheckpointed future schema versions residing in an active non-empty -wal file', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    const writer = new DatabaseSync(dbPath)
    cleanup.add(() => writer.close())
    writer.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z');
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO schema_migrations (version, applied_at) VALUES (99, '2030-01-01T00:00:00.000Z');
    `)
    assert.ok(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0)

    assert.throws(
      () => new WorkStore({ dataDir, clock: createTestClock() }),
      (error: unknown) => error instanceof WorkKernelError && error.code === 'ERR_SCHEMA_TOO_NEW',
    )
  })

  it('enforces append-only events table via SQLite BEFORE UPDATE and BEFORE DELETE triggers', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const evt = kernel.appendEvent({
      actor: 'human',
      type: 'test.recorded',
      payload: { ok: true },
    })

    assert.throws(
      () =>
        kernel.store.run('UPDATE events SET actor = ? WHERE seq = ?', ['tampered', evt.seq]),
      /append-only/i,
    )
    assert.throws(
      () => kernel.store.run('DELETE FROM events WHERE seq = ?', [evt.seq]),
      /append-only/i,
    )

    const events = kernel.listEvents({ type: 'test.recorded' })
    assert.equal(events.length, 1)
    assert.equal(events[0]?.actor, 'human')
  })

  it('supports re-entrant transactions with nested SAVEPOINT rollback isolation', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    kernel.store.transaction(() => {
      kernel.repo.createWork({ title: 'Outer committed work' })
      assert.throws(() => {
        kernel.store.transaction(() => {
          kernel.repo.createWork({ title: 'Inner rolled-back work' })
          throw new Error('force savepoint rollback')
        })
      }, /force savepoint rollback/)
    })

    const works = kernel.listWorks()
    assert.equal(works.length, 1)
    assert.equal(works[0]?.title, 'Outer committed work')
  })

  it('stores artifact blobs content-addressed by SHA-256 and supports byte-capped reads', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const created = await kernel.createWork({ title: 'CAS storage verification work' })
    const payload = 'Hello Metis Work OS CAS content — deterministic SHA-256 storage!'
    const art1 = kernel.recordArtifact({
      workId: created.work.id,
      kind: 'spec',
      title: 'CAS Spec 1',
      content: payload,
      l1Summary: 'First copy',
    })
    const art2 = kernel.recordArtifact({
      workId: created.work.id,
      kind: 'spec',
      title: 'CAS Spec 2',
      content: payload,
      l1Summary: 'Duplicate payload',
    })

    assert.equal(art1.contentHash, art2.contentHash)
    const blobPath = join(
      dataDir,
      'artifacts',
      art1.contentHash.slice(0, 2),
      art1.contentHash,
    )
    assert.equal(existsSync(blobPath), true)
    assert.equal(readFileSync(blobPath, 'utf8'), payload)

    const fullRead = kernel.readArtifactContent(art1.id)
    assert.equal(fullRead?.content, payload)
    assert.equal(fullRead?.truncated, false)

    const capped = kernel.readArtifactContent(art1.id, { maxBytes: 11 })
    assert.equal(capped?.content, 'Hello Metis')
    assert.equal(capped?.truncated, true)

    assert.throws(
      () => kernel.store.readCasBlob('../../etc/passwd'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // P2: validate caller-supplied contentHash against /^[0-9a-f]{64}$/ at write time
    for (const badHash of ['', 'not-a-sha', '../../etc/passwd', 'A'.repeat(64), 'a'.repeat(63)]) {
      assert.throws(
        () =>
          kernel.recordArtifact({
            workId: created.work.id,
            kind: 'note',
            title: 'Invalid hash artifact',
            contentHash: badHash,
          }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
    }
  })

  it('searches Chinese 1-2 char tokens via escaped LIKE fallback and >=3 char tokens via FTS5 trigram', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const wLearn = (
      await kernel.createWork({
        title: '深度学习与记忆曲线复习计划',
        summary: '使用 FSRS 算法追踪学习效果与记忆保持率',
        livingSpec: '每周回顾核心概念并记录 100%_掌握度 指标',
        projectKey: 'learning',
      })
    ).work

    const wLock = (
      await kernel.createWork({
        title: '优化 SQLite 锁竞争与事务吞吐',
        summary: '采用 BEGIN IMMEDIATE 防止读写升级死锁',
        projectKey: 'kernel',
      })
    ).work

    // 2-char Chinese queries MUST fall back to escaped LIKE (FTS5 trigram cannot match <3 chars)
    const learnHits = kernel.searchWorks('学习')
    assert.equal(learnHits.length, 1)
    assert.equal(learnHits[0]?.work.id, wLearn.id)
    assert.equal(learnHits[0]?.matchedVia, 'like')

    const memHits = kernel.searchWorks('记忆')
    assert.equal(memHits.length, 1)
    assert.equal(memHits[0]?.work.id, wLearn.id)
    assert.equal(memHits[0]?.matchedVia, 'like')

    // 1-char Chinese query
    const lockHits = kernel.searchWorks('锁')
    assert.equal(lockHits.length, 1)
    assert.equal(lockHits[0]?.work.id, wLock.id)
    assert.equal(lockHits[0]?.matchedVia, 'like')

    // Mixed multi-token query containing a short token
    const mixedHits = kernel.searchWorks('FSRS 记忆')
    assert.equal(mixedHits.length, 1)
    assert.equal(mixedHits[0]?.work.id, wLearn.id)
    assert.equal(mixedHits[0]?.matchedVia, 'like')

    // >= 3-char Chinese query uses FTS5 trigram index
    const ftsHits = kernel.searchWorks('记忆曲线')
    assert.equal(ftsHits.length, 1)
    assert.equal(ftsHits[0]?.work.id, wLearn.id)
    assert.equal(ftsHits[0]?.matchedVia, 'fts5')

    // LIKE wildcard characters (% and _) must be escaped literally
    const wildcardHits = kernel.searchWorks('100%_掌握')
    assert.equal(wildcardHits.length, 1)
    assert.equal(wildcardHits[0]?.work.id, wLearn.id)

    const bogusWildcard = kernel.searchWorks('%%%')
    assert.equal(bogusWildcard.length, 0)

    // Exact ID lookup
    const idHits = kernel.searchWorks(wLock.id)
    assert.equal(idHits.length, 1)
    assert.equal(idHits[0]?.work.id, wLock.id)
    assert.equal(idHits[0]?.matchedVia, 'id')
  })

  it('enforces idempotent outbox deduplication and unique thread subscriptions', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'Outbox and subscription integrity work' })).work
    const evt = kernel.appendEvent({ workId: work.id, actor: 'human', type: 'test.notify' })

    const item1 = kernel.repo.enqueueOutbox({
      eventSeq: evt.seq,
      target: 'attention:L2',
      payload: { msg: 'first' },
    })
    const item2 = kernel.repo.enqueueOutbox({
      eventSeq: evt.seq,
      target: 'attention:L2',
      payload: { msg: 'duplicate-ignored' },
    })
    assert.equal(item1.id, item2.id)
    assert.equal(kernel.listOutbox().length, 1)

    const sub1 = kernel.upsertSubscription({
      channelId: 'desktop',
      threadKey: 'thr-1',
      workId: work.id,
      mode: 'direct',
    })
    const sub2 = kernel.upsertSubscription({
      channelId: 'desktop',
      threadKey: 'thr-1',
      workId: work.id,
      mode: 'ask_only',
    })
    assert.equal(sub1.id, sub2.id)
    assert.equal(sub2.mode, 'ask_only')
    assert.equal(kernel.getSubscription('desktop', 'thr-1')?.mode, 'ask_only')
  })

  it('filters stale/superseded/composted items accurately in LedgerMemoryDriver.recall and filters before SQL LIMIT', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. Seed fresh, stale, superseded, and composted works + fresh/stale artifacts
    const freshWork = (
      await kernel.createWork({
        title: 'Quantum sync fresh architecture',
        projectKey: 'alpha',
        status: 'active',
        skipDedup: true,
      })
    ).work

    const staleWork = (
      await kernel.createWork({
        title: 'Quantum sync stale architecture',
        projectKey: 'alpha',
        status: 'active',
        traits: { stale: true },
        skipDedup: true,
      })
    ).work

    const compostedWork = (
      await kernel.createWork({
        title: 'Quantum sync composted architecture',
        projectKey: 'alpha',
        status: 'composted',
        skipDedup: true,
      })
    ).work

    const supersededWork = (
      await kernel.createWork({
        title: 'Quantum sync superseded architecture',
        projectKey: 'alpha',
        status: 'superseded',
        skipDedup: true,
      })
    ).work

    const freshArt = kernel.recordArtifact({
      workId: freshWork.id,
      kind: 'spec',
      title: 'Quantum sync fresh spec',
      l1Summary: 'Fresh quantum architecture doc',
      freshness: 'fresh',
    })
    const staleArt = kernel.recordArtifact({
      workId: freshWork.id,
      kind: 'spec',
      title: 'Quantum sync stale spec',
      l1Summary: 'Stale quantum architecture doc',
      freshness: 'stale',
    })

    // onlyFresh: true (default) MUST strictly exclude stale/superseded/composted works and stale artifacts
    const freshOnlyHits = await kernel.recall('Quantum sync', {
      projectKey: 'alpha',
      onlyFresh: true,
      limit: 20,
    })
    const freshIds = new Set(freshOnlyHits.map((h) => h.id))
    assert.ok(freshIds.has(freshWork.id))
    assert.ok(freshIds.has(freshArt.id))
    assert.equal(freshIds.has(staleWork.id), false)
    assert.equal(freshIds.has(compostedWork.id), false)
    assert.equal(freshIds.has(supersededWork.id), false)
    assert.equal(freshIds.has(staleArt.id), false)

    // onlyFresh: false MUST return all hits and report traits.stale === true as freshness: 'stale'
    const allHits = await kernel.recall('Quantum sync', {
      projectKey: 'alpha',
      onlyFresh: false,
      limit: 20,
    })
    assert.equal(allHits.find((h) => h.id === staleWork.id)?.freshness, 'stale')
    assert.equal(allHits.find((h) => h.id === staleArt.id)?.freshness, 'stale')
    assert.equal(allHits.find((h) => h.id === supersededWork.id)?.freshness, 'superseded')
    assert.equal(allHits.find((h) => h.id === compostedWork.id)?.freshness, 'superseded')
    assert.equal(allHits.find((h) => h.id === freshWork.id)?.freshness, 'fresh')

    // 2. Regression for SQL LIMIT-before-filter: seed 25 high-priority noise works/artifacts
    //    in another project + 25 stale works in same project, then recall with tight limit=2.
    for (let i = 1; i <= 25; i += 1) {
      const noiseWork = (
        await kernel.createWork({
          title: `Hyperion consensus protocol noise ${i}`,
          projectKey: 'noise-proj',
          status: 'active',
          priorityScore: 100,
          skipDedup: true,
        })
      ).work
      kernel.recordArtifact({
        workId: noiseWork.id,
        kind: 'spec',
        title: `Hyperion consensus spec noise ${i}`,
        l1Summary: 'High volume noise artifact',
      })
      await kernel.createWork({
        title: `Hyperion consensus stale item ${i}`,
        projectKey: 'target-proj',
        status: 'active',
        priorityScore: 100,
        traits: { stale: true },
        skipDedup: true,
      })
    }

    const targetWork = (
      await kernel.createWork({
        title: 'Hyperion consensus target design',
        projectKey: 'target-proj',
        status: 'active',
        priorityScore: 10,
        skipDedup: true,
      })
    ).work
    const targetArt = kernel.recordArtifact({
      workId: targetWork.id,
      kind: 'decision',
      title: 'Hyperion consensus target decision',
      l1Summary: 'Target project fresh decision',
    })

    const targetHits = await kernel.recall('Hyperion consensus', {
      projectKey: 'target-proj',
      onlyFresh: true,
      limit: 2,
    })
    assert.equal(targetHits.length, 2)
    assert.ok(targetHits.some((h) => h.id === targetWork.id))
    assert.ok(targetHits.some((h) => h.id === targetArt.id))
  })
})
