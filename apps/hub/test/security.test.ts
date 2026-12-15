import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { startNodeTunnelClient } from '@metis/agent-server'
import { createHubServer, isLoopbackHost } from '../dist/server.js'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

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

test('tunnel handshake rejects a wrong node secret and registers nothing', async () => {
  const { server, registry, tunnels } = createHubServer({
    host: '127.0.0.1',
    nodeSecret: 'cluster-secret',
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`

  const badClient = startNodeTunnelClient({
    hubUrl: base,
    hubToken: 'wrong-secret',
    register: {
      nodeId: 'evil-node',
      name: 'Evil',
      platform: 'linux',
      arch: 'x64',
      dshVersion: '0.2.2-rc.5',
      metisVersion: '0.1.0',
      tags: [],
    },
    localOrigin: () => 'http://127.0.0.1:1',
  })

  try {
    await sleep(400)
    assert.deepEqual(registry.list(), [])
  } finally {
    badClient.close()
    tunnels.close()
    server.close()
  }
})
