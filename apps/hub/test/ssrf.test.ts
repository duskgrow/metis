import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { createHubServer, isLoopbackHost, validateUpstreamUrl } from '../dist/server.js'

test('isLoopbackHost distinguishes loopback interfaces from externally reachable bindings', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.0.1.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('LOCALHOST'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true)

  assert.equal(isLoopbackHost('0.0.0.0'), false)
  assert.equal(isLoopbackHost('::'), false)
  assert.equal(isLoopbackHost('192.168.1.50'), false)
  assert.equal(isLoopbackHost('10.0.0.2'), false)
  assert.equal(isLoopbackHost('hub.example.com'), false)
  assert.equal(isLoopbackHost(''), false)
})

test('validateUpstreamUrl rejects invalid URLs, non-http/https schemes, and cloud metadata SSRF targets', () => {
  assert.equal(validateUpstreamUrl('http://127.0.0.1:4790').ok, true)
  assert.equal(validateUpstreamUrl('https://node-1.internal:8443/').ok, true)

  const rejected = [
    '',
    'not-a-url',
    'file:///etc/passwd',
    'ftp://10.0.0.5:21',
    'gopher://127.0.0.1:6379/_INFO',
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.170.2/v2/credentials',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[fe80::1]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog/computeMetadata/v1/',
  ]
  for (const candidate of rejected) {
    const result = validateUpstreamUrl(candidate)
    assert.equal(result.ok, false, `expected ${JSON.stringify(candidate)} to be rejected`)
  }
})

test('createHubServer fails closed when binding non-loopback without nodeSecret unless disableAuth is set', () => {
  assert.throws(
    () => createHubServer({ host: '0.0.0.0' }),
    /non-loopback host "0\.0\.0\.0" without a node secret/u,
  )
  assert.throws(
    () => createHubServer({ host: '192.168.1.10', nodeSecret: '   ' }),
    /METIS_HUB_TOKEN/u,
  )

  // Allowed when nodeSecret is provided
  const withSecret = createHubServer({ host: '0.0.0.0', nodeSecret: 'cluster-secret' })
  withSecret.server.close()

  // Allowed when disableAuth escape hatch is explicitly set
  const withDisableAuth = createHubServer({ host: '0.0.0.0', disableAuth: true })
  withDisableAuth.server.close()

  // Allowed on loopback without nodeSecret
  const loopback = createHubServer({ host: '127.0.0.1' })
  loopback.server.close()
})

test('POST /api/hub/nodes/heartbeat rejects cloud metadata SSRF upstreamUrl with 400', async () => {
  const { server, registry } = createHubServer({
    host: '127.0.0.1',
    nodeSecret: 'cluster-secret',
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`

  try {
    for (const ssrfUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
    ]) {
      const res = await fetch(`${base}/api/hub/nodes/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer cluster-secret',
        },
        body: JSON.stringify({
          nodeId: 'evil-node',
          name: 'Evil',
          platform: 'linux',
          arch: 'x64',
          dshVersion: '0.2.2-rc.5',
          metisVersion: '0.1.0',
          upstreamUrl: ssrfUrl,
          tags: [],
        }),
      })
      assert.equal(res.status, 400, `expected 400 for ${ssrfUrl}`)
      const body = (await res.json()) as { ok: boolean; error: string }
      assert.equal(body.ok, false)
      assert.equal(body.error, 'invalid-upstream-url')
    }
    assert.deepEqual(registry.list(), [])
  } finally {
    server.close()
  }
})
