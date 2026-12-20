import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  discoverAgySubagents,
  readAgySubagentTranscript,
  readAgySubagentTranscriptEntries,
} from '../src/index.ts'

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

  it('preserves per-entry created_at / timestamp across multi-step transcripts and inbox fallback replies', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-ts-'))
    const parentId = 'parent-ts-001'
    const childId = 'child-ts-001'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      const msgDir = join(brainDir, parentId, '.system_generated', 'messages')
      await mkdir(logsDir, { recursive: true })
      await mkdir(msgDir, { recursive: true })

      const t0 = Date.parse('2026-12-18T02:00:00.000Z')
      const t1 = Date.parse('2026-12-18T02:00:05.000Z')
      const t2 = Date.parse('2026-12-18T02:00:08.000Z')
      const t4 = Date.parse('2026-12-18T02:00:20.000Z')
      const tReply = Date.parse('2026-12-18T02:00:25.000Z')

      const lines = [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T02:00:00.000Z',
          content: 'Inspect timing.',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T02:00:05.000Z',
          thinking: 'Checking files first.',
          input_tokens: 500,
          output_tokens: 100,
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          timestamp: t2,
          content: 'file contents',
        }),
        // Step 3 omits created_at/timestamp -> inherits last known step timestamp (t2) instead of hydration time
        JSON.stringify({
          step_index: 3,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: 'Follow-up instruction.',
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T02:00:20.000Z',
          thinking: 'Done analyzing.',
          input_tokens: 600,
          output_tokens: 120,
        }),
      ]
      await writeFile(join(logsDir, 'transcript_full.jsonl'), lines.join('\n'), 'utf8')
      await writeFile(
        join(msgDir, 'reply.json'),
        JSON.stringify({
          id: 'inbox-reply-ts',
          sender: childId,
          recipient: parentId,
          timestamp: '2026-12-18T02:00:25.000Z',
          content: 'Timing verified.',
        }),
        'utf8',
      )

      const entries = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })

      assert.deepEqual(
        entries.map((entry) => ({
          kind: entry.event.kind,
          role:
            entry.event.kind === 'session_message' || entry.event.kind === 'message_chunk'
              ? entry.event.role
              : undefined,
          toolStatus: entry.event.kind === 'tool_call' ? entry.event.tool.status : undefined,
          timestampMs: entry.timestampMs,
        })),
        [
          { kind: 'session_message', role: 'delegated_task', toolStatus: undefined, timestampMs: t0 },
          { kind: 'thought_chunk', role: undefined, toolStatus: undefined, timestampMs: t1 },
          { kind: 'tool_call', role: undefined, toolStatus: 'in_progress', timestampMs: t1 },
          { kind: 'tool_call', role: undefined, toolStatus: 'completed', timestampMs: t2 },
          { kind: 'session_message', role: 'system', toolStatus: undefined, timestampMs: t2 },
          { kind: 'thought_chunk', role: undefined, toolStatus: undefined, timestampMs: t4 },
          { kind: 'session_message', role: 'child_reply', toolStatus: undefined, timestampMs: tReply },
          { kind: 'usage', role: undefined, toolStatus: undefined, timestampMs: t4 },
        ],
      )

      // Backward-compatible wrapper returns the exact same event sequence
      const plainEvents = await readAgySubagentTranscript(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })
      assert.deepEqual(
        plainEvents,
        entries.map((entry) => entry.event),
      )
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('uses consistent agy-step-<index> messageId across thought_chunk and message_chunk and preserves real tool durations/exitCodes without fabricating', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-hygiene-'))
    const parentId = 'parent-hygiene-001'
    const childId = 'child-hygiene-001'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })

      const tCompleted = Date.parse('2026-12-18T03:00:04.500Z')
      const lines = [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T03:00:00.000Z',
          content: 'Check hygiene.',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T03:00:01.000Z',
          thinking: 'Inspecting files and running checks.',
          content: 'Starting checks.',
          tool_calls: [
            { name: 'read_file', args: { Path: '/repo/a.ts' } },
            { name: 'run_command', args: { CommandLine: 'pnpm test' } },
            { name: 'list_dir', args: { Path: '/repo' } },
          ],
        }),
        // Tool 1: explicit duration_ms and exit_code
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-18T03:00:02.000Z',
          duration_ms: 240,
          exit_code: 0,
          content: 'file contents',
        }),
        // Tool 2: explicit started_at + completed_at (1500ms) -> uses completed_at as eventTs
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          started_at: '2026-12-18T03:00:03.000Z',
          completed_at: '2026-12-18T03:00:04.500Z',
          content: 'tests passed',
        }),
        // Tool 3: no duration_ms and no completed_at -> durationMs must stay undefined (never fabricated)
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-18T03:00:05.000Z',
          content: 'a.ts\nb.ts',
        }),
      ]
      await writeFile(join(logsDir, 'transcript_full.jsonl'), lines.join('\n'), 'utf8')

      const entries = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })

      const thought = entries.find((e) => e.event.kind === 'thought_chunk')
      const msgChunk = entries.find((e) => e.event.kind === 'message_chunk')
      assert.ok(thought && thought.event.kind === 'thought_chunk')
      assert.ok(msgChunk && msgChunk.event.kind === 'message_chunk')
      assert.equal(thought.event.messageId, 'agy-step-1')
      assert.equal(msgChunk.event.messageId, 'agy-step-1')

      const completedTools = entries.filter(
        (e) => e.event.kind === 'tool_call' && e.event.tool.status === 'completed',
      )
      assert.equal(completedTools.length, 3)

      const tool1 = completedTools[0]!
      assert.ok(tool1.event.kind === 'tool_call')
      assert.equal(tool1.event.tool.durationMs, 240)
      assert.equal(tool1.event.tool.exitCode, 0)

      const tool2 = completedTools[1]!
      assert.ok(tool2.event.kind === 'tool_call')
      assert.equal(tool2.event.tool.durationMs, 1500)
      assert.equal(tool2.timestampMs, tCompleted)

      const tool3 = completedTools[2]!
      assert.ok(tool3.event.kind === 'tool_call')
      assert.equal(tool3.event.tool.durationMs, undefined)
      assert.equal(tool3.event.tool.exitCode, undefined)
    } finally {
      await safeRemoveTree(brainDir)
    }
  })
})
