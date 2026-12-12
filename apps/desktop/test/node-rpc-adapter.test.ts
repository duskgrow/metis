import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MetisRemoteInvokeError, type MetisNodeHandle, type MetisRemoteStream,
  type MetisWaterfallHandler, type MetisWaterfallMeta,
  type NodeConnectionConfig, type NodeConnectionState,
} from '@metis/dsh-adapter'
import {
  createNodeRpcAdapter, parseLocalServerReadinessLine,
  type DesktopConfig, type DesktopNodeItem, type NodeConnectionPoolLike, type StreamEvent,
} from '../dist/main.js'

interface FakeStreamCtrl<TOut = unknown, TIn = unknown> {
  readonly stream: MetisRemoteStream<TOut, TIn>
  readonly sent: TIn[]
  readonly isDisposed: () => boolean
  push(frame: TOut): void
}

function createFakeStream<TOut = unknown, TIn = unknown>(initial: TOut[] = []): FakeStreamCtrl<TOut, TIn> {
  const queue: TOut[] = [...initial]
  const sent: TIn[] = []
  let waiter: (() => void) | undefined
  let done = false
  let disposed = false
  const wake = () => { waiter?.(); waiter = undefined }
  const stream: MetisRemoteStream<TOut, TIn> = {
    send(item: TIn) { sent.push(item) },
    end() { done = true; wake() },
    dispose() { disposed = true; done = true; wake() },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          while (queue.length === 0 && !done) await new Promise<void>((r) => { waiter = r })
          return queue.length > 0 ? { done: false, value: queue.shift()! } : { done: true, value: undefined }
        },
        async return() { disposed = true; done = true; wake(); return { done: true, value: undefined } },
      }
    },
  }
  return { stream, sent, isDisposed: () => disposed, push(frame: TOut) { if (!done) { queue.push(frame); wake() } } }
}

function createFakeHandle(
  nodeId: string,
  opts: {
    invoke?: (service: string, method: string, args: readonly unknown[]) => unknown
    openStream?: (service: string, method: string, args: readonly unknown[]) => MetisRemoteStream<unknown, unknown>
    fetchJson?: (path: string) => unknown
    fetchText?: (path: string) => string
  } = {},
) {
  const stateListeners = new Set<(state: NodeConnectionState) => void>()
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const waterfalls = new Map<string, MetisWaterfallHandler<unknown, unknown>>()
  let state: NodeConnectionState = 'connected'
  let disposed = false
  const handle: MetisNodeHandle = {
    nodeId,
    getState: () => state,
    onStateChange: (cb) => { stateListeners.add(cb); return () => { stateListeners.delete(cb) } },
    async invoke<T = unknown>(s: string, m: string, a: readonly unknown[] = []): Promise<T> {
      return (await (opts.invoke ? opts.invoke(s, m, a) : { service: s, method: m, args: a })) as T
    },
    openStream<TOut = unknown, TIn = unknown>(s: string, m: string, a: readonly unknown[] = []) {
      return (opts.openStream ? opts.openStream(s, m, a) : createFakeStream().stream) as MetisRemoteStream<TOut, TIn>
    },
    onEvent(name, cb) {
      const b = eventListeners.get(name) ?? new Set()
      eventListeners.set(name, b)
      b.add(cb)
      return () => { b.delete(cb) }
    },
    onWaterfall(name, handler) {
      waterfalls.set(name, handler as MetisWaterfallHandler<unknown, unknown>)
      return () => { waterfalls.delete(name) }
    },
    async fetchJson<T = unknown>(path: string): Promise<T> { return (opts.fetchJson ? await opts.fetchJson(path) : {}) as T },
    async fetchText(path: string): Promise<string> { return opts.fetchText ? opts.fetchText(path) : '' },
    async dispose() { disposed = true; state = 'disconnected'; stateListeners.clear(); eventListeners.clear(); waterfalls.clear() },
  }
  return {
    handle, isDisposed: () => disposed, subscribedEvents: () => [...eventListeners.keys()],
    emitEvent: (name: string, ...args: unknown[]) => { for (const fn of eventListeners.get(name) ?? []) fn(...args) },
    triggerWaterfall: (name: string, payload: unknown, meta: MetisWaterfallMeta = {}) => {
      const fn = waterfalls.get(name); assert.ok(fn, `missing waterfall handler for ${name}`); return fn(payload, meta)
    },
  }
}

function createFakePool(factory: (cfg: NodeConnectionConfig) => ReturnType<typeof createFakeHandle>) {
  const handles = new Map<string, ReturnType<typeof createFakeHandle>>()
  let poolDisposed = false
  const pool: NodeConnectionPoolLike = {
    async connectNode(config) { const c = factory(config); handles.set(config.nodeId, c); return c.handle },
    getNode: (nodeId) => handles.get(nodeId)?.handle,
    listNodeIds: () => [...handles.keys()],
    async disconnectNode(nodeId) { const e = handles.get(nodeId); handles.delete(nodeId); await e?.handle.dispose() },
    async dispose() { poolDisposed = true; const all = [...handles.values()]; handles.clear(); await Promise.all(all.map((e) => e.handle.dispose())) },
  }
  return { pool, handles, isDisposed: () => poolDisposed }
}

const SAMPLE_CONFIG: DesktopConfig = {
  version: 1, deviceId: 'desktop-test', deviceLabel: 'Test Desktop',
  publicKeyPem: 'PUBLIC', privateKeyPem: 'PRIVATE',
  hubUrl: 'https://hub.example.com', directNodes: [], enableLocalPrivate: true,
}

const SAMPLE_NODES: readonly DesktopNodeItem[] = [
  { id: 'local-private', name: 'Local', kind: 'local-private', platform: 'linux', status: 'online', tags: ['local'], baseUrl: 'http://127.0.0.1:4310' },
  { id: 'hub:sleeping', name: 'Offline', kind: 'hub', platform: 'linux', status: 'offline', tags: [], baseUrl: 'https://hub.example.com/nodes/sleeping' },
]

test('parseLocalServerReadinessLine handles API-only listening and legacy dsh web lines', () => {
  assert.deepEqual(parseLocalServerReadinessLine('[metis-server] listening: http://127.0.0.1:4790'), { originUrl: 'http://127.0.0.1:4790' })
  assert.deepEqual(parseLocalServerReadinessLine('dsh web: http://127.0.0.1:4790/?token=abc'), { authenticatedUrl: 'http://127.0.0.1:4790/?token=abc', originUrl: 'http://127.0.0.1:4790' })
  assert.equal(parseLocalServerReadinessLine('unrelated'), undefined)
})

test('dispatches real DSH 0.2.2-rc.5 RPCs, streams, HTTP diff/markdown, and errors', async () => {
  const wsStream = createFakeStream([{ type: 'baseline', value: { items: [{ workspaceId: 'w1' }], archivedSessionIds: ['s0'], pinnedSessionIds: ['s1'] } }])
  const mcpStream = createFakeStream([[{ name: 'github', configured: true, status: { state: 'ready' } }]])
  const fakePool = createFakePool((cfg) => createFakeHandle(cfg.nodeId, {
    invoke: (service, method, args) => {
      if (method === 'archiveSession' && (args[0] as Record<string, unknown>).sessionId === 'busy') {
        throw new MetisRemoteInvokeError('workspace/session-active', 'Session is active')
      }
      return { service, method, args }
    },
    openStream: (s, m) => (s === 'workspace' && m === 'follow' ? wsStream.stream : s === 'mcpManager' && m === 'watch' ? mcpStream.stream : createFakeStream().stream),
    fetchJson: (path) => {
      if (path.startsWith('/api/changes.summary?sessionId=s1&seq=4')) return { turn: 2, files: [{ path: 'a.ts', display: 'a.ts', added: 1, deleted: 0 }], total: 1, added: 1, deleted: 0 }
      if (path.startsWith('/api/changes.diff?sessionId=s1&seq=4&index=0')) return { hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['+hi'] }] }
      throw new Error('HTTP 404 Not Found')
    },
    fetchText: (path) => `# Export ${path}`,
  }))
  const adapter = createNodeRpcAdapter({ getNodes: () => SAMPLE_NODES, getConfig: () => SAMPLE_CONFIG, pool: fakePool.pool, exchangeCookie: async () => 'dsh_sid=local', nextId: () => 'id-1' })

  assert.deepEqual(await adapter.call('local-private', 'workspaces:list', { nodeId: 'local-private' }), { ok: true, data: { items: [{ workspaceId: 'w1' }], archivedSessionIds: ['s0'], pinnedSessionIds: ['s1'] } })
  assert.equal(wsStream.isDisposed(), true)
  assert.deepEqual(await adapter.call('local-private', 'workspaces:browseDir', { nodeId: 'local-private', path: '/srv/repo' }), { ok: true, data: { service: 'directoryPicker', method: 'list', args: ['/srv/repo'] } })
  assert.deepEqual(await adapter.call('local-private', 'workspaces:browseDir', { nodeId: 'local-private' }), { ok: true, data: { service: 'directoryPicker', method: 'list', args: [undefined] } })
  assert.deepEqual(await adapter.call('local-private', 'sessions:create', { nodeId: 'local-private', workspaceId: 'w1', cwd: '/ignored' }), { ok: true, data: { service: 'session', method: 'create', args: [{ workspaceId: 'w1' }] } })
  assert.deepEqual(await adapter.call('local-private', 'sessions:archive', { nodeId: 'local-private', sessionId: 's1', force: true }), { ok: true, data: { service: 'workspace', method: 'archiveSession', args: [{ sessionId: 's1', stopActivity: true }] } })
  assert.deepEqual(await adapter.call('local-private', 'sessions:reorder', { nodeId: 'local-private', workspaceId: 'w1', sessionId: 's2', beforeSessionId: 's1' }), { ok: true, data: { service: 'workspace', method: 'insertSessionBefore', args: [{ workspaceId: 'w1', sessionId: 's2', beforeSessionId: 's1' }] } })
  assert.deepEqual(await adapter.call('local-private', 'chat:history', { nodeId: 'local-private', sessionId: 's1' }), { ok: true, data: { service: 'session', method: 'events', args: [{ address: { kind: 'session', sessionId: 's1' } }] } })
  assert.deepEqual(await adapter.call('local-private', 'chat:exportMarkdown', { nodeId: 'local-private', sessionId: 's1' }), { ok: true, data: '# Export /api/session.markdown?sessionId=s1' })
  assert.deepEqual(await adapter.call('local-private', 'mcp:status', { nodeId: 'local-private' }), { ok: true, data: [{ name: 'github', configured: true, status: { state: 'ready' } }] })
  assert.equal(mcpStream.isDisposed(), true)
  assert.deepEqual(await adapter.call('local-private', 'workspace:files', { nodeId: 'local-private', sessionId: 's1', dir: '.' }), { ok: true, data: { service: 'workspaceFiles', method: 'list', args: ['s1', '.'] } })
  assert.deepEqual(await adapter.call('local-private', 'workspace:diff', { nodeId: 'local-private', sessionId: 's1' }), { ok: true, data: { files: [] } })
  const diffRes = await adapter.call<{ files: Array<{ diff?: unknown }> }>('local-private', 'workspace:diff', { nodeId: 'local-private', sessionId: 's1', seq: 4 })
  assert.equal(diffRes.ok, true)
  if (diffRes.ok) assert.ok(diffRes.data.files[0]?.diff)
  assert.deepEqual(await adapter.call('local-private', 'sessions:archive', { nodeId: 'local-private', sessionId: 'busy' }), { ok: false, error: 'Session is active', code: 'workspace/session-active' })
  assert.deepEqual(await adapter.call('hub:sleeping', 'sessions:list', { nodeId: 'hub:sleeping' }), { ok: false, error: 'Node hub:sleeping is offline', code: 'NODE_OFFLINE' })
  await adapter.dispose()
})

test('handles session follow, bidirectional terminal PTY, waterfalls, and clean teardown', async () => {
  const events: StreamEvent[] = []
  const followStreams: FakeStreamCtrl[] = []
  let termStream!: FakeStreamCtrl
  const invoked: Array<{ service: string; method: string; args: readonly unknown[] }> = []

  const fakePool = createFakePool((cfg) => createFakeHandle(cfg.nodeId, {
    invoke: (service, method, args) => { invoked.push({ service, method, args }); return service === 'terminal' && method === 'create' ? { id: 't-1', state: 'running' } : { ok: true } },
    openStream: (s, m) => {
      if (s === 'session' && m === 'follow') { const st = createFakeStream(); followStreams.push(st); return st.stream }
      if (s === 'terminal' && m === 'attach') { termStream = createFakeStream(); return termStream.stream }
      return createFakeStream().stream
    },
  }))
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES, getConfig: () => SAMPLE_CONFIG, pool: fakePool.pool,
    exchangeCookie: async () => 'dsh_sid=local', onStreamEvent: (e) => events.push(e), now: () => 1000, nextId: () => 'gen-1',
  })

  await adapter.call('local-private', 'sessions:follow', { nodeId: 'local-private', sessionId: 's-1' })
  const fake = fakePool.handles.get('local-private')!
  assert.equal(fake.subscribedEvents().includes('conversation.delta'), false)
  followStreams[0]!.push({ type: 'snapshot', header: { id: 's-1' } })
  followStreams[0]!.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { text: 'hello' } } })
  followStreams[0]!.push({ type: 'assistant-stream', frame: { type: 'end', outcome: { kind: 'committed' } } })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(events.map((e) => e.type), ['session.snapshot', 'conversation.delta', 'assistant.stepEnd'])

  await adapter.call('local-private', 'sessions:follow', { nodeId: 'local-private', sessionId: 's-2' })
  assert.equal(followStreams[0]!.isDisposed(), true)

  fake.emitEvent('api-session/error', 's-2', { message: 'Quota exceeded', code: 429 })
  fake.emitEvent('api-session/status', 's-2', true)
  const errEv = events.find((e) => e.type === 'session.error')
  assert.deepEqual(errEv, {
    type: 'session.error', nodeId: 'local-private', sessionId: 's-2', timestamp: 1000,
    payload: { message: 'Quota exceeded', raw: { message: 'Quota exceeded', code: 429 } },
  })
  assert.equal(Array.isArray(errEv?.payload), false)
  assert.deepEqual(events.find((e) => e.type === 'session.status'), {
    type: 'session.status', nodeId: 'local-private', sessionId: 's-2', timestamp: 1000,
    payload: { sessionId: 's-2', running: true },
  })

  const apPromise = fake.triggerWaterfall('approval/request', { toolName: 'bash', callId: 'ap-1', reason: 'run' }, { agentId: 's-2' })
  assert.deepEqual(await adapter.call('local-private', 'attention:respondApproval', { nodeId: 'local-private', sessionId: 's-2', approvalId: 'ap-1', decision: 'allow_once' }), { ok: true, data: { resolved: true } })
  assert.equal(await apPromise, 'allowed-once')
  const qPromise = fake.triggerWaterfall('user-questions/request', { wait: { callId: 'q-1' }, questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'Yes' }] }] }, { agentId: 's-2' })
  await adapter.call('local-private', 'attention:respondQuestion', { nodeId: 'local-private', sessionId: 's-2', questionId: 'q-1', answer: 'Yes' })
  assert.deepEqual(await qPromise, { answers: [{ id: 'q1', selected: ['Yes'] }] })
  await adapter.call('local-private', 'terminal:open', { nodeId: 'local-private', sessionId: 's-2', terminalId: 't-1', cols: 80, rows: 24 })
  await adapter.call('local-private', 'terminal:write', { nodeId: 'local-private', terminalId: 't-1', data: 'ls\n' })
  await adapter.call('local-private', 'terminal:resize', { nodeId: 'local-private', terminalId: 't-1', cols: 120, rows: 40 })
  assert.deepEqual(termStream.sent, [{ type: 'write', sequence: 1, data: 'ls\n', typed: true }, { type: 'resize', sequence: 2, cols: 120, rows: 40 }])
  termStream.push({ type: 'output', sequence: 1, data: 'file.txt\r\n' })
  termStream.push({ type: 'state', info: { id: 't-1', state: 'exited', exitCode: 0 } })
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(events.some((e) => e.type === 'terminal.data' && e.terminalId === 't-1'))
  assert.ok(events.some((e) => e.type === 'terminal.exit' && e.terminalId === 't-1'))
  await adapter.call('local-private', 'terminal:close', { nodeId: 'local-private', sessionId: 's-2', terminalId: 't-1' })
  assert.equal(termStream.isDisposed(), true); assert.ok(invoked.some((c) => c.service === 'terminal' && c.method === 'close'))
  await adapter.dispose()
  assert.equal(fakePool.isDisposed(), true); assert.equal(followStreams[1]!.isDisposed(), true)
})
