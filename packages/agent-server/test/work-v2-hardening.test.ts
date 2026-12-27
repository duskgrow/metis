import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  type HostCreateSessionRequest,
  type HostSessionSummary,
  type WorkArtifactReadResponse,
  type WorkErrorResponse,
  type WorkId,
} from '@metis/protocol'
import { type Clock, getWorkMcpToolsByteSize, WorkKernelError } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { getCapabilityMcpToolsByteSize } from '../src/metis-capability-mcp-shim.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import { isBinaryMimeOrKind, isBinaryWorkArtifact } from '../src/work-artifact-bridge.ts'
import {
  MetisWorkService,
  createWorkFetchHandler,
  type MetisWorkHostRuntimeLike,
  type MetisWorkWorkspaceGitServiceLike,
} from '../src/work-http.ts'
import { WorkLeaseCoordinator } from '../src/work-leases.ts'
import { parseReviewVerdict, resolveContainedCheckoutPath } from '../src/work-reactor.ts'

interface FakeSessionRecord {
  sessionId: string
  state: HostSessionSummary['state']
  cwd: string
  roleId?: string
  title?: string
  origin?: HostSessionSummary['origin']
  parentSessionId?: string
  archived: boolean
  events: Array<Record<string, unknown>>
  prompts: string[]
  createReq: HostCreateSessionRequest
}

function createFakeHostRuntime(
  sessionEventBus: SessionEventBus,
  hooks?: {
    readonly onSendPrompt?: (req: { readonly sessionId: string; readonly text: string }) => void
  },
) {
  let nextId = 1
  const sessions = new Map<string, FakeSessionRecord>()
  const cancelledIds: string[] = []
  const archivedIds: string[] = []

  const toSummary = (s: FakeSessionRecord): HostSessionSummary => ({
    sessionId: s.sessionId,
    engineId: 'acp:agy',
    provider: 'acp:agy',
    title: s.title ?? s.sessionId,
    cwd: s.cwd,
    state: s.state,
    archived: s.archived,
    ...(s.origin ? { origin: s.origin } : {}),
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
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
        createReq: req,
      }
      sessions.set(sessionId, rec)
      return { ok: true, sessionId, session: toSummary(rec) }
    },
    async sendPrompt(req) {
      hooks?.onSendPrompt?.({ sessionId: req.sessionId, text: req.text ?? '' })
      const rec = sessions.get(req.sessionId)
      if (!rec) throw new Error(`Unknown session ${req.sessionId}`)
      rec.prompts.push(req.text ?? '')
      rec.state = 'running'
      return { ok: true, sessionId: req.sessionId, accepted: true, queued: false }
    },
    async cancelSession(req) {
      cancelledIds.push(req.sessionId)
      const rec = sessions.get(req.sessionId)
      if (rec) rec.state = 'idle'
      return { ok: true, sessionId: req.sessionId, cancelled: true }
    },
    async archiveSession(req) {
      archivedIds.push(req.sessionId)
      const rec = sessions.get(req.sessionId)
      if (rec) {
        rec.archived = true
        rec.state = 'idle'
      }
      return { ok: true, sessionId: req.sessionId, archived: true }
    },
    async getSessionEvents(query) {
      const rec = sessions.get(query.sessionId)
      return { ok: true, events: rec?.events ?? [] }
    },
  }

  return {
    runtime,
    sessions,
    cancelledIds,
    archivedIds,
    addManualSession(rec: Omit<FakeSessionRecord, 'events' | 'prompts' | 'createReq'>) {
      sessions.set(rec.sessionId, {
        ...rec,
        events: [],
        prompts: [],
        createReq: { cwd: rec.cwd, roleId: rec.roleId, title: rec.title },
      })
    },
  }
}

function createSteppableClock(initialIso = '2026-12-27T00:00:00.000Z'): {
  readonly clock: Clock
  advanceMs(deltaMs: number): void
} {
  let now = Date.parse(initialIso)
  return {
    clock: {
      nowIso: () => new Date(now).toISOString(),
      nowMs: () => now,
    },
    advanceMs(deltaMs: number) {
      now += deltaMs
    },
  }
}

describe('Work OS v2 Hardening Regressions (agent-server P0/P1/P2)', () => {
  it('P0-1 & P2: enforces role eligibility, cross-Work denial, maxNonBlockingSpawnsPerRun=3, and ignoredBlockers on work_signal', async () => {
    // Hard invariant: unified zero-drift MCP byte sizes within 2,560 B budget
    assert.equal(getCapabilityMcpToolsByteSize('metis-work', 'orchestrator'), getWorkMcpToolsByteSize('orchestrator'))
    assert.equal(getCapabilityMcpToolsByteSize('metis-work', 'explorer'), getWorkMcpToolsByteSize('explorer'))
    assert.ok(getWorkMcpToolsByteSize('orchestrator') <= 2_560)

    const tempDir = mkdtempSync(join(tmpdir(), 'metis-hardening-p0-1-'))
    const metisHome = join(tempDir, 'metis-home')
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      hygieneIntervalMs: 0,
    })

    try {
      const workA = (await service.createItem({ title: 'Work A', status: 'active' })).body.work
      const workB = (
        await service.createItem({ title: 'Work B', status: 'active', skipDedup: true })
      ).body.work

      // 1. reviewer & explorer MUST be denied propose_split & report_blocker with zero ledger mutation
      for (const roRole of ['reviewer', 'explorer'] as const) {
        const sid = `sess_${roRole}`
        policyRegistry.bindSessionRole(sid, { roleId: roRole, workId: workA.id })
        service.bindSession({ action: 'bind', sessionId: sid, workId: workA.id, mode: 'ask_only' })

        const splitRes = await service.callTool({ sessionId: sid }, 'work_signal', {
          op: 'propose_split',
          workId: workA.id,
          payload: { children: [{ title: 'Rogue slice', boundaryReason: 'independent_deliverable' }] },
        })
        assert.equal(splitRes.isError, true)
        assert.equal((splitRes.result as { code?: string }).code, 'ERR_FORBIDDEN_IN_ASK_MODE')

        const blockRes = await service.callTool({ sessionId: sid }, 'work_signal', {
          op: 'report_blocker',
          workId: workA.id,
          payload: { title: 'Rogue blocker', reason: 'Should fail' },
        })
        assert.equal(blockRes.isError, true)
        assert.equal((blockRes.result as { code?: string }).code, 'ERR_FORBIDDEN_IN_ASK_MODE')
      }
      assert.equal(service.getItem(workA.id).work.status, 'active')
      assert.equal(service.getItem(workA.id).work.traits.splitProposal, undefined)
      assert.equal(
        service.getItem(workA.id).events.some((e) => e.type === 'signal.report_blocker'),
        false,
        'denied report_blocker must not leave stray signal event',
      )

      // 2. planner can propose_split ONLY on boundWorkId (denied on foreign workB, denied report_blocker)
      const plannerSid = 'sess_planner'
      policyRegistry.bindSessionRole(plannerSid, { roleId: 'planner', workId: workA.id })
      service.bindSession({ action: 'bind', sessionId: plannerSid, workId: workA.id, mode: 'ask_only' })

      const crossSplit = await service.callTool({ sessionId: plannerSid }, 'work_signal', {
        op: 'propose_split',
        workId: workB.id,
        payload: { children: [{ title: 'Cross slice', boundaryReason: 'independent_deliverable' }] },
      })
      assert.equal(crossSplit.isError, true)
      assert.equal((crossSplit.result as { code?: string }).code, 'ERR_FORBIDDEN_IN_ASK_MODE')

      const plannerBlocker = await service.callTool({ sessionId: plannerSid }, 'work_signal', {
        op: 'report_blocker',
        workId: workA.id,
        payload: { title: 'Planner blocker', reason: 'Not allowed' },
      })
      assert.equal(plannerBlocker.isError, true)
      assert.equal((plannerBlocker.result as { code?: string }).code, 'ERR_FORBIDDEN_IN_ASK_MODE')

      // 3. worker allowed report_blocker on boundWorkId, bounded at maxNonBlockingSpawnsPerRun = 3
      const workerSid = 'sess_worker'
      const workerRun = service.getKernel().startRun({
        workId: workA.id,
        kind: 'execute',
        executorId: `session:${workerSid}`,
        status: 'running',
      })
      policyRegistry.bindSessionRole(workerSid, { roleId: 'worker', workId: workA.id })
      service.getKernel().bindSessionToWork(workerSid, workA.id, {
        runId: workerRun.id,
        mode: 'direct',
      })

      for (let i = 1; i <= 3; i += 1) {
        const nb = await service.callTool({ sessionId: workerSid }, 'work_signal', {
          op: 'report_blocker',
          workId: workA.id,
          summary: `Non-blocking discovery ${i}`,
          payload: { title: `Non-blocking discovery ${i}`, nonBlocking: true },
        })
        assert.equal(nb.isError, false, `non-blocking spawn #${i} should succeed`)
      }
      const fourthNb = await service.callTool({ sessionId: workerSid }, 'work_signal', {
        op: 'report_blocker',
        workId: workA.id,
        summary: 'Non-blocking spam #4',
        payload: { title: 'Non-blocking spam #4', nonBlocking: true },
      })
      assert.equal(fourthNb.isError, true)
      assert.equal((fourthNb.result as { code?: string }).code, 'ERR_FORK_RUN_QUOTA')

      // 4. P2: worker CANNOT re-add a human-overridden blockerWorkId present in traits.ignoredBlockers
      service.mutateEdge({
        op: 'add',
        fromId: workB.id,
        toId: workA.id,
        kind: 'blocks',
        source: 'runtime',
      })
      await service.performAction({
        workId: workA.id,
        action: 'override_block',
        blockerWorkId: workB.id,
        note: 'False positive blocker',
      })
      const reAdd = await service.callTool({ sessionId: workerSid }, 'work_signal', {
        op: 'report_blocker',
        workId: workA.id,
        payload: { blockerWorkId: workB.id, reason: 'Trying to re-add ignored blocker' },
      })
      assert.equal(reAdd.isError, true)
      assert.equal((reAdd.result as { code?: string }).code, 'ERR_CONFLICT')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P0-2: prevents self-review bypass (Hermes #97910) and enforces fail-closed negation-aware parseReviewVerdict', async () => {
    // 1. Negation-aware fail-closed parseReviewVerdict
    assert.equal(parseReviewVerdict('审查通过，无阻塞项。OKAY'), 'approved')
    assert.equal(parseReviewVerdict('0 阻断，没有阻塞，审查通过'), 'approved')
    assert.equal(parseReviewVerdict('0 blockers found. APPROVED.'), 'approved')
    assert.equal(parseReviewVerdict('No blockers, LGTM!'), 'approved')
    assert.equal(parseReviewVerdict('Zero blockers, PASS.'), 'approved')
    assert.equal(parseReviewVerdict('Tests passed, but CHANGES_REQUESTED: found 1 blocker'), 'changes_requested')
    assert.equal(parseReviewVerdict('Not approved yet, please fix.'), 'changes_requested')
    assert.equal(parseReviewVerdict('审查不通过，存在边界缺陷'), 'changes_requested')
    assert.equal(parseReviewVerdict('Here are some general observations about naming.'), 'ambiguous')
    assert.equal(parseReviewVerdict(''), 'ambiguous')

    // 2. Self-review bypass regression: worker-forged review artifact must NEVER skip independent reviewer OR fast-track!
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-hardening-p0-2-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      fileArtifactStore,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      autoReviewEnabled: true,
    })

    try {
      const work = (
        await service.createItem({
          title: 'Child work with self-review attempt',
          status: 'ready',
          traits: { plannedChild: true },
        })
      ).body.work
      const dispatched = await service.dispatchWork({
        workId: work.id,
        title: work.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      policyRegistry.bindSessionRole(dispatched.sessionId, { roleId: 'worker', workId: work.id })

      // Worker tries saving a file named `review.md` -> bridge MUST NOT classify it as kind='review'!
      await fileArtifactStore.saveArtifact({
        sessionId: dispatched.sessionId,
        relativePath: 'reports/review.md',
        title: 'Self Review OKAY',
        bytes: Buffer.from('OKAY APPROVED', 'utf8'),
        originRoleId: 'worker',
      })
      const mirroredArts = service.getKernel().listArtifacts({ workId: work.id })
      assert.equal(
        mirroredArts.some((a) => a.kind === 'review'),
        false,
        'non-reviewer file mirror must not produce kind=review',
      )

      // Worker directly forges a kind='review' artifact with matching snapshotKey but wrong originRoleId / same runId / same sessionId
      const snapshotKey = `${dispatched.run.id}:nodiff:inplace`
      service.getKernel().recordArtifact({
        workId: work.id,
        runId: dispatched.run.id,
        kind: 'review',
        title: 'Forged self review',
        l1Summary: 'OKAY',
        l2Detail: {
          verdict: 'approved',
          snapshotKey,
          reviewedRunId: dispatched.run.id,
          reviewerSessionId: dispatched.sessionId,
        },
        originRoleId: 'worker',
      })

      // Transition to review via explicit stage_ready + session idle -> MUST STILL launch independent reviewer AND MUST NOT fast-track!
      await service.callTool({ sessionId: dispatched.sessionId }, 'work_signal', {
        op: 'stage_ready',
        workId: work.id,
        targetStage: 'review',
        summary: 'Ready for review',
      })
      const mainSess = fakeHost.sessions.get(dispatched.sessionId)!
      mainSess.events = [{ kind: 'assistant_message', text: 'Finished work.' }]
      mainSess.state = 'idle'
      await service.getReactor().processSessionChange(mainSess.sessionId)

      assert.equal(service.getItem(work.id).work.status, 'review', 'self-review must NOT fast-track to done')
      const runningAudits = service.getKernel().listRuns({ workId: work.id, kind: 'audit', statuses: ['running'] })
      assert.equal(runningAudits.length, 1, 'independent reviewer audit must still be launched')

      // Independent reviewer outputs AMBIGUOUS text -> MUST stay in review (awaiting_human), NOT approved/fast-tracked!
      const auditSid = runningAudits[0]!.executorId.replace('audit:reviewer:', '')
      const auditSess = fakeHost.sessions.get(auditSid)!
      auditSess.events = [{ kind: 'assistant_message', text: 'I read the diff and noticed two style things.' }]
      auditSess.state = 'idle'
      await service.getReactor().processSessionChange(auditSid)

      const afterAmbiguous = service.getItem(work.id)
      assert.equal(afterAmbiguous.work.status, 'review', 'ambiguous review must stay in review (fail-closed)')
      assert.equal(afterAmbiguous.work.liveExecution?.state, 'awaiting_human')
      const recordedAuditArt = afterAmbiguous.artifacts.find(
        (a) => a.kind === 'review' && a.originRoleId === 'reviewer',
      )
      assert.equal(recordedAuditArt?.l2Detail.verdict, 'ambiguous')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P0-3: never stores or serves image/svg+xml as binary base64 (XSS dead-code fix)', async () => {
    assert.equal(isBinaryMimeOrKind('image', 'image/svg+xml'), false)
    assert.equal(isBinaryMimeOrKind('image', 'image/svg+xml; charset=utf-8'), false)
    assert.equal(isBinaryMimeOrKind('image', 'image/png'), true)
    assert.equal(
      isBinaryWorkArtifact({ kind: 'media', encoding: 'binary', mimeType: 'image/svg+xml' }),
      false,
    )
    assert.equal(
      isBinaryWorkArtifact({ kind: 'media', encoding: 'binary', mimeType: 'image/png' }),
      true,
    )

    const tempDir = mkdtempSync(join(tmpdir(), 'metis-hardening-p0-3-'))
    const metisHome = join(tempDir, 'metis-home')
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      fileArtifactStore,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      hygieneIntervalMs: 0,
    })
    const handler = createWorkFetchHandler(service)

    try {
      const work = (await service.createItem({ title: 'SVG artifact work', status: 'active' })).body.work
      const sid = 'sess_svg'
      policyRegistry.bindSessionRole(sid, { roleId: 'worker', workId: work.id })
      service.bindSession({ action: 'bind', sessionId: sid, workId: work.id, mode: 'direct' })

      const svgXml = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
      await fileArtifactStore.saveArtifact({
        sessionId: sid,
        relativePath: 'diagrams/diagram.svg',
        title: 'Diagram SVG',
        bytes: Buffer.from(svgXml, 'utf8'),
      })

      const detail = service.getItem(work.id)
      const svgArt = detail.artifacts.find((a) => a.mimeType === 'image/svg+xml')
      assert.ok(svgArt, 'SVG artifact should be mirrored into Work ledger')
      assert.equal(svgArt.encoding, 'utf8', 'SVG must be stored as utf8, never binary')

      const res = await handler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.artifact}?id=${encodeURIComponent(svgArt.id)}&layer=l3`,
        ),
      )
      assert.equal(res.status, 200)
      const body = (await res.json()) as WorkArtifactReadResponse
      assert.equal(body.cas?.encoding, 'utf8', 'SVG must be served as utf8 text, never base64')
      assert.equal(body.cas?.content, svgXml)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P1-4 & P1-5: guards reactor concurrency, zombie auditRun, sendPrompt failures, cross-session & cross-turn isolation, and expectedOutputs path escape', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-hardening-p1-4-5-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    const outsideDir = join(tempDir, 'outside')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 'host secret', 'utf8')
    const escapeLink = join(workspace, 'escape-link.txt')
    symlinkSync(outsideFile, escapeLink)

    // P1-5 direct path containment checks
    assert.equal(resolveContainedCheckoutPath(workspace, '/etc/passwd'), null)
    assert.equal(resolveContainedCheckoutPath(workspace, '../outside/secret.txt'), null)
    assert.equal(resolveContainedCheckoutPath(workspace, 'escape-link.txt'), null)
    writeFileSync(join(workspace, 'legit.txt'), 'ok', 'utf8')
    assert.ok(resolveContainedCheckoutPath(workspace, 'legit.txt'))

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    let failNextPrompt = false
    const fakeHost = createFakeHostRuntime(sessionEventBus, {
      onSendPrompt: () => {
        if (failNextPrompt) {
          failNextPrompt = false
          throw new Error('simulated prompt transport failure')
        }
      },
    })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      cascadeDelayMs: 60_000,
      autoReviewEnabled: true,
      listActiveCheckoutFiles: async () => {
        // Introduce async gap to test single-flight autopilot + early inFlightAutopilotWorkIds reservation
        await new Promise((r) => setTimeout(r, 25))
        return []
      },
    })

    try {
      // 1. Single-flight runAutopilotTick prevents double dispatch across async overlap check
      const wConcurrent = (
        await service.createItem({
          title: 'Concurrent autopilot candidate',
          livingSpec: 'Edit `src/index.ts`',
          status: 'ready',
          autonomy: 'auto',
        })
      ).body.work
      await service.getKernel().mountWorkspace(wConcurrent.id, {
        driver: 'folder',
        rootPath: workspace,
      })

      const [r1, r2] = await Promise.all([
        service.getReactor().runAutopilotTick(),
        service.getReactor().runAutopilotTick(),
      ])
      assert.deepEqual(r1, [wConcurrent.id])
      assert.deepEqual(r2, [wConcurrent.id])
      assert.equal(
        service.getKernel().listRuns({ workId: wConcurrent.id, kind: 'execute' }).length,
        1,
        'concurrent runAutopilotTick must dispatch candidate exactly once',
      )

      // 2. P1-5: expectedOutputs with absolute/traversal/symlink path MUST NOT satisfy output check!
      //    And P1-4: auto-nudge sendPrompt failure must mark run failed (not swallow error)!
      const wProbe = (
        await service.createItem({
          title: 'Path probe work',
          status: 'active',
          autonomy: 'auto',
          expectedOutputs: [
            { title: 'Abs probe', path: outsideFile },
            { title: 'Traversal probe', path: '../outside/secret.txt' },
            { title: 'Symlink probe', path: 'escape-link.txt' },
          ],
          skipDedup: true,
        })
      ).body.work
      const dProbe = await service.dispatchWork({
        workId: wProbe.id,
        title: wProbe.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      failNextPrompt = true
      const probeSess = fakeHost.sessions.get(dProbe.sessionId)!
      probeSess.events = [{ kind: 'assistant_message', text: 'Done.' }]
      probeSess.state = 'idle'
      await service.getReactor().processSessionChange(probeSess.sessionId)
      const probeDetail = service.getItem(wProbe.id)
      assert.equal(probeDetail.work.status, 'active', 'host-probing paths must NOT satisfy expectedOutputs')
      assert.equal(
        probeDetail.runs[0]?.status,
        'failed',
        'failed auto-nudge sendPrompt must mark run failed instead of swallowing error',
      )

      // 3. Zombie auditRun fix: sendPrompt failure during reviewer audit launch marks auditRun failed & archives session
      const wAuditFail = (
        await service.createItem({
          title: 'Audit launch failure work',
          status: 'review',
          skipDedup: true,
        })
      ).body.work
      failNextPrompt = true
      await service.getReactor().evaluateWorkInReview(service.getKernel(), wAuditFail.id)
      const auditRuns = service.getKernel().listRuns({ workId: wAuditFail.id, kind: 'audit' })
      assert.equal(auditRuns.length, 1)
      assert.equal(auditRuns[0]?.status, 'failed', 'failed audit launch must not leave zombie running auditRun')
      const failedAuditSid = auditRuns[0]!.executorId.replace('audit:reviewer:', '')
      assert.ok(fakeHost.archivedIds.includes(failedAuditSid), 'failed audit session must be archived')

      // 4. Cross-session isolation in findRunForSession: ask_only session going idle must NOT touch running execute run!
      const wCross = (
        await service.createItem({
          title: 'Cross-session isolation work',
          status: 'active',
          skipDedup: true,
        })
      ).body.work
      const dExec = await service.dispatchWork({
        workId: wCross.id,
        title: wCross.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const sideAskSid = (await fakeHost.runtime.createSession({ cwd: workspace, roleId: 'explorer' })).sessionId
      policyRegistry.bindSessionRole(sideAskSid, { roleId: 'explorer', workId: wCross.id })
      service.bindSession({ action: 'bind', sessionId: sideAskSid, workId: wCross.id, mode: 'ask_only' })
      const sideRec = fakeHost.sessions.get(sideAskSid)!
      sideRec.state = 'idle'
      await service.getReactor().processSessionChange(sideAskSid)
      assert.equal(
        service.getKernel().getRun(dExec.run.id)?.status,
        'running',
        'unrelated session going idle must NOT settle another session running execute run',
      )

      // 5. Cross-turn watermark isolation: Turn 1 needs_input + turn_cancelled MUST NOT re-trigger on Turn 2 completion!
      const wTurn = (
        await service.createItem({
          title: 'Multi-turn watermark work',
          status: 'active',
          skipDedup: true,
        })
      ).body.work
      const dTurn = await service.dispatchWork({
        workId: wTurn.id,
        title: wTurn.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const turnRec = fakeHost.sessions.get(dTurn.sessionId)!
      await service.callTool({ sessionId: dTurn.sessionId }, 'work_signal', {
        op: 'needs_input',
        workId: wTurn.id,
        summary: 'Confirm option A?',
      })
      turnRec.events.push({ seq: 1, kind: 'turn_cancelled', reason: 'user_cancelled' })
      turnRec.state = 'idle'
      await service.getReactor().processSessionChange(dTurn.sessionId)
      assert.equal(service.getItem(wTurn.id).work.liveExecution?.stopReason, 'needs_input')

      // Turn 2 resumes the SAME run, emits stage_ready(review), and completes cleanly while Turn 1 events remain in history!
      turnRec.state = 'running'
      await service.getReactor().processSessionChange(dTurn.sessionId)
      await service.callTool({ sessionId: dTurn.sessionId }, 'work_signal', {
        op: 'stage_ready',
        workId: wTurn.id,
        targetStage: 'review',
        summary: 'Implemented option A cleanly.',
      })
      turnRec.events.push({ seq: 2, kind: 'assistant_message', text: 'Implemented option A cleanly.' })
      turnRec.state = 'idle'
      await service.getReactor().processSessionChange(dTurn.sessionId)
      assert.equal(
        service.getItem(wTurn.id).work.status,
        'review',
        'stale Turn 1 needs_input/cancelled must NEVER re-trigger on Turn 2 normal completion',
      )

      // 6. Auto-rework sendPrompt failure restores Work to review instead of stranding in active with no runner
      const wReworkFail = (
        await service.createItem({
          title: 'Rework send failure work',
          status: 'active',
          autonomy: 'auto',
          skipDedup: true,
        })
      ).body.work
      const dRework = await service.dispatchWork({
        workId: wReworkFail.id,
        title: wReworkFail.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const rwExecSess = fakeHost.sessions.get(dRework.sessionId)!
      rwExecSess.events = [
        { kind: 'tool_call', toolName: 'edit_file', path: 'src/rework.ts' },
        { kind: 'assistant_message', text: 'Initial implementation.' },
      ]
      rwExecSess.state = 'idle'
      await service.getReactor().processSessionChange(dRework.sessionId)

      const rwAuditRun = service.getKernel().listRuns({ workId: wReworkFail.id, kind: 'audit', statuses: ['running'] })[0]!
      const rwAuditSid = rwAuditRun.executorId.replace('audit:reviewer:', '')
      const rwAuditSess = fakeHost.sessions.get(rwAuditSid)!
      rwAuditSess.events = [{ kind: 'assistant_message', text: 'CHANGES_REQUESTED: fix race condition' }]
      rwAuditSess.state = 'idle'
      failNextPrompt = true
      await service.getReactor().processSessionChange(rwAuditSid)

      const afterRwFail = service.getItem(wReworkFail.id)
      assert.equal(
        afterRwFail.work.status,
        'review',
        'failed auto-rework sendPrompt must restore work to review instead of stranding in active',
      )
      assert.equal(afterRwFail.work.liveExecution?.state, 'awaiting_human')
      assert.equal(afterRwFail.work.liveExecution?.stopReason, 'error')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P1-7 & P1-8: enforces folder isolation 400, lease DB rollback, in_place->isolated lease upgrade, dirtyCount probe, hygiene/updateItem teardown, and 16MiB/non-corrupt binary readArtifact', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-hardening-p1-7-8-'))
    const metisHome = join(tempDir, 'metis-home')
    const plainFolder = join(tempDir, 'plain-folder')
    const gitRepo = join(tempDir, 'git-repo')
    const wt1 = join(metisHome, 'worktrees', 'git-repo', 'wt-1')
    const wt2 = join(metisHome, 'worktrees', 'git-repo', 'wt-2')
    const wtRollback = join(metisHome, 'worktrees', 'git-repo', 'wt-rollback')
    mkdirSync(plainFolder, { recursive: true })
    mkdirSync(join(gitRepo, '.git'), { recursive: true })

    const stepClock = createSteppableClock('2026-12-27T00:00:00.000Z')
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const removedWorktrees: Array<{ worktreePath: string; force?: boolean; deleteBranch?: boolean }> = []
    let wtIdx = 0
    let probeDirtyCount = 0

    const mockGit: MetisWorkWorkspaceGitServiceLike = {
      async createWorktree(req) {
        const paths = [wt1, wt2, wtRollback]
        const target = paths[wtIdx++] ?? join(metisHome, 'worktrees', 'git-repo', `wt-${wtIdx}`)
        mkdirSync(join(target, '.git'), { recursive: true })
        return {
          ok: true,
          worktreePath: target,
          branch: req.branchName ?? `metis/wt-${wtIdx}`,
          baseRef: 'main',
          repoRoot: gitRepo,
        }
      },
      async removeWorktree(req) {
        removedWorktrees.push({
          worktreePath: req.worktreePath,
          force: req.force,
          deleteBranch: req.deleteBranch,
        })
        return { ok: true }
      },
      async getWorkspaceGit(cwd) {
        if (cwd === plainFolder) return { isGitRepo: false }
        // Return REAL WorkspaceGitWireResponse top-level dirtyCount/stagedCount/unstagedCount/untrackedCount!
        return {
          isGitRepo: true,
          repoRoot: cwd,
          mainRepoRoot: gitRepo,
          dirtyCount: probeDirtyCount,
          stagedCount: 0,
          unstagedCount: probeDirtyCount,
          untrackedCount: 0,
        }
      },
    }

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      workspaceGitService: mockGit,
      listRegisteredWorkspaces: () => [plainFolder, gitRepo],
      clock: stepClock.clock,
      hygieneIntervalMs: 0,
      autoReviewEnabled: false,
    })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Requesting isolation='isolated' on plain 'folder' MUST return HTTP 400 ERR_WORKSPACE_OP_UNSUPPORTED
      const folderIsoRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.dispatch}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Folder isolated rejection',
            cwd: plainFolder,
            roleId: 'orchestrator',
            isolation: 'isolated',
          }),
        }),
      )
      assert.equal(folderIsoRes.status, 400)
      const folderIsoBody = (await folderIsoRes.json()) as WorkErrorResponse
      assert.equal(folderIsoBody.code, 'ERR_WORKSPACE_OP_UNSUPPORTED')

      // 2. isCheckoutDirty accurately reads real WorkspaceGitWireResponse dirtyCount
      const coordinator = new WorkLeaseCoordinator({ workspaceGitService: mockGit })
      probeDirtyCount = 2
      assert.equal(await coordinator.isCheckoutDirty(gitRepo), true)
      probeDirtyCount = 0
      assert.equal(await coordinator.isCheckoutDirty(gitRepo), false)

      // 3. Upgrading in_place write lease -> isolated releases superseded in_place lease (strictly 1 active write lease!)
      const dInPlace = await service.dispatchWork({
        title: 'Upgrade lease work',
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      assert.equal(dInPlace.lease?.isolationKind, 'none')
      const dUpgraded = await service.dispatchWork({
        workId: dInPlace.work.id,
        title: dInPlace.work.title,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'isolated',
      })
      assert.equal(dUpgraded.lease?.isolationKind, 'git_worktree')
      const activeWriteLeases = service.getKernel().listLeases({
        workId: dInPlace.work.id,
        status: 'active',
        access: 'read_write',
      })
      assert.equal(activeWriteLeases.length, 1, 'upgrading in_place -> isolated must leave strictly 1 active write lease')
      assert.equal(activeWriteLeases[0]?.id, dUpgraded.lease?.id)
      assert.equal(service.getKernel().getLease(dInPlace.lease!.id as never)?.status, 'released')

      // 4. updateItem -> done releases clean lease & rolls up parent Epic to review
      const parentEpic = (await service.createItem({ title: 'Parent Epic for updateItem', status: 'active' })).body.work
      const childTask = (
        await service.createItem({
          title: 'Child task updated to done',
          status: 'ready',
          parentId: parentEpic.id,
          skipDedup: true,
        })
      ).body.work
      const dChild = await service.dispatchWork({
        workId: childTask.id,
        title: childTask.title,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'isolated',
      })
      assert.equal(dChild.cwd, wt2)
      await service.updateItem({ workId: childTask.id, status: 'done' })
      assert.equal(
        service.getKernel().listLeases({ workId: childTask.id, status: 'active' }).length,
        0,
        'updateItem(status: done) must release active leases',
      )
      assert.ok(
        removedWorktrees.some((r) => r.worktreePath === wt2 && r.force === false),
        'updateItem(status: done) must clean clean managed worktree',
      )
      assert.equal(
        service.getItem(parentEpic.id).work.status,
        'review',
        'updateItem(status: done) must trigger parent Epic rollup to review',
      )

      // 5. Lease DB failure rolls back newly created worktree cleanly
      const fakeMount = service.getKernel().repo.upsertMount({ driver: 'git', rootPath: gitRepo })
      await assert.rejects(
        () =>
          coordinator.acquireLeaseForRun({
            kernel: service.getKernel(),
            workId: 'wrk_nonexistent_causes_db_fail' as WorkId,
            mount: fakeMount,
            access: 'read_write',
            isolation: 'isolated',
          }),
        (err: unknown) => err instanceof WorkKernelError,
      )
      assert.ok(
        removedWorktrees.some(
          (r) => r.worktreePath === wtRollback && r.force === true && r.deleteBranch === true,
        ),
        'DB failure during createLease must roll back newly created worktree and branch',
      )

      // 6. runHygiene TTL compost tears down bound sessions, releases leases, and notifies downstream blocked work!
      const ttlWork = (
        await service.createItem({
          title: 'Expiring TTL blocker',
          status: 'ready',
          ttlAt: '2026-12-27T01:00:00.000Z',
          skipDedup: true,
        })
      ).body.work
      const ttlDownstream = (
        await service.createItem({
          title: 'Downstream blocked by TTL work',
          status: 'ready',
          skipDedup: true,
        })
      ).body.work
      service.mutateEdge({
        op: 'add',
        fromId: ttlWork.id,
        toId: ttlDownstream.id,
        kind: 'blocks',
        source: 'runtime',
      })
      assert.equal(service.getItem(ttlDownstream.id).work.status, 'blocked')

      const ttlSid = (await fakeHost.runtime.createSession({ cwd: gitRepo, roleId: 'planner' })).sessionId
      service.bindSession({ action: 'bind', sessionId: ttlSid, workId: ttlWork.id, mode: 'ask_only' })
      service.getKernel().createLease({
        mountId: fakeMount.id,
        workId: ttlWork.id,
        checkoutPath: gitRepo,
        isolationKind: 'none',
        access: 'read_only',
      })

      stepClock.advanceMs(2 * 3_600_000)
      await service.runHygiene('system:hygiene')
      assert.equal(service.getItem(ttlWork.id).work.status, 'composted')
      assert.ok(fakeHost.cancelledIds.includes(ttlSid), 'runHygiene TTL compost must cancel bound session')
      assert.ok(fakeHost.archivedIds.includes(ttlSid), 'runHygiene TTL compost must archive bound session')
      assert.equal(
        service.getKernel().listLeases({ workId: ttlWork.id, status: 'active' }).length,
        0,
        'runHygiene TTL compost must release leases',
      )
      assert.equal(
        (service.getItem(ttlDownstream.id).work.traits.compostedBlockerNotice as { blockerWorkId?: string })
          ?.blockerWorkId,
        ttlWork.id,
        'runHygiene TTL compost must notify downstream blocked works',
      )

      // 7. P1-8: Binary media > 1 MiB served cleanly up to 16 MiB, and truncated binary NEVER returns corrupt sliced base64!
      const largePng = Buffer.alloc(1_500_000, 0xab)
      largePng[0] = 0x89
      largePng[1] = 0x50
      largePng[2] = 0x4e
      largePng[3] = 0x47
      const largeArt = service.getKernel().recordArtifact({
        workId: parentEpic.id,
        kind: 'media',
        title: 'Large 1.5MiB Screenshot',
        content: new Uint8Array(largePng),
        mimeType: 'image/png',
        encoding: 'binary',
      })

      const fullRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.artifact}?id=${encodeURIComponent(largeArt.id)}&layer=l3`,
        ),
      )
      assert.equal(fullRes.status, 200)
      const fullBody = (await fullRes.json()) as WorkArtifactReadResponse
      assert.equal(fullBody.cas?.truncated, false)
      assert.equal(fullBody.cas?.totalBytes, 1_500_000)
      assert.equal(Buffer.from(fullBody.cas!.content, 'base64').byteLength, 1_500_000)

      const truncRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.artifact}?id=${encodeURIComponent(largeArt.id)}&layer=l3&maxBytes=2048`,
        ),
      )
      assert.equal(truncRes.status, 200)
      const truncBody = (await truncRes.json()) as WorkArtifactReadResponse
      assert.equal(truncBody.cas?.truncated, true)
      assert.equal(truncBody.cas?.totalBytes, 1_500_000)
      assert.equal(
        truncBody.cas?.content,
        '',
        'truncated binary artifact must return empty content instead of corrupt sliced base64',
      )
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
