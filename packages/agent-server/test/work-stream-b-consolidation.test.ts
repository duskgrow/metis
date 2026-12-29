import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  METIS_RUNTIME_ROUTES,
  METIS_WORK_ROUTES,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostSessionSummary,
  type HostSystemExecutionTurnRequest,
  type MetisRoleSpec,
  type WorkDetailResponse,
} from '@metis/protocol'
import {
  getWorkMcpToolDefinitions,
  getWorkMcpToolsByteSize,
  measureWorkMcpToolsBytes,
} from '@metis/work-core'
import {
  METIS_WORK_TOOL_SPECS,
  apply as applyMetisAgentBase,
  type DshNativeToolDefinitionLike,
} from '../../agent-base/src/index.ts'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { AgyRoleCompiler } from '../src/agy-role-compiler.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type AcpEngineServiceLike,
  type AcpSessionViewLike,
  type DshHostContextLike,
  type DshSessionPromptRequestLike,
} from '../src/host-runtime.ts'
import {
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
} from '../src/host-runtime-events.ts'
import {
  getCapabilityMcpTools,
  getCapabilityMcpToolsByteSize,
} from '../src/metis-capability-mcp-shim.ts'
import {
  MetisDelegationService,
  type DelegationHostRuntimeLike,
} from '../src/metis-delegation-service.ts'
import { BUILTIN_METIS_ROLES, MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  MetisWorkService,
  createWorkFetchHandler,
  type MetisWorkHostRuntimeLike,
} from '../src/work-http.ts'
import { resolveWorkToolPolicyForMetisRole } from '../src/work-tool-policy.ts'

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initTempGitRepo(rootDir: string): void {
  mkdirSync(rootDir, { recursive: true })
  git(rootDir, ['init', '-b', 'main'])
  git(rootDir, ['config', 'user.email', 'test@metis.local'])
  git(rootDir, ['config', 'user.name', 'Metis Test'])
  mkdirSync(join(rootDir, 'src'), { recursive: true })
  writeFileSync(join(rootDir, 'src', 'owned.ts'), 'export const value = 1\n', 'utf8')
  for (let i = 1; i <= 8; i += 1) {
    writeFileSync(join(rootDir, 'src', `peer-mod-${i}.ts`), `export const p${i} = ${i}\n`, 'utf8')
  }
  git(rootDir, ['add', '.'])
  git(rootDir, ['commit', '-m', 'initial commit'])
}

interface FakeDshSessionHarness {
  readonly ctx: DshHostContextLike
  readonly prompts: DshSessionPromptRequestLike[]
  readonly rawEventsBySession: Map<string, Array<Record<string, unknown>>>
  readonly createdSessions: string[]
}

function createFakeDshSessionHarness(cwd: string): FakeDshSessionHarness {
  let seq = 1
  const prompts: DshSessionPromptRequestLike[] = []
  const rawEventsBySession = new Map<string, Array<Record<string, unknown>>>()
  const createdSessions: string[] = []
  const liveAgents = new Map<string, { id: string; session: { id: string } }>()

  const ctx: DshHostContextLike = {
    agents: {
      list: () => [...liveAgents.values()],
      get: (id) => liveAgents.get(id),
    },
    workspaceRegistry: {
      listWorkspaces: () => [{ id: 'ws-1', path: cwd, name: 'ws' }],
      listSessions: () =>
        createdSessions.map((id) => ({
          id,
          cwd,
          title: id,
          status: 'idle',
          updatedAt: new Date().toISOString(),
        })),
    },
    workspaceController: {
      archiveSession: async (req) => ({ archivedSessionIds: [req.sessionId] }),
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        const agent = liveAgents.get(sessionId)
        return agent
          ? { agent }
          : { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } }
      },
      create: async (req) => {
        const id = `dsh-sess-${seq++}`
        createdSessions.push(id)
        liveAgents.set(id, { id, session: { id } })
        rawEventsBySession.set(id, [])
        return { sessionId: id, cwd: req.cwd ?? cwd }
      },
      prompt: async (req) => {
        prompts.push(req)
        const list = rawEventsBySession.get(req.sessionId) ?? []
        const nextSeq = list.length + 1
        list.push({
          seq: nextSeq,
          type: 'user/message',
          data: { content: req.content },
          timestamp: Date.now(),
        })
        rawEventsBySession.set(req.sessionId, list)
        return { accepted: true }
      },
      events: async (req) => {
        const list = rawEventsBySession.get(req.sessionId) ?? []
        return {
          items: list.filter((e) => Number(e.seq) > (req.afterSeq ?? 0)),
          latestSeq: list.length,
        }
      },
      selectModel: async () => ({ ok: true }),
    },
  }

  return { ctx, prompts, rawEventsBySession, createdSessions }
}

interface FakeAcpSessionHarness {
  readonly service: AcpEngineServiceLike
  readonly sentPrompts: Array<{
    readonly sessionId: string
    readonly text: string
    readonly promptOrigin?: string
    readonly executionContextWireText?: string
    readonly wrapUserMessageEnvelope?: boolean
    readonly executionContextNotice?: string
  }>
  readonly rawEventsBySession: Map<string, Array<Record<string, unknown>>>
}

function createFakeAcpSessionHarness(cwd: string): FakeAcpSessionHarness {
  let seq = 1
  const sentPrompts: FakeAcpSessionHarness['sentPrompts'] = []
  const rawEventsBySession = new Map<string, Array<Record<string, unknown>>>()
  const sessions = new Map<string, AcpSessionViewLike>()

  const service: AcpEngineServiceLike = {
    hasSession: (id) => sessions.has(id),
    hasDriver: (driverId) => driverId === 'agy',
    listEngines: async () => [
      {
        engineId: 'acp:agy',
        driverId: 'agy',
        label: 'Agy ACP',
        enabled: true,
        available: true,
        binary: 'agy',
      },
    ],
    listSessions: () => [...sessions.values()],
    getSessionSummary: (id) => sessions.get(id),
    setPermissionMode: async () => ({ ok: true }),
    createSession: async (req) => {
      const sessionId = `acp-sess-${seq++}`
      const view: AcpSessionViewLike = {
        sessionId,
        engineId: `acp:${req.driverId}`,
        driverId: req.driverId,
        title: req.title ?? sessionId,
        cwd: req.cwd ?? cwd,
        state: 'idle',
        archived: false,
        lastActivityMs: Date.now(),
      }
      sessions.set(sessionId, view)
      rawEventsBySession.set(sessionId, [])
      return view
    },
    startPromptAsync: async (req, internalOpts) => {
      sentPrompts.push({
        sessionId: req.sessionId,
        text: req.text ?? '',
        ...(internalOpts?.promptOrigin ? { promptOrigin: internalOpts.promptOrigin } : {}),
        ...(internalOpts?.executionContextWireText
          ? { executionContextWireText: internalOpts.executionContextWireText }
          : {}),
        ...(internalOpts?.wrapUserMessageEnvelope !== undefined
          ? { wrapUserMessageEnvelope: internalOpts.wrapUserMessageEnvelope }
          : {}),
        ...(internalOpts?.executionContextNotice
          ? { executionContextNotice: internalOpts.executionContextNotice.detail }
          : {}),
      })
      const list = rawEventsBySession.get(req.sessionId) ?? []
      if (internalOpts?.promptOrigin === 'system_execution') {
        if (internalOpts.executionContextNotice) {
          list.push({
            seq: list.length + 1,
            event: {
              kind: 'system_notice',
              timestampMs: Date.now(),
              label: internalOpts.executionContextNotice.label,
              detail: internalOpts.executionContextNotice.detail,
            },
          })
        }
      } else {
        if (internalOpts?.executionContextNotice) {
          list.push({
            seq: list.length + 1,
            event: {
              kind: 'system_notice',
              timestampMs: Date.now(),
              label: internalOpts.executionContextNotice.label,
              detail: internalOpts.executionContextNotice.detail,
            },
          })
        }
        list.push({
          seq: list.length + 1,
          event: {
            kind: 'user_message',
            timestampMs: Date.now(),
            text: req.text ?? '',
          },
        })
      }
      rawEventsBySession.set(req.sessionId, list)
      return { accepted: true, queued: false }
    },
    cancelSession: async () => {},
    getSessionEvents: (sessionId) => {
      const list = rawEventsBySession.get(sessionId) ?? []
      return { events: list as never[], latestSeq: list.length }
    },
    archiveSession: async () => ({ ok: true }),
    restoreSession: async () => ({ ok: true }),
    deleteSession: async (sessionId) => {
      sessions.delete(sessionId)
      rawEventsBySession.delete(sessionId)
      return { ok: true }
    },
  }

  return { service, sentPrompts, rawEventsBySession }
}

describe('Stream B: Work OS Flow, Execution Context Injection, D2/D3 & Automated Active<->Review Loop', () => {
  it('1. Keeps System Prompt static (zero # Work Context on DSH & ACP), binds workId atomically on POST /api/metis/sessions, injects <METIS_EXECUTION_CONTEXT>+<USER_MESSAGE> with zero UI XML leakage, supports restart cursor recovery, and exposes includeContextPreview=1', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-stream-b-ctx-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const dshHarness = createFakeDshSessionHarness(workspace)
    const acpHarness = createFakeAcpSessionHarness(workspace)
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })

    const hostRuntime = new MetisHostRuntime(
      [
        createDshEngineRuntime(dshHarness.ctx, { sessionPolicyRegistry: policyRegistry }),
        createAcpEngineRuntime(acpHarness.service, { sessionPolicyRegistry: policyRegistry }),
      ],
      {
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
      },
    )

    const workService = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      hostRuntime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
    })
    hostRuntime.setWorkSessionBridge(workService.asWorkSessionExecutionBridge())

    const runtimeHandler = createHostRuntimeFetchHandler(hostRuntime)
    const workHandler = createWorkFetchHandler(workService)

    try {
      const createdWork = (
        await workService.createItem({
          title: 'Context Injection Feature',
          summary: 'Initial summary',
          livingSpec: 'Initial living spec v1',
          status: 'shaping',
          acceptance: ['Zero XML in user bubble', 'Zero-byte unchanged turns'],
        })
      ).body.work

      // 1a. Verify GET /api/metis/work/item?includeContextPreview=1&previewRoleId=planner
      const previewRes = await workHandler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.item}?id=${encodeURIComponent(createdWork.id)}&includeContextPreview=1&previewRoleId=planner`,
        ),
      )
      assert.equal(previewRes.status, 200)
      const previewBody = (await previewRes.json()) as WorkDetailResponse
      assert.ok(previewBody.contextPreview)
      assert.equal(previewBody.contextPreview.workId, createdWork.id)
      assert.equal(previewBody.contextPreview.roleId, 'planner')
      assert.ok(previewBody.contextPreview.text.includes('Initial living spec v1'))
      assert.ok(previewBody.contextPreview.byteLength <= 3_600)

      // 1b. Atomic POST /api/metis/sessions validation: unknown workId -> 404, sidecar+workId -> 400 (0 orphan sessions)
      const beforeCount = dshHarness.createdSessions.length
      const badWorkRes = await runtimeHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'dsh', cwd: workspace, roleId: 'orchestrator', workId: 'wrk_nonexistent' }),
        }),
      )
      assert.equal(badWorkRes.status, 404)
      assert.equal(dshHarness.createdSessions.length, beforeCount, '404 workId must not create orphan DSH session')

      const badSidecarRes = await runtimeHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'dsh',
            cwd: workspace,
            roleId: 'explorer',
            origin: 'sidecar',
            workId: createdWork.id,
          }),
        }),
      )
      assert.equal(badSidecarRes.status, 400)
      assert.equal(dshHarness.createdSessions.length, beforeCount, 'sidecar+workId must not create orphan DSH session')

      // 1c. Create DSH session pre-bound to workId
      const dshCreateRes = await runtimeHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            provider: 'dsh',
            cwd: workspace,
            roleId: 'orchestrator',
            workId: createdWork.id,
          }),
        }),
      )
      assert.equal(dshCreateRes.status, 200)
      const dshCreated = (await dshCreateRes.json()) as HostCreateSessionResponse
      assert.equal(dshCreated.session.workId, createdWork.id)
      assert.equal(dshCreated.session.workContextMeta?.deliveryMode, 'pending_first_turn')
      assert.equal(dshCreated.session.workContextMeta?.injected, false)

      // System Prompt (DSH + ACP) MUST have ZERO `# Work Context`
      const dshProvider = policyRegistry.asAgentBaseProvider()
      const dshPromptSections = dshProvider.getPromptSections(dshCreated.sessionId) ?? []
      const dshPromptCombined = dshPromptSections.map((s) => `${s.id}\n${s.content}`).join('\n')
      assert.equal(dshPromptCombined.includes('# Work Context'), false)
      assert.equal(dshPromptCombined.includes('metis-work-context'), false)

      const agyCompiler = new AgyRoleCompiler({
        overlayDir: join(tempDir, 'overlay'),
        policiesDir: join(tempDir, 'policies'),
      })
      const orchRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
      const compiledAgy = agyCompiler.compileRole(orchRole, DEFAULT_GLOBAL_PERMISSION_BASELINE, {
        allRoles: BUILTIN_METIS_ROLES,
        delegationDepth: 0,
        workBound: true,
      })
      const agyPromptMd = compiledAgy.meta.antigravity.systemPrompt.append
      assert.equal(agyPromptMd.includes('# Work Context'), false)
      assert.equal(agyPromptMd.includes('reviewer'), false, 'Work-bound ACP <DELEGATION_ROSTER> must omit reviewer')

      // 1d. DSH Turn 1 -> work_snapshot + <USER_MESSAGE> on wire, ZERO XML in normalized user bubble
      const dshWireParts = (req: DshSessionPromptRequestLike): string[] =>
        (req.content ?? [])
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)

      await hostRuntime.sendPrompt({
        sessionId: dshCreated.sessionId,
        text: '请帮我确认当前方案',
      })
      assert.equal(dshHarness.prompts.length, 1)
      const turn1Parts = dshWireParts(dshHarness.prompts[0]!)
      assert.equal(turn1Parts.length, 2)
      assert.ok(turn1Parts[0]!.includes('<METIS_EXECUTION_CONTEXT kind="work_snapshot"'))
      assert.ok(turn1Parts[0]!.includes('Initial living spec v1'))
      assert.equal(turn1Parts[1], '<USER_MESSAGE>\n请帮我确认当前方案\n</USER_MESSAGE>')

      const dshNorm1 = normalizeDshEventsToMetis(
        dshCreated.sessionId,
        dshHarness.rawEventsBySession.get(dshCreated.sessionId) ?? [],
      )
      assert.equal(dshNorm1.length, 1)
      assert.equal(dshNorm1[0]?.kind, 'user_message')
      assert.equal(
        (dshNorm1[0] as { text?: string }).text,
        '请帮我确认当前方案',
        'DSH user display bubble must have ZERO <METIS_EXECUTION_CONTEXT> or <USER_MESSAGE> XML',
      )

      // 1e. DSH Turn 2 unchanged -> 0-byte injection (no system-reminder, no <USER_MESSAGE> wrapper)
      await hostRuntime.sendPrompt({
        sessionId: dshCreated.sessionId,
        text: '继续说明细节',
      })
      const turn2Parts = dshWireParts(dshHarness.prompts[1]!)
      assert.deepEqual(turn2Parts, ['继续说明细节'])

      // 1f. Mutate livingSpec -> DSH Turn 3 delivers work_delta
      await workService.updateItem({
        id: createdWork.id,
        livingSpec: 'Updated living spec v2 with new constraint',
      })
      await hostRuntime.sendPrompt({
        sessionId: dshCreated.sessionId,
        text: '按新版 spec 检查',
      })
      const turn3Parts = dshWireParts(dshHarness.prompts[2]!)
      assert.equal(turn3Parts.length, 2)
      assert.ok(turn3Parts[0]!.includes('<METIS_EXECUTION_CONTEXT kind="work_delta"'))
      assert.ok(turn3Parts[0]!.includes('Updated living spec v2'))
      assert.equal(turn3Parts[1], '<USER_MESSAGE>\n按新版 spec 检查\n</USER_MESSAGE>')

      // 1g. Stage transition shaping -> active + sendSystemExecutionTurn -> work_transition & system_notice (no fake user bubble)
      workService.getKernel().transitionWork(createdWork.id, 'active', {
        reason: 'spec_approved',
      })
      await hostRuntime.sendSystemExecutionTurn(dshCreated.sessionId, {
        kind: 'work_transition',
        workId: createdWork.id,
        fromStage: 'shaping',
        transitionReason: 'stage_handoff',
        handoffSummary: '方案已定稿，移交编排执行',
      })
      const turn4Parts = dshWireParts(dshHarness.prompts[3]!)
      assert.equal(turn4Parts.length, 1)
      assert.ok(turn4Parts[0]!.includes('<METIS_EXECUTION_CONTEXT kind="work_transition"'))
      assert.ok(turn4Parts[0]!.includes('from="shaping"'))
      assert.ok(turn4Parts[0]!.includes('to="active"'))
      assert.equal(turn4Parts.join('\n').includes('<USER_MESSAGE>'), false)

      const dshNormAll = normalizeDshEventsToMetis(
        dshCreated.sessionId,
        dshHarness.rawEventsBySession.get(dshCreated.sessionId) ?? [],
      )
      const lastEvent = dshNormAll.at(-1)
      assert.equal(lastEvent?.kind, 'system_notice', 'System execution turn must render as system_notice, never user_message')
      assert.equal(JSON.stringify(lastEvent).includes('<METIS_EXECUTION_CONTEXT'), false)

      // 1h. Restart recovery: fresh policyRegistry + fresh hostRuntime read persisted cursor from sessions-meta.json
      const restartedPolicy = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      const cursorAfterRestart = restartedPolicy.getWorkDeliveryCursor(dshCreated.sessionId)
      assert.ok(cursorAfterRestart?.lastDeliveredWorkHash)
      assert.equal(cursorAfterRestart?.lastDeliveredWorkStage, 'active')
      const restartedHost = new MetisHostRuntime(
        [
          createDshEngineRuntime(dshHarness.ctx, { sessionPolicyRegistry: restartedPolicy }),
          createAcpEngineRuntime(acpHarness.service, { sessionPolicyRegistry: restartedPolicy }),
        ],
        {
          roleRegistry,
          sessionPolicyRegistry: restartedPolicy,
        },
      )
      const restartedWorkService = new MetisWorkService({
        metisHome,
        roleRegistry,
        sessionPolicyRegistry: restartedPolicy,
        hostRuntime: restartedHost,
        sessionEventBus,
        listRegisteredWorkspaces: () => [workspace],
        hygieneIntervalMs: 0,
      })
      restartedHost.setWorkSessionBridge(restartedWorkService.asWorkSessionExecutionBridge())
      try {
        // Unchanged after restart -> 0-byte injection
        await restartedHost.sendPrompt({
          sessionId: dshCreated.sessionId,
          text: '重启后未变更的一轮',
        })
        assert.deepEqual(dshWireParts(dshHarness.prompts.at(-1)!), ['重启后未变更的一轮'])

        // Mutate offline -> next turn injects work_delta
        await restartedWorkService.updateItem({
          id: createdWork.id,
          livingSpec: 'Offline mutation v3 after restart',
        })
        await restartedHost.sendPrompt({
          sessionId: dshCreated.sessionId,
          text: '重启后检测到变更',
        })
        assert.ok(
          dshWireParts(dshHarness.prompts.at(-1)!)[0]!.includes(
            '<METIS_EXECUTION_CONTEXT kind="work_delta"',
          ),
        )
      } finally {
        await restartedWorkService.dispose()
      }

      // 1i. ACP parity: Turn 1 work_snapshot + <USER_MESSAGE>, pure user display event, Turn 2 0-byte, sendSystemExecutionTurn -> system_notice
      const acpCreated = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: workspace,
        roleId: 'orchestrator',
        workId: createdWork.id,
      })
      await hostRuntime.sendPrompt({
        sessionId: acpCreated.sessionId,
        text: 'ACP 首轮消息',
      })
      assert.equal(acpHarness.sentPrompts.length, 1)
      assert.ok(
        acpHarness.sentPrompts[0]?.executionContextWireText?.includes(
          '<METIS_EXECUTION_CONTEXT kind="work_snapshot"',
        ),
      )
      assert.equal(acpHarness.sentPrompts[0]?.wrapUserMessageEnvelope, true)
      const acpEvs1 = normalizeAcpEventsToMetis(
        acpCreated.sessionId,
        (acpHarness.rawEventsBySession.get(acpCreated.sessionId) ?? []) as never[],
      )
      assert.equal(acpEvs1.length, 1)
      assert.equal(acpEvs1[0]?.kind, 'user_message')
      assert.equal((acpEvs1[0] as { text?: string }).text, 'ACP 首轮消息')

      await hostRuntime.sendPrompt({
        sessionId: acpCreated.sessionId,
        text: 'ACP 第二轮无变更',
      })
      assert.equal(acpHarness.sentPrompts[1]?.executionContextWireText, undefined)

      await hostRuntime.sendSystemExecutionTurn(acpCreated.sessionId, {
        kind: 'review_feedback',
        workId: createdWork.id,
        reviewFeedback: {
          round: 1,
          maxRounds: 3,
          verdict: 'changes_requested',
          summary: 'Fix boundary check',
          findings: ['Missing empty array guard'],
        },
      })
      const acpSys = acpHarness.sentPrompts[2]!
      assert.equal(acpSys.promptOrigin, 'system_execution')
      assert.ok(acpSys.executionContextWireText?.includes('<METIS_EXECUTION_CONTEXT kind="review_feedback"'))
      assert.ok(acpSys.executionContextWireText?.includes('round="1/3"'))
      const acpEvsAll = normalizeAcpEventsToMetis(
        acpCreated.sessionId,
        (acpHarness.rawEventsBySession.get(acpCreated.sessionId) ?? []) as never[],
      )
      assert.equal(acpEvsAll.at(-1)?.kind, 'system_notice')
      assert.equal(JSON.stringify(acpEvsAll.at(-1)).includes('<METIS_EXECUTION_CONTEXT'), false)
    } finally {
      await workService.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('2. D2 structural exclusion: Work-bound orchestrator omits reviewer from <DELEGATION_ROSTER> and rejects agent_spawn(reviewer), while standalone non-Work orchestrator retains reviewer', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-stream-b-d2-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    let childSeq = 1
    const fakeDelegationHost: DelegationHostRuntimeLike = {
      async createSession(req) {
        const sid = `child-${childSeq++}`
        return {
          sessionId: sid,
          engineId: req.engineId ?? 'dsh',
          provider: req.engineId ?? 'dsh',
          state: 'idle',
        }
      },
      async sendPrompt() {
        return { accepted: true, queued: false }
      },
      async cancelSession() {},
      async deleteSession() {},
      async getSessionSummary(id) {
        return {
          sessionId: id,
          engineId: 'dsh',
          provider: 'dsh',
          title: id,
          cwd: workspace,
          state: 'idle',
          archived: false,
          lastActivityMs: Date.now(),
        }
      },
      async getSessionEvents() {
        return {
          events: [
            { seq: 1, kind: 'assistant_message', text: 'Standalone review ok' },
            { seq: 2, kind: 'turn_complete' },
          ],
          latestSeq: 2,
        }
      },
    }

    const delegation = new MetisDelegationService({
      hostRuntime: fakeDelegationHost,
      roleRegistry,
      sessionMetaStore: policyRegistry,
      metisHome,
    })

    try {
      // Work-bound orchestrator
      policyRegistry.bindSessionRole('orch-work', {
        roleId: 'orchestrator',
        cwd: workspace,
        workId: 'wrk_d2_test',
      })

      // Standalone non-Work orchestrator
      policyRegistry.bindSessionRole('orch-standalone', {
        roleId: 'orchestrator',
        cwd: workspace,
      })

      const dshProvider = policyRegistry.asAgentBaseProvider()
      const workRoster = (dshProvider.getPromptSections('orch-work') ?? [])
        .map((s) => s.content)
        .join('\n')
      assert.equal(workRoster.includes('`reviewer`'), false, 'Work-bound roster MUST omit reviewer')
      assert.equal(workRoster.includes('`worker`'), true, 'Work-bound roster MUST retain worker')

      const standaloneRoster = (dshProvider.getPromptSections('orch-standalone') ?? [])
        .map((s) => s.content)
        .join('\n')
      assert.equal(standaloneRoster.includes('`reviewer`'), true, 'Standalone roster MUST retain reviewer')

      const blocked = await delegation.callTool(
        { sessionId: 'orch-work', cwd: workspace },
        'agent_spawn',
        { role: 'reviewer', prompt: 'please review my own work', wait: true },
      )
      assert.equal(blocked.isError, true)
      assert.match(JSON.stringify(blocked.result), /WORK_BOUND_AUDIT_ROLE_FORBIDDEN/)

      const allowed = await delegation.callTool(
        { sessionId: 'orch-standalone', cwd: workspace },
        'agent_spawn',
        { role: 'reviewer', prompt: 'standalone ad-hoc code review', wait: true },
      )
      assert.equal(allowed.isError, undefined)
      assert.equal((allowed.result as { role?: string }).role, 'reviewer')
    } finally {
      safeRemoveTree(tempDir)
    }
  })

  it('3. D3 extensible capability-driven Work tool policy, byte-for-byte parity locks, safe report_artifact CAS persistence, and planner update_spec shaping/specLocked guards', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-stream-b-d3-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    const outsideDir = join(tempDir, 'outside')
    mkdirSync(join(workspace, 'docs'), { recursive: true })
    mkdirSync(join(workspace, '.git'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(workspace, 'docs', 'design.md'), '# Architecture Design\nReady.\n', 'utf8')
    writeFileSync(join(workspace, '.git', 'config'), '[core]\nrepositoryformatversion = 0\n', 'utf8')
    writeFileSync(join(workspace, '.env'), 'SECRET=topsecret\n', 'utf8')
    writeFileSync(join(workspace, '.env.local'), 'LOCAL_SECRET=123\n', 'utf8')
    writeFileSync(join(outsideDir, 'leak.txt'), 'OUTSIDE_SECRET', 'utf8')
    symlinkSync(join(outsideDir, 'leak.txt'), join(workspace, 'docs', 'escape-link.md'))

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const customAuditor: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'security-auditor',
      name: '安全审查官',
      description: '自定义只读安全验收角色',
      source: 'user',
      capabilities: ['fs.read', 'work.read', 'work.signal'],
      permissions: { sandbox: 'read-only', onAsk: 'deny', defaults: { 'fs.read': 'allow' } },
      delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
      runtime: { workRole: 'audit' },
      prompt: 'Audit security invariants.',
    }
    const customPlanner: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'doc-planner',
      name: '文档规划师',
      description: '自定义方案规划角色',
      source: 'user',
      capabilities: ['fs.read', 'work.read', 'work.signal'],
      permissions: { sandbox: 'read-only', onAsk: 'prompt', defaults: { 'fs.read': 'allow' } },
      delegation: { allow: ['explorer'], maxDepth: 1, interaction: 'continuable' },
      runtime: { workRole: 'plan' },
      prompt: 'Plan docs and acceptance criteria.',
    }
    roleRegistry.saveRole({ spec: customAuditor })
    roleRegistry.saveRole({ spec: customPlanner })

    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
    })

    try {
      // 3a. Dynamic capability-driven policy for custom roles without hardcoded 5-role switch
      const secPolicy = resolveWorkToolPolicyForMetisRole(customAuditor)
      assert.equal(secPolicy.canMutate, false)
      assert.equal(secPolicy.canWriteReviewArtifact, true)
      assert.equal(secPolicy.canUpdateSpecInShaping, false)

      const docPlanPolicy = resolveWorkToolPolicyForMetisRole(customPlanner)
      assert.equal(docPlanPolicy.canMutate, false)
      assert.equal(docPlanPolicy.canUpdateSpecInShaping, true)
      assert.ok(docPlanPolicy.signalOps.includes('update_spec'))
      assert.ok(docPlanPolicy.signalOps.includes('propose_split'))

      // 3b. Byte-for-byte parity locks:
      //     agent-base METIS_WORK_TOOL_SPECS === getWorkMcpToolDefinitions('orchestrator')
      assert.deepStrictEqual(
        METIS_WORK_TOOL_SPECS.map((spec) => ({
          name: spec.name,
          description: spec.description,
          inputSchema: spec.parameters,
        })),
        getWorkMcpToolDefinitions('orchestrator'),
        '@metis/agent-base fallback METIS_WORK_TOOL_SPECS must match work-core orchestrator definitions byte-for-byte',
      )
      //     ACP shim === work-core === workService.getToolDefinitionsForSession across all 5 built-ins + custom role
      for (const roleId of [
        'explorer',
        'reviewer',
        'worker',
        'planner',
        'orchestrator',
        'doc-planner',
        'security-auditor',
      ] as const) {
        const roleSpec = roleRegistry.getRole(roleId)!
        const policy = resolveWorkToolPolicyForMetisRole(roleSpec)
        const expected = getWorkMcpToolDefinitions(policy)
        const shimTools = getCapabilityMcpTools('metis-work', policy)
        assert.deepStrictEqual(shimTools, expected, `ACP shim parity failed for ${roleId}`)
        assert.equal(
          getCapabilityMcpToolsByteSize('metis-work', policy),
          measureWorkMcpToolsBytes(policy, { format: 'mcp_envelope' }),
          `Byte budget parity failed for ${roleId}`,
        )
        assert.ok(
          measureWorkMcpToolsBytes(policy, { format: 'mcp_envelope' }) <= 2_560,
          `${roleId} tool schema exceeded 2,560 B`,
        )

        const sid = `sess_parity_${roleId}`
        policyRegistry.bindSessionRole(sid, { roleId, cwd: workspace })
        const sessionTools = service.getToolDefinitionsForSession(sid)
        assert.deepStrictEqual(sessionTools, expected, `Session tool definitions parity failed for ${roleId}`)
      }
      assert.ok(getWorkMcpToolsByteSize('explorer') < getWorkMcpToolsByteSize('worker'))
      assert.ok(getWorkMcpToolsByteSize('worker') <= getWorkMcpToolsByteSize('planner'))
      assert.ok(getWorkMcpToolsByteSize('planner') <= 1_850)
      assert.ok(getWorkMcpToolsByteSize('orchestrator') <= 2_560)

      // 3c. report_artifact safe workspace-file reading, CAS persistence, path/symlink/secret/role guards
      const work = (
        await service.createItem({
          title: 'Shaping Artifact & Spec Test',
          status: 'shaping',
          cwd: workspace,
        })
      ).body.work

      policyRegistry.bindSessionRole('sess_planner', { roleId: 'planner', workId: work.id, cwd: workspace })
      service.bindSession({ action: 'bind', sessionId: 'sess_planner', workId: work.id, mode: 'ask_only' })

      const validSpecL2 = {
        envelopeKind: 'spec_brief_v2',
        goal: 'Design spec stored in CAS',
        sizingTier: 'milestone',
        affectedModules: ['docs'],
        mermaidDiagram: 'flowchart TB\n  A["Design"] --> B["CAS"]',
        keyDecisions: [{ topic: 'Storage', decision: 'CAS', tradeoff: 'Immutable' }],
        invariants: ['Never write .metis/**'],
      }
      const okFileRes = await service.callTool({ sessionId: 'sess_planner', cwd: workspace }, 'work_signal', {
        op: 'report_artifact',
        workId: work.id,
        artifactKind: 'spec',
        title: 'Design Spec',
        path: 'docs/design.md',
        summary: 'Design spec stored in CAS',
        l2: validSpecL2,
      })
      assert.equal(okFileRes.isError, false)
      const okArt = (okFileRes.result as { artifact?: { id: string; kind: string } }).artifact
      assert.ok(okArt?.id)
      assert.equal(okArt.kind, 'spec')
      const casRead = service.readArtifact({ id: okArt.id, layer: 'l3' })
      assert.ok(casRead.layer === 'l3' && casRead.cas?.content.includes('# Architecture Design'))

      // Idempotent duplicate write returns same content cleanly
      const dupFileRes = await service.callTool({ sessionId: 'sess_planner', cwd: workspace }, 'work_signal', {
        op: 'report_artifact',
        workId: work.id,
        artifactKind: 'spec',
        title: 'Design Spec',
        path: 'docs/design.md',
        l2: validSpecL2,
      })
      assert.equal(dupFileRes.isError, false)

      const eventsBeforeRejections = service.getItem(work.id).events.length
      for (const badPath of [
        '../outside/leak.txt',
        join(outsideDir, 'leak.txt'),
        'docs/escape-link.md',
        '.git/config',
        '.env',
        '.env.local',
      ]) {
        const badRes = await service.callTool({ sessionId: 'sess_planner', cwd: workspace }, 'work_signal', {
          op: 'report_artifact',
          workId: work.id,
          artifactKind: 'spec',
          title: 'Bad',
          path: badPath,
        })
        assert.equal(badRes.isError, true, `Path ${badPath} MUST be rejected`)
      }

      // Non-reviewer role cannot emit artifactKind: 'review'
      const nonReviewerReview = await service.callTool(
        { sessionId: 'sess_planner', cwd: workspace },
        'work_signal',
        {
          op: 'report_artifact',
          workId: work.id,
          artifactKind: 'review',
          title: 'Forged Review',
          content: 'APPROVED',
        },
      )
      assert.equal(nonReviewerReview.isError, true)
      assert.equal((nonReviewerReview.result as { code?: string }).code, 'ERR_FORBIDDEN_IN_ASK_MODE')
      assert.equal(
        service.getItem(work.id).events.length,
        eventsBeforeRejections,
        'Rejected report_artifact calls MUST leave 0 dirty events',
      )

      // 3d. planner update_spec in shaping -> allowed; specLocked -> ERR_CONFLICT; active -> ERR_CONFLICT (0 dirty events)
      const specRes = await service.callTool({ sessionId: 'sess_planner', cwd: workspace }, 'work_signal', {
        op: 'update_spec',
        workId: work.id,
        livingSpec: '## Refined Plan\nStep 1 & Step 2',
        summary: 'Refined plan ready',
        acceptance: ['Pass build', 'Pass tests'],
        expectedOutputs: [{ kind: 'spec', title: 'Design Spec', path: 'docs/design.md' }],
      })
      assert.equal(specRes.isError, false)
      const afterSpec = service.getItem(work.id).work
      assert.equal(afterSpec.livingSpec, '## Refined Plan\nStep 1 & Step 2')
      assert.deepEqual(afterSpec.acceptance, ['Pass build', 'Pass tests'])

      // Lock spec -> update_spec rejected with ERR_CONFLICT + self-healing hint + 0 dirty events
      service.getKernel().updateWork(work.id, { mergeTraits: { specLocked: true } })
      const eventsBeforeLockErr = service.getItem(work.id).events.length
      const lockedRes = await service.callTool({ sessionId: 'sess_planner', cwd: workspace }, 'work_signal', {
        op: 'update_spec',
        workId: work.id,
        livingSpec: 'Overwrite locked spec',
      })
      assert.equal(lockedRes.isError, true)
      assert.equal((lockedRes.result as { code?: string }).code, 'ERR_CONFLICT')
      assert.equal(service.getItem(work.id).events.length, eventsBeforeLockErr)

      // Unlock spec and transition to active -> planner update_spec rejected outside shaping
      service.getKernel().updateWork(work.id, { mergeTraits: { specLocked: false } })
      service.getKernel().transitionWork(work.id, 'active', { reason: 'start_exec' })
      const eventsBeforeStageErr = service.getItem(work.id).events.length
      const activeSpecRes = await service.callTool(
        { sessionId: 'sess_planner', cwd: workspace },
        'work_signal',
        {
          op: 'update_spec',
          workId: work.id,
          livingSpec: 'Late edit during active',
        },
      )
      assert.equal(activeSpecRes.isError, true)
      assert.equal((activeSpecRes.result as { code?: string }).code, 'ERR_CONFLICT')
      assert.equal(service.getItem(work.id).events.length, eventsBeforeStageErr)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('4. dispatchWork planFirst/roleId matrix, optional cwd on mounted workId, stage_ready stamping, and handoff via sendSystemExecutionTurn', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-stream-b-dispatch-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })

    let nextSid = 1
    const systemTurns: Array<{ readonly sessionId: string; readonly req: HostSystemExecutionTurnRequest }> = []
    const normalPrompts: Array<{ readonly sessionId: string; readonly text: string }> = []
    const createdReqs: HostCreateSessionRequest[] = []
    const fakeSessions = new Map<string, HostSessionSummary>()

    const fakeHost: MetisWorkHostRuntimeLike = {
      getEventBus: () => sessionEventBus,
      async listSessions() {
        return { ok: true, sessions: [...fakeSessions.values()] }
      },
      async getSessionSummary(id) {
        return fakeSessions.get(id) ?? null
      },
      async createSession(req) {
        createdReqs.push(req)
        const sessionId = `disp-sess-${nextSid++}`
        const summary: HostSessionSummary = {
          sessionId,
          engineId: 'dsh',
          provider: 'dsh',
          title: req.title ?? sessionId,
          cwd: req.cwd ?? workspace,
          state: 'idle',
          archived: false,
          lastActivityMs: Date.now(),
        }
        fakeSessions.set(sessionId, summary)
        if (req.roleId) {
          policyRegistry.bindSessionRole(sessionId, {
            roleId: req.roleId,
            cwd: req.cwd ?? workspace,
            ...(req.workId ? { workId: req.workId } : {}),
          })
        }
        return { ok: true, sessionId, session: summary }
      },
      async sendPrompt(req) {
        normalPrompts.push({ sessionId: req.sessionId, text: req.text ?? '' })
        return { ok: true, sessionId: req.sessionId, accepted: true, queued: false }
      },
      async sendSystemExecutionTurn(sessionId, req) {
        systemTurns.push({ sessionId, req })
        return { ok: true, sessionId, accepted: true, queued: false }
      },
      async cancelSession(req) {
        return { ok: true, sessionId: req.sessionId, cancelled: true }
      },
      async archiveSession(req) {
        return { ok: true, sessionId: req.sessionId, archived: true }
      },
      async getSessionEvents() {
        return { ok: true, events: [] }
      },
    }

    const service = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      hostRuntime: fakeHost,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
    })

    try {
      // 4a. explorer + planFirst: true -> ERR_INVALID_INPUT
      await assert.rejects(
        () =>
          service.dispatchWork({
            title: 'Invalid combo',
            cwd: workspace,
            roleId: 'explorer',
            planFirst: true,
          }),
        (err: unknown) => (err as { code?: string }).code === 'ERR_INVALID_INPUT',
      )

      // 4b. orchestrator + planFirst: true -> normalized to planner + shaping
      const planRes = await service.dispatchWork({
        title: 'Plan first normalization test',
        cwd: workspace,
        roleId: 'orchestrator',
        planFirst: true,
      })
      assert.equal(planRes.work.status, 'shaping')
      assert.equal(createdReqs.at(-1)?.roleId, 'planner')

      // 4c. new explorer -> active + traits.researchOnly === true
      const researchRes = await service.dispatchWork({
        title: 'Read-only deep research',
        cwd: workspace,
        roleId: 'explorer',
      })
      assert.equal(researchRes.work.status, 'active')
      assert.equal(researchRes.work.traits.researchOnly, true)
      assert.equal(createdReqs.at(-1)?.roleId, 'explorer')

      // 4d. existing shaping work + explorer without cwd resolves existing mount & keeps shaping status!
      const existingShaping = planRes.work
      const exploreOnShaping = await service.dispatchWork({
        workId: existingShaping.id,
        roleId: 'explorer',
        prompt: 'Inspect related modules',
      })
      assert.equal(exploreOnShaping.work.status, 'shaping', 'existing explorer dispatch must keep current shaping status')
      assert.equal(createdReqs.at(-1)?.cwd, workspace)

      // 4e. stage_ready stamps traits.lastStageReady -> work.stageReady;
      //     handoff dispatchWork({ workId, roleId: 'orchestrator' }) without prompt clears stageReady,
      //     transitions shaping -> active, appends stage_handoff, and calls sendSystemExecutionTurn(work_transition)!
      const sigRes = await service.callTool({ sessionId: planRes.sessionId, cwd: workspace }, 'work_signal', {
        op: 'stage_ready',
        workId: existingShaping.id,
        targetStage: 'active',
        summary: '方案与验收标准已定稿',
      })
      assert.equal(sigRes.isError, false)
      const detailWithHint = service.getItem(existingShaping.id)
      assert.equal(detailWithHint.work.stageReady?.targetStage, 'plan_review')
      assert.equal(detailWithHint.work.stageReady?.summary, '方案与验收标准已定稿')

      const sysTurnsBefore = systemTurns.length
      const handoffRes = await service.dispatchWork({
        workId: existingShaping.id,
        roleId: 'orchestrator',
      })
      assert.equal(handoffRes.work.status, 'active')
      assert.equal(handoffRes.work.stageReady, null, 'handoff must clear stale stageReady')
      assert.equal(systemTurns.length, sysTurnsBefore + 1)
      assert.equal(systemTurns.at(-1)?.req.kind, 'work_transition')
      assert.equal(systemTurns.at(-1)?.req.fromStage, 'shaping')
      assert.equal(systemTurns.at(-1)?.req.transitionReason, 'stage_handoff')
      assert.ok(
        service
          .getItem(existingShaping.id)
          .events.some(
            (e) => e.type === 'signal.human_action' && e.payload.action === 'stage_handoff',
          ),
      )
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('5. Reactor active-child guard, 16-dirty-file in_place diff isolation, active<->review ping-pong, full non-plannedChild auto-pass, guardrails (3/3 cap, ambiguous, high-risk, off), and explorer research loop', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-stream-b-reactor-'))
    const metisHome = join(tempDir, 'metis-home')
    const gitRepo = join(tempDir, 'repo')
    initTempGitRepo(gitRepo)

    // Create 16 pre-existing dirty files (8 modified tracked + 8 untracked) simulating concurrent Work A!
    for (let i = 1; i <= 8; i += 1) {
      writeFileSync(join(gitRepo, 'src', `peer-mod-${i}.ts`), `export const p${i} = ${i * 100}\n`, 'utf8')
      writeFileSync(join(gitRepo, 'src', `peer-untracked-${i}.ts`), `export const u${i} = ${i}\n`, 'utf8')
    }

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })

    interface FakeRec {
      readonly sessionId: string
      state: HostSessionSummary['state']
      roleId: string
      cwd: string
      events: Array<Record<string, unknown>>
      prompts: string[]
      systemTurns: HostSystemExecutionTurnRequest[]
    }
    const sessions = new Map<string, FakeRec>()
    let sidSeq = 1

    const fakeHost: MetisWorkHostRuntimeLike = {
      getEventBus: () => sessionEventBus,
      async listSessions() {
        return {
          ok: true,
          sessions: [...sessions.values()].map((s) => ({
            sessionId: s.sessionId,
            engineId: 'dsh',
            provider: 'dsh',
            title: s.sessionId,
            cwd: s.cwd,
            state: s.state,
            archived: false,
            lastActivityMs: Date.now(),
          })),
        }
      },
      async getSessionSummary(id) {
        const s = sessions.get(id)
        if (!s) return null
        return {
          sessionId: s.sessionId,
          engineId: 'dsh',
          provider: 'dsh',
          title: s.sessionId,
          cwd: s.cwd,
          state: s.state,
          archived: false,
          lastActivityMs: Date.now(),
        }
      },
      async createSession(req) {
        const sessionId = `rx-sess-${sidSeq++}`
        const rec: FakeRec = {
          sessionId,
          state: 'idle',
          roleId: req.roleId ?? 'orchestrator',
          cwd: req.cwd ?? gitRepo,
          events: [],
          prompts: [],
          systemTurns: [],
        }
        sessions.set(sessionId, rec)
        policyRegistry.bindSessionRole(sessionId, {
          roleId: rec.roleId,
          cwd: rec.cwd,
          ...(req.workId ? { workId: req.workId } : {}),
        })
        return {
          ok: true,
          sessionId,
          session: {
            sessionId,
            engineId: 'dsh',
            provider: 'dsh',
            title: sessionId,
            cwd: rec.cwd,
            state: rec.state,
            archived: false,
            lastActivityMs: Date.now(),
          },
        }
      },
      async sendPrompt(req) {
        const rec = sessions.get(req.sessionId)!
        rec.prompts.push(req.text ?? '')
        rec.state = 'running'
        return { ok: true, sessionId: req.sessionId, accepted: true, queued: false }
      },
      async sendSystemExecutionTurn(sessionId, req) {
        const rec = sessions.get(sessionId)!
        rec.systemTurns.push(req)
        rec.state = 'running'
        return { ok: true, sessionId, accepted: true, queued: false }
      },
      async cancelSession(req) {
        const rec = sessions.get(req.sessionId)
        if (rec) rec.state = 'idle'
        return { ok: true, sessionId: req.sessionId, cancelled: true }
      },
      async archiveSession(req) {
        return { ok: true, sessionId: req.sessionId, archived: true }
      },
      async getSessionEvents(query) {
        const rec = sessions.get(query.sessionId)
        return { ok: true, events: rec?.events ?? [] }
      },
    }

    const service = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      hostRuntime: fakeHost,
      sessionEventBus,
      listRegisteredWorkspaces: () => [gitRepo],
      hygieneIntervalMs: 0,
      autoReviewEnabled: true,
    })

    try {
      // 5a. Main work (NOT plannedChild! autonomy: 'observe', in_place) + downstream dependent work
      const workB = (
        await service.createItem({
          title: 'Owned feature in dirty repo',
          status: 'active',
          autonomy: 'observe',
          cwd: gitRepo,
        })
      ).body.work
      const downstream = (
        await service.createItem({
          title: 'Downstream dependent work',
          status: 'blocked',
          blockedByIds: [workB.id],
          skipDedup: true,
        })
      ).body.work

      const dispB = await service.dispatchWork({
        workId: workB.id,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const mainSess = sessions.get(dispB.sessionId)!

      // 5b. Active child-run guard: while a delegated child Run is running, primary going idle MUST NOT promote!
      const childRun = service.getKernel().startRun({
        workId: workB.id,
        kind: 'execute',
        executorId: 'delegation:worker:child-active-1',
        status: 'running',
        stage: 'active',
      })
      await service.callTool({ sessionId: dispB.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: workB.id,
        targetStage: 'review',
        summary: 'Premature signal while child runs',
      })
      mainSess.events.push({ seq: 1, kind: 'assistant_message', text: 'Waiting on child...' })
      mainSess.state = 'idle'
      await service.getReactor().processSessionChange(dispB.sessionId)
      assert.equal(
        service.getItem(workB.id).work.status,
        'active',
        'MUST NOT promote active -> review while delegated child Run is still running',
      )
      service.getKernel().updateRun(childRun.id, { status: 'completed', stopReason: 'completed' })

      // 5c. Observe discussion turn without fresh stage_ready stays active (0 diff, 0 reviewer)
      //     (consume prior signal first via a new work to test pure observe discussion)
      const discussWork = (
        await service.createItem({
          title: 'Observe discussion guard',
          status: 'active',
          autonomy: 'observe',
          cwd: gitRepo,
          skipDedup: true,
        })
      ).body.work
      const dispDiscuss = await service.dispatchWork({
        workId: discussWork.id,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const discussSess = sessions.get(dispDiscuss.sessionId)!
      discussSess.events.push({ seq: 1, kind: 'assistant_message', text: 'Just discussing architecture tradeoffs.' })
      discussSess.state = 'idle'
      await service.getReactor().processSessionChange(dispDiscuss.sessionId)
      assert.equal(service.getItem(discussWork.id).work.status, 'active')
      assert.equal(
        service.getItem(discussWork.id).artifacts.filter((a) => a.kind === 'diff').length,
        0,
        'Observe discussion turn must not harvest diff',
      )
      assert.equal(
        service.getKernel().listRuns({ workId: discussWork.id, kind: 'audit' }).length,
        0,
        'Observe discussion turn must not spawn reviewer',
      )

      // 5d. Work B modifies ONLY src/owned.ts + emits stage_ready(review) -> harvested diff MUST contain ONLY src/owned.ts (0 of 16 peer dirty files!)
      writeFileSync(join(gitRepo, 'src', 'owned.ts'), 'export const value = 42\n', 'utf8')
      mainSess.state = 'running'
      await service.getReactor().processSessionChange(dispB.sessionId)
      mainSess.events.push(
        { seq: 2, kind: 'tool_call', toolName: 'edit_file', path: 'src/owned.ts' },
        { seq: 3, kind: 'assistant_message', text: 'Updated src/owned.ts and ready for review.' },
      )
      await service.callTool({ sessionId: dispB.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: workB.id,
        targetStage: 'review',
        summary: 'src/owned.ts updated',
      })
      mainSess.state = 'idle'
      await service.getReactor().processSessionChange(dispB.sessionId)

      assert.equal(service.getItem(workB.id).work.status, 'review')
      const diffArts = service.getItem(workB.id).artifacts.filter((a) => a.kind === 'diff')
      assert.equal(diffArts.length, 1, 'Expected exactly 1 attributed diff artifact')
      const diffRead = service.readArtifact({ id: diffArts[0]!.id, layer: 'l3' })
      const diffCas = diffRead.layer === 'l3' ? (diffRead.cas?.content ?? '') : ''
      assert.ok(diffCas.includes('src/owned.ts'), 'Diff must include owned file src/owned.ts')
      assert.equal(diffCas.includes('peer-mod-'), false, 'Diff must exclude all 8 peer modified dirty files')
      assert.equal(diffCas.includes('peer-untracked-'), false, 'Diff must exclude all 8 peer untracked dirty files')

      // 5e. Independent reviewer launched via sendSystemExecutionTurn -> CHANGES_REQUESTED bounces review -> active via review_feedback (round 1/3, zero fake user prompt!)
      const audit1 = service.getKernel().listRuns({ workId: workB.id, kind: 'audit', statuses: ['running'] })[0]
      assert.ok(audit1, 'Independent reviewer audit run must be launched')
      const auditSid1 = audit1.executorId.replace('audit:reviewer:', '')
      const auditSess1 = sessions.get(auditSid1)!
      assert.equal(auditSess1.systemTurns.length, 1, 'Reviewer must be prompted via sendSystemExecutionTurn')
      assert.equal(auditSess1.prompts.length, 0, 'Reviewer must NOT receive fake user sendPrompt')

      const mainPromptsBeforeRework = mainSess.prompts.length
      auditSess1.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'CHANGES_REQUESTED: add negative value guard in src/owned.ts',
      })
      auditSess1.state = 'idle'
      await service.getReactor().processSessionChange(auditSid1)

      assert.equal(service.getItem(workB.id).work.status, 'active', 'CHANGES_REQUESTED must bounce review -> active')
      assert.equal(service.getItem(workB.id).work.traits.autoReworkCount, 1)
      assert.equal(mainSess.prompts.length, mainPromptsBeforeRework, 'Rework must NEVER inject fake human sendPrompt')
      assert.equal(mainSess.systemTurns.at(-1)?.kind, 'review_feedback')
      assert.equal(mainSess.systemTurns.at(-1)?.reviewFeedback?.round, 1)
      assert.equal(mainSess.systemTurns.at(-1)?.reviewFeedback?.maxRounds, 3)

      // 5f. Orchestrator fixes & re-submits -> Reviewer returns APPROVED -> non-plannedChild Work AUTO-PASSES review -> done & unlocks downstream!
      writeFileSync(join(gitRepo, 'src', 'owned.ts'), 'export const value = Math.max(0, 42)\n', 'utf8')
      mainSess.events.push(
        { seq: 4, kind: 'tool_call', toolName: 'edit_file', path: 'src/owned.ts' },
        { seq: 5, kind: 'assistant_message', text: 'Added negative value guard.' },
      )
      await service.callTool({ sessionId: dispB.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: workB.id,
        targetStage: 'review',
        summary: 'Fixed review feedback',
      })
      mainSess.state = 'idle'
      await service.getReactor().processSessionChange(dispB.sessionId)

      const audit2 = service.getKernel().listRuns({ workId: workB.id, kind: 'audit', statuses: ['running'] })[0]!
      const auditSid2 = audit2.executorId.replace('audit:reviewer:', '')
      const auditSess2 = sessions.get(auditSid2)!
      auditSess2.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'APPROVED: guard added and diff is scoped cleanly.',
      })
      auditSess2.state = 'idle'
      await service.getReactor().processSessionChange(auditSid2)

      const doneB = service.getItem(workB.id).work
      assert.equal(doneB.status, 'done', 'Approved non-plannedChild work MUST auto-pass review -> done')
      assert.equal(doneB.traits.autoPassedByReview, true)
      assert.equal(service.getItem(downstream.id).work.status, 'ready', 'Downstream work MUST unlock on auto-pass')

      // 5g. Guardrails: high-risk, autonomy='off', ambiguous, and default 3/3 rework cap MUST stay in review / awaiting_human
      const highRiskWork = (
        await service.createItem({
          title: 'High risk schema migration',
          status: 'active',
          autonomy: 'observe',
          cwd: gitRepo,
          traits: { risk: 'high' },
          skipDedup: true,
        })
      ).body.work
      const dispHR = await service.dispatchWork({
        workId: highRiskWork.id,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const hrSess = sessions.get(dispHR.sessionId)!
      await service.callTool({ sessionId: dispHR.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: highRiskWork.id,
        targetStage: 'review',
        summary: 'Migration ready',
      })
      hrSess.events.push({ seq: 1, kind: 'assistant_message', text: 'Done.' })
      hrSess.state = 'idle'
      await service.getReactor().processSessionChange(dispHR.sessionId)
      const hrAudit = service.getKernel().listRuns({ workId: highRiskWork.id, kind: 'audit', statuses: ['running'] })[0]!
      const hrAuditSid = hrAudit.executorId.replace('audit:reviewer:', '')
      sessions.get(hrAuditSid)!.events.push({ seq: 1, kind: 'assistant_message', text: 'APPROVED: looks clean.' })
      sessions.get(hrAuditSid)!.state = 'idle'
      await service.getReactor().processSessionChange(hrAuditSid)
      assert.equal(
        service.getItem(highRiskWork.id).work.status,
        'review',
        'High-risk work must NEVER auto-pass to done even when reviewer approves',
      )

      // autonomy='off'
      const offWork = (
        await service.createItem({
          title: 'Manual-only off autonomy work',
          status: 'active',
          autonomy: 'off',
          cwd: gitRepo,
          skipDedup: true,
        })
      ).body.work
      const dispOff = await service.dispatchWork({
        workId: offWork.id,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      await service.callTool({ sessionId: dispOff.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: offWork.id,
        targetStage: 'review',
        summary: 'Ready',
      })
      sessions.get(dispOff.sessionId)!.events.push({ seq: 1, kind: 'assistant_message', text: 'Done.' })
      sessions.get(dispOff.sessionId)!.state = 'idle'
      await service.getReactor().processSessionChange(dispOff.sessionId)
      const offAudit = service.getKernel().listRuns({ workId: offWork.id, kind: 'audit', statuses: ['running'] })[0]!
      const offAuditSid = offAudit.executorId.replace('audit:reviewer:', '')
      sessions.get(offAuditSid)!.events.push({ seq: 1, kind: 'assistant_message', text: 'APPROVED' })
      sessions.get(offAuditSid)!.state = 'idle'
      await service.getReactor().processSessionChange(offAuditSid)
      assert.equal(
        service.getItem(offWork.id).work.status,
        'review',
        'autonomy=off work must stay in review for human approval',
      )

      // ambiguous verdict stays review / awaiting_human
      const ambigWork = (
        await service.createItem({
          title: 'Ambiguous review verdict work',
          status: 'active',
          autonomy: 'observe',
          cwd: gitRepo,
          skipDedup: true,
        })
      ).body.work
      const dispAmbig = await service.dispatchWork({
        workId: ambigWork.id,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      await service.callTool({ sessionId: dispAmbig.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: ambigWork.id,
        targetStage: 'review',
        summary: 'Ready',
      })
      sessions.get(dispAmbig.sessionId)!.events.push({ seq: 1, kind: 'assistant_message', text: 'Done.' })
      sessions.get(dispAmbig.sessionId)!.state = 'idle'
      await service.getReactor().processSessionChange(dispAmbig.sessionId)
      const ambigAudit = service.getKernel().listRuns({ workId: ambigWork.id, kind: 'audit', statuses: ['running'] })[0]!
      const ambigAuditSid = ambigAudit.executorId.replace('audit:reviewer:', '')
      sessions.get(ambigAuditSid)!.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'I inspected the change and have a couple observations.',
      })
      sessions.get(ambigAuditSid)!.state = 'idle'
      await service.getReactor().processSessionChange(ambigAuditSid)
      assert.equal(service.getItem(ambigWork.id).work.status, 'review')
      assert.equal(service.getItem(ambigWork.id).work.liveExecution?.state, 'awaiting_human')

      // Default 3/3 rework cap: 3 CHANGES_REQUESTED bounce back, 4th stays review / awaiting_human
      const capWork = (
        await service.createItem({
          title: 'Default 3-round rework cap work',
          status: 'active',
          autonomy: 'auto',
          cwd: gitRepo,
          skipDedup: true,
        })
      ).body.work
      const dispCap = await service.dispatchWork({
        workId: capWork.id,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const capSess = sessions.get(dispCap.sessionId)!
      for (let round = 1; round <= 4; round += 1) {
        capSess.events.push(
          { seq: round * 2 - 1, kind: 'tool_call', toolName: 'edit_file', path: 'src/owned.ts' },
          { seq: round * 2, kind: 'assistant_message', text: `Attempt ${round}` },
        )
        capSess.state = 'idle'
        await service.getReactor().processSessionChange(dispCap.sessionId)
        const audit = service.getKernel().listRuns({ workId: capWork.id, kind: 'audit', statuses: ['running'] })[0]!
        const auditSid = audit.executorId.replace('audit:reviewer:', '')
        sessions.get(auditSid)!.events.push({
          seq: 1,
          kind: 'assistant_message',
          text: `CHANGES_REQUESTED: issue round #${round}`,
        })
        sessions.get(auditSid)!.state = 'idle'
        await service.getReactor().processSessionChange(auditSid)
        if (round <= 3) {
          assert.equal(service.getItem(capWork.id).work.status, 'active', `round ${round}/3 should bounce to active`)
          assert.equal(service.getItem(capWork.id).work.traits.autoReworkCount, round)
        } else {
          assert.equal(service.getItem(capWork.id).work.status, 'review', 'round 4 must stop at default 3/3 cap')
          assert.equal(service.getItem(capWork.id).work.liveExecution?.state, 'awaiting_human')
        }
      }

      // 5h. Research-only explorer Work: report_artifact(digest) + stage_ready(review) -> rework via explorer -> APPROVED auto-passes review -> done!
      const dispResearch = await service.dispatchWork({
        title: 'API rate limit investigation',
        cwd: gitRepo,
        roleId: 'explorer',
      })
      const expWorkId = dispResearch.work.id
      const expSess = sessions.get(dispResearch.sessionId)!
      assert.equal(dispResearch.work.status, 'active')
      assert.equal(dispResearch.work.traits.researchOnly, true)

      await service.callTool({ sessionId: dispResearch.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'report_artifact',
        workId: expWorkId,
        artifactKind: 'digest',
        title: 'Rate Limit Findings',
        content: 'Found 60 req/min limit on /v1/search.',
      })
      await service.callTool({ sessionId: dispResearch.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: expWorkId,
        targetStage: 'review',
        summary: 'Initial research digest ready',
      })
      expSess.events.push({ seq: 1, kind: 'assistant_message', text: 'Digest saved.' })
      expSess.state = 'idle'
      await service.getReactor().processSessionChange(dispResearch.sessionId)

      assert.equal(service.getItem(expWorkId).work.status, 'review')
      assert.equal(
        service.getItem(expWorkId).artifacts.filter((a) => a.kind === 'diff').length,
        0,
        'Research-only explorer work must NOT harvest Git diff',
      )
      const expAudit1 = service.getKernel().listRuns({ workId: expWorkId, kind: 'audit', statuses: ['running'] })[0]!
      const expAuditSid1 = expAudit1.executorId.replace('audit:reviewer:', '')
      sessions.get(expAuditSid1)!.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'CHANGES_REQUESTED: include burst quota details',
      })
      sessions.get(expAuditSid1)!.state = 'idle'
      await service.getReactor().processSessionChange(expAuditSid1)

      assert.equal(service.getItem(expWorkId).work.status, 'active', 'Explorer research work must rework via primary explorer session')
      assert.equal(expSess.systemTurns.at(-1)?.kind, 'review_feedback')

      await service.callTool({ sessionId: dispResearch.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'report_artifact',
        workId: expWorkId,
        artifactKind: 'digest',
        title: 'Rate Limit Findings v2',
        content: '60 req/min sustained, 10 req burst.',
      })
      await service.callTool({ sessionId: dispResearch.sessionId, cwd: gitRepo }, 'work_signal', {
        op: 'stage_ready',
        workId: expWorkId,
        targetStage: 'review',
        summary: 'Updated digest with burst quota',
      })
      expSess.events.push({ seq: 2, kind: 'assistant_message', text: 'Updated digest.' })
      expSess.state = 'idle'
      await service.getReactor().processSessionChange(dispResearch.sessionId)

      const expAudit2 = service.getKernel().listRuns({ workId: expWorkId, kind: 'audit', statuses: ['running'] })[0]!
      const expAuditSid2 = expAudit2.executorId.replace('audit:reviewer:', '')
      sessions.get(expAuditSid2)!.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'APPROVED: complete research digest.',
      })
      sessions.get(expAuditSid2)!.state = 'idle'
      await service.getReactor().processSessionChange(expAuditSid2)
      assert.equal(service.getItem(expWorkId).work.status, 'done', 'Approved research work MUST auto-pass to done')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('6. Pre-commit review regressions: DSH agent/created->bindSessionRole live tool reconciliation, multi-block DSH user_message XML unwrapping, rework skipping delegated one_shot worker, clearing lastStageReady on active->review/done, and planner staying ready', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-stream-b-review-regressions-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'repo')
    initTempGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })

    // -----------------------------------------------------------------------
    // 6a (Critical #1): Real DSH createSession fires agent/created BEFORE
    // bindSessionRole -> agent-base onPolicyChanged MUST dispose degraded
    // explorer Work tools and register full role-specific Work tools!
    // -----------------------------------------------------------------------
    const dshListeners = new Map<string, Array<(payload: unknown) => void>>()
    const dshLiveAgents = new Map<string, {
      readonly id: string
      readonly session: { readonly id: string; readonly header: { readonly cwd: string } }
      readonly activeTools: Map<string, DshNativeToolDefinitionLike>
      readonly activeRestrictions: Set<string>
      readonly ctx: {
        readonly tools: {
          readonly view: () => { readonly restrictableNames: Set<string> }
          readonly register: (def: DshNativeToolDefinitionLike) => () => void
          readonly restrict: (filter: { readonly deny?: readonly string[] }) => () => void
        }
      }
    }>()
    let dshSeq = 0

    const dshCtx: DshHostContextLike & Record<string, unknown> = {
      agents: {
        get: (sid) => dshLiveAgents.get(sid) as never,
      },
      commands: {
        execute: async () => ({ result: { kind: 'success' } }),
      },
      sessionController: {
        resolveAgent: async (sid) => {
          const found = dshLiveAgents.get(sid)
          if (!found) return { error: { code: 'session/not-found', message: 'missing' } }
          return { agent: found as never }
        },
        create: async () => {
          const sid = `dsh-real-${++dshSeq}`
          const activeTools = new Map<string, DshNativeToolDefinitionLike>()
          const activeRestrictions = new Set<string>()
          const agent = {
            id: sid,
            session: { id: sid, header: { cwd: workspace } },
            activeTools,
            activeRestrictions,
            ctx: {
              tools: {
                view: () => ({ restrictableNames: new Set(['read', 'write', 'edit', 'bash']) }),
                register: (def: DshNativeToolDefinitionLike) => {
                  activeTools.set(def.name, def)
                  return () => {
                    if (activeTools.get(def.name) === def) activeTools.delete(def.name)
                  }
                },
                restrict: (filter: { readonly deny?: readonly string[] }) => {
                  const added = [...(filter.deny ?? [])]
                  for (const n of added) activeRestrictions.add(n)
                  return () => {
                    for (const n of added) activeRestrictions.delete(n)
                  }
                },
              },
            },
          }
          dshLiveAgents.set(sid, agent)
          // Fire agent/created synchronously INSIDE controller.create() BEFORE bindSessionRole!
          for (const fn of dshListeners.get('agent/created') ?? []) {
            fn({ agent })
          }
          return { sessionId: sid }
        },
        list: async () => ({
          items: [...dshLiveAgents.keys()].map((sessionId) => ({
            sessionId,
            cwd: workspace,
            archived: false,
            createdAt: 1000,
            updatedAt: 2000,
          })),
        }),
      },
      on(event: string, listener: (payload: unknown) => void) {
        const list = dshListeners.get(event) ?? []
        list.push(listener)
        dshListeners.set(event, list)
      },
    }

    const dshEngine = createDshEngineRuntime(dshCtx, {
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
    })
    const realHostRuntime = new MetisHostRuntime([dshEngine], {
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
    })

    // Fake host runtime for reactor tests below (6c, 6d, 6e)
    interface FakeSessionRec {
      readonly sessionId: string
      readonly roleId: string
      readonly origin?: 'user' | 'subagent' | 'sidecar'
      readonly parentSessionId?: string
      readonly subagentMode?: 'one-shot' | 'continuable'
      state: 'idle' | 'running'
      readonly events: Array<Record<string, unknown>>
      readonly systemTurns: HostSystemExecutionTurnRequest[]
    }
    const fakeSessions = new Map<string, FakeSessionRec>()
    let fakeSeq = 0
    const fakeHostRuntime: MetisWorkHostRuntimeLike = {
      async createSession(req) {
        const sid = `ses-reg-${++fakeSeq}`
        const roleId = req.roleId ?? 'orchestrator'
        const rec: FakeSessionRec = {
          sessionId: sid,
          roleId,
          origin: req.origin,
          parentSessionId: req.parentSessionId,
          subagentMode: req.subagentMode,
          state: 'running',
          events: [],
          systemTurns: [],
        }
        fakeSessions.set(sid, rec)
        policyRegistry.bindSessionRole(sid, {
          roleId,
          cwd: req.cwd ?? workspace,
          engine: 'acp:agy',
          ...(req.origin ? { origin: req.origin } : {}),
          ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
          ...(req.subagentMode ? { subagentMode: req.subagentMode } : {}),
          ...(req.workId ? { workId: req.workId } : {}),
        })
        return {
          ok: true,
          sessionId: sid,
          session: {
            sessionId: sid,
            engineId: 'acp:agy',
            protocol: 'acp',
            cwd: req.cwd ?? workspace,
            state: 'running',
            archived: false,
            agentAvailable: true,
            roleId,
            origin: req.origin ?? 'user',
            ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
            ...(req.subagentMode ? { subagentMode: req.subagentMode } : {}),
          },
        }
      },
      async sendPrompt(req) {
        const rec = fakeSessions.get(req.sessionId)
        if (rec?.origin === 'subagent' && rec.subagentMode === 'one-shot') {
          throw new Error('400 SUBAGENT_READ_ONLY: 一次性子代理会话不支持继续发送消息')
        }
        if (rec) rec.state = 'running'
        return { ok: true, accepted: true, sessionId: req.sessionId }
      },
      async sendSystemExecutionTurn(sessionId, req) {
        const rec = fakeSessions.get(sessionId)
        if (rec?.origin === 'subagent' && rec.subagentMode === 'one-shot') {
          throw new Error('400 SUBAGENT_READ_ONLY: 一次性子代理会话不支持继续发送消息')
        }
        if (rec) {
          rec.systemTurns.push(req)
          rec.state = 'running'
        }
        return { ok: true, accepted: true, sessionId }
      },
      async getSessionSummary(sessionId) {
        const rec = fakeSessions.get(sessionId)
        if (!rec) return null
        return {
          sessionId: rec.sessionId,
          engineId: 'acp:agy',
          protocol: 'acp',
          cwd: workspace,
          state: rec.state,
          archived: false,
          agentAvailable: true,
          roleId: rec.roleId,
          origin: rec.origin ?? 'user',
          ...(rec.parentSessionId ? { parentSessionId: rec.parentSessionId } : {}),
          ...(rec.subagentMode ? { subagentMode: rec.subagentMode } : {}),
        }
      },
      async getSessionEvents(query) {
        const sid = typeof query === 'string' ? query : query.sessionId
        const rec = fakeSessions.get(sid)
        return { ok: true, events: rec?.events ?? [] }
      },
    }

    const workService = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHostRuntime,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      reactorOptions: { autoReviewEnabled: true, hygieneIntervalMs: 0, maxAutoRework: 3 },
    })

    try {
      // Wire real policyProvider + real workService onto DSH ctx and apply @metis/agent-base
      dshCtx.metisSessionPolicy = policyRegistry.asAgentBaseProvider()
      dshCtx.metisWorkService = workService
      applyMetisAgentBase(dshCtx as never)

      const dshOrch = await realHostRuntime.createSession({ cwd: workspace, roleId: 'orchestrator' })
      const orchTools = dshLiveAgents.get(dshOrch.sessionId)!.activeTools
      assert.equal(
        orchTools.has('work_mutate'),
        true,
        'DSH orchestrator MUST receive work_mutate after bindSessionRole reconciles post-agent/created',
      )

      const dshPlan = await realHostRuntime.createSession({ cwd: workspace, roleId: 'planner' })
      const planTools = dshLiveAgents.get(dshPlan.sessionId)!.activeTools
      assert.equal(planTools.has('work_mutate'), false)
      const planSignalOps = (
        planTools.get('work_signal')?.parameters as { properties: { op: { enum: string[] } } }
      ).properties.op.enum
      assert.ok(planSignalOps.includes('update_spec'), 'DSH planner MUST receive update_spec')

      const dshRev = await realHostRuntime.createSession({ cwd: workspace, roleId: 'reviewer' })
      const revTools = dshLiveAgents.get(dshRev.sessionId)!.activeTools
      assert.equal(revTools.has('work_mutate'), false)
      const revProps = (
        revTools.get('work_signal')?.parameters as {
          properties: { verdict?: { enum?: string[] }; artifactKind?: { enum?: string[] } }
        }
      ).properties
      assert.ok(revProps.verdict?.enum?.includes('changes_requested'), 'DSH reviewer MUST receive verdict')
      assert.ok(revProps.artifactKind?.enum?.includes('review'), 'DSH reviewer MUST receive review artifactKind')

      const dshSidecar = await realHostRuntime.createSession({ cwd: workspace, origin: 'sidecar' })
      assert.equal(
        dshLiveAgents.get(dshSidecar.sessionId)!.activeTools.size,
        0,
        'DSH sidecar MUST dispose all provisional native Work tools',
      )

      // ---------------------------------------------------------------------
      // 6b (Major #1): Server-side normalizeDshEventsToMetis unwraps
      // <USER_MESSAGE> cleanly on multi-text-block AND text+image messages
      // with ZERO XML leakage in both event.text and event.contentParts!
      // ---------------------------------------------------------------------
      const execPrefix =
        '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="work_snapshot" work_id="wrk_1" stage="active" revision="2" role="orchestrator">\n[WORK_HEADER]\nwork_id: wrk_1\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>'

      const multiTextNorm = normalizeDshEventsToMetis('dsh-multi-1', [
        {
          seq: 1,
          type: 'user/message',
          data: {
            message: {
              id: 'u-multi',
              content: [
                { type: 'text', text: execPrefix },
                { type: 'text', text: '<USER_MESSAGE>\n第一段需求\n</USER_MESSAGE>' },
                { type: 'text', text: '第二段补充' },
              ],
            },
          },
        },
      ])
      const multiUserEv = multiTextNorm.find((e) => e.kind === 'user_message')
      assert.ok(multiUserEv && multiUserEv.kind === 'user_message')
      assert.equal(multiUserEv.text, '第一段需求\n第二段补充')
      assert.equal(multiUserEv.text.includes('<USER_MESSAGE>'), false)
      assert.deepEqual(multiUserEv.contentParts, [
        { type: 'text', text: '第一段需求' },
        { type: 'text', text: '第二段补充' },
      ])

      const textWithImageNorm = normalizeDshEventsToMetis('dsh-img-1', [
        {
          seq: 1,
          type: 'user/message',
          data: {
            message: {
              id: 'u-img',
              content: [
                { type: 'text', text: execPrefix },
                { type: 'text', text: '<USER_MESSAGE>\n请看截图\n</USER_MESSAGE>' },
                { type: 'image', attachment: { attachmentId: 'att-1', name: 'shot.png', mediaType: 'image/png', bytes: 120 } },
              ],
            },
          },
        },
      ])
      const imgUserEv = textWithImageNorm.find((e) => e.kind === 'user_message')
      assert.ok(imgUserEv && imgUserEv.kind === 'user_message')
      assert.equal(imgUserEv.text, '请看截图\n[image: shot.png]')
      assert.equal(imgUserEv.text.includes('<USER_MESSAGE>'), false)
      assert.equal(imgUserEv.contentParts?.[0]?.type, 'text')
      assert.equal(
        imgUserEv.contentParts?.[0]?.type === 'text' ? imgUserEv.contentParts[0].text : '',
        '请看截图',
      )

      // Plain user message without execution context MUST NOT unwrap literal <USER_MESSAGE>
      const literalNorm = normalizeDshEventsToMetis('dsh-lit-1', [
        {
          seq: 1,
          type: 'user/message',
          data: {
            message: {
              id: 'u-lit',
              content: [
                { type: 'text', text: '<USER_MESSAGE>\nliteral prose\n</USER_MESSAGE>' },
                { type: 'image', attachment: { name: 'a.png', mediaType: 'image/png' } },
              ],
            },
          },
        },
      ])
      const litEv = literalNorm.find((e) => e.kind === 'user_message')
      assert.ok(litEv && litEv.kind === 'user_message')
      assert.ok(litEv.text.includes('<USER_MESSAGE>'))

      // ---------------------------------------------------------------------
      // 6c (Major #2) & 6d (Major #3): Rework skips delegated one_shot worker
      // child AND active->review / review->done clear lastStageReady!
      // ---------------------------------------------------------------------
      const dispatched = await workService.dispatchWork({
        title: 'Regression Rework & StageReady',
        cwd: workspace,
        roleId: 'orchestrator',
        planFirst: false,
        prompt: 'Implement feature',
      })
      const rwWorkId = dispatched.work.id
      const orchSid = dispatched.sessionId
      const kernel = workService.getKernel()

      // Simulate a delegated one-shot worker child bound to the same Work (more recent execute run!)
      const childCreated = await fakeHostRuntime.createSession({
        cwd: workspace,
        roleId: 'worker',
        origin: 'subagent',
        parentSessionId: orchSid,
        subagentMode: 'one-shot',
        workId: rwWorkId,
      })
      const childRun = kernel.startRun({
        workId: rwWorkId,
        kind: 'execute',
        executorId: `delegation:worker:${childCreated.sessionId}`,
        status: 'completed',
        stage: 'active',
        summary: 'delegated child slice',
      })
      kernel.bindSessionToWork(childCreated.sessionId, rwWorkId, {
        runId: childRun.id,
        mode: 'direct',
        actor: 'system:delegation',
      })

      // Orchestrator reports artifact + stage_ready(review) and goes idle
      await workService.callTool({ sessionId: orchSid, cwd: workspace }, 'work_signal', {
        op: 'report_artifact',
        workId: rwWorkId,
        artifactKind: 'proof',
        title: 'Test Proof',
        content: 'all passed',
      })
      await workService.callTool({ sessionId: orchSid, cwd: workspace }, 'work_signal', {
        op: 'stage_ready',
        workId: rwWorkId,
        targetStage: 'review',
        summary: 'Ready for independent review',
      })
      assert.ok(workService.getItem(rwWorkId).work.stageReady, 'active work carries stageReady before transition')
      fakeSessions.get(orchSid)!.events.push({ seq: 1, kind: 'assistant_message', text: 'Done.' })
      fakeSessions.get(orchSid)!.state = 'idle'
      await workService.getReactor().processSessionChange(orchSid)

      // 6d check: active -> review MUST clear traits.lastStageReady & work.stageReady!
      const inReview = workService.getItem(rwWorkId).work
      assert.equal(inReview.status, 'review')
      assert.equal(inReview.stageReady, null, 'active -> review MUST clear stale stageReady')
      assert.equal(inReview.traits.lastStageReady ?? null, null)

      // Independent reviewer returns CHANGES_REQUESTED -> MUST route rework to orchSid, NOT one-shot child!
      const auditRun = kernel.listRuns({ workId: rwWorkId, kind: 'audit', statuses: ['running'] })[0]!
      const auditSid = auditRun.executorId.replace('audit:reviewer:', '')
      fakeSessions.get(auditSid)!.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'CHANGES_REQUESTED: fix edge case in handler',
      })
      fakeSessions.get(auditSid)!.state = 'idle'
      await workService.getReactor().processSessionChange(auditSid)

      assert.equal(
        workService.getItem(rwWorkId).work.status,
        'active',
        'Auto rework MUST succeed via top-level orchestrator without hitting 400 on one-shot worker child',
      )
      assert.equal(fakeSessions.get(orchSid)!.systemTurns.at(-1)?.kind, 'review_feedback')
      assert.equal(fakeSessions.get(childCreated.sessionId)!.systemTurns.length, 0)

      // ---------------------------------------------------------------------
      // 6e (Major #4): Ready work + read-only planner session running MUST
      // remain `ready` and NOT silently flip to `active` (and shaping->ready
      // preserves shaping stageReady hint!)
      // ---------------------------------------------------------------------
      const planDisp = await workService.dispatchWork({
        title: 'Planner Ready Guard',
        cwd: workspace,
        roleId: 'planner',
        planFirst: true,
        prompt: 'Draft spec',
      })
      const planWorkId = planDisp.work.id
      const planSid = planDisp.sessionId
      const specArtRes = await workService.callTool({ sessionId: planSid, cwd: workspace }, 'work_signal', {
        op: 'report_artifact',
        workId: planWorkId,
        artifactKind: 'spec',
        path: 'specs/planner-ready-guard.md',
        title: 'Planner Ready Guard Spec',
        content: 'A detailed executable planning specification covering invariants and verification steps.',
        l2: {
          envelopeKind: 'spec_brief_v2',
          goal: 'Ensure read-only planner stays in ready',
          mermaidDiagram: 'flowchart LR\n  Shaping --> PlanReview\n  PlanReview --> Ready',
          keyDecisions: [{ topic: 'Guard', decision: 'Read-only sessions never flip ready to active' }],
          invariants: ['Planner remains read-only in ready'],
          slices: [
            {
              id: 'S1',
              title: 'Ready guard',
              paths: ['packages/agent-server/src/work-reactor.ts'],
              intent: 'Keep ready status intact on planner chat',
            },
          ],
        },
      })
      assert.notEqual(specArtRes.isError, true, `spec_brief_v2 artifact must succeed: ${JSON.stringify(specArtRes)}`)
      await workService.callTool({ sessionId: planSid, cwd: workspace }, 'work_signal', {
        op: 'stage_ready',
        workId: planWorkId,
        targetStage: 'ready',
        summary: 'Spec finalized for handoff',
      })
      // Settle initial shaping turn (passes L0 shaping pre-gate -> transitions to plan_review preserving stageReady),
      // then human marks ready (clears stale shaping stageReady hint).
      kernel.updateWork(planWorkId, {
        livingSpec: 'A detailed executable planning specification covering invariants and verification steps.',
        acceptance: ['Planner remains read-only in ready'],
        actor: 'human',
      })
      fakeSessions.get(planSid)!.state = 'idle'
      await workService.getReactor().processSessionChange(planSid)
      const planReviewItem = workService.getItem(planWorkId).work
      assert.equal(planReviewItem.status, 'plan_review')
      assert.equal(
        planReviewItem.stageReady?.summary,
        'Spec finalized for handoff',
        'shaping -> plan_review preserves planner handoff stageReady summary',
      )
      kernel.transitionWork(planWorkId, 'ready', { reason: 'human_mark_ready', actor: 'human' })
      const readyItem = workService.getItem(planWorkId).work
      assert.equal(readyItem.status, 'ready')
      assert.equal(readyItem.stageReady, null, 'plan_review -> ready clears stale shaping stageReady hint')

      // User continues chatting in the read-only planner session while Work is `ready`
      fakeSessions.get(planSid)!.state = 'running'
      await workService.getReactor().processSessionChange(planSid)
      assert.equal(
        workService.getItem(planWorkId).work.status,
        'ready',
        'Read-only planner running on ready Work MUST NOT silently flip ready -> active',
      )

      // User opens a brand new planner session bound to the `ready` Work and sends a message
      const secondPlan = await fakeHostRuntime.createSession({
        cwd: workspace,
        roleId: 'planner',
        workId: planWorkId,
      })
      kernel.bindSessionToWork(secondPlan.sessionId, planWorkId, {
        mode: 'ask_only',
        actor: 'human',
      })
      await workService.getReactor().processSessionChange(secondPlan.sessionId)
      assert.equal(
        workService.getItem(planWorkId).work.status,
        'ready',
        'New read-only planner session running on ready Work MUST NOT flip ready -> active',
      )
    } finally {
      await workService.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
