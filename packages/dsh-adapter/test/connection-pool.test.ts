import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  DSH_UPSTREAM_CONTRACT,
  DSH_WEB_UI_DISABLED_ROW_IDS,
  MetisNodeConnectionPool,
  normalizeNodeBaseUrl,
  resolveNodeRequestTimeoutMs,
  type NodeConnectionState,
  type NodeWebSocketInit,
} from '../dist/index.js'
import { loadDshApiRemotesClient } from '../dist/dsh-remotes-loader.js'
import { createDeferredCookieWebSocketClass } from '../dist/deferred-cookie-ws.js'
import { MockWebSocket, waitFor } from './mock-ws.ts'

test('normalizeNodeBaseUrl enforces trailing slash for direct and Hub /nodes/<id> URLs', () => {
  assert.equal(normalizeNodeBaseUrl('http://127.0.0.1:4310'), 'http://127.0.0.1:4310/')
  assert.equal(normalizeNodeBaseUrl('http://127.0.0.1:4310/'), 'http://127.0.0.1:4310/')
  const hubNormalized = normalizeNodeBaseUrl('https://hub.example.com/nodes/node-42')
  assert.equal(hubNormalized, 'https://hub.example.com/nodes/node-42/')
  assert.equal(new URL('api/remote.mux', hubNormalized).href, 'https://hub.example.com/nodes/node-42/api/remote.mux')
  assert.equal(normalizeNodeBaseUrl('https://hub.example.com/nodes/n1///?token=abc#frag'), 'https://hub.example.com/nodes/n1/')
  assert.throws(() => normalizeNodeBaseUrl('ws://127.0.0.1:4310'), /http: or https:/u)
  assert.throws(() => normalizeNodeBaseUrl('   '), /must not be empty/u)
  for (const rowId of DSH_WEB_UI_DISABLED_ROW_IDS) {
    assert.ok(DSH_UPSTREAM_CONTRACT.referencedRowIds.dshWebApp.includes(rowId))
  }
})

test('loadDshApiRemotesClient loads in same V8 realm, caches module, and preserves Uint8Array identity', () => {
  const first = loadDshApiRemotesClient()
  assert.equal(first, loadDshApiRemotesClient())
  assert.equal(typeof first.apply, 'function')
  assert.deepEqual(first.inject, ['remote'])
  const req = createRequire(import.meta.url)
  const connPkg = req.resolve('@deepseek-ai/dsh-client-connection/package.json')
  const zod = createRequire(connPkg)('zod') as {
    instanceof: (ctor: typeof Uint8Array) => { safeParse: (v: unknown) => { success: boolean } }
  }
  assert.equal(zod.instanceof(Uint8Array).safeParse(new Uint8Array([1, 2, 3])).success, true)
})

test('DeferredCookieWebSocket injects initial cookie and invokes refreshCookie on reconnect', async () => {
  const created: MockWebSocket[] = []
  class CapturingSocket extends MockWebSocket {
    constructor(url: string, options?: NodeWebSocketInit) { super(url, options); created.push(this) }
  }
  let initialCalls = 0
  let refreshCalls = 0
  const WsClass = createDeferredCookieWebSocketClass(
    async () => { initialCalls += 1; return 'dsh_sid=initial-cookie' },
    async () => { refreshCalls += 1; return `dsh_sid=refreshed-${String(refreshCalls)}` },
    { BaseWebSocket: CapturingSocket },
  )
  const ws1 = new WsClass('wss://hub.example.com/nodes/n1/api/remote.mux')
  await waitFor(() => created.length === 1)
  assert.equal(initialCalls, 1)
  assert.deepEqual(created[0]?.options, { headers: { cookie: 'dsh_sid=initial-cookie' } })
  ws1.close()

  const ws2 = new WsClass('wss://hub.example.com/nodes/n1/api/remote.mux')
  await waitFor(() => created.length === 2)
  assert.equal(refreshCalls, 1)
  assert.deepEqual(created[1]?.options, { headers: { cookie: 'dsh_sid=refreshed-1' } })
  ws2.close()

  let releaseCookie: ((value: string) => void) | undefined
  const PendingWs = createDeferredCookieWebSocketClass(
    () => new Promise<string>((r) => { releaseCookie = r }),
    undefined,
    { BaseWebSocket: CapturingSocket },
  )
  const ws3 = new PendingWs('ws://127.0.0.1:4310/api/remote.mux')
  await waitFor(() => releaseCookie !== undefined)
  let closed = false
  ws3.addEventListener('close', () => { closed = true }, { once: true })
  ws3.close()
  releaseCookie!('dsh_sid=late')
  await waitFor(() => closed)
  assert.equal(created.length, 2)
})

test('MetisNodeConnectionPool isolates cookies, tracks state transitions, and disposes cleanly', async () => {
  const pool = new MetisNodeConnectionPool()
  const hubSockets: MockWebSocket[] = []
  const directSockets: MockWebSocket[] = []
  const fetchCalls: Array<{ url: string; cookie: string | null }> = []
  class HubSocket extends MockWebSocket {
    constructor(url: string, options?: NodeWebSocketInit) { super(url, options); hubSockets.push(this) }
  }
  class DirectSocket extends MockWebSocket {
    constructor(url: string, options?: NodeWebSocketInit) { super(url, options); directSockets.push(this) }
  }
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    fetchCalls.push({ url, cookie: new Headers(init?.headers).get('cookie') })
    return new Response(JSON.stringify({ ok: true, url }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const hubHandle = await pool.connectNode({
    nodeId: 'node-hub',
    baseUrl: 'https://hub.example.com/nodes/node-hub',
    getCookieHeader: () => 'dsh_sid=hub-secret',
    refreshCookie: async () => 'dsh_sid=hub-refreshed',
    fetchImpl: mockFetch,
    webSocketImpl: HubSocket,
  })
  const directHandle = await pool.connectNode({
    nodeId: 'node-local',
    baseUrl: 'http://127.0.0.1:4310',
    getCookieHeader: () => '',
    fetchImpl: mockFetch,
    webSocketImpl: DirectSocket,
  })

  const states: NodeConnectionState[] = []
  hubHandle.onStateChange((state) => states.push(state))
  await waitFor(() => hubSockets.length === 1)
  const firstHubSock = hubSockets[0]!
  firstHubSock.triggerOpen()
  await waitFor(() => firstHubSock.sent.length >= 1)
  const openFrame = JSON.parse(firstHubSock.sent[0]!) as { streamId: string }
  firstHubSock.triggerMessage({ type: 'item', streamId: openFrame.streamId, value: { type: 'ready', clientId: 'c-1', host: { home: '/home/hub' } } })
  await waitFor(() => hubHandle.getState() === 'connected')
  firstHubSock.triggerDrop()
  await waitFor(() => hubHandle.getState() === 'reconnecting')
  assert.deepEqual(states, ['connected', 'reconnecting'])

  const hubRes = await hubHandle.fetchJson<{ ok: boolean; url: string }>('/api/health')
  const directRes = await directHandle.fetchJson<{ ok: boolean; url: string }>('/api/health')
  assert.equal(hubRes.url, 'https://hub.example.com/nodes/node-hub/api/health')
  assert.equal(directRes.url, 'http://127.0.0.1:4310/api/health')
  assert.deepEqual(fetchCalls, [
    { url: 'https://hub.example.com/nodes/node-hub/api/health', cookie: 'dsh_sid=hub-secret' },
    { url: 'http://127.0.0.1:4310/api/health', cookie: null },
  ])
  await waitFor(() => directSockets.length === 1)
  assert.equal(directSockets[0]?.options, undefined)

  await pool.dispose()
  assert.equal(hubHandle.getState(), 'disconnected')
  assert.deepEqual(pool.listNodeIds(), [])
  await assert.rejects(() => hubHandle.fetchJson('/api/health'), /disposed/u)
})

test('MetisNodeHandle supports agent context waterfall, openStream bidirectional IO, and fetchText', async () => {
  const pool = new MetisNodeConnectionPool()
  const sockets: MockWebSocket[] = []
  const rpcPosts: Array<{ url: string; body: unknown; cookie: string | null }> = []
  class CapturingSocket extends MockWebSocket {
    constructor(url: string, options?: NodeWebSocketInit) { super(url, options); sockets.push(this) }
  }
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const cookie = new Headers(init?.headers).get('cookie')
    if (url.includes('/api/session.markdown')) {
      return new Response('# Session Transcript\nHello', { status: 200, headers: { 'content-type': 'text/markdown' } })
    }
    const body = init?.body !== undefined
      ? (await new Response(init.body).json().catch(() => undefined)) as { rpcId?: string; payload?: { args?: unknown } } | undefined
      : undefined
    rpcPosts.push({ url, body, cookie })
    return new Response(JSON.stringify({ type: 'client-response', rpcId: body?.rpcId ?? 'r1', result: { ok: true, value: null } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const handle = await pool.connectNode({
    nodeId: 'node-1', baseUrl: 'https://hub.example.com/nodes/node-1',
    getCookieHeader: () => 'dsh_sid=live-cookie', fetchImpl: mockFetch, webSocketImpl: CapturingSocket,
  })
  try {
    await waitFor(() => sockets.length === 1)
    const sock = sockets[0]!
    sock.triggerOpen()
    await waitFor(() => sock.sent.length >= 1)
    const eventsOpen = JSON.parse(sock.sent[0]!) as { streamId: string; endpoint: string }
    assert.equal(eventsOpen.endpoint, '$events')
    sock.triggerMessage({ type: 'item', streamId: eventsOpen.streamId, value: { type: 'ready', clientId: 'client-wf', host: { home: '/home/n1' } } })
    await waitFor(() => handle.getState() === 'connected')

    const seenMeta: Array<{ agentId?: string; hasSignal: boolean; keys: string[] }> = []
    const offFirst = handle.onWaterfall<{ tool: string }, { decision: string }>('approval/request', async (payload, meta) => {
      seenMeta.push({ agentId: meta.agentId, hasSignal: meta.signal instanceof AbortSignal, keys: Object.keys(payload) })
      return undefined
    })
    const offSecond = handle.onWaterfall<{ tool: string }, { decision: string }>('approval/request', async (payload, meta) => {
      assert.equal(meta.agentId, 'session-99')
      assert.equal(payload.tool, 'bash')
      return { decision: 'allow' }
    })

    sock.triggerMessage({
      type: 'item', streamId: eventsOpen.streamId,
      value: { type: 'waterfall', event: 'approval/request', eventId: 'ev-42', agentId: 'session-99', request: { tool: 'bash' } },
    })
    await waitFor(() => rpcPosts.some((p) => p.url.endsWith('/api/$events/result')))
    const wfPost = rpcPosts.find((p) => p.url.endsWith('/api/$events/result'))!
    assert.equal(wfPost.cookie, 'dsh_sid=live-cookie')
    assert.deepEqual(seenMeta, [{ agentId: 'session-99', hasSignal: true, keys: ['tool'] }])
    assert.deepEqual((wfPost.body as { payload?: { args?: unknown } }).payload?.args, {
      clientId: 'client-wf', eventId: 'ev-42', outcome: { kind: 'result', value: { decision: 'allow' } },
    })
    offFirst()
    offSecond()

    const stream = handle.openStream<{ seq: number }, { ping: boolean }>('mcpManager', 'watch')
    await waitFor(() => sock.sent.some((raw) => raw.includes('"mcpManager/watch"')))
    const watchOpen = sock.sent
      .map((raw) => JSON.parse(raw) as { type: string; streamId: string; endpoint?: string })
      .find((f) => f.type === 'open' && f.endpoint === 'mcpManager/watch')!
    stream.send({ ping: true })
    stream.end()
    await waitFor(() => sock.sent.some((raw) => raw.includes('"ping":true')))
    sock.triggerMessage({ type: 'item', streamId: watchOpen.streamId, value: { seq: 1 } })
    sock.triggerMessage({ type: 'end', streamId: watchOpen.streamId })
    const received: Array<{ seq: number }> = []
    for await (const item of stream) received.push(item)
    assert.deepEqual(received, [{ seq: 1 }])

    const md = await handle.fetchText('/api/session.markdown?sessionId=session-99')
    assert.equal(md, '# Session Transcript\nHello')
  } finally {
    await pool.dispose()
  }
})

test('MetisNodeHandle preserves structured HTTP error payloads up to 2048 chars without premature truncation', async () => {
  const pool = new MetisNodeConnectionPool()
  const longPath = '/very/long/workspace/path/' + 'nested-dir/'.repeat(30) + 'worktree-leaf'
  const structuredErrorPayload = JSON.stringify({
    ok: false,
    code: 'DIRTY_WORKTREE',
    dirtyCount: 3,
    error: `Worktree ${longPath} has 3 uncommitted changes. Pass force=true to remove.`,
  })
  assert.ok(structuredErrorPayload.length > 350 && structuredErrorPayload.length < 2048)

  const oversizedBody = 'X'.repeat(3000)

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/oversized')) {
      return new Response(oversizedBody, { status: 500, headers: { 'content-type': 'text/plain' } })
    }
    return new Response(structuredErrorPayload, {
      status: 409,
      headers: { 'content-type': 'application/json' },
    })
  }

  const handle = await pool.connectNode({
    nodeId: 'node-err',
    baseUrl: 'http://127.0.0.1:4310',
    getCookieHeader: () => '',
    fetchImpl: mockFetch,
    webSocketImpl: MockWebSocket,
  })
  try {
    await assert.rejects(
      () => handle.fetchJson('/api/metis/workspace-git/worktree/remove', { method: 'POST' }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.ok(err.message.includes('HTTP 409'))
        assert.ok(err.message.includes(structuredErrorPayload), `expected full structured payload in: ${err.message}`)
        return true
      },
    )

    await assert.rejects(
      () => handle.fetchJson('/api/oversized'),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        const suffix = err.message.split('HTTP 500: ')[1] ?? ''
        assert.equal(suffix.length, 2048)
        return true
      },
    )
  } finally {
    await pool.dispose()
  }
})

test('MetisNodeHandle preserves 3.5 KiB JSON 503 EXECUTOR_UNAVAILABLE payload intact while truncating 5 KiB text/html errors at 2048 chars', async () => {
  const pool = new MetisNodeConnectionPool()
  const json503Payload = JSON.stringify({
    ok: false,
    code: 'EXECUTOR_UNAVAILABLE',
    error: 'No read-only Q&A executor is currently configured on this host',
    dispatched: false,
    recallHits: Array.from({ length: 6 }, (_, i) => ({
      source: 'work',
      id: `wrk_hit_${String(i)}`,
      workId: `wrk_hit_${String(i)}`,
      title: `Work item ${String(i)}`,
      snippet: `Detailed recall context snippet #${String(i)} `.repeat(10),
      score: 0.9,
      freshness: 'fresh',
      provenanceRef: `work://wrk_hit_${String(i)}`,
    })),
    bootContext: {
      role: 'qa',
      runKind: 'ask',
      maxBytes: 3277,
      byteLength: 1400,
      rotateAtWatermark: 0.45,
      allowWorkspaceWrite: false,
      allowedMcpVerbs: ['work_query', 'work_recall', 'work_signal'],
      systemBrief: 'Read-only ask context brief. '.repeat(35),
      workId: 'wrk_target_503',
      rotatedFromRunId: null,
      failedAttempts: [],
      recallPointers: [],
      artifactPointers: [],
    },
  })
  assert.ok(
    json503Payload.length >= 3400 && json503Payload.length < 32 * 1024,
    `expected ~3.5 KiB JSON 503 payload, got ${String(json503Payload.length)} chars`,
  )

  const oversizedHtml = `<html><body>${'E'.repeat(5120)}</body></html>`
  assert.ok(oversizedHtml.length > 5000)

  const oversizedJson = JSON.stringify({ ok: false, code: 'HUGE', detail: 'J'.repeat(40_000) })
  assert.ok(oversizedJson.length > 32 * 1024)

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/work/ask')) {
      return new Response(json503Payload, {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
    if (url.includes('/html-502')) {
      return new Response(oversizedHtml, {
        status: 502,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }
    return new Response(oversizedJson, {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  }

  const handle = await pool.connectNode({
    nodeId: 'node-json-503',
    baseUrl: 'http://127.0.0.1:4310',
    getCookieHeader: () => '',
    fetchImpl: mockFetch,
    webSocketImpl: MockWebSocket,
    maxGetRetries: 0,
  })
  try {
    await assert.rejects(
      () => handle.fetchJson('/api/metis/work/ask', { method: 'POST' }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        const jsonPart = err.message.split('HTTP 503: ')[1] ?? ''
        assert.equal(jsonPart, json503Payload)
        const parsed = JSON.parse(jsonPart) as {
          code: string
          recallHits: unknown[]
          bootContext: { allowWorkspaceWrite: boolean; workId: string }
        }
        assert.equal(parsed.code, 'EXECUTOR_UNAVAILABLE')
        assert.equal(parsed.recallHits.length, 6)
        assert.equal(parsed.bootContext.allowWorkspaceWrite, false)
        assert.equal(parsed.bootContext.workId, 'wrk_target_503')
        return true
      },
    )

    await assert.rejects(
      () => handle.fetchJson('/api/html-502', { method: 'POST' }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        const htmlPart = err.message.split('HTTP 502: ')[1] ?? ''
        assert.equal(htmlPart.length, 2048)
        return true
      },
    )

    await assert.rejects(
      () => handle.fetchJson('/api/huge-json', { method: 'POST' }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        const jsonPart = err.message.split('HTTP 500: ')[1] ?? ''
        assert.equal(jsonPart.length, 32 * 1024)
        return true
      },
    )
  } finally {
    await pool.dispose()
  }
})

test('MetisNodeHandle and rpcFetch coalesce single-flight 401/403 auth refresh and retry once', async () => {
  const pool = new MetisNodeConnectionPool()
  let currentCookie = 'dsh_sid=expired-cookie'
  let refreshCount = 0
  let releaseRefresh!: (cookie: string) => void
  const seenCookies: Array<{ url: string; cookie: string | null }> = []

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const cookie = new Headers(init?.headers).get('cookie')
    seenCookies.push({ url, cookie })
    if (url.includes('/domain-403')) {
      return new Response(JSON.stringify({ ok: false, code: 'PERMISSION_DENIED', error: 'no read access' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (cookie === 'dsh_sid=expired-cookie') {
      if (url.includes('/auth-403')) {
        return new Response('forbidden', { status: 403 })
      }
      return new Response('unauthorized', { status: 401 })
    }
    return new Response(JSON.stringify({ ok: true, cookie }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const handle = await pool.connectNode({
    nodeId: 'node-auth-refresh',
    baseUrl: 'https://hub.example.com/nodes/node-auth-refresh',
    getCookieHeader: () => currentCookie,
    refreshCookie: () => {
      refreshCount += 1
      return new Promise<string>((resolve) => {
        releaseRefresh = (next) => {
          currentCookie = next
          resolve(next)
        }
      })
    },
    fetchImpl: mockFetch,
    webSocketImpl: MockWebSocket,
    sleep: async () => {},
  })

  try {
    // Launch 2 concurrent requests that both hit 401/403 auth rejection -> coalesced into 1 refreshCookie()
    const p1 = handle.fetchJson<{ ok: boolean; cookie: string }>('/api/metis/sessions')
    const p2 = handle.fetchJson<{ ok: boolean; cookie: string }>('/api/metis/auth-403')
    await waitFor(() => refreshCount === 1 && releaseRefresh !== undefined)
    releaseRefresh('dsh_sid=fresh-cookie')

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(refreshCount, 1)
    assert.equal(r1.cookie, 'dsh_sid=fresh-cookie')
    assert.equal(r2.cookie, 'dsh_sid=fresh-cookie')

    // Structured domain 403 (PERMISSION_DENIED) must NOT trigger a cookie refresh
    await assert.rejects(() => handle.fetchJson('/api/metis/domain-403'), /HTTP 403/u)
    assert.equal(refreshCount, 1)
  } finally {
    await pool.dispose()
  }
})

test('MetisNodeHandle retries idempotent GET on 502/503/network error, skips retry on waitMs long-poll, and extends timeout for waitMs', async () => {
  assert.equal(
    resolveNodeRequestTimeoutMs(new URL('http://127.0.0.1:4310/api/metis/sessions'), 30_000),
    30_000,
  )
  assert.equal(
    resolveNodeRequestTimeoutMs(new URL('http://127.0.0.1:4310/api/metis/events?waitMs=25000'), 30_000),
    40_000,
  )

  const pool = new MetisNodeConnectionPool()
  const sleeps: number[] = []
  let getAttempts = 0
  let longPollAttempts = 0
  let postAttempts = 0

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/flaky-get')) {
      getAttempts += 1
      if (getAttempts === 1) return new Response('bad gateway', { status: 502 })
      if (getAttempts === 2) {
        const err = new TypeError('fetch failed')
        ;(err as { cause?: unknown }).cause = Object.assign(new Error('reset'), { code: 'ECONNRESET' })
        throw err
      }
      return new Response(JSON.stringify({ ok: true, attempts: getAttempts }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('waitMs=')) {
      longPollAttempts += 1
      return new Response('gateway timeout', { status: 504 })
    }
    if (url.includes('/non-idempotent') && init?.method === 'POST') {
      postAttempts += 1
      return new Response('unavailable', { status: 503 })
    }
    if (url.includes('/hang')) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        }, { once: true })
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const handle = await pool.connectNode({
    nodeId: 'node-retry',
    baseUrl: 'http://127.0.0.1:4310',
    getCookieHeader: () => 'dsh_sid=ok',
    fetchImpl: mockFetch,
    webSocketImpl: MockWebSocket,
    requestTimeoutMs: 25,
    maxGetRetries: 2,
    retryDelaysMs: [200, 600],
    random: () => 0.5, // factor 1.0 -> exact 200, 600
    sleep: async (ms) => { sleeps.push(ms) },
  })

  try {
    const res = await handle.fetchJson<{ ok: boolean; attempts: number }>('/api/flaky-get')
    assert.deepEqual(res, { ok: true, attempts: 3 })
    assert.deepEqual(sleeps, [200, 600])

    // Long-poll (waitMs > 0) must NOT retry
    await assert.rejects(() => handle.fetchJson('/api/events?waitMs=20000'), /HTTP 504/u)
    assert.equal(longPollAttempts, 1)

    // POST must NOT retry on 503
    await assert.rejects(() => handle.fetchJson('/api/non-idempotent', { method: 'POST' }), /HTTP 503/u)
    assert.equal(postAttempts, 1)

    // Bounded timeout aborts hanging fetch
    await assert.rejects(
      () => handle.fetchJson('/api/hang', { method: 'POST' }),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    )
  } finally {
    await pool.dispose()
  }
})
