import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  AcpEnrichedToolCallSnapshot,
  AcpSessionEvent,
  AcpSessionEventEnvelope,
} from '../src/acp-service.ts'
import {
  ACP_PERSISTED_SLIM_VERSION,
  DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
  MIN_TOOL_CALL_OUTPUT_BYTES,
  capToolCallSnapshotOutput,
  estimateEventEnvelopeBytes,
  estimateEventsArrayBytes,
  extractPlainTextOnlyToolContent,
  resolveMaxToolOutputBytes,
  slimSessionEvent,
  slimSessionEventEnvelope,
  slimToolCallSnapshot,
  truncateUtf8HeadTail,
} from '../src/acp-event-slimmer.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'

const FIXED_NOW = () => 1_700_000_000_000

function makeToolEnvelope(
  tool: AcpEnrichedToolCallSnapshot,
  seq = 1,
  sessionId = 'acp-test-session',
): AcpSessionEventEnvelope {
  return {
    seq,
    timestamp: 1_700_000_000_000 + seq * 1000,
    event: {
      kind: 'tool_call',
      sessionId,
      tool,
    },
  }
}

function assertMetisEquivalence(
  envelopes: readonly AcpSessionEventEnvelope[],
  opts?: { readonly maxOutputBytes?: number; readonly deduplicate?: boolean },
  sessionId = 'acp-test-session',
): void {
  const slimmed = envelopes.map((env) => slimSessionEventEnvelope(env, opts))
  const before = normalizeAcpEventsToMetis(sessionId, envelopes, FIXED_NOW)
  const after = normalizeAcpEventsToMetis(sessionId, slimmed, FIXED_NOW)
  assert.deepEqual(after, before)
}

function captureConsoleWarnings(fn: () => void): string[] {
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  try {
    fn()
  } finally {
    console.warn = origWarn
  }
  return warnings
}

function hasBrokenSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const cu = text.charCodeAt(i)
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true
      }
      i += 1
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('acp-event-slimmer', () => {
  describe('constants & resolveMaxToolOutputBytes', () => {
    it('exports expected constants and resolves explicit/env budgets safely', () => {
      assert.equal(ACP_PERSISTED_SLIM_VERSION, 2)
      assert.equal(DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES, 256 * 1024)
      assert.equal(MIN_TOOL_CALL_OUTPUT_BYTES, 4 * 1024)

      assert.equal(resolveMaxToolOutputBytes(undefined, {}), DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES)
      assert.equal(
        resolveMaxToolOutputBytes(Number.POSITIVE_INFINITY, {}),
        Number.POSITIVE_INFINITY,
      )
      assert.equal(resolveMaxToolOutputBytes(65_536, {}), 65_536)
      assert.equal(resolveMaxToolOutputBytes(1024, {}), MIN_TOOL_CALL_OUTPUT_BYTES)
      assert.equal(resolveMaxToolOutputBytes(undefined, { METIS_ACP_MAX_TOOL_OUTPUT_BYTES: '32768' }), 32_768)
      assert.equal(resolveMaxToolOutputBytes(undefined, { METIS_ACP_MAX_TOOL_OUTPUT_BYTES: '512' }), MIN_TOOL_CALL_OUTPUT_BYTES)
      // Explicit value takes precedence over env
      assert.equal(
        resolveMaxToolOutputBytes(16_384, { METIS_ACP_MAX_TOOL_OUTPUT_BYTES: '65536' }),
        16_384,
      )

      const warnings = captureConsoleWarnings(() => {
        assert.equal(resolveMaxToolOutputBytes(0, {}), DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES)
        assert.equal(resolveMaxToolOutputBytes(-10, {}), DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES)
        assert.equal(resolveMaxToolOutputBytes(Number.NaN, {}), DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES)
        assert.equal(
          resolveMaxToolOutputBytes(undefined, { METIS_ACP_MAX_TOOL_OUTPUT_BYTES: 'not-a-number' }),
          DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
        )
        assert.equal(
          resolveMaxToolOutputBytes(undefined, { METIS_ACP_MAX_TOOL_OUTPUT_BYTES: '-500' }),
          DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
        )
      })
      assert.equal(warnings.length, 5)
    })
  })

  describe('truncateUtf8HeadTail', () => {
    it('passes through short text and Infinity without truncation', () => {
      const text = 'hello 世界 😀'
      assert.deepEqual(truncateUtf8HeadTail(text, 1024), {
        text,
        truncated: false,
        omittedBytes: 0,
      })
      assert.deepEqual(truncateUtf8HeadTail('x'.repeat(1_000_000), Number.POSITIVE_INFINITY), {
        text: 'x'.repeat(1_000_000),
        truncated: false,
        omittedBytes: 0,
      })
      const exactBytes = Buffer.byteLength(text, 'utf8')
      assert.deepEqual(truncateUtf8HeadTail(text, exactBytes), {
        text,
        truncated: false,
        omittedBytes: 0,
      })
    })

    it('enforces exact UTF-8 byte bound with zero replacement chars and surrogate-pair safety at 4 KiB and 256 KiB', () => {
      const unit = '头部日志-中文内容-😀🚀🔥-line\n'
      const huge4k = unit.repeat(400)
      const res4k = truncateUtf8HeadTail(huge4k, MIN_TOOL_CALL_OUTPUT_BYTES)
      assert.equal(res4k.truncated, true)
      assert.ok(res4k.omittedBytes > 0)
      assert.ok(
        Buffer.byteLength(res4k.text, 'utf8') <= MIN_TOOL_CALL_OUTPUT_BYTES,
        `expected <= ${MIN_TOOL_CALL_OUTPUT_BYTES}, got ${Buffer.byteLength(res4k.text, 'utf8')}`,
      )
      assert.equal(res4k.text.includes('\uFFFD'), false)
      assert.equal(hasBrokenSurrogates(res4k.text), false)
      assert.ok(res4k.text.includes('metis-acp: truncated'))
      assert.ok(res4k.text.startsWith('头部日志-中文内容-😀🚀🔥-line'))
      assert.ok(res4k.text.endsWith('line\n'))

      // Build > 300 KiB payload with mixed CJK & emoji
      const huge256k = `START-中文😀\n${unit.repeat(10_000)}END-尾部🚀`
      const res256k = truncateUtf8HeadTail(huge256k, DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES)
      assert.equal(res256k.truncated, true)
      assert.ok(res256k.omittedBytes > 0)
      assert.ok(
        Buffer.byteLength(res256k.text, 'utf8') <= DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES,
        `expected <= ${DEFAULT_MAX_TOOL_CALL_OUTPUT_BYTES}, got ${Buffer.byteLength(res256k.text, 'utf8')}`,
      )
      assert.equal(res256k.text.includes('\uFFFD'), false)
      assert.equal(hasBrokenSurrogates(res256k.text), false)
      assert.ok(res256k.text.startsWith('START-中文😀'))
      assert.ok(res256k.text.endsWith('END-尾部🚀'))
    })

    it('never splits 4-byte emoji or 3-byte CJK at any odd byte boundary', () => {
      const emojis = '😀'.repeat(2_000)
      for (const maxBytes of [3, 4, 5, 7, 15, 31, 63, 4095, 4096, 4097, 4098, 4099]) {
        const res = truncateUtf8HeadTail(emojis, maxBytes)
        assert.equal(res.truncated, true)
        assert.ok(Buffer.byteLength(res.text, 'utf8') <= maxBytes)
        assert.equal(res.text.includes('\uFFFD'), false)
        assert.equal(hasBrokenSurrogates(res.text), false)
        // Round-trip through Buffer utf8 must match identically
        assert.equal(Buffer.from(res.text, 'utf8').toString('utf8'), res.text)
      }

      const cjk = '汉'.repeat(2_000)
      for (const maxBytes of [2, 3, 4, 5, 4096, 4097, 4098]) {
        const res = truncateUtf8HeadTail(cjk, maxBytes)
        assert.equal(res.truncated, true)
        assert.ok(Buffer.byteLength(res.text, 'utf8') <= maxBytes)
        assert.equal(res.text.includes('\uFFFD'), false)
        assert.equal(hasBrokenSurrogates(res.text), false)
        assert.equal(Buffer.from(res.text, 'utf8').toString('utf8'), res.text)
      }
    })
  })

  describe('extractPlainTextOnlyToolContent', () => {
    it('joins non-empty plain text blocks with newline and rejects non-plain blocks', () => {
      assert.equal(extractPlainTextOnlyToolContent(undefined), undefined)
      assert.equal(extractPlainTextOnlyToolContent([]), undefined)
      assert.equal(extractPlainTextOnlyToolContent([{ type: 'text', text: '' }]), undefined)
      assert.equal(
        extractPlainTextOnlyToolContent([
          { type: 'text', text: 'line1' },
          { type: 'text', text: '' },
          { type: 'content', content: { type: 'text', text: 'line2' } },
        ]),
        'line1\nline2',
      )

      // Direct diff, nested diff, locations, terminal, session, image, resource, _meta must all return undefined
      assert.equal(
        extractPlainTextOnlyToolContent([
          { type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' },
        ]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([
          { type: 'content', content: { type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' } },
        ]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([
          { type: 'text', text: 'ok', locations: [{ path: 'src/a.ts', line: 1 }] },
        ]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([{ type: 'terminal', terminalId: 'term-1' }]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([{ type: 'session', sessionId: 'sess-child' }]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([{ type: 'image', data: 'abc', mimeType: 'image/png' }]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([{ type: 'resource', resource: { uri: 'file:///a' } }]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([{ type: 'text', text: 'ok', _meta: { k: 1 } }]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([
          { type: 'content', content: { type: 'text', text: 'ok', path: 'src/a.ts' } },
        ]),
        undefined,
      )
      assert.equal(
        extractPlainTextOnlyToolContent([
          { type: 'text', text: 'plain' },
          { type: 'terminal', terminalId: 't-1' },
        ]),
        undefined,
      )

      // Exhaustive forbidden-key check matching Stream A specification
      const forbiddenKeys = [
        'diff',
        'path',
        'oldText',
        'newText',
        'old_text',
        'new_text',
        'before',
        'after',
        'unified',
        'patch',
        'locations',
        'terminal',
        'terminalId',
        'session',
        'sessionId',
        'image',
        'data',
        'resource',
        '_meta',
      ] as const
      for (const key of forbiddenKeys) {
        assert.equal(
          extractPlainTextOnlyToolContent([{ type: 'text', text: 'x', [key]: 'v' }]),
          undefined,
          `expected direct block with forbidden key "${key}" to return undefined`,
        )
        assert.equal(
          extractPlainTextOnlyToolContent([
            { type: 'content', content: { type: 'text', text: 'x', [key]: 'v' } },
          ]),
          undefined,
          `expected wrapped block with forbidden key "${key}" to return undefined`,
        )
      }
    })
  })

  describe('two-stage streaming merge & deduplication fidelity (normalizeAcpEventsToMetis)', () => {
    it('prevents in_progress partial output from shadowing final rawOutput across two-stage cap -> merge -> slim', () => {
      const inProgress: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-stream-1',
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
        streaming: true,
        textContent: 'partial',
        outputTail: 'partial',
        content: [{ type: 'text', text: 'partial' }],
      }
      const completed: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-stream-1',
        name: 'run_command',
        kind: 'execute',
        status: 'completed',
        streaming: false,
        rawOutput: 'FINAL',
        textContent: 'FINAL',
        outputTail: 'FINAL',
        content: [{ type: 'content', content: { type: 'text', text: 'FINAL' } }],
      }

      // Stage 1: capToolCallSnapshotOutput does NOT strip textContent/content/outputTail
      const capped1 = capToolCallSnapshotOutput(inProgress)
      const capped2 = capToolCallSnapshotOutput(completed)
      assert.equal(capped2.textContent, 'FINAL')
      assert.equal(capped2.outputTail, 'FINAL')
      assert.ok(Array.isArray(capped2.content))

      // Merge (equivalent to mergeToolCallSnapshots preserving next's fields)
      const merged: AcpEnrichedToolCallSnapshot = {
        ...capped1,
        ...capped2,
      }
      // Stage 2: deduplicate merged final snapshot
      const slimmed = slimToolCallSnapshot(merged)
      assert.equal(slimmed.rawOutput, 'FINAL')
      assert.equal(slimmed.textContent, undefined)
      assert.equal(slimmed.content, undefined)
      // Short non-streaming outputTail (<= 500) must be preserved for MetisToolCallEvent deepEqual
      assert.equal(slimmed.outputTail, 'FINAL')

      const metisBefore = normalizeAcpEventsToMetis('sess-1', [makeToolEnvelope(merged)], FIXED_NOW)
      const metisAfter = normalizeAcpEventsToMetis('sess-1', [makeToolEnvelope(slimmed)], FIXED_NOW)
      assert.deepEqual(metisAfter, metisBefore)
      assert.equal(metisAfter.length, 1)
      const first = metisAfter[0]
      assert.equal(first?.kind, 'tool_call')
      if (first?.kind === 'tool_call') {
        assert.equal(first.outputPreview, 'FINAL')
        assert.equal(first.outputTail, 'FINAL')
      }
    })

    it('preserves short (<= 500) outputTail and strips long (> 500, <= 16 KiB) or streaming outputTail with 100% Metis deepEqual', () => {
      const shortText = 'short output <= 500 chars'
      const shortTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-short',
        name: 'bash',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'echo hi' },
        rawOutput: shortText,
        textContent: shortText,
        content: [{ type: 'text', text: shortText }],
        outputTail: shortText,
      }
      const slimShort = slimToolCallSnapshot(shortTool)
      assert.equal(slimShort.rawOutput, shortText)
      assert.equal(slimShort.textContent, undefined)
      assert.equal(slimShort.content, undefined)
      assert.equal(slimShort.outputTail, shortText)
      assertMetisEquivalence([makeToolEnvelope(shortTool)])

      // Short text WITH streaming: true -> outputTail CAN be stripped because host-runtime-events regenerates it when streaming === true
      const shortStreamingTool: AcpEnrichedToolCallSnapshot = {
        ...shortTool,
        toolCallId: 'call-short-stream',
        status: 'in_progress',
        streaming: true,
      }
      const slimShortStream = slimToolCallSnapshot(shortStreamingTool)
      assert.equal(slimShortStream.outputTail, undefined)
      assertMetisEquivalence([makeToolEnvelope(shortStreamingTool)])

      // Long text (> 500 chars, <= 16 KiB) -> outputTail stripped, MetisToolCallEvent 100% deepEqual
      const longText = 'L'.repeat(1_200)
      const longTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-long',
        name: 'bash',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'cat log.txt' },
        rawOutput: longText,
        textContent: longText,
        content: [{ type: 'content', content: { type: 'text', text: longText } }],
        outputTail: longText,
      }
      const slimLong = slimToolCallSnapshot(longTool)
      assert.equal(slimLong.rawOutput, longText)
      assert.equal(slimLong.textContent, undefined)
      assert.equal(slimLong.content, undefined)
      assert.equal(slimLong.outputTail, undefined)
      assertMetisEquivalence([makeToolEnvelope(longTool)])

      // Boundary checks around MAX_PREVIEW_CHARS (500) and MAX_OUTPUT_TAIL_CHARS (16 KiB)
      for (const len of [500, 501, 16 * 1024, 16 * 1024 + 1]) {
        const payload = 'B'.repeat(len)
        const boundaryTool: AcpEnrichedToolCallSnapshot = {
          toolCallId: `call-boundary-${len}`,
          name: 'bash',
          kind: 'execute',
          status: 'completed',
          rawOutput: payload,
          textContent: payload,
          content: [{ type: 'text', text: payload }],
          outputTail: payload,
        }
        const slimBoundary = slimToolCallSnapshot(boundaryTool)
        const expectDropped = len > 500 && len <= 16 * 1024
        assert.equal(slimBoundary.outputTail, expectDropped ? undefined : payload)
        assertMetisEquivalence([makeToolEnvelope(boundaryTool)])
      }

      // Idempotency: slimming twice returns exact same reference
      assert.equal(slimToolCallSnapshot(slimLong), slimLong)
    })

    it('deduplicates content when rawOutput is absent and preserves textContent', () => {
      const text = 'only-text-content-'.repeat(40)
      const tool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-no-raw',
        name: 'read_file',
        kind: 'read',
        status: 'completed',
        rawInput: { path: 'src/index.ts' },
        textContent: text,
        content: [{ type: 'text', text }],
        outputTail: text,
      }
      const slimmed = slimToolCallSnapshot(tool)
      assert.equal(slimmed.textContent, text)
      assert.equal(slimmed.content, undefined)
      assert.equal(slimmed.outputTail, undefined)
      assertMetisEquivalence([makeToolEnvelope(tool)])
    })
  })

  describe('structured rawOutput & non-plain content blocks fidelity', () => {
    it('preserves textContent on structured rawOutput ({ content, exitCode } and { stdout, stderr }) while stripping redundant plain content', () => {
      const structuredContentTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-struct-1',
        name: 'read_file',
        kind: 'read',
        status: 'completed',
        rawInput: { path: 'README.md' },
        rawOutput: { content: 'hi', exitCode: 0 },
        textContent: 'hi',
        content: [{ type: 'text', text: 'hi' }],
      }
      const slim1 = slimToolCallSnapshot(structuredContentTool)
      assert.deepEqual(slim1.rawOutput, { content: 'hi', exitCode: 0 })
      assert.equal(slim1.textContent, 'hi')
      assert.equal(slim1.content, undefined)
      assertMetisEquivalence([makeToolEnvelope(structuredContentTool)])

      const splitStreamTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-struct-2',
        name: 'run_command',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'pnpm test' },
        rawOutput: { stdout: 'out', stderr: 'err', exitCode: 1 },
        textContent: 'out\nerr',
        content: [{ type: 'content', content: { type: 'text', text: 'out\nerr' } }],
      }
      const slim2 = slimToolCallSnapshot(splitStreamTool)
      assert.deepEqual(slim2.rawOutput, { stdout: 'out', stderr: 'err', exitCode: 1 })
      assert.equal(slim2.textContent, 'out\nerr')
      assert.equal(slim2.content, undefined)
      assertMetisEquivalence([makeToolEnvelope(splitStreamTool)])
    })

    it('preserves direct diff, nested diff, locations, terminal, and session content blocks losslessly', () => {
      const directDiffTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-diff-direct',
        name: 'edit_file',
        kind: 'edit',
        status: 'completed',
        rawOutput: 'Applied edit',
        textContent: 'Applied edit',
        content: [
          {
            type: 'diff',
            path: 'src/app.ts',
            oldText: 'const a = 1\n',
            newText: 'const a = 2\n',
          },
        ],
      }
      const slimDirectDiff = slimToolCallSnapshot(directDiffTool)
      assert.deepEqual(slimDirectDiff.content, directDiffTool.content)
      assert.equal(slimDirectDiff.textContent, undefined)
      assertMetisEquivalence([makeToolEnvelope(directDiffTool)])

      const nestedDiffTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-diff-nested',
        name: 'edit_file',
        kind: 'edit',
        status: 'completed',
        rawOutput: 'Applied nested edit',
        textContent: 'Applied nested edit',
        content: [
          {
            type: 'content',
            content: {
              type: 'diff',
              path: 'src/nested.ts',
              oldText: 'old line\n',
              newText: 'new line\n',
            },
          },
        ],
      }
      const slimNestedDiff = slimToolCallSnapshot(nestedDiffTool)
      assert.deepEqual(slimNestedDiff.content, nestedDiffTool.content)
      assertMetisEquivalence([makeToolEnvelope(nestedDiffTool)])

      const mixedSpecialTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-special-blocks',
        name: 'delegate',
        kind: 'other',
        status: 'completed',
        rawOutput: 'done',
        textContent: 'done',
        content: [
          { type: 'text', text: 'done', locations: [{ path: 'src/x.ts', line: 10 }] },
          { type: 'terminal', terminalId: 'term-42' },
          { type: 'session', sessionId: 'child-sess-9' },
        ],
      }
      const slimSpecial = slimToolCallSnapshot(mixedSpecialTool)
      assert.deepEqual(slimSpecial.content, mixedSpecialTool.content)
      assertMetisEquivalence([makeToolEnvelope(mixedSpecialTool)])
    })
  })

  describe('oversized capping for structured rawOutput, diff blocks, streaming, rawInput & non-tool events', () => {
    it('caps oversized structured rawOutput proportionally with perFieldFloor and falls back to string if non-text keys still exceed cap', () => {
      const cap = MIN_TOOL_CALL_OUTPUT_BYTES // 4 KiB
      const hugeStdoutTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-huge-struct',
        name: 'run_command',
        kind: 'execute',
        status: 'completed',
        rawOutput: {
          stdout: 'STDOUT-中文-😀-'.repeat(1_000),
          stderr: 'short stderr message',
          exitCode: 1,
        },
      }
      const slimmed = slimToolCallSnapshot(hugeStdoutTool, { maxOutputBytes: cap })
      assert.equal(slimmed.truncated, true)
      assert.equal(typeof slimmed.rawOutput, 'object')
      assert.ok(slimmed.rawOutput !== null)
      const rec = slimmed.rawOutput as Record<string, unknown>
      // Small stderr preserved completely while huge stdout is truncated
      assert.equal(rec.stderr, 'short stderr message')
      assert.equal(rec.exitCode, 1)
      assert.equal(typeof rec.stdout, 'string')
      assert.ok((rec.stdout as string).includes('metis-acp: truncated'))
      assert.ok(Buffer.byteLength(JSON.stringify(slimmed.rawOutput), 'utf8') <= cap)

      // Both stdout and stderr oversized -> neither starved below perFieldFloor
      const bothHugeTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-both-huge',
        name: 'run_command',
        kind: 'execute',
        status: 'completed',
        rawOutput: {
          stdout: 'A'.repeat(100_000),
          stderr: 'B'.repeat(2_500),
          exitCode: 2,
        },
      }
      const slimBoth = slimToolCallSnapshot(bothHugeTool, { maxOutputBytes: cap })
      assert.equal(slimBoth.truncated, true)
      assert.equal(typeof slimBoth.rawOutput, 'object')
      const bothRec = slimBoth.rawOutput as Record<string, unknown>
      assert.ok(Buffer.byteLength(bothRec.stderr as string, 'utf8') >= 1_500)
      assert.ok(Buffer.byteLength(JSON.stringify(slimBoth.rawOutput), 'utf8') <= cap)

      // Non-text giant payload degrades to truncated JSON string within cap
      const hugeNonTextTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-huge-nontext',
        name: 'query_db',
        kind: 'mcp',
        status: 'completed',
        rawOutput: {
          rows: Array.from({ length: 400 }, (_, i) => ({ id: i, label: `row-${i}-payload` })),
        },
      }
      const slimNonText = slimToolCallSnapshot(hugeNonTextTool, { maxOutputBytes: cap })
      assert.equal(slimNonText.truncated, true)
      assert.equal(typeof slimNonText.rawOutput, 'string')
      assert.ok(Buffer.byteLength(slimNonText.rawOutput as string, 'utf8') <= cap)

      // Structured rawOutput with content: [{ type: 'text', text }] and multi-line newlines stays structured <= cap
      const structuredContentArrTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-struct-content-arr',
        name: 'mcp_fetch',
        kind: 'mcp',
        status: 'completed',
        rawOutput: {
          content: [{ type: 'text', text: 'line-with-newline\n'.repeat(1_000) }],
          isError: false,
        },
      }
      const slimStructArr = slimToolCallSnapshot(structuredContentArrTool, { maxOutputBytes: cap })
      assert.equal(slimStructArr.truncated, true)
      assert.equal(typeof slimStructArr.rawOutput, 'object')
      assert.ok(Buffer.byteLength(JSON.stringify(slimStructArr.rawOutput), 'utf8') <= cap)

      // Oversized 3-copy string output: deduplicate: false caps all 3 without dropping, deduplicate: true collapses to rawOutput
      const oversizedStr = 'Z'.repeat(10_000)
      const threeCopyOversized: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-3copy-oversized',
        name: 'bash',
        kind: 'execute',
        status: 'completed',
        rawOutput: oversizedStr,
        textContent: oversizedStr,
        content: [{ type: 'text', text: oversizedStr }],
      }
      const capOnly = slimToolCallSnapshot(threeCopyOversized, {
        maxOutputBytes: cap,
        deduplicate: false,
      })
      assert.equal(capOnly.truncated, true)
      assert.equal(typeof capOnly.rawOutput, 'string')
      assert.equal(capOnly.textContent, capOnly.rawOutput)
      assert.ok(Array.isArray(capOnly.content))
      assert.ok(Buffer.byteLength(capOnly.rawOutput as string, 'utf8') <= cap)

      const capAndDedup = slimToolCallSnapshot(threeCopyOversized, { maxOutputBytes: cap })
      assert.equal(capAndDedup.truncated, true)
      assert.equal(capAndDedup.rawOutput, capOnly.rawOutput)
      assert.equal(capAndDedup.textContent, undefined)
      assert.equal(capAndDedup.content, undefined)
    })

    it('caps oversized direct and nested diff block fields without breaking block structure', () => {
      const cap = MIN_TOOL_CALL_OUTPUT_BYTES
      const hugeOld = 'old-line-中文-😀\n'.repeat(1_000)
      const tool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-huge-diff',
        name: 'edit_file',
        kind: 'edit',
        status: 'completed',
        content: [
          { type: 'diff', path: 'src/direct.ts', oldText: hugeOld, newText: 'small' },
          {
            type: 'content',
            content: { type: 'diff', path: 'src/nested.ts', unified: hugeOld },
          },
        ],
      }
      const slimmed = slimToolCallSnapshot(tool, { maxOutputBytes: cap })
      assert.equal(slimmed.truncated, true)
      assert.ok(Array.isArray(slimmed.content))
      const direct = slimmed.content[0] as Record<string, unknown>
      const nestedWrapper = slimmed.content[1] as { type: string; content: Record<string, unknown> }
      assert.equal(direct.type, 'diff')
      assert.equal(direct.path, 'src/direct.ts')
      assert.equal(direct.newText, 'small')
      assert.ok(Buffer.byteLength(direct.oldText as string, 'utf8') <= cap)
      assert.equal(hasBrokenSurrogates(direct.oldText as string), false)

      assert.equal(nestedWrapper.type, 'content')
      assert.equal(nestedWrapper.content.type, 'diff')
      assert.equal(nestedWrapper.content.path, 'src/nested.ts')
      assert.ok(Buffer.byteLength(nestedWrapper.content.unified as string, 'utf8') <= cap)
      assert.equal(hasBrokenSurrogates(nestedWrapper.content.unified as string), false)
    })

    it('applies 2x emergency cap for streaming tools and never truncates rawInput or message_chunk image attachments', () => {
      const cap = MIN_TOOL_CALL_OUTPUT_BYTES // 4 KiB -> streaming emergency cap is 8 KiB
      const sixKb = 'S'.repeat(6 * 1024)
      const streamingTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-stream-cap',
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
        streaming: true,
        textContent: sixKb,
      }
      // 6 KiB <= 8 KiB streaming emergency cap -> NOT truncated
      const cappedStream = capToolCallSnapshotOutput(streamingTool, cap)
      assert.equal(cappedStream, streamingTool)

      // 10 KiB > 8 KiB streaming emergency cap -> truncated to <= 8 KiB
      const tenKbTool: AcpEnrichedToolCallSnapshot = {
        ...streamingTool,
        textContent: 'S'.repeat(10 * 1024),
      }
      const cappedTenKb = capToolCallSnapshotOutput(tenKbTool, cap)
      assert.equal(cappedTenKb.truncated, true)
      assert.ok(Buffer.byteLength(cappedTenKb.textContent!, 'utf8') <= cap * 2)

      // rawInput is NEVER truncated even if multi-megabyte
      const hugeRawInput = { path: 'src/big.ts', content: 'W'.repeat(600 * 1024) }
      const writeTool: AcpEnrichedToolCallSnapshot = {
        toolCallId: 'call-write-big',
        name: 'write_to_file',
        kind: 'edit',
        status: 'completed',
        rawInput: hugeRawInput,
        rawOutput: 'ok',
        textContent: 'ok',
      }
      const slimWrite = slimToolCallSnapshot(writeTool, { maxOutputBytes: cap })
      assert.equal(slimWrite.rawInput, hugeRawInput)
      assert.equal(slimWrite.truncated, undefined)

      // message_chunk with large base64 image attachment is completely untouched
      const hugeImageData = 'iVBORw0KGgo'.repeat(40_000)
      const messageChunkEvent: AcpSessionEvent = {
        kind: 'message_chunk',
        sessionId: 'sess-img',
        role: 'user',
        text: '请看这张截图',
        attachments: [
          {
            type: 'image',
            mediaType: 'image/png',
            data: hugeImageData,
            name: 'screenshot.png',
            bytes: hugeImageData.length,
          },
        ],
      }
      const msgEnvelope: AcpSessionEventEnvelope = {
        seq: 1,
        timestamp: 1_700_000_000_000,
        event: messageChunkEvent,
      }
      assert.equal(slimSessionEvent(messageChunkEvent, { maxOutputBytes: cap }), messageChunkEvent)
      assert.equal(slimSessionEventEnvelope(msgEnvelope, { maxOutputBytes: cap }), msgEnvelope)
    })
  })

  describe('estimateEventEnvelopeBytes & estimateEventsArrayBytes', () => {
    it('estimates memory proportionally without JSON.stringify, handles deep/wide/cyclic objects safely', () => {
      assert.equal(estimateEventsArrayBytes([]), 0)

      const smallEnv = makeToolEnvelope({
        toolCallId: 'call-est-1',
        name: 'bash',
        rawOutput: 'ok',
      })
      const largeEnv = makeToolEnvelope(
        {
          toolCallId: 'call-est-2',
          name: 'bash',
          rawOutput: 'X'.repeat(50_000),
        },
        2,
      )
      const smallBytes = estimateEventEnvelopeBytes(smallEnv)
      const largeBytes = estimateEventEnvelopeBytes(largeEnv)
      assert.ok(smallBytes > 0)
      assert.ok(largeBytes >= 100_000, `expected >= 100000 for 50k chars, got ${largeBytes}`)
      assert.equal(estimateEventsArrayBytes([smallEnv, largeEnv]), smallBytes + largeBytes)

      // Extrapolates wide arrays beyond 64-item sample window
      const arr64Env = makeToolEnvelope({
        toolCallId: 'call-arr-64',
        rawOutput: Array.from({ length: 64 }, () => 'item-payload-1234567890'),
      })
      const arr512Env = makeToolEnvelope({
        toolCallId: 'call-arr-512',
        rawOutput: Array.from({ length: 512 }, () => 'item-payload-1234567890'),
      })
      const est64 = estimateEventEnvelopeBytes(arr64Env)
      const est512 = estimateEventEnvelopeBytes(arr512Env)
      assert.ok(est512 > est64 * 5, `expected extrapolated 512-item estimate (${est512}) > 5x 64-item (${est64})`)

      // Deep nesting (> maxDepth = 6) terminates cleanly
      let deep: Record<string, unknown> = { leaf: 'end' }
      for (let i = 0; i < 25; i += 1) {
        deep = { child: deep }
      }
      const deepEnv = makeToolEnvelope({
        toolCallId: 'call-deep',
        rawOutput: deep,
      })
      const deepBytes = estimateEventEnvelopeBytes(deepEnv)
      assert.ok(Number.isFinite(deepBytes) && deepBytes > 0)

      // Cyclic reference does NOT throw (proves JSON.stringify is never used)
      const cyclic: Record<string, unknown> = { label: 'cycle' }
      cyclic.self = cyclic
      const cyclicEnv = makeToolEnvelope({
        toolCallId: 'call-cyclic',
        rawOutput: cyclic,
      })
      const cyclicBytes = estimateEventEnvelopeBytes(cyclicEnv)
      assert.ok(Number.isFinite(cyclicBytes) && cyclicBytes > 0)
    })
  })
})
