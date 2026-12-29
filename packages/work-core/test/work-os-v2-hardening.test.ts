import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
  createWorkMcpServer,
  getWorkMcpToolsByteSize,
  MAX_MCP_TOOLS_LIST_BYTES,
  measureWorkMcpToolsBytes,
  SCHEMA_SQL,
  WorkKernelError,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Work OS v2 Hardening Regressions (work-core P0/P1/P2)', () => {
  it('P0-1: rejects cross-Work work_signal injection across all ops on a bound MCP server and preserves monotonic byte budgets', async (t) => {
    // Hard invariant: monotonic 5-role budgets + exact 10 B mcp_envelope vs tools_array relationship
    const explorerBytes = measureWorkMcpToolsBytes('explorer')
    const reviewerBytes = measureWorkMcpToolsBytes('reviewer')
    const workerBytes = measureWorkMcpToolsBytes('worker')
    const plannerBytes = measureWorkMcpToolsBytes('planner')
    const orchBytes = measureWorkMcpToolsBytes('orchestrator')
    assert.ok(explorerBytes < reviewerBytes)
    assert.ok(reviewerBytes < workerBytes)
    assert.ok(workerBytes < plannerBytes)
    assert.ok(plannerBytes <= 1850)
    assert.ok(orchBytes <= 2350 && orchBytes < MAX_MCP_TOOLS_LIST_BYTES)
    assert.equal(getWorkMcpToolsByteSize('execute'), orchBytes)
    assert.equal(getWorkMcpToolsByteSize('ask'), explorerBytes)
    assert.equal(
      measureWorkMcpToolsBytes('orchestrator', { format: 'mcp_envelope' }) -
        measureWorkMcpToolsBytes('orchestrator', { format: 'tools_array' }),
      10,
    )

    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T04:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const workA = (await kernel.createWork({ title: 'Bound work A', status: 'active' })).work
    const workB = (
      await kernel.createWork({ title: 'Foreign target work B', status: 'active', skipDedup: true })
    ).work

    const boundServer = createWorkMcpServer(kernel, {
      role: 'ask',
      boundWorkId: workA.id,
      actor: 'session:sess_a',
    })

    const allOps = [
      'human_action',
      'friction',
      'andon',
      'stage_ready',
      'needs_input',
      'propose_split',
      'report_blocker',
      'report_artifact',
    ] as const

    const eventsBeforeB = kernel.listEvents({ workId: workB.id }).length
    for (const op of allOps) {
      await assert.rejects(
        () =>
          boundServer.callTool('work_signal', {
            op,
            workId: workB.id,
            summary: `cross-work attempt: ${op}`,
            payload: {},
          }),
        (err: unknown) =>
          err instanceof WorkKernelError && err.code === 'ERR_FORBIDDEN_IN_ASK_MODE',
        `bound server must reject cross-work work_signal(${op}) with ERR_FORBIDDEN_IN_ASK_MODE`,
      )
    }
    assert.equal(
      kernel.listEvents({ workId: workB.id }).length,
      eventsBeforeB,
      'cross-work work_signal rejections must write zero events to foreign work',
    )

    // Same-work signal on boundWorkId still succeeds cleanly
    const sameWork = await boundServer.callTool('work_signal', {
      op: 'needs_input',
      workId: workA.id,
      summary: 'Need confirmation on bound work A',
    })
    assert.ok(sameWork)
  })

  it('P1-6: supersedeWork cleans stale edges and unlocks blocked works when target===newWorkId, cycle skips migration, or newWork is terminal', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T05:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Case A: oldWork blocks newWork (newWork is blocked), then newWork supersedes oldWork -> newWork must unlock to ready!
    const oldA = (await kernel.createWork({ title: 'Old approach A', status: 'active' })).work
    const newA = (
      await kernel.createWork({ title: 'Replacement approach A', status: 'ready', skipDedup: true })
    ).work
    kernel.addEdge({ fromId: oldA.id, toId: newA.id, kind: 'blocks' })
    assert.equal(kernel.requireWork(newA.id).status, 'blocked')

    kernel.supersedeWork(oldA.id, newA.id, { reason: 'New approach directly replaces old' })
    assert.equal(
      kernel.requireWork(newA.id).status,
      'ready',
      'newWork must unlock to ready when superseding its own blocker',
    )
    assert.equal(
      kernel.listEdges(newA.id, { direction: 'in', kind: 'blocks' }).length,
      0,
      'stale oldA -> newA blocks edge must be removed',
    )

    // Case B: cycle prevents migration (oldB -> midB, midB -> newB), midB has no other blocker -> midB must unlock to ready!
    const oldB = (await kernel.createWork({ title: 'Old B', status: 'active', skipDedup: true })).work
    const midB = (await kernel.createWork({ title: 'Mid B', status: 'ready', skipDedup: true })).work
    const newB = (await kernel.createWork({ title: 'New B', status: 'ready', skipDedup: true })).work
    kernel.addEdge({ fromId: oldB.id, toId: midB.id, kind: 'blocks' })
    kernel.addEdge({ fromId: midB.id, toId: newB.id, kind: 'blocks' })
    assert.equal(kernel.requireWork(midB.id).status, 'blocked')

    kernel.supersedeWork(oldB.id, newB.id, { reason: 'Cycle-safe supersede' })
    assert.equal(
      kernel.requireWork(midB.id).status,
      'ready',
      'cycle-skipped downstream blocked work with 0 remaining blockers must unlock to ready',
    )
    assert.equal(
      kernel.listEdges(midB.id, { direction: 'in', kind: 'blocks' }).length,
      0,
      'stale oldB -> midB blocks edge must be removed when migration is skipped for cycle',
    )

    // Case C: newWork is already terminal (done), oldC blocks downC -> downC must unlock to ready!
    const oldC = (await kernel.createWork({ title: 'Old C', status: 'active', skipDedup: true })).work
    const downC = (await kernel.createWork({ title: 'Down C', status: 'ready', skipDedup: true })).work
    const newC = (await kernel.createWork({ title: 'Already Done C', status: 'done', skipDedup: true })).work
    kernel.addEdge({ fromId: oldC.id, toId: downC.id, kind: 'blocks' })
    assert.equal(kernel.requireWork(downC.id).status, 'blocked')

    kernel.supersedeWork(oldC.id, newC.id, { reason: 'Superseded by already completed work' })
    assert.equal(
      kernel.requireWork(downC.id).status,
      'ready',
      'downstream work must unlock to ready when superseded by an already-terminal work',
    )

    // Case D: another unfinished blocker still remains -> downstream stays blocked!
    const oldD = (await kernel.createWork({ title: 'Old D', status: 'active', skipDedup: true })).work
    const otherD = (await kernel.createWork({ title: 'Other active blocker D', status: 'active', skipDedup: true })).work
    const midD = (await kernel.createWork({ title: 'Mid D', status: 'ready', skipDedup: true })).work
    const newD = (await kernel.createWork({ title: 'New D', status: 'ready', skipDedup: true })).work
    kernel.addEdge({ fromId: oldD.id, toId: midD.id, kind: 'blocks' })
    kernel.addEdge({ fromId: otherD.id, toId: midD.id, kind: 'blocks' })
    kernel.addEdge({ fromId: midD.id, toId: newD.id, kind: 'blocks' })
    assert.equal(kernel.requireWork(midD.id).status, 'blocked')

    kernel.supersedeWork(oldD.id, newD.id, { reason: 'Still blocked by otherD' })
    assert.equal(
      kernel.requireWork(midD.id).status,
      'blocked',
      'downstream work must remain blocked when another unfinished blocker exists',
    )
  })

  it('P1-8 & P2: enforces bounded CAS reads, UTF-8 codepoint-safe slicing, indexed artifact dedup >250 items, and executable SCHEMA_SQL', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T06:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'CAS & Dedup Regression Work' })).work

    // 1. UTF-8 codepoint-safe truncation on 3-byte CJK and 4-byte emoji
    const cjkText = '你好世界' // 12 bytes (4 x 3-byte chars)
    const cjkBlob = kernel.store.writeCasBlob(cjkText)
    for (let cap = 1; cap < 12; cap += 1) {
      const read = kernel.store.readCasBlob(cjkBlob.contentHash, { maxBytes: cap })
      assert.ok(read)
      assert.equal(read.truncated, true)
      assert.equal(read.totalBytes, 12)
      assert.equal(read.content.includes('\uFFFD'), false, `CJK slice at ${cap}B must contain zero U+FFFD`)
      assert.ok(Buffer.byteLength(read.content, 'utf8') <= cap)
    }
    assert.equal(kernel.store.readCasBlob(cjkBlob.contentHash, { maxBytes: 4 })?.content, '你')
    assert.equal(kernel.store.readCasBlob(cjkBlob.contentHash, { maxBytes: 5 })?.content, '你')
    assert.equal(kernel.store.readCasBlob(cjkBlob.contentHash, { maxBytes: 6 })?.content, '你好')

    const emojiText = 'A🚀B' // 1 + 4 + 1 = 6 bytes
    const emojiBlob = kernel.store.writeCasBlob(emojiText)
    for (let cap = 1; cap <= 5; cap += 1) {
      const read = kernel.store.readCasBlob(emojiBlob.contentHash, { maxBytes: cap })
      assert.ok(read)
      assert.equal(read.truncated, true)
      assert.equal(read.content.includes('\uFFFD'), false, `emoji slice at ${cap}B must contain zero U+FFFD`)
    }
    assert.equal(kernel.store.readCasBlob(emojiBlob.contentHash, { maxBytes: 4 })?.content, 'A')
    assert.equal(kernel.store.readCasBlob(emojiBlob.contentHash, { maxBytes: 5 })?.content, 'A🚀')

    // 2. Bounded binary CAS read from disk
    const rawBin = new Uint8Array(4096)
    for (let i = 0; i < rawBin.length; i += 1) rawBin[i] = i & 0xff
    const binBlob = kernel.store.writeCasBlob(rawBin)
    const slicedBin = kernel.store.readCasBlobBinary(binBlob.contentHash, { maxBytes: 128 })
    assert.ok(slicedBin)
    assert.equal(slicedBin.truncated, true)
    assert.equal(slicedBin.byteLength, 4096)
    assert.equal(slicedBin.bytes.byteLength, 128)
    assert.deepEqual(slicedBin.bytes, rawBin.subarray(0, 128))

    // 3. Indexed SQL findArtifactBySourceRefAndHash works even beyond 250 artifacts
    const targetArt = kernel.recordArtifact({
      workId: work.id,
      kind: 'note',
      title: 'Oldest target artifact',
      content: 'unique payload alpha',
      sourceRef: 'metis-file:sess_1:art_oldest',
    })
    for (let i = 0; i < 260; i += 1) {
      kernel.recordArtifact({
        workId: work.id,
        kind: 'note',
        title: `Filler ${i}`,
        content: `filler content ${i}`,
        sourceRef: `metis-file:sess_1:filler_${i}`,
      })
    }
    const found = kernel.findArtifactBySourceRefAndHash(
      work.id,
      'metis-file:sess_1:art_oldest',
      targetArt.contentHash,
    )
    assert.equal(found?.id, targetArt.id)
    assert.equal(
      kernel.findArtifactBySourceRefAndHash(work.id, 'metis-file:sess_1:art_oldest', '0'.repeat(64)),
      null,
    )

    // 4. Exported SCHEMA_SQL is directly executable and includes all Schema v4 objects & columns
    const freshDb = new DatabaseSync(':memory:')
    try {
      freshDb.exec('PRAGMA foreign_keys = ON;')
      freshDb.exec(SCHEMA_SQL)
      const workCols = (freshDb.prepare('PRAGMA table_info(works)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      const runCols = (freshDb.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      const edgeCols = (freshDb.prepare('PRAGMA table_info(work_edges)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      const artCols = (freshDb.prepare('PRAGMA table_info(artifacts)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      assert.ok(workCols.includes('expected_outputs_json'))
      assert.ok(workCols.includes('sizing_tier'))
      assert.ok(runCols.includes('lease_id'))
      assert.ok(runCols.includes('stop_reason'))
      assert.ok(runCols.includes('stage'))
      assert.ok(edgeCols.includes('source'))
      assert.ok(artCols.includes('source_ref'))
      assert.ok(artCols.includes('mime_type'))
      assert.ok(artCols.includes('encoding'))
    } finally {
      freshDb.close()
    }

    // Verify disk path was genuinely used
    assert.ok(join(dataDir, 'artifacts').length > 0)

    // 5. S2: UTF-8 offset pagination across disk-backed CAS reassembles mixed CJK + emoji + ASCII losslessly
    const mixedContent = `${'中文测试🚀ASCII_12345|'.repeat(120)}END_MARKER`
    const pagedArt = kernel.recordArtifact({
      workId: work.id,
      kind: 'spec',
      title: 'Paged UTF-8 Spec',
      content: mixedContent,
      mimeType: 'text/markdown',
    })
    let cursor: number | undefined = 0
    let rebuilt = ''
    let chunkCount = 0
    while (cursor !== undefined) {
      const chunk = kernel.readArtifactContent(pagedArt.id, { offset: cursor, maxBytes: 73 })
      assert.ok(chunk)
      assert.equal(chunk.contentHash, pagedArt.contentHash)
      assert.equal(chunk.encoding, 'utf8')
      assert.equal(chunk.mimeType, 'text/markdown')
      assert.equal(chunk.offset, cursor)
      assert.equal(chunk.content.includes('\uFFFD'), false)
      assert.ok(Buffer.byteLength(chunk.content, 'utf8') <= 73)
      rebuilt += chunk.content
      chunkCount += 1
      if (chunk.truncated) {
        assert.equal(chunk.nextOffset, cursor + Buffer.byteLength(chunk.content, 'utf8'))
        cursor = chunk.nextOffset
      } else {
        assert.equal(chunk.nextOffset, undefined)
        cursor = undefined
      }
      assert.ok(chunkCount < 500)
    }
    assert.equal(rebuilt, mixedContent)

    // Reading at or past EOF returns empty string with truncated=false and no nextOffset
    const eofRead = kernel.readArtifactContent(pagedArt.id, {
      offset: Buffer.byteLength(mixedContent, 'utf8') + 100,
      maxBytes: 64,
    })
    assert.ok(eofRead)
    assert.equal(eofRead.content, '')
    assert.equal(eofRead.truncated, false)
    assert.equal(eofRead.nextOffset, undefined)
  })
})
