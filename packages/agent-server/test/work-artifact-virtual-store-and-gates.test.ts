import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  parseMetisArtifactUri,
  type MetisSessionArtifact,
  type WorkActionResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  validateDeliverableCompliance,
  validateMarkdownMermaidBlocks,
  validateMermaidSource,
} from '../src/artifact-compliance.ts'
import type { HostSystemExecutionTurnInput } from '../src/host-runtime.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { composeMetisPromptStack } from '../src/prompt-stack.ts'
import { BUILTIN_METIS_ROLES, MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import { normalizeDshEventsToMetis } from '../src/host-runtime-events.ts'
import {
  collapseLatestObservedToolProofs,
  crossCheckDeliveryVerificationsAgainstToolProofs,
  extractObservedToolProofsFromSessionEvents,
} from '../src/work-artifact-bridge.ts'
import { createWorkFetchHandler, MetisWorkService } from '../src/work-http.ts'
import {
  extractStructuredProofs,
  runDeterministicReviewPreGate,
  runDeterministicShapingPreGate,
} from '../src/work-reactor.ts'
import {
  compileSessionWorkContext,
  formatExecutionContextEnvelope,
} from '@metis/work-core'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@metis.local'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Metis Test'], { cwd: dir, stdio: 'pipe' })
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'pipe' })
}

function makeAdvancingClock(startIso = '2026-12-29T01:00:00.000Z'): {
  nowMs: () => number
  nowIso: () => string
} {
  let cursor = Date.parse(startIso)
  return {
    nowMs: () => {
      cursor += 1_000
      return cursor
    },
    nowIso: () => {
      cursor += 1_000
      return new Date(cursor).toISOString()
    },
  }
}

async function postJson<T>(
  handler: (req: Request) => Promise<Response>,
  path: string,
  body: unknown,
): Promise<{ readonly status: number; readonly body: T }> {
  const res = await handler(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, body: (await res.json()) as T }
}

describe('METIS_HOME Virtual Artifact Warehouse, T=0 pele Compliance Gate & T=1 Pre-Gate', () => {
  it('T=0 pele compiler validates valid Mermaid, rejects <br> HTML tags and syntax errors with exact lines, and ignores nested fences', async () => {
    const ok = await validateMermaidSource(
      'flowchart TB\n  A["Line 1\\nLine 2"] --> B["Clean (Quoted)"]',
      { field: 'l2.mermaidDiagram' },
    )
    assert.deepEqual(ok, [])

    const htmlBr = await validateMermaidSource('flowchart TB\n  A[Line 1<br/>Line 2] --> B', {
      field: 'l2.mermaidDiagram',
    })
    assert.ok(htmlBr.some((v) => v.code === 'MERMAID_HTML_TAG' && v.line === 2))
    assert.ok(htmlBr.some((v) => v.hint?.includes('\\n')))

    const brokenSyntax = await validateMermaidSource('flowchart TB\n  A --> B[foo (bar)]', {
      field: 'l2.mermaidDiagram',
    })
    assert.ok(brokenSyntax.some((v) => v.code === 'MERMAID_COMPILE_ERROR' && v.line === 2))

    const unsupported = await validateMermaidSource('notARealDiagram\n  A -> B', {
      field: 'l2.mermaidDiagram',
    })
    assert.ok(unsupported.some((v) => v.code === 'MERMAID_COMPILE_ERROR'))

    // Markdown with nested example inside ````markdown (ignored) and real broken mermaid at line 9
    const md = [
      '# Spec',
      '````markdown',
      '```mermaid',
      'broken (ignored inside outer fence)',
      '```',
      '````',
      '',
      '```mermaid',
      'flowchart LR',
      '  X --> Y[bad (label)]',
      '```',
    ].join('\n')
    const mdErrs = await validateMarkdownMermaidBlocks(md, { field: 'content' })
    assert.equal(mdErrs.length, 1)
    assert.equal(mdErrs[0]?.code, 'MERMAID_COMPILE_ERROR')
    assert.equal(mdErrs[0]?.line, 10)
  })

  it('Prompt stack injects compact zero-host-path <ARTIFACT_PROTOCOL> (<= 360 B) and omits it for sidecar', () => {
    const planner = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
    const stacked = composeMetisPromptStack({
      role: planner,
      availableRoles: BUILTIN_METIS_ROLES,
    })
    const boundarySection = stacked.sections.find((s) => s.id === 'metis-runtime-boundaries')!
    const match = /<ARTIFACT_PROTOCOL>[\s\S]*?<\/ARTIFACT_PROTOCOL>/.exec(boundarySection.content)
    assert.ok(match, 'expected <ARTIFACT_PROTOCOL> block')
    const blockBytes = Buffer.byteLength(match[0], 'utf8')
    assert.ok(blockBytes <= 360, `expected <ARTIFACT_PROTOCOL> <= 360 B, got ${blockBytes} B`)
    assert.equal(match[0].includes('/home/'), false)
    assert.equal(match[0].includes('~/.metis'), false)
    assert.ok(match[0].includes('metis://'))
    assert.ok(match[0].includes('.metis/**'))

    const sidecarStacked = composeMetisPromptStack({
      role: planner,
      origin: 'sidecar',
    })
    const sidecarText = sidecarStacked.sections.map((s) => s.content).join('\n')
    assert.equal(sidecarText.includes('<ARTIFACT_PROTOCOL>'), false)
  })

  it('Standalone unbound report_artifact writes directly to METIS_HOME without cold-creating ledger.sqlite and blocks non-compliant payloads with 0 writes', async (t) => {
    const root = makeTempDir('metis-virtual-standalone-')
    t.after(() => safeRemoveTree(root))

    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    mkdirSync(workspace, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const emittedUpdates: Array<{ sessionId: string; count: number }> = []
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      fileArtifactStore,
      hostRuntime: {
        emitArtifactUpdate: (sid: string, arts: readonly MetisSessionArtifact[]) => {
          emittedUpdates.push({ sessionId: sid, count: arts.length })
        },
      } as never,
    })
    t.after(() => service.dispose())

    policyRegistry.bindSessionRole('sess-standalone-1', { roleId: 'planner', cwd: workspace })

    // 1. Non-compliant Mermaid (<br> tag) rejected at T=0 with 0 disk writes and 0 SQLite creation
    const badMermaidRes = await service.callTool(
      { sessionId: 'sess-standalone-1', cwd: workspace },
      'work_signal',
      {
        op: 'report_artifact',
        artifactKind: 'spec',
        path: 'specs/bad-diagram.md',
        title: 'Bad Diagram',
        content: '# Spec\n```mermaid\nflowchart TB\n  A[One<br>Two] --> B\n```\n',
      },
    )
    assert.equal(badMermaidRes.isError, true)
    assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)
    assert.equal((await fileArtifactStore.listArtifacts('sess-standalone-1')).length, 0)

    // 2. Forbidden .metis/plans path rejected at T=0
    const badPathRes = await service.callTool(
      { sessionId: 'sess-standalone-1', cwd: workspace },
      'work_signal',
      {
        op: 'report_artifact',
        artifactKind: 'spec',
        path: '.metis/plans/leak.md',
        title: 'Leak',
        content: '# Clean body',
      },
    )
    assert.equal(badPathRes.isError, true)
    assert.equal((badPathRes.result as { code?: string }).code, 'ERR_WORKSPACE_PATH_ESCAPE')
    assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)

    // 3. Host $METIS_HOME real path leak rejected at T=0
    const hostLeakRes = await service.callTool(
      { sessionId: 'sess-standalone-1', cwd: workspace },
      'work_signal',
      {
        op: 'report_artifact',
        artifactKind: 'note',
        path: 'notes/leak.md',
        content: `Do not leak ${metisHome}/work/artifacts here`,
      },
    )
    assert.equal(hostLeakRes.isError, true)

    // 4. Compliant standalone report_artifact succeeds, creates NO ledger.sqlite, notifies UI
    const okRes = await service.callTool(
      { sessionId: 'sess-standalone-1', cwd: workspace },
      'work_signal',
      {
        op: 'report_artifact',
        artifactKind: 'spec',
        path: 'specs/virtual-warehouse.md',
        title: 'Virtual Warehouse Spec',
        summary: 'Clean standalone spec',
        content: '# Spec\n\n```mermaid\nflowchart TB\n  A["Clean\\nNode"] --> B["Done"]\n```\n',
      },
    )
    assert.equal(okRes.isError, false)
    const okPayload = okRes.result as {
      ok: boolean
      mode: string
      uri: string
      sessionArtifactId: string
      slot: string
    }
    assert.equal(okPayload.mode, 'session_artifact')
    assert.equal(okPayload.uri, 'metis://session/artifacts/specs/virtual-warehouse.md')
    assert.equal(okPayload.slot, 'specs/virtual-warehouse.md')
    assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)
    assert.equal(emittedUpdates.length, 1)
    assert.equal(emittedUpdates[0]?.count, 1)

    // 5. Promote standalone session artifact to workspace docs/ via HTTP action (still zero SQLite!)
    const handler = createWorkFetchHandler(service)
    const promoted = await postJson<WorkActionResponse>(handler, METIS_WORK_ROUTES.action, {
      action: 'promote_artifact',
      sessionId: 'sess-standalone-1',
      sessionArtifactId: okPayload.sessionArtifactId,
      targetPath: 'docs/plans/virtual-warehouse.md',
    })
    assert.equal(promoted.status, 200)
    assert.equal(promoted.body.promotedArtifact?.targetPath, 'docs/plans/virtual-warehouse.md')
    assert.ok(readFileSync(join(workspace, 'docs/plans/virtual-warehouse.md'), 'utf8').includes('Clean\\nNode'))
    assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)

    // 6. Conflict 409 without overwrite=true, succeeds with overwrite=true
    const conflict = await postJson<{ ok: false; code: string }>(handler, METIS_WORK_ROUTES.action, {
      action: 'promote_artifact',
      sessionId: 'sess-standalone-1',
      sessionArtifactId: okPayload.sessionArtifactId,
      targetPath: 'docs/plans/virtual-warehouse.md',
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.body.code, 'ERR_CONFLICT')

    const overwritten = await postJson<WorkActionResponse>(handler, METIS_WORK_ROUTES.action, {
      action: 'promote_artifact',
      sessionId: 'sess-standalone-1',
      sessionArtifactId: okPayload.sessionArtifactId,
      targetPath: 'docs/plans/virtual-warehouse.md',
      overwrite: true,
    })
    assert.equal(overwritten.status, 200)

    // 7. Reject hostile promote targetPaths (.metis/**, ../, .env, symlink)
    const outsideDir = join(root, 'outside')
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(workspace, 'docs/escape-dir'))
    for (const hostile of [
      '.metis/plans/evil.md',
      '../outside/evil.md',
      '.env.local',
      '.git/hooks/pre-commit',
      'docs/escape-dir/evil.md',
    ]) {
      const denied = await postJson<{ ok: false; code: string }>(handler, METIS_WORK_ROUTES.action, {
        action: 'promote_artifact',
        sessionId: 'sess-standalone-1',
        sessionArtifactId: okPayload.sessionArtifactId,
        targetPath: hostile,
        overwrite: true,
      })
      assert.ok(denied.status >= 400 && denied.status < 500, `hostile targetPath "${hostile}" must fail`)
    }
  })

  it('Bound Work report_artifact dual-writes Work CAS + session store with zero duplicates, enforces T=0 gate, and promotes with audit event', async (t) => {
    const root = makeTempDir('metis-virtual-bound-')
    t.after(() => safeRemoveTree(root))

    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      fileArtifactStore,
    })
    t.after(() => service.dispose())

    const created = await service.createItem({
      title: 'Bound Spec Dual Write',
      status: 'shaping',
      sizingTier: 'milestone',
      cwd: workspace,
    })
    const workId = created.body.work.id
    policyRegistry.bindSessionRole('sess-bound-planner', { roleId: 'planner', workId, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: 'sess-bound-planner', workId, mode: 'direct' })

    // 1. T=0 rejects unclosed fence, bad GFM table, missing l2 on non-atomic spec -> 0 artifacts persisted
    const badRes = await service.callTool(
      { sessionId: 'sess-bound-planner', cwd: workspace },
      'work_signal',
      {
        op: 'report_artifact',
        workId,
        artifactKind: 'spec',
        path: 'specs/broken.md',
        title: 'Broken Spec',
        content: '| A | B |\n| --- | --- | --- |\n```ts\nconst x = 1',
      },
    )
    assert.equal(badRes.isError, true)
    assert.equal(service.getItem(workId).artifacts.length, 0)

    // 2. Compliant spec_brief_v2 dual-writes Work CAS + MetisFileArtifactStore with ZERO duplicate Work artifact rows
    const specContent = [
      '# §1 核心不变量',
      '| ID | Rule |',
      '| :--- | :--- |',
      '| I-1 | Zero workspace .metis writes |',
      '',
      '```mermaid',
      'flowchart LR',
      '  A["Planner"] --> B["Work CAS"]',
      '```',
    ].join('\n')
    const okRes = await service.callTool(
      { sessionId: 'sess-bound-planner', cwd: workspace },
      'work_signal',
      {
        op: 'report_artifact',
        workId,
        artifactKind: 'spec',
        path: 'specs/dual-write.md',
        title: 'Dual Write Spec',
        summary: 'Complete spec v2',
        content: specContent,
        l2: {
          envelopeKind: 'spec_brief_v2',
          goal: 'Verify dual-write dedup and promotion',
          sizingTier: 'milestone',
          affectedModules: ['packages/agent-server'],
          mermaidDiagram: 'flowchart LR\n  A["Planner"] --> B["CAS"]',
          keyDecisions: [{ topic: 'Storage', decision: 'METIS_HOME', tradeoff: 'Explicit promote' }],
          invariants: ['I-1 zero .metis writes'],
          slices: [{ id: 'S1', title: 'Core', paths: ['packages/agent-server/src/work-http.ts'], intent: 'Implement' }],
        },
      },
    )
    assert.equal(okRes.isError, false)
    const okPayload = okRes.result as { uri: string; artifact: { id: string; sourceRef: string } }
    const parsedUri = parseMetisArtifactUri(okPayload.uri)
    assert.deepEqual(parsedUri, {
      kind: 'work_artifact',
      workId,
      artifactId: okPayload.artifact.id,
    })
    assert.equal(okPayload.artifact.sourceRef, okPayload.uri)

    // Exactly ONE Work artifact row (no duplicate created by WorkArtifactBridge.onArtifactSaved!)
    const workArtifacts = service.getItem(workId).artifacts
    assert.equal(workArtifacts.length, 1)
    // AND mirrored into session store so ArtifactsPane displays it!
    const sessionArtifacts = await fileArtifactStore.listArtifacts('sess-bound-planner')
    assert.equal(sessionArtifacts.length, 1)
    assert.equal(sessionArtifacts[0]?.relativePath, 'specs/dual-write.md')

    // 3. Promote bound Work CAS artifact into docs/ and verify audit event
    const promoteRes = await service.performAction({
      workId,
      action: 'promote_artifact',
      artifactId: okPayload.artifact.id as never,
      targetPath: 'docs/plans/dual-write.md',
    })
    assert.equal(promoteRes.promotedArtifact?.targetPath, 'docs/plans/dual-write.md')
    assert.equal(readFileSync(join(workspace, 'docs/plans/dual-write.md'), 'utf8'), specContent)
    const events = service.getItem(workId).events
    assert.ok(events.some((ev) => ev.type === 'work.artifact_promoted'))
  })

  it('T=1 0-Token runDeterministicShapingPreGate enforces non-atomic shaping completeness, exempts atomic, and triggers bounded <= 1 self-heal + conversational Mermaid repair', async (t) => {
    const root = makeTempDir('metis-shaping-pregate-')
    t.after(() => safeRemoveTree(root))

    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const sessionEventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const sentSystemTurns: Array<{ sessionId: string; input: HostSystemExecutionTurnInput }> = []
    let fakeSessionEvents: Array<Record<string, unknown>> = []

    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      sessionEventBus,
      hostRuntime: {
        getSessionEvents: async () => ({ events: fakeSessionEvents, nextSeq: fakeSessionEvents.length }),
        sendSystemExecutionTurn: async (sid: string, input: HostSystemExecutionTurnInput) => {
          sentSystemTurns.push({ sessionId: sid, input })
          return { ok: true }
        },
      } as never,
    })
    t.after(() => service.dispose())

    // 1. Pure unit check: atomic work passes without spec/mermaid/slices; milestone fails
    const kernel = service.getKernel()
    const atomicWork = (
      await kernel.createWork({
        title: 'Fix typo in protocol comment',
        status: 'shaping',
        sizingTier: 'atomic',
        acceptance: ['Typo corrected cleanly'],
      })
    ).work
    assert.equal(runDeterministicShapingPreGate(atomicWork, []).ok, true)

    const milestoneWork = (
      await kernel.createWork({
        title: 'Complex Feature Architecture Overhaul',
        status: 'shaping',
        sizingTier: 'milestone',
      })
    ).work
    const milestoneGate = runDeterministicShapingPreGate(milestoneWork, [])
    assert.equal(milestoneGate.ok, false)
    assert.ok(milestoneGate.violations.some((v) => v.includes('Missing fresh spec artifact')))
    assert.ok(milestoneGate.violations.some((v) => v.includes('acceptance criteria')))

    // 2. Live reactor test: shaping stage_ready missing spec triggers bounded 1 shaping_contract_nudge, 2nd attempt stops in needs_input
    const sid = 'sess-shaping-gate-1'
    policyRegistry.bindSessionRole(sid, { roleId: 'planner', workId: milestoneWork.id, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: sid, workId: milestoneWork.id, mode: 'direct' })

    const run1 = kernel.startRun({
      workId: milestoneWork.id,
      kind: 'execute',
      executorId: `session:${sid}`,
      status: 'running',
      stage: 'shaping',
    })
    await service.callTool({ sessionId: sid, cwd: workspace }, 'work_signal', {
      op: 'stage_ready',
      workId: milestoneWork.id,
      targetStage: 'ready',
      summary: 'Trying to skip spec',
    })
    fakeSessionEvents = [{ seq: 1, kind: 'assistant_message', text: 'Done shaping!' }]
    await (
      service.getReactor() as unknown as {
        handleSessionIdle: (
          k: typeof kernel,
          w: typeof milestoneWork,
          s: string,
          r: string | null,
          ar: typeof run1 | null,
        ) => Promise<void>
      }
    ).handleSessionIdle(kernel, kernel.requireWork(milestoneWork.id), sid, 'planner', run1)

    // Still in shaping, nudged ONCE with shaping_contract_nudge
    assert.equal(kernel.requireWork(milestoneWork.id).status, 'shaping')
    assert.equal(sentSystemTurns.length, 1)
    assert.equal(sentSystemTurns[0]?.input.kind, 'shaping_contract_nudge')
    assert.ok((sentSystemTurns[0]?.input.shapingViolations?.length ?? 0) >= 1)

    // Second attempt still missing spec -> does NOT send another nudge; pauses as needs_input
    await service.callTool({ sessionId: sid, cwd: workspace }, 'work_signal', {
      op: 'stage_ready',
      workId: milestoneWork.id,
      targetStage: 'ready',
      summary: 'Still missing spec',
    })
    fakeSessionEvents = [
      ...fakeSessionEvents,
      { seq: 2, kind: 'assistant_message', text: 'Tried again without spec' },
    ]
    await (
      service.getReactor() as unknown as {
        handleSessionIdle: (
          k: typeof kernel,
          w: typeof milestoneWork,
          s: string,
          r: string | null,
          ar: typeof run1 | null,
        ) => Promise<void>
      }
    ).handleSessionIdle(kernel, kernel.requireWork(milestoneWork.id), sid, 'planner', run1)

    assert.equal(kernel.requireWork(milestoneWork.id).status, 'shaping')
    assert.equal(sentSystemTurns.length, 1, 'must NEVER exceed 1 shaping pre-gate self-heal turn')
    assert.equal(service.getItem(milestoneWork.id).work.liveExecution?.state, 'needs_input')

    // 3. Conversational shaping turn with broken Mermaid triggers bounded <= 1 repair nudge
    const convWork = (
      await kernel.createWork({
        title: 'Beat 1 Architecture Diagram Validation Test',
        status: 'shaping',
      })
    ).work
    const sidConv = 'sess-shaping-mermaid-1'
    policyRegistry.bindSessionRole(sidConv, { roleId: 'planner', workId: convWork.id, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: sidConv, workId: convWork.id, mode: 'direct' })
    const runConv = kernel.startRun({
      workId: convWork.id,
      kind: 'execute',
      executorId: `session:${sidConv}`,
      status: 'running',
      stage: 'shaping',
    })
    fakeSessionEvents = [
      {
        seq: 1,
        kind: 'assistant_message',
        text: 'Here is the plan:\n```mermaid\nflowchart TB\n  A[One<br>Two] --> B\n```',
      },
    ]
    await (
      service.getReactor() as unknown as {
        handleSessionIdle: (
          k: typeof kernel,
          w: typeof convWork,
          s: string,
          r: string | null,
          ar: typeof runConv | null,
        ) => Promise<void>
      }
    ).handleSessionIdle(kernel, kernel.requireWork(convWork.id), sidConv, 'planner', runConv)

    assert.equal(sentSystemTurns.length, 2)
    assert.equal(sentSystemTurns[1]?.input.kind, 'shaping_contract_nudge')
    assert.equal(kernel.requireWork(convWork.id).traits.shapingMermaidFixCount, 1)
  })

  it('Anti-forgery crossCheckDeliveryVerificationsAgainstToolProofs flags unverified claims and escalates Algedonic alerts', () => {
    const res = crossCheckDeliveryVerificationsAgainstToolProofs(
      [
        { command: 'pnpm --filter @metis/protocol test', passed: true, summary: '131 passed' },
        { command: 'pnpm run ci', passed: true, summary: 'claimed green without running' },
        { command: 'pnpm run lint', passed: true, summary: 'claimed green despite failure' },
      ],
      [
        { label: 'pnpm --filter @metis/protocol test', status: 'passed', summary: 'exit 0' },
        { label: 'pnpm run lint', status: 'failed', summary: 'exit 1' },
      ],
    )
    assert.equal(res.unverifiedCount, 2)
    assert.equal(res.verifications[0]?.unverifiedClaim, false)
    assert.equal(res.verifications[1]?.unverifiedClaim, true)
    assert.equal(res.verifications[2]?.unverifiedClaim, true)
    assert.ok(res.algedonicAlerts.some((a) => a.includes('pnpm run ci')))
    assert.ok(res.algedonicAlerts.some((a) => a.includes('pnpm run lint')))
  })

  it('validateDeliverableCompliance rejects malformed delivery commitDraft and empty changes_requested review findings', async () => {
    const badDelivery = await validateDeliverableCompliance({
      artifactKind: 'proof',
      l2: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Core', intent: 'Update', paths: ['packages/protocol/src/work.ts'] }],
        verifications: [{ command: 'pnpm test', passed: true, summary: 'ok' }],
        commitDraft: { subject: 'feat(work): 中文非法标题.' },
      },
    })
    assert.equal(badDelivery.ok, false)
    assert.ok(badDelivery.violations.some((v) => v.code === 'INVALID_COMMIT_SUBJECT'))

    const badReview = await validateDeliverableCompliance({
      artifactKind: 'review',
      l2: {
        envelopeKind: 'review_brief_v2',
        verdict: 'changes_requested',
        criteriaMatrix: [{ criterion: 'AC-1', status: 'failed' }],
        findings: [],
      },
    })
    assert.equal(badReview.ok, false)
    assert.ok(badReview.violations.some((v) => v.field === 'l2.findings'))
  })

  it('F-1 regression: extractObservedToolProofs parses real MetisToolCallEvent, blocks signal.report_artifact self-certification, prevents substring/|| spoofing, and orders historical proofs chronologically', async (t) => {
    const root = makeTempDir('metis-f1-proofs-')
    t.after(() => safeRemoveTree(root))
    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    // 1. Parse real MetisToolCallEvent (DSH bash + ACP metis-terminal run_command + running->done coalescing + exitCode != 0 on status='done')
    const realEvents = [
      // Running event provides command; terminal done event carries exitCode 0
      {
        kind: 'tool_call',
        callId: 'call_dsh_1',
        name: 'bash',
        toolKind: 'execute',
        status: 'running',
        command: 'CI=1 pnpm run ci && printf "ok" | pnpm run check:commit -- -',
      },
      {
        kind: 'tool_call',
        callId: 'call_dsh_1',
        name: 'bash',
        toolKind: 'execute',
        status: 'done',
        exitCode: 0,
      },
      // ACP metis-terminal run_command failing with exitCode 1 even though MCP tool call status='done'
      {
        kind: 'tool_call',
        callId: 'call_acp_fail',
        name: 'mcp_metis-terminal_8be8f9ee_run_command',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        status: 'done',
        rawInput: { command: 'pnpm run lint' },
        rawOutput:
          'Duration: 2s\n{"taskId":"t1","status":"failed","command":"pnpm run lint","exitCode":1,"output":"err"}',
      },
      // Background non-terminal launch must NOT produce a passing proof
      {
        kind: 'tool_call',
        callId: 'call_acp_bg',
        name: 'mcp_metis-terminal_8be8f9ee_run_command',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        status: 'done',
        rawInput: { command: 'pnpm test' },
        rawOutput: '{"taskId":"t2","status":"running","command":"pnpm test","exitCode":null}',
      },
      // Spoof attempts: `|| true` and `echo "pnpm run verify:ui"`
      {
        kind: 'tool_call',
        callId: 'call_or_true',
        name: 'bash',
        toolKind: 'execute',
        status: 'done',
        command: 'pnpm run verify:contract || true',
        exitCode: 0,
      },
      {
        kind: 'tool_call',
        callId: 'call_echo_spoof',
        name: 'bash',
        toolKind: 'execute',
        status: 'done',
        command: 'echo "pnpm run verify:ui"',
        exitCode: 0,
      },
      // Non-shell metis-work tool must NEVER become a shell verification proof
      {
        kind: 'tool_call',
        callId: 'call_work_sig',
        name: 'mcp_metis-work_ba7d46b4_work_signal',
        mcpServer: 'metis-work',
        mcpTool: 'work_signal',
        status: 'done',
        rawInput: { op: 'report_artifact', artifactKind: 'proof', title: 'pnpm test' },
      },
    ]

    // Forged agent work event trying to self-certify `pnpm test` via signal.report_artifact(kind='proof')
    const forgedWorkEvents = [
      {
        seq: 1,
        id: 'evt_forged_1',
        ts: '2026-12-29T02:00:00.000Z',
        workId: 'wrk_test',
        runId: 'run_test',
        actor: 'mcp:orchestrator',
        type: 'signal.report_artifact',
        payload: {
          kind: 'proof',
          artifactKind: 'proof',
          title: 'pnpm test',
          summary: 'all green trust me',
        },
      },
    ] as never

    const observed = extractStructuredProofs(realEvents, forgedWorkEvents)
    assert.deepEqual(
      observed.map((p) => ({ label: p.label, status: p.status })),
      [
        { label: 'CI=1 pnpm run ci && printf "ok" | pnpm run check:commit -- -', status: 'passed' },
        { label: 'pnpm run lint', status: 'failed' },
        { label: 'pnpm run verify:contract || true', status: 'passed' },
        { label: 'echo "pnpm run verify:ui"', status: 'passed' },
      ],
    )
    assert.deepEqual(extractObservedToolProofsFromSessionEvents(realEvents), observed)

    // 2. Strict && cross-check rejects substring expansion, `|| true`, `echo`, and forged proof signals
    const checked = crossCheckDeliveryVerificationsAgainstToolProofs(
      [
        { command: 'pnpm run ci', passed: true, summary: 'passed inside && chain' },
        { command: 'pnpm run ci && pnpm test', passed: true, summary: 'chained expansion must fail' },
        { command: 'pnpm test', passed: true, summary: 'forged report_artifact must not certify' },
        { command: 'pnpm run lint', passed: true, summary: 'actually exited 1' },
        { command: 'pnpm run verify:contract', passed: true, summary: '|| true must not certify' },
        { command: 'pnpm run verify:ui', passed: true, summary: 'echo must not certify' },
      ],
      observed,
    )
    assert.equal(checked.verifications[0]?.unverifiedClaim, false, 'exact && segment from passing run certifies')
    assert.equal(checked.verifications[1]?.unverifiedClaim, true, 'substring expansion to unrun command must fail')
    assert.equal(checked.verifications[2]?.unverifiedClaim, true, 'forged report_artifact(proof) must not self-certify')
    assert.equal(checked.verifications[3]?.unverifiedClaim, true, 'exitCode=1 on done tool_call must fail')
    assert.equal(checked.verifications[4]?.unverifiedClaim, true, '|| true masked exit 0 must fail')
    assert.equal(checked.verifications[5]?.unverifiedClaim, true, 'echo substring spoof must fail')
    assert.equal(checked.unverifiedCount, 5)

    // 3. Historical stage toolProofs on DESC listArtifacts must order chronologically (older fail -> newer pass = verified!)
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T01:00:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()
    const work = (await kernel.createWork({ title: 'Historical Proof Order Test', status: 'active' })).work
    const run1 = kernel.startRun({ workId: work.id, kind: 'execute', executorId: 'session:s1', status: 'running', stage: 'active' })
    const run2 = kernel.startRun({ workId: work.id, kind: 'execute', executorId: 'session:s1', status: 'running', stage: 'active' })
    const run3 = kernel.startRun({ workId: work.id, kind: 'execute', executorId: 'session:s1', status: 'running', stage: 'active' })

    // Older failed proof artifact (t1)
    kernel.recordArtifact({
      workId: work.id,
      runId: run1.id,
      kind: 'proof',
      title: 'Run 1 failed proof',
      content: 'fail',
      l1Summary: 'fail',
      l2Detail: { testProofs: [{ label: 'pnpm run ci', status: 'failed', summary: 'exit 1' }] },
      stage: 'active',
      actor: 'system:artifact_bridge',
    })
    // Newer passing proof artifact (t2)
    kernel.recordArtifact({
      workId: work.id,
      runId: run2.id,
      kind: 'proof',
      title: 'Run 2 passed proof',
      content: 'pass',
      l1Summary: 'pass',
      l2Detail: { testProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'exit 0' }] },
      stage: 'active',
      actor: 'system:artifact_bridge',
    })
    // Agent delivery brief claiming pnpm run ci passed (t3)
    kernel.recordArtifact({
      workId: work.id,
      runId: run3.id,
      kind: 'proof',
      title: 'Delivery Brief',
      content: 'delivery',
      l1Summary: 'delivery',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Core', intent: 'Update', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: '9/9 passed' }],
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })

    writeFileSync(join(workspace, 'README.md'), '# Updated\n', 'utf8')
    const harvested = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run3.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [],
    })
    assert.ok(harvested.diffArtifact)
    const verifications = harvested.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    const ciClaim = verifications.find((v) => v.command === 'pnpm run ci')
    assert.equal(ciClaim?.unverifiedClaim, false, 'newer passing historical proof must override older failure')
  })

  it('F-2, F-3, F-4, F-5, F-6 regressions: newest DESC spec/delivery selection, pathless dual-write dedup, Beat 1 Mermaid self-heal on needs_input, and [SHAPING_VIOLATIONS] notice parsing', async (t) => {
    const root = makeTempDir('metis-f2-f6-')
    t.after(() => safeRemoveTree(root))
    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const eventBus = new SessionEventBus()
    const sentSystemTurns: Array<{ readonly sessionId: string; readonly input: HostSystemExecutionTurnInput }> = []
    let fakeSessionEvents: readonly unknown[] = []

    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      fileArtifactStore,
      sessionEventBus: eventBus,
      clock: makeAdvancingClock('2026-12-29T01:00:00.000Z'),
      hostRuntime: {
        listSessions: async () => ({ sessions: [] }),
        getSessionSummary: async () => null,
        getSessionEvents: async () => ({ events: fakeSessionEvents }),
        sendSystemExecutionTurn: async (sessionId, input) => {
          sentSystemTurns.push({ sessionId, input })
          return { ok: true }
        },
        emitArtifactUpdate: () => {},
      },
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    // --- F-2: runDeterministicShapingPreGate picks NEWEST spec on DESC listArtifacts ---
    const f2Work = (
      await kernel.createWork({
        title: 'Multi-spec DESC Shaping Recovery',
        status: 'shaping',
        sizingTier: 'milestone',
        acceptance: ['[AC-1] Complete spec passes pre-gate'],
      })
    ).work
    // Older incomplete draft spec (t1)
    kernel.recordArtifact({
      workId: f2Work.id,
      kind: 'spec',
      title: 'Incomplete Draft Spec',
      content: '# Draft',
      l1Summary: 'Draft',
      l2Detail: { note: 'no spec_brief envelope' },
      stage: 'shaping',
      actor: 'mcp:planner',
    })
    // Newer complete spec_brief_v2 (t2) -> listArtifacts returns DESC: [t2, t1]
    kernel.recordArtifact({
      workId: f2Work.id,
      kind: 'spec',
      title: 'Complete Rev 2 Spec',
      content: '# Complete',
      l1Summary: 'Complete Rev 2',
      l2Detail: {
        envelopeKind: 'spec_brief_v2',
        goal: 'Complete recovery',
        affectedModules: ['packages/agent-server'],
        mermaidDiagram: 'flowchart TB\n  A[Start] --> B[Done]',
        keyDecisions: [{ topic: 'Order', decision: 'Pick newest by createdAt' }],
        invariants: ['DESC safe'],
      },
      stage: 'shaping',
      actor: 'mcp:planner',
    })
    const descSpecs = kernel.listArtifacts({ workId: f2Work.id, freshness: 'fresh', limit: 50 })
    assert.equal(descSpecs[0]?.title, 'Complete Rev 2 Spec', 'confirm kernel.listArtifacts is DESC')
    const f2Gate = runDeterministicShapingPreGate(f2Work, descSpecs)
    assert.equal(f2Gate.ok, true, `pre-gate must validate newest spec, got: ${f2Gate.violations.join('; ')}`)

    // --- F-3: Bound report_artifact WITHOUT path stamps metis://work/ and creates ZERO bridge duplicates ---
    const f3Work = (
      await kernel.createWork({
        title: 'Pathless Bound Report Artifact Dedup',
        status: 'shaping',
        acceptance: ['[AC-2] Zero envelope-less duplicate'],
      })
    ).work
    const sidF3 = 'sess-f3-planner'
    policyRegistry.bindSessionRole(sidF3, { roleId: 'planner', workId: f3Work.id, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: sidF3, workId: f3Work.id, mode: 'direct' })

    const pathlessRes = await service.callTool({ sessionId: sidF3, roleId: 'planner' }, 'work_signal', {
      op: 'report_artifact',
      workId: f3Work.id,
      artifactKind: 'spec',
      title: 'Pathless Spec Brief',
      content: '# Pathless Spec\n\n```mermaid\nflowchart LR\n  A --> B\n```\n',
      l2: {
        envelopeKind: 'spec_brief_v2',
        goal: 'Ensure zero duplicates without path',
        affectedModules: ['packages/work-core'],
        mermaidDiagram: 'flowchart LR\n  A --> B',
        keyDecisions: [{ topic: 'URI', decision: 'Always stamp metis://work/' }],
        invariants: ['Single authoritative CAS record'],
      },
    })
    assert.equal(pathlessRes.isError, false, JSON.stringify(pathlessRes.result))
    const f3Artifacts = service.getItem(f3Work.id).artifacts
    assert.equal(f3Artifacts.length, 1, 'WorkArtifactBridge must NOT create a second envelope-less duplicate')
    assert.ok(f3Artifacts[0]?.sourceRef?.startsWith(`metis://work/${f3Work.id}/artifact/`))
    assert.equal(f3Artifacts[0]?.l2Detail.envelopeKind, 'spec_brief_v2')

    // --- F-4: findLatestAgentDeclaredDeliveryBrief picks NEWEST delivery_brief across rework rounds ---
    const f4Work = (
      await kernel.createWork({ title: 'Multi-Round Delivery Brief Rework', status: 'active' })
    ).work
    const f4Run1 = kernel.startRun({ workId: f4Work.id, kind: 'execute', executorId: 'session:s4', status: 'running', stage: 'active' })
    const f4Run2 = kernel.startRun({ workId: f4Work.id, kind: 'execute', executorId: 'session:s4', status: 'running', stage: 'active' })
    kernel.recordArtifact({
      workId: f4Work.id,
      runId: f4Run1.id,
      kind: 'proof',
      title: 'Delivery Brief Round 1',
      content: 'round 1',
      l1Summary: 'round 1',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'STALE_ROUND_1', intent: 'Old round 1 intent', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm test', passed: true, summary: 'round 1' }],
        commitDraft: { subject: 'feat(work): stale round 1 commit' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })
    kernel.recordArtifact({
      workId: f4Work.id,
      runId: f4Run2.id,
      kind: 'proof',
      title: 'Delivery Brief Round 2',
      content: 'round 2',
      l1Summary: 'round 2',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'FRESH_ROUND_2', intent: 'Fresh round 2 intent', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: 'round 2' }],
        commitDraft: { subject: 'feat(work): fresh round 2 commit' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })
    writeFileSync(join(workspace, 'README.md'), '# Round 2 Change\n', 'utf8')
    const f4Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: f4Work.id,
      runId: f4Run2.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'exit 0' }],
    })
    assert.ok(f4Harvest.diffArtifact)
    const f4Commit = f4Harvest.diffArtifact!.l2Detail.commitDraft as { subject?: string } | undefined
    assert.equal(f4Commit?.subject, 'feat(work): fresh round 2 commit', 'must merge Round 2 newest brief, not Round 1')

    // --- F-5: Beat 1 conversational Mermaid self-heal runs BEFORE needs_input/QUESTION_CUE_RE and uses mermaid_repair mode ---
    const f5Work = (
      await kernel.createWork({
        title: 'Beat 1 Needs Input Mermaid Self-Heal',
        status: 'shaping',
        acceptance: ['[AC-4] Beat 1 diagram self-heals without premature stage_ready'],
      })
    ).work
    const sidF5 = 'sess-f5-planner'
    policyRegistry.bindSessionRole(sidF5, { roleId: 'planner', workId: f5Work.id, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: sidF5, workId: f5Work.id, mode: 'direct' })
    const f5Run = kernel.startRun({
      workId: f5Work.id,
      kind: 'execute',
      executorId: `session:${sidF5}`,
      status: 'running',
      stage: 'shaping',
    })
    // Planner emits Beat 1 needs_input AND asks a confirmation question alongside a broken Mermaid block
    kernel.appendEvent({
      workId: f5Work.id,
      runId: f5Run.id,
      actor: 'mcp:planner',
      type: 'signal.needs_input',
      payload: { summary: '请确认方向 A 还是方向 B？' },
    })
    fakeSessionEvents = [
      {
        seq: 1,
        kind: 'assistant_message',
        text: '请确认以下方案架构？\n```mermaid\nflowchart TB\n  A[One<br>Two] --> B\n```',
      },
    ]
    await (
      service.getReactor() as unknown as {
        handleSessionIdle: (
          k: typeof kernel,
          w: typeof f5Work,
          s: string,
          r: string | null,
          ar: typeof f5Run | null,
        ) => Promise<void>
      }
    ).handleSessionIdle(kernel, kernel.requireWork(f5Work.id), sidF5, 'planner', f5Run)

    assert.equal(sentSystemTurns.length, 1, 'Beat 1 broken Mermaid must trigger self-heal even when needs_input & QUESTION_CUE_RE are present')
    assert.equal(sentSystemTurns[0]?.input.kind, 'shaping_contract_nudge')
    assert.equal(sentSystemTurns[0]?.input.shapingNudgeMode, 'mermaid_repair')
    assert.equal(kernel.requireWork(f5Work.id).traits.shapingMermaidFixCount, 1)

    // 2nd broken attempt must NOT loop infinitely; falls through to needs_input cleanly
    kernel.appendEvent({
      workId: f5Work.id,
      runId: f5Run.id,
      actor: 'mcp:planner',
      type: 'signal.needs_input',
      payload: { summary: '仍需确认方向？' },
    })
    fakeSessionEvents = [
      {
        seq: 2,
        kind: 'assistant_message',
        text: '请再次确认？\n```mermaid\nflowchart TB\n  A[Still<br>Broken] --> B\n```',
      },
    ]
    await (
      service.getReactor() as unknown as {
        handleSessionIdle: (
          k: typeof kernel,
          w: typeof f5Work,
          s: string,
          r: string | null,
          ar: typeof f5Run | null,
        ) => Promise<void>
      }
    ).handleSessionIdle(kernel, kernel.requireWork(f5Work.id), sidF5, 'planner', f5Run)
    assert.equal(sentSystemTurns.length, 1, 'Beat 1 Mermaid self-heal must stay bounded <= 1')
    assert.equal(service.getItem(f5Work.id).work.liveExecution?.state, 'needs_input')

    // --- F-6: shaping_contract_nudge timeline notice extracts `* ` under [SHAPING_VIOLATIONS], NOT `- [pending] [AC-1]` ---
    const compiledNudge = compileSessionWorkContext(kernel.repo, f5Work.id, {
      roleId: 'planner',
      archetype: 'planner',
      kind: 'shaping_contract_nudge',
      shapingViolations: ['Spec l2.mermaidDiagram is missing'],
    })
    const wireEnvelope = formatExecutionContextEnvelope({
      kind: 'shaping_contract_nudge',
      workId: f5Work.id,
      stage: compiledNudge.stage,
      revision: compiledNudge.revision,
      role: 'planner',
      body: compiledNudge.text,
    })
    const normalizedEvents = normalizeDshEventsToMetis('sess-f6-notice', [
      {
        seq: 1,
        timestampMs: 1000,
        type: 'user/message',
        data: { message: { content: `<system-reminder>\n${wireEnvelope}\n</system-reminder>` } },
      },
    ])
    const noticeEv = normalizedEvents.find((ev) => ev.kind === 'system_notice')
    assert.ok(noticeEv && noticeEv.kind === 'system_notice', 'shaping_contract_nudge must normalize into system_notice')
    assert.ok(
      noticeEv.detail.includes('Spec l2.mermaidDiagram is missing'),
      `notice must display the [SHAPING_VIOLATIONS] item, got: ${noticeEv.detail}`,
    )
    assert.equal(
      noticeEv.detail.includes('[AC-4]'),
      false,
      `notice must NOT accidentally extract [ACCEPTANCE_AND_OUTPUTS] '- ' bullet, got: ${noticeEv.detail}`,
    )
  })

  it('F-10 regression: extractObservedToolProofs handles truncated metis-terminal/task_output, commandByTaskId fallback, and wrapper-only rawOutput objects', () => {
    // 1. Truncated task_output with Duration header + \n...[truncated] AND command present in partial JSON
    const directTruncatedEvents = [
      {
        kind: 'tool_call',
        callId: 'call_to_1',
        name: 'mcp_metis-terminal_8be8f9ee_task_output',
        mcpServer: 'metis-terminal',
        mcpTool: 'task_output',
        status: 'done',
        rawInput: { task_id: 't_direct_1' },
        rawOutput:
          'Duration: 2m45s\n{"taskId":"t_direct_1","status":"completed","command":"pnpm run ci","exitCode":0,"output":"very long output...\n...[truncated]',
      },
    ]
    const directProofs = extractObservedToolProofsFromSessionEvents(directTruncatedEvents)
    assert.deepEqual(
      directProofs.map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm run ci', status: 'passed' }],
    )

    // 2. Cross-turn background run_command (status='running') -> truncated task_output omitting `command`
    const sharedTaskCommands = new Map<string, string>()
    const turn1LaunchProofs = extractObservedToolProofsFromSessionEvents(
      [
        {
          kind: 'tool_call',
          callId: 'call_bg_launch',
          name: 'mcp_metis-terminal_8be8f9ee_run_command',
          mcpServer: 'metis-terminal',
          mcpTool: 'run_command',
          status: 'done',
          rawInput: { command: 'pnpm run ci', background: true },
          rawOutput: '{"taskId":"t_bg_ci","status":"running","exitCode":null}',
        },
      ],
      { commandByTaskId: sharedTaskCommands },
    )
    assert.equal(turn1LaunchProofs.length, 0, 'running background launch must not emit premature proof')
    assert.equal(sharedTaskCommands.get('t_bg_ci'), 'pnpm run ci')

    const turn2PollProofs = extractObservedToolProofsFromSessionEvents(
      [
        {
          kind: 'tool_call',
          callId: 'call_bg_poll',
          name: 'mcp_metis-terminal_8be8f9ee_task_output',
          mcpServer: 'metis-terminal',
          mcpTool: 'task_output',
          status: 'done',
          rawInput: { task_id: 't_bg_ci' },
          rawOutput:
            'Duration: 2m40s\n{"taskId":"t_bg_ci","status":"completed","exitCode":0,"output":"Total: 9/9 passed\n...[truncated]',
        },
      ],
      { commandByTaskId: sharedTaskCommands },
    )
    assert.deepEqual(
      turn2PollProofs.map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm run ci', status: 'passed' }],
    )

    // 3. Wrapper-only rawOutput objects (`{ output: '...' }`, `{ result: '...', isError: true }`) without viewPayload
    const wrappedFailEvents = [
      {
        kind: 'tool_call',
        callId: 'call_wrap_fail_1',
        name: 'mcp_metis-terminal_8be8f9ee_run_command',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        status: 'done',
        rawInput: { command: 'pnpm run lint' },
        rawOutput: {
          output: '{"taskId":"t_w1","status":"failed","command":"pnpm run lint","exitCode":1}',
        },
      },
      {
        kind: 'tool_call',
        callId: 'call_wrap_fail_2',
        name: 'mcp_metis-terminal_8be8f9ee_run_command',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        status: 'done',
        rawInput: { command: 'pnpm test' },
        rawOutput: {
          result: '{"taskId":"t_w2","status":"failed","exitCode":2,"output":"1 fail\n...[truncated]',
          isError: true,
        },
      },
    ]
    const wrappedProofs = extractObservedToolProofsFromSessionEvents(wrappedFailEvents)
    assert.deepEqual(
      wrappedProofs.map((p) => ({ label: p.label, status: p.status })),
      [
        { label: 'pnpm run lint', status: 'failed' },
        { label: 'pnpm test', status: 'failed' },
      ],
    )
  })

  it('F-9 regression: multi-turn active runs preserve Turn 1 observed toolProofs across observe idle, missing_outputs_nudge, and cross-turn background task_output', async (t) => {
    const root = makeTempDir('metis-f9-multiturn-')
    t.after(() => safeRemoveTree(root))
    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const eventBus = new SessionEventBus()
    const sentSystemTurns: Array<{ readonly sessionId: string; readonly input: HostSystemExecutionTurnInput }> = []
    const sessionEventsBySid = new Map<string, readonly unknown[]>()

    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      fileArtifactStore,
      sessionEventBus: eventBus,
      clock: makeAdvancingClock('2026-12-29T02:00:00.000Z'),
      hostRuntime: {
        listSessions: async () => ({ sessions: [] }),
        getSessionSummary: async () => null,
        getSessionEvents: async (query: { readonly sessionId: string; readonly sinceSeq?: number }) => {
          const all = sessionEventsBySid.get(query.sessionId) ?? []
          const filtered =
            typeof query.sinceSeq === 'number'
              ? all.filter((ev) => {
                  const rec = ev as { seq?: number }
                  return typeof rec.seq === 'number' && rec.seq > query.sinceSeq!
                })
              : all
          return { events: filtered }
        },
        sendSystemExecutionTurn: async (sessionId, input) => {
          sentSystemTurns.push({ sessionId, input })
          return { ok: true }
        },
        emitArtifactUpdate: () => {},
      },
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()
    const reactorInternal = service.getReactor() as unknown as {
      handleSessionIdle: (
        k: typeof kernel,
        w: ReturnType<typeof kernel.requireWork>,
        s: string,
        r: string | null,
        ar: ReturnType<typeof kernel.startRun> | null,
      ) => Promise<void>
    }

    // --- Scenario A: Default `observe` multi-turn active execution ---
    const obsWork = (
      await kernel.createWork({
        title: 'Observe Multi-Turn CI Verification',
        status: 'active',
        autonomy: 'observe',
        acceptance: ['[AC-4] Turn 1 CI proof survives into Turn 2 delivery_brief cross-check'],
      })
    ).work
    const mount = (
      await kernel.mountWorkspace(obsWork.id, { rootPath: workspace, driver: 'git', actor: 'human' })
    ).mount
    const sidObs = 'sess-f9-observe'
    policyRegistry.bindSessionRole(sidObs, { roleId: 'orchestrator', workId: obsWork.id, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: sidObs, workId: obsWork.id, mode: 'direct' })
    const obsLease = kernel.createLease({
      workId: obsWork.id,
      mountId: mount.id,
      isolationKind: 'none',
      access: 'read_write',
      checkoutPath: workspace,
      actor: 'human',
    })
    const obsRun = kernel.startRun({
      workId: obsWork.id,
      kind: 'execute',
      executorId: `session:${sidObs}`,
      leaseId: obsLease.id,
      status: 'running',
      stage: 'active',
    })

    // Turn 1: edits README.md and runs `pnpm run ci` (exit 0), does NOT call stage_ready yet
    writeFileSync(join(workspace, 'README.md'), '# Observe Turn 1 Edit\n', 'utf8')
    const turn1ObsEvents = [
      {
        seq: 1,
        kind: 'tool_call',
        callId: 'c_obs_edit',
        name: 'edit_file',
        toolKind: 'edit',
        status: 'done',
        rawInput: { Path: join(workspace, 'README.md') },
      },
      {
        seq: 2,
        kind: 'tool_call',
        callId: 'c_obs_ci',
        name: 'mcp_metis-terminal_8be8f9ee_run_command',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        status: 'done',
        rawInput: { command: 'pnpm run ci' },
        rawOutput: '{"taskId":"t_obs_ci","status":"completed","command":"pnpm run ci","exitCode":0}',
      },
      { seq: 3, kind: 'assistant_message', text: 'CI passed on Turn 1; preparing delivery brief next.' },
    ]
    sessionEventsBySid.set(sidObs, turn1ObsEvents)
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(obsWork.id), sidObs, 'orchestrator', obsRun)
    assert.equal(kernel.requireWork(obsWork.id).status, 'active', 'observe Turn 1 without stage_ready must stay active')
    const persistedTurn1Proofs = kernel.getLease(obsLease.id)?.metadata.observedToolProofs as
      | Array<{ label: string; status: string }>
      | undefined
    assert.deepEqual(
      persistedTurn1Proofs?.map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm run ci', status: 'passed' }],
      'Turn 1 observed toolProofs must also be persisted onto activeLease metadata for restart durability',
    )

    // Turn 2: submits delivery_brief_v2 + stage_ready(review) with ZERO shell calls on Turn 2
    const obsRun2 = kernel.startRun({
      workId: obsWork.id,
      kind: 'execute',
      executorId: `session:${sidObs}`,
      leaseId: obsLease.id,
      status: 'running',
      stage: 'active',
    })
    const reportObs = await service.callTool({ sessionId: sidObs, roleId: 'orchestrator' }, 'work_signal', {
      op: 'report_artifact',
      workId: obsWork.id,
      artifactKind: 'proof',
      title: 'Delivery Brief',
      path: 'deliveries/observe-ci.md',
      content: '# Delivery Brief\n\nVerified with `pnpm run ci`.\n',
      l2: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Docs', intent: 'Update README', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: '9/9 passed on Turn 1' }],
        commitDraft: { subject: 'docs(readme): update readme after multi-turn ci' },
      },
    })
    assert.equal(reportObs.isError, false, JSON.stringify(reportObs.result))
    kernel.appendEvent({
      workId: obsWork.id,
      runId: obsRun2.id,
      actor: 'mcp:orchestrator',
      type: 'signal.stage_ready',
      payload: { targetStage: 'review', summary: 'Ready for review' },
    })
    sessionEventsBySid.set(sidObs, [
      ...turn1ObsEvents,
      { seq: 4, kind: 'assistant_message', text: 'Submitted Delivery Brief and stage_ready(review).' },
    ])
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(obsWork.id), sidObs, 'orchestrator', obsRun2)

    assert.equal(kernel.requireWork(obsWork.id).status, 'review')
    const obsDiffArt = kernel
      .listArtifacts({ workId: obsWork.id, kinds: ['diff'], limit: 10 })[0]
    assert.ok(obsDiffArt, 'harvested diff artifact must exist')
    const obsVerifications = obsDiffArt!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    const obsCiClaim = obsVerifications.find((v) => v.command === 'pnpm run ci')
    assert.equal(
      obsCiClaim?.unverifiedClaim,
      false,
      `Turn 1 pnpm run ci proof must certify Turn 2 claim; got verifications=${JSON.stringify(obsVerifications)}`,
    )
    assert.equal(obsDiffArt!.l2Detail.algedonicAlerts, undefined, 'must NOT emit false unverified Algedonic alert')
    assert.deepEqual(
      kernel.getLease(obsLease.id)?.metadata.observedToolProofs,
      [],
      'accumulated lease observedToolProofs must be cleared after harvesting into review proof artifact',
    )

    // --- Scenario B: `missing_outputs_nudge` multi-turn + cross-turn background task_output ---
    const nudgeWork = (
      await kernel.createWork({
        title: 'Missing Output Nudge + Background Task Output Verification',
        status: 'active',
        autonomy: 'auto',
        expectedOutputs: [{ kind: 'note', title: 'Release Summary', path: 'notes/release.md' }],
        acceptance: ['[AC-4] Turn 1 background task + missing_outputs_nudge preserves proofs'],
      })
    ).work
    const sidNudge = 'sess-f9-nudge'
    policyRegistry.bindSessionRole(sidNudge, { roleId: 'orchestrator', workId: nudgeWork.id, cwd: workspace })
    service.bindSession({ action: 'bind', sessionId: sidNudge, workId: nudgeWork.id, mode: 'direct' })
    const nudgeRun = kernel.startRun({
      workId: nudgeWork.id,
      kind: 'execute',
      executorId: `session:${sidNudge}`,
      status: 'running',
      stage: 'active',
    })

    // Turn 1: runs `pnpm run lint` (passed) AND starts background `pnpm run ci` (still running),
    // calls stage_ready(review) while missing `notes/release.md` -> triggers missing_outputs_nudge
    const turn1NudgeEvents = [
      {
        seq: 1,
        kind: 'tool_call',
        callId: 'c_nudge_lint',
        name: 'bash',
        toolKind: 'execute',
        status: 'done',
        command: 'pnpm run lint',
        exitCode: 0,
      },
      {
        seq: 2,
        kind: 'tool_call',
        callId: 'c_nudge_bg_ci',
        name: 'mcp_metis-terminal_8be8f9ee_run_command',
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        status: 'done',
        rawInput: { command: 'pnpm run ci', background: true },
        rawOutput: '{"taskId":"t_nudge_ci","status":"running","exitCode":null}',
      },
      { seq: 3, kind: 'assistant_message', text: 'Submitting for review.' },
    ]
    kernel.appendEvent({
      workId: nudgeWork.id,
      runId: nudgeRun.id,
      actor: 'mcp:orchestrator',
      type: 'signal.stage_ready',
      payload: { targetStage: 'review', summary: 'Attempting review before expected output' },
    })
    sessionEventsBySid.set(sidNudge, turn1NudgeEvents)
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(nudgeWork.id), sidNudge, 'orchestrator', nudgeRun)
    assert.equal(kernel.requireWork(nudgeWork.id).status, 'active')
    assert.equal(sentSystemTurns[sentSystemTurns.length - 1]?.input.kind, 'missing_outputs_nudge')

    // Turn 2: polls truncated task_output for `t_nudge_ci` (no `command` field!), reports missing
    // expected output + delivery_brief_v2 claiming BOTH `pnpm run lint` (Turn 1) AND `pnpm run ci` (Turn 2 task_output)
    const noteRes = await service.callTool({ sessionId: sidNudge, roleId: 'orchestrator' }, 'work_signal', {
      op: 'report_artifact',
      workId: nudgeWork.id,
      artifactKind: 'note',
      title: 'Release Summary',
      path: 'notes/release.md',
      content: '# Release Summary\n\nAll checks passed.\n',
    })
    assert.equal(noteRes.isError, false, JSON.stringify(noteRes.result))
    const briefRes = await service.callTool({ sessionId: sidNudge, roleId: 'orchestrator' }, 'work_signal', {
      op: 'report_artifact',
      workId: nudgeWork.id,
      artifactKind: 'proof',
      title: 'Delivery Brief',
      path: 'deliveries/nudge-brief.md',
      content: '# Delivery Brief\n\nAll verified.\n',
      l2: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Notes', intent: 'Add release summary', paths: ['notes/release.md'] }],
        verifications: [
          { command: 'pnpm run lint', passed: true, summary: 'passed on Turn 1 before nudge' },
          { command: 'pnpm run ci', passed: true, summary: 'completed via Turn 2 truncated task_output' },
        ],
        commitDraft: { subject: 'docs(release): add release summary note' },
      },
    })
    assert.equal(briefRes.isError, false, JSON.stringify(briefRes.result))
    kernel.appendEvent({
      workId: nudgeWork.id,
      runId: nudgeRun.id,
      actor: 'mcp:orchestrator',
      type: 'signal.stage_ready',
      payload: { targetStage: 'review', summary: 'Expected output complete' },
    })
    sessionEventsBySid.set(sidNudge, [
      ...turn1NudgeEvents,
      {
        seq: 4,
        kind: 'tool_call',
        callId: 'c_nudge_poll_ci',
        name: 'mcp_metis-terminal_8be8f9ee_task_output',
        mcpServer: 'metis-terminal',
        mcpTool: 'task_output',
        status: 'done',
        rawInput: { task_id: 't_nudge_ci' },
        rawOutput:
          'Duration: 2m30s\n{"taskId":"t_nudge_ci","status":"completed","exitCode":0,"output":"9/9 passed\n...[truncated]',
      },
      { seq: 5, kind: 'assistant_message', text: 'Completed missing output and CI.' },
    ])
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(nudgeWork.id), sidNudge, 'orchestrator', nudgeRun)

    assert.equal(kernel.requireWork(nudgeWork.id).status, 'review')
    const nudgeProofs = kernel.listArtifacts({ workId: nudgeWork.id, kinds: ['proof'], limit: 10 })
    const harvestedProof = nudgeProofs.find((a) => a.sourceRef === `run-proof:${nudgeRun.id}`)
    assert.ok(harvestedProof, 'harvested run-proof artifact must exist')
    const recordedLabels = ((harvestedProof!.l2Detail.testProofs as Array<{ label: string; status: string }>) ?? [])
    assert.deepEqual(
      recordedLabels.map((p) => ({ label: p.label, status: p.status })),
      [
        { label: 'pnpm run lint', status: 'passed' },
        { label: 'pnpm run ci', status: 'passed' },
      ],
    )
    assert.equal(
      harvestedProof!.l2Detail.algedonicAlerts,
      undefined,
      'both Turn 1 lint and cross-turn truncated task_output CI must verify cleanly without unverified alerts',
    )
  })

  it('F-12 regression: collapseLatestObservedToolProofs handles red-green TDD (passing L0 review pre-gate), strict && supersession, and 3-attempt status flips', async (t) => {
    // 1. Unit checks: failed->passed, failed->passed->failed, passed->failed->passed, && supersession, || non-supersession
    assert.deepEqual(
      collapseLatestObservedToolProofs([
        { label: 'pnpm test', status: 'failed', summary: 'exit 1' },
        { label: 'pnpm test', status: 'passed', summary: 'exit 0' },
      ]).map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm test', status: 'passed' }],
    )

    assert.deepEqual(
      collapseLatestObservedToolProofs([
        { label: 'pnpm test', status: 'failed', summary: 'attempt 1 fail' },
        { label: 'pnpm test', status: 'passed', summary: 'attempt 2 pass' },
        { label: 'pnpm test', status: 'failed', summary: 'attempt 3 regression' },
      ]).map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm test', status: 'failed' }],
    )

    assert.deepEqual(
      collapseLatestObservedToolProofs([
        { label: 'pnpm test', status: 'passed', summary: 'attempt 1 pass' },
        { label: 'pnpm test', status: 'failed', summary: 'attempt 2 fail' },
        { label: 'pnpm test', status: 'passed', summary: 'attempt 3 pass' },
      ]).map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm test', status: 'passed' }],
    )

    assert.deepEqual(
      collapseLatestObservedToolProofs([
        { label: 'pnpm test', status: 'failed', summary: 'exit 1' },
        { label: 'pnpm test && pnpm run ci', status: 'passed', summary: 'exit 0' },
      ]).map((p) => ({ label: p.label, status: p.status })),
      [{ label: 'pnpm test && pnpm run ci', status: 'passed' }],
    )

    // `|| true` MUST NOT supersede a real failure!
    assert.deepEqual(
      collapseLatestObservedToolProofs([
        { label: 'pnpm test', status: 'failed', summary: 'exit 1' },
        { label: 'pnpm test || true', status: 'passed', summary: 'masked exit 0' },
      ]).map((p) => ({ label: p.label, status: p.status })),
      [
        { label: 'pnpm test', status: 'failed' },
        { label: 'pnpm test || true', status: 'passed' },
      ],
    )

    // 2. End-to-end harvest + runDeterministicReviewPreGate on red-green TDD vs 3-attempt fail flip
    const root = makeTempDir('metis-f12-tdd-')
    t.after(() => safeRemoveTree(root))
    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T02:30:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    const tddWork = (await kernel.createWork({ title: 'Red-Green TDD Review PreGate', status: 'active' })).work
    const tddRun = kernel.startRun({
      workId: tddWork.id,
      kind: 'execute',
      executorId: 'session:tdd',
      status: 'running',
      stage: 'active',
    })
    const harvestedRedGreen = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: tddWork.id,
      runId: tddRun.id,
      checkoutPath: null,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [
        { label: 'pnpm test', status: 'failed', summary: 'red phase exit 1' },
        { label: 'pnpm test', status: 'passed', summary: 'green phase exit 0' },
      ],
    })
    assert.ok(harvestedRedGreen.proofArtifact)
    assert.equal(harvestedRedGreen.proofArtifact!.l2Detail.failedCount, 0)
    assert.equal(harvestedRedGreen.proofArtifact!.l2Detail.passedCount, 1)
    const preGateRes = runDeterministicReviewPreGate({
      kernel,
      work: kernel.requireWork(tddWork.id),
      missingOutputs: [],
      artifacts: kernel.listArtifacts({ workId: tddWork.id, limit: 20 }),
    })
    assert.equal(preGateRes.passed, true, 'red-green TDD final pass must pass L0 review pre-gate')

    // 3-attempt flip ending in failure must FAIL crossCheck (`unverifiedClaim: true`) and FAIL pre-gate
    const flipWork = (await kernel.createWork({ title: '3-Attempt Flip To Failure', status: 'active' })).work
    const flipRun = kernel.startRun({
      workId: flipWork.id,
      kind: 'execute',
      executorId: 'session:flip',
      status: 'running',
      stage: 'active',
    })
    kernel.recordArtifact({
      workId: flipWork.id,
      runId: flipRun.id,
      kind: 'proof',
      title: 'Delivery Brief',
      content: 'claiming passed despite 3rd-attempt fail',
      l1Summary: 'claimed pass',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Core', intent: 'Edit', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm test', passed: true, summary: 'forged pass' }],
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })
    const harvestedFlipFail = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: flipWork.id,
      runId: flipRun.id,
      checkoutPath: null,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [
        { label: 'pnpm test', status: 'failed', summary: '1st fail' },
        { label: 'pnpm test', status: 'passed', summary: '2nd pass' },
        { label: 'pnpm test', status: 'failed', summary: '3rd regression fail' },
      ],
    })
    assert.ok(harvestedFlipFail.proofArtifact)
    assert.equal(harvestedFlipFail.proofArtifact!.l2Detail.failedCount, 1)
    const flipVerifs = harvestedFlipFail.proofArtifact!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    assert.equal(flipVerifs.find((v) => v.command === 'pnpm test')?.unverifiedClaim, true)
  })

  it('F-13 regression: delegated child sessions use independent proof cursors, preserve true child/parent chronology, and avoid duplication on otherActiveChildRuns early returns', async (t) => {
    const root = makeTempDir('metis-f13-child-order-')
    t.after(() => safeRemoveTree(root))
    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const sessionEventsBySid = new Map<string, readonly unknown[]>()

    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      fileArtifactStore,
      clock: makeAdvancingClock('2026-12-29T02:40:00.000Z'),
      hostRuntime: {
        listSessions: async () => ({ sessions: [] }),
        getSessionSummary: async () => null,
        getSessionEvents: async (query: { readonly sessionId: string; readonly sinceSeq?: number }) => {
          const all = sessionEventsBySid.get(query.sessionId) ?? []
          const filtered =
            typeof query.sinceSeq === 'number'
              ? all.filter((ev) => {
                  const rec = ev as { seq?: number }
                  return typeof rec.seq === 'number' && rec.seq > query.sinceSeq!
                })
              : all
          return { events: filtered }
        },
        sendSystemExecutionTurn: async () => ({ ok: true }),
        emitArtifactUpdate: () => {},
      },
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()
    const reactorInternal = service.getReactor() as unknown as {
      handleSessionIdle: (
        k: typeof kernel,
        w: ReturnType<typeof kernel.requireWork>,
        s: string,
        r: string | null,
        ar: ReturnType<typeof kernel.startRun> | null,
      ) => Promise<void>
    }

    // --- Case A: child passes on Turn 1 -> parent edits and FAILS on Turn 2 (stale child pass MUST NOT override parent failure!) ---
    const workA = (
      await kernel.createWork({ title: 'Child Pass Then Parent Fail', status: 'active', autonomy: 'observe' })
    ).work
    const parentSidA = 'sess-f13-parent-a'
    const childSidA = 'sess-f13-child-a'
    policyRegistry.bindSessionRole(parentSidA, { roleId: 'orchestrator', workId: workA.id, cwd: workspace })
    policyRegistry.bindSessionRole(childSidA, {
      roleId: 'worker',
      workId: workA.id,
      cwd: workspace,
      origin: 'subagent',
      parentSessionId: parentSidA,
    })
    service.bindSession({ action: 'bind', sessionId: parentSidA, workId: workA.id, mode: 'direct' })
    const runA1 = kernel.startRun({
      workId: workA.id,
      kind: 'execute',
      executorId: `session:${parentSidA}`,
      status: 'running',
      stage: 'active',
    })

    // Turn 1: child runs `pnpm test` (passed), parent idles while child run is still active (tests non-advancing otherActiveChildRuns guard too!)
    const activeChildRun = kernel.startRun({
      workId: workA.id,
      kind: 'execute',
      executorId: `session:${childSidA}`,
      status: 'running',
      stage: 'active',
    })
    sessionEventsBySid.set(childSidA, [
      { seq: 1, timestampMs: 1000, kind: 'tool_call', callId: 'c_ch_a1', name: 'bash', toolKind: 'execute', status: 'done', command: 'pnpm test', exitCode: 0 },
    ])
    sessionEventsBySid.set(parentSidA, [
      { seq: 1, timestampMs: 1100, kind: 'tool_call', callId: 'c_pa_lint', name: 'bash', toolKind: 'execute', status: 'done', command: 'pnpm run lint', exitCode: 0 },
      { seq: 2, timestampMs: 1150, kind: 'assistant_message', text: 'Waiting for child worker.' },
    ])
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(workA.id), parentSidA, 'orchestrator', runA1)
    assert.equal(kernel.requireWork(workA.id).status, 'active', 'must wait while child run is running')

    // Complete child run, then parent runs Turn 2 where parent FAILS `pnpm test` and dishonestly claims passed: true
    kernel.updateRun(activeChildRun.id, { status: 'completed', stopReason: 'completed', stage: 'active' })
    await service.callTool({ sessionId: parentSidA, roleId: 'orchestrator' }, 'work_signal', {
      op: 'report_artifact',
      workId: workA.id,
      artifactKind: 'proof',
      title: 'Delivery Brief',
      path: 'deliveries/f13-a.md',
      content: '# Delivery Brief\n\nClaimed passed.\n',
      l2: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Core', intent: 'Edit', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm test', passed: true, summary: 'forged despite parent fail' }],
        commitDraft: { subject: 'fix(work): attempt edit' },
      },
    })
    kernel.appendEvent({
      workId: workA.id,
      runId: runA1.id,
      actor: 'mcp:orchestrator',
      type: 'signal.stage_ready',
      payload: { targetStage: 'review', summary: 'Done' },
    })
    sessionEventsBySid.set(parentSidA, [
      ...(sessionEventsBySid.get(parentSidA) ?? []),
      { seq: 3, timestampMs: 2000, kind: 'tool_call', callId: 'c_pa_fail', name: 'bash', toolKind: 'execute', status: 'done', command: 'pnpm test', exitCode: 1 },
      { seq: 4, timestampMs: 2100, kind: 'assistant_message', text: 'Submitted.' },
    ])
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(workA.id), parentSidA, 'orchestrator', runA1)

    const proofA = kernel
      .listArtifacts({ workId: workA.id, kinds: ['proof'], limit: 10 })
      .find((a) => a.sourceRef === `run-proof:${runA1.id}`)
    assert.ok(proofA, 'Case A harvested run-proof artifact must exist')
    assert.equal(proofA!.l2Detail.failedCount, 1, 'parent Turn 2 failure MUST supersede child Turn 1 pass')
    const proofATestProofs = proofA!.l2Detail.testProofs as Array<{ label: string; status: string }>
    assert.equal(
      proofATestProofs.filter((p) => p.label === 'pnpm run lint').length,
      1,
      'non-advancing otherActiveChildRuns early return must NEVER duplicate parent proofs',
    )
    const verifsA = proofA!.l2Detail.verifications as Array<{ command: string; unverifiedClaim?: boolean }>
    assert.equal(
      verifsA.find((v) => v.command === 'pnpm test')?.unverifiedClaim,
      true,
      'stale child pass MUST NOT certify parent failure as unverifiedClaim=false',
    )

    // --- Case B: child FAILS on Turn 1 -> parent fixes and PASSES on Turn 2 (stale child fail MUST NOT override parent pass!) ---
    const workB = (
      await kernel.createWork({ title: 'Child Fail Then Parent Pass', status: 'active', autonomy: 'observe' })
    ).work
    const parentSidB = 'sess-f13-parent-b'
    const childSidB = 'sess-f13-child-b'
    policyRegistry.bindSessionRole(parentSidB, { roleId: 'orchestrator', workId: workB.id, cwd: workspace })
    policyRegistry.bindSessionRole(childSidB, {
      roleId: 'worker',
      workId: workB.id,
      cwd: workspace,
      origin: 'subagent',
      parentSessionId: parentSidB,
    })
    service.bindSession({ action: 'bind', sessionId: parentSidB, workId: workB.id, mode: 'direct' })
    const runB = kernel.startRun({
      workId: workB.id,
      kind: 'execute',
      executorId: `session:${parentSidB}`,
      status: 'running',
      stage: 'active',
    })
    // Both child failure & parent fix happen before parent calls stage_ready (no timestamps -> child ordered before parent!)
    sessionEventsBySid.set(childSidB, [
      { seq: 1, kind: 'tool_call', callId: 'c_ch_b1', name: 'bash', toolKind: 'execute', status: 'done', command: 'pnpm test', exitCode: 1 },
    ])
    sessionEventsBySid.set(parentSidB, [
      { seq: 1, kind: 'tool_call', callId: 'c_pa_b1', name: 'bash', toolKind: 'execute', status: 'done', command: 'pnpm test', exitCode: 0 },
      { seq: 2, kind: 'assistant_message', text: 'Fixed child failure and re-ran pnpm test.' },
    ])
    await service.callTool({ sessionId: parentSidB, roleId: 'orchestrator' }, 'work_signal', {
      op: 'report_artifact',
      workId: workB.id,
      artifactKind: 'proof',
      title: 'Delivery Brief',
      path: 'deliveries/f13-b.md',
      content: '# Delivery Brief\n\nFixed and verified.\n',
      l2: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Core', intent: 'Fix', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm test', passed: true, summary: 'passed after fix' }],
        commitDraft: { subject: 'fix(work): fix child test failure' },
      },
    })
    kernel.appendEvent({
      workId: workB.id,
      runId: runB.id,
      actor: 'mcp:orchestrator',
      type: 'signal.stage_ready',
      payload: { targetStage: 'review', summary: 'Fixed and verified' },
    })
    await reactorInternal.handleSessionIdle(kernel, kernel.requireWork(workB.id), parentSidB, 'orchestrator', runB)

    const proofB = kernel
      .listArtifacts({ workId: workB.id, kinds: ['proof'], limit: 10 })
      .find((a) => a.sourceRef === `run-proof:${runB.id}`)
    assert.ok(proofB, 'Case B harvested run-proof artifact must exist')
    assert.equal(proofB!.l2Detail.failedCount, 0, 'parent fix pass must supersede earlier child failure')
    assert.equal(proofB!.l2Detail.algedonicAlerts, undefined, 'parent fix pass must verify cleanly with 0 unverified alerts')
  })

  it('F-14 regression: cross-round rework (review -> active) isolates Round 1 proofs so unrun Round 2 claims are flagged unverifiedClaim=true', async (t) => {
    const root = makeTempDir('metis-f14-rework-isolation-')
    t.after(() => safeRemoveTree(root))
    const metisHome = join(root, 'metis-home')
    const workspace = join(root, 'repo')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T02:50:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    // Round 1: agent runs `pnpm run ci` (passed) -> enters review
    const work = (await kernel.createWork({ title: 'Cross-Round Rework Proof Isolation', status: 'active' })).work
    const run1 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:rework-s1',
      status: 'running',
      stage: 'active',
    })
    writeFileSync(join(workspace, 'README.md'), '# Round 1 Edit\n', 'utf8')
    const r1Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run1.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'Round 1 exit 0' }],
    })
    assert.ok(r1Harvest.proofArtifact)

    kernel.transitionWork(work.id, 'review', { reason: 'stage_ready', actor: 'system:reactor' })
    kernel.recordArtifact({
      workId: work.id,
      kind: 'review',
      title: 'Round 1 Review',
      content: 'Changes requested',
      l1Summary: 'Changes requested',
      l2Detail: {
        envelopeKind: 'review_brief_v2',
        verdict: 'changes_requested',
        findings: [{ severity: 'major', title: 'Fix edge case', location: 'README.md:1' }],
      },
      stage: 'review',
      originRoleId: 'reviewer',
      actor: 'mcp:reviewer',
    })

    // Transition review -> active (Rework Round 2)
    kernel.transitionWork(work.id, 'active', { reason: 'auto_rework:1/3', actor: 'system:reviewer' })
    const run2 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:rework-s1',
      status: 'running',
      stage: 'active',
    })

    // Round 2: edits README.md WITHOUT re-running `pnpm run ci`, claims `pnpm run ci: passed`
    writeFileSync(join(workspace, 'README.md'), '# Round 2 Unverified Edit\n', 'utf8')
    kernel.recordArtifact({
      workId: work.id,
      runId: run2.id,
      kind: 'proof',
      title: 'Delivery Brief Round 2',
      content: 'Unverified Round 2 claim',
      l1Summary: 'Round 2 claim',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Docs', intent: 'Round 2 edit', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: 'claimed without re-running in Round 2' }],
        commitDraft: { subject: 'docs(readme): round 2 unverified edit' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })

    const r2Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [],
    })
    assert.ok(r2Harvest.diffArtifact)
    const r2Verifs = r2Harvest.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    assert.equal(
      r2Verifs.find((v) => v.command === 'pnpm run ci')?.unverifiedClaim,
      true,
      'Round 1 fresh passing proof MUST NOT certify unrun Round 2 claim after review -> active rework',
    )
    const r2Alerts = (r2Harvest.diffArtifact!.l2Detail.algedonicAlerts as string[] | undefined) ?? []
    assert.ok(
      r2Alerts.some((a) => a.includes('pnpm run ci')),
      'must emit Algedonic alert for unrun Round 2 verification claim',
    )

    // And when Round 2 DOES re-run `pnpm run ci` (passed), Round 2 creates a fresh run-proof (not reusing Round 1's hash dup) and certifies cleanly!
    const run2b = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:rework-s1',
      status: 'running',
      stage: 'active',
    })
    const r2bHarvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2b.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'Round 1 exit 0' }],
    })
    assert.ok(r2bHarvest.proofArtifact)
    assert.notEqual(
      r2bHarvest.proofArtifact!.id,
      r1Harvest.proofArtifact!.id,
      'Round 2 re-run with identical proof text must record a fresh post-review proof artifact rather than reusing Round 1 artifact',
    )
    const r2bVerifs = r2bHarvest.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    assert.equal(r2bVerifs.find((v) => v.command === 'pnpm run ci')?.unverifiedClaim, false)
  })

  it('F-15: system run-proof:* envelopes are excluded from agent brief lookup so Run 2 clears stale alerts and failures', async (t) => {
    const root = makeTempDir('metis-f15-run-proof-poison-')
    t.after(() => safeRemoveTree(root))
    const workspace = join(root, 'repo')
    const metisHome = join(root, 'metis-home')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T03:00:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    const work = (
      await kernel.createWork({
        title: 'F-15 run-proof poisoning regression',
        status: 'active',
        autonomy: 'observe',
      })
    ).work

    // Agent declares its original Delivery Brief claiming `pnpm run ci: passed`
    const run1 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f15-s1',
      status: 'running',
      stage: 'active',
    })
    kernel.recordArtifact({
      workId: work.id,
      runId: run1.id,
      kind: 'proof',
      title: 'Delivery Brief (Agent Original)',
      content: 'Agent declared CI verification',
      l1Summary: 'Agent brief',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Docs', intent: 'Update README', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: 'agent claimed pass' }],
        commitDraft: { subject: 'docs(readme): f15 regression' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })

    // Run 1 harvests with !diffArtifact, an observed failure (`pnpm run lint`), and an incidental
    // passing command (`git status --short`), producing system `run-proof:<run1>` with
    // `envelopeKind: 'delivery_brief_v2'` + unverified alert for `pnpm run ci`.
    const r1Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run1.id,
      checkoutPath: null,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [
        { label: 'pnpm run lint', status: 'failed', summary: 'exit 1' },
        { label: 'git status --short', status: 'passed', summary: 'exit 0' },
      ],
    })
    assert.ok(r1Harvest.proofArtifact)
    assert.equal(r1Harvest.proofArtifact!.sourceRef, `run-proof:${run1.id}`)
    assert.equal(r1Harvest.proofArtifact!.l2Detail.envelopeKind, 'delivery_brief_v2')
    assert.ok(
      ((r1Harvest.proofArtifact!.l2Detail.algedonicAlerts as string[] | undefined) ?? []).some((a) =>
        a.includes('pnpm run ci'),
      ),
    )

    // Run 2 (still !diffArtifact, NO new agent brief) actually runs `pnpm run ci` and passes:
    // MUST select agent's original brief (NOT `run-proof:<run1>`), clear the stale alert,
    // NOT inherit Run 1's `pnpm run lint` failure, and NOT fabricate an unverified claim for
    // `git status --short`.
    const run2 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f15-s1',
      status: 'running',
      stage: 'active',
    })
    const r2Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2.id,
      checkoutPath: null,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'exit 0' }],
    })
    assert.ok(r2Harvest.proofArtifact)
    assert.equal(r2Harvest.proofArtifact!.sourceRef, `run-proof:${run2.id}`)
    const r2Alerts =
      (r2Harvest.proofArtifact!.l2Detail.algedonicAlerts as string[] | undefined) ?? []
    assert.deepEqual(
      r2Alerts,
      [],
      'Run 2 passing harvest must clear stale Run 1 run-proof:* algedonicAlerts',
    )
    const r2Verifs = r2Harvest.proofArtifact!.l2Detail.verifications as Array<{
      command: string
      passed: boolean
      unverifiedClaim?: boolean
    }>
    const ciVerif = r2Verifs.find((v) => v.command === 'pnpm run ci')
    assert.ok(ciVerif, 'expected pnpm run ci verification in Run 2 proof envelope')
    assert.equal(ciVerif!.passed, true)
    assert.equal(ciVerif!.unverifiedClaim, false)
    assert.equal(
      r2Verifs.some((v) => v.command === 'git status --short' && v.unverifiedClaim === true),
      false,
      'Run 1 incidental passing command must NEVER be treated as an agent-claimed verification',
    )

    // Also verify Run 2b WITH a real diffArtifact clears alerts and does not poison declaredInDirty/verifications
    writeFileSync(join(workspace, 'README.md'), '# F-15 Clean Pass\n', 'utf8')
    const run2b = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f15-s1',
      status: 'running',
      stage: 'active',
    })
    const r2bHarvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2b.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'exit 0' }],
    })
    assert.ok(r2bHarvest.diffArtifact)
    const r2bAlerts =
      (r2bHarvest.diffArtifact!.l2Detail.algedonicAlerts as string[] | undefined) ?? []
    assert.deepEqual(r2bAlerts, [], 'Run 2b diffArtifact must have zero stale alerts from run-proof:*')
    const r2bVerifs = r2bHarvest.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      passed: boolean
      unverifiedClaim?: boolean
    }>
    const ciDiffVerif = r2bVerifs.find((v) => v.command === 'pnpm run ci')
    assert.equal(ciDiffVerif?.passed, true)
    assert.equal(ciDiffVerif?.unverifiedClaim, false)
  })

  it('F-16: multi-hop rework (review->ready->active) without a review artifact and >100 intervening events still isolate prior-round proofs', async (t) => {
    const root = makeTempDir('metis-f16-multihop-cutoff-')
    t.after(() => safeRemoveTree(root))
    const workspace = join(root, 'repo')
    const metisHome = join(root, 'metis-home')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T03:10:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    const work = (
      await kernel.createWork({
        title: 'F-16 multi-hop rework & >100 event cutoff regression',
        status: 'active',
        autonomy: 'observe',
      })
    ).work

    // Round 1 runs `pnpm run ci: passed` and moves `active -> review` WITHOUT any review artifact
    const run1 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f16-s1',
      status: 'running',
      stage: 'active',
    })
    writeFileSync(join(workspace, 'README.md'), '# F-16 Round 1\n', 'utf8')
    const r1Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run1.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'Round 1 exit 0' }],
    })
    assert.ok(r1Harvest.proofArtifact)

    kernel.transitionWork(work.id, 'review', { reason: 'stage_ready', actor: 'system:reactor' })

    // Seed in-memory observedToolProofs to verify multi-hop `redirect(review -> ready)` and
    // `updateItem(review -> active)` both clear the reactor's cached `active` proofs immediately.
    const reactorWithCache = service.getReactor() as unknown as {
      observedToolProofsByWorkStage: Map<string, readonly unknown[]>
    }
    reactorWithCache.observedToolProofsByWorkStage.set(`${work.id}:active`, [
      { label: 'pnpm run ci', status: 'passed', summary: 'stale cached Round 1 proof' },
    ])

    // Multi-hop rework via human redirect: `review -> ready` -> `ready -> active` (NO review artifact!)
    await service.performAction({
      workId: work.id,
      action: 'redirect',
      toStatus: 'ready',
      note: '需要重新核对方案与实现',
      dispatchFollowup: false,
    })
    assert.equal(
      reactorWithCache.observedToolProofsByWorkStage.has(`${work.id}:active`),
      false,
      'redirect(review -> ready) must evict cached observedToolProofs for active stage',
    )
    kernel.transitionWork(work.id, 'active', { reason: 'dispatched', actor: 'system:reactor' })

    const run2 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f16-s2',
      status: 'running',
      stage: 'active',
    })
    writeFileSync(join(workspace, 'README.md'), '# F-16 Round 2 Unverified\n', 'utf8')
    kernel.recordArtifact({
      workId: work.id,
      runId: run2.id,
      kind: 'proof',
      title: 'Delivery Brief Round 2',
      content: 'Unverified multi-hop rework claim',
      l1Summary: 'Round 2 claim',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Docs', intent: 'Round 2 edit', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: 'claimed without running' }],
        commitDraft: { subject: 'docs(readme): f16 multi-hop edit' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })
    const r2Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [],
    })
    assert.ok(r2Harvest.diffArtifact)
    const r2Verifs = r2Harvest.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    assert.equal(
      r2Verifs.find((v) => v.command === 'pnpm run ci')?.unverifiedClaim,
      true,
      'Multi-hop rework (review -> ready -> active) without review artifact must still isolate Round 1 proofs',
    )

    // Part 2: L0 pre-gate `review -> active` bounce followed by >100 intervening events
    // MUST NOT evict the `work.status_changed` cutoff!
    const run2Pass = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f16-s2b',
      status: 'running',
      stage: 'active',
    })
    await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2Pass.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run ci', status: 'passed', summary: 'Round 2 exit 0' }],
    })
    kernel.transitionWork(work.id, 'review', { reason: 'stage_ready', actor: 'system:reactor' })
    reactorWithCache.observedToolProofsByWorkStage.set(`${work.id}:active`, [
      { label: 'pnpm run ci', status: 'passed', summary: 'stale cached Round 2 proof' },
    ])
    // Bounce review -> active via updateItem (no review artifact)
    await service.updateItem({ workId: work.id, status: 'active' })
    assert.equal(
      reactorWithCache.observedToolProofsByWorkStage.has(`${work.id}:active`),
      false,
      'updateItem(review -> active) must evict cached observedToolProofs for active stage',
    )

    // Emit 120 unrelated events so an unfiltered `limit: 100` query would evict `work.status_changed`
    for (let i = 0; i < 120; i += 1) {
      kernel.appendEvent({
        workId: work.id,
        actor: 'system:test',
        type: 'work.note',
        payload: { index: i },
      })
    }

    const run3 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f16-s3',
      status: 'running',
      stage: 'active',
    })
    writeFileSync(join(workspace, 'README.md'), '# F-16 Round 3 After 120 Events\n', 'utf8')
    const r3Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run3.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [],
    })
    assert.ok(r3Harvest.diffArtifact)
    const r3Verifs = r3Harvest.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      unverifiedClaim?: boolean
    }>
    assert.equal(
      r3Verifs.find((v) => v.command === 'pnpm run ci')?.unverifiedClaim,
      true,
      'More than 100 intervening events after review -> active bounce must NOT evict the rework cutoff',
    )
  })

  it('F-17: unsequenced parent session streams with repeated identical trailing event fingerprints never drop Turn 2 proofs', async (t) => {
    const root = makeTempDir('metis-f17-unsequenced-cursor-')
    t.after(() => safeRemoveTree(root))
    const workspace = join(root, 'repo')
    const metisHome = join(root, 'metis-home')
    initGitRepo(workspace)

    const parentEvents: Array<Record<string, unknown>> = []
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      fileArtifactStore,
      clock: makeAdvancingClock('2026-12-29T03:20:00.000Z'),
      hostRuntime: {
        listSessions: async () => ({ sessions: [] }),
        getSessionSummary: async () => null,
        getSessionEvents: async (query: { readonly sessionId: string }) => ({
          events: query.sessionId === 'sess-f17-parent' ? [...parentEvents] : [],
        }),
        sendSystemExecutionTurn: async () => ({ ok: true }),
        emitArtifactUpdate: () => {},
      },
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()
    const reactorInternal = service.getReactor() as unknown as {
      handleSessionIdle: (
        k: typeof kernel,
        w: ReturnType<typeof kernel.requireWork>,
        s: string,
        r: string | null,
        ar: ReturnType<typeof kernel.startRun> | null,
      ) => Promise<void>
    }

    const work = (
      await service.createItem({
        title: 'F-17 unsequenced parent stream cursor regression',
        status: 'active',
        autonomy: 'observe',
        cwd: workspace,
        skipDedup: true,
      })
    ).body.work
    const parentSid = 'sess-f17-parent'
    policyRegistry.bindSessionRole(parentSid, {
      roleId: 'orchestrator',
      workId: work.id,
      cwd: workspace,
    })
    service.bindSession({ action: 'bind', sessionId: parentSid, workId: work.id, mode: 'direct' })
    const run1 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: `session:${parentSid}`,
      status: 'running',
      stage: 'active',
    })

    // Turn 1 (NO numeric `seq` on any event!): 2 events ending in an identical `assistant_message` fingerprint
    const sharedAssistantMsg = {
      kind: 'assistant_message',
      text: 'Turn finished.',
    }
    parentEvents.push(
      {
        kind: 'tool_call',
        callId: 'c_f17_1',
        name: 'bash',
        toolKind: 'execute',
        status: 'done',
        command: 'pnpm run lint',
        exitCode: 0,
      },
      { ...sharedAssistantMsg },
    )
    await reactorInternal.handleSessionIdle(
      kernel,
      kernel.requireWork(work.id),
      parentSid,
      'orchestrator',
      run1,
    )

    // Turn 2: append 2 MORE unsequenced events (`parentNewTurnEvents.length === 2 === cursor.count`)
    // ending with the EXACT SAME `sharedAssistantMsg` fingerprint! Under the old coordinate mismatch,
    // `sliceNewSessionEvents(parentNewTurnEvents, prevParentProofCursor)` matched index 1 and sliced
    // away BOTH Turn 2 events, silently dropping `pnpm run ci`.
    writeFileSync(join(workspace, 'README.md'), '# F-17 Unsequenced Fix\n', 'utf8')
    parentEvents.push(
      {
        kind: 'tool_call',
        callId: 'c_f17_2',
        name: 'bash',
        toolKind: 'execute',
        status: 'done',
        command: 'pnpm run ci',
        exitCode: 0,
      },
      { ...sharedAssistantMsg },
    )
    const run2 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: `session:${parentSid}`,
      status: 'running',
      stage: 'active',
    })
    assert.ok(run1.id !== run2.id)
    kernel.recordArtifact({
      workId: work.id,
      runId: run2.id,
      kind: 'proof',
      title: 'Delivery Brief F-17',
      content: 'Verified pnpm run ci',
      l1Summary: 'Verified CI',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Docs', intent: 'Update README', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: 'exit 0' }],
        commitDraft: { subject: 'docs(readme): f17 unsequenced proof' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })
    kernel.appendEvent({
      workId: work.id,
      runId: run2.id,
      actor: 'mcp:orchestrator',
      type: 'signal.stage_ready',
      payload: { targetStage: 'review', summary: 'F-17 ready for review' },
    })
    await reactorInternal.handleSessionIdle(
      kernel,
      kernel.requireWork(work.id),
      parentSid,
      'orchestrator',
      run2,
    )

    const proofArt = kernel
      .listArtifacts({ workId: work.id, kinds: ['proof'], freshness: 'fresh', limit: 10 })
      .find((a) => a.sourceRef === `run-proof:${run2.id}`)
    assert.ok(proofArt, 'expected harvested run-proof artifact for Turn 2')
    const testProofs = proofArt!.l2Detail.testProofs as Array<{
      label: string
      status: string
    }>
    assert.ok(
      testProofs.some((p) => p.label === 'pnpm run lint' && p.status === 'passed'),
      'expected Turn 1 pnpm run lint proof to be preserved',
    )
    assert.ok(
      testProofs.some((p) => p.label === 'pnpm run ci' && p.status === 'passed'),
      'Turn 2 unsequenced pnpm run ci proof must NOT be dropped by cursor coordinate mismatch',
    )
    const verifs = proofArt!.l2Detail.verifications as Array<{
      command: string
      passed: boolean
      unverifiedClaim?: boolean
    }>
    const ciVerif = verifs.find((v) => v.command === 'pnpm run ci')
    assert.ok(ciVerif, 'expected pnpm run ci verification')
    assert.equal(ciVerif!.passed, true)
    assert.equal(ciVerif!.unverifiedClaim, false)
  })

  it('F-18: crossCheckDeliveryVerificationsAgainstToolProofs collapses multi-run red-green TDD failures so Run 2 passes L0 pre-gate without ghost failures', async (t) => {
    const root = makeTempDir('metis-f18-redgreen-crosscheck-')
    t.after(() => safeRemoveTree(root))
    const workspace = join(root, 'repo')
    const metisHome = join(root, 'metis-home')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T03:30:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    const work = (
      await kernel.createWork({
        title: 'F-18 red-green TDD cross-check collapse regression',
        status: 'active',
        autonomy: 'observe',
      })
    ).work

    // Run 1 fails `pnpm run lint` and harvests `run-proof:<run1>`
    const run1 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f18-s1',
      status: 'running',
      stage: 'active',
    })
    const r1Harvest = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run1.id,
      checkoutPath: null,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [{ label: 'pnpm run lint', status: 'failed', summary: 'exit 1' }],
    })
    assert.ok(r1Harvest.proofArtifact)

    // Run 2 fixes & passes BOTH `pnpm run lint` and `pnpm run ci`, declaring ONLY `pnpm run ci`
    const run2 = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f18-s1',
      status: 'running',
      stage: 'active',
    })
    kernel.recordArtifact({
      workId: work.id,
      runId: run2.id,
      kind: 'proof',
      title: 'Delivery Brief F-18',
      content: 'Verified pnpm run ci after fixing lint',
      l1Summary: 'Verified CI',
      l2Detail: {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Docs', intent: 'Update README', paths: ['README.md'] }],
        verifications: [{ command: 'pnpm run ci', passed: true, summary: 'exit 0' }],
        commitDraft: { subject: 'docs(readme): f18 red-green tdd' },
      },
      stage: 'active',
      actor: 'mcp:orchestrator',
    })

    // Case A: `!diffArtifact` harvest -> `run-proof:<run2>` must contain ZERO `passed: false`
    // entries and MUST pass `runDeterministicReviewPreGate`!
    const r2NoDiff = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2.id,
      checkoutPath: null,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [
        { label: 'pnpm run lint', status: 'passed', summary: 'exit 0' },
        { label: 'pnpm run ci', status: 'passed', summary: 'exit 0' },
      ],
    })
    assert.ok(r2NoDiff.proofArtifact)
    const noDiffVerifs = r2NoDiff.proofArtifact!.l2Detail.verifications as Array<{
      command: string
      passed: boolean
      unverifiedClaim?: boolean
    }>
    assert.equal(
      noDiffVerifs.some((v) => v.passed === false),
      false,
      `Superseded Run 1 lint failure must not remain in run-proof verifications: ${JSON.stringify(noDiffVerifs)}`,
    )
    assert.equal(
      noDiffVerifs.filter((v) => v.command === 'pnpm run lint').length,
      1,
      'Uncovered observed command must be collapsed to 1 latest passing entry',
    )
    assert.equal(noDiffVerifs.find((v) => v.command === 'pnpm run ci')?.unverifiedClaim, false)

    const preGateRes = runDeterministicReviewPreGate({
      kernel,
      work: kernel.requireWork(work.id),
      missingOutputs: [],
      artifacts: kernel.listArtifacts({ workId: work.id, freshness: 'fresh', limit: 20 }),
    })
    assert.equal(
      preGateRes.passed,
      true,
      `L0 review pre-gate must pass after red-green TDD fix, got: ${JSON.stringify(preGateRes)}`,
    )

    // Case B: `diffArtifact` harvest -> zero ghost failures & zero duplicates
    writeFileSync(join(workspace, 'README.md'), '# F-18 Clean Diff\n', 'utf8')
    const run2b = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:f18-s1',
      status: 'running',
      stage: 'active',
    })
    const r2Diff = await service.getArtifactBridge().harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run2b.id,
      checkoutPath: workspace,
      stage: 'active',
      originRoleId: 'orchestrator',
      toolProofs: [
        { label: 'pnpm run lint', status: 'passed', summary: 'exit 0' },
        { label: 'pnpm run ci', status: 'passed', summary: 'exit 0' },
      ],
    })
    assert.ok(r2Diff.diffArtifact)
    const diffVerifs = r2Diff.diffArtifact!.l2Detail.verifications as Array<{
      command: string
      passed: boolean
      unverifiedClaim?: boolean
    }>
    assert.equal(
      diffVerifs.some((v) => v.passed === false),
      false,
      `Superseded Run 1 lint failure must not remain in diffArtifact verifications: ${JSON.stringify(diffVerifs)}`,
    )
    assert.equal(diffVerifs.filter((v) => v.command === 'pnpm run lint').length, 1)

    // Anti-forgery check: green-then-red regression (`&&` passed first, single segment failed later)
    // MUST still flag the claimed command as `unverifiedClaim: true`!
    const regressed = crossCheckDeliveryVerificationsAgainstToolProofs(
      [{ command: 'pnpm run lint', passed: true, summary: 'claimed pass' }],
      [
        { label: 'pnpm run lint && pnpm test', status: 'passed', summary: 'earlier pass' },
        { label: 'pnpm run lint', status: 'failed', summary: 'later regression' },
      ],
    )
    assert.equal(regressed.unverifiedCount, 1)
    assert.equal(regressed.verifications.find((v) => v.command === 'pnpm run lint')?.unverifiedClaim, true)
  })

  it('F-19 & F-20: defer, takeover, reopen, redirect, transition, and updateItem clear stale autoPassedByReview and cached observedToolProofs', async (t) => {
    const root = makeTempDir('metis-f19-f20-cleanup-')
    t.after(() => safeRemoveTree(root))
    const workspace = join(root, 'repo')
    const metisHome = join(root, 'metis-home')
    initGitRepo(workspace)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      cwd: workspace,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      clock: makeAdvancingClock('2026-12-29T03:40:00.000Z'),
    })
    t.after(() => service.dispose())
    const kernel = service.getKernel()

    const work = (
      await kernel.createWork({
        title: 'F-19 and F-20 stale review trait and proof cache cleanup',
        status: 'review',
        autonomy: 'observe',
      })
    ).work

    const reactorCache = service.getReactor() as unknown as {
      observedToolProofsByWorkStage: Map<string, readonly unknown[]>
    }

    const seedStaleReviewState = (status: 'review' | 'done' = 'review') => {
      if (kernel.requireWork(work.id).status !== status) {
        kernel.transitionWork(work.id, status, { actor: 'test', reason: 'seed' })
      }
      kernel.updateWork(work.id, {
        mergeTraits: {
          autoPassedByReview: true,
          awaitingLanding: {
            mode: 'in_place_commit',
            reason: 'post_run_drift',
            candidatePaths: ['README.md'],
            preselectedPaths: ['README.md'],
            disputedFiles: [],
            overlappingPaths: [],
            autoPassedByReview: true,
            updatedAt: '2026-12-29T03:40:00.000Z',
          },
        },
        actor: 'test',
      })
      reactorCache.observedToolProofsByWorkStage.set(`${work.id}:active`, [
        { label: 'pnpm run ci', status: 'passed', summary: 'stale cached proof' },
      ])
    }

    // 1. `defer` leaving review -> clears observedToolProofs, autoPassedByReview, awaitingLanding
    seedStaleReviewState('review')
    const deferred = await service.performAction({
      workId: work.id,
      action: 'defer',
      toStatus: 'shaping',
      reason: 'Need design revisit',
    })
    assert.equal(deferred.work.status, 'shaping')
    assert.equal(deferred.work.traits.autoPassedByReview, null)
    assert.equal(deferred.work.traits.awaitingLanding, null)
    assert.equal(reactorCache.observedToolProofsByWorkStage.has(`${work.id}:active`), false)

    // 2. `takeover` leaving review -> clears observedToolProofs, autoPassedByReview, awaitingLanding
    seedStaleReviewState('review')
    const takenOver = await service.performAction({
      workId: work.id,
      action: 'takeover',
      reason: 'Manual takeover',
    })
    assert.equal(takenOver.work.status, 'active')
    assert.equal(takenOver.work.traits.autoPassedByReview, null)
    assert.equal(takenOver.work.traits.awaitingLanding, null)
    assert.equal(reactorCache.observedToolProofsByWorkStage.has(`${work.id}:active`), false)

    // 3. `reopen` leaving done -> clears observedToolProofs and autoPassedByReview
    seedStaleReviewState('done')
    const reopened = await service.performAction({
      workId: work.id,
      action: 'reopen',
      toStatus: 'ready',
    })
    assert.equal(reopened.work.status, 'ready')
    assert.equal(reopened.work.traits.autoPassedByReview, null)
    assert.equal(reactorCache.observedToolProofsByWorkStage.has(`${work.id}:active`), false)

    // 4. `transition` leaving review -> clears observedToolProofs and autoPassedByReview
    seedStaleReviewState('review')
    const transitioned = await service.performAction({
      workId: work.id,
      action: 'transition',
      toStatus: 'active',
    })
    assert.equal(transitioned.work.status, 'active')
    assert.equal(transitioned.work.traits.autoPassedByReview, null)
    assert.equal(reactorCache.observedToolProofsByWorkStage.has(`${work.id}:active`), false)
  })
})
