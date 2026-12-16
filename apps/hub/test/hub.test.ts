import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
import { createAuthExchangeHandler, startNodeTunnelClient } from '@metis/agent-server'
import { WebSocket } from 'ws'
import { createHubServer } from '../dist/server.js'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

test('Hub Ed25519 gate, tunnel registration, Cookie Path scoping, revocation, offline on tunnel close', async () => {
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
    if (req.url === '/slow' && req.method === 'POST') {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, echoed: body }))
        }, 50)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  // Nested WebSocket upgrades flow bidirectionally over the tunnel: the mock
  // node echoes whatever bytes arrive on its raw upgrade socket.
  mockNode.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'] ?? ''
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    // Reply with a fixed unmasked text frame (server frames are never masked).
    socket.on('data', () => {
      const payload = Buffer.from('pong-over-tunnel')
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]))
    })
    // Behave like a real WS server: close the socket once the client stops writing.
    socket.on('end', () => socket.end())
  })

  await new Promise<void>((resolve) => mockNode.listen(0, '127.0.0.1', resolve))
  const nodePort = (mockNode.address() as AddressInfo).port

  const { server: hub, registry, tunnels } = createHubServer({
    nodeSecret: 'cluster-secret',
    deviceStore,
    publicUrl: 'https://metis.example.com',
    offlineGraceMs: 200,
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  const hubPort = (hub.address() as AddressInfo).port
  const hubBase = `http://127.0.0.1:${hubPort}`

  let tunnelClient: ReturnType<typeof startNodeTunnelClient> | undefined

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

    // 3. Node registers by opening its outbound tunnel (ADR 0009); the
    //    handshake carries auth + registration, so no heartbeat endpoint exists.
    tunnelClient = startNodeTunnelClient({
      hubUrl: hubBase,
      hubToken: 'cluster-secret',
      register: {
        nodeId: 'home-desktop',
        name: 'Home Desktop',
        platform: 'win32',
        arch: 'x64',
        dshVersion: '0.2.2-rc.5',
        metisVersion: '0.1.0',
        tags: ['home'],
      },
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    })
    for (let i = 0; i < 100 && registry.list().length === 0; i++) {
      await sleep(20)
    }
    assert.equal(registry.list().length, 1)
    assert.equal(registry.list()[0]?.status, 'online')
    // The removed upstreamUrl field must not leak into the public listing.
    assert.ok(!('upstreamUrl' in (registry.list()[0] ?? {})))

    // 4. Client authenticates to Hub using Ed25519 via MetisClientCore
    const client = new MetisClientCore({
      hubUrl: hubBase,
      device: { deviceId: 'iphone-16', privateKeyPem: keys.privateKeyPem },
    })
    const hubCookie = await client.loginToHub()
    assert.match(hubCookie, /^metis-hub-session=v1\./)

    // 5. Authenticated client lists nodes and checks health through Hub tunnel
    const nodes = await client.listNodes()
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0]?.nodeId, 'home-desktop')

    const nodeHealth = await client.checkHealth(client.nodeBaseUrl('home-desktop'))
    assert.equal(nodeHealth.ok, true)
    assert.equal(nodeHealth.nodeId, 'home-desktop')
    // Hub MUST strip metis-hub-session before forwarding to downstream nodes
    assert.equal(seenCookieOnNode, undefined)

    // Async node responses after a POST body must not be dropped by a premature
    // tunnel half-close (exercises session/list-style delayed responses).
    const slowRes = await fetch(`${hubBase}/nodes/home-desktop/slow`, {
      method: 'POST',
      headers: { cookie: hubCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'tunnel' }),
    })
    assert.equal(slowRes.status, 200)
    const slowJson = (await slowRes.json()) as { ok: boolean; echoed: string }
    assert.equal(slowJson.ok, true)
    assert.equal(slowJson.echoed, JSON.stringify({ hello: 'tunnel' }))

    // 6. Trailing slash canonicalization on /nodes/<id> -> /nodes/<id>/
    const noSlashRes = await fetch(`${hubBase}/nodes/home-desktop`, {
      redirect: 'manual',
      headers: { cookie: hubCookie },
    })
    assert.equal(noSlashRes.status, 308)
    assert.equal(noSlashRes.headers.get('location'), '/nodes/home-desktop/')

    // 7. End-to-end node cookie exchange through the tunnel rewrites
    //    Set-Cookie Path=/nodes/home-desktop/ and enforces `; Secure` when
    //    arriving via HTTPS reverse proxy (X-Forwarded-Proto: https).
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

    // 7b. Client WebSocket upgrades are carried over the tunnel as raw streams
    //     and flow bidirectionally (nested WS inside a yamux stream).
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/nodes/home-desktop/ws-echo`, {
        headers: { cookie: hubCookie },
      })
      const timeout = setTimeout(() => reject(new Error('ws echo timeout')), 5_000)
      ws.on('open', () => ws.send('ping-over-tunnel'))
      ws.on('message', (data) => {
        clearTimeout(timeout)
        resolve(data.toString())
        ws.close()
      })
      ws.on('error', (err) => {
        clearTimeout(timeout)
        reject(err)
      })
    })
    assert.equal(wsEcho, 'pong-over-tunnel')

    // 8. Tunnel teardown takes the node offline: proxying 503s immediately and
    //    the listing flips to offline after the short grace period.
    tunnelClient.close()
    tunnelClient = undefined
    const offlineRes = await fetch(`${hubBase}/nodes/home-desktop/metis/health`, {
      headers: { cookie: hubCookie },
    })
    assert.equal(offlineRes.status, 503)
    for (let i = 0; i < 100 && registry.list()[0]?.status !== 'offline'; i++) {
      await sleep(20)
    }
    assert.equal(registry.list()[0]?.status, 'offline')

    // 9. Revoking the device immediately invalidates its active Hub session cookie
    assert.equal(deviceStore.revoke('iphone-16'), true)
    await assert.rejects(() => client.listNodes(), /401/)
  } finally {
    tunnelClient?.close()
    tunnels.close()
    hub.close()
    mockNode.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
