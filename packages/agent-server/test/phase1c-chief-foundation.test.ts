import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse as parsePath, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { AcpSpawnFn, ManagedChildProcess } from '@metis/acp-runtime'
import {
  resolveMetisAcpOverlayDir,
  resolveMetisAgyPoliciesDir,
  resolveMetisChiefRootDir,
  resolveMetisHostConfigDir,
  resolveMetisRolesDir,
} from '@metis/dsh-adapter'
import {
  CHIEF_METIS_ROLE_ID,
  METIS_RUNTIME_ROUTES,
  type HostCreateSessionRequest,
  type HostSessionSummary,
  type MetisRoleSpec,
} from '@metis/protocol'
import { getWorkMcpToolsByteSize } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { AgyRoleCompiler, shouldAttachMetisWork } from '../src/agy-role-compiler.ts'
import { EnvSettingsStore } from '../src/env-settings.ts'
import { getCapabilityMcpToolsByteSize } from '../src/metis-capability-mcp-shim.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type DshHostContextLike,
  type HostEngineRuntime,
} from '../src/host-runtime.ts'
import {
  InternalCapabilityBridge,
  createInternalCapabilityAuthorizer,
} from '../src/internal-capability-bridge.ts'
import type { HostMcpCatalogProvider } from '../src/mcp-catalog.ts'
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
    readonly estimatedSchemaBytes?: number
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
              sessionId: `drv-chief-${seq}`,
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

function createStubHostRuntimeForDelegation(
  createdRequests: HostCreateSessionRequest[],
): DelegationHostRuntimeLike {
  let nextId = 0
  const summaries = new Map<string, HostSessionSummary>()
  return {
    async createSession(req) {
      createdRequests.push(req)
      nextId += 1
      const sessionId = `child-${nextId}`
      const summary: HostSessionSummary = {
        sessionId,
        engineId: req.provider ?? 'acp:agy',
        protocol: 'acp',
        cwd: req.cwd ?? '',
        state: 'idle',
        archived: false,
        roleId: req.roleId,
        origin: req.origin ?? 'subagent',
        parentSessionId: req.parentSessionId,
        delegationDepth: req.delegationDepth,
        capabilities: {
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
        },
      }
      summaries.set(sessionId, summary)
      return { ok: true, sessionId, session: summary }
    },
    async sendPrompt() {},
    async cancelSession() {},
    async getSessionSummary(sessionId) {
      return summaries.get(sessionId) ?? null
    },
    async getSessionEvents() {
      return {
        ok: true,
        sessionId: '',
        events: [],
        nextSeq: 0,
        hasMore: false,
      }
    },
  }
}

describe('Phase 1C chief foundation', () => {
  it('defines built-in chief with Metis persona, no search.code, read-only sandbox, and registered_workspaces crossWorkspace ONLY on chief', () => {
    const chief = BUILTIN_METIS_ROLES.find((r) => r.id === CHIEF_METIS_ROLE_ID)!
    assert.ok(chief)
    assert.equal(chief.name, 'Metis')
    assert.match(chief.description, /Metis/)
    assert.match(chief.prompt, /Metis/)
    assert.match(chief.prompt, /\$METIS_HOME\/work\/chief/)
    assert.equal(chief.permissions.sandbox, 'read-only')
    assert.equal(chief.permissions.onAsk, 'prompt')
    assert.equal(chief.permissions.defaults?.['search.code'], undefined)
    assert.equal(chief.capabilities.includes('search.code'), false)
    assert.equal(chief.capabilities.includes('fs.write'), false)
    assert.equal(chief.capabilities.includes('terminal.exec'), false)
    assert.equal(chief.capabilities.includes('work.read'), true)
    assert.equal(chief.capabilities.includes('work.signal'), true)
    assert.equal(chief.capabilities.includes('work.mutate'), true)
    assert.equal(chief.capabilities.includes('agents.delegate'), true)
    assert.equal(chief.capabilities.includes('agents.message'), true)
    assert.deepEqual(chief.delegation?.allow, ['explorer', 'planner', 'orchestrator'])
    assert.equal(chief.delegation?.maxDepth, 2)
    assert.equal(chief.delegation?.interaction, 'continuable')
    assert.equal(chief.delegation?.crossWorkspace, 'registered_workspaces')
    assert.equal(chief.dispatch?.delegatable, false)

    for (const other of BUILTIN_METIS_ROLES) {
      if (other.id === CHIEF_METIS_ROLE_ID) continue
      assert.equal(other.delegation?.crossWorkspace, undefined)
    }
  })

  it('shouldAttachMetisWork SSOT returns true for origin=chief, role=chief, or work.mutate', () => {
    const chief = BUILTIN_METIS_ROLES.find((r) => r.id === CHIEF_METIS_ROLE_ID)!
    const orchestrator = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    const explorer = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
    const customNoWork: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'custom-reader',
      name: 'Custom Reader',
      description: 'Read-only without work.mutate',
      capabilities: ['fs.read'],
      permissions: { sandbox: 'read-only', defaults: { 'fs.read': 'allow' } },
      prompt: 'Read only.',
    }

    assert.equal(shouldAttachMetisWork(undefined, 'chief'), true)
    assert.equal(shouldAttachMetisWork(customNoWork, 'chief'), true)
    assert.equal(shouldAttachMetisWork(chief, undefined), true)
    assert.equal(shouldAttachMetisWork(orchestrator, 'user'), true)
    assert.equal(shouldAttachMetisWork(explorer, 'user'), false)
    assert.equal(shouldAttachMetisWork(customNoWork, 'user'), false)
    assert.equal(shouldAttachMetisWork(undefined, 'user'), false)
    assert.equal(shouldAttachMetisWork(undefined, undefined), false)
  })

  it('enforces 6-step whitelisted cross-workspace delegation for chief while preserving caller_only and output_path denial', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-deleg-'))
    const homeDir = join(root, 'home')
    const metisHome = join(homeDir, '.metis')
    const chiefRoot = resolveMetisChiefRootDir(metisHome)
    const workspaceA = join(root, 'workspace-a')
    const workspaceASub = join(workspaceA, 'packages', 'app')
    const workspaceB = join(root, 'workspace-b')
    const unregistered = join(root, 'unregistered')
    const fileInA = join(workspaceA, 'README.md')
    const symlinkEscape = join(workspaceA, 'escape-to-unreg')
    const loopA = join(workspaceA, 'loop-a')
    const loopB = join(workspaceA, 'loop-b')

    mkdirSync(homeDir, { recursive: true })
    mkdirSync(chiefRoot, { recursive: true })
    mkdirSync(workspaceASub, { recursive: true })
    mkdirSync(workspaceB, { recursive: true })
    mkdirSync(unregistered, { recursive: true })
    writeFileSync(fileInA, 'hello', 'utf8')
    symlinkSync(unregistered, symlinkEscape)
    symlinkSync(loopB, loopA)
    symlinkSync(loopA, loopB)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      homeDir,
    })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome, homeDir })
    const createdRequests: HostCreateSessionRequest[] = []
    const hostRuntime = createStubHostRuntimeForDelegation(createdRequests)

    // Intentionally include poisoned blacklist paths in the registered list to prove blacklist runs first.
    const registeredPaths = [workspaceA, workspaceB, metisHome, homeDir, parsePath(root).root]

    const delegationService = new MetisDelegationService({
      hostRuntime,
      roleRegistry,
      sessionMetaStore: sessionPolicyRegistry,
      fileArtifactStore,
      homeDir,
      metisHome,
      listRegisteredWorkspacePaths: () => registeredPaths,
    })

    sessionPolicyRegistry.bindSessionRole('chief-sess-1', {
      roleId: CHIEF_METIS_ROLE_ID,
      cwd: chiefRoot,
      engine: 'acp:agy',
      origin: 'chief',
    })
    sessionPolicyRegistry.bindSessionRole('planner-sess-1', {
      roleId: 'planner',
      cwd: workspaceA,
      engine: 'acp:agy',
    })

    try {
      // 1. Allowed: spawn into registered workspace A, subdir of A, and workspace B from chief neutral root.
      for (const targetCwd of [workspaceA, workspaceASub, workspaceB]) {
        const res = await delegationService.callTool(
          { sessionId: 'chief-sess-1', cwd: chiefRoot },
          'agent_spawn',
          {
            role: 'orchestrator',
            cwd: targetCwd,
            prompt: 'Inspect and report.',
            wait: false,
          },
        )
        assert.notEqual(res.isError, true, `expected allowed cwd ${targetCwd}: ${JSON.stringify(res.result)}`)
        const childSessionId = (res.result as { readonly child_session_id: string }).child_session_id
        assert.ok(childSessionId)
        assert.equal(sessionPolicyRegistry.getSessionMeta(childSessionId)?.delegatedByChief, true)
        assert.equal(sessionPolicyRegistry.getSessionBinding(childSessionId)?.delegatedByChief, true)
      }

      // 2. Rejected: omitted cwd from chief neutral root (error lists registered workspace paths).
      const omittedRes = await delegationService.callTool(
        { sessionId: 'chief-sess-1', cwd: chiefRoot },
        'agent_spawn',
        { role: 'explorer', prompt: 'Search', wait: false },
      )
      assert.equal(omittedRes.isError, true)
      const omittedErr = String((omittedRes.result as { readonly error?: string }).error)
      assert.ok(omittedErr.includes(resolve(workspaceA)))
      assert.ok(omittedErr.includes(resolve(workspaceB)))
      assert.equal(omittedErr.includes(resolve(metisHome)), false)

      // 3. Rejected: omitted cwd from $METIS_HOME root as well.
      sessionPolicyRegistry.bindSessionRole('chief-sess-home', {
        roleId: CHIEF_METIS_ROLE_ID,
        cwd: metisHome,
        engine: 'acp:agy',
        origin: 'chief',
      })
      const omittedHomeRes = await delegationService.callTool(
        { sessionId: 'chief-sess-home', cwd: metisHome },
        'agent_spawn',
        { role: 'explorer', prompt: 'Search', wait: false },
      )
      assert.equal(omittedHomeRes.isError, true)

      // 4. Rejected: unregistered directory, relative path, NUL byte, non-existent, file, symlink escape, symlink loop.
      const invalidCwds = [
        unregistered,
        'relative/path',
        './workspace-a',
        `${workspaceA}\0bad`,
        join(root, 'missing-dir'),
        fileInA,
        symlinkEscape,
        loopA,
      ]
      for (const badCwd of invalidCwds) {
        const res = await delegationService.callTool(
          { sessionId: 'chief-sess-1', cwd: chiefRoot },
          'agent_spawn',
          { role: 'explorer', cwd: badCwd, prompt: 'Search', wait: false },
        )
        assert.equal(res.isError, true, `expected rejection for cwd=${JSON.stringify(badCwd)}`)
      }

      // 5. Rejected by hard blacklist BEFORE whitelist: /, $HOME, $METIS_HOME, $METIS_HOME/work/chief, ancestor containing $METIS_HOME.
      const blacklistedCwds = [
        parsePath(root).root,
        homeDir,
        metisHome,
        chiefRoot,
        root,
      ]
      for (const blockedCwd of blacklistedCwds) {
        const res = await delegationService.callTool(
          { sessionId: 'chief-sess-1', cwd: chiefRoot },
          'agent_spawn',
          { role: 'explorer', cwd: blockedCwd, prompt: 'Search', wait: false },
        )
        assert.equal(res.isError, true, `expected blacklist rejection for ${blockedCwd}`)
      }

      // 6. Preserves read-only output_path denial for chief (both outside callerCwd and relative inside chief root).
      const outputOutsideDenied = await delegationService.callTool(
        { sessionId: 'chief-sess-1', cwd: chiefRoot },
        'agent_spawn',
        {
          role: 'explorer',
          cwd: workspaceA,
          output_path: join(workspaceA, 'report.md'),
          prompt: 'Write report',
          wait: false,
        },
      )
      assert.equal(outputOutsideDenied.isError, true)
      assert.equal(
        (outputOutsideDenied.result as { readonly code?: string }).code,
        'INVALID_OUTPUT_PATH',
      )

      const outputInsideDenied = await delegationService.callTool(
        { sessionId: 'chief-sess-1', cwd: chiefRoot },
        'agent_spawn',
        {
          role: 'explorer',
          cwd: workspaceA,
          output_path: 'report.md',
          prompt: 'Write report',
          wait: false,
        },
      )
      assert.equal(outputInsideDenied.isError, true)
      assert.equal(
        (outputInsideDenied.result as { readonly code?: string }).code,
        'SECRET_OUTPUT_PATH',
      )

      // Also verify PERMISSION_DENIED layer directly when callerCwd is a registered workspace.
      sessionPolicyRegistry.bindSessionRole('chief-sess-ws', {
        roleId: CHIEF_METIS_ROLE_ID,
        cwd: workspaceA,
        engine: 'acp:agy',
        origin: 'chief',
      })
      const outputPermDenied = await delegationService.callTool(
        { sessionId: 'chief-sess-ws', cwd: workspaceA },
        'agent_spawn',
        {
          role: 'explorer',
          cwd: workspaceA,
          output_path: 'report.md',
          prompt: 'Write report',
          wait: false,
        },
      )
      assert.equal(outputPermDenied.isError, true)
      assert.equal(
        (outputPermDenied.result as { readonly code?: string }).code,
        'PERMISSION_DENIED',
      )

      // 7. Non-chief role (planner) stays strictly caller_only even when workspaceB is registered.
      const plannerEscape = await delegationService.callTool(
        { sessionId: 'planner-sess-1', cwd: workspaceA },
        'agent_spawn',
        {
          role: 'explorer',
          cwd: workspaceB,
          prompt: 'Cross-workspace attempt',
          wait: false,
        },
      )
      assert.equal(plannerEscape.isError, true)
      assert.match(String((plannerEscape.result as { readonly error?: string }).error), /escapes caller workspace/)

      // Verify exactly 3 child sessions were created (workspaceA, workspaceASub, workspaceB).
      assert.equal(createdRequests.length, 3)
    } finally {
      delegationService.dispose()
      safeRemoveTree(root)
    }
  })

  it('chief ACP session unconditionally attaches metis-work eagerly, skips coding default MCPs & .envrc, stays <= 6 KiB, and persists origin=chief', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-acp-'))
    const metisHome = join(root, 'metis-home')
    const chiefRoot = resolveMetisChiefRootDir(metisHome)
    mkdirSync(chiefRoot, { recursive: true })
    writeFileSync(join(metisHome, '.envrc'), 'export LEAK_FROM_METIS_HOME=bad\n', 'utf8')
    writeFileSync(join(chiefRoot, '.envrc'), 'export LEAK_FROM_CHIEF_ROOT=bad\n', 'utf8')

    let envResolveCalls = 0
    let envrcLookups = 0
    let direnvProbes = 0
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      metisHome,
      findNearestEnvrc: async () => {
        envrcLookups += 1
        return join(chiefRoot, '.envrc')
      },
      probeDirenvBinary: async () => {
        direnvProbes += 1
        return { available: true, binaryPath: '/usr/bin/direnv' }
      },
    })
    const origResolveProjectEnv = projectEnvResolver.resolveProjectEnv.bind(projectEnvResolver)
    projectEnvResolver.resolveProjectEnv = async (opts) => {
      envResolveCalls += 1
      return origResolveProjectEnv(opts)
    }

    // Verify ProjectEnvResolver directly skips .envrc & direnv inside metisHome.
    const directRes = await origResolveProjectEnv({
      cwd: chiefRoot,
      baseEnv: { PATH: '/usr/bin' },
    })
    assert.equal(directRes.direnvActive, false)
    assert.equal(envrcLookups, 0)
    assert.equal(direnvProbes, 0)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const agyRoleCompiler = new AgyRoleCompiler({
      overlayDir: resolveMetisAcpOverlayDir(metisHome),
      policiesDir: resolveMetisAgyPoliciesDir(metisHome),
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
      platform: 'linux',
    })
    const bridge = new InternalCapabilityBridge({})
    bridge.setAuthorizeToolCall(
      createInternalCapabilityAuthorizer({
        bridge,
        sessionPolicyRegistry,
        roleRegistry,
      }),
    )

    const mcpCatalogProvider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          {
            name: 'coding-linter',
            transport: 'stdio',
            enabled: true,
            estimatedSchemaBytes: 256,
          },
        ]
      },
      async resolveServerSpecs(names) {
        return names
          .filter((n) => n === 'coding-linter')
          .map((name) => ({
            transport: 'stdio' as const,
            name,
            command: process.execPath,
            args: ['-e', ''],
            estimatedSchemaBytes: 256,
          }))
      },
    }

    const harness = createFakeAgyHarness()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      metisHome,
      spawnImpl: harness.spawnImpl,
      mcpCatalogProvider,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler,
      projectEnvResolver,
      internalCapabilityBridge: bridge,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
      platform: 'linux',
    })

    try {
      const defaultsRes = await acpService.setEngineMcpDefaults('acp:agy', ['coding-linter'])
      assert.equal(defaultsRes.ok, true)

      // Create chief session with origin='chief' and omitted roleId -> defaults safely to 'chief'.
      const created = await acpService.createSession({
        driverId: 'agy',
        cwd: chiefRoot,
        origin: 'chief',
      })
      assert.equal(created.origin, 'chief')
      assert.equal(created.roleId, CHIEF_METIS_ROLE_ID)
      assert.equal(acpService.getSessionSummary(created.sessionId)?.origin, 'chief')
      assert.equal(
        acpService.listSessions().find((s) => s.sessionId === created.sessionId)?.origin,
        'chief',
      )

      const rpc = harness.sessionRpcs[0]!
      const attached = rpc.mcpServers ?? []
      const names = attached.map((s) => s.name)
      assert.deepEqual(names.sort(), ['metis-agents', 'metis-work'])
      assert.equal(names.includes('coding-linter'), false)
      assert.equal(names.includes('metis-search'), false)
      assert.equal(names.includes('metis-terminal'), false)
      assert.equal(names.includes('metis-config'), false)

      const workSpec = attached.find((s) => s.name === 'metis-work')
      assert.ok(workSpec?.args?.includes('--role'))
      assert.equal(workSpec?.args?.[workSpec.args.indexOf('--role') + 1], 'router')
      assert.ok(workSpec?.args?.includes('--data-dir'))
      assert.equal(
        workSpec?.args?.[workSpec.args.indexOf('--data-dir') + 1],
        join(metisHome, 'work'),
      )

      const agentsBytes = getCapabilityMcpToolsByteSize('metis-agents')
      assert.equal(agentsBytes, 1_905, `expected metis-agents schema to be 1905 B, got ${agentsBytes}`)
      const totalSchemaBytes = getWorkMcpToolsByteSize('router') + agentsBytes
      assert.equal(totalSchemaBytes, 3_549, `expected Chief total MCP schema to be 3549 B, got ${totalSchemaBytes}`)
      assert.ok(
        totalSchemaBytes > 0 && totalSchemaBytes <= 6 * 1024,
        `expected <= 6144 B, got ${totalSchemaBytes}`,
      )

      const eager = (
        (rpc.meta?.antigravity ?? {}) as { readonly eagerMcpServers?: readonly string[] }
      ).eagerMcpServers
      assert.ok(eager?.includes('metis-work'))
      assert.ok(eager?.includes('metis-agents'))

      // Verify projectEnvResolver was skipped completely for origin='chief'.
      assert.equal(envResolveCalls, 0)
      assert.equal(envrcLookups, 0)
      assert.equal(direnvProbes, 0)

      // Restart MetisAcpService and verify origin='chief' persisted & reloaded.
      await acpService.dispose()
      const acpServiceReloaded = new MetisAcpService({
        configFile: join(metisHome, 'acp-engines.json'),
        metisHome,
        spawnImpl: harness.spawnImpl,
        roleRegistry,
        sessionPolicyRegistry,
        platform: 'linux',
      })
      try {
        await acpServiceReloaded.ensurePersistedSessionsLoaded()
        const reloaded = acpServiceReloaded.getSessionSummary(created.sessionId)
        assert.equal(reloaded?.origin, 'chief')
        assert.equal(reloaded?.roleId, CHIEF_METIS_ROLE_ID)
      } finally {
        await acpServiceReloaded.dispose()
      }
    } finally {
      await acpService.dispose()
      projectEnvResolver.dispose()
      await bridge.dispose()
      safeRemoveTree(root)
    }
  })

  it('isolates origin=chief in MetisHostRuntime.listSessions and GET /api/metis/sessions while keeping DSH chief metis-work 4 verbs allowed under read-only sandbox', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-runtime-'))
    const metisHome = join(root, 'metis-home')
    const chiefRoot = resolveMetisChiefRootDir(metisHome)
    const workspaceDir = join(root, 'workspace')
    mkdirSync(chiefRoot, { recursive: true })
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

    // Fake DSH host context
    let dshSeq = 0
    const dshSessions = new Map<string, { sessionId: string; cwd: string; createdAt: number }>()
    const dshCtx: DshHostContextLike = {
      agents: {
        get(sessionId) {
          const rec = dshSessions.get(sessionId)
          if (!rec) return undefined
          return {
            id: sessionId,
            status: 'idle',
            session: { id: sessionId, header: { id: sessionId, cwd: rec.cwd, createdAt: rec.createdAt } },
          }
        },
      },
      commands: {
        async execute() {
          return { result: { kind: 'success', text: 'ok' } }
        },
      },
      sessionController: {
        async create(req) {
          dshSeq += 1
          const sessionId = `dsh-sess-${dshSeq}`
          const rec = { sessionId, cwd: req.cwd ?? workspaceDir, createdAt: Date.now() }
          dshSessions.set(sessionId, rec)
          return { sessionId }
        },
        async resolveAgent(sessionId) {
          const rec = dshSessions.get(sessionId)
          if (!rec) return { error: { code: 'NOT_FOUND', message: 'missing' } }
          return {
            agent: {
              id: sessionId,
              status: 'idle',
              session: { id: sessionId, header: { id: sessionId, cwd: rec.cwd, createdAt: rec.createdAt } },
            },
          }
        },
        async list() {
          return {
            items: [...dshSessions.values()].map((s) => ({
              sessionId: s.sessionId,
              cwd: s.cwd,
              createdAt: s.createdAt,
              updatedAt: s.createdAt,
            })),
          }
        },
      },
    }

    const harness = createFakeAgyHarness()
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      metisHome,
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      platform: 'linux',
    })

    const runtimes: HostEngineRuntime[] = [
      createAcpEngineRuntime(acpService, { roleRegistry, sessionPolicyRegistry }),
      createDshEngineRuntime(dshCtx, { roleRegistry, sessionPolicyRegistry }),
    ]
    const hostRuntime = new MetisHostRuntime(runtimes, {
      roleRegistry,
      sessionPolicyRegistry,
    })
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      const userDsh = await hostRuntime.createSession({ provider: 'dsh', cwd: workspaceDir })
      const chiefDsh = await hostRuntime.createSession({
        provider: 'dsh',
        cwd: chiefRoot,
        origin: 'chief',
      })
      const userAcp = await hostRuntime.createSession({ provider: 'acp:agy', cwd: workspaceDir })
      const chiefAcp = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: chiefRoot,
        origin: 'chief',
      })

      assert.equal(chiefDsh.session?.origin, 'chief')
      assert.equal(chiefDsh.session?.roleId, CHIEF_METIS_ROLE_ID)
      assert.equal(chiefAcp.session?.origin, 'chief')
      assert.equal(chiefAcp.session?.roleId, CHIEF_METIS_ROLE_ID)

      // Reject origin='chief' combined with parentSessionId.
      await assert.rejects(
        () =>
          hostRuntime.createSession({
            provider: 'dsh',
            cwd: chiefRoot,
            origin: 'chief',
            parentSessionId: userDsh.sessionId,
          }),
        /parentSessionId/,
      )

      // DSH chief has full access to all 4 metis-work verbs under read-only sandbox.
      const provider = sessionPolicyRegistry.asAgentBaseProvider()
      for (const verb of ['work_query', 'work_recall', 'work_signal', 'work_mutate']) {
        const decision = provider.evaluateTool(chiefDsh.sessionId, {
          name: `mcp__metis-work__${verb}`,
          arguments: { op: 'list' },
        })
        assert.equal(decision?.decision, 'allow', `expected allow for DSH chief ${verb}`)
      }
      const writeDecision = provider.evaluateTool(chiefDsh.sessionId, {
        name: 'write_file',
        arguments: { path: join(workspaceDir, 'a.ts'), content: 'x' },
      })
      assert.equal(writeDecision?.decision, 'deny')
      const shellDecision = provider.evaluateTool(chiefDsh.sessionId, {
        name: 'bash',
        arguments: { command: 'ls' },
      })
      assert.equal(shellDecision?.decision, 'deny')
      const deniedTools = provider.getDeniedToolNames(chiefDsh.sessionId) ?? []
      assert.ok(deniedTools.includes('write'))
      assert.ok(deniedTools.includes('bash'))
      assert.equal(deniedTools.includes('agent_spawn'), false)

      // listSessions() hides chief sessions by default.
      const defaultList = await hostRuntime.listSessions()
      const defaultIds = defaultList.sessions.map((s) => s.sessionId)
      assert.ok(defaultIds.includes(userDsh.sessionId))
      assert.ok(defaultIds.includes(userAcp.sessionId))
      assert.equal(defaultIds.includes(chiefDsh.sessionId), false)
      assert.equal(defaultIds.includes(chiefAcp.sessionId), false)

      // listSessions({ includeChief: true }) includes both chief sessions.
      const fullList = await hostRuntime.listSessions({ includeChief: true })
      const fullIds = fullList.sessions.map((s) => s.sessionId)
      assert.ok(fullIds.includes(chiefDsh.sessionId))
      assert.ok(fullIds.includes(chiefAcp.sessionId))

      // HTTP GET /api/metis/sessions filters chief by default; ?includeChief=1 returns them.
      const httpDefault = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, { method: 'GET' }),
      )
      const httpDefaultBody = (await httpDefault.json()) as {
        readonly sessions: readonly HostSessionSummary[]
      }
      assert.equal(httpDefault.status, 200)
      assert.equal(
        httpDefaultBody.sessions.some((s) => s.origin === 'chief'),
        false,
      )

      const httpInclude = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?includeChief=1`, {
          method: 'GET',
        }),
      )
      const httpIncludeBody = (await httpInclude.json()) as {
        readonly sessions: readonly HostSessionSummary[]
      }
      assert.equal(httpInclude.status, 200)
      assert.ok(httpIncludeBody.sessions.some((s) => s.sessionId === chiefDsh.sessionId))
      assert.ok(httpIncludeBody.sessions.some((s) => s.sessionId === chiefAcp.sessionId))

      // HTTP POST /api/metis/sessions rejects invalid origin='subagent'.
      const badOriginRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'dsh', cwd: workspaceDir, origin: 'subagent' }),
        }),
      )
      assert.equal(badOriginRes.status, 400)

      // Child delegated by chief persists delegatedByChief=true across reload & overlays on summary.
      sessionPolicyRegistry.recordDelegatedChildMeta({
        sessionId: 'child-from-chief',
        roleId: 'orchestrator',
        cwd: workspaceDir,
        engine: 'dsh',
        parentSessionId: chiefDsh.sessionId,
      })
      const reloadedPolicy = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
      })
      assert.equal(reloadedPolicy.getSessionBinding(chiefDsh.sessionId)?.origin, 'chief')
      assert.equal(reloadedPolicy.getSessionBinding('child-from-chief')?.delegatedByChief, true)
      assert.equal(reloadedPolicy.getSessionMeta('child-from-chief')?.delegatedByChief, true)
    } finally {
      await acpService.dispose()
      safeRemoveTree(root)
    }
  })

  it('B5: reparentActiveChildren preserves TrackedChildRecord identity across in-flight inspection and routes rollbackDelivery to the new parent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-b5-'))
    const metisHome = join(root, '.metis')
    const chiefRoot = resolveMetisChiefRootDir(metisHome)
    const workspaceA = join(root, 'workspace-a')
    mkdirSync(chiefRoot, { recursive: true })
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

    summaries.set('chief-old', {
      sessionId: 'chief-old',
      engineId: 'dsh',
      protocol: 'dsh',
      cwd: chiefRoot,
      state: 'idle',
      archived: false,
      origin: 'chief',
      roleId: CHIEF_METIS_ROLE_ID,
      capabilities: makeCaps(),
    })
    summaries.set('chief-new', {
      sessionId: 'chief-new',
      engineId: 'dsh',
      protocol: 'dsh',
      cwd: chiefRoot,
      state: 'idle',
      archived: false,
      origin: 'chief',
      roleId: CHIEF_METIS_ROLE_ID,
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

    policyRegistry.bindSessionRole('chief-old', {
      roleId: CHIEF_METIS_ROLE_ID,
      cwd: chiefRoot,
      engine: 'dsh',
      origin: 'chief',
    })
    policyRegistry.bindSessionRole('chief-new', {
      roleId: CHIEF_METIS_ROLE_ID,
      cwd: chiefRoot,
      engine: 'dsh',
      origin: 'chief',
    })

    try {
      const spawned = await delegationService.callTool(
        { sessionId: 'chief-old', cwd: chiefRoot },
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

      // 1. Capture TrackedChildRecord identity, pause inspectChildForWakeup mid-await, reparent, then resume.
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

      // Reparent mid-flight while inspectChildForWakeup awaits getSessionSummary.
      const migrated = delegationService.reparentActiveChildren('chief-old', 'chief-new')
      assert.equal(migrated, 1)
      assert.equal(trackedMap.get(childId), recordBefore, 'TrackedChildRecord identity must stay intact')

      // Mark old parent archived to ensure rollback/wakeup NEVER targets it.
      summaries.set('chief-old', { ...summaries.get('chief-old')!, archived: true })
      const completedChild: HostSessionSummary = {
        ...summaries.get(childId)!,
        state: 'idle',
        lastActivityMs: Date.now() + 1000,
      }
      summaries.set(childId, completedChild)

      // Fail first wakeup delivery on chief-new to exercise rollbackDelivery routing to rec.meta.parentSessionId.
      failFirstWakeup = true
      const releaseSummary = deferNextChildSummary!
      deferNextChildSummary = undefined
      releaseSummary(completedChild)
      await inspectPromise

      await new Promise((r) => setTimeout(r, 120))

      // Both the failed attempt and the retried delivery MUST target chief-new, NEVER chief-old.
      assert.ok(
        wakeupCalls.filter((c) => c.sessionId === 'chief-new').length >= 2,
        `expected wakeup + retry on chief-new, got ${JSON.stringify(wakeupCalls)}`,
      )
      assert.equal(
        wakeupCalls.some((c) => c.sessionId === 'chief-old'),
        false,
      )
    } finally {
      delegationService.dispose()
      safeRemoveTree(root)
    }
  })

  it('B6: rejects omitted cwd with $HOME/unregistered callerCwd and rejects cwd/workspaceId on POST /api/metis/sessions for origin=chief', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-p1c-b6-'))
    const homeDir = join(root, 'home')
    const metisHome = join(homeDir, '.metis')
    const chiefRoot = resolveMetisChiefRootDir(metisHome)
    const workspaceA = join(root, 'workspace-a')
    const unregistered = join(root, 'unregistered')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(chiefRoot, { recursive: true })
    mkdirSync(workspaceA, { recursive: true })
    mkdirSync(unregistered, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      homeDir,
    })
    const artifactStore = new MetisFileArtifactStore({ metisHome, homeDir })
    const createdRequests: HostCreateSessionRequest[] = []
    const delegationService = new MetisDelegationService({
      hostRuntime: createStubHostRuntimeForDelegation(createdRequests),
      roleRegistry,
      sessionMetaStore: policyRegistry,
      fileArtifactStore: artifactStore,
      homeDir,
      metisHome,
      listRegisteredWorkspacePaths: () => [workspaceA],
    })

    policyRegistry.bindSessionRole('chief-at-home', {
      roleId: CHIEF_METIS_ROLE_ID,
      cwd: homeDir,
      engine: 'acp:agy',
      origin: 'chief',
    })
    policyRegistry.bindSessionRole('chief-at-unreg', {
      roleId: CHIEF_METIS_ROLE_ID,
      cwd: unregistered,
      engine: 'acp:agy',
      origin: 'chief',
    })

    const stubRuntime: HostEngineRuntime = {
      id: 'dsh',
      protocol: 'dsh',
      capabilities: {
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
      },
      ownsSession: () => false,
      ownsProvider: (p) => !p || p === 'dsh',
      async listEngineDescriptors() {
        return []
      },
      async listSessions() {
        return []
      },
      async getSessionSummary() {
        return undefined
      },
      async createSession(req) {
        return { ok: true, sessionId: 'ok-chief', session: { sessionId: 'ok-chief', engineId: 'dsh', protocol: 'dsh', cwd: req.cwd ?? chiefRoot, state: 'idle', archived: false, capabilities: stubRuntime.capabilities } }
      },
      async sendPrompt(req) {
        return { ok: true, accepted: true, sessionId: req.sessionId }
      },
      async cancelSession(req) {
        return { ok: true, cancelled: true, sessionId: req.sessionId }
      },
      async setConfig(req) {
        return { ok: true, sessionId: req.sessionId }
      },
      async archiveSession(req) {
        return { ok: true, sessionId: req.sessionId }
      },
      async restoreSession(req) {
        return { ok: true, sessionId: req.sessionId }
      },
      async deleteSession(req) {
        return { ok: true, sessionId: req.sessionId }
      },
      async getSessionEvents(query) {
        return { sessionId: query.sessionId, protocol: 'dsh', events: [], lastSeq: 0, hasMore: false, state: 'idle' }
      },
      async setPermissionMode() {},
    }
    const hostRuntime = new MetisHostRuntime([stubRuntime], {
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
    })
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // 1. Omitted cwd with callerCwd = $HOME rejected by blacklist!
      const homeRes = await delegationService.callTool(
        { sessionId: 'chief-at-home', cwd: homeDir },
        'agent_spawn',
        { role: 'explorer', prompt: 'Try $HOME', wait: false },
      )
      assert.equal(homeRes.isError, true)
      assert.match(String((homeRes.result as { error?: string }).error), /user home root/)

      // 2. Omitted cwd with callerCwd = unregistered rejected by whitelist!
      const unregRes = await delegationService.callTool(
        { sessionId: 'chief-at-unreg', cwd: unregistered },
        'agent_spawn',
        { role: 'explorer', prompt: 'Try unregistered', wait: false },
      )
      assert.equal(unregRes.isError, true)
      assert.match(String((unregRes.result as { error?: string }).error), /outside registered workspaces/)
      assert.equal(createdRequests.length, 0)

      // 3. POST /api/metis/sessions with origin='chief' rejects cwd and workspaceId with 400.
      const withCwd = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'dsh', origin: 'chief', cwd: workspaceA }),
        }),
      )
      assert.equal(withCwd.status, 400)

      const withWs = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'dsh', origin: 'chief', workspaceId: 'ws-1' }),
        }),
      )
      assert.equal(withWs.status, 400)
    } finally {
      delegationService.dispose()
      safeRemoveTree(root)
    }
  })
})
