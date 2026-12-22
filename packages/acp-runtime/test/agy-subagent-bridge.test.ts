import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  discoverAgySubagents,
  normalizeSessionUpdate,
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
          { kind: 'state_update', role: undefined, toolStatus: undefined, timestampMs: t4 },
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

  it('clears pendingBackgroundTasks on manage_task kill/status and prevents trailing manage_task from pinning state running after latestReply', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-manage-task-'))
    const parentId = 'parent-mt-001'
    const childId = 'child-mt-001'

    try {
      const subDir = join(brainDir, parentId, '.system_generated', 'subagents')
      const msgDir = join(brainDir, parentId, '.system_generated', 'messages')
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(subDir, { recursive: true })
      await mkdir(msgDir, { recursive: true })
      await mkdir(logsDir, { recursive: true })

      await writeFile(
        join(subDir, `${childId}.json`),
        JSON.stringify({
          conversationId: childId,
          subagentDescriptor: { typeName: 'builder', role: 'Task Manager Worker' },
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 1,
        }),
        'utf8',
      )

      // Parent inbox received reply at 04:00:08Z, while transcript logs trailing manage_task at 04:00:09Z
      await writeFile(
        join(msgDir, 'reply.json'),
        JSON.stringify({
          id: 'inbox-mt-reply',
          sender: childId,
          recipient: parentId,
          timestamp: '2026-12-18T04:00:08.000Z',
          content: 'All checks done and background task stopped.',
        }),
        'utf8',
      )

      const lines = [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T04:00:00.000Z',
          content: 'Start dev check and report back.',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T04:00:01.000Z',
          tool_calls: [
            { id: 'call-run-1', name: 'run_command', args: { CommandLine: 'pnpm dev' } },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          tool_call_id: 'call-run-1',
          created_at: '2026-12-18T04:00:02.000Z',
          content: `Tool is running as a background task with task id: ${childId}/task-1`,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T04:00:05.000Z',
          tool_calls: [
            {
              id: 'call-mt-1',
              name: 'manage_task',
              args: { Action: 'kill', TaskId: `${childId}/task-1` },
            },
            {
              id: 'call-send-1',
              name: 'send_message',
              args: {
                Recipient: parentId,
                Message: 'All checks done and background task stopped.',
              },
            },
          ],
        },
        // Non-GENERIC MANAGE_TASK result followed by GENERIC send_message result AFTER reply timestamp
        {
          step_index: 4,
          source: 'MODEL',
          type: 'MANAGE_TASK',
          status: 'DONE',
          tool_call_id: 'call-mt-1',
          created_at: '2026-12-18T04:00:09.000Z',
          content: `Killed task ${childId}/task-1`,
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          tool_call_id: 'call-send-1',
          created_at: '2026-12-18T04:00:09.500Z',
          content: 'Message delivered.',
        },
      ]
      await writeFile(
        join(logsDir, 'transcript_full.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      const snapshots = await discoverAgySubagents(parentId, { brainDir })
      assert.equal(snapshots.length, 1)
      assert.equal(snapshots[0]?.state, 'idle')
      assert.equal(snapshots[0]?.lastTurnCompleted, true)

      const entries = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })
      const toolEvents = entries
        .map((e) => e.event)
        .filter((e) => e.kind === 'tool_call')
      const finalByCallId = new Map<string, string | undefined>()
      for (const ev of toolEvents) {
        if (ev.kind === 'tool_call') {
          finalByCallId.set(ev.tool.toolCallId, ev.tool.status)
        }
      }
      // Background run_command was cancelled via manage_task kill; manage_task & send_message completed
      assert.equal(finalByCallId.get('agy-step-1-tc-0'), 'cancelled')
      assert.equal(finalByCallId.get('agy-step-3-tc-0'), 'completed')
      assert.equal(finalByCallId.get('agy-step-3-tc-1'), 'completed')

      const tail = entries.at(-1)?.event
      assert.equal(tail?.kind, 'state_update')
      if (tail?.kind === 'state_update') {
        assert.equal(tail.state, 'idle')
        assert.equal(tail.stopReason, 'end_turn')
      }
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('matches tool results by call ID/name and settles earlier unclosed synchronous tools on next PLANNER_RESPONSE and at settled EOF', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-unclosed-'))
    const parentId = 'parent-unclosed-001'
    const childId = 'child-unclosed-001'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })

      const lines = [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T05:00:00.000Z',
          content: 'Inspect files.',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T05:00:01.000Z',
          tool_calls: [
            { id: 'c1', name: 'read_file', args: { Path: '/a.ts' } },
            { id: 'c2', name: 'grep_search', args: { Query: 'foo' } },
          ],
        },
        // Only c2 returns out-of-order by tool_call_id; c1 has no explicit result row
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          tool_call_id: 'c2',
          created_at: '2026-12-18T05:00:02.000Z',
          content: 'match in /a.ts:1',
        },
        // Next PLANNER_RESPONSE settles unclosed c1 and calls send_message without a trailing result
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T05:00:03.000Z',
          tool_calls: [
            { id: 'c3', name: 'send_message', args: { Recipient: parentId, Message: 'Done.' } },
          ],
        },
      ]
      await writeFile(
        join(logsDir, 'transcript_full.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      const entries = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })
      const finalByCallId = new Map<string, { name?: string; status?: string; textContent?: string }>()
      for (const entry of entries) {
        if (entry.event.kind === 'tool_call') {
          finalByCallId.set(entry.event.tool.toolCallId, {
            name: entry.event.tool.name,
            status: entry.event.tool.status,
            textContent: entry.event.tool.textContent,
          })
        }
      }
      assert.equal(finalByCallId.get('agy-step-1-tc-0')?.name, 'read_file')
      assert.equal(finalByCallId.get('agy-step-1-tc-0')?.status, 'completed')
      assert.equal(finalByCallId.get('agy-step-1-tc-1')?.name, 'grep_search')
      assert.equal(finalByCallId.get('agy-step-1-tc-1')?.status, 'completed')
      assert.equal(finalByCallId.get('agy-step-1-tc-1')?.textContent, 'match in /a.ts:1')
      assert.equal(finalByCallId.get('agy-step-3-tc-0')?.name, 'send_message')
      assert.equal(finalByCallId.get('agy-step-3-tc-0')?.status, 'completed')
      assert.equal(entries.at(-1)?.event.kind, 'state_update')
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('extracts tool name from _meta.antigravity in normalizeSessionUpdate', () => {
    const events = normalizeSessionUpdate('sess-agy-1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-agy-meta',
      title: 'Run tests',
      status: 'in_progress',
      _meta: {
        antigravity: {
          toolName: 'invoke_subagent',
          parentToolCallId: 'parent-tc-1',
        },
      },
    })
    assert.equal(events.length, 1)
    const ev = events[0]
    assert.ok(ev && ev.kind === 'tool_call')
    assert.equal(ev.tool.name, 'invoke_subagent')
    assert.equal(ev.tool.isSubagentTool, true)
    assert.equal(ev.tool.parentToolCallId, 'parent-tc-1')
  })

  it('respects explicit Status: RUNNING vs Status: DONE in manage_task output without false positives from log tail', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-bg-status-'))
    const parentId = 'parent-bg-status-001'
    const childId = 'child-bg-status-001'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })

      // Phase 1: Task is still running; manage_task(status) returns Status: RUNNING with log tail containing "completed" / "0 failed"
      const runningLines = [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T06:00:00.000Z',
          content: 'Run full test suite.',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T06:00:01.000Z',
          tool_calls: [{ id: 'tc-cmd', name: 'run_command', args: { CommandLine: 'pnpm test' } }],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          tool_call_id: 'tc-cmd',
          created_at: '2026-12-18T06:00:02.000Z',
          content: `Tool is running as a background task with task id: ${childId}/task-9`,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T06:00:05.000Z',
          tool_calls: [
            { id: 'tc-poll-1', name: 'manage_task', args: { Action: 'status', TaskId: `${childId}/task-9` } },
          ],
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'MANAGE_TASK',
          status: 'DONE',
          tool_call_id: 'tc-poll-1',
          created_at: '2026-12-18T06:00:06.000Z',
          content: `Task: ${childId}/task-9\nStatus: RUNNING\nLog output:\nstep 1 completed, 0 failed so far`,
        },
      ]
      await writeFile(
        join(logsDir, 'transcript_full.jsonl'),
        runningLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      const entriesWhileRunning = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
        settled: false,
      })
      const runningCmdEvents = entriesWhileRunning
        .map((e) => e.event)
        .filter((e) => e.kind === 'tool_call' && e.tool.name === 'run_command')
      assert.equal(runningCmdEvents.at(-1)?.kind === 'tool_call' && runningCmdEvents.at(-1)?.tool.status, 'in_progress')

      // Phase 2: Subsequent manage_task(status) returns Status: DONE with "0 failed" in log tail -> settles to completed (not failed!)
      const doneLines = [
        ...runningLines,
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T06:00:10.000Z',
          tool_calls: [
            { id: 'tc-poll-2', name: 'manage_task', args: { Action: 'status', TaskId: `${childId}/task-9` } },
          ],
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'MANAGE_TASK',
          status: 'DONE',
          tool_call_id: 'tc-poll-2',
          created_at: '2026-12-18T06:00:11.000Z',
          content: `Task: ${childId}/task-9\nStatus: DONE\nLog output:\n219 passed, 0 failed`,
        },
      ]
      await writeFile(
        join(logsDir, 'transcript_full.jsonl'),
        doneLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      const entriesAfterDone = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
        settled: false,
      })
      const doneCmdEvents = entriesAfterDone
        .map((e) => e.event)
        .filter((e) => e.kind === 'tool_call' && e.tool.name === 'run_command')
      assert.equal(doneCmdEvents.at(-1)?.kind === 'tool_call' && doneCmdEvents.at(-1)?.tool.status, 'completed')
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('does not prematurely settle a continuable subagent active Turn 2 after Turn 1 send_message', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-multiturn-'))
    const parentId = 'parent-multiturn-001'
    const childId = 'child-multiturn-001'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })

      const lines = [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T07:00:00.000Z',
          content: 'Turn 1 task.',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T07:00:01.000Z',
          tool_calls: [
            { id: 'c-reply-1', name: 'send_message', args: { Recipient: parentId, Message: 'Turn 1 done.' } },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          tool_call_id: 'c-reply-1',
          created_at: '2026-12-18T07:00:02.000Z',
          content: 'Message delivered.',
        },
        // Turn 2 starts and is actively running a tool call
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-18T07:00:10.000Z',
          content: 'Turn 2 follow-up task.',
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-18T07:00:11.000Z',
          tool_calls: [{ id: 'c-t2-run', name: 'run_command', args: { CommandLine: 'pnpm build' } }],
        },
      ]
      await writeFile(
        join(logsDir, 'transcript_full.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      const entries = await readAgySubagentTranscriptEntries(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
        settled: false,
      })
      const turn2RunEvents = entries
        .map((e) => e.event)
        .filter((e) => e.kind === 'tool_call' && e.tool.name === 'run_command')
      assert.equal(turn2RunEvents.length, 1)
      assert.equal(turn2RunEvents[0]?.kind === 'tool_call' && turn2RunEvents[0].tool.status, 'in_progress')
      assert.equal(entries.some((e) => e.event.kind === 'state_update' && e.event.state === 'idle'), false)
    } finally {
      await safeRemoveTree(brainDir)
    }
  })
})
