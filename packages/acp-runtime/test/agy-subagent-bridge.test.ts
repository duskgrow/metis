import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { discoverAgySubagents, readAgySubagentTranscript } from '../src/index.ts'

describe('packages/acp-runtime agy subagent model & usage extraction', () => {
  it('extracts model, cumulative tokens, latest context size, duration, and turn count from PLANNER_RESPONSE entries', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-usage-'))
    const parentId = 'parent-usage-001'
    const childId = 'child-usage-001'

    try {
      const subDir = join(brainDir, parentId, '.system_generated', 'subagents')
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(subDir, { recursive: true })
      await mkdir(logsDir, { recursive: true })

      await writeFile(
        join(subDir, `${childId}.json`),
        JSON.stringify({
          conversationId: childId,
          subagentDescriptor: { typeName: 'research', role: 'Telemetry Auditor' },
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 5,
        }),
        'utf8',
      )

      const lines = [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T01:00:00.000Z',
          content: 'Audit subagent telemetry.',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T01:00:02.000Z',
          model: 'gemini-4-flash',
          input_tokens: 1200,
          cache_read_tokens: 8000,
          cache_write_tokens: 400,
          output_tokens: 350,
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-18T01:00:03.000Z',
          content: 'file contents',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T01:00:10.000Z',
          model: 'gemini-4-pro',
          input_tokens: 800,
          cache_read_tokens: 14000,
          cache_write_tokens: 200,
          output_tokens: 650,
          content: 'Audit complete.',
        }),
        '{"step_index": 4, "type": "PLANNER_RESPONSE", "partial_corrupt',
      ]
      await writeFile(join(logsDir, 'transcript_full.jsonl'), lines.join('\n'), 'utf8')

      const snapshots = await discoverAgySubagents(parentId, { brainDir })
      assert.equal(snapshots.length, 1)
      const snap = snapshots[0]!
      assert.equal(snap.model, 'gemini-4-pro')
      assert.equal(snap.state, 'idle')
      assert.equal(snap.lastTurnCompleted, true)
      assert.deepEqual(snap.usage, {
        contextUsedTokens: 15000,
        uncachedInputTokens: 2000,
        cacheReadTokens: 22000,
        cacheWriteTokens: 600,
        outputTokens: 1000,
        totalMs: 10000,
        turnCount: 2,
      })

      const events = await readAgySubagentTranscript(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })
      const usageEvents = events.filter((e) => e.kind === 'usage')
      assert.equal(usageEvents.length, 1)
      const usageEv = usageEvents[0]
      assert.ok(usageEv && usageEv.kind === 'usage')
      assert.deepEqual(usageEv.usage, {
        contextUsedTokens: 15000,
        inputTokens: 2000,
        outputTokens: 1000,
        cachedReadTokens: 22000,
        cachedWriteTokens: 600,
        totalTokens: 25600,
      })
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('omits usage when PLANNER_RESPONSE entries carry no token fields', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-nousage-'))
    const parentId = 'parent-nousage-001'
    const childId = 'child-nousage-001'

    try {
      const subDir = join(brainDir, parentId, '.system_generated', 'subagents')
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(subDir, { recursive: true })
      await mkdir(logsDir, { recursive: true })

      await writeFile(
        join(subDir, `${childId}.json`),
        JSON.stringify({
          conversationId: childId,
          subagentDescriptor: { typeName: 'research', role: 'No Usage Worker' },
          state: 'SUBAGENT_STATE_ALIVE',
        }),
        'utf8',
      )
      await writeFile(
        join(logsDir, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-flash',
          content: 'Done',
        }) + '\n',
        'utf8',
      )

      const snapshots = await discoverAgySubagents(parentId, { brainDir })
      assert.equal(snapshots[0]?.model, 'gemini-4-flash')
      assert.equal(snapshots[0]?.usage, undefined)

      const events = await readAgySubagentTranscript(childId, { brainDir })
      assert.equal(events.filter((e) => e.kind === 'usage').length, 0)
    } finally {
      await safeRemoveTree(brainDir)
    }
  })
})
