import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { AcpMcpServerSpec, ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostCreateSessionResponse,
  type HostEngineMcpDefaultsResponse,
  type HostEnginesListResponse,
  type HostMcpCatalogResponse,
  type HostSessionsListResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createHostRuntimeFetchHandler,
} from '../src/host-runtime.ts'
import {
  createHostMcpCatalogProvider,
  type HostMcpCatalogProvider,
  type HostMcpContextLike,
} from '../src/mcp-catalog.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'

interface MockAcpController {
  readonly child: ManagedChildProcess
  readonly requests: Array<{ readonly method: string; readonly params: Record<string, unknown> }>
}

interface MockAcpOptions {
  readonly capabilities?: Record<string, unknown>
  readonly failResume?: boolean
  readonly protocolVersion?: 1 | 2
  readonly supportsResume?: boolean
}

const NOOP_EXEC = async (): Promise<{
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}> => ({ ok: false, stdout: '', stderr: '' })

const NOOP_SHELL_PATH = async (): Promise<string | undefined> => undefined

function createMockAcpChild(options: MockAcpOptions = {}): MockAcpController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  const requests: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  let sessionSeq = 0

  const send = (frame: Record<string, unknown>): void => {
    if (!agentToClient.destroyed) {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }
  }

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
      const msg = JSON.parse(line) as {
        id?: unknown
        method?: string
        params?: Record<string, unknown>
      }
      if (!msg.method) {
        idx = buf.indexOf('\n')
        continue
      }
      const params = msg.params ?? {}
      requests.push({ method: msg.method, params })

      if (msg.method === 'initialize') {
        const supportsResume = options.supportsResume !== false
        const protocolVersion = options.protocolVersion ?? 2
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            agentInfo: { name: 'MockM6Agent', version: `${protocolVersion}.0.0` },
            agentCapabilities: {
              mcpCapabilities: {
                stdio: true,
                http: true,
              },
              sessionCapabilities: {
                ...(supportsResume ? { resume: {} } : {}),
                additionalDirectories: {},
              },
              ...(options.capabilities ?? {}),
            },
          },
        })
      } else if (msg.method === 'session/new') {
        sessionSeq += 1
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `drv-m6-${sessionSeq}`,
            configOptions: [],
            availableCommands: [],
          },
        })
      } else if (msg.method === 'session/resume') {
        if (options.failResume) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: 'session expired on agent' },
          })
        } else {
          const requestedId =
            typeof params.sessionId === 'string' ? params.sessionId : `drv-resumed-${++sessionSeq}`
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: requestedId,
              configOptions: [],
              availableCommands: [],
            },
          })
        }
      } else if (msg.method === 'session/prompt') {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : `drv-m6-${sessionSeq}`
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'ok' },
            },
          },
        })
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { messageId: `msg-m6-${sessionSeq}` },
        })
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'end_turn',
            },
          },
        })
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        })
      }
      idx = buf.indexOf('\n')
    }
  })

  return {
    child: {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        if (!clientToAgent.destroyed) clientToAgent.end()
        if (!agentToClient.destroyed) agentToClient.end()
        return true
      },
    },
    requests,
  }
}

function createFixtureDirs(): {
  readonly root: string
  readonly configFile: string
  readonly sessionsDir: string
  readonly cwd: string
  readonly extraDirA: string
  readonly extraDirB: string
} {
  const root = mkdtempSync(join(tmpdir(), 'metis-m6-mcp-dirs-'))
  const configFile = join(root, 'acp-engines.json')
  const sessionsDir = join(root, 'acp-sessions')
  const cwd = join(root, 'repo-main')
  const extraDirA = join(root, 'repo-extra-a')
  const extraDirB = join(root, 'repo-extra-b')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(extraDirA, { recursive: true })
  mkdirSync(extraDirB, { recursive: true })
  return { root, configFile, sessionsDir, cwd, extraDirA, extraDirB }
}

describe('Phase 2 — M6 Layer 2: Host MCP catalog, budgets, session dirs & respawn fidelity', () => {
  it('GET /api/metis/runtime/mcp returns sanitized summaries with real schema bytes, never leaks secrets, and sets Cache-Control: no-store', async () => {
    const dirs = createFixtureDirs()
    const secretEnvValue = 'fixture-env-secret-token-999'
    const secretHeaderValue = 'Bearer super-secret-jwt-888'

    const mockCtx: HostMcpContextLike = {
      mcpManager: {
        config: {
          servers: {
            get: () => ({
              fs: {
                transport: 'stdio',
                command: '/usr/local/bin/mcp-fs',
                args: ['--root', dirs.cwd],
                env: { MCP_API_KEY: secretEnvValue },
                enabled: true,
              },
              docs: {
                transport: 'streamable-http',
                url: 'https://internal.mcp.local/v1/mcp',
                headers: { Authorization: secretHeaderValue },
                enabled: true,
              },
              offline: {
                transport: 'stdio',
                command: '/usr/local/bin/mcp-offline',
                args: [],
                env: { OFFLINE_TOKEN: 'offline-secret-777' },
                enabled: false,
              },
            }),
          },
        },
        list: () => [
          {
            name: 'fs',
            configured: true,
            status: { state: 'connected', toolCount: 2, connectedAt: 1_700_000_000_000 },
          },
          {
            name: 'docs',
            configured: true,
            status: { state: 'failed', reason: 'gave-up', lastError: 'connection refused' },
          },
          {
            name: 'offline',
            configured: true,
            status: { state: 'disabled' },
          },
        ],
      },
      tools: {
        schemas: () => [
          {
            name: 'mcp__fs__read_file',
            description: 'Read a file from workspace',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
          {
            name: 'mcp__fs__list_dir',
            description: 'List directory entries',
            inputSchema: { type: 'object', properties: { dir: { type: 'string' } } },
          },
        ],
      },
    }

    const provider = createHostMcpCatalogProvider(mockCtx)
    const eventBus = new SessionEventBus()
    const acpService = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      eventBus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
    })
    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acpService)], {
      eventBus,
      mcpCatalogProvider: provider,
    })
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      const res = await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.mcpCatalog}`))
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'no-store')

      const rawText = await res.text()
      // Security invariant: raw secrets, commands, args, env, headers, urls MUST NEVER appear
      assert.equal(rawText.includes(secretEnvValue), false)
      assert.equal(rawText.includes(secretHeaderValue), false)
      assert.equal(rawText.includes('offline-secret-777'), false)
      assert.equal(rawText.includes('/usr/local/bin/mcp-fs'), false)
      assert.equal(rawText.includes('https://internal.mcp.local'), false)
      assert.equal(rawText.includes('MCP_API_KEY'), false)
      assert.equal(rawText.includes('Authorization'), false)

      const payload = JSON.parse(rawText) as HostMcpCatalogResponse
      assert.equal(payload.servers.length, 3)

      const fsServer = payload.servers.find((s) => s.name === 'fs')
      assert.ok(fsServer)
      assert.equal(fsServer.transport, 'stdio')
      assert.equal(fsServer.enabled, true)
      assert.equal(fsServer.status, 'connected')
      assert.equal(fsServer.toolsCount, 2)
      assert.ok(
        typeof fsServer.estimatedSchemaBytes === 'number' && fsServer.estimatedSchemaBytes > 0,
        'fs estimatedSchemaBytes should be computed from real tool schemas',
      )
      assert.deepEqual(Object.keys(fsServer).sort(), [
        'enabled',
        'estimatedSchemaBytes',
        'name',
        'status',
        'toolsCount',
        'transport',
      ])

      const docsServer = payload.servers.find((s) => s.name === 'docs')
      assert.ok(docsServer)
      assert.equal(docsServer.transport, 'http')
      assert.equal(docsServer.enabled, true)
      assert.equal(docsServer.status, 'failed')
      assert.equal(docsServer.errorMessage, 'connection refused')
      // Unknown tool schema size MUST be omitted (undefined), NEVER fabricated as 0
      assert.equal(docsServer.estimatedSchemaBytes, undefined)

      const offlineServer = payload.servers.find((s) => s.name === 'offline')
      assert.ok(offlineServer)
      assert.equal(offlineServer.enabled, false)
      assert.equal(offlineServer.status, 'disabled')
      assert.equal(offlineServer.estimatedSchemaBytes, undefined)

      // Engine budgets exposed under canonical acp:<driverId> keys
      assert.ok(payload.engines['acp:agy'])
      assert.equal(payload.engines['acp:agy'].maxMcpSchemaBytes, 12_288)
      assert.deepEqual(payload.engines['acp:agy'].defaultServerNames, [])

      // GET /api/metis/runtime/engines also forwards maxMcpSchemaBytes & defaultMcpServerNames
      const enginesRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engines}`),
      )
      assert.equal(enginesRes.status, 200)
      const enginesJson = (await enginesRes.json()) as HostEnginesListResponse
      const agy = enginesJson.engines.find((e) => e.engineId === 'acp:agy')
      assert.ok(agy)
      assert.equal(agy.maxMcpSchemaBytes, 12_288)
      assert.deepEqual(agy.defaultMcpServerNames, [])

      // Host-local spec resolver returns real secrets strictly in memory,
      // and gracefully skips disabled (`offline`) & deleted (`missing-server`) servers
      const specs = await provider.resolveServerSpecs(['fs', 'docs', 'offline', 'missing-server'])
      assert.equal(specs.length, 2)
      assert.equal(specs[0]?.transport, 'stdio')
      if (specs[0]?.transport !== 'http') {
        assert.equal(specs[0]?.command, '/usr/local/bin/mcp-fs')
        assert.deepEqual(specs[0]?.env, [{ name: 'MCP_API_KEY', value: secretEnvValue }])
      }
      assert.equal(specs[1]?.transport, 'http')
      if (specs[1]?.transport === 'http') {
        assert.equal(specs[1]?.url, 'https://internal.mcp.local/v1/mcp')
        assert.deepEqual(specs[1]?.headers, [{ name: 'Authorization', value: secretHeaderValue }])
      }
    } finally {
      await acpService.dispose()
      eventBus.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('POST /api/metis/runtime/mcp saves engine defaults, persists across reload, and rejects over-budget selections without saving', async () => {
    const dirs = createFixtureDirs()
    const provider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          { name: 'fs', transport: 'stdio', enabled: true, estimatedSchemaBytes: 4_000 },
          { name: 'git', transport: 'stdio', enabled: true, estimatedSchemaBytes: 5_000 },
          { name: 'huge', transport: 'http', enabled: true, estimatedSchemaBytes: 10_000 },
        ]
      },
      async resolveServerSpecs() {
        return []
      },
    }

    const eventBus = new SessionEventBus()
    const acpService = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      eventBus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
    })
    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acpService)], {
      eventBus,
      mcpCatalogProvider: provider,
    })
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // Save valid selection (9000 <= 12288) with duplicates & whitespace
      const saveRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.mcpCatalog}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            engineId: 'agy',
            serverNames: [' fs ', 'git', 'fs', ''],
          }),
        }),
      )
      assert.equal(saveRes.status, 200)
      assert.equal(saveRes.headers.get('cache-control'), 'no-store')
      const saveBody = (await saveRes.json()) as HostEngineMcpDefaultsResponse
      assert.deepEqual(saveBody, {
        ok: true,
        engineId: 'acp:agy',
        serverNames: ['fs', 'git'],
        totalEstimatedBytes: 9_000,
        maxMcpSchemaBytes: 12_288,
      })

      // Over-budget selection (15000 > 12288) returns ok: false without overwriting persisted defaults
      const overRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.mcpCatalog}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            engineId: 'acp:agy',
            serverNames: ['git', 'huge'],
          }),
        }),
      )
      assert.equal(overRes.status, 200)
      assert.equal(overRes.headers.get('cache-control'), 'no-store')
      const overBody = (await overRes.json()) as HostEngineMcpDefaultsResponse
      assert.equal(overBody.ok, false)
      assert.equal(overBody.engineId, 'acp:agy')
      assert.deepEqual(overBody.serverNames, ['git', 'huge'])
      assert.equal(overBody.totalEstimatedBytes, 15_000)
      assert.equal(overBody.maxMcpSchemaBytes, 12_288)
      assert.equal(overBody.message, '所选 MCP 工具估算体积超出引擎预算上限，请取消部分服务')

      // Unknown engine returns 404
      const unknownRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.mcpCatalog}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineId: 'acp:nonexistent', serverNames: ['fs'] }),
        }),
      )
      assert.equal(unknownRes.status, 404)

      // Reload a fresh MetisAcpService from the same configFile to verify persistence
      await acpService.dispose()
      const reloaded = new MetisAcpService({
        configFile: dirs.configFile,
        sessionsDir: dirs.sessionsDir,
        execCommand: NOOP_EXEC,
        resolveUserShellPath: NOOP_SHELL_PATH,
        mcpCatalogProvider: provider,
      })
      try {
        const catalog = await reloaded.getMcpCatalog()
        assert.deepEqual(catalog.engines['acp:agy']?.defaultServerNames, ['fs', 'git'])

        const engines = await reloaded.listEngines({ probe: false })
        const agy = engines.find((e) => e.id === 'agy')
        assert.deepEqual(agy?.defaultMcpServerNames, ['fs', 'git'])
      } finally {
        await reloaded.dispose()
      }
    } finally {
      await acpService.dispose()
      eventBus.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('createSession honors mcpServerNames (undefined -> defaults, [] -> opt-out, explicit -> resolved), normalizes additionalDirectories, and enforces budget', async () => {
    const dirs = createFixtureDirs()
    const controllers: MockAcpController[] = []
    const specsByName: Record<string, AcpMcpServerSpec> = {
      fs: {
        transport: 'stdio',
        name: 'fs',
        command: '/bin/mcp-fs',
        args: ['--stdio'],
        env: [{ name: 'FS_SECRET', value: 'fs-secret-value' }],
        estimatedSchemaBytes: 4_000,
      },
      remote: {
        transport: 'http',
        name: 'remote',
        url: 'https://mcp.example.internal/sse',
        headers: [{ name: 'X-Api-Key', value: 'http-secret-value' }],
        estimatedSchemaBytes: 5_000,
      },
      massive: {
        transport: 'stdio',
        name: 'massive',
        command: '/bin/mcp-massive',
        estimatedSchemaBytes: 15_000,
      },
    }

    const provider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          { name: 'fs', transport: 'stdio', enabled: true, estimatedSchemaBytes: 4_000 },
          { name: 'remote', transport: 'http', enabled: true, estimatedSchemaBytes: 5_000 },
          { name: 'massive', transport: 'stdio', enabled: true, estimatedSchemaBytes: 15_000 },
        ]
      },
      async resolveServerSpecs(names) {
        return names.map((n) => specsByName[n]).filter((s): s is AcpMcpServerSpec => Boolean(s))
      },
    }

    const eventBus = new SessionEventBus()
    const acpService = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      eventBus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
      spawnImpl: () => {
        const ctrl = createMockAcpChild()
        controllers.push(ctrl)
        return ctrl.child
      },
    })
    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acpService)], {
      eventBus,
      mcpCatalogProvider: provider,
    })
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // Configure engine default MCP for agy: ['fs']
      const defRes = await acpService.setEngineMcpDefaults('acp:agy', ['fs'])
      assert.equal(defRes.ok, true)

      // 1) mcpServerNames: undefined -> inherits engine default ['fs'] + normalizes additionalDirectories
      const resDefault = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'acp:agy',
            cwd: dirs.cwd,
            additionalDirectories: [
              `  ${dirs.extraDirA}  `,
              '',
              dirs.cwd,
              `${dirs.cwd}/`,
              dirs.extraDirA,
              dirs.extraDirB,
            ],
          }),
        }),
      )
      assert.equal(resDefault.status, 200)
      const defaultRaw = await resDefault.text()
      assert.equal(defaultRaw.includes('fs-secret-value'), false)
      const defaultCreated = JSON.parse(defaultRaw) as HostCreateSessionResponse
      assert.deepEqual(defaultCreated.session?.additionalDirectories, [
        dirs.extraDirA,
        dirs.extraDirB,
      ])
      assert.deepEqual(defaultCreated.session?.mcpServerNames, ['fs'])

      const newReq1 = controllers[0]?.requests.find((r) => r.method === 'session/new')
      assert.ok(newReq1)
      assert.deepEqual(newReq1.params.additionalDirectories, [dirs.extraDirA, dirs.extraDirB])
      assert.deepEqual(newReq1.params.mcpServers, [
        {
          type: 'stdio',
          name: 'fs',
          command: '/bin/mcp-fs',
          args: ['--stdio'],
          env: [{ name: 'FS_SECRET', value: 'fs-secret-value' }],
        },
      ])

      // 2) mcpServerNames: [] -> explicit opt-out (does NOT inherit default ['fs'])
      const resOptOut = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'acp:agy',
            cwd: dirs.cwd,
            mcpServerNames: [],
          }),
        }),
      )
      assert.equal(resOptOut.status, 200)
      const optOutCreated = (await resOptOut.json()) as HostCreateSessionResponse
      assert.equal(optOutCreated.session?.mcpServerNames, undefined)

      const newReqsAfterOptOut = controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      const optOutRpc = newReqsAfterOptOut[newReqsAfterOptOut.length - 1]
      assert.ok(optOutRpc)
      assert.deepEqual(optOutRpc.params.mcpServers, [])

      // 3) Explicit mcpServerNames: ['remote', 'fs'] -> resolves both stdio + http secrets host-side
      const resExplicit = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'acp:agy',
            cwd: dirs.cwd,
            mcpServerNames: ['remote', 'fs'],
          }),
        }),
      )
      assert.equal(resExplicit.status, 200)
      const explicitRaw = await resExplicit.text()
      assert.equal(explicitRaw.includes('http-secret-value'), false)
      assert.equal(explicitRaw.includes('fs-secret-value'), false)
      const explicitCreated = JSON.parse(explicitRaw) as HostCreateSessionResponse
      assert.deepEqual(explicitCreated.session?.mcpServerNames, ['remote', 'fs'])

      const newReqsAfterExplicit = controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      const explicitRpc = newReqsAfterExplicit[newReqsAfterExplicit.length - 1]
      assert.ok(explicitRpc)
      assert.deepEqual(explicitRpc.params.mcpServers, [
        {
          type: 'http',
          name: 'remote',
          url: 'https://mcp.example.internal/sse',
          headers: [{ name: 'X-Api-Key', value: 'http-secret-value' }],
        },
        {
          type: 'stdio',
          name: 'fs',
          command: '/bin/mcp-fs',
          args: ['--stdio'],
          env: [{ name: 'FS_SECRET', value: 'fs-secret-value' }],
        },
      ])

      // 4) Over-budget explicit mcpServerNames fails with 400 BEFORE calling session/new
      const rpcCountBeforeBudgetFail = controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new').length
      const resOverBudget = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'acp:agy',
            cwd: dirs.cwd,
            mcpServerNames: ['massive'],
          }),
        }),
      )
      assert.equal(resOverBudget.status, 400)
      const rpcCountAfterBudgetFail = controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new').length
      assert.equal(rpcCountAfterBudgetFail, rpcCountBeforeBudgetFail)

      // GET /api/metis/sessions exposes sanitized additionalDirectories & mcpServerNames
      const listRes = await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`))
      assert.equal(listRes.status, 200)
      const listRaw = await listRes.text()
      assert.equal(listRaw.includes('fs-secret-value'), false)
      assert.equal(listRaw.includes('http-secret-value'), false)
      const listJson = JSON.parse(listRaw) as HostSessionsListResponse
      const listedDefault = listJson.sessions.find((s) => s.sessionId === defaultCreated.sessionId)
      assert.deepEqual(listedDefault?.additionalDirectories, [dirs.extraDirA, dirs.extraDirB])
      assert.deepEqual(listedDefault?.mcpServerNames, ['fs'])
    } finally {
      await acpService.dispose()
      eventBus.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('idle-reap and server restart respawn (ensureSessionLive) re-attach persisted additionalDirectories and re-resolved mcpServers without storing secrets on disk', async () => {
    const dirs = createFixtureDirs()
    let nowMs = 1_700_000_000_000
    const phase1Controllers: MockAcpController[] = []
    const phase2Controllers: MockAcpController[] = []

    const specsByName: Record<string, AcpMcpServerSpec> = {
      fs: {
        transport: 'stdio',
        name: 'fs',
        command: '/bin/mcp-fs',
        args: ['--safe'],
        env: [{ name: 'DISK_SECRET', value: 'never-write-to-disk-secret' }],
        estimatedSchemaBytes: 2_000,
      },
      remote: {
        transport: 'http',
        name: 'remote',
        url: 'https://mcp.internal/api',
        headers: [{ name: 'Authorization', value: 'Bearer never-persist-header' }],
        estimatedSchemaBytes: 3_000,
      },
    }

    const provider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          { name: 'fs', transport: 'stdio', enabled: true, estimatedSchemaBytes: 2_000 },
          { name: 'remote', transport: 'http', enabled: true, estimatedSchemaBytes: 3_000 },
        ]
      },
      async resolveServerSpecs(names) {
        return names.map((n) => specsByName[n]).filter((s): s is AcpMcpServerSpec => Boolean(s))
      },
    }

    const service1 = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => nowMs,
      idleTimeoutMs: 1_000,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
      spawnImpl: () => {
        // Fail session/resume so supervisor falls back to session/new on respawn
        const ctrl = createMockAcpChild({ failResume: true })
        phase1Controllers.push(ctrl)
        return ctrl.child
      },
    })

    let sessionWithMcpId = ''
    let optOutSessionId = ''
    try {
      // Configure engine default ['fs'] so we can also prove opt-out stays opted-out on respawn
      await service1.setEngineMcpDefaults('acp:agy', ['fs'])

      const created = await service1.createSession({
        driverId: 'agy',
        cwd: dirs.cwd,
        additionalDirectories: [dirs.extraDirA, dirs.extraDirB],
        mcpServerNames: ['fs', 'remote'],
      })
      sessionWithMcpId = created.sessionId

      const optOut = await service1.createSession({
        driverId: 'agy',
        cwd: dirs.cwd,
        mcpServerNames: [],
      })
      optOutSessionId = optOut.sessionId

      // Persisted session JSON stores dirs + server names ONLY, NEVER secrets
      const persistedPath = join(dirs.sessionsDir, `${sessionWithMcpId}.json`)
      const persistedRaw = readFileSync(persistedPath, 'utf8')
      assert.equal(persistedRaw.includes('never-write-to-disk-secret'), false)
      assert.equal(persistedRaw.includes('never-persist-header'), false)
      assert.equal(persistedRaw.includes('/bin/mcp-fs'), false)
      assert.equal(persistedRaw.includes('https://mcp.internal/api'), false)
      const persistedJson = JSON.parse(persistedRaw) as {
        additionalDirectories?: string[]
        mcpServerNames?: string[]
      }
      assert.deepEqual(persistedJson.additionalDirectories, [dirs.extraDirA, dirs.extraDirB])
      assert.deepEqual(persistedJson.mcpServerNames, ['fs', 'remote'])

      // 1) Idle-reap inside the same server process, then send prompt to trigger ensureSessionLive
      nowMs += 5_000
      const reaped = await service1.reapIdleSessions()
      assert.ok(reaped.includes(sessionWithMcpId))

      const newReqCountBeforeReapRespawn = phase1Controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new').length

      await service1.sendPrompt({ sessionId: sessionWithMcpId, text: 'hello after idle reap' })

      const newReqsAfterReapRespawn = phase1Controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      assert.equal(newReqsAfterReapRespawn.length, newReqCountBeforeReapRespawn + 1)
      const respawnedReq = newReqsAfterReapRespawn[newReqsAfterReapRespawn.length - 1]
      assert.ok(respawnedReq)
      assert.deepEqual(respawnedReq.params.additionalDirectories, [dirs.extraDirA, dirs.extraDirB])
      assert.deepEqual(respawnedReq.params.mcpServers, [
        {
          type: 'stdio',
          name: 'fs',
          command: '/bin/mcp-fs',
          args: ['--safe'],
          env: [{ name: 'DISK_SECRET', value: 'never-write-to-disk-secret' }],
        },
        {
          type: 'http',
          name: 'remote',
          url: 'https://mcp.internal/api',
          headers: [{ name: 'Authorization', value: 'Bearer never-persist-header' }],
        },
      ])
    } finally {
      await service1.dispose()
    }

    // 2) Simulate full server restart with a brand new MetisAcpService instance
    const service2 = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => nowMs,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
      spawnImpl: () => {
        const ctrl = createMockAcpChild({ failResume: true })
        phase2Controllers.push(ctrl)
        return ctrl.child
      },
    })

    try {
      await service2.ensurePersistedSessionsLoaded()

      const reloadedSummary = service2.getSessionSummary(sessionWithMcpId)
      assert.ok(reloadedSummary)
      assert.deepEqual(reloadedSummary.additionalDirectories, [dirs.extraDirA, dirs.extraDirB])
      assert.deepEqual(reloadedSummary.mcpServerNames, ['fs', 'remote'])

      // Trigger ensureSessionLive on restarted server
      await service2.sendPrompt({ sessionId: sessionWithMcpId, text: 'hello after restart' })

      const restartNewReqs = phase2Controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      assert.equal(restartNewReqs.length, 1)
      assert.deepEqual(restartNewReqs[0]?.params.additionalDirectories, [
        dirs.extraDirA,
        dirs.extraDirB,
      ])
      assert.deepEqual(restartNewReqs[0]?.params.mcpServers, [
        {
          type: 'stdio',
          name: 'fs',
          command: '/bin/mcp-fs',
          args: ['--safe'],
          env: [{ name: 'DISK_SECRET', value: 'never-write-to-disk-secret' }],
        },
        {
          type: 'http',
          name: 'remote',
          url: 'https://mcp.internal/api',
          headers: [{ name: 'Authorization', value: 'Bearer never-persist-header' }],
        },
      ])

      // Verify opted-out session stays opted-out on restart (does NOT attach engine default 'fs')
      await service2.sendPrompt({ sessionId: optOutSessionId, text: 'opt-out stays empty' })
      const allRestartNewReqs = phase2Controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      assert.equal(allRestartNewReqs.length, 2)
      assert.deepEqual(allRestartNewReqs[1]?.params.mcpServers, [])
      assert.equal(allRestartNewReqs[1]?.params.additionalDirectories, undefined)
    } finally {
      await service2.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('filters out unsupported MCP transports when engine capabilities are known', async () => {
    const dirs = createFixtureDirs()
    const controllers: MockAcpController[] = []
    const specsByName: Record<string, AcpMcpServerSpec> = {
      fs: {
        transport: 'stdio',
        name: 'fs',
        command: '/bin/mcp-fs',
        estimatedSchemaBytes: 1_000,
      },
      remote: {
        transport: 'http',
        name: 'remote',
        url: 'https://mcp.example.internal',
        estimatedSchemaBytes: 1_000,
      },
    }

    const provider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          { name: 'fs', transport: 'stdio', enabled: true, estimatedSchemaBytes: 1_000 },
          { name: 'remote', transport: 'http', enabled: true, estimatedSchemaBytes: 1_000 },
        ]
      },
      async resolveServerSpecs(names) {
        return names.map((n) => specsByName[n]).filter((s): s is AcpMcpServerSpec => Boolean(s))
      },
    }

    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
      spawnImpl: () => {
        const ctrl = createMockAcpChild({
          capabilities: {
            mcpCapabilities: {
              stdio: true,
              http: false,
            },
          },
        })
        controllers.push(ctrl)
        return ctrl.child
      },
    })

    try {
      // First session populates engine capabilities cache (supportsHttpMcp: false)
      await service.createSession({ driverId: 'agy', cwd: dirs.cwd, mcpServerNames: [] })

      // Second session requests both stdio + http -> http server must be filtered out
      const second = await service.createSession({
        driverId: 'agy',
        cwd: dirs.cwd,
        mcpServerNames: ['fs', 'remote'],
      })
      assert.deepEqual(second.mcpServerNames, ['fs'])

      const newReqs = controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      const secondReq = newReqs[newReqs.length - 1]
      assert.ok(secondReq)
      assert.deepEqual(secondReq.params.mcpServers, [
        { type: 'stdio', name: 'fs', command: '/bin/mcp-fs', args: [], env: [] },
      ])
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('omits type on stdio MCP servers when the ACP session negotiates protocolVersion 1', async () => {
    const dirs = createFixtureDirs()
    const controllers: MockAcpController[] = []
    const specsByName: Record<string, AcpMcpServerSpec> = {
      fs: {
        transport: 'stdio',
        name: 'fs',
        command: '/bin/mcp-fs',
        args: ['--stdio'],
        env: [{ name: 'FS_SECRET', value: 'v1-secret' }],
        estimatedSchemaBytes: 1_000,
      },
      remote: {
        transport: 'http',
        name: 'remote',
        url: 'https://mcp.example.internal',
        headers: [{ name: 'X-Api-Key', value: 'v1-http-secret' }],
        estimatedSchemaBytes: 1_000,
      },
    }

    const provider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          { name: 'fs', transport: 'stdio', enabled: true, estimatedSchemaBytes: 1_000 },
          { name: 'remote', transport: 'http', enabled: true, estimatedSchemaBytes: 1_000 },
        ]
      },
      async resolveServerSpecs(names) {
        return names.map((n) => specsByName[n]).filter((s): s is AcpMcpServerSpec => Boolean(s))
      },
    }

    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
      spawnImpl: () => {
        const ctrl = createMockAcpChild({ protocolVersion: 1 })
        controllers.push(ctrl)
        return ctrl.child
      },
    })

    try {
      const created = await service.createSession({
        driverId: 'agy',
        cwd: dirs.cwd,
        mcpServerNames: ['fs', 'remote'],
      })
      assert.deepEqual(created.mcpServerNames, ['fs', 'remote'])

      const newReq = controllers
        .flatMap((c) => c.requests)
        .find((r) => r.method === 'session/new')
      assert.ok(newReq)
      assert.deepEqual(newReq.params.mcpServers, [
        {
          name: 'fs',
          command: '/bin/mcp-fs',
          args: ['--stdio'],
          env: [{ name: 'FS_SECRET', value: 'v1-secret' }],
        },
        {
          type: 'http',
          name: 'remote',
          url: 'https://mcp.example.internal',
          headers: [{ name: 'X-Api-Key', value: 'v1-http-secret' }],
        },
      ])
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('gracefully skips deleted or disabled MCP servers during createSession and idle-reap respawn', async () => {
    const dirs = createFixtureDirs()
    let nowMs = 1_700_000_000_000
    let fsEnabled = true
    let remoteExists = true
    const controllers: MockAcpController[] = []

    const dynamicCtx: HostMcpContextLike = {
      mcpManager: {
        config: {
          servers: {
            get: () => ({
              fs: {
                transport: 'stdio',
                command: '/bin/mcp-fs',
                enabled: fsEnabled,
              },
              ...(remoteExists
                ? {
                    remote: {
                      transport: 'http',
                      url: 'https://mcp.example.internal',
                      enabled: true,
                    },
                  }
                : {}),
            }),
          },
        },
        list: () => [
          { name: 'fs', configured: true, enabled: fsEnabled, status: fsEnabled ? 'connected' : 'disabled' },
          ...(remoteExists
            ? [{ name: 'remote', configured: true, enabled: true, status: 'connected' }]
            : []),
        ],
      },
    }

    const provider = createHostMcpCatalogProvider(dynamicCtx)
    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => nowMs,
      idleTimeoutMs: 1_000,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      mcpCatalogProvider: provider,
      spawnImpl: () => {
        const ctrl = createMockAcpChild({ failResume: true })
        controllers.push(ctrl)
        return ctrl.child
      },
    })

    try {
      // Create session with fs + remote + an already-deleted server name
      const created = await service.createSession({
        driverId: 'agy',
        cwd: dirs.cwd,
        mcpServerNames: ['fs', 'remote', 'deleted-before-create'],
      })
      assert.deepEqual(created.mcpServerNames, ['fs', 'remote'])

      // Disable `fs` and delete `remote` before idle-reap respawn
      fsEnabled = false
      remoteExists = false
      nowMs += 5_000
      await service.reapIdleSessions()

      // Respawn must NOT crash even though all persisted MCP servers are now disabled/deleted
      await service.sendPrompt({ sessionId: created.sessionId, text: 'still works' })
      const newReqs = controllers
        .flatMap((c) => c.requests)
        .filter((r) => r.method === 'session/new')
      const respawnReq = newReqs[newReqs.length - 1]
      assert.ok(respawnReq)
      assert.deepEqual(respawnReq.params.mcpServers, [])
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })
})
