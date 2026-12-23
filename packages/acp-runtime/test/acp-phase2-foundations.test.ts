import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_AUTH_STATES,
  AcpClient,
  AcpSupervisor,
  JsonRpcError,
  createCustomAcpDriver,
  normalizeAuthStatusResult,
  normalizeAuthenticateResult,
  normalizeElicitationFormSchema,
  normalizeElicitationRequest,
  normalizeInitializeResult,
  normalizeSessionUpdate,
  resolveTerminalAuthLaunchSpec,
  type AcpAuthStatusResult,
  type AcpAuthStatusUpdateNotification,
  type AcpTransport,
  type ManagedChildProcess,
  type NormalizedSessionEvent,
} from '../src/index.ts'

interface MockAgentPeer {
  readonly transport: AcpTransport
  readonly child: ManagedChildProcess
  readonly received: Record<string, unknown>[]
  readonly killed: { value: boolean }
  send(frame: Record<string, unknown>): void
}

const testSharedSpawnCwdRoot = mkdtempSync(join(tmpdir(), 'metis-acp-phase2-cwd-'))
const testSharedSpawnCwd = join(testSharedSpawnCwdRoot, 'acp-cwd')
after(() => {
  safeRemoveTree(testSharedSpawnCwdRoot)
})

function createMockAgentPeer(
  onMessage: (msg: Record<string, unknown>, peer: MockAgentPeer) => void,
): MockAgentPeer {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  const received: Record<string, unknown>[] = []
  const killed = { value: false }

  const peer: MockAgentPeer = {
    transport: {
      input: agentToClient,
      output: clientToAgent,
      dispose: () => {
        killed.value = true
        agentToClient.end()
        clientToAgent.end()
      },
    },
    child: {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        killed.value = true
        agentToClient.end()
        clientToAgent.end()
        return true
      },
    },
    received,
    killed,
    send: (frame) => {
      agentToClient.write(JSON.stringify(frame) + '\n')
    },
  }

  let buf = ''
  clientToAgent.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) {
        const parsed = JSON.parse(line) as Record<string, unknown>
        received.push(parsed)
        onMessage(parsed, peer)
      }
      idx = buf.indexOf('\n')
    }
  })

  return peer
}

describe('packages/acp-runtime M4 Auth foundation', () => {
  it('normalizes auth/status payloads across states, accounts, tiers, and authMethods', () => {
    assert.deepEqual(ACP_AUTH_STATES, [
      'authenticated',
      'unauthenticated',
      'not_required',
      'unknown',
      'other',
    ])

    const authenticated = normalizeAuthStatusResult(
      {
        state: 'authenticated',
        accounts: [
          {
            id: 'acct-1',
            name: 'Ada Lovelace',
            email: 'ada@example.com',
            tier: 'Ultra',
            active: true,
          },
          {
            email: 'fallback@example.com',
            plan: 'Pro',
            active: false,
          },
        ],
        authMethods: [
          { id: 'oauth', name: 'Browser Login', type: 'agent' },
          { id: 'cli', name: 'CLI Login', type: 'terminal', args: ['login'] },
        ],
      },
      1_700_000_000_000,
    )

    assert.equal(authenticated.supported, true)
    assert.equal(authenticated.state, 'authenticated')
    assert.equal(authenticated.checkedAtMs, 1_700_000_000_000)
    assert.deepEqual(authenticated.accounts, [
      {
        id: 'acct-1',
        label: 'Ada Lovelace',
        email: 'ada@example.com',
        plan: 'Ultra',
        active: true,
      },
      {
        label: 'fallback@example.com',
        email: 'fallback@example.com',
        plan: 'Pro',
        active: false,
      },
    ])
    assert.equal(authenticated.authMethods?.length, 2)

    assert.equal(normalizeAuthStatusResult({ state: 'not_required' }, 10).state, 'not_required')
    assert.equal(normalizeAuthStatusResult({ state: 'logged_out' }, 10).state, 'unauthenticated')
    assert.equal(normalizeAuthStatusResult({ state: 'vendor_pending' }, 10).state, 'other')
    assert.equal(normalizeAuthStatusResult({}, 10).state, 'unknown')
  })

  it('sanitizes verificationUrl in normalizeAuthenticateResult and rejects unsafe schemes & control chars', () => {
    const allowedHttps = normalizeAuthenticateResult(
      {
        ok: true,
        verificationUrl: 'https://accounts.example.com/device?code=1234',
        status: { state: 'authenticated', accounts: [{ email: 'user@example.com' }] },
      },
      42,
    )
    assert.equal(allowedHttps.supported, true)
    assert.equal(allowedHttps.ok, true)
    assert.equal(allowedHttps.verificationUrl, 'https://accounts.example.com/device?code=1234')
    assert.equal(allowedHttps.status?.state, 'authenticated')

    for (const loopbackUrl of [
      'http://localhost:8765/callback',
      'http://127.0.0.1:4321/auth',
      'http://[::1]:9000/login',
    ]) {
      const res = normalizeAuthenticateResult({ url: loopbackUrl }, 42)
      assert.equal(res.verificationUrl, loopbackUrl)
    }

    for (const unsafeUrl of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'http://evil.example.com/oauth',
      'https://accounts.example.com/device\r\nX-Injected: true',
      'https://accounts.example.com/device\u0000bad',
      '\nhttps://accounts.example.com/device',
      'https://accounts.example.com/device\r\n',
      '\thttps://accounts.example.com/device',
    ]) {
      const res = normalizeAuthenticateResult({ verificationUrl: unsafeUrl }, 42)
      assert.equal(res.verificationUrl, undefined, `expected unsafe URL to be rejected: ${unsafeUrl}`)
    }

    // String status & error fields must not falsely report ok: true
    const unauthStatus = normalizeAuthenticateResult({ status: 'unauthenticated' }, 42)
    assert.equal(unauthStatus.ok, false)
    assert.equal(unauthStatus.status?.state, 'unauthenticated')

    const errRes = normalizeAuthenticateResult({ error: 'invalid_grant' }, 42)
    assert.equal(errRes.ok, false)
    assert.equal(errRes.message, 'invalid_grant')
  })

  it('builds sanitized terminal auth launch specs and rejects non-terminal auth methods', () => {
    const spec = resolveTerminalAuthLaunchSpec('agy', ['acp'], {
      id: 'terminal-login',
      name: 'Terminal Login',
      description: 'Interactive CLI sign-in',
      type: 'terminal',
      args: ['login', '--no-browser'],
      env: {
        AGY_AUTH_MODE: 'oauth',
        LD_PRELOAD: '/tmp/evil.so',
        LD_LIBRARY_PATH: '/tmp/evil',
        LD_AUDIT: '/tmp/audit.so',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        DYLD_FRAMEWORK_PATH: '/tmp/evil',
        NODE_OPTIONS: '--require /tmp/evil.js',
        ELECTRON_RUN_AS_NODE: '1',
        PATH: '/tmp/evil-bin',
        BASH_ENV: '/tmp/evil.sh',
        ENV: '/tmp/evil.sh',
        IFS: '/',
        SHELL: '/tmp/evil-sh',
        PYTHONPATH: '/tmp/evil-py',
        '': 'empty-key',
        'BAD-KEY': 'nope',
        NUL_VAL: 'bad\u0000val',
      },
    })

    assert.deepEqual(spec, {
      methodId: 'terminal-login',
      command: 'agy',
      args: ['login', '--no-browser'],
      env: { AGY_AUTH_MODE: 'oauth' },
      description: 'Interactive CLI sign-in',
    })

    // Control characters in driverCommand before trim must be rejected
    assert.throws(
      () =>
        resolveTerminalAuthLaunchSpec('\nagy', ['acp'], {
          id: 'term',
          name: 'CLI Auth',
          type: 'terminal',
        }),
      /valid non-empty driver command/i,
    )
    assert.throws(
      () =>
        resolveTerminalAuthLaunchSpec('agy\r\n', ['acp'], {
          id: 'term',
          name: 'CLI Auth',
          type: 'terminal',
        }),
      /valid non-empty driver command/i,
    )

    const fallbackArgs = resolveTerminalAuthLaunchSpec('my-agent', ['auth', 'login'], {
      id: 'term',
      name: 'CLI Auth',
      type: 'terminal',
    })
    assert.deepEqual(fallbackArgs.args, ['auth', 'login'])
    assert.deepEqual(fallbackArgs.env, {})

    assert.throws(
      () =>
        resolveTerminalAuthLaunchSpec('agy', ['acp'], {
          id: 'agent-oauth',
          name: 'OAuth',
          type: 'agent',
        }),
      /not a terminal auth method/i,
    )
  })

  it('handles v2 auth/status, auth/status_update, auth/login, auth/logout, and terminal-auth guard in AcpClient', async () => {
    let now = 5_000
    const statusUpdates: AcpAuthStatusResult[] = []
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'AuthV2Agent', version: '2.0.0' },
            capabilities: {
              auth: { status: {}, logout: {} },
              session: {},
            },
            authMethods: [
              { id: 'oauth', name: 'OAuth', type: 'agent' },
              { id: 'cli-login', name: 'CLI Login', type: 'terminal', args: ['login'] },
            ],
          },
        })
      } else if (msg.method === 'auth/status') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            state: 'unauthenticated',
            accounts: [],
          },
        })
      } else if (msg.method === 'auth/login') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            ok: true,
            verificationUrl: 'https://auth.example.com/verify',
            status: {
              state: 'authenticated',
              accounts: [{ id: 'u-1', name: 'Dev', email: 'dev@example.com', active: true }],
            },
          },
        })
        p.send({
          jsonrpc: '2.0',
          method: 'auth/status_update',
          params: {
            state: 'authenticated',
            accounts: [{ id: 'u-1', name: 'Dev', email: 'dev@example.com', active: true }],
          },
        })
      } else if (msg.method === 'auth/logout') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    })

    const client = new AcpClient({
      transport: peer.transport,
      now: () => (now += 10),
      onAuthStatusUpdate: (status) => statusUpdates.push(status),
    })

    try {
      await client.initialize({ preferredVersion: 2 })

      const initialStatus = await client.getAuthStatus()
      assert.equal(initialStatus.supported, true)
      assert.equal(initialStatus.state, 'unauthenticated')

      await assert.rejects(
        () => client.authenticate('cli-login'),
        /Terminal auth method .* must be launched via PTY, not JSON-RPC authenticate/i,
      )
      // Case-insensitive and whitespace-padded terminal method IDs must also be blocked
      await assert.rejects(
        () => client.authenticate(' CLI-LOGIN '),
        /Terminal auth method .* must be launched via PTY, not JSON-RPC authenticate/i,
      )
      assert.equal(
        peer.received.some((m) => m.method === 'auth/login' || m.method === 'authenticate'),
        false,
      )

      const authRes = await client.authenticate('oauth')
      assert.equal(authRes.supported, true)
      assert.equal(authRes.ok, true)
      assert.equal(authRes.verificationUrl, 'https://auth.example.com/verify')
      assert.equal(authRes.status?.state, 'authenticated')

      const logoutRes = await client.logout()
      assert.deepEqual(logoutRes, { supported: true, ok: true })

      assert.deepEqual(
        peer.received.map((m) => m.method),
        ['initialize', 'auth/status', 'auth/login', 'auth/logout'],
      )
      assert.equal(statusUpdates.length, 1)
      assert.equal(statusUpdates[0]?.state, 'authenticated')
    } finally {
      client.close()
    }
  })

  it('uses v1 authenticate & logout methods and degrades gracefully on -32601 without poisoning connection', async () => {
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'AuthV1Agent', version: '1.0.0' },
            agentCapabilities: {},
            authMethods: [{ id: 'api-key', name: 'API Key', type: 'agent' }],
          },
        })
      } else if (msg.method === 'auth/status') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found: auth/status' },
        })
      } else if (msg.method === 'authenticate') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'logout') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found: logout' },
        })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-after-32601' } })
      }
    })

    const client = new AcpClient({ transport: peer.transport, now: () => 999 })
    try {
      await client.initialize({ preferredVersion: 1 })

      const status = await client.getAuthStatus()
      assert.deepEqual(status, {
        supported: false,
        state: 'unknown',
        accounts: [],
        checkedAtMs: 999,
      })

      const authRes = await client.authenticate('api-key')
      assert.equal(authRes.supported, true)
      assert.equal(authRes.ok, true)

      const logoutRes = await client.logout()
      assert.deepEqual(logoutRes, { supported: false, ok: false })

      // Connection must remain healthy after -32601 errors.
      const created = await client.createSession({ cwd: '/tmp/repo' })
      assert.equal(created.sessionId, 'sess-after-32601')
      assert.deepEqual(
        peer.received.map((m) => m.method),
        ['initialize', 'auth/status', 'authenticate', 'logout', 'session/new'],
      )
    } finally {
      client.close()
    }
  })

  it('rejects terminal auth discovered lazily via auth/status when initialize omitted authMethods', async () => {
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'LazyAuthAgent', version: '2.0.0' },
            capabilities: { auth: { status: {} }, session: {} },
            authMethods: [],
          },
        })
      } else if (msg.method === 'auth/status') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            state: 'unauthenticated',
            accounts: [],
            authMethods: [{ id: 'tty-login', name: 'TTY Login', type: 'TERMINAL', args: ['login'] }],
          },
        })
      }
    })

    const client = new AcpClient({ transport: peer.transport, now: () => 1_000 })
    try {
      await client.initialize({ preferredVersion: 2 })
      assert.equal(client.authMethods.length, 0)

      await assert.rejects(
        () => client.authenticate('TTY-LOGIN'),
        /Terminal auth method .* must be launched via PTY, not JSON-RPC authenticate/i,
      )
      assert.equal(
        peer.received.some((m) => m.method === 'auth/login' || m.method === 'authenticate'),
        false,
      )
      assert.equal(client.authMethods.length, 1)
    } finally {
      client.close()
    }
  })

  it('cleans up temporary supervisor auth connections on throw and does not hijack custom-env/sandboxed connections', async () => {
    const peers: MockAgentPeer[] = []
    let failNextAuthStatus = false
    const driver = createCustomAcpDriver({
      id: 'auth-cleanup-driver',
      displayName: 'Auth Cleanup Driver',
      command: 'auth-cleanup-agent',
      args: ['acp'],
    })

    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      now: () => 50_000,
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'AuthCleanupAgent', version: '2.0.0' },
                capabilities: { auth: { status: {} }, session: {} },
                authMethods: [{ id: 'cli-login', name: 'CLI', type: 'terminal', args: ['login'] }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-sandboxed' } })
          } else if (msg.method === 'auth/status') {
            if (failNextAuthStatus) {
              p.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Internal failure' } })
              return
            }
            p.send({ jsonrpc: '2.0', id: msg.id, result: { state: 'authenticated', accounts: [] } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        peers.push(peer)
        return peer.child
      },
    })

    try {
      // 1. Terminal auth rejection on temporary connection must tear down subprocess cleanly.
      await assert.rejects(() => supervisor.authenticate(driver, 'cli-login'), /must be launched via PTY/i)
      assert.equal(peers.length, 1)
      assert.equal(peers[0]!.killed.value, true)
      assert.equal(supervisor.activeConnectionCount, 0)

      // 2. RPC error on temporary connection must also tear down subprocess cleanly.
      failNextAuthStatus = true
      await assert.rejects(() => supervisor.getAuthStatus(driver), /Internal failure/i)
      assert.equal(peers.length, 2)
      assert.equal(peers[1]!.killed.value, true)
      assert.equal(supervisor.activeConnectionCount, 0)

      // 3. Sandboxed/custom-env session must NOT be hijacked by default getAuthStatus(driver).
      failNextAuthStatus = false
      await supervisor.openSession('sandboxed-sess', driver, {
        cwd: '/tmp/ws',
        env: { CUSTOM_PROFILE: 'isolated' },
      })
      assert.equal(peers.length, 3)

      const status = await supervisor.getAuthStatus(driver)
      assert.equal(status.state, 'authenticated')
      assert.equal(peers.length, 4)
      assert.equal(peers[3]!.killed.value, true)
      assert.equal(peers[2]!.killed.value, false)
    } finally {
      await supervisor.dispose()
    }
  })

  it('forwards auth/status_update in AcpSupervisor and reuses live or tears down temporary connections', async () => {
    const peers: MockAgentPeer[] = []
    const authUpdates: AcpAuthStatusUpdateNotification[] = []
    const driver = createCustomAcpDriver({
      id: 'auth-driver',
      displayName: 'Auth Driver',
      command: 'auth-agent',
      args: ['acp'],
    })

    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      now: () => 12_345,
      onAuthStatusUpdate: (update) => authUpdates.push(update),
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'AuthDriver', version: '2.0.0' },
                capabilities: { auth: { status: {}, logout: {} }, session: {} },
                authMethods: [{ id: 'oauth', name: 'OAuth', type: 'agent' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-auth-1' } })
          } else if (msg.method === 'auth/status') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { state: 'authenticated', accounts: [{ email: 'team@example.com' }] },
            })
          } else if (msg.method === 'auth/login') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })
            p.send({
              jsonrpc: '2.0',
              method: 'auth/status_update',
              params: { state: 'authenticated', accounts: [{ email: 'team@example.com' }] },
            })
          } else if (msg.method === 'auth/logout') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        peers.push(peer)
        return peer.child
      },
    })

    try {
      // 1. No active session -> acquires temporary connection and cleanly closes it afterward.
      const tempStatus = await supervisor.getAuthStatus(driver)
      assert.equal(tempStatus.supported, true)
      assert.equal(tempStatus.state, 'authenticated')
      assert.equal(peers.length, 1)
      assert.equal(peers[0]!.killed.value, true)
      assert.equal(supervisor.activeConnectionCount, 0)

      // 2. Active session open -> reuses the live connection without spawning another process.
      await supervisor.openSession('session-live', driver, { cwd: '/tmp/workspace' })
      assert.equal(peers.length, 2)
      assert.equal(supervisor.activeConnectionCount, 1)

      const authRes = await supervisor.authenticate(driver, 'oauth')
      assert.equal(authRes.ok, true)
      const logoutRes = await supervisor.logout(driver)
      assert.equal(logoutRes.ok, true)

      assert.equal(peers.length, 2)
      assert.equal(peers[1]!.killed.value, false)
      assert.equal(authUpdates.length, 1)
      assert.equal(authUpdates[0]?.driverId, 'auth-driver')
      assert.equal(authUpdates[0]?.status.state, 'authenticated')
    } finally {
      await supervisor.dispose()
    }
  })
})

describe('packages/acp-runtime M5 Fork / Rewind / Cursor foundation', () => {
  it('parses supportsRewind, supportsCursorFork, and rewindsFiles capabilities and normalizes cursor_update', () => {
    const v2 = normalizeInitializeResult({
      protocolVersion: 2,
      info: { name: 'CursorAgent', version: '2.4.0' },
      capabilities: {
        session: {
          fork: { cursor: {} },
          rewind: { rewindsFiles: true },
        },
      },
    })
    assert.equal(v2.capabilities.supportsFork, true)
    assert.equal(v2.capabilities.supportsCursorFork, true)
    assert.equal(v2.capabilities.supportsRewind, true)
    assert.equal(v2.capabilities.rewindsFiles, true)

    const v1Cursors = normalizeInitializeResult({
      protocolVersion: 1,
      agentInfo: { name: 'V1CursorAgent' },
      agentCapabilities: {
        sessionCapabilities: {
          fork: {},
          cursors: {},
          rewind: { files: false },
        },
      },
    })
    assert.equal(v1Cursors.capabilities.supportsCursorFork, true)
    assert.equal(v1Cursors.capabilities.supportsRewind, true)
    assert.equal(v1Cursors.capabilities.rewindsFiles, false)

    const without = normalizeInitializeResult({
      protocolVersion: 2,
      capabilities: { session: {} },
    })
    assert.equal(without.capabilities.supportsCursorFork, false)
    assert.equal(without.capabilities.supportsRewind, false)
    assert.equal(without.capabilities.rewindsFiles, undefined)

    // Cursors advertised without fork capability must NOT report supportsCursorFork: true
    const cursorsWithoutFork = normalizeInitializeResult({
      protocolVersion: 2,
      capabilities: { session: { cursors: {}, rewind: {} } },
    })
    assert.equal(cursorsWithoutFork.capabilities.supportsFork, false)
    assert.equal(cursorsWithoutFork.capabilities.supportsCursorFork, false)
    assert.equal(cursorsWithoutFork.capabilities.supportsRewind, true)

    const cursorEvents = normalizeSessionUpdate('sess-1', {
      sessionUpdate: 'cursor_update',
      cursorId: 'cur-003',
      messageId: 'msg-009',
      turnIndex: 3,
    })
    assert.deepEqual(cursorEvents, [
      {
        kind: 'cursor_update',
        sessionId: 'sess-1',
        cursorId: 'cur-003',
        messageId: 'msg-009',
        turnIndex: 3,
      },
    ])

    const nestedCursorEvents = normalizeSessionUpdate('sess-2', {
      type: 'cursor_update',
      cursor: { id: 'cur-nested', message_id: 'msg-nested', turn_index: 1 },
    })
    assert.deepEqual(nestedCursorEvents, [
      {
        kind: 'cursor_update',
        sessionId: 'sess-2',
        cursorId: 'cur-nested',
        messageId: 'msg-nested',
        turnIndex: 1,
      },
    ])
  })

  it('supports AcpClient.forkSession (backward-compatible & full params) and AcpClient.rewindSession + -32601 fallback', async () => {
    const receivedEvents: NormalizedSessionEvent[] = []
    let failUnsupported = false
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'ForkRewindAgent', version: '2.1.0' },
            capabilities: {
              session: {
                fork: { cursor: {} },
                rewind: { rewindsFiles: true },
              },
            },
          },
        })
      } else if (msg.method === 'session/fork') {
        if (failUnsupported) {
          p.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
          return
        }
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-forked-1',
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'gemini-4-pro',
                options: [{ value: 'gemini-4-pro', name: 'Gemini 4 Pro' }],
              },
            ],
            modes: {
              currentModeId: 'code',
              availableModes: [{ id: 'code', name: 'Code' }],
            },
            availableCommands: [{ name: 'plan', description: 'Create a plan' }],
          },
        })
      } else if (msg.method === 'session/rewind') {
        if (failUnsupported) {
          p.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
          return
        }
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            ok: true,
            cursorId: 'cur-001',
            rewindsFiles: true,
            configOptions: [
              { id: 'auto_approve', name: 'Auto Approve', type: 'boolean', currentValue: false },
            ],
          },
        })
      }
    })

    const client = new AcpClient({
      transport: peer.transport,
      onEvent: (ev) => receivedEvents.push(ev),
    })

    try {
      await client.initialize({ preferredVersion: 2 })

      // Backward-compatible 1-arg forkSession
      const simpleFork = await client.forkSession('sess-root')
      assert.equal(simpleFork.supported, true)
      assert.equal(simpleFork.sessionId, 'sess-forked-1')

      // Full params forkSession
      const fullFork = await client.forkSession('sess-root', {
        cursorId: 'cur-002',
        cwd: '/tmp/worktree',
        additionalDirectories: ['/tmp/shared'],
        mcpServers: [
          { name: 'fs', command: 'npx', args: ['mcp-fs'], env: [{ name: 'DEBUG', value: '1' }] },
          { transport: 'http', name: 'docs', url: 'https://docs.example.com/mcp' },
        ],
      })
      assert.equal(fullFork.supported, true)
      assert.equal(fullFork.sessionId, 'sess-forked-1')
      assert.equal(fullFork.configOptions?.length, 1)
      assert.equal(fullFork.modes?.currentModeId, 'code')
      assert.equal(fullFork.availableCommands?.[0]?.name, 'plan')

      const fullForkReq = peer.received.filter((m) => m.method === 'session/fork')[1]
      assert.deepEqual(fullForkReq?.params, {
        sessionId: 'sess-root',
        cursorId: 'cur-002',
        cwd: '/tmp/worktree',
        additionalDirectories: ['/tmp/shared'],
        mcpServers: [
          { type: 'stdio', name: 'fs', command: 'npx', args: ['mcp-fs'], env: [{ name: 'DEBUG', value: '1' }] },
          { type: 'http', name: 'docs', url: 'https://docs.example.com/mcp', headers: [] },
        ],
      })

      const rewindRes = await client.rewindSession('sess-root', {
        cursorId: 'cur-001',
        messageId: 'msg-004',
      })
      assert.equal(rewindRes.supported, true)
      assert.equal(rewindRes.ok, true)
      assert.equal(rewindRes.cursorId, 'cur-001')
      assert.equal(rewindRes.rewindsFiles, true)
      assert.equal(rewindRes.configOptions?.[0]?.currentValue, false)

      const rewindReq = peer.received.find((m) => m.method === 'session/rewind')
      assert.deepEqual(rewindReq?.params, {
        sessionId: 'sess-root',
        cursorId: 'cur-001',
        messageId: 'msg-004',
      })

      // -32601 graceful fallback
      failUnsupported = true
      assert.deepEqual(await client.forkSession('sess-root'), { supported: false })
      assert.deepEqual(await client.rewindSession('sess-root', { cursorId: 'cur-001' }), {
        supported: false,
        ok: false,
      })
      assert.equal(receivedEvents.length, 0)
    } finally {
      client.close()
    }
  })

  it('validates MCP budget in AcpSupervisor.forkSession, registers newSessionKey on shared drivers, guards isolated drivers, and routes rewindSession', async () => {
    const peers: MockAgentPeer[] = []
    let now = 1_000
    const sharedDriver = createCustomAcpDriver({
      id: 'fork-driver',
      displayName: 'Fork Driver',
      command: 'fork-agent',
      args: ['acp'],
      maxMcpSchemaBytes: 1_024,
      supportsSharedProcess: true,
    })
    const isolatedDriver = createCustomAcpDriver({
      id: 'isolated-fork-driver',
      displayName: 'Isolated Fork Driver',
      command: 'iso-fork-agent',
      args: ['acp'],
    })

    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      now: () => (now += 100),
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'ForkDriver', version: '2.0.0' },
                capabilities: {
                  session: { fork: { cursor: {} }, rewind: {} },
                },
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-root' } })
          } else if (msg.method === 'session/fork') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-fork-1' } })
          } else if (msg.method === 'session/rewind') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, cursorId: 'cur-10' } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        peers.push(peer)
        return peer.child
      },
    })

    try {
      await supervisor.openSession('key-root', sharedDriver, { cwd: '/tmp/root' })

      // Exceeding maxMcpSchemaBytes must fail locally before sending session/fork over RPC.
      await assert.rejects(
        () =>
          supervisor.forkSession('key-root', {
            cursorId: 'cur-10',
            mcpServers: [{ name: 'huge', command: 'node', estimatedSchemaBytes: 4_096 }],
          }),
        (err: unknown) => err instanceof JsonRpcError && err.code === -32602,
      )
      assert.equal(peers[0]!.received.some((m) => m.method === 'session/fork'), false)

      // Valid fork with newSessionKey registers the forked session on the shared connection.
      const forked = await supervisor.forkSession('key-root', {
        cursorId: 'cur-10',
        cwd: '/tmp/forked',
        newSessionKey: 'key-forked',
        mcpServers: [{ name: 'small', command: 'node', estimatedSchemaBytes: 512 }],
      })
      assert.equal(forked.supported, true)
      assert.equal(forked.sessionId, 'drv-fork-1')
      assert.equal(forked.session?.sessionKey, 'key-forked')
      assert.equal(forked.session?.cwd, '/tmp/forked')
      assert.equal(supervisor.getSession('key-forked')?.sessionId, 'drv-fork-1')

      // Closing root keeps forked session alive on the shared connection; closing forked tears it down.
      await supervisor.closeSession('key-root')
      assert.equal(peers[0]!.killed.value, false)

      // Rewind works on the newly registered forked session key too.
      const rewound = await supervisor.rewindSession('key-forked', { cursorId: 'cur-10' })
      assert.deepEqual(rewound, { supported: true, ok: true, cursorId: 'cur-10' })

      await supervisor.closeSession('key-forked')
      assert.equal(peers[0]!.killed.value, true)

      // Isolated (non-shared) driver: inline newSessionKey registration MUST be rejected before RPC,
      // while omitting newSessionKey succeeds so callers can open the forked sessionId via resumeSession.
      await supervisor.openSession('iso-root', isolatedDriver, { cwd: '/tmp/iso-root' })
      await assert.rejects(
        () =>
          supervisor.forkSession('iso-root', {
            cursorId: 'cur-10',
            newSessionKey: 'iso-forked',
          }),
        (err: unknown) => err instanceof JsonRpcError && err.code === -32602,
      )
      assert.equal(peers[1]!.received.some((m) => m.method === 'session/fork'), false)

      const isoFork = await supervisor.forkSession('iso-root', { cursorId: 'cur-10' })
      assert.equal(isoFork.supported, true)
      assert.equal(isoFork.sessionId, 'drv-fork-1')
      assert.equal(isoFork.session, undefined)
      assert.equal(supervisor.getSession('iso-forked'), undefined)
    } finally {
      await supervisor.dispose()
    }
  })

  it('normalizes JSON Schema oneOf, anyOf, items.anyOf, and items.oneOf titled enums in elicitation forms', () => {
    const req = normalizeElicitationRequest({
      elicitationId: 'elicit-titled-1',
      sessionId: 'sess-1',
      mode: 'form',
      title: 'Deployment Options',
      message: 'Pick cluster and addons',
      requestedSchema: {
        type: 'object',
        properties: {
          region: {
            title: 'Region',
            oneOf: [
              { const: 'us-east', title: 'US East', description: 'Virginia' },
              { const: 'eu-west', title: 'EU West' },
            ],
          },
          tier: {
            type: 'string',
            title: 'Tier',
            anyOf: [
              { const: 'std', title: 'Standard' },
              { const: 'pro', description: 'Production SLA' },
            ],
          },
          mixedUnion: {
            type: 'string',
            title: 'Fallback Text',
            anyOf: [{ type: 'string' }, { type: 'null' }],
          },
          addons: {
            type: 'array',
            title: 'Addons',
            items: {
              anyOf: [
                { const: 'metrics', title: 'Metrics' },
                { const: 'tracing', title: 'Distributed Tracing' },
              ],
            },
          },
          plugins: {
            title: 'Plugins',
            items: {
              oneOf: [
                { const: 'auth', title: 'Auth Plugin' },
                { const: 'cache', title: 'Cache Plugin' },
              ],
            },
          },
        },
        required: ['region', 'addons'],
      },
    })

    assert.equal(req.mode, 'form')
    assert.deepEqual(req.schema?.properties.region, {
      type: 'string',
      title: 'Region',
      enum: ['us-east', 'eu-west'],
      enumNames: ['US East', 'EU West'],
    })
    assert.deepEqual(req.schema?.properties.tier, {
      type: 'string',
      title: 'Tier',
      enum: ['std', 'pro'],
      enumNames: ['Standard', 'Production SLA'],
    })
    assert.deepEqual(req.schema?.properties.mixedUnion, {
      type: 'string',
      title: 'Fallback Text',
    })
    assert.deepEqual(req.schema?.properties.addons, {
      type: 'array',
      title: 'Addons',
      items: {
        type: 'string',
        enum: ['metrics', 'tracing'],
        enumNames: ['Metrics', 'Distributed Tracing'],
      },
    })
    assert.deepEqual(req.schema?.properties.plugins, {
      type: 'array',
      title: 'Plugins',
      items: {
        type: 'string',
        enum: ['auth', 'cache'],
        enumNames: ['Auth Plugin', 'Cache Plugin'],
      },
    })

    const standalone = normalizeElicitationFormSchema({
      type: 'object',
      properties: {
        plain: {
          oneOf: [{ const: 'a' }, { const: 'b' }],
        },
      },
    })
    assert.deepEqual(standalone?.properties.plain, {
      type: 'string',
      enum: ['a', 'b'],
    })
  })
})
