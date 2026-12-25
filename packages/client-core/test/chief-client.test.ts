import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CHIEF_MESSAGE_KINDS,
  CHIEF_MESSAGE_ROLES,
  CHIEF_ROLLOVER_REASONS,
  METIS_CHIEF_ROUTES,
  MetisChiefClientError,
  buildChiefEventsPath,
  buildChiefTimelinePath,
  createMetisChiefClient,
  isLegacyChiefRouteNotFound,
  type ChiefMemorySnapshot,
  type RuntimeJsonTransport,
} from '../dist/index.js'

interface RecordedCall {
  readonly path: string
  readonly init?: RequestInit
}

function makeMockTransport(
  handler: (path: string, init?: RequestInit) => unknown | Promise<unknown>,
): { transport: RuntimeJsonTransport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const transport: RuntimeJsonTransport = {
    async fetchJson(path: string, init?: RequestInit): Promise<unknown> {
      calls.push({ path, init })
      return await handler(path, init)
    },
  }
  return { transport, calls }
}

describe('client-core chief protocol re-exports & route invariants', () => {
  it('exposes all 8 exact static chief routes with zero dynamic :param segments', () => {
    const entries = Object.entries(METIS_CHIEF_ROUTES)
    assert.equal(entries.length, 8)
    for (const [, path] of entries) {
      assert.ok(path.startsWith('/api/metis/chief/'), `unexpected route prefix: ${path}`)
      assert.equal(path.includes(':'), false, `route must be static exact path: ${path}`)
    }
    assert.ok(CHIEF_MESSAGE_KINDS.includes('rollover_marker'))
    assert.deepEqual([...CHIEF_MESSAGE_ROLES], ['user', 'assistant', 'system'])
    assert.ok(CHIEF_ROLLOVER_REASONS.includes('engine_switch'))
  })
})

describe('chief client query path builders', () => {
  it('serializes beforeSeq, afterSeq, limit, and waitMs accurately and drops invalid numbers', () => {
    assert.equal(buildChiefTimelinePath(), '/api/metis/chief/timeline')
    assert.equal(
      buildChiefTimelinePath({ beforeSeq: 0, afterSeq: 0, limit: 0 }),
      '/api/metis/chief/timeline?beforeSeq=0&afterSeq=0',
    )
    assert.equal(
      buildChiefTimelinePath({ beforeSeq: 42.9, afterSeq: 10.2, limit: 25.7 }),
      '/api/metis/chief/timeline?beforeSeq=42&afterSeq=10&limit=25',
    )
    assert.equal(
      buildChiefTimelinePath({ beforeSeq: -5, afterSeq: Number.NaN, limit: -1 }),
      '/api/metis/chief/timeline',
    )

    assert.equal(buildChiefEventsPath(), '/api/metis/chief/events')
    assert.equal(
      buildChiefEventsPath({ afterSeq: 0, waitMs: 0 }),
      '/api/metis/chief/events?afterSeq=0&waitMs=0',
    )
    assert.equal(
      buildChiefEventsPath({ afterSeq: 18.8, waitMs: 25_000.4 }),
      '/api/metis/chief/events?afterSeq=18&waitMs=25000',
    )
    assert.equal(
      buildChiefEventsPath({ afterSeq: -1, waitMs: Number.POSITIVE_INFINITY }),
      '/api/metis/chief/events',
    )
  })
})

describe('createMetisChiefClient round-trips, validation, and AbortSignal forwarding', () => {
  it('dispatches all 9 methods across all 8 routes with exact HTTP methods, paths, JSON bodies, and AbortSignals', async () => {
    const { transport, calls } = makeMockTransport((path) => ({ ok: true, path }))
    const client = createMetisChiefClient(transport)
    const ac = new AbortController()
    const opts = { signal: ac.signal }

    const snapshot: ChiefMemorySnapshot = {
      schemaVersion: 1,
      userPreferences: ['concise'],
      activeDecisions: [],
      openThreads: [],
      recentRolloverDigest: 'Initial digest',
    }

    await client.getState(opts)
    await client.getTimeline({ beforeSeq: 100, afterSeq: 20, limit: 40 }, opts)
    await client.send(
      {
        text: 'Summarize open work',
        mode: 'send',
        viewportHint: { workspace: 'metis', branch: 'main' },
        idempotencyKey: 'idem-1',
      },
      opts,
    )
    await client.updateConfig({ provider: 'openai', model: 'gpt-5', effort: 'high' }, opts)
    await client.cancel({ childSessionId: 'child-1' }, opts)
    await client.getEvents({ afterSeq: 7, waitMs: 15_000 }, opts)
    await client.getMemory(opts)
    await client.updateMemory({ action: 'replace', snapshot }, opts)
    await client.rollover({ reason: 'manual' }, opts)

    assert.equal(calls.length, 9)

    // 1. getState
    assert.equal(calls[0]?.path, METIS_CHIEF_ROUTES.state)
    assert.equal(calls[0]?.init?.method, undefined)
    assert.equal(calls[0]?.init?.signal, ac.signal)

    // 2. getTimeline
    assert.equal(calls[1]?.path, '/api/metis/chief/timeline?beforeSeq=100&afterSeq=20&limit=40')
    assert.equal(calls[1]?.init?.method, undefined)
    assert.equal(calls[1]?.init?.signal, ac.signal)

    // 3. send
    assert.equal(calls[2]?.path, METIS_CHIEF_ROUTES.send)
    assert.equal(calls[2]?.init?.method, 'POST')
    assert.deepEqual(calls[2]?.init?.headers, { 'content-type': 'application/json' })
    assert.equal(calls[2]?.init?.signal, ac.signal)
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), {
      text: 'Summarize open work',
      mode: 'send',
      viewportHint: { workspace: 'metis', branch: 'main' },
      idempotencyKey: 'idem-1',
    })

    // 4. updateConfig
    assert.equal(calls[3]?.path, METIS_CHIEF_ROUTES.config)
    assert.equal(calls[3]?.init?.method, 'POST')
    assert.deepEqual(calls[3]?.init?.headers, { 'content-type': 'application/json' })
    assert.equal(calls[3]?.init?.signal, ac.signal)
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), {
      provider: 'openai',
      model: 'gpt-5',
      effort: 'high',
    })

    // 5. cancel
    assert.equal(calls[4]?.path, METIS_CHIEF_ROUTES.cancel)
    assert.equal(calls[4]?.init?.method, 'POST')
    assert.deepEqual(calls[4]?.init?.headers, { 'content-type': 'application/json' })
    assert.equal(calls[4]?.init?.signal, ac.signal)
    assert.deepEqual(JSON.parse(String(calls[4]?.init?.body)), { childSessionId: 'child-1' })

    // 6. getEvents
    assert.equal(calls[5]?.path, '/api/metis/chief/events?afterSeq=7&waitMs=15000')
    assert.equal(calls[5]?.init?.method, undefined)
    assert.equal(calls[5]?.init?.signal, ac.signal)

    // 7. getMemory
    assert.equal(calls[6]?.path, METIS_CHIEF_ROUTES.memory)
    assert.equal(calls[6]?.init?.method, undefined)
    assert.equal(calls[6]?.init?.signal, ac.signal)

    // 8. updateMemory
    assert.equal(calls[7]?.path, METIS_CHIEF_ROUTES.memory)
    assert.equal(calls[7]?.init?.method, 'POST')
    assert.deepEqual(calls[7]?.init?.headers, { 'content-type': 'application/json' })
    assert.equal(calls[7]?.init?.signal, ac.signal)
    assert.deepEqual(JSON.parse(String(calls[7]?.init?.body)), { action: 'replace', snapshot })

    // 9. rollover
    assert.equal(calls[8]?.path, METIS_CHIEF_ROUTES.rollover)
    assert.equal(calls[8]?.init?.method, 'POST')
    assert.deepEqual(calls[8]?.init?.headers, { 'content-type': 'application/json' })
    assert.equal(calls[8]?.init?.signal, ac.signal)
    assert.deepEqual(JSON.parse(String(calls[8]?.init?.body)), { reason: 'manual' })
  })

  it('omits init for GET calls without signal and defaults cancel/rollover bodies to {}', async () => {
    const { transport, calls } = makeMockTransport(() => ({ ok: true }))
    const client = createMetisChiefClient(transport)

    await client.getState()
    await client.getTimeline()
    await client.getEvents()
    await client.getMemory()
    await client.cancel()
    await client.rollover()

    assert.equal(calls.length, 6)
    assert.equal(calls[0]?.init, undefined)
    assert.equal(calls[1]?.init, undefined)
    assert.equal(calls[2]?.init, undefined)
    assert.equal(calls[3]?.init, undefined)
    assert.deepEqual(JSON.parse(String(calls[4]?.init?.body)), {})
    assert.equal(calls[4]?.init?.signal, undefined)
    assert.deepEqual(JSON.parse(String(calls[5]?.init?.body)), {})
    assert.equal(calls[5]?.init?.signal, undefined)
  })

  it('validates send and updateMemory inputs while allowing attachment-only sends', async () => {
    const { transport, calls } = makeMockTransport(() => ({ ok: true }))
    const client = createMetisChiefClient(transport)

    await assert.rejects(
      () => client.send({ text: '   ' }),
      /requires non-empty text or attachments/,
    )
    await assert.rejects(
      () => client.send({ text: 123 as never }),
      /requires string text/,
    )
    await assert.rejects(
      () => client.updateMemory({ action: 'bogus' as never }),
      /requires action to be one of/,
    )
    assert.equal(calls.length, 0)

    await client.send({
      text: '',
      attachments: [{ type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'shot.png' }],
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, METIS_CHIEF_ROUTES.send)
  })

  it('throws MetisChiefClientError on ok: false payloads and rejects non-object responses', async () => {
    const { transport } = makeMockTransport((path) => {
      if (path === METIS_CHIEF_ROUTES.state) return null
      return {
        ok: false,
        code: 'ERR_CONFLICT',
        error: 'Rollover already in progress',
        retryAfterMs: 500,
      }
    })
    const client = createMetisChiefClient(transport)

    await assert.rejects(() => client.getState(), /returned a non-object response/)
    await assert.rejects(
      () => client.rollover({ reason: 'manual' }),
      (err: unknown) => {
        assert.ok(err instanceof MetisChiefClientError)
        assert.equal(err.name, 'MetisChiefClientError')
        assert.equal(err.code, 'ERR_CONFLICT')
        assert.equal(err.payload.error, 'Rollover already in progress')
        assert.equal(
          (err.payload as unknown as Record<string, unknown>).retryAfterMs,
          500,
        )
        return true
      },
    )
  })
})

describe('isLegacyChiefRouteNotFound', () => {
  it('returns true for uncoded HTTP 404 or router-level NOT_FOUND from legacy servers', () => {
    assert.equal(isLegacyChiefRouteNotFound(new Error('HTTP 404: Not Found')), true)
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('dsh-adapter: fetchJson(/api/metis/chief/state) failed with HTTP 404: Not Found'),
      ),
      true,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('HTTP 404: {"ok":false,"code":"NOT_FOUND","error":"route missing"}'),
      ),
      true,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('dsh-adapter: fetchJson(/api/metis/chief/state) failed with HTTP 404: {"code":"NOT_FOUND"}'),
      ),
      true,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(Object.assign(new Error('Not Found'), { status: 404 })),
      true,
    )
    assert.equal(
      isLegacyChiefRouteNotFound({ statusCode: 404 }),
      true,
    )
  })

  it('returns false for structured ERR_NOT_FOUND, 400, 409, 503, MetisChiefClientError, and unrelated errors', () => {
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('HTTP 404: {"ok":false,"code":"ERR_NOT_FOUND","error":"Chief thread not found"}'),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        Object.assign(new Error('HTTP 404: Not Found'), { code: 'ERR_NOT_FOUND' }),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('HTTP 400: {"ok":false,"code":"ERR_INVALID_INPUT","error":"Invalid request"}'),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('HTTP 409: {"ok":false,"code":"ERR_CONFLICT","error":"State conflict"}'),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new Error('HTTP 503: {"ok":false,"code":"EXECUTOR_UNAVAILABLE","error":"Offline"}'),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new MetisChiefClientError('getState', {
          ok: false,
          code: 'ERR_NOT_FOUND',
          error: 'Chief thread not found',
        }),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(
        new MetisChiefClientError('getState', {
          ok: false,
          code: 'NOT_FOUND',
          error: 'Structured client error',
        }),
      ),
      false,
    )
    assert.equal(
      isLegacyChiefRouteNotFound(Object.assign(new Error('Conflict'), { status: 409 })),
      false,
    )
    assert.equal(isLegacyChiefRouteNotFound(new Error('network error ECONNRESET')), false)
    assert.equal(isLegacyChiefRouteNotFound(null), false)
    assert.equal(isLegacyChiefRouteNotFound(undefined), false)
    assert.equal(isLegacyChiefRouteNotFound('HTTP 404: Not Found'), false)
  })
})
