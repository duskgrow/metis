import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  DSH_RUNTIME_CAPABILITIES,
  HostRuntimeError,
  MetisAcpService,
  MetisHostRuntime,
  MetisRoleRegistry,
  MetisSessionPolicyRegistry,
  createDshEngineRuntime,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
  pruneInternalWorkspacesFromDshRegistry,
  resolveHostNodeIdentity,
  type DshHostContextLike,
  type WorkSessionExecutionBridge,
} from '../src/index.ts'

describe('Stream A foundation (agent-server)', () => {
  it('resolveHostNodeIdentity persists stable nodeId & name across persistent and embedded-private modes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-node-ident-'))
    const metisHome = join(dir, 'home')
    try {
      // 1. Persistent server boot persists explicit nodeId & name into host/node-identity.json
      const first = resolveHostNodeIdentity(
        metisHome,
        { nodeId: 'nixos-desktop', nodeName: 'nixos-desktop' },
        { env: { METIS_HOME: metisHome }, defaultHostname: 'fallback-host' },
      )
      assert.deepEqual(first, { nodeId: 'nixos-desktop', name: 'nixos-desktop' })
      const identFile = join(metisHome, 'host', 'node-identity.json')
      assert.equal(existsSync(identFile), true)

      // 2. Subsequent embedded-private boot (no explicit config.nodeId) reads the same persisted identity
      const embedded = resolveHostNodeIdentity(
        metisHome,
        {},
        {
          env: { METIS_HOME: metisHome, METIS_LOCAL_PRIVATE: '1' },
          defaultHostname: 'different-host',
        },
      )
      assert.deepEqual(embedded, { nodeId: 'nixos-desktop', name: 'nixos-desktop' })

      // 3. Fallback reads host/server.json when node-identity.json does not exist yet
      const metisHome2 = join(dir, 'home-from-presence')
      mkdirSync(join(metisHome2, 'host'), { recursive: true })
      writeFileSync(
        join(metisHome2, 'host', 'server.json'),
        JSON.stringify({ nodeId: 'workstation-alpha', pid: 123, port: 4781, kind: 'persistent' }),
        'utf8',
      )
      const fromPresence = resolveHostNodeIdentity(
        metisHome2,
        {},
        {
          env: { METIS_HOME: metisHome2, METIS_LOCAL_PRIVATE: '1' },
          defaultHostname: 'ignored-host',
        },
      )
      assert.equal(fromPresence.nodeId, 'workstation-alpha')
      const persistedAfter = JSON.parse(
        readFileSync(join(metisHome2, 'host', 'node-identity.json'), 'utf8'),
      ) as { nodeId: string }
      assert.equal(persistedAfter.nodeId, 'workstation-alpha')
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('pruneInternalWorkspacesFromDshRegistry removes internal control paths while preserving user repos and worktrees', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-prune-ws-'))
    const metisHome = join(dir, '.metis')
    const deletedIds: string[] = []
    const items = [
      { id: 'ws-user', path: join(dir, 'project', 'metis') },
      { id: 'ws-wt', path: join(metisHome, 'worktrees', 'metis', 'feat-1') },
      { id: 'ws-chief', path: join(metisHome, 'work', 'chief') },
      { id: 'ws-scratch', path: join(metisHome, 'work', 'scratch') },
      { id: 'ws-sidecar', path: join(metisHome, 'work', 'sidecar') },
      { id: 'ws-acp-cwd', path: join(metisHome, 'acp-cwd') },
      { id: 'ws-host', path: join(metisHome, 'host') },
      { id: 'ws-root', path: metisHome },
    ]
    const ctx: DshHostContextLike = {
      workspaceRegistry: {
        list: () => items,
      },
      workspaceController: {
        delete: async (req) => {
          if (req.workspaceId) deletedIds.push(req.workspaceId)
        },
      },
    }
    try {
      const pruned = await pruneInternalWorkspacesFromDshRegistry(ctx, metisHome)
      assert.deepEqual(
        [...pruned].sort(),
        ['ws-acp-cwd', 'ws-chief', 'ws-host', 'ws-root', 'ws-scratch', 'ws-sidecar'],
      )
      assert.deepEqual([...deletedIds].sort(), [...pruned].sort())
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('DSH deleteSession enforces busy guard, aborts with force, unbinds Work, writes persistent deletedAtMs tombstone, and returns 404 on events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-dsh-delete-'))
    const metisHome = join(dir, '.metis')
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
      now: () => 1_700_000_000_000,
    })

    const cancelledIds: string[] = []
    const unboundWorkSessionIds: string[] = []
    const liveStatus = new Map<string, 'idle' | 'running'>([
      ['dsh-1', 'idle'],
      ['dsh-running', 'running'],
    ])

    const ctx: DshHostContextLike = {
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'dsh-1', cwd: '/repo/metis', running: liveStatus.get('dsh-1') === 'running' },
            { sessionId: 'dsh-running', cwd: '/repo/metis', running: liveStatus.get('dsh-running') === 'running' },
          ],
        }),
        cancel: async (req) => {
          cancelledIds.push(req.sessionId)
          liveStatus.set(req.sessionId, 'idle')
          return { cancelled: true }
        },
      },
      agents: {
        get: (id) =>
          liveStatus.has(id)
            ? { id, status: liveStatus.get(id) }
            : undefined,
      },
    }

    const workBridge: WorkSessionExecutionBridge = {
      validateWorkForSessionBind: ({ workId }) => ({ ok: true, workId }),
      commitSessionWorkBinding: () => {},
      unbindSessionWorkBinding: (sid) => {
        unboundWorkSessionIds.push(sid)
      },
      resolveSessionWorkContextMeta: () => undefined,
      prepareTurnExecutionContext: () => null,
    }

    const dshRuntime = createDshEngineRuntime(ctx, {
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
    })
    const hostRuntime = new MetisHostRuntime([dshRuntime], {
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      workSessionBridge: workBridge,
      metisHome,
    })

    try {
      assert.equal(DSH_RUNTIME_CAPABILITIES.supportsDelete, true)
      policyRegistry.bindSessionRole('dsh-1', { roleId: 'worker', workId: 'wrk_test_1' })

      // 1. Running DSH session without force -> 409 SESSION_BUSY
      await assert.rejects(
        () => hostRuntime.deleteSession({ sessionId: 'dsh-running' }),
        (err: unknown) => err instanceof HostRuntimeError && err.status === 409 && err.code === 'SESSION_BUSY',
      )

      // 2. Running DSH session with force: true -> cancels & tombstones
      const forceRes = await hostRuntime.deleteSession({ sessionId: 'dsh-running', force: true })
      assert.equal(forceRes.ok, true)
      assert.deepEqual(cancelledIds, ['dsh-running'])
      assert.equal(policyRegistry.isSessionDeleted('dsh-running'), true)

      // 3. Idle DSH session -> tombstoned, unbound from Work, hidden from listSessions & getSessionSummary, 404 on events
      const delRes = await hostRuntime.deleteSession({ sessionId: 'dsh-1' })
      assert.equal(delRes.ok, true)
      assert.ok(unboundWorkSessionIds.includes('dsh-1'))
      assert.equal(policyRegistry.isSessionDeleted('dsh-1'), true)
      assert.equal(policyRegistry.getSessionBinding('dsh-1'), undefined)
      assert.equal(await hostRuntime.getSessionSummary('dsh-1'), null)
      assert.equal((await hostRuntime.listSessions()).sessions.length, 0)
      await assert.rejects(
        () => hostRuntime.getSessionEvents({ sessionId: 'dsh-1', sinceSeq: 0 }),
        (err: unknown) => err instanceof HostRuntimeError && err.status === 404 && err.code === 'SESSION_NOT_FOUND',
      )

      // 4. Reload policyRegistry from disk -> tombstone persists across restart; restoreDeletedSession clears it
      const reloadedPolicy = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      assert.equal(reloadedPolicy.isSessionDeleted('dsh-1'), true)
      assert.equal(reloadedPolicy.isSessionDeleted('dsh-running'), true)
      assert.equal(reloadedPolicy.restoreDeletedSession('dsh-1'), true)
      assert.equal(reloadedPolicy.isSessionDeleted('dsh-1'), false)
      assert.equal(reloadedPolicy.getSessionBinding('dsh-1')?.workId, 'wrk_test_1')
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('MetisAcpService performs startup delayed quota warmup and cleans timer cleanly on dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-warmup-'))
    const configFile = join(dir, 'acp-engines.json')
    writeFileSync(
      configFile,
      JSON.stringify({ version: 1, engines: { agy: { enabled: true } } }),
      'utf8',
    )

    let usageCalls = 0
    const service = new MetisAcpService({
      configFile,
      startupQuotaWarmupDelayMs: 25,
      execCommand: async (cmd, args) => {
        if (cmd === 'agy' && args[0] === 'usage') {
          usageCalls += 1
          return {
            ok: true,
            stdout: 'Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-30T00:00:00Z\n',
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
    })

    try {
      assert.equal(usageCalls, 0)
      const deadline = Date.now() + 2_000
      while (usageCalls === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(usageCalls, 1)
      const cached = service.listCachedQuotas()
      assert.equal(cached.length, 1)
      assert.equal(cached[0]?.sourceKey, 'acp:agy')
      assert.equal(cached[0]?.status, 'ok')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }

    // Also verify disposing before warmup delay prevents any late probe
    const dir2 = mkdtempSync(join(tmpdir(), 'metis-acp-warmup-cancel-'))
    const configFile2 = join(dir2, 'acp-engines.json')
    writeFileSync(
      configFile2,
      JSON.stringify({ version: 1, engines: { agy: { enabled: true } } }),
      'utf8',
    )
    let cancelledCalls = 0
    const service2 = new MetisAcpService({
      configFile: configFile2,
      startupQuotaWarmupDelayMs: 60,
      execCommand: async () => {
        cancelledCalls += 1
        return { ok: true, stdout: '', stderr: '' }
      },
    })
    try {
      await service2.dispose()
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(cancelledCalls, 0)
    } finally {
      safeRemoveTree(dir2)
    }
  })

  it('host-runtime-events preserves structured { selected, custom, answerKind } in AskUser tool receipts and question_resolved events', () => {
    const acpNormalized = normalizeAcpEventsToMetis(
      'acp-agy-1',
      [
        {
          seq: 1,
          timestampMs: 1000,
          event: {
            kind: 'tool_call',
            toolCallId: 'tc-ask-1',
            name: 'ask_user',
            status: 'completed',
            rawInput: {
              questions: [
                {
                  id: 'q1',
                  question: 'Choose rollout strategy',
                  options: [{ label: 'Canary' }, { label: 'Blue-Green' }],
                },
                {
                  id: 'q2',
                  question: 'Extra notes',
                  options: [{ label: 'Keep default' }],
                },
              ],
            },
            rawOutput: {
              answers: [
                {
                  questionId: 'q1',
                  kind: 'preset_with_supplement',
                  selected: ['Canary'],
                  custom: 'Start at 5% traffic only',
                },
                {
                  questionId: 'q2',
                  kind: 'custom_only',
                  selected: [],
                  custom: 'Skip staging window',
                },
              ],
            },
          },
        },
        {
          seq: 2,
          timestampMs: 1001,
          event: {
            kind: 'question_resolved',
            requestId: 'req-1',
            action: 'accept',
            status: 'resolved',
            content: {
              strategy: 'Canary',
              strategy_other: 'Start at 5% traffic only',
              answers: [
                {
                  questionId: 'q1',
                  kind: 'preset_with_supplement',
                  selected: ['Canary'],
                  custom: 'Start at 5% traffic only',
                },
              ],
            },
          },
        },
      ],
      () => 1000,
      { driverId: 'agy' },
    )

    const toolEv = acpNormalized.find((e) => e.kind === 'tool_call')
    assert.ok(toolEv && toolEv.kind === 'tool_call')
    assert.equal(toolEv.viewPayload?.kind, 'ask_user')
    if (toolEv.viewPayload?.kind === 'ask_user') {
      assert.deepEqual(toolEv.viewPayload.questions[0]?.selected, ['Canary'])
      assert.equal(toolEv.viewPayload.questions[0]?.custom, 'Start at 5% traffic only')
      assert.equal(toolEv.viewPayload.questions[0]?.answerKind, 'preset_with_supplement')
      assert.equal(toolEv.viewPayload.questions[1]?.selected, undefined)
      assert.equal(toolEv.viewPayload.questions[1]?.custom, 'Skip staging window')
      assert.equal(toolEv.viewPayload.questions[1]?.answerKind, 'custom_only')
    }

    const acpResolved = acpNormalized.find((e) => e.kind === 'question_resolved')
    assert.ok(acpResolved && acpResolved.kind === 'question_resolved')
    assert.equal(acpResolved.answers?.length, 1)
    assert.deepEqual(acpResolved.answers?.[0]?.selected, ['Canary'])
    assert.equal(acpResolved.answers?.[0]?.custom, 'Start at 5% traffic only')

    // DSH question_resolved preserves semantic 3-state answer string as structured answers
    const dshResolved = normalizeDshEventsToMetis('dsh-1', [
      {
        seq: 10,
        type: 'user-questions/answered',
        createdAt: 2000,
        data: {
          callId: 'call-q1',
          answer:
            '[Selected Option]: Canary\n[Additional User Supplement / Constraint]: Limit to EU region（请以所选选项为基础，同时结合并满足用户的补充说明）',
        },
      },
    ])
    assert.equal(dshResolved.length, 1)
    const ev = dshResolved[0]!
    assert.equal(ev.kind, 'question_resolved')
    if (ev.kind === 'question_resolved') {
      assert.equal(ev.answers?.length, 1)
      assert.equal(ev.answers?.[0]?.kind, 'preset_with_supplement')
      assert.deepEqual(ev.answers?.[0]?.selected, ['Canary'])
      assert.equal(ev.answers?.[0]?.custom, 'Limit to EU region')
    }
  })
})
