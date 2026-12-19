import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { METIS_TRANSPORT_ERROR_CODES, MetisClientCore } from '../dist/index.js'

function createDeviceCreds() {
  const { privateKey } = generateKeyPairSync('ed25519')
  return {
    deviceId: 'dev-resilience-test',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

test('MetisClientCore reuses cached Hub cookie across listNodes polls and auto-relogins once on 401', async () => {
  const device = createDeviceCreds()
  let loginCount = 0
  let listCount = 0
  const seenListCookies: Array<string | null> = []

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/api/hub/auth/login')) {
      loginCount += 1
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'set-cookie': `metis-hub-session=cookie-v${String(loginCount)}; Path=/; HttpOnly` },
      })
    }
    if (url.endsWith('/api/hub/nodes')) {
      listCount += 1
      const cookie = new Headers(init?.headers).get('cookie')
      seenListCookies.push(cookie)
      // Expire cookie on the 3rd listNodes call
      if (listCount === 3) {
        return new Response('unauthorized', { status: 401 })
      }
      return new Response(
        JSON.stringify({
          nodes: [
            {
              nodeId: 'n1',
              name: 'Node 1',
              platform: 'linux',
              arch: 'x64',
              dshVersion: '0.2.2-rc.5',
              metisVersion: '0.1.0',
              tags: [],
              status: 'online',
              lastSeenAt: 1000,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }

  const client = new MetisClientCore({
    hubUrl: 'https://hub.example.com',
    device,
    fetchImpl: mockFetch,
    sleep: async () => {},
  })

  // First poll auto-logs in; second poll reuses cookie without logging in again
  const first = await client.listNodes()
  const second = await client.listNodes()
  assert.equal(first.length, 1)
  assert.equal(second.length, 1)
  assert.equal(loginCount, 1)
  assert.deepEqual(seenListCookies, ['metis-hub-session=cookie-v1', 'metis-hub-session=cookie-v1'])

  // Third poll gets 401 -> single auto-relogin -> succeeds with cookie-v2
  const third = await client.listNodes()
  assert.equal(third.length, 1)
  assert.equal(loginCount, 2)
  assert.deepEqual(seenListCookies, [
    'metis-hub-session=cookie-v1',
    'metis-hub-session=cookie-v1',
    'metis-hub-session=cookie-v1',
    'metis-hub-session=cookie-v2',
  ])
})

test('MetisClientCore retries idempotent listNodes and checkHealth on 502/503 and transient network errors with jittered backoff', async () => {
  const device = createDeviceCreds()
  const sleeps: number[] = []
  let listAttempts = 0
  let healthAttempts = 0

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/api/hub/auth/login')) {
      return new Response('{}', {
        status: 200,
        headers: { 'set-cookie': 'metis-hub-session=s1; Path=/' },
      })
    }
    if (url.endsWith('/api/hub/nodes')) {
      listAttempts += 1
      if (listAttempts === 1) return new Response('bad gateway', { status: 502 })
      if (listAttempts === 2) {
        const err = new TypeError('fetch failed')
        ;(err as { cause?: unknown }).cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
        throw err
      }
      return new Response(JSON.stringify({ nodes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/metis/health')) {
      healthAttempts += 1
      if (healthAttempts === 1) return new Response('unavailable', { status: 503 })
      return new Response(
        JSON.stringify({
          ok: true,
          nodeId: 'n1',
          name: 'Node 1',
          platform: 'linux',
          metisVersion: '0.1.0',
          dshVersion: '0.2.2-rc.5',
          uptimeSec: 12,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }

  const client = new MetisClientCore({
    hubUrl: 'https://hub.example.com',
    device,
    fetchImpl: mockFetch,
    maxRetries: 2,
    retryBaseDelayMs: 100,
    random: () => 0.5, // factor = 1.0 -> exact 100ms, 200ms
    sleep: async (ms) => { sleeps.push(ms) },
  })

  assert.deepEqual(await client.listNodes(), [])
  assert.equal(listAttempts, 3)
  assert.deepEqual(sleeps, [100, 200])

  const health = await client.checkHealth('http://127.0.0.1:4790')
  assert.equal(health.ok, true)
  assert.equal(healthAttempts, 2)
  assert.deepEqual(sleeps, [100, 200, 100])
})

test('MetisClientCore enforces bounded requestTimeoutMs and healthTimeoutMs via AbortSignal', async () => {
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('aborted'))
        return
      }
      signal?.addEventListener('abort', () => {
        reject(signal.reason ?? new Error('aborted'))
      }, { once: true })
    })

  const client = new MetisClientCore({
    hubUrl: 'https://hub.example.com',
    fetchImpl: hangingFetch,
    requestTimeoutMs: 25,
    healthTimeoutMs: 20,
    maxRetries: 0,
  })

  await assert.rejects(
    () => client.checkHealth('http://127.0.0.1:4790'),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal(err.name, 'TimeoutError')
      assert.equal((err as { code?: string }).code, METIS_TRANSPORT_ERROR_CODES.TIMEOUT)
      return true
    },
  )
})

test('MetisClientCore.loginToHub rejection never leaks an unhandledRejection from single-flight cleanup', async () => {
  const device = createDeviceCreds()
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    const client = new MetisClientCore({
      hubUrl: 'https://hub.example.com',
      device,
      fetchImpl: async () => new Response('{"ok":false,"error":"unknown-device"}', { status: 401 }),
    })
    await assert.rejects(() => client.loginToHub(), /401/)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(unhandled.length, 0, 'failed coalesced loginToHub must not emit unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
