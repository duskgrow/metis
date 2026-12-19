import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
  AuthorizedDeviceStore,
  encodeNodeTunnelPublicKey,
  generateDeviceKeyPair,
  signNodeTunnelChallenge,
  type NodeRegisterPayload,
} from '@metis/protocol'
import { encodeTunnelPayload, TUNNEL_CHALLENGE_PATH, TUNNEL_PATH } from '@metis/protocol/tunnel'
import { startNodeTunnelClient, type NodeTunnelClient } from '@metis/agent-server'
import { MetisClientCore } from '@metis/client-core'
import { WebSocket } from 'ws'
import { createHubServer, loadOrCreateHubSessionSecret } from '../dist/server.js'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function registration(nodeId: string): NodeRegisterPayload {
  return {
    nodeId,
    name: nodeId,
    platform: 'linux',
    arch: 'x64',
    dshVersion: '0.2.2-rc.5',
    metisVersion: '0.1.0',
    tags: [],
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

test('Hub terminates WS and disposes zombie tunnel immediately when yamux muxer faults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-hub-zombie-'))
  const identity = generateDeviceKeyPair()
  const { server: hub, tunnels } = createHubServer({
    nodeSecret: 'cluster-secret',
    disableAuth: true,
    nodePinsFile: join(dir, 'hub-nodes.json'),
    offlineGraceMs: 300,
  })
  const hubPort = await listen(hub)

  try {
    // Open an authenticated raw node WebSocket directly to Hub's /metis/tunnel
    const challengeRes = await fetch(
      `http://127.0.0.1:${hubPort}${TUNNEL_CHALLENGE_PATH}?nodeId=zombie-node`,
      { headers: { authorization: 'Bearer cluster-secret' } },
    )
    assert.equal(challengeRes.status, 200)
    const { challenge } = (await challengeRes.json()) as { challenge: string }

    const payload = encodeTunnelPayload(registration('zombie-node'))
    const ws = new WebSocket(`ws://127.0.0.1:${hubPort}${TUNNEL_PATH}?payload=${payload}`, {
      headers: {
        authorization: 'Bearer cluster-secret',
        'x-metis-node-challenge': challenge,
        'x-metis-node-public-key': encodeNodeTunnelPublicKey(identity.publicKeyPem),
        'x-metis-node-signature': signNodeTunnelChallenge({
          nodeId: 'zombie-node',
          challenge,
          privateKeyPem: identity.privateKeyPem,
        }),
      },
    })

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    for (let i = 0; i < 50 && !tunnels.get('zombie-node'); i++) await sleep(10)
    assert.ok(tunnels.get('zombie-node'), 'tunnel should be registered')

    const closed = new Promise<void>((resolve) => {
      ws.once('close', () => resolve())
    })

    // Send a corrupt yamux frame over the OPEN WS to trigger a muxer protocol abort.
    // Hub MUST terminate the WS immediately instead of leaving a zombie OPEN WS!
    ws.send(Buffer.from([0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))

    await Promise.race([
      closed,
      sleep(2_000).then(() => {
        throw new Error('Hub did not terminate WS after yamux muxer fault')
      }),
    ])
    assert.equal(tunnels.get('zombie-node'), undefined, 'zombie tunnel must be removed immediately')
  } finally {
    tunnels.close()
    await closeServer(hub)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Hub waitForTunnel holds HTTP and WS requests during reconnect grace and fails fast when offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-hub-hold-'))
  const identity = generateDeviceKeyPair()
  const node = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ ok: true, url: req.url }))
  })
  node.on('upgrade', (req, socket) => {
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
    socket.on('data', () => {
      const payload = Buffer.from('reconnected-ws')
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]))
    })
    socket.on('end', () => socket.end())
  })
  const nodePort = await listen(node)

  const { server: hub, tunnels } = createHubServer({
    nodeSecret: 'cluster-secret',
    disableAuth: true,
    nodePinsFile: join(dir, 'hub-nodes.json'),
    offlineGraceMs: 2_000,
    reconnectHoldMs: 1_500,
  })
  const hubPort = await listen(hub)
  const hubBase = `http://127.0.0.1:${hubPort}`
  let client1: NodeTunnelClient | undefined
  let client2: NodeTunnelClient | undefined
  let client3: NodeTunnelClient | undefined

  try {
    // 1. Genuinely offline node (never connected / no grace timer) fails fast with 503
    const fastStart = Date.now()
    const offlineRes = await fetch(`${hubBase}/nodes/never-connected/ping`)
    assert.equal(offlineRes.status, 503)
    assert.ok(Date.now() - fastStart < 300, 'genuinely offline node must fail fast, not hold')

    // 2. Connect node, then drop its tunnel so Hub enters the grace window
    client1 = startNodeTunnelClient({
      hubUrl: hubBase,
      hubToken: 'cluster-secret',
      register: registration('hold-node'),
      identity,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    })
    for (let i = 0; i < 100 && !tunnels.get('hold-node'); i++) await sleep(15)
    assert.ok(tunnels.get('hold-node'))

    client1.close()
    client1 = undefined
    for (let i = 0; i < 100 && tunnels.get('hold-node'); i++) await sleep(10)
    assert.equal(tunnels.get('hold-node'), undefined)

    // 3. Fire BOTH an HTTP request and a WS upgrade while in the grace window,
    //    then reconnect the node 120ms later — both must succeed without 503!
    const heldHttp = fetch(`${hubBase}/nodes/hold-node/after-blip`)
    const heldWs = new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/nodes/hold-node/ws`)
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error('held ws timeout'))
      }, 3_000)
      ws.on('open', () => ws.send('hi'))
      ws.on('message', (data) => {
        clearTimeout(timer)
        resolve(data.toString())
        ws.close()
      })
      ws.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    await sleep(120)
    client2 = startNodeTunnelClient({
      hubUrl: hubBase,
      hubToken: 'cluster-secret',
      register: registration('hold-node'),
      identity,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    })

    const httpRes = await heldHttp
    assert.equal(httpRes.status, 200)
    assert.deepEqual(await httpRes.json(), { ok: true, url: '/after-blip' })
    assert.equal(await heldWs, 'reconnected-ws')

    // 4. Client disconnect while waiting in waitForTunnel aborts cleanly
    client2.close()
    client2 = undefined
    for (let i = 0; i < 100 && tunnels.get('hold-node'); i++) await sleep(10)
    const ac = new AbortController()
    const waitPromise = tunnels.waitForTunnel('hold-node', 1_500, ac.signal)
    ac.abort()
    assert.equal(await waitPromise, undefined)

    // Ensure reconnect still works cleanly after aborted waiter
    client3 = startNodeTunnelClient({
      hubUrl: hubBase,
      hubToken: 'cluster-secret',
      register: registration('hold-node'),
      identity,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    })
    for (let i = 0; i < 100 && !tunnels.get('hold-node'); i++) await sleep(15)
    assert.ok(tunnels.get('hold-node'))
  } finally {
    client1?.close()
    client2?.close()
    client3?.close()
    tunnels.close()
    await closeServer(hub)
    await closeServer(node)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Hub proxy Keep-Alive, gzip compression, disconnect abort, 1xx skipping, timeouts, and chunked cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-hub-proxy-resilience-'))
  const identity = generateDeviceKeyPair()
  const largeJsonPayload = JSON.stringify({
    items: Array.from({ length: 60 }, (_, i) => ({ id: i, text: 'metis-wan-compression-payload' })),
  })
  assert.ok(Buffer.byteLength(largeJsonPayload) > 1024)

  let longPollSocketClosed = false
  let resolveLongPollStarted!: () => void
  const longPollStarted = new Promise<void>((resolve) => {
    resolveLongPollStarted = resolve
  })

  const node = createServer((req, res) => {
    if (req.url === '/large-json') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(largeJsonPayload)),
        connection: 'close',
      })
      res.end(largeJsonPayload)
      return
    }
    if (req.url === '/small-json') {
      const small = JSON.stringify({ ok: true })
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(small)),
        connection: 'close',
      })
      res.end(small)
      return
    }
    if (req.url === '/sse') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'close',
      })
      res.end(`data: ${'x'.repeat(2_000)}\n\n`)
      return
    }
    if (req.url === '/pre-encoded') {
      const raw = Buffer.from('already-encoded-'.repeat(100))
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'br',
        'content-length': String(raw.byteLength),
        connection: 'close',
      })
      res.end(raw)
      return
    }
    if (req.url === '/interim-100') {
      req.socket.write(
        'HTTP/1.1 100 Continue\r\n\r\n'
        + 'HTTP/1.0 200 OK\r\n'
        + 'Content-Type: text/plain\r\n'
        + 'Connection: close\r\n\r\n'
        + 'after-100',
      )
      req.socket.end()
      return
    }
    if (req.url === '/long-poll') {
      req.socket.on('close', () => {
        longPollSocketClosed = true
      })
      resolveLongPollStarted()
      // Intentionally hang before writing headers (simulates long-poll wait).
      return
    }
    if (req.url === '/slow-headers') {
      // Never sends headers -> triggers Hub proxyHeaderTimeoutMs -> 504.
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    res.end('ok')
  })
  const nodePort = await listen(node)

  const { server: hub, tunnels } = createHubServer({
    nodeSecret: 'cluster-secret',
    disableAuth: true,
    nodePinsFile: join(dir, 'hub-nodes.json'),
    proxyHeaderTimeoutMs: 400,
    proxyMaxChunkedBodyBytes: 64,
  })
  const hubPort = await listen(hub)

  // Verify reverse-proxy friendly Keep-Alive timeouts on http.Server
  assert.ok(hub.keepAliveTimeout > 65_000, `expected keepAliveTimeout > 65000, got ${hub.keepAliveTimeout}`)
  assert.ok(hub.headersTimeout > hub.keepAliveTimeout)

  let client: NodeTunnelClient | undefined
  try {
    client = startNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${hubPort}`,
      hubToken: 'cluster-secret',
      register: registration('proxy-node'),
      identity,
      localOrigin: () => `http://127.0.0.1:${nodePort}`,
    })
    for (let i = 0; i < 100 && !tunnels.get('proxy-node'); i++) await sleep(15)
    assert.ok(tunnels.get('proxy-node'))

    // 1. Strip upstream `connection: close` -> two HTTP/1.1 requests reuse ONE TCP socket!
    const rawRes = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port: hubPort })
      const chunks: Buffer[] = []
      let seenResponses = 0
      sock.on('connect', () => {
        sock.write(
          `GET /nodes/proxy-node/small-json HTTP/1.1\r\nHost: 127.0.0.1:${hubPort}\r\nConnection: keep-alive\r\n\r\n`,
        )
      })
      sock.on('data', (chunk) => {
        chunks.push(chunk)
        const text = Buffer.concat(chunks).toString('latin1')
        const matches = text.match(/HTTP\/1\.1 200 OK/gu)
        if (matches && matches.length === 1 && seenResponses === 0) {
          seenResponses = 1
          sock.write(
            `GET /nodes/proxy-node/small-json HTTP/1.1\r\nHost: 127.0.0.1:${hubPort}\r\nConnection: close\r\n\r\n`,
          )
        }
      })
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')))
      sock.on('error', reject)
    })
    assert.equal((rawRes.match(/HTTP\/1\.1 200 OK/gu) ?? []).length, 2, 'must reuse single HTTP/1.1 keep-alive socket')
    assert.doesNotMatch(rawRes.split('HTTP/1.1 200 OK')[1] ?? '', /connection:\s*close/iu)

    // Helper using node:http request so we inspect raw wire headers & compressed body
    const rawHttpGet = (path: string, headers: Record<string, string>) =>
      new Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
        (resolve, reject) => {
          const req = httpRequest(
            { host: '127.0.0.1', port: hubPort, path, method: 'GET', headers },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c) => chunks.push(Buffer.from(c)))
              res.on('end', () =>
                resolve({
                  statusCode: res.statusCode ?? 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks),
                }),
              )
            },
          )
          req.on('error', reject)
          req.end()
        },
      )

    // 2. Large JSON with Accept-Encoding: gzip -> compressed transparently
    const gzipRes = await rawHttpGet('/nodes/proxy-node/large-json', { 'accept-encoding': 'gzip' })
    assert.equal(gzipRes.statusCode, 200)
    assert.equal(gzipRes.headers['content-encoding'], 'gzip')
    assert.match(String(gzipRes.headers.vary ?? ''), /Accept-Encoding/iu)
    assert.equal(gzipRes.headers['content-length'], undefined)
    assert.ok(gzipRes.body.byteLength < Buffer.byteLength(largeJsonPayload))
    assert.equal(gunzipSync(gzipRes.body).toString('utf8'), largeJsonPayload)

    // 3. Small JSON (< 1024 bytes) -> NOT gzipped
    const smallRes = await rawHttpGet('/nodes/proxy-node/small-json', { 'accept-encoding': 'gzip' })
    assert.equal(smallRes.statusCode, 200)
    assert.equal(smallRes.headers['content-encoding'], undefined)
    assert.deepEqual(JSON.parse(smallRes.body.toString('utf8')), { ok: true })

    // 4. SSE (text/event-stream) -> NEVER gzipped
    const sseRes = await rawHttpGet('/nodes/proxy-node/sse', { 'accept-encoding': 'gzip' })
    assert.equal(sseRes.statusCode, 200)
    assert.equal(sseRes.headers['content-encoding'], undefined)
    assert.match(sseRes.body.toString('utf8'), /^data: x+/u)

    // 5. Already encoded upstream -> NOT double-compressed
    const preEncodedRes = await rawHttpGet('/nodes/proxy-node/pre-encoded', { 'accept-encoding': 'gzip' })
    assert.equal(preEncodedRes.statusCode, 200)
    assert.equal(preEncodedRes.headers['content-encoding'], 'br')

    // 6. 100 Continue interim head is skipped cleanly
    const interimRes = await rawHttpGet('/nodes/proxy-node/interim-100', {})
    assert.equal(interimRes.statusCode, 200)
    assert.equal(interimRes.body.toString('utf8'), 'after-100')

    // 7. Client disconnect during readHead aborts yamux stream immediately (Long-Poll safety)
    const lpReq = httpRequest({
      host: '127.0.0.1',
      port: hubPort,
      path: '/nodes/proxy-node/long-poll',
      method: 'GET',
    })
    lpReq.on('error', () => {})
    lpReq.end()
    await longPollStarted
    lpReq.destroy()
    for (let i = 0; i < 100 && !longPollSocketClosed; i++) await sleep(10)
    assert.equal(longPollSocketClosed, true, 'aborting client during readHead must propagate to node socket')

    // 8. Header timeout returns 504 Gateway Timeout
    const timeoutRes = await rawHttpGet('/nodes/proxy-node/slow-headers', {})
    assert.equal(timeoutRes.statusCode, 504)
    assert.equal(JSON.parse(timeoutRes.body.toString('utf8')).error, 'upstream-timeout')

    // 9. Oversized chunked request body returns 413 Payload Too Large
    const oversizedChunk = 'a'.repeat(100)
    const capRes = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port: hubPort })
      const chunks: Buffer[] = []
      sock.on('connect', () => {
        sock.write(
          'POST /nodes/proxy-node/upload HTTP/1.1\r\n'
          + `Host: 127.0.0.1:${hubPort}\r\n`
          + 'Transfer-Encoding: chunked\r\n'
          + 'Connection: close\r\n\r\n'
          + `${oversizedChunk.length.toString(16)}\r\n${oversizedChunk}\r\n0\r\n\r\n`,
        )
      })
      sock.on('data', (c) => chunks.push(c))
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')))
      sock.on('error', reject)
    })
    assert.match(capRes, /^HTTP\/1\.1 413/u)
  } finally {
    client?.close()
    tunnels.close()
    await closeServer(hub)
    await closeServer(node)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Hub persists sessionSecret under stateDir with 0600 mode so client cookies survive restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-hub-secret-'))
  try {
    const firstSecret = loadOrCreateHubSessionSecret(dir)
    assert.equal(firstSecret.byteLength, 32)
    const secondSecret = loadOrCreateHubSessionSecret(dir)
    assert.deepEqual(secondSecret, firstSecret)

    const secretPath = join(dir, 'hub', 'session-secret')
    if (process.platform !== 'win32') {
      assert.equal(statSync(secretPath).mode & 0o777, 0o600)
    }

    // End-to-end Hub restart with stateDir: session cookie remains valid!
    const deviceStore = new AuthorizedDeviceStore(join(dir, 'authorized_devices.json'))
    const keys = generateDeviceKeyPair()
    deviceStore.addOrUpdate({
      deviceId: 'laptop-1',
      label: 'Laptop',
      publicKeyPem: keys.publicKeyPem,
      addedAt: Date.now(),
    })

    const hub1 = createHubServer({
      nodeSecret: 'cluster-secret',
      stateDir: dir,
      deviceStore,
    })
    const port = await listen(hub1.server)

    const client = new MetisClientCore({
      hubUrl: `http://127.0.0.1:${port}`,
      device: { deviceId: 'laptop-1', privateKeyPem: keys.privateKeyPem },
    })
    const cookie = await client.loginToHub()
    assert.match(cookie, /^metis-hub-session=v1\./)

    // Restart Hub on the same port and stateDir
    hub1.tunnels.close()
    await closeServer(hub1.server)

    const hub2 = createHubServer({
      nodeSecret: 'cluster-secret',
      stateDir: dir,
      deviceStore,
    })
    await new Promise<void>((resolve) => hub2.server.listen(port, '127.0.0.1', resolve))

    try {
      const nodesRes = await fetch(`http://127.0.0.1:${port}/api/hub/nodes`, {
        headers: { cookie },
      })
      assert.equal(nodesRes.status, 200, 'persisted Hub session secret must keep cookies valid across restarts')
    } finally {
      hub2.tunnels.close()
      await closeServer(hub2.server)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Hub handles malformed percent-encoding without crashing and skips gzip for 206 Partial Content while weakening strong ETag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-hub-hardening-'))
  const identity = generateDeviceKeyPair()
  const nodeBody = 'x'.repeat(2048)
  const mockNode = createServer((req, res) => {
    if (req.url === '/partial') {
      res.writeHead(206, {
        'content-type': 'text/plain; charset=utf-8',
        'content-range': `bytes 0-${nodeBody.length - 1}/${nodeBody.length * 2}`,
        'content-length': String(nodeBody.length),
      })
      res.end(nodeBody)
      return
    }
    if (req.url === '/etag') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        etag: '"abc123"',
        'accept-ranges': 'bytes',
      })
      res.end(JSON.stringify({ payload: nodeBody }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const nodePort = await listen(mockNode)

  const { server: hub, tunnels, registry } = createHubServer({
    nodeSecret: 'cluster-secret',
    stateDir: dir,
    offlineGraceMs: 200,
    reconnectHoldMs: 500,
  })
  const hubPort = await listen(hub)
  const hubBase = `http://127.0.0.1:${hubPort}`

  const tunnelClient = startNodeTunnelClient({
    hubUrl: hubBase,
    hubToken: 'cluster-secret',
    register: registration('hardening-node'),
    identity,
    localOrigin: () => `http://127.0.0.1:${nodePort}`,
  })

  try {
    for (let i = 0; i < 100 && registry.list()[0]?.status !== 'online'; i++) {
      await sleep(20)
    }
    assert.equal(registry.list()[0]?.status, 'online')

    // Malformed percent-encoding in /nodes/<bad>/ must return 404, not crash Hub with URIError.
    const badRes = await fetch(`${hubBase}/nodes/%E0%A4%A/health`)
    assert.equal(badRes.status, 404)

    // 206 Partial Content must NEVER be gzipped.
    const partialRes = await fetch(`${hubBase}/nodes/hardening-node/partial`, {
      headers: { 'accept-encoding': 'gzip' },
    })
    assert.equal(partialRes.status, 206)
    assert.equal(partialRes.headers.get('content-encoding'), null)
    assert.equal(await partialRes.text(), nodeBody)

    // Strong ETag is weakened and Accept-Ranges is stripped when Hub applies gzip.
    const etagRaw = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = httpRequest(
        `${hubBase}/nodes/hardening-node/etag`,
        { headers: { 'accept-encoding': 'gzip' } },
        (res) => {
          res.resume()
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(etagRaw.status, 200)
    assert.equal(etagRaw.headers['content-encoding'], 'gzip')
    assert.equal(etagRaw.headers.etag, 'W/"abc123"')
    assert.equal(etagRaw.headers['accept-ranges'], undefined)
  } finally {
    tunnelClient.close()
    tunnels.close()
    await closeServer(hub)
    await closeServer(mockNode)
    rmSync(dir, { recursive: true, force: true })
  }
})
