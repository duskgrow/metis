import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter as pathDelimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type {
  AcpSpawnFn,
  AcpTerminalProcess,
  AcpTerminalSpawnRequest,
  ManagedChildProcess,
} from '@metis/acp-runtime'
import {
  resolveMetisAcpOverlayDir,
  resolveMetisAgyPoliciesDir,
  resolveMetisHostConfigDir,
  resolveMetisRolesDir,
  resolveMetisWorkSidecarDir,
} from '@metis/dsh-adapter'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { AgyRoleCompiler } from '../src/agy-role-compiler.ts'
import { EnvSettingsStore } from '../src/env-settings.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'
import {
  InternalCapabilityBridge,
  computeCapabilityArgsDigest,
  createInternalCapabilityAuthorizer,
  createInternalSearchCapabilityHandler,
  createInternalTerminalCapabilityHandler,
} from '../src/internal-capability-bridge.ts'
import type { HostMcpCatalogProvider } from '../src/mcp-catalog.ts'
import { MetisSearchService } from '../src/metis-search-service.ts'
import { MetisTerminalService } from '../src/metis-terminal-service.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'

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

interface FakeAgyHarness {
  readonly spawnImpl: AcpSpawnFn
  readonly spawnedEnvs: Array<NodeJS.ProcessEnv | undefined>
  readonly sessionRpcs: RecordedSessionRpc[]
  readonly sendNotification: (method: string, params: Record<string, unknown>) => void
  readonly sendPermissionRequest: (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
  readonly sendClientRequest: (
    id: string,
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
  readonly latestDriverSessionId: () => string
}

function createFakeAgyHarness(): FakeAgyHarness {
  const spawnedEnvs: Array<NodeJS.ProcessEnv | undefined> = []
  const sessionRpcs: RecordedSessionRpc[] = []
  const pendingRpcResponses = new Map<string, (result: Record<string, unknown>) => void>()
  let activeSend: ((frame: Record<string, unknown>) => void) | undefined
  let sessionSeq = 0
  let latestSessionId = ''

  const spawnImpl: AcpSpawnFn = (spec) => {
    spawnedEnvs.push(spec.env ? { ...spec.env } : undefined)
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
          latestSessionId = `drv-agy-${++sessionSeq}`
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: latestSessionId,
              configOptions: [],
            },
          })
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
    spawnedEnvs,
    sessionRpcs,
    sendNotification: (method, params) => {
      activeSend?.({ jsonrpc: '2.0', method, params })
    },
    sendPermissionRequest: (id, params) =>
      new Promise<Record<string, unknown>>((resolvePromise) => {
        pendingRpcResponses.set(id, resolvePromise)
        activeSend?.({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params,
        })
      }),
    sendClientRequest: (id, method, params) =>
      new Promise<Record<string, unknown>>((resolvePromise) => {
        pendingRpcResponses.set(id, resolvePromise)
        activeSend?.({
          jsonrpc: '2.0',
          id,
          method,
          params,
        })
      }),
    latestDriverSessionId: () => latestSessionId,
  }
}

function getSpecEnv(
  spec: RecordedAcpMcpSpec | undefined,
  key: string,
): string | undefined {
  return spec?.env?.find((pair) => pair.name === key)?.value
}

describe('Phase 2B full integration wiring', () => {
  it('attaches conditional metis-terminal/metis-search shims, isolates .envrc to external stdio MCPs only, rotates tokens on respawn, and cleans up on archive/delete/dispose', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2b-attach-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'hello.txt'), 'hello world\n', 'utf8')

    const harness = createFakeAgyHarness()
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      platform: 'linux',
      baseHostEnv: { PATH: '/usr/bin:/bin', HOME: rootDir },
      findNearestEnvrc: async () => join(workspaceDir, '.envrc'),
      probeDirenvBinary: async () => ({
        available: true,
        binaryPath: '/usr/bin/direnv',
        version: '2.34.0',
      }),
      runDirenvExportJson: async () => ({
        stdout: JSON.stringify({
          DIRENV_DIR: `-${workspaceDir}`,
          DIRENV_FILE: join(workspaceDir, '.envrc'),
          DIRENV_DIFF: 'secret-diff-must-never-leak',
          PROJECT_ENVRC_TOKEN: 'from-envrc-only',
          SHARED_KEY: 'from-envrc-default',
        }),
        stderr: '',
        exitCode: 0,
      }),
    })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const terminalService = new MetisTerminalService({
      metisHome,
      envResolver: projectEnvResolver,
      resourceOverrides: { isolationMode: 'off' },
    })
    const searchService = new MetisSearchService({
      envResolver: projectEnvResolver,
      forceEngine: 'node',
    })
    const bridge = new InternalCapabilityBridge({
      terminalHandler: createInternalTerminalCapabilityHandler(terminalService),
      searchHandler: createInternalSearchCapabilityHandler(searchService),
    })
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
      platform: 'linux',
    })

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
      terminalBackend: 'metis-mcp',
      platform: 'linux',
    })

    try {
      // 1. POSIX default role: attaches metis-terminal ONLY (omits metis-search),
      //    injects .envrc ONLY into external stdio MCP (without clobbering explicit env),
      //    and NEVER injects .envrc into agy acp process env or built-in Metis shims!
      const defaultSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'default',
        mcpServers: [
          {
            transport: 'stdio',
            name: 'external-db',
            command: process.execPath,
            args: ['-e', ''],
            env: [{ name: 'SHARED_KEY', value: 'explicit-override-wins' }],
          },
          {
            transport: 'stdio',
            name: 'metis-work',
            command: process.execPath,
            args: ['-e', ''],
            env: [{ name: 'METIS_WORK_HOME', value: metisHome }],
          },
        ],
      })

      const firstRpc = harness.sessionRpcs[0]!
      assert.equal(firstRpc.method, 'session/new')
      const serverNames = (firstRpc.mcpServers ?? []).map((s) => s.name)
      assert.ok(serverNames.includes('metis-terminal'))
      assert.equal(serverNames.includes('metis-search'), false)
      assert.ok(serverNames.includes('external-db'))
      assert.ok(serverNames.includes('metis-work'))

      // AGY process env MUST NOT contain .envrc vars!
      const agyEnv = harness.spawnedEnvs[0]
      assert.equal(agyEnv?.PROJECT_ENVRC_TOKEN, undefined)
      assert.equal(agyEnv?.DIRENV_DIFF, undefined)

      // External stdio MCP receives .envrc var, explicit override wins, DIRENV_DIFF absent
      const extSpec = firstRpc.mcpServers?.find((s) => s.name === 'external-db')
      assert.equal(getSpecEnv(extSpec, 'PROJECT_ENVRC_TOKEN'), 'from-envrc-only')
      assert.equal(getSpecEnv(extSpec, 'SHARED_KEY'), 'explicit-override-wins')
      assert.equal(getSpecEnv(extSpec, 'DIRENV_DIFF'), undefined)

      // Built-in Metis shims MUST NOT receive .envrc vars; capability token ONLY in env (never args)
      const workSpec = firstRpc.mcpServers?.find((s) => s.name === 'metis-work')
      assert.equal(getSpecEnv(workSpec, 'PROJECT_ENVRC_TOKEN'), undefined)
      const termSpec = firstRpc.mcpServers?.find((s) => s.name === 'metis-terminal')
      assert.equal(getSpecEnv(termSpec, 'PROJECT_ENVRC_TOKEN'), undefined)
      const token1 = getSpecEnv(termSpec, 'METIS_CAPABILITY_TOKEN')
      assert.ok(token1 && token1.length >= 20)
      assert.equal((termSpec?.args ?? []).some((a) => a.includes(token1)), false)

      // Verify eagerMcpServers in _meta.antigravity includes metis-terminal & metis-work (NOT metis-search)
      const antigravityMeta = (firstRpc.meta?.antigravity ?? {}) as {
        readonly eagerMcpServers?: readonly string[]
      }
      assert.deepEqual(antigravityMeta.eagerMcpServers, ['metis-work', 'metis-terminal'])

      // Spawn a background task owned by defaultSess so we can verify cleanup on archive!
      const bgTask = await terminalService.runCommand({
        sessionId: defaultSess.sessionId,
        command: `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`,
        cwd: workspaceDir,
        background: true,
        waitMs: 50,
      })
      assert.equal(bgTask.status, 'running')
      assert.equal((await terminalService.listTasks({ sessionId: defaultSess.sessionId })).tasks.length, 1)

      // 2. Archive session: revokes capability token AND cleans up running terminal tasks
      assert.equal(bridge.authenticate(`Bearer ${token1}`, 'terminal.exec').ok, true)
      await acpService.archiveSession(defaultSess.sessionId, { force: true })
      assert.equal(bridge.authenticate(`Bearer ${token1}`, 'terminal.exec').ok, false)
      assert.equal((await terminalService.listTasks({ sessionId: defaultSess.sessionId })).tasks.length, 0)

      // 3. Restore + respawn (re-attach via ensureSessionLive): rotates token!
      await acpService.restoreSession(defaultSess.sessionId)
      // Trigger respawn via forkSession (which calls ensureSessionLive first)
      await acpService.forkSession(defaultSess.sessionId)
      const resumeRpc = harness.sessionRpcs.find(
        (r) => r.method === 'session/resume' || r.method === 'session/load',
      )
      assert.ok(resumeRpc, 'expected respawn resume/load RPC')
      const resumedTermSpec = resumeRpc.mcpServers?.find((s) => s.name === 'metis-terminal')
      const token2 = getSpecEnv(resumedTermSpec, 'METIS_CAPABILITY_TOKEN')
      assert.ok(token2 && token2 !== token1, 'expected rotated capability token on respawn')
      assert.equal(bridge.authenticate(`Bearer ${token1}`, 'terminal.exec').ok, false)
      assert.equal(bridge.authenticate(`Bearer ${token2}`, 'terminal.exec').ok, true)

      // 4. POSIX read-only explorer role: attaches metis-search ONLY (omits metis-terminal)
      const explorerSess = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'explorer',
      })
      const explorerRpc = harness.sessionRpcs[harness.sessionRpcs.length - 1]!
      const explorerServers = (explorerRpc.mcpServers ?? []).map((s) => s.name)
      assert.equal(explorerServers.includes('metis-terminal'), false)
      assert.ok(explorerServers.includes('metis-search'))
      const searchToken = getSpecEnv(
        explorerRpc.mcpServers?.find((s) => s.name === 'metis-search'),
        'METIS_CAPABILITY_TOKEN',
      )
      assert.ok(searchToken)
      assert.equal(bridge.authenticate(`Bearer ${searchToken}`, 'search.code').ok, true)
      assert.equal(bridge.authenticate(`Bearer ${searchToken}`, 'terminal.exec').ok, false)

      // Delete explorer session revokes its token
      await acpService.deleteSession(explorerSess.sessionId, { force: true })
      assert.equal(bridge.authenticate(`Bearer ${searchToken}`, 'search.code').ok, false)
    } finally {
      await acpService.dispose()
      await terminalService.dispose()
      await bridge.dispose()
      projectEnvResolver.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('attaches BOTH metis-terminal and metis-search on Windows for terminal roles', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2b-win32-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const harness = createFakeAgyHarness()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const bridge = new InternalCapabilityBridge()
    const agyRoleCompiler = new AgyRoleCompiler({
      overlayDir: resolveMetisAcpOverlayDir(metisHome),
      policiesDir: resolveMetisAgyPoliciesDir(metisHome),
      terminalBackend: 'metis-mcp',
      platform: 'win32',
    })
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      agyRoleCompiler,
      internalCapabilityBridge: bridge,
      terminalBackend: 'metis-mcp',
      platform: 'win32',
    })

    try {
      await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'default',
      })
      const rpc = harness.sessionRpcs[0]!
      const names = (rpc.mcpServers ?? []).map((s) => s.name)
      assert.ok(names.includes('metis-terminal'))
      assert.ok(names.includes('metis-search'))
      const eager = ((rpc.meta?.antigravity ?? {}) as { eagerMcpServers?: string[] }).eagerMcpServers
      assert.deepEqual(eager, ['metis-work', 'metis-terminal', 'metis-search'])
    } finally {
      await acpService.dispose()
      await bridge.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('enforces fail-closed bridge authorization with single-use ACP approval tickets and anti-replay', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2b-authz-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'app.ts'), 'export const answer = 42\n', 'utf8')
    writeFileSync(join(workspaceDir, '.env'), 'SECRET=topsecret\n', 'utf8')

    const harness = createFakeAgyHarness()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const terminalService = new MetisTerminalService({
      metisHome,
      resourceOverrides: { isolationMode: 'off' },
    })
    const searchService = new MetisSearchService({ forceEngine: 'node' })
    const bridge = new InternalCapabilityBridge({
      terminalHandler: createInternalTerminalCapabilityHandler(terminalService),
      searchHandler: createInternalSearchCapabilityHandler(searchService),
    })
    bridge.setAuthorizeToolCall(
      createInternalCapabilityAuthorizer({
        bridge,
        sessionPolicyRegistry,
        roleRegistry,
      }),
    )

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      internalCapabilityBridge: bridge,
      metisTerminalService: terminalService,
      terminalBackend: 'metis-mcp',
      platform: 'win32',
    })

    const callBridge = async (
      baseUrl: string,
      token: string,
      pathSuffix: 'terminal/call' | 'search/call',
      tool: string,
      args: Record<string, unknown>,
    ): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
      const res = await fetch(`${baseUrl}/${pathSuffix}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tool, arguments: args }),
      })
      const body = (await res.json()) as Record<string, unknown>
      return { status: res.status, body }
    }

    try {
      const created = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'default',
      })
      const rpc = harness.sessionRpcs[0]!
      const termSpec = rpc.mcpServers?.find((s) => s.name === 'metis-terminal')
      const baseUrl = getSpecEnv(termSpec, 'METIS_CAPABILITY_URL')!
      const token = getSpecEnv(termSpec, 'METIS_CAPABILITY_TOKEN')!
      assert.ok(baseUrl && token)

      // 1. Policy 'allow': metis-terminal/task_list & metis-search/search_content on workspace pass immediately
      const listRes = await callBridge(baseUrl, token, 'terminal/call', 'task_list', {})
      assert.equal(listRes.status, 200)
      assert.equal(listRes.body.ok, true)

      const searchOk = await callBridge(baseUrl, token, 'search/call', 'search_content', {
        query: 'answer',
        path: 'app.ts',
      })
      assert.equal(searchOk.status, 200)
      assert.equal(searchOk.body.ok, true)

      // 2. Policy 'deny': .env search & catastrophic rm -rf / reject unconditionally even with valid token & ticket
      const searchSecret = await callBridge(baseUrl, token, 'search/call', 'search_content', {
        query: 'SECRET',
        path: '.env',
      })
      assert.equal(searchSecret.status, 403)

      bridge.recordApprovalTicket({
        sessionId: created.sessionId,
        server: 'metis-terminal',
        tool: 'run_command',
        argsDigest: computeCapabilityArgsDigest({ command: 'rm -rf /' }),
        approvedLevel: 'ask_strict',
      })
      const denyCmd = await callBridge(baseUrl, token, 'terminal/call', 'run_command', {
        command: 'rm -rf /',
      })
      assert.equal(denyCmd.status, 403)

      // Global Baseline ask_strict (`git push --force`) rejects fail-closed without ACP ticket
      const forcePushNoTicket = await callBridge(baseUrl, token, 'terminal/call', 'run_command', {
        command: 'git push --force origin main',
      })
      assert.equal(forcePushNoTicket.status, 403)

      // 3. Policy 'ask': run_command rejects fail-closed without ACP approval ticket
      const echoArgs = { command: 'echo hello-ticket' }
      const noTicket = await callBridge(baseUrl, token, 'terminal/call', 'run_command', echoArgs)
      assert.equal(noTicket.status, 403)
      assert.match(String(noTicket.body.error ?? ''), /interactive permission approval/i)

      // 4. Approve via real ACP session/request_permission -> respondPermission -> mints single-use ticket!
      const permPromise = harness.sendPermissionRequest('perm-1', {
        sessionId: harness.latestDriverSessionId(),
        toolCall: {
          toolCallId: 'tc-perm-1',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          title: 'Run echo hello-ticket',
          rawInput: { command: 'echo hello-ticket', toolSummary: 'Say hello' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })

      // Wait briefly for pending permission to register
      let pendingId: string | undefined
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && !pendingId) {
        const summary = acpService.listSessions().find((s) => s.sessionId === created.sessionId)
        pendingId = summary?.pendingPermissions[0]?.requestId
        if (!pendingId) await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(pendingId, 'expected pending ACP permission request')

      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: pendingId,
        optionId: 'allow_once',
      })
      const permResponse = await permPromise
      assert.deepEqual(permResponse, {
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })

      // Tampered arguments MUST NOT consume the ticket!
      const tampered = await callBridge(baseUrl, token, 'terminal/call', 'run_command', {
        command: 'echo tampered-command',
      })
      assert.equal(tampered.status, 403)

      // Exact arguments succeed ONCE!
      const firstApproved = await callBridge(baseUrl, token, 'terminal/call', 'run_command', echoArgs)
      assert.equal(firstApproved.status, 200)
      assert.equal(firstApproved.body.ok, true)
      const cmdResult = firstApproved.body.result as { readonly output: string; readonly exitCode: number }
      assert.equal(cmdResult.exitCode, 0)
      assert.match(cmdResult.output, /hello-ticket/)

      // Replay on second call MUST FAIL CLOSED (ticket already consumed)!
      const replay = await callBridge(baseUrl, token, 'terminal/call', 'run_command', echoArgs)
      assert.equal(replay.status, 403)
    } finally {
      await acpService.dispose()
      await terminalService.dispose()
      await bridge.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('streams live 50ms MetisTerminalService chunks onto tracked ACP session events and normalizes Desktop parity views', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2b-stream-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const harness = createFakeAgyHarness()
    let acpServiceRef: MetisAcpService | undefined
    const terminalService = new MetisTerminalService({
      metisHome,
      streamThrottleMs: 15,
      resourceOverrides: { isolationMode: 'off' },
      onOutputChunk: (ev) => acpServiceRef?.pushLiveMcpTerminalOutput(ev),
    })

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      metisTerminalService: terminalService,
    })
    acpServiceRef = acpService

    try {
      const created = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
      })

      // Never throws for unknown session or missing active tool call
      assert.doesNotThrow(() =>
        acpService.pushLiveMcpTerminalOutput({
          sessionId: 'non-existent-session',
          taskId: 't-ghost',
          command: 'echo ghost',
          cwd: workspaceDir,
          chunk: 'ghost',
          outputTail: 'ghost',
          totalBytes: 5,
          running: true,
          exitCode: null,
          signal: null,
          envStale: false,
        }),
      )

      const liveCmd = `"${process.execPath}" -e "process.stdout.write('chunk-1\\n'); setTimeout(() => { process.stdout.write('chunk-2\\n'); }, 80)"`

      // Simulate ACP delivering tool_call for metis-terminal/run_command
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-mcp-term-1',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          title: 'Run live script',
          status: 'in_progress',
          rawInput: { command: liveCmd, cwd: workspaceDir },
        },
      })

      // Wait for ACP tool_call notification to be ingested
      let cursor = 0
      const waitDeadline = Date.now() + 2_000
      while (Date.now() < waitDeadline) {
        const snap = acpService.getSessionEvents(created.sessionId, 0)
        const initial = snap.events.find(
          (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-mcp-term-1',
        )
        if (initial) {
          cursor = initial.seq
          break
        }
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(cursor > 0, 'expected initial tool_call event')

      // Start command through MetisTerminalService AND long-poll SessionEventBus concurrently
      const runPromise = terminalService.runCommand({
        sessionId: created.sessionId,
        command: liveCmd,
        cwd: workspaceDir,
        waitMs: 5_000,
      })

      const observedUpdates: Array<{
        readonly seq: number
        readonly status?: string
        readonly streaming?: boolean
        readonly outputTail?: string
        readonly exitCode?: number
      }> = []
      const pollDeadline = Date.now() + 5_000
      while (Date.now() < pollDeadline) {
        const page = await acpService.getSessionEventsAsync(created.sessionId, {
          sinceSeq: cursor,
          waitMs: 500,
        })
        for (const env of page.events) {
          cursor = Math.max(cursor, env.seq)
          if (env.event.kind === 'tool_call' && env.event.tool.toolCallId === 'tc-mcp-term-1') {
            observedUpdates.push({
              seq: env.seq,
              status: env.event.tool.status,
              streaming: env.event.tool.streaming,
              outputTail: env.event.tool.outputTail,
              exitCode: env.event.tool.exitCode,
            })
          }
        }
        if (observedUpdates.some((u) => u.streaming === false && u.status === 'completed')) {
          break
        }
      }

      const runResult = await runPromise
      assert.equal(runResult.status, 'completed')
      assert.match(runResult.output, /chunk-1/)
      assert.match(runResult.output, /chunk-2/)

      // Verify intermediate streaming update(s) woke SessionEventBus before completion
      assert.ok(observedUpdates.length >= 2, `expected >= 2 streamed updates, got ${observedUpdates.length}`)
      assert.equal(
        observedUpdates.some(
          (u) => u.streaming === true && u.status === 'in_progress' && u.outputTail?.includes('chunk-1'),
        ),
        true,
        'expected intermediate live streaming chunk-1 update',
      )

      const snapshot = acpService.getSessionEvents(created.sessionId, 0)
      const normalized = normalizeAcpEventsToMetis(created.sessionId, snapshot.events)
      const termEvents = normalized.filter(
        (e) => e.kind === 'tool_call' && e.callId === 'tc-mcp-term-1',
      )
      const finalNorm = termEvents[termEvents.length - 1]
      assert.ok(finalNorm && finalNorm.kind === 'tool_call')
      assert.equal(finalNorm.streaming, false)
      assert.equal(finalNorm.exitCode, 0)
      assert.match(finalNorm.outputTail ?? '', /chunk-2/)
      assert.equal(finalNorm.viewPayload?.kind, 'execute')
      if (finalNorm.viewPayload?.kind === 'execute') {
        assert.equal(finalNorm.viewPayload.command, liveCmd)
        assert.equal(finalNorm.viewPayload.cwd, workspaceDir)
        assert.equal(finalNorm.viewPayload.exitCode, 0)
        assert.match(finalNorm.viewPayload.combined ?? '', /chunk-1/)
        assert.match(finalNorm.viewPayload.combined ?? '', /chunk-2/)
      }

      // Pre-tool_call buffering race: chunk arrives BEFORE ACP tool_call notification
      acpService.pushLiveMcpTerminalOutput({
        sessionId: created.sessionId,
        taskId: 'early-task-1',
        command: 'echo early-bird',
        cwd: workspaceDir,
        chunk: 'early-bird\n',
        outputTail: 'early-bird\n',
        totalBytes: 11,
        running: true,
        exitCode: null,
        signal: null,
        envStale: false,
      })
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-early-1',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          title: 'Early command',
          status: 'in_progress',
          rawInput: { command: 'echo early-bird' },
        },
      })
      const earlyDeadline = Date.now() + 2_000
      let foundEarly = false
      while (Date.now() < earlyDeadline && !foundEarly) {
        const evs = acpService.getSessionEvents(created.sessionId, 0).events
        foundEarly = evs.some(
          (e) =>
            e.event.kind === 'tool_call' &&
            e.event.tool.toolCallId === 'tc-early-1' &&
            e.event.tool.outputTail === 'early-bird\n',
        )
        if (!foundEarly) await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(foundEarly, true, 'expected buffered pre-tool_call chunk to flush on tool_call arrival')

      // Defensive OOM status check: `oomKilled: true` forces tool_call status to 'failed' even if exitCode is 0
      const oomBanner =
        '[metis-terminal] Process tree terminated by cgroup OOM killer (unit=metis-term-early-task-1.scope, MemoryMax=96 MiB, MemorySwapMax=0 B).'
      acpService.pushLiveMcpTerminalOutput({
        sessionId: created.sessionId,
        taskId: 'early-task-1',
        command: 'echo early-bird',
        cwd: workspaceDir,
        chunk: `\n${oomBanner}\n`,
        outputTail: `early-bird\n${oomBanner}\n`,
        totalBytes: 11 + oomBanner.length + 2,
        running: false,
        exitCode: 0,
        signal: null,
        envStale: false,
        oomKilled: true,
        memoryMaxBytes: 96 * 1024 * 1024,
      })
      const postOomEvents = acpService.getSessionEvents(created.sessionId, 0).events
      const finalEarlyOom = [...postOomEvents]
        .reverse()
        .find((e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-early-1')
      assert.ok(finalEarlyOom && finalEarlyOom.event.kind === 'tool_call')
      assert.equal(finalEarlyOom.event.tool.status, 'failed')
      assert.match(finalEarlyOom.event.tool.outputTail ?? '', /cgroup OOM killer/)
    } finally {
      await acpService.dispose()
      await terminalService.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('matches Desktop parity in host-runtime-events for metis-search SearchToolView gate and metis-terminal JSON outputs', () => {
    const events = normalizeAcpEventsToMetis('sess-parity', [
      // 1. metis-search running with 0 groups passes SearchToolView gate
      {
        seq: 1,
        timestamp: 1000,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-parity',
          tool: {
            toolCallId: 's-running',
            name: 'mcp_metis-search_search_content',
            kind: 'other',
            title: 'search_content',
            status: 'in_progress',
            rawInput: { query: 'MetisTerminalService', path: 'packages/agent-server' },
          },
        },
      },
      // 2. metis-search completed with { query, scope, groups, truncated: true }
      {
        seq: 2,
        timestamp: 1010,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-parity',
          tool: {
            toolCallId: 's-done',
            name: 'mcp_metis-search_search_content',
            kind: 'other',
            title: 'search_content',
            status: 'completed',
            rawInput: { query: 'MetisTerminalService', path: 'packages/agent-server' },
            textContent: JSON.stringify({
              query: 'MetisTerminalService',
              scope: 'packages/agent-server',
              engine: 'rg',
              totalMatches: 2,
              truncated: true,
              groups: [
                {
                  path: 'packages/agent-server/src/metis-terminal-service.ts',
                  matches: [{ line: 400, column: 14, text: 'export class MetisTerminalService {' }],
                },
              ],
            }),
          },
        },
      },
      // 3. metis-search search_files with 0 matches still passes SearchToolView gate
      {
        seq: 3,
        timestamp: 1020,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-parity',
          tool: {
            toolCallId: 's-zero',
            name: 'call_mcp_tool',
            kind: 'execute',
            title: 'call_mcp_tool',
            status: 'completed',
            rawInput: {
              ServerName: 'metis-search',
              ToolName: 'search_files',
              Arguments: { pattern: '*.nonexistent', path: 'src' },
            },
            textContent: JSON.stringify({
              query: '*.nonexistent',
              scope: 'src',
              engine: 'node',
              totalMatches: 0,
              truncated: false,
              files: [],
            }),
          },
        },
      },
      // 4. metis-work/work_recall with 0 groups stays kind: 'mcp' (does NOT falsely use SearchToolView)
      {
        seq: 4,
        timestamp: 1030,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-parity',
          tool: {
            toolCallId: 'w-recall',
            name: 'call_mcp_tool',
            kind: 'execute',
            title: 'call_mcp_tool',
            status: 'completed',
            rawInput: {
              ServerName: 'metis-work',
              ToolName: 'work_recall',
              Arguments: { query: 'roadmap' },
            },
            textContent: 'No recall entries found.',
          },
        },
      },
      // 5. metis-terminal/run_command JSON output renders clean execute viewPayload
      {
        seq: 5,
        timestamp: 1040,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-parity',
          tool: {
            toolCallId: 't-run',
            name: 'mcp_metis-terminal_run_command',
            kind: 'execute',
            title: 'run_command',
            status: 'completed',
            rawInput: { command: 'pnpm test' },
            textContent: JSON.stringify({
              taskId: 'task-1',
              status: 'completed',
              command: 'pnpm test',
              cwd: '/repo/metis',
              exitCode: 0,
              output: 'PASS 10 tests\n',
              truncated: true,
            }),
          },
        },
      },
      // 6. metis-terminal/task_list stays kind: 'mcp' without fabricating a command
      {
        seq: 6,
        timestamp: 1050,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-parity',
          tool: {
            toolCallId: 't-list',
            name: 'mcp_metis-terminal_task_list',
            kind: 'other',
            title: 'task_list',
            status: 'completed',
            rawInput: {},
            textContent: JSON.stringify({ tasks: [] }),
          },
        },
      },
    ])

    const byId = new Map(
      events
        .filter((e): e is Extract<typeof e, { kind: 'tool_call' }> => e.kind === 'tool_call')
        .map((e) => [e.callId, e]),
    )

    assert.equal(byId.get('s-running')?.viewPayload?.kind, 'search')
    const sDone = byId.get('s-done')?.viewPayload
    assert.equal(sDone?.kind, 'search')
    if (sDone?.kind === 'search') {
      assert.equal(sDone.query, 'MetisTerminalService')
      assert.equal(sDone.scope, 'packages/agent-server')
      assert.equal(sDone.truncated, true)
      assert.equal(sDone.groups.length, 1)
      assert.equal(sDone.groups[0]?.matches[0]?.line, 400)
    }

    const sZero = byId.get('s-zero')?.viewPayload
    assert.equal(sZero?.kind, 'search')
    if (sZero?.kind === 'search') {
      assert.equal(sZero.query, '*.nonexistent')
      assert.equal(sZero.scope, 'src')
      assert.deepEqual(sZero.groups, [])
    }

    assert.equal(byId.get('w-recall')?.viewPayload?.kind, 'mcp')

    const tRun = byId.get('t-run')?.viewPayload
    assert.equal(tRun?.kind, 'execute')
    if (tRun?.kind === 'execute') {
      assert.equal(tRun.command, 'pnpm test')
      assert.equal(tRun.cwd, '/repo/metis')
      assert.equal(tRun.exitCode, 0)
      assert.equal(tRun.combined, 'PASS 10 tests\n')
      assert.equal(tRun.truncated, true)
    }

    assert.equal(byId.get('t-list')?.mcpSemanticKind, 'execute')
    assert.equal(byId.get('t-list')?.viewPayload?.kind, 'mcp')
  })

  it('C1 + C3 security regressions: blocks empty/summary-only rawInput tickets, allow-decision tickets, ask->ask_strict escalation, invalidates tickets on policy mutations, and blocks symlink escape', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2b-c1-c3-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    const outsideDir = join(rootDir, 'outside-secret')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(workspaceDir, 'escape-link'))

    const harness = createFakeAgyHarness()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })
    const terminalService = new MetisTerminalService({
      metisHome,
      resourceOverrides: { isolationMode: 'off' },
    })
    const searchService = new MetisSearchService({ forceEngine: 'node' })
    const bridge = new InternalCapabilityBridge({
      terminalHandler: createInternalTerminalCapabilityHandler(terminalService),
      searchHandler: createInternalSearchCapabilityHandler(searchService),
    })
    let acpServiceRef: MetisAcpService | undefined
    bridge.setAuthorizeToolCall(
      createInternalCapabilityAuthorizer({
        bridge,
        sessionPolicyRegistry,
        roleRegistry,
        getSessionPermissionMode: (sid) => acpServiceRef?.getSessionPermissionMode(sid),
      }),
    )

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      internalCapabilityBridge: bridge,
      metisTerminalService: terminalService,
      terminalBackend: 'metis-mcp',
      platform: 'linux',
    })
    acpServiceRef = acpService

    const callBridge = async (
      baseUrl: string,
      token: string,
      tool: string,
      args: Record<string, unknown>,
    ): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
      const res = await fetch(`${baseUrl}/terminal/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tool, arguments: args }),
      })
      return {
        status: res.status,
        body: (await res.json()) as Record<string, unknown>,
      }
    }

    const waitForPendingId = async (sessionId: string): Promise<string> => {
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        const summary = acpService.listSessions().find((s) => s.sessionId === sessionId)
        const id = summary?.pendingPermissions[0]?.requestId
        if (id) return id
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('Timed out waiting for pending permission request')
    }

    try {
      const created = await acpService.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        roleId: 'default',
      })
      const rpc = harness.sessionRpcs[0]!
      const termSpec = rpc.mcpServers?.find((s) => s.name === 'metis-terminal')
      const baseUrl = getSpecEnv(termSpec, 'METIS_CAPABILITY_URL')!
      const token = getSpecEnv(termSpec, 'METIS_CAPABILITY_TOKEN')!

      // 1. Empty / summary-only rawInput on parameterized run_command MUST NOT mint a wildcard ticket
      const summaryOnlyPerm = harness.sendPermissionRequest('perm-summary-only', {
        sessionId: harness.latestDriverSessionId(),
        toolCall: {
          toolCallId: 'tc-summary-only',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          title: 'Run shell command',
          rawInput: { toolSummary: 'Run something' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      const summaryPendingId = await waitForPendingId(created.sessionId)
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: summaryPendingId,
        optionId: 'allow_once',
      })
      await summaryOnlyPerm

      // Neither normal nor ask_strict command can slip through from that summary-only prompt!
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', { command: 'echo sneaky' })).status,
        403,
      )
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', { command: 'git push --force origin main' })).status,
        403,
      )

      // 2. Policy auto-allow (decision === 'allow') MUST NOT mint an approval ticket!
      //    Add a temporary grant for 'echo granted' so handlePermissionRequest auto-allows it.
      const tempGrant = sessionPolicyRegistry.addGrant(created.sessionId, {
        capability: 'terminal.exec',
        scopeKey: 'terminal.exec:echo granted',
        label: 'Allow echo granted',
        match: { commands: ['echo granted'] },
      })
      const autoAllowRes = await harness.sendPermissionRequest('perm-auto-allow', {
        sessionId: harness.latestDriverSessionId(),
        toolCall: {
          toolCallId: 'tc-auto-allow',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          rawInput: { command: 'echo granted' },
        },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      })
      assert.deepEqual(autoAllowRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } })
      // Immediately revoke the grant: because NO ticket was minted on auto-allow, bridge MUST reject!
      sessionPolicyRegistry.revokeGrant(created.sessionId, tempGrant.grant.id)
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', { command: 'echo granted' })).status,
        403,
      )

      // 3. An 'ask' approval ticket MUST NOT authorize an 'ask_strict' command (`git push --force`)
      const forcePushArgs = { command: 'git push --force origin main' }
      bridge.recordApprovalTicket({
        sessionId: created.sessionId,
        server: 'metis-terminal',
        tool: 'run_command',
        argsDigest: computeCapabilityArgsDigest(forcePushArgs),
        approvedLevel: 'ask',
      })
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', forcePushArgs)).status,
        403,
      )

      // Interactive approval of an ask_strict prompt DOES mint an 'ask_strict' ticket
      const strictPerm = harness.sendPermissionRequest('perm-strict', {
        sessionId: harness.latestDriverSessionId(),
        toolCall: {
          toolCallId: 'tc-strict',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          rawInput: { command: 'sudo echo never-run-real-sudo' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      const strictPendingId = await waitForPendingId(created.sessionId)
      const strictSummary = acpService
        .listSessions()
        .find((s) => s.sessionId === created.sessionId)
      assert.equal(strictSummary?.pendingPermissions[0]?.strict, true)
      acpService.respondPermission({
        sessionId: created.sessionId,
        requestId: strictPendingId,
        optionId: 'allow_once',
      })
      await strictPerm
      assert.equal(
        bridge.consumeApprovalTicket({
          sessionId: created.sessionId,
          server: 'metis-terminal',
          tool: 'run_command',
          argsDigest: computeCapabilityArgsDigest({ command: 'sudo echo never-run-real-sudo' }),
          requiredLevel: 'ask_strict',
        }),
        true,
      )

      // 4. Policy / role / permissionMode / grant mutations invalidate unused approval tickets
      const mintUnusedEchoTicket = async (reqId: string): Promise<void> => {
        const perm = harness.sendPermissionRequest(reqId, {
          sessionId: harness.latestDriverSessionId(),
          toolCall: {
            toolCallId: `tc-${reqId}`,
            name: 'mcp_metis-terminal_run_command',
            kind: 'execute',
            rawInput: { command: 'echo still-valid' },
          },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        })
        const pid = await waitForPendingId(created.sessionId)
        acpService.respondPermission({
          sessionId: created.sessionId,
          requestId: pid,
          optionId: 'allow_once',
        })
        await perm
      }

      // 4a. Grant mutation clears unused ticket
      await mintUnusedEchoTicket('perm-inv-grant')
      const g = sessionPolicyRegistry.addGrant(created.sessionId, {
        capability: 'terminal.exec',
        scopeKey: 'terminal.exec:echo other',
        label: 'Allow echo other',
        match: { commands: ['echo other'] },
      })
      sessionPolicyRegistry.revokeGrant(created.sessionId, g.grant.id)
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', { command: 'echo still-valid' })).status,
        403,
      )

      // 4b. setPermissionMode clears unused ticket
      await mintUnusedEchoTicket('perm-inv-mode')
      await acpService.setPermissionMode(created.sessionId, 'auto-edit')
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', { command: 'echo still-valid' })).status,
        403,
      )

      // 4c. Role re-binding clears unused ticket
      await mintUnusedEchoTicket('perm-inv-role')
      sessionPolicyRegistry.bindSessionRole(created.sessionId, {
        roleId: 'default',
        cwd: workspaceDir,
      })
      assert.equal(
        (await callBridge(baseUrl, token, 'run_command', { command: 'echo still-valid' })).status,
        403,
      )

      // 5. C3 end-to-end: symlink inside workspace pointing outside is rejected by bridge
      const escapeArgs = { command: 'echo escaped', cwd: 'escape-link' }
      bridge.recordApprovalTicket({
        sessionId: created.sessionId,
        server: 'metis-terminal',
        tool: 'run_command',
        argsDigest: computeCapabilityArgsDigest(escapeArgs),
        approvedLevel: 'ask_strict',
      })
      const escapeRes = await callBridge(baseUrl, token, 'run_command', escapeArgs)
      assert.equal(escapeRes.status, 403)
      assert.match(String(escapeRes.body.error ?? ''), /escapes workspace/i)
    } finally {
      await acpService.dispose()
      await terminalService.dispose()
      await bridge.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('M5 + Minor 5: fixes non-ASCII truncated flag, concurrent command attribution, detached background pollution, _meta.mcp tracking, and AGY metis-mcp schema budget reservation', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'metis-p2b-m5-'))
    const metisHome = join(rootDir, 'metis-home')
    const workspaceDir = join(rootDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const harness = createFakeAgyHarness()
    const mcpCatalogProvider: HostMcpCatalogProvider = {
      async listSanitizedServers() {
        return [
          {
            name: 'medium-mcp',
            transport: 'stdio',
            enabled: true,
            estimatedSchemaBytes: 9_000,
          },
          {
            name: 'extra-mcp',
            transport: 'stdio',
            enabled: true,
            estimatedSchemaBytes: 1_000,
          },
        ]
      },
      async resolveServerSpecs() {
        return []
      },
    }

    const acpServiceMcp = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      mcpCatalogProvider,
      terminalBackend: 'metis-mcp',
    })
    const acpServiceNative = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines-native.json'),
      sessionsDir: join(metisHome, 'acp-sessions-native'),
      spawnImpl: harness.spawnImpl,
      mcpCatalogProvider,
      terminalBackend: 'native',
    })

    const waitForToolCallEvent = async (
      sessionId: string,
      predicate: (ev: {
        readonly toolCallId: string
        readonly outputTail?: string
        readonly truncated?: boolean
        readonly status?: string
      }) => boolean,
    ): Promise<{
      readonly toolCallId: string
      readonly outputTail?: string
      readonly truncated?: boolean
      readonly status?: string
    }> => {
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        const events = acpServiceMcp.getSessionEvents(sessionId, 0).events
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const ev = events[i]?.event
          if (ev?.kind === 'tool_call' && predicate(ev.tool)) {
            return ev.tool
          }
        }
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('Timed out waiting for matching tool_call event')
    }

    try {
      // Minor 5: AGY schema budget reserves 2_850 B ONLY when terminalBackend === 'metis-mcp'
      const mcpOk = await acpServiceMcp.setEngineMcpDefaults('acp:agy', ['medium-mcp'])
      assert.equal(mcpOk.ok, true)
      assert.equal(mcpOk.maxMcpSchemaBytes, 12_288 - 2_850)

      const mcpOver = await acpServiceMcp.setEngineMcpDefaults('acp:agy', [
        'medium-mcp',
        'extra-mcp',
      ])
      assert.equal(mcpOver.ok, false)
      assert.equal(mcpOver.totalEstimatedBytes, 10_000)
      assert.equal(mcpOver.maxMcpSchemaBytes, 12_288 - 2_850)

      // Native backend keeps full 12_288 B budget untouched
      const nativeOk = await acpServiceNative.setEngineMcpDefaults('acp:agy', [
        'medium-mcp',
        'extra-mcp',
      ])
      assert.equal(nativeOk.ok, true)
      assert.equal(nativeOk.totalEstimatedBytes, 10_000)
      assert.equal(nativeOk.maxMcpSchemaBytes, 12_288)

      const created = await acpServiceMcp.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
      })

      // M5.1 + M5.4: _meta.mcp detection + non-ASCII output ("你好世界", 12 UTF-8 bytes vs 4 UTF-16 code units) has truncated: false
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-utf8-meta',
          name: 'custom_wrapper',
          kind: 'execute',
          title: 'Run UTF-8 command',
          status: 'in_progress',
          rawInput: { command: 'echo 你好世界' },
          _meta: {
            mcp: {
              server: 'metis-terminal',
              tool: 'run_command',
            },
          },
        },
      })
      await waitForToolCallEvent(created.sessionId, (t) => t.toolCallId === 'tc-utf8-meta')

      const cjkText = '你好世界'
      const cjkBytes = Buffer.byteLength(cjkText, 'utf8')
      assert.equal(cjkBytes, 12)
      assert.equal(cjkText.length, 4)

      acpServiceMcp.pushLiveMcpTerminalOutput({
        sessionId: created.sessionId,
        taskId: 'task-utf8',
        command: 'echo 你好世界',
        cwd: workspaceDir,
        chunk: cjkText,
        outputTail: cjkText,
        totalBytes: cjkBytes,
        running: false,
        exitCode: 0,
        signal: null,
        envStale: false,
      })
      const utf8Tool = await waitForToolCallEvent(
        created.sessionId,
        (t) => t.toolCallId === 'tc-utf8-meta' && t.outputTail === cjkText,
      )
      assert.equal(utf8Tool.truncated, undefined)

      // M5.2: Concurrent commands do NOT misattribute output when command names differ
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-cmd-a',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'echo alpha' },
        },
      })
      await waitForToolCallEvent(created.sessionId, (t) => t.toolCallId === 'tc-cmd-a')

      // Output from an unrelated command 'echo beta' MUST NOT bind to 'tc-cmd-a'!
      acpServiceMcp.pushLiveMcpTerminalOutput({
        sessionId: created.sessionId,
        taskId: 'task-beta',
        command: 'echo beta',
        cwd: workspaceDir,
        chunk: 'beta-output\n',
        outputTail: 'beta-output\n',
        totalBytes: 12,
        running: true,
        exitCode: null,
        signal: null,
        envStale: false,
      })

      // Now 'tc-cmd-b' arrives for 'echo beta' and receives its buffered chunk, while 'tc-cmd-a' stays clean!
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-cmd-b',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'echo beta' },
        },
      })
      const cmdB = await waitForToolCallEvent(
        created.sessionId,
        (t) => t.toolCallId === 'tc-cmd-b' && t.outputTail === 'beta-output\n',
      )
      assert.equal(cmdB.outputTail, 'beta-output\n')

      const allCmdA = acpServiceMcp
        .getSessionEvents(created.sessionId, 0)
        .events.filter((e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-cmd-a')
      assert.equal(
        allCmdA.some((e) => e.event.kind === 'tool_call' && e.event.tool.outputTail?.includes('beta-output')),
        false,
        'tc-cmd-a MUST NOT receive output from unrelated command echo beta',
      )

      // Complete both active tool calls
      for (const id of ['tc-cmd-a', 'tc-cmd-b']) {
        harness.sendNotification('session/update', {
          sessionId: harness.latestDriverSessionId(),
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: id,
            status: 'completed',
          },
        })
      }
      await waitForToolCallEvent(
        created.sessionId,
        (t) => t.toolCallId === 'tc-cmd-b' && t.status === 'completed',
      )

      // M5.3: Completed/detached background taskId chunks MUST NOT pollute a subsequent run_command
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-bg-start',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'node dev-server.js', background: true },
        },
      })
      await waitForToolCallEvent(created.sessionId, (t) => t.toolCallId === 'tc-bg-start')

      // Background run_command finishes its MCP call returning background taskId 'task-bg-99'
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-bg-start',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify({ taskId: 'task-bg-99', status: 'running' }),
              },
            },
          ],
        },
      })
      await waitForToolCallEvent(
        created.sessionId,
        (t) => t.toolCallId === 'tc-bg-start' && t.status === 'completed',
      )

      // Late background output chunk arrives for detached 'task-bg-99'
      acpServiceMcp.pushLiveMcpTerminalOutput({
        sessionId: created.sessionId,
        taskId: 'task-bg-99',
        command: 'node dev-server.js',
        cwd: workspaceDir,
        chunk: 'BG_NOISE_LINE\n',
        outputTail: 'BG_NOISE_LINE\n',
        totalBytes: 14,
        running: true,
        exitCode: null,
        signal: null,
        envStale: false,
      })

      // A subsequent run_command without rawInput (or with matching/different command) MUST NOT inherit BG_NOISE_LINE
      harness.sendNotification('session/update', {
        sessionId: harness.latestDriverSessionId(),
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-next-cmd',
          name: 'mcp_metis-terminal_run_command',
          kind: 'execute',
          status: 'in_progress',
        },
      })
      await waitForToolCallEvent(created.sessionId, (t) => t.toolCallId === 'tc-next-cmd')

      // Another late chunk from detached 'task-bg-99' while 'tc-next-cmd' is active MUST ALSO be ignored!
      acpServiceMcp.pushLiveMcpTerminalOutput({
        sessionId: created.sessionId,
        taskId: 'task-bg-99',
        command: 'node dev-server.js',
        cwd: workspaceDir,
        chunk: 'BG_NOISE_LINE_2\n',
        outputTail: 'BG_NOISE_LINE\nBG_NOISE_LINE_2\n',
        totalBytes: 30,
        running: true,
        exitCode: null,
        signal: null,
        envStale: false,
      })

      const nextCmdEvents = acpServiceMcp
        .getSessionEvents(created.sessionId, 0)
        .events.filter((e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-next-cmd')
      assert.equal(
        nextCmdEvents.some(
          (e) => e.event.kind === 'tool_call' && e.event.tool.outputTail?.includes('BG_NOISE_LINE'),
        ),
        false,
        'subsequent run_command MUST NOT be polluted by detached background taskId chunks',
      )
    } finally {
      await acpServiceMcp.dispose()
      await acpServiceNative.dispose()
      safeRemoveTree(rootDir)
    }
  })

  it('injects inherited worktree direnv env into ACP terminal/create commands while keeping ACP host process clean and isolating sidecar sessions', async () => {
    const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'metis-p2b-acp-term-env-')))
    const metisHome = join(rootDir, 'metis-home')
    const mainRepo = join(rootDir, 'main-repo')
    const managedWt = join(metisHome, 'worktrees', 'main-repo', 'wt-acp-1')
    const sidecarDir = resolveMetisWorkSidecarDir(metisHome)
    mkdirSync(mainRepo, { recursive: true })
    mkdirSync(join(metisHome, 'worktrees', 'main-repo'), { recursive: true })
    mkdirSync(sidecarDir, { recursive: true })

    const runGit = (cwd: string, args: string[]): void => {
      execFileSync('git', args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Metis Test',
          GIT_AUTHOR_EMAIL: 'test@metis.local',
          GIT_COMMITTER_NAME: 'Metis Test',
          GIT_COMMITTER_EMAIL: 'test@metis.local',
        },
        stdio: 'pipe',
      })
    }
    runGit(mainRepo, ['init', '-b', 'main'])
    writeFileSync(join(mainRepo, '.gitignore'), '.envrc\n', 'utf8')
    writeFileSync(join(mainRepo, 'README.md'), 'demo\n', 'utf8')
    runGit(mainRepo, ['add', '.'])
    runGit(mainRepo, ['commit', '-m', 'init'])
    runGit(mainRepo, ['worktree', 'add', '-b', 'feat/acp-term', managedWt, 'HEAD'])

    // Gitignored `.envrc` in mainRepo only.
    const mainEnvrc = join(mainRepo, '.envrc')
    writeFileSync(mainEnvrc, 'use flake\nexport WORKTREE_DIRENV_MARKER=inherited-ok\n', 'utf8')
    // Decoy `.envrc` inside sidecar dir must NEVER be evaluated.
    writeFileSync(join(sidecarDir, '.envrc'), 'export SIDECAR_LEAK=evil\n', 'utf8')

    const harness = createFakeAgyHarness()
    const terminalRequests: AcpTerminalSpawnRequest[] = []
    const createStubTerminalProc = (): AcpTerminalProcess => {
      const emitter = new EventEmitter()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const proc: AcpTerminalProcess = {
        stdout,
        stderr,
        kill: () => true,
        on(event: string, listener: (...args: any[]) => void) {
          emitter.on(event, listener)
          return proc
        },
      }
      queueMicrotask(() => {
        stdout.end()
        stderr.end()
        emitter.emit('exit', 0, null)
        emitter.emit('close', 0, null)
      })
      return proc
    }

    const envSettingsStore = new EnvSettingsStore({ metisHome })
    let resolverCallCount = 0
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      metisHome,
      platform: process.platform,
      baseHostEnv: { PATH: `/usr/bin${pathDelimiter}/bin`, HOME: rootDir },
      probeDirenvBinary: async () => ({
        available: true,
        binaryPath: '/usr/bin/direnv',
        version: '2.35.0',
      }),
      runDirenvExportJson: async (opts) => {
        resolverCallCount += 1
        if (opts.cwd === mainRepo) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${mainRepo}`,
              DIRENV_FILE: mainEnvrc,
              DIRENV_DIFF: 'top-secret-diff',
              PWD: mainRepo,
              PATH: `${join(mainRepo, 'node_modules', '.bin')}${pathDelimiter}/nix/store/acp-dev/bin${pathDelimiter}${opts.env.PATH ?? ''}`,
              WORKTREE_DIRENV_MARKER: 'inherited-ok',
              CMD_OVERRIDE: 'from-direnv',
            }),
          }
        }
        return { exitCode: 0, stderr: '', stdout: '' }
      },
    })

    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      metisHome,
      sessionsDir: join(metisHome, 'acp-sessions'),
      spawnImpl: harness.spawnImpl,
      terminalSpawn: (req) => {
        terminalRequests.push(req)
        return createStubTerminalProc()
      },
      resolveUserShellPath: async () => undefined,
      projectEnvResolver,
      terminalBackend: 'native',
      platform: process.platform,
    })

    try {
      // 1. Worktree session: ACP engine host process env MUST remain 100% free of `.envrc` vars!
      await acpService.createSession({
        driverId: 'agy',
        cwd: managedWt,
      })
      const wtDriverSessionId = harness.latestDriverSessionId()
      const hostProcessEnv = harness.spawnedEnvs[0]
      assert.equal(hostProcessEnv?.WORKTREE_DIRENV_MARKER, undefined)
      assert.equal(hostProcessEnv?.DIRENV_DIFF, undefined)

      // 2. ACP `terminal/create` in the worktree session receives inherited direnv env + remapped PATH + stripped DIRENV_*/PWD,
      //    while explicit `params.env` still overrides direnv vars!
      const wtTermRes = await harness.sendClientRequest('term-wt-1', 'terminal/create', {
        sessionId: wtDriverSessionId,
        command: 'pnpm',
        args: ['run', 'typecheck'],
        cwd: managedWt,
        env: [{ name: 'CMD_OVERRIDE', value: 'explicit-wins' }],
      })
      assert.ok(wtTermRes.terminalId)
      assert.equal(terminalRequests.length, 1)
      const wtSpawnEnv = terminalRequests[0]!.env!
      assert.equal(wtSpawnEnv.WORKTREE_DIRENV_MARKER, 'inherited-ok')
      assert.equal(wtSpawnEnv.CMD_OVERRIDE, 'explicit-wins')
      assert.equal(wtSpawnEnv.DIRENV_DIFF, undefined)
      assert.equal(wtSpawnEnv.DIRENV_DIR, undefined)
      assert.equal(wtSpawnEnv.PWD, undefined)
      const wtPathParts = (wtSpawnEnv.PATH ?? '').split(pathDelimiter)
      assert.equal(wtPathParts[0], join(managedWt, 'node_modules', '.bin'))
      assert.equal(wtPathParts[1], '/nix/store/acp-dev/bin')

      // 3. Read-only `sidecar` session MUST NEVER invoke projectEnvResolver on `terminal/create` (even if cwd points to a repo)!
      await acpService.createSession({
        driverId: 'agy',
        cwd: sidecarDir,
        origin: 'sidecar',
      })
      const sidecarDriverSessionId = harness.latestDriverSessionId()
      const callsBeforeSidecar = resolverCallCount
      const sidecarTermRes = await harness.sendClientRequest('term-sidecar-1', 'terminal/create', {
        sessionId: sidecarDriverSessionId,
        command: 'echo',
        args: ['hi'],
        cwd: mainRepo,
      })
      assert.ok(sidecarTermRes.terminalId)
      assert.equal(terminalRequests.length, 2)
      assert.equal(resolverCallCount, callsBeforeSidecar)
      assert.equal(terminalRequests[1]!.env?.WORKTREE_DIRENV_MARKER, undefined)
      assert.equal(terminalRequests[1]!.env?.SIDECAR_LEAK, undefined)
      assert.equal(terminalRequests[1]!.env?.DIRENV_DIFF, undefined)
    } finally {
      await acpService.dispose()
      projectEnvResolver.dispose()
      safeRemoveTree(rootDir)
    }
  })
})
