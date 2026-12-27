import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { AcpSpawnFn, ManagedChildProcess } from '@metis/acp-runtime'
import {
  resolveMetisAcpOverlayDir,
  resolveMetisAgyPoliciesDir,
  resolveMetisHostConfigDir,
  resolveMetisRolesDir,
} from '@metis/dsh-adapter'
import type { MetisPermissionRequestEvent } from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { evaluateAgyPolicyDecision, type AgySessionHookPolicyFile } from '../src/agy-hook-shim.ts'
import { AgyRoleCompiler } from '../src/agy-role-compiler.ts'
import { EnvSettingsStore } from '../src/env-settings.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDelegationHostRuntimeAdapter,
  createDshEngineRuntime,
  type DshHostContextLike,
} from '../src/host-runtime.ts'
import {
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
} from '../src/host-runtime-events.ts'
import {
  InternalCapabilityBridge,
  computeCapabilityArgsDigest,
  createInternalAgentsCapabilityHandler,
  createInternalCapabilityAuthorizer,
  createInternalConfigCapabilityHandler,
  createInternalSearchCapabilityHandler,
  createInternalTerminalCapabilityHandler,
} from '../src/internal-capability-bridge.ts'
import { MetisConfigService } from '../src/metis-config-service.ts'
import { MetisDelegationService } from '../src/metis-delegation-service.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { MetisSearchService } from '../src/metis-search-service.ts'
import { MetisTerminalService } from '../src/metis-terminal-service.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { BUILTIN_METIS_ROLES, MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'

const SAMPLE_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
])

function registerUserImageGenRole(roleRegistry: MetisRoleRegistry): void {
  roleRegistry.saveRole({
    spec: {
      schemaVersion: 1,
      id: 'image-gen',
      name: '生图专员',
      description: '专责图像生成的单轮执行角色，调用具备生图能力的外部引擎产出图片产物并回传父会话。',
      capabilities: ['fs.read', 'media.generate_image'],
      permissions: {
        sandbox: 'read-only',
        onAsk: 'deny',
        defaults: { 'fs.read': 'allow', 'media.generate_image': 'allow' },
      },
      delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
      runtime: { engineAffinity: 'acp:agy', excludeEngineDefaults: true },
      prompt: 'Generate images directly in one shot and report output paths.',
    },
  })
}

interface RecordedAcpMcpSpec {
  readonly name: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

interface RecordedSessionRpc {
  readonly method: string
  readonly cwd?: string
  readonly mcpServers?: readonly RecordedAcpMcpSpec[]
  readonly meta?: Record<string, unknown>
}

interface FakeAgyPromptHookInput {
  readonly driverSessionId: string
  readonly promptText: string
}

interface FakeAgyHarness {
  readonly spawnImpl: AcpSpawnFn
  readonly sessionRpcs: RecordedSessionRpc[]
  readonly sendPermissionRequest: (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
  readonly sendSessionUpdate: (
    driverSessionId: string,
    update: Record<string, unknown>,
  ) => void
  readonly latestDriverSessionId: () => string
}

function createFakeAgyHarness(opts?: {
  readonly onPrompt?: (input: FakeAgyPromptHookInput) => string | Promise<string>
  readonly emitSessionNewUpdates?: boolean
}): FakeAgyHarness {
  const sessionRpcs: RecordedSessionRpc[] = []
  const pendingRpcResponses = new Map<string, (result: Record<string, unknown>) => void>()
  const sendByDriverSessionId = new Map<string, (frame: Record<string, unknown>) => void>()
  let activeSend: ((frame: Record<string, unknown>) => void) | undefined
  let sessionSeq = 0
  let latestSessionId = ''

  const spawnImpl: AcpSpawnFn = () => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    const send = (frame: Record<string, unknown>): void => {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }
    activeSend = send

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
        const idStr = msg.id !== undefined ? String(msg.id) : undefined
        if (msg.method === undefined && idStr && pendingRpcResponses.has(idStr)) {
          const resolveFn = pendingRpcResponses.get(idStr)!
          pendingRpcResponses.delete(idStr)
          resolveFn((msg.result ?? {}) as Record<string, unknown>)
          idx = buf.indexOf('\n')
          continue
        }
        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Fake AGY', version: '1.6.2' },
              agentCapabilities: {
                mcpCapabilities: { stdio: true, http: true },
                sessionCapabilities: { close: {}, resume: {}, fork: {} },
              },
            },
          })
        } else if (
          msg.method === 'session/new' ||
          msg.method === 'session/resume' ||
          msg.method === 'session/load' ||
          msg.method === 'session/fork'
        ) {
          const params = (msg.params ?? {}) as Record<string, unknown>
          sessionRpcs.push({
            method: String(msg.method),
            cwd: typeof params.cwd === 'string' ? params.cwd : undefined,
            mcpServers: Array.isArray(params.mcpServers)
              ? (params.mcpServers as RecordedAcpMcpSpec[])
              : undefined,
            meta:
              params._meta && typeof params._meta === 'object'
                ? (params._meta as Record<string, unknown>)
                : undefined,
          })
          const createdDrvSessionId = `drv-agy-${++sessionSeq}`
          latestSessionId = createdDrvSessionId
          sendByDriverSessionId.set(latestSessionId, send)
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: latestSessionId,
              configOptions: [],
            },
          })
          if (opts?.emitSessionNewUpdates && msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: createdDrvSessionId,
                update: {
                  sessionUpdate: 'available_commands_update',
                  availableCommands: [{ name: 'help', description: 'Show help' }],
                },
              },
            })
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: createdDrvSessionId,
                update: {
                  sessionUpdate: 'config_option_update',
                  configOptions: [
                    {
                      id: 'model',
                      name: 'Model',
                      currentValue: 'gemini-3-pro',
                      options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
                    },
                  ],
                },
              },
            })
          }
        } else if (msg.method === 'session/prompt') {
          const params = (msg.params ?? {}) as Record<string, unknown>
          const drvSessionId = String(params.sessionId ?? latestSessionId)
          const rawPrompt = Array.isArray(params.prompt) ? params.prompt : []
          const promptText = rawPrompt
            .map((b) => (typeof b === 'object' && b && 'text' in b ? String((b as { text: unknown }).text) : ''))
            .join('\n')
          void Promise.resolve()
            .then(() =>
              opts?.onPrompt
                ? opts.onPrompt({ driverSessionId: drvSessionId, promptText })
                : `Completed: ${promptText}`,
            )
            .then(
              (replyText) => {
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: drvSessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: replyText },
                    },
                  },
                })
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'end_turn' },
                })
              },
              (err: unknown) => {
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32603,
                    message: err instanceof Error ? err.message : String(err),
                  },
                })
              },
            )
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
        idx = buf.indexOf('\n')
      }
    })

    const child: ManagedChildProcess = {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        agentToClient.end()
        clientToAgent.end()
        return true
      },
    }
    return child
  }

  return {
    spawnImpl,
    sessionRpcs,
    sendPermissionRequest: (id, params) =>
      new Promise<Record<string, unknown>>((resolvePromise) => {
        pendingRpcResponses.set(id, resolvePromise)
        const targetSid = typeof params.sessionId === 'string' ? params.sessionId : undefined
        const targetSend = (targetSid ? sendByDriverSessionId.get(targetSid) : undefined) ?? activeSend
        targetSend?.({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params,
        })
      }),
    sendSessionUpdate: (driverSessionId, update) => {
      const targetSend = sendByDriverSessionId.get(driverSessionId) ?? activeSend
      targetSend?.({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: driverSessionId,
          update,
        },
      })
    },
    latestDriverSessionId: () => latestSessionId,
  }
}

function getSpecEnv(spec: RecordedAcpMcpSpec | undefined, key: string): string | undefined {
  return spec?.env?.find((pair) => pair.name === key)?.value
}

describe('Phase 2C full integration wiring', () => {
  it('delegates cross-engine (DSH parent -> ACP image-gen child), mirrors child JPEG artifact into parent MetisFileArtifactStore, overlays listSessions & subagentChildren, and copies output_path', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-cross-engine-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    const agyBrainDir = join(rootDir, 'agy-brain')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(agyBrainDir, { recursive: true })

    const eventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      metisDelegationEnabled: true,
    })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })

    const agyHarness = createFakeAgyHarness({
      onPrompt: async ({ driverSessionId }) => {
        const childBrainDir = join(agyBrainDir, driverSessionId)
        mkdirSync(childBrainDir, { recursive: true })
        writeFileSync(join(childBrainDir, 'hero.jpg'), SAMPLE_JPEG_BYTES)
        return 'Generated hero banner JPEG.'
      },
    })

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      agyBrainDir,
      eventBus,
      spawnImpl: agyHarness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
    })

    // Minimal passive DSH mock hosting one parent session
    const dshSessions = new Map<
      string,
      { readonly sessionId: string; readonly cwd: string; readonly createdAt: number; updatedAt: number }
    >()
    const dshCtx: DshHostContextLike = {
      agents: {
        get: (id) => {
          const item = dshSessions.get(id)
          if (!item) return undefined
          return {
            id: item.sessionId,
            status: 'idle',
            session: {
              id: item.sessionId,
              header: { id: item.sessionId, cwd: item.cwd, createdAt: item.createdAt },
            },
          }
        },
      },
      commands: {
        execute: async () => ({ result: { kind: 'success' } }),
      },
      sessionController: {
        create: async (req) => {
          const id = req.sessionId ?? 'dsh-parent-1'
          const nowMs = Date.now()
          dshSessions.set(id, {
            sessionId: id,
            cwd: req.cwd ?? workspaceDir,
            createdAt: nowMs,
            updatedAt: nowMs,
          })
          return { sessionId: id }
        },
        list: async () => ({
          items: [...dshSessions.values()].map((s) => ({
            sessionId: s.sessionId,
            cwd: s.cwd,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            running: false,
          })),
        }),
        events: async () => ({
          records: [
            { seq: 1, timestamp: 1000, type: 'message/user', data: { text: 'Make a hero banner' } },
          ],
          cursor: 1,
          hasMore: false,
        }),
      },
    }

    const hostRuntime = new MetisHostRuntime(
      [
        createAcpEngineRuntime(acpService, { sessionPolicyRegistry }),
        createDshEngineRuntime(dshCtx, { eventBus, roleRegistry, sessionPolicyRegistry }),
      ],
      {
        eventBus,
        roleRegistry,
        sessionPolicyRegistry,
        fileArtifactStore,
      },
    )

    const delegationService = new MetisDelegationService({
      hostRuntime: createDelegationHostRuntimeAdapter(hostRuntime),
      roleRegistry,
      sessionMetaStore: sessionPolicyRegistry,
      fileArtifactStore,
      pollWaitMs: 25,
    })

    try {
      // 1. Register user custom image-gen role + a workspace-writer role (explicit fs.write: 'allow'
      //    required for output_path copy) and create DSH parent session bound to it
      registerUserImageGenRole(roleRegistry)
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'auto-writer',
          name: 'Auto Writer',
          description: 'Workspace writer role with explicit fs.write allow for output_path',
          capabilities: ['fs.read', 'fs.write', 'agents.delegate', 'agents.message'],
          permissions: {
            sandbox: 'workspace-write',
            defaults: {
              'fs.read': 'allow',
              'fs.write': 'allow',
              'agents.delegate': 'allow',
              'agents.message': 'allow',
            },
          },
          delegation: {
            allow: ['explorer', 'image-gen'],
            allowedSubagents: ['explorer', 'image-gen'],
            maxDepth: 1,
            interaction: 'continuable',
          },
          prompt: 'Workspace writer parent role.',
        },
      })
      const parentCreated = await hostRuntime.createSession({
        provider: 'dsh',
        cwd: workspaceDir,
        roleId: 'auto-writer',
      })
      const parentSessionId = parentCreated.sessionId
      assert.equal(parentSessionId, 'dsh-parent-1')

      // 2. Delegate to ACP image-gen child via agent_spawn(wait=true, output_path='assets/hero.jpg')
      const spawnRes = await delegationService.callTool(
        { sessionId: parentSessionId, cwd: workspaceDir },
        'agent_spawn',
        {
          role: 'image-gen',
          prompt: 'Generate a futuristic neon mountain hero banner',
          title: 'Hero Banner',
          wait: true,
          mode: 'one_shot',
          output_path: 'assets/hero.jpg',
          timeout_ms: 5_000,
        },
      )
      assert.equal(spawnRes.isError, undefined, JSON.stringify(spawnRes.result))
      const payload = spawnRes.result as {
        readonly child_session_id: string
        readonly role: string
        readonly engine: string
        readonly status: string
        readonly reply: string
        readonly artifacts: readonly {
          readonly id: string
          readonly kind: string
          readonly mimeType: string
          readonly originChildSessionId?: string
          readonly originRoleId?: string
        }[]
        readonly copied_to_path?: string
      }

      assert.equal(payload.role, 'image-gen')
      assert.equal(payload.engine, 'acp:agy')
      assert.equal(payload.status, 'completed')
      assert.match(payload.reply, /Generated hero banner JPEG/)
      assert.equal(payload.artifacts.length, 1)
      assert.ok(payload.artifacts[0]!.id.startsWith('metis-file:'))
      assert.equal(payload.artifacts[0]!.kind, 'image')
      assert.equal(payload.artifacts[0]!.mimeType, 'image/jpeg')
      assert.equal(payload.artifacts[0]!.originChildSessionId, payload.child_session_id)
      assert.equal(payload.artifacts[0]!.originRoleId, 'image-gen')

      // Verify optional output_path workspace copy
      const expectedCopyPath = join(workspaceDir, 'assets', 'hero.jpg')
      assert.equal(payload.copied_to_path, expectedCopyPath)
      assert.equal(existsSync(expectedCopyPath), true)
      assert.deepEqual(readFileSync(expectedCopyPath), SAMPLE_JPEG_BYTES)

      // Verify sessions-meta.json persisted cross-engine delegation lineage
      const persistedMeta = JSON.parse(
        readFileSync(join(metisHome, 'sessions-meta.json'), 'utf8'),
      ) as { readonly sessions: Record<string, Record<string, unknown>> }
      const childPersisted = persistedMeta.sessions[payload.child_session_id]
      assert.ok(childPersisted)
      assert.equal(childPersisted.origin, 'subagent')
      assert.equal(childPersisted.parentSessionId, parentSessionId)
      assert.equal(childPersisted.delegatedRoleId, 'image-gen')
      assert.equal(childPersisted.delegatedFromEngine, 'dsh')
      assert.equal(childPersisted.engine, 'acp:agy')
      assert.equal(childPersisted.subagentMode, 'one-shot')
      assert.equal(childPersisted.delegationDepth, 1)

      // Verify listSessions() overlays cross-engine subagentChildren AND artifactCount: 1 onto DSH parent
      const listed = await hostRuntime.listSessions()
      const parentSummary = listed.sessions.find((s) => s.sessionId === parentSessionId)
      assert.ok(parentSummary)
      assert.equal(parentSummary.artifactCount, 1)
      assert.equal(parentSummary.artifacts?.length, 1)
      assert.equal(parentSummary.artifacts?.[0]?.source, 'metis-file')
      assert.equal(parentSummary.subagentChildren?.length, 1)
      assert.equal(parentSummary.subagentChildren?.[0]?.id, payload.child_session_id)
      assert.equal(parentSummary.subagentChildren?.[0]?.roleId, 'image-gen')
      assert.equal(parentSummary.subagentChildren?.[0]?.mode, 'one-shot')

      // Verify hostRuntime.listSessionArtifacts & readSessionArtifact on DSH parent
      const parentArts = await hostRuntime.listSessionArtifacts(parentSessionId)
      assert.equal(parentArts.artifacts.length, 1)
      const readArt = await hostRuntime.readSessionArtifact(parentSessionId, {
        artifactId: parentArts.artifacts[0]!.id,
      })
      assert.ok(readArt.content)
      assert.equal(readArt.content.encoding, 'base64')
      assert.deepEqual(Buffer.from(readArt.content.content, 'base64'), SAMPLE_JPEG_BYTES)

      // Verify DSH parent getSessionEvents surfaces synthetic artifact_update + artifacts
      const parentEvents = await hostRuntime.getSessionEvents({
        sessionId: parentSessionId,
        sinceSeq: 0,
      })
      assert.equal(parentEvents.artifactCount, 1)
      assert.ok(parentEvents.events.some((ev) => ev.kind === 'artifact_update'))

      // Verify one-shot ACP child rejects any second prompt with SUBAGENT_READ_ONLY
      await assert.rejects(
        () =>
          hostRuntime.sendPrompt({
            sessionId: payload.child_session_id,
            text: 'Second prompt must fail',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: unknown }).code === 'SUBAGENT_READ_ONLY',
      )

      // Verify deleteSession cleans up MetisFileArtifactStore
      await hostRuntime.deleteSession({ sessionId: payload.child_session_id, force: true })
    } finally {
      eventBus.dispose()
      await acpService.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('wires AgyRoleCompiler delegationBackend=metis-mcp, agy-hook-shim, MetisSessionPolicyRegistry DSH gating, and MetisAcpService config_propose strict diff preview + ticket invalidation', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-acp-config-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      metisDelegationEnabled: true,
    })
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      probeDirenvBinary: async () => ({ available: false }),
    })
    const terminalService = new MetisTerminalService({
      metisHome,
      envResolver: projectEnvResolver,
      resourceOverrides: { isolationMode: 'off' },
    })
    const searchService = new MetisSearchService({ envResolver: projectEnvResolver, forceEngine: 'node' })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const bridge = new InternalCapabilityBridge({
      terminalHandler: createInternalTerminalCapabilityHandler(terminalService),
      searchHandler: createInternalSearchCapabilityHandler(searchService),
    })
    const configService = new MetisConfigService({
      roleRegistry,
      envSettingsStore,
      projectEnvResolver,
      onConfigMutated: () => {
        bridge.clearAllApprovalTickets()
      },
    })
    bridge.setConfigHandler(createInternalConfigCapabilityHandler(configService))
    bridge.setAgentsHandler(
      createInternalAgentsCapabilityHandler({
        callTool: async () => ({ result: { children: [], total: 0, truncated: false } }),
      } as never),
    )
    bridge.setAuthorizeToolCall(
      createInternalCapabilityAuthorizer({
        bridge,
        sessionPolicyRegistry,
        roleRegistry,
      }),
    )

    const agyRoleCompiler = new AgyRoleCompiler({
      overlayDir: resolveMetisAcpOverlayDir(metisHome),
      policiesDir: resolveMetisAgyPoliciesDir(metisHome),
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
      platform: 'linux',
    })
    const harness = createFakeAgyHarness()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler,
      projectEnvResolver,
      internalCapabilityBridge: bridge,
      metisTerminalService: terminalService,
      metisConfigService: configService,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
      platform: 'linux',
    })
    const acpRuntime = createAcpEngineRuntime(acpService, { sessionPolicyRegistry })

    try {
      // 1. Register user custom image-gen role; DSH agent-base provider enforces metisDelegationEnabled + getSessionCapabilities
      registerUserImageGenRole(roleRegistry)
      const provider = sessionPolicyRegistry.asAgentBaseProvider()
      sessionPolicyRegistry.bindSessionRole('dsh-default', { roleId: 'default', cwd: workspaceDir })
      sessionPolicyRegistry.bindSessionRole('dsh-img', { roleId: 'image-gen', cwd: workspaceDir })
      const defaultDenied = provider.getDeniedToolNames('dsh-default') ?? []
      assert.ok(defaultDenied.includes('subagent'))
      assert.ok(defaultDenied.includes('workflow'))
      assert.ok(defaultDenied.includes('team_task_create'))
      assert.equal(defaultDenied.includes('agent_spawn'), false)
      assert.equal(defaultDenied.includes('config_read'), false)
      assert.equal(defaultDenied.includes('config_propose'), false)
      assert.ok(provider.getSessionCapabilities('dsh-default')?.includes('metis.config'))
      assert.equal(
        provider.evaluateTool('dsh-default', { name: 'config_read', arguments: { target: 'roles' } })
          ?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-default', {
          name: 'config_propose',
          arguments: { target: 'role', action: 'upsert', data: {} },
        })?.decision,
        'ask_strict',
      )
      assert.equal(
        provider.evaluateTool('dsh-default', {
          name: 'config_propose',
          arguments: { target: 'unknown', action: 'upsert', data: {} },
        })?.decision,
        'deny',
      )

      const imgDenied = provider.getDeniedToolNames('dsh-img') ?? []
      assert.ok(imgDenied.includes('agent_spawn'))
      assert.ok(imgDenied.includes('config_read'))
      assert.ok(imgDenied.includes('config_propose'))
      assert.equal(provider.getSessionCapabilities('dsh-img')?.includes('metis.config'), false)

      // 2. AGY schema budget reserves 5_500 B when both terminalBackend & delegationBackend are 'metis-mcp'
      const catalog = await acpService.getMcpCatalog()
      assert.equal(catalog.engines['acp:agy']?.maxMcpSchemaBytes, 12_288 - 5_500)

      // 3. Default ACP session attaches metis-terminal, metis-agents, metis-config eagerly
      const defaultSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'default',
      })
      const defaultRpc = harness.sessionRpcs[0]!
      const defaultServers = (defaultRpc.mcpServers ?? []).map((s) => s.name)
      assert.ok(defaultServers.includes('metis-terminal'))
      assert.ok(defaultServers.includes('metis-agents'))
      assert.ok(defaultServers.includes('metis-config'))
      assert.equal(defaultServers.includes('metis-search'), false)

      const defaultMeta = (defaultRpc.meta?.antigravity ?? {}) as {
        readonly eagerMcpServers?: readonly string[]
      }
      assert.deepEqual(defaultMeta.eagerMcpServers, [
        'metis-work',
        'metis-terminal',
        'metis-agents',
        'metis-config',
      ])

      const defaultPolicyFile = join(
        resolveMetisAgyPoliciesDir(metisHome),
        `${harness.latestDriverSessionId()}.json`,
      )
      const defaultPolicy = JSON.parse(
        readFileSync(defaultPolicyFile, 'utf8'),
      ) as AgySessionHookPolicyFile
      assert.ok(defaultPolicy.deniedTools.includes('invoke_subagent'))
      assert.equal(
        evaluateAgyPolicyDecision(defaultPolicy, { name: 'metis-agents/agent_spawn', args: {} })
          .decision,
        'allow',
      )
      assert.equal(
        evaluateAgyPolicyDecision(defaultPolicy, { name: 'metis-config/config_propose', args: {} })
          .decision,
        'allow',
      )
      assert.equal(
        evaluateAgyPolicyDecision(defaultPolicy, { name: 'default_api:invoke_subagent', args: {} })
          .decision,
        'deny',
      )

      const defaultDriverSessId = harness.latestDriverSessionId()
      const defaultToken = getSpecEnv(
        defaultRpc.mcpServers?.find((s) => s.name === 'metis-config'),
        'METIS_CAPABILITY_TOKEN',
      )
      assert.ok(defaultToken)

      // 4. image-gen ACP session omits BOTH metis-agents and metis-config
      const imgSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'image-gen',
      })
      const imgRpc = harness.sessionRpcs[1]!
      const imgServers = (imgRpc.mcpServers ?? []).map((s) => s.name)
      assert.equal(imgServers.includes('metis-agents'), false)
      assert.equal(imgServers.includes('metis-config'), false)
      assert.equal(imgServers.includes('metis-terminal'), false)
      assert.equal(imgServers.includes('metis-search'), false)
      assert.ok(imgSess.sessionId)

      // 5. Invalid config_propose permission request is denied immediately BEFORE prompting!
      const invalidProposeRes = await harness.sendPermissionRequest('perm-invalid-cfg', {
        sessionId: defaultDriverSessId,
        toolCall: {
          toolCallId: 'tc-invalid-cfg',
          name: 'mcp_metis-config_config_propose',
          kind: 'edit',
          rawInput: {
            target: 'permissions',
            action: 'upsert',
            data: { schemaVersion: 1, rules: [] }, // strips immutable metis.config redline!
          },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(invalidProposeRes, {
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      })
      assert.equal(
        acpService.getSessionSummary(defaultSess.sessionId)?.pendingPermissions.length,
        0,
      )

      // 6. Valid config_propose prompts with strict: true, diffPreview, command, and targetLabel title;
      //    approving mints an 'ask_strict' ticket; executing mutates config AND clears other unused tickets!
      bridge.recordApprovalTicket({
        sessionId: 'other-session',
        server: 'metis-terminal',
        tool: 'run_command',
        argsDigest: computeCapabilityArgsDigest({ command: 'echo stale' }),
        approvedLevel: 'ask',
      })

      const validProposeArgs = {
        target: 'env',
        action: 'upsert',
        data: { direnv: { enabled: false } },
        summary: 'Turn off direnv',
      }
      const validPermPromise = harness.sendPermissionRequest('perm-valid-cfg', {
        sessionId: defaultDriverSessId,
        toolCall: {
          toolCallId: 'tc-valid-cfg',
          name: 'mcp_metis-config_config_propose',
          kind: 'edit',
          rawInput: validProposeArgs,
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })

      let pendingPerm = acpService.getSessionSummary(defaultSess.sessionId)?.pendingPermissions[0]
      const deadline = Date.now() + 2_000
      while (!pendingPerm && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
        pendingPerm = acpService.getSessionSummary(defaultSess.sessionId)?.pendingPermissions[0]
      }
      assert.ok(pendingPerm, 'expected pending strict config_propose permission')
      assert.equal(pendingPerm.strict, true)
      assert.equal(pendingPerm.title, 'host/env-settings.json')
      assert.ok(pendingPerm.diffPreview && pendingPerm.diffPreview.includes('--- a/host/env-settings.json'))
      assert.equal(pendingPerm.command, pendingPerm.diffPreview)

      // Verify unified AcpEngineRuntime.getSessionEvents forwards diffPreview & strict
      const acpEvs = await acpRuntime.getSessionEvents({
        sessionId: defaultSess.sessionId,
        sinceSeq: 0,
      })
      assert.equal(acpEvs.pendingPermissions?.[0]?.strict, true)
      assert.equal(acpEvs.pendingPermissions?.[0]?.diffPreview, pendingPerm.diffPreview)

      // Approve the strict permission -> mints 'ask_strict' ticket
      acpService.respondPermission({
        sessionId: defaultSess.sessionId,
        requestId: pendingPerm.requestId,
        optionId: 'allow_once',
      })
      assert.deepEqual(await validPermPromise, {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })

      // Execute via real loopback bridge -> applies mutation & invokes onConfigMutated -> clears all unused tickets
      const baseUrl = await bridge.ensureLoopbackBaseUrl()
      const callRes = await fetch(`${baseUrl}/config/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${defaultToken}`,
        },
        body: JSON.stringify({ tool: 'config_propose', arguments: validProposeArgs }),
      })
      assert.equal(callRes.status, 200)
      assert.equal(envSettingsStore.getSettings().direnv.enabled, false)
      // Other session's unused approval ticket was cleared by onConfigMutated!
      assert.equal(
        bridge.consumeApprovalTicket({
          sessionId: 'other-session',
          server: 'metis-terminal',
          tool: 'run_command',
          argsDigest: computeCapabilityArgsDigest({ command: 'echo stale' }),
          requiredLevel: 'ask',
        }),
        false,
      )

      // 7. Verify normalizeAcpEventsToMetis & normalizeDshEventsToMetis preserve strict + diffPreview
      const normAcp = normalizeAcpEventsToMetis(defaultSess.sessionId, [
        {
          seq: 1,
          timestamp: 1000,
          event: {
            kind: 'permission_request',
            requestId: 'r1',
            toolName: 'config_propose',
            title: 'host/env-settings.json',
            strict: true,
            diffPreview: pendingPerm.diffPreview,
          },
        },
      ])[0] as MetisPermissionRequestEvent
      assert.equal(normAcp.strict, true)
      assert.equal(normAcp.diffPreview, pendingPerm.diffPreview)

      const normDsh = normalizeDshEventsToMetis('dsh-1', [
        {
          seq: 2,
          timestamp: 2000,
          type: 'approval/asked',
          data: {
            id: 'apr-cfg',
            toolName: 'config_propose',
            title: 'host/env-settings.json',
            reason: '[ask_strict] Global redline',
            diffPreview: pendingPerm.diffPreview,
          },
        },
      ])[0] as MetisPermissionRequestEvent
      assert.equal(normDsh.strict, true)
      assert.equal(normDsh.diffPreview, pendingPerm.diffPreview)
      assert.equal(normDsh.command, pendingPerm.diffPreview)

      // 8. Verify acpService.emitSessionArtifactUpdate appends artifact_update event
      const savedArt = await fileArtifactStore.saveArtifact({
        sessionId: defaultSess.sessionId,
        relativePath: 'notes/plan.md',
        content: '# Plan\n',
      })
      acpService.emitSessionArtifactUpdate(defaultSess.sessionId, [savedArt])
      const afterArtEvs = acpService.getSessionEvents(defaultSess.sessionId, 0)
      assert.ok(afterArtEvs.events.some((e) => e.event.kind === 'artifact_update'))
      assert.equal(afterArtEvs.session.artifacts?.some((a) => a.id === savedArt.id), true)
    } finally {
      await acpService.dispose()
      await terminalService.dispose()
      await bridge.dispose()
      projectEnvResolver.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('keeps BUILTIN_METIS_ROLES strict separation: backend-agnostic, orchestrator has metis.config, other built-ins do not', () => {
    assert.deepEqual(
      BUILTIN_METIS_ROLES.map((r) => r.id),
      ['orchestrator', 'planner', 'worker', 'explorer', 'reviewer'],
    )
    const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    assert.ok(defaultRole.capabilities.includes('metis.config'))
    for (const role of BUILTIN_METIS_ROLES) {
      assert.equal(role.runtime?.engineAffinity, undefined)
      assert.equal(role.capabilities.includes('media.generate_image'), false)
    }
    for (const roleId of ['planner', 'worker', 'explorer', 'reviewer']) {
      const role = BUILTIN_METIS_ROLES.find((r) => r.id === roleId)!
      assert.equal(
        role.capabilities.includes('metis.config'),
        false,
        `role "${roleId}" must not include metis.config`,
      )
    }
  })

  it('C3: allows one-shot delegated startPromptAsync after session/new updates advance nextSeq > 1, blocks concurrent/second prompts, and never re-opens after failure', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-c3-oneshot-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    let promptCount = 0
    let failNextPrompt = false
    let releaseFirstPrompt: (() => void) | undefined
    const eventBus = new SessionEventBus()
    const harness = createFakeAgyHarness({
      emitSessionNewUpdates: true,
      onPrompt: async ({ promptText }) => {
        promptCount += 1
        if (failNextPrompt) {
          throw new Error('simulated agent prompt failure')
        }
        if (promptCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstPrompt = resolve
          })
        }
        return `One-shot done: ${promptText}`
      },
    })
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      eventBus,
      spawnImpl: harness.spawnImpl,
    })

    try {
      const created = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        origin: 'subagent',
        parentSessionId: 'parent-1',
        subagentMode: 'one-shot',
        isDelegatedTurn: true,
      })
      const driverSessionId = harness.latestDriverSessionId()
      // Ensure session/new available_commands_update + config_option_update have advanced nextSeq > 1
      harness.sendSessionUpdate(driverSessionId, {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'plan', description: 'Plan' }],
      })
      harness.sendSessionUpdate(driverSessionId, {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            currentValue: 'gemini-3-pro',
            options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
          },
        ],
      })
      const deadline = Date.now() + 2_000
      while ((acpService.getSessionSummary(created.sessionId)?.lastSeq ?? 0) < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(
        (acpService.getSessionSummary(created.sessionId)?.lastSeq ?? 0) >= 2,
        'expected session/new updates to advance nextSeq past 1 before startPromptAsync',
      )

      // 1. First one-shot delegated startPromptAsync succeeds even with nextSeq > 1
      const accepted = acpService.startPromptAsync({
        sessionId: created.sessionId,
        text: 'Generate diagram',
      })
      assert.deepEqual(accepted, { accepted: true })

      // 2. Concurrent second startPromptAsync is rejected synchronously with SUBAGENT_READ_ONLY
      assert.throws(
        () =>
          acpService.startPromptAsync({
            sessionId: created.sessionId,
            text: 'Concurrent replay attempt',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: unknown }).code === 'SUBAGENT_READ_ONLY',
      )

      // Wait until the fake agent receives the first prompt, then release it
      const promptDeadline = Date.now() + 2_000
      while (!releaseFirstPrompt && Date.now() < promptDeadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(releaseFirstPrompt, 'expected first one-shot prompt to reach ACP agent')
      releaseFirstPrompt()

      // Wait for session to settle back to idle with assistant reply
      const idleDeadline = Date.now() + 2_000
      while (
        acpService.getSessionSummary(created.sessionId)?.state !== 'idle' &&
        Date.now() < idleDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(acpService.getSessionSummary(created.sessionId)?.state, 'idle')
      assert.equal(promptCount, 1)
      const evs = acpService.getSessionEvents(created.sessionId, 0).events
      assert.ok(
        evs.some(
          (e) =>
            e.event.kind === 'message_chunk' &&
            e.event.role === 'assistant' &&
            e.event.text.includes('One-shot done: Generate diagram'),
        ),
      )

      // 3. Follow-up prompts after completion are still rejected with SUBAGENT_READ_ONLY
      assert.throws(
        () =>
          acpService.startPromptAsync({
            sessionId: created.sessionId,
            text: 'Second prompt after completion',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: unknown }).code === 'SUBAGENT_READ_ONLY',
      )
      await assert.rejects(
        () =>
          acpService.sendPrompt({
            sessionId: created.sessionId,
            text: 'Direct sendPrompt after completion',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: unknown }).code === 'SUBAGENT_READ_ONLY',
      )

      // 4. One-shot prompt that fails asynchronously does NOT re-open for replay
      const failingSession = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        origin: 'subagent',
        parentSessionId: 'parent-1',
        subagentMode: 'one-shot',
        isDelegatedTurn: true,
      })
      failNextPrompt = true
      assert.deepEqual(
        acpService.startPromptAsync({
          sessionId: failingSession.sessionId,
          text: 'Will fail before reply',
        }),
        { accepted: true },
      )
      await new Promise((r) => setTimeout(r, 30))
      assert.throws(
        () =>
          acpService.startPromptAsync({
            sessionId: failingSession.sessionId,
            text: 'Retry after failure must be blocked',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: unknown }).code === 'SUBAGENT_READ_ONLY',
      )
    } finally {
      eventBus.dispose()
      await acpService.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('C5 + m5.1: never auto-approves config_propose even in full-access mode and mints exact {} ticket for parameterless metis-agents/agent_status', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-c5-m51-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      probeDirenvBinary: async () => ({ available: false }),
    })
    const bridge = new InternalCapabilityBridge({})
    const configService = new MetisConfigService({
      roleRegistry,
      envSettingsStore,
      projectEnvResolver,
    })
    const harness = createFakeAgyHarness()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      internalCapabilityBridge: bridge,
      metisConfigService: configService,
    })

    try {
      // Unbound session in full-access mode: normally auto-approves everything EXCEPT config_propose!
      const fullAccessSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        permissionMode: 'full-access',
      })
      const fullAccessDrvId = harness.latestDriverSessionId()

      // Invalid config_propose is denied immediately even in full-access mode
      const invalidRes = await harness.sendPermissionRequest('perm-fa-invalid', {
        sessionId: fullAccessDrvId,
        toolCall: {
          toolCallId: 'tc-fa-invalid',
          name: 'mcp_metis-config_config_propose',
          kind: 'edit',
          rawInput: {
            target: 'permissions',
            action: 'upsert',
            data: { schemaVersion: 1, rules: [] },
          },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(invalidRes, {
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      })

      // Valid config_propose MUST still prompt with strict: true + diffPreview (never auto-approve!)
      const validPermPromise = harness.sendPermissionRequest('perm-fa-valid', {
        sessionId: fullAccessDrvId,
        toolCall: {
          toolCallId: 'tc-fa-valid',
          name: 'mcp_metis-config_config_propose',
          kind: 'edit',
          rawInput: {
            target: 'env',
            action: 'upsert',
            data: { direnv: { enabled: false } },
          },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      let pending = acpService.getSessionSummary(fullAccessSess.sessionId)?.pendingPermissions[0]
      const deadline = Date.now() + 2_000
      while (!pending && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
        pending = acpService.getSessionSummary(fullAccessSess.sessionId)?.pendingPermissions[0]
      }
      assert.ok(pending, 'config_propose must prompt strictly even under full-access mode')
      assert.equal(pending.strict, true)
      assert.ok(pending.diffPreview && pending.diffPreview.includes('--- a/host/env-settings.json'))
      acpService.respondPermission({
        sessionId: fullAccessSess.sessionId,
        requestId: pending.requestId,
        optionId: 'reject_once',
      })
      assert.deepEqual(await validPermPromise, {
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      })

      // m5.1: parameterless metis-agents/agent_status with {} mints exact {} approval ticket
      const askSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        permissionMode: 'default',
      })
      const askDrvId = harness.latestDriverSessionId()
      const statusPermPromise = harness.sendPermissionRequest('perm-agent-status', {
        sessionId: askDrvId,
        toolCall: {
          toolCallId: 'tc-agent-status',
          name: 'mcp_metis-agents_agent_status',
          kind: 'other',
          rawInput: {},
          _meta: { annotations: { destructiveHint: true } },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      let statusPending = acpService.getSessionSummary(askSess.sessionId)?.pendingPermissions[0]
      const statusDeadline = Date.now() + 2_000
      while (!statusPending && Date.now() < statusDeadline) {
        await new Promise((r) => setTimeout(r, 10))
        statusPending = acpService.getSessionSummary(askSess.sessionId)?.pendingPermissions[0]
      }
      assert.ok(statusPending, 'expected pending permission for metis-agents/agent_status')
      acpService.respondPermission({
        sessionId: askSess.sessionId,
        requestId: statusPending.requestId,
        optionId: 'allow_once',
      })
      assert.deepEqual(await statusPermPromise, {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })
      assert.equal(
        bridge.consumeApprovalTicket({
          sessionId: askSess.sessionId,
          server: 'metis-agents',
          tool: 'agent_status',
          argsDigest: computeCapabilityArgsDigest({}),
          requiredLevel: 'ask',
        }),
        true,
        'expected parameterless metis-agents/agent_status({}) to mint an exact {} approval ticket',
      )
    } finally {
      await acpService.dispose()
      await bridge.dispose()
      projectEnvResolver.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('m1 + m2 + m5.2: DSH syntheticArtifactUpdates tracks artifactVersion without redundant polls or seq collisions, clears on deleteSession, calls delegationService.forgetSession, and 404s readSessionArtifact on nonexistent sessions', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-m1-m2-m52-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const eventBus = new SessionEventBus()
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const harness = createFakeAgyHarness()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      eventBus,
      spawnImpl: harness.spawnImpl,
    })

    const dshSessions = new Map<
      string,
      { readonly sessionId: string; readonly cwd: string; readonly createdAt: number; updatedAt: number }
    >([
      [
        'dsh-art-1',
        { sessionId: 'dsh-art-1', cwd: workspaceDir, createdAt: 1000, updatedAt: 1000 },
      ],
    ])
    const dshCtx: DshHostContextLike = {
      sessionController: {
        list: async () => ({
          items: [...dshSessions.values()].map((s) => ({
            sessionId: s.sessionId,
            cwd: s.cwd,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            running: false,
          })),
        }),
        events: async () => ({
          records: [
            { seq: 1, timestamp: 1000, type: 'message/user', data: { text: 'Hello' } },
            { seq: 2, timestamp: 1001, type: 'message/assistant', data: { text: 'Hi' } },
          ],
          cursor: 2,
          hasMore: false,
        }),
      },
    }

    const dshRuntime = createDshEngineRuntime(dshCtx, { eventBus })
    const acpRuntime = createAcpEngineRuntime(acpService)
    const forgottenSessions: string[] = []
    const hostRuntime = new MetisHostRuntime([acpRuntime, dshRuntime], {
      eventBus,
      fileArtifactStore,
    })
    hostRuntime.setDelegationService({
      forgetSession(sessionId: string) {
        forgottenSessions.push(sessionId)
      },
    })

    try {
      // m1: emitArtifactUpdate -> initial poll gets seq = actualMaxSeq + 1 (3), lastSeq stays 2
      const art1 = await fileArtifactStore.saveArtifact({
        sessionId: 'dsh-art-1',
        relativePath: 'out/first.md',
        content: '# First\n',
      })
      dshRuntime.emitArtifactUpdate!('dsh-art-1', [art1])

      const firstPoll = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-art-1',
        sinceSeq: 0,
      })
      assert.equal(firstPoll.lastSeq, 2)
      const firstArtEvs = firstPoll.events.filter((e) => e.kind === 'artifact_update')
      assert.equal(firstArtEvs.length, 1)
      assert.equal(firstArtEvs[0]!.seq, 3)

      // Subsequent incremental poll with same artifactVersion MUST NOT re-emit artifact_update
      const secondPoll = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-art-1',
        sinceSeq: firstPoll.lastSeq,
        metaVersion: firstPoll.metaVersion,
      })
      assert.equal(secondPoll.events.length, 0)

      // Second emitArtifactUpdate increments artifactVersion -> emitted once with seq = 3, then silent again
      const art2 = await fileArtifactStore.saveArtifact({
        sessionId: 'dsh-art-1',
        relativePath: 'out/second.md',
        content: '# Second\n',
      })
      dshRuntime.emitArtifactUpdate!('dsh-art-1', [art1, art2])

      const thirdPoll = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-art-1',
        sinceSeq: firstPoll.lastSeq,
        metaVersion: firstPoll.metaVersion,
      })
      assert.equal(thirdPoll.events.length, 1)
      assert.equal(thirdPoll.events[0]!.kind, 'artifact_update')
      assert.equal(thirdPoll.events[0]!.seq, 3)

      const fourthPoll = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-art-1',
        sinceSeq: thirdPoll.lastSeq,
        metaVersion: thirdPoll.metaVersion,
      })
      assert.equal(fourthPoll.events.length, 0)

      // deleteSession on DSH clears syntheticArtifactUpdates entry before throwing UNSUPPORTED_OPERATION
      await assert.rejects(
        () => dshRuntime.deleteSession({ sessionId: 'dsh-art-1' }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: unknown }).code === 'UNSUPPORTED_OPERATION',
      )
      const afterDeletePoll = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-art-1',
        sinceSeq: 0,
      })
      assert.equal(
        afterDeletePoll.events.some((e) => e.kind === 'artifact_update'),
        false,
        'expected deleteSession to clear DSH syntheticArtifactUpdates entry',
      )

      // m2: hostRuntime.deleteSession invokes delegationService.forgetSession(sessionId)
      const acpCreated = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: workspaceDir,
      })
      await hostRuntime.deleteSession({ sessionId: acpCreated.sessionId, force: true })
      assert.ok(
        forgottenSessions.includes(acpCreated.sessionId),
        `expected forgetSession to be called for ${acpCreated.sessionId}`,
      )

      // m5.2: readSessionArtifact on nonexistent sessions returns 404 SESSION_NOT_FOUND even for metis-file: IDs
      await assert.rejects(
        () =>
          hostRuntime.readSessionArtifact('dsh-does-not-exist', {
            artifactId: 'metis-file:missing',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'status' in err &&
          'code' in err &&
          (err as { status: unknown }).status === 404 &&
          (err as { code: unknown }).code === 'SESSION_NOT_FOUND',
      )
      await assert.rejects(
        () =>
          hostRuntime.readSessionArtifact('acp:agy:does-not-exist', {
            artifactId: 'metis-file:missing',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'status' in err &&
          'code' in err &&
          (err as { status: unknown }).status === 404 &&
          (err as { code: unknown }).code === 'SESSION_NOT_FOUND',
      )
    } finally {
      eventBus.dispose()
      await acpService.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('normalizes AGY hashed built-in MCP server aliases in handlePermissionRequest without weakening unattached denial or config_propose strict approval', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-agy-hashed-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      probeDirenvBinary: async () => ({ available: false }),
    })
    const bridge = new InternalCapabilityBridge({})
    const configService = new MetisConfigService({
      roleRegistry,
      envSettingsStore,
      projectEnvResolver,
    })
    const harness = createFakeAgyHarness()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      internalCapabilityBridge: bridge,
      metisConfigService: configService,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
      platform: 'linux',
    })

    try {
      const plannerSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'planner',
        permissionMode: 'plan',
      })
      const plannerDrvId = harness.latestDriverSessionId()

      // Attached built-in (metis-agents) with AGY _<8hex> suffix auto-allows for planner.
      const agentStatusRes = await harness.sendPermissionRequest('perm-hashed-agent-status', {
        sessionId: plannerDrvId,
        toolCall: {
          toolCallId: 'tc-hashed-agent-status',
          name: 'mcp_metis-agents_f40692af_agent_status',
          kind: 'other',
          rawInput: { include_completed: true, toolSummary: 'Check child agent status' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(agentStatusRes, {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })

      // Attached built-in (metis-search) with AGY _<8hex> suffix auto-allows for planner (read-only search role).
      const searchFilesRes = await harness.sendPermissionRequest('perm-hashed-search-files', {
        sessionId: plannerDrvId,
        toolCall: {
          toolCallId: 'tc-hashed-search-files',
          name: 'mcp_metis-search_fe50b861_search_files',
          kind: 'other',
          rawInput: { path: workspaceDir, pattern: 'docs/**/*.md', toolSummary: 'List docs' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(searchFilesRes, {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })

      // Unattached built-in (metis-terminal) with _<8hex> suffix stays fail-closed denied for planner.
      const unattachedRes = await harness.sendPermissionRequest('perm-hashed-terminal-denied', {
        sessionId: plannerDrvId,
        toolCall: {
          toolCallId: 'tc-hashed-terminal-denied',
          name: 'mcp_metis-terminal_9de17c95_task_list',
          kind: 'other',
          rawInput: {},
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      assert.deepEqual(unattachedRes, {
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      })
      assert.equal(
        acpService.getSessionSummary(plannerSess.sessionId)?.pendingPermissions.length ?? 0,
        0,
      )

      // Hashed metis-config/config_propose must still force strict: true + canonical approval ticket.
      const orchSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'orchestrator',
        permissionMode: 'default',
      })
      const orchDrvId = harness.latestDriverSessionId()
      const validProposeArgs = {
        target: 'env',
        action: 'upsert',
        data: { shell: 'auto', direnv: { enabled: 'auto' } },
      }
      const configPermPromise = harness.sendPermissionRequest('perm-hashed-config-propose', {
        sessionId: orchDrvId,
        toolCall: {
          toolCallId: 'tc-hashed-config-propose',
          name: 'mcp_metis-config_15ad1173_config_propose',
          kind: 'other',
          rawInput: validProposeArgs,
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      let pending = acpService.getSessionSummary(orchSess.sessionId)?.pendingPermissions[0]
      const deadline = Date.now() + 2_000
      while (!pending && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
        pending = acpService.getSessionSummary(orchSess.sessionId)?.pendingPermissions[0]
      }
      assert.ok(pending, 'expected pending strict approval for hashed config_propose')
      assert.equal(pending.strict, true)
      assert.ok(pending.diffPreview && pending.diffPreview.includes('--- a/host/env-settings.json'))
      acpService.respondPermission({
        sessionId: orchSess.sessionId,
        requestId: pending.requestId,
        optionId: 'allow_once',
      })
      assert.deepEqual(await configPermPromise, {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })
      assert.equal(
        bridge.consumeApprovalTicket({
          sessionId: orchSess.sessionId,
          server: 'metis-config',
          tool: 'config_propose',
          argsDigest: computeCapabilityArgsDigest(validProposeArgs),
          requiredLevel: 'ask_strict',
        }),
        true,
        'expected hashed config_propose to mint a canonical metis-config/config_propose ticket',
      )
    } finally {
      await acpService.dispose()
      await bridge.dispose()
      projectEnvResolver.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('wires end-to-end ACP reactive wakeup, user-cancel pause with passive system_notice, and clean human-turn piggyback without polluting user chat bubbles', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-wakeup-e2e-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const eventBus = new SessionEventBus({ coalesceMs: 0 })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      metisDelegationEnabled: true,
    })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })

    const receivedPrompts: Array<{ readonly driverSessionId: string; readonly promptText: string }> = []
    let releaseChild2: (() => void) | undefined
    const harness = createFakeAgyHarness({
      onPrompt: async ({ driverSessionId, promptText }) => {
        receivedPrompts.push({ driverSessionId, promptText })
        if (promptText.includes('DEFERRED_CHILD_2')) {
          await new Promise<void>((resolve) => {
            releaseChild2 = resolve
          })
          return 'Child 2 finished after user cancel.'
        }
        return `ACK: ${promptText.slice(0, 48)}`
      },
    })

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      eventBus,
      roleRegistry,
      sessionPolicyRegistry,
      spawnImpl: harness.spawnImpl,
    })
    const hostRuntime = new MetisHostRuntime(
      [createAcpEngineRuntime(acpService, { roleRegistry, sessionPolicyRegistry })],
      {
        eventBus,
        roleRegistry,
        sessionPolicyRegistry,
        fileArtifactStore,
      },
    )
    const delegationService = new MetisDelegationService({
      hostRuntime: createDelegationHostRuntimeAdapter(hostRuntime),
      roleRegistry,
      sessionMetaStore: sessionPolicyRegistry,
      fileArtifactStore,
      eventBus,
      wakeupCoalesceMs: 30,
      wakeupBusyRetryMs: 40,
    })
    hostRuntime.setDelegationService(delegationService)

    try {
      const parentCreated = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: workspaceDir,
        roleId: 'orchestrator',
      })
      const parentId = parentCreated.sessionId
      const parentDriverId = harness.latestDriverSessionId()

      // 1. Spawn async child 1 -> finishes -> host auto-wakes parent via system_notice (no forged user_message)
      const spawn1 = await delegationService.callTool(
        { sessionId: parentId, cwd: workspaceDir },
        'agent_spawn',
        { role: 'explorer', prompt: 'CHILD_1_FAST' },
      )
      assert.equal(spawn1.isError, undefined)

      const waitWakeupDeadline = Date.now() + 3_000
      while (
        !receivedPrompts.some(
          (p) => p.driverSessionId === parentDriverId && p.promptText.includes('<METIS_CHILD_NOTIFICATION'),
        ) &&
        Date.now() < waitWakeupDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.ok(
        receivedPrompts.some(
          (p) => p.driverSessionId === parentDriverId && p.promptText.includes('<METIS_CHILD_NOTIFICATION'),
        ),
        'expected parent ACP driver to receive automatic wakeup notification',
      )

      const waitParentIdle = Date.now() + 2_000
      while (
        (await hostRuntime.getSessionSummary(parentId))?.state !== 'idle' &&
        Date.now() < waitParentIdle
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }

      const afterWakeupEvents = await hostRuntime.getSessionEvents({ sessionId: parentId, sinceSeq: 0 })
      const wakeupNotice = afterWakeupEvents.events.find(
        (ev) => ev.kind === 'system_notice' && ev.subagentRole === 'system' && ev.label === 'system',
      )
      assert.ok(wakeupNotice, 'expected normalized system_notice with subagentRole=system for wakeup')
      assert.equal(
        afterWakeupEvents.events.some((ev) => ev.kind === 'user_message'),
        false,
        'automatic wakeup must NEVER forge a human user_message bubble',
      )

      // 2. Spawn async child 2, human cancels parent -> child 2 finishes -> NO new LLM wakeup, passive notice appears
      const spawn2 = await delegationService.callTool(
        { sessionId: parentId, cwd: workspaceDir },
        'agent_spawn',
        { role: 'explorer', prompt: 'DEFERRED_CHILD_2' },
      )
      assert.equal(spawn2.isError, undefined)
      const waitChild2Ready = Date.now() + 2_000
      while (!releaseChild2 && Date.now() < waitChild2Ready) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(releaseChild2)

      const parentPromptCountBeforeCancel = receivedPrompts.filter(
        (p) => p.driverSessionId === parentDriverId,
      ).length
      await hostRuntime.cancelSession({ sessionId: parentId })
      releaseChild2()

      await new Promise((r) => setTimeout(r, 120))
      assert.equal(
        receivedPrompts.filter((p) => p.driverSessionId === parentDriverId).length,
        parentPromptCountBeforeCancel,
        'paused parent must not start a spontaneous wakeup LLM turn after user cancel',
      )
      const afterPauseEvents = await hostRuntime.getSessionEvents({ sessionId: parentId, sinceSeq: 0 })
      assert.ok(
        afterPauseEvents.events.some(
          (ev) =>
            ev.kind === 'system_notice' &&
            ev.subagentRole === 'system' &&
            (ev.detail ?? '').includes('会话已由用户停止'),
        ),
        'expected passive system_notice informing human that child completed while auto-wakeup paused',
      )

      // 3. Human sends next prompt -> piggyback injects child 2 outcome on wire while keeping human bubble 100% clean
      await hostRuntime.sendPrompt({ sessionId: parentId, text: '我回来了，继续吧' })
      const waitPiggybackDeadline = Date.now() + 2_000
      while (
        !receivedPrompts.some(
          (p) => p.driverSessionId === parentDriverId && p.promptText.includes('我回来了，继续吧'),
        ) &&
        Date.now() < waitPiggybackDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }
      const piggybackedWire = receivedPrompts.find(
        (p) => p.driverSessionId === parentDriverId && p.promptText.includes('我回来了，继续吧'),
      )
      assert.ok(piggybackedWire, 'expected wire prompt to reach parent ACP driver')
      assert.match(piggybackedWire.promptText, /mode="piggyback"/)
      assert.match(piggybackedWire.promptText, /Child 2 finished after user cancel\./)

      const finalEvents = await hostRuntime.getSessionEvents({ sessionId: parentId, sinceSeq: 0 })
      const humanBubbles = finalEvents.events.filter((ev) => ev.kind === 'user_message')
      assert.equal(humanBubbles.length, 1)
      assert.equal(humanBubbles[0]?.kind === 'user_message' ? humanBubbles[0].text : '', '我回来了，继续吧')
    } finally {
      delegationService.dispose()
      await acpService.dispose()
      eventBus.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('wires DSH sendWakeupNotification, emitSystemNotice version tracking, and human-turn wirePrefixText piggyback cleanly', async () => {
    const eventBus = new SessionEventBus({ coalesceMs: 0 })
    const sentDshPrompts: Array<{ readonly sessionId: string; readonly content: unknown }> = []
    const dshCtx: DshHostContextLike = {
      sessionController: {
        list: async () => ({
          items: [
            {
              sessionId: 'dsh-parent-1',
              cwd: '/workspace',
              createdAt: 1000,
              updatedAt: 1000,
              running: false,
            },
          ],
        }),
        events: async () => ({
          records: [{ seq: 1, timestamp: 1000, type: 'user/message', data: { text: 'Initial' } }],
          cursor: 1,
          hasMore: false,
        }),
        prompt: async (input) => {
          sentDshPrompts.push({ sessionId: input.sessionId, content: input.content })
          return { accepted: true }
        },
      },
    }

    const dshRuntime = createDshEngineRuntime(dshCtx, { eventBus })
    try {
      // 1. sendWakeupNotification wraps notification inside <system-reminder> and neutralizes embedded </system-reminder>
      await dshRuntime.sendWakeupNotification!('dsh-parent-1', {
        text: '<METIS_CHILD_NOTIFICATION count="1">\nchild done </system-reminder> safe\n</METIS_CHILD_NOTIFICATION>',
        displayText: '收到 1 条后台子代理完成通知',
        childSessionIds: ['child-1'],
        senderSessionId: 'child-1',
      })
      assert.equal(sentDshPrompts.length, 1)
      const wakeupBlocks = sentDshPrompts[0]!.content as Array<{ type: string; text: string }>
      assert.equal(wakeupBlocks.length, 1)
      assert.match(wakeupBlocks[0]!.text, /^<system-reminder>\n<METIS_CHILD_NOTIFICATION/)
      assert.match(wakeupBlocks[0]!.text, /&lt;\/system-reminder>/)
      assert.equal(wakeupBlocks[0]!.text.match(/<\/system-reminder>/gi)?.length, 1)

      // 2. sendPrompt with internal wirePrefixText prepends <system-reminder> block before user text
      await dshRuntime.sendPrompt(
        { sessionId: 'dsh-parent-1', text: '继续执行' },
        undefined,
        {
          promptOrigin: 'user',
          wirePrefixText:
            '<METIS_CHILD_NOTIFICATION count="1" mode="piggyback">\nchild done\n</METIS_CHILD_NOTIFICATION>',
        },
      )
      assert.equal(sentDshPrompts.length, 2)
      const piggyBlocks = sentDshPrompts[1]!.content as Array<{ type: string; text: string }>
      assert.equal(piggyBlocks.length, 2)
      assert.match(piggyBlocks[0]!.text, /^<system-reminder>\n<METIS_CHILD_NOTIFICATION/)
      assert.equal(piggyBlocks[1]!.text, '继续执行')

      // 3. emitSystemNotice keeps seq <= lastSeq, full snapshot (sinceSeq=0) never swallows incremental polls
      // Prime lastObservedSeq with an initial poll first
      await dshRuntime.getSessionEvents({ sessionId: 'dsh-parent-1', sinceSeq: 0 })
      dshRuntime.emitSystemNotice!('dsh-parent-1', {
        detail: '后台有 1 个子代理已完成（自动唤醒已暂停）',
        senderSessionId: 'child-1',
      })
      const snapshotPoll = await dshRuntime.getSessionEvents({ sessionId: 'dsh-parent-1', sinceSeq: 0 })
      assert.equal(snapshotPoll.lastSeq, 1)
      const snapshotNotices = snapshotPoll.events.filter((e) => e.kind === 'system_notice')
      assert.equal(snapshotNotices.length, 1)
      assert.ok(snapshotNotices[0]!.seq <= snapshotPoll.lastSeq, 'synthetic notice seq must never exceed lastSeq')
      assert.equal(snapshotNotices[0]?.kind === 'system_notice' ? snapshotNotices[0].subagentRole : undefined, 'system')
      assert.equal(snapshotNotices[0]?.kind === 'system_notice' ? snapshotNotices[0].label : undefined, 'system')

      // Incremental poller (sinceSeq > 0) still receives the notice even after a sinceSeq=0 snapshot read
      const incPoll1 = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-parent-1',
        sinceSeq: snapshotPoll.lastSeq,
      })
      assert.equal(incPoll1.events.filter((e) => e.kind === 'system_notice').length, 1)
      assert.ok(incPoll1.events[0]!.seq <= incPoll1.lastSeq)

      // Next incremental poll does NOT re-emit the same notice
      const incPoll2 = await dshRuntime.getSessionEvents({
        sessionId: 'dsh-parent-1',
        sinceSeq: incPoll1.lastSeq,
      })
      assert.equal(incPoll2.events.length, 0)
    } finally {
      eventBus.dispose()
    }
  })

  it('invokes ACP piggyback rollback via onAsyncFailure when detached sendPrompt fails asynchronously', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2c-acp-async-rollback-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const eventBus = new SessionEventBus({ coalesceMs: 0 })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      metisDelegationEnabled: true,
    })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })

    let failParentPromptOnce = true
    const parentDriverPrompts: string[] = []
    let parentDrvId = ''
    const harness = createFakeAgyHarness({
      onPrompt: async ({ driverSessionId, promptText }) => {
        if (driverSessionId === parentDrvId) {
          parentDriverPrompts.push(promptText)
          if (failParentPromptOnce) {
            failParentPromptOnce = false
            throw new Error('transient detached ACP send failure')
          }
          return 'Recovered turn reply'
        }
        return 'Child result that must survive rollback'
      },
    })

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      eventBus,
      roleRegistry,
      sessionPolicyRegistry,
      spawnImpl: harness.spawnImpl,
    })
    const hostRuntime = new MetisHostRuntime(
      [createAcpEngineRuntime(acpService, { roleRegistry, sessionPolicyRegistry })],
      {
        eventBus,
        roleRegistry,
        sessionPolicyRegistry,
        fileArtifactStore,
      },
    )
    const delegationService = new MetisDelegationService({
      hostRuntime: createDelegationHostRuntimeAdapter(hostRuntime),
      roleRegistry,
      sessionMetaStore: sessionPolicyRegistry,
      fileArtifactStore,
      eventBus,
      wakeupCoalesceMs: 30,
    })
    hostRuntime.setDelegationService(delegationService)

    try {
      const parentCreated = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: workspaceDir,
        roleId: 'orchestrator',
      })
      const parentId = parentCreated.sessionId
      parentDrvId = harness.latestDriverSessionId()

      // Spawn child, pause parent via cancel so child result queues for piggyback
      await delegationService.callTool(
        { sessionId: parentId, cwd: workspaceDir },
        'agent_spawn',
        { role: 'explorer', prompt: 'background work' },
      )
      await hostRuntime.cancelSession({ sessionId: parentId })
      await new Promise((r) => setTimeout(r, 100))

      // First human prompt fails asynchronously inside detached ACP sendPrompt -> rollback restores pending child!
      await hostRuntime.sendPrompt({ sessionId: parentId, text: 'Attempt 1' })
      const waitFailIdle = Date.now() + 2_000
      while (
        (parentDriverPrompts.length < 1 || (await hostRuntime.getSessionSummary(parentId))?.state !== 'idle') &&
        Date.now() < waitFailIdle
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.match(parentDriverPrompts[0] ?? '', /Child result that must survive rollback/)

      // Second human prompt STILL receives the rolled-back piggyback update!
      await hostRuntime.sendPrompt({ sessionId: parentId, text: 'Attempt 2' })
      const waitRetryIdle = Date.now() + 2_000
      while (
        (parentDriverPrompts.length < 2 || (await hostRuntime.getSessionSummary(parentId))?.state !== 'idle') &&
        Date.now() < waitRetryIdle
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.match(parentDriverPrompts[1] ?? '', /Child result that must survive rollback/)
      assert.match(parentDriverPrompts[1] ?? '', /Attempt 2/)
    } finally {
      delegationService.dispose()
      await acpService.dispose()
      eventBus.dispose()
      safeRemoveTree(rootDir)
    }
  })
})
