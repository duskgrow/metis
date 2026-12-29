import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { AcpSpawnCommand, ManagedChildProcess } from '@metis/acp-runtime'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  METIS_RUNTIME_ROUTES,
  type HostCreateSessionResponse,
  type HostSessionEventsResponse,
  type HostSessionsListResponse,
  type MetisGlobalPermissionBaseline,
  type MetisPermissionRequestEvent,
  type MetisRoleSpec,
  type MetisSessionGrant,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { AgyRoleCompiler, computeAgyToolProfileName } from '../src/agy-role-compiler.ts'
import {
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
} from '../src/host-runtime-events.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type AcpEngineServiceLike,
  type DshHostContextLike,
  type HostSlashCommandExecuteResult,
} from '../src/host-runtime.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'

const DIST_HOOK_SHIM_PATH = resolve(import.meta.dirname, '..', 'dist', 'agy-hook-shim.js')

const NOOP_EXEC = async (): Promise<{
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}> => ({ ok: false, stdout: '', stderr: '' })

const NOOP_SHELL_PATH = async (): Promise<string | undefined> => undefined

interface CapturedSpawn {
  readonly spec: AcpSpawnCommand
  readonly requests: Array<{ readonly method: string; readonly params: Record<string, unknown> }>
  sendPermissionRequest: (
    driverSessionId: string,
    toolCall: Record<string, unknown>,
  ) => Promise<unknown>
}

function createInteractiveAgyMockSpawner(options?: {
  readonly summaryReplyText?: string
  readonly promptStopReason?: string
  readonly supportsFork?: boolean
  readonly failResumeWithNewSession?: boolean
}): {
  readonly spawns: CapturedSpawn[]
  readonly spawnImpl: (spec: AcpSpawnCommand) => ManagedChildProcess
} {
  const spawns: CapturedSpawn[] = []
  let driverSessionSeq = 0
  let reverseRpcSeq = 0

  const spawnImpl = (spec: AcpSpawnCommand): ManagedChildProcess => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    const requests: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
    const pendingReverse = new Map<number, (result: unknown) => void>()

    const send = (frame: Record<string, unknown>): void => {
      if (!agentToClient.destroyed) {
        agentToClient.write(`${JSON.stringify(frame)}\n`)
      }
    }

    const sendPermissionRequest = (
      driverSessionId: string,
      toolCall: Record<string, unknown>,
    ): Promise<unknown> => {
      const id = ++reverseRpcSeq
      return new Promise((resolvePromise) => {
        pendingReverse.set(id, resolvePromise)
        send({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params: {
            sessionId: driverSessionId,
            toolCall,
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
      })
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
          result?: unknown
          error?: unknown
        }

        if (!msg.method && typeof msg.id === 'number' && pendingReverse.has(msg.id)) {
          const resolveFn = pendingReverse.get(msg.id)!
          pendingReverse.delete(msg.id)
          resolveFn(msg.result ?? msg.error)
          idx = buf.indexOf('\n')
          continue
        }

        if (!msg.method) {
          idx = buf.indexOf('\n')
          continue
        }
        const params = msg.params ?? {}
        requests.push({ method: msg.method, params })

        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 2,
              agentInfo: { name: 'MockAgyAgent', version: '2.0.0' },
              agentCapabilities: {
                sessionCapabilities: {
                  resume: {},
                  ...(options?.supportsFork ? { fork: {} } : {}),
                  additionalDirectories: {},
                },
                mcpCapabilities: { stdio: true, http: true },
              },
            },
          })
        } else if (msg.method === 'session/new') {
          driverSessionSeq += 1
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `agy-drv-${driverSessionSeq}`,
              configOptions: [],
              // Deliberately omit `compact` to simulate AGY `--agent` role sessions
              availableCommands: [{ name: 'status', description: 'Status' }],
            },
          })
        } else if (msg.method === 'session/resume') {
          if (options?.failResumeWithNewSession) {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: 'Method not found' },
            })
          } else {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: String(params.sessionId ?? `agy-drv-${++driverSessionSeq}`),
                configOptions: [],
                availableCommands: [{ name: 'status', description: 'Status' }],
              },
            })
          }
        } else if (msg.method === 'session/fork') {
          driverSessionSeq += 1
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `agy-drv-${driverSessionSeq}`,
              configOptions: [],
              availableCommands: [{ name: 'status', description: 'Status' }],
            },
          })
        } else if (msg.method === 'session/prompt') {
          const sid = String(params.sessionId ?? '')
          const reply =
            options?.summaryReplyText !== undefined
              ? options.summaryReplyText
              : '## Handoff Summary\n- Goal: Ship Phase 2A auth.\n- Modified: src/auth.ts\n- Next: Run e2e tests.'
          const stopReason = options?.promptStopReason ?? 'end_turn'
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { accepted: true },
          })
          setImmediate(() => {
            if (reply.length > 0) {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: reply },
                  },
                },
              })
            }
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason,
                },
              },
            })
          })
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        }

        idx = buf.indexOf('\n')
      }
    })

    const child: ManagedChildProcess = {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        clientToAgent.end()
        agentToClient.end()
        return true
      },
    }

    spawns.push({ spec, requests, sendPermissionRequest })
    return child
  }

  return { spawns, spawnImpl }
}

describe('Phase 2A HTTP routes, ACP role compilation, strict grants & /compact rollover', () => {
  it('serves GET/PUT/DELETE roles, GET/PUT permissionsBaseline, and GET/POST/DELETE sessionGrants with exact wire contracts', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-p2a-http-'))
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      const runtime = new MetisHostRuntime([], { roleRegistry, sessionPolicyRegistry })
      const handler = createHostRuntimeFetchHandler(runtime)

      // 1. GET /api/metis/runtime/roles -> 5 built-ins
      const listRes = await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}`))
      assert.equal(listRes.status, 200)
      const listJson = (await listRes.json()) as { readonly roles: readonly MetisRoleSpec[] }
      assert.equal(listJson.roles.length, 5)

      // GET /api/metis/runtime/roles?id=planner -> { role, markdown }
      const getPlannerRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}?id=planner`),
      )
      assert.equal(getPlannerRes.status, 200)
      const getPlannerJson = (await getPlannerRes.json()) as {
        readonly role: MetisRoleSpec
        readonly markdown: string
      }
      assert.equal(getPlannerJson.role.id, 'planner')
      assert.match(getPlannerJson.markdown, /id: planner/)

      // GET unknown role -> 404
      const missingRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}?id=no-such-role`),
      )
      assert.equal(missingRes.status, 404)

      // PUT /api/metis/runtime/roles -> create custom role
      const putCustomRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            spec: {
              schemaVersion: 1,
              id: 'auditor',
              name: '安全审计员',
              description: '只读审计',
              capabilities: ['fs.read', 'search.code'],
              permissions: { sandbox: 'read-only' },
              prompt: 'Audit carefully.',
            },
          }),
        }),
      )
      assert.equal(putCustomRes.status, 200)
      const putCustomJson = (await putCustomRes.json()) as {
        readonly role: MetisRoleSpec
        readonly markdown: string
      }
      assert.equal(putCustomJson.role.id, 'auditor')
      assert.equal(putCustomJson.role.source, 'user')

      // PUT invalid role -> 400
      const putInvalidRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ spec: { schemaVersion: 1, id: 'INVALID!' } }),
        }),
      )
      assert.equal(putInvalidRes.status, 400)

      // DELETE built-in without override -> 400
      const delBuiltinRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}?id=default`, {
          method: 'DELETE',
        }),
      )
      assert.equal(delBuiltinRes.status, 400)

      // DELETE custom role -> 200 { deleted: true, id: 'auditor', revertedToBuiltin: false }
      const delCustomRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}?id=auditor`, {
          method: 'DELETE',
        }),
      )
      assert.equal(delCustomRes.status, 200)
      assert.deepEqual(await delCustomRes.json(), {
        deleted: true,
        id: 'auditor',
        revertedToBuiltin: false,
      })

      // 2. GET / PUT /api/metis/runtime/permissions
      const getBaseRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.permissionsBaseline}`),
      )
      assert.equal(getBaseRes.status, 200)
      const getBaseJson = (await getBaseRes.json()) as {
        readonly baseline: MetisGlobalPermissionBaseline
      }
      assert.deepEqual(getBaseJson.baseline, DEFAULT_GLOBAL_PERMISSION_BASELINE)

      const updatedBaseline: MetisGlobalPermissionBaseline = {
        schemaVersion: 1,
        rules: [
          ...DEFAULT_GLOBAL_PERMISSION_BASELINE.rules,
          {
            capability: 'terminal.exec',
            effect: 'deny',
            match: { commands: ['dd if=*'] },
            reason: 'Deny raw disk writes',
          },
        ],
      }
      const putBaseRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.permissionsBaseline}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ baseline: updatedBaseline }),
        }),
      )
      assert.equal(putBaseRes.status, 200)
      const putBaseJson = (await putBaseRes.json()) as {
        readonly baseline: MetisGlobalPermissionBaseline
      }
      assert.equal(putBaseJson.baseline.rules.length, updatedBaseline.rules.length)

      // 3. GET / POST / DELETE /api/metis/sessions/grants
      const addGrantRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionGrants}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'sess-grants-1',
            grant: {
              capability: 'terminal.exec',
              scopeKey: 'pnpm test',
              label: 'Allow pnpm test',
              match: { commands: ['pnpm test*'] },
            },
          }),
        }),
      )
      assert.equal(addGrantRes.status, 200)
      const addGrantJson = (await addGrantRes.json()) as {
        readonly sessionId: string
        readonly grant: MetisSessionGrant
        readonly grants: readonly MetisSessionGrant[]
      }
      assert.equal(addGrantJson.sessionId, 'sess-grants-1')
      assert.equal(addGrantJson.grants.length, 1)

      const listGrantRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionGrants}?sessionId=sess-grants-1`,
        ),
      )
      assert.equal(listGrantRes.status, 200)
      const listGrantJson = (await listGrantRes.json()) as {
        readonly sessionId: string
        readonly grants: readonly MetisSessionGrant[]
      }
      assert.equal(listGrantJson.grants.length, 1)

      const revokeOneRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionGrants}?sessionId=sess-grants-1&grantId=${encodeURIComponent(addGrantJson.grant.id)}`,
          { method: 'DELETE' },
        ),
      )
      assert.equal(revokeOneRes.status, 200)
      assert.deepEqual(await revokeOneRes.json(), {
        sessionId: 'sess-grants-1',
        revoked: true,
        grants: [],
      })
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('compiles AGY role with extraArgs + additionalDirectories + _meta, enforces strict grants, and performs /compact summary rollover', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-p2a-acp-'))
    const workspaceDir = join(metisHome, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const overlayDir = join(metisHome, 'acp-overlay')
    const policiesDir = join(metisHome, 'runtime', 'agy-policies')
    const eventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const agyRoleCompiler = new AgyRoleCompiler({
      overlayDir,
      policiesDir,
      hookShimPath: DIST_HOOK_SHIM_PATH,
    })
    const mock = createInteractiveAgyMockSpawner()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      sharedSpawnCwd: join(metisHome, 'acp-cwd'),
      eventBus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      spawnImpl: mock.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler,
    })

    // Also mount a cold-session-safe DSH mock to confirm passive role overlay never calls resolveAgent
    let resolveAgentCalls = 0
    const dshCtx: DshHostContextLike = {
      sessionController: {
        resolveAgent: async () => {
          resolveAgentCalls += 1
          throw new Error('cold session must not be woken')
        },
        list: async () => ({
          items: [
            {
              sessionId: 'dsh-cold-role-1',
              cwd: workspaceDir,
              createdAt: 1000,
              updatedAt: 2000,
            },
          ],
        }),
      },
    }
    sessionPolicyRegistry.bindSessionRole('dsh-cold-role-1', {
      roleId: 'explorer',
      cwd: workspaceDir,
    })

    const hostRuntime = new MetisHostRuntime(
      [
        createAcpEngineRuntime(acpService),
        createDshEngineRuntime(dshCtx, { roleRegistry, sessionPolicyRegistry }),
      ],
      { eventBus, roleRegistry, sessionPolicyRegistry },
    )
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // 1. Create role-bound AGY session (`default` role)
      const createRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'acp:agy',
            cwd: workspaceDir,
            roleId: 'default',
            title: 'Phase 2A Coding',
          }),
        }),
      )
      assert.equal(createRes.status, 200)
      const created = (await createRes.json()) as HostCreateSessionResponse
      // Legacy alias 'default' transparently resolves to canonical 'orchestrator'
      assert.equal(created.session?.roleId, 'orchestrator')
      assert.equal(created.session?.roleName, '任务编排')
      assert.equal(created.session?.capabilities.supportsCompact, true)

      // Verify spawn args + session/new wire params
      assert.equal(mock.spawns.length, 1)
      const firstSpawn = mock.spawns[0]!
      assert.ok(firstSpawn.spec.args.includes('--agent'))
      const agentArgIndex = firstSpawn.spec.args.indexOf('--agent')
      const spawnedAgentProfile = firstSpawn.spec.args[agentArgIndex + 1]
      assert.ok(spawnedAgentProfile)
      assert.match(spawnedAgentProfile!, /^metis-profile-[0-9a-f]{8}$/)
      const expectedOrchProfile = agyRoleCompiler.compileRole(
        roleRegistry.getRole('orchestrator')!,
      ).agentName
      assert.equal(spawnedAgentProfile, expectedOrchProfile)

      const sessionNewReq = firstSpawn.requests.find((r) => r.method === 'session/new')
      assert.ok(sessionNewReq)
      assert.deepEqual(sessionNewReq!.params.additionalDirectories, [overlayDir])
      const meta = sessionNewReq!.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      assert.match(meta.antigravity.systemPrompt.append, /REFUSAL_IS_FINAL/)
      assert.match(meta.antigravity.systemPrompt.append, /任务编排/)

      // Verify per-session AGY policy JSON exists
      const oldPolicyPath = join(policiesDir, 'agy-drv-1.json')
      assert.equal(existsSync(oldPolicyPath), true)
      const policyJson = JSON.parse(readFileSync(oldPolicyPath, 'utf8')) as {
        readonly roleId: string
      }
      assert.equal(policyJson.roleId, 'orchestrator')

      // 2. Cold DSH session listing overlays roleId/roleName without calling resolveAgent
      const listSessionsRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`),
      )
      const listSessionsJson = (await listSessionsRes.json()) as HostSessionsListResponse
      const coldDsh = listSessionsJson.sessions.find((s) => s.sessionId === 'dsh-cold-role-1')
      assert.equal(coldDsh?.roleId, 'explorer')
      assert.equal(coldDsh?.roleName, '探索调研员')
      assert.equal(resolveAgentCalls, 0)

      // 3. 4-state ACP permission enforcement + strict blocking rememberSession
      // 3a. read_file on README.md -> auto-allow
      const allowReadOutcome = (await firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-read-ok',
        name: 'read_file',
        title: 'Read README.md',
        kind: 'read',
        rawInput: { Path: join(workspaceDir, 'README.md') },
      })) as { readonly outcome: { readonly outcome: string; readonly optionId?: string } }
      assert.equal(allowReadOutcome.outcome.outcome, 'selected')
      assert.equal(allowReadOutcome.outcome.optionId, 'allow_once')

      // 3b. read_file on .env -> auto-deny
      const denyEnvOutcome = (await firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-read-env',
        name: 'read_file',
        title: 'Read .env',
        kind: 'read',
        rawInput: { Path: join(workspaceDir, '.env') },
      })) as { readonly outcome: { readonly outcome: string; readonly optionId?: string } }
      assert.equal(denyEnvOutcome.outcome.outcome, 'selected')
      assert.equal(denyEnvOutcome.outcome.optionId, 'reject_once')

      // 3c. High-risk `git push --force` -> parks with strict: true; rememberSession MUST NOT record a grant!
      const strictPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-force-push-1',
        name: 'run_command',
        title: 'git push --force origin main',
        kind: 'execute',
        rawInput: { CommandLine: 'git push --force origin main' },
      })
      await new Promise((r) => setImmediate(r))
      const summaryWhileStrict = acpService.getSessionSummary(created.sessionId)!
      assert.equal(summaryWhileStrict.pendingPermissions.length, 1)
      const strictPerm = summaryWhileStrict.pendingPermissions[0]!
      assert.equal(strictPerm.strict, true)
      assert.equal(strictPerm.capability, 'terminal.exec')

      const strictRespondRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            requestId: strictPerm.requestId,
            decision: 'allow_session',
            rememberSession: true,
          }),
        }),
      )
      assert.equal(strictRespondRes.status, 200)
      await strictPromise

      // Zero session grants recorded for ask_strict!
      assert.deepEqual(sessionPolicyRegistry.listGrants(created.sessionId), [])

      // 3d. Normal `npm test` -> parks non-strict, rememberSession records grant, second call auto-allows!
      const normalPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-npm-test-1',
        name: 'run_command',
        title: 'npm test',
        kind: 'execute',
        rawInput: { CommandLine: 'npm test' },
      })
      await new Promise((r) => setImmediate(r))
      const normalPerm = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]!
      assert.equal(normalPerm.strict, undefined)

      await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            requestId: normalPerm.requestId,
            decision: 'allow_session',
            rememberSession: true,
          }),
        }),
      )
      await normalPromise
      assert.equal(sessionPolicyRegistry.listGrants(created.sessionId).length, 1)

      // Subsequent identical command auto-allows without parking!
      const secondNormalOutcome = (await firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-npm-test-2',
        name: 'run_command',
        title: 'npm test',
        kind: 'execute',
        rawInput: { CommandLine: 'npm test' },
      })) as { readonly outcome: { readonly outcome: string; readonly optionId?: string } }
      assert.equal(secondNormalOutcome.outcome.outcome, 'selected')
      assert.equal(secondNormalOutcome.outcome.optionId, 'allow_once')

      // Revoking the grant via HTTP DELETE causes `npm test` to ask again immediately
      const grantToRevoke = sessionPolicyRegistry.listGrants(created.sessionId)[0]!
      const revokeRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionGrants}?sessionId=${encodeURIComponent(created.sessionId)}&grantId=${encodeURIComponent(grantToRevoke.id)}`,
          { method: 'DELETE' },
        ),
      )
      assert.equal(revokeRes.status, 200)
      const afterRevokePromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-npm-test-3',
        name: 'run_command',
        title: 'npm test',
        kind: 'execute',
        rawInput: { CommandLine: 'npm test' },
      })
      await new Promise((r) => setImmediate(r))
      const revokedPending = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]
      assert.ok(revokedPending, 'Expected revoked command grant to prompt again')
      await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            requestId: revokedPending!.requestId,
            decision: 'allow_once',
          }),
        }),
      )
      await afterRevokePromise

      // 4. /compact platform summary rollover when availableCommands lacks `compact`
      const compactRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: created.sessionId,
            line: '/compact focus on auth',
          }),
        }),
      )
      assert.equal(compactRes.status, 200)
      const compactJson = (await compactRes.json()) as HostSlashCommandExecuteResult
      assert.equal(compactJson.outcome, 'dispatched')
      assert.equal(compactJson.commandName, 'compact')
      assert.equal(
        compactJson.message,
        '已通过 Metis 摘要交接完成上下文压缩，并切换到新会话。',
      )
      assert.ok(compactJson.sessionId && compactJson.sessionId !== created.sessionId)
      assert.equal(compactJson.previousSessionId, created.sessionId)
      assert.match(compactJson.compactedSummary ?? '', /Ship Phase 2A auth/)

      // Verify old session archived and its AGY policy file cleaned up
      assert.equal(acpService.getSessionSummary(created.sessionId)?.archived, true)
      assert.equal(existsSync(oldPolicyPath), false)

      // Verify new session inherited roleId + cwd + seeded systemPrompt.append + policy file
      const newSummary = acpService.getSessionSummary(compactJson.sessionId!)
      assert.equal(newSummary?.roleId, 'orchestrator')
      assert.equal(newSummary?.cwd, workspaceDir)
      assert.equal(existsSync(join(policiesDir, 'agy-drv-2.json')), true)

      const secondSessionNew = firstSpawn.requests
        .concat(...mock.spawns.slice(1).map((s) => s.requests))
        .filter((r) => r.method === 'session/new')[1]
      assert.ok(secondSessionNew)
      const secondMeta = secondSessionNew!.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      assert.match(secondMeta.antigravity.systemPrompt.append, /Compacted Context Handoff/)
      assert.match(secondMeta.antigravity.systemPrompt.append, /Ship Phase 2A auth/)
    } finally {
      eventBus.dispose()
      await acpService.dispose()
      safeRemoveTree(metisHome)
    }
  })

  it('M2 + Minor #7: forwards strict/capability on ACP & DSH permission events, overlays DSH getSessionEvents summary, and strictly validates roleId on HTTP routes', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-p2a-m2-m7-'))
    const workspaceDir = join(metisHome, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    try {
      // M2a: normalizeAcpEventsToMetis forwards strict & capability
      const acpNormalized = normalizeAcpEventsToMetis('acp-agy-1', [
        {
          seq: 1,
          timestamp: 1000,
          event: {
            kind: 'permission_request',
            requestId: 'req-strict-1',
            toolName: 'run_command',
            title: 'git push --force',
            strict: true,
            capability: 'terminal.exec',
          },
        },
      ])
      assert.equal(acpNormalized.length, 1)
      const acpPermEv = acpNormalized[0] as MetisPermissionRequestEvent
      assert.equal(acpPermEv.kind, 'permission_request')
      assert.equal(acpPermEv.strict, true)
      assert.equal(acpPermEv.capability, 'terminal.exec')

      // M2b: normalizeDshEventsToMetis detects [ask_strict] in approval/asked reason/summary
      const dshNormalized = normalizeDshEventsToMetis('dsh-1', [
        {
          seq: 5,
          timestamp: 2000,
          type: 'approval/asked',
          data: {
            id: 'apr-1',
            toolName: 'bash',
            reason: '[ask_strict] Global redline: high-risk shell command requires strict confirmation',
          },
        },
        {
          seq: 6,
          timestamp: 2001,
          type: 'approval/asked',
          data: {
            id: 'apr-2',
            toolName: 'bash',
            reason: 'Normal approval',
          },
        },
      ])
      assert.equal(dshNormalized.length, 2)
      assert.equal((dshNormalized[0] as MetisPermissionRequestEvent).strict, true)
      assert.equal((dshNormalized[1] as MetisPermissionRequestEvent).strict, undefined)

      // M2c: DshEngineRuntime.getSessionEvents overlays roleId, roleName, and sessionGrants
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      sessionPolicyRegistry.bindSessionRole('dsh-ev-1', { roleId: 'planner', cwd: workspaceDir })
      sessionPolicyRegistry.addGrant('dsh-ev-1', {
        capability: 'fs.write',
        scopeKey: 'fs.write:docs',
        label: 'Allow docs write',
        match: { paths: ['docs/**'] },
      })

      const dshCtx: DshHostContextLike = {
        sessionController: {
          list: async () => ({
            items: [{ sessionId: 'dsh-ev-1', cwd: workspaceDir, createdAt: 1000, updatedAt: 2000 }],
          }),
          events: async () => ({ records: [], cursor: 0, hasMore: false }),
        },
      }
      const hostRuntime = new MetisHostRuntime(
        [createDshEngineRuntime(dshCtx, { roleRegistry, sessionPolicyRegistry })],
        { roleRegistry, sessionPolicyRegistry },
      )
      const handler = createHostRuntimeFetchHandler(hostRuntime)

      const evRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-ev-1`,
        ),
      )
      assert.equal(evRes.status, 200)
      const evJson = (await evRes.json()) as HostSessionEventsResponse
      assert.equal(evJson.session?.roleId, 'planner')
      assert.equal(evJson.session?.roleName, '架构规划')
      assert.equal(evJson.session?.sessionGrants?.length, 1)

      // Minor #7: strict 400 BAD_REQUEST on invalid roleId in POST /api/metis/sessions & GET /api/metis/runtime/roles?id=
      for (const badBody of [
        { roleId: '' },
        { roleId: '   ' },
        { roleId: 'INVALID!' },
        { roleId: 123 },
        { roleId: null },
      ]) {
        const res = await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(badBody),
          }),
        )
        assert.equal(res.status, 400, `Expected 400 for body ${JSON.stringify(badBody)}`)
      }

      const emptyIdRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}?id=`),
      )
      assert.equal(emptyIdRes.status, 400)
      const invalidIdRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.roles}?id=../escape`),
      )
      assert.equal(invalidIdRes.status, 400)
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('M4 + M8 (DSH): resolves workspaceId cwd, clamps role sandbox, reconciles live agent tools, copies bindings on fork, and clears grants on archive', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-p2a-dsh-m4-'))
    const workspaceDir = join(metisHome, 'ws-repo')
    mkdirSync(workspaceDir, { recursive: true })
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

      const appliedPermissionCommands: Array<{ readonly sessionId: string; readonly cmd: string }> = []
      const restrictedBySession = new Map<string, readonly string[]>()
      const createdSessions = new Map<string, { readonly cwd: string; archived: boolean }>()
      const liveAgents = new Map<string, {
        readonly id: string
        readonly session: { readonly id: string; readonly header: { readonly cwd: string } }
        readonly tools: {
          readonly view: () => { readonly restrictableNames: Set<string> }
          readonly restrict: (filter: { readonly deny?: readonly string[] }) => void
        }
      }>()
      let seq = 0

      const makeLiveAgent = (sid: string, cwd: string) => ({
        id: sid,
        session: { id: sid, header: { cwd } },
        tools: {
          view: () => ({
            restrictableNames: new Set(['read', 'write', 'edit', 'apply_patch', 'bash', 'subagent']),
          }),
          restrict: (filter: { readonly deny?: readonly string[] }) => {
            if (filter.deny) restrictedBySession.set(sid, filter.deny)
          },
        },
      })

      const dshCtx: DshHostContextLike = {
        agents: {
          get: (sid) => liveAgents.get(sid),
        },
        commands: {
          execute: async (agent, cmd) => {
            const sid = agent.id ?? 'unknown'
            appliedPermissionCommands.push({ sessionId: sid, cmd })
            return { result: { kind: 'success' } }
          },
        },
        workspaceController: {
          archiveSession: async ({ sessionId }) => {
            const entry = createdSessions.get(sessionId)
            if (entry) entry.archived = true
            return { archivedSessionIds: [sessionId] }
          },
        },
        sessionController: {
          resolveAgent: async (sid) => {
            const agent = liveAgents.get(sid)
            if (!agent) return { error: { code: 'session/not-found', message: 'missing' } }
            return { agent }
          },
          list: async () => ({
            items: [...createdSessions.entries()].map(([sessionId, info]) => ({
              sessionId,
              cwd: info.cwd,
              archived: info.archived,
              createdAt: 1000,
              updatedAt: 2000,
            })),
          }),
          create: async () => {
            const sid = `dsh-created-${++seq}`
            // Simulate agent/created firing inside controller.create() BEFORE bindSessionRole()!
            createdSessions.set(sid, { cwd: workspaceDir, archived: false })
            liveAgents.set(sid, makeLiveAgent(sid, workspaceDir))
            return { sessionId: sid }
          },
          fork: async () => {
            const sid = `dsh-forked-${++seq}`
            createdSessions.set(sid, { cwd: workspaceDir, archived: false })
            liveAgents.set(sid, makeLiveAgent(sid, workspaceDir))
            return { sessionId: sid }
          },
        },
      }

      const dshRuntime = createDshEngineRuntime(dshCtx, { roleRegistry, sessionPolicyRegistry })
      const hostRuntime = new MetisHostRuntime([dshRuntime], { roleRegistry, sessionPolicyRegistry })

      // 1. workspaceId-created explorer session requesting permissionMode: 'full-access' ->
      //    resolves effectiveCwd, clamps preset to 'plan', and immediately reconciles live agent tools.restrict!
      const explorerCreated = await hostRuntime.createSession({
        workspaceId: 'ws-1',
        roleId: 'explorer',
        onAsk: 'deny',
        permissionMode: 'full-access',
      })
      assert.equal(explorerCreated.session?.roleId, 'explorer')
      assert.equal(sessionPolicyRegistry.getSessionBinding(explorerCreated.sessionId)?.cwd, workspaceDir)
      assert.equal(
        appliedPermissionCommands.find((c) => c.sessionId === explorerCreated.sessionId)?.cmd,
        '/permission plan',
      )
      const restrictedExplorer = restrictedBySession.get(explorerCreated.sessionId) ?? []
      assert.ok(restrictedExplorer.includes('write'))
      assert.ok(restrictedExplorer.includes('bash'))
      assert.ok(restrictedExplorer.includes('subagent'))

      // Verify relative workspace path matching works on the workspaceId-created session
      const provider = sessionPolicyRegistry.asAgentBaseProvider()
      assert.equal(
        provider.evaluateTool(explorerCreated.sessionId, {
          name: 'read',
          arguments: { path: join(workspaceDir, 'README.md') },
        })?.decision,
        'allow',
      )

      // 2. default role (workspace-write) requesting 'full-access' -> clamped to 'default' (NEVER full-access)
      const defaultCreated = await hostRuntime.createSession({
        workspaceId: 'ws-1',
        roleId: 'default',
        permissionMode: 'full-access',
      })
      assert.equal(
        appliedPermissionCommands.find((c) => c.sessionId === defaultCreated.sessionId)?.cmd,
        '/permission default',
      )

      // 3. DSH forkSession copies parent's roleId, onAsk, cwd, and workId onto forked session
      sessionPolicyRegistry.bindSessionRole(explorerCreated.sessionId, {
        workId: 'wrk_fork_123',
      })
      const forked = await hostRuntime.forkSession({ sessionId: explorerCreated.sessionId })
      assert.equal(forked.ok, true)
      assert.ok(forked.sessionId)
      const forkedBinding = sessionPolicyRegistry.getSessionBinding(forked.sessionId!)
      assert.equal(forkedBinding?.roleId, 'explorer')
      assert.equal(forkedBinding?.onAsk, 'deny')
      assert.equal(forkedBinding?.cwd, workspaceDir)
      assert.equal(forkedBinding?.workId, 'wrk_fork_123')
      assert.equal(forked.session?.roleId, 'explorer')
      assert.ok((restrictedBySession.get(forked.sessionId!) ?? []).includes('bash'))

      // 4. M8: Archiving DSH session clears its in-memory grants
      sessionPolicyRegistry.addGrant(defaultCreated.sessionId, {
        capability: 'terminal.exec',
        scopeKey: 'pnpm test',
        label: 'Allow pnpm test',
      })
      assert.equal(sessionPolicyRegistry.listGrants(defaultCreated.sessionId).length, 1)
      await hostRuntime.archiveSession({ sessionId: defaultCreated.sessionId })
      assert.equal(sessionPolicyRegistry.listGrants(defaultCreated.sessionId).length, 0)
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('M4 (ACP fork) + M5 (safe literal grants & no blanket grant) + M8 (archive grants clear, resume fallback policy cleanup, createSession throw cleanup)', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-p2a-acp-m4-m5-m8-'))
    const workspaceDir = join(metisHome, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const overlayDir = join(metisHome, 'acp-overlay')
    const policiesDir = join(metisHome, 'runtime', 'agy-policies')
    const eventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const agyRoleCompiler = new AgyRoleCompiler({
      overlayDir,
      policiesDir,
      hookShimPath: DIST_HOOK_SHIM_PATH,
    })
    let clockMs = 1_700_000_000_000
    const mock = createInteractiveAgyMockSpawner({
      supportsFork: true,
      failResumeWithNewSession: true,
    })
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      sharedSpawnCwd: join(metisHome, 'acp-cwd'),
      now: () => clockMs,
      idleTimeoutMs: 1_000,
      eventBus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      spawnImpl: mock.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler,
    })

    try {
      const created = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'default',
        title: 'M4/M5/M8 Test',
      })
      const firstSpawn = mock.spawns[0]!

      // M5a: `rm *.tmp` with rememberSession: true -> escaped literal grant; `rm important.tmp` STILL asks!
      const rmStarPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-rm-star-1',
        name: 'run_command',
        title: 'rm *.tmp',
        kind: 'execute',
        rawInput: { CommandLine: 'rm *.tmp' },
      })
      await new Promise((r) => setImmediate(r))
      const rmStarPerm = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]!
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: rmStarPerm.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await rmStarPromise

      const grantsAfterRm = sessionPolicyRegistry.listGrants(created.sessionId)
      assert.equal(grantsAfterRm.length, 1)
      assert.deepEqual(grantsAfterRm[0]!.match?.commands, ['rm \\*.tmp'])

      // Exact `rm *.tmp` auto-allows
      const rmExactRes = (await firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-rm-star-2',
        name: 'run_command',
        title: 'rm *.tmp',
        kind: 'execute',
        rawInput: { CommandLine: 'rm *.tmp' },
      })) as { readonly outcome: { readonly outcome: string; readonly optionId?: string } }
      assert.equal(rmExactRes.outcome.optionId, 'allow_once')

      // Different command `rm important.tmp` MUST STILL ASK (never matched by wildcard!)
      const rmOtherPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-rm-other-1',
        name: 'run_command',
        title: 'rm important.tmp',
        kind: 'execute',
        rawInput: { CommandLine: 'rm important.tmp' },
      })
      await new Promise((r) => setImmediate(r))
      const rmOtherPerm = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]
      assert.ok(rmOtherPerm, 'Expected rm important.tmp to still prompt instead of matching literal rm \\*.tmp')
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: rmOtherPerm!.requestId,
        optionId: 'reject_once',
      })
      await rmOtherPromise

      // M5b: `git checkout -- *` and outside-workspace `/tmp/a*.txt` are also literal-escaped!
      const gitStarPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-git-star-1',
        name: 'run_command',
        title: 'git checkout -- *',
        kind: 'execute',
        rawInput: { CommandLine: 'git checkout -- *' },
      })
      await new Promise((r) => setImmediate(r))
      const gitStarPerm = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]!
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: gitStarPerm.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await gitStarPromise
      const gitOtherPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-git-other-1',
        name: 'run_command',
        title: 'git checkout -- src/app.ts',
        kind: 'execute',
        rawInput: { CommandLine: 'git checkout -- src/app.ts' },
      })
      await new Promise((r) => setImmediate(r))
      const gitOtherPerm = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]
      assert.ok(gitOtherPerm, 'Expected git checkout -- src/app.ts to still prompt')
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: gitOtherPerm!.requestId,
        optionId: 'reject_once',
      })
      await gitOtherPromise

      // M5c: Unscoped request (no command / path / etc.) with rememberSession: true -> NO blanket grant recorded!
      const grantCountBeforeUnscoped = sessionPolicyRegistry.listGrants(created.sessionId).length
      const unscopedPromise = firstSpawn.sendPermissionRequest('agy-drv-1', {
        toolCallId: 'tc-unscoped-1',
        kind: 'other',
      })
      await new Promise((r) => setImmediate(r))
      const unscopedPerm = acpService.getSessionSummary(created.sessionId)!.pendingPermissions[0]!
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: unscopedPerm.requestId,
        optionId: 'allow_once',
        rememberSession: true,
      })
      await unscopedPromise
      assert.equal(
        sessionPolicyRegistry.listGrants(created.sessionId).length,
        grantCountBeforeUnscoped,
      )

      // M4 (ACP forkSession): passes overlayDir + _meta.antigravity into session/fork AND writes forked policy file
      const forked = await acpService.forkSession(created.sessionId, { title: 'Forked AGY' })
      assert.equal(forked.ok, true)
      assert.ok(forked.sessionId)
      const forkReq = firstSpawn.requests.find((r) => r.method === 'session/fork')
      assert.ok(forkReq, 'Expected session/fork RPC')
      assert.deepEqual(forkReq!.params.additionalDirectories, [overlayDir])
      const forkMeta = forkReq!.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      assert.match(forkMeta.antigravity.systemPrompt.append, /REFUSAL_IS_FINAL/)
      assert.equal(existsSync(join(policiesDir, 'agy-drv-2.json')), true)

      // M8 (archive clears grants): archiving created session clears its grants
      assert.ok(sessionPolicyRegistry.listGrants(created.sessionId).length > 0)
      await acpService.archiveSession(created.sessionId, { force: true })
      assert.equal(sessionPolicyRegistry.listGrants(created.sessionId).length, 0)

      // M8 (ensureSessionLive fallback deletes old driverSessionId policy file):
      // Reap idle live connection on forked session, then sendPrompt forces resumeSession -> -32601 -> session/new (`agy-drv-3`)
      // Old policy `agy-drv-2.json` MUST be deleted while new `agy-drv-3.json` exists!
      const forkedBefore = acpService.getSessionSummary(forked.sessionId!)!
      assert.equal(forkedBefore.driverSessionId, 'agy-drv-2')
      clockMs += 10_000
      const reaped = await acpService.reapIdleSessions()
      assert.ok(reaped.includes(forked.sessionId!))
      assert.equal(existsSync(join(policiesDir, 'agy-drv-2.json')), true)
      await acpService.sendPrompt({ sessionId: forked.sessionId!, text: 'hello after respawn' })
      assert.equal(existsSync(join(policiesDir, 'agy-drv-2.json')), false)
      assert.equal(existsSync(join(policiesDir, 'agy-drv-3.json')), true)

      // M8 (createSession throwing post-writeSessionPolicy cleans up orphaned policy file):
      const originalBind = sessionPolicyRegistry.bindSessionRole.bind(sessionPolicyRegistry)
      sessionPolicyRegistry.bindSessionRole = () => {
        throw new Error('simulated post-write failure')
      }
      await assert.rejects(
        () =>
          acpService.createSession({
            driverId: 'agy',
            cwd: workspaceDir,
            roleId: 'default',
          }),
        /simulated post-write failure/,
      )
      sessionPolicyRegistry.bindSessionRole = originalBind
      assert.equal(existsSync(join(policiesDir, 'agy-drv-4.json')), false)
    } finally {
      eventBus.dispose()
      await acpService.dispose()
      safeRemoveTree(metisHome)
    }
  })

  it('M3 (/compact rollover hardening): guards busy turns (409), aborts without replacing/archiving on cancelled/empty summary, preserves onAsk, and rolls back failed non-AGY handoff', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-p2a-compact-m3-'))
    const workspaceDir = join(metisHome, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

      // Harness around mock AcpEngineServiceLike to deterministically exercise EVERY M3 edge case
      let state: 'idle' | 'running' = 'running'
      let driverId = 'agy'
      let summaryStopReason: string | undefined = 'end_turn'
      let summaryReply = 'Structured handoff summary.'
      let failSeedPrompt = false
      let createdSessions: Array<{ readonly sessionId: string; readonly params: Record<string, unknown> }> = []
      const archivedIds: string[] = []
      const deletedIds: string[] = []
      const capturedSignals: Array<AbortSignal | undefined> = []

      const mockAcp: AcpEngineServiceLike = {
        listEngines: () => [],
        listSessions: () => [],
        getSessionSummary: (sid) => {
          if (sid === 'acp-orig-1') {
            return {
              sessionId: 'acp-orig-1',
              driverId,
              cwd: workspaceDir,
              title: 'Original Session',
              state,
              lastActivityMs: 1000,
              archived: archivedIds.includes('acp-orig-1'),
              permissionMode: 'default',
              roleId: 'default',
              onAsk: 'deny',
              mcpServerNames: ['metis-work'],
              availableCommands: [{ name: 'status', description: 'Status' }],
              lastSeq: 1,
            }
          }
          const created = createdSessions.find((c) => c.sessionId === sid)
          if (created) {
            return {
              sessionId: sid,
              driverId,
              cwd: workspaceDir,
              state: 'idle',
              lastActivityMs: 2000,
              archived: archivedIds.includes(sid),
              permissionMode: 'default',
              roleId: 'default',
              onAsk: 'deny',
              availableCommands: [],
              lastSeq: 0,
            }
          }
          return undefined
        },
        hasSession: (sid) => sid === 'acp-orig-1' || createdSessions.some((c) => c.sessionId === sid),
        createSession: async (params) => {
          const sid = `acp-new-${createdSessions.length + 1}`
          createdSessions.push({ sessionId: sid, params: params as unknown as Record<string, unknown> })
          return {
            sessionId: sid,
            driverId: params.driverId,
            cwd: params.cwd,
            state: 'idle',
            lastActivityMs: 2000,
            permissionMode: 'default',
            ...(params.roleId ? { roleId: params.roleId } : {}),
            ...(params.onAsk ? { onAsk: params.onAsk } : {}),
            availableCommands: [],
            lastSeq: 0,
          }
        },
        sendPrompt: async (params) => {
          capturedSignals.push(params.signal)
          if (params.sessionId !== 'acp-orig-1' && failSeedPrompt) {
            throw new Error('seed prompt network error')
          }
          return { turnId: 'turn-1', ...(summaryStopReason ? { stopReason: summaryStopReason } : {}) }
        },
        getSessionEvents: (sid) => ({
          session: mockAcp.getSessionSummary(sid)!,
          events:
            summaryReply.length > 0
              ? [
                  {
                    seq: 2,
                    timestamp: 1500,
                    event: { kind: 'message_chunk', role: 'assistant', text: summaryReply },
                  },
                ]
              : [],
        }),
        setPermissionMode: async () => ({}),
        startPromptAsync: () => ({ accepted: true }),
        archiveSession: async (sid) => {
          archivedIds.push(sid)
          return { ok: true }
        },
        deleteSession: async (sid) => {
          deletedIds.push(sid)
          return { ok: true }
        },
      }

      const acpRuntime = createAcpEngineRuntime(mockAcp, { sessionPolicyRegistry })
      const hostRuntime = new MetisHostRuntime([acpRuntime], { roleRegistry, sessionPolicyRegistry })

      // 1. Busy session throws 409 SESSION_BUSY without creating replacement or archiving
      await assert.rejects(
        () => hostRuntime.executeCommand({ sessionId: 'acp-orig-1', line: '/compact' }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'SESSION_BUSY',
      )
      assert.equal(createdSessions.length, 0)
      assert.equal(archivedIds.length, 0)

      // 2. Cancelled summary turn -> returns error WITHOUT creating replacement or archiving original
      state = 'idle'
      summaryStopReason = 'cancelled'
      const cancelledRes = await hostRuntime.executeCommand({
        sessionId: 'acp-orig-1',
        line: '/compact',
      })
      assert.equal(cancelledRes.outcome, 'error')
      assert.equal(createdSessions.length, 0)
      assert.equal(archivedIds.length, 0)

      // 3. Empty assistant summary -> returns error WITHOUT creating replacement or archiving original
      summaryStopReason = 'end_turn'
      summaryReply = '   '
      const emptyRes = await hostRuntime.executeCommand({
        sessionId: 'acp-orig-1',
        line: '/compact',
      })
      assert.equal(emptyRes.outcome, 'error')
      assert.equal(createdSessions.length, 0)
      assert.equal(archivedIds.length, 0)

      // 4. Non-AGY handoff seeding failure -> rolls back replacement session & keeps original unarchived
      driverId = 'codex'
      summaryReply = 'Valid summary for codex.'
      failSeedPrompt = true
      const seedFailRes = await hostRuntime.executeCommand({
        sessionId: 'acp-orig-1',
        line: '/compact',
      })
      assert.equal(seedFailRes.outcome, 'error')
      assert.equal(createdSessions.length, 1)
      assert.deepEqual(deletedIds, ['acp-new-1'])
      assert.deepEqual(archivedIds, [])

      // 5. Successful AGY rollover passes signal and preserves onAsk, roleId, cwd, mcpServerNames
      driverId = 'agy'
      failSeedPrompt = false
      const controller = new AbortController()
      const okRes = await hostRuntime.executeCommand(
        { sessionId: 'acp-orig-1', line: '/compact focus on tests' },
        controller.signal,
      )
      assert.equal(okRes.outcome, 'dispatched')
      assert.equal(okRes.sessionId, 'acp-new-2')
      assert.equal(capturedSignals[capturedSignals.length - 1], controller.signal)
      const createdParams = createdSessions[1]!.params
      assert.equal(createdParams.onAsk, 'deny')
      assert.equal(createdParams.roleId, 'default')
      assert.equal(createdParams.cwd, workspaceDir)
      assert.deepEqual(createdParams.mcpServerNames, ['metis-work'])
      assert.deepEqual(archivedIds, ['acp-orig-1'])
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('shares a single agy acp process across distinct roles with identical normalized tool profiles while isolating prompts and PreToolUse policies', async () => {
    const metisHome = mkdtempSync(join(tmpdir(), 'metis-agy-pool-share-'))
    const workspaceDir = join(metisHome, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const overlayDir = join(metisHome, 'acp-overlay')
    const policiesDir = join(metisHome, 'runtime', 'agy-policies')
    const mock = createInteractiveAgyMockSpawner()

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    roleRegistry.saveRole({
      spec: {
        schemaVersion: 1,
        id: 'worker-specialist',
        name: '专职实现员',
        description: 'Custom worker sharing identical built-in tools with worker',
        capabilities: ['fs.read', 'fs.write', 'terminal.exec', 'search.code'],
        permissions: {
          sandbox: 'workspace-write',
          defaults: { 'fs.read': 'allow', 'fs.write': 'allow', 'terminal.exec': 'ask' },
        },
        delegation: { allow: [], maxDepth: 0, interaction: 'continuable' },
        prompt: 'SPECIALIST_WORKER_IDENTITY_MARKER',
      },
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const agyRoleCompiler = new AgyRoleCompiler({
      overlayDir,
      policiesDir,
      hookShimPath: DIST_HOOK_SHIM_PATH,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
    })
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      sharedSpawnCwd: join(metisHome, 'acp-cwd'),
      agyBrainDir: join(metisHome, 'brain'),
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      spawnImpl: mock.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
    })

    try {
      // 1. Built-in `orchestrator` (workspace-write) and `planner` (strictly read-only, zero fs.write)
      //    get distinct normalized AGY tool profiles so planner never receives write_file/edit_file.
      const sOrch = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'orchestrator',
      })
      const sPlanner = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'planner',
      })
      const expectedOrchProfile = computeAgyToolProfileName({
        tools: ['read_file', 'write_file', 'edit_file', 'search_web', 'ask_question', 'update_steps'],
        excludeDefaultComponents: false,
      })
      const expectedPlannerProfile = computeAgyToolProfileName({
        tools: ['read_file', 'search_web', 'ask_question', 'update_steps'],
        excludeDefaultComponents: false,
      })
      assert.equal(mock.spawns.length, 2)
      assert.ok(mock.spawns[0]!.spec.args.includes(expectedOrchProfile))
      assert.ok(mock.spawns[1]!.spec.args.includes(expectedPlannerProfile))

      const orchReq = mock.spawns[0]!.requests.find((r) => r.method === 'session/new')!
      const plannerReq = mock.spawns[1]!.requests.find((r) => r.method === 'session/new')!
      const orchMeta = orchReq.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      const plannerMeta = plannerReq.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      assert.match(orchMeta.antigravity.systemPrompt.append, /orchestrator/)
      assert.match(plannerMeta.antigravity.systemPrompt.append, /STRATEGIC SOFTWARE ARCHITECT AND PLANNER/)
      assert.equal(
        orchMeta.antigravity.systemPrompt.append.includes('STRATEGIC SOFTWARE ARCHITECT AND PLANNER'),
        false,
      )

      // 2. Built-in `worker` and custom `worker-specialist` share ONE separate `agy acp` process
      const sWorker = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'worker',
      })
      const sSpecialist = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'worker-specialist',
      })
      const expectedWorkerProfile = computeAgyToolProfileName({
        tools: ['read_file', 'write_file', 'edit_file'],
        excludeDefaultComponents: false,
      })
      assert.equal(mock.spawns.length, 3)
      assert.ok(mock.spawns[2]!.spec.args.includes(expectedWorkerProfile))

      const workerReqs = mock.spawns[2]!.requests.filter((r) => r.method === 'session/new')
      assert.equal(workerReqs.length, 2)
      const meta1 = workerReqs[0]!.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      const meta2 = workerReqs[1]!.params._meta as {
        readonly antigravity: { readonly systemPrompt: { readonly append: string } }
      }
      assert.match(meta1.antigravity.systemPrompt.append, /worker/)
      assert.equal(meta1.antigravity.systemPrompt.append.includes('SPECIALIST_WORKER_IDENTITY_MARKER'), false)
      assert.match(meta2.antigravity.systemPrompt.append, /SPECIALIST_WORKER_IDENTITY_MARKER/)

      // Per-session PreToolUse policies remain strictly isolated by driverSessionId
      const pOrch = JSON.parse(readFileSync(join(policiesDir, 'agy-drv-1.json'), 'utf8')) as {
        readonly roleId: string
        readonly deniedTools: readonly string[]
        readonly roleWriteAllowRules: readonly unknown[]
      }
      const pPlan = JSON.parse(readFileSync(join(policiesDir, 'agy-drv-2.json'), 'utf8')) as {
        readonly roleId: string
        readonly deniedTools: readonly string[]
        readonly roleWriteAllowRules: readonly unknown[]
      }
      assert.equal(pOrch.roleId, 'orchestrator')
      assert.equal(pPlan.roleId, 'planner')
      assert.ok(pPlan.deniedTools.includes('write_file'), 'built-in planner must deny write_file')
      assert.ok(pPlan.deniedTools.includes('edit_file'), 'built-in planner must deny edit_file')
      assert.equal(pPlan.roleWriteAllowRules.length, 0)
      assert.equal(pOrch.roleWriteAllowRules.length, 0)
      assert.notEqual(sOrch.sessionId, sPlanner.sessionId)
      assert.notEqual(sWorker.sessionId, sSpecialist.sessionId)
    } finally {
      await acpService.dispose()
      safeRemoveTree(metisHome)
    }
  })
})
