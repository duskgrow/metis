import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type {
  HostCreateSessionRequest,
  HostSessionSummary,
  WorkActionResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  MetisWorkService,
  type MetisWorkHostRuntimeLike,
  type MetisWorkWorkspaceGitServiceLike,
} from '../src/work-http.ts'

interface FakeSessionRecord {
  sessionId: string
  state: HostSessionSummary['state']
  cwd: string
  roleId?: string
  title?: string
  archived: boolean
  events: Array<Record<string, unknown>>
  prompts: string[]
  systemTurns: Array<Record<string, unknown>>
  createReq: HostCreateSessionRequest
}

function createFakeHostRuntime(sessionEventBus: SessionEventBus) {
  let nextId = 1
  const sessions = new Map<string, FakeSessionRecord>()
  const cancelledIds: string[] = []
  let onBeforeCreateSession: ((req: HostCreateSessionRequest) => Promise<void> | void) | null = null
  let onAfterCreateSession: ((sessionId: string, req: HostCreateSessionRequest) => void) | null = null

  const toSummary = (s: FakeSessionRecord): HostSessionSummary => ({
    sessionId: s.sessionId,
    engineId: 'acp:agy',
    provider: 'acp:agy',
    title: s.title ?? s.sessionId,
    cwd: s.cwd,
    state: s.state,
    archived: s.archived,
    ...(s.roleId ? { roleId: s.roleId } : {}),
    lastActivityMs: Date.now(),
  })

  const runtime: MetisWorkHostRuntimeLike = {
    getEventBus: () => sessionEventBus,
    async listSessions() {
      return { ok: true, sessions: [...sessions.values()].map(toSummary) }
    },
    async getSessionSummary(sessionId: string) {
      const rec = sessions.get(sessionId)
      return rec ? toSummary(rec) : null
    },
    async createSession(req) {
      if (onBeforeCreateSession) {
        await onBeforeCreateSession(req)
      }
      const sessionId = `sess_${nextId++}`
      const rec: FakeSessionRecord = {
        sessionId,
        state: 'idle',
        cwd: req.cwd ?? process.cwd(),
        roleId: req.roleId,
        title: req.title,
        archived: false,
        events: [],
        prompts: [],
        systemTurns: [],
        createReq: req,
      }
      sessions.set(sessionId, rec)
      onAfterCreateSession?.(sessionId, req)
      return {
        ok: true,
        sessionId,
        engineId: 'acp:agy',
        provider: 'acp:agy',
        session: toSummary(rec),
      }
    },
    async sendPrompt(req) {
      const rec = sessions.get(req.sessionId)
      if (!rec) throw new Error(`Unknown session ${req.sessionId}`)
      rec.prompts.push(req.text ?? '')
      rec.state = 'running'
      return { ok: true, sessionId: req.sessionId, accepted: true }
    },
    async sendSystemExecutionTurn(sessionId, req) {
      const rec = sessions.get(sessionId)
      if (!rec) throw new Error(`Unknown session ${sessionId}`)
      rec.systemTurns.push(req as Record<string, unknown>)
      rec.state = 'running'
      return { ok: true, sessionId, accepted: true }
    },
    async cancelSession(req) {
      cancelledIds.push(req.sessionId)
      const rec = sessions.get(req.sessionId)
      if (rec) rec.state = 'idle'
      return { ok: true, sessionId: req.sessionId, cancelled: true }
    },
    async archiveSession(req) {
      const rec = sessions.get(req.sessionId)
      if (rec) {
        rec.archived = true
        rec.state = 'idle'
      }
      return { ok: true, sessionId: req.sessionId }
    },
    async getSessionEvents(query) {
      const rec = sessions.get(query.sessionId)
      return {
        ok: true,
        sessionId: query.sessionId,
        events: (rec?.events ?? []) as never[],
        latestSeq: rec?.events.length ?? 0,
      }
    },
  }

  return {
    runtime,
    sessions,
    cancelledIds,
    setBeforeCreateSession(fn: ((req: HostCreateSessionRequest) => Promise<void> | void) | null) {
      onBeforeCreateSession = fn
    },
    setAfterCreateSession(fn: ((sessionId: string, req: HostCreateSessionRequest) => void) | null) {
      onAfterCreateSession = fn
    },
    addManualSession(rec: Omit<FakeSessionRecord, 'events' | 'prompts' | 'systemTurns' | 'createReq'>) {
      sessions.set(rec.sessionId, {
        ...rec,
        events: [],
        prompts: [],
        systemTurns: [],
        createReq: { cwd: rec.cwd, roleId: rec.roleId, title: rec.title },
      })
    },
  }
}

function createFakeGitService(gitRepoRoots: ReadonlySet<string>) {
  let wtCounter = 0
  const createdWorktrees: Array<{ cwd: string; worktreePath: string; branch: string }> = []

  const gitService: MetisWorkWorkspaceGitServiceLike = {
    async getWorkspaceGit(cwd: string) {
      const isGitRepo = gitRepoRoots.has(cwd) || createdWorktrees.some((w) => w.worktreePath === cwd)
      return {
        isGitRepo,
        repoRoot: isGitRepo ? cwd : undefined,
        mainRepoRoot: isGitRepo ? cwd : undefined,
        branch: isGitRepo ? 'main' : undefined,
      }
    },
    async createWorktree(req) {
      wtCounter += 1
      const worktreePath = join(req.cwd, '..', `wt-auto-${wtCounter}`)
      mkdirSync(worktreePath, { recursive: true })
      const branch = req.branchName ?? `metis/auto-${wtCounter}`
      createdWorktrees.push({ cwd: req.cwd, worktreePath, branch })
      return {
        worktreePath,
        branch,
        repoRoot: req.cwd,
        mainRepoRoot: req.cwd,
        baseRef: req.baseRef ?? 'main',
      }
    },
    async removeWorktree() {
      return { ok: true }
    },
  }

  return { gitService, createdWorktrees }
}

describe('Plan Review Gate, Reviewer Ownership & Ready Buffer Auto-Scheduler', () => {
  it('keeps shaping multi-turn quiet, runs L0 spec preflight, advances to plan_review, runs <=2 in-place polish rounds, and parks in awaiting_human', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-plan-review-loop-'))
    const metisHome = join(tempDir, 'metis-home')
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      roleRegistry,
      sessionPolicyRegistry,
      sessionEventBus,
      hygieneIntervalMs: 0,
      autoReviewEnabled: true,
    })

    try {
      const work = (
        await service.createItem({
          title: 'Design plan review gate',
          status: 'shaping',
          autonomy: 'observe',
        })
      ).body.work

      const plannerSid = 'sess_planner_1'
      fakeHost.addManualSession({
        sessionId: plannerSid,
        state: 'idle',
        cwd: join(metisHome, 'work', 'scratch'),
        roleId: 'planner',
        title: 'Planner alignment',
        archived: false,
      })
      sessionPolicyRegistry.bindSessionRole(plannerSid, { roleId: 'planner', workId: work.id })
      service.bindSession({ action: 'bind', sessionId: plannerSid, workId: work.id, mode: 'direct' })

      // 1. Ordinary shaping discussion turn without stage_ready MUST NOT trigger reviewer!
      const plannerRec = fakeHost.sessions.get(plannerSid)!
      plannerRec.state = 'running'
      await service.getReactor().processSessionChange(plannerSid)
      plannerRec.events.push({ kind: 'assistant_message', text: 'I understand the scope. Shall we align on API?' })
      plannerRec.state = 'idle'
      await service.getReactor().processSessionChange(plannerSid)
      assert.equal(service.getItem(work.id).work.status, 'shaping')
      assert.equal(service.getKernel().listRuns({ workId: work.id, kind: 'audit' }).length, 0)

      // 2. Planner emits stage_ready with empty spec -> L0 preflight nudges planner once, stays in shaping
      plannerRec.state = 'running'
      await service.getReactor().processSessionChange(plannerSid)
      await service.callTool({ sessionId: plannerSid }, 'work_signal', {
        op: 'stage_ready',
        targetStage: 'ready',
        summary: 'Ready for review',
      })
      plannerRec.events.push({ kind: 'assistant_message', text: 'Signaled stage_ready.' })
      plannerRec.state = 'idle'
      await service.getReactor().processSessionChange(plannerSid)
      assert.equal(service.getItem(work.id).work.status, 'shaping', 'empty spec must fail L0 preflight')
      assert.equal(service.getKernel().listRuns({ workId: work.id, kind: 'audit' }).length, 0)
      assert.ok(
        plannerRec.systemTurns.some((turn) => turn.kind === 'shaping_contract_nudge'),
        'L0 spec preflight must send shaping_contract_nudge to planner',
      )

      // 3. Planner writes spec_brief_v2 artifact + livingSpec & re-emits stage_ready -> enters plan_review & launches blind reviewer in scratch dir
      plannerRec.state = 'running'
      await service.getReactor().processSessionChange(plannerSid)
      const specReportRes = await service.callTool({ sessionId: plannerSid }, 'work_signal', {
        op: 'report_artifact',
        artifactKind: 'spec',
        path: 'specs/plan-review-gate.md',
        title: 'Plan Review Gate Spec',
        content: '## Execution Spec\n1. Schema v5\n2. Plan review gate\n3. Ready scheduler.',
        l2: {
          envelopeKind: 'spec_brief_v2',
          goal: 'Add independent plan_review gate and ready auto-scheduler',
          mermaidDiagram: 'flowchart LR\n  Shaping --> PlanReview\n  PlanReview --> Ready',
          keyDecisions: [{ topic: 'Gate', decision: 'Dedicated plan_review status with blind reviewer' }],
          invariants: ['Non-human actors cannot skip plan_review'],
          slices: [
            {
              id: 'S1',
              title: 'Schema v5 and gate',
              paths: ['packages/work-core/src/ledger/store.ts'],
              intent: 'Lossless v5 migration and plan_review transitions',
            },
          ],
        },
      })
      assert.notEqual(specReportRes.isError, true, `spec report_artifact must succeed: ${JSON.stringify(specReportRes)}`)
      await service.callTool({ sessionId: plannerSid }, 'work_signal', {
        op: 'update_spec',
        livingSpec: '## Execution Spec\n1. Schema v5\n2. Plan review gate\n3. Ready scheduler.',
        acceptance: ['All checks pass'],
      })
      await service.callTool({ sessionId: plannerSid }, 'work_signal', {
        op: 'stage_ready',
        targetStage: 'plan_review',
        summary: 'Spec complete',
      })
      plannerRec.state = 'idle'
      plannerRec.events.push({ kind: 'assistant_message', text: 'Spec updated and submitted.' })
      await service.getReactor().processSessionChange(plannerSid)

      assert.equal(service.getItem(work.id).work.status, 'plan_review')
      assert.equal(service.getItem(work.id).work.liveExecution?.state, 'auditing')

      // 4. Run 3 rounds of changes_requested: Rounds 1 & 2 polish in-place inside plan_review (never bouncing to shaping!);
      // Round 3 hits cap (2/2) and parks in plan_review (awaiting_human)
      for (let round = 1; round <= 3; round += 1) {
        const runningAudits = service
          .getKernel()
          .listRuns({ workId: work.id, kind: 'audit', statuses: ['running'] })
        assert.equal(runningAudits.length, 1, `expected 1 running spec audit in round ${round}`)
        const auditRun = runningAudits[0]!
        assert.equal(auditRun.stage, 'plan_review')
        const revSid = auditRun.executorId.replace('audit:reviewer:', '')
        const revRec = fakeHost.sessions.get(revSid)!
        assert.equal(revRec.createReq.roleId, 'reviewer')
        assert.equal(
          revRec.cwd,
          join(metisHome, 'work', 'scratch'),
          'unmounted spec reviewer must isolate cwd to $METIS_HOME/work/scratch',
        )

        // Reviewer reports structured review_brief_v2 (round 1 & 3) and review_brief_v1 (round 2)
        // with top-level verdict='changes_requested' to prove both v1 & v2 envelopes preserve full findings
        const useV2 = round !== 2
        const reviewToolRes = await service.callTool({ sessionId: revSid }, 'work_signal', {
          op: 'report_artifact',
          artifactKind: 'review',
          verdict: 'changes_requested',
          title: `Spec Review Round ${round}`,
          content: `Missing technical edge case #${round}`,
          l2: {
            envelopeKind: useV2 ? 'review_brief_v2' : 'review_brief_v1',
            reviewPhase: 'plan_review',
            verdict: 'changes_requested',
            summary: `Technical edge case #${round}`,
            findings: [
              {
                severity: 'major',
                title: `Edge case #${round}`,
                location: 'packages/work-core/src/ledger/store.ts:220',
                ...(useV2 ? { violatedRef: 'INV-1' } : {}),
                scenario: `Migration fails under edge case #${round}`,
                fix: 'Clarify migration rollback step in spec',
              },
            ],
          },
        })
        assert.notEqual(
          reviewToolRes.isError,
          true,
          `structured review report_artifact must succeed cleanly: ${JSON.stringify(reviewToolRes)}`,
        )
        revRec.events.push({ kind: 'assistant_message', text: `Submitted structured review #${round}.` })
        revRec.state = 'idle'
        await service.getReactor().processSessionChange(revSid)

        // Reviewer session MUST remain bound permanently (never unbound on completion!)
        const boundIds = service.getKernel().getWorkSessions(work.id)
        assert.ok(boundIds.includes(revSid), 'reviewer session must remain bound to work after completion')

        if (round <= 2) {
          const cur = service.getItem(work.id).work
          assert.equal(cur.status, 'plan_review', `round ${round} must stay in plan_review (no shaping bounce)`)
          assert.equal(cur.traits.specAutoReworkCount, round)
          assert.equal(plannerRec.state, 'running', 'planner must be woken up in-place for spec polish')
          const lastFeedbackTurn = plannerRec.systemTurns.at(-1)
          assert.equal(lastFeedbackTurn?.kind, 'review_feedback')
          const forwardedFindings = (lastFeedbackTurn?.reviewFeedback?.findings ?? []).join('\n')
          assert.ok(
            forwardedFindings.includes('[MAJOR]') &&
              forwardedFindings.includes('packages/work-core/src/ledger/store.ts:220') &&
              forwardedFindings.includes('Clarify migration rollback step in spec'),
            `handleSpecReviewChangesRequested must forward structured findings for ${useV2 ? 'review_brief_v2' : 'review_brief_v1'}, got: ${forwardedFindings}`,
          )
          if (useV2) {
            assert.ok(
              forwardedFindings.includes('[INV-1]'),
              `review_brief_v2 violatedRef must be forwarded to planner, got: ${forwardedFindings}`,
            )
          }

          await service.getReactor().processSessionChange(plannerSid)

          if (round === 1) {
            // Major #3 regression A: T=0 requireSpecEnvelope MUST reject spec without l2 in plan_review
            const badSpecRes = await service.callTool({ sessionId: plannerSid }, 'work_signal', {
              op: 'report_artifact',
              artifactKind: 'spec',
              path: 'specs/broken-no-l2.md',
              title: 'Broken spec without l2',
              content: '## Broken spec without structured spec_brief_v2 envelope',
            })
            assert.equal(
              badSpecRes.isError,
              true,
              'plan_review report_artifact(spec) without l2 spec_brief_v2 must be rejected at T=0',
            )

            // Major #3 regression B: 5b MUST re-run T=1 runDeterministicShapingPreGate before re-auditing
            await service.callTool({ sessionId: plannerSid }, 'work_signal', {
              op: 'update_spec',
              acceptance: [],
            })
            const auditsBeforeGateBlock = service.getKernel().listRuns({ workId: work.id, kind: 'audit' }).length
            plannerRec.state = 'idle'
            plannerRec.events.push({ kind: 'assistant_message', text: 'Accidentally cleared acceptance.' })
            await service.getReactor().processSessionChange(plannerSid)
            assert.equal(
              service.getKernel().listRuns({ workId: work.id, kind: 'audit' }).length,
              auditsBeforeGateBlock,
              '5b T=1 pre-gate violation in plan_review must block launching next audit',
            )
            assert.equal(
              plannerRec.systemTurns.at(-1)?.kind,
              'shaping_contract_nudge',
              '5b T=1 pre-gate violation must nudge planner once with shaping_contract_nudge',
            )
            plannerRec.state = 'running'
            await service.getReactor().processSessionChange(plannerSid)
          }

          // Planner restores/updates valid spec & acceptance and settles -> passes 5b T=1 gate and triggers next spec audit
          await service.callTool({ sessionId: plannerSid }, 'work_signal', {
            op: 'update_spec',
            livingSpec: `## Execution Spec v${round + 1}\nFixed edge case #${round}.`,
            acceptance: ['All checks pass'],
          })
          plannerRec.state = 'idle'
          plannerRec.events.push({ kind: 'assistant_message', text: `Polished spec v${round + 1}.` })
          await service.getReactor().processSessionChange(plannerSid)
        } else {
          const cur = service.getItem(work.id).work
          assert.equal(cur.status, 'plan_review')
          assert.equal(cur.liveExecution?.state, 'awaiting_human')
          const bridge = await service.getBridge()
          assert.ok(
            bridge.pendingInteractions.some(
              (p) => p.id === `work:plan_review:${work.id}` && p.source.workId === work.id,
            ),
            'bridge must surface work:plan_review pending item when awaiting human',
          )
        }
      }
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('triggers consensus backflow (plan_review -> shaping), cancels active audit, and resets specAutoReworkCount on ambiguous, needs_input, human prompt, or human spec edit', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-plan-backflow-'))
    const metisHome = join(tempDir, 'metis-home')
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      roleRegistry,
      sessionPolicyRegistry,
      sessionEventBus,
      hygieneIntervalMs: 0,
      autoReviewEnabled: true,
    })

    try {
      // Helper to put a fresh work into plan_review with a running audit
      const makeAuditingWork = async (title: string) => {
        const w = (
          await service.createItem({
            title,
            status: 'shaping',
            livingSpec: '## Initial Spec\nDetailed executable specification covering architecture, migration, and verification.',
            acceptance: ['Unit tests pass cleanly'],
          })
        ).body.work
        const pSid = `sess_plan_${w.id}`
        fakeHost.addManualSession({
          sessionId: pSid,
          state: 'idle',
          cwd: join(metisHome, 'work', 'scratch'),
          roleId: 'planner',
          archived: false,
        })
        sessionPolicyRegistry.bindSessionRole(pSid, { roleId: 'planner', workId: w.id })
        service.bindSession({ action: 'bind', sessionId: pSid, workId: w.id, mode: 'direct' })
        fakeHost.sessions.get(pSid)!.state = 'running'
        await service.getReactor().processSessionChange(pSid)
        const specRes = await service.callTool({ sessionId: pSid }, 'work_signal', {
          op: 'report_artifact',
          artifactKind: 'spec',
          path: `specs/${w.id}.md`,
          title: `${title} Spec`,
          content: '## Initial Spec\nDetailed executable specification covering architecture, migration, and verification.',
          l2: {
            envelopeKind: 'spec_brief_v2',
            goal: `Deliver ${title}`,
            mermaidDiagram: 'flowchart LR\n  Shaping --> PlanReview',
            keyDecisions: [{ topic: 'Consensus', decision: 'Backflow to shaping on ambiguity' }],
            invariants: ['Cancel running audit on backflow'],
            slices: [
              {
                id: 'S1',
                title: 'Consensus backflow',
                paths: ['packages/agent-server/src/work-reactor.ts'],
                intent: 'Cancel active audit and return to shaping',
              },
            ],
          },
        })
        assert.notEqual(specRes.isError, true, `spec report_artifact must succeed: ${JSON.stringify(specRes)}`)
        await service.callTool({ sessionId: pSid }, 'work_signal', {
          op: 'stage_ready',
          targetStage: 'plan_review',
          summary: 'Ready',
        })
        fakeHost.sessions.get(pSid)!.events.push({ kind: 'assistant_message', text: 'Ready.' })
        fakeHost.sessions.get(pSid)!.state = 'idle'
        await service.getReactor().processSessionChange(pSid)
        const audit = service
          .getKernel()
          .listRuns({ workId: w.id, kind: 'audit', statuses: ['running'] })[0]!
        const revSid = audit.executorId.replace('audit:reviewer:', '')
        // Simulate prior polish count so we verify reset to 0
        service.getKernel().updateWork(w.id, {
          traits: { ...service.getItem(w.id).work.traits, specAutoReworkCount: 2 },
        })
        return { workId: w.id, plannerSid: pSid, reviewerSid: revSid }
      }

      // Case A: reviewer emits structured verdict = 'ambiguous' -> back to shaping + reset count
      const caseA = await makeAuditingWork('Ambiguous spec')
      const ambRes = await service.callTool({ sessionId: caseA.reviewerSid }, 'work_signal', {
        op: 'report_artifact',
        artifactKind: 'review',
        verdict: 'ambiguous',
        title: 'Ambiguous verdict',
        content: 'Needs human decision on billing policy',
        l2: {
          envelopeKind: 'review_brief_v1',
          reviewPhase: 'plan_review',
          verdict: 'ambiguous',
          summary: 'Requires human decision',
          findings: [],
        },
      })
      assert.notEqual(
        ambRes.isError,
        true,
        `ambiguous review report_artifact must succeed cleanly: ${JSON.stringify(ambRes)}`,
      )
      fakeHost.sessions.get(caseA.reviewerSid)!.state = 'idle'
      await service.getReactor().processSessionChange(caseA.reviewerSid)
      assert.equal(service.getItem(caseA.workId).work.status, 'shaping')
      assert.equal(service.getItem(caseA.workId).work.traits.specAutoReworkCount, 0)

      // Case B: human prompt in planner session while plan_review audit is running -> cancels audit + back to shaping
      const caseB = await makeAuditingWork('Human interrupts audit')
      const bridge = service.asWorkSessionExecutionBridge()
      await bridge.onHumanPromptInWorkSession?.({
        sessionId: caseB.plannerSid,
        text: 'Actually let us change the scope',
      })
      assert.ok(
        fakeHost.cancelledIds.includes(caseB.reviewerSid),
        'human prompt in planner session must cancel active spec audit',
      )
      assert.equal(service.getItem(caseB.workId).work.status, 'shaping')
      assert.equal(service.getItem(caseB.workId).work.traits.specAutoReworkCount, 0)

      // Case C: human edits livingSpec via updateItem while in plan_review -> cancels audit + back to shaping
      const caseC = await makeAuditingWork('Human edits spec')
      await service.updateItem({
        workId: caseC.workId,
        livingSpec: '## Human Edited Spec\nChanged requirement.',
        lockSpec: true,
      })
      assert.ok(
        fakeHost.cancelledIds.includes(caseC.reviewerSid),
        'human editing livingSpec must cancel active spec audit',
      )
      assert.equal(service.getItem(caseC.workId).work.status, 'shaping')
      assert.equal(service.getItem(caseC.workId).work.traits.specAutoReworkCount, 0)

      // Case D: planner emits needs_input during plan_review -> back to shaping + reset count
      const caseD = await makeAuditingWork('Planner hits consensus question')
      fakeHost.sessions.get(caseD.plannerSid)!.state = 'running'
      await service.getReactor().processSessionChange(caseD.plannerSid)
      await service.callTool({ sessionId: caseD.plannerSid }, 'work_signal', {
        op: 'needs_input',
        summary: 'Should we support offline mode?',
      })
      fakeHost.sessions.get(caseD.plannerSid)!.state = 'idle'
      await service.getReactor().processSessionChange(caseD.plannerSid)
      assert.equal(service.getItem(caseD.workId).work.status, 'shaping')
      assert.equal(service.getItem(caseD.workId).work.traits.specAutoReworkCount, 0)
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('enforces strict review phase isolation, self-heals orphan audit runs, auto-schedules observe/auto ready items with default Git Worktree, and guards unmounted works', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-ready-scheduler-'))
    const metisHome = join(tempDir, 'metis-home')
    const gitRepo = join(tempDir, 'git-repo')
    const folderDir = join(tempDir, 'plain-folder')
    mkdirSync(join(gitRepo, '.git'), { recursive: true })
    mkdirSync(folderDir, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const fakeGit = createFakeGitService(new Set([gitRepo]))
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      workspaceGitService: fakeGit.gitService,
      roleRegistry,
      sessionPolicyRegistry,
      sessionEventBus,
      listRegisteredWorkspaces: () => [gitRepo, folderDir],
      hygieneIntervalMs: 0,
      maxAutoConcurrency: 4,
      autoReviewEnabled: true,
    })

    try {
      // 1. Unmounted plan_review work -> human approve without cwd returns 409 WORKSPACE_MOUNT_REQUIRED
      const unmountedPlan = (
        await service.createItem({
          title: 'Observe ready work',
          status: 'plan_review',
          autonomy: 'observe',
          livingSpec: '## Approved Spec\nReady to execute.',
        })
      ).body.work

      // Add an approved plan_review artifact first to verify stage isolation later
      service.getKernel().recordArtifact({
        workId: unmountedPlan.id,
        kind: 'review',
        title: 'Spec Review Approved',
        content: 'APPROVED',
        stage: 'plan_review',
        originRoleId: 'reviewer',
        l2Detail: {
          envelopeKind: 'review_brief_v1',
          reviewPhase: 'plan_review',
          verdict: 'approved',
          summary: 'Spec approved',
          findings: [],
          reviewerSessionId: 'sess_spec_rev_1',
        },
      })

      let caughtCode: string | null = null
      try {
        await service.performAction({
          workId: unmountedPlan.id,
          action: 'approve',
        })
      } catch (err) {
        caughtCode = (err as { code?: string }).code ?? null
      }
      assert.equal(
        caughtCode,
        'WORKSPACE_MOUNT_REQUIRED',
        'approving unmounted once work without cwd must require workspace mount',
      )

      // 2. Approving with cwd atomically mounts gitRepo, sets preferredIsolation, transitions -> ready,
      // and observe work is auto-scheduled into a NEW Git Worktree!
      const approveRes = (await service.performAction({
        workId: unmountedPlan.id,
        action: 'approve',
        cwd: gitRepo,
      })) as WorkActionResponse
      assert.equal(approveRes.ok, true)
      // Run tick deterministically (frontier tick is also scheduled immediately)
      await service.getReactor().runAutopilotTick()

      const afterAuto = service.getItem(unmountedPlan.id).work
      assert.equal(
        afterAuto.status,
        'active',
        'observe work approved into ready MUST be auto-dispatched by ready buffer scheduler',
      )
      assert.equal(
        fakeGit.createdWorktrees.length,
        1,
        'Git mount write lease must default to creating a new isolated git_worktree',
      )
      const leases = service.getKernel().listLeases({ workId: unmountedPlan.id })
      assert.ok(
        leases.some((l) => l.status === 'active' && l.isolationKind === 'git_worktree'),
        'expected active git_worktree lease',
      )

      // 3. Move to review stage -> MUST launch a fresh delivery reviewer (NOT carry over plan_review approval!)
      service.getKernel().transitionWork(unmountedPlan.id, 'review', {
        actor: 'agent:orchestrator',
      })
      await service.getReactor().evaluateWorkInReview(service.getKernel(), unmountedPlan.id)
      const deliveryAudits = service
        .getKernel()
        .listRuns({ workId: unmountedPlan.id, kind: 'audit' })
        .filter((r) => r.stage === 'review')
      assert.equal(
        deliveryAudits.length,
        1,
        'delivery review MUST NOT be skipped by an earlier plan_review approval',
      )

      // 4. Folder (non-Git) mount gracefully degrades to in_place without calling createWorktree
      const folderWork = (
        await service.createItem({
          title: 'Folder observe work',
          status: 'plan_review',
          autonomy: 'observe',
          livingSpec: '## Folder task',
        })
      ).body.work
      await service.performAction({
        workId: folderWork.id,
        action: 'approve',
        cwd: folderDir,
      })
      await service.getReactor().runAutopilotTick()
      assert.equal(service.getItem(folderWork.id).work.status, 'active')
      assert.equal(
        fakeGit.createdWorktrees.length,
        1,
        'folder mount must gracefully degrade to in_place without creating git worktree',
      )

      // 5. Unmounted ready work NEVER blind-guesses listRegisteredWorkspaces()[0]; parks in waiting_human
      const unmountedReady = (
        await service.createItem({
          title: 'Unmounted ready item',
          status: 'ready',
          autonomy: 'auto',
        })
      ).body.work
      await service.getReactor().runAutopilotTick()
      const unmountedAfter = service.getItem(unmountedReady.id).work
      assert.equal(unmountedAfter.status, 'ready', 'unmounted ready work must not blind-guess a workspace')
      assert.equal(unmountedAfter.liveExecution?.state, 'waiting_human')

      // 6. Self-healing historical orphan audit:reviewer:* sessions on DB open
      const orphanWork = (
        await service.createItem({
          title: 'Orphan audit recovery',
          status: 'review',
        })
      ).body.work
      const orphanSid = 'sess_hist_orphan_rev'
      fakeHost.addManualSession({
        sessionId: orphanSid,
        state: 'idle',
        cwd: gitRepo,
        roleId: 'reviewer',
        title: '[审查] Orphan audit recovery',
        archived: false,
      })
      service.getKernel().startRun({
        workId: orphanWork.id,
        kind: 'audit',
        executorId: `audit:reviewer:${orphanSid}`,
        stage: 'review',
      })
      const runId = service.getKernel().listRuns({ workId: orphanWork.id, kind: 'audit' })[0]!.id
      service.getKernel().updateRun(runId, { status: 'completed' })
      assert.equal(
        service.getKernel().getWorkSessions(orphanWork.id).includes(orphanSid),
        false,
        'precondition: historical orphan reviewer is unbound',
      )
      await service.dispose()

      // Re-open service on same metisHome -> reconcileStaleRunsOnOpen rebinds orphan reviewer as ask_only
      const reopened = new MetisWorkService({
        metisHome,
        hostRuntime: fakeHost.runtime,
        workspaceGitService: fakeGit.gitService,
        roleRegistry,
        sessionPolicyRegistry,
        sessionEventBus,
        listRegisteredWorkspaces: () => [gitRepo, folderDir],
        hygieneIntervalMs: 0,
      })
      try {
        // Trigger lazy open + wait for async reconcileStaleRunsOnOpen() to finish
        await reopened.getBridge()
        const healedIds = reopened.getKernel().getWorkSessions(orphanWork.id)
        assert.ok(healedIds.includes(orphanSid), 'reopen must self-heal historical orphan audit:reviewer:* binding')
        const sub = reopened
          .getKernel()
          .listSubscriptions({ workId: orphanWork.id })
          .find((s) => s.threadKey === orphanSid)
        assert.equal(sub?.mode, 'ask_only')
      } finally {
        await reopened.dispose()
      }
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('guards autopilot slots from shaping/plan_review starvation, reconciles idle interrupted plan_review audits, closes audit launch race, and excludes reviewer from redirect followups', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-plan-rework-guards-'))
    const metisHome = join(tempDir, 'metis-home')
    const gitRepo = join(tempDir, 'repo-git')
    mkdirSync(join(gitRepo, '.git'), { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const fakeGit = createFakeGitService(new Set([gitRepo]))
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      workspaceGitService: fakeGit.gitService,
      roleRegistry,
      sessionPolicyRegistry,
      sessionEventBus,
      listRegisteredWorkspaces: () => [gitRepo],
      hygieneIntervalMs: 0,
      maxAutoConcurrency: 1,
      autoReviewEnabled: true,
    })

    try {
      // 1. Running shaping & plan_review planner runs MUST NOT starve execution concurrency slots (maxAutoConcurrency=1)
      const shapingW = (await service.createItem({ title: 'Shaping chat', status: 'shaping' })).body.work
      const planReviewW = (
        await service.createItem({
          title: 'Plan polish',
          status: 'plan_review',
          livingSpec: '## Spec\nReady for polish.',
          acceptance: ['Passes'],
        })
      ).body.work
      service.getKernel().startRun({
        workId: shapingW.id,
        kind: 'execute',
        executorId: 'session:sess_shaping_active',
        stage: 'shaping',
        status: 'running',
      })
      service.getKernel().startRun({
        workId: planReviewW.id,
        kind: 'execute',
        executorId: 'session:sess_plan_polish',
        stage: 'plan_review',
        status: 'running',
      })
      assert.equal(
        service.getReactor().getAutopilotStatus().activeAutoRuns,
        0,
        'shaping and plan_review execute runs must NOT occupy execution concurrency slots',
      )

      const readyW = (
        await service.createItem({
          title: 'Ready while shaping active',
          status: 'ready',
          autonomy: 'observe',
        })
      ).body.work
      await service.getKernel().mountWorkspace(readyW.id, {
        driver: 'git',
        rootPath: gitRepo,
      })
      const dispatched = await service.getReactor().runAutopilotTick()
      assert.deepEqual(dispatched, [readyW.id], 'ready work must dispatch cleanly despite running shaping/plan_review runs')
      assert.equal(service.getReactor().getAutopilotStatus().activeAutoRuns, 1)

      // 2. launchIndependentReviewerAudit async race: human interrupts while createSession is awaiting
      const raceWork = (
        await service.createItem({
          title: 'Race guard work',
          status: 'plan_review',
          livingSpec: '## Race Spec\nDetails for audit.',
          acceptance: ['Safe against async drift'],
        })
      ).body.work
      const racePlannerSid = 'sess_race_planner'
      fakeHost.addManualSession({
        sessionId: racePlannerSid,
        state: 'idle',
        cwd: gitRepo,
        roleId: 'planner',
        archived: false,
      })
      sessionPolicyRegistry.bindSessionRole(racePlannerSid, { roleId: 'planner', workId: raceWork.id })
      service.bindSession({ action: 'bind', sessionId: racePlannerSid, workId: raceWork.id, mode: 'direct' })
      await service.getKernel().mountWorkspace(raceWork.id, {
        driver: 'git',
        rootPath: gitRepo,
      })

      let resolveCreateGate!: () => void
      const createGate = new Promise<void>((resolve) => {
        resolveCreateGate = resolve
      })
      let createEntered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        createEntered = resolve
      })
      fakeHost.setBeforeCreateSession(async (req) => {
        if (req.roleId === 'reviewer' && req.workId === raceWork.id) {
          createEntered()
          await createGate
        }
      })
      // Mirror host-runtime.ts:9251 writing SQLite subscription during createSession
      fakeHost.setAfterCreateSession((sid, req) => {
        if (req.roleId === 'reviewer' && req.workId === raceWork.id) {
          service.getKernel().bindSessionToWork(sid, raceWork.id, {
            mode: 'ask_only',
            actor: 'human',
          })
        }
      })

      const evalPromise = service.getReactor().evaluateWorkInPlanReview(service.getKernel(), raceWork.id)
      await enteredPromise
      // Human interrupts during await createSession -> transitions work back to shaping
      await service.asWorkSessionExecutionBridge().onHumanPromptInWorkSession?.({
        sessionId: racePlannerSid,
        text: 'Stop audit, let us change direction',
      })
      assert.equal(service.getItem(raceWork.id).work.status, 'shaping')

      // Release createSession -> reactor must notice drift, NOT start stale audit run, release lease, unbind subscription, and archive stale session
      resolveCreateGate()
      await evalPromise
      fakeHost.setBeforeCreateSession(null)
      fakeHost.setAfterCreateSession(null)

      assert.equal(service.getItem(raceWork.id).work.status, 'shaping')
      assert.equal(
        service.getKernel().listRuns({ workId: raceWork.id, kind: 'audit' }).length,
        0,
        'drifted audit launch must NEVER create a stale audit run',
      )
      assert.equal(
        service.getKernel().listLeases({ workId: raceWork.id, status: 'active' }).length,
        0,
        'drifted audit launch must release its acquired read_only lease',
      )
      const staleCreated = [...fakeHost.sessions.values()].find(
        (s) => s.createReq.roleId === 'reviewer' && s.createReq.workId === raceWork.id,
      )
      assert.ok(staleCreated, 'expected in-flight reviewer session to have been created before drift check')
      assert.equal(staleCreated.archived, true, 'drifted reviewer session must be archived on cleanup')
      assert.equal(
        service.getKernel().getWorkSessions(raceWork.id).includes(staleCreated.sessionId),
        false,
        'drifted reviewer session subscription must be unbound so no ghost archived subscription remains',
      )
      assert.notEqual(
        service.getItem(raceWork.id).work.liveExecution?.state,
        'auditing',
        'drifted launch must NOT overwrite liveExecution with auditing',
      )

      // 3. redirect follow-up MUST strictly exclude reviewer sessions when no planner/orchestrator exists
      const reviewOnlyWork = (
        await service.createItem({
          title: 'Reviewer-only redirect guard',
          status: 'plan_review',
          livingSpec: '## Spec\nRedirect guard.',
          acceptance: ['Does not prompt reviewer'],
        })
      ).body.work
      const revOnlySid = 'sess_rev_only_guard'
      fakeHost.addManualSession({
        sessionId: revOnlySid,
        state: 'idle',
        cwd: gitRepo,
        roleId: 'reviewer',
        archived: false,
      })
      sessionPolicyRegistry.bindSessionRole(revOnlySid, { roleId: 'reviewer', workId: reviewOnlyWork.id })
      service.bindSession({ action: 'bind', sessionId: revOnlySid, workId: reviewOnlyWork.id, mode: 'ask_only' })
      await service.performAction({
        workId: reviewOnlyWork.id,
        action: 'redirect',
        note: 'Please revise section 2',
      })
      assert.equal(
        fakeHost.sessions.get(revOnlySid)!.prompts.length,
        0,
        'human redirect follow-up must NEVER prompt a bound reviewer session',
      )
      assert.equal(service.getItem(reviewOnlyWork.id).work.status, 'shaping')

      // 3b. updateItem transitioning shaping -> plan_review MUST trigger evaluateWorkInPlanReview
      const manualPlanWork = (
        await service.createItem({
          title: 'Manual updateItem into plan_review',
          status: 'shaping',
          livingSpec: '## Manual Spec\nSwitched via WorkItemHomeView status menu.',
          acceptance: ['Triggers independent reviewer audit'],
        })
      ).body.work
      await service.updateItem({
        workId: manualPlanWork.id,
        status: 'plan_review',
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      const manualPlanAudits = service
        .getKernel()
        .listRuns({ workId: manualPlanWork.id, kind: 'audit', statuses: ['running'] })
      assert.equal(
        manualPlanAudits.length,
        1,
        'updateItem switching status into plan_review must trigger evaluateWorkInPlanReview',
      )
      assert.equal(manualPlanAudits[0]!.stage, 'plan_review')

      // 4. reconcileStaleRunsOnOpen:
      //    (a) detects persisted idle reviewer session for interrupted plan_review audit,
      //        releases its read_only lease, and re-triggers spec audit automatically on reopen
      //    (b) preserves active read_write git_worktree lease of an interrupted active execute run
      //        so host restart NEVER drops uncommitted worktree edits or leaks orphan worktrees
      const interruptedWork = (
        await service.createItem({
          title: 'Restart interrupted plan_review audit',
          status: 'plan_review',
          livingSpec: '## Restart Spec\nMust recover cleanly after host restart.',
          acceptance: ['Recovers auditing after restart'],
        })
      ).body.work
      await service.getKernel().mountWorkspace(interruptedWork.id, {
        driver: 'git',
        rootPath: gitRepo,
      })
      const mount = service.getKernel().repo.getMount(service.getItem(interruptedWork.id).work.workspaceMountId!)!
      const oldLease = service.getKernel().createLease({
        workId: interruptedWork.id,
        mountId: mount.id,
        checkoutPath: gitRepo,
        isolationKind: 'none',
        access: 'read_only',
        actor: 'system:reviewer',
      })
      const idleRevSid = 'sess_idle_interrupted_rev'
      fakeHost.addManualSession({
        sessionId: idleRevSid,
        state: 'idle',
        cwd: gitRepo,
        roleId: 'reviewer',
        archived: false,
      })
      const oldAuditRun = service.getKernel().startRun({
        workId: interruptedWork.id,
        kind: 'audit',
        executorId: `audit:reviewer:${idleRevSid}`,
        leaseId: oldLease.id,
        stage: 'plan_review',
        status: 'running',
      })

      const interruptedActiveWork = (
        await service.createItem({
          title: 'Restart interrupted active worktree run',
          status: 'active',
          livingSpec: '## Active Worktree\nMust preserve read_write lease across restart.',
        })
      ).body.work
      await service.getKernel().mountWorkspace(interruptedActiveWork.id, {
        driver: 'git',
        rootPath: gitRepo,
      })
      const activeMount = service
        .getKernel()
        .repo.getMount(service.getItem(interruptedActiveWork.id).work.workspaceMountId!)!
      const activeWriteLease = service.getKernel().createLease({
        workId: interruptedActiveWork.id,
        mountId: activeMount.id,
        checkoutPath: join(tempDir, 'worktrees', 'wt-preserved'),
        isolationKind: 'git_worktree',
        access: 'read_write',
        refName: 'metis/wt-preserved',
        actor: 'system:autopilot',
      })
      const idleExecSid = 'sess_idle_interrupted_exec'
      fakeHost.addManualSession({
        sessionId: idleExecSid,
        state: 'idle',
        cwd: activeWriteLease.checkoutPath,
        roleId: 'orchestrator',
        archived: false,
      })
      const oldExecRun = service.getKernel().startRun({
        workId: interruptedActiveWork.id,
        kind: 'execute',
        executorId: `session:${idleExecSid}`,
        leaseId: activeWriteLease.id,
        stage: 'active',
        status: 'running',
      })
      await service.dispose()

      const reopened = new MetisWorkService({
        metisHome,
        hostRuntime: fakeHost.runtime,
        workspaceGitService: fakeGit.gitService,
        roleRegistry,
        sessionPolicyRegistry,
        sessionEventBus,
        listRegisteredWorkspaces: () => [gitRepo],
        hygieneIntervalMs: 0,
        autoReviewEnabled: true,
      })
      try {
        const reconciledCount = await reopened.reconcileStaleRunsOnOpen()
        assert.ok(reconciledCount >= 2, 'both idle audit and idle execute runs must be reconciled as stale')
        assert.equal(reopened.getKernel().getRun(oldAuditRun.id)?.status, 'failed')
        assert.equal(
          reopened.getKernel().repo.getLease(oldLease.id)?.status,
          'released',
          'stale read_only audit lease must be released during reconcileStaleRunsOnOpen',
        )
        assert.equal(reopened.getKernel().getRun(oldExecRun.id)?.status, 'failed')
        assert.equal(
          reopened.getKernel().getWork(interruptedActiveWork.id)?.status,
          'active',
          'R2 boot recovery keeps active Work in active and resumes the original session with host_restart_recovery',
        )
        assert.equal(
          fakeHost.sessions.get(idleExecSid)?.systemTurns.at(-1)?.kind,
          'host_restart_recovery',
          'R2 boot recovery must send host_restart_recovery to the interrupted orchestrator session',
        )
        assert.equal(
          reopened.getKernel().repo.getLease(activeWriteLease.id)?.status,
          'active',
          'active read_write git_worktree lease MUST be preserved across host restart so worktree changes are never dropped',
        )
        // Wait a microtask tick for async evaluateWorkInPlanReview recovery to create a fresh audit run
        await new Promise((resolve) => setTimeout(resolve, 25))
        const recoveredRunningAudits = reopened
          .getKernel()
          .listRuns({ workId: interruptedWork.id, kind: 'audit', statuses: ['running'] })
        assert.equal(
          recoveredRunningAudits.length,
          1,
          'reconcileStaleRunsOnOpen must re-launch interrupted plan_review spec audit',
        )
        assert.notEqual(recoveredRunningAudits[0]!.id, oldAuditRun.id)

        // 5. Manual updateItem & transition returning plan_review -> shaping MUST reset specAutoReworkCount to 0
        const manualBackA = (
          await reopened.createItem({
            title: 'Manual updateItem back to shaping',
            status: 'plan_review',
            livingSpec: '## Spec A',
          })
        ).body.work
        reopened.getKernel().updateWork(manualBackA.id, {
          mergeTraits: { specAutoReworkCount: 2 },
        })
        await reopened.updateItem({ workId: manualBackA.id, status: 'shaping' })
        assert.equal(
          reopened.getItem(manualBackA.id).work.traits.specAutoReworkCount,
          0,
          'updateItem plan_review -> shaping must reset specAutoReworkCount to 0',
        )

        const manualBackB = (
          await reopened.createItem({
            title: 'Manual transition back to shaping',
            status: 'plan_review',
            livingSpec: '## Spec B',
          })
        ).body.work
        reopened.getKernel().updateWork(manualBackB.id, {
          mergeTraits: { specAutoReworkCount: 2 },
        })
        await reopened.performAction({
          workId: manualBackB.id,
          action: 'transition',
          toStatus: 'shaping',
        })
        assert.equal(
          reopened.getItem(manualBackB.id).work.traits.specAutoReworkCount,
          0,
          'transition plan_review -> shaping must reset specAutoReworkCount to 0',
        )

        // 6. handleSessionError on an audit run without in-memory auditMeta MUST fall back to failedRun.leaseId
        const errAuditWork = (
          await reopened.createItem({
            title: 'Error audit fallback lease release',
            status: 'plan_review',
            livingSpec: '## Spec Err',
          })
        ).body.work
        await reopened.getKernel().mountWorkspace(errAuditWork.id, {
          driver: 'git',
          rootPath: gitRepo,
        })
        const errMount = reopened
          .getKernel()
          .repo.getMount(reopened.getItem(errAuditWork.id).work.workspaceMountId!)!
        const errAuditLease = reopened.getKernel().createLease({
          workId: errAuditWork.id,
          mountId: errMount.id,
          checkoutPath: gitRepo,
          isolationKind: 'none',
          access: 'read_only',
          actor: 'system:reviewer',
        })
        const errRevSid = 'sess_err_audit_fallback'
        fakeHost.addManualSession({
          sessionId: errRevSid,
          state: 'error',
          cwd: gitRepo,
          roleId: 'reviewer',
          archived: false,
        })
        reopened.getKernel().startRun({
          workId: errAuditWork.id,
          kind: 'audit',
          executorId: `audit:reviewer:${errRevSid}`,
          leaseId: errAuditLease.id,
          stage: 'plan_review',
          status: 'running',
        })
        reopened.getKernel().bindSessionToWork(errRevSid, errAuditWork.id, {
          mode: 'ask_only',
          actor: 'system:reviewer',
        })
        await reopened.getReactor().processSessionChange(errRevSid)
        assert.equal(
          reopened.getKernel().repo.getLease(errAuditLease.id)?.status,
          'released',
          'handleSessionError must fall back to failedRun.leaseId when auditMeta is absent',
        )

        // 7. dispatchWork omitting isolation & createWorktree MUST respect existing traits.preferredIsolation='in_place'
        //    while still defaulting to git_worktree when preferredIsolation is unset
        const wtCountBeforeDispatch = fakeGit.createdWorktrees.length
        const optedOutDispatchWork = (
          await reopened.createItem({
            title: 'Direct dispatch respects preferredIsolation=in_place',
            status: 'ready',
            livingSpec: '## In-place spec',
          })
        ).body.work
        await reopened.getKernel().mountWorkspace(optedOutDispatchWork.id, {
          driver: 'git',
          rootPath: gitRepo,
        })
        reopened.getKernel().updateWork(optedOutDispatchWork.id, {
          mergeTraits: { preferredIsolation: 'in_place' },
        })
        await reopened.dispatchWork({
          workId: optedOutDispatchWork.id,
          cwd: gitRepo,
          roleId: 'orchestrator',
        })
        assert.equal(
          fakeGit.createdWorktrees.length,
          wtCountBeforeDispatch,
          'dispatchWork omitting isolation/createWorktree must honor traits.preferredIsolation=in_place without creating a worktree',
        )
        const inPlaceLeases = reopened
          .getKernel()
          .listLeases({ workId: optedOutDispatchWork.id, status: 'active' })
        assert.equal(inPlaceLeases.length, 1)
        assert.equal(inPlaceLeases[0]!.isolationKind, 'none')

        const defaultIsoDispatchWork = (
          await reopened.createItem({
            title: 'Direct dispatch defaults to git_worktree when unspecified',
            status: 'ready',
            livingSpec: '## Default worktree spec',
          })
        ).body.work
        await reopened.getKernel().mountWorkspace(defaultIsoDispatchWork.id, {
          driver: 'git',
          rootPath: gitRepo,
        })
        await reopened.dispatchWork({
          workId: defaultIsoDispatchWork.id,
          cwd: gitRepo,
          roleId: 'orchestrator',
        })
        assert.equal(
          fakeGit.createdWorktrees.length,
          wtCountBeforeDispatch + 1,
          'dispatchWork omitting isolation/createWorktree must still default to new git_worktree on Git repo',
        )
        const isoLeases = reopened
          .getKernel()
          .listLeases({ workId: defaultIsoDispatchWork.id, status: 'active' })
        assert.equal(isoLeases.length, 1)
        assert.equal(isoLeases[0]!.isolationKind, 'git_worktree')
      } finally {
        await reopened.dispose()
      }
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('Post-Rebase 72d23b5 regressions: R2 recovery never hijacks permanent reviewer, drainPaused blocks 5b nudge, and defer cancels plan_review audit', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-plan-review-r2-guard-'))
    const metisHome = join(tempDir, 'metis-home')
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      roleRegistry,
      sessionPolicyRegistry,
      sessionEventBus,
      hygieneIntervalMs: 0,
      autoReviewEnabled: true,
    })

    try {
      // 1. Major #1: active Work with permanently bound plan_review reviewer + crashed pending:dispatch
      //    MUST NOT hijack reviewer, MUST preserve ask_only subscription, and MUST roll back active -> ready
      const activeWork = (
        await service.createItem({
          title: 'Active work with permanent plan_review reviewer',
          status: 'active',
          livingSpec: '## Active spec',
        })
      ).body.work

      const permReviewerSid = 'sess_perm_plan_reviewer'
      fakeHost.addManualSession({
        sessionId: permReviewerSid,
        state: 'idle',
        cwd: join(metisHome, 'work', 'scratch'),
        roleId: 'reviewer',
        title: '[审查] 规格评审',
        archived: false,
      })
      sessionPolicyRegistry.bindSessionRole(permReviewerSid, {
        roleId: 'reviewer',
        workId: activeWork.id,
      })
      const priorAuditRun = service.getKernel().startRun({
        workId: activeWork.id,
        kind: 'audit',
        executorId: `audit:reviewer:${permReviewerSid}`,
        stage: 'plan_review',
        status: 'completed',
      })
      service.getKernel().bindSessionToWork(permReviewerSid, activeWork.id, {
        runId: priorAuditRun.id,
        mode: 'ask_only',
        actor: 'system:reviewer',
      })
      // Simulate archived original orchestrator + crashed pending:dispatch run
      const archivedOrchSid = 'sess_archived_orch'
      fakeHost.addManualSession({
        sessionId: archivedOrchSid,
        state: 'idle',
        cwd: join(metisHome, 'work', 'scratch'),
        roleId: 'orchestrator',
        archived: true,
      })
      service.getKernel().bindSessionToWork(archivedOrchSid, activeWork.id, {
        mode: 'direct',
        actor: 'human',
      })
      const crashedPendingRun = service.getKernel().startRun({
        workId: activeWork.id,
        kind: 'execute',
        executorId: 'pending:dispatch',
        stage: 'active',
        status: 'running',
      })

      // 2. Minor #1: performAction('defer') leaving plan_review MUST cancel active audit & reset specAutoReworkCount
      const deferWork = (
        await service.createItem({
          title: 'Defer plan_review work',
          status: 'plan_review',
          livingSpec: '## Defer spec',
        })
      ).body.work
      service.getKernel().updateWork(deferWork.id, {
        mergeTraits: { specAutoReworkCount: 2 },
      })
      const deferRevSid = 'sess_defer_audit_rev'
      fakeHost.addManualSession({
        sessionId: deferRevSid,
        state: 'running',
        cwd: join(metisHome, 'work', 'scratch'),
        roleId: 'reviewer',
        archived: false,
      })
      const deferAuditRun = service.getKernel().startRun({
        workId: deferWork.id,
        kind: 'audit',
        executorId: `audit:reviewer:${deferRevSid}`,
        stage: 'plan_review',
        status: 'running',
      })
      const deferRes = await service.performAction({
        workId: deferWork.id,
        action: 'defer',
        toStatus: 'shaping',
        reason: 'Postpone design',
      })
      assert.equal(deferRes.work.status, 'shaping')
      assert.equal(deferRes.work.traits.specAutoReworkCount, 0)
      assert.equal(deferRes.work.traits.discussing, true)
      assert.equal(
        service.getKernel().getRun(deferAuditRun.id)?.status,
        'cancelled',
        'defer leaving plan_review must cancel running spec audit run',
      )

      // 3. Major #2: during drainPaused, plan_review 5b T=1 pre-gate violation MUST NOT launch shaping_contract_nudge
      const drainWork = (
        await service.createItem({
          title: 'Drain paused 5b work',
          status: 'plan_review',
          livingSpec: '## Drain spec',
          acceptance: [],
        })
      ).body.work
      const drainPlannerSid = 'sess_drain_planner'
      fakeHost.addManualSession({
        sessionId: drainPlannerSid,
        state: 'running',
        cwd: join(metisHome, 'work', 'scratch'),
        roleId: 'planner',
        archived: false,
      })
      sessionPolicyRegistry.bindSessionRole(drainPlannerSid, {
        roleId: 'planner',
        workId: drainWork.id,
      })
      service.bindSession({
        action: 'bind',
        sessionId: drainPlannerSid,
        workId: drainWork.id,
        mode: 'direct',
      })
      await service.getReactor().processSessionChange(drainPlannerSid)
      service.pauseAutopilotForDrain()
      const drainPlannerRec = fakeHost.sessions.get(drainPlannerSid)!
      drainPlannerRec.events.push({ kind: 'assistant_message', text: 'Updated spec without acceptance.' })
      drainPlannerRec.state = 'idle'
      await service.getReactor().processSessionChange(drainPlannerSid)
      assert.equal(
        drainPlannerRec.systemTurns.some((t) => t.kind === 'shaping_contract_nudge'),
        false,
        'drainPaused must prevent 5b T=1 pre-gate from spawning a new shaping_contract_nudge turn',
      )

      await service.dispose()

      // Reopen and execute full boot recovery to verify Major #1 end-to-end
      const reopened = new MetisWorkService({
        metisHome,
        hostRuntime: fakeHost.runtime,
        roleRegistry,
        sessionPolicyRegistry,
        sessionEventBus,
        hygieneIntervalMs: 0,
        autoReviewEnabled: true,
      })
      try {
        await reopened.runBootRecovery()
        assert.equal(reopened.getKernel().getRun(crashedPendingRun.id)?.status, 'failed')
        assert.equal(
          reopened.getKernel().getWork(activeWork.id)?.status,
          'ready',
          'active work with only permanent reviewer + archived orchestrator must roll back to ready',
        )
        const reviewerSub = reopened
          .getKernel()
          .listSubscriptions({ workId: activeWork.id, activeOnly: true })
          .find((s) => s.threadKey === permReviewerSid)
        assert.equal(
          reviewerSub?.mode,
          'ask_only',
          'R2 boot recovery MUST NOT overwrite permanent reviewer ask_only subscription to direct',
        )
        assert.equal(
          fakeHost.sessions.get(permReviewerSid)?.systemTurns.length,
          0,
          'R2 boot recovery MUST NEVER send host_restart_recovery to a read-only reviewer session',
        )
        const hijackedRuns = reopened
          .getKernel()
          .listRuns({ workId: activeWork.id, kind: 'execute' })
          .filter((r) => r.executorId === `session:${permReviewerSid}`)
        assert.equal(
          hijackedRuns.length,
          0,
          'R2 boot recovery MUST NEVER start an execute run on a permanently bound reviewer session',
        )
      } finally {
        await reopened.dispose()
      }
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
