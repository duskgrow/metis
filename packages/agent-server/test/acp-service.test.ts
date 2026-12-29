import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  JsonRpcError,
  makeAcpSubagentSessionId,
  type ManagedChildProcess,
} from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  DEFAULT_METIS_ACP_MAX_CONCURRENT_TURNS,
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  permissionGrantKeyForRequest,
  resolveAcpMaxConcurrentTurns,
  type AcpMemoryDiagnostics,
} from '../src/acp-service.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import { resolveHostConfigOptionId } from '../src/engine-contract.ts'
import { mergePathEntries } from '../src/host-runtime-env.ts'

function createFakeAcpChild(options: {
  readonly onResume?: () => void
  readonly permissionToolKind?: string
  readonly permissionTitle?: string
} = {}): ManagedChildProcess {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0
  const send = (frame: Record<string, unknown>) => {
    agentToClient.write(JSON.stringify(frame) + '\n')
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
      const msg = JSON.parse(line) as Record<string, unknown>
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            agentCapabilities: {
              sessionCapabilities: { close: {}, fork: {}, resume: {}, list: {} },
              mcpCapabilities: { http: true },
              auth: { logout: {} },
            },
            authMethods: [
              { id: 'oauth-personal', name: 'Continue with Google' },
              { id: 'terminal-login', name: 'Log in from the terminal', type: 'terminal', args: ['--login'] },
            ],
          },
        })
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `fake-agy-session-${++sessionSeq}`,
            _meta: {
              antigravity: {
                tier: { id: 'g1-plus-tier', name: 'Antigravity Starter Quota' },
              },
            },
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'gemini-4-hydrogen',
                options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
              },
              {
                id: 'thought_level',
                name: 'Thinking Level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        const p = msg.params as { configId: string; value: string }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              {
                id: p.configId,
                name: p.configId,
                type: 'select',
                currentValue: p.value,
                options: [{ value: p.value, name: p.value }],
              },
            ],
          },
        })
      } else if (msg.method === 'session/prompt') {
        const p = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
        const text = p.prompt?.[0]?.text ?? ''
        if (text.includes('NEED_PERM')) {
          send({
            jsonrpc: '2.0',
            id: 'perm-req-1',
            method: 'session/request_permission',
            params: {
              sessionId: p.sessionId,
              toolCall: {
                toolCallId: 'tc-1',
                title: options.permissionTitle ?? 'Run git status',
                kind: options.permissionToolKind ?? 'execute',
                name:
                  options.permissionToolKind === 'edit'
                    ? 'edit_file'
                    : 'run_command',
              },
              options: [{ optionId: 'allow_once', name: 'Allow once' }],
            },
          })
          // Wait for permission response handled below
          ;(clientToAgent as unknown as { pendingPromptId?: unknown; pendingSid?: string }).pendingPromptId = msg.id
          ;(clientToAgent as unknown as { pendingPromptId?: unknown; pendingSid?: string }).pendingSid = p.sessionId
        } else {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: { sessionUpdate: 'session_info_update', title: 'Probe Turn' },
            },
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm1',
                content: { type: 'text', text: 'OK' },
              },
            },
          })
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 100, outputTokens: 2, cachedReadTokens: 50 },
            },
          })
        }
      } else if (msg.id === 'perm-req-1') {
        const holder = clientToAgent as unknown as { pendingPromptId?: unknown; pendingSid?: string }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: holder.pendingSid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'm2',
              content: { type: 'text', text: 'Permission applied' },
            },
          },
        })
        send({
          jsonrpc: '2.0',
          id: holder.pendingPromptId,
          result: { stopReason: 'end_turn' },
        })
      } else if (msg.method === 'session/resume') {
        const p = msg.params as { sessionId: string }
        options.onResume?.()
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: p.sessionId, configOptions: [] } })
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: null })
      }
      idx = buf.indexOf('\n')
    }
  })

  return {
    stdin: clientToAgent,
    stdout: agentToClient,
    kill: () => {
      agentToClient.end()
      clientToAgent.end()
      return true
    },
  }
}

describe('MetisAcpService & /api/metis/acp/* routes', () => {
  it('stays completely silent when no engine is enabled and probes only on explicit request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-svc-'))
    let execCalls = 0
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      execCommand: async (cmd, args) => {
        execCalls += 1
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        return { ok: false, stdout: '', stderr: 'not found' }
      },
    })
    const handler = createAcpFetchHandler(service)

    try {
      const res0 = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.engines}`))
      const body0 = (await res0.json()) as { engines: Array<{ id: string; status: string }>; hasEnabled: boolean }
      assert.equal(res0.status, 200)
      assert.equal(body0.hasEnabled, false)
      assert.equal(execCalls, 0)

      const res1 = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.engines}?probe=1`))
      const body1 = (await res1.json()) as { engines: Array<{ id: string; status: string; version?: string }> }
      assert.equal(execCalls > 0, true)
      const agy = body1.engines.find((e) => e.id === 'agy')
      assert.equal(agy?.status, 'installed')
      assert.equal(agy?.version, '1.5.30')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('uses the user shell PATH for ACP probes, client connections, and spawned sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-shell-path-'))
    const userPath = '/opt/user/bin:/usr/bin:/bin'
    const execPaths: Array<string | undefined> = []
    const probePaths: Array<string | undefined> = []
    const spawnPaths: Array<string | undefined> = []
    let resolverCalls = 0
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      resolveUserShellPath: async () => {
        resolverCalls += 1
        return userPath
      },
      execCommand: async (cmd, args, _timeoutMs, env) => {
        execPaths.push(env?.PATH)
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/opt/user/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        return { ok: false, stdout: '', stderr: 'not found' }
      },
      probeClient: async (_driver, _commandOverride, env) => {
        probePaths.push(env?.PATH)
        return {
          capabilities: {
            protocolVersion: 1,
            agentName: 'Antigravity ACP Server',
            agentVersion: '1.5.30',
            supportsList: true,
            supportsLoad: true,
            supportsResume: true,
            supportsFork: true,
            supportsClose: true,
            supportsDelete: false,
            supportsAdditionalDirectories: true,
            supportsImagePrompt: true,
            supportsAudioPrompt: true,
            supportsEmbeddedContext: true,
            supportsHttpMcp: true,
            supportsStdioMcp: true,
            supportsLogout: true,
            supportsAuthStatus: false,
            supportsQuotaStatus: false,
            supportsSubagents: false,
          },
          authMethods: [],
        }
      },
      spawnImpl: (spec) => {
        spawnPaths.push(spec.env?.PATH)
        return createFakeAcpChild()
      },
    })

    try {
      const expectedPath = mergePathEntries(userPath, process.env.PATH)
      const engines = await service.listEngines({ probe: true })
      const agy = engines.find((e) => e.id === 'agy')
      assert.equal(agy?.status, 'installed')
      assert.equal(agy?.version, '1.5.30')
      assert.equal(execPaths.length > 0, true)
      assert.equal(execPaths.every((p) => p === expectedPath), true)

      await service.connectEngine('agy')
      assert.deepEqual(probePaths, [expectedPath])

      await service.createSession({ driverId: 'agy', cwd: dir })
      assert.deepEqual(spawnPaths, [expectedPath])
      assert.equal(resolverCalls, 1)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('distinguishes ineligible vs ready accounts on connect and persists enabled state under METIS_HOME', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-connect-'))
    const configFile = join(dir, 'acp-engines.json')
    let quotaOutput = { ok: false, stdout: '', stderr: 'error: Eligibility check failed: Your current account is not eligible for Antigravity.' }

    const service = new MetisAcpService({
      configFile,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        if (cmd === 'agy' && ((args[0] === 'usage' && args[1] === '--json') || (args[0] === '-p' && args[1] === '/usage'))) {
          return quotaOutput
        }
        if (cmd === 'agy' && args[0] === 'models') {
          return {
            ok: true,
            stdout: 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n',
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: 'not found' }
      },
      probeClient: async () => ({
        capabilities: {
          protocolVersion: 1,
          agentName: 'Antigravity ACP Server',
          agentVersion: '1.5.30',
          supportsList: true,
          supportsLoad: true,
          supportsResume: true,
          supportsFork: true,
          supportsClose: true,
          supportsDelete: false,
          supportsAdditionalDirectories: true,
          supportsImagePrompt: true,
          supportsAudioPrompt: true,
          supportsEmbeddedContext: true,
          supportsHttpMcp: true,
          supportsStdioMcp: true,
          supportsLogout: true,
          supportsAuthStatus: false,
          supportsQuotaStatus: false,
          supportsSubagents: false,
        },
        authMethods: [{ id: 'oauth-personal', name: 'Continue with Google' }],
      }),
    })
    const handler = createAcpFetchHandler(service)

    try {
      // 1. Ineligible account must NOT become ready/enabled
      const r1 = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.engineConnect}`, {
          method: 'POST',
          body: JSON.stringify({ driverId: 'agy' }),
        }),
      )
      const b1 = (await r1.json()) as { engine: { status: string; enabled: boolean; reason?: string } }
      assert.equal(b1.engine.status, 'ineligible')
      assert.equal(b1.engine.enabled, false)
      assert.match(b1.engine.reason ?? '', /Eligibility check failed/i)

      // 2. Upgraded Plus account becomes ready + caches tabular quota snapshot
      quotaOutput = {
        ok: true,
        stdout: 'Quota:\nGemini Models  Weekly Limit Remaining  100%  2026-12-20 23:48 HKT\n',
        stderr: '',
      }
      const r2 = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.engineConnect}`, {
          method: 'POST',
          body: JSON.stringify({ driverId: 'agy' }),
        }),
      )
      const b2 = (await r2.json()) as { engine: { status: string; enabled: boolean; quota?: { pools: Array<{ label?: string }> } } }
      assert.equal(b2.engine.status, 'ready')
      assert.equal(b2.engine.enabled, true)
      assert.equal(b2.engine.quota?.pools[0]?.label, 'Gemini Models')

      const persisted = JSON.parse(readFileSync(configFile, 'utf8')) as { engines: Record<string, { enabled: boolean }> }
      assert.equal(persisted.engines.agy?.enabled, true)

      // 3. Save & delete custom engine
      const r3 = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.engineCustom}`, {
          method: 'POST',
          body: JSON.stringify({ id: 'my-agent', displayName: 'My Agent', command: 'my-agent-cli', args: ['acp'] }),
        }),
      )
      assert.equal(r3.status, 200)
      assert.equal(service.getDriver('my-agent')?.command, 'my-agent-cli')

      await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.engineCustom}`, {
          method: 'POST',
          body: JSON.stringify({ action: 'delete', id: 'my-agent' }),
        }),
      )
      assert.equal(service.getDriver('my-agent'), undefined)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('enforces cooldown gates on automatic (5m) and manual (15s) quota refreshes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-cooldown-'))
    let clock = 1_000_000
    let usageCalls = 0
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'usage') {
          usageCalls += 1
          return {
            ok: true,
            stdout: `Gemini Models\tWeekly Limit Remaining\t${100 - usageCalls}%\t2026-12-20T15:48:53Z\n`,
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
      probeClient: async () => ({
        capabilities: {
          protocolVersion: 1,
          agentName: 'Antigravity ACP Server',
          agentVersion: '1.5.30',
          supportsList: true,
          supportsLoad: true,
          supportsResume: true,
          supportsFork: true,
          supportsClose: true,
          supportsDelete: false,
          supportsAdditionalDirectories: true,
          supportsImagePrompt: true,
          supportsAudioPrompt: true,
          supportsEmbeddedContext: true,
          supportsHttpMcp: true,
          supportsStdioMcp: true,
          supportsLogout: true,
          supportsAuthStatus: false,
          supportsQuotaStatus: false,
          supportsSubagents: false,
        },
        authMethods: [],
      }),
    })

    try {
      await service.connectEngine('agy')
      assert.equal(usageCalls, 1)

      // Within 15s: manual refresh reuses cache without hitting CLI again
      clock += 5_000
      await service.refreshQuota('agy', { mode: 'manual' })
      assert.equal(usageCalls, 1)

      // After 20s: manual refresh runs once
      clock += 15_000
      await service.refreshQuota('agy', { mode: 'manual' })
      assert.equal(usageCalls, 2)

      // Within 5m: auto refresh stays quiet
      clock += 60_000
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 2)

      // After 5m: auto refresh runs once
      clock += 5 * 60 * 1000
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 3)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('runs full ACP session lifecycle (create, prompt, events, config, permission, close)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-sess-'))
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: () => createFakeAcpChild(),
    })
    const handler = createAcpFetchHandler(service)

    try {
      const createRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`, {
          method: 'POST',
          body: JSON.stringify({ driverId: 'agy', cwd: dir }),
        }),
      )
      const created = (await createRes.json()) as { session: { sessionId: string; tier?: { id: string } } }
      assert.equal(createRes.status, 200)
      assert.equal(created.session.tier?.id, 'g1-plus-tier')
      const sid = created.session.sessionId

      const promptRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid, text: 'hello' }),
        }),
      )
      const promptBody = (await promptRes.json()) as { stopReason: string; telemetry: { usage?: { outputTokens?: number } } }
      assert.equal(promptBody.stopReason, 'end_turn')
      assert.equal(promptBody.telemetry.usage?.outputTokens, 2)

      const evRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=0`),
      )
      const evBody = (await evRes.json()) as { session: { title?: string }; events: Array<{ event: { kind: string } }> }
      assert.equal(evBody.session.title, 'Probe Turn')
      assert.equal(evBody.events.some((e) => e.event.kind === 'message_chunk'), true)

      const cfgRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionConfig}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid, configId: 'thought_level', value: 'low' }),
        }),
      )
      const cfgBody = (await cfgRes.json()) as { configOptions: Array<{ id: string; currentValue?: string }> }
      assert.equal(cfgBody.configOptions[0]?.currentValue, 'low')

      // Permission flow
      const permPromptPromise = handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid, text: 'NEED_PERM' }),
        }),
      )
      await new Promise((r) => setTimeout(r, 40))
      const pendingEvRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}`),
      )
      const pendingBody = (await pendingEvRes.json()) as {
        session: { pendingPermissions: Array<{ requestId: string; title?: string }> }
      }
      assert.equal(pendingBody.session.pendingPermissions.length, 1)
      assert.equal(pendingBody.session.pendingPermissions[0]?.title, 'Run git status')

      await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPermission}`, {
          method: 'POST',
          body: JSON.stringify({
            sessionId: sid,
            requestId: pendingBody.session.pendingPermissions[0]!.requestId,
            optionId: 'allow_once',
          }),
        }),
      )
      const permDone = await permPromptPromise
      assert.equal(permDone.status, 200)

      const closeRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionClose}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid }),
        }),
      )
      assert.equal(closeRes.status, 200)
      assert.equal(service.listSessions().length, 0)

      // Calling close again must be idempotent and never throw
      const closeAgainRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionClose}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid }),
        }),
      )
      assert.equal(closeAgainRes.status, 200)
      assert.equal(service.listSessions().length, 0)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('owns permission modes and auto-approves or auto-denies ACP permission requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-full-access-'))
    const editService = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: () =>
        createFakeAcpChild({ permissionToolKind: 'edit', permissionTitle: 'Write file' }),
    })
    const fullService = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: () => createFakeAcpChild(),
    })
    try {
      const fullSession = await fullService.createSession({ driverId: 'agy', cwd: dir })
      assert.equal(fullSession.permissionMode, 'default')
      const updated = await fullService.setPermissionMode(
        fullSession.sessionId,
        'full-access',
      )
      assert.equal(updated.permissionMode, 'full-access')
      const result = await fullService.sendPrompt({
        sessionId: fullSession.sessionId,
        text: 'NEED_PERM',
      })
      assert.equal(result.stopReason, 'end_turn')
      const after = fullService.getSessionEvents(fullSession.sessionId)
      assert.equal(after.session.pendingPermissions.length, 0)
      assert.equal(after.session.permissionMode, 'full-access')
      assert.equal(after.session.state, 'idle')
      assert.ok(
        after.events.some(
          (entry) =>
            entry.event.kind === 'message_chunk' &&
            entry.event.role === 'assistant' &&
            entry.event.text.includes('Permission applied'),
        ),
      )

      const editSession = await editService.createSession({ driverId: 'agy', cwd: dir })
      await editService.setPermissionMode(editSession.sessionId, 'auto-edit')
      const editResult = await editService.sendPrompt({
        sessionId: editSession.sessionId,
        text: 'NEED_PERM',
      })
      assert.equal(editResult.stopReason, 'end_turn')
      const editAfter = editService.getSessionEvents(editSession.sessionId)
      assert.equal(editAfter.session.pendingPermissions.length, 0)
      assert.equal(editAfter.session.permissionMode, 'auto-edit')
    } finally {
      await fullService.dispose()
      await editService.dispose()
      safeRemoveTree(dir)
    }
  })

  it('persists a session allow grant from rememberSession and auto-approves matching requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-session-grant-'))
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: () => createFakeAcpChild(),
    })
    const handler = createAcpFetchHandler(service)
    try {
      const created = await service.createSession({ driverId: 'agy', cwd: dir })
      const firstPrompt = handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: created.sessionId, text: 'NEED_PERM' }),
        }),
      )
      await new Promise((r) => setTimeout(r, 40))
      const pendingBody = (await (
        await handler(
          new Request(
            `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(created.sessionId)}`,
          ),
        )
      ).json()) as {
        session: { pendingPermissions: Array<{ requestId: string }> }
      }
      const requestId = pendingBody.session.pendingPermissions[0]?.requestId
      assert.ok(requestId)
      const permRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPermission}`, {
          method: 'POST',
          body: JSON.stringify({
            sessionId: created.sessionId,
            requestId,
            optionId: 'allow_once',
            rememberSession: true,
          }),
        }),
      )
      assert.equal(permRes.status, 200)
      assert.equal((await firstPrompt).status, 200)

      const saved = JSON.parse(
        readFileSync(
          join(dir, 'acp-sessions', `${created.sessionId}.json`),
          'utf8',
        ),
      ) as { permissionGrants?: string[] }
      assert.deepEqual(saved.permissionGrants, ['tool:run_command'])

      const secondPrompt = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: created.sessionId, text: 'NEED_PERM' }),
        }),
      )
      assert.equal(secondPrompt.status, 200)
      const after = service.getSessionEvents(created.sessionId)
      assert.equal(after.session.pendingPermissions.length, 0)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('exposes the Metis permission mode through the session permission-mode route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-perm-mode-'))
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: () => createFakeAcpChild(),
    })
    const handler = createAcpFetchHandler(service)
    try {
      const created = await service.createSession({ driverId: 'agy', cwd: dir })
      const res = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPermissionMode}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: created.sessionId, mode: 'plan' }),
        }),
      )
      assert.equal(res.status, 200)
      const body = (await res.json()) as {
        session: { permissionMode: string }
      }
      assert.equal(body.session.permissionMode, 'plan')

      const saved = JSON.parse(
        readFileSync(
          join(dir, 'acp-sessions', `${created.sessionId}.json`),
          'utf8',
        ),
      ) as { permissionMode?: string }
      assert.equal(saved.permissionMode, 'plan')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('multiplexes agy sessions over one shared process and keeps events/close isolated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-shared-'))
    let spawnCount = 0
    let killCount = 0
    let resumeCalls = 0
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: () => {
        spawnCount += 1
        const child = createFakeAcpChild({ onResume: () => { resumeCalls += 1 } })
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          kill: (sig) => {
            killCount += 1
            return child.kill(sig)
          },
        }
      },
    })

    try {
      const s1 = await service.createSession({ driverId: 'agy', cwd: dir })
      const s2 = await service.createSession({ driverId: 'agy', cwd: dir })
      assert.equal(spawnCount, 1)

      await service.sendPrompt({ sessionId: s1.sessionId, text: 'hello one' })
      await service.sendPrompt({ sessionId: s2.sessionId, text: 'hello two' })

      const getAssistantTexts = (sessionId: string): string[] =>
        service
          .getSessionEvents(sessionId)
          .events.flatMap((e) =>
            e.event.kind === 'message_chunk' && e.event.role === 'assistant' ? [e.event.text] : [],
          )
      const getEventSessionIds = (sessionId: string): string[] =>
        service
          .getSessionEvents(sessionId)
          .events.flatMap((e) => ('sessionId' in e.event && e.event.sessionId ? [e.event.sessionId] : []))
      assert.deepEqual(getAssistantTexts(s1.sessionId), ['OK'])
      assert.deepEqual(getAssistantTexts(s2.sessionId), ['OK'])
      const s1DriverIds = new Set(getEventSessionIds(s1.sessionId))
      const s2DriverIds = new Set(getEventSessionIds(s2.sessionId))
      assert.equal(s1DriverIds.size > 0 && s2DriverIds.size > 0, true)
      assert.equal([...s1DriverIds].some((id) => s2DriverIds.has(id)), false)

      // Closing one session must not tear down the shared process for the sibling session.
      await service.archiveSession(s1.sessionId)
      assert.equal(killCount, 0)
      assert.equal(service.listSessions().filter((s) => !s.archived).length, 1)

      // Restoring + prompting the closed session reuses the live shared process via session/resume.
      await service.restoreSession(s1.sessionId)
      await service.sendPrompt({ sessionId: s1.sessionId, text: 'resumed one' })
      assert.equal(spawnCount, 1)
      assert.equal(resumeCalls, 1)
      assert.deepEqual(getAssistantTexts(s1.sessionId), ['OK', 'OK'])

      await service.sendPrompt({ sessionId: s2.sessionId, text: 'still alive' })
      assert.deepEqual(getAssistantTexts(s2.sessionId), ['OK', 'OK'])

      await service.closeSession(s1.sessionId)
      assert.equal(killCount, 0)
      await service.closeSession(s2.sessionId)
      assert.equal(killCount > 0, true)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('never leaves session stuck in running on subprocess crash, restores state after permission, and supports idempotent close & idle reaping', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-recovery-'))
    let clock = 50_000

    const createCrashingOrPermChild = (mode: 'v1-crash' | 'v2-crash' | 'perm-running'): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
      }
      const kill = () => {
        agentToClient.end()
        clientToAgent.end()
        return true
      }

      let pendingPromptId: unknown
      let buf = ''
      clientToAgent.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>
            if (msg.method === 'initialize') {
              if (mode === 'v2-crash') {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { protocolVersion: 2, info: { name: 'v2-mock', version: '2.0.0' }, capabilities: { session: {} } },
                })
              } else {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
                    agentCapabilities: { sessionCapabilities: { close: {} } },
                    authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
                  },
                })
              }
            } else if (msg.method === 'session/new') {
              send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-${mode}`, configOptions: [] } })
            } else if (msg.method === 'session/prompt') {
              const p = msg.params as { sessionId: string }
              if (mode === 'v1-crash') {
                queueMicrotask(() => {
                  kill()
                })
              } else if (mode === 'v2-crash') {
                send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'm-v2' } })
                queueMicrotask(() => {
                  send({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: { sessionId: p.sessionId, update: { sessionUpdate: 'state_update', state: 'running' } },
                  })
                  kill()
                })
              } else {
                pendingPromptId = msg.id
                send({
                  jsonrpc: '2.0',
                  id: 'perm-restore-1',
                  method: 'session/request_permission',
                  params: {
                    sessionId: p.sessionId,
                    toolCall: { toolCallId: 'tc-r', title: 'Approve step' },
                    options: [{ optionId: 'allow_once', name: 'Allow once' }],
                  },
                })
              }
            } else if (msg.id === 'perm-restore-1') {
              // Finish turn after a brief delay so caller can observe 'running' right after respondPermission
              setTimeout(() => {
                if (pendingPromptId !== undefined) {
                  send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } })
                }
              }, 30)
            } else if (msg.method === 'session/close') {
              send({ jsonrpc: '2.0', id: msg.id, result: null })
            }
          }
          idx = buf.indexOf('\n')
        }
      })

      return { stdin: clientToAgent, stdout: agentToClient, kill }
    }

    let nextMode: 'v1-crash' | 'v2-crash' | 'perm-running' = 'v1-crash'
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      agyBrainDir: join(dir, 'brain'),
      now: () => clock,
      idleTimeoutMs: 5_000,
      spawnImpl: () => createCrashingOrPermChild(nextMode),
    })

    try {
      // 1) v1 subprocess crash mid-prompt transitions state to 'idle' with error event
      nextMode = 'v1-crash'
      const s1 = await service.createSession({ driverId: 'agy', cwd: dir })
      service.startPromptAsync({ sessionId: s1.sessionId, text: 'crash v1' })
      await new Promise((r) => setTimeout(r, 40))
      const ev1 = service.getSessionEvents(s1.sessionId)
      assert.equal(ev1.session.state, 'idle')
      assert.equal(
        ev1.events.some((e) => e.event.kind === 'state_update' && e.event.state === 'idle' && e.event.stopReason === 'error'),
        true,
      )
      // Closing an already-dead session is idempotent and removes it from listSessions()
      await service.closeSession(s1.sessionId)
      await service.closeSession(s1.sessionId)
      assert.equal(service.listSessions().some((s) => s.sessionId === s1.sessionId), false)

      // 2) v2 subprocess crash mid-prompt transitions state to 'idle' while preserving persisted session until deleted
      nextMode = 'v2-crash'
      const s2 = await service.createSession({ driverId: 'agy', cwd: dir })
      service.startPromptAsync({ sessionId: s2.sessionId, text: 'crash v2' })
      await new Promise((r) => setTimeout(r, 40))
      const ev2 = service.getSessionEvents(s2.sessionId)
      assert.equal(ev2.session.state, 'idle')
      assert.equal(
        ev2.events.some((e) => e.event.kind === 'state_update' && e.event.state === 'idle' && e.event.stopReason === 'error'),
        true,
      )
      await service.reapIdleSessions()
      assert.equal(service.listSessions().some((s) => s.sessionId === s2.sessionId), true)
      await service.deleteSession(s2.sessionId)
      assert.equal(service.listSessions().some((s) => s.sessionId === s2.sessionId), false)

      // 3) respondPermission restores requires_action -> running while prompt is active, then idle on completion
      nextMode = 'perm-running'
      const s3 = await service.createSession({ driverId: 'agy', cwd: dir })
      service.startPromptAsync({ sessionId: s3.sessionId, text: 'ask permission' })
      await new Promise((r) => setTimeout(r, 30))
      const pendingState = service.getSessionEvents(s3.sessionId).session
      assert.equal(pendingState.state, 'requires_action')
      assert.equal(pendingState.pendingPermissions.length, 1)

      service.respondPermission({
        sessionId: s3.sessionId,
        requestId: pendingState.pendingPermissions[0]!.requestId,
        optionId: 'allow_once',
      })
      assert.equal(service.getSessionEvents(s3.sessionId).session.state, 'running')

      await new Promise((r) => setTimeout(r, 70))
      assert.equal(service.getSessionEvents(s3.sessionId).session.state, 'idle')

      // Advance clock past idleTimeoutMs: reapIdleSessions stops idle subprocess while keeping persisted session listed
      clock += 10_000
      const reapedIdle = await service.reapIdleSessions()
      assert.equal(reapedIdle.includes(s3.sessionId), true)
      assert.equal(service.listSessions().some((s) => s.sessionId === s3.sessionId), true)
      await service.closeSession(s3.sessionId)
      assert.equal(service.listSessions().length, 0)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('persists ACP sessions & user/assistant transcript across service restarts and skips corrupt files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-persist-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    let clock = 100_000

    const service1 = new MetisAcpService({
      configFile,
      now: () => clock,
      spawnImpl: () => createFakeAcpChild(),
    })

    let sid = ''
    try {
      const created = await service1.createSession({
        driverId: 'agy',
        cwd: workDir,
        isWorktree: true,
        mainRepoRoot: dir,
        branch: 'feat/acp-persist',
      })
      sid = created.sessionId
      assert.equal(created.archived, false)
      assert.equal(created.cwdExists, true)

      clock += 1_000
      await service1.sendPrompt({ sessionId: sid, text: 'Explain Wave 1' })

      clock += 1_000
      const archived = await service1.archiveSession(sid)
      assert.equal(archived.ok, true)
      assert.equal(archived.session.archived, true)
      assert.equal(archived.session.archivedAtMs, clock)
    } finally {
      await service1.dispose()
    }

    // Plant a corrupt JSON file alongside the persisted session to verify resilient startup
    writeFileSync(join(dir, 'acp-sessions', 'corrupt-session.json'), '{not-valid-json', 'utf8')

    const service2 = new MetisAcpService({
      configFile,
      now: () => clock + 5_000,
      spawnImpl: () => createFakeAcpChild(),
    })
    try {
      await service2.ensurePersistedSessionsLoaded()
      const sessions = service2.listSessions()
      assert.equal(sessions.length, 1)
      assert.equal(sessions[0]?.sessionId, sid)
      assert.equal(sessions[0]?.archived, true)
      assert.equal(sessions[0]?.state, 'idle')
      assert.equal(sessions[0]?.title, 'Probe Turn')
      assert.equal(sessions[0]?.isWorktree, true)
      assert.equal(sessions[0]?.branch, 'feat/acp-persist')

      const history = service2.getSessionEvents(sid, 0)
      const userChunks = history.events.filter(
        (e) => e.event.kind === 'message_chunk' && e.event.role === 'user',
      )
      const assistantChunks = history.events.filter(
        (e) => e.event.kind === 'message_chunk' && e.event.role === 'assistant',
      )
      assert.equal(userChunks.length, 1)
      assert.equal(
        userChunks[0]?.event.kind === 'message_chunk' && userChunks[0].event.text,
        'Explain Wave 1',
      )
      assert.equal(assistantChunks.length, 1)
      assert.equal(
        assistantChunks[0]?.event.kind === 'message_chunk' && assistantChunks[0].event.text,
        'OK',
      )
    } finally {
      await service2.dispose()
      safeRemoveTree(dir)
    }
  })

  it('enforces archive busy guard, kills subprocess immediately, blocks archived prompts, and deletes persisted file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-archive-'))
    let killCount = 0
    const spawnTrackingChild = (): ManagedChildProcess => {
      const base = createFakeAcpChild()
      return {
        stdin: base.stdin,
        stdout: base.stdout,
        kill: (sig) => {
          killCount += 1
          return base.kill(sig)
        },
      }
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: spawnTrackingChild,
    })
    const handler = createAcpFetchHandler(service)

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: dir })
      const sid = created.sessionId
      const persistedPath = join(dir, 'acp-sessions', `${sid}.json`)
      assert.equal(existsSync(persistedPath), true)

      // Start a prompt that pauses on permission so session is busy (requires_action + activePrompts > 0)
      const permPrompt = service.sendPrompt({ sessionId: sid, text: 'NEED_PERM' }).catch(() => {})
      await new Promise((r) => setTimeout(r, 40))

      // Archive without force -> 409 SESSION_BUSY
      const busyRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionArchive}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid }),
        }),
      )
      assert.equal(busyRes.status, 409)
      const busyBody = (await busyRes.json()) as { ok: boolean; code: string }
      assert.equal(busyBody.ok, false)
      assert.equal(busyBody.code, 'SESSION_BUSY')

      // Delete without force -> 409 SESSION_BUSY
      const busyDelRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionDelete}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid }),
        }),
      )
      assert.equal(busyDelRes.status, 409)
      const busyDelBody = (await busyDelRes.json()) as { ok: boolean; code: string }
      assert.equal(busyDelBody.code, 'SESSION_BUSY')

      // Archive with force: true kills subprocess immediately while keeping session & events readable
      const killsBefore = killCount
      const forceArchRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionArchive}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid, force: true }),
        }),
      )
      assert.equal(forceArchRes.status, 200)
      await permPrompt
      assert.equal(killCount > killsBefore, true)

      const ev = service.getSessionEvents(sid)
      assert.equal(ev.session.archived, true)
      assert.equal(ev.events.some((e) => e.event.kind === 'message_chunk' && e.event.role === 'user'), true)

      // Sending prompt to archived session -> 409 SESSION_ARCHIVED
      const archPromptRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid, text: 'should reject' }),
        }),
      )
      assert.equal(archPromptRes.status, 409)
      const archPromptBody = (await archPromptRes.json()) as { ok: boolean; code: string }
      assert.equal(archPromptBody.ok, false)
      assert.equal(archPromptBody.code, 'SESSION_ARCHIVED')

      // Delete removes from listSessions() and deletes persisted file on disk (and is idempotent)
      const delRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionDelete}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid }),
        }),
      )
      assert.equal(delRes.status, 200)
      assert.equal(service.listSessions().length, 0)
      assert.equal(existsSync(persistedPath), false)

      const delAgain = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionDelete}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sid }),
        }),
      )
      assert.equal(delAgain.status, 200)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('restoreSession enforces CWD_MISSING, skips eager spawn, and lazily respawns with resume + openSession fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-restore-'))
    const repoA = join(dir, 'repo-a')
    const repoMissing = join(dir, 'repo-missing')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoMissing, { recursive: true })

    let spawnCount = 0
    let resumeAttempts = 0
    let failNextResume = false
    let sessionCounter = 0
    const createResumeCapableChild = (): ManagedChildProcess => {
      spawnCount += 1
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
      }
      let buf = ''
      clientToAgent.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>
            if (msg.method === 'initialize') {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: 'Resume Mock', version: '1.5.30' },
                  agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
                  authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
                },
              })
            } else if (msg.method === 'session/new') {
              sessionCounter += 1
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `native-sess-${sessionCounter}`, configOptions: [] },
              })
            } else if (msg.method === 'session/resume') {
              resumeAttempts += 1
              const p = msg.params as { sessionId: string }
              if (failNextResume) {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32002, message: 'session expired' },
                })
              } else {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { sessionId: p.sessionId, configOptions: [] },
                })
              }
            } else if (msg.method === 'session/prompt') {
              const p = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: p.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: `m-${Date.now()}`,
                    content: { type: 'text', text: `echo:${p.sessionId}:${p.prompt?.[0]?.text ?? ''}` },
                  },
                },
              })
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            } else if (msg.method === 'session/close') {
              send({ jsonrpc: '2.0', id: msg.id, result: null })
            }
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: createResumeCapableChild,
    })
    const handler = createAcpFetchHandler(service)

    try {
      // 1. Deleted cwd blocks restore with 409 CWD_MISSING
      const sMissing = await service.createSession({ driverId: 'agy', cwd: repoMissing })
      await service.archiveSession(sMissing.sessionId)
      safeRemoveTree(repoMissing)

      const missingRestoreRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionRestore}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sMissing.sessionId }),
        }),
      )
      assert.equal(missingRestoreRes.status, 409)
      const missingBody = (await missingRestoreRes.json()) as { ok: boolean; code: string }
      assert.equal(missingBody.ok, false)
      assert.equal(missingBody.code, 'CWD_MISSING')

      // 2. Existing cwd restores without spawning, then lazily respawns via session/resume
      const sA = await service.createSession({ driverId: 'agy', cwd: repoA })
      const spawnsAfterCreate = spawnCount
      await service.archiveSession(sA.sessionId)

      const restoreRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionRestore}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: sA.sessionId }),
        }),
      )
      assert.equal(restoreRes.status, 200)
      const restoredBody = (await restoreRes.json()) as { ok: boolean; session: { archived: boolean } }
      assert.equal(restoredBody.ok, true)
      assert.equal(restoredBody.session.archived, false)
      assert.equal(spawnCount, spawnsAfterCreate, 'restoreSession must not eagerly spawn a subprocess')

      await service.sendPrompt({ sessionId: sA.sessionId, text: 'after resume' })
      assert.equal(spawnCount, spawnsAfterCreate + 1)
      assert.equal(resumeAttempts, 1)
      const evAfterResume = service.getSessionEvents(sA.sessionId).events
      assert.equal(
        evAfterResume.some(
          (e) =>
            e.event.kind === 'message_chunk' &&
            e.event.role === 'assistant' &&
            e.event.text.includes('echo:native-sess-2:after resume'),
        ),
        true,
      )

      // 3. When session/resume fails on next lazy respawn, falls back cleanly to session/new
      //    and injects <METIS_SESSION_RECOVERY_DIGEST> before the continuation prompt (Invariant I6)
      await service.archiveSession(sA.sessionId)
      await service.restoreSession(sA.sessionId)
      failNextResume = true
      await service.sendPrompt({ sessionId: sA.sessionId, text: 'after fallback' })
      assert.equal(resumeAttempts, 2)
      const evAfterFallback = service.getSessionEvents(sA.sessionId).events
      assert.equal(
        evAfterFallback.some(
          (e) =>
            e.event.kind === 'message_chunk' &&
            e.event.role === 'assistant' &&
            e.event.text.includes('echo:native-sess-3:') &&
            e.event.text.includes('<METIS_SESSION_RECOVERY_DIGEST>') &&
            e.event.text.includes('after fallback'),
        ),
        true,
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('applies adaptive 60s low-quota cooldown, reset-boundary refresh, and manual 15s cooldown metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-adaptive-quota-'))
    let clock = 1_000_000
    let usageCalls = 0
    let nextRemainingPct = 80 // healthy (20% used)
    let nextResetsAt = new Date(clock + 3_600_000).toISOString()

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'usage') {
          usageCalls += 1
          return {
            ok: true,
            stdout: `Gemini Models\tWeekly Limit Remaining\t${nextRemainingPct}%\t${nextResetsAt}\n`,
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
      probeClient: async () => ({
        capabilities: {
          protocolVersion: 1,
          agentName: 'Antigravity ACP Server',
          agentVersion: '1.5.30',
          supportsList: true,
          supportsLoad: true,
          supportsResume: true,
          supportsFork: true,
          supportsClose: true,
          supportsDelete: false,
          supportsAdditionalDirectories: true,
          supportsImagePrompt: true,
          supportsAudioPrompt: true,
          supportsEmbeddedContext: true,
          supportsHttpMcp: true,
          supportsStdioMcp: true,
          supportsLogout: true,
          supportsAuthStatus: false,
          supportsQuotaStatus: false,
          supportsSubagents: false,
        },
        authMethods: [],
      }),
    })
    const handler = createAcpFetchHandler(service)

    try {
      await service.connectEngine('agy')
      assert.equal(usageCalls, 1)

      // 1) Manual refresh within 15s returns skippedByCooldown + exact cooldownRemainingMs
      clock += 5_000
      const coolRes = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.quota}?driverId=agy`))
      const coolBody = (await coolRes.json()) as {
        refreshed: boolean
        skippedByCooldown: boolean
        cooldownRemainingMs: number
        results: Record<string, { skippedByCooldown: boolean; cooldownRemainingMs: number }>
        engines: Array<{ id: string; status: string; quotaCooldownUntilMs?: number }>
      }
      assert.equal(coolRes.status, 200)
      assert.equal(coolBody.refreshed, false)
      assert.equal(coolBody.skippedByCooldown, true)
      assert.equal(coolBody.cooldownRemainingMs, 10_000)
      assert.equal(coolBody.results.agy?.skippedByCooldown, true)
      assert.equal(coolBody.results.agy?.cooldownRemainingMs, 10_000)
      assert.equal(coolBody.engines[0]?.quotaCooldownUntilMs, 1_015_000)
      assert.equal(usageCalls, 1)

      // 2) Healthy quota (20% used): auto refresh at +60s stays quiet; manual refresh switches to low quota (15% remaining -> 85% used)
      clock += 60_000 // 1_065_000 (65s since probe)
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 1)

      nextRemainingPct = 15 // 85% used -> low quota (< 20% remaining)
      const lowManualRes = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.quota}?driverId=agy`))
      const lowManualBody = (await lowManualRes.json()) as {
        refreshed: boolean
        skippedByCooldown: boolean
        cooldownRemainingMs: number
      }
      assert.equal(lowManualBody.refreshed, true)
      assert.equal(lowManualBody.skippedByCooldown, false)
      assert.equal(lowManualBody.cooldownRemainingMs, 0)
      assert.equal(usageCalls, 2)

      // 3) Adaptive 60s cooldown when remaining <= 20%: skipped at +30s, runs at +60s
      clock += 30_000
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 2)

      nextRemainingPct = 90 // back to healthy, with a soon reset boundary
      const resetTargetMs = clock + 30_000 + 40_000 // 40s after the upcoming probe
      nextResetsAt = new Date(resetTargetMs).toISOString()
      clock += 30_000 // total +60s since low-quota probe
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 3)

      // 4) Reset-boundary awareness: healthy quota normally waits 5m, but crossing resetsAt + 5s allows auto refresh (down to 15s floor)
      clock = resetTargetMs + 5_000 // exact grace boundary: not strictly > resetMs + 5_000
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 3)

      nextResetsAt = new Date(clock + 3_600_000).toISOString()
      clock = resetTargetMs + 5_001 // strictly past resetMs + 5_000, elapsed 45_001ms >= 15s floor
      await service.refreshQuota('agy', { mode: 'auto' })
      assert.equal(usageCalls, 4)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('propagates auth_required status during quota refresh and restores ready status upon recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-auth-prop-'))
    let clock = 2_000_000
    let mode: 'ok' | 'auth_required' = 'ok'

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'usage') {
          if (mode === 'auth_required') {
            return { ok: false, stdout: '', stderr: 'Authentication required: please sign in again' }
          }
          return {
            ok: true,
            stdout: 'Gemini Models\tWeekly Limit Remaining\t92%\t2026-12-20T15:48:53Z\n',
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
      probeClient: async () => ({
        capabilities: {
          protocolVersion: 1,
          agentName: 'Antigravity ACP Server',
          agentVersion: '1.5.30',
          supportsList: true,
          supportsLoad: true,
          supportsResume: true,
          supportsFork: true,
          supportsClose: true,
          supportsDelete: false,
          supportsAdditionalDirectories: true,
          supportsImagePrompt: true,
          supportsAudioPrompt: true,
          supportsEmbeddedContext: true,
          supportsHttpMcp: true,
          supportsStdioMcp: true,
          supportsLogout: true,
          supportsAuthStatus: false,
          supportsQuotaStatus: false,
          supportsSubagents: false,
        },
        authMethods: [],
      }),
    })
    const handler = createAcpFetchHandler(service)

    try {
      await service.connectEngine('agy')
      const revBefore = service.getQuotaRevision()

      // Session expires -> quota probe returns auth_required
      mode = 'auth_required'
      clock += 20_000
      const authRes = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.quota}?driverId=agy`))
      const authBody = (await authRes.json()) as {
        refreshed: boolean
        error?: string
        quotaRevision: number
        engines: Array<{ id: string; status: string; reason?: string }>
      }
      assert.equal(authRes.status, 200)
      assert.equal(authBody.refreshed, true)
      assert.equal(authBody.engines[0]?.status, 'auth_required')
      assert.match(authBody.engines[0]?.reason ?? '', /Authentication required/i)
      assert.match(authBody.error ?? '', /Authentication required/i)
      assert.equal(authBody.quotaRevision > revBefore, true)

      const listWhileAuth = await service.listEngines({ probe: false })
      assert.equal(listWhileAuth.find((e) => e.id === 'agy')?.status, 'auth_required')

      // User logs back in -> next refresh succeeds and restores ready + clears stale reason
      mode = 'ok'
      clock += 20_000
      const okRes = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.quota}?driverId=agy`))
      const okBody = (await okRes.json()) as {
        refreshed: boolean
        error?: string
        quotaRevision: number
        engines: Array<{ id: string; status: string; reason?: string; quota?: { pools: unknown[] } }>
      }
      assert.equal(okBody.refreshed, true)
      assert.equal(okBody.error, undefined)
      assert.equal(okBody.engines[0]?.status, 'ready')
      assert.equal(okBody.engines[0]?.reason, undefined)
      assert.equal((okBody.engines[0]?.quota?.pools.length ?? 0) > 0, true)
      assert.equal(okBody.quotaRevision > authBody.quotaRevision, true)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('performs non-blocking cold warmup on listEngines with quotaRefreshing and in-flight dedup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-warmup-'))
    const configFile = join(dir, 'acp-engines.json')
    writeFileSync(
      configFile,
      JSON.stringify({ version: 1, engines: { agy: { enabled: true } }, customDrivers: [] }),
      'utf8',
    )

    let clock = 3_000_000
    let usageCalls = 0
    let releaseUsage!: () => void
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve
    })

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.5.30\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'models') {
          return { ok: true, stdout: 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'usage') {
          usageCalls += 1
          await usageGate
          return {
            ok: true,
            stdout: 'Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-20T15:48:53Z\n',
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
    })
    const handler = createAcpFetchHandler(service)

    try {
      // listEngines must NOT block on usageGate; returns immediately with quotaRefreshing: true
      const res1 = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.engines}`))
      const body1 = (await res1.json()) as {
        engines: Array<{ id: string; status: string; quotaRefreshing?: boolean; quota?: unknown }>
      }
      const agy1 = body1.engines.find((e) => e.id === 'agy')
      assert.equal(agy1?.status, 'ready')
      assert.equal(agy1?.quotaRefreshing, true)
      assert.equal(agy1?.quota, undefined)
      assert.equal(usageCalls, 1)

      // Second listEngines while in flight must deduplicate (no extra CLI spawn)
      const engines2 = await service.listEngines({ probe: false })
      assert.equal(engines2.find((e) => e.id === 'agy')?.quotaRefreshing, true)
      assert.equal(usageCalls, 1)

      // Manual quota refresh while in flight joins the existing flight without spawning another CLI process
      const manualPromise = service.refreshQuotaDetailed('agy', { mode: 'manual' })
      releaseUsage()
      const manualResult = await manualPromise
      assert.equal(usageCalls, 1)
      assert.equal(manualResult.refreshed, true)
      assert.equal(manualResult.results.agy?.joinedInFlight, true)
      assert.equal(manualResult.quotas.agy?.pools[0]?.meters[0]?.usedPercent, 12)

      // Subsequent listEngines reports hydrated quota, quotaRefreshing: false, and active manual cooldown window
      const engines3 = await service.listEngines({ probe: false })
      const agy3 = engines3.find((e) => e.id === 'agy')
      assert.equal(agy3?.quotaRefreshing, false)
      assert.equal(agy3?.quota?.pools[0]?.meters[0]?.usedPercent, 12)
      assert.equal(agy3?.quotaCooldownUntilMs, clock + 15_000)
    } finally {
      releaseUsage()
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('propagates post-turn and error-triggered quota updates to active sessions via events and engine summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-postturn-quota-'))
    let clock = 4_000_000
    let usageCalls = 0
    let nextPct = 75
    let failPromptWithQuotaError = false

    const createQuotaTestChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
      }
      let buf = ''
      clientToAgent.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>
            if (msg.method === 'initialize') {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
                  agentCapabilities: { sessionCapabilities: { close: {} } },
                  authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
                },
              })
            } else if (msg.method === 'session/new') {
              send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'q-sess-1', configOptions: [] } })
            } else if (msg.method === 'session/prompt') {
              const p = msg.params as { sessionId: string }
              if (failPromptWithQuotaError) {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: 429, message: 'Too Many Requests: quota exceeded' },
                })
              } else {
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: p.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Done' },
                    },
                  },
                })
                send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              }
            } else if (msg.method === 'session/close') {
              send({ jsonrpc: '2.0', id: msg.id, result: null })
            }
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: createQuotaTestChild,
      execCommand: async (cmd, args) => {
        if (cmd === 'agy' && args[0] === 'usage') {
          usageCalls += 1
          return {
            ok: true,
            stdout: `Gemini Models\tWeekly Limit Remaining\t${nextPct}%\t2026-12-20T15:48:53Z\n`,
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
    })

    try {
      const session = await service.createSession({ driverId: 'agy', cwd: dir })

      // 1) Successful prompt triggers background post-turn auto quota refresh and propagates quota_update + engine summary
      await service.sendPrompt({ sessionId: session.sessionId, text: 'hello' })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(usageCalls, 1)

      const ev1 = service.getSessionEvents(session.sessionId, 0)
      const quotaEvents1 = ev1.events.filter((e) => e.event.kind === 'quota_update')
      assert.equal(quotaEvents1.length, 1)
      assert.equal(ev1.engine?.id, 'agy')
      assert.equal(ev1.engine?.quota?.pools[0]?.meters[0]?.usedPercent, 25)

      // 2) Within 5m healthy cooldown (but past 15s floor), a quota/rate-limit prompt error bypasses 5m auto cooldown
      clock += 30_000
      nextPct = 0 // exhausted
      failPromptWithQuotaError = true
      await assert.rejects(() => service.sendPrompt({ sessionId: session.sessionId, text: 'hit limit' }))
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(usageCalls, 2)

      const ev2 = service.getSessionEvents(session.sessionId, ev1.session.lastSeq)
      assert.equal(ev2.events.some((e) => e.event.kind === 'quota_update'), true)
      assert.equal(ev2.engine?.quota?.pools[0]?.meters[0]?.usedPercent, 100)
      assert.equal(ev2.engine?.quota?.pools[0]?.state, 'exhausted')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('resolves canonical config aliases without rewriting model, mode, or unknown ids to effort', () => {
    const options = [
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium' },
      { id: 'permission_mode', category: 'mode', currentValue: 'default' },
      { id: 'model_id', category: 'model', currentValue: 'default' },
    ]
    assert.equal(
      resolveHostConfigOptionId(options, 'thought_level', ['thought_level', 'reasoning_effort']),
      'reasoning_effort',
    )
    assert.equal(
      resolveHostConfigOptionId(options, 'model', ['thought_level', 'reasoning_effort']),
      'model_id',
    )
    assert.equal(
      resolveHostConfigOptionId(options, 'mode', ['thought_level', 'reasoning_effort']),
      'permission_mode',
    )
    assert.equal(
      resolveHostConfigOptionId(options, 'custom_option', ['thought_level', 'reasoning_effort']),
      'custom_option',
    )
  })

  it('coalesces >2000 streaming token chunks across turns, preserves turn 1 across reload, and signals resetRequired on regressed sinceSeq', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-coalesce-'))
    const createChunkyChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
      }
      let buf = ''
      let turnIndex = 0
      clientToAgent.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>
            if (msg.method === 'initialize') {
              send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
            } else if (msg.method === 'session/new') {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: 'drv-chunky-1',
                  configOptions: [
                    {
                      id: 'reasoning_effort',
                      category: 'thought_level',
                      currentValue: 'medium',
                      options: [
                        { value: 'low', name: 'Low' },
                        { value: 'medium', name: 'Medium' },
                        { value: 'high', name: 'High' },
                      ],
                    },
                  ],
                },
              })
            } else if (msg.method === 'session/set_config_option') {
              const p = msg.params as { configId: string; value: string }
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: p.configId,
                      category: 'thought_level',
                      currentValue: p.value,
                    },
                  ],
                },
              })
            } else if (msg.method === 'session/prompt') {
              turnIndex += 1
              const sid = (msg.params as { sessionId: string }).sessionId
              // Emit 1,200 tiny token chunks per turn (2,400+ raw chunks over 2 turns)
              for (let i = 0; i < 1_200; i += 1) {
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: i === 0 ? `T${turnIndex}:` : 'x' },
                    },
                  },
                })
              }
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            }
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service1 = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: createChunkyChild,
    })

    try {
      const created = await service1.createSession({ driverId: 'agy', cwd: dir })

      // Verify logical configId resolution ('thought_level' -> 'reasoning_effort')
      assert.equal(
        resolveHostConfigOptionId(
          [
            { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium' },
            { id: 'model_id', category: 'model', currentValue: 'default' },
          ],
          'thought_level',
        ),
        'reasoning_effort',
      )
      const cfgAfter = await service1.setConfigOption({
        sessionId: created.sessionId,
        configId: 'thought_level',
        value: 'high',
      })
      assert.equal(cfgAfter[0]?.id, 'reasoning_effort')
      assert.equal(cfgAfter[0]?.currentValue, 'high')

      await service1.sendPrompt({ sessionId: created.sessionId, text: 'FIRST_TURN_PROMPT' })
      await service1.sendPrompt({ sessionId: created.sessionId, text: 'SECOND_TURN_PROMPT' })

      // Coalesced history collapses 2,400+ raw token chunks into a tiny handful of envelopes
      const full1 = service1.getSessionEvents(created.sessionId, 0)
      assert.ok(full1.events.length < 30, `expected coalesced events < 30, got ${full1.events.length}`)
      const userTexts1 = full1.events
        .filter((e) => e.event.kind === 'message_chunk' && e.event.role === 'user')
        .map((e) => (e.event.kind === 'message_chunk' ? e.event.text : ''))
      assert.deepEqual(userTexts1, ['FIRST_TURN_PROMPT', 'SECOND_TURN_PROMPT'])
      const assistantTexts1 = full1.events
        .filter((e) => e.event.kind === 'message_chunk' && e.event.role === 'assistant')
        .map((e) => (e.event.kind === 'message_chunk' ? e.event.text : ''))
      assert.equal(assistantTexts1.length, 2)
      assert.ok(assistantTexts1[0]?.startsWith('T1:') && assistantTexts1[0].length === 3 + 1199)
      assert.ok(assistantTexts1[1]?.startsWith('T2:') && assistantTexts1[1].length === 3 + 1199)

      // Regressed cursor (client sinceSeq > server lastSeq) triggers resetRequired: true with full coalesced replay
      const regressed = service1.getSessionEvents(created.sessionId, full1.session.lastSeq + 500)
      assert.equal(regressed.resetRequired, true)
      assert.equal(regressed.events.length, full1.events.length)

      await service1.dispose()

      // Reload from disk: Turn 1 and Turn 2 are BOTH intact without truncation
      const service2 = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        spawnImpl: createChunkyChild,
      })
      try {
        await service2.ensurePersistedSessionsLoaded()
        const reloaded = service2.getSessionEvents(created.sessionId, 0)
        const reloadedUsers = reloaded.events
          .filter((e) => e.event.kind === 'message_chunk' && e.event.role === 'user')
          .map((e) => (e.event.kind === 'message_chunk' ? e.event.text : ''))
        assert.deepEqual(reloadedUsers, ['FIRST_TURN_PROMPT', 'SECOND_TURN_PROMPT'])
        assert.equal(
          coalesceSessionEvents(reloaded.events).length,
          reloaded.events.length,
        )
        const firstAssistantSeq = reloaded.events.find(
          (e) => e.event.kind === 'message_chunk' && e.event.role === 'assistant',
        )?.seq
        assert.ok(firstAssistantSeq !== undefined && firstAssistantSeq > 2)
        const staleCursor = service2.getSessionEvents(
          created.sessionId,
          firstAssistantSeq - 1,
        )
        assert.equal(staleCursor.resetRequired, true)
        assert.equal(staleCursor.events.length, reloaded.events.length)
        const caughtUp = service2.getSessionEvents(
          created.sessionId,
          reloaded.session.lastSeq,
        )
        assert.equal(caughtUp.resetRequired, undefined)
        assert.equal(caughtUp.events.length, 0)
      } finally {
        await service2.dispose()
      }
    } finally {
      await service1.dispose()
      safeRemoveTree(dir)
    }
  })

  it('coalesceSessionEvents preserves earliest timestamp across thought_chunk, assistant message_chunk, chunked session_message, and tool_call updates', () => {
    const coalesced = coalesceSessionEvents([
      {
        seq: 1,
        timestamp: 1_000,
        event: { kind: 'thought_chunk', sessionId: 's1', messageId: 'th-1', text: 'Plan ' },
      },
      {
        seq: 2,
        timestamp: 1_450,
        event: { kind: 'thought_chunk', sessionId: 's1', messageId: 'th-1', text: 'step 1' },
      },
      {
        seq: 3,
        timestamp: 2_000,
        event: {
          kind: 'tool_call',
          sessionId: 's1',
          tool: { toolCallId: 'tc-1', name: 'read_file', status: 'in_progress', rawInput: { Path: 'a.ts' } },
        },
      },
      {
        seq: 4,
        timestamp: 2_750,
        event: {
          kind: 'tool_call',
          sessionId: 's1',
          tool: { toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: 'ok' },
        },
      },
      {
        seq: 5,
        timestamp: 3_000,
        event: { kind: 'message_chunk', sessionId: 's1', role: 'assistant', messageId: 'm-1', text: 'Hello ' },
      },
      {
        seq: 6,
        timestamp: 3_900,
        event: { kind: 'message_chunk', sessionId: 's1', role: 'assistant', messageId: 'm-1', text: 'world' },
      },
      {
        seq: 7,
        timestamp: 4_000,
        event: {
          kind: 'session_message',
          sessionId: 's1',
          role: 'child_reply',
          messageId: 'sm-1',
          isChunk: true,
          text: 'Part 1 ',
        },
      },
      {
        seq: 8,
        timestamp: 4_600,
        event: {
          kind: 'session_message',
          sessionId: 's1',
          role: 'child_reply',
          messageId: 'sm-1',
          isChunk: true,
          text: 'Part 2',
        },
      },
    ])

    assert.equal(coalesced.length, 4)
    assert.deepEqual(
      coalesced.map((e) => ({ seq: e.seq, timestamp: e.timestamp, kind: e.event.kind })),
      [
        { seq: 2, timestamp: 1_000, kind: 'thought_chunk' },
        { seq: 4, timestamp: 2_000, kind: 'tool_call' },
        { seq: 6, timestamp: 3_000, kind: 'message_chunk' },
        { seq: 8, timestamp: 4_000, kind: 'session_message' },
      ],
    )
    assert.equal(coalesced[0]?.event.kind === 'thought_chunk' && coalesced[0].event.text, 'Plan step 1')
    assert.equal(coalesced[1]?.event.kind === 'tool_call' && coalesced[1].event.tool.status, 'completed')
    assert.equal(coalesced[1]?.event.kind === 'tool_call' && coalesced[1].event.tool.rawOutput, 'ok')
    assert.equal(coalesced[2]?.event.kind === 'message_chunk' && coalesced[2].event.text, 'Hello world')
    assert.equal(coalesced[3]?.event.kind === 'session_message' && coalesced[3].event.text, 'Part 1 Part 2')
  })

  it('hydrateAgySubagentTranscript preserves JSONL timestamps instead of click-in time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-agy-ts-'))
    const workDir = join(dir, 'workspace')
    const brainDir = join(dir, 'brain')
    const parentDriverId = 'agy-parent-ts-1'
    const childDriverId = 'agy-child-ts-1'
    mkdirSync(workDir, { recursive: true })
    mkdirSync(join(brainDir, parentDriverId, '.system_generated', 'subagents'), { recursive: true })
    mkdirSync(join(brainDir, childDriverId, '.system_generated', 'logs'), { recursive: true })

    const t0 = Date.parse('2026-12-18T03:00:00.000Z')
    const t1 = Date.parse('2026-12-18T03:00:04.000Z')
    const t2 = Date.parse('2026-12-18T03:00:07.000Z')
    const t3 = Date.parse('2026-12-18T03:00:12.000Z')
    // Simulate user clicking into the finished subagent 2 hours later
    let clock = t3 + 2 * 60 * 60 * 1000

    writeFileSync(
      join(brainDir, parentDriverId, '.system_generated', 'subagents', `${childDriverId}.json`),
      JSON.stringify({
        conversationId: childDriverId,
        subagentDescriptor: { typeName: 'research', role: 'History Worker' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 1,
        createdAt: new Date(t0).toISOString(),
        updatedAt: new Date(t3).toISOString(),
      }),
      'utf8',
    )
    writeFileSync(
      join(brainDir, childDriverId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: new Date(t0).toISOString(),
          content: 'Check history.',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t1).toISOString(),
          thinking: 'Reading logs.',
          input_tokens: 400,
          output_tokens: 50,
          tool_calls: [{ name: 'read_file', args: { Path: '/repo/x.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date(t2).toISOString(),
          content: 'ok',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t3).toISOString(),
          input_tokens: 300,
          output_tokens: 80,
          content: 'Finished checking.',
        }),
      ].join('\n'),
      'utf8',
    )

    const createDriverChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      let buf = ''
      clientToAgent.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string }
            if (msg.method === 'initialize') {
              agentToClient.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'agy' } },
                }) + '\n',
              )
            } else if (msg.method === 'session/new') {
              agentToClient.write(
                JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: parentDriverId } }) + '\n',
              )
            }
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        pid: 99101,
        stdin: clientToAgent,
        stdout: agentToClient,
        stderr: new PassThrough(),
        killed: false,
        exitCode: null,
        kill: () => true,
        on: () => {},
        once: () => {},
      } as unknown as ManagedChildProcess
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      agyBrainDir: brainDir,
      now: () => clock,
      spawnImpl: createDriverChild,
    })

    const handler = createAcpFetchHandler(service)
    try {
      await service.createSession({ driverId: 'agy', cwd: workDir })
      await handler(new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`))

      const childMetisId = makeAcpSubagentSessionId('agy', childDriverId)
      await service.hydrateSessionEvents(childMetisId, { force: true })

      const res = service.getSessionEvents(childMetisId, 0)
      assert.ok(res.events.length >= 5)
      // Every single hydrated event must carry its historical JSONL timestamp (NOT click-in clock)
      for (const env of res.events) {
        assert.ok(env.timestamp <= t3, `expected timestamp <= ${t3}, got ${env.timestamp} for ${env.event.kind}`)
        assert.ok(env.timestamp >= t0, `expected timestamp >= ${t0}, got ${env.timestamp} for ${env.event.kind}`)
      }
      const delegated = res.events.find((e) => e.event.kind === 'session_message' && e.event.role === 'delegated_task')
      const thought = res.events.find((e) => e.event.kind === 'thought_chunk')
      const tool = res.events.find((e) => e.event.kind === 'tool_call')
      const assistant = res.events.find((e) => e.event.kind === 'message_chunk' && e.event.role === 'assistant')
      assert.equal(delegated?.timestamp, t0)
      assert.equal(thought?.timestamp, t1)
      // Coalesced tool_call preserves earliest (start) timestamp t1
      assert.equal(tool?.timestamp, t1)
      assert.equal(assistant?.timestamp, t3)
      // Subagent lastTelemetry.completedAtMs must NOT jump to click-in time
      assert.equal(res.session.lastTelemetry?.completedAtMs, t3)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('records state_update running/idle boundaries with accurate turn start and end timestamps for v1 and v2 prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-turn-bounds-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    let clock = 50_000

    const createV2NoRunningChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      let buf = ''
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
      }
      clientToAgent.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
            if (msg.method === 'initialize') {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 2, agentCapabilities: {}, agentInfo: { name: 'v2-mock' } },
              })
            } else if (msg.method === 'session/new') {
              send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-v2-1' } })
            } else if (msg.method === 'session/prompt') {
              const sid = String(msg.params?.sessionId ?? '')
              send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'ack-1' } })
              // Advance clock as streaming progresses (driver never emits state_update: running)
              setImmediate(() => {
                clock += 2_000
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First ' } },
                  },
                })
                clock += 3_000
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second' } },
                  },
                })
                clock += 1_000
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
                  },
                })
              })
            }
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        pid: 99102,
        stdin: clientToAgent,
        stdout: agentToClient,
        stderr: new PassThrough(),
        killed: false,
        exitCode: null,
        kill: () => true,
        on: () => {},
        once: () => {},
      } as unknown as ManagedChildProcess
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: createV2NoRunningChild,
    })

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: workDir })
      clock = 60_000
      await service.sendPrompt({ sessionId: created.sessionId, text: 'Run turn' })

      const replay = service.getSessionEvents(created.sessionId, 0)
      const runningEvents = replay.events.filter(
        (e) => e.event.kind === 'state_update' && e.event.state === 'running',
      )
      const idleEvents = replay.events.filter(
        (e) => e.event.kind === 'state_update' && e.event.state === 'idle',
      )
      const assistantEvents = replay.events.filter(
        (e) => e.event.kind === 'message_chunk' && e.event.role === 'assistant',
      )

      assert.equal(runningEvents.length, 1)
      assert.equal(runningEvents[0]?.timestamp, 60_000)
      assert.equal(assistantEvents.length, 1)
      // Coalesced assistant chunk preserves earliest chunk timestamp (62_000), NOT final chunk (65_000)
      assert.equal(assistantEvents[0]?.timestamp, 62_000)
      assert.equal(idleEvents.length, 1)
      assert.equal(idleEvents[0]?.timestamp, 66_000)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('ensureSessionLive restores persisted thoughtLevel across idle-reap and service restart, skips invalid values, and survives driver rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-effort-resume-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    let clock = 10_000

    const setConfigCalls: Array<{ sessionId: string; configId: string; value: unknown }> = []
    let resumeEffortOptions: Array<{ value: string; name: string }> = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ]
    let rejectSetConfigOnResume = false
    let resumeCount = 0

    const createResumeEffortChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      let seq = 0
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Effort Resume ACP', version: '1.5.30' },
                agentCapabilities: {
                  sessionCapabilities: { close: {}, resume: {}, list: {} },
                },
              },
            })
          } else if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: `driver-effort-${++seq}`,
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    type: 'select',
                    currentValue: 'gemini-4-hydrogen',
                    options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
                  },
                  {
                    id: 'thought_level',
                    name: 'Thinking Level',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'high',
                    options: [
                      { value: 'low', name: 'Low' },
                      { value: 'medium', name: 'Medium' },
                      { value: 'high', name: 'High' },
                    ],
                  },
                ],
              },
            })
          } else if (msg.method === 'session/resume') {
            resumeCount += 1
            const p = msg.params as { sessionId: string }
            // Simulate driver resetting thought_level back to its default 'high' on resume
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: p.sessionId,
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    type: 'select',
                    currentValue: 'gemini-4-hydrogen',
                    options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
                  },
                  {
                    id: 'thought_level',
                    name: 'Thinking Level',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'high',
                    options: resumeEffortOptions,
                  },
                ],
              },
            })
          } else if (msg.method === 'session/set_config_option') {
            const p = msg.params as { sessionId: string; configId: string; value: unknown }
            setConfigCalls.push({ sessionId: p.sessionId, configId: p.configId, value: p.value })
            if (rejectSetConfigOnResume && resumeCount > 0) {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'effort restore rejected' },
              })
            } else {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: 'model',
                      name: 'Model',
                      type: 'select',
                      currentValue: 'gemini-4-hydrogen',
                      options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
                    },
                    {
                      id: p.configId,
                      name: 'Thinking Level',
                      category: 'thought_level',
                      type: 'select',
                      currentValue: p.value,
                      options: resumeEffortOptions,
                    },
                  ],
                },
              })
            }
          } else if (msg.method === 'session/prompt') {
            const p = msg.params as { sessionId: string }
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: p.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-ok',
                  content: { type: 'text', text: 'OK' },
                },
              },
            })
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn' },
            })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service1 = new MetisAcpService({
      configFile,
      now: () => clock,
      idleTimeoutMs: 5_000,
      spawnImpl: createResumeEffortChild,
    })

    let sid = ''
    try {
      const created = await service1.createSession({ driverId: 'agy', cwd: workDir })
      sid = created.sessionId
      assert.equal(created.thoughtLevel, 'high')

      // Set per-session effort to 'low'
      await service1.setConfigOption({
        sessionId: sid,
        configId: 'thought_level',
        value: 'low',
      })
      assert.equal(service1.getSessionEvents(sid).session.thoughtLevel, 'low')

      // 1. Idle-reap the subprocess, then prompt again -> ensureSessionLive must restore 'low'
      clock += 10_000
      const reaped = await service1.reapIdleSessions()
      assert.ok(reaped.includes(sid))

      setConfigCalls.length = 0
      await service1.sendPrompt({ sessionId: sid, text: 'After idle reap' })
      assert.equal(resumeCount, 1)
      assert.deepEqual(
        setConfigCalls.map((c) => ({ configId: c.configId, value: c.value })),
        [{ configId: 'thought_level', value: 'low' }],
      )
      const afterIdleResume = service1.getSessionEvents(sid).session
      assert.equal(afterIdleResume.thoughtLevel, 'low')
      assert.equal(
        afterIdleResume.configOptions.find((o) => o.id === 'thought_level')?.currentValue,
        'low',
      )
    } finally {
      await service1.dispose()
    }

    // 2. Restart service from persisted disk state -> ensureSessionLive must restore 'low' again
    const service2 = new MetisAcpService({
      configFile,
      now: () => (clock += 1_000),
      idleTimeoutMs: 5_000,
      spawnImpl: createResumeEffortChild,
    })
    try {
      await service2.ensurePersistedSessionsLoaded()
      assert.equal(service2.getSessionEvents(sid).session.thoughtLevel, 'low')

      setConfigCalls.length = 0
      await service2.sendPrompt({ sessionId: sid, text: 'After restart' })
      assert.equal(resumeCount, 2)
      assert.deepEqual(
        setConfigCalls.map((c) => ({ configId: c.configId, value: c.value })),
        [{ configId: 'thought_level', value: 'low' }],
      )
      assert.equal(service2.getSessionEvents(sid).session.thoughtLevel, 'low')

      // 3. When driver rejects setConfigOption during resume, prompt still completes safely
      clock += 10_000
      await service2.reapIdleSessions()
      rejectSetConfigOnResume = true
      setConfigCalls.length = 0
      await service2.sendPrompt({ sessionId: sid, text: 'Driver rejects effort restore' })
      assert.equal(setConfigCalls.length, 1)
      assert.equal(service2.getSessionEvents(sid).session.thoughtLevel, 'high')

      // 4. When persisted effort is NOT valid for the resumed session's options, skip setConfigOption
      rejectSetConfigOnResume = false
      await service2.setConfigOption({
        sessionId: sid,
        configId: 'thought_level',
        value: 'low',
      })
      assert.equal(service2.getSessionEvents(sid).session.thoughtLevel, 'low')
      clock += 10_000
      await service2.reapIdleSessions()
      resumeEffortOptions = [
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ]
      setConfigCalls.length = 0
      await service2.sendPrompt({ sessionId: sid, text: 'Invalid persisted effort' })
      assert.equal(setConfigCalls.length, 0)
      assert.equal(service2.getSessionEvents(sid).session.thoughtLevel, 'high')
    } finally {
      await service2.dispose()
      safeRemoveTree(dir)
    }
  })

  it('persists and restores boolean thoughtLevel config options across ACP resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-resume-bool-effort-'))
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    let clock = 1_750_000_000_000
    const setConfigCalls: Array<{ configId: string; value: unknown }> = []

    const createBoolEffortChild = () => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      let buf = ''
      const send = (obj: unknown) => {
        agentToClient.write(`${JSON.stringify(obj)}\n`)
      }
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
            id?: number
            method?: string
            params?: Record<string, unknown>
          }
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'agy', version: '1.0.0' },
                agentCapabilities: { loadSession: true },
              },
            })
          } else if (msg.method === 'session/new' || msg.method === 'session/load') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'drv-bool-effort',
                configOptions: [
                  {
                    id: 'thought_level',
                    name: 'Thinking',
                    category: 'reasoning',
                    type: 'boolean',
                    currentValue: true,
                  },
                ],
              },
            })
          } else if (msg.method === 'session/set_config_option') {
            const p = msg.params as { configId: string; value: unknown }
            setConfigCalls.push({ configId: p.configId, value: p.value })
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: [
                  {
                    id: p.configId,
                    name: 'Thinking',
                    category: 'reasoning',
                    type: 'boolean',
                    currentValue: p.value,
                  },
                ],
              },
            })
          } else if (msg.method === 'session/prompt') {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      idleTimeoutMs: 5_000,
      spawnImpl: createBoolEffortChild,
    })
    try {
      const created = await service.createSession({ driverId: 'agy', cwd: workDir })
      assert.equal(created.thoughtLevel, 'true')

      await service.setConfigOption({
        sessionId: created.sessionId,
        configId: 'thought_level',
        value: false,
        type: 'boolean',
      })
      assert.equal(service.getSessionEvents(created.sessionId).session.thoughtLevel, 'false')

      clock += 10_000
      await service.reapIdleSessions()
      setConfigCalls.length = 0

      await service.sendPrompt({ sessionId: created.sessionId, text: 'After bool reap' })
      assert.deepEqual(setConfigCalls, [{ configId: 'thought_level', value: false }])
      const resumed = service.getSessionEvents(created.sessionId).session
      assert.equal(resumed.thoughtLevel, 'false')
      assert.equal(
        resumed.configOptions.find((o) => o.id === 'thought_level')?.currentValue,
        false,
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('hardens MCP permission grant keys (mcp:<server>:<tool>, null for unparsed lazy call) and enriches generic call_mcp_tool titles', async () => {
    // 1. Unit checks for permissionGrantKeyForRequest
    assert.equal(
      permissionGrantKeyForRequest({
        toolKind: 'execute',
        toolName: 'call_mcp_tool',
        title: 'call_mcp_tool',
        raw: {
          toolCall: {
            name: 'call_mcp_tool',
            kind: 'execute',
            rawInput: { ServerName: 'metis-work', ToolName: 'work_mutate', Arguments: {} },
          },
        },
      }),
      'mcp:metis-work:work_mutate',
    )
    assert.equal(
      permissionGrantKeyForRequest({
        toolKind: 'execute',
        toolName: 'call_mcp_tool',
        title: 'call_mcp_tool',
        raw: {
          toolCall: {
            name: 'call_mcp_tool',
            kind: 'execute',
            rawInput: {},
          },
        },
      }),
      null,
    )
    assert.equal(
      permissionGrantKeyForRequest(
        {
          toolKind: 'execute',
          toolName: 'mcp_probe_mcp_echo',
          title: 'Echo',
          raw: { toolCall: { name: 'mcp_probe_mcp_echo', kind: 'execute' } },
        },
        ['probe_mcp'],
      ),
      'mcp:probe_mcp:echo',
    )
    assert.equal(
      permissionGrantKeyForRequest({
        toolKind: 'execute',
        toolName: 'run_command',
        title: 'Run tests',
        raw: { toolCall: { name: 'run_command', kind: 'execute' } },
      }),
      'tool:run_command',
    )

    // 2. End-to-end: call_mcp_tool permission flow in MetisAcpService
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-mcp-perm-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    let permReqCounter = 0

    const createMcpPermChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const pendingByReqId = new Map<string, { promptId: unknown; sid: string }>()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.6.2' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'drv-mcp-perm-1', configOptions: [] },
            })
          } else if (msg.method === 'session/prompt') {
            const p = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
            const text = p.prompt?.[0]?.text ?? ''
            const reqId = `perm-mcp-${++permReqCounter}`
            pendingByReqId.set(reqId, { promptId: msg.id, sid: p.sessionId })
            const rawInput = text.includes('UNPARSED')
              ? {}
              : text.includes('READ_ONLY')
                ? { ServerName: 'metis-work', ToolName: 'work_query', Arguments: { op: 'list' } }
                : {
                    ServerName: 'metis-work',
                    ToolName: 'work_mutate',
                    Arguments: { op: 'update' },
                    toolSummary: 'Update task state',
                  }
            send({
              jsonrpc: '2.0',
              id: reqId,
              method: 'session/request_permission',
              params: {
                sessionId: p.sessionId,
                toolCall: {
                  toolCallId: `tc-${permReqCounter}`,
                  name: 'call_mcp_tool',
                  kind: 'execute',
                  title: 'call_mcp_tool',
                  rawInput,
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
          } else if (typeof msg.id === 'string' && pendingByReqId.has(msg.id)) {
            const holder = pendingByReqId.get(msg.id)!
            pendingByReqId.delete(msg.id)
            send({
              jsonrpc: '2.0',
              id: holder.promptId,
              result: { stopReason: 'end_turn' },
            })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: createMcpPermChild,
    })

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: workDir })

      // A) work_query (mcp_read) auto-allowed even in default mode
      const readRes = await service.sendPrompt({ sessionId: created.sessionId, text: 'READ_ONLY' })
      assert.equal(readRes.stopReason, 'end_turn')
      assert.equal(service.getSessionSummary(created.sessionId)?.pendingPermissions.length, 0)

      // B) work_mutate (mcp_write) asks in default mode, enriches title, and records mcp:metis-work:work_mutate
      const mutatePrompt = service.sendPrompt({ sessionId: created.sessionId, text: 'MUTATE' })
      await new Promise((r) => setTimeout(r, 40))
      const pendingMutate = service.getSessionSummary(created.sessionId)?.pendingPermissions ?? []
      assert.equal(pendingMutate.length, 1)
      assert.equal(pendingMutate[0]?.title, 'metis-work / work_mutate — Update task state')
      service.respondPermission({
        sessionId: created.sessionId,
        requestId: pendingMutate[0]!.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await mutatePrompt

      const saved1 = JSON.parse(
        readFileSync(join(dir, 'acp-sessions', `${created.sessionId}.json`), 'utf8'),
      ) as { permissionGrants?: string[] }
      assert.deepEqual(saved1.permissionGrants, ['mcp:metis-work:work_mutate'])

      // Second work_mutate is auto-approved by session grant
      const mutateAgain = await service.sendPrompt({ sessionId: created.sessionId, text: 'MUTATE' })
      assert.equal(mutateAgain.stopReason, 'end_turn')

      // C) Unparsed call_mcp_tool (missing server/tool) MUST still ask and NEVER record tool:call_mcp_tool
      const unparsedPrompt = service.sendPrompt({ sessionId: created.sessionId, text: 'UNPARSED' })
      await new Promise((r) => setTimeout(r, 40))
      const pendingUnparsed = service.getSessionSummary(created.sessionId)?.pendingPermissions ?? []
      assert.equal(pendingUnparsed.length, 1)
      service.respondPermission({
        sessionId: created.sessionId,
        requestId: pendingUnparsed[0]!.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await unparsedPrompt

      const saved2 = JSON.parse(
        readFileSync(join(dir, 'acp-sessions', `${created.sessionId}.json`), 'utf8'),
      ) as { permissionGrants?: string[] }
      assert.deepEqual(saved2.permissionGrants, ['mcp:metis-work:work_mutate'])
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('passes sharedSpawnCwd to supervisor & probeClient lazily without creating acp-cwd in constructor, and exposes lastVerifiedVersion on agy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-cwd-isolation-'))
    const workDir = join(dir, 'project')
    mkdirSync(workDir, { recursive: true })
    const expectedSharedCwd = join(dir, 'acp-cwd')
    const spawnCwds: Array<string | undefined> = []

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === '--version') {
          return { ok: true, stdout: '1.6.2\n', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'usage') {
          return { ok: true, stdout: '{"groups":[]}', stderr: '' }
        }
        if (cmd === 'agy' && args[0] === 'models') {
          return { ok: true, stdout: '', stderr: '' }
        }
        return { ok: false, stdout: '', stderr: 'not found' }
      },
      spawnImpl: (spec) => {
        spawnCwds.push(spec.cwd)
        return createFakeAcpChild()
      },
    })

    try {
      // ADR 0008 §4: constructor & passive listEngines MUST NOT create acp-cwd on disk
      assert.equal(existsSync(expectedSharedCwd), false)
      const engines = await service.listEngines({ probe: false })
      assert.equal(existsSync(expectedSharedCwd), false)

      const agy = engines.find((e) => e.id === 'agy')
      assert.ok(agy)
      assert.equal(agy.lastVerifiedVersion, '1.6.2')

      // connectEngine probes via createProbeClientWithSpawn -> lazily creates sharedSpawnCwd & passes cwd
      await service.connectEngine('agy')
      assert.equal(existsSync(expectedSharedCwd), true)
      assert.equal(spawnCwds.length, 1)
      assert.equal(spawnCwds[0], expectedSharedCwd)

      // createSession spawns shared agy process via AcpSupervisor -> also uses sharedSpawnCwd
      await service.createSession({ driverId: 'agy', cwd: workDir })
      assert.equal(spawnCwds.length, 2)
      assert.equal(spawnCwds[1], expectedSharedCwd)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('retains inline mcpServers and catalog mcpServerNames across idle-reap and forkSession without persisting secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-inline-mcp-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    let clock = 100_000

    const rpcLog: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
    let forkCounter = 0

    const createInlineMcpChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      let sessCounter = 0
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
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
          if (msg.method) {
            rpcLog.push({ method: msg.method, params: msg.params ?? {} })
          }
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.6.2' },
                agentCapabilities: {
                  mcpCapabilities: { stdio: true, http: true },
                  sessionCapabilities: { close: {}, fork: {}, resume: {} },
                },
              },
            })
          } else if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `drv-inline-${++sessCounter}`, configOptions: [] },
            })
          } else if (msg.method === 'session/resume') {
            const p = msg.params as { sessionId: string }
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: p.sessionId, configOptions: [] },
            })
          } else if (msg.method === 'session/fork') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `drv-forked-${++forkCounter}`, configOptions: [] },
            })
          } else if (msg.method === 'session/prompt') {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const catalogProvider = {
      async listSanitizedServers() {
        return [{ name: 'cat_fs', transport: 'stdio' as const, enabled: true, estimatedSchemaBytes: 1_000 }]
      },
      async resolveServerSpecs(names: readonly string[]) {
        return names
          .filter((n) => n === 'cat_fs')
          .map(() => ({
            transport: 'stdio' as const,
            name: 'cat_fs',
            command: '/bin/cat-fs',
            args: ['--ro'],
            env: [{ name: 'CATALOG_TOKEN', value: 'catalog-secret-never-on-disk' }],
            estimatedSchemaBytes: 1_000,
          }))
      },
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      idleTimeoutMs: 5_000,
      mcpCatalogProvider: catalogProvider,
      spawnImpl: createInlineMcpChild,
    })

    try {
      // 1. Inline mcpServers session
      const inlineSpecs = [
        {
          transport: 'stdio' as const,
          name: 'inline_work',
          command: '/usr/local/bin/work-mcp',
          args: ['--data-dir', '/tmp/work'],
          env: [{ name: 'INLINE_API_KEY', value: 'inline-secret-never-on-disk' }],
          estimatedSchemaBytes: 1_500,
        },
      ]
      const inlineSession = await service.createSession({
        driverId: 'agy',
        cwd: workDir,
        mcpServers: inlineSpecs,
      })
      // Mutate caller's input after createSession to prove deep-clone isolation
      inlineSpecs[0]!.args[0] = '--mutated'
      inlineSpecs[0]!.env[0]!.value = 'mutated'

      // Summary & persisted JSON MUST NOT contain inline secrets, command, args, or env (ADR 0011)
      const inlineSummaryJson = JSON.stringify(inlineSession)
      assert.equal(inlineSummaryJson.includes('inline-secret-never-on-disk'), false)
      assert.equal(inlineSummaryJson.includes('/usr/local/bin/work-mcp'), false)
      const inlineDiskRaw = readFileSync(
        join(dir, 'acp-sessions', `${inlineSession.sessionId}.json`),
        'utf8',
      )
      assert.equal(inlineDiskRaw.includes('inline-secret-never-on-disk'), false)
      assert.equal(inlineDiskRaw.includes('/usr/local/bin/work-mcp'), false)
      assert.equal(inlineDiskRaw.includes('inlineMcpServers'), false)

      // Idle reap -> sendPrompt -> ensureSessionLive MUST re-mount inline mcpServers on session/resume
      clock += 10_000
      const reaped1 = await service.reapIdleSessions()
      assert.ok(reaped1.includes(inlineSession.sessionId))

      rpcLog.length = 0
      await service.sendPrompt({ sessionId: inlineSession.sessionId, text: 'after reap' })
      const inlineResumeRpc = rpcLog.find((r) => r.method === 'session/resume')
      assert.ok(inlineResumeRpc)
      assert.deepEqual(inlineResumeRpc.params.mcpServers, [
        {
          name: 'inline_work',
          command: '/usr/local/bin/work-mcp',
          args: ['--data-dir', '/tmp/work'],
          env: [{ name: 'INLINE_API_KEY', value: 'inline-secret-never-on-disk' }],
        },
      ])

      // forkSession inherits inline mcpServers, passes to session/fork, never writes secrets, and re-mounts on idle reap
      rpcLog.length = 0
      const forkedInline = await service.forkSession(inlineSession.sessionId)
      assert.equal(forkedInline.ok, true)
      assert.ok(forkedInline.sessionId)
      const forkInlineRpc = rpcLog.find((r) => r.method === 'session/fork')
      assert.ok(forkInlineRpc)
      assert.deepEqual(forkInlineRpc.params.mcpServers, [
        {
          name: 'inline_work',
          command: '/usr/local/bin/work-mcp',
          args: ['--data-dir', '/tmp/work'],
          env: [{ name: 'INLINE_API_KEY', value: 'inline-secret-never-on-disk' }],
        },
      ])
      const forkedInlineDiskRaw = readFileSync(
        join(dir, 'acp-sessions', `${forkedInline.sessionId}.json`),
        'utf8',
      )
      assert.equal(forkedInlineDiskRaw.includes('inline-secret-never-on-disk'), false)
      assert.equal(forkedInlineDiskRaw.includes('/usr/local/bin/work-mcp'), false)

      clock += 10_000
      await service.reapIdleSessions()
      rpcLog.length = 0
      await service.sendPrompt({ sessionId: forkedInline.sessionId, text: 'forked after reap' })
      const forkedInlineResumeRpc = rpcLog.find((r) => r.method === 'session/resume')
      assert.ok(forkedInlineResumeRpc)
      assert.deepEqual(forkedInlineResumeRpc.params.mcpServers, [
        {
          name: 'inline_work',
          command: '/usr/local/bin/work-mcp',
          args: ['--data-dir', '/tmp/work'],
          env: [{ name: 'INLINE_API_KEY', value: 'inline-secret-never-on-disk' }],
        },
      ])

      // 2. Catalog mcpServerNames session: idle-reap & forkSession both re-resolve without persisting secrets
      const catalogSession = await service.createSession({
        driverId: 'agy',
        cwd: workDir,
        mcpServerNames: ['cat_fs'],
      })
      const forkedCatalog = await service.forkSession(catalogSession.sessionId)
      assert.equal(forkedCatalog.ok, true)
      assert.ok(forkedCatalog.sessionId)
      const forkedCatalogDiskRaw = readFileSync(
        join(dir, 'acp-sessions', `${forkedCatalog.sessionId}.json`),
        'utf8',
      )
      assert.equal(forkedCatalogDiskRaw.includes('catalog-secret-never-on-disk'), false)
      assert.equal(forkedCatalogDiskRaw.includes('/bin/cat-fs'), false)
      const forkedCatalogDisk = JSON.parse(forkedCatalogDiskRaw) as { mcpServerNames?: string[] }
      assert.deepEqual(forkedCatalogDisk.mcpServerNames, ['cat_fs'])

      clock += 10_000
      await service.reapIdleSessions()
      rpcLog.length = 0
      await service.sendPrompt({ sessionId: forkedCatalog.sessionId, text: 'catalog after reap' })
      const forkedCatalogResumeRpc = rpcLog.find((r) => r.method === 'session/resume')
      assert.ok(forkedCatalogResumeRpc)
      assert.deepEqual(forkedCatalogResumeRpc.params.mcpServers, [
        {
          name: 'cat_fs',
          command: '/bin/cat-fs',
          args: ['--ro'],
          env: [{ name: 'CATALOG_TOKEN', value: 'catalog-secret-never-on-disk' }],
        },
      ])
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('scopes ACP v1 MCP permission grants without toolName and never falls through to kind:execute, plus enriches from prior tool_call', async () => {
    // 1. Direct unit assertions on permissionGrantKeyForRequest
    assert.equal(
      permissionGrantKeyForRequest({
        toolName: undefined,
        title: 'MCP Tool: delete_repo',
        toolKind: 'execute',
        raw: {
          toolCall: {
            kind: 'execute',
            title: 'MCP Tool: delete_repo',
            rawInput: {
              ServerName: 'github',
              ToolName: 'delete_repo',
              Arguments: {},
            },
          },
        },
      }),
      'mcp:github:delete_repo',
    )

    assert.equal(
      permissionGrantKeyForRequest({
        toolName: undefined,
        title: 'MCP Tool: work_query',
        toolKind: 'execute',
        raw: {
          toolCall: {
            kind: 'execute',
            title: 'MCP Tool: work_query',
            rawInput: {
              ServerName: 'metis-work',
              ToolName: 'work_query',
              Arguments: {},
            },
          },
        },
      }),
      'mcp:metis-work:work_query',
    )

    // Partial MCP request (_meta.mcp.server only, no toolName, no mcpTool, toolKind: 'execute') -> null (NEVER 'kind:execute')
    assert.equal(
      permissionGrantKeyForRequest({
        toolName: undefined,
        toolKind: 'execute',
        raw: {
          toolCall: {
            kind: 'execute',
            _meta: { mcp: { server: 'github' } },
          },
        },
      }),
      null,
    )

    // Eager MCP prefixed tool whose server cannot be parsed still uses tool:<name> rather than kind:execute
    assert.equal(
      permissionGrantKeyForRequest({
        toolName: 'mcp_single',
        toolKind: 'execute',
        raw: { toolCall: { name: 'mcp_single', kind: 'execute' } },
      }),
      'tool:mcp_single',
    )

    // 2. End-to-end handlePermissionRequest with ACP v1 omitted toolName + prior tracked tool_call metadata
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-v1-mcp-perm-'))
    const workDir = join(dir, 'project')
    mkdirSync(workDir, { recursive: true })
    let permReqCounter = 0

    const createV1PermChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const pendingByReqId = new Map<string, { promptId: unknown; sid: string }>()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.6.2' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'drv-v1-perm-1', configOptions: [] },
            })
          } else if (msg.method === 'session/prompt') {
            const p = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
            const text = p.prompt?.[0]?.text ?? ''
            const reqId = `perm-v1-${++permReqCounter}`
            pendingByReqId.set(reqId, { promptId: msg.id, sid: p.sessionId })

            if (text.includes('PRIOR_TOOL_CALL')) {
              // Emit tool_call update first with full MCP metadata, then send sparse request_permission without name/rawInput
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: p.sessionId,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc-prior-1',
                    name: 'call_mcp_tool',
                    kind: 'execute',
                    title: 'MCP Tool: work_query',
                    status: 'pending',
                    rawInput: {
                      ServerName: 'metis-work',
                      ToolName: 'work_query',
                      Arguments: { op: 'list' },
                    },
                  },
                },
              })
              send({
                jsonrpc: '2.0',
                id: reqId,
                method: 'session/request_permission',
                params: {
                  sessionId: p.sessionId,
                  toolCall: {
                    toolCallId: 'tc-prior-1',
                    kind: 'execute',
                    title: 'Execute',
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              })
            } else if (text.includes('DELETE_REPO')) {
              send({
                jsonrpc: '2.0',
                id: reqId,
                method: 'session/request_permission',
                params: {
                  sessionId: p.sessionId,
                  toolCall: {
                    toolCallId: `tc-del-${permReqCounter}`,
                    kind: 'execute',
                    title: 'MCP Tool: delete_repo',
                    rawInput: {
                      ServerName: 'github',
                      ToolName: 'delete_repo',
                      Arguments: {},
                    },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              })
            } else {
              send({
                jsonrpc: '2.0',
                id: reqId,
                method: 'session/request_permission',
                params: {
                  sessionId: p.sessionId,
                  toolCall: {
                    toolCallId: `tc-partial-${permReqCounter}`,
                    kind: 'execute',
                    _meta: { mcp: { server: 'github' } },
                  },
                  options: [
                    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                  ],
                },
              })
            }
          } else if (typeof msg.id === 'string' && pendingByReqId.has(msg.id)) {
            const holder = pendingByReqId.get(msg.id)!
            pendingByReqId.delete(msg.id)
            send({
              jsonrpc: '2.0',
              id: holder.promptId,
              result: { stopReason: 'end_turn' },
            })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: createV1PermChild,
    })

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: workDir })

      // A) Prior tracked tool_call metadata fills missing toolName/rawInput -> metis-work/work_query auto-allowed
      const priorRes = await service.sendPrompt({
        sessionId: created.sessionId,
        text: 'PRIOR_TOOL_CALL',
      })
      assert.equal(priorRes.stopReason, 'end_turn')
      assert.equal(service.getSessionSummary(created.sessionId)?.pendingPermissions.length, 0)

      // B) ACP v1 delete_repo without toolName asks in default mode, enriches title, and records mcp:github:delete_repo
      const deletePrompt = service.sendPrompt({
        sessionId: created.sessionId,
        text: 'DELETE_REPO',
      })
      await new Promise((r) => setTimeout(r, 40))
      const pendingDel = service.getSessionSummary(created.sessionId)?.pendingPermissions ?? []
      assert.equal(pendingDel.length, 1)
      assert.equal(pendingDel[0]?.title, 'github / delete_repo')
      service.respondPermission({
        sessionId: created.sessionId,
        requestId: pendingDel[0]!.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await deletePrompt

      const saved1 = JSON.parse(
        readFileSync(join(dir, 'acp-sessions', `${created.sessionId}.json`), 'utf8'),
      ) as { permissionGrants?: string[] }
      assert.deepEqual(saved1.permissionGrants, ['mcp:github:delete_repo'])

      // C) Partial MCP request (_meta.mcp.server only) asks and NEVER persists kind:execute
      const partialPrompt = service.sendPrompt({
        sessionId: created.sessionId,
        text: 'PARTIAL',
      })
      await new Promise((r) => setTimeout(r, 40))
      const pendingPartial = service.getSessionSummary(created.sessionId)?.pendingPermissions ?? []
      assert.equal(pendingPartial.length, 1)
      service.respondPermission({
        sessionId: created.sessionId,
        requestId: pendingPartial[0]!.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await partialPrompt

      const saved2 = JSON.parse(
        readFileSync(join(dir, 'acp-sessions', `${created.sessionId}.json`), 'utf8'),
      ) as { permissionGrants?: string[] }
      assert.deepEqual(saved2.permissionGrants, ['mcp:github:delete_repo'])
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('falls back to default acp-cwd when sharedSpawnCwd is whitespace-only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-ws-cwd-'))
    const workDir = join(dir, 'project')
    mkdirSync(workDir, { recursive: true })
    const expectedSharedCwd = join(dir, 'acp-cwd')
    const spawnCwds: Array<string | undefined> = []

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sharedSpawnCwd: '   \t\n  ',
      spawnImpl: (spec) => {
        spawnCwds.push(spec.cwd)
        return createFakeAcpChild()
      },
    })

    try {
      assert.equal(existsSync(expectedSharedCwd), false)
      await service.createSession({ driverId: 'agy', cwd: workDir })
      assert.equal(existsSync(expectedSharedCwd), true)
      assert.equal(spawnCwds.length, 1)
      assert.equal(spawnCwds[0], expectedSharedCwd)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('implements explicit per-session host queueing across regular, continuable subagent, and hidden Chief ACP sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-queue-'))
    const workDir = join(dir, 'project')
    mkdirSync(workDir, { recursive: true })

    const promptOrderByDriverSession = new Map<string, string[]>()
    const finishPromptQueueByDriverSession = new Map<string, Array<() => void>>()

    const createControlledChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      let sidSeq = 0
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(JSON.stringify(frame) + '\n')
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Controlled ACP Queue Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `drv-q-${++sidSeq}` } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/cancel') {
            const params = msg.params as { sessionId: string }
            const finishers = finishPromptQueueByDriverSession.get(params.sessionId)
            const next = finishers?.shift()
            next?.()
          } else if (msg.method === 'session/prompt') {
            const params = msg.params as {
              sessionId: string
              prompt: Array<{ text?: string }>
            }
            const text = params.prompt[0]?.text ?? ''
            const seen = promptOrderByDriverSession.get(params.sessionId) ?? []
            seen.push(text)
            promptOrderByDriverSession.set(params.sessionId, seen)
            const finishers = finishPromptQueueByDriverSession.get(params.sessionId) ?? []
            finishers.push(() => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: `ack:${text}` },
                  },
                },
              })
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            })
            finishPromptQueueByDriverSession.set(params.sessionId, finishers)
          }
        }
      })

      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      spawnImpl: createControlledChild,
    })

    try {
      // 1. Regular ACP session: enqueue while running, expose queuedMessages + metaVersion, remove item, reject steer, FIFO drain
      const regular = await service.createSession({ driverId: 'agy', cwd: workDir })
      const r1 = service.startPromptAsync({ sessionId: regular.sessionId, text: 'first' })
      assert.equal(r1.accepted, true)
      assert.equal(r1.queued, undefined)

      await new Promise((r) => setTimeout(r, 30))
      const metaBeforeQueue = service.getSessionEvents(regular.sessionId).metaVersion

      const r2 = service.startPromptAsync({
        sessionId: regular.sessionId,
        text: 'second-remove-me',
        mode: 'queue',
      })
      assert.equal(r2.accepted, true)
      assert.equal(r2.queued, true)
      assert.ok(r2.queueItemId)

      const r3 = service.startPromptAsync({
        sessionId: regular.sessionId,
        text: 'third-drain-me',
      })
      assert.equal(r3.accepted, true)
      assert.equal(r3.queued, true)
      assert.ok(r3.queueItemId)

      // mode: 'steer' is rejected explicitly
      assert.throws(
        () =>
          service.startPromptAsync({
            sessionId: regular.sessionId,
            text: 'no-steer',
            mode: 'steer',
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string; status?: number }).code === 'UNSUPPORTED_OPERATION' &&
          (err as { status?: number }).status === 400,
      )

      // delegation_wakeup while busy still fails with 409 SESSION_BUSY (not queued)
      assert.throws(
        () =>
          service.startPromptAsync(
            {
              sessionId: regular.sessionId,
              text: 'wakeup',
            },
            { promptOrigin: 'delegation_wakeup' },
          ),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string; status?: number }).code === 'SESSION_BUSY' &&
          (err as { status?: number }).status === 409,
      )

      const evWithQueue = service.getSessionEvents(regular.sessionId)
      assert.notEqual(evWithQueue.metaVersion, metaBeforeQueue)
      assert.deepEqual(
        evWithQueue.queuedMessages.map((q) => ({ id: q.id, text: q.text })),
        [
          { id: r2.queueItemId, text: 'second-remove-me' },
          { id: r3.queueItemId, text: 'third-drain-me' },
        ],
      )
      assert.equal(service.getSessionSummary(regular.sessionId)?.queuedCount, 2)

      // updateSessionQueue rejects 'steer'
      assert.throws(
        () =>
          service.updateSessionQueue({
            sessionId: regular.sessionId,
            action: { kind: 'steer' },
            itemId: r2.queueItemId!,
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string; status?: number }).code === 'UNSUPPORTED_OPERATION' &&
          (err as { status?: number }).status === 400,
      )

      // Remove r2 from queue -> r3 stays queued and metaVersion bumps again
      const removeRes = service.updateSessionQueue({
        sessionId: regular.sessionId,
        action: { kind: 'remove' },
        itemId: r2.queueItemId!,
      })
      assert.equal(removeRes.ok, true)
      assert.deepEqual(
        removeRes.queuedMessages.map((q) => q.text),
        ['third-drain-me'],
      )
      assert.notEqual(service.getSessionEvents(regular.sessionId).metaVersion, evWithQueue.metaVersion)

      // Finish turn 1 -> r3 drains automatically in FIFO order (r2 never dispatched!)
      finishPromptQueueByDriverSession.get('drv-q-1')?.shift()?.()
      await new Promise((r) => setTimeout(r, 40))
      assert.deepEqual(promptOrderByDriverSession.get('drv-q-1'), ['first', 'third-drain-me'])
      assert.equal(service.getSessionSummary(regular.sessionId)?.queuedCount, 0)

      finishPromptQueueByDriverSession.get('drv-q-1')?.shift()?.()
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(service.getSessionSummary(regular.sessionId)?.state, 'idle')

      // 2. Continuable subagent ACP session + hidden Chief ACP session both queue & cancel cleanly
      const subId = makeAcpSubagentSessionId('agy', 'sub-queue-1')
      const sub = await service.createSession({
        driverId: 'agy',
        cwd: workDir,
        sessionId: subId,
      })
      const chiefBacking = await service.createSession({
        driverId: 'agy',
        cwd: workDir,
        hidden: true,
      })

      service.startPromptAsync({ sessionId: sub.sessionId, text: 'sub-1' })
      service.startPromptAsync({ sessionId: chiefBacking.sessionId, text: 'chief-1' })
      await new Promise((r) => setTimeout(r, 30))

      let rolledBack = 0
      const subQ = service.startPromptAsync(
        {
          sessionId: sub.sessionId,
          text: 'sub-2',
        },
        {
          onAsyncFailure: () => {
            rolledBack += 1
          },
        },
      )
      const chiefQ = service.startPromptAsync({
        sessionId: chiefBacking.sessionId,
        text: 'chief-2',
      })
      assert.equal(subQ.queued, true)
      assert.equal(chiefQ.queued, true)
      assert.equal(service.getSessionSummary(sub.sessionId)?.queuedCount, 1)
      assert.equal(service.getSessionSummary(chiefBacking.sessionId)?.queuedCount, 1)

      // Cancel subagent -> clears queue and invokes onAsyncFailure rollback hook
      await service.cancelSession(sub.sessionId)
      assert.equal(rolledBack, 1)
      assert.equal(service.getSessionSummary(sub.sessionId)?.queuedCount, 0)

      // Complete chief turn 1 -> chief-2 drains automatically
      finishPromptQueueByDriverSession.get('drv-q-3')?.shift()?.()
      await new Promise((r) => setTimeout(r, 40))
      assert.deepEqual(promptOrderByDriverSession.get('drv-q-3'), ['chief-1', 'chief-2'])
      finishPromptQueueByDriverSession.get('drv-q-3')?.shift()?.()
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(service.getSessionSummary(chiefBacking.sessionId)?.state, 'idle')

      // 3. P1 #1 & P2 #3 regression: edit advances metaVersion, and force-archiving while busy + queued NEVER executes queued Turn 2
      const archiveTarget = await service.createSession({ driverId: 'agy', cwd: workDir })
      service.startPromptAsync({ sessionId: archiveTarget.sessionId, text: 'arch-1' })
      await new Promise((r) => setTimeout(r, 30))
      const archQ = service.startPromptAsync({ sessionId: archiveTarget.sessionId, text: 'arch-2-original' })
      assert.equal(archQ.queued, true)
      const metaBeforeEdit = service.getSessionEvents(archiveTarget.sessionId).metaVersion
      const editRes = service.updateSessionQueue({
        sessionId: archiveTarget.sessionId,
        itemId: archQ.queueItemId!,
        action: { kind: 'edit', text: 'arch-2-edited' },
      })
      assert.equal(editRes.ok, true)
      assert.notEqual(
        service.getSessionEvents(archiveTarget.sessionId).metaVersion,
        metaBeforeEdit,
        'editing queued message text must advance metaVersion',
      )
      await service.archiveSession(archiveTarget.sessionId, { force: true })
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(service.getSessionSummary(archiveTarget.sessionId)?.archived, true)
      assert.equal(service.getSessionSummary(archiveTarget.sessionId)?.state, 'idle')
      assert.equal(service.getSessionSummary(archiveTarget.sessionId)?.queuedCount, 0)
      assert.deepEqual(
        promptOrderByDriverSession.get('drv-q-4'),
        ['arch-1'],
        'force-archived session must NEVER dispatch queued arch-2',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('closes ask_question race & bridges non-binary ui.ask_user permission options to pendingElicitations, emits TURN_ADMISSION_QUEUED, and exposes concurrency diagnostics', async () => {
    // 1. resolveAcpMaxConcurrentTurns defaults to 32 and honors explicit/env overrides
    assert.equal(DEFAULT_METIS_ACP_MAX_CONCURRENT_TURNS, 32)
    assert.equal(resolveAcpMaxConcurrentTurns(undefined, {}), 32)
    assert.equal(resolveAcpMaxConcurrentTurns(16, {}), 16)
    assert.equal(resolveAcpMaxConcurrentTurns(0, {}), Number.POSITIVE_INFINITY)
    assert.equal(resolveAcpMaxConcurrentTurns(undefined, { METIS_ACP_MAX_CONCURRENT_TURNS: '24' }), 24)
    assert.equal(
      resolveAcpMaxConcurrentTurns(undefined, { METIS_ACP_MAX_CONCURRENT_TURNS: 'unlimited' }),
      Number.POSITIVE_INFINITY,
    )

    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-ask-diag-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(dir, 'roles'),
      hostConfigDir: join(dir, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome: dir, roleRegistry })

    const permissionResponses = new Map<string, unknown>()
    const finishPromptByDriverSession = new Map<string, () => void>()
    let sendFrame!: (frame: Record<string, unknown>) => void

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir: join(dir, 'acp-sessions'),
      sharedSpawnCwd: join(dir, 'acp-cwd'),
      agyBrainDir: join(dir, 'brain'),
      maxConcurrentTurns: 1,
      roleRegistry,
      sessionPolicyRegistry,
      execCommand: async () => ({ ok: false, stdout: '', stderr: '' }),
      resolveUserShellPath: async () => undefined,
      spawnImpl: () => {
        const clientToAgent = new PassThrough()
        const agentToClient = new PassThrough()
        let sidSeq = 0
        sendFrame = (frame) => {
          agentToClient.write(JSON.stringify(frame) + '\n')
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
            const msg = JSON.parse(line) as Record<string, unknown>
            if (msg.id !== undefined && msg.method === undefined) {
              permissionResponses.set(String(msg.id), msg.result)
            } else if (msg.method === 'initialize') {
              sendFrame({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: 2,
                  info: { name: 'ask-mock', version: '2.0.0' },
                  capabilities: { session: { close: {} } },
                },
              })
            } else if (msg.method === 'session/new') {
              sendFrame({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `drv-ask-${++sidSeq}` } })
            } else if (msg.method === 'session/close') {
              sendFrame({ jsonrpc: '2.0', id: msg.id, result: null })
            } else if (msg.method === 'session/prompt') {
              const params = msg.params as { sessionId: string }
              sendFrame({ jsonrpc: '2.0', id: msg.id, result: { messageId: `m-${params.sessionId}` } })
              finishPromptByDriverSession.set(params.sessionId, () => {
                sendFrame({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: params.sessionId,
                    update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
                  },
                })
              })
            }
            idx = buf.indexOf('\n')
          }
        })
        return {
          stdin: clientToAgent,
          stdout: agentToClient,
          kill: () => {
            agentToClient.end()
            return true
          },
        }
      },
    })

    try {
      const s1 = await service.createSession({ driverId: 'agy', cwd: workDir, roleId: 'planner' })
      const s2 = await service.createSession({ driverId: 'agy', cwd: workDir, roleId: 'orchestrator' })

      // 2. Race fix: long-poll waiter on s1 wakes up with NON-EMPTY pendingElicitations on the very first response
      const firstWakePromise = service.getSessionEventsAsync(s1.sessionId, {
        sinceSeq: 0,
        waitMs: 5_000,
      })
      await new Promise((r) => setTimeout(r, 15))
      sendFrame({
        jsonrpc: '2.0',
        id: 'elic-race-1',
        method: 'elicitation/create',
        params: {
          sessionId: 'drv-ask-1',
          elicitationId: 'el-race-1',
          mode: 'form',
          message: 'Which database?',
        },
      })
      const firstWake = await firstWakePromise
      assert.equal(
        firstWake.session.pendingElicitations.length,
        1,
        'first long-poll wakeup must ALREADY see pendingElicitations populated (zero race)',
      )
      assert.equal(firstWake.session.pendingElicitations[0]?.elicitationId, 'el-race-1')
      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: firstWake.session.pendingElicitations[0]!.requestId,
        action: 'accept',
        content: { db: 'sqlite' },
      })

      // 3a. planner (ui.ask_user=allow) receiving ask_question with USER ANSWER OPTIONS must NEVER auto-select option 0;
      //     instead bridges to pendingElicitations and returns user's selected optionId!
      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-choices',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: {
            toolCallId: 'tc-ask-1',
            name: 'ask_question',
            title: 'Ask user architecture decision',
            rawInput: {
              questions: [
                {
                  header: '架构选型',
                  question: '请选择并发治理方案？',
                  options: ['方案 A（推荐）', '方案 B'],
                },
              ],
            },
          },
          options: [
            { optionId: 'opt_a', name: '方案 A（推荐）' },
            { optionId: 'opt_b', name: '方案 B' },
            { optionId: 'opt_cancel', name: 'Cancel', kind: 'reject_once' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(
        permissionResponses.has('perm-ask-choices'),
        false,
        'ask_question with answer choices MUST NOT be auto-selected',
      )
      const afterBridge = service.getSessionEvents(s1.sessionId)
      assert.equal(afterBridge.session.pendingElicitations.length, 1)
      assert.equal(afterBridge.session.pendingPermissions.length, 0)
      const bridgedView = afterBridge.session.pendingElicitations[0]!
      assert.equal(bridgedView.message, '请选择并发治理方案？')
      assert.deepEqual(bridgedView.schema?.properties.answer?.enum, ['opt_a', 'opt_b'])
      assert.deepEqual(bridgedView.schema?.properties.answer?.enumNames, ['方案 A（推荐）', '方案 B'])
      assert.ok(afterBridge.events.some((e) => e.event.kind === 'question_request' && e.event.requestId === bridgedView.requestId))

      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: bridgedView.requestId,
        action: 'accept',
        content: { answer: 'opt_b' },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-choices'), {
        outcome: { outcome: 'selected', optionId: 'opt_b' },
      })

      // 3b. Descriptive options tagged reject_once stay visible answer choices; explicit Cancel maps to rejectOption
      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-descriptive',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: { toolCallId: 'tc-ask-2b', name: 'ask_question', title: 'Refactor now?' },
          options: [
            { optionId: 'yes_refactor', name: 'Yes, refactor', kind: 'allow_once' },
            { optionId: 'no_keep', name: 'No, keep current', kind: 'reject_once' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      const descView = service.getSessionEvents(s1.sessionId).session.pendingElicitations[0]!
      assert.deepEqual(descView.schema?.properties.answer?.enum, ['yes_refactor', 'no_keep'])
      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: descView.requestId,
        action: 'accept',
        content: { answer: 'no_keep' },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-descriptive'), {
        outcome: { outcome: 'selected', optionId: 'no_keep' },
      })

      // 3c. Declining bridged ask_question resolves with reject/cancel optionId
      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-decline',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: { toolCallId: 'tc-ask-2', name: 'ask_question', title: 'Confirm?' },
          options: [
            { optionId: 'yes_go', name: 'Yes, proceed' },
            { optionId: 'no_cancel', name: 'Cancel', kind: 'reject_once' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      const declineReqId = service.getSessionEvents(s1.sessionId).session.pendingElicitations[0]!.requestId
      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: declineReqId,
        action: 'decline',
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-decline'), {
        outcome: { outcome: 'selected', optionId: 'no_cancel' },
      })

      // 3c-2. Descriptive allow/reject phrases & rawInput.questions overlap MUST NOT be auto-selected (Invariant I-6)
      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-cn-allow-merge',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: { toolCallId: 'tc-ask-2c', name: 'ask_question', title: '是否允许自动合并 PR？' },
          options: [
            { optionId: 'allow_merge', name: '允许自动合并 PR', kind: 'allow_once' },
            { optionId: 'reject_merge', name: '拒绝自动合并 PR', kind: 'reject_once' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(
        permissionResponses.has('perm-ask-cn-allow-merge'),
        false,
        'descriptive Chinese allow/reject answer options MUST NOT be auto-selected',
      )
      const cnMergeView = service.getSessionEvents(s1.sessionId).session.pendingElicitations[0]!
      assert.deepEqual(cnMergeView.schema?.properties.answer?.enum, ['allow_merge', 'reject_merge'])
      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: cnMergeView.requestId,
        action: 'accept',
        content: { answer: 'reject_merge' },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-cn-allow-merge'), {
        outcome: { outcome: 'selected', optionId: 'reject_merge' },
      })

      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-en-approve-migration',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: {
            toolCallId: 'tc-ask-2d',
            name: 'ask_question',
            title: 'Migration decision',
            rawInput: {
              questions: [
                {
                  question: 'Proceed with migration?',
                  options: ['Approve migration now', 'Decline and revise'],
                },
              ],
            },
          },
          options: [
            { optionId: 'opt_1', name: 'Approve migration now', kind: 'allow_once' },
            { optionId: 'opt_2', name: 'Decline and revise', kind: 'reject_once' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(
        permissionResponses.has('perm-ask-en-approve-migration'),
        false,
        'descriptive English Approve/Decline answer options MUST NOT be auto-selected',
      )
      const enMigView = service.getSessionEvents(s1.sessionId).session.pendingElicitations[0]!
      // F-6: Custom free-text answer with no matching preset & no explicit Other MUST resolve cancelled, NEVER fabricate answerOptions[0]
      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: enMigView.requestId,
        action: 'accept',
        content: { answer: 'Run a dry-run migration first' },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-en-approve-migration'), {
        outcome: { outcome: 'cancelled' },
      })

      // F-3: Even short '允许'/'拒绝' choices matching rawInput.questions MUST bridge instead of auto-selecting;
      //      and explicit 'Other' option receives unmatched custom text
      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-rawinput-overlap',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: {
            toolCallId: 'tc-ask-2e',
            name: 'ask_question',
            title: '是否允许？',
            rawInput: {
              questions: [{ question: '是否允许自动部署？', options: ['允许', '拒绝', '其他'] }],
            },
          },
          options: [
            { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
            { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
            { optionId: 'other_opt', name: '其他' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(
        permissionResponses.has('perm-ask-rawinput-overlap'),
        false,
        'rawInput.questions matching option labels MUST bridge instead of auto-selecting',
      )
      const overlapView = service.getSessionEvents(s1.sessionId).session.pendingElicitations[0]!
      service.respondElicitation({
        sessionId: s1.sessionId,
        requestId: overlapView.requestId,
        action: 'accept',
        content: { answer: '仅部署到 staging' },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-rawinput-overlap'), {
        outcome: { outcome: 'selected', optionId: 'other_opt' },
      })

      // 3d. ask_question with STANDARD BINARY permission options (allow_once / reject_once) still auto-allows
      //     even when rawInput.questions carries distinct non-overlapping user choices (two-step tool gate)
      sendFrame({
        jsonrpc: '2.0',
        id: 'perm-ask-binary',
        method: 'session/request_permission',
        params: {
          sessionId: 'drv-ask-1',
          toolCall: {
            toolCallId: 'tc-ask-3',
            name: 'ask_question',
            title: 'Run ask_question tool',
            rawInput: {
              questions: [{ question: 'Pick DB', options: ['Postgres', 'SQLite'] }],
            },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(permissionResponses.get('perm-ask-binary'), {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })

      // 4. TURN_ADMISSION_QUEUED system_notice + GET /api/metis/acp/diagnostics concurrency snapshot +
      //    F-2: main-session cancelSession & AbortSignal cancel queued turns with zero wire dispatch
      const p1 = service.sendPrompt({ sessionId: s1.sessionId, text: 'hold-slot' })
      await new Promise((r) => setTimeout(r, 20))
      const p2 = service.sendPrompt({ sessionId: s2.sessionId, text: 'queued-turn-cancel-api' })
      await new Promise((r) => setTimeout(r, 20))

      const s2Events = service.getSessionEvents(s2.sessionId).events
      const queuedNotice = s2Events.find(
        (e) => e.event.kind === 'system_notice' && e.event.code === 'TURN_ADMISSION_QUEUED',
      )
      assert.ok(queuedNotice, 'expected TURN_ADMISSION_QUEUED system_notice when turn waits in admission queue')

      const handler = createAcpFetchHandler(service)
      const diagRes = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.diagnostics}`))
      assert.equal(diagRes.status, 200)
      const diagBody = (await diagRes.json()) as AcpMemoryDiagnostics
      assert.equal(diagBody.concurrency.totalInFlight, 1)
      assert.equal(diagBody.concurrency.totalExecuting, 1)
      assert.equal(diagBody.concurrency.totalQueued, 1)
      assert.equal(diagBody.concurrency.drivers.agy?.ceiling, 1)
      assert.equal(diagBody.concurrency.drivers.agy?.queued, 1)

      // Cancel main session s2 while queued via service.cancelSession -> immediately rejects -32800 with zero wire prompt
      service.cancelSession(s2.sessionId)
      await assert.rejects(
        () => p2,
        (err: unknown) => err instanceof JsonRpcError && err.code === -32800,
      )
      assert.equal(finishPromptByDriverSession.has('drv-ask-2'), false)

      // Queue again with AbortSignal -> aborting signal rejects -32800 with zero wire prompt
      const abortCtrl = new AbortController()
      const p3 = service.sendPrompt({
        sessionId: s2.sessionId,
        text: 'queued-turn-cancel-signal',
        signal: abortCtrl.signal,
      })
      await new Promise((r) => setTimeout(r, 20))
      abortCtrl.abort()
      await assert.rejects(
        () => p3,
        (err: unknown) => err instanceof JsonRpcError && err.code === -32800,
      )
      assert.equal(finishPromptByDriverSession.has('drv-ask-2'), false)

      // Finish s1 -> neither cancelled queued turn ever executes on drv-ask-2
      finishPromptByDriverSession.get('drv-ask-1')?.()
      await p1
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(finishPromptByDriverSession.has('drv-ask-2'), false)

      // Fresh turn on s2 succeeds cleanly afterward
      const p4 = service.sendPrompt({ sessionId: s2.sessionId, text: 'after-cancel-ok' })
      await new Promise((r) => setTimeout(r, 20))
      finishPromptByDriverSession.get('drv-ask-2')?.()
      await p4
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('ensureSessionLive restores persistedModel before thoughtLevel across idle-reap, restart, cold edit, and resume->new fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-model-sticky-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    let clock = 50_000

    const setConfigCalls: Array<{ configId: string; value: unknown }> = []
    let failResume = false
    let rejectModelRestore = false
    let sessionSeq = 0

    const makeConfigForModel = (model: string, effort: string) => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: effort,
        options:
          model === 'gemini-4-carbon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ],
      },
    ]

    const createStickyChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const sessionState = new Map<string, { model: string; effort: string }>()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Sticky Agy', version: '1.6.2' },
                agentCapabilities: {
                  sessionCapabilities: { close: {}, resume: {}, list: {} },
                },
              },
            })
          } else if (msg.method === 'session/new') {
            const drvId = `drv-sticky-${++sessionSeq}`
            sessionState.set(drvId, { model: 'gemini-4-neon', effort: 'high' })
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: drvId,
                configOptions: makeConfigForModel('gemini-4-neon', 'high'),
              },
            })
          } else if (msg.method === 'session/resume') {
            const p = msg.params as { sessionId: string }
            if (failResume) {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32001, message: 'resume failed' },
              })
            } else {
              // Simulate agy resetting both model -> neon and thought_level -> high on resume
              sessionState.set(p.sessionId, { model: 'gemini-4-neon', effort: 'high' })
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: p.sessionId,
                  configOptions: makeConfigForModel('gemini-4-neon', 'high'),
                },
              })
            }
          } else if (msg.method === 'session/set_config_option') {
            const p = msg.params as { sessionId: string; configId: string; value: string }
            setConfigCalls.push({ configId: p.configId, value: p.value })
            const cur = sessionState.get(p.sessionId) ?? {
              model: 'gemini-4-neon',
              effort: 'high',
            }
            if (p.configId === 'model') {
              if (rejectModelRestore) {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32602, message: 'model quota exhausted' },
                })
                idx = buf.indexOf('\n')
                continue
              }
              cur.model = p.value
              // Switching model resets effort to engine default 'high'
              cur.effort = 'high'
            } else if (p.configId === 'thought_level') {
              cur.effort = p.value
            }
            sessionState.set(p.sessionId, cur)
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: makeConfigForModel(cur.model, cur.effort),
              },
            })
          } else if (msg.method === 'session/prompt') {
            const p = msg.params as { sessionId: string }
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: p.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-sticky',
                  content: { type: 'text', text: 'OK' },
                },
              },
            })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service1 = new MetisAcpService({
      configFile,
      now: () => clock,
      idleTimeoutMs: 5_000,
      spawnImpl: createStickyChild,
    })

    let sid = ''
    try {
      const created = await service1.createSession({ driverId: 'agy', cwd: workDir })
      sid = created.sessionId
      assert.equal(created.model, 'gemini-4-neon')

      await service1.setConfigOption({
        sessionId: sid,
        configId: 'model',
        value: 'gemini-4-carbon',
      })
      await service1.setConfigOption({
        sessionId: sid,
        configId: 'thought_level',
        value: 'low',
      })
      assert.equal(service1.getSessionEvents(sid).session.model, 'gemini-4-carbon')
      assert.equal(service1.getSessionEvents(sid).session.thoughtLevel, 'low')

      // 1. Idle-reap -> ensureSessionLive must restore model BEFORE thought_level
      clock += 10_000
      await service1.reapIdleSessions()
      setConfigCalls.length = 0
      await service1.sendPrompt({ sessionId: sid, text: 'after idle reap' })
      assert.deepEqual(setConfigCalls, [
        { configId: 'model', value: 'gemini-4-carbon' },
        { configId: 'thought_level', value: 'low' },
      ])
      assert.equal(service1.getSessionEvents(sid).session.model, 'gemini-4-carbon')
      assert.equal(service1.getSessionEvents(sid).session.thoughtLevel, 'low')

      // 2. session/resume fails -> falls back to session/new -> still restores carbon then low
      clock += 10_000
      await service1.reapIdleSessions()
      failResume = true
      setConfigCalls.length = 0
      await service1.sendPrompt({ sessionId: sid, text: 'after resume fallback' })
      assert.deepEqual(setConfigCalls, [
        { configId: 'model', value: 'gemini-4-carbon' },
        { configId: 'thought_level', value: 'low' },
      ])
      assert.equal(service1.getSessionEvents(sid).session.model, 'gemini-4-carbon')
      assert.equal(service1.getSessionEvents(sid).session.thoughtLevel, 'low')
    } finally {
      await service1.dispose()
    }

    // 3. Service restart + cold-state model edit before wake-up
    failResume = false
    const service2 = new MetisAcpService({
      configFile,
      now: () => (clock += 1_000),
      idleTimeoutMs: 5_000,
      spawnImpl: createStickyChild,
    })
    try {
      await service2.ensurePersistedSessionsLoaded()
      assert.equal(service2.getSessionEvents(sid).session.model, 'gemini-4-carbon')

      // Switch to neon then back to carbon while cold (!managed)
      await service2.setConfigOption({ sessionId: sid, configId: 'model', value: 'gemini-4-neon' })
      await service2.setConfigOption({ sessionId: sid, configId: 'model', value: 'gemini-4-carbon' })
      setConfigCalls.length = 0
      await service2.sendPrompt({ sessionId: sid, text: 'wake from cold edit' })
      assert.deepEqual(setConfigCalls, [
        { configId: 'model', value: 'gemini-4-carbon' },
        { configId: 'thought_level', value: 'low' },
      ])
      assert.equal(service2.getSessionEvents(sid).session.model, 'gemini-4-carbon')

      // 4. Driver rejects model restore on resume -> appends explicit system notice (never silent)
      clock += 10_000
      await service2.reapIdleSessions()
      rejectModelRestore = true
      setConfigCalls.length = 0
      await service2.sendPrompt({ sessionId: sid, text: 'reject restore' })
      assert.equal(setConfigCalls[0]?.configId, 'model')
      assert.equal(service2.getSessionEvents(sid).session.model, 'gemini-4-neon')
      const notices = service2
        .getSessionEvents(sid)
        .events.filter(
          (e) => e.event.kind === 'session_message' && e.event.role === 'system',
        )
      assert.ok(
        notices.some(
          (e) =>
            e.event.kind === 'session_message' &&
            e.event.text.includes('gemini-4-carbon') &&
            e.event.text.includes('gemini-4-neon'),
        ),
      )
    } finally {
      await service2.dispose()
      safeRemoveTree(dir)
    }
  })

  it('detects unsolicited runtime config_option_update model drift with bounded 1x reassert and explicit system notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-model-drift-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    let clock = 100_000

    const setConfigCalls: Array<{ configId: string; value: unknown }> = []
    let rejectNextModelSet = false
    let pushUpdate: ((frame: Record<string, unknown>) => void) | undefined
    let activeDriverSessionId = ''

    const makeOptions = (model: string, effort = 'high') => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: effort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const createDriftChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
      }
      pushUpdate = send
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
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Drift Agy', version: '1.6.2' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            activeDriverSessionId = 'drv-drift-1'
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: activeDriverSessionId,
                configOptions: makeOptions('gemini-4-neon', 'high'),
              },
            })
          } else if (msg.method === 'session/set_config_option') {
            const p = msg.params as { sessionId: string; configId: string; value: string }
            setConfigCalls.push({ configId: p.configId, value: p.value })
            if (p.configId === 'model' && rejectNextModelSet) {
              rejectNextModelSet = false
              send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: 'rate limited' },
              })
            } else {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  configOptions: makeOptions(
                    p.configId === 'model' ? p.value : 'gemini-4-carbon',
                    p.configId === 'thought_level' ? p.value : 'high',
                  ),
                },
              })
            }
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      spawnImpl: createDriftChild,
    })

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: workDir })
      const sid = created.sessionId
      await service.setConfigOption({ sessionId: sid, configId: 'model', value: 'gemini-4-carbon' })
      setConfigCalls.length = 0

      // 1. First unsolicited drift carbon -> neon outside cooldown: automatically reasserts carbon once
      pushUpdate?.({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeDriverSessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: makeOptions('gemini-4-neon', 'high'),
          },
        },
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.deepEqual(setConfigCalls, [{ configId: 'model', value: 'gemini-4-carbon' }])
      assert.equal(service.getSessionEvents(sid).session.model, 'gemini-4-carbon')

      // 2. Second unsolicited drift within 15s cooldown: does NOT retry again, accepts neon + emits system notice
      clock += 5_000
      setConfigCalls.length = 0
      pushUpdate?.({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeDriverSessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: makeOptions('gemini-4-neon', 'high'),
          },
        },
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(setConfigCalls.length, 0)
      assert.equal(service.getSessionEvents(sid).session.model, 'gemini-4-neon')
      let notices = service
        .getSessionEvents(sid)
        .events.filter((e) => e.event.kind === 'session_message' && e.event.role === 'system')
      assert.equal(notices.length, 1)

      // 3. Explicit user switch back to carbon resets cooldown; if subsequent drift reassert fails -> stops + appends notice
      await service.setConfigOption({ sessionId: sid, configId: 'model', value: 'gemini-4-carbon' })
      setConfigCalls.length = 0
      rejectNextModelSet = true
      pushUpdate?.({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeDriverSessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: makeOptions('gemini-4-neon', 'high'),
          },
        },
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.deepEqual(setConfigCalls, [{ configId: 'model', value: 'gemini-4-carbon' }])
      assert.equal(service.getSessionEvents(sid).session.model, 'gemini-4-neon')
      notices = service
        .getSessionEvents(sid)
        .events.filter((e) => e.event.kind === 'session_message' && e.event.role === 'system')
      assert.equal(notices.length, 2)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('backfillEngineCatalogFromConfigOptions preserves CLI-probed per-model efforts and avoids assigning xhigh to carbon', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-catalog-efforts-'))
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')

    const agyModelsOutput = [
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    ].join('\n')

    const createCatalogChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Agy Catalog', version: '1.6.2' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'drv-cat-1',
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'gemini-4-neon',
                    options: [
                      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                      { value: 'gemini-4-extra', name: 'Gemini 4 Extra' },
                    ],
                  },
                  {
                    id: 'thought_level',
                    name: 'Thinking Level',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'high',
                    options: [
                      { value: 'low', name: 'Low' },
                      { value: 'medium', name: 'Medium' },
                      { value: 'high', name: 'High' },
                      { value: 'xhigh', name: 'XHigh' },
                    ],
                  },
                ],
              },
            })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
          return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
        }
        if (args[0] === '--version') {
          return { ok: true, stdout: '1.6.2\n', stderr: '' }
        }
        if (args[0] === 'models') {
          return { ok: true, stdout: agyModelsOutput, stderr: '' }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
      probeClient: async () => ({
        capabilities: {
          protocolVersion: 1,
          agentName: 'Agy Catalog',
          agentVersion: '1.6.2',
          supportsList: false,
          supportsLoad: false,
          supportsResume: false,
          supportsFork: false,
          supportsClose: true,
          supportsDelete: false,
          supportsSessionOptions: false,
          supportsAdditionalDirectories: false,
          supportsImagePrompt: true,
          supportsAudioPrompt: false,
          supportsEmbeddedContext: false,
          supportsHttpMcp: false,
          supportsStdioMcp: true,
          supportsLogout: false,
          supportsAuthStatus: false,
          supportsQuotaStatus: false,
          supportsSubagents: false,
        },
        authMethods: [],
      }),
      spawnImpl: createCatalogChild,
    })

    try {
      await service.connectEngine('agy', { cwd: workDir })
      await service.createSession({ driverId: 'agy', cwd: workDir })
      const engines = await service.listEngines({ probe: false })
      const agy = engines.find((e) => e.id === 'agy')
      assert.ok(agy?.models)
      const carbon = agy.models.find((m) => m.id === 'gemini-4-carbon')
      const neon = agy.models.find((m) => m.id === 'gemini-4-neon')
      const extra = agy.models.find((m) => m.id === 'gemini-4-extra')
      assert.deepEqual(
        carbon?.efforts?.map((e) => e.id),
        ['low', 'medium', 'high'],
        'carbon must retain CLI-probed efforts without neon xhigh',
      )
      assert.deepEqual(
        neon?.efforts?.map((e) => e.id),
        ['low', 'medium', 'high', 'xhigh'],
      )
      assert.ok(extra, 'newly discovered configOption model should be incrementally merged')
      assert.equal(
        extra.efforts,
        undefined,
        'non-active configOption model must not inherit active neon xhigh efforts',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('probeSessionOptionsForEngine attaches efforts only to the active model (currentModelEffortsOnly)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-session-opts-probe-'))
    const configFile = join(dir, 'acp-engines.json')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const createOptsProbeChild = (): ManagedChildProcess => {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const send = (frame: Record<string, unknown>) => {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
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
          const msg = JSON.parse(line) as Record<string, unknown>
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'OpenCode', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { options: {} } },
              },
            })
          } else if (msg.method === 'session/options') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'model-neon',
                    options: [
                      { value: 'model-neon', name: 'Model Neon' },
                      { value: 'model-carbon', name: 'Model Carbon' },
                    ],
                  },
                  {
                    id: 'thought_level',
                    name: 'Thought Level',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'xhigh',
                    options: [
                      { value: 'low', name: 'Low' },
                      { value: 'xhigh', name: 'Extra High' },
                    ],
                  },
                ],
              },
            })
          }
          idx = buf.indexOf('\n')
        }
      })
      return {
        stdin: clientToAgent,
        stdout: agentToClient,
        kill: () => {
          agentToClient.end()
          clientToAgent.end()
          return true
        },
      }
    }

    const service = new MetisAcpService({
      configFile,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'opencode') {
          return { ok: true, stdout: '/usr/bin/opencode\n', stderr: '' }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
      probeClient: async () => ({
        capabilities: {
          protocolVersion: 1,
          agentName: 'OpenCode',
          agentVersion: '1.0.0',
          supportsList: false,
          supportsLoad: false,
          supportsResume: false,
          supportsFork: false,
          supportsClose: false,
          supportsDelete: false,
          supportsSessionOptions: true,
          supportsAdditionalDirectories: false,
          supportsImagePrompt: false,
          supportsAudioPrompt: false,
          supportsEmbeddedContext: false,
          supportsHttpMcp: false,
          supportsStdioMcp: false,
          supportsLogout: false,
          supportsAuthStatus: false,
          supportsQuotaStatus: false,
          supportsSubagents: false,
        },
        authMethods: [],
      }),
      spawnImpl: createOptsProbeChild,
    })

    try {
      await service.connectEngine('opencode', { cwd: workDir })
      const engines = await service.listEngines({ probe: false })
      const oc = engines.find((e) => e.id === 'opencode')
      assert.ok(oc?.models && oc.models.length === 2)
      const neon = oc.models.find((m) => m.id === 'model-neon')
      const carbon = oc.models.find((m) => m.id === 'model-carbon')
      assert.deepEqual(
        neon?.efforts?.map((e) => e.id),
        ['low', 'xhigh'],
        'active model from session/options should receive probed efforts',
      )
      assert.equal(
        carbon?.efforts,
        undefined,
        'non-active model from session/options must not inherit active model efforts',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })
})
