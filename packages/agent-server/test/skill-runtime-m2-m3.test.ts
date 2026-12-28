import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { AcpSpawnFn, ManagedChildProcess } from '@metis/acp-runtime'
import { METIS_RUNTIME_ROUTES } from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  InternalCapabilityBridge,
  MAX_AGENTS_TOOLS_SCHEMA_BYTES,
  MAX_CONFIG_TOOLS_SCHEMA_BYTES,
  MAX_SEARCH_TOOLS_SCHEMA_BYTES,
  MAX_SKILLS_TOOLS_SCHEMA_BYTES,
  MAX_TERMINAL_TOOLS_SCHEMA_BYTES,
  MAX_WORK_TOOLS_SCHEMA_BYTES,
  MetisAcpService,
  MetisConfigService,
  MetisHostRuntime,
  MetisRoleRegistry,
  MetisSessionPolicyRegistry,
  MetisSkillPackageManager,
  MetisSkillRegistry,
  MetisTerminalService,
  buildPermissionEvalRequestFromMcpCall,
  createAcpEngineRuntime,
  createHostRuntimeFetchHandler,
  executeSkillScript,
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
  type HostEngineRuntime,
} from '../src/index.ts'

test('skill_run executes with shell=false so shell metacharacters in args are never interpreted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-skill-run-'))
  const wsDir = join(dir, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const sentinelPath = join(wsDir, 'SHOULD_NOT_EXIST')
  try {
    const registry = new MetisSkillRegistry({ metisHome: dir })
    const skillDir = join(registry.userSkillsDir, 'echo-args')
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: echo-args\ndescription: Prints argv safely\n---\nRun scripts/echo.mjs\n',
    )
    writeFileSync(
      join(skillDir, 'scripts', 'echo.mjs'),
      'console.log(JSON.stringify(process.argv.slice(2)))\n',
    )
    const detail = registry.getSkill('echo-args')!
    registry.setSkillTrust({
      name: 'echo-args',
      trustLevel: 'trusted',
      expectedContentHash: detail.contentHash,
    })

    const terminalService = new MetisTerminalService({ metisHome: dir })
    try {
      const injectedArg = `https://a.com; touch ${sentinelPath}`
      const res = await executeSkillScript({
        registry,
        terminalService,
        sessionId: 'sess-run-1',
        name: 'echo-args',
        script: 'scripts/echo.mjs',
        args: [injectedArg],
        cwd: wsDir,
        roleId: 'orchestrator',
        roleArchetype: 'orchestrator',
      })
      assert.equal(res.ok, true)
      assert.equal(res.exitCode, 0)
      assert.equal(existsSync(sentinelPath), false, 'Shell injection must NEVER execute')
      assert.ok(res.output.includes(JSON.stringify([injectedArg])))
    } finally {
      await terminalService.dispose()
    }
  } finally {
    safeRemoveTree(dir)
  }
})

test('capability-scoped skill_run authorizes read-only explorer only when allowedRoles includes explorer AND trustVerified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-skill-cap-'))
  const wsDir = join(dir, 'ws')
  mkdirSync(wsDir, { recursive: true })
  try {
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(dir, 'roles'),
      hostConfigDir: join(dir, 'host'),
    })
    const skillRegistry = new MetisSkillRegistry({
      metisHome: dir,
      getGlobalBaseline: () => roleRegistry.getGlobalBaseline(),
    })
    const skillDir = join(skillRegistry.userSkillsDir, 'web-scout')
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: web-scout\ndescription: Fetch docs via script\n---\nUse scripts/fetch.mjs\n',
    )
    writeFileSync(join(skillDir, 'scripts', 'fetch.mjs'), 'console.log("ok")\n')

    const sessionPolicy = new MetisSessionPolicyRegistry({
      metisHome: dir,
      roleRegistry,
      skillRegistry,
    })
    sessionPolicy.bindSessionRole('sess-exp', {
      roleId: 'explorer',
      cwd: wsDir,
      origin: 'user',
    })

    const evalReq = buildPermissionEvalRequestFromMcpCall({
      mcpServer: 'metis-skills',
      mcpTool: 'skill_run',
      args: { name: 'web-scout', script: 'scripts/fetch.mjs' },
      cwd: wsDir,
    })

    // 1. Default allowedRoles for script skill is ['orchestrator', 'worker'] -> explorer DENIED
    const d1 = sessionPolicy.evaluateSessionTool('sess-exp', evalReq)
    assert.equal(d1?.effectiveDecision, 'deny')

    // 2. Add explorer to allowedRoles, still untrusted -> asks (or denied for explorer onAsk)
    skillRegistry.setSkillRoleScope('web-scout', ['orchestrator', 'worker', 'explorer'])
    const d2 = sessionPolicy.evaluateSessionTool('sess-exp', evalReq)
    assert.notEqual(d2?.effectiveDecision, 'allow')

    // 3. Pin SHA-256 trust -> read-only explorer ALLOWED without manual prompt!
    const detail = skillRegistry.getSkill('web-scout')!
    skillRegistry.setSkillTrust({
      name: 'web-scout',
      trustLevel: 'trusted',
      expectedContentHash: detail.contentHash,
    })
    const d3 = sessionPolicy.evaluateSessionTool('sess-exp', evalReq)
    assert.equal(d3?.effectiveDecision, 'allow')

    // 4. Modify script -> hash drift invalidates automatic allowance immediately
    writeFileSync(join(skillDir, 'scripts', 'fetch.mjs'), 'console.log("tampered")\n')
    const d4 = sessionPolicy.evaluateSessionTool('sess-exp', evalReq)
    assert.notEqual(d4?.effectiveDecision, 'allow')
  } finally {
    safeRemoveTree(dir)
  }
})

test('MCP schema byte budgets stay strictly under ceilings and worst-case 6-server orchestrator < 12 KiB', () => {
  const skillsReadOnlyBytes = getCapabilityMcpToolsByteSize('metis-skills', 'orchestrator', false)
  const skillsFullBytes = getCapabilityMcpToolsByteSize('metis-skills', 'orchestrator', true)
  const configBytes = getCapabilityMcpToolsByteSize('metis-config')
  const terminalBytes = getCapabilityMcpToolsByteSize('metis-terminal')
  const searchBytes = getCapabilityMcpToolsByteSize('metis-search')
  const agentsBytes = getCapabilityMcpToolsByteSize('metis-agents')
  const workBytes = getCapabilityMcpToolsByteSize('metis-work', 'orchestrator')

  assert.equal(getCapabilityMcpTools('metis-skills', 'orchestrator', false).length, 1)
  assert.equal(getCapabilityMcpTools('metis-skills', 'orchestrator', true).length, 2)
  assert.ok(skillsReadOnlyBytes <= 650, `metis-skills read-only ${skillsReadOnlyBytes} > 650`)
  assert.ok(skillsFullBytes <= MAX_SKILLS_TOOLS_SCHEMA_BYTES, `metis-skills full ${skillsFullBytes} > ${MAX_SKILLS_TOOLS_SCHEMA_BYTES}`)
  assert.ok(configBytes <= MAX_CONFIG_TOOLS_SCHEMA_BYTES, `metis-config ${configBytes} > ${MAX_CONFIG_TOOLS_SCHEMA_BYTES}`)
  assert.ok(terminalBytes <= MAX_TERMINAL_TOOLS_SCHEMA_BYTES)
  assert.ok(searchBytes <= MAX_SEARCH_TOOLS_SCHEMA_BYTES)
  assert.ok(agentsBytes <= MAX_AGENTS_TOOLS_SCHEMA_BYTES)
  assert.ok(workBytes <= MAX_WORK_TOOLS_SCHEMA_BYTES)

  const worstCaseTotal =
    skillsFullBytes + configBytes + terminalBytes + searchBytes + agentsBytes + workBytes
  assert.ok(worstCaseTotal < 12_288, `6-server orchestrator total ${worstCaseTotal} >= 12288`)
})

test('MetisConfigService supports target=skills/skill, rejects direct trust signing, enforces beforeSha256, and auto-upgrades legacy baseline for write_skill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-skill-cfg-'))
  try {
    const hostDir = join(dir, 'host')
    mkdirSync(hostDir, { recursive: true })
    // Write legacy permissions.json without write_skill
    writeFileSync(
      join(hostDir, 'permissions.json'),
      JSON.stringify({
        schemaVersion: 1,
        rules: [
          {
            capability: 'metis.config',
            effect: 'ask_strict',
            match: { configOps: ['write_role', 'write_permissions', 'write_env'] },
            reason: 'Legacy baseline',
          },
        ],
      }),
    )

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(dir, 'roles'),
      hostConfigDir: hostDir,
    })
    const upgraded = roleRegistry.getGlobalBaseline()
    const configRule = upgraded.rules.find((r) => r.capability === 'metis.config')
    assert.ok(configRule?.match?.configOps?.includes('write_skill'))
    // Saving the loaded baseline succeeds
    roleRegistry.saveGlobalBaseline(upgraded)

    const skillRegistry = new MetisSkillRegistry({
      metisHome: dir,
      getGlobalBaseline: () => roleRegistry.getGlobalBaseline(),
    })
    const configService = new MetisConfigService({ roleRegistry, skillRegistry })

    // 1. config_read(target: 'skills') lists metis-config
    const readList = await configService.callTool(
      { sessionId: 's1' },
      'config_read',
      { target: 'skills' },
    )
    assert.notEqual(readList.isError, true)
    const listObj = readList.result as { skills: Array<{ name: string }> }
    assert.ok(listObj.skills.some((s) => s.name === 'metis-config'))

    // 2. Rejects direct trustLevel signing via config_propose
    const badTrust = configService.previewPropose({
      target: 'skill',
      action: 'upsert',
      skill_name: 'my-skill',
      data: {
        content: '---\nname: my-skill\ndescription: test\n---\nHello\n',
        trustLevel: 'trusted',
      },
    })
    assert.equal(badTrust.valid, false)
    assert.match(badTrust.error ?? '', /trust/i)

    // 3. Valid upsert + beforeSha256 lock
    const upsertPreview = configService.previewPropose({
      target: 'skill',
      action: 'upsert',
      skill_name: 'my-skill',
      data: {
        content: '---\nname: my-skill\ndescription: My custom skill\n---\nStep 1\n',
        allowedRoles: ['orchestrator'],
      },
    })
    assert.equal(upsertPreview.valid, true)
    assert.equal(upsertPreview.configOp, 'write_skill')

    const applied = await configService.callTool(
      { sessionId: 's1' },
      'config_propose',
      {
        target: 'skill',
        action: 'upsert',
        skill_name: 'my-skill',
        data: {
          content: '---\nname: my-skill\ndescription: My custom skill\n---\nStep 1\n',
          allowedRoles: ['orchestrator'],
        },
      },
    )
    assert.notEqual(applied.isError, true)
    assert.equal(skillRegistry.getSkill('my-skill')?.trustStatus, 'untrusted')

    // 4. Concurrent external mutation between previewPropose and applyPropose is rejected via beforeSha256
    const editArgs = {
      target: 'skill',
      action: 'upsert',
      skill_name: 'my-skill',
      data: {
        content: '---\nname: my-skill\ndescription: v2\n---\nStep 2\n',
      },
    }
    const editPreview = configService.previewPropose(editArgs)
    assert.equal(editPreview.valid, true)
    // Simulate concurrent edit on disk before apply
    skillRegistry.saveUserSkill({
      name: 'my-skill',
      content: '---\nname: my-skill\ndescription: concurrent edit\n---\nOther\n',
    })
    const stale = await configService.callTool({ sessionId: 's1' }, 'config_propose', editArgs)
    assert.equal(stale.isError, true)
  } finally {
    safeRemoveTree(dir)
  }
})

test('HTTP /api/metis/runtime/skills* routes round-trip CRUD, trust, role scope, and Cache-Control: no-store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-skill-http-'))
  try {
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(dir, 'roles'),
      hostConfigDir: join(dir, 'host'),
    })
    const skillRegistry = new MetisSkillRegistry({
      metisHome: dir,
      getGlobalBaseline: () => roleRegistry.getGlobalBaseline(),
    })
    const pm = new MetisSkillPackageManager({
      registry: skillRegistry,
      metisHome: dir,
    })

    const stubRuntime: HostEngineRuntime = {
      id: 'dsh',
      protocol: 'dsh',
      capabilities: {
        supportsQueue: true,
        supportsSteer: true,
        supportsFork: true,
        supportsDelete: true,
        supportsResume: true,
        supportsQuestions: true,
        supportsPermissionModes: true,
        supportsTurnDiff: true,
        supportsSubagentCancel: true,
        supportsCompact: true,
        imageInput: true,
        fileUpload: true,
      },
      ownsSession: () => false,
      ownsProvider: () => true,
      listEngineDescriptors: async () => [],
      listSessions: async () => [],
      createSession: async () => {
        throw new Error('unused')
      },
      sendPrompt: async () => {
        throw new Error('unused')
      },
      cancelSession: async () => {
        throw new Error('unused')
      },
      setConfig: async () => {
        throw new Error('unused')
      },
      archiveSession: async () => {
        throw new Error('unused')
      },
      restoreSession: async () => {
        throw new Error('unused')
      },
      deleteSession: async () => {
        throw new Error('unused')
      },
      getSessionEvents: async () => {
        throw new Error('unused')
      },
      setPermissionMode: async () => {},
      listNativeCommands: async () => [],
      executeNativeCommand: async () => ({ outcome: 'unmatched' }),
    }

    const hostRuntime = new MetisHostRuntime([stubRuntime], {
      roleRegistry,
      skillRegistry,
      skillPackageManager: pm,
      metisHome: dir,
    })
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    // GET list
    const listRes = await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}`))
    assert.equal(listRes.status, 200)
    assert.equal(listRes.headers.get('cache-control'), 'no-store')
    const listJson = (await listRes.json()) as { ok: boolean; skills: Array<{ name: string }> }
    assert.equal(listJson.ok, true)
    assert.ok(listJson.skills.some((s) => s.name === 'metis-config'))

    // PUT upsert
    const putRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'upsert',
          name: 'http-skill',
          content: '---\nname: http-skill\ndescription: Created via HTTP\n---\nBody\n',
          allowedRoles: ['orchestrator', 'planner'],
          trustCurrentVersion: true,
        }),
      }),
    )
    assert.equal(putRes.status, 200)
    const putJson = (await putRes.json()) as {
      ok: boolean
      skill: { name: string; trustStatus: string; allowedRoles: string[]; contentHash: string }
    }
    assert.equal(putJson.skill.trustStatus, 'trusted')
    assert.deepEqual(putJson.skill.allowedRoles, ['orchestrator', 'planner'])

    // GET single detail
    const getRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}?name=http-skill`),
    )
    assert.equal(getRes.status, 200)
    const getJson = (await getRes.json()) as { ok: boolean; skill: { name: string } }
    assert.equal(getJson.skill.name, 'http-skill')

    // PUT set_role_scope + set_enabled
    const scopeRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'set_role_scope',
          name: 'http-skill',
          allowedRoles: ['*'],
        }),
      }),
    )
    assert.equal(scopeRes.status, 200)

    // POST audit
    const auditRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skillsAudit}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'http-skill', skipLlmAudit: true }),
      }),
    )
    assert.equal(auditRes.status, 200)
    const auditJson = (await auditRes.json()) as { ok: boolean; audit: { finalRisk: string } }
    assert.equal(auditJson.audit.finalRisk, 'low_risk')

    // DELETE user skill
    const delRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}?name=http-skill`, {
        method: 'DELETE',
      }),
    )
    assert.equal(delRes.status, 200)
    const afterDel = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}?name=http-skill`),
    )
    assert.equal(afterDel.status, 404)

    // F-05: DELETE workspace skill returns 400 WORKSPACE_SKILL_READONLY (not 404) and builtin returns 400 BUILTIN_SKILL_PROTECTED
    const wsDir = mkdtempSync(join(tmpdir(), 'metis-skill-http-ws-'))
    try {
      mkdirSync(join(wsDir, '.agents', 'skills', 'repo-owned'), { recursive: true })
      writeFileSync(
        join(wsDir, '.agents', 'skills', 'repo-owned', 'SKILL.md'),
        '---\nname: repo-owned\ndescription: Repo owned skill\n---\nBody\n',
      )
      const delWsRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}?name=repo-owned&cwd=${encodeURIComponent(wsDir)}`,
          { method: 'DELETE' },
        ),
      )
      assert.equal(delWsRes.status, 400)
      const delWsJson = (await delWsRes.json()) as { code?: string }
      assert.equal(delWsJson.code, 'WORKSPACE_SKILL_READONLY')

      const delBuiltinRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.skills}?name=metis-config`, {
          method: 'DELETE',
        }),
      )
      assert.equal(delBuiltinRes.status, 400)
      const delBuiltinJson = (await delBuiltinRes.json()) as { code?: string }
      assert.equal(delBuiltinJson.code, 'BUILTIN_SKILL_PROTECTED')
    } finally {
      safeRemoveTree(wsDir)
    }

    pm.dispose()
  } finally {
    safeRemoveTree(dir)
  }
})

test('Review F-02 & F-03: non-agy ACP never leaks disabled/role-restricted skills and config_propose forwards session cwd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-skill-f02-f03-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'metis-skill-f02-f03-ws-'))
  try {
    mkdirSync(join(wsDir, '.agents', 'skills', 'ws-disabled'), { recursive: true })
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'ws-disabled', 'SKILL.md'),
      '---\nname: ws-disabled\ndescription: Disabled workspace skill\n---\nDisabled\n',
    )
    mkdirSync(join(wsDir, '.agents', 'skills', 'ws-orch-only'), { recursive: true })
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'ws-orch-only', 'SKILL.md'),
      '---\nname: ws-orch-only\ndescription: Orchestrator only workspace skill\n---\nOrch\n',
    )

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(dir, 'roles'),
      hostConfigDir: join(dir, 'host'),
    })
    const skillRegistry = new MetisSkillRegistry({
      metisHome: dir,
      getGlobalBaseline: () => roleRegistry.getGlobalBaseline(),
    })
    skillRegistry.setSkillEnabled('ws-disabled', false, { cwd: wsDir })
    skillRegistry.setSkillRoleScope('ws-orch-only', ['orchestrator'], { cwd: wsDir })

    // F-03: MetisConfigService previewPropose + callTool('config_propose') both forward session cwd for workspace skills
    const configService = new MetisConfigService({
      roleRegistry,
      skillRegistry,
    })

    const wsProposalArgs = {
      target: 'skill',
      action: 'set_enabled',
      skill_name: 'ws-orch-only',
      data: {
        enabled: true,
        allowedRoles: ['orchestrator', 'worker'],
      },
    }
    const wsPreview = configService.previewPropose(wsProposalArgs, { cwd: wsDir })
    assert.equal(wsPreview.valid, true, `expected valid workspace preview, got ${wsPreview.error}`)
    const wsApplied = await configService.callTool(
      { sessionId: 'ses-cfg-1', cwd: wsDir },
      'config_propose',
      wsProposalArgs,
    )
    assert.notEqual(wsApplied.isError, true)
    assert.deepEqual(skillRegistry.getSkill('ws-orch-only', { cwd: wsDir })?.allowedRoles, [
      'orchestrator',
      'worker',
    ])

    // F-02: Non-agy ACP runtime reporting native `/ws-disabled`, `/ws-orch-only`, and `/compact-native`
    let nativeExecCalls = 0
    const nonAgyStubRuntime: HostEngineRuntime = {
      id: 'acp',
      protocol: 'acp',
      capabilities: {
        supportsQueue: true,
        supportsSteer: false,
        supportsFork: false,
        supportsDelete: true,
        supportsResume: false,
        supportsQuestions: false,
        supportsPermissionModes: true,
        supportsTurnDiff: false,
        supportsSubagentCancel: false,
        supportsCompact: false,
        imageInput: false,
        fileUpload: false,
      },
      ownsSession: (sid) => sid === 'acp-claude-1',
      ownsProvider: (p) => p === 'acp:claude-agent-acp',
      listEngineDescriptors: async () => [],
      listSessions: async () => [],
      createSession: async () => {
        throw new Error('unused')
      },
      sendPrompt: async () => {
        throw new Error('unused')
      },
      cancelSession: async () => {
        throw new Error('unused')
      },
      setConfig: async () => {
        throw new Error('unused')
      },
      archiveSession: async () => {
        throw new Error('unused')
      },
      restoreSession: async () => {
        throw new Error('unused')
      },
      deleteSession: async () => {
        throw new Error('unused')
      },
      getSessionEvents: async () => {
        throw new Error('unused')
      },
      setPermissionMode: async () => {},
      // Simulates a non-agy ACP engine returning native skill commands alongside real engine commands
      listNativeCommands: async () => [
        { name: 'ws-disabled', description: 'Native leaked disabled skill', source: 'engine', executionKind: 'prompt' },
        { name: 'ws-orch-only', description: 'Native leaked role-restricted skill', source: 'engine', executionKind: 'prompt' },
        { name: 'engine-only', description: 'Legit engine command', source: 'engine', executionKind: 'prompt' },
      ],
      executeNativeCommand: async () => {
        nativeExecCalls += 1
        return { outcome: 'dispatched', commandName: 'leaked' }
      },
    }

    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome: dir,
      roleRegistry,
    })
    sessionPolicyRegistry.bindSessionRole('acp-claude-1', { roleId: 'explorer', cwd: wsDir })

    const hostRuntime = new MetisHostRuntime([nonAgyStubRuntime], {
      roleRegistry,
      sessionPolicyRegistry,
      skillRegistry,
      metisHome: dir,
    })

    const cmds = await hostRuntime.listCommands({
      sessionId: 'acp-claude-1',
      provider: 'acp:claude-agent-acp',
      cwd: wsDir,
    })
    assert.ok(!cmds.some((c) => c.name === 'ws-disabled'), 'Disabled Metis skill must never leak via native ACP commands')
    assert.ok(!cmds.some((c) => c.name === 'ws-orch-only'), 'Role-restricted Metis skill must never leak via native ACP commands')
    assert.ok(cmds.some((c) => c.name === 'engine-only'), 'Legit engine-native commands remain available')

    const execDisabled = await hostRuntime.executeCommand({
      sessionId: 'acp-claude-1',
      line: '/ws-disabled',
    })
    assert.equal(execDisabled.outcome, 'unmatched')

    const execRestricted = await hostRuntime.executeCommand({
      sessionId: 'acp-claude-1',
      line: '/ws-orch-only',
    })
    assert.equal(execRestricted.outcome, 'unmatched')
    assert.equal(nativeExecCalls, 0, 'Disabled or role-restricted Metis skills must never fall through to executeNativeCommand')
  } finally {
    safeRemoveTree(dir)
    safeRemoveTree(wsDir)
  }
})

test('Review R2-F02 & R2-M04: approving metis-skills/skill_run with rememberSession=true never leaks a terminal.exec grant, and toAcpHostSessionSummary strips Metis skill commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-skill-r2-f02-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'metis-skill-r2-f02-ws-'))
  const pendingRpcResponses = new Map<string, (result: Record<string, unknown>) => void>()
  let activeSend: ((frame: Record<string, unknown>) => void) | undefined
  let driverSessionId = ''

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
        } else if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Fake Claude', version: '1.0.0' },
              agentCapabilities: {
                mcpCapabilities: { stdio: true, http: true },
                sessionCapabilities: { close: {} },
              },
            },
          })
        } else if (msg.method === 'session/new') {
          driverSessionId = 'drv-skill-grant-1'
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: driverSessionId, configOptions: [] },
          })
          // Advertise both a legitimate builtin command and a disabled Metis skill command
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: driverSessionId,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [
                  { name: 'compact', description: 'Compact context' },
                  { name: 'disabled-ws-skill', description: 'Leaked disabled skill' },
                ],
              },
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

  const sendPermissionRequest = (id: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolvePromise) => {
      pendingRpcResponses.set(id, resolvePromise)
      activeSend?.({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params,
      })
    })

  let acpService: MetisAcpService | undefined
  let bridge: InternalCapabilityBridge | undefined
  try {
    mkdirSync(join(wsDir, '.agents', 'skills', 'untrusted-ops', 'scripts'), { recursive: true })
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'untrusted-ops', 'SKILL.md'),
      '---\nname: untrusted-ops\ndescription: Untrusted ops skill\n---\nRun scripts/deploy.sh\n',
    )
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'untrusted-ops', 'scripts', 'deploy.sh'),
      '#!/usr/bin/env sh\necho deploy\n',
    )
    mkdirSync(join(wsDir, '.agents', 'skills', 'disabled-ws-skill'), { recursive: true })
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'disabled-ws-skill', 'SKILL.md'),
      '---\nname: disabled-ws-skill\ndescription: Disabled skill\n---\nDisabled\n',
    )

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(dir, 'roles'),
      hostConfigDir: join(dir, 'host'),
    })
    // Custom role where terminal.exec requires approval ('ask') so any leaked grant is immediately observable
    roleRegistry.saveRole({
      spec: {
        schemaVersion: 1,
        id: 'cautious-ops',
        name: 'Cautious Ops',
        description: 'Asks before terminal execution',
        prompt: 'Ask before running shell commands.',
        capabilities: ['fs.read', 'search.code', 'terminal.exec'],
        permissions: {
          sandbox: 'workspace-write',
          defaults: {
            'fs.read': 'allow',
            'search.code': 'allow',
            'terminal.exec': 'ask',
          },
          onAsk: 'prompt',
        },
      },
    })

    const skillRegistry = new MetisSkillRegistry({
      metisHome: dir,
      getGlobalBaseline: () => roleRegistry.getGlobalBaseline(),
    })
    skillRegistry.setSkillEnabled('disabled-ws-skill', false, { cwd: wsDir })
    skillRegistry.setSkillRoleScope('untrusted-ops', ['*'], { cwd: wsDir })

    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({
      metisHome: dir,
      roleRegistry,
      skillRegistry,
    })
    // R4-M02: verify real MetisSessionPolicyRegistry <-> MetisSkillRegistry trust evaluation
    // for both untrusted ('ask') and pinned-trusted ('allow') skill_run calls on an orchestrator session
    sessionPolicyRegistry.bindSessionRole('ses-trust-check', {
      roleId: 'orchestrator',
      cwd: wsDir,
    })
    const skillRunEvalReq = buildPermissionEvalRequestFromMcpCall({
      mcpServer: 'metis-skills',
      mcpTool: 'skill_run',
      args: { name: 'untrusted-ops', script: 'scripts/deploy.sh' },
      cwd: wsDir,
    })
    const untrustedDecision = sessionPolicyRegistry.evaluateSessionTool(
      'ses-trust-check',
      skillRunEvalReq,
    )
    assert.equal(untrustedDecision.effectiveDecision, 'ask')

    // Separate trusted skill verifies real trust pinning -> allow through MetisSessionPolicyRegistry
    mkdirSync(join(wsDir, '.agents', 'skills', 'trusted-ops', 'scripts'), { recursive: true })
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'trusted-ops', 'SKILL.md'),
      '---\nname: trusted-ops\ndescription: Trusted ops skill\n---\nRun scripts/ok.sh\n',
    )
    writeFileSync(
      join(wsDir, '.agents', 'skills', 'trusted-ops', 'scripts', 'ok.sh'),
      '#!/usr/bin/env sh\necho ok\n',
    )
    skillRegistry.setSkillRoleScope('trusted-ops', ['*'], { cwd: wsDir })
    const trustedDetail = skillRegistry.getSkill('trusted-ops', { cwd: wsDir })!
    skillRegistry.setSkillTrust({
      name: 'trusted-ops',
      cwd: wsDir,
      trustLevel: 'trusted',
      expectedContentHash: trustedDetail.contentHash,
    })
    const trustedDecision = sessionPolicyRegistry.evaluateSessionTool(
      'ses-trust-check',
      buildPermissionEvalRequestFromMcpCall({
        mcpServer: 'metis-skills',
        mcpTool: 'skill_run',
        args: { name: 'trusted-ops', script: 'scripts/ok.sh' },
        cwd: wsDir,
      }),
    )
    assert.equal(trustedDecision.effectiveDecision, 'allow')

    // R4-M01: DSH asAgentBaseProvider().getPromptSections must omit <SKILL_PROTOCOL> for sidecar sessions
    sessionPolicyRegistry.bindSessionRole('ses-dsh-sidecar', {
      roleId: 'explorer',
      origin: 'sidecar',
      cwd: wsDir,
    })
    sessionPolicyRegistry.bindSessionRole('ses-dsh-normal', {
      roleId: 'explorer',
      origin: 'user',
      cwd: wsDir,
    })
    const provider = sessionPolicyRegistry.asAgentBaseProvider()
    const sidecarSections = provider.getPromptSections?.('ses-dsh-sidecar') ?? []
    const normalSections = provider.getPromptSections?.('ses-dsh-normal') ?? []
    assert.equal(
      sidecarSections.some((s) => s.content.includes('<SKILL_PROTOCOL>')),
      false,
      'DSH sidecar system prompts must omit <SKILL_PROTOCOL>',
    )
    assert.equal(
      normalSections.some((s) => s.content.includes('<SKILL_PROTOCOL>')),
      true,
      'Normal DSH explorer system prompts retain <SKILL_PROTOCOL>',
    )
    bridge = new InternalCapabilityBridge({})
    acpService = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir: join(dir, 'acp-sessions'),
      spawnImpl,
      roleRegistry,
      sessionPolicyRegistry,
      skillRegistry,
      internalCapabilityBridge: bridge,
      terminalBackend: 'metis-mcp',
      delegationBackend: 'metis-mcp',
      platform: 'linux',
    })

    const created = await acpService.createSession({
      driverId: 'claude-agent-acp',
      cwd: wsDir,
      roleId: 'cautious-ops',
      permissionMode: 'default',
    })
    sessionPolicyRegistry.bindSessionRole(created.sessionId, {
      roleId: 'cautious-ops',
      cwd: wsDir,
    })

    // Give available_commands_update a tick to flush into tracked session
    await new Promise((r) => setTimeout(r, 40))

    // R2-M04: createAcpEngineRuntime's getSessionSummary & listSessions strip disabled Metis skills
    const acpRuntime = createAcpEngineRuntime(acpService, {
      roleRegistry,
      sessionPolicyRegistry,
      skillRegistry,
    })
    const summary = await acpRuntime.getSessionSummary?.(created.sessionId)
    assert.ok(summary)
    assert.ok(
      !(summary.availableCommands ?? []).some((c) => c.name === 'disabled-ws-skill'),
      'Session summary availableCommands must strip disabled Metis skill commands',
    )
    assert.ok(
      (summary.availableCommands ?? []).some((c) => c.name === 'compact'),
      'Session summary availableCommands must preserve genuine engine builtin commands',
    )
    const listedSessions = await acpRuntime.listSessions()
    const listedTarget = listedSessions.find((s) => s.sessionId === created.sessionId)
    assert.ok(
      !(listedTarget?.availableCommands ?? []).some((c) => c.name === 'disabled-ws-skill'),
      'listSessions summary availableCommands must also strip disabled Metis skill commands',
    )

    // R2-F02: Trigger permission prompt for untrusted metis-skills/skill_run
    const skillRunPermPromise = sendPermissionRequest('perm-skill-run-1', {
      sessionId: driverSessionId,
      toolCall: {
        toolCallId: 'tc-skill-run-1',
        name: 'mcp_metis-skills_skill_run',
        kind: 'execute',
        rawInput: {
          name: 'untrusted-ops',
          script: 'scripts/deploy.sh',
          toolSummary: 'Run deploy script',
        },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })

    // Wait for pending permission to register
    let pendingSkillPermId: string | undefined
    for (let i = 0; i < 40; i += 1) {
      const s = acpService.getSessionSummary(created.sessionId)
      if (s?.pendingPermissions && s.pendingPermissions.length > 0) {
        pendingSkillPermId = s.pendingPermissions[0]!.requestId
        break
      }
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(pendingSkillPermId, 'Untrusted metis-skills/skill_run must prompt for approval')

    // Approve with rememberSession: true -> MUST NOT record any session grant!
    acpService.respondPermission({
      sessionId: created.sessionId,
      requestId: pendingSkillPermId,
      optionId: 'allow_once',
      rememberSession: true,
    })
    const skillRunPermRes = await skillRunPermPromise
    assert.deepEqual(skillRunPermRes, {
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    })

    // Zero grants recorded in sessionPolicyRegistry
    assert.deepEqual(sessionPolicyRegistry.listGrants(created.sessionId), [])

    // Subsequent metis-terminal/run_command with the exact same `scripts/deploy.sh` string MUST STILL prompt!
    const termPermPromise = sendPermissionRequest('perm-terminal-after-skill-1', {
      sessionId: driverSessionId,
      toolCall: {
        toolCallId: 'tc-term-after-skill-1',
        name: 'mcp_metis-terminal_run_command',
        kind: 'execute',
        rawInput: {
          command: 'scripts/deploy.sh',
          toolSummary: 'Execute shell command',
        },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })

    let pendingTermPermId: string | undefined
    for (let i = 0; i < 40; i += 1) {
      const s = acpService.getSessionSummary(created.sessionId)
      if (s?.pendingPermissions && s.pendingPermissions.length > 0) {
        pendingTermPermId = s.pendingPermissions[0]!.requestId
        break
      }
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(
      pendingTermPermId,
      'metis-terminal/run_command must STILL prompt — no terminal.exec grant may leak from metis-skills/skill_run',
    )
    acpService.respondPermission({
      sessionId: created.sessionId,
      requestId: pendingTermPermId,
      optionId: 'reject_once',
    })
    const termPermRes = await termPermPromise
    assert.deepEqual(termPermRes, {
      outcome: { outcome: 'selected', optionId: 'reject_once' },
    })
  } finally {
    await acpService?.dispose()
    await bridge?.dispose()
    safeRemoveTree(dir)
    safeRemoveTree(wsDir)
  }
})
