import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  AcpClient,
  AcpTerminalManager,
  JsonRpcError,
  normalizeSessionUpdate,
  type AcpTerminalOutputUpdate,
  type AcpTerminalProcess,
  type AcpTerminalSpawnRequest,
  type AcpTransport,
  type NormalizedSessionEvent,
} from '../src/index.ts'

interface FakeTerminalProcess extends AcpTerminalProcess {
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly killSignals: Array<NodeJS.Signals | number | undefined>
  readonly request: AcpTerminalSpawnRequest
  finish(code: number | null, signal?: NodeJS.Signals | null): void
}

function createFakeTerminalProcess(request: AcpTerminalSpawnRequest): FakeTerminalProcess {
  const emitter = new EventEmitter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const killSignals: Array<NodeJS.Signals | number | undefined> = []

  const proc: FakeTerminalProcess = {
    stdout,
    stderr,
    killSignals,
    request,
    kill(signal?: NodeJS.Signals | number) {
      killSignals.push(signal)
      return true
    },
    on(event: string, listener: (...args: any[]) => void) {
      emitter.on(event, listener)
      return proc
    },
    finish(code: number | null, signal: NodeJS.Signals | null = null) {
      stdout.end()
      stderr.end()
      emitter.emit('exit', code, signal)
      emitter.emit('close', code, signal)
    },
  }
  return proc
}

interface FakeTimer {
  readonly id: number
  readonly cb: () => void
  readonly fireAt: number
  cancelled: boolean
}

function createManualClock(startMs = 1_000) {
  let nowMs = startMs
  let nextId = 1
  const timers = new Map<number, FakeTimer>()

  return {
    now: () => nowMs,
    setTimeoutFn: (cb: () => void, delayMs: number) => {
      const id = nextId++
      const handle: FakeTimer = { id, cb, fireAt: nowMs + delayMs, cancelled: false }
      timers.set(id, handle)
      return handle as unknown as ReturnType<typeof setTimeout>
    },
    clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => {
      const timer = handle as unknown as FakeTimer
      timer.cancelled = true
      timers.delete(timer.id)
    },
    advance(deltaMs: number) {
      nowMs += deltaMs
      const due = [...timers.values()]
        .filter((t) => !t.cancelled && t.fireAt <= nowMs)
        .sort((a, b) => a.fireAt - b.fireAt)
      for (const timer of due) {
        if (timer.cancelled) continue
        timers.delete(timer.id)
        timer.cb()
      }
    },
    pendingCount: () => timers.size,
  }
}

describe('AcpTerminalManager lifecycle, ring-buffer cap, throttling, kill & dispose', () => {
  it('enforces command validation, concurrency cap, ring-buffer tail cap with UTF-8 & ANSI safety, and throttled output callbacks', async () => {
    const clock = createManualClock(1_000)
    const spawned: FakeTerminalProcess[] = []
    const updates: AcpTerminalOutputUpdate[] = []
    let seq = 0

    const manager = new AcpTerminalManager({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      idGenerator: () => `term-${++seq}`,
      maxConcurrentTerminals: 2,
      outputThrottleMs: 50,
      spawnProcess: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawned.push(proc)
        return proc
      },
      onTerminalOutput: (u) => updates.push(u),
    })

    // Validation errors
    assert.throws(
      () => manager.create({ command: '   ' }),
      (err) => err instanceof JsonRpcError && err.code === -32602,
    )
    assert.throws(
      () => manager.create({ command: 'echo\nhi' }),
      (err) => err instanceof JsonRpcError && err.code === -32602,
    )
    assert.throws(
      () => manager.create({ command: 'echo', args: 'not-array' }),
      (err) => err instanceof JsonRpcError && err.code === -32602,
    )

    // Create terminal with tight 64-byte ring buffer cap
    const { terminalId } = manager.create({
      sessionId: 'sess-1',
      command: 'npm',
      args: ['test'],
      cwd: '/repo',
      env: [{ name: 'FORCE_COLOR', value: '1' }],
      outputByteLimit: 64,
    })
    assert.equal(terminalId, 'term-1')
    assert.equal(manager.activeCount, 1)
    assert.equal(spawned[0]?.request.cwd, '/repo')
    assert.equal(spawned[0]?.request.env?.FORCE_COLOR, '1')

    // Concurrency cap enforcement (max 2)
    const second = manager.create({ sessionId: 'sess-1', command: 'sleep', args: ['10'] })
    assert.equal(manager.activeCount, 2)
    assert.throws(
      () => manager.create({ sessionId: 'sess-1', command: 'echo', args: ['3rd'] }),
      (err) => err instanceof JsonRpcError && err.code === -32000,
    )

    // First chunk emits immediately (leading edge)
    const proc1 = spawned[0]!
    proc1.stdout.write('head-output-that-will-be-evicted-0123456789-中文测试\n')
    assert.equal(updates.length, 1)
    assert.equal(updates[0]?.terminalId, 'term-1')
    assert.equal(updates[0]?.sessionId, 'sess-1')

    // Second chunk within 50ms window is throttled (coalesced)
    clock.advance(20)
    const ansiTail = '\u001b[32mPASS 中文 OK\u001b[0m\n'
    proc1.stderr.write(ansiTail)
    assert.equal(updates.length, 1)

    // Advance past 50ms throttle window -> trailing edge emits latest UTF-8-safe tail
    clock.advance(35)
    assert.equal(updates.length, 2)
    const latestOut = updates[1]!
    assert.equal(latestOut.truncated, true)
    assert.equal(Buffer.byteLength(latestOut.output, 'utf8') <= 64, true)
    assert.equal(latestOut.output.endsWith(ansiTail), true)
    assert.equal(latestOut.output.includes('\uFFFD'), false)

    // terminal/output matches snapshot
    const polled = manager.output({ sessionId: 'sess-1', terminalId })
    assert.equal(polled.output, latestOut.output)
    assert.equal(polled.truncated, true)
    assert.equal(polled.exitStatus, undefined)

    // Session scoping rejects mismatched sessionId
    assert.throws(
      () => manager.output({ sessionId: 'other-session', terminalId }),
      (err) => err instanceof JsonRpcError && err.code === -32002,
    )

    // wait_for_exit resolves upon process close and emits final update with exitStatus
    const waitPromise = manager.waitForExit({ sessionId: 'sess-1', terminalId })
    proc1.finish(0)
    const exitStatus = await waitPromise
    assert.deepEqual(exitStatus, { exitCode: 0, signal: null })
    assert.equal(updates.length, 3)
    assert.deepEqual(updates[2]?.exitStatus, { exitCode: 0, signal: null })
    assert.equal(manager.activeCount, 1)

    // Kill sends SIGTERM then SIGKILL after grace period if still alive
    const proc2 = spawned[1]!
    manager.kill({ sessionId: 'sess-1', terminalId: second.terminalId })
    assert.deepEqual(proc2.killSignals, ['SIGTERM'])
    clock.advance(2_000)
    assert.deepEqual(proc2.killSignals, ['SIGTERM', 'SIGKILL'])

    // Release removes terminal
    manager.release({ sessionId: 'sess-1', terminalId })
    assert.equal(manager.hasTerminal(terminalId), false)
    assert.throws(
      () => manager.output({ terminalId }),
      (err) => err instanceof JsonRpcError && err.code === -32002,
    )

    // Dispose kills remaining running terminals and clears all timers cleanly
    const wait2 = manager.waitForExit({ sessionId: 'sess-1', terminalId: second.terminalId })
    manager.dispose()
    await assert.rejects(wait2, (err) => err instanceof JsonRpcError && err.code === -32099)
    assert.equal(manager.activeCount, 0)
    assert.equal(manager.totalCount, 0)
    assert.equal(clock.pendingCount(), 0)
  })

  it('runs a real node subprocess end-to-end and cleans up cleanly on dispose with zero orphans', async () => {
    const updates: AcpTerminalOutputUpdate[] = []
    const manager = new AcpTerminalManager({
      outputThrottleMs: 10,
      onTerminalOutput: (u) => updates.push(u),
    })

    try {
      const { terminalId } = manager.create({
        sessionId: 'real-sess',
        command: process.execPath,
        args: ['-e', 'process.stdout.write("\\x1b[36mhello\\x1b[0m\\n"); process.exit(0);'],
      })
      const status = await manager.waitForExit({ sessionId: 'real-sess', terminalId })
      assert.deepEqual(status, { exitCode: 0, signal: null })
      const out = manager.output({ sessionId: 'real-sess', terminalId })
      assert.equal(out.output, '\u001b[36mhello\u001b[0m\n')
      assert.equal(out.truncated, false)
      assert.deepEqual(out.exitStatus, { exitCode: 0, signal: null })
      assert.equal(updates.some((u) => u.output.includes('\u001b[36mhello\u001b[0m')), true)

      // Launch a long-lived child and verify dispose terminates it cleanly
      const sleeper = manager.create({
        sessionId: 'real-sess',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      })
      assert.equal(manager.activeCount, 1)
      assert.equal(manager.hasTerminal(sleeper.terminalId), true)
    } finally {
      manager.dispose()
    }
    assert.equal(manager.activeCount, 0)
    assert.equal(manager.totalCount, 0)
  })
})

describe('AcpClient terminal/* protocol & normalizer terminalIds extraction', () => {
  it('advertises terminal: true in initialize, handles terminal/* RPCs, emits terminal_output events, and disposes on close', async () => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    const receivedFrames: Record<string, unknown>[] = []
    const events: NormalizedSessionEvent[] = []
    const spawned: FakeTerminalProcess[] = []

    const sendFromAgent = (frame: Record<string, unknown>): void => {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }

    const responseWaiters = new Map<string, (msg: Record<string, unknown>) => void>()
    const callClient = (id: string, method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        responseWaiters.set(id, resolve)
        sendFromAgent({ jsonrpc: '2.0', id, method, params })
      })

    let buf = ''
    clientToAgent.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          const msg = JSON.parse(line) as Record<string, unknown>
          receivedFrames.push(msg)
          if (msg.method === 'initialize') {
            sendFromAgent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'mock-agent', version: '1.0.0' },
                agentCapabilities: {},
              },
            })
          } else if (typeof msg.id === 'string' && responseWaiters.has(msg.id)) {
            const waiter = responseWaiters.get(msg.id)!
            responseWaiters.delete(msg.id)
            waiter(msg)
          }
        }
        nl = buf.indexOf('\n')
      }
    })

    const transport: AcpTransport = {
      input: agentToClient,
      output: clientToAgent,
      dispose: () => {
        agentToClient.end()
        clientToAgent.end()
      },
    }

    const client = new AcpClient({
      transport,
      terminalOutputThrottleMs: 0,
      terminalSpawn: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawned.push(proc)
        return proc
      },
      onEvent: (ev) => events.push(ev),
    })

    try {
      await client.initialize({ preferredVersion: 1 })
      const initReq = receivedFrames.find((f) => f.method === 'initialize')
      const initParams = initReq?.params as Record<string, unknown> | undefined
      const clientCaps = initParams?.clientCapabilities as Record<string, unknown> | undefined
      assert.equal(clientCaps?.terminal, true)

      // Agent invokes terminal/create -> terminal/output -> terminal/wait_for_exit -> terminal/release
      const createRes = await callClient('req-1', 'terminal/create', {
        sessionId: 'drv-s1',
        command: 'echo',
        args: ['hello'],
      })
      const terminalId = (createRes.result as { terminalId: string }).terminalId
      assert.ok(terminalId)
      assert.equal(spawned.length, 1)

      spawned[0]!.stdout.write('streaming line 1\n')
      const outRes = await callClient('req-2', 'terminal/output', {
        sessionId: 'drv-s1',
        terminalId,
      })
      assert.deepEqual(outRes.result, {
        output: 'streaming line 1\n',
        truncated: false,
      })

      const waitPromise = callClient('req-3', 'terminal/wait_for_exit', {
        sessionId: 'drv-s1',
        terminalId,
      })
      spawned[0]!.finish(0)
      const waitRes = await waitPromise
      assert.deepEqual(waitRes.result, { exitCode: 0, signal: null })

      const relRes = await callClient('req-4', 'terminal/release', {
        sessionId: 'drv-s1',
        terminalId,
      })
      assert.deepEqual(relRes.result, {})

      const termEvents = events.filter((e) => e.kind === 'terminal_output')
      assert.equal(termEvents.length >= 2, true)
      assert.equal(termEvents[0]?.kind === 'terminal_output' ? termEvents[0].sessionId : undefined, 'drv-s1')

      // Spawn another terminal that stays running when client closes -> must be killed
      await callClient('req-5', 'terminal/create', {
        sessionId: 'drv-s1',
        command: 'sleep',
        args: ['999'],
      })
      assert.equal(spawned.length, 2)
    } finally {
      client.close()
    }

    assert.equal(spawned[1]!.killSignals.includes('SIGTERM'), true)
    assert.equal(spawned[1]!.killSignals.includes('SIGKILL'), true)
  })

  it('extracts terminalIds from tool_call content blocks in normalizeSessionUpdate', () => {
    const normalized = normalizeSessionUpdate('drv-s1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-term-1',
      name: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'pnpm test' },
      content: [
        { type: 'terminal', terminalId: 'acp-term-abc' },
        { type: 'content', content: { type: 'terminal', terminalId: 'acp-term-def' } },
        { type: 'text', text: 'starting...' },
      ],
    })
    assert.equal(normalized.length, 1)
    const ev = normalized[0]
    assert.ok(ev && ev.kind === 'tool_call')
    assert.deepEqual(ev.tool.terminalIds, ['acp-term-abc', 'acp-term-def'])
    assert.equal(ev.tool.textContent, 'starting...')
  })
})

describe('AcpTerminalManager adversarial safety (UTF-8 chunk splits, release->dispose cleanup, env pollution)', () => {
  it('preserves multi-byte UTF-8 CJK and emoji split across raw stdout/stderr pipe chunks', async () => {
    const spawned: FakeTerminalProcess[] = []
    const manager = new AcpTerminalManager({
      outputThrottleMs: 0,
      spawnProcess: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawned.push(proc)
        return proc
      },
    })

    try {
      const { terminalId } = manager.create({
        sessionId: 'utf8-sess',
        command: 'echo',
        args: ['hi'],
        env: [
          { name: '__proto__', value: 'polluted' },
          { name: 'constructor', value: 'bad' },
          { name: 'prototype', value: 'bad' },
          { name: 'SAFE_VAR', value: 'ok' },
        ],
      })
      const proc = spawned[0]!
      assert.equal(Object.prototype.hasOwnProperty.call(proc.request.env, '__proto__'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(proc.request.env, 'constructor'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(proc.request.env, 'prototype'), false)
      assert.equal(proc.request.env?.SAFE_VAR, 'ok')

      // Split 3-byte CJK '中' (E4 B8 AD) and 4-byte emoji '🚀' (F0 9F 9A 80) across chunks
      const cjkBuf = Buffer.from('中文', 'utf8')
      const emojiBuf = Buffer.from('🚀!', 'utf8')
      proc.stdout.write(cjkBuf.subarray(0, 2))
      proc.stdout.write(cjkBuf.subarray(2, 4))
      proc.stdout.write(cjkBuf.subarray(4))
      proc.stderr.write(emojiBuf.subarray(0, 2))
      proc.stderr.write(emojiBuf.subarray(2))
      proc.finish(0)

      const out = manager.output({ sessionId: 'utf8-sess', terminalId })
      assert.equal(out.output, '中文🚀!')
      assert.equal(out.output.includes('\uFFFD'), false)
    } finally {
      manager.dispose()
    }
  })

  it('kills in-flight releasing terminals and clears their SIGKILL timers on dispose()', () => {
    const clock = createManualClock(5_000)
    const spawned: FakeTerminalProcess[] = []
    const manager = new AcpTerminalManager({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      sigkillGraceMs: 2_000,
      spawnProcess: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawned.push(proc)
        return proc
      },
    })

    const { terminalId } = manager.create({
      sessionId: 'rel-sess',
      command: 'sleep',
      args: ['60'],
    })
    const proc = spawned[0]!

    // release() removes entry from map and schedules SIGKILL grace timer
    manager.release({ sessionId: 'rel-sess', terminalId })
    assert.deepEqual(proc.killSignals, ['SIGTERM'])
    assert.equal(clock.pendingCount(), 1)

    // dispose() during grace window must immediately SIGKILL and clear the timer
    manager.dispose()
    assert.deepEqual(proc.killSignals, ['SIGTERM', 'SIGKILL'])
    assert.equal(clock.pendingCount(), 0)
  })

  it('supports createAsync with async resolveTerminalEnv, strips DIRENV_DIFF, preserves explicit env precedence, enforces concurrency cap, and aborts on dispose', async () => {
    const spawned: FakeTerminalProcess[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let callCount = 0

    const manager = new AcpTerminalManager({
      maxConcurrentTerminals: 1,
      baseEnv: {
        PATH: '/base/bin',
        DIRENV_DIFF: 'base-secret-diff-must-not-leak',
        BASE_ONLY: 'from-base',
      },
      resolveTerminalEnv: async (ctx) => {
        callCount += 1
        if (callCount === 1) {
          await firstGate
          return {
            ...ctx.baseEnv,
            PATH: `/project/bin:${ctx.baseEnv.PATH ?? ''}`,
            PROJECT_VAR: `resolved-for-${ctx.cwd ?? 'none'}`,
            OVERRIDE_ME: 'from-project-env',
            DIRENV_DIFF: 'resolved-secret-diff-must-not-leak',
          }
        }
        throw new Error('simulated transient env resolver failure')
      },
      spawnProcess: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawned.push(proc)
        return proc
      },
    })

    try {
      const p1 = manager.createAsync({
        sessionId: 'sess-async',
        command: 'pnpm',
        args: ['test'],
        cwd: '/repo/wt-1',
        env: [{ name: 'OVERRIDE_ME', value: 'explicit-wins' }],
      })

      // Second concurrent createAsync while first is still resolving must respect maxConcurrentTerminals (1)!
      await assert.rejects(
        manager.createAsync({
          sessionId: 'sess-async',
          command: 'echo',
          args: ['blocked-by-concurrency'],
        }),
        (err) => err instanceof JsonRpcError && err.code === -32000,
      )

      releaseFirst()
      const created1 = await p1
      assert.ok(created1.terminalId)
      assert.equal(spawned.length, 1)
      const env1 = spawned[0]!.request.env!
      assert.equal(env1.PROJECT_VAR, 'resolved-for-/repo/wt-1')
      assert.equal(env1.OVERRIDE_ME, 'explicit-wins')
      assert.equal(env1.PATH, '/project/bin:/base/bin')
      assert.equal(env1.BASE_ONLY, 'from-base')
      assert.equal('DIRENV_DIFF' in env1, false)

      // Finish first process so slot frees up; second call hits throwing resolveTerminalEnv -> falls back cleanly to baseEnv.
      spawned[0]!.finish(0)
      const created2 = await manager.createAsync({
        sessionId: 'sess-async',
        command: 'echo',
        args: ['fallback'],
      })
      assert.ok(created2.terminalId)
      assert.equal(spawned.length, 2)
      assert.equal(spawned[1]!.request.env?.BASE_ONLY, 'from-base')
      assert.equal(spawned[1]!.request.env?.PROJECT_VAR, undefined)
      assert.equal('DIRENV_DIFF' in (spawned[1]!.request.env ?? {}), false)
    } finally {
      manager.dispose()
    }

    // Dispose while resolveTerminalEnv is still pending must reject with -32099 and never spawn!
    let releaseDisposeGate!: () => void
    const disposeGate = new Promise<void>((resolve) => {
      releaseDisposeGate = resolve
    })
    const spawnedAfterDispose: FakeTerminalProcess[] = []
    const mgr2 = new AcpTerminalManager({
      resolveTerminalEnv: async (ctx) => {
        await disposeGate
        return { ...ctx.baseEnv, SHOULD_NOT_SPAWN: '1' }
      },
      spawnProcess: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawnedAfterDispose.push(proc)
        return proc
      },
    })
    const pendingCreate = mgr2.createAsync({ command: 'echo', args: ['late'] })
    mgr2.dispose()
    releaseDisposeGate()
    await assert.rejects(
      pendingCreate,
      (err) => err instanceof JsonRpcError && err.code === -32099,
    )
    assert.equal(spawnedAfterDispose.length, 0)
  })

  it('AcpClient routes terminal/create through createAsync with resolveTerminalEnv', async () => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    const spawned: FakeTerminalProcess[] = []
    const responseWaiters = new Map<string, (msg: Record<string, unknown>) => void>()

    const sendFromAgent = (frame: Record<string, unknown>): void => {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }
    const callClient = (id: string, method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        responseWaiters.set(id, resolve)
        sendFromAgent({ jsonrpc: '2.0', id, method, params })
      })

    let buf = ''
    clientToAgent.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            sendFromAgent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'mock-agent', version: '1.0.0' },
                agentCapabilities: {},
              },
            })
          } else if (typeof msg.id === 'string' && responseWaiters.has(msg.id)) {
            const waiter = responseWaiters.get(msg.id)!
            responseWaiters.delete(msg.id)
            waiter(msg)
          }
        }
        nl = buf.indexOf('\n')
      }
    })

    const client = new AcpClient({
      transport: {
        input: agentToClient,
        output: clientToAgent,
        dispose: () => {
          agentToClient.end()
          clientToAgent.end()
        },
      },
      terminalSpawn: (req) => {
        const proc = createFakeTerminalProcess(req)
        spawned.push(proc)
        return proc
      },
      resolveTerminalEnv: async (ctx) => ({
        ...ctx.baseEnv,
        INJECTED_FOR_SESSION: `${ctx.sessionId ?? 'none'}@${ctx.cwd ?? 'none'}`,
        DIRENV_DIFF: 'must-strip',
      }),
    })

    try {
      await client.initialize({ preferredVersion: 1 })
      const res = await callClient('term-async-1', 'terminal/create', {
        sessionId: 'drv-s9',
        command: 'node',
        args: ['-v'],
        cwd: '/worktree/app',
      })
      assert.ok((res.result as { terminalId?: string })?.terminalId)
      assert.equal(spawned.length, 1)
      assert.equal(spawned[0]!.request.env?.INJECTED_FOR_SESSION, 'drv-s9@/worktree/app')
      assert.equal('DIRENV_DIFF' in (spawned[0]!.request.env ?? {}), false)
    } finally {
      client.close()
    }
  })
})
