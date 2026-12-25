import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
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
  resolveMetisWorkSidecarDir,
} from '@metis/dsh-adapter'
import {
  METIS_RUNTIME_ROUTES,
  type HostSessionSummary,
  type MetisRoleSpec,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { AgyRoleCompiler, shouldAttachMetisWork } from '../src/agy-role-compiler.ts'
import { EnvSettingsStore } from '../src/env-settings.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createHostRuntimeFetchHandler,
  isSidecarSessionSummary,
} from '../src/host-runtime.ts'
import { InternalCapabilityBridge } from '../src/internal-capability-bridge.ts'
import {
  MetisDelegationService,
  type DelegationHostRuntimeLike,
} from '../src/metis-delegation-service.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { BUILTIN_METIS_ROLES, MetisRoleRegistry } from '../src/roles.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'

interface RecordedSessionRpc {
  readonly method: string
  readonly mcpServers?: ReadonlyArray<{
    readonly name: string
    readonly transport?: string
    readonly command?: string
    readonly args?: readonly string[]
    readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }>
  }>
  readonly meta?: Readonly<Record<string, unknown>>
}

function createFakeAgyHarness(): {
  readonly spawnImpl: AcpSpawnFn
  readonly sessionRpcs: RecordedSessionRpc[]
} {
  const sessionRpcs: RecordedSessionRpc[] = []
  let seq = 0

  const spawnImpl: AcpSpawnFn = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
    let buffer = ''

    const sendJson = (payload: unknown): void => {
      stdout.write(`${JSON.stringify(payload)}\n`)
    }

    stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        idx = buffer.indexOf('\n')
        if (!line) continue
        const msg = JSON.parse(line) as {
          readonly id?: number | string
          readonly method?: string
          readonly params?: Record<string, unknown>
        }
        if (msg.method === 'initialize') {
          sendJson({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                mcpCapabilities: { http: true, sse: true },
              },
              authMethods: [],
            },
          })
          continue
        }
        if (msg.method === 'session/new' || msg.method === 'session/load' || msg.method === 'session/resume') {
          seq += 1
          const params = msg.params ?? {}
          sessionRpcs.push({
            method: msg.method,
            mcpServers: Array.isArray(params.mcpServers)
              ? (params.mcpServers as RecordedSessionRpc['mcpServers'])
              : [],
            meta: (params._meta ?? {}) as Record<string, unknown>,
          })
          sendJson({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `drv-sidecar-${seq}`,
              configOptions: [],
              availableCommands: [],
            },
          })
          continue
        }
        if (msg.id !== undefined) {
          sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
      }
    })

    const child: ManagedChildProcess = {
      pid: 99999,
      stdin,
      stdout,
      stderr,
      kill() {
        for (const cb of exitListeners) cb(0, null)
        return true
      },
      onExit(cb) {
        exitListeners.push(cb)
        return () => {
          const i = exitListeners.indexOf(cb)
          if (i >= 0) exitListeners.splice(i, 1)
        }
      },
    }
    return child
  }

  return { spawnImpl, sessionRpcs }
}

describe('Chief v2 foundation: 5 built-in roles, sidecar isolation, fast-model stubs & delegation reparenting', () => {
  it('retires built-in chief role, ships exact 5 built-in roles, and fails closed to explorer for retired work kinds', () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-5roles-'))
    try {
      assert.deepEqual(
        BUILTIN_METIS_ROLES.map((r) => r.id),
        ['orchestrator', 'planner', 'worker', 'explorer', 'reviewer'],
      )
      for (const role of BUILTIN_METIS_ROLES) {
        assert.equal(role.delegation?.crossWorkspace, undefined)
      }
      const registry = new MetisRoleRegistry({
        rolesDir: resolveMetisRolesDir(root),
        hostConfigDir: resolveMetisHostConfigDir(root),
      })
      assert.equal(registry.getRole('chief'), undefined)
      assert.equal(registry.getRole('router'), undefined)
      assert.equal(registry.resolveRoleForWorkKind('router').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('coordinator').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('classifier').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('chief').id, 'explorer')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('shouldAttachMetisWork SSOT returns false for origin=sidecar and true for roles with any work.{read,signal,mutate}', () => {
    const orchestrator = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    const explorer = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
    const planner = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
    const customNoWork: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'custom-reader',
      name: 'Custom Reader',
      description: 'Read-only without work capabilities',
      capabilities: ['fs.read'],
      permissions: { sandbox: 'read-only', defaults: { 'fs.read': 'allow' } },
      prompt: 'Read only.',
    }

    assert.equal(shouldAttachMetisWork(orchestrator, 'sidecar'), false)
    assert.equal(shouldAttachMetisWork(explorer, 'sidecar'), false)
    assert.equal(shouldAttachMetisWork(undefined, 'sidecar'), false)
    assert.equal(shouldAttachMetisWork(orchestrator, 'user'), true)
    assert.equal(shouldAttachMetisWork(planner, 'user'), true)
    assert.equal(shouldAttachMetisWork(explorer, 'user'), true)
    assert.equal(shouldAttachMetisWork(customNoWork, 'user'), false)
    assert.equal(shouldAttachMetisWork(undefined, 'user'), false)
  })

  it('enforces hard zero-tool / zero-MCP isolation for origin=sidecar, hides sidecar from listSessions, and keeps sweepStaleSidecarSessions strictly lazy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-sidecar-iso-'))
    const metisHome = join(root, '.metis')
    const workspaceDir = join(root, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      probeDirenvBinary: async () => ({ available: false }),
    })
    const bridge = new InternalCapabilityBridge({})
    const harness = createFakeAgyHarness()
    const agyCompiler = new AgyRoleCompiler({
      overlayDir: resolveMetisAcpOverlayDir(metisHome),
      policiesDir: resolveMetisAgyPoliciesDir(metisHome),
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
    })
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler: agyCompiler,
      internalCapabilityBridge: bridge,
      projectEnvResolver,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
    })
    const hostRuntime = new MetisHostRuntime(
      [
        createAcpEngineRuntime(acpService, {
          roleRegistry,
          sessionPolicyRegistry,
        }),
      ],
      {
        metisHome,
        roleRegistry,
        sessionPolicyRegistry,
        internalCapabilityBridge: bridge,
      },
    )
    const fetchHandler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // 1. Strictly lazy zero-side-effect sweep on clean METIS_HOME
      const sweptClean = await hostRuntime.sweepStaleSidecarSessions()
      assert.equal(sweptClean, 0)
      assert.equal(existsSync(resolveMetisWorkSidecarDir(metisHome)), false)
      assert.equal(existsSync(join(metisHome, 'sessions-meta.json')), false)

      // 2. Lazy /runtime/fast-model & /runtime/fast-slots placeholders
      const fastGetRes = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`),
      )
      assert.equal(fastGetRes.status, 200)
      const fastGetBody = (await fastGetRes.json()) as {
        readonly ok: boolean
        readonly config: {
          readonly decision: { readonly tier: string }
          readonly ask: { readonly tier: string }
        }
      }
      assert.equal(fastGetBody.ok, true)
      assert.equal(fastGetBody.config.decision.tier, 'off')
      assert.equal(fastGetBody.config.ask.tier, 'engine_reuse')

      const fastPutRes = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastModel}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
      )
      assert.equal(fastPutRes.status, 503)

      const fastSlotsRes = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.fastSlots}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slot: 'intake_classify' }),
        }),
      )
      assert.equal(fastSlotsRes.status, 503)

      // 3. Creating a sidecar session lazily creates work/sidecar, attaches ZERO MCPs, forces explorer + metis-sidecar, and hides from listSessions
      const createdSidecar = await hostRuntime.createSession({
        provider: 'acp:agy',
        origin: 'sidecar',
        roleId: 'orchestrator',
        permissionMode: 'full-access',
        mcpServerNames: ['metis-work'],
      })
      assert.equal(createdSidecar.ok, true)
      assert.equal(existsSync(resolveMetisWorkSidecarDir(metisHome)), true)
      assert.equal(createdSidecar.session?.origin, 'sidecar')
      assert.equal(createdSidecar.session?.roleId, 'explorer')
      assert.equal(createdSidecar.session?.permissionMode, 'plan')
      assert.equal(createdSidecar.session?.cwd, resolveMetisWorkSidecarDir(metisHome))
      assert.equal(isSidecarSessionSummary(createdSidecar.session!, metisHome), true)
      assert.equal(harness.sessionRpcs.length, 1)
      assert.deepEqual(harness.sessionRpcs[0]?.mcpServers ?? [], [])

      // Direct AcpService.createSession with sidecar cwd (without explicit origin) also forces explorer + sidecar + zero MCPs
      const directSidecarByCwd = await acpService.createSession({
        driverId: 'agy',
        cwd: resolveMetisWorkSidecarDir(metisHome),
        roleId: 'orchestrator',
        mcpServerNames: ['metis-work'],
      })
      assert.equal(directSidecarByCwd.origin, 'sidecar')
      assert.equal(directSidecarByCwd.roleId, 'explorer')
      assert.equal(directSidecarByCwd.permissionMode, 'plan')
      assert.deepEqual(harness.sessionRpcs[1]?.mcpServers ?? [], [])

      const defaultList = await hostRuntime.listSessions()
      assert.equal(
        defaultList.sessions.some((s) => s.sessionId === createdSidecar.sessionId),
        false,
        'sidecar sessions must be hidden from default listSessions',
      )

      // 4. Sweeping stale sidecar sessions archives/deletes them cleanly
      const swept = await hostRuntime.sweepStaleSidecarSessions()
      assert.ok(swept >= 1)
    } finally {
      await acpService.dispose()
      await bridge.dispose()
      projectEnvResolver.dispose()
      safeRemoveTree(root)
    }
  })

  it('B5: reparentActiveChildren preserves TrackedChildRecord identity across in-flight inspection and routes rollbackDelivery to the new parent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-b5-'))
    const metisHome = join(root, '.metis')
    const workspaceA = join(root, 'workspace-a')
    mkdirSync(workspaceA, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const artifactStore = new MetisFileArtifactStore({ metisHome })
    const wakeupCalls: Array<{ sessionId: string; text: string }> = []
    const summaries = new Map<string, HostSessionSummary>()
    let nextChildId = 0
    let deferNextChildSummary:
      | ((summary: HostSessionSummary | null) => void)
      | undefined
    let failFirstWakeup = false
    let summaryReadStarted: (() => void) | undefined

    const makeCaps = () => ({
      streaming: true,
      cancel: true,
      permissions: true,
      questions: true,
      fork: false,
      rewind: false,
      compact: false,
      commands: false,
      mcpCatalog: false,
      artifacts: false,
      multiAttachment: false,
      worktrees: false,
    })

    summaries.set('parent-old', {
      sessionId: 'parent-old',
      engineId: 'dsh',
      protocol: 'dsh',
      cwd: workspaceA,
      state: 'idle',
      archived: false,
      origin: 'user',
      roleId: 'orchestrator',
      capabilities: makeCaps(),
    })
    summaries.set('parent-new', {
      sessionId: 'parent-new',
      engineId: 'dsh',
      protocol: 'dsh',
      cwd: workspaceA,
      state: 'idle',
      archived: false,
      origin: 'user',
      roleId: 'orchestrator',
      capabilities: makeCaps(),
    })

    const hostRuntime: DelegationHostRuntimeLike = {
      async createSession(req) {
        nextChildId += 1
        const sessionId = `b5-child-${nextChildId}`
        const summary: HostSessionSummary = {
          sessionId,
          engineId: 'dsh',
          protocol: 'dsh',
          cwd: req.cwd ?? workspaceA,
          state: 'running',
          archived: false,
          origin: 'subagent',
          roleId: req.roleId,
          parentSessionId: req.parentSessionId,
          capabilities: makeCaps(),
        }
        summaries.set(sessionId, summary)
        return { ok: true, sessionId, session: summary }
      },
      async sendPrompt() {},
      async sendWakeupNotification(sessionId, input) {
        wakeupCalls.push({ sessionId, text: input.text })
        if (failFirstWakeup) {
          failFirstWakeup = false
          throw new Error('transient wakeup failure')
        }
      },
      async cancelSession() {},
      async getSessionSummary(sessionId) {
        const snap = summaries.get(sessionId) ?? null
        if (sessionId.startsWith('b5-child-') && deferNextChildSummary) {
          const promise = new Promise<HostSessionSummary | null>((resolvePromise) => {
            deferNextChildSummary = resolvePromise
          })
          summaryReadStarted?.()
          summaryReadStarted = undefined
          return promise
        }
        return snap
      },
      async getSessionEvents(input) {
        return {
          ok: true,
          sessionId: input.sessionId,
          events: [],
          nextSeq: 0,
          hasMore: false,
        }
      },
    }

    const delegationService = new MetisDelegationService({
      hostRuntime,
      roleRegistry,
      sessionMetaStore: policyRegistry,
      fileArtifactStore: artifactStore,
      metisHome,
      wakeupCoalesceMs: 10,
      wakeupBusyRetryMs: 20,
      listRegisteredWorkspacePaths: () => [workspaceA],
    })

    policyRegistry.bindSessionRole('parent-old', {
      roleId: 'orchestrator',
      cwd: workspaceA,
      engine: 'dsh',
      origin: 'user',
    })
    policyRegistry.bindSessionRole('parent-new', {
      roleId: 'orchestrator',
      cwd: workspaceA,
      engine: 'dsh',
      origin: 'user',
    })

    try {
      const spawned = await delegationService.callTool(
        { sessionId: 'parent-old', cwd: workspaceA },
        'agent_spawn',
        {
          role: 'explorer',
          cwd: workspaceA,
          prompt: 'Inspect B5',
          wait: false,
          notify_on_complete: true,
        },
      )
      assert.notEqual(spawned.isError, true)
      const childId = (spawned.result as { child_session_id: string }).child_session_id

      const trackedMap = (
        delegationService as unknown as { trackedChildren: Map<string, object> }
      ).trackedChildren
      const recordBefore = trackedMap.get(childId)!
      assert.ok(recordBefore)

      const started = new Promise<void>((resolveStarted) => {
        summaryReadStarted = resolveStarted
      })
      deferNextChildSummary = () => {}
      const inspectPromise = (
        delegationService as unknown as {
          inspectChildForWakeup: (id: string) => Promise<void>
        }
      ).inspectChildForWakeup(childId)
      await started

      const migrated = delegationService.reparentActiveChildren('parent-old', 'parent-new')
      assert.equal(migrated, 1)
      assert.equal(trackedMap.get(childId), recordBefore, 'TrackedChildRecord identity must stay intact')

      summaries.set('parent-old', { ...summaries.get('parent-old')!, archived: true })
      const completedChild: HostSessionSummary = {
        ...summaries.get(childId)!,
        state: 'idle',
        lastActivityMs: Date.now() + 1000,
      }
      summaries.set(childId, completedChild)

      failFirstWakeup = true
      const releaseSummary = deferNextChildSummary!
      deferNextChildSummary = undefined
      releaseSummary(completedChild)
      await inspectPromise

      await new Promise((r) => setTimeout(r, 120))

      assert.ok(
        wakeupCalls.filter((c) => c.sessionId === 'parent-new').length >= 2,
        `expected wakeup + retry on parent-new, got ${JSON.stringify(wakeupCalls)}`,
      )
      assert.equal(
        wakeupCalls.some((c) => c.sessionId === 'parent-old'),
        false,
      )
    } finally {
      delegationService.dispose()
      safeRemoveTree(root)
    }
  })
})
