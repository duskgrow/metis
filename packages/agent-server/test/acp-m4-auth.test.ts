import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostAuthTerminalResponse,
  type HostEngineAuthStatusResponse,
  type HostEngineAuthenticateResponse,
  type HostEngineLogoutResponse,
  type HostEnginesListResponse,
  type HostSessionEventsResponse,
  type HostSessionsListResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import {
  AuthTerminalManager,
  type AuthTerminalProcess,
  type AuthTerminalSpawnRequest,
  type AuthTerminalTimerHandle,
} from '../src/auth-terminal-manager.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
} from '../src/host-runtime.ts'

interface FakeTerminalChildController {
  readonly child: AuthTerminalProcess
  readonly spawnReq: AuthTerminalSpawnRequest
  readonly stdinChunks: string[]
  readonly killSignals: Array<NodeJS.Signals | number | undefined>
  emitStdout(text: string): void
  emitStderr(text: string): void
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void
  emitError(err: Error): void
}

function createFakeTerminalChild(spawnReq: AuthTerminalSpawnRequest): FakeTerminalChildController {
  const emitter = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdinChunks: string[] = []
  const killSignals: Array<NodeJS.Signals | number | undefined> = []

  stdin.on('data', (chunk: Buffer) => {
    stdinChunks.push(chunk.toString('utf8'))
  })

  const child: AuthTerminalProcess = {
    stdin,
    stdout,
    stderr,
    kill: (signal?: NodeJS.Signals | number) => {
      killSignals.push(signal)
      return true
    },
    on: (event: string, listener: (...args: any[]) => void) => {
      emitter.on(event, listener)
      return child
    },
  }

  return {
    child,
    spawnReq,
    stdinChunks,
    killSignals,
    emitStdout(text: string) {
      stdout.write(text)
    },
    emitStderr(text: string) {
      stderr.write(text)
    },
    emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
      emitter.emit('exit', code, signal)
      stdout.end()
      stderr.end()
      emitter.emit('close', code, signal)
    },
    emitError(err: Error) {
      emitter.emit('error', err)
    },
  }
}

interface FakeTimerScheduler {
  readonly timers: Array<{ readonly id: number; readonly delayMs: number; readonly cb: () => void; cleared: boolean }>
  setTimeoutFn(cb: () => void, delayMs: number): AuthTerminalTimerHandle
  clearTimeoutFn(handle: AuthTerminalTimerHandle): void
  runAllMatching(delayMs?: number): void
}

function createFakeTimerScheduler(): FakeTimerScheduler {
  let nextId = 1
  const timers: FakeTimerScheduler['timers'] = []
  return {
    timers,
    setTimeoutFn(cb, delayMs) {
      const id = nextId++
      timers.push({ id, delayMs, cb, cleared: false })
      return id as unknown as AuthTerminalTimerHandle
    },
    clearTimeoutFn(handle) {
      const id = handle as unknown as number
      const entry = timers.find((t) => t.id === id)
      if (entry) entry.cleared = true
    },
    runAllMatching(delayMs?: number) {
      for (const entry of [...timers]) {
        if (entry.cleared) continue
        if (delayMs !== undefined && entry.delayMs !== delayMs) continue
        entry.cleared = true
        entry.cb()
      }
    },
  }
}

interface MockAcpController {
  readonly child: ManagedChildProcess
  send(frame: Record<string, unknown>): void
}

interface MockAcpAuthOptions {
  readonly authMethods?: readonly Record<string, unknown>[]
  readonly authStatusHandler?: () => Record<string, unknown> | { readonly error: { readonly code: number; readonly message: string } }
  readonly authenticateHandler?: (
    params: Record<string, unknown>,
  ) => Record<string, unknown> | { readonly error: { readonly code: number; readonly message: string } }
  readonly logoutHandler?: () => Record<string, unknown> | { readonly error: { readonly code: number; readonly message: string } }
  readonly holdPrompt?: boolean
  readonly onSessionPrompt?: (ctrl: MockAcpController, id: unknown, sessionId: string) => void
}

function createMockAcpAuthChild(options: MockAcpAuthOptions = {}): MockAcpController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0

  const send = (frame: Record<string, unknown>): void => {
    if (!agentToClient.destroyed) {
      agentToClient.write(JSON.stringify(frame) + '\n')
    }
  }

  const child: ManagedChildProcess = {
    stdin: clientToAgent,
    stdout: agentToClient,
    kill: () => {
      clientToAgent.end()
      agentToClient.end()
      return true
    },
  }

  const ctrl: MockAcpController = { child, send }

  let buf = ''
  clientToAgent.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) {
        idx = buf.indexOf('\n')
        continue
      }
      const msg = JSON.parse(line) as Record<string, unknown>
      const method = msg.method
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'Mock M4 Engine', version: '2.4.0' },
            capabilities: {
              promptCapabilities: { image: true },
              mcpCapabilities: { stdio: true, http: true },
              auth: { status: true, logout: true },
              session: {
                list: {},
                resume: {},
                close: {},
                fork: { cursor: true },
                rewind: { rewindsFiles: true },
                options: {},
                additionalDirectories: true,
              },
            },
            authMethods: options.authMethods ?? [
              {
                id: 'oauth-agent',
                name: 'OAuth Login',
                description: 'Sign in with OAuth',
                type: 'agent',
                env: { SECRET_API_TOKEN: 'super-secret-agent-token' },
              },
              {
                id: 'cli-terminal',
                name: 'Terminal Login',
                description: 'Run interactive CLI login',
                type: 'terminal',
                args: ['login', '--device'],
                env: {
                  METIS_SAFE_FLAG: '1',
                  LD_PRELOAD: '/tmp/evil.so',
                  NODE_OPTIONS: '--require=/tmp/hijack.js',
                  TOP_SECRET_CRED: 'must-never-leak-in-http',
                },
              },
            ],
          },
        })
      } else if (method === 'auth/status') {
        const res = options.authStatusHandler
          ? options.authStatusHandler()
          : {
              state: 'authenticated',
              accounts: [{ id: 'acct-1', label: 'Ada Lovelace', email: 'ada@example.com', plan: 'Pro', active: true }],
            }
        if ('error' in res && res.error) {
          send({ jsonrpc: '2.0', id: msg.id, error: res.error })
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: res })
        }
      } else if (method === 'auth/login' || method === 'authenticate') {
        const params = (msg.params as Record<string, unknown> | undefined) ?? {}
        const res = options.authenticateHandler
          ? options.authenticateHandler(params)
          : {
              ok: true,
              status: {
                state: 'authenticated',
                accounts: [{ id: 'acct-1', label: 'Ada Lovelace', active: true }],
              },
            }
        if ('error' in res && res.error) {
          send({ jsonrpc: '2.0', id: msg.id, error: res.error })
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: res })
        }
      } else if (method === 'auth/logout' || method === 'logout') {
        const res = options.logoutHandler ? options.logoutHandler() : { ok: true }
        if ('error' in res && res.error) {
          send({ jsonrpc: '2.0', id: msg.id, error: res.error })
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: res })
        }
      } else if (method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `mock-m4-session-${++sessionSeq}`,
            configOptions: [],
            availableCommands: [],
          },
        })
      } else if (method === 'session/prompt') {
        const params = (msg.params as Record<string, unknown> | undefined) ?? {}
        const sessionId = String(params.sessionId ?? '')
        if (options.onSessionPrompt) {
          options.onSessionPrompt(ctrl, msg.id, sessionId)
        } else if (!options.holdPrompt) {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      } else if (method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
      idx = buf.indexOf('\n')
    }
  })

  return ctrl
}

function makeTempWorkspace(): { readonly dir: string; readonly configFile: string; readonly cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), 'metis-m4-auth-'))
  const cwd = join(dir, 'repo')
  mkdirSync(cwd, { recursive: true })
  return { dir, configFile: join(dir, 'acp-engines.json'), cwd }
}

describe('Phase 2 M4 Layer 2: capabilities, engine auth & controlled auth terminal', () => {
  it('plumbs full ACP capabilities to engines/sessions/events and never leaks authMethods[].env', async () => {
    const { dir, configFile, cwd } = makeTempWorkspace()
    const service = new MetisAcpService({
      configFile,
      now: () => 1_700_000_000_000,
      resolveUserShellPath: async () => undefined,
      execCommand: async (command, args) => {
        if (command === 'which' || command === 'where') {
          return { ok: true, stdout: `/usr/local/bin/${args[0]}\n`, stderr: '' }
        }
        if (args[0] === '--version') {
          return { ok: true, stdout: `${command} 1.5.30`, stderr: '' }
        }
        if (args[0] === 'usage') {
          return {
            ok: true,
            stdout: JSON.stringify({
              groups: [
                {
                  id: 'primary',
                  name: 'Primary',
                  buckets: [{ id: 'five_hour', name: '5h', remaining_percent: 80 }],
                },
              ],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'models') {
          return { ok: true, stdout: 'gemini-4-high\tGemini 4 (High)\n', stderr: '' }
        }
        return { ok: true, stdout: '', stderr: '' }
      },
      spawnImpl: () => createMockAcpAuthChild().child,
    })

    const hostRuntime = new MetisHostRuntime([
      createAcpEngineRuntime(service),
      createDshEngineRuntime({}),
    ])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      const summary = await service.connectEngine('agy')
      assert.equal(summary.status, 'ready')
      // Verify authMethods on AcpEngineSummary strip raw env secrets
      assert.ok(summary.authMethods && summary.authMethods.length === 2)
      assert.equal(JSON.stringify(summary).includes('super-secret-agent-token'), false)
      assert.equal(JSON.stringify(summary).includes('must-never-leak-in-http'), false)
      assert.equal(JSON.stringify(summary).includes('LD_PRELOAD'), false)

      // Fetch GET /api/metis/runtime/auth/status?engineId=acp:agy&refresh=1
      const authStatusRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=acp:agy&refresh=1`),
      )
      assert.equal(authStatusRes.status, 200)
      assert.equal(authStatusRes.headers.get('cache-control'), 'no-store')
      const authStatusText = await authStatusRes.text()
      assert.equal(authStatusText.includes('super-secret-agent-token'), false)
      assert.equal(authStatusText.includes('must-never-leak-in-http'), false)
      const authStatusPayload = JSON.parse(authStatusText) as HostEngineAuthStatusResponse
      assert.equal(authStatusPayload.status.engineId, 'acp:agy')
      assert.equal(authStatusPayload.status.supported, true)
      assert.equal(authStatusPayload.status.state, 'authenticated')
      assert.equal(authStatusPayload.status.accounts[0]?.email, 'ada@example.com')

      // Fetch GET /api/metis/runtime/engines -> capabilities & authStatus forwarded
      const enginesRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engines}`),
      )
      assert.equal(enginesRes.status, 200)
      const enginesText = await enginesRes.text()
      assert.equal(enginesText.includes('must-never-leak-in-http'), false)
      const enginesPayload = JSON.parse(enginesText) as HostEnginesListResponse
      const agyEngine = enginesPayload.engines.find((e) => e.engineId === 'acp:agy')
      assert.ok(agyEngine)
      assert.equal(agyEngine.capabilities.supportsFork, true)
      assert.equal(agyEngine.capabilities.supportsRewind, true)
      assert.equal(agyEngine.capabilities.supportsCursorFork, true)
      assert.equal(agyEngine.capabilities.rewindsFiles, true)
      assert.equal(agyEngine.capabilities.supportsAuthStatus, true)
      assert.equal(agyEngine.capabilities.supportsLogout, true)
      assert.equal(agyEngine.capabilities.supportsSessionOptions, true)
      assert.equal(agyEngine.capabilities.supportsAdditionalDirectories, true)
      assert.equal(agyEngine.capabilities.supportsStdioMcp, true)
      assert.equal(agyEngine.capabilities.supportsHttpMcp, true)
      assert.equal(agyEngine.authStatus?.state, 'authenticated')

      // Create session -> capabilities plumbed to HostSessionSummary & HostSessionEventsResponse
      const created = await service.createSession({ driverId: 'agy', cwd })
      const sessionsRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`),
      )
      const sessionsPayload = (await sessionsRes.json()) as HostSessionsListResponse
      const sessionSummary = sessionsPayload.sessions.find((s) => s.sessionId === created.sessionId)
      assert.ok(sessionSummary)
      assert.equal(sessionSummary.capabilities.supportsFork, true)
      assert.equal(sessionSummary.capabilities.supportsRewind, true)
      assert.equal(sessionSummary.capabilities.supportsCursorFork, true)
      assert.equal(sessionSummary.capabilities.rewindsFiles, true)
      assert.equal(sessionSummary.capabilities.supportsAuthStatus, true)
      assert.equal(sessionSummary.capabilities.supportsLogout, true)
      assert.equal(sessionSummary.capabilities.supportsSessionOptions, true)
      assert.equal(sessionSummary.capabilities.supportsAdditionalDirectories, true)
      assert.equal(sessionSummary.capabilities.supportsStdioMcp, true)
      assert.equal(sessionSummary.capabilities.supportsHttpMcp, true)

      const eventsRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(created.sessionId)}`,
        ),
      )
      const eventsPayload = (await eventsRes.json()) as HostSessionEventsResponse
      assert.equal(eventsPayload.capabilities?.supportsFork, true)
      assert.equal(eventsPayload.capabilities?.supportsRewind, true)
      assert.equal(eventsPayload.engine?.capabilities?.supportsLogout, true)
      assert.equal(eventsPayload.engine?.authStatus?.state, 'authenticated')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('enforces zero-spawn for disabled engines, cached status reads, prefix normalization, and auth/status_update push', async () => {
    const { dir, configFile, cwd } = makeTempWorkspace()
    let spawnCount = 0
    let authStatusCalls = 0
    let activeCtrl: MockAcpController | undefined
    let quotaProbeCount = 0

    const service = new MetisAcpService({
      configFile,
      now: () => 1_700_000_010_000,
      resolveUserShellPath: async () => undefined,
      execCommand: async (command, args) => {
        if (command === 'which' || command === 'where') {
          return { ok: true, stdout: `/usr/local/bin/${args[0]}\n`, stderr: '' }
        }
        if (args[0] === '--version') return { ok: true, stdout: `${command} 1.5.30`, stderr: '' }
        if (args[0] === 'usage') {
          quotaProbeCount += 1
          return {
            ok: true,
            stdout: JSON.stringify({
              groups: [{ id: 'g', name: 'G', buckets: [{ id: 'b', remaining_percent: 75 }] }],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'models') return { ok: true, stdout: 'gemini-4-high\tGemini 4 (High)\n', stderr: '' }
        return { ok: true, stdout: '', stderr: '' }
      },
      spawnImpl: () => {
        spawnCount += 1
        activeCtrl = createMockAcpAuthChild({
          authStatusHandler: () => {
            authStatusCalls += 1
            return {
              state: authStatusCalls === 1 ? 'unauthenticated' : 'authenticated',
              accounts: authStatusCalls === 1 ? [] : [{ label: 'Refreshed User', active: true }],
            }
          },
        })
        return activeCtrl.child
      },
    })

    const hostRuntime = new MetisHostRuntime([
      createAcpEngineRuntime(service),
      createDshEngineRuntime({}),
    ])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // Disabled engine (agy not yet enabled) -> GET status (even with refresh=1) must NEVER spawn!
      const disabledStatusRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=agy&refresh=1`),
      )
      assert.equal(disabledStatusRes.status, 200)
      assert.equal(disabledStatusRes.headers.get('cache-control'), 'no-store')
      const disabledPayload = (await disabledStatusRes.json()) as HostEngineAuthStatusResponse
      assert.equal(disabledPayload.status.engineId, 'acp:agy')
      assert.equal(disabledPayload.status.state, 'unknown')
      assert.equal(spawnCount, 0)

      // Disabled engine login must also refuse to spawn (409 ENGINE_DISABLED)
      const disabledLoginRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'agy', methodId: 'oauth-agent' }),
        }),
      )
      assert.equal(disabledLoginRes.status, 409)
      assert.equal(spawnCount, 0)

      // Built-in dsh returns not_required without colliding with ACP
      const dshRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=dsh`),
      )
      assert.equal(dshRes.status, 200)
      const dshPayload = (await dshRes.json()) as HostEngineAuthStatusResponse
      assert.equal(dshPayload.status.engineId, 'dsh')
      assert.equal(dshPayload.status.state, 'not_required')

      // Enable agy via connectEngine, then verify cached vs refresh=1 and prefix normalization (agy vs acp:agy)
      await service.connectEngine('agy')
      const quotaAfterConnect = quotaProbeCount

      // First status call (uncached) probes live using bare prefix "agy"
      const firstStatus = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=agy`),
        )
      ).json()) as HostEngineAuthStatusResponse
      assert.equal(firstStatus.status.engineId, 'acp:agy')
      assert.equal(firstStatus.status.state, 'unauthenticated')
      assert.equal(authStatusCalls, 1)

      // Second status call without refresh returns cached without hitting agent again
      const cachedStatus = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=acp:agy`),
        )
      ).json()) as HostEngineAuthStatusResponse
      assert.equal(cachedStatus.status.state, 'unauthenticated')
      assert.equal(authStatusCalls, 1)

      // Open a live session so the shared connection stays open and receives push notifications
      await service.createSession({ driverId: 'agy', cwd })
      assert.ok(activeCtrl)
      const revBeforePush = service.getQuotaRevision()
      activeCtrl.send({
        jsonrpc: '2.0',
        method: 'auth/status_update',
        params: {
          state: 'authenticated',
          accounts: [{ id: 'push-1', label: 'Push Account', active: true }],
        },
      })
      // Allow stream microtask to process notification
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(service.getQuotaRevision() > revBeforePush)

      const pushedStatus = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=acp:agy`),
        )
      ).json()) as HostEngineAuthStatusResponse
      assert.equal(pushedStatus.status.state, 'authenticated')
      assert.equal(pushedStatus.status.accounts[0]?.label, 'Push Account')
      assert.ok(quotaProbeCount >= quotaAfterConnect)

      // Explicit refresh=1 forces live query
      const refreshed = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthStatus}?engineId=agy&refresh=1`),
        )
      ).json()) as HostEngineAuthStatusResponse
      assert.equal(refreshed.status.accounts[0]?.label, 'Refreshed User')
      assert.equal(authStatusCalls, 2)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('handles agent authenticate: success, verificationUrl sanitization, and -32601 graceful fallback', async () => {
    const { dir, configFile } = makeTempWorkspace()
    let authResponse: Record<string, unknown> = {
      ok: true,
      verificationUrl: 'https://accounts.example.com/device?code=ABCD-1234',
      status: { state: 'authenticated', accounts: [{ label: 'Grace Hopper', active: true }] },
    }

    const service = new MetisAcpService({
      configFile,
      now: () => 1_700_000_020_000,
      resolveUserShellPath: async () => undefined,
      execCommand: async (command, args) => {
        if (command === 'which' || command === 'where') {
          return { ok: true, stdout: `/usr/local/bin/${args[0]}\n`, stderr: '' }
        }
        if (args[0] === '--version') return { ok: true, stdout: `${command} 1.5.30`, stderr: '' }
        if (args[0] === 'usage') return { ok: true, stdout: JSON.stringify({ groups: [] }), stderr: '' }
        if (args[0] === 'models') return { ok: true, stdout: 'm1\tModel 1\n', stderr: '' }
        return { ok: true, stdout: '', stderr: '' }
      },
      spawnImpl: () =>
        createMockAcpAuthChild({
          authenticateHandler: () => authResponse,
        }).child,
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      await service.connectEngine('agy')

      // 1. Safe https verificationUrl passes through
      const safeRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'agy', methodId: 'oauth-agent' }),
        }),
      )
      assert.equal(safeRes.status, 200)
      assert.equal(safeRes.headers.get('cache-control'), 'no-store')
      const safePayload = (await safeRes.json()) as HostEngineAuthenticateResponse
      assert.equal(safePayload.ok, true)
      assert.equal(safePayload.supported, true)
      assert.equal(safePayload.mode, 'agent')
      assert.equal(safePayload.verificationUrl, 'https://accounts.example.com/device?code=ABCD-1234')
      assert.equal(safePayload.status?.state, 'authenticated')

      // 2. Loopback http://localhost verificationUrl is allowed cleanly
      authResponse = {
        ok: true,
        verificationUrl: 'http://localhost:8765/oauth/callback?code=123',
      }
      const loopbackPayload = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'acp:agy', methodId: 'oauth-agent' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      assert.equal(loopbackPayload.verificationUrl, 'http://localhost:8765/oauth/callback?code=123')

      // 3. javascript: URL is stripped
      authResponse = {
        ok: true,
        verificationUrl: 'javascript:alert(1)',
        message: 'Open browser to verify',
      }
      const jsPayload = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'acp:agy', methodId: 'oauth-agent' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      assert.equal(jsPayload.ok, true)
      assert.equal(jsPayload.verificationUrl, undefined)

      // 3. Remote http:// URL is stripped
      authResponse = {
        ok: true,
        verificationUrl: 'http://evil.example/steal-token',
      }
      const httpEvilPayload = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'acp:agy', methodId: 'oauth-agent' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      assert.equal(httpEvilPayload.verificationUrl, undefined)

      // 4. -32601 graceful unsupported fallback
      authResponse = {
        error: { code: -32601, message: 'Method not found' },
      }
      const unsupportedRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'acp:agy', methodId: 'oauth-agent' }),
        }),
      )
      assert.equal(unsupportedRes.status, 200)
      const unsupportedPayload = (await unsupportedRes.json()) as HostEngineAuthenticateResponse
      assert.equal(unsupportedPayload.ok, false)
      assert.equal(unsupportedPayload.supported, false)
      assert.equal(unsupportedPayload.mode, 'agent')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('runs full controlled auth terminal lifecycle: spawn, poll afterSeq delta, stdin write, truncation cap, cancel, timeout, and exit-0 refresh', async () => {
    const { dir, configFile } = makeTempWorkspace()
    const scheduler = createFakeTimerScheduler()
    const spawnedTerminals: FakeTerminalChildController[] = []
    let nowMs = 1_700_000_100_000
    let authStatusState: 'unauthenticated' | 'authenticated' = 'unauthenticated'
    let quotaProbeCount = 0

    const authTerminalManager = new AuthTerminalManager({
      now: () => (nowMs += 100),
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      maxOutputBytes: 128,
      maxDurationMs: 30_000,
      sigkillGraceMs: 1_000,
      spawnProcess: (req) => {
        const fake = createFakeTerminalChild(req)
        spawnedTerminals.push(fake)
        return fake.child
      },
    })

    const service = new MetisAcpService({
      configFile,
      now: () => nowMs,
      authTerminalManager,
      resolveUserShellPath: async () => undefined,
      execCommand: async (command, args) => {
        if (command === 'which' || command === 'where') {
          return { ok: true, stdout: `/usr/local/bin/${args[0]}\n`, stderr: '' }
        }
        if (args[0] === '--version') return { ok: true, stdout: `${command} 1.5.30`, stderr: '' }
        if (args[0] === 'usage') {
          quotaProbeCount += 1
          return {
            ok: true,
            stdout: JSON.stringify({
              groups: [{ id: 'p', name: 'Plan', buckets: [{ id: '5h', remaining_percent: 95 }] }],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'models') return { ok: true, stdout: 'm1\tModel 1\n', stderr: '' }
        return { ok: true, stdout: '', stderr: '' }
      },
      spawnImpl: () =>
        createMockAcpAuthChild({
          authStatusHandler: () => ({
            state: authStatusState,
            accounts:
              authStatusState === 'authenticated'
                ? [{ id: 'term-u1', label: 'Terminal User', active: true }]
                : [],
          }),
        }).child,
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      await service.connectEngine('agy')
      const quotaBeforeLogin = quotaProbeCount

      // Start terminal login
      const startRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'agy', methodId: 'cli-terminal' }),
        }),
      )
      assert.equal(startRes.status, 200)
      assert.equal(startRes.headers.get('cache-control'), 'no-store')
      const startText = await startRes.text()
      assert.equal(startText.includes('must-never-leak-in-http'), false)
      const startPayload = JSON.parse(startText) as HostEngineAuthenticateResponse
      assert.equal(startPayload.ok, true)
      assert.equal(startPayload.mode, 'terminal')
      assert.ok(startPayload.terminalSession)
      const loginSessionId = startPayload.terminalSession.loginSessionId
      assert.equal(startPayload.terminalSession.state, 'running')
      assert.equal(startPayload.terminalSession.engineId, 'acp:agy')

      // Verify spawn args & env filtering (execution hijack env blocked, safe env preserved)
      assert.equal(spawnedTerminals.length, 1)
      const term1 = spawnedTerminals[0]!
      assert.deepEqual(term1.spawnReq.args, ['login', '--device'])
      assert.equal(term1.spawnReq.env?.METIS_SAFE_FLAG, '1')
      assert.equal(term1.spawnReq.env?.LD_PRELOAD, undefined)
      assert.equal(term1.spawnReq.env?.NODE_OPTIONS, undefined)

      // Emit stdout & stderr chunks (including a NUL byte which must be stripped)
      term1.emitStdout('Visit https://login.example.com/device\u0000\n')
      term1.emitStderr('Enter code: WXYZ-9999\n')

      // Poll full buffer (no afterSeq)
      const poll1 = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(loginSessionId)}`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(poll1.terminalSession.output, 'Visit https://login.example.com/device\nEnter code: WXYZ-9999\n')
      assert.equal(poll1.terminalSession.outputSeq, 2)

      // Poll with matching afterSeq -> empty incremental delta
      const poll2 = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(loginSessionId)}&afterSeq=2`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(poll2.terminalSession.output, '')
      assert.equal(poll2.terminalSession.outputSeq, 2)

      // Write stdin via POST /api/metis/runtime/auth/terminal
      const writeRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ loginSessionId, input: 'my-secret-otp\n' }),
        }),
      )
      assert.equal(writeRes.status, 200)
      assert.deepEqual(term1.stdinChunks, ['my-secret-otp\n'])

      // Oversized stdin (> 4096 chars) is rejected with 400
      const tooBigWrite = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ loginSessionId, input: 'x'.repeat(4097) }),
        }),
      )
      assert.equal(tooBigWrite.status, 400)

      // Exceed output cap (128 bytes) -> truncated: true, UTF-8 safe, fallback when afterSeq < droppedUpToSeq
      term1.emitStdout('中文测试'.repeat(20) + 'END_MARKER')
      const pollAfterOverflow = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(loginSessionId)}&afterSeq=1`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(pollAfterOverflow.terminalSession.truncated, true)
      assert.ok(Buffer.byteLength(pollAfterOverflow.terminalSession.output, 'utf8') <= 128)
      assert.ok(pollAfterOverflow.terminalSession.output.endsWith('END_MARKER'))
      assert.equal(pollAfterOverflow.terminalSession.output.includes('\uFFFD'), false)

      // Subsequent contiguous delta after an earlier overflow must NOT set truncated=true
      // (otherwise clients would mistake the small delta for a full retained-window reset!)
      term1.emitStdout('\nDONE_DELTA')
      const pollDeltaAfterOverflow = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(loginSessionId)}&afterSeq=${pollAfterOverflow.terminalSession.outputSeq}`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(pollDeltaAfterOverflow.terminalSession.output, '\nDONE_DELTA')
      assert.equal(pollDeltaAfterOverflow.terminalSession.truncated, undefined)

      // Child exits with 0 -> triggers authStatus + quota refresh, attached to poll response!
      authStatusState = 'authenticated'
      term1.emitExit(0)
      const pollExited = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(loginSessionId)}&afterSeq=${pollDeltaAfterOverflow.terminalSession.outputSeq}`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(pollExited.terminalSession.state, 'exited')
      assert.equal(pollExited.terminalSession.exitCode, 0)
      assert.equal(pollExited.authStatus?.state, 'authenticated')
      assert.equal(pollExited.authStatus?.accounts[0]?.label, 'Terminal User')
      assert.ok(quotaProbeCount > quotaBeforeLogin)

      // Writing to exited terminal rejects with 409
      const writeAfterExit = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ loginSessionId, input: '\n' }),
        }),
      )
      assert.equal(writeAfterExit.status, 409)

      // Start a second terminal session and test explicit DELETE cancel (SIGTERM + fallback SIGKILL)
      const start2 = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'acp:agy', methodId: 'cli-terminal' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      const session2Id = start2.terminalSession!.loginSessionId
      const term2 = spawnedTerminals[1]!

      const cancelRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(session2Id)}`,
          { method: 'DELETE' },
        ),
      )
      assert.equal(cancelRes.status, 200)
      const cancelPayload = (await cancelRes.json()) as HostAuthTerminalResponse
      assert.equal(cancelPayload.terminalSession.state, 'cancelled')
      assert.deepEqual(term2.killSignals, ['SIGTERM'])
      scheduler.runAllMatching(1_000)
      assert.deepEqual(term2.killSignals, ['SIGTERM', 'SIGKILL'])

      // Start a third terminal session and test timeout auto-cancel
      const start3 = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'acp:agy', methodId: 'cli-terminal' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      const session3Id = start3.terminalSession!.loginSessionId
      const term3 = spawnedTerminals[2]!

      scheduler.runAllMatching(30_000)
      const pollTimedOut = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(session3Id)}`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(pollTimedOut.terminalSession.state, 'cancelled')
      assert.match(pollTimedOut.terminalSession.errorMessage ?? '', /timed out/i)
      assert.equal(term3.killSignals[0], 'SIGTERM')

      // Duplicate active login for same engineId cancels the previous running session cleanly
      const dup1 = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'acp:agy', methodId: 'cli-terminal' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      const dup1Id = dup1.terminalSession!.loginSessionId
      const dupTerm1 = spawnedTerminals[3]!

      const dup2 = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthenticate}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ engineId: 'agy', methodId: 'cli-terminal' }),
          }),
        )
      ).json()) as HostEngineAuthenticateResponse
      const dup2Id = dup2.terminalSession!.loginSessionId
      assert.notEqual(dup1Id, dup2Id)
      assert.equal(dupTerm1.killSignals[0], 'SIGTERM')
      const pollDup1 = (await (
        await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}?loginSessionId=${encodeURIComponent(dup1Id)}`,
          ),
        )
      ).json()) as HostAuthTerminalResponse
      assert.equal(pollDup1.terminalSession.state, 'cancelled')

      // DELETE with JSON body cancels dup2 cleanly
      const cancelJsonRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineAuthTerminal}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ loginSessionId: dup2Id }),
        }),
      )
      assert.equal(cancelJsonRes.status, 200)
      const cancelJsonPayload = (await cancelJsonRes.json()) as HostAuthTerminalResponse
      assert.equal(cancelJsonPayload.terminalSession.state, 'cancelled')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('guards logout with 409 ENGINE_BUSY when active session is running and clears auth/quota when idle', async () => {
    const { dir, configFile, cwd } = makeTempWorkspace()
    let pendingPromptResolve: (() => void) | undefined
    let promptReceivedResolve: (() => void) | undefined
    const promptReceived = new Promise<void>((resolve) => {
      promptReceivedResolve = resolve
    })
    let logoutCalls = 0

    const service = new MetisAcpService({
      configFile,
      now: () => 1_700_000_200_000,
      resolveUserShellPath: async () => undefined,
      execCommand: async (command, args) => {
        if (command === 'which' || command === 'where') {
          return { ok: true, stdout: `/usr/local/bin/${args[0]}\n`, stderr: '' }
        }
        if (args[0] === '--version') return { ok: true, stdout: `${command} 1.5.30`, stderr: '' }
        if (args[0] === 'usage') {
          return {
            ok: true,
            stdout: JSON.stringify({
              groups: [{ id: 'p', name: 'Plan', buckets: [{ id: '5h', remaining_percent: 60 }] }],
            }),
            stderr: '',
          }
        }
        if (args[0] === 'models') return { ok: true, stdout: 'm1\tModel 1\n', stderr: '' }
        return { ok: true, stdout: '', stderr: '' }
      },
      spawnImpl: () =>
        createMockAcpAuthChild({
          logoutHandler: () => {
            logoutCalls += 1
            return { ok: true }
          },
          onSessionPrompt: (ctrl, id, sessionId) => {
            pendingPromptResolve = () => {
              ctrl.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
              ctrl.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
                },
              })
            }
            promptReceivedResolve?.()
          },
        }).child,
    })

    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      await service.connectEngine('agy')
      assert.equal(service.listCachedQuotas().length, 1)

      const session = await service.createSession({ driverId: 'agy', cwd })
      await service.startPromptAsync({ sessionId: session.sessionId, text: 'Hold this turn' })
      await promptReceived

      // While prompt is active -> logout MUST return 409 ENGINE_BUSY
      const busyRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineLogout}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'agy' }),
        }),
      )
      assert.equal(busyRes.status, 409)
      assert.equal(busyRes.headers.get('cache-control'), 'no-store')
      const busyBody = (await busyRes.json()) as { ok: false; code: string }
      assert.equal(busyBody.code, 'ENGINE_BUSY')
      assert.equal(logoutCalls, 0)

      // Finish the active prompt
      assert.ok(pendingPromptResolve)
      pendingPromptResolve()
      await new Promise((r) => setTimeout(r, 20))

      // Now idle -> logout succeeds using acp:agy prefix, clears authStatus and stale quota!
      const logoutRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engineLogout}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'acp:agy' }),
        }),
      )
      assert.equal(logoutRes.status, 200)
      assert.equal(logoutRes.headers.get('cache-control'), 'no-store')
      const logoutPayload = (await logoutRes.json()) as HostEngineLogoutResponse
      assert.equal(logoutPayload.ok, true)
      assert.equal(logoutPayload.supported, true)
      assert.equal(logoutPayload.status?.state, 'unauthenticated')
      assert.deepEqual(logoutPayload.status?.accounts, [])
      assert.equal(logoutCalls, 1)

      // Stale cached quota must be cleared
      assert.equal(service.listCachedQuotas().length, 0)
      const engines = await service.listEngines({ probe: false })
      const agy = engines.find((e) => e.id === 'agy')
      assert.equal(agy?.quota, undefined)
      assert.equal(agy?.authStatus?.state, 'unauthenticated')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('handles AuthTerminalManager concurrent poll at exit 0 (single onLoginSuccess) and cancel racing exit 0', async () => {
    const spawned: FakeTerminalChildController[] = []
    const scheduler = createFakeTimerScheduler()
    const manager = new AuthTerminalManager({
      now: () => 1_700_000_300_000,
      setTimeoutFn: (cb, ms) => scheduler.setTimeoutFn(cb, ms),
      clearTimeoutFn: (h) => scheduler.clearTimeoutFn(h),
      spawnProcess: (req) => {
        const fake = createFakeTerminalChild(req)
        spawned.push(fake)
        return fake.child
      },
    })

    try {
      // 1. Concurrent poll() calls at exit 0 invoke onLoginSuccess exactly once
      let loginSuccessCalls = 0
      let resolveHook: (() => void) | undefined
      const snap1 = manager.start(
        'acp:agy',
        { methodId: 'cli', command: 'agy', args: ['login'], env: {} },
        {
          onLoginSuccess: async () => {
            loginSuccessCalls += 1
            await new Promise<void>((resolve) => {
              resolveHook = resolve
            })
            return {
              engineId: 'acp:agy',
              supported: true,
              state: 'authenticated',
              accounts: [{ label: 'Race User', active: true }],
              authMethods: [],
              checkedAtMs: 1_700_000_300_100,
            }
          },
        },
      )
      const child1 = spawned[0]!
      child1.emitExit(0)
      const p1 = manager.poll(snap1.loginSessionId, 0)
      const p2 = manager.poll(snap1.loginSessionId, 0)
      await new Promise((r) => setTimeout(r, 5))
      assert.ok(resolveHook)
      resolveHook()
      const [res1, res2] = await Promise.all([p1, p2])
      assert.equal(loginSuccessCalls, 1)
      assert.equal(res1.authStatus?.state, 'authenticated')
      assert.equal(res2.authStatus?.state, 'authenticated')

      // 2. cancel() before exit 0 keeps state='cancelled' and never fires onLoginSuccess
      let cancelledHookCalls = 0
      const snap2 = manager.start(
        'acp:claude',
        { methodId: 'cli', command: 'claude', args: ['login'], env: {} },
        {
          onLoginSuccess: async () => {
            cancelledHookCalls += 1
            return undefined
          },
        },
      )
      const child2 = spawned[1]!
      const cancelRes = manager.cancel(snap2.loginSessionId)
      assert.equal(cancelRes.terminalSession.state, 'cancelled')
      child2.emitExit(0)
      const afterRace = await manager.poll(snap2.loginSessionId)
      assert.equal(afterRace.terminalSession.state, 'cancelled')
      assert.equal(cancelledHookCalls, 0)
      assert.equal(afterRace.authStatus, undefined)
    } finally {
      manager.dispose()
    }
  })
})
