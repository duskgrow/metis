import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  parseWorkAwaitingLandingTrait,
  type HostSessionSummary,
} from '@metis/protocol'
import { WorkKernelError } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import type { HostSystemExecutionTurnInput } from '../src/host-runtime.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  MetisWorkService,
  WorkHttpError,
  type MetisWorkHostRuntimeLike,
} from '../src/work-http.ts'
import {
  captureInPlaceGitBaseline,
  readInPlaceLeaseInitialBaseline,
  readInPlaceLeaseRanShellExec,
  readInPlaceLeaseRunEndFingerprints,
  readInPlaceLeaseTouchedPaths,
  WorkLeaseCoordinator,
} from '../src/work-leases.ts'
import {
  WorkArtifactBridge,
  extractRunTouchedRelativePaths,
} from '../src/work-artifact-bridge.ts'
import {
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
} from '../src/host-runtime-events.ts'
import { WorkIntegrationQueue } from '../src/work-integration-queue.ts'
import { runDeterministicReviewPreGate } from '../src/work-reactor.ts'
import {
  buildSafeWorkCommitMessage,
  commitScopedChanges,
  scanStagedChangesForHygiene,
  validateConventionalCommitMessage,
} from '../src/workspace-git.ts'

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Metis Test',
      GIT_AUTHOR_EMAIL: 'metis-test@local',
      GIT_COMMITTER_NAME: 'Metis Test',
      GIT_COMMITTER_EMAIL: 'metis-test@local',
    },
  }).trim()
}

function initTempGitRepo(repoDir: string): void {
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.name', 'Metis Test'])
  git(repoDir, ['config', 'user.email', 'metis-test@local'])
  writeFileSync(join(repoDir, 'README.md'), '# In-Place Landing Gate Test Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'config.json'), '{"version":1}\n', 'utf8')
  writeFileSync(join(repoDir, 'notes.md'), '# Initial notes\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'base.ts'), 'export const base = 1\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'shared.ts'), 'export const shared = 1\n', 'utf8')
  git(repoDir, ['add', '-A'])
  git(repoDir, ['commit', '-m', 'chore(init): initial repo'])
}

interface FakeSessionRecord {
  readonly sessionId: string
  state: HostSessionSummary['state']
  roleId: string
  cwd: string
  events: Array<Record<string, unknown>>
  prompts: string[]
  systemTurns: HostSystemExecutionTurnInput[]
}

function createInPlaceTestHarness(repoDir: string, metisHome: string, opts?: { pageLimit?: number }) {
  const roleRegistry = new MetisRoleRegistry({
    rolesDir: join(metisHome, 'roles'),
    hostConfigDir: join(metisHome, 'host'),
  })
  const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
  const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
  const sessions = new Map<string, FakeSessionRecord>()
  let sidSeq = 1
  const simulatedPageCap = opts?.pageLimit ?? 500

  const getSessionEventsCalls: Array<{
    readonly sessionId: string
    readonly internalOpts?: {
      readonly skipSyntheticSubagentConsume?: boolean
      readonly skipSyntheticConsume?: boolean
    }
  }> = []

  const fakeHost: MetisWorkHostRuntimeLike = {
    getEventBus: () => sessionEventBus,
    async listSessions() {
      return {
        ok: true,
        sessions: [...sessions.values()].map((s) => ({
          sessionId: s.sessionId,
          engineId: 'acp:agy',
          provider: 'acp:agy',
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
        engineId: 'acp:agy',
        provider: 'acp:agy',
        title: s.sessionId,
        cwd: s.cwd,
        state: s.state,
        archived: false,
        lastActivityMs: Date.now(),
      }
    },
    async createSession(req) {
      const sessionId = `ip-sess-${sidSeq++}`
      const rec: FakeSessionRecord = {
        sessionId,
        state: 'idle',
        roleId: req.roleId ?? 'orchestrator',
        cwd: req.cwd ?? repoDir,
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
          engineId: 'acp:agy',
          provider: 'acp:agy',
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
    async getSessionEvents(query, _signal, internalOpts) {
      getSessionEventsCalls.push({ sessionId: query.sessionId, internalOpts })
      // Mirrors real DSH/ACP forward-slice pagination (`filtered.slice(0, limit)`)
      const rec = sessions.get(query.sessionId)
      const all = rec?.events ?? []
      const sinceSeq =
        typeof query.sinceSeq === 'number' && Number.isFinite(query.sinceSeq) && query.sinceSeq > 0
          ? Math.floor(query.sinceSeq)
          : 0
      const filtered =
        sinceSeq > 0
          ? all.filter((ev) => typeof ev.seq === 'number' && ev.seq > sinceSeq)
          : all
      const effLimit = Math.min(
        simulatedPageCap,
        typeof query.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : 500,
      )
      const sliced = filtered.length > effLimit ? filtered.slice(0, effLimit) : filtered
      const hasMore = filtered.length > effLimit
      const lastSeq =
        sliced.length > 0 && typeof sliced[sliced.length - 1]?.seq === 'number'
          ? (sliced[sliced.length - 1]!.seq as number)
          : sinceSeq
      return { ok: true, events: sliced, lastSeq, hasMore }
    },
  }

  const service = new MetisWorkService({
    metisHome,
    roleRegistry,
    sessionPolicyRegistry: policyRegistry,
    hostRuntime: fakeHost,
    sessionEventBus,
    listRegisteredWorkspaces: () => [repoDir],
    hygieneIntervalMs: 0,
    autoReviewEnabled: true,
  })

  return { service, sessions, policyRegistry, getSessionEventsCalls }
}

async function approveLatestAudit(
  service: MetisWorkService,
  sessions: Map<string, FakeSessionRecord>,
  workId: string,
  verdictText = 'APPROVED: verified cleanly.',
): Promise<string> {
  const auditRun = service
    .getKernel()
    .listRuns({ workId: workId as never, kind: 'audit', statuses: ['running'] })[0]
  assert.ok(auditRun, `Expected running independent audit run for ${workId}`)
  const auditSid = auditRun.executorId.replace('audit:reviewer:', '')
  const auditSess = sessions.get(auditSid)!
  auditSess.events.push({
    seq: auditSess.events.length + 1,
    kind: 'assistant_message',
    text: verdictText,
  })
  auditSess.state = 'idle'
  await service.getReactor().processSessionChange(auditSid)
  return auditSid
}

describe('in_place Three-Tier Landing Gate, Attribution & Smart Preselection', () => {
  it('Tier 0: isolates auto-commit from concurrent human edits & pre-staged index, and catches post-run drift (Hard Locks A & B)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-tier0-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // Scenario 1: Human pre-stages config.json in .git/index AND edits notes.md while Agent edits 2 files without running shell
      writeFileSync(join(repoDir, 'config.json'), '{"version":2,"humanStaged":true}\n', 'utf8')
      git(repoDir, ['add', 'config.json'])

      const workA = (
        await service.createItem({
          title: '修复原地提交白名单隔离',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
        })
      ).body.work

      const dispA = await service.dispatchWork({
        workId: workA.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessA = sessions.get(dispA.sessionId)!

      // Human edits unrelated notes.md during execution (ranShellExec === false)
      writeFileSync(join(repoDir, 'notes.md'), '# Human concurrent IDE edit\n', 'utf8')
      // Agent edits src/a.ts and src/b.ts via ACP uppercase `Path`
      writeFileSync(join(repoDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'b.ts'), 'export const b = 2\n', 'utf8')

      sessA.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: join(repoDir, 'src', 'a.ts') } },
        { seq: 2, kind: 'tool_call', toolName: 'edit_file', rawInput: { Path: 'src/b.ts' } },
        { seq: 3, kind: 'assistant_message', text: 'Implemented a.ts and b.ts.' },
      )
      await service.callTool({ sessionId: dispA.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workA.id,
        targetStage: 'review',
        summary: 'a.ts and b.ts ready',
      })
      sessA.state = 'idle'
      await service.getReactor().processSessionChange(dispA.sessionId)
      assert.equal(service.getItem(workA.id).work.status, 'review')

      // Independent reviewer approves -> Tier 0 auto-commits ONLY src/a.ts and src/b.ts
      await approveLatestAudit(service, sessions, workA.id)

      const doneA = service.getItem(workA.id).work
      assert.equal(doneA.status, 'done')
      assert.ok(typeof doneA.traits.mergeCommitSha === 'string' && doneA.traits.mergeCommitSha.length >= 7)

      const committedFiles = git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort()
      assert.deepEqual(committedFiles, ['src/a.ts', 'src/b.ts'])

      // Verify human's notes.md is STILL dirty untouched and config.json is STILL staged!
      const statusPorcelain = git(repoDir, ['status', '--porcelain'])
      assert.ok(statusPorcelain.includes('M  config.json'), `config.json must stay staged; got:\n${statusPorcelain}`)
      assert.ok(statusPorcelain.includes(' M notes.md'), `notes.md must stay unstaged; got:\n${statusPorcelain}`)

      // Verify synthesized Conventional Commit message is valid (Chinese title placed in body)
      const commitMsg = git(repoDir, ['log', '-1', '--pretty=%B'])
      assert.equal(validateConventionalCommitMessage(commitMsg).ok, true, `Commit message must be valid: ${commitMsg}`)
      assert.ok(commitMsg.includes('修复原地提交白名单隔离'))

      // Scenario 2: Hard Lock B (post_run_drift) — human edits an attributed file DURING review
      const workB = (
        await service.createItem({
          title: 'Review-period drift protection',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work

      const dispB = await service.dispatchWork({
        workId: workB.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessB = sessions.get(dispB.sessionId)!
      writeFileSync(join(repoDir, 'src', 'clean-1.ts'), 'export const c1 = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'clean-2.ts'), 'export const c2 = 2\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'foo.ts'), 'export const foo = "agent"\n', 'utf8')
      sessB.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/clean-1.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/clean-2.ts' } },
        { seq: 3, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/foo.ts' } },
      )
      await service.callTool({ sessionId: dispB.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workB.id,
        targetStage: 'review',
        summary: '3 files ready',
      })
      sessB.state = 'idle'
      await service.getReactor().processSessionChange(dispB.sessionId)
      assert.equal(service.getItem(workB.id).work.status, 'review')

      // During review, human edits src/foo.ts in IDE!
      writeFileSync(join(repoDir, 'src', 'foo.ts'), 'export const foo = "human half-edit during review"\n', 'utf8')

      // Reviewer approves -> Hard Lock B MUST intercept and enter Tier 2!
      const auditCountBefore = service.getKernel().listRuns({ workId: workB.id, kind: 'audit' }).length
      await approveLatestAudit(service, sessions, workB.id)

      const heldB = service.getItem(workB.id).work
      assert.equal(heldB.status, 'review', 'post_run_drift must keep Work in review')
      assert.equal(heldB.liveExecution?.state, 'awaiting_landing')
      const awaiting = parseWorkAwaitingLandingTrait(heldB.traits.awaitingLanding)
      assert.equal(awaiting?.mode, 'in_place_commit')
      assert.equal(awaiting?.reason, 'post_run_drift')
      assert.deepEqual(awaiting?.preselectedPaths, ['src/clean-1.ts', 'src/clean-2.ts'])
      assert.equal(awaiting?.disputedFiles.length, 1)
      assert.equal(awaiting?.disputedFiles[0]?.path, 'src/foo.ts')
      assert.equal(awaiting?.disputedFiles[0]?.reason, 'post_run_drift')

      // Active write lease MUST still be retained while awaiting_landing
      assert.ok(service.getKernel().findActiveWriteLeaseForWork(workB.id))

      // Re-invoking evaluateWorkInReview MUST short-circuit (0 extra audits, preserves awaiting_landing)
      await service.getReactor().evaluateWorkInReview(service.getKernel(), workB.id)
      assert.equal(service.getItem(workB.id).work.liveExecution?.state, 'awaiting_landing')
      assert.equal(
        service.getKernel().listRuns({ workId: workB.id, kind: 'audit' }).length,
        auditCountBefore,
      )
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('Tier 1: triggers bounded 1-round attribution/cleanup pre-review and carries over approved review post-review when code fingerprints are unchanged', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-tier1-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // Part A — Scenario 3 (Pre-review Tier 1): Shell generates gen.ts + repro.tmp undeclared
      const work1 = (
        await service.createItem({
          title: 'Shell codegen and temp cleanup',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
        })
      ).body.work
      const disp1 = await service.dispatchWork({
        workId: work1.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sess1 = sessions.get(disp1.sessionId)!

      writeFileSync(join(repoDir, 'src', 'main.ts'), 'export const main = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'gen.ts'), 'export const generated = true\n', 'utf8')
      writeFileSync(join(repoDir, 'repro.tmp'), 'debug output\n', 'utf8')

      sess1.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/main.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'run_command', toolKind: 'execute', input: { command: 'node gen.mjs' } },
        { seq: 3, kind: 'assistant_message', text: 'Done generating.' },
      )
      await service.callTool({ sessionId: disp1.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: work1.id,
        targetStage: 'review',
        summary: 'Ready',
      })
      sess1.state = 'idle'
      await service.getReactor().processSessionChange(disp1.sessionId)

      // Must stay active & wake orchestrator with `in_place_attribution` (attempt 1/1)
      const afterPreCheck = service.getItem(work1.id).work
      assert.equal(afterPreCheck.status, 'active')
      assert.equal(afterPreCheck.traits.inPlaceAttributionAttempts, 1)
      const attrTurn = sess1.systemTurns.at(-1)
      assert.equal(attrTurn?.kind, 'in_place_attribution')
      assert.deepEqual(
        [...(attrTurn?.inPlaceAttribution?.undeclaredPaths ?? [])].sort(),
        ['repro.tmp', 'src/gen.ts'],
      )

      // Orchestrator cleans repro.tmp and reports gen.ts using aliased delivery_brief_v1 (`schema/name/summary/files/outcome`)
      unlinkSync(join(repoDir, 'repro.tmp'))
      await service.callTool({ sessionId: disp1.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'report_artifact',
        workId: work1.id,
        artifactKind: 'proof',
        title: 'Delivery Brief',
        summary: 'Cleaned temp file and declared generated code',
        l2: {
          schema: 'delivery_brief_v1',
          cohorts: [
            { name: 'Codegen', summary: 'Generated code', files: ['src/main.ts', 'src/gen.ts'] },
          ],
          verifications: [{ command: 'pnpm test', outcome: 'pass', summary: 'ok' }],
        },
      })
      await service.callTool({ sessionId: disp1.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: work1.id,
        targetStage: 'review',
        summary: 'Cleaned and attributed',
      })
      sess1.events.push({ seq: 4, kind: 'assistant_message', text: 'Cleaned repro.tmp and declared gen.ts.' })
      sess1.state = 'idle'
      await service.getReactor().processSessionChange(disp1.sessionId)

      assert.equal(service.getItem(work1.id).work.status, 'review')
      await approveLatestAudit(service, sessions, work1.id)

      const done1 = service.getItem(work1.id).work
      assert.equal(done1.status, 'done')
      const committed1 = git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort()
      assert.deepEqual(committed1, ['src/gen.ts', 'src/main.ts'])
      assert.equal(existsSync(join(repoDir, 'repro.tmp')), false)

      // Part B — Post-review Tier 1 fallback with approved-review carryover (0 duplicate reviewer!)
      const work2 = (
        await service.createItem({
          title: 'Post-review Tier 1 carryover',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const disp2 = await service.dispatchWork({
        workId: work2.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sess2 = sessions.get(disp2.sessionId)!
      writeFileSync(join(repoDir, 'src', 'carry.ts'), 'export const carry = 1\n', 'utf8')
      sess2.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/carry.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'run_command', toolKind: 'execute', input: { command: 'pnpm test' } },
      )
      await service.callTool({ sessionId: disp2.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: work2.id,
        targetStage: 'review',
        summary: 'carry ready',
      })
      sess2.state = 'idle'
      await service.getReactor().processSessionChange(disp2.sessionId)
      assert.equal(service.getItem(work2.id).work.status, 'review')
      assert.equal(service.getItem(work2.id).work.traits.inPlaceAttributionAttempts ?? 0, 0)

      // Simulate an undeclared temp artifact appearing before reviewer finishes (e.g. test script side-effect)
      writeFileSync(join(repoDir, 'scratch.tmp'), 'temporary file\n', 'utf8')

      // Reviewer approves -> post-review Tier 1 triggers (`in_place_attribution`, attempt 1/1)
      await approveLatestAudit(service, sessions, work2.id)
      const auditsAfterFirstReview = service.getKernel().listRuns({ workId: work2.id, kind: 'audit' }).length
      assert.equal(auditsAfterFirstReview, 1)
      const bounced2 = service.getItem(work2.id).work
      assert.equal(bounced2.status, 'active')
      assert.equal(bounced2.traits.inPlaceAttributionAttempts, 1)
      assert.equal(sess2.systemTurns.at(-1)?.kind, 'in_place_attribution')

      // Orchestrator ONLY deletes scratch.tmp (does NOT touch src/carry.ts) and signals stage_ready(review)
      unlinkSync(join(repoDir, 'scratch.tmp'))
      await service.callTool({ sessionId: disp2.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: work2.id,
        targetStage: 'review',
        summary: 'Removed scratch.tmp without changing code',
      })
      sess2.events.push({ seq: 3, kind: 'assistant_message', text: 'Deleted scratch.tmp.' })
      sess2.state = 'idle'
      await service.getReactor().processSessionChange(disp2.sessionId)

      // MUST reuse approved review (still strictly 1 audit run!) and auto-commit src/carry.ts -> done
      assert.equal(
        service.getKernel().listRuns({ workId: work2.id, kind: 'audit' }).length,
        1,
        'Carryover must NOT spawn a duplicate reviewer when code fingerprints are unchanged',
      )
      assert.equal(service.getItem(work2.id).work.status, 'done')
      const committed2 = git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
        .split(/\r?\n/)
        .filter(Boolean)
      assert.deepEqual(committed2, ['src/carry.ts'])
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('Pagination >25 events + ACP uppercase Path + multi-round rework preserves initial baseline across 32 files', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-32files-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    // Force small 15-event pages to exercise multi-page `sinceSeq` pagination!
    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome, { pageLimit: 15 })
    try {
      const work = (
        await service.createItem({
          title: 'Multi-round 32-file attribution test',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
        })
      ).body.work

      const disp = await service.dispatchWork({
        workId: work.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sess = sessions.get(disp.sessionId)!

      // Push 30 filler events BEFORE any write tool calls (old `limit: 25` would have missed ALL writes!)
      let seq = 1
      for (let i = 0; i < 30; i += 1) {
        sess.events.push({ seq: seq++, kind: 'tool_call', toolName: 'read_file', input: { Path: 'README.md' } })
      }
      // Round 1: write 20 files using ACP uppercase `Path`
      const expectedFiles: string[] = []
      for (let i = 1; i <= 20; i += 1) {
        const rel = `src/r1-file-${String(i).padStart(2, '0')}.ts`
        expectedFiles.push(rel)
        writeFileSync(join(repoDir, rel), `export const r1_${i} = ${i}\n`, 'utf8')
        sess.events.push({ seq: seq++, kind: 'tool_call', toolName: 'write_file', input: { Path: join(repoDir, rel) } })
      }
      await service.callTool({ sessionId: disp.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: work.id,
        targetStage: 'review',
        summary: 'Round 1 complete',
      })
      sess.state = 'idle'
      await service.getReactor().processSessionChange(disp.sessionId)
      assert.equal(service.getItem(work.id).work.status, 'review')

      // Reviewer requests changes -> rework round 2 MUST preserve initialBaselineSnapshot (round 1's 20 files are NOT pre_existing_dirty!)
      await approveLatestAudit(service, sessions, work.id, 'CHANGES_REQUESTED: add remaining 12 files.')
      assert.equal(service.getItem(work.id).work.status, 'active')

      // Round 2: write 12 more files via ACP uppercase `Path`
      for (let i = 1; i <= 12; i += 1) {
        const rel = `src/r2-file-${String(i).padStart(2, '0')}.ts`
        expectedFiles.push(rel)
        writeFileSync(join(repoDir, rel), `export const r2_${i} = ${i}\n`, 'utf8')
        sess.events.push({ seq: seq++, kind: 'tool_call', toolName: 'edit_file', input: { Path: rel } })
      }
      await service.callTool({ sessionId: disp.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: work.id,
        targetStage: 'review',
        summary: 'Round 2 complete',
      })
      sess.state = 'idle'
      await service.getReactor().processSessionChange(disp.sessionId)
      assert.equal(service.getItem(work.id).work.status, 'review')

      // Approve round 2 -> Tier 0 commits ALL 32 files (round 1 + round 2) cleanly!
      await approveLatestAudit(service, sessions, work.id, 'APPROVED: all 32 files verified.')
      assert.equal(service.getItem(work.id).work.status, 'done')

      const committed = git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort()
      assert.deepEqual(committed, expectedFiles.sort())
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('Disjoint concurrent peers auto-commit cleanly; same-file overlap & hygiene secrets hold in Tier 2; HTTP 409 enforces non-empty commitPaths and supports subset/skip', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-overlap-409-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    // Quick unit checks on commit/hygiene helpers
    assert.equal(validateConventionalCommitMessage('feat(work): add gate').ok, true)
    assert.equal(validateConventionalCommitMessage('feat(work): 中文标题').ok, false)
    const fakeSecretLine = `const apiKey = "${['sk', 'live', 'a'.repeat(28)].join('-')}"`
    const hygieneCheck = scanStagedChangesForHygiene({
      stagedFiles: ['src/leak.ts', '.env', '.env.example'],
      stagedDiff: `+++ b/src/leak.ts\n@@ -0,0 +1,1 @@\n+${fakeSecretLine}\n`,
    })
    assert.equal(hygieneCheck.ok, false)
    assert.ok(hygieneCheck.findings.some((f) => f.file === '.env' && f.rule === 'sensitive-filename'))
    assert.equal(hygieneCheck.findings.some((f) => f.file === '.env.example'), false)
    assert.ok(hygieneCheck.findings.some((f) => f.file === 'src/leak.ts' && f.rule === 'provider-api-key'))
    assert.equal(
      validateConventionalCommitMessage(buildSafeWorkCommitMessage({ id: 'wrk_123', title: '修复未提交残留' })).ok,
      true,
    )

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // Scenario 4: Two concurrent in_place works editing disjoint files
      const workA = (
        await service.createItem({ title: 'Concurrent A', status: 'active', autonomy: 'observe', cwd: repoDir })
      ).body.work
      const workB = (
        await service.createItem({ title: 'Concurrent B', status: 'active', autonomy: 'observe', cwd: repoDir, skipDedup: true })
      ).body.work
      const dispA = await service.dispatchWork({ workId: workA.id, cwd: repoDir, roleId: 'orchestrator', isolation: 'in_place' })
      const dispB = await service.dispatchWork({ workId: workB.id, cwd: repoDir, roleId: 'orchestrator', isolation: 'in_place' })
      const sessA = sessions.get(dispA.sessionId)!
      const sessB = sessions.get(dispB.sessionId)!

      writeFileSync(join(repoDir, 'src', 'a1.ts'), 'export const a1 = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'b1.ts'), 'export const b1 = 1\n', 'utf8')
      sessA.events.push({ seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/a1.ts' } })
      sessB.events.push({ seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/b1.ts' } })

      await service.callTool({ sessionId: dispA.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready', workId: workA.id, targetStage: 'review', summary: 'A ready',
      })
      sessA.state = 'idle'
      await service.getReactor().processSessionChange(dispA.sessionId)
      await approveLatestAudit(service, sessions, workA.id)

      assert.equal(service.getItem(workA.id).work.status, 'done')
      assert.deepEqual(
        git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD']).split(/\r?\n/).filter(Boolean),
        ['src/a1.ts'],
      )
      assert.ok(git(repoDir, ['status', '--porcelain']).includes('src/b1.ts'), 'Work B file must stay untouched')

      // Scenario 5: Same-file overlap (Work C edits c1, c2, shared.ts while Work B ALSO edits shared.ts)
      const workC = (
        await service.createItem({ title: 'Overlap Work C', status: 'active', autonomy: 'observe', cwd: repoDir, skipDedup: true })
      ).body.work
      const dispC = await service.dispatchWork({ workId: workC.id, cwd: repoDir, roleId: 'orchestrator', isolation: 'in_place' })
      const sessC = sessions.get(dispC.sessionId)!

      writeFileSync(join(repoDir, 'src', 'c1.ts'), 'export const c1 = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'c2.ts'), 'export const c2 = 2\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'shared.ts'), 'export const shared = 2\n', 'utf8')

      // Register Work B's touch on src/shared.ts
      sessB.events.push({ seq: 2, kind: 'tool_call', toolName: 'edit_file', input: { Path: 'src/shared.ts' } })
      await service.callTool({ sessionId: dispB.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready', workId: workB.id, targetStage: 'review', summary: 'B touched shared',
      })
      sessB.state = 'idle'
      await service.getReactor().processSessionChange(dispB.sessionId)

      sessC.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/c1.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/c2.ts' } },
        { seq: 3, kind: 'tool_call', toolName: 'edit_file', input: { Path: 'src/shared.ts' } },
      )
      await service.callTool({ sessionId: dispC.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready', workId: workC.id, targetStage: 'review', summary: 'C ready',
      })
      sessC.state = 'idle'
      await service.getReactor().processSessionChange(dispC.sessionId)
      await approveLatestAudit(service, sessions, workC.id)

      const heldC = service.getItem(workC.id).work
      assert.equal(heldC.status, 'review')
      const awaitingC = parseWorkAwaitingLandingTrait(heldC.traits.awaitingLanding)
      assert.equal(awaitingC?.mode, 'in_place_commit')
      assert.equal(awaitingC?.reason, 'mixed_file_overlap')
      assert.deepEqual(awaitingC?.preselectedPaths, ['src/c1.ts', 'src/c2.ts'])
      assert.equal(awaitingC?.disputedFiles.length, 1)
      assert.equal(awaitingC?.disputedFiles[0]?.path, 'src/shared.ts')
      assert.equal(awaitingC?.disputedFiles[0]?.reason, 'peer_work_overlap')

      // HTTP 409 enforcement: empty commitPaths or non-dirty path MUST reject and keep Work in review
      await assert.rejects(
        () =>
          service.performAction({
            workId: workC.id,
            action: 'approve',
            commitInPlace: true,
            commitPaths: [],
          }),
        (err: unknown) => err instanceof WorkHttpError && err.status === 409 && err.code === 'IN_PLACE_COMMIT_EMPTY',
      )
      assert.equal(service.getItem(workC.id).work.status, 'review')

      await assert.rejects(
        () =>
          service.performAction({
            workId: workC.id,
            action: 'approve',
            commitInPlace: true,
            commitPaths: ['src/does-not-exist.ts'],
          }),
        (err: unknown) => err instanceof WorkHttpError && err.status === 409 && err.code === 'IN_PLACE_COMMIT_EMPTY',
      )
      assert.equal(service.getItem(workC.id).work.status, 'review')

      // Human confirms clean subset ['src/c1.ts', 'src/c2.ts'] -> commits ONLY subset, leaves shared.ts & b1.ts dirty!
      const subsetRes = await service.performAction({
        workId: workC.id,
        action: 'approve',
        commitInPlace: true,
        commitPaths: ['src/c1.ts', 'src/c2.ts'],
        commitMessage: 'fix(work): commit clean subset for C',
      })
      assert.equal(subsetRes.work.status, 'done')
      assert.equal(subsetRes.integrationResult?.outcome, 'committed_in_place')
      assert.deepEqual(
        git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD']).split(/\r?\n/).filter(Boolean).sort(),
        ['src/c1.ts', 'src/c2.ts'],
      )
      const statusAfterSubset = git(repoDir, ['status', '--porcelain'])
      assert.ok(statusAfterSubset.includes('src/shared.ts'))
      assert.ok(statusAfterSubset.includes('src/b1.ts'))

      // Hygiene secret block test: Work E writes a file containing an sk-live secret -> Tier 0 blocks into Tier 2
      const workE = (
        await service.createItem({ title: 'Hygiene secret block test', status: 'active', autonomy: 'observe', cwd: repoDir, skipDedup: true })
      ).body.work
      const dispE = await service.dispatchWork({ workId: workE.id, cwd: repoDir, roleId: 'orchestrator', isolation: 'in_place' })
      const sessE = sessions.get(dispE.sessionId)!
      writeFileSync(join(repoDir, 'src', 'ok-clean.ts'), 'export const ok = true\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'leaked.ts'), `${fakeSecretLine}\n`, 'utf8')
      sessE.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/ok-clean.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/leaked.ts' } },
      )
      await service.callTool({ sessionId: dispE.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready', workId: workE.id, targetStage: 'review', summary: 'E ready',
      })
      sessE.state = 'idle'
      await service.getReactor().processSessionChange(dispE.sessionId)
      await approveLatestAudit(service, sessions, workE.id)

      const heldE = service.getItem(workE.id).work
      assert.equal(heldE.status, 'review')
      const awaitingE = parseWorkAwaitingLandingTrait(heldE.traits.awaitingLanding)
      assert.equal(awaitingE?.mode, 'in_place_commit')
      assert.equal(awaitingE?.reason, 'hygiene_or_commit_blocked')
      assert.deepEqual(awaitingE?.preselectedPaths, ['src/ok-clean.ts'])
      assert.equal(awaitingE?.disputedFiles[0]?.path, 'src/leaked.ts')
      assert.equal(awaitingE?.disputedFiles[0]?.reason, 'hygiene_blocked')

      // Human chooses explicit skip (`commitInPlace: false`) -> clears awaitingLanding and marks done without committing!
      const skipRes = await service.performAction({
        workId: workE.id,
        action: 'approve',
        commitInPlace: false,
      })
      assert.equal(skipRes.work.status, 'done')
      assert.equal(skipRes.work.traits.awaitingLanding ?? null, null)
      assert.ok(git(repoDir, ['status', '--porcelain']).includes('src/leaked.ts'))
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('hardening regressions (C1/C2/R1/R2/R3/R4/R5): non-ASCII hygiene mapping, Tier 1 carryover tamper check, parent rollup, commitPaths-only approve, literal pathspecs & rename baseline', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-hardening-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })
    initTempGitRepo(repoDir)
    writeFileSync(join(repoDir, 'src', 'a.tsx'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(repoDir, 'src', 'old-name.ts'), 'export const oldName = 1\n', 'utf8')
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', 'chore(init): seed extra files'])

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    const dynamicSecret = `export const token = "${['sk', 'live', 'z'.repeat(28)].join('-')}"`

    try {
      // C1: Non-ASCII + spaced filename containing secret MUST map to disputedFiles (`hygiene_blocked`)
      // and NEVER leak into `preselectedPaths`!
      const nonAsciiRel = 'src/配置 密钥.ts'
      const workC1 = (
        await service.createItem({
          title: 'Non-ASCII secret hygiene check',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispC1 = await service.dispatchWork({
        workId: workC1.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessC1 = sessions.get(dispC1.sessionId)!
      writeFileSync(join(repoDir, 'src', 'clean-c1.ts'), 'export const cleanC1 = 1\n', 'utf8')
      writeFileSync(join(repoDir, nonAsciiRel), `${dynamicSecret}\n`, 'utf8')
      sessC1.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/clean-c1.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: nonAsciiRel } },
      )
      await service.callTool({ sessionId: dispC1.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workC1.id,
        targetStage: 'review',
        summary: 'C1 ready',
      })
      sessC1.state = 'idle'
      await service.getReactor().processSessionChange(dispC1.sessionId)
      await approveLatestAudit(service, sessions, workC1.id)

      const awaitingC1 = parseWorkAwaitingLandingTrait(
        service.getItem(workC1.id).work.traits.awaitingLanding,
      )
      assert.equal(awaitingC1?.mode, 'in_place_commit')
      assert.equal(awaitingC1?.reason, 'hygiene_or_commit_blocked')
      assert.deepEqual(awaitingC1?.preselectedPaths, ['src/clean-c1.ts'])
      assert.ok(
        awaitingC1?.disputedFiles.some(
          (d) => d.path === nonAsciiRel && d.reason === 'hygiene_blocked',
        ),
        `Expected non-ASCII secret file in disputedFiles, got ${JSON.stringify(awaitingC1?.disputedFiles)}`,
      )
      // Clean up C1 files before next scenario
      await service.performAction({ workId: workC1.id, action: 'approve', commitInPlace: false })
      unlinkSync(join(repoDir, 'src', 'clean-c1.ts'))
      unlinkSync(join(repoDir, nonAsciiRel))

      // C2: Post-review Tier 1 deleting a reviewed file OR adding an undeclared file MUST NOT carry over
      // the old approved review (must spawn a fresh independent reviewer audit)!
      const workC2 = (
        await service.createItem({
          title: 'Carryover tamper rejection check',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispC2 = await service.dispatchWork({
        workId: workC2.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessC2 = sessions.get(dispC2.sessionId)!
      writeFileSync(join(repoDir, 'src', 'rev-a.ts'), 'export const revA = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'rev-b.ts'), 'export const revB = 1\n', 'utf8')
      sessC2.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/rev-a.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/rev-b.ts' } },
        { seq: 3, kind: 'tool_call', toolName: 'run_command', input: { command: 'echo ok' } },
      )
      await service.callTool({ sessionId: dispC2.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workC2.id,
        targetStage: 'review',
        summary: 'C2 ready',
      })
      sessC2.state = 'idle'
      await service.getReactor().processSessionChange(dispC2.sessionId)
      // Create an undeclared shell file AFTER pre-review gate so post-review Tier 1 triggers
      writeFileSync(join(repoDir, 'tmp-post.log'), 'temp\n', 'utf8')
      await approveLatestAudit(service, sessions, workC2.id)
      // Post-review Tier 1 woke orchestrator (`active`)
      assert.equal(service.getItem(workC2.id).work.status, 'active')
      const auditsBeforeTamper = service
        .getItem(workC2.id)
        .runs.filter((r) => r.kind === 'audit').length

      // Tier 1 deletes `tmp-post.log` BUT ALSO deletes already-reviewed `src/rev-b.ts`!
      unlinkSync(join(repoDir, 'tmp-post.log'))
      unlinkSync(join(repoDir, 'src', 'rev-b.ts'))
      await service.callTool({ sessionId: dispC2.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'report_artifact',
        workId: workC2.id,
        artifactKind: 'proof',
        title: 'Delivery Brief',
        summary: 'Declared rev-a only after deleting rev-b',
        l2: { schema: 'delivery_brief_v1', files: ['src/rev-a.ts'] },
      })
      await service.callTool({ sessionId: dispC2.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workC2.id,
        targetStage: 'review',
        summary: 'Tier 1 complete',
      })
      sessC2.state = 'idle'
      await service.getReactor().processSessionChange(dispC2.sessionId)

      const auditsAfterTamper = service
        .getItem(workC2.id)
        .runs.filter((r) => r.kind === 'audit').length
      assert.equal(
        auditsAfterTamper,
        auditsBeforeTamper + 1,
        'Deleting an already-reviewed file during Tier 1 MUST invalidate carryover and spawn a fresh reviewer',
      )
      await approveLatestAudit(service, sessions, workC2.id)
      assert.equal(service.getItem(workC2.id).work.status, 'done')

      // R1 + R2 + R3 + R4: Parent Epic rollup on human `approve` with `commitPaths` (omitting `commitInPlace`),
      // rejection of traversal/absolute/dot `commitPaths`, and literal pathspec `[id].tsx` isolation!
      const parentEpic = (
        await service.createItem({
          title: 'Parent epic for rollup check',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const childWork = (
        await service.createItem({
          title: 'Child literal pathspec commit',
          status: 'active',
          autonomy: 'observe',
          parentId: parentEpic.id,
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      // Make src/a.tsx dirty BEFORE dispatching childWork so touching it holds childWork in review Tier 2
      writeFileSync(join(repoDir, 'src', 'a.tsx'), 'export const a = 2 // human unrelated\n', 'utf8')
      const dispChild = await service.dispatchWork({
        workId: childWork.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessChild = sessions.get(dispChild.sessionId)!
      writeFileSync(join(repoDir, 'src', '[id].tsx'), 'export const idRoute = true\n', 'utf8')
      sessChild.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/[id].tsx' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/a.tsx' } },
      )
      await service.callTool({ sessionId: dispChild.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: childWork.id,
        targetStage: 'review',
        summary: 'Child ready',
      })
      sessChild.state = 'idle'
      await service.getReactor().processSessionChange(dispChild.sessionId)
      await approveLatestAudit(service, sessions, childWork.id)
      assert.equal(service.getItem(childWork.id).work.status, 'review')

      // R4: Traversal / Windows absolute / dot commitPaths MUST fail closed with ERR_INVALID_INPUT
      for (const badPaths of [['../escape.txt', 'src/[id].tsx'], ['C:/Windows/win.ini'], ['.']]) {
        await assert.rejects(
          () =>
            service.performAction({
              workId: childWork.id,
              action: 'approve',
              commitInPlace: true,
              commitPaths: badPaths,
            }),
          (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        )
      }

      // R1 + R2 + R3: `approve` with `commitPaths` ONLY (omitting `commitInPlace`) MUST commit `src/[id].tsx`,
      // NOT touch sibling `src/a.tsx` (literal pathspec), AND roll up `parentEpic` to `done`!
      const childApproved = await service.performAction({
        workId: childWork.id,
        action: 'approve',
        commitPaths: ['src/[id].tsx'],
        commitMessage: 'feat(work): commit literal bracket route',
      })
      assert.equal(childApproved.work.status, 'done')
      assert.equal(childApproved.integrationResult?.outcome, 'committed_in_place')
      assert.deepEqual(
        git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
          .split(/\r?\n/)
          .filter(Boolean),
        ['src/[id].tsx'],
      )
      assert.ok(
        git(repoDir, ['status', '--porcelain']).includes('src/a.tsx'),
        'Sibling src/a.tsx must remain uncommitted when committing :(literal)src/[id].tsx',
      )
      assert.equal(
        service.getItem(parentEpic.id).work.status,
        'review',
        'Parent Epic must roll up from active -> review after human in_place commit settles its sole child',
      )

      // R3 direct check: commitScopedChanges rejects `.` and `C:/foo`
      const emptyDotCommit = await commitScopedChanges(repoDir, {
        message: 'chore(test): reject dot',
        paths: ['.', 'C:/Windows/win.ini', '../escape'],
      })
      assert.equal(emptyDotCommit.committed, false)
      assert.equal(emptyDotCommit.reason, 'nothing_to_commit')

      // R5: captureInPlaceGitBaseline records BOTH rename destination AND rename source
      git(repoDir, ['mv', 'src/old-name.ts', 'src/new-name.ts'])
      const renameBaseline = await captureInPlaceGitBaseline(repoDir)
      assert.ok(renameBaseline)
      assert.ok(
        Object.prototype.hasOwnProperty.call(renameBaseline!.dirtyFingerprints, 'src/new-name.ts'),
      )
      assert.ok(
        Object.prototype.hasOwnProperty.call(renameBaseline!.dirtyFingerprints, 'src/old-name.ts'),
      )
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('review-round-1 regressions: multi-turn observe/needs_input/error attribution, null lock fail-closed + lazy lease, auto human-edit non-hijack, and git-status capture failure fail-closed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-r1-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // 1. Critical 1: multi-turn observe + needs_input + error must persist touchedPaths & ranShellExec
      //    BEFORE advancing sessionEventCursorBySessionId, keeping runEndDirtyFingerprints null until review!
      const workMulti = (
        await service.createItem({
          title: 'Multi-turn observe attribution test',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispMulti = await service.dispatchWork({
        workId: workMulti.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessMulti = sessions.get(dispMulti.sessionId)!

      // Turn 1 (observe intermediate turn without stage_ready): writes src/part1.ts + runs shell
      writeFileSync(join(repoDir, 'src', 'part1.ts'), 'export const p1 = 1\n', 'utf8')
      sessMulti.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/part1.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'run_command', input: { command: 'echo step1' } },
        { seq: 3, kind: 'assistant_message', text: 'Completed step 1.' },
      )
      sessMulti.state = 'idle'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      assert.equal(service.getItem(workMulti.id).work.status, 'active')
      const leaseAfterT1 = service.getKernel().findActiveWriteLeaseForWork(workMulti.id)
      assert.deepEqual(readInPlaceLeaseTouchedPaths(leaseAfterT1), ['src/part1.ts'])
      assert.equal(readInPlaceLeaseRanShellExec(leaseAfterT1), true)
      assert.equal(readInPlaceLeaseRunEndFingerprints(leaseAfterT1), null)

      // Turn 2 (needs_input pause): writes src/part-input.ts and calls needs_input
      sessMulti.state = 'running'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      writeFileSync(join(repoDir, 'src', 'part-input.ts'), 'export const pIn = 2\n', 'utf8')
      sessMulti.events.push({
        seq: 4,
        kind: 'tool_call',
        toolName: 'write_file',
        input: { Path: 'src/part-input.ts' },
      })
      await service.callTool({ sessionId: dispMulti.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'needs_input',
        workId: workMulti.id,
        summary: 'Need confirmation on naming',
      })
      sessMulti.state = 'idle'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      const leaseAfterT2 = service.getKernel().findActiveWriteLeaseForWork(workMulti.id)
      assert.deepEqual(readInPlaceLeaseTouchedPaths(leaseAfterT2), [
        'src/part-input.ts',
        'src/part1.ts',
      ])

      // Turn 3 (transient session error): writes src/part-err.ts then errors
      sessMulti.state = 'running'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      writeFileSync(join(repoDir, 'src', 'part-err.ts'), 'export const pErr = 3\n', 'utf8')
      sessMulti.events.push(
        { seq: 5, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/part-err.ts' } },
        { seq: 6, kind: 'assistant_message', text: 'transient network error' },
      )
      sessMulti.state = 'error'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      const leaseAfterT3 = service.getKernel().findActiveWriteLeaseForWork(workMulti.id)
      assert.deepEqual(readInPlaceLeaseTouchedPaths(leaseAfterT3), [
        'src/part-err.ts',
        'src/part-input.ts',
        'src/part1.ts',
      ])

      // Turn 4 (final turn with stage_ready -> review): writes src/part2.ts
      sessMulti.state = 'running'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      writeFileSync(join(repoDir, 'src', 'part2.ts'), 'export const p2 = 4\n', 'utf8')
      sessMulti.events.push({
        seq: 7,
        kind: 'tool_call',
        toolName: 'write_file',
        input: { Path: 'src/part2.ts' },
      })
      await service.callTool({ sessionId: dispMulti.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workMulti.id,
        targetStage: 'review',
        summary: 'All 4 parts implemented',
      })
      sessMulti.state = 'idle'
      await service.getReactor().processSessionChange(dispMulti.sessionId)
      assert.equal(service.getItem(workMulti.id).work.status, 'review')
      await approveLatestAudit(service, sessions, workMulti.id)
      assert.equal(service.getItem(workMulti.id).work.status, 'done')
      assert.deepEqual(
        git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
          .split(/\r?\n/)
          .filter(Boolean)
          .sort(),
        ['src/part-err.ts', 'src/part-input.ts', 'src/part1.ts', 'src/part2.ts'],
      )
      assert.equal(git(repoDir, ['status', '--porcelain']), '')

      // 2. Major 1: autonomy=auto informational turn while human edits unrelated notes.md
      //    MUST NOT trigger in_place_attribution or falsely promote active -> review!
      const workAutoInfo = (
        await service.createItem({
          title: 'Auto informational turn with human edit',
          status: 'active',
          autonomy: 'auto',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispAutoInfo = await service.dispatchWork({
        workId: workAutoInfo.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessAutoInfo = sessions.get(dispAutoInfo.sessionId)!
      writeFileSync(join(repoDir, 'notes.md'), '# Human edited notes concurrently\n', 'utf8')
      // Turn 1: pure informational text, zero write tools, zero shell, no stage_ready
      sessAutoInfo.events.push({
        seq: 1,
        kind: 'assistant_message',
        text: 'Reviewed architecture notes and preparing next steps.',
      })
      sessAutoInfo.state = 'idle'
      await service.getReactor().processSessionChange(dispAutoInfo.sessionId)
      assert.equal(service.getItem(workAutoInfo.id).work.status, 'active')
      assert.equal(
        sessAutoInfo.systemTurns.filter((t) => t.kind === 'in_place_attribution').length,
        0,
        'Unrelated human edit must NEVER trigger in_place_attribution on a pure informational turn',
      )
      // Turn 2: another pure informational turn still stays active
      sessAutoInfo.state = 'running'
      await service.getReactor().processSessionChange(dispAutoInfo.sessionId)
      sessAutoInfo.events.push({
        seq: 2,
        kind: 'assistant_message',
        text: 'Still investigating before writing code.',
      })
      sessAutoInfo.state = 'idle'
      await service.getReactor().processSessionChange(dispAutoInfo.sessionId)
      assert.equal(service.getItem(workAutoInfo.id).work.status, 'active')
      assert.equal(
        sessAutoInfo.systemTurns.filter((t) => t.kind === 'in_place_attribution').length,
        0,
      )
      // Restore notes.md for subsequent scenarios
      git(repoDir, ['checkout', '--', 'notes.md'])

      // 3. Critical 2 (Part A): Direct bind without /work/dispatch lazily acquires an in_place write lease
      //    with initialBaselineSnapshot on handleSessionRunning!
      const kernel = service.getKernel()
      const repoMount = kernel.repo.upsertMount({
        driver: 'git',
        rootPath: repoDir,
        config: {},
      })
      const workDirectBind = (
        await service.createItem({
          title: 'Direct bound session lazy lease',
          status: 'ready',
          autonomy: 'observe',
          workspaceMountId: repoMount.id,
          skipDedup: true,
        })
      ).body.work
      assert.equal(kernel.findActiveWriteLeaseForWork(workDirectBind.id), null)
      const directSid = 'acp-agy-direct-bind-lazy'
      sessions.set(directSid, {
        sessionId: directSid,
        state: 'running',
        roleId: 'orchestrator',
        cwd: repoDir,
        events: [],
        prompts: [],
        systemTurns: [],
      })
      kernel.bindSessionToWork(directSid, workDirectBind.id, {
        mode: 'direct',
        actor: 'human',
      })
      await service.getReactor().processSessionChange(directSid)
      const lazyLease = kernel.findActiveWriteLeaseForWork(workDirectBind.id)
      assert.ok(lazyLease, 'Direct bound execute session must lazily acquire an in_place write lease')
      assert.equal(lazyLease!.isolationKind, 'none')
      assert.ok(
        readInPlaceLeaseInitialBaseline(lazyLease),
        'Lazily acquired in_place lease must capture initialBaselineSnapshot',
      )

      // 4. Critical 2 (Part B): Hard Locks B & C MUST fail closed into Tier 2 (preselectedPaths=[])
      //    when initialBaselineSnapshot or runEndDirtyFingerprints is missing/null!
      const workMissingLocks = (
        await service.createItem({
          title: 'Missing baseline and runEnd lock fail-closed',
          status: 'review',
          autonomy: 'observe',
          workspaceMountId: repoMount.id,
          skipDedup: true,
        })
      ).body.work
      writeFileSync(join(repoDir, 'src', 'unverified-lock.ts'), 'export const x = 1\n', 'utf8')
      kernel.recordArtifact({
        workId: workMissingLocks.id,
        kind: 'diff',
        title: 'Declared diff without lease',
        content: 'diff',
        l1Summary: '1 file changed',
        l2Detail: {
          attributedPaths: ['src/unverified-lock.ts'],
          attributionSource: 'verified_execution',
        },
        stage: 'active',
        originRoleId: 'orchestrator',
        actor: 'system:reactor',
      })
      const failClosedQueue = new WorkIntegrationQueue({
        leaseCoordinator: new WorkLeaseCoordinator(),
      })
      const lockMissRes = await failClosedQueue.enqueueLanding(kernel, workMissingLocks.id, {
        inPlaceMode: 'auto',
        actor: 'system:auto_pass',
      })
      assert.equal(lockMissRes.integration.outcome, 'awaiting_landing')
      assert.equal(lockMissRes.work.status, 'review')
      const awaitingMissingLocks = parseWorkAwaitingLandingTrait(
        lockMissRes.work.traits.awaitingLanding,
      )
      assert.equal(awaitingMissingLocks?.mode, 'in_place_commit')
      assert.deepEqual(awaitingMissingLocks?.preselectedPaths, [])
      assert.deepEqual(awaitingMissingLocks?.candidatePaths, ['src/unverified-lock.ts'])
      assert.equal(awaitingMissingLocks?.disputedFiles[0]?.reason, 'unverified_shared_dirty')

      // 5. Major 2: captureInPlaceBaseline returning null in auto mode on an initialized Git repo
      //    MUST fail closed into Tier 2 awaiting_landing (NEVER passthrough -> done)!
      const workCaptureFail = (
        await service.createItem({
          title: 'Capture status failure fail-closed',
          status: 'review',
          autonomy: 'observe',
          workspaceMountId: repoMount.id,
          skipDedup: true,
        })
      ).body.work
      const captureFailQueue = new WorkIntegrationQueue({
        leaseCoordinator: new WorkLeaseCoordinator(),
        captureInPlaceBaseline: async () => null,
      })
      const capFailRes = await captureFailQueue.enqueueLanding(kernel, workCaptureFail.id, {
        inPlaceMode: 'auto',
        actor: 'system:auto_pass',
      })
      assert.equal(capFailRes.integration.outcome, 'awaiting_landing')
      assert.equal(capFailRes.work.status, 'review')
      const awaitingCapFail = parseWorkAwaitingLandingTrait(capFailRes.work.traits.awaitingLanding)
      assert.equal(awaitingCapFail?.mode, 'in_place_commit')
      assert.equal(awaitingCapFail?.reason, 'hygiene_or_commit_blocked')
      assert.deepEqual(awaitingCapFail?.preselectedPaths, [])
      assert.ok(awaitingCapFail?.blockDetail?.includes('无法读取当前 Git 工作区状态'))
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('review-round-2 regressions: blind-peer mixed verified+declared D2 lock, bare approve 409, active mergeState refusal, restart awaiting_landing projection & proof outcome aliases', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-r2-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // 1. Major 1 (Hard Lock D2): Work A mixes tool-verified src/work-a.ts with unverified
      //    brief-declared src/peer-b.ts while blind peer Work B is mid-turn (0 recorded paths).
      //    Hard Lock D2 MUST NOT launder src/peer-b.ts into verifiedPaths and MUST hold in Tier 2!
      const workB = (
        await service.createItem({
          title: 'Blind peer Work B (mid-turn)',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      await service.dispatchWork({
        workId: workB.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })

      const workA = (
        await service.createItem({
          title: 'Work A mixing verified and brief-declared paths',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispA = await service.dispatchWork({
        workId: workA.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      // Work B writes src/peer-b.ts concurrently AFTER Work A started (so Hard Lock C cannot
      // catch it; ONLY Hard Lock D2 catches Work A's unverified brief claim under blind peer B!)
      writeFileSync(join(repoDir, 'src', 'peer-b.ts'), 'export const peerB = 1\n', 'utf8')
      const sessA = sessions.get(dispA.sessionId)!
      writeFileSync(join(repoDir, 'src', 'work-a.ts'), 'export const workA = 1\n', 'utf8')
      sessA.events.push({
        seq: 1,
        kind: 'tool_call',
        toolName: 'write_file',
        input: { Path: 'src/work-a.ts' },
      })
      await service.callTool({ sessionId: dispA.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'report_artifact',
        workId: workA.id,
        artifactKind: 'proof',
        title: 'Delivery Brief',
        summary: 'Mixed verified + unverified brief paths',
        l2: {
          schema: 'delivery_brief_v1',
          files: ['src/work-a.ts', 'src/peer-b.ts'],
          verifications: [{ command: 'pnpm test', outcome: 'pass', summary: 'ok' }],
        },
      })
      await service.callTool({ sessionId: dispA.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workA.id,
        targetStage: 'review',
        summary: 'Work A ready',
      })
      sessA.state = 'idle'
      await service.getReactor().processSessionChange(dispA.sessionId)

      // Diff artifact must keep verifiedPaths strictly separate from attributedPaths
      const diffA = service
        .getKernel()
        .listArtifacts({ workId: workA.id, kinds: ['diff'], freshness: 'fresh', limit: 5 })[0]
      assert.ok(diffA)
      assert.deepEqual(diffA!.l2Detail.verifiedPaths, ['src/work-a.ts'])

      await approveLatestAudit(service, sessions, workA.id)

      const heldA = service.getItem(workA.id).work
      assert.equal(heldA.status, 'review', 'Mixed brief path under blind peer MUST hold in review')
      const awaitingA = parseWorkAwaitingLandingTrait(heldA.traits.awaitingLanding)
      assert.equal(awaitingA?.mode, 'in_place_commit')
      assert.equal(awaitingA?.reason, 'ambiguous_shared_dirty_attribution')
      assert.deepEqual(awaitingA?.preselectedPaths, ['src/work-a.ts'])
      assert.ok(
        awaitingA?.disputedFiles.some(
          (d) => d.path === 'src/peer-b.ts' && d.reason === 'unverified_shared_dirty',
        ),
        `Expected src/peer-b.ts disputed under blind peer, got ${JSON.stringify(awaitingA?.disputedFiles)}`,
      )
      assert.ok(
        git(repoDir, ['status', '--porcelain']).includes('src/peer-b.ts'),
        'Blind peer file src/peer-b.ts must remain uncommitted',
      )

      // 2. Major 2 (server): bare `approve` omitting commitInPlace & commitPaths on an awaiting
      //    in_place_commit item MUST reject with HTTP 409 IN_PLACE_COMMIT_CONFIRMATION_REQUIRED!
      await assert.rejects(
        () => service.performAction({ workId: workA.id, action: 'approve' }),
        (err: unknown) =>
          err instanceof WorkHttpError &&
          err.status === 409 &&
          err.code === 'IN_PLACE_COMMIT_CONFIRMATION_REQUIRED',
      )
      assert.equal(service.getItem(workA.id).work.status, 'review')

      // 3. Minor 1: computeLiveExecution projects persisted awaiting_landing across cold cache / restart
      service.getReactor().clearWorkLiveState(workA.id)
      const afterRestartItem = service.getItem(workA.id).work
      assert.equal(afterRestartItem.liveExecution?.state, 'awaiting_landing')
      assert.equal(afterRestartItem.liveExecution?.stopReason, 'awaiting_landing')

      // 4. Major 3: commitScopedChanges refuses raw plumbing while an active Git merge is in progress
      const headBeforeMergeGuard = git(repoDir, ['rev-parse', 'HEAD'])
      const mergeHeadPath = join(repoDir, '.git', 'MERGE_HEAD')
      writeFileSync(mergeHeadPath, `${headBeforeMergeGuard}\n`, 'utf8')
      try {
        const mergeBlockedRes = await commitScopedChanges(repoDir, {
          message: 'feat(work): must refuse during active merge',
          paths: ['src/work-a.ts'],
        })
        assert.equal(mergeBlockedRes.committed, false)
        assert.equal(mergeBlockedRes.reason, 'git_error')
        assert.ok(mergeBlockedRes.stderr?.toLowerCase().includes('merge'))
        assert.equal(git(repoDir, ['rev-parse', 'HEAD']), headBeforeMergeGuard)
      } finally {
        if (existsSync(mergeHeadPath)) unlinkSync(mergeHeadPath)
      }

      // 5. Minor 2: runDeterministicReviewPreGate recognizes delivery_brief_v1 `outcome` / `status` aliases
      const kernel = service.getKernel()
      const workProofAlias = (
        await service.createItem({
          title: 'Proof alias verification check',
          status: 'review',
          autonomy: 'observe',
          skipDedup: true,
        })
      ).body.work
      const failProof = kernel.recordArtifact({
        workId: workProofAlias.id,
        kind: 'proof',
        title: 'Failing delivery brief alias',
        content: 'failed test output',
        l1Summary: 'tests failed',
        l2Detail: {
          schema: 'delivery_brief_v1',
          files: ['src/work-a.ts'],
          verifications: [{ command: 'pnpm test', outcome: 'fail', summary: '1 test failed' }],
        },
        stage: 'active',
        originRoleId: 'orchestrator',
        actor: 'system:reactor',
      })
      const preGateFail = runDeterministicReviewPreGate({
        kernel,
        work: workProofAlias,
        missingOutputs: [],
        artifacts: [failProof],
      })
      assert.equal(
        preGateFail.passed,
        false,
        'delivery_brief_v1 verification with outcome: "fail" must fail L0 pre-gate',
      )

      const passProof = kernel.recordArtifact({
        workId: workProofAlias.id,
        kind: 'proof',
        title: 'Passing delivery brief alias',
        content: 'passed test output',
        l1Summary: 'all tests passed',
        l2Detail: {
          schema: 'delivery_brief_v1',
          files: ['src/work-a.ts'],
          verifications: [{ command: 'pnpm test', status: 'passed', summary: 'all green' }],
        },
        stage: 'active',
        originRoleId: 'orchestrator',
        actor: 'system:reactor',
      })
      const preGatePass = runDeterministicReviewPreGate({
        kernel,
        work: workProofAlias,
        missingOutputs: [],
        artifacts: [passProof, failProof],
      })
      assert.equal(
        preGatePass.passed,
        true,
        'newer delivery_brief_v1 verification with status: "passed" must pass L0 pre-gate',
      )
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('review-round-3 regressions: empty preselectedPaths rejects land_integration/approve(commitInPlace:true) with 409, null snapshot in WorkArtifactBridge never runs repo-wide diff, and reactor reads pass skipSyntheticConsume', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-r3-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions, getSessionEventsCalls } = createInPlaceTestHarness(repoDir, metisHome)
    const secretLine = `export const apiKey = "${['sk', 'live', 'q'.repeat(28)].join('-')}"`
    try {
      // 1. Major 1: When ALL ownPaths are disputed (e.g. only secret-bearing file blocked by hygiene),
      //    Tier 2 stores preselectedPaths=[]. Calling `land_integration` OR `approve({ commitInPlace: true })`
      //    omitting `commitPaths` MUST reject with HTTP 409 IN_PLACE_COMMIT_EMPTY (NEVER fall back to ownPaths)!
      const workSecretOnly = (
        await service.createItem({
          title: 'Secret-only file empty preselection guard',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispSec = await service.dispatchWork({
        workId: workSecretOnly.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessSec = sessions.get(dispSec.sessionId)!
      writeFileSync(join(repoDir, 'src', 'secret-only.ts'), `${secretLine}\n`, 'utf8')
      sessSec.events.push({
        seq: 1,
        kind: 'tool_call',
        toolName: 'write_file',
        input: { Path: 'src/secret-only.ts' },
      })
      await service.callTool({ sessionId: dispSec.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workSecretOnly.id,
        targetStage: 'review',
        summary: 'Secret-only ready',
      })
      sessSec.state = 'idle'
      await service.getReactor().processSessionChange(dispSec.sessionId)

      // Minor 1: verify reactor's getSessionEvents reads pass skipSyntheticConsume: true
      assert.ok(
        getSessionEventsCalls.some(
          (c) =>
            c.sessionId === dispSec.sessionId &&
            c.internalOpts?.skipSyntheticConsume === true &&
            c.internalOpts?.skipSyntheticSubagentConsume === true,
        ),
        'WorkLifecycleReactor must pass skipSyntheticConsume: true so DSH synthetic notices are not stolen from UI pollers',
      )

      await approveLatestAudit(service, sessions, workSecretOnly.id)
      const heldSec = service.getItem(workSecretOnly.id).work
      assert.equal(heldSec.status, 'review')
      const awaitingSec = parseWorkAwaitingLandingTrait(heldSec.traits.awaitingLanding)
      assert.equal(awaitingSec?.mode, 'in_place_commit')
      assert.equal(awaitingSec?.reason, 'hygiene_or_commit_blocked')
      assert.deepEqual(awaitingSec?.preselectedPaths, [])
      assert.equal(awaitingSec?.disputedFiles[0]?.path, 'src/secret-only.ts')
      assert.equal(awaitingSec?.disputedFiles[0]?.reason, 'hygiene_blocked')

      const headBeforeAttempts = git(repoDir, ['rev-parse', 'HEAD'])

      await assert.rejects(
        () =>
          service.performAction({
            workId: workSecretOnly.id,
            action: 'land_integration',
          }),
        (err: unknown) =>
          err instanceof WorkHttpError && err.status === 409 && err.code === 'IN_PLACE_COMMIT_EMPTY',
        'land_integration omitting commitPaths when preselectedPaths=[] must reject 409 without committing secrets',
      )

      await assert.rejects(
        () =>
          service.performAction({
            workId: workSecretOnly.id,
            action: 'approve',
            commitInPlace: true,
          }),
        (err: unknown) =>
          err instanceof WorkHttpError && err.status === 409 && err.code === 'IN_PLACE_COMMIT_EMPTY',
        'approve({ commitInPlace: true }) omitting commitPaths when preselectedPaths=[] must reject 409 without committing secrets',
      )

      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), headBeforeAttempts)
      assert.equal(service.getItem(workSecretOnly.id).work.status, 'review')

      // 2. Major 2: WorkArtifactBridge on isolationKind='none' MUST fail closed (skipDiffHarvest=true)
      //    when captureInPlaceBaseline returns null instead of harvesting an unfiltered repo-wide diff!
      writeFileSync(join(repoDir, 'notes.md'), '# Unrelated human dirty note\n', 'utf8')
      const kernel = service.getKernel()
      const workNullSnap = (
        await service.createItem({
          title: 'Null snapshot diff harvest fail-closed',
          status: 'active',
          autonomy: 'observe',
          skipDedup: true,
        })
      ).body.work
      const nullSnapRun = kernel.startRun({
        workId: workNullSnap.id,
        kind: 'execute',
        executorId: 'session:null-snap',
        status: 'running',
        stage: 'active',
        summary: 'null snap test',
      })
      const failClosedBridge = new WorkArtifactBridge({
        getKernelIfOpen: () => kernel,
        getKernel: () => kernel,
        hasLedgerOnDisk: () => true,
        captureInPlaceBaseline: async () => null,
      })
      const harvested = await failClosedBridge.harvestRunCompletionArtifacts({
        kernel,
        workId: workNullSnap.id,
        runId: nullSnapRun.id,
        checkoutPath: repoDir,
        isolationKind: 'none',
        touchedPaths: new Set(),
        stage: 'active',
      })
      assert.equal(
        harvested.diffArtifact,
        null,
        'Null git snapshot on in_place checkout MUST skip diff harvest instead of laundering unrelated dirty files via repo-wide diff',
      )
      assert.equal(
        kernel.listArtifacts({ workId: workNullSnap.id, kinds: ['diff'], limit: 10 }).length,
        0,
      )
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('post-rebase regressions: real normalizeAcpEventsToMetis/normalizeDshEventsToMetis attribution & metis-terminal detection, redirect/reopen/transition/updateItem clear stale awaitingLanding, and diff.noprefix hygiene hardening', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-post-rebase-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // 1. C1a/b/c: Real normalizeAcpEventsToMetis (AGY hashed built-in MCP servers + 3rd-party MCP filesystem)
      const acpRunCmdEvents = normalizeAcpEventsToMetis(
        'ses_acp_norm_1',
        [
          {
            seq: 1,
            timestampMs: 1_700_000_000_001,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_term_1',
                name: 'mcp_metis-terminal_a1b2c3d4_run_command',
                kind: 'other',
                status: 'completed',
                rawInput: { command: 'echo "export const x = 1" > src/acp-shell-made.ts' },
              },
            },
          },
        ],
        () => 1_700_000_000_001,
        { driverId: 'agy' },
      )
      assert.equal(acpRunCmdEvents.length, 1)
      const normRunCmd = acpRunCmdEvents[0]!
      assert.equal(normRunCmd.kind, 'tool_call')
      if (normRunCmd.kind === 'tool_call') {
        assert.equal(normRunCmd.toolKind, 'mcp')
        assert.equal(normRunCmd.mcpServer, 'metis-terminal')
        assert.equal(normRunCmd.mcpTool, 'run_command')
        assert.equal(normRunCmd.mcpSemanticKind, 'execute')
      }
      const extractedRunCmd = extractRunTouchedRelativePaths(acpRunCmdEvents, repoDir)
      assert.equal(
        extractedRunCmd.ranShellExec,
        true,
        'Real ACP normalized mcp_metis-terminal_<8hex>_run_command (toolKind="mcp", mcpSemanticKind="execute") must set ranShellExec=true',
      )
      assert.deepEqual([...extractedRunCmd.touchedPaths], [])

      // Read-only metis-terminal tools (`task_output`, `task_list`) must NOT trigger ranShellExec
      const acpReadOnlyTerminalEvents = normalizeAcpEventsToMetis(
        'ses_acp_norm_ro',
        [
          {
            seq: 1,
            timestampMs: 1_700_000_000_010,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_term_out',
                name: 'mcp_metis-terminal_a1b2c3d4_task_output',
                kind: 'other',
                status: 'completed',
                rawInput: { task_id: 'task_1' },
              },
            },
          },
          {
            seq: 2,
            timestampMs: 1_700_000_000_011,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_term_list',
                name: 'mcp_metis-terminal_a1b2c3d4_task_list',
                kind: 'other',
                status: 'completed',
                rawInput: {},
              },
            },
          },
        ],
        () => 1_700_000_000_010,
        { driverId: 'agy' },
      )
      const extractedReadOnly = extractRunTouchedRelativePaths(acpReadOnlyTerminalEvents, repoDir)
      assert.equal(
        extractedReadOnly.ranShellExec,
        false,
        'Read-only metis-terminal task_output/task_list must NOT set ranShellExec=true',
      )
      assert.deepEqual([...extractedReadOnly.touchedPaths], [])

      // 3rd-party MCP filesystem write tool + metis-work/metis-config exclusion
      const acpMcpWriteAndBuiltinEvents = normalizeAcpEventsToMetis(
        'ses_acp_norm_mcp',
        [
          {
            seq: 1,
            timestampMs: 1_700_000_000_020,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_fs_write',
                name: 'mcp__filesystem__write_file',
                kind: 'other',
                status: 'completed',
                rawInput: { path: 'src/mcp-fs-written.ts', content: 'export const m = 1\n' },
              },
            },
          },
          {
            seq: 2,
            timestampMs: 1_700_000_000_021,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_work_mutate',
                name: 'mcp_metis-work_deadbeef_work_mutate',
                kind: 'other',
                status: 'completed',
                rawInput: { op: 'update', path: 'src/should-not-attribute-work.ts' },
              },
            },
          },
          {
            seq: 3,
            timestampMs: 1_700_000_000_022,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_work_signal',
                name: 'mcp_metis-work_deadbeef_work_signal',
                kind: 'other',
                status: 'completed',
                rawInput: { op: 'report_artifact', path: 'src/should-not-attribute-signal.ts' },
              },
            },
          },
          {
            seq: 4,
            timestampMs: 1_700_000_000_023,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_cfg_propose',
                name: 'mcp_metis-config_deadbeef_config_propose',
                kind: 'other',
                status: 'completed',
                rawInput: { target: 'env', action: 'upsert', path: 'src/should-not-attribute-cfg.ts' },
              },
            },
          },
          {
            seq: 5,
            timestampMs: 1_700_000_000_024,
            event: {
              kind: 'tool_call',
              tool: {
                toolCallId: 'call_lazy_fs',
                name: 'call_mcp_tool',
                kind: 'other',
                status: 'completed',
                rawInput: {
                  ServerName: 'filesystem',
                  ToolName: 'edit_file',
                  Arguments: { path: 'src/lazy-mcp-edited.ts' },
                },
              },
            },
          },
        ],
        () => 1_700_000_000_020,
        { driverId: 'agy' },
      )
      const extractedMcpWrites = extractRunTouchedRelativePaths(acpMcpWriteAndBuiltinEvents, repoDir)
      assert.equal(extractedMcpWrites.ranShellExec, false)
      assert.deepEqual(
        [...extractedMcpWrites.touchedPaths].sort(),
        ['src/lazy-mcp-edited.ts', 'src/mcp-fs-written.ts'],
        'MCP filesystem write tools (direct & lazy) must be extracted while metis-work/metis-config must never pollute touchedPaths',
      )

      // 1d. Real normalizeDshEventsToMetis with JSON-stringified rawInput & explicit diff object
      const dshEvents = normalizeDshEventsToMetis('ses_dsh_norm_1', [
        {
          seq: 1,
          timestamp: 1_700_000_000_100,
          type: 'tool/call',
          data: {
            callId: 'dsh_call_1',
            name: 'write_file',
            arguments: JSON.stringify({
              file_path: 'src/dsh-json-string.ts',
              content: 'export const d = 1\n',
            }),
          },
        },
        {
          seq: 2,
          timestamp: 1_700_000_000_101,
          type: 'tool/call',
          data: {
            callId: 'dsh_call_2',
            name: 'edit_file',
            diff: {
              path: 'src/dsh-diff-obj.ts',
              oldText: 'a',
              newText: 'b',
            },
          },
        },
      ])
      const extractedDsh = extractRunTouchedRelativePaths(dshEvents, repoDir)
      assert.equal(extractedDsh.ranShellExec, false)
      assert.deepEqual(
        [...extractedDsh.touchedPaths].sort(),
        ['src/dsh-diff-obj.ts', 'src/dsh-json-string.ts'],
        'DSH normalized events with stringified JSON rawInput and diff object must extract touched paths',
      )

      // End-to-end C1 verification: real ACP normalized metis-terminal run_command creating an undeclared
      // file MUST NOT silently passthrough -> done; it must trigger Tier 1 (or hold awaiting_landing)
      const workAcpShell = (
        await service.createItem({
          title: 'ACP metis-terminal undeclared shell file gate',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispAcpShell = await service.dispatchWork({
        workId: workAcpShell.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessAcpShell = sessions.get(dispAcpShell.sessionId)!
      writeFileSync(join(repoDir, 'src', 'acp-shell-made.ts'), 'export const acpShell = true\n', 'utf8')
      sessAcpShell.events.push(...acpRunCmdEvents)
      await service.callTool({ sessionId: dispAcpShell.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workAcpShell.id,
        targetStage: 'review',
        summary: 'ACP shell work ready',
      })
      sessAcpShell.state = 'idle'
      await service.getReactor().processSessionChange(dispAcpShell.sessionId)
      const leaseAfterAcpShell = service.getKernel().findActiveWriteLeaseForWork(workAcpShell.id)
      assert.equal(
        readInPlaceLeaseRanShellExec(leaseAfterAcpShell),
        true,
        'Lease must record ranShellExec=true from real ACP normalized metis-terminal run_command',
      )
      // Pre-review Tier 1 attribution MUST immediately intercept the undeclared shell-created file
      // instead of transitioning silently to review -> passthrough -> done!
      assert.equal(
        service.getItem(workAcpShell.id).work.status,
        'active',
        'Pre-review Tier 1 attribution must intercept undeclared file created via real ACP metis-terminal run_command',
      )
      assert.equal(
        sessAcpShell.systemTurns.at(-1)?.kind,
        'in_place_attribution',
        'Tier 1 pre-review attribution system turn must fire for undeclared ACP shell-created path',
      )
      assert.ok(
        sessAcpShell.systemTurns
          .at(-1)
          ?.inPlaceAttribution?.undeclaredPaths.includes('src/acp-shell-made.ts'),
        'Tier 1 pre-review inPlaceAttribution.undeclaredPaths must include the undeclared ACP shell-created path',
      )

      // Even if the agent ignores Tier 1 and re-signals stage_ready('review'), post-review landing
      // gate MUST hold in awaiting_landing (Tier 2) and NEVER silently passthrough -> done!
      await service.callTool({ sessionId: dispAcpShell.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workAcpShell.id,
        targetStage: 'review',
        summary: 'ACP shell work ready after Tier 1',
      })
      sessAcpShell.state = 'idle'
      await service.getReactor().processSessionChange(dispAcpShell.sessionId)
      assert.equal(service.getItem(workAcpShell.id).work.status, 'review')

      await approveLatestAudit(service, sessions, workAcpShell.id)
      const afterAcpApprove = service.getItem(workAcpShell.id).work
      assert.equal(
        afterAcpApprove.status,
        'review',
        'Undeclared file created via real ACP metis-terminal run_command must hold in review (Tier 2), NEVER silently passthrough to done',
      )
      assert.equal(
        parseWorkAwaitingLandingTrait(afterAcpApprove.traits.awaitingLanding)?.mode,
        'in_place_commit',
      )
      // Clean up the ACP shell file so subsequent M1 checks start from a known state
      await service.performAction({
        workId: workAcpShell.id,
        action: 'compost',
        frictionAck: { confirmed: true, checkedItems: ['cleanup'] },
        override: { reason: 'cleanup' },
      }).catch(() => {})
      unlinkSync(join(repoDir, 'src', 'acp-shell-made.ts'))

      // 2. M1: redirect / reopen / transition / updateItem must clear stale awaitingLanding so
      //    re-entering review never resurrects old awaiting_landing or skips fresh independent review!
      const workM1 = (
        await service.createItem({
          title: 'Stale awaitingLanding redirect reset test',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispM1 = await service.dispatchWork({
        workId: workM1.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessM1 = sessions.get(dispM1.sessionId)!
      const secretLineM1 = `export const token = "${['sk', 'live', 'r'.repeat(28)].join('-')}"`
      writeFileSync(join(repoDir, 'src', 'm1-blocked.ts'), `${secretLineM1}\n`, 'utf8')
      sessM1.events.push({
        seq: 1,
        kind: 'tool_call',
        toolName: 'write_file',
        input: { Path: 'src/m1-blocked.ts' },
      })
      await service.callTool({ sessionId: dispM1.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workM1.id,
        targetStage: 'review',
        summary: 'M1 initial ready',
      })
      sessM1.state = 'idle'
      await service.getReactor().processSessionChange(dispM1.sessionId)
      await approveLatestAudit(service, sessions, workM1.id)

      const m1Held = service.getItem(workM1.id).work
      assert.equal(m1Held.status, 'review')
      assert.equal(parseWorkAwaitingLandingTrait(m1Held.traits.awaitingLanding)?.mode, 'in_place_commit')
      const auditsBeforeRedirect = service
        .getKernel()
        .listRuns({ workId: workM1.id, kind: 'audit', limit: 20 }).length

      // Human redirects review -> active (e.g. to remove secret locally and re-audit)
      const redirected = await service.performAction({
        workId: workM1.id,
        action: 'redirect',
        toStatus: 'active',
        note: 'Remove secret and re-review',
        dispatchFollowup: false,
      })
      assert.equal(redirected.work.status, 'active')
      assert.equal(
        redirected.work.traits.awaitingLanding,
        null,
        'redirect must clear stale awaitingLanding trait',
      )
      assert.equal(redirected.work.traits.integrationConflict, null)
      assert.equal(redirected.work.traits.inPlaceApprovedReviewCarryover, null)

      // Fix the file locally, record a fresh diff so snapshotKey advances, and transition back to review
      writeFileSync(join(repoDir, 'src', 'm1-blocked.ts'), 'export const token = "redacted"\n', 'utf8')
      service.getKernel().recordArtifact({
        workId: workM1.id,
        kind: 'diff',
        title: 'M1 fixed diff',
        content: 'diff --git a/src/m1-blocked.ts b/src/m1-blocked.ts',
        l1Summary: 'Removed hardcoded secret',
        l2Detail: { changedPaths: ['src/m1-blocked.ts'], verifiedPaths: ['src/m1-blocked.ts'] },
        stage: 'active',
        originRoleId: 'orchestrator',
        actor: 'human',
      })
      const backToReview = await service.performAction({
        workId: workM1.id,
        action: 'transition',
        toStatus: 'review',
      })
      assert.equal(backToReview.work.status, 'review')
      assert.equal(backToReview.work.traits.awaitingLanding, null)

      await service.getReactor().evaluateWorkInReview(service.getKernel(), workM1.id)
      const auditsAfterRedirect = service
        .getKernel()
        .listRuns({ workId: workM1.id, kind: 'audit', limit: 20 }).length
      assert.equal(
        auditsAfterRedirect,
        auditsBeforeRedirect + 1,
        'evaluateWorkInReview after redirect -> review must spawn a fresh independent review instead of short-circuiting on stale awaitingLanding',
      )

      // Also verify reopen, transition('active'), and updateItem({ status: 'active' }) clear awaitingLanding
      const seedAwaiting = (wId: typeof workM1.id) => {
        const k = service.getKernel()
        if (k.requireWork(wId).status !== 'review') {
          k.transitionWork(wId, 'review', { actor: 'test', reason: 'seed' })
        }
        k.updateWork(wId, {
          mergeTraits: {
            awaitingLanding: {
              mode: 'in_place_commit',
              reason: 'unattributed_shared_dirty',
              candidatePaths: ['src/m1-blocked.ts'],
              preselectedPaths: ['src/m1-blocked.ts'],
              disputedFiles: [],
              overlappingPaths: [],
              updatedAt: '2026-12-28T14:00:00Z',
            },
            inPlaceApprovedReviewCarryover: {
              reviewArtifactId: 'art_stale',
              preTier1DirtyFingerprints: {},
            },
          },
          actor: 'test',
        })
      }

      seedAwaiting(workM1.id)
      const reopened = await service.performAction({ workId: workM1.id, action: 'reopen' })
      assert.equal(reopened.work.status, 'ready')
      assert.equal(reopened.work.traits.awaitingLanding, null, 'reopen must clear awaitingLanding')
      assert.equal(reopened.work.traits.inPlaceApprovedReviewCarryover, null)

      seedAwaiting(workM1.id)
      const transitioned = await service.performAction({
        workId: workM1.id,
        action: 'transition',
        toStatus: 'active',
      })
      assert.equal(transitioned.work.status, 'active')
      assert.equal(transitioned.work.traits.awaitingLanding, null, 'transition(active) must clear awaitingLanding')
      assert.equal(transitioned.work.traits.inPlaceApprovedReviewCarryover, null)

      seedAwaiting(workM1.id)
      const updated = await service.updateItem({ workId: workM1.id, status: 'active' })
      assert.equal(updated.work.status, 'active')
      assert.equal(updated.work.traits.awaitingLanding, null, 'updateItem(active) must clear awaitingLanding')
      assert.equal(updated.work.traits.inPlaceApprovedReviewCarryover, null)

      // 3. Blindspot #2: commitScopedChanges hygiene scan must force diff.noprefix=false and
      //    diff.mnemonicPrefix=false even when the repo/user configures diff.noprefix=true.
      git(repoDir, ['config', 'diff.noprefix', 'true'])
      git(repoDir, ['config', 'diff.mnemonicPrefix', 'true'])
      const noprefixSecret = `export const key = "${['sk', 'live', 'z'.repeat(28)].join('-')}"`
      writeFileSync(join(repoDir, 'src', 'noprefix-secret.ts'), `${noprefixSecret}\n`, 'utf8')
      const hygieneRes = await commitScopedChanges(repoDir, {
        paths: ['src/noprefix-secret.ts'],
        message: 'feat(test): verify diff noprefix hygiene override',
        enforceHygieneGate: true,
      })
      assert.equal(hygieneRes.committed, false)
      assert.equal(hygieneRes.reason, 'hygiene_blocked')
      assert.equal(
        hygieneRes.findings?.[0]?.file,
        'src/noprefix-secret.ts',
        'Hygiene scanner must report exact file path even under git diff.noprefix=true / diff.mnemonicPrefix=true',
      )
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('bare human approve on in_place review item never silently skips dirty edits: auto-commits clean Tier 0, holds disputed Tier 2 without Tier 1 bounce, passes clean/unrelated through, and honors commitInPlace: false', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-inplace-human-approve-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    initTempGitRepo(repoDir)

    const { service, sessions } = createInPlaceTestHarness(repoDir, metisHome)
    try {
      // 1. Clean Tier 0 after review changes_requested (awaitingLanding is null):
      //    bare human `approve` MUST auto-commit scoped ownPaths instead of silently skipping!
      const workClean = (
        await service.createItem({
          title: 'Human approve clean Tier 0 commit',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispClean = await service.dispatchWork({
        workId: workClean.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessClean = sessions.get(dispClean.sessionId)!
      writeFileSync(join(repoDir, 'src', 'human-approved.ts'), 'export const ok = 1\n', 'utf8')
      sessClean.events.push({
        seq: 1,
        kind: 'tool_call',
        toolName: 'write_file',
        input: { Path: 'src/human-approved.ts' },
      })
      await service.callTool({ sessionId: dispClean.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workClean.id,
        targetStage: 'review',
        summary: 'Ready for human approve',
      })
      sessClean.state = 'idle'
      await service.getReactor().processSessionChange(dispClean.sessionId)
      assert.equal(service.getItem(workClean.id).work.status, 'review')
      assert.equal(service.getItem(workClean.id).work.traits.awaitingLanding ?? null, null)

      const approvedClean = await service.performAction({
        workId: workClean.id,
        action: 'approve',
      })
      assert.equal(approvedClean.work.status, 'done')
      assert.equal(approvedClean.integrationResult?.outcome, 'committed_in_place')
      assert.deepEqual(
        git(repoDir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
          .split(/\r?\n/)
          .filter(Boolean),
        ['src/human-approved.ts'],
      )
      assert.equal(git(repoDir, ['status', '--porcelain']), '')
      const cleanEvents = service.getKernel().listEvents({ workId: workClean.id })
      assert.equal(
        cleanEvents.some((e) => e.type === 'work.in_place_commit_skipped'),
        false,
        'bare human approve on dirty clean-attribution item must NOT emit work.in_place_commit_skipped',
      )

      // 2. Disputed Tier 2 (pre-existing dirty file + clean file, awaitingLanding is null):
      //    bare human `approve` MUST hold in review (`awaiting_landing`, NO Tier 1 bounce to active!),
      //    emit honest non-autoPassed copy, reject 2nd bare approve with 409, and honor `commitInPlace: false`.
      writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const preDirty = true\n', 'utf8')
      const workDisputed = (
        await service.createItem({
          title: 'Human approve disputed Tier 2 hold',
          status: 'active',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const dispDisputed = await service.dispatchWork({
        workId: workDisputed.id,
        cwd: repoDir,
        roleId: 'orchestrator',
        isolation: 'in_place',
      })
      const sessDisputed = sessions.get(dispDisputed.sessionId)!
      writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const preDirty = "edited"\n', 'utf8')
      writeFileSync(join(repoDir, 'src', 'clean-disputed.ts'), 'export const clean = 2\n', 'utf8')
      sessDisputed.events.push(
        { seq: 1, kind: 'tool_call', toolName: 'edit_file', input: { Path: 'src/index.ts' } },
        { seq: 2, kind: 'tool_call', toolName: 'write_file', input: { Path: 'src/clean-disputed.ts' } },
      )
      await service.callTool({ sessionId: dispDisputed.sessionId, cwd: repoDir }, 'work_signal', {
        op: 'stage_ready',
        workId: workDisputed.id,
        targetStage: 'review',
        summary: 'Disputed ready',
      })
      sessDisputed.state = 'idle'
      await service.getReactor().processSessionChange(dispDisputed.sessionId)
      assert.equal(service.getItem(workDisputed.id).work.status, 'review')

      const heldRes = await service.performAction({
        workId: workDisputed.id,
        action: 'approve',
      })
      assert.equal(heldRes.work.status, 'review', 'Disputed dirty tree must hold in review on bare human approve')
      assert.equal(heldRes.integrationResult?.outcome, 'awaiting_landing')
      assert.equal(
        heldRes.integrationResult?.message?.includes('独立审查已通过'),
        false,
        'Human-approved non-autoPassed awaiting message must not falsely claim independent review passed',
      )
      const awaitingDisputed = parseWorkAwaitingLandingTrait(heldRes.work.traits.awaitingLanding)
      assert.equal(awaitingDisputed?.mode, 'in_place_commit')
      assert.equal(awaitingDisputed?.autoPassedByReview, false)
      assert.deepEqual(awaitingDisputed?.preselectedPaths, ['src/clean-disputed.ts'])
      assert.ok(
        awaitingDisputed?.disputedFiles.some(
          (d) => d.path === 'src/index.ts' && d.reason === 'pre_existing_dirty',
        ),
      )

      // 2nd bare approve now rejects fail-closed with 409
      await assert.rejects(
        () => service.performAction({ workId: workDisputed.id, action: 'approve' }),
        (err: unknown) =>
          err instanceof WorkHttpError &&
          err.status === 409 &&
          err.code === 'IN_PLACE_COMMIT_CONFIRMATION_REQUIRED',
      )

      // Explicit `commitInPlace: false` still skips commit cleanly and marks done
      const skippedRes = await service.performAction({
        workId: workDisputed.id,
        action: 'approve',
        commitInPlace: false,
      })
      assert.equal(skippedRes.work.status, 'done')
      assert.equal(skippedRes.work.traits.awaitingLanding ?? null, null)
      assert.ok(git(repoDir, ['status', '--porcelain']).includes('src/clean-disputed.ts'))

      // 3. Unrelated dirty files only (0 attributed files for this Work) -> passthrough to done
      const workUnrelated = (
        await service.createItem({
          title: 'Human approve clean passthrough with unrelated dirty tree',
          status: 'review',
          autonomy: 'observe',
          cwd: repoDir,
          skipDedup: true,
        })
      ).body.work
      const passRes = await service.performAction({
        workId: workUnrelated.id,
        action: 'approve',
      })
      assert.equal(passRes.work.status, 'done')
      assert.equal(passRes.integrationResult, undefined)
      assert.ok(git(repoDir, ['status', '--porcelain']).includes('src/clean-disputed.ts'))
    } finally {
      service.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
