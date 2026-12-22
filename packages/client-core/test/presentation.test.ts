import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  deriveSubagentPresentation,
  formatCompactTokenCount,
  formatDurationMs,
  reduceMetisSessionEvents,
} from '../dist/index.js'
import type { MetisSessionEvent } from '@metis/protocol'

describe('@metis/client-core presentation & reducer SSOT helpers', () => {
  it('deriveSubagentPresentation handles all tones deterministically and preserves error state', () => {
    const running = deriveSubagentPresentation({
      state: 'running',
      subagentTiming: { settledMs: 1_500, active: { since: 10_000, through: 11_000 } },
      nowMs: 13_500,
    })
    assert.deepEqual(running, {
      tone: 'running',
      label: '运行中',
      isActive: true,
      elapsedMs: 5_000,
    })

    const waiting = deriveSubagentPresentation({
      state: 'approval',
      fallbackStartedAtMs: 5_000,
      nowMs: 8_200,
    })
    assert.deepEqual(waiting, {
      tone: 'waiting',
      label: '等待处理',
      isActive: true,
      elapsedMs: 3_200,
    })

    const done = deriveSubagentPresentation({
      state: 'idle',
      subagentTiming: { settledMs: 4_200, lastTurnCompleted: true },
      nowMs: 20_000,
    })
    assert.deepEqual(done, {
      tone: 'done',
      label: '已完成',
      isActive: false,
      elapsedMs: 4_200,
    })

    const errored = deriveSubagentPresentation({
      state: 'error',
      errorMessage: 'Process exited with code 1',
      fallbackDurationMs: 2_300,
      nowMs: 20_000,
    })
    assert.deepEqual(errored, {
      tone: 'error',
      label: '出错',
      isActive: false,
      elapsedMs: 2_300,
    })

    const stopped = deriveSubagentPresentation({
      state: 'idle',
      stopReason: 'cancelled',
      subagentTiming: { settledMs: 900, lastTurnCompleted: false },
      nowMs: 20_000,
    })
    assert.deepEqual(stopped, {
      tone: 'stopped',
      label: '已停止',
      isActive: false,
      elapsedMs: 900,
    })

    const archived = deriveSubagentPresentation({
      state: 'running',
      archived: true,
      subagentTiming: { settledMs: 3_000 },
      nowMs: 20_000,
    })
    assert.equal(archived.tone, 'stopped')
    assert.equal(archived.isActive, false)
  })

  it('formatDurationMs supports compact, compact-live, and detailed variants', () => {
    assert.equal(formatDurationMs(0), '0s')
    assert.equal(formatDurationMs(450), '<1s')
    assert.equal(formatDurationMs(450, { live: true }), '0s')
    assert.equal(formatDurationMs(12_000), '12s')
    assert.equal(formatDurationMs(65_000), '1m 5s')
    assert.equal(formatDurationMs(3_660_000), '1h 1m')

    assert.equal(formatDurationMs(0, { variant: 'detailed' }), '0ms')
    assert.equal(formatDurationMs(240, { variant: 'detailed' }), '240ms')
    assert.equal(formatDurationMs(1_250, { variant: 'detailed' }), '1.3s')
    assert.equal(formatDurationMs(2_000, { variant: 'detailed' }), '2s')
    assert.equal(formatDurationMs(45_000, { variant: 'detailed' }), '45s')
    assert.equal(formatDurationMs(125_000, { variant: 'detailed' }), '2m 5s')
  })

  it('formatCompactTokenCount formats numbers consistently', () => {
    assert.equal(formatCompactTokenCount(undefined), '0')
    assert.equal(formatCompactTokenCount(0), '0')
    assert.equal(formatCompactTokenCount(850), '850')
    assert.equal(formatCompactTokenCount(1_000), '1k')
    assert.equal(formatCompactTokenCount(1_250), '1.3k')
    assert.equal(formatCompactTokenCount(125_400), '125k')
    assert.equal(formatCompactTokenCount(1_500_000), '1.5M')
    assert.equal(formatCompactTokenCount(2_000_000), '2M')
  })

  it('reduceMetisSessionEvents settles running toolCalls on turn_complete and state_change idle/error', () => {
    const base = { sessionId: 's-settle', protocol: 'acp' as const }
    const runningToolEvents: MetisSessionEvent[] = [
      { ...base, seq: 1, timestampMs: 1_000, kind: 'state_change', state: 'running' },
      {
        ...base,
        seq: 2,
        timestampMs: 1_100,
        kind: 'tool_call',
        callId: 'tc-1',
        name: 'run_command',
        brief: 'Run tests',
        startedAtMs: 1_100,
        status: 'running',
      },
      {
        ...base,
        seq: 3,
        timestampMs: 1_200,
        kind: 'tool_call',
        callId: 'tc-2',
        name: 'read_file',
        status: 'done',
      },
    ]

    const active = reduceMetisSessionEvents(undefined, runningToolEvents)
    assert.equal(active.toolCalls[0]?.status, 'running')
    assert.equal(active.toolCalls[0]?.brief, 'Run tests')
    assert.equal(active.toolCalls[0]?.startedAtMs, 1_100)
    assert.equal(active.toolCalls[1]?.status, 'done')

    // turn_complete without error settles running tools -> done
    const afterTurnDone = reduceMetisSessionEvents(active, [
      { ...base, seq: 4, timestampMs: 2_000, kind: 'turn_complete', stopReason: 'end_turn' },
    ])
    assert.equal(afterTurnDone.state, 'idle')
    assert.equal(afterTurnDone.toolCalls[0]?.status, 'done')
    assert.equal(afterTurnDone.toolCalls[1]?.status, 'done')

    // turn_complete with error settles running tools -> error
    const afterTurnError = reduceMetisSessionEvents(active, [
      { ...base, seq: 4, timestampMs: 2_000, kind: 'turn_complete', error: 'boom' },
    ])
    assert.equal(afterTurnError.state, 'error')
    assert.equal(afterTurnError.toolCalls[0]?.status, 'error')
    assert.equal(afterTurnError.toolCalls[1]?.status, 'done')

    // state_change: idle settles running tools -> done
    const afterStateIdle = reduceMetisSessionEvents(active, [
      { ...base, seq: 4, timestampMs: 2_000, kind: 'state_change', state: 'idle' },
    ])
    assert.equal(afterStateIdle.toolCalls[0]?.status, 'done')

    // state_change: error settles running tools -> error
    const afterStateError = reduceMetisSessionEvents(active, [
      { ...base, seq: 4, timestampMs: 2_000, kind: 'state_change', state: 'error' },
    ])
    assert.equal(afterStateError.toolCalls[0]?.status, 'error')
  })
})
