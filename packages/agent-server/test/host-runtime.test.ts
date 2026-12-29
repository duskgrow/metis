import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostCreateSessionResponse,
  type HostEnginesListResponse,
  type HostPermissionMode,
  type HostRespondPermissionResponse,
  type HostSessionAttachmentResponse,
  type HostSessionCancelResponse,
  type HostSessionConfigResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptResponse,
  type HostSessionsListResponse,
  type MetisEnvSettingsResponse,
  type SlashCommandExecuteResult,
  type SlashCommandListResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { DefaultModelStore } from '../src/default-model-store.ts'
import { EnvSettingsStore } from '../src/env-settings.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  ACP_RUNTIME_CAPABILITIES,
  DSH_RUNTIME_CAPABILITIES,
  HostRuntimeError,
  MAX_HOST_RUNTIME_BODY_BYTES,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDelegationHostRuntimeAdapter,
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
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact', 'goal', 'feedback'],
  )
  assert.equal(dshCommands[0]?.source, 'metis')
  assert.equal(dshCommands[1]?.source, 'metis')
  assert.equal(dshCommands[2]?.source, 'metis')
  assert.equal(dshCommands[3]?.source, 'metis')
  assert.equal(dshCommands[4]?.source, 'metis')
  assert.equal(dshCommands[5]?.source, 'metis')
  assert.deepEqual(dshCommands[6]?.aliases, ['目标'])
  assert.equal(dshCommands[6]?.source, 'engine')
  assert.equal(dshCommands[6]?.executionKind, 'action')
  assert.equal(dshCommands[6]?.inputHint, '<goal>')
  assert.deepEqual(dshCommands[7]?.aliases, ['反馈'])
  assert.equal(dshCommands[7]?.acceptsAttachments, true)

  const acpCommands = await hostRuntime.listCommands({ sessionId: 'acp-claude-1' })
  assert.deepEqual(
    acpCommands.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact', 'review:pr'],
  )
  assert.equal(acpCommands[6]?.source, 'engine')
  assert.equal(acpCommands[6]?.executionKind, 'prompt')
  assert.equal(acpCommands[6]?.inputHint, '[pr-number]')
})

test('listCommands supports draft mode for ACP provider and DSH provider', async () => {
  const { hostRuntime } = createHostRuntimeFixture()

  const acpDraft = await hostRuntime.listCommands({ provider: 'acp:claude' })
  assert.deepEqual(
    acpDraft.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact', 'review:pr'],
  )

  const acpUnknownDriver = await hostRuntime.listCommands({ provider: 'acp:unknown-driver' })
  assert.deepEqual(
    acpUnknownDriver.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact'],
  )

  const dshDraft = await hostRuntime.listCommands({ provider: 'dsh' })
  assert.deepEqual(
    dshDraft.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact', 'goal', 'feedback'],
  )

  // Verify fallback when ctx.commands.list(undefined) throws
  const fallbackDsh = createFakeDshHarness({ throwOnUndefinedList: true })
  const fallbackRuntime = new MetisHostRuntime([createDshEngineRuntime(fallbackDsh.ctx)])
  const fallbackCommands = await fallbackRuntime.listCommands({ provider: 'dsh' })
  assert.deepEqual(
    fallbackCommands.map((c) => c.name),
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact', 'goal', 'feedback'],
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
    ['plan', 'permission', 'compact', 'status', 'model', 'artifact', 'review:pr'],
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

  // Delete on DSH: idle session succeeds, tombstones, hides from listSessions, and returns null on getSessionSummary
  const dshDel = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionDelete}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-live' }),
    }),
  )
  assert.equal(dshDel.status, 200)
  assert.equal(((await dshDel.json()) as { ok: boolean }).ok, true)
  assert.equal(await fx.hostRuntime.getSessionSummary('dsh-live'), null)
  const sessionsAfterDshDel = await fx.hostRuntime.listSessions()
  assert.equal(
    sessionsAfterDshDel.sessions.some((s) => s.sessionId === 'dsh-live'),
    false,
  )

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

test('POST /api/metis/sessions/permission maps decisions to ACP optionId server-side and keeps DSH waterfall intact', async () => {
  const permissionCalls: Array<{
    readonly sessionId: string
    readonly requestId: string
    readonly optionId?: string
    readonly cancel?: boolean
    readonly rememberSession?: boolean
  }> = []

  const sessions = new Map<string, AcpSessionViewLike>([
    [
      'acp-perm-1',
      {
        sessionId: 'acp-perm-1',
        driverId: 'claude',
        driverName: 'Claude Code',
        cwd: '/repo',
        state: 'waiting_permission',
        lastActivityMs: 5000,
        permissionMode: 'default',
        availableCommands: [],
        pendingPermissions: [
          {
            requestId: 'req-std',
            toolCallId: 'tc-1',
            toolName: 'bash',
            title: 'Run pnpm test',
            command: 'pnpm test',
            options: [
              { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
            ],
            createdAtMs: 4990,
          },
          {
            requestId: 'req-no-reject',
            toolName: 'edit_file',
            options: [{ optionId: 'opt-yes', name: 'Allow', kind: 'allow_once' }],
          },
        ],
      },
    ],
  ])

  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => sessions.has(id),
    getSessionSummary: (id) => sessions.get(id),
    listSessions: () => [...sessions.values()],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    respondPermission: async (params) => {
      permissionCalls.push(params)
      const current = sessions.get(params.sessionId)
      if (current) {
        const remaining = (current.pendingPermissions ?? []).filter(
          (p) => p.requestId !== params.requestId,
        )
        sessions.set(params.sessionId, {
          ...current,
          state: remaining.length > 0 ? 'waiting_permission' : 'running',
          pendingPermissions: remaining,
        })
      }
    },
  }

  const dsh = createFakeDshHarness()
  const runtime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dsh.ctx),
  ])
  const handler = createHostRuntimeFetchHandler(runtime)

  // 1. allow_session prefers allow_once option + rememberSession: true so Metis owns session grants
  const allowSessionRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-perm-1',
        requestId: 'req-std',
        decision: 'allow_session',
      }),
    }),
  )
  assert.equal(allowSessionRes.status, 200)
  const allowSessionJson = (await allowSessionRes.json()) as HostRespondPermissionResponse
  assert.equal(allowSessionJson.ok, true)
  assert.equal(allowSessionJson.decision, 'allow_session')
  assert.equal(allowSessionJson.session?.sessionId, 'acp-perm-1')
  assert.deepEqual(permissionCalls[0], {
    sessionId: 'acp-perm-1',
    requestId: 'req-std',
    optionId: 'opt-allow-once',
    rememberSession: true,
  })

  // 2. reject when no reject option exists falls back to cancel: true
  const rejectFallbackRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-perm-1',
        requestId: 'req-no-reject',
        decision: 'reject',
      }),
    }),
  )
  assert.equal(rejectFallbackRes.status, 200)
  const rejectFallbackJson = (await rejectFallbackRes.json()) as HostRespondPermissionResponse
  assert.equal(rejectFallbackJson.session?.state, 'running')
  assert.deepEqual(permissionCalls[1], {
    sessionId: 'acp-perm-1',
    requestId: 'req-no-reject',
    cancel: true,
  })

  // 3. Re-add pending permission and test explicit reject matching reject_once, allow_once, explicit optionId, and cancel
  sessions.set('acp-perm-1', {
    ...sessions.get('acp-perm-1')!,
    pendingPermissions: [
      {
        requestId: 'req-r',
        toolName: 'bash',
        options: [
          { optionId: 'a1', kind: 'allow_once' },
          { optionId: 'r1', kind: 'reject_once' },
        ],
      },
      {
        requestId: 'req-a',
        toolName: 'bash',
        options: [
          { optionId: 'a1', kind: 'allow_once' },
          { optionId: 'r1', kind: 'reject_once' },
        ],
      },
    ],
  })

  await runtime.respondPermission({
    sessionId: 'acp-perm-1',
    requestId: 'req-r',
    decision: 'reject',
  })
  assert.deepEqual(permissionCalls[2], {
    sessionId: 'acp-perm-1',
    requestId: 'req-r',
    optionId: 'r1',
  })

  await runtime.respondPermission({
    sessionId: 'acp-perm-1',
    requestId: 'req-a',
    decision: 'allow_once',
    optionId: 'custom-opt',
  })
  assert.deepEqual(permissionCalls[3], {
    sessionId: 'acp-perm-1',
    requestId: 'req-a',
    optionId: 'custom-opt',
  })

  await runtime.respondPermission({
    sessionId: 'acp-perm-1',
    requestId: 'req-cancel',
    decision: 'cancel',
  })
  assert.deepEqual(permissionCalls[4], {
    sessionId: 'acp-perm-1',
    requestId: 'req-cancel',
    cancel: true,
  })

  // 4. Invalid decision -> 400 BAD_REQUEST; missing session -> 404 SESSION_NOT_FOUND
  const badDecision = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-perm-1',
        requestId: 'req-1',
        decision: 'approve_forever',
      }),
    }),
  )
  assert.equal(badDecision.status, 400)
  assert.equal(((await badDecision.json()) as { code: string }).code, 'BAD_REQUEST')

  const missingSession = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-missing',
        requestId: 'req-1',
        decision: 'allow_once',
      }),
    }),
  )
  assert.equal(missingSession.status, 404)
  assert.equal(((await missingSession.json()) as { code: string }).code, 'SESSION_NOT_FOUND')

  // 5. DSH session returns 501 UNSUPPORTED_OPERATION without interfering with WS waterfall
  const dshPermRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPermission}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'dsh-1',
        requestId: 'dsh-apr-1',
        decision: 'allow_once',
      }),
    }),
  )
  assert.equal(dshPermRes.status, 501)
  assert.equal(((await dshPermRes.json()) as { code: string }).code, 'UNSUPPORTED_OPERATION')
})

test('GET /api/metis/sessions/attachment serves ACP and DSH attachments (including DSH passive metadata fallback)', async () => {
  let resolveAgentCalls = 0
  const dshAttachmentCalls: unknown[] = []
  const dshCtx: DshHostContextLike = {
    agents: {
      get: () => undefined,
      list: () => [],
    },
    sessionController: {
      resolveAgent: async () => {
        resolveAgentCalls += 1
        throw new Error('resolveAgent MUST NOT be called when reading attachments')
      },
      events: async () => ({
        records: [
          {
            type: 'event',
            event: {
              type: 'user/message',
              seq: 1,
              time: 3000,
              data: {
                message: {
                  id: 'u1',
                  content: [
                    {
                      type: 'image',
                      attachment: {
                        attachmentId: 'dsh-att-passive',
                        mediaType: 'image/webp',
                        bytes: 900,
                        width: 640,
                        height: 480,
                        name: 'shot.webp',
                        originalDimensions: { width: 1280, height: 960 },
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
        hasMore: false,
        cursor: 1,
      }),
      attachment: async (request) => {
        dshAttachmentCalls.push(request)
        if (request.attachment.attachmentId === 'dsh-att-missing') {
          const err = new Error('Attachment not found') as Error & { code: string }
          err.code = 'attachment/not-found'
          throw err
        }
        return {
          attachment: request.attachment,
          data: 'UklGRg==',
        }
      },
    },
  }

  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => id === 'acp-att-1',
    getSessionSummary: (id) =>
      id === 'acp-att-1'
        ? {
            sessionId: 'acp-att-1',
            driverId: 'claude',
            lastActivityMs: 2000,
            permissionMode: 'default',
            availableCommands: [],
          }
        : undefined,
    listSessions: () => [],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    getSessionAttachment: async (sessionId, attachmentId) => {
      if (attachmentId === 'missing') {
        const err = new Error('not found') as Error & { status: number; code: string }
        err.status = 404
        err.code = 'ATTACHMENT_NOT_FOUND'
        throw err
      }
      return {
        ok: true,
        attachment: {
          attachmentId,
          mediaType: 'image/png',
          bytes: 123,
          name: `${sessionId}.png`,
          width: 200,
          height: 100,
        },
        data: 'iVBORw0KGgo=',
      }
    },
  }

  const runtime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dshCtx),
  ])
  const handler = createHostRuntimeFetchHandler(runtime)

  // 1. ACP attachment
  const acpRes = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=acp-att-1&attachmentId=att-1`,
    ),
  )
  assert.equal(acpRes.status, 200)
  const acpJson = (await acpRes.json()) as HostSessionAttachmentResponse
  assert.equal(acpJson.ok, true)
  assert.equal(acpJson.data, 'iVBORw0KGgo=')
  assert.deepEqual(acpJson.attachment, {
    type: 'image',
    attachmentId: 'att-1',
    mediaType: 'image/png',
    bytes: 123,
    name: 'acp-att-1.png',
    width: 200,
    height: 100,
  })

  // 2. ACP missing attachment -> 404 ATTACHMENT_NOT_FOUND
  const acpMissing = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=acp-att-1&attachmentId=missing`,
    ),
  )
  assert.equal(acpMissing.status, 404)
  assert.equal(((await acpMissing.json()) as { code: string }).code, 'ATTACHMENT_NOT_FOUND')

  // 3. DSH attachment with explicit integrity hints
  const dshExplicitRes = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-1&attachmentId=att-exp&mediaType=image/png&bytes=512&width=320&height=240&name=ui.png&originalWidth=640&originalHeight=480`,
    ),
  )
  assert.equal(dshExplicitRes.status, 200)
  const dshExplicitJson = (await dshExplicitRes.json()) as HostSessionAttachmentResponse
  assert.equal(dshExplicitJson.data, 'UklGRg==')
  assert.deepEqual(dshExplicitJson.attachment, {
    type: 'image',
    attachmentId: 'att-exp',
    mediaType: 'image/png',
    bytes: 512,
    width: 320,
    height: 240,
    name: 'ui.png',
    originalDimensions: { width: 640, height: 480 },
  })
  assert.deepEqual(dshAttachmentCalls[0], {
    sessionId: 'dsh-1',
    attachment: {
      attachmentId: 'att-exp',
      mediaType: 'image/png',
      bytes: 512,
      width: 320,
      height: 240,
      name: 'ui.png',
      originalDimensions: { width: 640, height: 480 },
    },
  })

  // 4. DSH attachment with omitted integrity hints resolves metadata passively from session events
  const dshPassiveRes = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-1&attachmentId=dsh-att-passive`,
    ),
  )
  assert.equal(dshPassiveRes.status, 200)
  const dshPassiveJson = (await dshPassiveRes.json()) as HostSessionAttachmentResponse
  assert.deepEqual(dshPassiveJson.attachment, {
    type: 'image',
    attachmentId: 'dsh-att-passive',
    mediaType: 'image/webp',
    bytes: 900,
    width: 640,
    height: 480,
    name: 'shot.webp',
    originalDimensions: { width: 1280, height: 960 },
  })
  assert.equal(resolveAgentCalls, 0)

  // 5. DSH missing attachment -> 404 ATTACHMENT_NOT_FOUND
  const dshNotFound = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-1&attachmentId=dsh-att-missing&mediaType=image/png&bytes=10&width=1&height=1`,
    ),
  )
  assert.equal(dshNotFound.status, 404)
  assert.equal(((await dshNotFound.json()) as { code: string }).code, 'ATTACHMENT_NOT_FOUND')

  // 6. DSH unknown attachment without integrity hints -> 400 BAD_REQUEST; disallowed mediaType -> 400; missing query params -> 400
  const dshMissingMeta = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-1&attachmentId=not-in-events`,
    ),
  )
  assert.equal(dshMissingMeta.status, 400)

  const dshBadMime = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-1&attachmentId=att-x&mediaType=image/svg+xml&bytes=10&width=1&height=1`,
    ),
  )
  assert.equal(dshBadMime.status, 400)

  const missingParams = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-1`),
  )
  assert.equal(missingParams.status, 400)
  assert.equal(resolveAgentCalls, 0)
})

test('DshEngineRuntime.listSessions enriches passively from workspaceRegistry and projections without waking agents', async () => {
  let resolveAgentCalls = 0
  const createdRequests: DshSessionCreateRequestLike[] = []

  const dshCtx: DshHostContextLike = {
    agents: {
      get: () => undefined,
      list: () => [],
    },
    workspaceRegistry: {
      archivedSessionIds: new Set(['dsh-arch']),
      pinnedSessionIds: new Set(['dsh-parent']),
      list: () => [
        {
          id: 'ws-main',
          path: '/repo/main',
          title: 'Main Repo',
          sessionIds: ['dsh-parent', 'dsh-child'],
        },
        {
          id: 'ws-old',
          path: '/repo/old',
          sessionIds: ['dsh-arch'],
        },
      ],
    },
    sessionController: {
      resolveAgent: async () => {
        resolveAgentCalls += 1
        throw new Error('resolveAgent MUST NOT be called during listSessions')
      },
      create: async (req) => {
        createdRequests.push(req)
        return {
          sessionId: req.sessionId ?? 'dsh-created-1',
          cwd: req.cwd ?? '/repo/main',
        }
      },
      list: async () => ({
        items: [
          {
            sessionId: 'dsh-parent',
            updatedAt: 5000,
            running: true,
            agentAvailable: true,
            cwd: '/repo/main',
            projections: {
              kind: 'sequenced',
              asOfSeq: 42,
              values: {
                title: 'Parent Task',
                sessionListMetadata: { blank: false, lastPromptAt: 5100 },
                permissions: { currentValue: 'auto-edit' },
                modelSelection: {
                  lastUsed: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
                  next: null,
                },
                approvalState: {
                  pending: [
                    {
                      id: 'apr-99',
                      toolName: 'bash',
                      reason: 'Run migration',
                      command: 'pnpm migrate',
                    },
                  ],
                },
                queuedCount: 2,
                contextPressure: { projectedTokens: 12000, contextWindow: 128000 },
                tokenUsage: {
                  uncachedInputTokens: 4500,
                  outputTokens: 3000,
                  cacheReadTokens: 4500,
                },
                sessionStats: {
                  decodeTokens: 425,
                  decodeMs: 10000,
                  ttftMs: 560,
                  ttftSteps: 2,
                  llmMs: 1200,
                  toolMs: 300,
                },
                subagentCatalog: [
                  {
                    id: 'dsh-child',
                    label: 'Researcher',
                    name: 'Code Explorer',
                    mode: 'continuable',
                    createdAt: 4100,
                  },
                ],
              },
            },
          },
          {
            sessionId: 'dsh-child',
            updatedAt: 4900,
            running: false,
            agentAvailable: false,
            cwd: '/repo/main',
            projections: {
              kind: 'cached',
              asOfSeq: 12,
              values: {
                title: 'Child Session',
                sessionListMetadata: { blank: false },
                subagentTiming: { settledMs: 800, lastTurnCompleted: true },
              },
            },
          },
          {
            sessionId: 'dsh-arch',
            updatedAt: 2000,
            running: false,
            blank: true,
            cwd: '/repo/old',
            archivedAtMs: 2500,
          },
        ],
      }),
    },
  }

  const runtime = new MetisHostRuntime([createDshEngineRuntime(dshCtx)])
  const listRes = await runtime.listSessions()
  assert.equal(resolveAgentCalls, 0)
  assert.equal(listRes.sessions.length, 3)

  const parent = listRes.sessions.find((s) => s.sessionId === 'dsh-parent')
  assert.ok(parent)
  assert.equal(parent.workspaceId, 'ws-main')
  assert.equal(parent.pinned, true)
  assert.equal(parent.blank, false)
  assert.equal(parent.agentAvailable, true)
  assert.equal(parent.state, 'approval')
  assert.equal(parent.permissionMode, 'auto-edit')
  assert.equal(parent.asOfSeq, 42)
  assert.equal(parent.lastSeq, 42)
  assert.equal(parent.queuedCount, 2)
  assert.equal(parent.lastActivityMs, 5000)
  assert.equal(parent.pendingPermissions?.length, 1)
  assert.equal(parent.pendingPermissions?.[0]?.requestId, 'apr-99')
  assert.equal(parent.usage?.contextUsedTokens, 12000)
  assert.equal(parent.usage?.contextWindowTokens, 128000)
  assert.equal(parent.usage?.cacheReadTokens, 4500)
  assert.equal(parent.usage?.cacheHitPct, 50)
  assert.equal(parent.lastTelemetry?.tokPerSec, 42.5)
  assert.equal(parent.lastTelemetry?.ttftMs, 280)
  assert.equal(parent.lastTelemetry?.llmMs, 1200)
  assert.equal(parent.lastTelemetry?.toolMs, 300)
  assert.equal(parent.subagentChildren?.length, 1)
  assert.equal(parent.subagentChildren?.[0]?.id, 'dsh-child')

  // Child session backfilled from parent's subagentCatalog
  const child = listRes.sessions.find((s) => s.sessionId === 'dsh-child')
  assert.ok(child)
  assert.equal(child.origin, 'subagent')
  assert.equal(child.parentSessionId, 'dsh-parent')
  assert.equal(child.subagentMode, 'continuable')
  assert.equal(child.subagentLabel, 'Researcher')
  assert.equal(child.subagentName, 'Code Explorer')
  assert.equal(child.agentAvailable, false)
  assert.equal(child.subagentTiming?.settledMs, 800)
  assert.equal(child.subagentTiming?.lastTurnCompleted, true)

  const arch = listRes.sessions.find((s) => s.sessionId === 'dsh-arch')
  assert.ok(arch)
  assert.equal(arch.archived, true)
  assert.equal(arch.state, 'archived')
  assert.equal(arch.blank, true)
  assert.equal(arch.workspaceId, 'ws-old')
  assert.equal(arch.archivedAtMs, 2500)

  // createSession forwards sessionId and agentPreset to DSH sessionController.create
  const created = await runtime.createSession({
    provider: 'dsh',
    cwd: '/repo/main',
    sessionId: 'dsh-custom-id',
    agentPreset: 'architect',
  })
  assert.equal(created.sessionId, 'dsh-custom-id')
  assert.deepEqual(createdRequests[0], {
    cwd: '/repo/main',
    sessionId: 'dsh-custom-id',
    agentPreset: 'architect',
  })
  assert.equal(resolveAgentCalls, 0)
})

test('AcpEngineRuntime forwards enriched createSession/sendPrompt/setConfig/archive/restore metadata', async () => {
  const createCalls: unknown[] = []
  const promptCalls: unknown[] = []
  const sessions = new Map<string, AcpSessionViewLike>()

  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => sessions.has(id),
    getSessionSummary: (id) => sessions.get(id),
    listSessions: () => [...sessions.values()],
    setPermissionMode: async () => {},
    startPromptAsync: (params) => {
      promptCalls.push(params)
      return { accepted: true }
    },
    createSession: async (params) => {
      createCalls.push(params)
      const created: AcpSessionViewLike = {
        sessionId: 'acp-codex-wt',
        driverId: params.driverId,
        driverName: 'Codex CLI',
        cwd: params.cwd,
        title: params.title,
        state: 'idle',
        lastActivityMs: 7000,
        permissionMode: 'default',
        availableCommands: [{ name: '/init', description: 'Init workspace' }],
        isWorktree: params.isWorktree,
        mainRepoRoot: params.mainRepoRoot,
        branch: params.branch,
        cwdExists: true,
        tier: { id: 'pro', name: 'Pro' },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gpt-5-codex',
            options: [{ value: 'gpt-5-codex', name: 'GPT-5 Codex' }],
          },
        ],
      }
      sessions.set(created.sessionId, created)
      return created
    },
    setConfigOption: async ({ sessionId, configId, value }) => {
      const s = sessions.get(sessionId)!
      const nextOpts = [
        {
          id: configId,
          category: configId === 'model' ? 'model' : 'thought',
          currentValue: value,
        },
      ]
      sessions.set(sessionId, {
        ...s,
        ...(configId === 'model' ? { model: value } : { thoughtLevel: value }),
        configOptions: nextOpts,
      })
      return nextOpts
    },
    archiveSession: async (sessionId) => {
      const updated = { ...sessions.get(sessionId)!, archived: true, archivedAtMs: 7500 }
      sessions.set(sessionId, updated)
      return { session: updated, affectedSessionIds: [sessionId, 'acp-codex-wt-sub-1'] }
    },
    restoreSession: async (sessionId) => {
      const updated = { ...sessions.get(sessionId)!, archived: false }
      sessions.set(sessionId, updated)
      return { session: updated, affectedSessionIds: [sessionId, 'acp-codex-wt-sub-1'] }
    },
  }

  const runtime = new MetisHostRuntime([createAcpEngineRuntime(acpService)])
  const handler = createHostRuntimeFetchHandler(runtime)

  // 1. POST /api/metis/sessions with enriched options
  const createRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'acp:codex',
        cwd: '/repo/wt-feature',
        title: 'Worktree Session',
        additionalDirectories: ['/repo/shared'],
        mcpServers: [{ transport: 'stdio', name: 'fs', command: 'mcp-fs', args: ['--ro'] }],
        isWorktree: true,
        mainRepoRoot: '/repo',
        branch: 'feat/unified',
      }),
    }),
  )
  assert.equal(createRes.status, 200)
  const createdJson = (await createRes.json()) as HostCreateSessionResponse
  assert.equal(createdJson.session.isWorktree, true)
  assert.equal(createdJson.session.mainRepoRoot, '/repo')
  assert.equal(createdJson.session.branch, 'feat/unified')
  assert.equal(createdJson.session.tier, 'Pro')
  assert.equal(createdJson.session.engineDisplayName, 'Codex CLI')
  assert.equal(createdJson.session.configOptions?.length, 1)
  assert.deepEqual(createCalls[0], {
    driverId: 'codex',
    cwd: '/repo/wt-feature',
    additionalDirectories: ['/repo/shared'],
    mcpServers: [{ transport: 'stdio', name: 'fs', command: 'mcp-fs', args: ['--ro'] }],
    title: 'Worktree Session',
    isWorktree: true,
    mainRepoRoot: '/repo',
    branch: 'feat/unified',
  })

  // 2. POST /api/metis/sessions/prompt with resourceLinks (including resource-link-only prompt)
  const promptRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-codex-wt',
        text: '',
        resourceLinks: [
          { uri: 'file:///repo/README.md', name: 'README.md', mediaType: 'text/markdown' },
        ],
      }),
    }),
  )
  assert.equal(promptRes.status, 200)
  assert.deepEqual(promptCalls[0], {
    sessionId: 'acp-codex-wt',
    text: '',
    blocks: [
      {
        type: 'resource_link',
        uri: 'file:///repo/README.md',
        name: 'README.md',
        mimeType: 'text/markdown',
      },
    ],
  })

  // 3. POST /api/metis/sessions/config returns configOptions + updated session
  const cfgRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionConfig}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-codex-wt', model: 'gpt-5.4' }),
    }),
  )
  assert.equal(cfgRes.status, 200)
  const cfgJson = (await cfgRes.json()) as HostSessionConfigResponse
  assert.equal(cfgJson.model, 'gpt-5.4')
  assert.equal(cfgJson.configOptions?.[0]?.currentValue, 'gpt-5.4')
  assert.equal(cfgJson.session?.model, 'gpt-5.4')

  // 4. POST archive / restore return updated session + affectedSessionIds
  const archRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArchive}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-codex-wt' }),
    }),
  )
  assert.equal(archRes.status, 200)
  const archJson = (await archRes.json()) as HostSessionMutationResponse
  assert.equal(archJson.session?.archived, true)
  assert.equal(archJson.session?.archivedAtMs, 7500)
  assert.deepEqual(archJson.affectedSessionIds, ['acp-codex-wt', 'acp-codex-wt-sub-1'])

  const restoreRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionRestore}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'acp-codex-wt' }),
    }),
  )
  assert.equal(restoreRes.status, 200)
  const restoreJson = (await restoreRes.json()) as HostSessionMutationResponse
  assert.equal(restoreJson.session?.archived, false)
  assert.deepEqual(restoreJson.affectedSessionIds, ['acp-codex-wt', 'acp-codex-wt-sub-1'])
})

test('HostRuntime enforces attachmentId traversal validation and passive DSH archived/subagent guards on sendPrompt & executeCommand', async () => {
  const fx = createPhase2Fixture()
  const resolvesBefore = fx.getDshResolveCalls()

  // 1. GET /api/metis/sessions/attachment rejects traversal/whitespace attachmentIds at HTTP boundary
  for (const badId of ['../secret.png', 'dir/file.png', 'dir\\file.png', 'bad id']) {
    const res = await fx.handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionAttachment}?sessionId=dsh-live&attachmentId=${encodeURIComponent(badId)}`,
      ),
    )
    assert.equal(res.status, 400, `expected 400 for attachmentId ${badId}`)
    assert.equal(((await res.json()) as { code: string }).code, 'BAD_REQUEST')
  }

  // 2. Archived DSH session passively rejects prompt & native command with 409 SESSION_ARCHIVED (no resolveAgent wake)
  const archPrompt = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-archived', text: 'hello' }),
    }),
  )
  assert.equal(archPrompt.status, 409)
  assert.equal(((await archPrompt.json()) as { code: string }).code, 'SESSION_ARCHIVED')

  const archCmd = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-archived', line: '/goal test' }),
    }),
  )
  assert.equal(archCmd.status, 409)
  assert.equal(((await archCmd.json()) as { code: string }).code, 'SESSION_ARCHIVED')

  // 3. DSH subagent passively rejects native command with 400 SUBAGENT_READ_ONLY (no resolveAgent wake)
  const subCmd = await fx.handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'dsh-sub', line: '/goal test' }),
    }),
  )
  assert.equal(subCmd.status, 400)
  assert.equal(((await subCmd.json()) as { code: string }).code, 'SUBAGENT_READ_ONLY')

  assert.equal(fx.getDshResolveCalls(), resolvesBefore)
})

test('AcpEngineRuntime.getSessionEvents forwards hasPriorMessages on incremental polls for subagent session_message replies', async () => {
  const subSession: AcpSessionViewLike = {
    sessionId: 'acp-claude-sub-9',
    driverId: 'claude',
    cwd: '/repo',
    state: 'running',
    lastActivityMs: 2_000,
    origin: 'subagent',
    parentSessionId: 'acp-claude-parent-9',
    subagentMode: 'one-shot',
    permissionMode: 'default',
    availableCommands: [],
    lastSeq: 5,
  }
  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => id === subSession.sessionId,
    getSessionSummary: (id) => (id === subSession.sessionId ? subSession : undefined),
    listSessions: () => [subSession],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    getSessionEvents: (_id, sinceSeq) => ({
      session: subSession,
      events:
        sinceSeq && sinceSeq > 0
          ? [{ seq: 5, timestamp: 2_000, event: { kind: 'session_message', text: 'Final reply' } }]
          : [{ seq: 1, timestamp: 1_000, event: { kind: 'session_message', text: 'Task prompt' } }],
    }),
  }

  const runtime = new MetisHostRuntime([createAcpEngineRuntime(acpService)])
  const initial = await runtime.getSessionEvents({ sessionId: subSession.sessionId, sinceSeq: 0 })
  assert.equal(initial.events[0]?.kind, 'user_message')

  const incremental = await runtime.getSessionEvents({ sessionId: subSession.sessionId, sinceSeq: 3 })
  assert.equal(incremental.events[0]?.kind, 'assistant_message')
  if (incremental.events[0]?.kind === 'assistant_message') {
    assert.equal(incremental.events[0].subagentRole, 'child_reply')
    assert.equal(incremental.events[0].text, 'Final reply')
  }
})

test('DSH createSession and setSessionConfig pin blank session model/effort so sibling selectModel never causes drift', async () => {
  let defaultSelection: DshModelSelectionLike = {
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  }
  const recordedBySession = new Map<string, DshModelSelectionLike>()
  const selectCallsBySession = new Map<string, DshModelSelectionLike[]>()
  const liveAgents = new Map<string, DshAgentLike>()

  const registerLiveAgent = (id: string, cwd: string, initialRecorded?: DshModelSelectionLike) => {
    if (initialRecorded) {
      recordedBySession.set(id, { ...initialRecorded })
    }
    liveAgents.set(id, {
      id,
      status: 'idle',
      session: { id, header: { cwd, createdAt: 1000 } },
      model: {
        // Mirrors upstream AgentModel: falls back dynamically to agentDefaultModel until pinned
        current: () => {
          const rec = recordedBySession.get(id)
          return rec ? { ...rec } : { ...defaultSelection }
        },
        select: (sel) => {
          const next: DshModelSelectionLike = {
            provider: sel.provider,
            model: sel.model,
            ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
          }
          recordedBySession.set(id, next)
          const list = selectCallsBySession.get(id) ?? []
          list.push(next)
          selectCallsBySession.set(id, list)
        },
      },
    })
  }

  registerLiveAgent('dsh-a', '/repo/a', {
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  })
  // Simulate a pre-existing blank session that had no recorded model/selection yet
  registerLiveAgent('dsh-preexisting-blank', '/repo/pre')

  let nextSeq = 1
  const dshCtx: DshHostContextLike = {
    agents: {
      get: (id) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    },
    agentDefaultModel: {
      currentSelection: () => ({ ...defaultSelection }),
    },
    sessionController: {
      list: async () => ({
        items: [...liveAgents.keys()].map((sessionId) => ({
          sessionId,
          cwd: '/repo',
          updatedAt: 2000,
          running: false,
        })),
      }),
      create: async (req) => {
        const sid = req.sessionId ?? `dsh-created-${nextSeq++}`
        // Upstream creates blank sessions without a recorded model/selection
        registerLiveAgent(sid, req.cwd ?? '/repo/new')
        return { sessionId: sid }
      },
      selectModel: async (req) => {
        const selected: DshModelSelectionLike = {
          provider: req.provider,
          model: req.model,
          ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        }
        liveAgents.get(req.sessionId)?.model?.select?.(selected)
        // Upstream SessionCommandController.selectModel mutates global agentDefaultModel
        defaultSelection = { ...selected }
        return { selected }
      },
    },
  }

  const runtime = new MetisHostRuntime([createDshEngineRuntime(dshCtx)])

  // 1. Blank session created via createSession without explicit model/effort gets pinned immediately
  const createdB = await runtime.createSession({ cwd: '/repo/b' })
  assert.equal(createdB.ok, true)
  assert.deepEqual(recordedBySession.get(createdB.sessionId), {
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  })

  // 2. Changing effort in dsh-a mutates global agentDefaultModel to 'low',
  //    but neither createdB nor dsh-preexisting-blank drifts!
  const updatedA = await runtime.setSessionConfig({
    sessionId: 'dsh-a',
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'low',
  })
  assert.equal(updatedA.ok, true)
  assert.equal(updatedA.reasoningEffort, 'low')
  assert.equal(defaultSelection.reasoningEffort, 'low')

  assert.equal(liveAgents.get('dsh-a')?.model?.current()?.reasoningEffort, 'low')
  assert.equal(liveAgents.get(createdB.sessionId)?.model?.current()?.reasoningEffort, 'high')
  assert.equal(
    liveAgents.get('dsh-preexisting-blank')?.model?.current()?.reasoningEffort,
    'high',
  )
  assert.deepEqual(recordedBySession.get('dsh-preexisting-blank'), {
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  })
})

test('DshEngineRuntime.listSessions marks sessions as origin=subagent from live header or subagent projection even if item.origin is omitted', async () => {
  const liveSubagent = {
    id: 'dsh-live-sub',
    status: 'idle',
    session: {
      id: 'dsh-live-sub',
      seq: 3,
      header: {
        id: 'dsh-live-sub',
        cwd: '/repo/metis',
        origin: 'subagent' as const,
        parentSession: 'dsh-parent',
      },
    },
  }
  const dshCtx: DshHostContextLike = {
    agents: {
      get: (id) => (id === 'dsh-live-sub' ? liveSubagent : undefined),
      list: () => [liveSubagent],
    },
    sessionController: {
      list: async () => ({
        items: [
          {
            sessionId: 'dsh-live-sub',
            cwd: '/repo/metis',
            updatedAt: 3000,
          },
          {
            sessionId: 'dsh-cold-proj-sub',
            cwd: '/repo/metis',
            updatedAt: 2000,
            projections: {
              asOfSeq: 5,
              values: {
                subagent: {
                  parentSessionId: 'dsh-parent',
                  mode: 'one-shot',
                  label: 'Explorer',
                },
              },
            },
          },
          {
            sessionId: 'dsh-parent',
            cwd: '/repo/metis',
            updatedAt: 1000,
          },
        ],
      }),
    },
  }

  const runtime = new MetisHostRuntime([createDshEngineRuntime(dshCtx)])
  const listed = await runtime.listSessions()
  const byId = new Map(listed.sessions.map((s) => [s.sessionId, s]))

  assert.equal(byId.get('dsh-live-sub')?.origin, 'subagent')
  assert.equal(byId.get('dsh-cold-proj-sub')?.origin, 'subagent')
  assert.equal(byId.get('dsh-cold-proj-sub')?.parentSessionId, 'dsh-parent')
  assert.equal(byId.get('dsh-parent')?.origin, 'user')
})

test('Phase 2B: GET and PUT /api/metis/runtime/env-settings round-trip, validate patches, and never leak env secrets or DIRENV_DIFF', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'metis-host-env-settings-'))
  const metisHome = join(rootDir, 'metis-home')
  const projectDir = join(rootDir, 'workspace')
  writeFileSync(join(rootDir, 'placeholder.txt'), 'ok', 'utf8')
  try {
    const envSettingsStore = new EnvSettingsStore({ metisHome })
    const projectEnvResolver = new ProjectEnvResolver({
      envSettingsStore,
      platform: 'linux',
      baseHostEnv: {
        PATH: '/usr/bin:/bin',
        SHELL: '/bin/bash',
        HOME: rootDir,
        HOST_SECRET_KEY: 'super-secret-host-token',
      },
      pathExists: (candidate) =>
        candidate === '/bin/zsh' || candidate === '/bin/bash' || candidate === '/bin/sh',
      findNearestEnvrc: async (cwd) => (cwd === projectDir ? join(projectDir, '.envrc') : undefined),
      probeDirenvBinary: async () => ({
        available: true,
        binaryPath: '/usr/bin/direnv',
        version: '2.34.0',
      }),
      runDirenvExportJson: async () => ({
        stdout: JSON.stringify({
          DIRENV_DIR: `-${projectDir}`,
          DIRENV_FILE: join(projectDir, '.envrc'),
          DIRENV_DIFF: 'eJz_SUPER_SECRET_DIRENV_DIFF_BLOB',
          PROJECT_API_SECRET: 'metis-test-secret-do-not-leak',
        }),
        stderr: '',
        exitCode: 0,
      }),
    })

    const runtime = new MetisHostRuntime([], {
      envSettingsStore,
      projectEnvResolver,
    })
    const handler = createHostRuntimeFetchHandler(runtime)

    // 1. GET defaults with ?cwd= query param
    const getRes = await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}?cwd=${encodeURIComponent(projectDir)}`,
        { method: 'GET' },
      ),
    )
    assert.equal(getRes.status, 200)
    const getRawText = await getRes.text()
    assert.equal(getRawText.includes('DIRENV_DIFF'), false)
    assert.equal(getRawText.includes('eJz_SUPER_SECRET_DIRENV_DIFF_BLOB'), false)
    assert.equal(getRawText.includes('metis-test-secret-do-not-leak'), false)
    assert.equal(getRawText.includes('super-secret-host-token'), false)

    const initialPayload = JSON.parse(getRawText) as MetisEnvSettingsResponse
    assert.equal(initialPayload.settings.shell, 'auto')
    assert.equal(initialPayload.settings.direnv.enabled, 'auto')
    assert.equal(initialPayload.shell.resolved, '/bin/bash')
    assert.equal(initialPayload.direnv.available, true)
    assert.equal(initialPayload.direnv.activeForCwd, true)
    assert.equal(initialPayload.cwd, projectDir)

    // 2. PUT valid update (override shell + disable direnv) persists and returns fresh status
    const putRes = await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}?cwd=${encodeURIComponent(projectDir)}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            shell: '/bin/zsh',
            direnv: { enabled: false },
          }),
        },
      ),
    )
    assert.equal(putRes.status, 200)
    const putText = await putRes.text()
    assert.equal(putText.includes('DIRENV_DIFF'), false)
    assert.equal(putText.includes('metis-test-secret-do-not-leak'), false)
    const updatedPayload = JSON.parse(putText) as MetisEnvSettingsResponse
    assert.equal(updatedPayload.settings.shell, '/bin/zsh')
    assert.equal(updatedPayload.settings.direnv.enabled, false)
    assert.equal(updatedPayload.shell.configured, '/bin/zsh')
    assert.equal(updatedPayload.shell.resolved, '/bin/zsh')
    assert.equal(updatedPayload.shell.source, 'override')
    assert.equal(updatedPayload.direnv.mode, false)
    assert.equal(updatedPayload.direnv.activeForCwd, false)

    // 3. PUT invalid patch returns 400 BAD_REQUEST
    const badShellRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shell: '   ' }),
      }),
    )
    assert.equal(badShellRes.status, 400)
    const badShellBody = (await badShellRes.json()) as { ok: boolean; code: string }
    assert.equal(badShellBody.ok, false)
    assert.equal(badShellBody.code, 'BAD_REQUEST')

    const badDirenvRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ direnv: { enabled: 'always' } }),
      }),
    )
    assert.equal(badDirenvRes.status, 400)

    // 3b. PUT terminal isolation settings round-trips, rejects cross-field merged violation with 400 BAD_REQUEST, and clears via null
    const putTerminalRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          terminal: {
            isolationMode: 'auto',
            taskMemoryMaxBytes: 512 * 1024 * 1024,
            taskMemoryHighBytes: 256 * 1024 * 1024,
            taskMemorySwapMaxBytes: 0,
          },
        }),
      }),
    )
    assert.equal(putTerminalRes.status, 200)
    const terminalPayload = (await putTerminalRes.json()) as MetisEnvSettingsResponse
    assert.deepEqual(terminalPayload.settings.terminal, {
      isolationMode: 'auto',
      taskMemoryMaxBytes: 512 * 1024 * 1024,
      taskMemoryHighBytes: 256 * 1024 * 1024,
      taskMemorySwapMaxBytes: 0,
    })

    // Partial patch lowering taskMemoryMaxBytes below stored taskMemoryHighBytes must return 400 BAD_REQUEST
    const invalidMergedTerminalRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          terminal: {
            taskMemoryMaxBytes: 128 * 1024 * 1024,
          },
        }),
      }),
    )
    assert.equal(invalidMergedTerminalRes.status, 400)
    const invalidMergedBody = (await invalidMergedTerminalRes.json()) as {
      ok: boolean
      code: string
    }
    assert.equal(invalidMergedBody.ok, false)
    assert.equal(invalidMergedBody.code, 'BAD_REQUEST')

    // Clearing terminal via `terminal: null` restores dynamic defaults
    const clearTerminalRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ terminal: null }),
      }),
    )
    assert.equal(clearTerminalRes.status, 200)
    const clearedPayload = (await clearTerminalRes.json()) as MetisEnvSettingsResponse
    assert.equal(clearedPayload.settings.terminal, undefined)

    // 4. Unconfigured runtime returns 503 RUNTIME_UNAVAILABLE
    const unconfiguredHandler = createHostRuntimeFetchHandler(new MetisHostRuntime([]))
    const unavailRes = await unconfiguredHandler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.envSettings}`, { method: 'GET' }),
    )
    assert.equal(unavailRes.status, 503)

    projectEnvResolver.dispose()
  } finally {
    safeRemoveTree(rootDir)
  }
})

test('createSession resolves role preset provider/model and effort in a single config call with graceful fallback', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'metis-role-preset-'))
  try {
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(rootDir, 'roles'),
      hostConfigDir: rootDir,
    })
    roleRegistry.saveRole({
      patch: {
        schemaVersion: 1,
        id: 'orchestrator',
        extendsBuiltin: true,
        runtime: { preferredModel: 'openai/gpt-5.4-codex', effort: 'xhigh' },
      },
    })
    roleRegistry.saveRole({
      patch: {
        schemaVersion: 1,
        id: 'planner',
        extendsBuiltin: true,
        runtime: { preferredModel: 'acp:agy/gemini-4-neon', effort: 'xhigh' },
      },
    })

    // 1. DSH createSession splits qualified `provider/model` when bare lookup fails and falls back to model-only when effort is rejected
    const dshSelectCalls: Array<{ provider: string; model: string; reasoningEffort?: string }> = []
    const dshCtx: DshHostContextLike = {
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'anthropic', model: 'claude-sonnet-4-6' }),
      },
      agents: {
        get: (id) => ({
          id,
          model: { current: () => ({ provider: 'anthropic', model: 'claude-sonnet-4-6' }) },
        }),
        list: () => [],
      },
      commands: {
        list: () => [],
        execute: async () => ({ commandId: 'cmd-perm', result: { kind: 'success', text: 'ok' } }),
      },
      sessionController: {
        create: async () => ({ agent: { id: 'dsh-role-1' } }),
        selectModel: async (req) => {
          dshSelectCalls.push({
            provider: req.provider,
            model: req.model,
            ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
          })
          // Reject wrong provider or unsupported effort `xhigh`
          if (req.provider !== 'openai' || req.model !== 'gpt-5.4-codex') {
            throw new Error(`unknown model ${req.provider}/${req.model}`)
          }
          if (req.reasoningEffort === 'xhigh') {
            throw new Error('unsupported effort xhigh')
          }
          return {
            selected: {
              provider: req.provider,
              model: req.model,
              ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
            },
          }
        },
      },
    }

    const dshRuntime = new MetisHostRuntime([
      createDshEngineRuntime(dshCtx, { roleRegistry }),
    ])
    // Also works when caller passes provider: 'dsh' explicitly
    await dshRuntime.createSession({ provider: 'dsh', roleId: 'orchestrator' })
    const acceptedDsh = dshSelectCalls.at(-1)
    assert.deepEqual(acceptedDsh, { provider: 'openai', model: 'gpt-5.4-codex' })

    // Explicit model override on a role with effort MUST NOT leak role presetEffort
    const callsBeforeExplicit = dshSelectCalls.length
    await dshRuntime.createSession({
      roleId: 'orchestrator',
      provider: 'openai',
      model: 'gpt-5.4-codex',
    })
    assert.deepEqual(dshSelectCalls.slice(callsBeforeExplicit), [
      { provider: 'openai', model: 'gpt-5.4-codex' },
    ])

    // DSH skips BOTH `acp:*` presetModel AND its paired presetEffort (zero selectModel calls!)
    const callsBeforeAcpRole = dshSelectCalls.length
    await dshRuntime.createSession({ roleId: 'planner' })
    assert.equal(dshSelectCalls.length, callsBeforeAcpRole)

    // 2. ACP createSession strips matching `acp:<driver>/` prefix and applies model + effort
    const acpConfigCalls: Array<{ configId: string; value: string | boolean }> = []
    const acpCreatedModels: Array<string | undefined> = []
    const acpService: AcpEngineServiceLike = {
      hasSession: (sid) => sid === 'acp-agy-role-1',
      getSessionSummary: (sid) =>
        sid === 'acp-agy-role-1'
          ? {
              sessionId: sid,
              driverId: 'agy',
              lastActivityMs: Date.now(),
              archived: false,
              permissionMode: 'default',
            }
          : undefined,
      listSessions: () => [],
      createSession: async (params) => {
        acpCreatedModels.push(params.model)
        return {
          sessionId: 'acp-agy-role-1',
          driverId: params.driverId,
          lastActivityMs: Date.now(),
          archived: false,
          permissionMode: 'default',
        }
      },
      setConfigOption: async (params) => {
        acpConfigCalls.push({ configId: params.configId, value: params.value })
        return {
          sessionId: 'acp-agy-role-1',
          driverId: 'agy',
          lastActivityMs: Date.now(),
          archived: false,
          permissionMode: 'default',
        }
      },
    }

    const acpRuntime = new MetisHostRuntime([
      createAcpEngineRuntime(acpService, { roleRegistry }),
    ])
    await acpRuntime.createSession({
      provider: 'acp:agy',
      cwd: rootDir,
      roleId: 'planner',
    })
    assert.equal(acpCreatedModels[0], 'gemini-4-neon')
    assert.deepEqual(acpConfigCalls, [
      { configId: 'model', value: 'gemini-4-neon' },
      { configId: 'effort', value: 'xhigh' },
    ])
  } finally {
    safeRemoveTree(rootDir)
  }
})

test('createSession routes a bare ACP role preferredModel to its owning ACP engine (Work dispatch regression)', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'metis-role-acp-route-'))
  try {
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(rootDir, 'roles'),
      hostConfigDir: rootDir,
    })
    // Legacy user config shape: bare model ID with no engineAffinity and no provider prefix.
    roleRegistry.saveRole({
      patch: {
        schemaVersion: 1,
        id: 'orchestrator',
        extendsBuiltin: true,
        runtime: { preferredModel: 'gemini-4-neon', effort: 'xhigh' },
      },
    })

    const acpCreated: Array<{ driverId: string; model?: string }> = []
    const acpConfigs: Array<{ configId: string; value: string | boolean }> = []
    const acpService: AcpEngineServiceLike = {
      hasSession: (sid) => sid.startsWith('acp-agy-'),
      getSessionSummary: (sid) =>
        sid.startsWith('acp-agy-')
          ? {
              sessionId: sid,
              driverId: 'agy',
              lastActivityMs: Date.now(),
              archived: false,
              permissionMode: 'default',
            }
          : undefined,
      listSessions: () => [],
      listEngines: async () => [
        {
          id: 'agy',
          displayName: 'AGY',
          enabled: true,
          status: 'ready',
          models: [{ id: 'gemini-4-neon' }, { id: 'gemini-helium' }],
        },
      ],
      createSession: async (params) => {
        acpCreated.push({ driverId: params.driverId, ...(params.model ? { model: params.model } : {}) })
        return {
          sessionId: 'acp-agy-role-route-1',
          driverId: params.driverId,
          lastActivityMs: Date.now(),
          archived: false,
          permissionMode: 'default',
        }
      },
      setConfigOption: async (params) => {
        acpConfigs.push({ configId: params.configId, value: params.value })
        return {
          sessionId: 'acp-agy-role-route-1',
          driverId: 'agy',
          lastActivityMs: Date.now(),
          archived: false,
          permissionMode: 'default',
        }
      },
    }

    const dshCreateCalls: Array<Record<string, unknown>> = []
    const dshCtx: DshHostContextLike = {
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
      },
      agents: {
        get: (id) => ({
          id,
          model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
        }),
        list: () => [],
      },
      commands: { list: () => [], execute: async () => ({ commandId: 'cmd', result: { kind: 'success', text: 'ok' } }) },
      sessionController: {
        create: async (req) => {
          dshCreateCalls.push(req as Record<string, unknown>)
          return { sessionId: 'dsh-role-fallback-1', agent: { id: 'dsh-role-fallback-1' } }
        },
        selectModel: async (req) => ({
          selected: { provider: 'deepseek-official', model: req.model },
        }),
      },
    }

    const hostRuntime = new MetisHostRuntime(
      [
        createAcpEngineRuntime(acpService, { roleRegistry }),
        createDshEngineRuntime(dshCtx, { roleRegistry }),
      ],
      { roleRegistry },
    )

    // 1. Work dispatch / QuickSummon omits provider+model and passes only roleId.
    await hostRuntime.createSession({ cwd: rootDir, roleId: 'orchestrator' })
    assert.equal(acpCreated.length, 1)
    assert.equal(acpCreated[0]?.driverId, 'agy')
    assert.equal(acpCreated[0]?.model, 'gemini-4-neon')
    assert.deepEqual(acpConfigs, [
      { configId: 'model', value: 'gemini-4-neon' },
      { configId: 'effort', value: 'xhigh' },
    ])
    assert.equal(dshCreateCalls.length, 0)

    // 2. Background Work executor passes provider: 'dsh' but no model; role preset still wins.
    await hostRuntime.createSession({ cwd: rootDir, roleId: 'orchestrator', provider: 'dsh' })
    assert.equal(acpCreated.length, 2)
    assert.equal(dshCreateCalls.length, 0)

    // 3. Explicit provider+model override is respected (manual model selection).
    await hostRuntime.createSession({
      cwd: rootDir,
      roleId: 'orchestrator',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    assert.equal(acpCreated.length, 2)
    assert.equal(dshCreateCalls.length, 1)

    assert.deepEqual(await hostRuntime.resolveRoleModelTarget('orchestrator'), {
      provider: 'acp:agy',
      model: 'gemini-4-neon',
    })
  } finally {
    safeRemoveTree(rootDir)
  }
})

test('ACP runtime advertises supportsQueue=true/supportsSteer=false, forwards prompt mode, rejects steer, and routes POST /api/metis/sessions/queue', async () => {
  assert.equal(ACP_RUNTIME_CAPABILITIES.supportsQueue, true)
  assert.equal(ACP_RUNTIME_CAPABILITIES.supportsSteer, false)

  const promptCalls: Array<Record<string, unknown>> = []
  let queuedItems: Array<{ id: string; text: string; createdAtMs?: number }> = []

  const acpService: AcpEngineServiceLike = {
    hasSession: (sid) => sid === 'acp-q-1',
    getSessionSummary: (sid) =>
      sid === 'acp-q-1'
        ? {
            sessionId: sid,
            driverId: 'agy',
            driverName: 'Antigravity',
            cwd: '/repo',
            state: 'running',
            lastActivityMs: 5000,
            archived: false,
            permissionMode: 'default',
            queuedCount: queuedItems.length,
            queuedMessages: queuedItems,
          }
        : undefined,
    listSessions: () => [
      {
        sessionId: 'acp-q-1',
        driverId: 'agy',
        driverName: 'Antigravity',
        cwd: '/repo',
        state: 'running',
        lastActivityMs: 5000,
        archived: false,
        permissionMode: 'default',
        queuedCount: queuedItems.length,
        queuedMessages: queuedItems,
      },
    ],
    getSessionEvents: (sid) => ({
      sessionId: sid,
      session: {
        sessionId: sid,
        driverId: 'agy',
        driverName: 'Antigravity',
        cwd: '/repo',
        state: 'running',
        lastActivityMs: 5000,
        archived: false,
        permissionMode: 'default',
        queuedCount: queuedItems.length,
        queuedMessages: queuedItems,
      },
      state: 'running',
      lastSeq: 1,
      events: [],
      queuedMessages: queuedItems,
    }),
    startPromptAsync: (params) => {
      promptCalls.push(params as unknown as Record<string, unknown>)
      if (params.mode === 'steer') {
        throw new HostRuntimeError(
          400,
          'UNSUPPORTED_OPERATION',
          'ACP engine does not support mid-turn steer',
        )
      }
      const item = { id: 'acp-q-item-1', text: params.text ?? '', createdAtMs: 5001 }
      queuedItems = [...queuedItems, item]
      return { accepted: true, queued: true, queueItemId: item.id }
    },
    updateSessionQueue: (params) => {
      if (params.action.kind === 'steer') {
        throw new HostRuntimeError(
          400,
          'UNSUPPORTED_OPERATION',
          'ACP engine does not support mid-turn steer',
        )
      }
      if (params.action.kind === 'remove') {
        queuedItems = queuedItems.filter((q) => q.id !== params.itemId)
      }
      return {
        ok: true,
        sessionId: params.sessionId,
        queuedMessages: queuedItems,
      }
    },
  }

  const dsh = createFakeDshHarness()
  const runtime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dsh.ctx),
  ])
  const handler = createHostRuntimeFetchHandler(runtime)

  // 1. POST /api/metis/sessions/prompt forwards mode: 'queue' and returns queued + queueItemId
  const queuePromptRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-q-1',
        text: 'Follow-up queued message',
        mode: 'queue',
      }),
    }),
  )
  assert.equal(queuePromptRes.status, 200)
  const queuePromptJson = (await queuePromptRes.json()) as HostSessionPromptResponse
  assert.equal(queuePromptJson.accepted, true)
  assert.equal(queuePromptJson.queued, true)
  assert.equal(queuePromptJson.queueItemId, 'acp-q-item-1')
  assert.equal(promptCalls[0]?.mode, 'queue')

  // 2. POST /api/metis/sessions/prompt with mode: 'steer' fails with 400 UNSUPPORTED_OPERATION
  const steerPromptRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionPrompt}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-q-1',
        text: 'Cannot steer ACP',
        mode: 'steer',
      }),
    }),
  )
  assert.equal(steerPromptRes.status, 400)
  const steerErr = (await steerPromptRes.json()) as { code?: string }
  assert.equal(steerErr.code, 'UNSUPPORTED_OPERATION')

  // 3. GET /api/metis/sessions/events includes queuedMessages
  const eventsRes = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=acp-q-1&afterSeq=0`,
      { method: 'GET' },
    ),
  )
  assert.equal(eventsRes.status, 200)
  const eventsJson = (await eventsRes.json()) as {
    queuedMessages?: Array<{ id: string; text: string }>
    session?: { queuedCount?: number }
  }
  assert.equal(eventsJson.queuedMessages?.length, 1)
  assert.equal(eventsJson.queuedMessages?.[0]?.id, 'acp-q-item-1')
  assert.equal(eventsJson.session?.queuedCount, 1)

  // 4. POST /api/metis/sessions/queue removes queued item cleanly
  const removeRes = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionQueue}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'acp-q-1',
        action: { kind: 'remove' },
        itemId: 'acp-q-item-1',
      }),
    }),
  )
  assert.equal(removeRes.status, 200)
  const removeJson = (await removeRes.json()) as {
    ok: boolean
    queuedMessages?: Array<{ id: string }>
  }
  assert.equal(removeJson.ok, true)
  assert.deepEqual(removeJson.queuedMessages, [])
})

test('Metis-delegated DSH child sessions use ordinary DSH session addressing and RPCs while DSH-native subagents keep subagent addressing', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'metis-dsh-delegated-subagent-'))
  try {
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(tempRoot, 'roles'),
      hostConfigDir: tempRoot,
    })
    const policyRegistry = new MetisSessionPolicyRegistry({
      metisHome: tempRoot,
      roleRegistry,
      now: () => 1700000000000,
    })

    const eventsAddresses: unknown[] = []
    const sessionPrompts: DshSessionPromptRequestLike[] = []
    const subagentPrompts: DshSubagentPromptRequestLike[] = []
    const sessionCancels: string[] = []
    const subagentCancels: string[] = []
    const createdDshSessions = new Map<string, { readonly cwd: string }>()
    let nextSeq = 0

    const dshCtx: DshHostContextLike = {
      agents: {
        get: (sid) =>
          createdDshSessions.has(sid)
            ? {
                id: sid,
                status: 'idle',
                session: {
                  id: sid,
                  header: { cwd: createdDshSessions.get(sid)?.cwd ?? '/repo/metis' },
                },
              }
            : undefined,
      },
      permissionPresets: {
        set: async () => {},
      },
      commands: {
        execute: async () => ({ result: { kind: 'success', text: '' } }),
      },
      sessionController: {
        list: async () => ({
          items: [
            {
              sessionId: 'dsh-parent',
              cwd: '/repo/metis',
              updatedAt: 1000,
              running: false,
            },
            {
              sessionId: 'dsh-native-sub',
              cwd: '/repo/metis',
              updatedAt: 2000,
              running: false,
              origin: 'subagent',
              parentSessionId: 'dsh-parent',
              subagentMode: 'continuable',
            },
            ...[...createdDshSessions.entries()].map(([sid, info]) => ({
              sessionId: sid,
              cwd: info.cwd,
              updatedAt: 3000,
              running: false,
              // Real DSH projcache/empty object must never falsely flip origin to subagent.
              projections: { asOfSeq: 2, values: { subagent: {} } },
            })),
          ],
        }),
        create: async (req) => {
          const sid = req.sessionId ?? `dsh-delegated-${++nextSeq}`
          createdDshSessions.set(sid, { cwd: req.cwd ?? '/repo/metis' })
          return { sessionId: sid }
        },
        events: async (req) => {
          eventsAddresses.push(req.address)
          if (
            req.address.kind === 'subagent' &&
            req.address.childSessionId !== 'dsh-native-sub'
          ) {
            const err = new Error('subagent does not belong to the supplied parent') as Error & {
              code: string
            }
            err.code = 'subagent/unauthorized'
            throw err
          }
          return { records: [], cursor: 0, hasMore: false }
        },
        prompt: async (req) => {
          sessionPrompts.push(req)
          return { accepted: true }
        },
        cancel: (req) => {
          sessionCancels.push(req.sessionId)
          return { accepted: true }
        },
      },
      subagents: {
        prompt: async (req) => {
          subagentPrompts.push(req)
          return { messageId: 'native-sub-msg-1' }
        },
        interruptByUser: (childSessionId) => {
          subagentCancels.push(childSessionId)
          return { accepted: true }
        },
      },
    }

    const hostRuntime = new MetisHostRuntime(
      [
        createDshEngineRuntime(dshCtx, {
          roleRegistry,
          sessionPolicyRegistry: policyRegistry,
          metisHome: tempRoot,
        }),
      ],
      {
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
        metisHome: tempRoot,
      },
    )

    // Create a continuable Metis-delegated DSH child and a one-shot Metis-delegated DSH child.
    const continuableChild = await hostRuntime.createSession({
      provider: 'dsh',
      cwd: '/repo/metis',
      roleId: 'explorer',
      origin: 'subagent',
      parentSessionId: 'dsh-parent',
      subagentMode: 'continuable',
      subagentLabel: 'Delegated Explorer',
      subagentName: 'explorer',
      delegationDepth: 1,
    })
    const oneShotChild = await hostRuntime.createSession({
      provider: 'dsh',
      cwd: '/repo/metis',
      roleId: 'reviewer',
      origin: 'subagent',
      parentSessionId: 'dsh-parent',
      subagentMode: 'one-shot',
      subagentLabel: 'Delegated Reviewer',
      subagentName: 'reviewer',
      delegationDepth: 1,
      isDelegatedTurn: true,
    })

    // 1. listSessions distinguishes `metis-delegation` vs `dsh-native` cleanly
    const listed = await hostRuntime.listSessions()
    const contSummary = listed.sessions.find((s) => s.sessionId === continuableChild.sessionId)
    const oneShotSummary = listed.sessions.find((s) => s.sessionId === oneShotChild.sessionId)
    const nativeSummary = listed.sessions.find((s) => s.sessionId === 'dsh-native-sub')
    assert.equal(contSummary?.origin, 'subagent')
    assert.equal(contSummary?.parentSessionId, 'dsh-parent')
    assert.equal(contSummary?.subagentSource, 'metis-delegation')
    assert.equal(oneShotSummary?.subagentSource, 'metis-delegation')
    assert.equal(nativeSummary?.origin, 'subagent')
    assert.equal(nativeSummary?.subagentSource, 'dsh-native')

    // 2. getSessionEvents uses `{ kind: 'session' }` for Metis-delegated DSH child and `{ kind: 'subagent' }` for DSH-native
    await hostRuntime.getSessionEvents({ sessionId: continuableChild.sessionId, sinceSeq: 0 })
    assert.deepEqual(eventsAddresses.at(-1), {
      kind: 'session',
      sessionId: continuableChild.sessionId,
    })

    await hostRuntime.getSessionEvents({ sessionId: 'dsh-native-sub', sinceSeq: 0 })
    assert.deepEqual(eventsAddresses.at(-1), {
      kind: 'subagent',
      parentSessionId: 'dsh-parent',
      childSessionId: 'dsh-native-sub',
      mode: 'continuable',
    })

    // 3. sendPrompt on continuable Metis-delegated DSH child routes to ordinary sessionController.prompt
    await hostRuntime.sendPrompt({
      sessionId: continuableChild.sessionId,
      text: 'Follow-up instruction',
      isSubagent: true,
      subagentMode: 'continuable',
    })
    assert.equal(sessionPrompts.length, 1)
    assert.equal(sessionPrompts[0]?.sessionId, continuableChild.sessionId)
    assert.equal(subagentPrompts.length, 0)

    // 4. One-shot Metis-delegated DSH child allows ONLY its initial delegated turn and blocks all subsequent prompts & wakeups
    await hostRuntime.sendDelegatedPrompt(oneShotChild.sessionId, 'Initial delegated brief')
    assert.equal(sessionPrompts.at(-1)?.sessionId, oneShotChild.sessionId)
    for (const attempt of [
      { sessionId: oneShotChild.sessionId, text: 'Omitted subagentMode', isSubagent: true },
      {
        sessionId: oneShotChild.sessionId,
        text: 'Desktop unknown mode',
        isSubagent: true,
        subagentMode: 'unknown',
      },
      {
        sessionId: oneShotChild.sessionId,
        text: 'Spoofed continuable mode',
        isSubagent: true,
        subagentMode: 'continuable',
      },
      { sessionId: oneShotChild.sessionId, text: 'Direct prompt omitting isSubagent' },
    ]) {
      await assert.rejects(
        () => hostRuntime.sendPrompt(attempt),
        (err: unknown) => err instanceof HostRuntimeError && err.code === 'SUBAGENT_READ_ONLY',
      )
    }
    await assert.rejects(
      () =>
        hostRuntime.sendWakeupNotification(oneShotChild.sessionId, {
          text: 'wakeup',
          displayText: 'wakeup',
          childSessionIds: [],
        }),
      (err: unknown) => err instanceof HostRuntimeError && err.code === 'SUBAGENT_READ_ONLY',
    )

    // 4b. Post-create config/permission/slash-command mutations are rejected as SUBAGENT_READ_ONLY on Metis-delegated DSH children
    await assert.rejects(
      () =>
        hostRuntime.setSessionConfig({
          sessionId: continuableChild.sessionId,
          provider: 'deepseek',
          model: 'deepseek-chat',
        }),
      (err: unknown) => err instanceof HostRuntimeError && err.code === 'SUBAGENT_READ_ONLY',
    )
    await assert.rejects(
      () =>
        hostRuntime.setPermissionMode({
          sessionId: continuableChild.sessionId,
          mode: 'full-access',
        }),
      (err: unknown) => err instanceof HostRuntimeError && err.code === 'SUBAGENT_READ_ONLY',
    )
    await assert.rejects(
      () =>
        hostRuntime.executeCommand({
          sessionId: continuableChild.sessionId,
          line: '/goal mutate',
        }),
      (err: unknown) => err instanceof HostRuntimeError && err.code === 'SUBAGENT_READ_ONLY',
    )

    // 5. sendPrompt on true DSH-native subagent still routes to subagents.prompt
    await hostRuntime.sendPrompt({
      sessionId: 'dsh-native-sub',
      text: 'Native follow-up',
      isSubagent: true,
      subagentMode: 'continuable',
    })
    assert.equal(subagentPrompts.length, 1)
    assert.equal(subagentPrompts[0]?.childSessionId, 'dsh-native-sub')

    // 6. cancelSession routes Metis-delegated DSH child to controller.cancel, DSH-native to subagents.interruptByUser
    await hostRuntime.cancelSession({ sessionId: continuableChild.sessionId, isSubagent: true })
    assert.deepEqual(sessionCancels, [continuableChild.sessionId])
    assert.deepEqual(subagentCancels, [])

    await hostRuntime.cancelSession({ sessionId: 'dsh-native-sub', isSubagent: true })
    assert.deepEqual(subagentCancels, ['dsh-native-sub'])
  } finally {
    safeRemoveTree(tempRoot)
  }
})

test('createSession rollback and delegation/delete cleanup unbind sessions-meta.json and archive failed DSH spawns', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'metis-create-rollback-'))
  try {
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(tempRoot, 'roles'),
      hostConfigDir: tempRoot,
    })
    const policyRegistry = new MetisSessionPolicyRegistry({
      metisHome: tempRoot,
      roleRegistry,
      now: () => 1700000000000,
    })

    const archivedCalls: Array<{ readonly sessionId: string; readonly stopActivity?: boolean }> = []
    const dshSessions = new Map<string, { readonly cwd: string }>()
    const acpDeletedIds: string[] = []
    const acpSessions = new Map<string, AcpSessionViewLike>()
    let dshSeq = 0
    let acpSeq = 0

    const dshCtx: DshHostContextLike = {
      agents: {
        get: (sid) =>
          dshSessions.has(sid)
            ? {
                id: sid,
                status: 'idle',
                session: {
                  id: sid,
                  header: { cwd: dshSessions.get(sid)?.cwd ?? '/repo/metis' },
                },
              }
            : undefined,
      },
      permissionPresets: {
        set: async () => {},
      },
      commands: {
        execute: async () => ({ result: { kind: 'success', text: '' } }),
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'dsh-parent', cwd: '/repo/metis', updatedAt: 1000, running: false },
            ...[...dshSessions.entries()].map(([sid, info]) => ({
              sessionId: sid,
              cwd: info.cwd,
              updatedAt: 2000,
              running: false,
            })),
          ],
        }),
        create: async (req) => {
          const sid = req.sessionId ?? `dsh-child-${++dshSeq}`
          dshSessions.set(sid, { cwd: req.cwd ?? '/repo/metis' })
          return { sessionId: sid }
        },
        selectModel: async (req) => {
          if (req.model === 'unavailable-model') {
            const err = new Error('Select an available model before sending a message.') as Error & {
              code: string
            }
            err.code = 'session/model-unavailable'
            throw err
          }
          return { selected: { provider: req.provider, model: req.model } }
        },
      },
      workspaceController: {
        archiveSession: async (req) => {
          archivedCalls.push(req)
          dshSessions.delete(req.sessionId)
          return { archivedSessionIds: [req.sessionId] }
        },
      },
    }

    const acpService: AcpEngineServiceLike = {
      listDrivers: () => [{ id: 'agy', name: 'AGY', available: true, enabled: true }],
      listSessions: () => [...acpSessions.values()],
      getSessionSummary: (sid) => acpSessions.get(sid),
      createSession: async (params) => {
        const sid = `acp-agy-child-${++acpSeq}`
        const view: AcpSessionViewLike = {
          sessionId: sid,
          driverId: params.driverId,
          cwd: params.cwd,
          state: 'idle',
          createdAtMs: 1000,
          lastActivityMs: 1000,
          archived: false,
          permissionMode: 'default',
          availableCommands: [],
          origin: params.origin,
          parentSessionId: params.parentSessionId,
          subagentMode: params.subagentMode,
          subagentSource: params.origin === 'subagent' ? 'metis-delegation' : undefined,
        }
        acpSessions.set(sid, view)
        return view
      },
      setConfigOption: async (params) => {
        if (params.value === 'broken-acp-model') {
          throw new HostRuntimeError(400, 'BAD_REQUEST', 'Unsupported ACP model')
        }
        return acpSessions.get(params.sessionId)
      },
      setPermissionMode: async () => ({}),
      deleteSession: async (sid) => {
        acpDeletedIds.push(sid)
        acpSessions.delete(sid)
        // Mirror real MetisAcpService.deleteSession unbinding before returning to MetisHostRuntime.
        policyRegistry.unbindSession(sid)
        return { deleted: true, affectedSessionIds: [sid] }
      },
    }

    const notifiedSessions: string[] = []
    const hostRuntime = new MetisHostRuntime(
      [
        createDshEngineRuntime(dshCtx, {
          roleRegistry,
          sessionPolicyRegistry: policyRegistry,
          metisHome: tempRoot,
        }),
        createAcpEngineRuntime(acpService, {
          roleRegistry,
          sessionPolicyRegistry: policyRegistry,
        }),
      ],
      {
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
        metisHome: tempRoot,
        eventBus: {
          notify: (sid: string) => {
            notifiedSessions.push(sid)
          },
          getVersion: () => 0,
          waitForChange: async () => ({ changed: false, version: 0 }),
        } as never,
      },
    )

    // 1. DSH createSession failing in setDshConfig rolls back sessions-meta.json and archives the blank session
    await assert.rejects(
      () =>
        hostRuntime.createSession({
          provider: 'dsh',
          cwd: '/repo/metis',
          roleId: 'reviewer',
          model: 'unavailable-model',
          origin: 'subagent',
          parentSessionId: 'dsh-parent',
          subagentMode: 'one-shot',
          subagentLabel: 'Failed Reviewer',
          subagentName: 'reviewer',
          delegationDepth: 1,
        }),
      /Select an available model before sending a message/,
    )
    assert.equal(policyRegistry.getSessionBinding('dsh-child-1'), undefined)
    assert.deepEqual(policyRegistry.listChildSessions('dsh-parent'), [])
    assert.deepEqual(archivedCalls, [{ sessionId: 'dsh-child-1', stopActivity: true }])

    // 2. ACP createSession failing in applyAcpConfig deletes the leaked ACP session
    await assert.rejects(
      () =>
        hostRuntime.createSession({
          provider: 'acp:agy',
          cwd: '/repo/metis',
          roleId: 'reviewer',
          model: 'broken-acp-model',
          origin: 'subagent',
          parentSessionId: 'dsh-parent',
          subagentMode: 'one-shot',
          subagentLabel: 'Failed ACP Reviewer',
          delegationDepth: 1,
        }),
      /Unsupported ACP model/,
    )
    assert.deepEqual(acpDeletedIds, ['acp-agy-child-1'])
    assert.equal(policyRegistry.getSessionBinding('acp-agy-child-1'), undefined)

    // 3. Delegation adapter DSH deleteSession tombstones in sessions-meta.json and hides binding & child
    const dshSpawned = await hostRuntime.createSession({
      provider: 'dsh',
      cwd: '/repo/metis',
      roleId: 'explorer',
      origin: 'subagent',
      parentSessionId: 'dsh-parent',
      subagentMode: 'one-shot',
      subagentLabel: 'SendPrompt Failed Child',
      delegationDepth: 1,
    })
    assert.ok(policyRegistry.getSessionBinding(dshSpawned.sessionId))
    const adapter = createDelegationHostRuntimeAdapter(hostRuntime)
    await adapter.deleteSession!(dshSpawned.sessionId)
    assert.equal(policyRegistry.getSessionBinding(dshSpawned.sessionId), undefined)
    assert.equal(policyRegistry.isSessionDeleted(dshSpawned.sessionId), true)
    assert.deepEqual(policyRegistry.listChildSessions('dsh-parent'), [])

    // 4. Permanent ACP deleteSession unbinds sessions-meta.json AND notifies DSH parent even when engine unbinds internally
    const acpSpawned = await hostRuntime.createSession({
      provider: 'acp:agy',
      cwd: '/repo/metis',
      roleId: 'explorer',
      origin: 'subagent',
      parentSessionId: 'dsh-parent',
      subagentMode: 'one-shot',
      subagentLabel: 'Deleted ACP Child',
      delegationDepth: 1,
    })
    assert.ok(policyRegistry.getSessionBinding(acpSpawned.sessionId))
    notifiedSessions.length = 0
    await hostRuntime.deleteSession({ sessionId: acpSpawned.sessionId, force: true })
    assert.equal(policyRegistry.getSessionBinding(acpSpawned.sessionId), undefined)
    assert.deepEqual(policyRegistry.listChildSessions('dsh-parent'), [])
    assert.ok(
      notifiedSessions.includes('dsh-parent'),
      'expected MetisHostRuntime.deleteSession to notify cross-engine DSH parent even when ACP service unbinds internally',
    )
  } finally {
    safeRemoveTree(tempRoot)
  }
})

function createControlledStreamingAcpChild() {
  let nextDrvId = 1
  const pendingPrompts = new Map<
    string,
    {
      readonly rpcId: number
      readonly driverSessionId: string
      readonly emitDelta: (text: string) => void
      readonly finish: () => void
    }
  >()
  const spawnImpl = (): ManagedChildProcess => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let buf = ''
    const send = (obj: unknown): void => {
      stdout.write(`${JSON.stringify(obj)}\n`)
    }
    stdin.setEncoding('utf8')
    stdin.on('data', (chunk: string) => {
      buf += chunk
      let idx: number
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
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
              agentCapabilities: { loadSession: true },
              authMethods: [],
            },
          })
        } else if (msg.method === 'session/new') {
          const driverSessionId = `drv-cat-${nextDrvId++}`
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: driverSessionId, configOptions: [], availableCommands: [] },
          })
        } else if (msg.method === 'session/prompt' && typeof msg.id === 'number') {
          const driverSessionId = String(msg.params?.sessionId ?? '')
          const rpcId = msg.id
          pendingPrompts.set(driverSessionId, {
            rpcId,
            driverSessionId,
            emitDelta: (text: string) => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: driverSessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text },
                  },
                },
              })
            },
            finish: () => {
              pendingPrompts.delete(driverSessionId)
              send({
                jsonrpc: '2.0',
                id: rpcId,
                result: { stopReason: 'end_turn' },
              })
            },
          })
        }
      }
    })
    return {
      stdin,
      stdout,
      kill: () => true,
    }
  }
  return { spawnImpl, pendingPrompts }
}

test('GET /api/metis/sessions catalogSeq long-poll: immediate list, <300ms wake on ACP state/subagent change, zero wake on assistant_delta, and 400 on invalid cursor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-catalog-lp-'))
  const eventBus = new SessionEventBus()
  const { spawnImpl, pendingPrompts } = createControlledStreamingAcpChild()
  const acpService = new MetisAcpService({
    configFile: join(dir, 'acp-engines.json'),
    eventBus,
    spawnImpl,
  })
  const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acpService)], {
    eventBus,
    coalesceMs: 0,
  })
  const handler = createHostRuntimeFetchHandler(hostRuntime)

  try {
    const created = await acpService.createSession({ driverId: 'agy', cwd: dir, title: 'Catalog Main' })
    const sid = created.sessionId

    // 1. Omitting afterCatalogSeq returns immediately with { sessions, catalogSeq } and Cache-Control: no-store
    const res1 = await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`))
    assert.equal(res1.status, 200)
    assert.equal(res1.headers.get('cache-control'), 'no-store')
    const body1 = (await res1.json()) as HostSessionsListResponse
    assert.equal(body1.sessions.length, 1)
    assert.equal(typeof body1.catalogSeq, 'number')
    assert.ok((body1.catalogSeq ?? 0) >= 1)
    assert.equal(body1.changed, undefined)

    // 2a. Hanging on current catalogSeq wakes in <300ms when background ACP session transitions idle -> running
    const t0 = Date.now()
    const wakeOnRunningPromise = handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=${body1.catalogSeq}&waitMs=5000`,
      ),
    )
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(eventBus.pendingCatalogWaiterCount(), 1)

    const promptPromise = acpService.sendPrompt({ sessionId: sid, text: 'start turn' })
    const wakeRes = await wakeOnRunningPromise
    const elapsedRunningMs = Date.now() - t0
    assert.equal(wakeRes.status, 200)
    assert.equal(wakeRes.headers.get('cache-control'), 'no-store')
    const wakeBody = (await wakeRes.json()) as HostSessionsListResponse
    assert.ok(
      elapsedRunningMs < 300,
      `expected catalog long-poll to wake in <300ms on idle->running, took ${elapsedRunningMs}ms`,
    )
    assert.equal(wakeBody.changed, true)
    assert.ok((wakeBody.catalogSeq ?? 0) > (body1.catalogSeq ?? 0))
    assert.equal(wakeBody.sessions.find((s) => s.sessionId === sid)?.state, 'running')

    // Wait briefly until the fake ACP child receives session/prompt
    for (let i = 0; i < 20 && pendingPrompts.size === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5))
    }
    const activeTurn = [...pendingPrompts.values()][0]
    assert.ok(activeTurn, 'expected in-flight ACP prompt')

    // 3. Streaming assistant_delta chunks MUST NOT bump catalogSeq or wake waitForCatalogChange
    const seqWhileRunning = eventBus.getCatalogSeq()
    const deltaWaitPromise = eventBus.waitForCatalogChange({
      afterCatalogSeq: seqWhileRunning,
      waitMs: 120,
      coalesceMs: 0,
    })
    for (let i = 0; i < 25; i += 1) {
      activeTurn.emitDelta(`tok-${i} `)
    }
    const deltaOutcome = await deltaWaitPromise
    assert.equal(deltaOutcome.result, 'timeout')
    assert.equal(deltaOutcome.catalogSeq, seqWhileRunning)
    assert.equal(eventBus.getCatalogSeq(), seqWhileRunning)

    // Complete turn so session returns to idle cleanly
    activeTurn.finish()
    await promptPromise

    // 2b. Hanging on current catalogSeq wakes in <300ms when a new ACP subagent session is created
    const seqBeforeSub = eventBus.getCatalogSeq()
    const tSub0 = Date.now()
    const wakeOnSubPromise = handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=${seqBeforeSub}&waitMs=5000`,
      ),
    )
    await new Promise((r) => setTimeout(r, 15))
    const subCreated = await acpService.createSession({
      driverId: 'agy',
      cwd: dir,
      title: 'Catalog Subagent',
      origin: 'subagent',
      parentSessionId: sid,
      subagentMode: 'one-shot',
    })
    const subWakeRes = await wakeOnSubPromise
    const elapsedSubMs = Date.now() - tSub0
    assert.equal(subWakeRes.status, 200)
    const subWakeBody = (await subWakeRes.json()) as HostSessionsListResponse
    assert.ok(
      elapsedSubMs < 300,
      `expected catalog long-poll to wake in <300ms on subagent create, took ${elapsedSubMs}ms`,
    )
    assert.equal(subWakeBody.changed, true)
    assert.ok((subWakeBody.catalogSeq ?? 0) > seqBeforeSub)
    assert.ok(subWakeBody.sessions.some((s) => s.sessionId === subCreated.sessionId))

    // 5. Invalid afterCatalogSeq=-1 or non-integer returns 400 BAD_REQUEST
    const badNegRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=-1`),
    )
    assert.equal(badNegRes.status, 400)
    const badNegBody = (await badNegRes.json()) as { code?: string }
    assert.equal(badNegBody.code, 'BAD_REQUEST')

    const badTextRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=abc`),
    )
    assert.equal(badTextRes.status, 400)
    const badTextBody = (await badTextRes.json()) as { code?: string }
    assert.equal(badTextBody.code, 'BAD_REQUEST')

    // Aborted long-poll returns fast with empty sessions & changed: false
    const abortCtrl = new AbortController()
    const curSeq = eventBus.getCatalogSeq()
    const abortReqPromise = handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=${curSeq}&waitMs=20000`,
        { signal: abortCtrl.signal },
      ),
    )
    await new Promise((r) => setTimeout(r, 15))
    abortCtrl.abort()
    const abortRes = await abortReqPromise
    assert.equal(abortRes.status, 200)
    assert.equal(abortRes.headers.get('cache-control'), 'no-store')
    const abortBody = (await abortRes.json()) as HostSessionsListResponse
    assert.deepEqual(abortBody, { sessions: [], catalogSeq: curSeq, changed: false })
    assert.equal(eventBus.pendingCatalogWaiterCount(), 0)
  } finally {
    await acpService.dispose()
    safeRemoveTree(dir)
  }
})

test('GET /api/metis/sessions anchors seqBefore prior to enumeration so concurrent changes are never missed, keeps cold DSH read-only, and DshEngineRuntime.sendWakeupNotification notifies bus', async () => {
  const eventBus = new SessionEventBus({ defaultCoalesceMs: 0, defaultCatalogCoalesceMs: 0 })
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  let resolveAgentCalls = 0
  let releaseSlowList!: () => void
  let slowListEntered!: () => void
  const slowListEnteredPromise = new Promise<void>((resolve) => {
    slowListEntered = resolve
  })
  let slowFirstList = true

  const dshSessions: Array<{ sessionId: string; cwd: string; running: boolean; title: string }> = [
    { sessionId: 'dsh-cold-1', cwd: '/tmp', running: false, title: 'Cold DSH' },
  ]
  const promptCalls: Array<{ sessionId: string; text: string }> = []
  const subagentPromptCalls: Array<{ childSessionId: string }> = []

  const ctx: DshHostContextLike = {
    sessionController: {
      list: async () => {
        if (slowFirstList) {
          slowFirstList = false
          const snapshot = dshSessions.map((item) => ({ ...item }))
          slowListEntered()
          await new Promise<void>((resolve) => {
            releaseSlowList = resolve
          })
          return { items: snapshot }
        }
        return { items: dshSessions.map((item) => ({ ...item })) }
      },
      resolveAgent: async () => {
        resolveAgentCalls += 1
        throw new Error('resolveAgent must never be called for passive listSessions')
      },
      prompt: async (req) => {
        promptCalls.push({ sessionId: req.sessionId, text: req.content[0]?.text ?? '' })
        return { accepted: true }
      },
    },
    subagents: {
      prompt: async (req) => {
        subagentPromptCalls.push({ childSessionId: req.childSessionId })
        return { messageId: 'sub-wake-1' }
      },
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
  }

  const dshRuntime = createDshEngineRuntime(ctx, { eventBus })
  const hostRuntime = new MetisHostRuntime([dshRuntime], { eventBus, coalesceMs: 0 })
  const handler = createHostRuntimeFetchHandler(hostRuntime)

  // 1. Race-safety test: mutation happens WHILE listSessions() is mid-flight
  const seqBeforeFirst = eventBus.getCatalogSeq()
  const firstListPromise = handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`))
  await slowListEnteredPromise

  // Concurrent session addition during enumeration bumps catalogSeq
  dshSessions.push({ sessionId: 'dsh-new-2', cwd: '/tmp', running: false, title: 'Concurrent DSH' })
  eventBus.notifyCatalog('dsh-new-2')
  assert.equal(eventBus.getCatalogSeq(), seqBeforeFirst + 1)

  releaseSlowList()
  const firstRes = await firstListPromise
  assert.equal(firstRes.status, 200)
  const firstBody = (await firstRes.json()) as HostSessionsListResponse
  // Returned catalogSeq MUST be anchored to seqBefore (pre-enumeration), NOT seqBefore + 1!
  assert.equal(firstBody.catalogSeq, seqBeforeFirst)
  assert.equal(firstBody.sessions.length, 1)

  // Next long-poll with afterCatalogSeq=firstBody.catalogSeq wakes IMMEDIATELY (0ms) and gets dsh-new-2!
  const tNext = Date.now()
  const nextRes = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=${firstBody.catalogSeq}&waitMs=5000`,
    ),
  )
  assert.equal(nextRes.status, 200)
  assert.ok(Date.now() - tNext < 200, 'next long-poll must wake immediately for concurrent mutation')
  const nextBody = (await nextRes.json()) as HostSessionsListResponse
  assert.equal(nextBody.changed, true)
  assert.equal(nextBody.catalogSeq, seqBeforeFirst + 1)
  assert.equal(nextBody.sessions.length, 2)
  assert.equal(resolveAgentCalls, 0, 'cold DSH sessions must remain strictly read-only')

  // 2. DSH passive session/event: streaming chunk does NOT bump catalogSeq, turn/start & turn/end DO
  const seqBeforeDshPassive = eventBus.getCatalogSeq()
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ sessionId: 'dsh-cold-1', event: { type: 'assistant/message', data: { text: 'delta' } } })
  }
  assert.equal(eventBus.getCatalogSeq(), seqBeforeDshPassive)
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ sessionId: 'dsh-cold-1', event: { type: 'turn/start' } })
  }
  assert.equal(eventBus.getCatalogSeq(), seqBeforeDshPassive + 1)
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ sessionId: 'dsh-cold-1', event: { type: 'turn/end', data: { reason: 'complete' } } })
  }
  assert.equal(eventBus.getCatalogSeq(), seqBeforeDshPassive + 2)

  // 3. DshEngineRuntime.sendWakeupNotification explicitly notifies both per-session bus & catalog state
  const notifiedIds: string[] = []
  const unsub = eventBus.subscribe((sid) => notifiedIds.push(sid))
  const seqBeforeWake = eventBus.getCatalogSeq()
  await hostRuntime.sendWakeupNotification('dsh-cold-1', { text: 'child finished' })
  assert.equal(promptCalls.length, 1)
  assert.ok(notifiedIds.includes('dsh-cold-1'))
  assert.equal(eventBus.getCatalogSeq(), seqBeforeWake + 1)

  // Also test continuable subagent wakeup branch
  dshSessions.push({
    sessionId: 'dsh-sub-cont',
    cwd: '/tmp',
    running: false,
    title: 'Continuable Sub',
    ...({ origin: 'subagent', subagentMode: 'continuable' } as Record<string, unknown>),
  })
  notifiedIds.length = 0
  const seqBeforeSubWake = eventBus.getCatalogSeq()
  await hostRuntime.sendWakeupNotification('dsh-sub-cont', { text: 'grandchild finished' })
  assert.equal(subagentPromptCalls.length, 1)
  assert.ok(notifiedIds.includes('dsh-sub-cont'))
  assert.equal(eventBus.getCatalogSeq(), seqBeforeSubWake + 1)
  unsub()
})

test('GET /api/metis/sessions returns caller afterCatalogSeq (not bumped catalogSeq) when aborted/disposed inside 150ms coalesce window', async () => {
  const eventBus = new SessionEventBus({ catalogCoalesceMs: 150 })
  const dshRuntime = {
    engineId: 'dsh',
    protocol: 'dsh' as const,
    supportsSessionId: () => false,
    listSessions: async () => ({ sessions: [] }),
    getSessionEvents: async () => {
      throw new Error('unused')
    },
    sendPrompt: async () => {
      throw new Error('unused')
    },
    cancelSession: async () => ({ ok: true as const }),
    respondPermission: async () => ({ ok: true as const }),
  }
  const hostRuntime = new MetisHostRuntime([dshRuntime as never], { eventBus, coalesceMs: 0 })
  const handler = createHostRuntimeFetchHandler(hostRuntime)

  const initialSeq = eventBus.getCatalogSeq()
  const hangingResPromise = handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}?afterCatalogSeq=${initialSeq}&waitMs=25000`,
    ),
  )
  await new Promise((r) => setTimeout(r, 10))

  // Mutation bumps catalogSeq inside the 150ms coalesce window, then server shuts down (dispose -> aborted)
  eventBus.notifyCatalog('s-bump')
  assert.equal(eventBus.getCatalogSeq(), initialSeq + 1)
  eventBus.dispose()

  const res = await hangingResPromise
  assert.equal(res.status, 200)
  const body = (await res.json()) as HostSessionsListResponse
  assert.deepEqual(body, {
    sessions: [],
    catalogSeq: initialSeq,
    changed: false,
  })
})

test('GET/PUT /api/metis/runtime/default-model round-trips, rejects invalid input with 400, and enforces explicit > role > hostDefault > fallback', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'metis-host-default-model-'))
  try {
    const defaultModelStore = new DefaultModelStore({
      metisHome: tempRoot,
      now: () => 1_700_000_000_123,
    })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(tempRoot, 'roles'),
      hostConfigDir: join(tempRoot, 'host'),
    })
    const baseWorker = roleRegistry.getRole('worker')!
    roleRegistry.saveRole({
      spec: {
        ...baseWorker,
        id: 'custom_no_preset',
        name: 'No Preset Role',
        description: 'Role with no model or engine preset',
        builtin: false,
        runtime: {},
      },
    })
    roleRegistry.saveRole({
      spec: {
        ...baseWorker,
        id: 'custom_role_preset',
        name: 'Preset Role',
        description: 'Role with explicit ACP preset',
        builtin: false,
        runtime: {
          preferredModel: 'acp:agy/gemini-4-neon',
          effort: 'xhigh',
        },
      },
    })

    const acpCreateCalls: Array<{
      driverId: string
      cwd: string
      model?: string
    }> = []
    const acpConfigCalls: Array<{ sessionId: string; configId: string; value: string | boolean }> = []
    const acpNotices: Array<{ sessionId: string; detail: string }> = []
    const acpSessions = new Map<string, AcpSessionViewLike>()
    let acpSeq = 0

    const fakeAcpService: AcpEngineServiceLike = {
      hasSession: (id) => acpSessions.has(id),
      hasDriver: (id) => id === 'agy',
      listEngines: async () => [
        {
          id: 'agy',
          displayName: 'Agy',
          enabled: true,
          status: 'ready',
          models: [
            { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
            { id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
          ],
        },
      ],
      listSessions: () => [...acpSessions.values()],
      getSessionSummary: (id) => acpSessions.get(id),
      getSessionEvents: () => ({ session: [...acpSessions.values()][0]!, events: [], nextSeq: 1 }),
      createSession: async (params) => {
        acpCreateCalls.push({
          driverId: params.driverId,
          cwd: params.cwd,
          ...(params.model ? { model: params.model } : {}),
        })
        const sessionId = `acp-agy-dm-${++acpSeq}`
        const view: AcpSessionViewLike = {
          sessionId,
          driverId: params.driverId,
          driverName: 'Agy',
          cwd: params.cwd,
          state: 'idle',
          archived: false,
          model: 'gemini-4-neon',
          thoughtLevel: 'high',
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
        }
        acpSessions.set(sessionId, view)
        return view
      },
      setConfigOption: async (params) => {
        acpConfigCalls.push({
          sessionId: params.sessionId,
          configId: params.configId,
          value: params.value,
        })
        const cur = acpSessions.get(params.sessionId)!
        if (params.configId === 'model' && params.value === 'unknown-model') {
          throw new Error('unsupported model')
        }
        const nextModel = params.configId === 'model' ? String(params.value) : cur.model ?? 'gemini-4-neon'
        const nextEffort =
          params.configId === 'thought_level'
            ? String(params.value)
            : params.configId === 'model'
              ? 'high'
              : cur.thoughtLevel ?? 'high'
        const nextOptions = [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: nextModel,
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
            currentValue: nextEffort,
            options:
              nextModel === 'gemini-4-carbon'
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
        acpSessions.set(params.sessionId, {
          ...cur,
          model: nextModel,
          thoughtLevel: nextEffort,
          configOptions: nextOptions,
        })
        return nextOptions
      },
      sendPrompt: async () => ({ turnId: 't1' }),
      cancelSession: () => {},
      respondPermission: () => {},
      appendSystemNotice: (sessionId, input) => {
        acpNotices.push({ sessionId, detail: input.detail })
      },
    }

    // DSH stub where single-session selectModel mutates global agentDefaultModel
    let globalDshDefault: DshModelSelectionLike = {
      provider: 'openai',
      model: 'gpt-4.1',
      reasoningEffort: 'medium',
    }
    const pinnedBySession = new Map<string, DshModelSelectionLike>()
    const selectModelCalls: DshSessionSelectModelRequestLike[] = []
    let dshSeq = 0
    const dshCtx: DshHostContextLike = {
      agentDefaultModel: {
        currentSelection: () => globalDshDefault,
      },
      commands: {
        list: () => [],
        execute: async () => ({ commandId: 'cmd-perm', result: { kind: 'success', text: 'ok' } }),
      },
      agents: {
        list: () => [],
        get: (id) => ({
          id,
          model: {
            current: () => pinnedBySession.get(id) ?? globalDshDefault,
            select: (sel) => {
              pinnedBySession.set(id, sel)
            },
          },
        }),
      },
      sessionController: {
        create: async () => ({ sessionId: `dsh-dm-${++dshSeq}` }),
        selectModel: async (req) => {
          selectModelCalls.push(req)
          const sel: DshModelSelectionLike = {
            provider: req.provider,
            model: req.model,
            ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
          }
          // Upstream DSH mutates global agentDefaultModel on every single-session selectModel!
          globalDshDefault = sel
          if (req.sessionId) pinnedBySession.set(req.sessionId, sel)
          return { selected: sel }
        },
        listSessions: async () => [],
      },
    }

    const hostRuntime = new MetisHostRuntime(
      [
        createAcpEngineRuntime(fakeAcpService, { roleRegistry }),
        createDshEngineRuntime(dshCtx, {
          roleRegistry,
          getHostDefaultModel: () => defaultModelStore.getDefaultModel(),
        }),
      ],
      {
        defaultModelStore,
        roleRegistry,
        metisHome: tempRoot,
      },
    )
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    // 1. GET/PUT /api/metis/runtime/default-model round-trip & 400 validation
    const getEmpty = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.defaultModel}`),
    )
    assert.equal(getEmpty.status, 200)
    assert.deepEqual(await getEmpty.json(), { ok: true, defaultModel: null })

    const putInvalid = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.defaultModel}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultModel: { provider: 'acp:agy', model: 'default' } }),
      }),
    )
    assert.equal(putInvalid.status, 400)

    const putValid = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.defaultModel}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          defaultModel: { provider: '', model: 'acp:agy/gemini-4-carbon', effort: 'high' },
        }),
      }),
    )
    assert.equal(putValid.status, 200)
    assert.deepEqual(await putValid.json(), {
      ok: true,
      defaultModel: {
        provider: 'acp:agy',
        model: 'gemini-4-carbon',
        effort: 'high',
      },
      updatedAtMs: 1_700_000_000_123,
    })

    // 2. Host default applies when no explicit model and role has no preset
    acpConfigCalls.length = 0
    const defaultCreated = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'custom_no_preset',
    })
    assert.equal(defaultCreated.session?.provider, 'acp:agy')
    assert.equal(defaultCreated.session?.model, 'gemini-4-carbon')
    assert.equal(defaultCreated.session?.effort, 'high')
    assert.equal(acpConfigCalls[0]?.configId, 'model')
    assert.equal(acpConfigCalls[0]?.value, 'gemini-4-carbon')

    // 3. Role preset overrides host default
    acpConfigCalls.length = 0
    const roleCreated = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'custom_role_preset',
    })
    assert.equal(roleCreated.session?.model, 'gemini-4-neon')
    assert.equal(roleCreated.session?.effort, 'xhigh')

    // 4. Explicit qualified model `acp:agy/gemini-4-carbon` overrides role preset AND strips prefix cleanly
    acpConfigCalls.length = 0
    const explicitCreated = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'custom_role_preset',
      model: 'acp:agy/gemini-4-carbon',
    })
    assert.equal(explicitCreated.session?.provider, 'acp:agy')
    assert.equal(explicitCreated.session?.model, 'gemini-4-carbon')
    assert.equal(acpConfigCalls[0]?.configId, 'model')
    assert.equal(acpConfigCalls[0]?.value, 'gemini-4-carbon')

    // 5. applyAcpConfig refreshes configOptions after switching model and skips incompatible xhigh on carbon
    acpConfigCalls.length = 0
    const configRes = await hostRuntime.setSessionConfig({
      sessionId: roleCreated.sessionId,
      model: 'acp:agy/gemini-4-carbon',
      reasoningEffort: 'xhigh',
    })
    assert.equal(configRes.ok, true)
    assert.equal(configRes.model, 'gemini-4-carbon')
    assert.equal(configRes.reasoningEffort, 'high')
    assert.deepEqual(
      acpConfigCalls.map((c) => ({ configId: c.configId, value: c.value })),
      [{ configId: 'model', value: 'gemini-4-carbon' }],
      'must not send incompatible xhigh to carbon after refreshing configOptions',
    )

    // 6. DSH isolation: single-session DSH selectModel never mutates DefaultModelStore,
    //    and new DSH sessions lock to DefaultModelStore rather than polluted agentDefaultModel.
    defaultModelStore.saveDefaultModel({
      provider: 'openai',
      model: 'gpt-4.1',
      effort: 'medium',
    })
    const dsh1 = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'custom_no_preset',
    })
    assert.equal(pinnedBySession.get(dsh1.sessionId)?.model, 'gpt-4.1')

    await hostRuntime.setSessionConfig({
      sessionId: dsh1.sessionId,
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'low',
    })
    // Upstream agentDefaultModel was mutated by DSH, but DefaultModelStore MUST remain untouched!
    assert.equal(globalDshDefault.model, 'deepseek-chat')
    assert.deepEqual(defaultModelStore.getDefaultModel(), {
      provider: 'openai',
      model: 'gpt-4.1',
      effort: 'medium',
    })

    const dsh2 = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'custom_no_preset',
    })
    assert.equal(pinnedBySession.get(dsh2.sessionId)?.provider, 'openai')
    assert.equal(pinnedBySession.get(dsh2.sessionId)?.model, 'gpt-4.1')

    // 7. Unrecognized ACP role preset model emits passive system notice instead of failing silently
    roleRegistry.saveRole({
      spec: {
        ...baseWorker,
        id: 'custom_bad_preset',
        name: 'Bad Preset Role',
        description: 'Role referencing unknown ACP model',
        builtin: false,
        runtime: {
          preferredModel: 'acp:agy/unknown-model',
        },
      },
    })
    acpNotices.length = 0
    await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'custom_bad_preset',
    })
    assert.ok(
      acpNotices.some((n) => n.detail.includes('unknown-model')),
      'expected passive system notice when role preset model is rejected by ACP engine',
    )
  } finally {
    safeRemoveTree(tempRoot)
  }
})

test('HostRuntime.createSession skips unavailable ACP hostDefault, strips sentinel model="default" on DSH, and routes DSH-preset roles away from fallback ACP', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'metis-host-default-fallback-'))
  try {
    const defaultModelStore = new DefaultModelStore({ metisHome: tempRoot })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(tempRoot, 'roles'),
      hostConfigDir: join(tempRoot, 'host'),
    })
    const baseWorker = roleRegistry.getRole('worker')!
    roleRegistry.saveRole({
      spec: {
        ...baseWorker,
        id: 'plain_role',
        name: 'Plain Role',
        description: 'Role without model preset',
        builtin: false,
        runtime: {},
      },
    })
    roleRegistry.saveRole({
      spec: {
        ...baseWorker,
        id: 'dsh_preset_role',
        name: 'DSH Preset Role',
        description: 'Role pinned to DSH openai/gpt-5',
        builtin: false,
        runtime: {
          preferredModel: 'openai/gpt-5',
        },
      },
    })

    let agyEnabled = false
    let agyStatus: 'ready' | 'disabled' = 'disabled'
    const acpCreateCalls: Array<{ driverId: string; model?: string }> = []
    const dshSelectCalls: Array<{ sessionId: string; provider: string; model: string }> = []
    let dshSeq = 0

    const fakeAcpService: AcpEngineServiceLike = {
      hasSession: () => false,
      hasDriver: (id) => id === 'agy',
      listEngines: async () => [
        {
          id: 'agy',
          displayName: 'Agy',
          enabled: agyEnabled,
          status: agyStatus,
          models: [{ id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' }],
        },
      ],
      listSessions: () => [],
      getSessionSummary: () => undefined,
      getSessionEvents: () => ({
        session: {
          sessionId: 'unused',
          driverId: 'agy',
          driverName: 'Agy',
          cwd: tempRoot,
          state: 'idle',
          archived: false,
        },
        events: [],
        nextSeq: 1,
      }),
      createSession: async (params) => {
        acpCreateCalls.push({ driverId: params.driverId, ...(params.model ? { model: params.model } : {}) })
        if (!agyEnabled) {
          throw new Error('ACP engine is disabled')
        }
        return {
          sessionId: 'acp-agy-live-1',
          driverId: params.driverId,
          driverName: 'Agy',
          cwd: params.cwd,
          state: 'idle',
          archived: false,
          model: params.model ?? 'gemini-4-carbon',
        }
      },
      setConfigOption: async () => [],
      sendPrompt: async () => {},
      cancelSession: async () => {},
      respondPermission: async () => {},
      archiveSession: async () => {},
      restoreSession: async () => {},
      deleteSession: async () => {},
      renameSession: async () => {},
    }

    const dshAgents = new Map<string, Record<string, unknown>>()
    const fakeDshCtx = {
      sessionController: {
        create: async (opts?: { cwd?: string }) => {
          const sessionId = `dsh-fb-${++dshSeq}`
          dshAgents.set(sessionId, {
            id: sessionId,
            cwd: opts?.cwd ?? tempRoot,
            permissionMode: 'default',
            setPermissionMode: () => {},
            config: {},
          })
          return { sessionId }
        },
        selectModel: async (req: { sessionId: string; provider: string; model: string }) => {
          dshSelectCalls.push(req)
        },
        list: async () => [],
      },
      agents: {
        list: () => [...dshAgents.values()],
        get: (id: string) => dshAgents.get(id),
      },
      commands: {
        list: () => [],
        execute: async () => ({ commandId: 'noop', result: { kind: 'success', text: 'ok' } }),
      },
    }

    const dshRuntime = createDshEngineRuntime(fakeDshCtx, {
      roleRegistry,
      getHostDefaultModel: () => defaultModelStore.getDefaultModel(),
    })
    const acpRuntime = createAcpEngineRuntime(fakeAcpService, { roleRegistry })
    const hostRuntime = new MetisHostRuntime([dshRuntime, acpRuntime], {
      roleRegistry,
      defaultModelStore,
    })

    // 1. Disabled ACP hostDefault -> skips unavailable ACP and falls back cleanly to DSH
    defaultModelStore.saveDefaultModel({
      provider: 'acp:agy',
      model: 'gemini-4-carbon',
      effort: 'high',
    })
    const fallbackRes1 = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'plain_role',
    })
    assert.ok(fallbackRes1.sessionId.startsWith('dsh-fb-'))
    assert.equal(acpCreateCalls.length, 0)

    // 2. Uninstalled ACP hostDefault (acp:codex) -> skips and falls back cleanly to DSH
    defaultModelStore.saveDefaultModel({
      provider: 'acp:codex',
      model: 'gpt-5-codex',
    })
    const fallbackRes2 = await hostRuntime.createSession({
      cwd: tempRoot,
      roleId: 'plain_role',
    })
    assert.ok(fallbackRes2.sessionId.startsWith('dsh-fb-'))
    assert.equal(acpCreateCalls.length, 0)

    // 3. Explicit provider='dsh', model='default' with no hostDefault -> strips literal 'default'
    defaultModelStore.saveDefaultModel(null)
    dshSelectCalls.length = 0
    const sentinelRes = await hostRuntime.createSession({
      cwd: tempRoot,
      provider: 'dsh',
      model: 'default',
      roleId: 'plain_role',
    })
    assert.ok(sentinelRes.sessionId.startsWith('dsh-fb-'))
    assert.ok(
      dshSelectCalls.every((c) => c.model !== 'default'),
      'sentinel model="default" must never be forwarded to DSH selectModel',
    )

    // 4. Symmetric role preset routing: Work fallback provider='acp:agy' with a DSH-preset role routes to DSH
    agyEnabled = true
    agyStatus = 'ready'
    dshSelectCalls.length = 0
    acpCreateCalls.length = 0
    const dshPresetRes = await hostRuntime.createSession({
      cwd: tempRoot,
      provider: 'acp:agy',
      roleId: 'dsh_preset_role',
    })
    assert.ok(
      dshPresetRes.sessionId.startsWith('dsh-fb-'),
      'DSH-preset role must route to DSH even when caller passed fallback ACP provider',
    )
    assert.equal(acpCreateCalls.length, 0)
    assert.ok(
      dshSelectCalls.some((c) => c.provider === 'openai' && c.model === 'gpt-5'),
      'DSH-preset role model openai/gpt-5 must be applied on DSH session',
    )
  } finally {
    safeRemoveTree(tempRoot)
  }
})
