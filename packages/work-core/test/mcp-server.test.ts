import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, it } from 'node:test'
import {
  createWorkDispatcher,
  createWorkKernel,
  createWorkMcpServer,
  getWorkMcpToolDefinitions,
  getWorkMcpToolsByteSize,
  isHumanActor,
  isReadOnlyMcpRole,
  type JsonRpcResponse,
  MAX_MCP_TOOLS_LIST_BYTES,
  MockExecutorDriver,
  runWorkCli,
  SCHEMA_VERSION,
  serveWorkMcpStdio,
  WORK_MCP_TOOL_DEFINITIONS,
  WorkKernelError,
  WRITE_ENABLED_MCP_ROLES,
  type WorkMcpRole,
} from '../src/index.ts'
import { parseWorkMcpStdioArgs, runWorkMcpStdioCli } from '../src/mcp/stdio.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

function parseToolPayload(resp: JsonRpcResponse | null): unknown {
  assert.ok(resp !== null, 'expected JSON-RPC response')
  assert.equal(resp.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(resp.error)}`)
  const result = resp.result as {
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>
    readonly structuredContent?: unknown
    readonly isError?: boolean
  }
  assert.equal(result.isError, false)
  assert.equal(result.content[0]?.type, 'text')
  return JSON.parse(result.content[0]!.text)
}

describe('Phase 2A Ultra-Slim 4-Verb Local MCP Server & Stdio Transport', () => {
  it('enforces exact 4-verb catalog <= 2560 bytes (target <= 2048 B) and strips work_mutate in ask mode', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const fullServer = createWorkMcpServer(kernel, { role: 'execute' })
    const fullList = fullServer.listTools()
    const fullJson = JSON.stringify(fullList)
    const fullBytes = Buffer.byteLength(fullJson, 'utf8')

    assert.equal(fullList.tools.length, 4)
    assert.deepEqual(
      fullList.tools.map((tool) => tool.name),
      ['work_query', 'work_mutate', 'work_recall', 'work_signal'],
    )
    assert.ok(
      fullBytes <= MAX_MCP_TOOLS_LIST_BYTES,
      `tools/list JSON must be <= ${MAX_MCP_TOOLS_LIST_BYTES} bytes, got ${fullBytes}`,
    )
    assert.ok(fullBytes <= 2048, `tools/list JSON should stay <= 2048 bytes (~1.85 KiB), got ${fullBytes}`)

    const askServer = createWorkMcpServer(kernel, { role: 'ask' })
    const askList = askServer.listTools()
    const askBytes = Buffer.byteLength(JSON.stringify(askList), 'utf8')
    assert.equal(askList.tools.length, 3)
    assert.deepEqual(
      askList.tools.map((tool) => tool.name),
      ['work_query', 'work_recall', 'work_signal'],
    )
    assert.ok(askBytes < fullBytes)
  })

  it('handles full JSON-RPC 2.0 round-trip across initialize, ping, tools/list, and all 4 verbs', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T14:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const mockExec = new MockExecutorDriver({ id: 'mock', clock })
    const dispatcher = createWorkDispatcher({ kernel, executors: [mockExec] })
    const server = createWorkMcpServer(kernel, { role: 'execute', dispatcher })

    // 1. initialize, notifications/initialized, ping, tools/list
    const initResp = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal(initResp?.id, 1)
    assert.equal((initResp?.result as { serverInfo: { name: string } }).serverInfo.name, 'metis-work-core')

    const notifResp = await server.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    assert.equal(notifResp, null)

    const pingResp = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.deepEqual(pingResp?.result, {})

    const listResp = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    assert.equal(
      Buffer.byteLength(JSON.stringify(listResp?.result), 'utf8') <= MAX_MCP_TOOLS_LIST_BYTES,
      true,
    )

    // 2. work_mutate: create, update, transition, artifact, edge, mount, handback
    const created1 = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: {
            op: 'create',
            data: {
              title: 'Build local MCP server',
              summary: 'Four orthogonal verbs under 2.5 KiB',
              status: 'ready',
              projectKey: 'metis',
            },
          },
        },
      }),
    ) as { work: { id: string; revision: number } }
    const w1Id = created1.work.id

    const created2 = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: {
            op: 'create',
            data: {
              title: 'Learn FSRS spaced repetition',
              cadence: 'decaying',
              status: 'ready',
              projectKey: 'learning',
              skipDedup: true,
            },
          },
        },
      }),
    ) as { work: { id: string } }
    const w2Id = created2.work.id

    parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: {
            op: 'edge',
            id: w1Id,
            data: { toId: w2Id, kind: 'relates_to', reason: 'cross-project link' },
          },
        },
      }),
    )

    const artRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: {
            op: 'artifact',
            id: w1Id,
            data: {
              kind: 'decision',
              title: 'MCP budget decision',
              l1Summary: 'Strictly cap tools/list at 2.5 KiB',
              content: 'FULL_CAS_PAYLOAD_FOR_RECALL_VERIFICATION_0123456789',
            },
          },
        },
      }),
    ) as { artifact: { id: string } }

    parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: {
            op: 'mount',
            id: w1Id,
            data: { driver: 'null' },
          },
        },
      }),
    )

    // 3. work_query: show, list, ready, frontier, digest, status
    const showRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'work_query', arguments: { op: 'show', id: w1Id } },
      }),
    ) as { work: { id: string }; artifacts: Array<{ id: string }> }
    assert.equal(showRes.work.id, w1Id)
    assert.equal(showRes.artifacts.length, 1)

    const readyRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'work_query', arguments: { op: 'frontier' } },
      }),
    ) as { frontier: Array<{ work: { id: string } }> }
    assert.ok(readyRes.frontier.length >= 2)

    const digestRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'work_query', arguments: { op: 'digest' } },
      }),
    ) as { attentionLevel: string }
    assert.equal(digestRes.attentionLevel, 'L2')

    const statusRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: { name: 'work_query', arguments: { op: 'status' } },
      }),
    ) as { schemaVersion: number; pool: { maxWorkers: number } }
    assert.equal(statusRes.schemaVersion, SCHEMA_VERSION)
    assert.equal(statusRes.pool.maxWorkers, 3)

    // 4. work_recall: search, artifact L1/L3, events
    const searchRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'work_recall', arguments: { op: 'search', q: 'MCP budget' } },
      }),
    ) as { hits: Array<{ id: string }> }
    assert.ok(searchRes.hits.length >= 1)

    const l3Res = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'work_recall',
          arguments: { op: 'artifact', id: artRes.artifact.id, layer: 'l3', maxBytes: 16 },
        },
      }),
    ) as { cas: { content: string; truncated: boolean } }
    assert.equal(l3Res.cas.content, 'FULL_CAS_PAYLOAD')
    assert.equal(l3Res.cas.truncated, true)

    const eventsRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'work_recall', arguments: { op: 'events', id: w1Id } },
      }),
    ) as { events: Array<{ type: string }> }
    assert.ok(eventsRes.events.some((e) => e.type === 'artifact.recorded'))

    // 5. work_signal: human_action, friction, andon, review_rating, ack_read + handback
    const disp = await dispatcher.dispatchWork(w1Id as `wrk_${string}`, {
      kind: 'execute',
      channelId: 'desktop',
      threadKey: 'th-mcp-1',
    })
    assert.equal(disp.dispatched, true)
    await dispatcher.deliverInputToRun(disp.run.id, { from: 'human', text: 'Ping worker' })

    const ackRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'work_signal',
          arguments: { op: 'ack_read', runId: disp.run.id, payload: { count: 1 } },
        },
      }),
    ) as { run: { inputsRead: number } }
    assert.equal(ackRes.run.inputsRead, 1)

    const andonRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'work_signal',
          arguments: { op: 'andon', workId: w1Id, summary: 'Need human approval on API break' },
        },
      }),
    ) as { outboxItem: { target: string } }
    assert.equal(andonRes.outboxItem.target, 'attention:L3')

    const ratingRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'work_signal',
          arguments: { op: 'review_rating', workId: w2Id, payload: { rating: 'good' } },
        },
      }),
    ) as { work: { status: string }; rating: string }
    assert.equal(ratingRes.rating, 'good')
    assert.equal(ratingRes.work.status, 'done')

    const handbackRes = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: {
            op: 'handback',
            id: disp.run.id,
            data: { reason: 'Escalate new scope to router', channelId: 'desktop', threadKey: 'th-mcp-1' },
          },
        },
      }),
    ) as { deactivatedSubscriptions: number; queueLength: number }
    assert.equal(handbackRes.deactivatedSubscriptions, 1)
    assert.equal(handbackRes.queueLength, 1)
  })

  it('hard-rejects hostile work_mutate escalation in ask mode with ERR_FORBIDDEN_IN_ASK_MODE and zero ledger mutations', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const existing = (await kernel.createWork({ title: 'Immutable target work', status: 'ready' })).work
    const worksBefore = kernel.listWorks().length
    const eventsBefore = kernel.listEvents().length

    // Even if a caller passes allowedVerbs including work_mutate alongside role:'ask', role ceiling strips it!
    const askServer = createWorkMcpServer(kernel, {
      role: 'ask',
      allowedVerbs: ['work_query', 'work_mutate', 'work_recall', 'work_signal'],
      boundWorkId: existing.id,
    })

    assert.equal(askServer.isReadOnlyRole, true)
    assert.ok(!askServer.allowedVerbs.includes('work_mutate'))
    assert.ok(!askServer.listTools().tools.some((tool) => tool.name === 'work_mutate'))

    const hostileCalls = [
      { op: 'create', data: { title: 'Unauthorized work injection' } },
      { op: 'update', id: existing.id, data: { title: 'Hacked title' } },
      { op: 'transition', id: existing.id, data: { status: 'done' } },
      { op: 'compost', id: existing.id, data: { reason: 'destructive' } },
    ]

    for (let i = 0; i < hostileCalls.length; i += 1) {
      const resp = await askServer.handleRequest({
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: { name: 'work_mutate', arguments: hostileCalls[i] },
      })
      assert.equal(resp?.error?.code, -32003)
      assert.equal(resp?.error?.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')
      assert.ok(resp?.error?.message.includes('ERR_FORBIDDEN_IN_ASK_MODE'))
    }

    // Mutating work_signal(review_rating) is also blocked in ask mode
    const ratingResp = await askServer.handleRequest({
      jsonrpc: '2.0',
      id: 200,
      method: 'tools/call',
      params: {
        name: 'work_signal',
        arguments: { op: 'review_rating', workId: existing.id, payload: { rating: 'easy' } },
      },
    })
    assert.equal(ratingResp?.error?.code, -32003)
    assert.equal(ratingResp?.error?.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')

    // Ledger must be 100% untouched!
    assert.equal(kernel.listWorks().length, worksBefore)
    assert.equal(kernel.listEvents().length, eventsBefore)
    assert.equal(kernel.requireWork(existing.id).title, 'Immutable target work')
    assert.equal(kernel.requireWork(existing.id).status, 'ready')

    // Read-only work_query still works seamlessly
    const showRes = parseToolPayload(
      await askServer.handleRequest({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: { name: 'work_query', arguments: { op: 'show' } },
      }),
    ) as { work: { id: string } }
    assert.equal(showRes.work.id, existing.id)
  })

  it('serves stdio NDJSON over in-memory streams with malformed/oversized guards and metis work mcp CLI', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'Stdio transport work 中文', status: 'ready' })).work

    // 1. Direct serveWorkMcpStdio test with malformed JSON, oversized line guard, and chunked UTF-8 recovery
    const input = new PassThrough()
    const output = new PassThrough()
    const outChunks: Buffer[] = []
    output.on('data', (chunk: Buffer) => outChunks.push(chunk))

    const server = createWorkMcpServer(kernel, { role: 'execute' })
    const servePromise = serveWorkMcpStdio({
      server,
      input,
      output,
      maxMessageBytes: 512,
    })

    // Malformed JSON -> -32700 parse error
    input.write('{not valid json}\n')
    // Notification -> no response line emitted
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    // Oversized line (> 512 bytes) -> -32600 ERR_MCP_INVALID_REQUEST, then clean recovery!
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', params: { pad: 'A'.repeat(1024) } })}\n`)
    // Multi-byte UTF-8 split across chunks -> intact decode & valid response!
    const validLine = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'work_recall', arguments: { op: 'search', q: '中文' } } })}\n`,
      'utf8',
    )
    input.write(validLine.subarray(0, validLine.byteLength - 8))
    input.write(validLine.subarray(validLine.byteLength - 8))
    input.end()

    await servePromise

    const lines = Buffer.concat(outChunks)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as JsonRpcResponse)

    assert.equal(lines.length, 3)
    assert.equal(lines[0]?.error?.code, -32700)
    assert.equal(lines[1]?.error?.code, -32600)
    assert.equal(lines[1]?.error?.data?.code, 'ERR_MCP_INVALID_REQUEST')
    assert.equal(lines[2]?.id, 10)
    const recallPayload = parseToolPayload(lines[2] ?? null) as { hits: Array<{ workId: string }> }
    assert.equal(recallPayload.hits[0]?.workId, work.id)

    // 2. CLI `metis work mcp --role ask --work <id>` end-to-end over injectable PassThrough streams
    const cliIn = new PassThrough()
    const cliOut = new PassThrough()
    const cliOutChunks: Buffer[] = []
    cliOut.on('data', (c: Buffer) => cliOutChunks.push(c))

    cliIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    cliIn.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'work_mutate', arguments: { op: 'create', data: { title: 'Blocked' } } },
      })}\n`,
    )
    cliIn.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'work_query', arguments: { op: 'show' } },
      })}\n`,
    )
    cliIn.end()

    const cliResult = await runWorkCli(['mcp', '--role', 'ask', '--work', work.id], {
      dataDir,
      kernel,
      stdin: cliIn,
      stdoutStream: cliOut,
    })
    assert.equal(cliResult.exitCode, 0)
    assert.equal(cliResult.stderr, '')

    const cliLines = Buffer.concat(cliOutChunks)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as JsonRpcResponse)

    assert.equal(cliLines.length, 3)
    const cliTools = (cliLines[0]?.result as { tools: Array<{ name: string }> }).tools
    assert.deepEqual(
      cliTools.map((tool) => tool.name),
      ['work_query', 'work_recall', 'work_signal'],
    )
    assert.equal(cliLines[1]?.error?.code, -32003)
    assert.equal(cliLines[1]?.error?.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')
    const cliShow = parseToolPayload(cliLines[2] ?? null) as { work: { id: string } }
    assert.equal(cliShow.work.id, work.id)
  })

  it('exports deterministic schema byte-size helpers and standalone stdio entrypoint CLI', async (t) => {
    const cleanup = createLifoCleanup(t)
    const metisHome = createTempDir(cleanup)
    const dataDir = join(metisHome, 'work')

    assert.equal(WORK_MCP_TOOL_DEFINITIONS.length, 4)
    assert.equal(getWorkMcpToolDefinitions('execute').length, 4)
    assert.equal(getWorkMcpToolDefinitions('ask').length, 3)
    assert.equal(getWorkMcpToolsByteSize('execute'), 1726)
    assert.equal(getWorkMcpToolsByteSize('ask'), 1292)
    assert.equal(getWorkMcpToolsByteSize('audit'), 1292)

    const parsedEnv = parseWorkMcpStdioArgs([], { METIS_HOME: metisHome }, metisHome)
    assert.equal(parsedEnv.dataDir, dataDir)
    assert.equal(parsedEnv.role, 'execute')

    const parsedFlags = parseWorkMcpStdioArgs(
      ['--data-dir', dataDir, '--role', 'ask', '--max-bytes', '4096'],
      {},
      metisHome,
    )
    assert.equal(parsedFlags.dataDir, dataDir)
    assert.equal(parsedFlags.role, 'ask')
    assert.equal(parsedFlags.maxMessageBytes, 4096)

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const chunks: Buffer[] = []
    stdout.on('data', (c: Buffer) => chunks.push(c))
    const errors: string[] = []

    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
    stdin.end()

    const exitCode = await runWorkMcpStdioCli(['--role', 'ask'], {
      env: { METIS_HOME: metisHome },
      cwd: metisHome,
      input: stdin,
      output: stdout,
      stderr: (line) => errors.push(line),
      registerProcessSignals: false,
    })

    assert.equal(exitCode, 0)
    assert.deepEqual(errors, [])
    const responses = Buffer.concat(chunks)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse)
    assert.equal(responses.length, 2)
    assert.equal(
      Buffer.byteLength(JSON.stringify(responses[1]?.result), 'utf8'),
      getWorkMcpToolsByteSize('ask'),
    )
  })

  it('blocks ack_read in read-only roles and enforces boundRunId and boundWorkId isolation (P0 #1)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T15:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const mockExec = new MockExecutorDriver({ id: 'mock', clock })
    const dispatcher = createWorkDispatcher({ kernel, executors: [mockExec] })

    const w1 = (await kernel.createWork({ title: 'Bound target work one', status: 'ready' })).work
    const w2 = (await kernel.createWork({ title: 'Foreign target work two', status: 'ready' })).work

    const d1 = await dispatcher.dispatchWork(w1.id, { kind: 'execute' })
    const d2 = await dispatcher.dispatchWork(w2.id, { kind: 'execute' })
    const dRouter = await dispatcher.dispatchWork(null, { kind: 'router' })
    assert.equal(d1.dispatched, true)
    assert.equal(d2.dispatched, true)
    assert.equal(dRouter.dispatched, true)

    await dispatcher.deliverInputToRun(d1.run.id, { from: 'human', text: 'w1 msg' })
    await dispatcher.deliverInputToRun(d2.run.id, { from: 'human', text: 'w2 msg' })
    await dispatcher.deliverInputToRun(dRouter.run.id, { from: 'kernel', text: 'router msg' })

    // 1. ALL read-only roles MUST reject work_signal(ack_read) with ERR_FORBIDDEN_IN_ASK_MODE
    for (const roRole of ['ask', 'qa', 'audit', 'auditor', 'hygiene'] as const) {
      const roServer = createWorkMcpServer(kernel, { role: roRole, boundWorkId: w1.id })
      const resp = await roServer.handleRequest({
        jsonrpc: '2.0',
        id: `ro-${roRole}`,
        method: 'tools/call',
        params: {
          name: 'work_signal',
          arguments: { op: 'ack_read', runId: d1.run.id, payload: { count: 1 } },
        },
      })
      assert.equal(resp?.error?.code, -32003, `expected -32003 for role ${roRole}`)
      assert.equal(resp?.error?.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')
    }
    assert.equal(kernel.getRun(d1.run.id)?.inputsRead, 0)

    // 2. boundRunId blocks ack_read on any other runId (and allows boundRunId)
    const runBoundServer = createWorkMcpServer(kernel, {
      role: 'execute',
      boundWorkId: w1.id,
      boundRunId: d1.run.id,
    })
    assert.equal(runBoundServer.boundRunId, d1.run.id)

    const crossRunResp = await runBoundServer.handleRequest({
      jsonrpc: '2.0',
      id: 'cross-run',
      method: 'tools/call',
      params: {
        name: 'work_signal',
        arguments: { op: 'ack_read', runId: d2.run.id, payload: { count: 1 } },
      },
    })
    assert.equal(crossRunResp?.error?.code, -32003)
    assert.equal(crossRunResp?.error?.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')
    assert.equal(kernel.getRun(d2.run.id)?.inputsRead, 0)

    // Omitting runId falls back cleanly to boundRunId
    const ownAck = parseToolPayload(
      await runBoundServer.handleRequest({
        jsonrpc: '2.0',
        id: 'own-run',
        method: 'tools/call',
        params: {
          name: 'work_signal',
          arguments: { op: 'ack_read', payload: { count: 1 } },
        },
      }),
    ) as { run: { id: string; inputsRead: number } }
    assert.equal(ownAck.run.id, d1.run.id)
    assert.equal(ownAck.run.inputsRead, 1)

    // 3. boundWorkId blocks ack_read for runs belonging to another work or router (null workId)
    const workBoundServer = createWorkMcpServer(kernel, {
      role: 'execute',
      boundWorkId: w1.id,
    })
    for (const foreignRunId of [d2.run.id, dRouter.run.id]) {
      const resp = await workBoundServer.handleRequest({
        jsonrpc: '2.0',
        id: `cross-work-${foreignRunId}`,
        method: 'tools/call',
        params: {
          name: 'work_signal',
          arguments: { op: 'ack_read', runId: foreignRunId, payload: { count: 1 } },
        },
      })
      assert.equal(resp?.error?.code, -32003)
      assert.equal(resp?.error?.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')
    }
    assert.equal(kernel.getRun(d2.run.id)?.inputsRead, 0)
    assert.equal(kernel.getRun(dRouter.run.id)?.inputsRead, 0)
  })

  it('enforces fail-closed role validation and explicit WRITE_ENABLED_MCP_ROLES allowlist (P0 #2)', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({ dataDir, clock: createTestClock(), idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())

    assert.deepEqual([...WRITE_ENABLED_MCP_ROLES].sort(), ['execute', 'router', 'worker'])
    for (const writable of ['router', 'execute', 'worker'] as const) {
      assert.equal(isReadOnlyMcpRole(writable), false)
    }
    for (const readOnly of ['ask', 'qa', 'audit', 'auditor', 'hygiene'] as const) {
      assert.equal(isReadOnlyMcpRole(readOnly), true)
    }

    // Fail-closed: any unknown/uppercase/whitespace role evaluates as read-only and throws on construction/definition lookup
    for (const invalidRole of ['ASK', 'EXECUTE', ' ask', 'execute ', 'admin', '', 'root']) {
      assert.equal(isReadOnlyMcpRole(invalidRole as WorkMcpRole), true)
      assert.throws(
        () => getWorkMcpToolDefinitions(invalidRole as WorkMcpRole),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
      assert.throws(
        () => getWorkMcpToolsByteSize(invalidRole as WorkMcpRole),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
      assert.throws(
        () => createWorkMcpServer(kernel, { role: invalidRole as WorkMcpRole }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
    }
  })

  it('rejects duplicate security flags and blocks human actor spoofing across stdio and MCP server (P0 #3)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({ dataDir, clock: createTestClock(), idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())

    // 1. Duplicate security-sensitive flags MUST fail in parseWorkMcpStdioArgs
    const duplicateCases: readonly (readonly string[])[] = [
      ['--role', 'ask', '--role', 'execute'],
      ['--role=ask', '--role=execute'],
      ['--role', 'ask', '--role=execute'],
      ['--data-dir', '/tmp/a', '--data-dir', '/tmp/b'],
      ['--home', '/tmp/a', '--home', '/tmp/b'],
      ['--data-dir', '/tmp/a', '--home', '/tmp/b'],
      ['--work', 'wrk_1', '--work', 'wrk_2'],
      ['--actor', 'worker-a', '--actor', 'worker-b'],
      ['--max-bytes', '512', '--max-bytes', '1024'],
      ['--role', 'ASK'],
      ['--role', ' ask '],
    ]
    for (const argv of duplicateCases) {
      assert.throws(
        () => parseWorkMcpStdioArgs(argv, {}, dataDir),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `expected rejection for argv: ${argv.join(' ')}`,
      )
    }

    // Also verify `metis work mcp` CLI rejects duplicate --role
    const dupCli = await runWorkCli(['mcp', '--role', 'ask', '--role', 'execute', '--json'], {
      dataDir,
      kernel,
    })
    assert.equal(dupCli.exitCode, 1)
    assert.equal((JSON.parse(dupCli.stdout) as { error: { code: string } }).error.code, 'ERR_INVALID_INPUT')

    // 2. Human actor spoofing MUST be rejected in both parseWorkMcpStdioArgs and createWorkMcpServer
    for (const spoofed of ['human', 'HUMAN', 'human:alice', 'HUMAN:root', 'user', 'user:1', 'owner', 'owner:me', ' human ']) {
      assert.throws(
        () => parseWorkMcpStdioArgs(['--actor', spoofed], {}, dataDir),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `expected stdio arg rejection for actor '${spoofed}'`,
      )
      assert.throws(
        () => createWorkMcpServer(kernel, { role: 'execute', actor: spoofed }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `expected server rejection for actor '${spoofed}'`,
      )
    }

    // 3. Valid custom actors are always prefixed with `mcp:` so isHumanActor is ALWAYS false
    const parsedCustom = parseWorkMcpStdioArgs(['--role', 'worker', '--actor', 'codex-1'], {}, dataDir)
    assert.equal(parsedCustom.actor, 'mcp:codex-1')
    assert.equal(isHumanActor(parsedCustom.actor!), false)

    const customServer = createWorkMcpServer(kernel, { role: 'execute', actor: 'agent-worker' })
    assert.equal(customServer.actor, 'mcp:agent-worker')
    assert.equal(isHumanActor(customServer.actor), false)

    // Fork-guard override via MCP MUST fail with ERR_GUARD_OVERRIDE_FORBIDDEN (never human!)
    await assert.rejects(
      () =>
        customServer.callTool('work_mutate', {
          op: 'create',
          data: { title: 'run tests' },
          override: { reason: 'agent trying to override guard', allowGuards: ['ERR_FORK_NOT_ATOMIC_WORK'] },
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_GUARD_OVERRIDE_FORBIDDEN',
    )
  })

  it('protects work_mutate(mount) against NUL bytes, dataDir/METIS_HOME/root, and enforces allowedWorkspaceRoots (P1 #2)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const baseDir = createTempDir(cleanup, 'metis-mcp-mount-')
    const metisHome = join(baseDir, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const allowedRoot = join(baseDir, 'workspaces')
    const projectDir = join(allowedRoot, 'proj-a')
    const outsideDir = join(baseDir, 'outside-secret')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const symlinkToDataDir = join(allowedRoot, 'link-to-ledger')
    symlinkSync(dataDir, symlinkToDataDir)
    const symlinkToOutside = join(allowedRoot, 'link-to-outside')
    symlinkSync(outsideDir, symlinkToOutside)

    const kernel = createWorkKernel({ dataDir, clock: createTestClock(), idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())
    const work = (await kernel.createWork({ title: 'Workspace mount security target', status: 'ready' })).work

    const prevMetisHome = process.env.METIS_HOME
    process.env.METIS_HOME = metisHome
    cleanup.add(() => {
      if (prevMetisHome === undefined) delete process.env.METIS_HOME
      else process.env.METIS_HOME = prevMetisHome
    })

    // 1. Default router/execute without allowedWorkspaceRoots MUST reject arbitrary host filesystem mount
    const routerServer = createWorkMcpServer(kernel, { role: 'router' })
    await assert.rejects(
      () =>
        routerServer.callTool('work_mutate', {
          op: 'mount',
          id: work.id,
          data: { driver: 'folder', rootPath: projectDir },
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    // 2. NUL byte rejected before resolve()
    const scopedServer = createWorkMcpServer(kernel, {
      role: 'execute',
      allowedWorkspaceRoots: [allowedRoot],
    })
    await assert.rejects(
      () =>
        scopedServer.callTool('work_mutate', {
          op: 'mount',
          id: work.id,
          data: { driver: 'folder', rootPath: `${projectDir}\0evil` },
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // 3. Always deny dataDir, ancestor of dataDir (metisHome, baseDir, '/'), descendant, and symlinks to dataDir/outside
    const unrestrictedServer = createWorkMcpServer(kernel, {
      role: 'execute',
      allowUnrestrictedMount: true,
    })
    for (const forbiddenPath of [
      '/',
      baseDir,
      metisHome,
      dataDir,
      join(dataDir, 'artifacts'),
      symlinkToDataDir,
    ]) {
      await assert.rejects(
        () =>
          unrestrictedServer.callTool('work_mutate', {
            op: 'mount',
            id: work.id,
            data: { driver: 'folder', rootPath: forbiddenPath },
          }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
        `expected mount denial for sensitive path '${forbiddenPath}'`,
      )
    }

    // 4. Scoped server allows mount inside allowedWorkspaceRoots and blocks outside/symlink escape
    await assert.rejects(
      () =>
        scopedServer.callTool('work_mutate', {
          op: 'mount',
          id: work.id,
          data: { driver: 'folder', rootPath: outsideDir },
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )
    await assert.rejects(
      () =>
        scopedServer.callTool('work_mutate', {
          op: 'mount',
          id: work.id,
          data: { driver: 'folder', rootPath: symlinkToOutside },
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    const mounted = (await scopedServer.callTool('work_mutate', {
      op: 'mount',
      id: work.id,
      data: { driver: 'folder', rootPath: projectDir },
    })) as { mount: { driver: string } }
    assert.equal(mounted.mount.driver, 'folder')
  })

  it('hardens serveWorkMcpStdio against stdout throw/EPIPE, abort pause, and input backpressure (P1 #3)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({ dataDir, clock: createTestClock(), idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())
    const server = createWorkMcpServer(kernel, { role: 'execute' })

    // 1. Synchronous output.write throw routes cleanly to returned promise rejection (zero UnhandledPromiseRejection!)
    const input1 = new PassThrough()
    const throwingOut = new Writable({
      write(_chunk, _enc, cb) {
        cb()
      },
    })
    throwingOut.write = () => {
      throw new Error('EPIPE sync write failure')
    }
    const p1 = serveWorkMcpStdio({ server, input: input1, output: throwingOut })
    input1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`)
    await assert.rejects(() => p1, /EPIPE sync write failure/)
    assert.equal(input1.isPaused(), true)
    assert.equal(throwingOut.listenerCount('error'), 0)

    // 2. Async output 'error' event (EPIPE) rejects cleanly and detaches all listeners
    const input2 = new PassThrough()
    const errorOut = new PassThrough()
    const p2 = serveWorkMcpStdio({ server, input: input2, output: errorOut })
    errorOut.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    await assert.rejects(() => p2, /write EPIPE/)
    assert.equal(input2.isPaused(), true)
    assert.equal(errorOut.listenerCount('error'), 0)

    // 3. AbortSignal pauses input and resolves cleanly
    const input3 = new PassThrough()
    const output3 = new PassThrough()
    const ac = new AbortController()
    const p3 = serveWorkMcpStdio({ server, input: input3, output: output3, signal: ac.signal })
    ac.abort()
    await p3
    assert.equal(input3.isPaused(), true)

    // 4. Input backpressure pauses when pending line queue exceeds maxPendingLines and resumes after draining
    let pauseCalls = 0
    let resumeCalls = 0
    const mockInput = new EventEmitter() as EventEmitter & NodeJS.ReadableStream
    mockInput.pause = () => {
      pauseCalls += 1
      return mockInput
    }
    mockInput.resume = () => {
      resumeCalls += 1
      return mockInput
    }
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let handledCount = 0
    const slowServer = {
      ...server,
      async handleRawLine(line: string): Promise<JsonRpcResponse | null> {
        handledCount += 1
        if (handledCount === 1) {
          await firstGate
        }
        return server.handleRawLine(line)
      },
    }
    const output4 = new PassThrough()
    const outChunks4: Buffer[] = []
    output4.on('data', (c: Buffer) => outChunks4.push(c))

    const p4 = serveWorkMcpStdio({
      server: slowServer,
      input: mockInput,
      output: output4,
      maxPendingLines: 3,
    })

    for (let i = 1; i <= 4; i += 1) {
      mockInput.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' })}\n`))
    }
    assert.ok(pauseCalls >= 1, 'expected input.pause() when pending lines hit high-water mark')

    releaseFirst()
    // Allow queued requests to drain and trigger resume before ending stream
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(resumeCalls >= 1, 'expected input.resume() after pending queue drained')

    mockInput.emit('end')
    await p4
    const responses4 = Buffer.concat(outChunks4)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as JsonRpcResponse)
    assert.equal(responses4.length, 4)
  })

  it('strictly validates JSON-RPC id, work_recall(events/artifact), and data.priorityScore (P1 #4, #5 & P2)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({ dataDir, clock: createTestClock(), idGen: createSequentialIdGen() })
    cleanup.add(() => kernel.close())

    const w1 = (await kernel.createWork({ title: 'Bound work alpha', status: 'ready' })).work
    const w2 = (await kernel.createWork({ title: 'Other work beta', status: 'ready' })).work
    const art = kernel.recordArtifact({
      workId: w1.id,
      kind: 'note',
      title: 'Layer validation note',
      content: 'full artifact text',
    })

    const server = createWorkMcpServer(kernel, { role: 'execute', boundWorkId: w1.id })
    const worksBefore = kernel.listWorks().length

    // 1. P1 #4: Non-primitive or non-finite JSON-RPC `id` MUST fail with -32600 BEFORE executing any tool!
    for (const badId of [{}, [1], true, false, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const resp = await server.handleRequest({
        jsonrpc: '2.0',
        id: badId,
        method: 'tools/call',
        params: { name: 'work_mutate', arguments: { op: 'create', data: { title: 'Should never be created' } } },
      })
      assert.equal(resp?.error?.code, -32600)
      assert.equal(resp?.error?.data?.code, 'ERR_MCP_INVALID_REQUEST')
      assert.equal(resp?.id, null)
    }
    assert.equal(kernel.listWorks().length, worksBefore, 'malformed JSON-RPC id must never execute tool')

    // Valid null id still works per JSON-RPC 2.0
    const nullIdResp = await server.handleRequest({ jsonrpc: '2.0', id: null, method: 'ping' })
    assert.equal(nullIdResp?.id, null)
    assert.deepEqual(nullIdResp?.result, {})

    // 2. P1 #5: work_recall(events) MUST reject non-wrk_/run_ id (cannot bypass boundWorkId!)
    for (const badRecallId of ['bypass', '', 'wrk_', 'run_', 123, null]) {
      const resp = await server.handleRequest({
        jsonrpc: '2.0',
        id: `ev-${String(badRecallId)}`,
        method: 'tools/call',
        params: { name: 'work_recall', arguments: { op: 'events', id: badRecallId } },
      })
      assert.equal(resp?.error?.code, -32602, `expected -32602 for events id=${String(badRecallId)}`)
      assert.equal(resp?.error?.data?.code, 'ERR_INVALID_INPUT')
    }
    // Omitted id stays scoped to boundWorkId (never leaks w2 events)
    const scopedEvents = parseToolPayload(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 'ev-scoped',
        method: 'tools/call',
        params: { name: 'work_recall', arguments: { op: 'events' } },
      }),
    ) as { events: Array<{ workId: string | null }> }
    assert.ok(scopedEvents.events.length > 0)
    assert.ok(scopedEvents.events.every((e) => e.workId === w1.id))
    assert.ok(!scopedEvents.events.some((e) => e.workId === w2.id))

    // 3. P1 #5: work_recall(artifact) MUST validate layer strictly against l1|l2|l3
    for (const badLayer of ['l0', 'l4', 'L1', 'L3', '', 99, null]) {
      const resp = await server.handleRequest({
        jsonrpc: '2.0',
        id: `layer-${String(badLayer)}`,
        method: 'tools/call',
        params: { name: 'work_recall', arguments: { op: 'artifact', id: art.id, layer: badLayer } },
      })
      assert.equal(resp?.error?.code, -32602, `expected -32602 for layer=${String(badLayer)}`)
      assert.equal(resp?.error?.data?.code, 'ERR_INVALID_INPUT')
    }

    // 4. P2: data.priorityScore MUST be a finite number on create & update
    for (const badPrio of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'high', null]) {
      const createResp = await server.handleRequest({
        jsonrpc: '2.0',
        id: `prio-c-${String(badPrio)}`,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: { op: 'create', data: { title: 'Bad priority work', priorityScore: badPrio } },
        },
      })
      assert.equal(createResp?.error?.code, -32602)
      assert.equal(createResp?.error?.data?.code, 'ERR_INVALID_INPUT')

      const updateResp = await server.handleRequest({
        jsonrpc: '2.0',
        id: `prio-u-${String(badPrio)}`,
        method: 'tools/call',
        params: {
          name: 'work_mutate',
          arguments: { op: 'update', id: w1.id, data: { priorityScore: badPrio } },
        },
      })
      assert.equal(updateResp?.error?.code, -32602)
      assert.equal(updateResp?.error?.data?.code, 'ERR_INVALID_INPUT')
    }
  })
})
