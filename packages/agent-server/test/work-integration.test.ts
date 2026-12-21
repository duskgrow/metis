import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES,
  validateMcpBudget,
  type AcpMcpServerSpec,
} from '@metis/acp-runtime'
import type {
  HostCreateSessionRequest,
  HostCreateSessionResponse,
  HostSessionArchiveRequest,
  HostSessionCancelRequest,
  HostSessionCancelResponse,
  HostSessionEventsQuery,
  HostSessionEventsResponse,
  HostSessionMutationResponse,
  HostSessionPromptRequest,
  HostSessionPromptResponse,
  MetisSessionEvent,
} from '@metis/protocol'
import {
  ALL_MCP_VERBS,
  createWorkDispatcher,
  createWorkKernel,
  getWorkMcpToolsByteSize,
  MAX_MCP_TOOLS_LIST_BYTES,
  READ_ONLY_MCP_VERBS,
  type ExecutorEvent,
  type ExecutorStartRequest,
  type RunKind,
} from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  apply,
  buildWorkMcpBuiltinServer,
  buildWorkMcpServerSpec,
  createHostMcpCatalogProvider,
  createMetisHostExecutorDriver,
  METIS_WORK_MCP_SERVER_NAME,
  resolveWorkMcpRoleForStart,
  type HostMcpContextLike,
  type MetisHostDshSessionPolicy,
  type MetisHostRuntimeLike,
} from '../dist/index.js'

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  assert.ok(predicate(), `Timed out after ${timeoutMs}ms waiting for condition`)
}

interface FakeSessionRecord {
  readonly sessionId: string
  readonly createReq: HostCreateSessionRequest
  readonly prompts: HostSessionPromptRequest[]
  readonly events: MetisSessionEvent[]
  nextSeq: number
  cancelled: number
  archivedReqs: HostSessionArchiveRequest[]
  waiters: Array<() => void>
}

class FakeHostRuntime implements MetisHostRuntimeLike {
  readonly sessions = new Map<string, FakeSessionRecord>()
  private seqCounter = 0

  async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
    this.seqCounter += 1
    const sessionId = `sess-${this.seqCounter}`
    const record: FakeSessionRecord = {
      sessionId,
      createReq: req,
      prompts: [],
      events: [],
      nextSeq: 0,
      cancelled: 0,
      archivedReqs: [],
      waiters: [],
    }
    this.sessions.set(sessionId, record)
    return {
      ok: true,
      sessionId,
    }
  }

  async sendPrompt(req: HostSessionPromptRequest): Promise<HostSessionPromptResponse> {
    const rec = this.sessions.get(req.sessionId)
    assert.ok(rec, `Missing fake session ${req.sessionId}`)
    rec.prompts.push(req)
    return {
      ok: true,
      accepted: true,
      sessionId: req.sessionId,
    }
  }

  async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
    const rec = this.sessions.get(req.sessionId)
    assert.ok(rec, `Missing fake session ${req.sessionId}`)
    rec.cancelled += 1
    return {
      ok: true,
      sessionId: req.sessionId,
      cancelled: true,
    }
  }

  async archiveSession(req: HostSessionArchiveRequest): Promise<HostSessionMutationResponse> {
    const rec = this.sessions.get(req.sessionId)
    assert.ok(rec, `Missing fake session ${req.sessionId}`)
    rec.archivedReqs.push(req)
    this.notifyWaiters(rec)
    return {
      ok: true,
      sessionId: req.sessionId,
    }
  }

  async getSessionEvents(
    query: HostSessionEventsQuery,
    signal?: AbortSignal,
  ): Promise<HostSessionEventsResponse> {
    const rec = this.sessions.get(query.sessionId)
    assert.ok(rec, `Missing fake session ${query.sessionId}`)
    const sinceSeq = query.sinceSeq ?? 0
    const collect = (): MetisSessionEvent[] => rec.events.filter((e) => e.seq > sinceSeq)
    let matched = collect()

    if (matched.length === 0 && (query.waitMs ?? 0) > 0 && !signal?.aborted) {
      await new Promise<void>((resolveWait) => {
        const onWake = (): void => {
          signal?.removeEventListener('abort', onAbort)
          clearTimeout(timer)
          resolveWait()
        }
        const onAbort = (): void => {
          const idx = rec.waiters.indexOf(onWake)
          if (idx >= 0) rec.waiters.splice(idx, 1)
          clearTimeout(timer)
          resolveWait()
        }
        const timer = setTimeout(() => {
          const idx = rec.waiters.indexOf(onWake)
          if (idx >= 0) rec.waiters.splice(idx, 1)
          signal?.removeEventListener('abort', onAbort)
          resolveWait()
        }, Math.min(query.waitMs ?? 50, 200))
        timer.unref?.()
        rec.waiters.push(onWake)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      matched = collect()
    }

    return {
      sessionId: query.sessionId,
      protocol: rec.createReq.provider?.startsWith('acp:') ? 'acp' : 'dsh',
      events: matched,
      lastSeq: rec.nextSeq,
      hasMore: false,
    }
  }

  pushEvent(
    sessionId: string,
    partial: Record<string, unknown> & { readonly kind: MetisSessionEvent['kind'] },
  ): void {
    const rec = this.sessions.get(sessionId)
    assert.ok(rec, `Missing fake session ${sessionId}`)
    rec.nextSeq += 1
    const event = {
      seq: rec.nextSeq,
      sessionId,
      protocol: rec.createReq.provider?.startsWith('acp:') ? 'acp' : 'dsh',
      timestampMs: Date.now(),
      ...partial,
    } as MetisSessionEvent
    rec.events.push(event)
    this.notifyWaiters(rec)
  }

  private notifyWaiters(rec: FakeSessionRecord): void {
    const waiters = rec.waiters.splice(0, rec.waiters.length)
    for (const wake of waiters) wake()
  }
}

async function runStdioMcpRoundTrip(
  spec: Extract<AcpMcpServerSpec, { readonly command: string }>,
  requests: readonly Record<string, unknown>[],
): Promise<{
  readonly exitCode: number | null
  readonly stderr: string
  readonly responses: readonly Record<string, unknown>[]
}> {
  const envMap: NodeJS.ProcessEnv = { ...process.env }
  for (const pair of spec.env ?? []) {
    envMap[pair.name] = pair.value
  }

  const child = spawn(spec.command, [...(spec.args ?? [])], {
    env: envMap,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdoutBuf = ''
  let stderrBuf = ''
  const responses: Record<string, unknown>[] = []
  let resolveNextLine: (() => void) | null = null

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk
    let nl = stdoutBuf.indexOf('\n')
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (line.length > 0) {
        responses.push(JSON.parse(line) as Record<string, unknown>)
        resolveNextLine?.()
      }
      nl = stdoutBuf.indexOf('\n')
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrBuf += chunk
  })

  const waitForCount = async (expectedCount: number): Promise<void> => {
    const deadline = Date.now() + 5_000
    while (responses.length < expectedCount) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${expectedCount} MCP responses (got ${responses.length}; stderr=${stderrBuf})`,
        )
      }
      await new Promise<void>((r) => {
        const timer = setTimeout(r, 20)
        resolveNextLine = () => {
          clearTimeout(timer)
          resolveNextLine = null
          r()
        }
      })
    }
  }

  let expectedResponses = 0
  for (const req of requests) {
    child.stdin.write(`${JSON.stringify(req)}\n`)
    if (Object.hasOwn(req, 'id') && req.id !== undefined) {
      expectedResponses += 1
      await waitForCount(expectedResponses)
    }
  }

  child.stdin.end()

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', (code) => resolveExit(code))
  })

  return { exitCode, stderr: stderrBuf, responses }
}

describe('Phase 2B: Metis Work MCP host catalog, 12 KiB budget & MetisHostExecutorDriver', () => {
  it('HostMcpCatalogProvider lists & resolves built-in metis-work with exact schema bytes and enforces 12 KiB budget', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-catalog-'))
    try {
      const metisHome = join(tempDir, 'metis-home')
      const workBuiltin = buildWorkMcpBuiltinServer({ metisHome })

      // Verify TS vs JS entry arg handling
      const tsSpec = buildWorkMcpServerSpec({
        metisHome,
        role: 'ask',
        workId: 'wrk_123',
        entryScriptPath: '/fake/packages/work-core/src/mcp/stdio.ts',
      })
      assert.equal(tsSpec.args?.[0], '--experimental-strip-types')
      assert.ok(tsSpec.args?.includes('--role'))
      assert.ok(tsSpec.args?.includes('ask'))
      assert.ok(tsSpec.args?.includes('--work'))
      assert.ok(tsSpec.args?.includes('wrk_123'))
      assert.equal(tsSpec.estimatedSchemaBytes, getWorkMcpToolsByteSize('ask'))
      assert.ok((tsSpec.estimatedSchemaBytes ?? 0) <= 1300)

      const jsSpec = buildWorkMcpServerSpec({
        metisHome,
        entryScriptPath: '/fake/packages/work-core/dist/mcp/stdio.js',
      })
      assert.equal(jsSpec.args?.includes('--experimental-strip-types'), false)
      assert.equal(jsSpec.estimatedSchemaBytes, getWorkMcpToolsByteSize('execute'))
      assert.equal(jsSpec.estimatedSchemaBytes, 1644)

      // Simulate DSH mcpManager.register() blind spot: view exists in list(), NOT in config.servers!
      const mockCtx: HostMcpContextLike = {
        mcpManager: {
          config: {
            servers: {
              get: () => ({
                docs: {
                  transport: 'http',
                  url: 'https://docs.internal.local/mcp',
                  headers: { Authorization: 'Bearer secret-token-xyz' },
                  enabled: true,
                  estimatedSchemaBytes: 3_200,
                },
                bloated: {
                  transport: 'stdio',
                  command: '/usr/local/bin/bloated-mcp',
                  enabled: true,
                  estimatedSchemaBytes: 11_000,
                },
              }),
            },
          },
          list: () => [
            {
              name: METIS_WORK_MCP_SERVER_NAME,
              configured: false,
              status: { state: 'connected', toolCount: 4 },
            },
            {
              name: 'docs',
              configured: true,
              status: { state: 'connected', toolCount: 6 },
            },
            {
              name: 'bloated',
              configured: true,
              status: { state: 'connected', toolCount: 99 },
            },
          ],
        },
      }

      const catalog = createHostMcpCatalogProvider(mockCtx, {
        builtinServers: [workBuiltin],
      })

      const summaries = await catalog.listSanitizedServers()
      const workSummary = summaries.find((s) => s.name === METIS_WORK_MCP_SERVER_NAME)
      assert.ok(workSummary, 'expected built-in metis-work in listSanitizedServers()')
      assert.equal(workSummary.transport, 'stdio')
      assert.equal(workSummary.enabled, true)
      assert.equal(workSummary.status, 'connected')
      assert.equal(workSummary.toolsCount, 4)
      assert.equal(workSummary.estimatedSchemaBytes, 1644)
      assert.ok(
        (workSummary.estimatedSchemaBytes ?? 0) > 0 &&
          (workSummary.estimatedSchemaBytes ?? 0) <= MAX_MCP_TOOLS_LIST_BYTES,
      )

      // Security invariant: sanitized summaries never leak paths, env, or secrets
      const serializedSummaries = JSON.stringify(summaries)
      assert.equal(serializedSummaries.includes(metisHome), false)
      assert.equal(serializedSummaries.includes('secret-token-xyz'), false)
      assert.equal(serializedSummaries.includes('--data-dir'), false)

      // resolveServerSpecs resolves built-in metis-work despite absent config.servers entry
      const resolvedWorkAndDocs = await catalog.resolveServerSpecs([
        METIS_WORK_MCP_SERVER_NAME,
        'docs',
      ])
      assert.equal(resolvedWorkAndDocs.length, 2)
      const resolvedWork = resolvedWorkAndDocs.find((s) => s.name === METIS_WORK_MCP_SERVER_NAME)
      assert.ok(resolvedWork && resolvedWork.transport !== 'http')
      assert.equal(resolvedWork.command, process.execPath)
      assert.deepEqual(resolvedWork.env, [{ name: 'METIS_HOME', value: metisHome }])
      assert.ok(resolvedWork.args?.includes('--data-dir'))
      assert.ok(resolvedWork.args?.includes(join(metisHome, 'work')))
      assert.equal(resolvedWork.estimatedSchemaBytes, 1644)

      // Budget validation passes within 12 KiB (1644 + 3200 = 4844 <= 12288)
      const okBudget = validateMcpBudget(
        resolvedWorkAndDocs,
        DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES,
      )
      assert.equal(okBudget.ok, true)
      assert.equal(okBudget.totalBytes, 1644 + 3200)
      assert.equal(okBudget.maxBytes, 12_288)

      // Budget validation rejects when combined schemas exceed 12 KiB (1644 + 11000 = 12644 > 12288)
      const resolvedOverBudget = await catalog.resolveServerSpecs([
        METIS_WORK_MCP_SERVER_NAME,
        'bloated',
      ])
      const badBudget = validateMcpBudget(
        resolvedOverBudget,
        DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES,
      )
      assert.equal(badBudget.ok, false)
      assert.equal(badBudget.totalBytes, 1644 + 11_000)
      assert.equal(badBudget.maxBytes, 12_288)

      // Also verify apply() lazily registers metis-work into DSH mcpManager when ctx.inject is present
      const previousHome = process.env.METIS_HOME
      process.env.METIS_HOME = metisHome
      const registeredInDsh: Array<{ name: string; entry: Record<string, unknown> }> = []
      let disposedCount = 0
      const disposers: Array<() => void> = []
      try {
        apply({
          webServer: { register: () => {} },
          connection: { fetch: { register: () => {} } },
          effect: (fn: () => unknown) => {
            const d = fn()
            if (typeof d === 'function') disposers.push(d as () => void)
          },
          inject: (deps: readonly string[], callback: (subCtx: Record<string, unknown>) => void) => {
            if (deps.includes('mcpManager')) {
              callback({
                mcpManager: {
                  config: { servers: { get: () => ({}) } },
                  register: (name: string, entry: Record<string, unknown>) => {
                    registeredInDsh.push({ name, entry })
                    return () => {
                      disposedCount += 1
                    }
                  },
                },
                effect: (fn: () => unknown) => {
                  const d = fn()
                  if (typeof d === 'function') disposers.push(d as () => void)
                },
              })
            }
          },
        })
        assert.equal(registeredInDsh.length, 1)
        assert.equal(registeredInDsh[0]?.name, METIS_WORK_MCP_SERVER_NAME)
        assert.equal(registeredInDsh[0]?.entry.transport, 'stdio')
        assert.deepEqual(registeredInDsh[0]?.entry.env, { METIS_HOME: metisHome })
      } finally {
        for (const dispose of disposers) dispose()
        if (previousHome === undefined) delete process.env.METIS_HOME
        else process.env.METIS_HOME = previousHome
      }
      assert.equal(disposedCount, 1)
    } finally {
      safeRemoveTree(tempDir)
    }
  })

  it('MetisHostExecutorDriver integrates with WorkKernel + WorkDispatcher across zero-workspace, read-only ask, event pumping, deliver & stop', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-driver-'))
    const metisHome = join(tempDir, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const scratchDir = join(metisHome, 'work', 'scratch')
    const repoDir = join(tempDir, 'project-repo')
    mkdirSync(repoDir, { recursive: true })

    const kernel = createWorkKernel({ dataDir })
    const fakeRuntime = new FakeHostRuntime()
    const dshPolicies = new Map<string, MetisHostDshSessionPolicy | null>()

    const driver = createMetisHostExecutorDriver({
      id: 'metis-host',
      hostRuntime: fakeRuntime,
      metisHome,
      resolveTarget: (_tier, role) => ({
        provider: role === 'qa' ? 'acp:agy' : 'dsh',
        model: role === 'qa' ? 'gemini-pro' : 'deepseek-chat',
      }),
      pollWaitMs: 100,
      emptyPollBackoffMs: 5,
      onDshSessionPolicy: (sessionId, policy) => {
        dshPolicies.set(sessionId, policy)
      },
    })

    const dispatcher = createWorkDispatcher({
      kernel,
      executors: [driver],
      defaultExecutorId: driver.id,
      maxWorkers: 3,
      humanPrioritySlots: 2,
    })

    try {
      // 1. Zero-workspace shaping work: uses fallback <METIS_HOME>/work/scratch and permissionMode='plan'
      const { work: shapingWork } = await kernel.createWork({
        title: 'Shape quarterly architecture roadmap',
        summary: 'Zero-workspace non-code architecture shaping work',
        status: 'ready',
      })
      assert.equal(shapingWork.workspaceMountId, null)

      const shapeRes = await dispatcher.dispatchWork(shapingWork.id, { kind: 'execute' })
      assert.equal(shapeRes.dispatched, true)
      const shapeSession = fakeRuntime.sessions.get(shapeRes.handle.nativeHandle)
      assert.ok(shapeSession)
      assert.equal(shapeSession.createReq.cwd, scratchDir)
      assert.equal(existsSync(scratchDir), true)
      assert.equal(shapeSession.createReq.permissionMode, 'plan')
      assert.equal(shapeSession.prompts.length, 1)
      assert.equal(shapeSession.prompts[0]?.text, shapeRes.bootContext.systemBrief)
      const shapeMcp = (shapeSession.createReq.mcpServers as AcpMcpServerSpec[] | undefined)?.[0]
      assert.ok(shapeMcp && shapeMcp.transport !== 'http')
      assert.equal(shapeMcp.name, METIS_WORK_MCP_SERVER_NAME)
      assert.equal(shapeMcp.estimatedSchemaBytes, 1644)
      assert.ok(shapeMcp.args?.includes('--role'))
      assert.ok(shapeMcp.args?.includes('execute'))

      // Stop shaping run mid-flight -> verify cancelSession + archiveSession({ stopActivity: true }) + policy cleared
      await dispatcher.stopRun(shapeRes.run.id, 'abort')
      assert.equal(shapeSession.cancelled, 1)
      assert.deepEqual(shapeSession.archivedReqs, [
        { sessionId: shapeSession.sessionId, stopActivity: true },
      ])
      assert.equal(dshPolicies.get(shapeSession.sessionId), null)

      // 2. Read-only `ask` run: receives --role ask (<= 1300 B), permissionMode: 'plan', and single-turn boot + question prompt
      const askRes = await dispatcher.askWork(
        shapingWork.id,
        'What are the top architectural risks?',
      )
      assert.equal(askRes.dispatched, true)
      const askSession = fakeRuntime.sessions.get(askRes.handle.nativeHandle)
      assert.ok(askSession)
      assert.equal(askSession.createReq.provider, 'acp:agy')
      assert.equal(askSession.createReq.cwd, scratchDir)
      assert.equal(askSession.createReq.permissionMode, 'plan')
      assert.equal(askSession.prompts.length, 1)
      assert.ok(askSession.prompts[0]?.text.includes('What are the top architectural risks?'))
      const askMcp = (askSession.createReq.mcpServers as AcpMcpServerSpec[] | undefined)?.[0]
      assert.ok(askMcp && askMcp.transport !== 'http')
      assert.equal(askMcp.name, METIS_WORK_MCP_SERVER_NAME)
      assert.ok(askMcp.args?.includes('--role'))
      assert.ok(askMcp.args?.includes('ask'))
      assert.ok(askMcp.args?.includes('--work'))
      assert.ok(askMcp.args?.includes(shapingWork.id))
      assert.equal(askMcp.estimatedSchemaBytes, 1210)
      assert.ok((askMcp.estimatedSchemaBytes ?? Infinity) <= 1300)

      // Complete the ask run cleanly and verify natural terminal teardown archives it automatically
      fakeRuntime.pushEvent(askSession.sessionId, {
        kind: 'assistant_delta',
        text: 'Risk 1: schema drift.',
      })
      fakeRuntime.pushEvent(askSession.sessionId, {
        kind: 'turn_complete',
        stopReason: 'end_turn',
      })
      await waitForCondition(() => kernel.repo.requireRun(askRes.run.id).status === 'completed')
      assert.equal(kernel.repo.requireRun(askRes.run.id).summary, 'Risk 1: schema drift.')
      // Terminal completion auto-archives without needing an explicit driver.stop() call
      assert.deepEqual(askSession.archivedReqs, [
        { sessionId: askSession.sessionId, stopActivity: true },
      ])
      // Subsequent driver.stop() is idempotent and does not cancel/archive a second time
      await driver.stop(askRes.handle, 'completed')
      assert.equal(askSession.cancelled, 0)
      assert.deepEqual(askSession.archivedReqs, [
        { sessionId: askSession.sessionId, stopActivity: true },
      ])

      // 3. Workspace-mounted execute run: start -> output/tool/usage pump -> deliver -> completed -> stop
      const { work: codeWork } = await kernel.createWork({
        title: 'Implement work executor integration',
        status: 'ready',
      })
      await kernel.mountWorkspace(codeWork.id, {
        driver: 'folder',
        rootPath: repoDir,
      })

      const execRes = await dispatcher.dispatchWork(codeWork.id, { kind: 'execute' })
      assert.equal(execRes.dispatched, true)
      const execSession = fakeRuntime.sessions.get(execRes.handle.nativeHandle)
      assert.ok(execSession)
      assert.equal(execSession.createReq.cwd, repoDir)
      assert.equal(execSession.createReq.permissionMode, 'auto-edit')
      assert.equal(dshPolicies.get(execSession.sessionId)?.allowWorkspaceWrite, true)

      // Pump streaming text, completed tool call, and high usage watermark
      fakeRuntime.pushEvent(execSession.sessionId, {
        kind: 'assistant_delta',
        text: 'Step 1 done. ',
      })
      fakeRuntime.pushEvent(execSession.sessionId, {
        kind: 'tool_call',
        callId: 'tc-1',
        name: 'mcp__metis-work__work_query',
        mcpTool: 'work_query',
        status: 'done',
        durationMs: 12,
      })
      fakeRuntime.pushEvent(execSession.sessionId, {
        kind: 'usage',
        contextUsedTokens: 70_000,
        contextWindowTokens: 100_000,
      })

      await waitForCondition(
        () => kernel.repo.requireRun(execRes.run.id).contextWatermark >= 0.7,
      )
      const runEventsAfterUsage = kernel.repo.listEvents({ runId: execRes.run.id })
      assert.ok(
        runEventsAfterUsage.some((e) => e.type === 'run.watermark'),
        'expected run.watermark event in ledger',
      )
      assert.ok(
        runEventsAfterUsage.some((e) => e.type === 'run.handoff_requested'),
        'expected run.handoff_requested event when watermark >= 0.60',
      )

      // Deliver a follow-up interrupt message via WorkDispatcher -> verify steer mode & input_ack!
      const delivered = await dispatcher.deliverInputToRun(execRes.run.id, {
        from: 'human',
        text: 'Please also run contract verification.',
        priority: 'interrupt',
      })
      assert.equal(delivered.deliveredToExecutor, true)
      assert.equal(execSession.prompts.length, 2)
      assert.equal(execSession.prompts[1]?.text, 'Please also run contract verification.')
      assert.equal(execSession.prompts[1]?.mode, 'steer')
      assert.equal(kernel.repo.requireRun(execRes.run.id).inputsRead, 1)

      // Stream final delta and turn_complete
      fakeRuntime.pushEvent(execSession.sessionId, {
        kind: 'assistant_delta',
        text: 'All checks passed.',
      })
      fakeRuntime.pushEvent(execSession.sessionId, {
        kind: 'turn_complete',
        stopReason: 'end_turn',
      })
      await waitForCondition(() => kernel.repo.requireRun(execRes.run.id).status === 'completed')
      assert.equal(
        kernel.repo.requireRun(execRes.run.id).summary,
        'Step 1 done. All checks passed.',
      )

      // Natural turn_complete already cleared DSH policy & archived session without needing driver.stop()
      assert.equal(dshPolicies.get(execSession.sessionId), null)
      assert.deepEqual(execSession.archivedReqs, [
        { sessionId: execSession.sessionId, stopActivity: true },
      ])

      // Stop explicitly -> verifies cancelSession + archiveSession({ stopActivity: true }) + no post-stop leaks
      const capturedLateEvents: ExecutorEvent[] = []
      const standaloneHandle = await driver.start({
        runId: 'run_standalone' as never,
        workId: null,
        role: 'qa',
        modelTier: 'standard',
        bootContext: askRes.bootContext,
        allowedMcpVerbs: ['work_query', 'work_recall', 'work_signal'],
        allowWorkspaceWrite: false,
        workspacePath: null,
        maxContextWatermark: 0.45,
        onEvent: (ev) => {
          capturedLateEvents.push(ev)
        },
      })
      await driver.stop(standaloneHandle, 'abort')
      const countAtStop = capturedLateEvents.length
      fakeRuntime.pushEvent(standaloneHandle.nativeHandle, {
        kind: 'assistant_delta',
        text: 'Must never be emitted after stop',
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(capturedLateEvents.length, countAtStop)

      // Subsequent stop() on already auto-archived run is idempotent
      await driver.stop(execRes.handle, 'completed')
      assert.equal(execSession.cancelled, 0)
      assert.deepEqual(execSession.archivedReqs, [
        { sessionId: execSession.sessionId, stopActivity: true },
      ])

      // 4. Audit & hygiene runs also receive --role ask (1210 B) and permissionMode: 'plan'
      //    and ACP interrupt delivery cancels before sending mode: 'send'
      const auditRes = await dispatcher.dispatchWork(codeWork.id, { kind: 'audit' })
      assert.equal(auditRes.dispatched, true)
      const auditSession = fakeRuntime.sessions.get(auditRes.handle.nativeHandle)
      assert.ok(auditSession)
      assert.equal(auditSession.createReq.permissionMode, 'plan')
      const auditMcp = (auditSession.createReq.mcpServers as AcpMcpServerSpec[] | undefined)?.[0]
      assert.ok(auditMcp && auditMcp.transport !== 'http')
      assert.ok(auditMcp.args?.includes('--role'))
      assert.ok(auditMcp.args?.includes('ask'))
      assert.equal(auditMcp.estimatedSchemaBytes, 1210)
      await dispatcher.stopRun(auditRes.run.id, 'abort')

      // ACP interrupt delivery cancels active turn before sending follow-up prompt
      const acpAskRes = await dispatcher.askWork(codeWork.id, 'Initial question')
      assert.equal(acpAskRes.dispatched, true)
      const acpAskSession = fakeRuntime.sessions.get(acpAskRes.handle.nativeHandle)
      assert.ok(acpAskSession)
      assert.equal(acpAskSession.createReq.provider, 'acp:agy')
      const promptCountBeforeInterrupt = acpAskSession.prompts.length
      assert.ok(
        acpAskSession.prompts.some((p) => p.text.includes('Initial question')),
        'expected initial question to be sent on ask session',
      )
      await dispatcher.deliverInputToRun(acpAskRes.run.id, {
        from: 'human',
        text: 'Interrupt with urgent refinement',
        priority: 'interrupt',
      })
      assert.equal(acpAskSession.cancelled, 1)
      assert.equal(acpAskSession.prompts.length, promptCountBeforeInterrupt + 1)
      const lastPrompt = acpAskSession.prompts.at(-1)
      assert.equal(lastPrompt?.text, 'Interrupt with urgent refinement')
      assert.equal(lastPrompt?.mode, 'send')
      await dispatcher.stopRun(acpAskRes.run.id, 'abort')
      assert.equal(acpAskSession.cancelled, 2)
      assert.deepEqual(acpAskSession.archivedReqs, [
        { sessionId: acpAskSession.sessionId, stopActivity: true },
      ])
    } finally {
      driver.dispose()
      kernel.close()
      safeRemoveTree(tempDir)
    }
  })

  it('spawns built @metis/work-core/mcp-stdio over real child-process stdio for full & read-only ask roles', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-stdio-child-'))
    try {
      const metisHome = join(tempDir, 'metis-home')
      const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
      const { work } = await kernel.createWork({
        title: 'Verify real stdio MCP child process',
        summary: 'End-to-end JSON-RPC 2.0 over pipes',
        status: 'ready',
        projectKey: 'metis',
      })
      kernel.close()

      // 1. Full 4-verb stdio process
      const fullSpec = buildWorkMcpServerSpec({ metisHome })
      const fullRun = await runStdioMcpRoundTrip(fullSpec, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'work_query', arguments: { op: 'list' } },
        },
      ])

      assert.equal(fullRun.exitCode, 0, `unexpected stderr: ${fullRun.stderr}`)
      assert.equal(fullRun.stderr, '')
      assert.equal(fullRun.responses.length, 3)

      const toolsResult = fullRun.responses[1]?.result as {
        readonly tools: ReadonlyArray<{ readonly name: string }>
      }
      const wireToolsBytes = Buffer.byteLength(JSON.stringify(toolsResult), 'utf8')
      assert.equal(toolsResult.tools.length, 4)
      assert.equal(wireToolsBytes, fullSpec.estimatedSchemaBytes)
      assert.ok(wireToolsBytes <= MAX_MCP_TOOLS_LIST_BYTES)

      const queryCallResult = fullRun.responses[2]?.result as {
        readonly isError: boolean
        readonly content: ReadonlyArray<{ readonly text: string }>
      }
      assert.equal(queryCallResult.isError, false)
      const parsedWorks = JSON.parse(queryCallResult.content[0]!.text) as {
        readonly works: ReadonlyArray<{ readonly id: string; readonly title: string }>
      }
      assert.ok(parsedWorks.works.some((w) => w.id === work.id))

      // 2. Read-only `ask` stdio process strips work_mutate and mechanically denies calls
      const askSpec = buildWorkMcpServerSpec({ metisHome, role: 'ask', workId: work.id })
      const askRun = await runStdioMcpRoundTrip(askSpec, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'work_query', arguments: { op: 'show' } },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'work_mutate',
            arguments: { op: 'create', data: { title: 'Forbidden in ask mode' } },
          },
        },
      ])

      assert.equal(askRun.exitCode, 0, `unexpected stderr: ${askRun.stderr}`)
      assert.equal(askRun.stderr, '')
      assert.equal(askRun.responses.length, 4)

      const askToolsResult = askRun.responses[1]?.result as {
        readonly tools: ReadonlyArray<{ readonly name: string }>
      }
      const askWireBytes = Buffer.byteLength(JSON.stringify(askToolsResult), 'utf8')
      assert.equal(askToolsResult.tools.length, 3)
      assert.equal(askWireBytes, askSpec.estimatedSchemaBytes)
      assert.ok(askWireBytes <= 1300)

      // Bound --work allows work_query(show) without explicit id
      const showResult = askRun.responses[2]?.result as {
        readonly isError: boolean
        readonly content: ReadonlyArray<{ readonly text: string }>
      }
      assert.equal(showResult.isError, false)
      const shown = JSON.parse(showResult.content[0]!.text) as {
        readonly work: { readonly id: string }
      }
      assert.equal(shown.work.id, work.id)

      // work_mutate mechanically rejected with -32003 ERR_FORBIDDEN_IN_ASK_MODE
      const mutateErr = askRun.responses[3]?.error as {
        readonly code: number
        readonly data?: { readonly code?: string }
      }
      assert.equal(mutateErr.code, -32003)
      assert.equal(mutateErr.data?.code, 'ERR_FORBIDDEN_IN_ASK_MODE')
    } finally {
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P0 #2: resolveWorkMcpRoleForStart enforces explicit allowlist and router role runs with --role router, 1644 B & permissionMode plan', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-role-allowlist-'))
    const metisHome = join(tempDir, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const kernel = createWorkKernel({ dataDir })
    const fakeRuntime = new FakeHostRuntime()
    const dshPolicies = new Map<string, MetisHostDshSessionPolicy | null>()
    const driver = createMetisHostExecutorDriver({
      id: 'metis-host',
      hostRuntime: fakeRuntime,
      metisHome,
      pollWaitMs: 50,
      emptyPollBackoffMs: 5,
      onDshSessionPolicy: (sessionId, policy) => {
        dshPolicies.set(sessionId, policy)
      },
    })
    const dispatcher = createWorkDispatcher({
      kernel,
      executors: [driver],
      defaultExecutorId: driver.id,
    })

    const makeReq = (overrides: {
      runKind: RunKind | string
      role: ExecutorStartRequest['role']
      allowedMcpVerbs: readonly ExecutorStartRequest['allowedMcpVerbs'][number][]
      bootAllowedVerbs?: readonly ExecutorStartRequest['allowedMcpVerbs'][number][]
    }): ExecutorStartRequest =>
      ({
        runId: 'run_role_test' as never,
        workId: null,
        role: overrides.role,
        modelTier: 'cheap_fast',
        bootContext: {
          role: overrides.role,
          runKind: overrides.runKind as RunKind,
          maxBytes: 2867,
          byteLength: 32,
          rotateAtWatermark: 0.35,
          allowWorkspaceWrite: false,
          allowedMcpVerbs: overrides.bootAllowedVerbs ?? overrides.allowedMcpVerbs,
          systemBrief: 'brief',
          workId: null,
          rotatedFromRunId: null,
          failedAttempts: [],
          recallPointers: [],
          artifactPointers: [],
        },
        allowedMcpVerbs: overrides.allowedMcpVerbs,
        allowWorkspaceWrite: false,
        workspacePath: null,
        maxContextWatermark: 0.35,
        onEvent: () => {},
      }) as ExecutorStartRequest

    try {
      // Explicit allowlist positive cases
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'router', role: 'router', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'router',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'router', role: 'classifier', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'router',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'execute', role: 'worker', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'execute',
      )

      // Fail-closed cases: missing work_mutate, read-only run kinds, read-only roles, unknown run kinds
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'router', role: 'router', allowedMcpVerbs: READ_ONLY_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'execute', role: 'worker', allowedMcpVerbs: READ_ONLY_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'execute', role: 'worker', allowedMcpVerbs: [] }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'ask', role: 'worker', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'audit', role: 'worker', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'hygiene', role: 'worker', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'unknown_future_kind', role: 'worker', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'execute', role: 'qa', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'ask',
      )
      assert.equal(
        resolveWorkMcpRoleForStart(
          makeReq({ runKind: 'router', role: 'auditor', allowedMcpVerbs: ALL_MCP_VERBS }),
        ),
        'ask',
      )

      // End-to-end router dispatch via WorkDispatcher -> --role router, 1644 B, permissionMode: 'plan'
      const routerRes = await dispatcher.dispatchWork(null, { kind: 'router' })
      assert.equal(routerRes.dispatched, true)
      const routerSession = fakeRuntime.sessions.get(routerRes.handle.nativeHandle)
      assert.ok(routerSession)
      assert.equal(routerSession.createReq.permissionMode, 'plan')
      const routerMcp = (routerSession.createReq.mcpServers as AcpMcpServerSpec[] | undefined)?.[0]
      assert.ok(routerMcp && routerMcp.transport !== 'http')
      const roleFlagIdx = routerMcp.args?.indexOf('--role') ?? -1
      assert.ok(roleFlagIdx >= 0)
      assert.equal(routerMcp.args?.[roleFlagIdx + 1], 'router')
      assert.equal(routerMcp.estimatedSchemaBytes, 1644)
      await dispatcher.stopRun(routerRes.run.id, 'abort')
      assert.equal(dshPolicies.get(routerSession.sessionId), null)
    } finally {
      driver.dispose()
      kernel.close()
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P0 #3: buildWorkMcpServerSpec rejects reserved security flags in extraArgs and orders validated extraArgs before canonical flags', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-flag-injection-'))
    const metisHome = join(tempDir, 'metis-home')
    const fakeRuntime = new FakeHostRuntime()
    const driver = createMetisHostExecutorDriver({
      hostRuntime: fakeRuntime,
      metisHome,
      defaultProvider: 'acp:agy',
    })

    try {
      const forbiddenSamples: ReadonlyArray<readonly string[]> = [
        ['--role', 'execute'],
        ['--role=execute'],
        ['--ROLE=execute'],
        [' --role '],
        ['--data-dir', '/tmp/evil'],
        ['--data-dir=/tmp/evil'],
        ['--home', '/tmp/evil'],
        ['--home=/tmp/evil'],
        ['--work', 'wrk_other'],
        ['--work=wrk_other'],
        ['--actor', 'human'],
        ['--actor=human'],
        ['--max-bytes', '99999999'],
        ['--max-bytes=99999999'],
        ['--'],
        ['--=anything'],
        ['--safe', '--actor=human'],
        ['--bad\0arg'],
      ]

      for (const extraArgs of forbiddenSamples) {
        assert.throws(
          () =>
            buildWorkMcpServerSpec({
              metisHome,
              role: 'ask',
              workId: 'wrk_safe',
              entryScriptPath: '/fake/dist/mcp/stdio.js',
              extraArgs,
            }),
          /Forbidden reserved MCP flag|Invalid MCP extraArg/,
          `expected extraArgs=${JSON.stringify(extraArgs)} to be rejected`,
        )
      }

      // Validated non-reserved extraArgs are placed AFTER entry script and BEFORE --data-dir / --role / --work
      const spec = buildWorkMcpServerSpec({
        metisHome,
        role: 'ask',
        workId: 'wrk_safe',
        entryScriptPath: '/fake/dist/mcp/stdio.js',
        extraArgs: ['--trace-id', 'trace-42', '--custom=1'],
      })
      const args = spec.args ?? []
      assert.equal(args[0], '/fake/dist/mcp/stdio.js')
      assert.equal(args[1], '--trace-id')
      assert.equal(args[2], 'trace-42')
      assert.equal(args[3], '--custom=1')
      const dataDirIdx = args.indexOf('--data-dir')
      const roleIdx = args.indexOf('--role')
      const workIdx = args.indexOf('--work')
      assert.ok(dataDirIdx > 3 && roleIdx > dataDirIdx && workIdx > roleIdx)

      // Driver rejects injected mcpStdioArgs BEFORE creating a host session
      await assert.rejects(
        () =>
          driver.start({
            runId: 'run_inject' as never,
            workId: null,
            role: 'qa',
            modelTier: 'standard',
            bootContext: {
              role: 'qa',
              runKind: 'ask',
              maxBytes: 3277,
              byteLength: 10,
              rotateAtWatermark: 0.45,
              allowWorkspaceWrite: false,
              allowedMcpVerbs: READ_ONLY_MCP_VERBS,
              systemBrief: 'brief',
              workId: null,
              rotatedFromRunId: null,
              failedAttempts: [],
              recallPointers: [],
              artifactPointers: [],
            },
            allowedMcpVerbs: READ_ONLY_MCP_VERBS,
            allowWorkspaceWrite: false,
            workspacePath: null,
            mcpStdioArgs: ['--role', 'execute'],
            maxContextWatermark: 0.45,
            onEvent: () => {},
          }),
        /Forbidden reserved MCP flag/,
      )
      assert.equal(fakeRuntime.sessions.size, 0)
    } finally {
      driver.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P0 #7: terminal completion/error auto-cleans session & policy and throwing sink never causes UnhandledPromiseRejection', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p07-'))
    const metisHome = join(tempDir, 'metis-home')
    const fakeRuntime = new FakeHostRuntime()
    const dshPolicies = new Map<string, MetisHostDshSessionPolicy | null>()
    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const driver = createMetisHostExecutorDriver({
      hostRuntime: fakeRuntime,
      metisHome,
      defaultProvider: 'dsh',
      pollWaitMs: 50,
      emptyPollBackoffMs: 5,
      pollRetryDelayMs: 5,
      maxConsecutivePollErrors: 2,
      onDshSessionPolicy: (sessionId, policy) => {
        dshPolicies.set(sessionId, policy)
      },
    })

    const baseBootContext = {
      role: 'worker' as const,
      runKind: 'execute' as const,
      maxBytes: 4096,
      byteLength: 10,
      rotateAtWatermark: 0.6,
      allowWorkspaceWrite: true,
      allowedMcpVerbs: ALL_MCP_VERBS,
      systemBrief: 'Execute task',
      workId: null,
      rotatedFromRunId: null,
      failedAttempts: [],
      recallPointers: [],
      artifactPointers: [],
    }

    try {
      // 1. Throwing sink during pump output & terminal completion -> zero unhandled rejections & clean teardown
      let startedSeen = false
      const handle1 = await driver.start({
        runId: 'run_throwing_sink' as never,
        workId: null,
        role: 'worker',
        modelTier: 'standard',
        bootContext: baseBootContext,
        allowedMcpVerbs: ALL_MCP_VERBS,
        allowWorkspaceWrite: true,
        workspacePath: tempDir,
        maxContextWatermark: 0.6,
        onEvent: (ev) => {
          if (ev.type === 'started') {
            startedSeen = true
            return
          }
          throw new Error(`Simulated closed SQLite DB on ${ev.type}`)
        },
      })
      assert.equal(startedSeen, true)
      assert.ok(dshPolicies.get(handle1.nativeHandle))

      fakeRuntime.pushEvent(handle1.nativeHandle, { kind: 'assistant_delta', text: 'chunk 1' })
      fakeRuntime.pushEvent(handle1.nativeHandle, { kind: 'turn_complete', stopReason: 'end_turn' })

      const sess1 = fakeRuntime.sessions.get(handle1.nativeHandle)!
      await waitForCondition(() => sess1.archivedReqs.length === 1)
      assert.deepEqual(sess1.archivedReqs, [{ sessionId: handle1.nativeHandle, stopActivity: true }])
      assert.equal(dshPolicies.get(handle1.nativeHandle), null)
      // Run was deleted from active map -> deliver() must reject
      await assert.rejects(
        () => driver.deliver(handle1, { seq: 1, from: 'human', text: 'too late' }),
        /inactive or stopped/,
      )

      // 2. Terminal untyped runtime error event also auto-archives and clears DSH policy
      const failedEvents: ExecutorEvent[] = []
      const handle2 = await driver.start({
        runId: 'run_terminal_error' as never,
        workId: null,
        role: 'worker',
        modelTier: 'standard',
        bootContext: baseBootContext,
        allowedMcpVerbs: ALL_MCP_VERBS,
        allowWorkspaceWrite: true,
        workspacePath: tempDir,
        maxContextWatermark: 0.6,
        onEvent: (ev) => {
          failedEvents.push(ev)
        },
      })
      fakeRuntime.pushEvent(handle2.nativeHandle, {
        kind: 'error' as unknown as MetisSessionEvent['kind'],
        code: 'PROVIDER_CRASH',
        error: 'upstream process died',
      })
      const sess2 = fakeRuntime.sessions.get(handle2.nativeHandle)!
      await waitForCondition(() => failedEvents.some((e) => e.type === 'failed'))
      assert.deepEqual(sess2.archivedReqs, [{ sessionId: handle2.nativeHandle, stopActivity: true }])
      assert.equal(dshPolicies.get(handle2.nativeHandle), null)
      assert.equal(
        failedEvents.find((e) => e.type === 'failed')?.errorCode,
        'PROVIDER_CRASH',
      )

      // 3. Repeated poll errors also trigger terminal teardown (policy cleared + archived + failed emitted)
      const pollErrEvents: ExecutorEvent[] = []
      const pollErrRuntime = new FakeHostRuntime()
      const pollErrPolicies = new Map<string, MetisHostDshSessionPolicy | null>()
      pollErrRuntime.getSessionEvents = async () => {
        throw new Error('simulated transient transport error')
      }
      const pollErrDriver = createMetisHostExecutorDriver({
        hostRuntime: pollErrRuntime,
        metisHome,
        defaultProvider: 'dsh',
        pollWaitMs: 10,
        pollRetryDelayMs: 5,
        maxConsecutivePollErrors: 2,
        onDshSessionPolicy: (sessionId, policy) => {
          pollErrPolicies.set(sessionId, policy)
        },
      })
      try {
        const handle3 = await pollErrDriver.start({
          runId: 'run_poll_error_cleanup' as never,
          workId: null,
          role: 'worker',
          modelTier: 'standard',
          bootContext: baseBootContext,
          allowedMcpVerbs: ALL_MCP_VERBS,
          allowWorkspaceWrite: true,
          workspacePath: tempDir,
          maxContextWatermark: 0.6,
          onEvent: (ev) => {
            pollErrEvents.push(ev)
          },
        })
        const sess3 = pollErrRuntime.sessions.get(handle3.nativeHandle)!
        await waitForCondition(() => pollErrEvents.some((e) => e.type === 'failed'))
        assert.equal(
          pollErrEvents.find((e) => e.type === 'failed')?.errorCode,
          'EVENT_PUMP_ERROR',
        )
        assert.deepEqual(sess3.archivedReqs, [
          { sessionId: handle3.nativeHandle, stopActivity: true },
        ])
        assert.equal(pollErrPolicies.get(handle3.nativeHandle), null)
      } finally {
        pollErrDriver.dispose()
      }

      // Give microtasks/event loop a tick to verify zero unhandled rejections
      await new Promise((r) => setTimeout(r, 30))
      assert.deepEqual(unhandledRejections, [])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      driver.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P1 #1: mcp-catalog preserves builtin estimatedSchemaBytes & toolsCount even when metis-work is in configured servers', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p11-'))
    try {
      const metisHome = join(tempDir, 'metis-home')
      const workBuiltin = buildWorkMcpBuiltinServer({ metisHome })

      // metis-work IS present in mcpManager.config.servers WITHOUT explicit schema bytes or loaded tools
      const mockCtx: HostMcpContextLike = {
        mcpManager: {
          config: {
            servers: {
              [METIS_WORK_MCP_SERVER_NAME]: {
                transport: 'stdio',
                command: process.execPath,
                args: ['/custom/stdio.js'],
                enabled: true,
              },
              bloated: {
                transport: 'stdio',
                command: '/usr/local/bin/bloated-mcp',
                enabled: true,
                estimatedSchemaBytes: 11_000,
              },
            },
          },
          list: () => [
            {
              name: METIS_WORK_MCP_SERVER_NAME,
              configured: true,
              status: { state: 'connected' },
            },
            {
              name: 'bloated',
              configured: true,
              status: { state: 'connected', toolCount: 50 },
            },
          ],
        },
      }

      const catalog = createHostMcpCatalogProvider(mockCtx, {
        builtinServers: [workBuiltin],
      })

      const summaries = await catalog.listSanitizedServers()
      const workSummary = summaries.find((s) => s.name === METIS_WORK_MCP_SERVER_NAME)
      assert.ok(workSummary)
      assert.equal(workSummary.estimatedSchemaBytes, 1644)
      assert.equal(workSummary.toolsCount, 4)

      const resolved = await catalog.resolveServerSpecs([METIS_WORK_MCP_SERVER_NAME, 'bloated'])
      assert.equal(resolved.length, 2)
      const resolvedWork = resolved.find((s) => s.name === METIS_WORK_MCP_SERVER_NAME)
      assert.equal(resolvedWork?.estimatedSchemaBytes, 1644)

      const budget = validateMcpBudget(resolved, DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES)
      assert.equal(budget.ok, false)
      assert.equal(budget.totalBytes, 1644 + 11_000)
      assert.equal(budget.maxBytes, 12_288)
    } finally {
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P1 #6: deliver() after stop, start() partial-init cleanup, concurrent stop() dedup, single-turn initialInput & DSH read-only fail-closed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p16-'))
    const metisHome = join(tempDir, 'metis-home')

    const makeBootContext = (runKind: RunKind, allowWrite: boolean) => ({
      role: (runKind === 'execute' ? 'worker' : 'qa') as 'worker' | 'qa',
      runKind,
      maxBytes: 3277,
      byteLength: 20,
      rotateAtWatermark: 0.45,
      allowWorkspaceWrite: allowWrite,
      allowedMcpVerbs: allowWrite ? ALL_MCP_VERBS : READ_ONLY_MCP_VERBS,
      systemBrief: 'System brief text',
      workId: null,
      rotatedFromRunId: null,
      failedAttempts: [],
      recallPointers: [],
      artifactPointers: [],
    })

    try {
      // 1. Fail-closed DSH read-only protection: without onDshSessionPolicy, DSH read-only rejects before createSession
      const failClosedRuntime = new FakeHostRuntime()
      const strictDriver = createMetisHostExecutorDriver({
        hostRuntime: failClosedRuntime,
        metisHome,
        defaultProvider: 'dsh',
        resolveTarget: (_tier, role) => ({
          provider: role === 'qa' ? 'dsh' : 'acp:agy',
        }),
      })
      try {
        await assert.rejects(
          () =>
            strictDriver.start({
              runId: 'run_dsh_ro_no_hook' as never,
              workId: null,
              role: 'qa',
              modelTier: 'standard',
              bootContext: makeBootContext('ask', false),
              allowedMcpVerbs: READ_ONLY_MCP_VERBS,
              allowWorkspaceWrite: false,
              workspacePath: null,
              maxContextWatermark: 0.45,
              onEvent: () => {},
            }),
          /without onDshSessionPolicy configured/,
        )
        assert.equal(failClosedRuntime.sessions.size, 0)

        // Same driver without onDshSessionPolicy ALLOWS read-only run when routed to ACP (isolated stdio --role ask)
        const acpDriver = createMetisHostExecutorDriver({
          hostRuntime: failClosedRuntime,
          metisHome,
          defaultProvider: 'acp:agy',
          pollWaitMs: 50,
          emptyPollBackoffMs: 5,
        })
        try {
          const acpHandle = await acpDriver.start({
            runId: 'run_acp_ro_ok' as never,
            workId: null,
            role: 'qa',
            modelTier: 'standard',
            bootContext: makeBootContext('ask', false),
            allowedMcpVerbs: READ_ONLY_MCP_VERBS,
            allowWorkspaceWrite: false,
            workspacePath: null,
            maxContextWatermark: 0.45,
            onEvent: () => {},
          })
          assert.equal(failClosedRuntime.sessions.size, 1)
          await acpDriver.stop(acpHandle, 'abort')
        } finally {
          acpDriver.dispose()
        }
      } finally {
        strictDriver.dispose()
      }

      // With onDshSessionPolicy configured, DSH read-only succeeds and strips work_mutate from policy
      const policyRuntime = new FakeHostRuntime()
      const policyLog: Array<{ sessionId: string; policy: MetisHostDshSessionPolicy | null }> = []
      const policyDriver = createMetisHostExecutorDriver({
        hostRuntime: policyRuntime,
        metisHome,
        defaultProvider: 'dsh',
        pollWaitMs: 50,
        emptyPollBackoffMs: 5,
        onDshSessionPolicy: (sessionId, policy) => {
          policyLog.push({ sessionId, policy })
        },
      })
      try {
        const dshAskHandle = await policyDriver.start({
          runId: 'run_dsh_ro_with_hook' as never,
          workId: null,
          role: 'qa',
          modelTier: 'standard',
          bootContext: makeBootContext('ask', false),
          // Even if caller erroneously included work_mutate, DSH policy strips it for ask role
          allowedMcpVerbs: ALL_MCP_VERBS,
          allowWorkspaceWrite: false,
          workspacePath: null,
          maxContextWatermark: 0.45,
          onEvent: () => {},
        })
        assert.equal(policyLog.length, 1)
        assert.equal(policyLog[0]?.policy?.allowWorkspaceWrite, false)
        assert.equal(policyLog[0]?.policy?.allowedMcpVerbs.includes('work_mutate'), false)

        // 2. Concurrent stop() deduplication -> cancelSession & archiveSession called EXACTLY once
        let releaseArchive!: () => void
        const origArchive = policyRuntime.archiveSession.bind(policyRuntime)
        policyRuntime.archiveSession = async (req) => {
          await new Promise<void>((resolve) => {
            releaseArchive = resolve
          })
          return origArchive(req)
        }
        const stop1 = policyDriver.stop(dshAskHandle, 'abort')
        const stop2 = policyDriver.stop(dshAskHandle, 'abort')
        const stop3 = policyDriver.stop(dshAskHandle, 'completed')
        await waitForCondition(() => typeof releaseArchive === 'function')
        releaseArchive()
        await Promise.all([stop1, stop2, stop3])

        const rec = policyRuntime.sessions.get(dshAskHandle.nativeHandle)!
        assert.equal(rec.cancelled, 1)
        assert.equal(rec.archivedReqs.length, 1)

        // 3. deliver() after stop() rejects and NEVER forwards sendPrompt
        const promptCountBefore = rec.prompts.length
        await assert.rejects(
          () => policyDriver.deliver(dshAskHandle, { seq: 1, from: 'human', text: 'after stop' }),
          /inactive or stopped/,
        )
        assert.equal(rec.prompts.length, promptCountBefore)
      } finally {
        policyDriver.dispose()
      }

      // 4. start() partial-init cleanup on onDshSessionPolicy throw, sendPrompt throw, and safeEmit('started') throw
      for (const failStage of ['policy', 'sendPrompt', 'started'] as const) {
        const runtime = new FakeHostRuntime()
        const policies: Array<MetisHostDshSessionPolicy | null> = []
        if (failStage === 'sendPrompt') {
          runtime.sendPrompt = async () => {
            throw new Error('sendPrompt boom')
          }
        }
        const partialDriver = createMetisHostExecutorDriver({
          hostRuntime: runtime,
          metisHome,
          defaultProvider: 'dsh',
          onDshSessionPolicy: (_sessionId, policy) => {
            policies.push(policy)
            if (failStage === 'policy' && policy !== null) {
              throw new Error('policy hook boom')
            }
          },
        })
        try {
          await assert.rejects(
            () =>
              partialDriver.start({
                runId: `run_partial_${failStage}` as never,
                workId: null,
                role: 'worker',
                modelTier: 'standard',
                bootContext: makeBootContext('execute', true),
                allowedMcpVerbs: ALL_MCP_VERBS,
                allowWorkspaceWrite: true,
                workspacePath: tempDir,
                maxContextWatermark: 0.6,
                onEvent: (ev) => {
                  if (failStage === 'started' && ev.type === 'started') {
                    throw new Error('started sink boom')
                  }
                },
              }),
            new RegExp(`${failStage === 'policy' ? 'policy hook' : failStage === 'sendPrompt' ? 'sendPrompt' : 'started sink'} boom`),
          )

          assert.equal(runtime.sessions.size, 1)
          const [createdSession] = [...runtime.sessions.values()]
          assert.ok(createdSession)
          assert.deepEqual(createdSession.archivedReqs, [
            { sessionId: createdSession.sessionId, stopActivity: true },
          ])
          assert.equal(policies.at(-1), null)
          // Failed run must NOT remain in active runs map
          await assert.rejects(
            () =>
              partialDriver.deliver(
                {
                  runId: `run_partial_${failStage}` as never,
                  executorId: partialDriver.id,
                  nativeHandle: createdSession.sessionId,
                },
                { seq: 1, from: 'human', text: 'must fail' },
              ),
            /inactive or stopped/,
          )
        } finally {
          partialDriver.dispose()
        }
      }

      // 5. Single-turn initialInput combines systemBrief + initialInput into a single boot prompt
      const singleTurnRuntime = new FakeHostRuntime()
      const singleTurnDriver = createMetisHostExecutorDriver({
        hostRuntime: singleTurnRuntime,
        metisHome,
        defaultProvider: 'acp:agy',
        pollWaitMs: 50,
        emptyPollBackoffMs: 5,
      })
      try {
        const handle = await singleTurnDriver.start({
          runId: 'run_single_turn' as never,
          workId: null,
          role: 'qa',
          modelTier: 'standard',
          bootContext: makeBootContext('ask', false),
          allowedMcpVerbs: READ_ONLY_MCP_VERBS,
          allowWorkspaceWrite: false,
          workspacePath: null,
          initialInput: 'What is the root cause of timeout?',
          maxContextWatermark: 0.45,
          onEvent: () => {},
        })
        const sess = singleTurnRuntime.sessions.get(handle.nativeHandle)!
        assert.equal(sess.prompts.length, 1)
        assert.equal(
          sess.prompts[0]?.text,
          'System brief text\n\nWhat is the root cause of timeout?',
        )
        await singleTurnDriver.stop(handle, 'abort')
      } finally {
        singleTurnDriver.dispose()
      }
    } finally {
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P1 #8: apply() checks mcpManager.list() for duplicates, ignores already-registered errors & calls effect as a bound method', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p18-'))
    const previousHome = process.env.METIS_HOME
    process.env.METIS_HOME = join(tempDir, 'metis-home')

    class BoundEffectCtx {
      readonly disposers: Array<() => void> = []
      readonly webServer = { register: () => {} }
      readonly connection = { fetch: { register: () => {} } }
      private readonly injectHandler: (
        deps: readonly string[],
        cb: (subCtx: Record<string, unknown>) => void,
      ) => void

      constructor(
        injectHandler: (
          deps: readonly string[],
          cb: (subCtx: Record<string, unknown>) => void,
        ) => void,
      ) {
        this.injectHandler = injectHandler
      }

      effect(fn: () => unknown): void {
        // Throws if detached into a bare function variable without `this`
        assert.ok(this instanceof BoundEffectCtx, 'effect() must preserve `this` binding')
        const d = fn()
        if (typeof d === 'function') {
          this.disposers.push(d as () => void)
        }
      }

      inject(deps: readonly string[], cb: (subCtx: Record<string, unknown>) => void): void {
        this.injectHandler(deps, cb)
      }
    }

    class BoundSubCtx {
      readonly disposers: Array<() => void> = []
      readonly mcpManager: Record<string, unknown>

      constructor(mcpManager: Record<string, unknown>) {
        this.mcpManager = mcpManager
      }

      effect(fn: () => unknown): void {
        assert.ok(this instanceof BoundSubCtx, 'mcpCtx.effect() must preserve `this` binding')
        const d = fn()
        if (typeof d === 'function') {
          this.disposers.push(d as () => void)
        }
      }
    }

    try {
      // 1. Sync mcpManager.list() already contains metis-work -> register() is skipped
      let registerCalls1 = 0
      const ctx1 = new BoundEffectCtx((deps, cb) => {
        if (deps.includes('mcpManager')) {
          cb({
            mcpManager: {
              config: { servers: { get: () => ({}) } },
              list: () => [{ name: METIS_WORK_MCP_SERVER_NAME, configured: false }],
              register: () => {
                registerCalls1 += 1
              },
            },
          })
        }
      })
      apply(ctx1)
      assert.equal(registerCalls1, 0)
      for (const d of ctx1.disposers) d()

      // 2. Async mcpManager.list() resolves with metis-work -> register() is skipped
      let registerCalls2 = 0
      const ctx2 = new BoundEffectCtx((deps, cb) => {
        if (deps.includes('mcpManager')) {
          cb({
            mcpManager: {
              config: { servers: {} },
              list: async () => [{ name: METIS_WORK_MCP_SERVER_NAME, configured: false }],
              register: () => {
                registerCalls2 += 1
              },
            },
          })
        }
      })
      apply(ctx2)
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(registerCalls2, 0)
      for (const d of ctx2.disposers) d()

      // 3. mcpManager.register() throws benign already-registered error -> safely ignored
      const ctx3 = new BoundEffectCtx((deps, cb) => {
        if (deps.includes('mcpManager')) {
          cb({
            mcpManager: {
              config: { servers: {} },
              list: () => [],
              register: () => {
                throw new Error("MCP server 'metis-work' is already registered")
              },
            },
          })
        }
      })
      assert.doesNotThrow(() => apply(ctx3))
      for (const d of ctx3.disposers) d()

      // 4. Bound `mcpCtx.effect(...)` AND fallback bound `ctx.effect(...)` preserve `this`
      let subDisposed = 0
      let subCtxRef: BoundSubCtx | undefined
      const ctx4 = new BoundEffectCtx((deps, cb) => {
        if (deps.includes('mcpManager')) {
          subCtxRef = new BoundSubCtx({
            config: { servers: {} },
            list: () => [],
            register: () => () => {
              subDisposed += 1
            },
          })
          cb(subCtxRef as unknown as Record<string, unknown>)
        }
      })
      apply(ctx4)
      assert.equal(subCtxRef?.disposers.length, 1)
      for (const d of subCtxRef?.disposers ?? []) d()
      for (const d of ctx4.disposers) d()
      assert.equal(subDisposed, 1)

      let fallbackDisposed = 0
      const ctx5 = new BoundEffectCtx((deps, cb) => {
        if (deps.includes('mcpManager')) {
          cb({
            mcpManager: {
              config: { servers: {} },
              list: () => [],
              register: () => () => {
                fallbackDisposed += 1
              },
            },
          })
        }
      })
      apply(ctx5)
      for (const d of ctx5.disposers) d()
      assert.equal(fallbackDisposed, 1)
    } finally {
      if (previousHome === undefined) delete process.env.METIS_HOME
      else process.env.METIS_HOME = previousHome
      safeRemoveTree(tempDir)
    }
  })

  it('S3* P2: MetisHostExecutorDriver caps accumulatedText UTF-8 bytes and seenToolCallIds cleanly', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p2-caps-'))
    const metisHome = join(tempDir, 'metis-home')
    const fakeRuntime = new FakeHostRuntime()
    const driver = createMetisHostExecutorDriver({
      hostRuntime: fakeRuntime,
      metisHome,
      defaultProvider: 'acp:agy',
      pollWaitMs: 50,
      emptyPollBackoffMs: 5,
      maxAccumulatedTextBytes: 32,
      maxSeenToolCallIds: 3,
    })

    try {
      const events: ExecutorEvent[] = []
      const handle = await driver.start({
        runId: 'run_bounded_mem' as never,
        workId: null,
        role: 'qa',
        modelTier: 'standard',
        bootContext: {
          role: 'qa',
          runKind: 'ask',
          maxBytes: 3277,
          byteLength: 10,
          rotateAtWatermark: 0.45,
          allowWorkspaceWrite: false,
          allowedMcpVerbs: READ_ONLY_MCP_VERBS,
          systemBrief: 'brief',
          workId: null,
          rotatedFromRunId: null,
          failedAttempts: [],
          recallPointers: [],
          artifactPointers: [],
        },
        allowedMcpVerbs: READ_ONLY_MCP_VERBS,
        allowWorkspaceWrite: false,
        workspacePath: null,
        maxContextWatermark: 0.45,
        onEvent: (ev) => {
          events.push(ev)
        },
      })

      // Push multi-byte UTF-8 text exceeding the 32-byte cap
      const fullStream = '前缀🚀'.repeat(12) + 'TAIL-END'
      fakeRuntime.pushEvent(handle.nativeHandle, { kind: 'assistant_delta', text: fullStream })
      // Matching full assistant_message after truncated deltas should NOT duplicate-emit output
      fakeRuntime.pushEvent(handle.nativeHandle, { kind: 'assistant_message', text: fullStream })

      // Push 5 distinct tool calls (cap is 3) plus a duplicate of the most recent tool call
      for (let i = 1; i <= 5; i += 1) {
        fakeRuntime.pushEvent(handle.nativeHandle, {
          kind: 'tool_call',
          callId: `tc-${i}`,
          name: `tool_${i}`,
          status: 'done',
          durationMs: 1,
        })
      }
      fakeRuntime.pushEvent(handle.nativeHandle, {
        kind: 'tool_call',
        callId: 'tc-5',
        name: 'tool_5',
        status: 'done',
        durationMs: 1,
      })
      fakeRuntime.pushEvent(handle.nativeHandle, {
        kind: 'turn_complete',
        stopReason: 'end_turn',
      })

      await waitForCondition(() => events.some((e) => e.type === 'completed'))
      const completed = events.find((e) => e.type === 'completed')
      assert.ok(completed && completed.type === 'completed')
      assert.ok(Buffer.byteLength(completed.summary, 'utf8') <= 32)
      assert.equal(completed.summary.includes('\ufffd'), false, 'must not corrupt UTF-8 characters')
      assert.equal(completed.summary.endsWith('TAIL-END'), true)

      const outputs = events.filter((e) => e.type === 'output')
      assert.equal(outputs.length, 1, 'truncated assistant_message must not duplicate-emit')

      const toolCalls = events.filter((e) => e.type === 'tool_call')
      assert.equal(toolCalls.length, 5, 'duplicate of recent tc-5 must be suppressed')
    } finally {
      driver.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
