import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { AcpConfigOption, ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostSessionConfigResponse,
  type HostSessionEventsResponse,
  type HostSessionQuestionReplyResponse,
  type HostSessionsListResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  MetisAcpService,
  createAcpFetchHandler,
  deriveModelCatalogFromConfigOptions,
  redactSensitiveElicitationContent,
} from '../src/acp-service.ts'
import {
  ACP_RUNTIME_CAPABILITIES,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
} from '../src/host-runtime.ts'
import {
  mapAcpTrackedStateToHostState,
  normalizeAcpEventsToMetis,
} from '../src/host-runtime-events.ts'

interface MockAcpController {
  readonly child: ManagedChildProcess
  readonly receivedConfigCalls: Array<{
    readonly configId: string
    readonly value: unknown
    readonly type?: unknown
  }>
  readonly receivedElicitationReplies: Array<{
    readonly id: unknown
    readonly result: Record<string, unknown>
  }>
  send(frame: Record<string, unknown>): void
  crash(): void
}

function createMockAcpChild(options: {
  readonly protocolVersion?: 1 | 2
  readonly supportsSessionOptions?: boolean
  readonly sessionOptionsConfig?: readonly Record<string, unknown>[]
  readonly sessionNewConfig?: readonly Record<string, unknown>[]
  readonly onPrompt?: (
    ctrl: MockAcpController,
    params: { readonly id: unknown; readonly sessionId: string; readonly text: string },
  ) => void
  readonly onElicitationReply?: (
    ctrl: MockAcpController,
    id: unknown,
    result: Record<string, unknown>,
  ) => void
} = {}): MockAcpController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0
  let currentConfig: Record<string, unknown>[] = (
    options.sessionNewConfig ?? [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gpt-5.4',
        defaultValue: 'gpt-5.4',
        options: [
          { value: 'gpt-5.4', name: 'GPT-5.4' },
          { value: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning Effort',
        category: 'reasoning',
        type: 'select',
        currentValue: 'high',
        defaultValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'web_search',
        name: 'Web Search',
        description: 'Allow live web search during turns',
        category: 'tools',
        type: 'boolean',
        currentValue: true,
        defaultValue: true,
      },
    ]
  ).map((o) => ({ ...o }))

  const receivedConfigCalls: Array<{
    readonly configId: string
    readonly value: unknown
    readonly type?: unknown
  }> = []
  const receivedElicitationReplies: Array<{
    readonly id: unknown
    readonly result: Record<string, unknown>
  }> = []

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

  const ctrl: MockAcpController = {
    child,
    receivedConfigCalls,
    receivedElicitationReplies,
    send,
    crash: () => {
      agentToClient.destroy(new Error('mock subprocess exited'))
    },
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
        const version = options.protocolVersion ?? 2
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result:
            version === 2
              ? {
                  protocolVersion: 2,
                  info: { name: 'Mock ACP Engine', version: '2.0.0' },
                  capabilities: {
                    session: {
                      list: {},
                      resume: {},
                      close: {},
                      ...(options.supportsSessionOptions !== false ? { options: {} } : {}),
                    },
                  },
                }
              : {
                  protocolVersion: 1,
                  agentInfo: { name: 'Mock ACP Engine', version: '1.0.0' },
                  agentCapabilities: {
                    sessionCapabilities: {
                      list: {},
                      resume: {},
                      close: {},
                      ...(options.supportsSessionOptions !== false ? { options: {} } : {}),
                    },
                  },
                },
        })
      } else if (msg.method === 'session/options') {
        if (options.supportsSessionOptions === false) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found: session/options' },
          })
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: options.sessionOptionsConfig ?? currentConfig,
            },
          })
        }
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `mock-driver-session-${++sessionSeq}`,
            configOptions: currentConfig,
          },
        })
      } else if (msg.method === 'session/resume') {
        const p = msg.params as { sessionId?: string }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: p.sessionId ?? `mock-driver-session-${++sessionSeq}`,
            configOptions: currentConfig,
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        const p = msg.params as { configId: string; value: unknown; type?: unknown }
        receivedConfigCalls.push({
          configId: p.configId,
          value: p.value,
          ...(p.type !== undefined ? { type: p.type } : {}),
        })
        currentConfig = currentConfig.map((opt) =>
          opt.id === p.configId ? { ...opt, currentValue: p.value } : opt,
        )
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { configOptions: currentConfig },
        })
      } else if (msg.method === 'session/prompt') {
        const p = msg.params as { sessionId: string; prompt?: Array<{ text?: string }> }
        const text = p.prompt?.[0]?.text ?? ''
        if (options.onPrompt) {
          options.onPrompt(ctrl, { id: msg.id, sessionId: p.sessionId, text })
        } else {
          const version = options.protocolVersion ?? 2
          if (version === 2) {
            send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'msg-1' } })
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: p.sessionId,
                update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
              },
            })
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        }
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.id !== undefined && msg.result !== undefined && !msg.method) {
        const resultRec = msg.result as Record<string, unknown>
        receivedElicitationReplies.push({ id: msg.id, result: resultRec })
        options.onElicitationReply?.(ctrl, msg.id, resultRec)
      }
      idx = buf.indexOf('\n')
    }
  })

  return ctrl
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`)
}

describe('Milestone 2 Layer 2: session/options, plan, elicitation, and generic configOptions', () => {
  it('derives model catalog with efforts from generic configOptions', () => {
    const configOptions: readonly AcpConfigOption[] = [
      {
        id: 'primary_model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-sonnet-4-6',
        options: [
          { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        category: 'reasoning',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'web_search',
        name: 'Web Search',
        type: 'boolean',
        currentValue: true,
        options: [],
      },
    ]

    const catalog = deriveModelCatalogFromConfigOptions(configOptions, ['reasoning_effort'])
    assert.deepEqual(catalog, [
      {
        id: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        efforts: [
          { id: 'low', label: 'Low' },
          { id: 'high', label: 'High' },
        ],
        defaultEffort: 'high',
      },
      {
        id: 'claude-opus-4-6',
        displayName: 'Claude Opus 4.6',
        efforts: [
          { id: 'low', label: 'Low' },
          { id: 'high', label: 'High' },
        ],
        defaultEffort: 'high',
      },
    ])

    assert.deepEqual(deriveModelCatalogFromConfigOptions([]), [])
  })

  it('probes session/options on connectEngine when modelsProbeCommand is absent and backfills on first session on -32601', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-options-'))
    const configFile = join(dir, 'acp-engines.json')
    let codexSpawnCount = 0
    let opencodeSpawnCount = 0

    const service = new MetisAcpService({
      configFile,
      execCommand: async (cmd, args) => {
        if ((cmd === 'which' || cmd === 'where') && (args[0] === 'codex-acp' || args[0] === 'opencode')) {
          return { ok: true, stdout: `/usr/bin/${args[0]}\n`, stderr: '' }
        }
        if (args[0] === '--version') {
          return { ok: true, stdout: '2.1.0\n', stderr: '' }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
      probeClient: async (driver) => ({
        capabilities: {
          protocolVersion: 2,
          agentName: driver.displayName,
          agentVersion: '2.1.0',
          supportsList: true,
          supportsLoad: false,
          supportsResume: true,
          supportsFork: false,
          supportsClose: true,
          supportsDelete: false,
          supportsSessionOptions: driver.id === 'codex-acp',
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
      spawnImpl: (spec) => {
        if (spec.command === 'codex-acp') {
          codexSpawnCount += 1
          return createMockAcpChild({
            supportsSessionOptions: true,
          }).child
        }
        opencodeSpawnCount += 1
        return createMockAcpChild({
          supportsSessionOptions: false,
          sessionNewConfig: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'opencode-pro',
              options: [{ value: 'opencode-pro', name: 'OpenCode Pro' }],
            },
          ],
        }).child
      },
    })

    try {
      // Zero-idle-process discipline: listEngines on disabled engines spawns nothing
      await service.listEngines({ probe: false })
      assert.equal(codexSpawnCount, 0)
      assert.equal(opencodeSpawnCount, 0)

      // 1) Engine supporting session/options populates models & defaultConfigOptions on connect
      const codex = await service.connectEngine('codex-acp', { cwd: dir })
      assert.equal(codex.status, 'ready')
      assert.equal(codexSpawnCount, 1)
      assert.equal(codex.models?.length, 2)
      assert.equal(codex.models?.[0]?.id, 'gpt-5.4')
      assert.equal(codex.models?.[0]?.defaultEffort, 'high')
      assert.equal(codex.defaultConfigOptions?.length, 3)

      // 2) Engine returning -32601 on session/options connects cleanly and backfills on first session
      const opencode = await service.connectEngine('opencode', { cwd: dir })
      assert.equal(opencode.status, 'ready')
      assert.equal(opencode.models, undefined)

      await service.createSession({ driverId: 'opencode', cwd: dir })
      const enginesAfter = await service.listEngines({ probe: false })
      const opencodeAfter = enginesAfter.find((e) => e.id === 'opencode')
      assert.equal(opencodeAfter?.models?.length, 1)
      assert.equal(opencodeAfter?.models?.[0]?.id, 'opencode-pro')
      assert.equal(opencodeAfter?.defaultConfigOptions?.length, 1)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('tracks, persists, restores, removes, and normalizes structured agent plans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-plan-'))
    const configFile = join(dir, 'acp-engines.json')
    let clock = 10_000

    const service = new MetisAcpService({
      configFile,
      now: () => (clock += 100),
      spawnImpl: () =>
        createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (ctrl, { id, sessionId, text }) => {
            if (text === 'MAKE_PLAN') {
              ctrl.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'plan',
                    planId: 'plan-1',
                    title: 'Ship Layer 2',
                    entries: [
                      { id: 'step-1', content: 'Wire plan snapshots', priority: 'high', status: 'in_progress' },
                      { id: 'step-2', content: 'Add tests', priority: 'medium', status: 'pending' },
                    ],
                  },
                },
              })
            } else if (text === 'REMOVE_PLAN') {
              ctrl.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'plan_removed',
                    planId: 'plan-1',
                  },
                },
              })
            }
            ctrl.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
          },
        }).child,
    })

    const runtime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const handler = createHostRuntimeFetchHandler(runtime)

    try {
      const created = await service.createSession({ driverId: 'codex-acp', cwd: dir })
      assert.equal(created.plan, null)

      await service.sendPrompt({ sessionId: created.sessionId, text: 'MAKE_PLAN' })

      const summary = service.getSessionSummary(created.sessionId)
      assert.equal(summary?.plan?.planId, 'plan-1')
      assert.equal(summary?.plan?.title, 'Ship Layer 2')
      assert.equal(summary?.plan?.entries.length, 2)
      assert.equal(summary?.plan?.entries[0]?.status, 'in_progress')

      // Unified host runtime summary + events expose plan & MetisPlanUpdateEvent
      const listRes = await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`))
      assert.equal(listRes.status, 200)
      const listBody = (await listRes.json()) as HostSessionsListResponse
      const hostSummary = listBody.sessions.find((s) => s.sessionId === created.sessionId)
      assert.equal(hostSummary?.plan?.title, 'Ship Layer 2')
      assert.equal(hostSummary?.plan?.entries.length, 2)

      const evRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(created.sessionId)}`,
        ),
      )
      assert.equal(evRes.status, 200)
      const evBody = (await evRes.json()) as HostSessionEventsResponse
      assert.equal(evBody.plan?.planId, 'plan-1')
      const planEvent = evBody.events.find((e) => e.kind === 'plan_update')
      assert.ok(planEvent && planEvent.kind === 'plan_update')
      assert.equal(planEvent.plan?.title, 'Ship Layer 2')
      assert.equal(planEvent.entries.length, 2)
      assert.equal(planEvent.removed, undefined)

      // Restart service and verify persisted plan is restored from disk
      await service.dispose()
      const reloaded = new MetisAcpService({ configFile })
      try {
        await reloaded.ensurePersistedSessionsLoaded()
        const restored = reloaded.getSessionSummary(created.sessionId)
        assert.equal(restored?.plan?.planId, 'plan-1')
        assert.equal(restored?.plan?.entries.length, 2)
      } finally {
        await reloaded.dispose()
      }

      // Now test plan_removed clearing plan to null
      const service2 = new MetisAcpService({
        configFile,
        now: () => (clock += 100),
        spawnImpl: () =>
          createMockAcpChild({
            protocolVersion: 1,
            onPrompt: (ctrl, { id, sessionId }) => {
              ctrl.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: { sessionUpdate: 'plan_removed', planId: 'plan-1' },
                },
              })
              ctrl.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
            },
          }).child,
      })
      try {
        await service2.sendPrompt({ sessionId: created.sessionId, text: 'REMOVE_PLAN' })
        assert.equal(service2.getSessionSummary(created.sessionId)?.plan, null)
        const rawEvents = service2.getSessionEvents(created.sessionId).events
        const normalized = normalizeAcpEventsToMetis(created.sessionId, rawEvents)
        const removedEvent = [...normalized]
          .reverse()
          .find((e) => e.kind === 'plan_update')
        assert.ok(removedEvent && removedEvent.kind === 'plan_update')
        assert.equal(removedEvent.plan, null)
        assert.deepEqual(removedEvent.entries, [])
        assert.equal(removedEvent.removed, true)
      } finally {
        await service2.dispose()
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('handles form elicitation, redacts password fields in event logs/disk, and routes POST /api/metis/sessions/question', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-elic-form-'))
    const configFile = join(dir, 'acp-engines.json')
    let activeCtrl: MockAcpController | undefined
    let pendingPromptId: unknown

    const service = new MetisAcpService({
      configFile,
      spawnImpl: () => {
        activeCtrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (ctrl, { id, sessionId }) => {
            pendingPromptId = id
            ctrl.send({
              jsonrpc: '2.0',
              id: 'elic-rpc-1',
              method: 'elicitation/create',
              params: {
                elicitationId: 'elic-form-1',
                sessionId,
                mode: 'form',
                title: 'Deploy Credentials',
                message: 'Provide deployment target and API token',
                requestedSchema: {
                  type: 'object',
                  properties: {
                    environment: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
                    apiToken: { type: 'string', title: 'API Token', format: 'password' },
                  },
                  required: ['environment', 'apiToken'],
                },
              },
            })
          },
          onElicitationReply: (ctrl) => {
            ctrl.send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } })
          },
        })
        return activeCtrl.child
      },
    })

    const runtime = new MetisHostRuntime([
      createAcpEngineRuntime(service),
      createDshEngineRuntime({}),
    ])
    const hostHandler = createHostRuntimeFetchHandler(runtime)

    try {
      assert.equal(ACP_RUNTIME_CAPABILITIES.supportsQuestions, true)
      assert.equal(mapAcpTrackedStateToHostState('waiting_elicitation'), 'question')

      // DSH returns 501 UNSUPPORTED_OPERATION on unified question route
      const dshRes = await hostHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionQuestion}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'dsh-session-1',
            requestId: 'q-1',
            action: 'accept',
          }),
        }),
      )
      assert.equal(dshRes.status, 501)

      const session = await service.createSession({ driverId: 'codex-acp', cwd: dir })
      const promptPromise = service.sendPrompt({ sessionId: session.sessionId, text: 'Deploy' })

      await waitFor(() => (service.getSessionSummary(session.sessionId)?.pendingElicitations.length ?? 0) === 1)

      const summary = service.getSessionSummary(session.sessionId)!
      assert.equal(summary.state, 'waiting_elicitation')
      assert.equal(summary.pendingElicitations[0]?.requestId, 'elic-form-1')

      // Unified host events response exposes state: 'question' and pendingQuestions
      const evRes = await hostHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      const evBody = (await evRes.json()) as HostSessionEventsResponse
      assert.equal(evBody.state, 'question')
      assert.equal(evBody.pendingQuestions?.length, 1)
      assert.equal(evBody.pendingQuestions?.[0]?.mode, 'form')
      assert.ok(evBody.events.some((e) => e.kind === 'question_request' && e.requestId === 'elic-form-1'))

      // Submit reply through unified POST /api/metis/sessions/question
      const secretToken = 'sk-live-very-secret-987654'
      const replyRes = await hostHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionQuestion}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: session.sessionId,
            requestId: 'elic-form-1',
            action: 'accept',
            content: { environment: 'prod', apiToken: secretToken },
          }),
        }),
      )
      assert.equal(replyRes.status, 200)
      const replyBody = (await replyRes.json()) as HostSessionQuestionReplyResponse
      assert.deepEqual(replyBody, {
        ok: true,
        sessionId: session.sessionId,
        requestId: 'elic-form-1',
        action: 'accept',
      })

      await promptPromise

      // 1) Live JSON-RPC agent received the REAL unredacted secret
      assert.equal(activeCtrl?.receivedElicitationReplies.length, 1)
      assert.deepEqual(activeCtrl?.receivedElicitationReplies[0]?.result, {
        action: 'accept',
        content: { environment: 'prod', apiToken: secretToken },
      })

      // 2) Event log and persisted session JSON NEVER contain the raw password
      const afterEvRes = await hostHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(session.sessionId)}`,
        ),
      )
      const afterEvBody = (await afterEvRes.json()) as HostSessionEventsResponse
      assert.equal(afterEvBody.state, 'idle')
      assert.equal(afterEvBody.pendingQuestions, undefined)
      const resolvedEvent = afterEvBody.events.find((e) => e.kind === 'question_resolved')
      assert.ok(resolvedEvent && resolvedEvent.kind === 'question_resolved')
      assert.deepEqual(resolvedEvent.content, {
        environment: 'prod',
        apiToken: '[REDACTED]',
      })

      const persistedRaw = readFileSync(join(dir, 'acp-sessions', `${session.sessionId}.json`), 'utf8')
      assert.equal(persistedRaw.includes(secretToken), false)
      assert.equal(persistedRaw.includes('[REDACTED]'), true)

      // Pure redaction helper check
      assert.deepEqual(
        redactSensitiveElicitationContent(
          { password: 'p', other: 42 },
          {
            type: 'object',
            properties: {
              password: { type: 'string', format: 'password' },
              other: { type: 'number' },
            },
          },
        ),
        { password: '[REDACTED]', other: 42 },
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('blocks unsafe URL elicitations at server boundary, allows https + localhost, and handles elicitation/complete + ACP route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-elic-url-'))
    const configFile = join(dir, 'acp-engines.json')
    let activeCtrl: MockAcpController | undefined
    let pendingPromptId: unknown
    let pendingDriverSid = ''

    const service = new MetisAcpService({
      configFile,
      spawnImpl: () => {
        activeCtrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (ctrl, { id, sessionId, text }) => {
            pendingPromptId = id
            pendingDriverSid = sessionId
            if (text === 'UNSAFE_URLS') {
              const badUrls = [
                'javascript:alert(1)',
                'file:///etc/passwd',
                'data:text/html,<script>alert(1)</script>',
                'http://evil.example.com/oauth',
              ]
              for (let i = 0; i < badUrls.length; i += 1) {
                ctrl.send({
                  jsonrpc: '2.0',
                  id: `bad-url-${i}`,
                  method: 'elicitation/create',
                  params: {
                    elicitationId: `bad-${i}`,
                    sessionId,
                    mode: 'url',
                    message: 'Click malicious link',
                    url: badUrls[i],
                  },
                })
              }
              ctrl.send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
            } else if (text === 'LOCALHOST_URL') {
              ctrl.send({
                jsonrpc: '2.0',
                id: 'good-url-1',
                method: 'elicitation/create',
                params: {
                  elicitationId: 'oauth-local-1',
                  sessionId,
                  mode: 'url',
                  title: 'Local OAuth',
                  message: 'Complete login in browser',
                  url: 'http://localhost:8765/callback?code=1',
                },
              })
            } else if (text === 'HTTPS_COMPLETE') {
              ctrl.send({
                jsonrpc: '2.0',
                id: 'good-url-2',
                method: 'elicitation/create',
                params: {
                  elicitationId: 'oauth-https-2',
                  sessionId,
                  mode: 'url',
                  title: 'GitHub OAuth',
                  message: 'Authorize GitHub',
                  url: 'https://github.com/login/device',
                },
              })
            }
          },
          onElicitationReply: (ctrl, rpcId) => {
            if (rpcId === 'good-url-1' || rpcId === 'good-url-2') {
              ctrl.send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } })
            }
          },
        })
        return activeCtrl.child
      },
    })

    const acpHandler = createAcpFetchHandler(service)

    try {
      const session = await service.createSession({ driverId: 'codex-acp', cwd: dir })

      // 1) Unsafe URLs are auto-declined with audit notice and never exposed as pending
      await service.sendPrompt({ sessionId: session.sessionId, text: 'UNSAFE_URLS' })
      await waitFor(() => (activeCtrl?.receivedElicitationReplies.length ?? 0) === 4)
      for (const reply of activeCtrl!.receivedElicitationReplies) {
        assert.deepEqual(reply.result, { action: 'decline' })
      }
      assert.equal(service.getSessionSummary(session.sessionId)?.pendingElicitations.length, 0)
      const notices = service
        .getSessionEvents(session.sessionId)
        .events.filter((e) => e.event.kind === 'system_notice')
      assert.equal(notices.length, 4)

      // 2) http://localhost is allowed and can be declined via ACP route POST /api/metis/acp/sessions/elicitation
      const localPrompt = service.sendPrompt({ sessionId: session.sessionId, text: 'LOCALHOST_URL' })
      await waitFor(() => (service.getSessionSummary(session.sessionId)?.pendingElicitations.length ?? 0) === 1)
      const pendingLocal = service.getSessionSummary(session.sessionId)!.pendingElicitations[0]!
      assert.equal(pendingLocal.url, 'http://localhost:8765/callback?code=1')
      assert.equal(pendingLocal.urlLocalhost, true)

      const acpReplyRes = await acpHandler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionElicitation}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: session.sessionId,
            requestId: 'oauth-local-1',
            action: 'decline',
          }),
        }),
      )
      assert.equal(acpReplyRes.status, 200)
      await localPrompt
      assert.equal(service.getSessionSummary(session.sessionId)?.state, 'idle')

      // 3) https:// URL elicitation resolved cleanly by server notification elicitation/complete
      const httpsPrompt = service.sendPrompt({ sessionId: session.sessionId, text: 'HTTPS_COMPLETE' })
      await waitFor(() => (service.getSessionSummary(session.sessionId)?.pendingElicitations.length ?? 0) === 1)
      assert.equal(service.getSessionSummary(session.sessionId)?.state, 'waiting_elicitation')

      activeCtrl!.send({
        jsonrpc: '2.0',
        method: 'elicitation/complete',
        params: {
          sessionId: pendingDriverSid,
          elicitationId: 'oauth-https-2',
        },
      })

      await httpsPrompt
      assert.equal(service.getSessionSummary(session.sessionId)?.pendingElicitations.length, 0)
      assert.equal(service.getSessionSummary(session.sessionId)?.state, 'idle')
      const normalized = normalizeAcpEventsToMetis(
        session.sessionId,
        service.getSessionEvents(session.sessionId).events,
      )
      assert.ok(
        normalized.some(
          (e) =>
            e.kind === 'question_resolved' &&
            e.requestId === 'oauth-https-2' &&
            e.status === 'completed',
        ),
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('auto-cancels pending elicitations on closeSession, subprocess crash, disconnectEngine, and reapIdleSessions so promises never leak', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-elic-lifecycle-'))
    const configFile = join(dir, 'acp-engines.json')
    const controllers: MockAcpController[] = []
    let clock = 100_000

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      spawnImpl: () => {
        const ctrl = createMockAcpChild({
          protocolVersion: 1,
          onPrompt: (c, { sessionId }) => {
            c.send({
              jsonrpc: '2.0',
              id: 'elic-hang-1',
              method: 'elicitation/create',
              params: {
                elicitationId: 'elic-hang-1',
                sessionId,
                mode: 'form',
                message: 'Wait forever',
                requestedSchema: {
                  type: 'object',
                  properties: { note: { type: 'string' } },
                },
              },
            })
          },
        })
        controllers.push(ctrl)
        return ctrl.child
      },
    })

    try {
      // Case A: closeSession cancels pending elicitation cleanly
      const s1 = await service.createSession({ driverId: 'codex-acp', cwd: dir })
      const c1 = controllers.at(-1)!
      const p1 = service.sendPrompt({ sessionId: s1.sessionId, text: 'HANG' }).catch((e) => e)
      await waitFor(() => (service.getSessionSummary(s1.sessionId)?.pendingElicitations.length ?? 0) === 1)
      await service.closeSession(s1.sessionId)
      const p1Outcome = await p1
      assert.ok(p1Outcome instanceof Error)
      assert.equal(service.hasSession(s1.sessionId), false)
      assert.deepEqual(c1.receivedElicitationReplies[0]?.result, { action: 'cancel' })

      // Case B: subprocess crash cancels pending elicitation and restores session to idle
      const s2 = await service.createSession({ driverId: 'codex-acp', cwd: dir })
      const c2 = controllers.at(-1)!
      const p2 = service.sendPrompt({ sessionId: s2.sessionId, text: 'HANG' }).catch((e) => e)
      await waitFor(() => (service.getSessionSummary(s2.sessionId)?.pendingElicitations.length ?? 0) === 1)
      assert.equal(service.getSessionSummary(s2.sessionId)?.state, 'waiting_elicitation')

      c2.crash()
      const p2Outcome = await p2
      assert.ok(p2Outcome instanceof Error)

      const s2Summary = service.getSessionSummary(s2.sessionId)!
      assert.equal(s2Summary.pendingElicitations.length, 0)
      assert.equal(s2Summary.state, 'idle')

      // Case C: disconnectEngine cancels pending elicitation on all sessions for that driver
      const s3 = await service.createSession({ driverId: 'codex-acp', cwd: dir })
      const c3 = controllers.at(-1)!
      const p3 = service.sendPrompt({ sessionId: s3.sessionId, text: 'HANG' }).catch((e) => e)
      await waitFor(() => (service.getSessionSummary(s3.sessionId)?.pendingElicitations.length ?? 0) === 1)
      await service.disconnectEngine('codex-acp')
      const p3Outcome = await p3
      assert.ok(p3Outcome instanceof Error)
      assert.equal(service.hasSession(s3.sessionId), false)
      assert.deepEqual(c3.receivedElicitationReplies[0]?.result, { action: 'cancel' })

      // Case D: reapIdleSessions cancels out-of-band pending elicitation on an idle session
      const s4 = await service.createSession({ driverId: 'codex-acp', cwd: dir })
      const c4 = controllers.at(-1)!
      c4.send({
        jsonrpc: '2.0',
        id: 'elic-oob-1',
        method: 'elicitation/create',
        params: {
          elicitationId: 'elic-oob-1',
          sessionId: 'mock-driver-session-1',
          mode: 'form',
          message: 'Out-of-band question',
          requestedSchema: {
            type: 'object',
            properties: { note: { type: 'string' } },
          },
        },
      })
      await waitFor(() => (service.getSessionSummary(s4.sessionId)?.pendingElicitations.length ?? 0) === 1)
      assert.equal(service.getSessionSummary(s4.sessionId)?.state, 'waiting_elicitation')

      // Advance clock past default 15-minute idle timeout
      clock += 20 * 60_000
      const reaped = await service.reapIdleSessions()
      assert.deepEqual(reaped, [s4.sessionId])
      const s4Summary = service.getSessionSummary(s4.sessionId)!
      assert.equal(s4Summary.pendingElicitations.length, 0)
      assert.equal(s4Summary.state, 'idle')
      assert.ok(
        service
          .getSessionEvents(s4.sessionId)
          .events.some(
            (e) =>
              e.event.kind === 'question_resolved' &&
              e.event.requestId === 'elic-oob-1' &&
              e.event.action === 'cancel' &&
              e.event.note === 'session_reaped',
          ),
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('passes generic select & boolean configOptions through unified & ACP routes without rejecting booleans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-config-bool-'))
    const configFile = join(dir, 'acp-engines.json')
    let activeCtrl: MockAcpController | undefined

    const service = new MetisAcpService({
      configFile,
      spawnImpl: () => {
        activeCtrl = createMockAcpChild({ protocolVersion: 2 })
        return activeCtrl.child
      },
    })

    const acpHandler = createAcpFetchHandler(service)
    const runtime = new MetisHostRuntime([createAcpEngineRuntime(service)])
    const hostHandler = createHostRuntimeFetchHandler(runtime)

    try {
      const session = await service.createSession({ driverId: 'codex-acp', cwd: dir })

      // Unified summary & events include full configOptions (select + boolean)
      const listRes = await hostHandler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`))
      const listBody = (await listRes.json()) as HostSessionsListResponse
      const hostSummary = listBody.sessions.find((s) => s.sessionId === session.sessionId)
      const webSearchOpt = hostSummary?.configOptions?.find((o) => o.id === 'web_search')
      assert.deepEqual(webSearchOpt, {
        id: 'web_search',
        name: 'Web Search',
        description: 'Allow live web search during turns',
        category: 'tools',
        type: 'boolean',
        currentValue: true,
        defaultValue: true,
      })

      // Toggle boolean option to false via unified POST /api/metis/sessions/config
      const toggleFalseRes = await hostHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionConfig}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: session.sessionId,
            configId: 'web_search',
            value: false,
          }),
        }),
      )
      assert.equal(toggleFalseRes.status, 200)
      const toggleFalseBody = (await toggleFalseRes.json()) as HostSessionConfigResponse
      assert.equal(
        toggleFalseBody.configOptions?.find((o) => o.id === 'web_search')?.currentValue,
        false,
      )
      assert.deepEqual(activeCtrl?.receivedConfigCalls[0], {
        configId: 'web_search',
        value: false,
        type: 'boolean',
      })

      // Toggle back to true via ACP route POST /api/metis/acp/sessions/config
      const toggleTrueRes = await acpHandler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionConfig}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: session.sessionId,
            configId: 'web_search',
            value: true,
          }),
        }),
      )
      assert.equal(toggleTrueRes.status, 200)
      const toggleTrueBody = (await toggleTrueRes.json()) as {
        readonly configOptions: readonly AcpConfigOption[]
      }
      assert.equal(
        toggleTrueBody.configOptions.find((o) => o.id === 'web_search')?.currentValue,
        true,
      )

      // config_options event normalizes into MetisStateChangeEvent with configOptions attached
      const normalized = normalizeAcpEventsToMetis(session.sessionId, [
        {
          seq: 1,
          timestamp: 1234,
          event: {
            kind: 'config_options',
            sessionId: session.sessionId,
            options: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gpt-5.4-mini',
                options: [{ value: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' }],
              },
              {
                id: 'web_search',
                name: 'Web Search',
                type: 'boolean',
                currentValue: false,
                options: [],
              },
            ],
          },
        },
      ])
      assert.equal(normalized.length, 1)
      const stateEv = normalized[0]!
      assert.equal(stateEv.kind, 'state_change')
      if (stateEv.kind === 'state_change') {
        assert.equal(stateEv.model, 'gpt-5.4-mini')
        assert.equal(stateEv.configOptions?.length, 2)
        assert.equal(stateEv.configOptions?.[1]?.type, 'boolean')
        assert.equal(stateEv.configOptions?.[1]?.currentValue, false)
      }
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })
})
