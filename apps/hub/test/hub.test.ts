import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AuthorizedDeviceStore,
  generateDeviceKeyPair,
} from '@metis/protocol'
import { MetisClientCore } from '@metis/client-core'
import { createAuthExchangeHandler } from '@metis/agent-server'
import { createHubServer } from '../dist/server.js'

test('Hub self-contained Ed25519 gate, Cookie Path scoping, revocation, and end-to-end client exchange', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-hub-e2e-'))
  const deviceStore = new AuthorizedDeviceStore(join(dir, 'authorized_devices.json'))
  const keys = generateDeviceKeyPair()
  deviceStore.addOrUpdate({
    deviceId: 'iphone-16',
    label: 'iPhone',
    publicKeyPem: keys.publicKeyPem,
    addedAt: Date.now(),
  })

  // Simulated managed Metis node running @metis/agent-server exchange handler
  const exchangeHandler = createAuthExchangeHandler({
    store: deviceStore,
    connection: {
      authenticatedUrl: (base) => `${base}?token=live-dsh-launch-token`,
      authorizeIndex: () => true,
      authorizeConnect: (_req: any, res: any) => {
        res.writeHead(302, {
          location: './api/remote.mux',
          'set-cookie': 'dsh-auth-node=v2.nodecookie.sig; Path=/; HttpOnly; SameSite=Strict',
        })
        res.end()
      },
    },
  })

  let seenCookieOnNode: string | undefined
  const mockNode = createServer(async (req, res) => {
    seenCookieOnNode = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
    if (req.url === '/metis/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        nodeId: 'home-desktop',
        name: 'Home Desktop',
        platform: 'win32',
        metisVersion: '0.1.0',
        dshVersion: '0.2.2-rc.5',
        uptimeSec: 12,
      }))
      return
    }
    if (req.url === '/metis/auth/exchange') {
      await exchangeHandler(req, res)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => mockNode.listen(0, '127.0.0.1', resolve))
  const nodePort = (mockNode.address() as AddressInfo).port

  const { server: hub } = createHubServer({
    nodeSecret: 'cluster-secret',
    deviceStore,
    publicUrl: 'https://metis.example.com',
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  const hubPort = (hub.address() as AddressInfo).port
  const hubBase = `http://127.0.0.1:${hubPort}`

  try {
    // 1. Minimal health probe stays open without leaking node list
    const health = await fetch(`${hubBase}/api/hub/health`)
    assert.equal(health.status, 200)
    const healthJson = (await health.json()) as { ok: boolean; authEnabled: boolean }
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.authEnabled, true)

    // 2. Unauthenticated client is blocked from node inventory & node proxy routes
    const unauthNodes = await fetch(`${hubBase}/api/hub/nodes`)
    assert.equal(unauthNodes.status, 401)
    const unauthProxy = await fetch(`${hubBase}/nodes/home-desktop/metis/health`)
    assert.equal(unauthProxy.status, 401)

    // 3. Register node with nodeSecret
    const hb = await fetch(`${hubBase}/api/hub/nodes/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer cluster-secret',
      },
      body: JSON.stringify({
        nodeId: 'home-desktop',
        name: 'Home Desktop',
        platform: 'win32',
        arch: 'x64',
        dshVersion: '0.2.2-rc.5',
        metisVersion: '0.1.0',
        upstreamUrl: `http://127.0.0.1:${nodePort}`,
        tags: ['home'],
      }),
    })
    assert.equal(hb.status, 200)

    // 4. Client authenticates to Hub using Ed25519 via MetisClientCore
    const client = new MetisClientCore({
      hubUrl: hubBase,
      device: { deviceId: 'iphone-16', privateKeyPem: keys.privateKeyPem },
    })
    const hubCookie = await client.loginToHub()
    assert.match(hubCookie, /^metis-hub-session=v1\./)

    // 5. Authenticated client lists nodes and checks health through Hub
    const nodes = await client.listNodes()
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0]?.nodeId, 'home-desktop')

    const nodeHealth = await client.checkHealth(client.nodeBaseUrl('home-desktop'))
    assert.equal(nodeHealth.ok, true)
    assert.equal(nodeHealth.nodeId, 'home-desktop')
    // Hub MUST strip metis-hub-session before forwarding to downstream nodes
    assert.equal(seenCookieOnNode, undefined)

    // 6. Trailing slash canonicalization on /nodes/<id> -> /nodes/<id>/
    const noSlashRes = await fetch(`${hubBase}/nodes/home-desktop`, {
      redirect: 'manual',
      headers: { cookie: hubCookie },
    })
    assert.equal(noSlashRes.status, 308)
    assert.equal(noSlashRes.headers.get('location'), '/nodes/home-desktop/')

    // 7. End-to-end node cookie exchange through Hub rewrites Set-Cookie Path=/nodes/home-desktop/
    // and enforces `; Secure` when arriving via HTTPS reverse proxy (X-Forwarded-Proto: https).
    const rawExchange = await fetch(`${hubBase}/nodes/home-desktop/metis/auth/exchange`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
        cookie: hubCookie,
      },
      body: JSON.stringify(
        (await import('@metis/protocol')).signAuthExchangeRequest({
          host: `127.0.0.1:${hubPort}`,
          deviceId: 'iphone-16',
          privateKeyPem: keys.privateKeyPem,
          mode: 'api',
          interactions: 'answer',
        }),
      ),
    })
    assert.equal(rawExchange.status, 302)
    const setCookie = rawExchange.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /dsh-auth-node=v2\.nodecookie\.sig/)
    assert.match(setCookie, /Path=\/nodes\/home-desktop\//)
    assert.match(setCookie, /;\s*Secure\b/i)

    // Also verify MetisClientCore.exchangeSessionCookie helper
    const exchanged = await client.exchangeSessionCookie({
      baseUrl: client.nodeBaseUrl('home-desktop'),
      mode: 'api',
      interactions: 'answer',
    })
    assert.match(exchanged.cookieHeader, /metis-hub-session=/)
    assert.match(exchanged.cookieHeader, /dsh-auth-node=/)

    // 8. Revoking the device immediately invalidates its active Hub session cookie
    assert.equal(deviceStore.revoke('iphone-16'), true)
    await assert.rejects(() => client.listNodes(), /401/)
  } finally {
    hub.close()
    mockNode.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
