import assert from 'node:assert/strict'
import test from 'node:test'
import {
  METIS_RUNTIME_ROUTES,
  type HostCreateSessionResponse,
  type HostEnginesListResponse,
  type HostPermissionMode,
  type HostSessionCancelResponse,
  type HostSessionConfigResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptResponse,
  type HostSessionsListResponse,
  type SlashCommandExecuteResult,
  type SlashCommandListResponse,
} from '@metis/protocol'
import {
  ACP_RUNTIME_CAPABILITIES,
  DSH_RUNTIME_CAPABILITIES,
  HostRuntimeError,
  MAX_HOST_RUNTIME_BODY_BYTES,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type AcpEngineServiceLike,
  type AcpSessionViewLike,
  type DshAgentLike,
  type DshCommandDescriptorLike,
  type DshCommandExecutionLike,
  type DshHostContextLike,
  type DshModelSelectionLike,
  type DshSessionCreateRequestLike,
  type DshSessionPromptRequestLike,
  type DshSessionSelectModelRequestLike,
  type DshSubagentPromptRequestLike,
} from '../src/host-runtime.ts'

interface FakeDshHarness {
  readonly ctx: DshHostContextLike
  readonly executedLines: Array<{ readonly sessionId: string; readonly line: string }>
  readonly prompts: DshSessionPromptRequestLike[]
  readonly presetBySession: Map<string, string>
  readonly supportedPresets: Set<string>
  compactBehavior: 'success' | 'error' | 'unmatched'
}

function createFakeDshHarness(opts?: {
  readonly supportedPresets?: readonly string[]
  readonly commands?: readonly DshCommandDescriptorLike[]
  readonly coldSessions?: Readonly<Record<string, DshAgentLike>>
  readonly throwOnUndefinedList?: boolean
}): FakeDshHarness {
  const executedLines: Array<{ readonly sessionId: string; readonly line: string }> = []
  const prompts: DshSessionPromptRequestLike[] = []
  const presetBySession = new Map<string, string>([['dsh-1', 'workspace-write']])
  const supportedPresets = new Set(
    opts?.supportedPresets ?? ['plan', 'default', 'auto-edit', 'full-access'],
  )

  const liveAgents = new Map<string, DshAgentLike>([
    ['dsh-1', { id: 'dsh-1', session: { id: 'dsh-1' } }],
  ])
  const coldSessions = new Map<string, DshAgentLike>(Object.entries(opts?.coldSessions ?? {}))

  const descriptors: readonly DshCommandDescriptorLike[] = opts?.commands ?? [
    { name: 'plan', description: 'DSH native plan (should be shadowed)' },
    { name: 'permission', description: 'DSH native permission (should be shadowed)', input: { hint: '<preset>' } },
    { name: 'compact', description: 'DSH native compact (should be shadowed)' },
    { name: 'goal', description: 'Set a session goal', input: { hint: '<goal>' } },
    { name: 'feedback', description: 'Send product feedback', input: { hint: '<text>', attachments: true } },
  ]

  const harness: FakeDshHarness = {
    executedLines,
    prompts,
    presetBySession,
    supportedPresets,
    compactBehavior: 'success',
    ctx: {
      agents: {
        get: (sessionId) => liveAgents.get(sessionId),
        list: () => [...liveAgents.values()],
      },
      sessionController: {
        resolveAgent: async (sessionId) => {
          const live = liveAgents.get(sessionId)
          if (live) return { agent: live }
          const cold = coldSessions.get(sessionId)
          if (cold) {
            liveAgents.set(sessionId, cold)
            return { agent: cold }
          }
          return {
            error: {
              code: 'session/not-found',
              message: `session "${sessionId}" not found`,
            },
          }
        },
        prompt: async (request) => {
          prompts.push(request)
          return { accepted: true }
        },
      },
      permissionPresets: {
        current: (session) => {
          const sid = (session as { readonly id?: string })?.id
          return sid ? presetBySession.get(sid) : undefined
        },
      },
      commands: {
        list: (agent) => {
          if (agent === undefined && opts?.throwOnUndefinedList) {
            throw new Error('undefined agent not supported')
          }
          return descriptors
        },
        execute: async (agent, line): Promise<DshCommandExecutionLike | undefined> => {
          const sid = agent.id ?? 'unknown'
          executedLines.push({ sessionId: sid, line })

          if (line.startsWith('/permission ')) {
            const preset = line.slice('/permission '.length).trim()
            if (supportedPresets.has(preset)) {
              presetBySession.set(sid, preset)
              return { commandId: 'cmd-perm', result: { kind: 'success', text: `preset ${preset}` } }
            }
            return { commandId: 'cmd-perm', result: { kind: 'error', text: `unknown preset "${preset}"` } }
          }

          if (line === '/compact' || line.startsWith('/compact ')) {
            if (harness.compactBehavior === 'unmatched') return undefined
            if (harness.compactBehavior === 'error') {
              return { commandId: 'cmd-compact', result: { kind: 'error', text: 'Nothing to compact yet' } }
            }
            return { commandId: 'cmd-compact', result: { kind: 'success', text: 'Compacted 12 messages' } }
          }

          if (line === '/goal' || line.startsWith('/goal ')) {
            return { commandId: 'cmd-goal', result: { kind: 'success', text: `Goal updated: ${line.slice(5).trim()}` } }
          }

          if (line === '/feedback' || line.startsWith('/feedback ')) {
            return { commandId: 'cmd-feedback', result: { kind: 'success', text: 'Feedback sent' } }
          }

          return undefined
        },
      },
    },
  }

  return harness
}

interface FakeAcpHarness {
  readonly service: AcpEngineServiceLike
  readonly sessions: Map<string, AcpSessionViewLike & { permissionMode: HostPermissionMode }>
  readonly prompts: Array<{ readonly sessionId: string; readonly text: string }>
  readonly permissionCalls: Array<{ readonly sessionId: string; readonly mode: HostPermissionMode }>
}

function createFakeAcpHarness(
  initialSessions: readonly AcpSessionViewLike[] = [],
): FakeAcpHarness {
  const sessions = new Map<string, AcpSessionViewLike & { permissionMode: HostPermissionMode }>()
  for (const s of initialSessions) {
    sessions.set(s.sessionId, { ...s })
  }
  const prompts: Array<{ readonly sessionId: string; readonly text: string }> = []
  const permissionCalls: Array<{ readonly sessionId: string; readonly mode: HostPermissionMode }> = []

  const service: AcpEngineServiceLike = {
    hasSession: (sessionId) => sessions.has(sessionId),
    getSessionSummary: (sessionId) => sessions.get(sessionId),
    listSessions: () => [...sessions.values()],
    setPermissionMode: async (sessionId, mode) => {
      const target = sessions.get(sessionId)
      if (!target) {
        const err = new Error(`Unknown ACP session: ${sessionId}`) as Error & { code: number }
        err.code = -32002
        throw err
      }
      target.permissionMode = mode
      permissionCalls.push({ sessionId, mode })
      return target
    },
    startPromptAsync: (params) => {
      if (!sessions.has(params.sessionId)) {
        const err = new Error(`Unknown ACP session: ${params.sessionId}`) as Error & { code: number }
        err.code = -32002
        throw err
      }
      prompts.push({ sessionId: params.sessionId, text: params.text })
      return { accepted: true }
    },
  }

  return { service, sessions, prompts, permissionCalls }
}

function createHostRuntimeFixture() {
  const dsh = createFakeDshHarness({
    coldSessions: {
      'dsh-cold': { id: 'dsh-cold', session: { id: 'dsh-cold' } },
    },
  })
  dsh.presetBySession.set('dsh-cold', 'read-only')

  const acp = createFakeAcpHarness([
    {
      sessionId: 'acp-claude-1',
      driverId: 'claude',
      lastActivityMs: 2000,
      archived: false,
      permissionMode: 'default',
      availableCommands: [
        { name: '/plan', description: 'Claude native plan (should be shadowed)' },
        { name: 'permission', description: 'Claude native permission (should be shadowed)' },
        { name: 'compact', description: 'Claude native compact (should be shadowed)' },
        { name: 'review:pr', description: 'Review pull request changes', inputHint: '[pr-number]' },
        { name: 'skill:audit', description: 'Run security audit skill', category: 'skill' },
      ],
    },
    {
      sessionId: 'acp-codex-1',
      driverId: 'codex',
      lastActivityMs: 1000,
      archived: false,
      permissionMode: 'auto-edit',
      availableCommands: [
        { name: '/init', description: 'Initialize project instructions' },
      ],
    },
    {
      sessionId: 'acp-claude-old',
      driverId: 'claude',
      lastActivityMs: 500,
      archived: false,
      permissionMode: 'plan',
      availableCommands: [{ name: 'legacy-cmd', description: 'Older session command' }],
    },
  ])

  let idSeq = 0
  const hostRuntime = new MetisHostRuntime([
    createAcpEngineRuntime(acp.service),
    createDshEngineRuntime(dsh.ctx, { idGenerator: () => `req-${++idSeq}` }),
  ])

  return { dsh, acp, hostRuntime }
}

test('listCommands puts Metis platform commands first, shadows plan/permission/compact, and passes through engine & skill commands', async () => {
  const { hostRuntime } = createHostRuntimeFixture()

  const dshCommands = await hostRuntime.listCommands({ sessionId: 'dsh-1' })
  assert.deepEqual(
    dshCommands.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'goal', 'feedback'],
  )
  assert.equal(dshCommands[0]?.source, 'metis')
  assert.equal(dshCommands[1]?.source, 'metis')
  assert.equal(dshCommands[2]?.source, 'metis')
  assert.equal(dshCommands[3]?.source, 'metis')
  assert.equal(dshCommands[4]?.source, 'metis')
  assert.deepEqual(dshCommands[5]?.aliases, ['目标'])
  assert.equal(dshCommands[5]?.source, 'engine')
  assert.equal(dshCommands[5]?.executionKind, 'action')
  assert.equal(dshCommands[5]?.inputHint, '<goal>')
  assert.deepEqual(dshCommands[6]?.aliases, ['反馈'])
  assert.equal(dshCommands[6]?.acceptsAttachments, true)

  const acpCommands = await hostRuntime.listCommands({ sessionId: 'acp-claude-1' })
  assert.deepEqual(
    acpCommands.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'review:pr', 'skill:audit'],
  )
  assert.equal(acpCommands[5]?.source, 'engine')
  assert.equal(acpCommands[5]?.executionKind, 'prompt')
  assert.equal(acpCommands[5]?.inputHint, '[pr-number]')
  assert.equal(acpCommands[6]?.source, 'skill')
  assert.equal(acpCommands[6]?.executionKind, 'prompt')
})

test('listCommands supports draft mode for ACP provider and DSH provider', async () => {
  const { hostRuntime } = createHostRuntimeFixture()

  const acpDraft = await hostRuntime.listCommands({ provider: 'acp:claude' })
  assert.deepEqual(
    acpDraft.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'review:pr', 'skill:audit'],
  )

  const acpUnknownDriver = await hostRuntime.listCommands({ provider: 'acp:unknown-driver' })
  assert.deepEqual(
    acpUnknownDriver.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model'],
  )

  const dshDraft = await hostRuntime.listCommands({ provider: 'dsh' })
  assert.deepEqual(
    dshDraft.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'goal', 'feedback'],
  )

  // Verify fallback when ctx.commands.list(undefined) throws
  const fallbackDsh = createFakeDshHarness({ throwOnUndefinedList: true })
  const fallbackRuntime = new MetisHostRuntime([createDshEngineRuntime(fallbackDsh.ctx)])
  const fallbackCommands = await fallbackRuntime.listCommands({ provider: 'dsh' })
  assert.deepEqual(
    fallbackCommands.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'goal', 'feedback'],
  )
})

test('platform /plan handles no-arg, off/退出, and prompt dispatch on both DSH and ACP', async () => {
  const { dsh, acp, hostRuntime } = createHostRuntimeFixture()

  // DSH: /plan (no args)
  const dshEnter = await hostRuntime.executeCommand({ sessionId: 'dsh-1', line: '/plan' })
  assert.equal(dshEnter.outcome, 'executed')
  assert.equal(dshEnter.commandName, 'plan')
  assert.deepEqual(dshEnter.statePatch, { permissionMode: 'plan' })
  assert.equal(dsh.presetBySession.get('dsh-1'), 'plan')

  // DSH: /plan off
  const dshExit = await hostRuntime.executeCommand({ sessionId: 'dsh-1', line: '/plan off' })
  assert.equal(dshExit.outcome, 'executed')
  assert.deepEqual(dshExit.statePatch, { permissionMode: 'default' })
  assert.equal(dsh.presetBySession.get('dsh-1'), 'default')

  // DSH: /计划 <multiline prompt>
  const dshPrompt = await hostRuntime.executeCommand({
    sessionId: 'dsh-1',
    line: '/计划 第一步分析\n第二步实现',
  })
  assert.equal(dshPrompt.outcome, 'dispatched')
  assert.equal(dshPrompt.commandName, 'plan')
  assert.deepEqual(dshPrompt.statePatch, { permissionMode: 'plan' })
  assert.equal(dsh.presetBySession.get('dsh-1'), 'plan')
  assert.equal(dsh.prompts.length, 1)
  assert.deepEqual(dsh.prompts[0], {
    requestId: 'req-1',
    sessionId: 'dsh-1',
    mode: 'queue',
    content: [{ type: 'text', text: '第一步分析\n第二步实现' }],
  })

  // ACP: /plan <prompt>
  const acpPrompt = await hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/plan design migration strategy',
  })
  assert.equal(acpPrompt.outcome, 'dispatched')
  assert.deepEqual(acpPrompt.statePatch, { permissionMode: 'plan' })
  assert.equal(acp.sessions.get('acp-claude-1')?.permissionMode, 'plan')
  assert.deepEqual(acp.prompts, [
    { sessionId: 'acp-claude-1', text: 'design migration strategy' },
  ])

  // ACP: /plan 退出
  const acpExit = await hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/plan 退出',
  })
  assert.equal(acpExit.outcome, 'executed')
  assert.deepEqual(acpExit.statePatch, { permissionMode: 'default' })
  assert.equal(acp.sessions.get('acp-claude-1')?.permissionMode, 'default')
})

test('platform /permission queries current mode, accepts canonical & Chinese aliases, and rejects invalid values', async () => {
  const { dsh, acp, hostRuntime } = createHostRuntimeFixture()

  // Query DSH current mode (workspace-write -> default)
  const dshQuery = await hostRuntime.executeCommand({ sessionId: 'dsh-1', line: '/permission' })
  assert.equal(dshQuery.outcome, 'executed')
  assert.equal(dshQuery.commandName, 'permission')
  assert.match(dshQuery.message ?? '', /default/)
  assert.equal(dshQuery.statePatch, undefined)

  // Query cold DSH session (read-only -> plan)
  const coldQuery = await hostRuntime.executeCommand({ sessionId: 'dsh-cold', line: '/权限' })
  assert.equal(coldQuery.outcome, 'executed')
  assert.match(coldQuery.message ?? '', /plan/)

  // Switch via Chinese aliases on ACP
  const cases: ReadonlyArray<readonly [string, HostPermissionMode]> = [
    ['/权限 只读', 'plan'],
    ['/permission 默认', 'default'],
    ['/mode 自动编辑', 'auto-edit'],
    ['/permission 完全访问', 'full-access'],
  ]
  for (const [line, expected] of cases) {
    const res = await hostRuntime.executeCommand({ sessionId: 'acp-claude-1', line })
    assert.equal(res.outcome, 'executed')
    assert.equal(res.commandName, 'permission')
    assert.deepEqual(res.statePatch, { permissionMode: expected })
    assert.equal(acp.sessions.get('acp-claude-1')?.permissionMode, expected)
  }

  // Invalid mode returns error without mutating
  const prevCalls = acp.permissionCalls.length
  const invalid = await hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/permission super-yolo',
  })
  assert.equal(invalid.outcome, 'error')
  assert.equal(invalid.commandName, 'permission')
  assert.match(invalid.message ?? '', /plan \| default \| auto-edit \| full-access/)
  assert.equal(acp.permissionCalls.length, prevCalls)

  // Ensure DSH switch also works via /permission
  const dshSwitch = await hostRuntime.executeCommand({
    sessionId: 'dsh-1',
    line: '/permission auto-edit',
  })
  assert.equal(dshSwitch.outcome, 'executed')
  assert.deepEqual(dshSwitch.statePatch, { permissionMode: 'auto-edit' })
  assert.equal(dsh.presetBySession.get('dsh-1'), 'auto-edit')
})

test('platform /compact delegates on DSH, dispatches when supported on ACP, and reports unsupported on ACP without compact', async () => {
  const { dsh, acp, hostRuntime } = createHostRuntimeFixture()

  // DSH success
  dsh.compactBehavior = 'success'
  const dshOk = await hostRuntime.executeCommand({ sessionId: 'dsh-1', line: '/压缩' })
  assert.equal(dshOk.outcome, 'executed')
  assert.equal(dshOk.commandName, 'compact')
  assert.equal(dshOk.message, 'Compacted 12 messages')

  // DSH error
  dsh.compactBehavior = 'error'
  const dshErr = await hostRuntime.executeCommand({ sessionId: 'dsh-1', line: '/compact keep summary' })
  assert.equal(dshErr.outcome, 'error')
  assert.equal(dshErr.commandName, 'compact')
  assert.equal(dshErr.message, 'Nothing to compact yet')

  // DSH unmatched -> unsupported error
  dsh.compactBehavior = 'unmatched'
  const dshUnsupported = await hostRuntime.executeCommand({ sessionId: 'dsh-1', line: '/compact' })
  assert.equal(dshUnsupported.outcome, 'error')
  assert.equal(dshUnsupported.commandName, 'compact')
  assert.match(dshUnsupported.message ?? '', /暂不支持 \/compact/)

  // ACP session WITH compact -> dispatched
  const acpSupported = await hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/compact focus on tests',
  })
  assert.equal(acpSupported.outcome, 'dispatched')
  assert.equal(acpSupported.commandName, 'compact')
  assert.deepEqual(acp.prompts, [
    { sessionId: 'acp-claude-1', text: '/compact focus on tests' },
  ])

  // ACP session WITHOUT compact -> explicit error, does NOT call startPromptAsync
  const promptCountBefore = acp.prompts.length
  const acpUnsupported = await hostRuntime.executeCommand({
    sessionId: 'acp-codex-1',
    line: '/compact',
  })
  assert.equal(acpUnsupported.outcome, 'error')
  assert.equal(acpUnsupported.commandName, 'compact')
  assert.match(acpUnsupported.message ?? '', /暂不支持 \/compact/)
  assert.equal(acp.prompts.length, promptCountBefore)
})

test('native commands pass through (including DSH aliases) and unmatched commands never dispatch prompts', async () => {
  const { dsh, acp, hostRuntime } = createHostRuntimeFixture()

  // DSH Chinese alias /目标 -> /goal
  const dshGoal = await hostRuntime.executeCommand({
    sessionId: 'dsh-1',
    line: '/目标 完成 Phase 1 聚合',
  })
  assert.equal(dshGoal.outcome, 'executed')
  assert.equal(dshGoal.commandName, 'goal')
  assert.equal(dshGoal.message, 'Goal updated: 完成 Phase 1 聚合')

  // ACP native command /review:pr
  const acpReview = await hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/review:pr 42',
  })
  assert.equal(acpReview.outcome, 'dispatched')
  assert.equal(acpReview.commandName, 'review:pr')
  assert.equal(acpReview.message, '已派发命令 /review:pr')
  assert.deepEqual(acp.prompts, [{ sessionId: 'acp-claude-1', text: '/review:pr 42' }])

  // Unmatched command on DSH -> unmatched + friendly hint, zero prompt calls
  const dshPromptsBefore = dsh.prompts.length
  const dshUnknown = await hostRuntime.executeCommand({
    sessionId: 'dsh-1',
    line: '/does-not-exist foo',
  })
  assert.equal(dshUnknown.outcome, 'unmatched')
  assert.equal(dshUnknown.message, '未找到命令 /does-not-exist，可输入 / 查看当前会话可用命令')
  assert.equal(dsh.prompts.length, dshPromptsBefore)

  // Unmatched command on ACP -> unmatched + friendly hint, zero prompt calls
  const acpPromptsBefore = acp.prompts.length
  const acpUnknown = await hostRuntime.executeCommand({
    sessionId: 'acp-codex-1',
    line: '/review:pr',
  })
  assert.equal(acpUnknown.outcome, 'unmatched')
  assert.equal(acpUnknown.message, '未找到命令 /review:pr，可输入 / 查看当前会话可用命令')
  assert.equal(acp.prompts.length, acpPromptsBefore)

  // Invalid slash syntax (plain text / path) -> unmatched, never sends prompt
  const nonCmd = await hostRuntime.executeCommand({
    sessionId: 'dsh-1',
    line: '/usr/local/bin/node',
  })
  assert.equal(nonCmd.outcome, 'unmatched')
  assert.equal(dsh.prompts.length, dshPromptsBefore)
})

test('setPermissionMode routes to DSH (with legacy preset fallback) or ACP based on sessionId', async () => {
  // DSH deployment using legacy preset names (read-only / workspace-write / danger-full-access)
  const legacyDsh = createFakeDshHarness({
    supportedPresets: ['read-only', 'workspace-write', 'danger-full-access'],
  })
  const acp = createFakeAcpHarness([
    {
      sessionId: 'acp-1',
      driverId: 'claude',
      lastActivityMs: 1000,
      permissionMode: 'default',
      availableCommands: [],
    },
  ])
  const hostRuntime = new MetisHostRuntime([
    createAcpEngineRuntime(acp.service),
    createDshEngineRuntime(legacyDsh.ctx),
  ])

  const dshPlan = await hostRuntime.setPermissionMode({ sessionId: 'dsh-1', mode: 'plan' })
  assert.deepEqual(dshPlan, { ok: true, sessionId: 'dsh-1', mode: 'plan' })
  assert.equal(legacyDsh.presetBySession.get('dsh-1'), 'read-only')

  const dshDefault = await hostRuntime.setPermissionMode({ sessionId: 'dsh-1', mode: 'default' })
  assert.deepEqual(dshDefault, { ok: true, sessionId: 'dsh-1', mode: 'default' })
  assert.equal(legacyDsh.presetBySession.get('dsh-1'), 'workspace-write')

  const dshFull = await hostRuntime.setPermissionMode({ sessionId: 'dsh-1', mode: 'full-access' })
  assert.deepEqual(dshFull, { ok: true, sessionId: 'dsh-1', mode: 'full-access' })
  assert.equal(legacyDsh.presetBySession.get('dsh-1'), 'danger-full-access')

  const acpAuto = await hostRuntime.setPermissionMode({ sessionId: 'acp-1', mode: 'auto-edit' })
  assert.deepEqual(acpAuto, { ok: true, sessionId: 'acp-1', mode: 'auto-edit' })
  assert.equal(acp.sessions.get('acp-1')?.permissionMode, 'auto-edit')

  // Missing DSH session throws 404 HostRuntimeError
  await assert.rejects(
    () => hostRuntime.setPermissionMode({ sessionId: 'dsh-missing', mode: 'plan' }),
    (err: unknown) => err instanceof HostRuntimeError && err.status === 404 && err.code === 'SESSION_NOT_FOUND',
  )
})

test('createHostRuntimeFetchHandler handles GET commands, POST execute, POST permission-mode, validation, and errors', async () => {
  const { hostRuntime } = createHostRuntimeFixture()
  const handler = createHostRuntimeFetchHandler(hostRuntime)

  // GET /api/metis/commands?provider=acp:claude
  const listRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commands}?provider=acp:claude`),
  )
  assert.equal(listRes.status, 200)
  const listJson = (await listRes.json()) as SlashCommandListResponse
  assert.deepEqual(
    listJson.commands.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'review:pr', 'skill:audit'],
  )

  // POST /api/metis/commands/execute (valid)
  const execRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-claude-1', line: '/plan' }),
    }),
  )
  assert.equal(execRes.status, 200)
  const execJson = (await execRes.json()) as SlashCommandExecuteResult
  assert.equal(execJson.outcome, 'executed')
  assert.deepEqual(execJson.statePatch, { permissionMode: 'plan' })

  // POST /api/metis/commands/execute (missing fields -> 400)
  const execBad = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-1' }),
    }),
  )
  assert.equal(execBad.status, 400)
  const execBadJson = (await execBad.json()) as { ok: boolean; code: string }
  assert.equal(execBadJson.ok, false)
  assert.equal(execBadJson.code, 'BAD_REQUEST')

  // POST /api/metis/commands/execute (invalid JSON -> 400)
  const execInvalidJson = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    }),
  )
  assert.equal(execInvalidJson.status, 400)

  // POST /api/metis/commands/execute (unknown session -> 404)
  const execNotFound = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-nonexistent', line: '/plan' }),
    }),
  )
  assert.equal(execNotFound.status, 404)
  const execNotFoundJson = (await execNotFound.json()) as { ok: boolean; code: string }
  assert.equal(execNotFoundJson.ok, false)
  assert.equal(execNotFoundJson.code, 'SESSION_NOT_FOUND')

  // POST /api/metis/sessions/permission-mode (valid)
  const modeRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermissionMode}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-1', mode: 'full-access' }),
    }),
  )
  assert.equal(modeRes.status, 200)
  assert.deepEqual(await modeRes.json(), {
    ok: true,
    sessionId: 'dsh-1',
    mode: 'full-access',
  })

  // POST /api/metis/sessions/permission-mode (invalid mode -> 400)
  const modeBad = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermissionMode}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-1', mode: 'bogus' }),
    }),
  )
  assert.equal(modeBad.status, 400)
  const modeBadJson = (await modeBad.json()) as { ok: boolean; code: string }
  assert.equal(modeBadJson.ok, false)
  assert.equal(modeBadJson.code, 'BAD_REQUEST')

  // POST /api/metis/sessions/permission-mode (unknown ACP session -> 404)
  const modeMissing = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermissionMode}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-missing', mode: 'plan' }),
    }),
  )
  assert.equal(modeMissing.status, 404)
  const modeMissingJson = (await modeMissing.json()) as { ok: boolean; code: string }
  assert.equal(modeMissingJson.ok, false)
  assert.equal(modeMissingJson.code, 'SESSION_NOT_FOUND')

  // Unknown path -> 404
  const unknownRoute = await handler(new Request('http://127.0.0.1/api/metis/unknown'))
  assert.equal(unknownRoute.status, 404)
})

test('listCommands stays passive on cold DSH sessions without waking sessionController.resolveAgent', async () => {
  let resolveAgentCalls = 0
  const dsh = createFakeDshHarness({
    coldSessions: {
      'dsh-cold-passive': { id: 'dsh-cold-passive', session: { id: 'dsh-cold-passive' } },
    },
  })
  const origResolve = dsh.ctx.sessionController!.resolveAgent!
  const passiveCtx: DshHostContextLike = {
    ...dsh.ctx,
    sessionController: {
      ...dsh.ctx.sessionController,
      resolveAgent: async (sid) => {
        resolveAgentCalls += 1
        return origResolve(sid)
      },
    },
  }
  const hostRuntime = new MetisHostRuntime([createDshEngineRuntime(passiveCtx)])

  const cmds = await hostRuntime.listCommands({ sessionId: 'dsh-cold-passive' })
  assert.equal(resolveAgentCalls, 0)
  assert.ok(cmds.some((c) => c.name === 'goal'))
})

test('ACP subagent & archived guards, canonical command dispatch, and HTTP payload size limit', async () => {
  const acp = createFakeAcpHarness([
    {
      sessionId: 'acp-sub-1',
      driverId: 'claude',
      lastActivityMs: 2000,
      archived: false,
      origin: 'subagent',
      subagentMode: 'one-shot',
      permissionMode: 'default',
      availableCommands: [{ name: 'review:pr', description: 'Review PR' }],
    },
    {
      sessionId: 'acp-arch-1',
      driverId: 'claude',
      lastActivityMs: 1500,
      archived: true,
      permissionMode: 'default',
      availableCommands: [{ name: 'review:pr', description: 'Review PR' }],
    },
    {
      sessionId: 'acp-live-1',
      driverId: 'claude',
      lastActivityMs: 3000,
      archived: false,
      permissionMode: 'default',
      availableCommands: [{ name: 'review:pr', description: 'Review PR' }],
    },
  ])
  const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acp.service)])
  const handler = createHostRuntimeFetchHandler(hostRuntime)

  // Subagent cannot change permission mode or execute /plan or native commands
  const subPermRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermissionMode}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-sub-1', mode: 'full-access' }),
    }),
  )
  assert.equal(subPermRes.status, 400)
  assert.equal(((await subPermRes.json()) as { code: string }).code, 'SUBAGENT_READ_ONLY')
  assert.equal(acp.sessions.get('acp-sub-1')?.permissionMode, 'default')

  const subCmdRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-sub-1', line: '/review:pr 7' }),
    }),
  )
  assert.equal(subCmdRes.status, 400)
  assert.equal(((await subCmdRes.json()) as { code: string }).code, 'SUBAGENT_READ_ONLY')
  assert.equal(acp.prompts.length, 0)

  // Archived ACP session rejects native slash command with 409 SESSION_ARCHIVED
  const archCmdRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-arch-1', line: '/review:pr 7' }),
    }),
  )
  assert.equal(archCmdRes.status, 409)
  assert.equal(((await archCmdRes.json()) as { code: string }).code, 'SESSION_ARCHIVED')
  assert.equal(acp.prompts.length, 0)

  // Uppercase + leading whitespace native command is canonicalized to driver's command name
  const liveCmd = await hostRuntime.executeCommand({
    sessionId: 'acp-live-1',
    line: '  /Review:PR --strict\nline2',
  })
  assert.equal(liveCmd.outcome, 'dispatched')
  assert.deepEqual(acp.prompts, [
    { sessionId: 'acp-live-1', text: '/review:pr --strict\nline2' },
  ])

  // Oversized JSON payload returns 413 PAYLOAD_TOO_LARGE
  const oversized = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-live-1',
        line: `/plan ${'x'.repeat(MAX_HOST_RUNTIME_BODY_BYTES + 64)}`,
      }),
    }),
  )
  assert.equal(oversized.status, 413)
  assert.equal(((await oversized.json()) as { code: string }).code, 'PAYLOAD_TOO_LARGE')
})


// ---------------------------------------------------------------------------
// Phase 2 Tests: Engines, Sessions Lifecycle, Config, /status, /model, HTTP
// ---------------------------------------------------------------------------

function createPhase2Fixture() {
  const createdDshRequests: DshSessionCreateRequestLike[] = []
  const dshPrompts: DshSessionPromptRequestLike[] = []
  const dshSubagentPrompts: DshSubagentPromptRequestLike[] = []
  const dshCancelled: string[] = []
  const dshSubagentCancelled: string[] = []
  const dshModelSelections: DshSessionSelectModelRequestLike[] = []
  const dshArchived = new Set<string>(['dsh-archived'])
  let dshResolveCalls = 0
  let nextDshSeq = 10

  const dshModelBySession = new Map<string, DshModelSelectionLike>([
    ['dsh-live', { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' }],
  ])
  const dshPresetBySession = new Map<string, string>([['dsh-live', 'default']])

  const liveAgents = new Map<string, DshAgentLike>([
    [
      'dsh-live',
      {
        id: 'dsh-live',
        status: 'idle',
        session: { id: 'dsh-live', header: { cwd: '/repo/dsh', createdAt: 100 } },
        model: {
          current: () => dshModelBySession.get('dsh-live'),
        },
      },
    ],
  ])

  const dshCtx: DshHostContextLike = {
    agents: {
      get: (id) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    },
    agentDefaultModel: {
      currentSelection: () => ({
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: 'high',
      }),
    },
    permissionPresets: {
      current: (session) => {
        const sid = (session as { readonly id?: string })?.id
        return sid ? dshPresetBySession.get(sid) : undefined
      },
    },
    commands: {
      list: () => [
        { name: 'status', description: 'DSH native status (should be shadowed)' },
        { name: 'model', description: 'DSH native model (should be shadowed)' },
        { name: 'goal', description: 'Set goal' },
      ],
      execute: async (agent, line) => {
        if (line.startsWith('/permission ')) {
          const preset = line.slice('/permission '.length).trim()
          dshPresetBySession.set(agent.id ?? 'unknown', preset)
          return { commandId: 'cmd-p', result: { kind: 'success', text: `preset ${preset}` } }
        }
        return undefined
      },
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        dshResolveCalls += 1
        const live = liveAgents.get(sessionId)
        if (live) return { agent: live }
        return { error: { code: 'session/not-found', message: `not found: ${sessionId}` } }
      },
      list: async () => ({
        items: [
          {
            sessionId: 'dsh-live',
            updatedAt: 5000,
            running: false,
            cwd: '/repo/dsh',
            projections: {
              kind: 'sequenced',
              asOfSeq: 12,
              values: { title: 'Live DSH' },
            },
          },
          {
            sessionId: 'dsh-cold',
            updatedAt: 3000,
            running: false,
            cwd: '/repo/cold',
            projections: {
              kind: 'cached',
              asOfSeq: 5,
              values: {
                title: 'Cold DSH',
                permission: 'read-only',
                modelSelection: {
                  lastUsed: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'low' },
                  next: null,
                },
              },
            },
          },
          {
            sessionId: 'dsh-archived',
            updatedAt: 1000,
            running: false,
            cwd: '/repo/archived',
          },
          {
            sessionId: 'dsh-sub',
            updatedAt: 4000,
            running: true,
            origin: 'subagent',
            parentSessionId: 'dsh-live',
            cwd: '/repo/dsh',
          },
        ],
      }),
      create: async (req) => {
        createdDshRequests.push(req)
        const sid = req.sessionId ?? `dsh-new-${++nextDshSeq}`
        liveAgents.set(sid, {
          id: sid,
          status: 'idle',
          session: { id: sid, header: { cwd: req.cwd ?? '/repo/ws', createdAt: 9000 } },
          model: { current: () => dshModelBySession.get(sid) },
        })
        return { sessionId: sid, ...(req.agentPreset ? { agentPreset: req.agentPreset } : {}) }
      },
      selectModel: async (req) => {
        dshModelSelections.push(req)
        const sel: DshModelSelectionLike = {
          provider: req.provider,
          model: req.model,
          ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        }
        dshModelBySession.set(req.sessionId, sel)
        return { selected: sel }
      },
      prompt: async (req) => {
        dshPrompts.push(req)
        return { accepted: true }
      },
      cancel: (req) => {
        dshCancelled.push(req.sessionId)
        return { accepted: true }
      },
    },
    workspaceController: {
      archiveSession: async ({ sessionId }) => {
        if (sessionId === 'dsh-busy') {
          const err = new Error('Session has active work') as Error & { code: string }
          err.code = 'workspace/session-active'
          throw err
        }
        dshArchived.add(sessionId)
        return { archivedSessionIds: [...dshArchived] }
      },
      unarchiveSession: async ({ sessionId }) => {
        dshArchived.delete(sessionId)
        return { archivedSessionIds: [...dshArchived] }
      },
    },
    workspaceRegistry: {
      get archivedSessionIds() {
        return [...dshArchived]
      },
    },
    subagents: {
      prompt: async (req) => {
        dshSubagentPrompts.push(req)
        return { messageId: 'sub-msg-1' }
      },
      interruptByUser: (childSessionId) => {
        dshSubagentCancelled.push(childSessionId)
        return { accepted: true }
      },
    },
  }

  // Mutable ACP store
  const acpSessions = new Map<
    string,
    AcpSessionViewLike & {
      permissionMode: HostPermissionMode
      archived: boolean
      model?: string
      thoughtLevel?: string
    }
  >([
    [
      'acp-claude-1',
      {
        sessionId: 'acp-claude-1',
        driverId: 'claude',
        cwd: '/repo/acp',
        title: 'Claude Session',
        state: 'idle',
        createdAtMs: 500,
        lastActivityMs: 6000,
        archived: false,
        model: 'claude-sonnet-4',
        thoughtLevel: 'medium',
        permissionMode: 'default',
        configOptions: [
          { id: 'model', category: 'model' },
          { id: 'thought_level', category: 'thought' },
        ],
        availableCommands: [
          { name: 'status', description: 'ACP native status (should be shadowed)' },
          { name: 'model', description: 'ACP native model (should be shadowed)' },
          { name: 'review:pr', description: 'Review PR' },
        ],
      },
    ],
    [
      'acp-sub-oneshot',
      {
        sessionId: 'acp-sub-oneshot',
        driverId: 'claude',
        cwd: '/repo/acp',
        state: 'idle',
        lastActivityMs: 2500,
        archived: false,
        origin: 'subagent',
        parentSessionId: 'acp-claude-1',
        subagentMode: 'one-shot',
        permissionMode: 'default',
        availableCommands: [],
      },
    ],
    [
      'acp-arch-1',
      {
        sessionId: 'acp-arch-1',
        driverId: 'claude',
        cwd: '/repo/acp',
        state: 'idle',
        lastActivityMs: 1500,
        archived: true,
        permissionMode: 'default',
        availableCommands: [],
      },
    ],
  ])

  const acpConfigCalls: Array<{ readonly sessionId: string; readonly configId: string; readonly value: string }> = []
  const acpPromptCalls: Array<{
    readonly sessionId: string
    readonly text: string
    readonly blocks?: readonly unknown[]
  }> = []
  const acpCancelCalls: string[] = []
  const acpArchiveCalls: Array<{ readonly sessionId: string; readonly force?: boolean }> = []
  const acpRestoreCalls: string[] = []
  const acpDeleteCalls: Array<{ readonly sessionId: string; readonly force?: boolean }> = []
  let acpSeq = 0

  const acpService: AcpEngineServiceLike = {
    listEngines: async () => [
      { id: 'claude', displayName: 'Claude Code', enabled: true, status: 'ready' },
      { id: 'codex', displayName: 'Codex CLI', enabled: false, status: 'installed' },
    ],
    hasSession: (id) => acpSessions.has(id),
    getSessionSummary: (id) => acpSessions.get(id),
    listSessions: () => [...acpSessions.values()],
    createSession: async ({ driverId, cwd }) => {
      const sid = `acp-${driverId}-new-${++acpSeq}`
      const created = {
        sessionId: sid,
        driverId,
        cwd,
        state: 'idle',
        createdAtMs: 7000,
        lastActivityMs: 7000,
        archived: false,
        permissionMode: 'default' as HostPermissionMode,
        configOptions: [
          { id: 'model', category: 'model' },
          { id: 'thought_level', category: 'thought' },
        ],
        availableCommands: [],
      }
      acpSessions.set(sid, created)
      return created
    },
    setPermissionMode: async (sessionId, mode) => {
      const s = acpSessions.get(sessionId)
      if (!s) throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `not found: ${sessionId}`)
      s.permissionMode = mode
      return s
    },
    setConfigOption: async ({ sessionId, configId, value }) => {
      const s = acpSessions.get(sessionId)
      if (!s) throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `not found: ${sessionId}`)
      acpConfigCalls.push({ sessionId, configId, value })
      if (configId === 'model') s.model = value
      if (configId === 'thought_level' || configId === 'reasoning_effort') s.thoughtLevel = value
      return []
    },
    startPromptAsync: ({ sessionId, text, blocks }) => {
      acpPromptCalls.push({
        sessionId,
        text,
        ...(blocks !== undefined ? { blocks } : {}),
      })
      return { accepted: true }
    },
    cancelSession: (sessionId) => {
      acpCancelCalls.push(sessionId)
    },
    archiveSession: async (sessionId, opts) => {
      const s = acpSessions.get(sessionId)
      if (!s) throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `not found: ${sessionId}`)
      s.archived = true
      acpArchiveCalls.push({ sessionId, ...(opts?.force !== undefined ? { force: opts.force } : {}) })
    },
    restoreSession: async (sessionId) => {
      const s = acpSessions.get(sessionId)
      if (!s) throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `not found: ${sessionId}`)
      s.archived = false
      acpRestoreCalls.push(sessionId)
    },
    deleteSession: async (sessionId, opts) => {
      acpSessions.delete(sessionId)
      acpDeleteCalls.push({ sessionId, ...(opts?.force !== undefined ? { force: opts.force } : {}) })
    },
  }

  let reqSeq = 0
  const hostRuntime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dshCtx, { idGenerator: () => `p2-req-${++reqSeq}` }),
  ])
  const handler = createHostRuntimeFetchHandler(hostRuntime)

  return {
    hostRuntime,
    handler,
    dshCtx,
    dshArchived,
    createdDshRequests,
    dshPrompts,
    dshSubagentPrompts,
    dshCancelled,
    dshSubagentCancelled,
    dshModelSelections,
    getDshResolveCalls: () => dshResolveCalls,
    acpSessions,
    acpConfigCalls,
    acpPromptCalls,
    acpCancelCalls,
    acpArchiveCalls,
    acpRestoreCalls,
    acpDeleteCalls,
  }
}

test('Phase 2: listEngines & listSessions aggregate DSH + ACP without waking cold DSH sessions', async () => {
  const fx = createPhase2Fixture()

  const enginesRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.engines}`),
  )
  assert.equal(enginesRes.status, 200)
  const enginesJson = (await enginesRes.json()) as HostEnginesListResponse
  assert.equal(enginesJson.engines.length, 3)

  const dshEngine = enginesJson.engines.find((e) => e.engineId === 'dsh')
  assert.ok(dshEngine)
  assert.equal(dshEngine.available, true)
  assert.deepEqual(dshEngine.capabilities, DSH_RUNTIME_CAPABILITIES)

  const claudeEngine = enginesJson.engines.find((e) => e.engineId === 'acp:claude')
  assert.ok(claudeEngine)
  assert.equal(claudeEngine.available, true)
  assert.deepEqual(claudeEngine.capabilities, ACP_RUNTIME_CAPABILITIES)

  const codexEngine = enginesJson.engines.find((e) => e.engineId === 'acp:codex')
  assert.ok(codexEngine)
  assert.equal(codexEngine.available, false)

  // GET /api/metis/sessions
  const sessionsRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`),
  )
  assert.equal(sessionsRes.status, 200)
  const sessionsJson = (await sessionsRes.json()) as HostSessionsListResponse

  // Sorted by lastActivityMs desc
  assert.deepEqual(
    sessionsJson.sessions.map((s) => s.sessionId),
    [
      'acp-claude-1',
      'dsh-live',
      'dsh-sub',
      'dsh-cold',
      'acp-sub-oneshot',
      'acp-arch-1',
      'dsh-archived',
    ],
  )
  const cold = sessionsJson.sessions.find((s) => s.sessionId === 'dsh-cold')
  assert.equal(cold?.permissionMode, 'plan')
  assert.equal(cold?.model, 'gpt-5')
  assert.equal(cold?.effort, 'low')
  const archived = sessionsJson.sessions.find((s) => s.sessionId === 'dsh-archived')
  assert.equal(archived?.archived, true)
  assert.equal(archived?.state, 'archived')

  // Cold DSH sessions were NEVER woken!
  assert.equal(fx.getDshResolveCalls(), 0)
})

test('Phase 2: createSession supports DSH & ACP with permissionMode, model, and reasoningEffort', async () => {
  const fx = createPhase2Fixture()

  // POST /api/metis/sessions (DSH with workspaceId, model, permissionMode)
  const dshCreateRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'dsh',
        workspaceId: 'ws-1',
        agentPreset: 'coder',
        model: 'deepseek-reasoner',
        reasoningEffort: 'high',
        permissionMode: 'plan',
      }),
    }),
  )
  assert.equal(dshCreateRes.status, 200)
  const dshCreated = (await dshCreateRes.json()) as HostCreateSessionResponse
  assert.equal(dshCreated.ok, true)
  assert.match(dshCreated.sessionId, /^dsh-new-/)
  assert.deepEqual(fx.createdDshRequests[0], { workspaceId: 'ws-1', agentPreset: 'coder' })
  // Provider inferred from agentDefaultModel when provider === 'dsh'
  assert.deepEqual(fx.dshModelSelections[0], {
    sessionId: dshCreated.sessionId,
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })

  // POST /api/metis/sessions (ACP with permissionMode, model, reasoningEffort)
  const acpCreateRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'acp:claude',
        cwd: '/repo/new',
        permissionMode: 'auto-edit',
        model: 'claude-opus-4',
        reasoningEffort: 'max',
      }),
    }),
  )
  assert.equal(acpCreateRes.status, 200)
  const acpCreated = (await acpCreateRes.json()) as HostCreateSessionResponse
  assert.equal(acpCreated.ok, true)
  assert.equal(acpCreated.session?.permissionMode, 'auto-edit')
  assert.equal(acpCreated.session?.model, 'claude-opus-4')
  assert.equal(acpCreated.session?.effort, 'max')
  // Effort resolved through resolveHostConfigOptionId -> thought_level
  assert.deepEqual(fx.acpConfigCalls, [
    { sessionId: acpCreated.sessionId, configId: 'model', value: 'claude-opus-4' },
    { sessionId: acpCreated.sessionId, configId: 'thought_level', value: 'max' },
  ])
})

test('Phase 2: sendPrompt, cancelSession, setConfig, archive, restore, delete across DSH & ACP', async () => {
  const fx = createPhase2Fixture()

  // DSH normal steer prompt
  const dshSteer = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live', text: 'Pivot now', mode: 'steer' }),
    }),
  )
  assert.equal(dshSteer.status, 200)
  const dshSteerJson = (await dshSteer.json()) as HostSessionPromptResponse
  assert.equal(dshSteerJson.accepted, true)
  assert.equal(fx.dshPrompts[0]?.mode, 'steer')

  // DSH continuable subagent prompt -> subagents.prompt
  const dshSubOk = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-sub',
        text: 'Keep going',
        isSubagent: true,
        subagentMode: 'continuable',
      }),
    }),
  )
  assert.equal(dshSubOk.status, 200)
  const dshSubJson = (await dshSubOk.json()) as HostSessionPromptResponse
  assert.equal(dshSubJson.turnId, 'sub-msg-1')
  assert.equal(fx.dshSubagentPrompts[0]?.childSessionId, 'dsh-sub')

  // DSH one-shot subagent prompt -> 400 SUBAGENT_READ_ONLY
  const dshOneShot = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-sub',
        text: 'Nope',
        isSubagent: true,
        subagentMode: 'one-shot',
      }),
    }),
  )
  assert.equal(dshOneShot.status, 400)
  assert.equal(((await dshOneShot.json()) as { code: string }).code, 'SUBAGENT_READ_ONLY')

  // ACP archived & one-shot subagent prompt rejection
  const acpArchPrompt = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-arch-1', text: 'Hi' }),
    }),
  )
  assert.equal(acpArchPrompt.status, 409)
  assert.equal(((await acpArchPrompt.json()) as { code: string }).code, 'SESSION_ARCHIVED')

  const acpSubPrompt = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-sub-oneshot', text: 'Hi' }),
    }),
  )
  assert.equal(acpSubPrompt.status, 400)
  assert.equal(((await acpSubPrompt.json()) as { code: string }).code, 'SUBAGENT_READ_ONLY')

  // Cancel: DSH normal, DSH subagent, ACP
  const cancelDsh = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionCancel}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live' }),
    }),
  )
  assert.equal(cancelDsh.status, 200)
  assert.equal(((await cancelDsh.json()) as HostSessionCancelResponse).cancelled, true)
  assert.deepEqual(fx.dshCancelled, ['dsh-live'])

  const cancelDshSub = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionCancel}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-sub', isSubagent: true }),
    }),
  )
  assert.equal(cancelDshSub.status, 200)
  assert.deepEqual(fx.dshSubagentCancelled, ['dsh-sub'])

  const cancelAcp = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionCancel}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-claude-1' }),
    }),
  )
  assert.equal(cancelAcp.status, 200)
  assert.deepEqual(fx.acpCancelCalls, ['acp-claude-1'])

  // Config: DSH inferred provider from live agent, ACP direct configId + effort
  const cfgDsh = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionConfig}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live', model: 'deepseek-r2', reasoningEffort: 'high' }),
    }),
  )
  assert.equal(cfgDsh.status, 200)
  const cfgDshJson = (await cfgDsh.json()) as HostSessionConfigResponse
  assert.equal(cfgDshJson.provider, 'deepseek')
  assert.equal(cfgDshJson.model, 'deepseek-r2')
  assert.equal(cfgDshJson.reasoningEffort, 'high')

  const cfgAcp = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionConfig}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-claude-1',
        configId: 'reasoning_effort',
        value: 'xhigh',
      }),
    }),
  )
  assert.equal(cfgAcp.status, 200)
  assert.deepEqual(fx.acpConfigCalls[0], {
    sessionId: 'acp-claude-1',
    configId: 'thought_level',
    value: 'xhigh',
  })

  // Archive / Restore / Delete on DSH (delete throws 400 UNSUPPORTED_OPERATION, active throws 409 SESSION_BUSY)
  const dshBusyArchive = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArchive}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-busy' }),
    }),
  )
  assert.equal(dshBusyArchive.status, 409)
  assert.equal(((await dshBusyArchive.json()) as { code: string }).code, 'SESSION_BUSY')

  const dshArch = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArchive}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live', stopActivity: true }),
    }),
  )
  assert.equal(dshArch.status, 200)
  assert.equal(fx.dshArchived.has('dsh-live'), true)

  const dshRest = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionRestore}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live' }),
    }),
  )
  assert.equal(dshRest.status, 200)
  assert.equal(fx.dshArchived.has('dsh-live'), false)

  const dshDel = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionDelete}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live' }),
    }),
  )
  assert.equal(dshDel.status, 400)
  assert.equal(((await dshDel.json()) as { code: string }).code, 'UNSUPPORTED_OPERATION')

  // Archive / Restore / Delete on ACP
  const acpArch = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArchive}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-claude-1', stopActivity: true }),
    }),
  )
  assert.equal(acpArch.status, 200)
  assert.deepEqual(fx.acpArchiveCalls, [{ sessionId: 'acp-claude-1', force: true }])

  const acpRest = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionRestore}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-claude-1' }),
    }),
  )
  assert.equal(acpRest.status, 200)
  assert.deepEqual(fx.acpRestoreCalls, ['acp-claude-1'])

  const acpDel = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionDelete}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-claude-1', force: true }),
    }),
  )
  assert.equal(acpDel.status, 200)
  assert.equal(((await acpDel.json()) as HostSessionMutationResponse).ok, true)
  assert.deepEqual(fx.acpDeleteCalls, [{ sessionId: 'acp-claude-1', force: true }])
})

test('Phase 2: platform /status and /model shadow engine commands, work across DSH & ACP, and guard subagent/archived', async () => {
  const fx = createPhase2Fixture()

  // /status & /状态 on cold DSH session (must stay passive!)
  const coldStatus = await fx.hostRuntime.executeCommand({
    sessionId: 'dsh-cold',
    line: '/状态',
  })
  assert.equal(coldStatus.outcome, 'executed')
  assert.equal(coldStatus.commandName, 'status')
  assert.match(coldStatus.message ?? '', /dsh/)
  assert.match(coldStatus.message ?? '', /plan/)
  assert.match(coldStatus.message ?? '', /openai\/gpt-5/)
  assert.match(coldStatus.message ?? '', /low/)
  assert.equal(fx.getDshResolveCalls(), 0)

  // /status on ACP
  const acpStatus = await fx.hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/status',
  })
  assert.equal(acpStatus.outcome, 'executed')
  assert.equal(acpStatus.commandName, 'status')
  assert.match(acpStatus.message ?? '', /acp:claude/)
  assert.match(acpStatus.message ?? '', /claude-sonnet-4/)
  assert.match(acpStatus.message ?? '', /medium/)

  // /model (no args) query
  const queryModel = await fx.hostRuntime.executeCommand({
    sessionId: 'dsh-live',
    line: '/模型',
  })
  assert.equal(queryModel.outcome, 'executed')
  assert.equal(queryModel.commandName, 'model')
  assert.match(queryModel.message ?? '', /deepseek\/deepseek-chat/)
  assert.equal(queryModel.statePatch, undefined)

  // /model provider/model effort on DSH
  const switchDsh = await fx.hostRuntime.executeCommand({
    sessionId: 'dsh-live',
    line: '/model openai/gpt-5 high',
  })
  assert.equal(switchDsh.outcome, 'executed')
  assert.equal(switchDsh.commandName, 'model')
  assert.deepEqual(switchDsh.statePatch, {
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  })
  assert.deepEqual(fx.dshModelSelections[fx.dshModelSelections.length - 1], {
    sessionId: 'dsh-live',
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  })

  // /model with multi-slash model name on DSH (e.g. openrouter/anthropic/claude-sonnet-4)
  const switchDshMultiSlash = await fx.hostRuntime.executeCommand({
    sessionId: 'dsh-live',
    line: '/model openrouter/anthropic/claude-sonnet-4 high',
  })
  assert.equal(switchDshMultiSlash.outcome, 'executed')
  assert.deepEqual(switchDshMultiSlash.statePatch, {
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4',
    reasoningEffort: 'high',
  })
  assert.deepEqual(fx.dshModelSelections[fx.dshModelSelections.length - 1], {
    sessionId: 'dsh-live',
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4',
    reasoningEffort: 'high',
  })

  // /model model effort on ACP
  const switchAcp = await fx.hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/model claude-opus-4 max',
  })
  assert.equal(switchAcp.outcome, 'executed')
  assert.equal(switchAcp.commandName, 'model')
  assert.deepEqual(switchAcp.statePatch, { model: 'claude-opus-4', reasoningEffort: 'max' })

  // /model with slash-bearing model ID on ACP must NOT split into provider/model
  const switchAcpSlash = await fx.hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/model anthropic/claude-3-7-sonnet high',
  })
  assert.equal(switchAcpSlash.outcome, 'executed')
  assert.deepEqual(switchAcpSlash.statePatch, {
    model: 'anthropic/claude-3-7-sonnet',
    reasoningEffort: 'high',
  })
  assert.equal(fx.acpSessions.get('acp-claude-1')?.model, 'anthropic/claude-3-7-sonnet')
  assert.equal(fx.acpSessions.get('acp-claude-1')?.thoughtLevel, 'high')

  // /model with explicit engineId prefix on ACP strips only the engineId prefix
  const switchAcpEnginePrefix = await fx.hostRuntime.executeCommand({
    sessionId: 'acp-claude-1',
    line: '/model acp:claude/openrouter/anthropic/claude-sonnet-4 medium',
  })
  assert.equal(switchAcpEnginePrefix.outcome, 'executed')
  assert.equal(fx.acpSessions.get('acp-claude-1')?.model, 'openrouter/anthropic/claude-sonnet-4')

  // Read-only /permission query on cold DSH session stays passive (zero resolveAgent calls)
  const resolvesBefore = fx.getDshResolveCalls()
  const coldPerm = await fx.hostRuntime.executeCommand({
    sessionId: 'dsh-cold',
    line: '/permission',
  })
  assert.equal(coldPerm.outcome, 'executed')
  assert.match(coldPerm.message ?? '', /plan/)
  assert.equal(fx.getDshResolveCalls(), resolvesBefore)

  // Archived DSH session rejects permission mode mutation passively with 409 SESSION_ARCHIVED
  await assert.rejects(
    () => fx.hostRuntime.setPermissionMode({ sessionId: 'dsh-archived', mode: 'auto-edit' }),
    (err: unknown) => err instanceof HostRuntimeError && err.status === 409 && err.code === 'SESSION_ARCHIVED',
  )
  assert.equal(fx.getDshResolveCalls(), resolvesBefore)

  // Unsupported configId on DSH setConfig returns 400 BAD_REQUEST
  const badCfg = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionConfig}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live', configId: 'unknown_key', value: 'x' }),
    }),
  )
  assert.equal(badCfg.status, 400)
  assert.equal(((await badCfg.json()) as { code: string }).code, 'BAD_REQUEST')

  // /model rejected on archived & subagent sessions (both DSH and ACP)
  await assert.rejects(
    () => fx.hostRuntime.executeCommand({ sessionId: 'dsh-archived', line: '/model deepseek-chat' }),
    (err: unknown) => err instanceof HostRuntimeError && err.status === 409 && err.code === 'SESSION_ARCHIVED',
  )
  await assert.rejects(
    () => fx.hostRuntime.executeCommand({ sessionId: 'dsh-sub', line: '/model deepseek-chat' }),
    (err: unknown) => err instanceof HostRuntimeError && err.status === 400 && err.code === 'SUBAGENT_READ_ONLY',
  )
  await assert.rejects(
    () => fx.hostRuntime.executeCommand({ sessionId: 'acp-arch-1', line: '/model claude-opus-4' }),
    (err: unknown) => err instanceof HostRuntimeError && err.status === 409 && err.code === 'SESSION_ARCHIVED',
  )
  await assert.rejects(
    () => fx.hostRuntime.executeCommand({ sessionId: 'acp-sub-oneshot', line: '/model claude-opus-4' }),
    (err: unknown) => err instanceof HostRuntimeError && err.status === 400 && err.code === 'SUBAGENT_READ_ONLY',
  )
})

test('MetisHostRuntime forwards multimodal prompt attachments to DSH and ACP and allows attachment-only prompts', async () => {
  assert.equal(MAX_HOST_RUNTIME_BODY_BYTES, 20 * 1024 * 1024)
  assert.equal(DSH_RUNTIME_CAPABILITIES.imageInput, true)
  assert.equal(DSH_RUNTIME_CAPABILITIES.fileUpload, true)
  assert.equal(ACP_RUNTIME_CAPABILITIES.imageInput, true)

  const fx = createPhase2Fixture()

  // 1. DSH attachment-only prompt (empty text) omits empty text block and forwards image + file parts
  const dshImgOnlyRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '',
        attachments: [
          { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'ui.png' },
          { type: 'file', receiptId: 'rcpt-42', name: 'design.pdf' },
        ],
      }),
    }),
  )
  assert.equal(dshImgOnlyRes.status, 200)
  assert.deepEqual(fx.dshPrompts[0]?.content, [
    { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'ui.png' },
    { type: 'file', receiptId: 'rcpt-42' },
  ])

  // 2. DSH text + image prompt includes both text and image parts
  const dshMixedRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '请分析这张截图',
        attachments: [{ type: 'image', mediaType: 'image/jpeg', data: '/9j/4AAQ' }],
      }),
    }),
  )
  assert.equal(dshMixedRes.status, 200)
  assert.deepEqual(fx.dshPrompts[1]?.content, [
    { type: 'text', text: '请分析这张截图' },
    { type: 'image', mediaType: 'image/jpeg', data: '/9j/4AAQ' },
  ])

  // 3. DSH continuable subagent prompt forwards image attachment
  const dshSubRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-sub',
        text: '',
        isSubagent: true,
        subagentMode: 'continuable',
        attachments: [{ type: 'image', mediaType: 'image/webp', data: 'UklGRg==' }],
      }),
    }),
  )
  assert.equal(dshSubRes.status, 200)
  assert.deepEqual(fx.dshSubagentPrompts[0]?.content, [
    { type: 'image', mediaType: 'image/webp', data: 'UklGRg==' },
  ])

  // 4. ACP attachment-only and text+image prompts translate images into ACP image blocks
  const acpImgOnlyRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-claude-1',
        text: '',
        attachments: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
      }),
    }),
  )
  assert.equal(acpImgOnlyRes.status, 200)
  assert.deepEqual(fx.acpPromptCalls[0], {
    sessionId: 'acp-claude-1',
    text: '',
    blocks: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
  })

  const acpMixedRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-claude-1',
        text: '看看这个报错',
        attachments: [{ type: 'image', mediaType: 'image/png', data: 'QUJD' }],
      }),
    }),
  )
  assert.equal(acpMixedRes.status, 200)
  assert.deepEqual(fx.acpPromptCalls[1], {
    sessionId: 'acp-claude-1',
    text: '看看这个报错',
    blocks: [
      { type: 'text', text: '看看这个报错' },
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ],
  })

  // 5. Rejects empty text with empty/no attachments and rejects malformed attachment entries
  const emptyRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live', text: '   ', attachments: [] }),
    }),
  )
  assert.equal(emptyRes.status, 400)

  const badAttachmentRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '',
        attachments: [{ type: 'image', mediaType: 'image/png' }],
      }),
    }),
  )
  assert.equal(badAttachmentRes.status, 400)

  // 6. Rejects disallowed image MIME (image/svg+xml), invalid base64, >16 attachments, and empty file entries
  const svgRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '',
        attachments: [{ type: 'image', mediaType: 'image/svg+xml', data: 'QUJD' }],
      }),
    }),
  )
  assert.equal(svgRes.status, 400)

  const badBase64Res = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '',
        attachments: [{ type: 'image', mediaType: 'image/png', data: 'not!valid!base64' }],
      }),
    }),
  )
  assert.equal(badBase64Res.status, 400)

  const tooManyRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '',
        attachments: Array.from({ length: 17 }, () => ({
          type: 'image',
          mediaType: 'image/png',
          data: 'QUJD',
        })),
      }),
    }),
  )
  assert.equal(tooManyRes.status, 400)

  const nameOnlyFileRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-live',
        text: '',
        attachments: [{ type: 'file', name: 'orphan.txt' }],
      }),
    }),
  )
  assert.equal(nameOnlyFileRes.status, 400)

  // 7. ACP preserves image `name`, converts UTF-8 text-compatible files into resource blocks,
  //    and rejects binary file attachments with 400 UNSUPPORTED_OPERATION
  const acpNamedAndTextRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-claude-1',
        text: '',
        attachments: [
          { type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'diag.png' },
          {
            type: 'file',
            name: 'config.json',
            mediaType: 'application/json',
            data: Buffer.from('{"ok":true}', 'utf8').toString('base64'),
          },
        ],
      }),
    }),
  )
  assert.equal(acpNamedAndTextRes.status, 200)
  assert.deepEqual(fx.acpPromptCalls[2], {
    sessionId: 'acp-claude-1',
    text: '',
    blocks: [
      { type: 'image', mimeType: 'image/png', data: 'QUJD', name: 'diag.png' },
      {
        type: 'resource',
        resource: {
          uri: 'file:///uploaded/config.json',
          mimeType: 'application/json',
          text: '{"ok":true}',
        },
      },
    ],
  })

  const acpBinaryFileRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-claude-1',
        text: '',
        attachments: [
          {
            type: 'file',
            name: 'report.pdf',
            mediaType: 'application/pdf',
            data: Buffer.from('%PDF-1.4', 'utf8').toString('base64'),
          },
        ],
      }),
    }),
  )
  assert.equal(acpBinaryFileRes.status, 400)
  const acpBinaryBody = (await acpBinaryFileRes.json()) as { code?: string }
  assert.equal(acpBinaryBody.code, 'UNSUPPORTED_OPERATION')

  const acpReceiptFileRes = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-claude-1',
        text: '',
        attachments: [{ type: 'file', receiptId: 'rcpt-99', name: 'bin.dat' }],
      }),
    }),
  )
  assert.equal(acpReceiptFileRes.status, 400)
  const acpReceiptBody = (await acpReceiptFileRes.json()) as { code?: string }
  assert.equal(acpReceiptBody.code, 'UNSUPPORTED_OPERATION')
})
