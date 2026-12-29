import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  type HostCreateSessionRequest,
  type HostSessionSummary,
  type WorkArtifactReadResponse,
  type WorkAutopilotResponse,
  type WorkDetailResponse,
  type WorkDispatchResponse,
} from '@metis/protocol'
import {
  type Clock,
  getWorkMcpToolsByteSize,
} from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  getCapabilityMcpToolsByteSize,
} from '../src/metis-capability-mcp-shim.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  MetisWorkService,
  createWorkFetchHandler,
  type MetisWorkHostRuntimeLike,
  type MetisWorkWorkspaceGitServiceLike,
} from '../src/work-http.ts'

// Real 1x1 PNG binary payload (includes non-UTF8 bytes like 0x89, 0xFF, 0x80)
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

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

function createFakeHostRuntime(sessionEventBus: SessionEventBus) {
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
      return {
        ok: true,
        sessions: [...sessions.values()].map(toSummary),
      }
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

describe('Work OS v2 Milestone M2: Leases, Artifact Bridge, Reactor, Review, Autopilot & Hygiene', () => {
  it('syncs MCP shim exact byte budgets (zero drift, <= 2560 B) and enforces role-scoped work_signal ops without work_mutate', async () => {
    for (const role of ['explorer', 'reviewer', 'worker', 'planner', 'orchestrator'] as const) {
      assert.equal(
        getCapabilityMcpToolsByteSize('metis-work', role),
        getWorkMcpToolsByteSize(role),
        `zero-drift MCP byte budget for ${role}`,
      )
    }
    assert.ok(getWorkMcpToolsByteSize('explorer') < getWorkMcpToolsByteSize('worker'))
    assert.ok(getWorkMcpToolsByteSize('worker') <= getWorkMcpToolsByteSize('planner'))
    assert.ok(getWorkMcpToolsByteSize('planner') <= 1_850)
    assert.ok(getWorkMcpToolsByteSize('orchestrator') <= 2_560)

    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-signals-'))
    const metisHome = join(tempDir, 'metis-home')
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry,
      hygieneIntervalMs: 0,
    })

    try {
      const created = await service.createItem({ title: 'Signal test work', status: 'active' })
      const workId = created.body.work.id

      const expectedAllowedOpsByRole: Record<
        'planner' | 'worker' | 'explorer' | 'reviewer',
        ReadonlySet<string>
      > = {
        planner: new Set(['stage_ready', 'needs_input', 'propose_split', 'report_artifact']),
        worker: new Set(['stage_ready', 'needs_input', 'report_blocker', 'report_artifact']),
        explorer: new Set(['stage_ready', 'needs_input', 'report_artifact']),
        reviewer: new Set(['stage_ready', 'needs_input', 'report_artifact']),
      }

      for (const roleId of ['planner', 'worker', 'explorer', 'reviewer'] as const) {
        const sid = `sess_${roleId}`
        sessionPolicyRegistry.bindSessionRole(sid, { roleId, workId })
        service.bindSession({ action: 'bind', sessionId: sid, workId, mode: 'ask_only' })

        for (const op of [
          'stage_ready',
          'needs_input',
          'propose_split',
          'report_blocker',
          'report_artifact',
        ] as const) {
          const res = await service.callTool({ sessionId: sid }, 'work_signal', {
            op,
            workId,
            summary: `${roleId}:${op}`,
            ...(op === 'propose_split'
              ? {
                  children: [
                    {
                      title: 'Slice A',
                      boundaryReason: 'independent_deliverable',
                      expectedOutputs: [{ kind: 'spec', title: 'Slice A output' }],
                    },
                    {
                      title: 'Slice B',
                      boundaryReason: 'independent_deliverable',
                      expectedOutputs: [{ kind: 'spec', title: 'Slice B output' }],
                    },
                  ],
                }
              : op === 'report_blocker'
                ? { title: 'Follow-up item', nonBlocking: true }
                : op === 'report_artifact'
                  ? { artifactKind: 'note', title: `${roleId} note`, content: 'verified summary' }
                  : {}),
          })
          if (expectedAllowedOpsByRole[roleId].has(op)) {
            assert.equal(res.isError, false, `${roleId} should be permitted to call work_signal(${op})`)
          } else {
            assert.equal(res.isError, true, `${roleId} must be denied work_signal(${op})`)
            assert.equal(
              (res.result as { code?: string }).code,
              'ERR_FORBIDDEN_IN_ASK_MODE',
              `${roleId} denial for ${op} must return ERR_FORBIDDEN_IN_ASK_MODE`,
            )
          }
        }

        const mutateRes = await service.callTool({ sessionId: sid }, 'work_mutate', {
          op: 'update',
          id: workId,
          data: { title: 'forbidden' },
        })
        assert.equal(mutateRes.isError, true, `${roleId} must still be denied work_mutate`)
      }
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('preserves 1:N logical workspace_mount_id, reuses write leases, prevents read-only worktree spawns, and cleans only clean managed checkouts', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-leases-'))
    const metisHome = join(tempDir, 'metis-home')
    const gitRepo = join(tempDir, 'git-repo')
    const plainFolder = join(tempDir, 'plain-folder')
    const wtClean = join(metisHome, 'worktrees', 'git-repo', 'wt-clean')
    const wtDirty = join(metisHome, 'worktrees', 'git-repo', 'wt-dirty')
    mkdirSync(join(gitRepo, '.git'), { recursive: true })
    mkdirSync(plainFolder, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    let wtCounter = 0
    const createdWorktrees: string[] = []
    const removedWorktrees: Array<{ worktreePath: string; force?: boolean }> = []
    const dirtyPaths = new Set<string>([wtDirty])

    const mockGit: MetisWorkWorkspaceGitServiceLike = {
      async createWorktree(req) {
        const target = wtCounter === 0 ? wtClean : wtDirty
        wtCounter += 1
        mkdirSync(join(target, '.git'), { recursive: true })
        createdWorktrees.push(target)
        return {
          ok: true,
          worktreePath: target,
          branch: req.branchName ?? `metis/wt-${wtCounter}`,
          baseRef: req.baseRef ?? 'main',
          repoRoot: gitRepo,
        }
      },
      async removeWorktree(req) {
        removedWorktrees.push({ worktreePath: req.worktreePath, force: req.force })
        return { ok: true }
      },
      async getWorkspaceGit(cwd) {
        if (cwd === plainFolder) {
          return { isGitRepo: false }
        }
        return {
          isGitRepo: true,
          repoRoot: cwd,
          mainRepoRoot: gitRepo,
          isWorktree: cwd !== gitRepo,
          dirty: dirtyPaths.has(cwd),
        }
      },
    }

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      workspaceGitService: mockGit,
      listRegisteredWorkspaces: () => [gitRepo, plainFolder],
      hygieneIntervalMs: 0,
      autoReviewEnabled: false,
    })

    try {
      // 1. Dispatch write run with isolation='auto' on Git repo -> creates worktree, but mount stays pinned to logical gitRepo!
      const d1: WorkDispatchResponse = await service.dispatchWork({
        title: 'Git isolated work',
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'auto',
      })
      assert.equal(d1.worktreeCreated, true)
      assert.equal(d1.cwd, wtClean)
      assert.equal(d1.mount?.rootPath, gitRepo, 'works.workspace_mount_id must stay pinned to logical repo root')
      assert.equal(d1.lease?.isolationKind, 'git_worktree')
      assert.equal(d1.lease?.access, 'read_write')
      assert.equal(createdWorktrees.length, 1)

      // 2. Dispatch read-only planner on the SAME Work -> acquires read_only lease pointing to active write checkout, NO extra worktree!
      const dRead = await service.dispatchWork({
        workId: d1.work.id,
        title: d1.work.title,
        cwd: gitRepo,
        roleId: 'planner',
        isolation: 'auto',
      })
      assert.equal(dRead.worktreeCreated, undefined)
      assert.equal(dRead.cwd, wtClean)
      assert.equal(dRead.lease?.access, 'read_only')
      assert.equal(dRead.lease?.isolationKind, 'none')
      assert.equal(createdWorktrees.length, 1, 'read-only run must never spawn a worktree')

      // 3. Second write run on the SAME Work -> reuses live read_write lease, still 1 worktree!
      const dReuse = await service.dispatchWork({
        workId: d1.work.id,
        title: d1.work.title,
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'auto',
      })
      assert.equal(dReuse.worktreeCreated, undefined)
      assert.equal(dReuse.lease?.id, d1.lease?.id)
      assert.equal(createdWorktrees.length, 1)

      // 4. Plain folder with isolation='auto' -> supportsIsolatedCheckout=false, degrades cleanly to in_place!
      const dFolder = await service.dispatchWork({
        title: 'Plain folder work',
        cwd: plainFolder,
        roleId: 'orchestrator',
        isolation: 'auto',
      })
      assert.equal(dFolder.worktreeCreated, undefined)
      assert.equal(dFolder.cwd, plainFolder)
      assert.equal(dFolder.lease?.isolationKind, 'none')
      const folderDetail: WorkDetailResponse = service.getItem(dFolder.work.id)
      assert.equal(folderDetail.workspaceCapabilities?.driver, 'folder')
      assert.equal(folderDetail.workspaceCapabilities?.supportsIsolatedCheckout, false)

      // 5. Transition clean work to done -> releases lease and cleans managed worktree (force: false)
      await service.performAction({
        workId: d1.work.id,
        action: 'transition',
        toStatus: 'review',
      })
      await service.performAction({
        workId: d1.work.id,
        action: 'approve',
      })
      assert.equal(removedWorktrees.length, 1)
      assert.equal(removedWorktrees[0]?.worktreePath, wtClean)
      assert.equal(removedWorktrees[0]?.force, false)
      assert.equal(
        service.getKernel().listLeases({ workId: d1.work.id, status: 'active' }).length,
        0,
      )

      // 6. Dirty worktree -> retained intact on disk with honest lease.cleanup_skipped_dirty event!
      const dDirty = await service.dispatchWork({
        title: 'Dirty git work',
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'isolated',
      })
      assert.equal(dDirty.cwd, wtDirty)
      await service.performAction({
        workId: dDirty.work.id,
        action: 'transition',
        toStatus: 'review',
      })
      await service.performAction({
        workId: dDirty.work.id,
        action: 'approve',
      })
      assert.equal(removedWorktrees.length, 1, 'dirty worktree must NOT be removed')
      assert.equal(existsSync(wtDirty), true)
      const dirtyEvents = service.getKernel().listEvents({ workId: dDirty.work.id })
      assert.ok(
        dirtyEvents.some((e) => e.type === 'lease.cleanup_skipped_dirty'),
        'expected honest lease.cleanup_skipped_dirty audit event',
      )
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('mirrors binary PNG from MetisFileArtifactStore idempotently and serves exact base64 via GET /api/metis/work/artifact?layer=l3', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-artifacts-'))
    const metisHome = join(tempDir, 'metis-home')
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      fileArtifactStore,
      roleRegistry,
      sessionPolicyRegistry,
      hygieneIntervalMs: 0,
      runGitDiff: async () => ({
        stat: ' src/app.ts | 12 ++++++++++--\n 1 file changed, 10 insertions(+), 2 deletions(-)',
        statusShort: 'M src/app.ts',
        unifiedDiff: 'diff --git a/src/app.ts b/src/app.ts\n+console.log(1)\n',
        filesChanged: 1,
        insertions: 10,
        deletions: 2,
      }),
    })
    const handler = createWorkFetchHandler(service)

    try {
      const created = await service.createItem({ title: 'Multimodal UI work', status: 'active' })
      const workId = created.body.work.id
      const sessionId = 'sess_img_1'
      sessionPolicyRegistry.bindSessionRole(sessionId, { roleId: 'worker', workId })
      service.bindSession({ action: 'bind', sessionId, workId, mode: 'direct' })

      // Save binary PNG into MetisFileArtifactStore -> auto-mirrored into Work Ledger!
      const saved = await fileArtifactStore.saveArtifact({
        sessionId,
        relativePath: 'screens/hero.png',
        title: 'Hero Screenshot',
        bytes: PNG_BYTES,
        originRoleId: 'image-gen',
      })
      // Save identical PNG again -> idempotent (no duplicate Work artifact!)
      await fileArtifactStore.saveArtifact({
        sessionId,
        relativePath: 'screens/hero.png',
        title: 'Hero Screenshot',
        bytes: PNG_BYTES,
        originRoleId: 'image-gen',
      })

      const detail = service.getItem(workId)
      const mediaArts = detail.artifacts.filter((a) => a.kind === 'media')
      assert.equal(mediaArts.length, 1, 'duplicate saves with same sourceRef+sha256 must deduplicate')
      const pngArt = mediaArts[0]!
      assert.equal(pngArt.sourceRef, `metis-file:${sessionId}:${saved.id}`)
      assert.equal(pngArt.mimeType, 'image/png')
      assert.equal(pngArt.originRoleId, 'image-gen')
      assert.equal(pngArt.stage, 'active')
      assert.equal(pngArt.byteLength, PNG_BYTES.byteLength)

      // Read via HTTP GET /api/metis/work/artifact?layer=l3 -> exact base64, zero UTF-8 corruption!
      const res = await handler(
        new Request(
          `http://127.0.0.1${METIS_WORK_ROUTES.artifact}?id=${encodeURIComponent(pngArt.id)}&layer=l3`,
        ),
      )
      assert.equal(res.status, 200)
      const readBody = (await res.json()) as WorkArtifactReadResponse
      assert.equal(readBody.cas?.encoding, 'base64')
      assert.equal(readBody.cas?.mimeType, 'image/png')
      assert.equal(readBody.cas?.totalBytes, PNG_BYTES.byteLength)
      const decoded = Buffer.from(readBody.cas!.content, 'base64')
      assert.deepEqual(decoded, PNG_BYTES)

      // Harvest Git diff + structured verification proof on execute run completion
      // (prose-only assistantText must NEVER synthesize a fake passing proof!)
      const run = service.getKernel().startRun({
        workId,
        kind: 'execute',
        executorId: `session:${sessionId}`,
        status: 'running',
      })
      const proseOnlyHarvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
        kernel: service.getKernel(),
        workId,
        runId: run.id,
        checkoutPath: tempDir,
        assistantText: 'All checks succeeded: typecheck passed, 42 tests passed.',
      })
      assert.equal(proseOnlyHarvest.diffArtifact?.kind, 'diff')
      assert.equal(
        proseOnlyHarvest.proofArtifact,
        null,
        'prose-only assistantText must NOT synthesize a passing proof artifact',
      )

      const harvested = await service.getArtifactBridge().harvestRunCompletionArtifacts({
        kernel: service.getKernel(),
        workId,
        runId: run.id,
        checkoutPath: tempDir,
        toolProofs: [
          { label: 'typecheck', status: 'passed', summary: 'tsc --noEmit (exit 0)' },
          { label: 'tests', status: 'passed', summary: '42 tests passed (exit 0)' },
        ],
      })
      assert.equal(harvested.diffArtifact?.kind, 'diff')
      assert.equal(harvested.proofArtifact?.kind, 'proof')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('classifies Reactor stop-reasons accurately (waiting_human, needs_input, bounded 1 auto-nudge -> stalled, user_paused, 3x error -> andon+blocked, clean -> review)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-reactor-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      autoReviewEnabled: false,
    })

    try {
      // 1. ready -> running transitions to active; approval sets waiting_human WITHOUT corrupting status to blocked!
      const w1 = (await service.createItem({ title: 'Reactor question work', status: 'ready' })).body.work
      const s1 = (await fakeHost.runtime.createSession({ cwd: workspace, roleId: 'orchestrator' })).sessionId
      service.bindSession({ action: 'bind', sessionId: s1, workId: w1.id, mode: 'direct' })

      fakeHost.sessions.get(s1)!.state = 'running'
      await service.getReactor().processSessionChange(s1)
      assert.equal(service.getItem(w1.id).work.status, 'active')
      assert.equal(service.getItem(w1.id).work.liveExecution?.state, 'running')

      fakeHost.sessions.get(s1)!.state = 'approval'
      await service.getReactor().processSessionChange(s1)
      assert.equal(service.getItem(w1.id).work.status, 'active', 'approval must NOT mutate DAG status to blocked')
      assert.equal(service.getItem(w1.id).work.liveExecution?.state, 'waiting_human')

      // 2. idle with assistant question -> needs_input (NEVER misclassified as review!)
      fakeHost.sessions.get(s1)!.state = 'running'
      await service.getReactor().processSessionChange(s1)
      fakeHost.sessions.get(s1)!.events.push({
        kind: 'assistant_message',
        text: '请确认你希望使用方案 A 还是方案 B？',
      })
      fakeHost.sessions.get(s1)!.state = 'idle'
      await service.getReactor().processSessionChange(s1)
      const w1AfterQ = service.getItem(w1.id)
      assert.equal(w1AfterQ.work.status, 'active', 'question turn must NEVER be misclassified as review')
      assert.equal(w1AfterQ.work.liveExecution?.state, 'needs_input')
      assert.equal(w1AfterQ.work.liveExecution?.stopReason, 'needs_input')

      // 3. Missing expectedOutputs -> 1 bounded auto-nudge, then stalled on next idle if still missing
      const w2 = (
        await service.createItem({
          title: 'Missing outputs work',
          status: 'active',
          autonomy: 'auto',
          expectedOutputs: [{ kind: 'file', title: 'Design doc', path: 'DESIGN.md' }],
        })
      ).body.work
      const d2 = await service.dispatchWork({
        workId: w2.id,
        title: w2.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const rec2 = fakeHost.sessions.get(d2.sessionId)!
      rec2.events.push({ kind: 'assistant_message', text: 'Done partially.' })
      rec2.state = 'idle'
      await service.getReactor().processSessionChange(d2.sessionId)
      // First stop triggered 1 bounded auto-nudge (prompt count: initial + 1 nudge = 2)
      assert.equal(rec2.prompts.length, 2)
      assert.equal(service.getItem(w2.id).work.status, 'active')

      // Still missing output on second stop -> stalled, NO second nudge!
      rec2.state = 'idle'
      await service.getReactor().processSessionChange(d2.sessionId)
      assert.equal(rec2.prompts.length, 2, 'auto-nudge must be bounded at 1')
      assert.equal(service.getItem(w2.id).work.status, 'active')
      assert.equal(service.getItem(w2.id).work.liveExecution?.state, 'stalled')
      assert.equal(service.getItem(w2.id).work.liveExecution?.stopReason, 'stalled')

      // Once output file exists and turn completes -> transitions cleanly to review!
      writeFileSync(join(workspace, 'DESIGN.md'), '# Design\n', 'utf8')
      rec2.state = 'running'
      await service.getReactor().processSessionChange(d2.sessionId)
      rec2.events = [{ kind: 'assistant_message', text: 'DESIGN.md is ready.' }]
      rec2.state = 'idle'
      await service.getReactor().processSessionChange(d2.sessionId)
      assert.equal(service.getItem(w2.id).work.status, 'review')

      // 4. 3 consecutive errors -> 1st & 2nd stay active(failed), 3rd emits andon & transitions active -> blocked
      const w3 = (await service.createItem({ title: 'Flaky work', status: 'active' })).body.work
      const d3 = await service.dispatchWork({
        workId: w3.id,
        title: w3.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const rec3 = fakeHost.sessions.get(d3.sessionId)!

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        rec3.state = 'running'
        await service.getReactor().processSessionChange(d3.sessionId)
        rec3.events = [{ kind: 'error', error: attempt === 1 ? '429 quota exceeded' : 'network fail' }]
        rec3.state = 'error'
        await service.getReactor().processSessionChange(d3.sessionId)

        const detail = service.getItem(w3.id)
        if (attempt < 3) {
          assert.equal(detail.work.status, 'active')
          assert.equal(detail.work.liveExecution?.state, 'failed')
          if (attempt === 1) {
            assert.equal(detail.work.liveExecution?.stopReason, 'quota_exceeded')
          }
        } else {
          assert.equal(detail.work.status, 'blocked')
          assert.ok(detail.events.some((e) => e.type === 'andon.raised'))
        }
      }

      // 5. user_paused & blocked_external stop reasons
      const w4 = (await service.createItem({ title: 'Pause & blocker work', status: 'active' })).body.work
      const d4 = await service.dispatchWork({
        workId: w4.id,
        title: w4.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const rec4 = fakeHost.sessions.get(d4.sessionId)!
      rec4.events = [{ kind: 'turn_cancelled', reason: 'user_cancelled' }]
      rec4.state = 'idle'
      await service.getReactor().processSessionChange(d4.sessionId)
      assert.equal(service.getItem(w4.id).work.status, 'active')
      assert.equal(service.getItem(w4.id).work.liveExecution?.state, 'paused')
      assert.equal(service.getItem(w4.id).work.liveExecution?.stopReason, 'user_paused')

      rec4.events = []
      rec4.state = 'running'
      await service.getReactor().processSessionChange(d4.sessionId)
      await service.callTool({ sessionId: d4.sessionId }, 'work_signal', {
        op: 'report_blocker',
        workId: w4.id,
        summary: 'Waiting for upstream API credentials',
      })
      rec4.state = 'idle'
      await service.getReactor().processSessionChange(d4.sessionId)
      assert.equal(service.getItem(w4.id).work.status, 'blocked')
      assert.equal(service.getItem(w4.id).work.liveExecution?.stopReason, 'blocked_external')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('runs independent read-only machine review, deduplicates matching snapshots, and enforces maxAutoRework = 2 guard', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-review-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      autoReviewEnabled: true,
      maxAutoRework: 2,
    })

    try {
      const work = (
        await service.createItem({
          title: 'Reviewed feature',
          status: 'active',
          autonomy: 'auto',
        })
      ).body.work
      const dispatched = await service.dispatchWork({
        workId: work.id,
        title: work.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const mainSession = fakeHost.sessions.get(dispatched.sessionId)!

      // Simulate 3 review cycles where independent reviewer always reports CHANGES_REQUESTED:
      // Cycle 1 -> rework 1 (review -> active)
      // Cycle 2 -> rework 2 (review -> active)
      // Cycle 3 -> hits maxAutoRework=2 -> stays in review + friction.recorded!
      for (let cycle = 1; cycle <= 3; cycle += 1) {
        mainSession.events = [
          { kind: 'tool_call', toolName: 'edit_file', path: 'src/feature.ts' },
          { kind: 'assistant_message', text: `Implementation attempt ${cycle}` },
        ]
        mainSession.state = 'idle'
        await service.getReactor().processSessionChange(mainSession.sessionId)

        // Independent read-only reviewer session should have been spawned!
        const auditRuns = service
          .getKernel()
          .listRuns({ workId: work.id, kind: 'audit', statuses: ['running'] })
        assert.equal(auditRuns.length, 1, `expected 1 running audit run in cycle ${cycle}`)
        const auditSid = auditRuns[0]!.executorId.replace('audit:reviewer:', '')
        const auditSession = fakeHost.sessions.get(auditSid)!
        assert.equal(auditSession.createReq.roleId, 'reviewer')

        auditSession.events = [
          { kind: 'assistant_message', text: `CHANGES_REQUESTED: fix edge case #${cycle}` },
        ]
        auditSession.state = 'idle'
        await service.getReactor().processSessionChange(auditSid)

        if (cycle <= 2) {
          assert.equal(service.getItem(work.id).work.status, 'active', `cycle ${cycle} should bounce back to active`)
          assert.equal(service.getItem(work.id).work.traits.autoReworkCount, cycle)
        } else {
          assert.equal(service.getItem(work.id).work.status, 'review', 'cycle 3 must stop at maxAutoRework=2')
          assert.ok(
            service
              .getItem(work.id)
              .events.some(
                (e) =>
                  e.type === 'friction.recorded' &&
                  e.payload.category === 'auto_rework_limit_reached',
              ),
          )
        }
      }

      // Calling evaluateWorkInReview again on the same snapshot MUST NOT launch a duplicate audit run!
      const auditCountBefore = service
        .getKernel()
        .listRuns({ workId: work.id, kind: 'audit' }).length
      await service.getReactor().evaluateWorkInReview(service.getKernel(), work.id)
      const auditCountAfter = service
        .getKernel()
        .listRuns({ workId: work.id, kind: 'audit' }).length
      assert.equal(auditCountAfter, auditCountBefore, 'matching review snapshot must reuse verdict without duplicate audit')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('fast-tracks verified plannedChild sub-work to done, unlocks downstream sibling, and auto-rolls up parent Epic to review', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-fasttrack-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      autoReviewEnabled: false,
    })

    try {
      const parent = (
        await service.createItem({ title: 'Parent Epic', status: 'active' })
      ).body.work
      const child1 = (
        await service.createItem({
          title: 'Child 1',
          status: 'active',
          autonomy: 'auto',
          parentId: parent.id,
          traits: { plannedChild: true },
        })
      ).body.work
      const child2 = (
        await service.createItem({
          title: 'Child 2',
          status: 'blocked',
          autonomy: 'auto',
          parentId: parent.id,
          blockedByIds: [child1.id],
          traits: { plannedChild: true },
        })
      ).body.work

      // Complete child1 with a passing proof -> fast-tracks review -> done & unlocks child2!
      const d1 = await service.dispatchWork({
        workId: child1.id,
        title: child1.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const s1 = fakeHost.sessions.get(d1.sessionId)!
      s1.events = [
        { kind: 'tool_call', toolName: 'edit_file', path: 'src/child1.ts' },
        { kind: 'tool_result', toolName: 'run_command', command: 'pnpm test', exitCode: 0, summary: '12 tests passed' },
        { kind: 'assistant_message', text: 'Done!' },
      ]
      s1.state = 'idle'
      await service.getReactor().processSessionChange(s1.sessionId)

      assert.equal(service.getItem(child1.id).work.status, 'done')
      assert.equal(service.getItem(child2.id).work.status, 'ready')
      assert.equal(service.getItem(parent.id).work.status, 'active', 'parent stays active while child2 is open')

      // Complete child2 with passing proof -> fast-tracks to done & rolls up parent Epic to review!
      const d2 = await service.dispatchWork({
        workId: child2.id,
        title: child2.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const s2 = fakeHost.sessions.get(d2.sessionId)!
      s2.events = [
        { kind: 'tool_call', toolName: 'edit_file', path: 'src/child2.ts' },
        { kind: 'tool_result', toolName: 'run_command', command: 'pnpm build && pnpm test', exitCode: 0, summary: 'build + 8 tests passed' },
        { kind: 'assistant_message', text: 'Done!' },
      ]
      s2.state = 'idle'
      await service.getReactor().processSessionChange(s2.sessionId)

      assert.equal(service.getItem(child2.id).work.status, 'done')
      assert.equal(service.getItem(parent.id).work.status, 'review', 'parent Epic must auto-advance to review when all children terminal')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('kills running primary and delegated child sessions, archives them, and cleans clean leases on compost and supersede', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-compost-kill-'))
    const metisHome = join(tempDir, 'metis-home')
    const gitRepo = join(tempDir, 'git-repo')
    const wt1 = join(metisHome, 'worktrees', 'git-repo', 'wt-compost')
    mkdirSync(join(gitRepo, '.git'), { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const removedWorktrees: string[] = []
    const mockGit: MetisWorkWorkspaceGitServiceLike = {
      async createWorktree() {
        mkdirSync(join(wt1, '.git'), { recursive: true })
        return { ok: true, worktreePath: wt1, branch: 'metis/kill', baseRef: 'main', repoRoot: gitRepo }
      },
      async removeWorktree(req) {
        removedWorktrees.push(req.worktreePath)
        return { ok: true }
      },
      async getWorkspaceGit(cwd) {
        return { isGitRepo: true, repoRoot: cwd, mainRepoRoot: gitRepo, dirty: false }
      },
    }

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      workspaceGitService: mockGit,
      listRegisteredWorkspaces: () => [gitRepo],
      hygieneIntervalMs: 0,
      autoReviewEnabled: false,
    })

    try {
      const d = await service.dispatchWork({
        title: 'Work to compost',
        cwd: gitRepo,
        roleId: 'orchestrator',
        isolation: 'isolated',
      })
      // Attach a running delegated child session under the primary session
      fakeHost.addManualSession({
        sessionId: 'sess_child_1',
        state: 'running',
        cwd: wt1,
        roleId: 'worker',
        origin: 'subagent',
        parentSessionId: d.sessionId,
        archived: false,
      })

      const card = service.getItem(d.work.id).card
      const checklist = card.l1.actions.find((a) => a.id === 'compost')?.requiresChecklist ?? [
        `已确认放弃事项 ${d.work.id}`,
      ]
      await service.performAction({
        workId: d.work.id,
        action: 'compost',
        frictionAck: { confirmed: true, reason: 'No longer needed', checkedItems: checklist },
      })

      assert.ok(fakeHost.cancelledIds.includes('sess_child_1'), 'delegated child session must be cancelled')
      assert.ok(fakeHost.cancelledIds.includes(d.sessionId), 'primary session must be cancelled')
      assert.ok(fakeHost.archivedIds.includes('sess_child_1'), 'delegated child session must be archived')
      assert.ok(fakeHost.archivedIds.includes(d.sessionId), 'primary session must be archived')
      assert.deepEqual(removedWorktrees, [wt1], 'clean managed worktree must be cleaned on compost')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('supports /api/metis/work/autopilot pause/resume, backpressure, periodic hygiene recurring wake-up, reawaken action, and enhanced context compiler', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m2-autopilot-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const stepClock = createSteppableClock('2026-12-27T00:00:00.000Z')
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)

    let registeredIntervalCb: (() => void) | null = null
    let clearedIntervals = 0

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      clock: stepClock.clock,
      hygieneIntervalMs: 60_000,
      cascadeDelayMs: 0,
      autoReviewEnabled: false,
      reactorTimers: {
        setInterval: (fn) => {
          registeredIntervalCb = fn
          return { id: 'fake-interval', unref() {} }
        },
        clearInterval: () => {
          clearedIntervals += 1
        },
      },
    })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Periodic hygiene stays strictly lazy before ledger exists
      assert.ok(registeredIntervalCb)
      registeredIntervalCb!()
      assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)

      // 2. GET / POST /api/metis/work/autopilot pause & resume
      const get1 = await handler(new Request(`http://127.0.0.1${METIS_WORK_ROUTES.autopilot}`))
      assert.equal(get1.status, 200)
      const body1 = (await get1.json()) as WorkAutopilotResponse
      assert.equal(body1.autopilot.paused, false)

      const pauseRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.autopilot}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ paused: true, reason: 'focus mode' }),
        }),
      )
      assert.equal(pauseRes.status, 200)
      const pauseBody = (await pauseRes.json()) as WorkAutopilotResponse
      assert.equal(pauseBody.autopilot.paused, true)
      assert.equal(pauseBody.autopilot.pausedReason, 'focus mode')

      // 3. Create auto ready work (explicitly mounted; D3 forbids blind-guessing workspaces) while paused -> tick dispatches 0
      const wAuto = (
        await service.createItem({
          title: 'Auto frontier task',
          status: 'ready',
          autonomy: 'auto',
          expectedOutputs: [{ kind: 'spec', title: 'Summary', path: 'out.md' }],
          acceptance: ['Done item', 'Failed item', 'Pending item'],
          traits: {
            acceptanceChecks: [
              { text: 'Done item', verdict: 'passed' },
              { text: 'Failed item', verdict: 'failed' },
            ],
          },
        })
      ).body.work
      await service.mutateMount({
        op: 'mount',
        workId: wAuto.id,
        driver: 'folder',
        rootPath: workspace,
      })

      // Verify execution context preview compiler includes stage, expectedOutputs, tri-state acceptance, and stage/signal guidance
      const preview = service.getItem(wAuto.id, {
        includeContextPreview: true,
        previewRoleId: 'orchestrator',
      }).contextPreview
      assert.ok(preview, 'includeContextPreview=true should return compiled work_snapshot preview')
      const ctxText = preview.text
      assert.equal(preview.stage, 'ready')
      assert.ok(ctxText.includes('status=ready'))
      assert.ok(ctxText.includes('expectedOutputs:'))
      assert.ok(ctxText.includes('- [passed] Done item'))
      assert.ok(ctxText.includes('- [failed] Failed item'))
      assert.ok(ctxText.includes('- [pending] Pending item'))
      assert.ok(ctxText.includes('[STAGE_DIRECTIVE]'))
      assert.ok(preview.byteLength <= 3600)

      assert.deepEqual(await service.getReactor().runAutopilotTick(), [])

      // 4. Resume autopilot -> dispatches wAuto!
      const resumeRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.autopilot}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ paused: false }),
        }),
      )
      assert.equal(resumeRes.status, 200)
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(service.getItem(wAuto.id).work.status, 'active')

      // 5. Backpressure blocks dispatching another auto work when pending reviews >= maxPendingReviews
      const maxPending = service.getKernel().isReviewBackpressured().maxPendingReviews
      for (let i = 0; i < maxPending; i += 1) {
        await service.createItem({ title: `Pending review ${i}`, status: 'review', skipDedup: true })
      }
      assert.equal(service.getKernel().isReviewBackpressured().backpressured, true)
      const wBlockedByBp = (
        await service.createItem({
          title: 'Auto task during backpressure',
          status: 'ready',
          autonomy: 'auto',
          skipDedup: true,
        })
      ).body.work
      const bpDispatched = await service.getReactor().runAutopilotTick()
      assert.deepEqual(bpDispatched, [])
      assert.equal(service.getItem(wBlockedByBp.id).work.status, 'ready')

      // 6. Periodic hygiene wakes overdue recurring work from done -> ready
      const recurring = (
        await service.createItem({
          title: 'Weekly dependency audit',
          status: 'done',
          cadence: 'recurring',
          cadenceState: {
            intervalMs: 3_600_000,
            nextDueAt: '2026-12-27T01:00:00.000Z',
          },
          skipDedup: true,
        })
      ).body.work
      stepClock.advanceMs(2 * 3_600_000)
      const hygieneReport = await service.getReactor().runHygieneHeartbeatNow()
      assert.ok(hygieneReport)
      assert.ok(
        hygieneReport.cadences.reawakenedWorks.some((w) => w.id === recurring.id),
        'periodic hygiene must wake overdue recurring work',
      )
      assert.equal(service.getItem(recurring.id).work.status, 'ready')

      // 7. Manual reawaken action (done -> ready for recurring/decaying)
      await service.performAction({
        workId: recurring.id,
        action: 'transition',
        toStatus: 'done',
      })
      assert.equal(service.getItem(recurring.id).work.status, 'done')
      const reawakenedRes = await service.performAction({
        workId: recurring.id,
        action: 'reawaken',
      })
      assert.equal(reawakenedRes.work.status, 'ready')
    } finally {
      await service.dispose()
      assert.equal(clearedIntervals, 1, 'dispose() must clear periodic hygiene interval')
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
