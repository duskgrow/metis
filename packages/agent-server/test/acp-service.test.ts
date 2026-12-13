import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { ACP_ROUTES, MetisAcpService, createAcpFetchHandler } from '../src/acp-service.ts'

function createFakeAcpChild(): ManagedChildProcess {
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
            sessionId: 'fake-agy-session-1',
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
              toolCall: { toolCallId: 'tc-1', title: 'Run git status' },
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
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })
})
