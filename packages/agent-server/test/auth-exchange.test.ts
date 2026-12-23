import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { generateDeviceKeyPair, signAuthExchangeRequest } from '@metis/protocol'
import { apply, AuthorizedDeviceStore, createAuthExchangeHandler } from '../dist/index.js'

function mockResponse() {
  let status = 0
  let headers: Record<string, string> = {}
  let body = ''
  return {
    get status() {
      return status
    },
    get headers() {
      return headers
    },
    get body() {
      return body
    },
    writeHead(code: number, h: Record<string, string> = {}) {
      status = code
      headers = h
    },
    end(chunk?: string) {
      if (chunk) body += chunk
    },
  }
}

function makeSignedPost(body: unknown) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: 'POST',
    headers: { host: 'metis.example.com' },
  })
}

test('POST /metis/auth/exchange verifies Ed25519 and delegates to DSH authorizeConnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-auth-'))
  try {
    const store = new AuthorizedDeviceStore(join(dir, 'authorized_devices.json'))
    const keys = generateDeviceKeyPair()
    store.addOrUpdate({
      deviceId: 'macbook-pro',
      label: 'MacBook Pro',
      publicKeyPem: keys.publicKeyPem,
      addedAt: Date.now(),
    })

    let capturedConnectUrl = ''
    const handler = createAuthExchangeHandler({
      store,
      env: {},
      connection: {
        authenticatedUrl: (base) => `${base}?token=secret-launch-token`,
        authorizeIndex: () => true,
        authorizeConnect: (req: any, res: any) => {
          capturedConnectUrl = req.url
          res.writeHead(302, {
            location: './api/remote.mux',
            'set-cookie': 'dsh-auth-mock=v2.payload.sig; HttpOnly',
          })
          res.end()
        },
      },
    })

    const signed = signAuthExchangeRequest({
      host: 'metis.example.com',
      deviceId: 'macbook-pro',
      privateKeyPem: keys.privateKeyPem,
      mode: 'api',
      interactions: 'answer',
    })

    const res1 = mockResponse()
    await handler(makeSignedPost(signed) as any, res1 as any)
    assert.equal(res1.status, 302)
    assert.equal(capturedConnectUrl, '/connect?token=secret-launch-token&interactions=answer')
    assert.match(res1.headers['set-cookie'] ?? '', /^dsh-auth-mock=/)

    const res2 = mockResponse()
    await handler(makeSignedPost(signed) as any, res2 as any)
    assert.equal(res2.status, 401)
    assert.match(res2.body, /replayed-nonce/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('POST /metis/auth/exchange rejects mode=browser with 403 when METIS_API_ONLY=1 or METIS_SERVER_HEADLESS=1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-auth-apionly-'))
  try {
    const store = new AuthorizedDeviceStore(join(dir, 'authorized_devices.json'))
    const keys = generateDeviceKeyPair()
    store.addOrUpdate({
      deviceId: 'desktop-1',
      label: 'Desktop',
      publicKeyPem: keys.publicKeyPem,
      addedAt: Date.now(),
    })

    let authorizeIndexCalls = 0
    let authorizeConnectCalls = 0
    const connection = {
      authenticatedUrl: (base: string) => `${base}?token=secret-launch-token`,
      authorizeIndex: (_req: any, res: any) => {
        authorizeIndexCalls += 1
        res.writeHead(302, { 'set-cookie': 'dsh-auth-browser=v1.legacy' })
        res.end()
        return true
      },
      authorizeConnect: (_req: any, res: any) => {
        authorizeConnectCalls += 1
        res.writeHead(302, { 'set-cookie': 'dsh-auth-api=v2.api' })
        res.end()
      },
    }

    for (const env of [{ METIS_API_ONLY: '1' }, { METIS_SERVER_HEADLESS: '1' }]) {
      const handler = createAuthExchangeHandler({ store, connection, env })
      const browserReq = signAuthExchangeRequest({
        host: 'metis.example.com',
        deviceId: 'desktop-1',
        privateKeyPem: keys.privateKeyPem,
        mode: 'browser',
      })
      const browserRes = mockResponse()
      await handler(makeSignedPost(browserReq) as any, browserRes as any)
      assert.equal(browserRes.status, 403)
      assert.deepEqual(JSON.parse(browserRes.body), { ok: false, error: 'browser-mode-disabled' })
      assert.equal(authorizeIndexCalls, 0)

      const apiReq = signAuthExchangeRequest({
        host: 'metis.example.com',
        deviceId: 'desktop-1',
        privateKeyPem: keys.privateKeyPem,
        mode: 'api',
      })
      const apiRes = mockResponse()
      await handler(makeSignedPost(apiReq) as any, apiRes as any)
      assert.equal(apiRes.status, 302)
    }
    assert.equal(authorizeConnectCalls, 2)

    // Full mode allows browser exchange when neither flag is set
    const fullHandler = createAuthExchangeHandler({ store, connection, env: {} })
    const allowedBrowserReq = signAuthExchangeRequest({
      host: 'metis.example.com',
      deviceId: 'desktop-1',
      privateKeyPem: keys.privateKeyPem,
      mode: 'browser',
    })
    const fullRes = mockResponse()
    await fullHandler(makeSignedPost(allowedBrowserReq) as any, fullRes as any)
    assert.equal(fullRes.status, 302)
    assert.equal(authorizeIndexCalls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent-server apply logs [metis-server] listening: <originUrl> without launchToken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-agent-server-log-'))
  const previousHome = process.env.METIS_HOME
  const previousDeferLog = process.env.METIS_DEFER_LISTENING_LOG
  process.env.METIS_HOME = dir
  delete process.env.METIS_DEFER_LISTENING_LOG
  const logged: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '))
  }
  try {
    const effects: Array<() => void> = []
    const ctx = {
      webServer: {
        register: () => () => {},
        getOrigin: () => 'http://127.0.0.1:4790',
      },
      connection: {
        authenticatedUrl: (base: string) => `${base}?token=top-secret-launch-token`,
        authorizeIndex: () => true,
        authorizeConnect: () => {},
      },
      effect: (fn: () => (() => void) | void) => {
        const dispose = fn()
        if (typeof dispose === 'function') effects.push(dispose)
      },
    }
    apply(ctx, { authorizedDevicesFile: join(dir, 'devices.json') })
    for (const dispose of effects) dispose()
    assert.ok(logged.includes('[metis-server] listening: http://127.0.0.1:4790'))
    assert.equal(logged.some((line) => line.includes('top-secret-launch-token')), false)
  } finally {
    console.log = origLog
    if (previousHome === undefined) delete process.env.METIS_HOME
    else process.env.METIS_HOME = previousHome
    if (previousDeferLog === undefined) delete process.env.METIS_DEFER_LISTENING_LOG
    else process.env.METIS_DEFER_LISTENING_LOG = previousDeferLog
    rmSync(dir, { recursive: true, force: true })
  }
})
