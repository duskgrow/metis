import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { generateDeviceKeyPair, signAuthExchangeRequest } from '@metis/protocol'
import { AuthorizedDeviceStore, createAuthExchangeHandler } from '../dist/index.js'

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

    const makeReq = () =>
      Object.assign(Readable.from([Buffer.from(JSON.stringify(signed))]), {
        method: 'POST',
        headers: { host: 'metis.example.com' },
      })

    const res1 = mockResponse()
    await handler(makeReq() as any, res1 as any)
    assert.equal(res1.status, 302)
    assert.equal(capturedConnectUrl, '/connect?token=secret-launch-token&interactions=answer')
    assert.match(res1.headers['set-cookie'] ?? '', /^dsh-auth-mock=/)

    const res2 = mockResponse()
    await handler(makeReq() as any, res2 as any)
    assert.equal(res2.status, 401)
    assert.match(res2.body, /replayed-nonce/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
