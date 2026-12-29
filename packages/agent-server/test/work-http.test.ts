import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  METIS_WORK_ROUTES,
  type HostSessionSummary,
  type WorkActionResponse,
  type WorkArtifactReadResponse,
  type WorkAskPromoteResponse,
  type WorkAskResponse,
  type WorkAskStatusResponse,
  type WorkBridgeResponse,
  type WorkCoordinatorResponse,
  type WorkCreateResponse,
  type WorkDetailResponse,
  type WorkDigestResponse,
  type WorkDispatchResponse,
  type WorkErrorResponse,
  type WorkEventsResponse,
  type WorkEvolveResponse,
  type WorkGlassBoxCardDto,
  type WorkGraphResponse,
  type WorkHygieneResponse,
  type WorkId,
  type WorkLensResponse,
  type WorkLifeCheckInResponse,
  type WorkListResponse,
  type WorkMountResponse,
  type WorkPacksResponse,
  type WorkRecallResponse,
  type WorkRecordDto,
  type WorkSessionBindResponse,
  type WorkStreamResponse,
  type WorkUpdateResponse,
} from '@metis/protocol'
import {
  READ_ONLY_MCP_VERBS,
  SCHEMA_VERSION,
  WorkKernelError,
  canonicalizePathWithAncestors,
  createWorkKernel,
  createWorkMcpServer,
  isCoordinatorRun,
  type Clock,
  type ExecutorPort,
  type ExecutorRunHandle,
  type ExecutorStartRequest,
  type IntakeClassifier,
} from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  DefaultModelStore,
  MAX_WORK_HTTP_BODY_BYTES,
  MetisRoleRegistry,
  MetisSessionPolicyRegistry,
  MetisWorkService,
  WorkHttpError,
  buildWorkMermaidGraph,
  createWorkFetchHandler,
  enforceWorkIntentionalFriction,
  type MetisWorkHostRuntimeLike,
  type MetisWorkWorkspaceGitServiceLike,
} from '../dist/index.js'

function createManualClock(startIso: string): {
  readonly clock: Clock
  advanceMs(deltaMs: number): void
} {
  let currentMs = Date.parse(startIso)
  return {
    clock: {
      nowMs: () => currentMs,
      nowIso: () => new Date(currentMs).toISOString(),
    },
    advanceMs(deltaMs: number): void {
      currentMs += deltaMs
    },
  }
}

async function fetchJson<T>(
  handler: (request: Request) => Promise<Response>,
  path: string,
  init?: RequestInit,
): Promise<{ readonly status: number; readonly headers: Headers; readonly body: T }> {
  const res = await handler(new Request(`http://127.0.0.1${path}`, init))
  const text = await res.text()
  return {
    status: res.status,
    headers: res.headers,
    body: JSON.parse(text) as T,
  }
}

function postJson(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

describe('Phase 3A: Metis Work OS HTTP Service & Fetch Handler', () => {
  it('opens SQLite lazily on first request, supports full L1/L2/L3 CRUD, 404 ERR_NOT_FOUND, and clean dispose', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-crud-'))
    const metisHome = join(tempDir, 'metis-home')
    const ledgerPath = join(metisHome, 'work', 'ledger.sqlite')

    const service = new MetisWorkService({ metisHome })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Lazy open invariant: ZERO SQLite DB created until first /api/metis/work/* request
      assert.equal(service.isOpen(), false)
      assert.equal(existsSync(ledgerPath), false)

      // 2. GET /digest triggers lazy open and returns valid L2 digest
      const digestRes = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestRes.status, 200)
      assert.equal(digestRes.headers.get('cache-control'), 'no-store')
      assert.ok(digestRes.headers.get('content-type')?.includes('application/json'))
      assert.equal(service.isOpen(), true)
      assert.equal(existsSync(ledgerPath), true)
      assert.equal(digestRes.body.ok, true)
      assert.equal(digestRes.body.attentionLevel, 'L2')
      assert.equal(digestRes.body.counts.shaping, 0)
      assert.ok(digestRes.body.schemaVersion >= 1)
      assert.equal(digestRes.body.pool.humanPrioritySlots, 1)

      // 3. POST /items creates zero-workspace shaping Work
      const created = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Design personal study syllabus',
          summary: 'Zero-workspace learning plan',
          livingSpec: 'Cover spaced repetition and active recall',
          projectKey: 'study',
          cadence: 'decaying',
          acceptance: ['Syllabus covers 4 core chapters'],
          traits: { lens: 'learning' },
        }),
      )
      assert.equal(created.status, 201)
      assert.equal(created.body.outcome, 'created')
      assert.equal(created.body.work.status, 'shaping')
      assert.equal(created.body.work.workspaceMountId, null)
      assert.equal(created.body.card.workId, created.body.work.id)

      const parentId = created.body.work.id

      // Create child work
      const childCreated = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Chapter 1 flashcards',
          summary: 'FSRS flashcards for chapter 1',
          projectKey: 'study',
          parentId,
          status: 'ready',
          acceptance: ['30 flashcards drafted'],
        }),
      )
      assert.equal(childCreated.status, 201)
      const childId = childCreated.body.work.id

      // 4. GET /items with lens/cadence/projectKey filters
      const filtered = await fetchJson<WorkListResponse>(
        handler,
        `${METIS_WORK_ROUTES.items}?projectKey=study&lens=learning&cadence=decaying`,
      )
      assert.equal(filtered.status, 200)
      assert.equal(filtered.body.total, 1)
      assert.equal(filtered.body.works[0]?.id, parentId)
      assert.ok(filtered.body.cardsByWorkId[parentId])

      // 5. GET /item returns full L1/L2/L3 detail
      const detail = await fetchJson<WorkDetailResponse>(
        handler,
        `${METIS_WORK_ROUTES.item}?id=${parentId}`,
      )
      assert.equal(detail.status, 200)
      assert.equal(detail.body.work.id, parentId)
      assert.equal(detail.body.card.workId, parentId)
      assert.equal(detail.body.children.length, 1)
      assert.equal(detail.body.children[0]?.id, childId)
      assert.equal(detail.body.parents.length, 0)
      assert.equal(detail.body.parentProgress.total, 1)
      assert.equal(detail.body.mount, null)
      assert.equal(detail.body.linkedCwd, null)
      assert.ok(detail.body.events.length >= 1)

      // 6. CRITICAL 404 disambiguation: missing Work/Artifact/Run IDs MUST return 404 + code: 'ERR_NOT_FOUND'
      const missingItem = await fetchJson<WorkErrorResponse>(
        handler,
        `${METIS_WORK_ROUTES.item}?id=wrk_does_not_exist`,
      )
      assert.equal(missingItem.status, 404)
      assert.equal(missingItem.body.ok, false)
      assert.equal(missingItem.body.code, 'ERR_NOT_FOUND')

      const missingArtifact = await fetchJson<WorkErrorResponse>(
        handler,
        `${METIS_WORK_ROUTES.artifact}?id=art_does_not_exist&layer=l3`,
      )
      assert.equal(missingArtifact.status, 404)
      assert.equal(missingArtifact.body.code, 'ERR_NOT_FOUND')

      const missingRun = await fetchJson<WorkErrorResponse>(
        handler,
        `${METIS_WORK_ROUTES.askStatus}?runId=run_does_not_exist`,
      )
      assert.equal(missingRun.status, 404)
      assert.equal(missingRun.body.code, 'ERR_NOT_FOUND')

      const missingEventsWork = await fetchJson<WorkErrorResponse>(
        handler,
        `${METIS_WORK_ROUTES.events}?workId=wrk_does_not_exist`,
      )
      assert.equal(missingEventsWork.status, 404)
      assert.equal(missingEventsWork.body.code, 'ERR_NOT_FOUND')

      // 7. POST /item/update + optimistic lock conflict (409 ERR_CONFLICT)
      const updated = await fetchJson<WorkDetailResponse>(
        handler,
        METIS_WORK_ROUTES.itemUpdate,
        postJson({
          workId: parentId,
          livingSpec: 'Updated spec with memory curves',
          expectedRevision: 1,
        }),
      )
      assert.equal(updated.status, 200)
      assert.equal(updated.body.work.revision, 2)

      const staleRev = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.itemUpdate,
        postJson({
          workId: parentId,
          livingSpec: 'Stale write',
          expectedRevision: 1,
        }),
      )
      assert.equal(staleRev.status, 409)
      assert.equal(staleRev.body.code, 'ERR_CONFLICT')

      // 8. Method mismatch returns 405
      const badMethod = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.digest,
        postJson({}),
      )
      assert.equal(badMethod.status, 405)
      assert.equal(badMethod.body.code, 'METHOD_NOT_ALLOWED')
    } finally {
      await service.dispose()
      await service.dispose() // idempotent
      safeRemoveTree(tempDir)
    }
  })

  it('enforces server-side intentionalFriction on destructive & conflict actions and supports supersede, compost, inherit, review_rating & add_artifact', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-actions-'))
    const metisHome = join(tempDir, 'metis-home')

    // Deterministic intake classifier that flags titles containing "CONFLICT" against first match
    const intakeClassifier: IntakeClassifier = (candidate, matches) => {
      if (candidate.title.includes('CONFLICT') && matches[0]) {
        return {
          decision: 'contradicts',
          targetWorkId: matches[0].id,
          confidence: 0.92,
          conflictSummary: 'Direct architectural contradiction detected',
          proposedOptions: ['Supersede older work', 'Compost new work', 'Keep both'],
        }
      }
      return { decision: 'distinct', reason: 'distinct' }
    }

    const service = new MetisWorkService({ metisHome, intakeClassifier })
    const handler = createWorkFetchHandler(service)

    try {
      // Create base work + attach heritage decision & proof artifacts
      const base = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Storage engine SQLite WAL architecture',
          summary: 'Use SQLite WAL for local ledger storage',
          projectKey: 'kernel',
          status: 'ready',
        }),
      )
      assert.equal(base.status, 201)
      const baseId = base.body.work.id

      const artRes = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: baseId,
          action: 'add_artifact',
          artifact: {
            kind: 'decision',
            title: 'ADR WAL Decision',
            content: 'Full CAS decision markdown body: WAL mode + busy_timeout=5000.',
            l1Summary: 'SQLite WAL chosen for local concurrency',
            l2Detail: { tradeoffs: { durability: 'NORMAL' } },
          },
        }),
      )
      assert.equal(artRes.status, 200)
      const artId = artRes.body.artifact!.id

      // Verify GET /artifact L1 / L2 / L3 progressive reads + maxBytes truncation
      const artL1 = await fetchJson<WorkArtifactReadResponse>(
        handler,
        `${METIS_WORK_ROUTES.artifact}?id=${artId}&layer=l1`,
      )
      assert.equal(artL1.status, 200)
      assert.equal(artL1.body.cas, null)
      assert.deepEqual(artL1.body.artifact.l2Detail, {})

      const artL2 = await fetchJson<WorkArtifactReadResponse>(
        handler,
        `${METIS_WORK_ROUTES.artifact}?id=${artId}&layer=l2`,
      )
      assert.equal(artL2.status, 200)
      assert.equal(artL2.body.cas, null)
      assert.deepEqual(artL2.body.artifact.l2Detail, { tradeoffs: { durability: 'NORMAL' } })

      const artL3 = await fetchJson<WorkArtifactReadResponse>(
        handler,
        `${METIS_WORK_ROUTES.artifact}?id=${artId}&layer=l3`,
      )
      assert.equal(artL3.status, 200)
      assert.ok(artL3.body.cas)
      assert.equal(
        artL3.body.cas.content,
        'Full CAS decision markdown body: WAL mode + busy_timeout=5000.',
      )
      assert.equal(artL3.body.cas.truncated, false)

      // Trigger real IntakeFunnel contradiction
      const conflict = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'CONFLICT Storage engine SQLite WAL replacement with JSON files',
          summary: 'Replace SQLite WAL with flat JSON files',
          projectKey: 'kernel',
        }),
      )
      assert.equal(conflict.status, 201)
      assert.equal(conflict.body.outcome, 'contradiction_frozen')
      assert.equal(conflict.body.work.status, 'blocked')
      assert.equal(conflict.body.conflictWith?.id, baseId)
      assert.equal(conflict.body.card.l1.intentionalFriction, true)
      const conflictId = conflict.body.work.id

      // Intentional friction: `approve` on L3 conflict card without checkedItems -> 400
      const unconfirmedApprove = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictId,
          action: 'approve',
        }),
      )
      assert.equal(unconfirmedApprove.status, 400)
      assert.equal(unconfirmedApprove.body.code, 'INTENTIONAL_FRICTION_REQUIRED')
      assert.ok((unconfirmedApprove.body.requiredChecklist?.length ?? 0) > 0)

      // Intentional friction: `resolve_conflict` without frictionAck -> 400
      const unconfirmedResolve = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictId,
          action: 'resolve_conflict',
          resolution: 'supersede_peer',
        }),
      )
      assert.equal(unconfirmedResolve.status, 400)
      assert.equal(unconfirmedResolve.body.code, 'INTENTIONAL_FRICTION_REQUIRED')

      // `resolve_conflict` with frictionAck.confirmed = true -> 200, supersedes peer & unblocks self!
      const resolved = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictId,
          action: 'resolve_conflict',
          resolution: 'supersede_peer',
          frictionAck: { confirmed: true, reason: 'Confirmed new approach' },
        }),
      )
      assert.equal(resolved.status, 200)
      assert.equal(resolved.body.peerWork?.status, 'superseded')
      assert.equal(resolved.body.work.status, 'ready')

      // `inherit`: inherit heritage artifacts from superseded baseId into a fresh work
      const successor = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Next generation storage module',
          projectKey: 'kernel',
          skipDedup: true,
        }),
      )
      const successorId = successor.body.work.id

      const inherited = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: successorId,
          action: 'inherit',
          sourceWorkId: baseId,
        }),
      )
      assert.equal(inherited.status, 200)
      assert.equal(inherited.body.inheritResult?.inheritedArtifacts.length, 1)

      // `supersede` requires intentionalFriction
      const unconfirmedSupersede = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictId,
          action: 'supersede',
          newWorkId: successorId,
        }),
      )
      assert.equal(unconfirmedSupersede.status, 400)
      assert.equal(unconfirmedSupersede.body.code, 'INTENTIONAL_FRICTION_REQUIRED')

      const superseded = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictId,
          action: 'supersede',
          newWorkId: successorId,
          frictionAck: { confirmed: true, reason: 'Consolidated into successor' },
        }),
      )
      assert.equal(superseded.status, 200)
      assert.equal(superseded.body.work.status, 'superseded')

      // `compost` requires intentionalFriction (both missing and confirmed: false rejected!)
      const compostTarget = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({ title: 'Discardable spike', skipDedup: true }),
      )
      const compostId = compostTarget.body.work.id

      const badCompost1 = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({ workId: compostId, action: 'compost' }),
      )
      assert.equal(badCompost1.status, 400)
      assert.equal(badCompost1.body.code, 'INTENTIONAL_FRICTION_REQUIRED')

      const badCompost2 = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({ workId: compostId, action: 'compost', frictionAck: { confirmed: false } }),
      )
      assert.equal(badCompost2.status, 400)
      assert.equal(badCompost2.body.code, 'INTENTIONAL_FRICTION_REQUIRED')

      const goodCompost = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: compostId,
          action: 'compost',
          frictionAck: { confirmed: true, reason: 'Spike concluded' },
        }),
      )
      assert.equal(goodCompost.status, 200)
      assert.equal(goodCompost.body.work.status, 'composted')

      // `review_rating` on a decaying work
      const decaying = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Memorize FSRS algorithm',
          cadence: 'decaying',
          status: 'ready',
          skipDedup: true,
        }),
      )
      const rated = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: decaying.body.work.id,
          action: 'review_rating',
          rating: 'good',
        }),
      )
      assert.equal(rated.status, 200)
      assert.equal(rated.body.work.status, 'done')
      assert.equal(rated.body.work.cadenceState.reviewCount, 1)

      // GET /events exposes immutable event trail
      const events = await fetchJson<WorkEventsResponse>(
        handler,
        `${METIS_WORK_ROUTES.events}?workId=${compostId}`,
      )
      assert.equal(events.status, 200)
      assert.ok(events.body.events.some((e) => e.type === 'work.composted'))
      assert.ok(events.body.events.some((e) => e.type === 'signal.human_action'))
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('generates XSS-safe double-quoted Mermaid DAG without HTML tags and enforces edge cycle/404 checks', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-graph-'))
    const metisHome = join(tempDir, 'metis-home')
    const service = new MetisWorkService({ metisHome })
    const handler = createWorkFetchHandler(service)

    try {
      const a = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: '<script>alert("xss")</script><b>Core</b> [API] & (Auth)',
          projectKey: 'alpha',
          status: 'ready',
        }),
      )
      const b = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Downstream UI Integration',
          projectKey: 'beta',
          status: 'ready',
        }),
      )
      const aId = a.body.work.id
      const bId = b.body.work.id

      const addEdge = await fetchJson(
        handler,
        METIS_WORK_ROUTES.edges,
        postJson({ op: 'add', fromId: aId, toId: bId, kind: 'blocks', reason: 'API first' }),
      )
      assert.equal(addEdge.status, 200)

      // Cycle detection -> 400 ERR_CYCLE_DETECTED
      const cycleEdge = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.edges,
        postJson({ op: 'add', fromId: bId, toId: aId, kind: 'blocks' }),
      )
      assert.equal(cycleEdge.status, 400)
      assert.equal(cycleEdge.body.code, 'ERR_CYCLE_DETECTED')

      // GET /graph returns safe Mermaid without any HTML tags (`<` or `>`)
      const graph = await fetchJson<WorkGraphResponse>(handler, METIS_WORK_ROUTES.graph)
      assert.equal(graph.status, 200)
      assert.equal(graph.body.works.length, 2)
      assert.equal(graph.body.edges.length, 1)
      assert.ok(graph.body.mermaid.startsWith('flowchart LR\n'))
      assert.equal(graph.body.mermaid.includes('<'), false, 'Mermaid must contain zero HTML tags')
      assert.equal(graph.body.mermaid.includes('script'), false)
      assert.ok(graph.body.mermaid.includes(`n_${aId}["`))
      assert.ok(graph.body.mermaid.includes(`-->|"blocks"| n_${bId}`))

      // Remove nonexistent edge -> 404 ERR_NOT_FOUND
      const missingEdge = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.edges,
        postJson({ op: 'remove', fromId: aId, toId: bId, kind: 'contradicts' }),
      )
      assert.equal(missingEdge.status, 404)
      assert.equal(missingEdge.body.code, 'ERR_NOT_FOUND')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('handles in-situ read-only Q&A both without executor (503 EXECUTOR_UNAVAILABLE + recallHits) and with mock executor + promote', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-qa-'))
    const metisHome1 = join(tempDir, 'metis-home-no-exec')
    const metisHome2 = join(tempDir, 'metis-home-with-exec')

    // Part A: Without any live executor -> honest 503 EXECUTOR_UNAVAILABLE with recallHits & read-only bootContext
    const noExecService = new MetisWorkService({ metisHome: metisHome1 })
    const noExecHandler = createWorkFetchHandler(noExecService)

    // Part B: With mock ExecutorPort verifying read-only mechanical stripping + streaming status + promote
    const capturedRequests: ExecutorStartRequest[] = []
    const mockExecutor: ExecutorPort = {
      id: 'mock-qa-exec',
      capabilities: {
        isHuman: false,
        supportsStreaming: true,
        supportsMcp: true,
        supportedTiers: ['cheap_fast', 'standard', 'strong_reasoning'],
      },
      async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
        capturedRequests.push(req)
        const handle: ExecutorRunHandle = {
          runId: req.runId,
          executorId: 'mock-qa-exec',
          nativeHandle: `native_${req.runId}`,
        }
        queueMicrotask(() => {
          void (async () => {
            await req.onEvent({
              type: 'output',
              runId: req.runId,
              text: 'Answer part 1: ',
              ts: new Date().toISOString(),
            })
            await req.onEvent({
              type: 'completed',
              runId: req.runId,
              summary: 'Answer part 1: WAL checkpoint prevents lock contention.',
              ts: new Date().toISOString(),
            })
          })()
        })
        return handle
      },
      async deliver(): Promise<void> {},
      async stop(): Promise<void> {},
    }

    const withExecService = new MetisWorkService({
      metisHome: metisHome2,
      executor: mockExecutor,
    })
    const withExecHandler = createWorkFetchHandler(withExecService)

    try {
      // Part A
      const w1 = await fetchJson<WorkCreateResponse>(
        noExecHandler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'WAL checkpoint tuning',
          summary: 'Investigate SQLite WAL checkpoint contention under load',
        }),
      )
      const w1Id = w1.body.work.id

      const unavailable = await fetchJson<WorkErrorResponse>(
        noExecHandler,
        METIS_WORK_ROUTES.ask,
        postJson({
          workId: w1Id,
          question: 'WAL checkpoint',
        }),
      )
      assert.equal(unavailable.status, 503)
      assert.equal(unavailable.body.ok, false)
      assert.equal(unavailable.body.code, 'EXECUTOR_UNAVAILABLE')
      assert.equal(unavailable.body.dispatched, false)
      assert.ok((unavailable.body.recallHits?.length ?? 0) >= 1)
      assert.equal(unavailable.body.bootContext?.allowWorkspaceWrite, false)
      assert.deepEqual(unavailable.body.bootContext?.allowedMcpVerbs, READ_ONLY_MCP_VERBS)

      // Part B
      const w2 = await fetchJson<WorkCreateResponse>(
        withExecHandler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'WAL checkpoint tuning',
          summary: 'Investigate SQLite WAL checkpoint contention under load',
          projectKey: 'db',
        }),
      )
      const w2Id = w2.body.work.id

      const askRes = await fetchJson<WorkAskResponse>(
        withExecHandler,
        METIS_WORK_ROUTES.ask,
        postJson({
          workId: w2Id,
          question: 'Why does checkpoint stall writers?',
          quoteContext: {
            sourceKind: 'card',
            label: 'L2 Rationale',
            excerpt: 'WAL checkpoint contention under load',
          },
        }),
      )
      assert.equal(askRes.status, 200)
      assert.equal(askRes.body.dispatched, true)
      assert.ok(askRes.body.run)
      assert.equal(askRes.body.run.kind, 'ask')
      assert.equal(askRes.body.bootContext.allowWorkspaceWrite, false)
      assert.deepEqual(askRes.body.bootContext.allowedMcpVerbs, READ_ONLY_MCP_VERBS)

      // Verify executor received strictly read-only permissions & quoted context
      assert.equal(capturedRequests.length, 1)
      assert.equal(capturedRequests[0]?.allowWorkspaceWrite, false)
      assert.deepEqual(capturedRequests[0]?.allowedMcpVerbs, READ_ONLY_MCP_VERBS)
      assert.ok(capturedRequests[0]?.initialInput?.includes('[Quote: card (L2 Rationale)]'))

      // Wait briefly for microtask completion & poll GET /ask/status
      const runId = askRes.body.run.id
      let statusRes = await fetchJson<WorkAskStatusResponse>(
        withExecHandler,
        `${METIS_WORK_ROUTES.askStatus}?runId=${runId}`,
      )
      for (let i = 0; i < 20 && !statusRes.body.done; i += 1) {
        await new Promise((r) => setTimeout(r, 10))
        statusRes = await fetchJson<WorkAskStatusResponse>(
          withExecHandler,
          `${METIS_WORK_ROUTES.askStatus}?runId=${runId}`,
        )
      }
      assert.equal(statusRes.status, 200)
      assert.equal(statusRes.body.done, true)
      assert.equal(statusRes.body.run.status, 'completed')
      assert.equal(
        statusRes.body.answer,
        'Answer part 1: WAL checkpoint prevents lock contention.',
      )

      // Promote Q&A as note artifact
      const promotedNote = await fetchJson<WorkAskPromoteResponse>(
        withExecHandler,
        METIS_WORK_ROUTES.askPromote,
        postJson({
          workId: w2Id,
          runId,
          mode: 'note',
          title: 'WAL checkpoint Q&A note',
          content: statusRes.body.answer,
        }),
      )
      assert.equal(promotedNote.status, 200)
      assert.equal(promotedNote.body.mode, 'note')
      assert.equal(promotedNote.body.artifact?.kind, 'note')

      // Promote Q&A into new `discovered_from` Work via handback/intake
      const promotedWork = await fetchJson<WorkAskPromoteResponse>(
        withExecHandler,
        METIS_WORK_ROUTES.askPromote,
        postJson({
          workId: w2Id,
          runId,
          mode: 'spawn_work',
          title: 'Add passive WAL checkpoint telemetry',
          content: 'Emit metrics when WAL frame count exceeds 1000.',
        }),
      )
      assert.equal(promotedWork.status, 200)
      assert.equal(promotedWork.body.mode, 'spawn_work')
      assert.ok(promotedWork.body.work)
      assert.equal(promotedWork.body.work.projectKey, 'db')
      assert.equal(promotedWork.body.edge?.kind, 'discovered_from')
      assert.equal(promotedWork.body.edge?.fromId, promotedWork.body.work.id)
      assert.equal(promotedWork.body.edge?.toId, w2Id)
      assert.ok((promotedWork.body.handbackEventSeq ?? 0) > 0)
    } finally {
      await noExecService.dispose()
      await withExecService.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('runs hygiene (anchor drift, TTL compost, decaying reawaken), enforces mount path safety, and supports 2-char Chinese recall', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-hygiene-'))
    const metisHome = join(tempDir, 'metis-home')
    const projectDir = join(tempDir, 'safe-workspace')
    mkdirSync(projectDir, { recursive: true })
    const anchorFile = join(projectDir, 'spec.md')
    writeFileSync(anchorFile, 'version-1', 'utf8')

    const { clock, advanceMs } = createManualClock('2026-12-21T00:00:00.000Z')
    const service = new MetisWorkService({ metisHome, clock })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Create Chinese learning work for 2-char LIKE recall + FSRS decaying reawaken
      const zhWork = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: '深入学习操作系统原理',
          summary: '围绕虚拟内存与调度器做复习',
          projectKey: 'learn',
          cadence: 'decaying',
          status: 'ready',
        }),
      )
      const zhId = zhWork.body.work.id

      // 2-char Chinese recall ("学习") uses escaped LIKE fallback and finds the work!
      const recallRes = await fetchJson<WorkRecallResponse>(
        handler,
        `${METIS_WORK_ROUTES.recall}?q=${encodeURIComponent('学习')}&onlyFresh=1`,
      )
      assert.equal(recallRes.status, 200)
      assert.ok(recallRes.body.hits.some((h) => h.workId === zhId))

      // Mark decaying work done so hygiene can reawaken it after elapsed days
      await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({ workId: zhId, action: 'transition', toStatus: 'done' }),
      )

      // 2. Create work with file_exists anchor + expired TTL work
      const anchored = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Anchored work',
          status: 'ready',
          anchors: [{ kind: 'file_exists', target: join(projectDir, 'missing-file.txt') }],
        }),
      )
      const expired = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Expired TTL work',
          status: 'shaping',
          ttlAt: '2026-12-21T01:00:00.000Z',
        }),
      )

      // Advance clock by 5 days so TTL expires AND FSRS retrievability drops below 0.9
      advanceMs(5 * 24 * 60 * 60 * 1000)

      const hygiene = await fetchJson<WorkHygieneResponse>(
        handler,
        METIS_WORK_ROUTES.hygiene,
        postJson({}),
      )
      assert.equal(hygiene.status, 200)
      assert.ok(hygiene.body.anchors.staleWorkIds.includes(anchored.body.work.id))
      assert.ok(hygiene.body.composted.some((c) => c.work.id === expired.body.work.id))
      assert.ok(hygiene.body.cadences.reawakenedWorks.some((w) => w.id === zhId))

      // 3. Delayed mount safety: reject '/', '\0', METIS_HOME, and dataDir; allow safe projectDir
      const rootReject = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'mount', workId: zhId, driver: 'folder', rootPath: '/' }),
      )
      assert.equal(rootReject.status, 403)
      assert.equal(rootReject.body.code, 'ERR_WORKSPACE_PATH_ESCAPE')

      const nulReject = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'mount', workId: zhId, driver: 'folder', rootPath: `${projectDir}\0evil` }),
      )
      assert.equal(nulReject.status, 403)
      assert.equal(nulReject.body.code, 'ERR_WORKSPACE_PATH_ESCAPE')

      const homeReject = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'mount', workId: zhId, driver: 'folder', rootPath: metisHome }),
      )
      assert.equal(homeReject.status, 403)
      assert.equal(homeReject.body.code, 'ERR_WORKSPACE_PATH_ESCAPE')

      const dataDirReject = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({
          op: 'mount',
          workId: zhId,
          driver: 'folder',
          rootPath: join(metisHome, 'work'),
        }),
      )
      assert.equal(dataDirReject.status, 403)
      assert.equal(dataDirReject.body.code, 'ERR_WORKSPACE_PATH_ESCAPE')

      const ancestorOfHomeReject = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({
          op: 'mount',
          workId: zhId,
          driver: 'folder',
          rootPath: tempDir,
        }),
      )
      assert.equal(ancestorOfHomeReject.status, 403)
      assert.equal(ancestorOfHomeReject.body.code, 'ERR_WORKSPACE_PATH_ESCAPE')

      const safeMount = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'mount', workId: zhId, driver: 'folder', rootPath: projectDir }),
      )
      assert.equal(safeMount.status, 200)
      assert.equal(safeMount.body.op, 'mount')
      assert.equal(safeMount.body.mount?.driver, 'folder')
      assert.ok(safeMount.body.work.workspaceMountId)

      const unmounted = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'unmount', workId: zhId }),
      )
      assert.equal(unmounted.status, 200)
      assert.equal(unmounted.body.op, 'unmount')
      assert.equal(unmounted.body.work.workspaceMountId, null)
      assert.equal(unmounted.body.previousMountId, safeMount.body.mount?.id)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P0-1: blocks ALL intentional friction bypasses (updateItem destructive/conflict, non-destructive toStatus, conflict unblock, and omitted/partial checklist)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-p0-1-'))
    const metisHome = join(tempDir, 'metis-home')

    const intakeClassifier: IntakeClassifier = (candidate, matches) => {
      if (candidate.title.includes('CONFLICT') && matches[0]) {
        return {
          decision: 'contradicts',
          targetWorkId: matches[0].id,
          confidence: 0.95,
          conflictSummary: 'Direct architectural conflict',
          proposedOptions: ['Supersede peer', 'Compost self', 'Keep both'],
        }
      }
      return { decision: 'distinct', reason: 'distinct' }
    }

    const service = new MetisWorkService({ metisHome, intakeClassifier })
    const handler = createWorkFetchHandler(service)

    try {
      const base = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Primary auth architecture',
          summary: 'Cookie based auth',
          projectKey: 'auth',
          status: 'ready',
        }),
      )
      assert.equal(base.status, 201)
      const baseId = base.body.work.id

      // 1. updateItem MUST reject status: 'composted' and status: 'superseded'
      for (const forbiddenStatus of ['composted', 'superseded'] as const) {
        const res = await fetchJson<WorkErrorResponse>(
          handler,
          METIS_WORK_ROUTES.itemUpdate,
          postJson({ workId: baseId, status: forbiddenStatus }),
        )
        assert.equal(res.status, 400)
        assert.equal(res.body.code, 'INTENTIONAL_FRICTION_REQUIRED')
        assert.equal(res.body.requiresConfirmation, true)
      }

      // 2. performAction MUST reject toStatus: 'composted' | 'superseded' on ALL non-destructive actions
      const nonDestructiveActions = [
        'approve',
        'redirect',
        'defer',
        'takeover',
        'reopen',
        'transition',
      ] as const
      for (const action of nonDestructiveActions) {
        for (const forbiddenToStatus of ['composted', 'superseded'] as const) {
          const res = await fetchJson<WorkErrorResponse>(
            handler,
            METIS_WORK_ROUTES.action,
            postJson({
              workId: baseId,
              action,
              toStatus: forbiddenToStatus,
              frictionAck: { confirmed: true },
            }),
          )
          assert.equal(res.status, 400, `${action} -> ${forbiddenToStatus} must be rejected`)
          assert.equal(res.body.code, 'INTENTIONAL_FRICTION_REQUIRED')
        }
      }

      // Verify base work is still 'ready'
      const baseAfter = await fetchJson<WorkDetailResponse>(
        handler,
        `${METIS_WORK_ROUTES.item}?id=${baseId}`,
      )
      assert.equal(baseAfter.body.work.status, 'ready')

      // 3. Create conflict-frozen ('blocked') work with active contradicts edge & intentionalFriction === true
      const conflict = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'CONFLICT Primary auth architecture using bearer tokens',
          summary: 'Replace cookie auth with bearer tokens',
          projectKey: 'auth',
        }),
      )
      assert.equal(conflict.status, 201)
      assert.equal(conflict.body.outcome, 'contradiction_frozen')
      assert.equal(conflict.body.work.status, 'blocked')
      const conflictId = conflict.body.work.id
      const primaryChecklist =
        conflict.body.card.l1.actions.find((a) => a.primary)?.requiresChecklist ?? []
      assert.ok(primaryChecklist.length > 0)

      // 3a. updateItem cannot unblock conflict-frozen work
      const updateUnblock = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.itemUpdate,
        postJson({ workId: conflictId, status: 'ready' }),
      )
      assert.equal(updateUnblock.status, 400)
      assert.equal(updateUnblock.body.code, 'INTENTIONAL_FRICTION_REQUIRED')

      // 3b. NONE of approve/redirect/defer/takeover/reopen/transition can unblock conflict-frozen work
      //     (even when frictionAck.confirmed === true and checkedItems are supplied!)
      for (const action of nonDestructiveActions) {
        const res = await fetchJson<WorkErrorResponse>(
          handler,
          METIS_WORK_ROUTES.action,
          postJson({
            workId: conflictId,
            action,
            ...(action === 'transition' ? { toStatus: 'ready' } : {}),
            frictionAck: { confirmed: true, checkedItems: primaryChecklist },
            checkedItems: primaryChecklist,
          }),
        )
        assert.equal(res.status, 400, `${action} must not unblock conflict-frozen work`)
        assert.equal(res.body.code, 'INTENTIONAL_FRICTION_REQUIRED')
        assert.ok((res.body.requiredChecklist?.length ?? 0) > 0)
      }

      // Conflict work must STILL be blocked
      const stillBlocked = await fetchJson<WorkDetailResponse>(
        handler,
        `${METIS_WORK_ROUTES.item}?id=${conflictId}`,
      )
      assert.equal(stillBlocked.body.work.status, 'blocked')

      // 4. Direct enforceWorkIntentionalFriction check: removing `providedChecklist !== undefined` loophole!
      const highRiskCard: WorkGlassBoxCardDto = {
        ...conflict.body.card,
        l1: {
          ...conflict.body.card.l1,
          intentionalFriction: true,
          actions: [
            {
              id: 'approve',
              label: 'Approve',
              primary: true,
              requiresChecklist: ['Check impact', 'Check proofs'],
            },
            {
              id: 'compost',
              label: 'Compost',
              requiresChecklist: ['Check archive lessons', 'Check cancel live runs'],
            },
          ],
        },
      }

      // 4a. Destructive action with confirmed: true AND omitted checkedItems MUST FAIL!
      assert.throws(
        () =>
          enforceWorkIntentionalFriction(conflictId, 'compost', highRiskCard, {
            workId: conflictId,
            action: 'compost',
            frictionAck: { confirmed: true },
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkHttpError)
          assert.equal(err.status, 400)
          assert.equal(err.code, 'INTENTIONAL_FRICTION_REQUIRED')
          assert.deepEqual(err.extra?.requiredChecklist, [
            'Check archive lessons',
            'Check cancel live runs',
          ])
          assert.deepEqual(err.extra?.missingChecklistItems, [
            'Check archive lessons',
            'Check cancel live runs',
          ])
          return true
        },
      )

      // 4b. Destructive action with confirmed: true AND partial checkedItems MUST FAIL!
      assert.throws(
        () =>
          enforceWorkIntentionalFriction(conflictId, 'compost', highRiskCard, {
            workId: conflictId,
            action: 'compost',
            frictionAck: { confirmed: true, checkedItems: ['Check archive lessons'] },
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkHttpError)
          assert.equal(err.status, 400)
          assert.equal(err.code, 'INTENTIONAL_FRICTION_REQUIRED')
          assert.deepEqual(err.extra?.missingChecklistItems, ['Check cancel live runs'])
          return true
        },
      )

      // 4c. Destructive action with confirmed: true AND complete checkedItems succeeds!
      const okCompostAudit = enforceWorkIntentionalFriction(conflictId, 'compost', highRiskCard, {
        workId: conflictId,
        action: 'compost',
        frictionAck: {
          confirmed: true,
          checkedItems: ['Check archive lessons', 'Check cancel live runs'],
        },
      })
      assert.equal(okCompostAudit.enforced, true)
      assert.equal(okCompostAudit.checkedItems.length, 2)

      // 4d. Non-destructive blocked-unblock on intentionalFriction card (forceFriction: true) requires confirmed + checklist!
      assert.throws(
        () =>
          enforceWorkIntentionalFriction(
            conflictId,
            'redirect',
            highRiskCard,
            {
              workId: conflictId,
              action: 'redirect',
              frictionAck: { confirmed: true },
            },
            { forceFriction: true },
          ),
        (err: unknown) =>
          err instanceof WorkHttpError &&
          err.status === 400 &&
          err.code === 'INTENTIONAL_FRICTION_REQUIRED' &&
          Array.isArray(err.extra?.missingChecklistItems) &&
          err.extra.missingChecklistItems.length === 2,
      )
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P0-2: stops hanging live executor runs and releases humanPrioritySlots immediately on compost (incl. cascade) and resolve_conflict(compost_self)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-p0-2-'))
    const metisHome = join(tempDir, 'metis-home')

    const stoppedHandles: Array<{ readonly runId: string; readonly reason: string }> = []
    const hangingExecutor: ExecutorPort = {
      id: 'hanging-qa-exec',
      capabilities: {
        isHuman: false,
        supportsStreaming: true,
        supportsMcp: true,
        supportedTiers: ['cheap_fast', 'standard', 'strong_reasoning'],
      },
      async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
        return {
          runId: req.runId,
          executorId: 'hanging-qa-exec',
          nativeHandle: `native_${req.runId}`,
        }
      },
      async deliver(): Promise<void> {},
      async stop(
        handle: ExecutorRunHandle,
        reason: 'completed' | 'rotate' | 'park' | 'abort',
      ): Promise<void> {
        stoppedHandles.push({ runId: handle.runId, reason })
      },
    }

    const intakeClassifier: IntakeClassifier = (candidate, matches) => {
      if (candidate.title.includes('CONFLICT') && matches[0]) {
        return {
          decision: 'contradicts',
          targetWorkId: matches[0].id,
          confidence: 0.94,
          conflictSummary: 'Contradicts live work',
          proposedOptions: ['Supersede peer', 'Compost self', 'Keep both'],
        }
      }
      return { decision: 'distinct', reason: 'distinct' }
    }

    const service = new MetisWorkService({
      metisHome,
      executor: hangingExecutor,
      intakeClassifier,
    })
    const handler = createWorkFetchHandler(service)

    try {
      // Part 1: Direct compost stops hanging live ask run and immediately frees humanPrioritySlots
      const w1 = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({ title: 'Hanging Q&A target', status: 'ready', projectKey: 'ops' }),
      )
      const w1Id = w1.body.work.id

      const ask1 = await fetchJson<WorkAskResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId: w1Id, question: 'Will this run hang?' }),
      )
      assert.equal(ask1.status, 200)
      assert.equal(ask1.body.dispatched, true)
      const run1Id = ask1.body.run!.id

      const digestBusy1 = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestBusy1.body.pool.activeHuman, 1)
      assert.equal(digestBusy1.body.pool.availableHuman, 0)

      const compost1 = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: w1Id,
          action: 'compost',
          frictionAck: { confirmed: true, reason: 'No longer needed' },
        }),
      )
      assert.equal(compost1.status, 200)
      assert.equal(compost1.body.work.status, 'composted')
      assert.ok(compost1.body.compostResult?.cancelledRunIds.includes(run1Id))
      assert.ok(
        stoppedHandles.some((s) => s.runId === run1Id && s.reason === 'abort'),
        'executor.stop(abort) must be invoked on compost',
      )

      const digestFree1 = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestFree1.body.pool.activeHuman, 0)
      assert.equal(digestFree1.body.pool.availableHuman, 1)

      // Part 2: Cascading compost stops hanging live run on descendant work!
      const parent = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({ title: 'Parent work for cascade', status: 'ready', skipDedup: true }),
      )
      const child = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Child active work',
          parentId: parent.body.work.id,
          status: 'active',
          skipDedup: true,
        }),
      )
      const askChild = await fetchJson<WorkAskResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId: child.body.work.id, question: 'Child hanging run?' }),
      )
      assert.equal(askChild.status, 200)
      const childRunId = askChild.body.run!.id

      const compostCascade = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: parent.body.work.id,
          action: 'compost',
          cascade: true,
          frictionAck: { confirmed: true, reason: 'Cascade compost' },
        }),
      )
      assert.equal(compostCascade.status, 200)
      assert.ok(compostCascade.body.compostResult?.cancelledRunIds.includes(childRunId))
      assert.ok(
        stoppedHandles.some((s) => s.runId === childRunId && s.reason === 'abort'),
        'executor.stop(abort) must be invoked for cascaded child runs',
      )
      const digestFree2 = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestFree2.body.pool.activeHuman, 0)
      assert.equal(digestFree2.body.pool.availableHuman, 1)

      // Part 3: resolve_conflict(compost_self) stops hanging live run and frees human slot!
      const peer = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Cache invalidation strategy Redis pubsub',
          summary: 'Use Redis pubsub for cache invalidation',
          projectKey: 'cache',
          status: 'ready',
        }),
      )
      const conflicting = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'CONFLICT Cache invalidation strategy polling loop',
          summary: 'Use polling loop instead of Redis pubsub',
          projectKey: 'cache',
        }),
      )
      assert.equal(conflicting.body.outcome, 'contradiction_frozen')
      const conflictId = conflicting.body.work.id

      const askConflict = await fetchJson<WorkAskResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId: conflictId, question: 'Explain conflict tradeoffs' }),
      )
      assert.equal(askConflict.status, 200)
      const conflictRunId = askConflict.body.run!.id

      const digestBusy3 = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestBusy3.body.pool.activeHuman, 1)
      assert.equal(digestBusy3.body.pool.availableHuman, 0)

      const resolved = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictId,
          action: 'resolve_conflict',
          resolution: 'compost_self',
          frictionAck: { confirmed: true, reason: 'Keep peer Redis pubsub approach' },
        }),
      )
      assert.equal(resolved.status, 200)
      assert.equal(resolved.body.work.status, 'composted')
      assert.equal(resolved.body.peerWork?.id, peer.body.work.id)
      assert.ok(resolved.body.compostResult?.cancelledRunIds.includes(conflictRunId))
      assert.ok(
        stoppedHandles.some((s) => s.runId === conflictRunId && s.reason === 'abort'),
        'executor.stop(abort) must be invoked on resolve_conflict(compost_self)',
      )

      const digestFree3 = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestFree3.body.pool.activeHuman, 0)
      assert.equal(digestFree3.body.pool.availableHuman, 1)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P0-3: bounds 503 EXECUTOR_UNAVAILABLE recallHits snippet size so payload stays compact (< 16 KiB)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-p0-3-'))
    const metisHome = join(tempDir, 'metis-home')
    const service = new MetisWorkService({ metisHome })
    const handler = createWorkFetchHandler(service)

    try {
      const giantSummary = `WAL checkpoint deep dive ${'A'.repeat(25_000)}`
      const created = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: `WAL checkpoint ${'T'.repeat(500)}`,
          summary: giantSummary,
          livingSpec: giantSummary,
        }),
      )
      assert.equal(created.status, 201)

      const rawRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.ask}`, {
          ...postJson({ workId: created.body.work.id, question: 'WAL checkpoint' }),
        }),
      )
      assert.equal(rawRes.status, 503)
      const rawText = await rawRes.text()
      assert.ok(
        Buffer.byteLength(rawText, 'utf8') < 16 * 1024,
        `expected 503 payload < 16 KiB, got ${String(Buffer.byteLength(rawText, 'utf8'))} bytes`,
      )
      const parsed = JSON.parse(rawText) as WorkErrorResponse
      assert.equal(parsed.code, 'EXECUTOR_UNAVAILABLE')
      assert.ok((parsed.recallHits?.length ?? 0) >= 1)
      for (const hit of parsed.recallHits ?? []) {
        assert.ok(Buffer.byteLength(hit.snippet, 'utf8') <= 320)
        assert.ok(Buffer.byteLength(hit.title, 'utf8') <= 200)
      }
      assert.equal(parsed.bootContext?.allowWorkspaceWrite, false)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P1-2: expands leading tilde (~) and returns canonical realpath in mount while blocking ~ pointing into METIS_HOME', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-p1-2-'))
    const fakeHome = join(tempDir, 'home')
    const metisHome = join(fakeHome, '.metis')
    const safeProject = join(fakeHome, 'projects', 'alpha')
    const symlinkProject = join(fakeHome, 'projects', 'alpha-link')
    const symlinkIntoMetisHome = join(fakeHome, 'projects', 'escape-link')
    mkdirSync(safeProject, { recursive: true })
    mkdirSync(metisHome, { recursive: true })
    symlinkSync(safeProject, symlinkProject)
    symlinkSync(metisHome, symlinkIntoMetisHome)

    const service = new MetisWorkService({ metisHome, homeDir: fakeHome })
    const handler = createWorkFetchHandler(service)

    try {
      const created = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({ title: 'Tilde mount test work', status: 'ready' }),
      )
      const workId = created.body.work.id

      // ~/projects/alpha expands cleanly and stores canonical path
      const canonicalSafe = canonicalizePathWithAncestors(safeProject)
      const mountTilde = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'mount', workId, driver: 'folder', rootPath: '~/projects/alpha' }),
      )
      assert.equal(mountTilde.status, 200)
      assert.equal(mountTilde.body.mount?.rootPath, canonicalSafe)

      // Symlink ~/projects/alpha-link resolves and stores canonical target (not symlink path!)
      const mountSymlink = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'mount', workId, driver: 'folder', rootPath: '~/projects/alpha-link' }),
      )
      assert.equal(mountSymlink.status, 200)
      assert.equal(mountSymlink.body.mount?.rootPath, canonicalSafe)

      // ~ (ancestor of ~/.metis), ~/.metis, ~/.metis/work, and symlink into ~/.metis MUST be blocked with 403!
      for (const blockedPath of ['~', '~/.metis', '~/.metis/work', '~/projects/escape-link']) {
        const res = await fetchJson<WorkErrorResponse>(
          handler,
          METIS_WORK_ROUTES.mount,
          postJson({ op: 'mount', workId, driver: 'folder', rootPath: blockedPath }),
        )
        assert.equal(res.status, 403, `expected 403 for blocked mount path '${blockedPath}'`)
        assert.equal(res.body.code, 'ERR_WORKSPACE_PATH_ESCAPE')
      }
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P1-3 & P2: rejects non-positive int params, invalid action priorityScore, preserves non-executor askWork kernel errors, enforces 2 MiB body cap, and prefixes Mermaid reserved node IDs', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-p1-3-'))
    const metisHome = join(tempDir, 'metis-home')

    let nextAskError: Error | null = null
    const flakyExecutor: ExecutorPort = {
      id: 'flaky-exec',
      capabilities: {
        isHuman: false,
        supportsStreaming: true,
        supportsMcp: true,
        supportedTiers: ['cheap_fast', 'standard', 'strong_reasoning'],
      },
      async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
        if (nextAskError) {
          const err = nextAskError
          nextAskError = null
          throw err
        }
        return { runId: req.runId, executorId: 'flaky-exec', nativeHandle: req.runId }
      },
      async deliver(): Promise<void> {},
      async stop(): Promise<void> {},
    }

    const service = new MetisWorkService({ metisHome, executor: flakyExecutor })
    const handler = createWorkFetchHandler(service)

    try {
      const created = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({ title: 'Validation target', status: 'ready' }),
      )
      const workId = created.body.work.id

      const artRes = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId,
          action: 'add_artifact',
          artifact: { kind: 'note', title: 'Sample note', content: 'hello' },
        }),
      )
      const artifactId = artRes.body.artifact!.id

      // 1. parseClampedInt rejects <= 0 with 400 ERR_INVALID_INPUT
      for (const badPath of [
        `${METIS_WORK_ROUTES.digest}?limit=-5`,
        `${METIS_WORK_ROUTES.digest}?limit=0`,
        `${METIS_WORK_ROUTES.items}?limit=-1`,
        `${METIS_WORK_ROUTES.items}?limit=0`,
        `${METIS_WORK_ROUTES.graph}?limit=-3`,
        `${METIS_WORK_ROUTES.events}?limit=0`,
        `${METIS_WORK_ROUTES.recall}?q=validation&limit=-2`,
        `${METIS_WORK_ROUTES.artifact}?id=${artifactId}&layer=l3&maxBytes=-10`,
        `${METIS_WORK_ROUTES.artifact}?id=${artifactId}&layer=l3&maxBytes=0`,
      ]) {
        const res = await fetchJson<WorkErrorResponse>(handler, badPath)
        assert.equal(res.status, 400, `expected 400 for ${badPath}`)
        assert.equal(res.body.code, 'ERR_INVALID_INPUT')
      }

      // 2. POST /action rejects non-number / non-finite priorityScore with 400 ERR_INVALID_INPUT
      for (const badScore of ['high', null, true, {}]) {
        const res = await fetchJson<WorkErrorResponse>(
          handler,
          METIS_WORK_ROUTES.action,
          postJson({ workId, action: 'defer', priorityScore: badScore }),
        )
        assert.equal(res.status, 400, `expected 400 for priorityScore=${JSON.stringify(badScore)}`)
        assert.equal(res.body.code, 'ERR_INVALID_INPUT')
      }

      // 3. askWork preserves non-executor WorkKernelErrors instead of masking as 503 EXECUTOR_UNAVAILABLE!
      nextAskError = new WorkKernelError('ERR_SLOT_EXHAUSTED', 'All slots busy')
      const slotErr = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId, question: 'slot test' }),
      )
      assert.equal(slotErr.status, 409)
      assert.equal(slotErr.body.code, 'ERR_SLOT_EXHAUSTED')

      nextAskError = new WorkKernelError('ERR_INVALID_INPUT', 'Bad ask input')
      const inputErr = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId, question: 'input test' }),
      )
      assert.equal(inputErr.status, 400)
      assert.equal(inputErr.body.code, 'ERR_INVALID_INPUT')

      nextAskError = new WorkKernelError('ERR_NOT_FOUND', 'Target missing')
      const notFoundErr = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId, question: 'not found test' }),
      )
      assert.equal(notFoundErr.status, 404)
      assert.equal(notFoundErr.body.code, 'ERR_NOT_FOUND')

      // Genuine ERR_EXECUTOR_NOT_FOUND STILL maps cleanly to 503 EXECUTOR_UNAVAILABLE!
      const missingExecErr = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.ask,
        postJson({ workId, question: 'unknown exec', executorId: 'no-such-executor' }),
      )
      assert.equal(missingExecErr.status, 503)
      assert.equal(missingExecErr.body.code, 'EXECUTOR_UNAVAILABLE')
      assert.equal(missingExecErr.body.dispatched, false)

      // 4. Dedicated 2 MiB JSON body cap on Work routes -> 413 PAYLOAD_TOO_LARGE
      assert.equal(MAX_WORK_HTTP_BODY_BYTES, 2 * 1024 * 1024)
      const hugeBody = JSON.stringify({
        title: 'Oversized work',
        livingSpec: 'X'.repeat(MAX_WORK_HTTP_BODY_BYTES + 1024),
      })
      const tooLargeRes = await fetchJson<WorkErrorResponse>(handler, METIS_WORK_ROUTES.items, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: hugeBody,
      })
      assert.equal(tooLargeRes.status, 413)
      assert.equal(tooLargeRes.body.code, 'PAYLOAD_TOO_LARGE')

      // 5. P2: buildWorkMermaidGraph always prefixes node IDs with `n_` to avoid Mermaid reserved words
      const nowIso = '2026-12-21T00:00:00.000Z'
      const stubWork = (id: string, title: string): WorkRecordDto => ({
        id: id as WorkId,
        title,
        summary: '',
        livingSpec: '',
        status: 'ready',
        cadence: 'one_shot',
        cadenceState: {},
        autonomy: 'observe',
        prototypeMode: false,
        workspaceMountId: null,
        projectKey: null,
        acceptance: [],
        anchors: [],
        traits: {},
        priorityScore: 0,
        ttlAt: null,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      const reservedGraph = buildWorkMermaidGraph(
        [stubWork('end', 'Reserved end node'), stubWork('subgraph', 'Reserved subgraph node')],
        [
          {
            fromId: 'end' as WorkId,
            toId: 'subgraph' as WorkId,
            kind: 'blocks',
            reason: '',
            createdAt: nowIso,
          },
        ],
      )
      assert.ok(reservedGraph.includes('  n_end["Reserved end node · ready"]'))
      assert.ok(reservedGraph.includes('  n_subgraph["Reserved subgraph node · ready"]'))
      assert.ok(reservedGraph.includes('  n_end -->|"blocks"| n_subgraph'))
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('Phase 4B-1: serves Learning/Life/Evolution lenses, forgiving Life check-in, idempotent Double-Loop evolve, and strict 400/404 validation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-lenses-'))
    const metisHome = join(tempDir, 'metis-home')
    const { clock, advanceMs } = createManualClock('2026-12-01T08:00:00.000Z')
    const service = new MetisWorkService({ metisHome, clock })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Seed Learning works (decaying + blocks prerequisite)
      const prereq = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Linear algebra eigenvectors',
          cadence: 'decaying',
          status: 'ready',
          projectKey: 'study',
          cadenceState: {
            model: 'fsrs',
            stabilityDays: 5,
            targetRetrievability: 0.9,
            lastReviewedAt: '2026-11-20T08:00:00.000Z',
          },
          skipDedup: true,
        }),
      )
      assert.equal(prereq.status, 201)
      const prereqId = prereq.body.work.id

      const advanced = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Spectral theorem proof',
          cadence: 'decaying',
          status: 'shaping',
          projectKey: 'study',
          cadenceState: {
            model: 'fsrs',
            stabilityDays: 10,
            targetRetrievability: 0.9,
            lastReviewedAt: '2026-12-01T08:00:00.000Z',
          },
          skipDedup: true,
        }),
      )
      assert.equal(advanced.status, 201)
      const advancedId = advanced.body.work.id

      const edgeRes = await fetchJson(
        handler,
        METIS_WORK_ROUTES.edges,
        postJson({ op: 'add', fromId: prereqId, toId: advancedId, kind: 'blocks' }),
      )
      assert.equal(edgeRes.status, 200)

      const learningRes = await fetchJson<WorkLensResponse>(
        handler,
        `${METIS_WORK_ROUTES.lens}?kind=learning`,
      )
      assert.equal(learningRes.status, 200)
      assert.equal(learningRes.body.ok, true)
      assert.equal(learningRes.body.kind, 'learning')
      if (learningRes.body.kind === 'learning') {
        assert.equal(learningRes.body.view.lens, 'learning')
        assert.equal(learningRes.body.view.stats.total, 2)
        assert.equal(learningRes.body.view.stats.dueNowCount, 1)
        assert.equal(learningRes.body.view.dueNow[0]?.work.id, prereqId)
        assert.deepEqual(
          learningRes.body.view.prerequisiteFrontier.map((item) => item.work.id),
          [prereqId],
        )
      }

      // 2. Seed recurring Life habit + non-recurring Work for validation
      const habitCreated = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Evening walk 30m',
          cadence: 'recurring',
          status: 'ready',
          projectKey: 'life',
          cadenceState: { intervalDays: 1, gentle: true },
          traits: { pillar: 'health', lens: 'life' },
          skipDedup: true,
        }),
      )
      assert.equal(habitCreated.status, 201)
      const habitId = habitCreated.body.work.id

      const onceCreated = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'One-off chore',
          cadence: 'once',
          status: 'ready',
          skipDedup: true,
        }),
      )
      assert.equal(onceCreated.status, 201)
      const onceId = onceCreated.body.work.id

      const lifeBefore = await fetchJson<WorkLensResponse>(
        handler,
        `${METIS_WORK_ROUTES.lens}?kind=life`,
      )
      assert.equal(lifeBefore.status, 200)
      assert.equal(lifeBefore.body.kind, 'life')
      if (lifeBefore.body.kind === 'life') {
        assert.equal(lifeBefore.body.view.stats.totalRhythms, 1)
        assert.equal(lifeBefore.body.view.stats.dueForGentleNudgeCount, 1)
        assert.equal(lifeBefore.body.view.pillarSummary[0]?.pillar, 'health')
      }

      // Completed check-in #1 & #2 builds streak=2, best=2
      const checkIn1 = await fetchJson<WorkLifeCheckInResponse>(
        handler,
        METIS_WORK_ROUTES.checkin,
        postJson({ workId: habitId, outcome: 'completed', note: 'Sunny park loop' }),
      )
      assert.equal(checkIn1.status, 200)
      assert.equal(checkIn1.body.ok, true)
      assert.equal(checkIn1.body.outcome, 'completed')
      assert.equal(checkIn1.body.currentStreak, 1)
      assert.equal(checkIn1.body.bestStreak, 1)
      assert.equal(checkIn1.body.work.status, 'done')
      assert.equal(checkIn1.body.card.workId, habitId)
      assert.equal(checkIn1.body.event.type, 'life.checkin')

      advanceMs(25 * 60 * 60 * 1000)
      const checkIn2 = await fetchJson<WorkLifeCheckInResponse>(
        handler,
        METIS_WORK_ROUTES.checkin,
        postJson({ workId: habitId, outcome: 'completed' }),
      )
      assert.equal(checkIn2.status, 200)
      assert.equal(checkIn2.body.currentStreak, 2)
      assert.equal(checkIn2.body.bestStreak, 2)

      // Forgiving skip: resets currentStreak to 0, preserves bestStreak=2, increments skipCount, no extra Work created
      advanceMs(25 * 60 * 60 * 1000)
      const skipRes = await fetchJson<WorkLifeCheckInResponse>(
        handler,
        METIS_WORK_ROUTES.checkin,
        postJson({ workId: habitId, outcome: 'skipped', note: 'Recovering from cold' }),
      )
      assert.equal(skipRes.status, 200)
      assert.equal(skipRes.body.outcome, 'skipped')
      assert.equal(skipRes.body.currentStreak, 0)
      assert.equal(skipRes.body.bestStreak, 2)
      assert.equal(skipRes.body.work.status, 'done')

      const lifeAfterSkip = await fetchJson<WorkLensResponse>(
        handler,
        `${METIS_WORK_ROUTES.lens}?kind=life`,
      )
      assert.equal(lifeAfterSkip.status, 200)
      if (lifeAfterSkip.body.kind === 'life') {
        assert.equal(lifeAfterSkip.body.view.stats.totalRhythms, 1)
        assert.equal(lifeAfterSkip.body.view.stats.dueForGentleNudgeCount, 0)
        assert.equal(lifeAfterSkip.body.view.rhythms[0]?.skipCount, 1)
        assert.equal(lifeAfterSkip.body.view.rhythms[0]?.bestStreak, 2)
        assert.equal(lifeAfterSkip.body.view.rhythms[0]?.currentStreak, 0)
      }

      // Check-in 404 ERR_NOT_FOUND for unknown workId
      const missingCheckIn = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.checkin,
        postJson({ workId: 'wrk_missing_habit', outcome: 'completed' }),
      )
      assert.equal(missingCheckIn.status, 404)
      assert.equal(missingCheckIn.body.ok, false)
      assert.equal(missingCheckIn.body.code, 'ERR_NOT_FOUND')

      // Check-in 400 ERR_INVALID_INPUT for non-recurring workId, bad outcome, missing workId, non-string note
      const nonRecurringCheckIn = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.checkin,
        postJson({ workId: onceId, outcome: 'completed' }),
      )
      assert.equal(nonRecurringCheckIn.status, 400)
      assert.equal(nonRecurringCheckIn.body.code, 'ERR_INVALID_INPUT')

      for (const badBody of [
        { outcome: 'completed' },
        { workId: habitId, outcome: 'failed' },
        { workId: habitId, outcome: 'completed', note: 123 },
      ]) {
        const res = await fetchJson<WorkErrorResponse>(
          handler,
          METIS_WORK_ROUTES.checkin,
          postJson(badBody),
        )
        assert.equal(res.status, 400, `expected 400 for checkin body ${JSON.stringify(badBody)}`)
        assert.equal(res.body.code, 'ERR_INVALID_INPUT')
      }

      // 3. Seed friction signals (2x supersede in project 'platform') for Evolution Lens & Double-Loop evolve
      const mkWork = async (title: string): Promise<WorkId> => {
        const res = await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({ title, projectKey: 'platform', status: 'ready', skipDedup: true }),
        )
        assert.equal(res.status, 201)
        return res.body.work.id
      }
      const w1 = await mkWork('API draft v1')
      const w2 = await mkWork('API draft v2')
      const w3 = await mkWork('API draft v3')

      const sup1 = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: w1,
          action: 'supersede',
          newWorkId: w2,
          reason: 'Spec churn round 1',
          frictionAck: { confirmed: true },
        }),
      )
      assert.equal(sup1.status, 200)

      const sup2 = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: w2,
          action: 'supersede',
          newWorkId: w3,
          reason: 'Spec churn round 2',
          frictionAck: { confirmed: true },
        }),
      )
      assert.equal(sup2.status, 200)

      // GET /lens?kind=evolution detects supersede_churn:platform
      const evoLens = await fetchJson<WorkLensResponse>(
        handler,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&windowDays=30&minOccurrences=2`,
      )
      assert.equal(evoLens.status, 200)
      assert.equal(evoLens.body.kind, 'evolution')
      if (evoLens.body.kind === 'evolution') {
        assert.equal(evoLens.body.view.windowDays, 30)
        assert.equal(evoLens.body.view.minOccurrences, 2)
        assert.ok(
          evoLens.body.view.clusters.some((c) => c.patternKey === 'supersede_churn:platform'),
        )
        assert.equal(evoLens.body.view.openMetaWorks.length, 0)
        assert.equal(evoLens.body.view.stats.unaddressedClusterCount, 1)
      }

      // POST /evolve dry-run (propose omitted / false) creates ZERO MetaWorks
      const evolvePreview = await fetchJson<WorkEvolveResponse>(
        handler,
        METIS_WORK_ROUTES.evolve,
        postJson({ propose: false, windowDays: 30, minOccurrences: 2 }),
      )
      assert.equal(evolvePreview.status, 200)
      assert.equal(evolvePreview.body.ok, true)
      assert.equal(evolvePreview.body.proposed, false)
      assert.equal(evolvePreview.body.createdWorks.length, 0)
      assert.ok(
        evolvePreview.body.clusters.some((c) => c.patternKey === 'supersede_churn:platform'),
      )

      // POST /evolve with empty body also succeeds as dry-run preview
      const evolveEmpty = await fetchJson<WorkEvolveResponse>(handler, METIS_WORK_ROUTES.evolve, {
        method: 'POST',
      })
      assert.equal(evolveEmpty.status, 200)
      assert.equal(evolveEmpty.body.proposed, false)

      // POST /evolve with propose: true creates 1 MetaWork in shaping status
      const evolvePropose1 = await fetchJson<WorkEvolveResponse>(
        handler,
        METIS_WORK_ROUTES.evolve,
        postJson({ propose: true, windowDays: 30, minOccurrences: 2 }),
      )
      assert.equal(evolvePropose1.status, 200)
      assert.equal(evolvePropose1.body.proposed, true)
      assert.equal(evolvePropose1.body.createdWorks.length, 1)
      assert.equal(evolvePropose1.body.createdWorks[0]?.status, 'shaping')
      assert.equal(evolvePropose1.body.createdWorks[0]?.traits.metaWork, true)
      assert.equal(
        evolvePropose1.body.createdWorks[0]?.traits.frictionPattern,
        'supersede_churn:platform',
      )
      assert.deepEqual(evolvePropose1.body.skippedPatterns, [])
      assert.equal(evolvePropose1.body.view.openMetaWorks.length, 1)
      assert.equal(evolvePropose1.body.view.unaddressedClusters.length, 0)

      // Second POST /evolve with propose: true is strictly idempotent
      const evolvePropose2 = await fetchJson<WorkEvolveResponse>(
        handler,
        METIS_WORK_ROUTES.evolve,
        postJson({ propose: true, windowDays: 30, minOccurrences: 2 }),
      )
      assert.equal(evolvePropose2.status, 200)
      assert.equal(evolvePropose2.body.proposed, true)
      assert.equal(evolvePropose2.body.createdWorks.length, 0)
      assert.deepEqual(evolvePropose2.body.skippedPatterns, ['supersede_churn:platform'])
      assert.equal(evolvePropose2.body.view.openMetaWorks.length, 1)

      // 4. Strict 400 ERR_INVALID_INPUT validation on /lens and /evolve + 405 method guards
      for (const badLensPath of [
        METIS_WORK_ROUTES.lens,
        `${METIS_WORK_ROUTES.lens}?kind=invalid`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&windowDays=0`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&windowDays=-7`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&windowDays=NaN`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&windowDays=Infinity`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&windowDays=1.5`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&minOccurrences=0`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&minOccurrences=-2`,
        `${METIS_WORK_ROUTES.lens}?kind=evolution&minOccurrences=NaN`,
      ]) {
        const res = await fetchJson<WorkErrorResponse>(handler, badLensPath)
        assert.equal(res.status, 400, `expected 400 for ${badLensPath}`)
        assert.equal(res.body.ok, false)
        assert.equal(res.body.code, 'ERR_INVALID_INPUT')
      }

      for (const badEvolveBody of [
        { propose: 'yes' },
        { windowDays: 0 },
        { windowDays: -5 },
        { windowDays: 2.5 },
        { windowDays: '30' },
        { minOccurrences: 0 },
        { minOccurrences: -1 },
        { minOccurrences: 1.5 },
        { minOccurrences: null },
      ]) {
        const res = await fetchJson<WorkErrorResponse>(
          handler,
          METIS_WORK_ROUTES.evolve,
          postJson(badEvolveBody),
        )
        assert.equal(
          res.status,
          400,
          `expected 400 for evolve body ${JSON.stringify(badEvolveBody)}`,
        )
        assert.equal(res.body.ok, false)
        assert.equal(res.body.code, 'ERR_INVALID_INPUT')
      }

      // Programmatic non-finite numbers also rejected directly on MetisWorkService
      assert.throws(
        () => service.getLens({ kind: 'evolution', windowDays: Number.NaN }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
      await assert.rejects(
        () => service.evolve({ minOccurrences: Number.POSITIVE_INFINITY }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )

      // Method mismatch returns 405
      const badLensMethod = await fetchJson<WorkErrorResponse>(
        handler,
        `${METIS_WORK_ROUTES.lens}?kind=learning`,
        postJson({}),
      )
      assert.equal(badLensMethod.status, 405)
      assert.equal(badLensMethod.body.code, 'METHOD_NOT_ALLOWED')

      const badCheckInMethod = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.checkin,
      )
      assert.equal(badCheckInMethod.status, 405)
      assert.equal(badCheckInMethod.body.code, 'METHOD_NOT_ALLOWED')

      const badEvolveMethod = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.evolve,
      )
      assert.equal(badEvolveMethod.status, 405)
      assert.equal(badEvolveMethod.body.code, 'METHOD_NOT_ALLOWED')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('Stage 5A Bridge APIs: unified 6-slot pending merge, sparse causal clusters, bind/coordinator/packs, and 409 locked livingSpec guard', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-bridge-5a-'))
    const metisHome = join(tempDir, 'metis-home')
    const { clock, advanceMs } = createManualClock('2026-12-21T15:00:00.000Z')

    const mockSessions: HostSessionSummary[] = [
      {
        sessionId: 'sess_main_1',
        engineId: 'dsh',
        protocol: 'dsh',
        cwd: '/workspaces/metis',
        title: 'Metis Auth Refactor',
        state: 'running',
        archived: false,
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        lastActivityMs: Date.parse('2026-12-21T15:01:00.000Z'),
        pendingPermissions: [
          {
            requestId: 'perm_1',
            toolName: 'bash',
            command: 'rm -rf ./tmp-cache',
            title: '请求清理构建缓存',
            reason: '需要清理临时目录',
            createdAtMs: Date.parse('2026-12-21T15:02:00.000Z'),
          },
        ],
        capabilities: { ...DEFAULT_HOST_RUNTIME_CAPABILITIES },
      },
      {
        sessionId: 'sess_sub_1',
        engineId: 'dsh',
        protocol: 'dsh',
        cwd: '/workspaces/metis',
        title: 'Contract Audit',
        state: 'running',
        archived: false,
        origin: 'subagent',
        parentSessionId: 'sess_main_1',
        subagentMode: 'continuable',
        subagentLabel: '接口审计子代理',
        model: 'deepseek-chat',
        pendingQuestions: [
          {
            requestId: 'q_form_1',
            sessionId: 'sess_sub_1',
            mode: 'form',
            title: '补充目标环境变量',
            message: '请选择测试环境配置',
            schema: {
              type: 'object',
              properties: {
                env: { type: 'string', enum: ['staging', 'prod'] },
              },
              required: ['env'],
            },
            createdAtMs: Date.parse('2026-12-21T15:03:00.000Z'),
          },
        ],
        capabilities: { ...DEFAULT_HOST_RUNTIME_CAPABILITIES },
      },
      {
        sessionId: 'sess_standalone_q',
        engineId: 'acp:codex',
        protocol: 'acp',
        cwd: '/workspaces/hub',
        title: 'Hub Deploy Check',
        state: 'question',
        archived: false,
        pendingQuestions: [
          {
            requestId: 'q_choice_1',
            sessionId: 'sess_standalone_q',
            mode: 'choice',
            prompt: '是否跳过镜像重建直接发布？',
            createdAtMs: Date.parse('2026-12-21T15:02:30.000Z'),
          },
        ],
        capabilities: { ...DEFAULT_HOST_RUNTIME_CAPABILITIES },
      },
    ]

    const service = new MetisWorkService({
      metisHome,
      clock,
      hostRuntime: {
        async createSession() {
          throw new Error('unused')
        },
        async sendPrompt() {
          throw new Error('unused')
        },
        async cancelSession() {
          throw new Error('unused')
        },
        async archiveSession() {
          throw new Error('unused')
        },
        async getSessionEvents() {
          throw new Error('unused')
        },
        async listSessions() {
          return { sessions: mockSessions }
        },
      },
    })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Create works across workspaces:
      //    - wA (metis) blocks wB (hub) -> connected cross-workspace cluster
      //    - wA has 2 parent_of subtasks (1 done, 1 ready) -> subtaskProgress { done: 1, total: 2 }
      //    - wReview (metis, status='review') -> async work_review pending item + standalone
      //    - wConflictA contradicts wConflictB -> blocking work_conflict pending item + cluster
      //    - wDone (done within 24h) -> autoCompletedRecentCount === 1
      const wA = (
        await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({
            title: '升级身份认证协议',
            livingSpec: 'Initial spec',
            projectKey: 'metis',
            status: 'active',
            skipDedup: true,
          }),
        )
      ).body.work

      const wB = (
        await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({
            title: '同步 Hub 鉴权校验',
            projectKey: 'hub',
            status: 'ready',
            skipDedup: true,
          }),
        )
      ).body.work

      // Add blocks edge across metis -> hub
      await fetchJson(
        handler,
        METIS_WORK_ROUTES.edges,
        postJson({ op: 'add', fromId: wA.id, toId: wB.id, kind: 'blocks' }),
      )

      // Add two subtasks under wA (1 done, 1 ready)
      await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: '完成签名单元测试',
          projectKey: 'metis',
          parentId: wA.id,
          status: 'done',
          skipDedup: true,
        }),
      )
      await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: '更新服务端验签中间件',
          projectKey: 'metis',
          parentId: wA.id,
          status: 'ready',
          skipDedup: true,
        }),
      )

      // Standalone review work (no causal edges)
      const wReview = (
        await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({
            title: '整理架构设计备忘录',
            projectKey: 'docs',
            status: 'review',
            acceptance: ['完成核心章节'],
            skipDedup: true,
          }),
        )
      ).body.work

      // Contradicting pair -> conflict pending interaction
      const wConflictA = (
        await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({
            title: '保留旧版轮询接口',
            projectKey: 'metis',
            status: 'blocked',
            skipDedup: true,
          }),
        )
      ).body.work
      const wConflictB = (
        await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({
            title: '立即下线旧版轮询接口',
            projectKey: 'metis',
            status: 'active',
            skipDedup: true,
          }),
        )
      ).body.work
      await fetchJson(
        handler,
        METIS_WORK_ROUTES.edges,
        postJson({
          op: 'add',
          fromId: wConflictA.id,
          toId: wConflictB.id,
          kind: 'contradicts',
          reason: '轮询接口去留存在冲突',
        }),
      )

      // 2. Test item/update lockSpec + workspaces + 409 ERR_CONFLICT on non-human overwrite
      advanceMs(2_000)
      const lockRes = await fetchJson<WorkUpdateResponse>(
        handler,
        METIS_WORK_ROUTES.itemUpdate,
        postJson({
          workId: wA.id,
          livingSpec: '人工确认的最终认证规范',
          lockSpec: true,
          workspaces: ['metis', 'protocol'],
        }),
      )
      assert.equal(lockRes.status, 200)
      assert.equal(lockRes.body.work.traits.specLockedByUser, true)
      assert.equal(typeof lockRes.body.work.traits.specLockedAt, 'string')
      assert.deepEqual(lockRes.body.work.traits.workspaces, ['metis', 'protocol'])

      const agentOverwrite = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.itemUpdate,
        postJson({
          workId: wA.id,
          livingSpec: 'Agent trying to overwrite locked spec',
          actor: 'mcp:worker',
        }),
      )
      assert.equal(agentOverwrite.status, 409)
      assert.equal(agentOverwrite.body.ok, false)
      assert.equal(agentOverwrite.body.code, 'ERR_CONFLICT')

      // 3. Test POST /api/metis/work/bind (404 on missing workId, bind, re-bind, unbind)
      const missingBind = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.bind,
        postJson({ action: 'bind', sessionId: 'sess_main_1', workId: 'wrk_does_not_exist' }),
      )
      assert.equal(missingBind.status, 404)
      assert.equal(missingBind.body.code, 'ERR_NOT_FOUND')

      const boundRes = await fetchJson<WorkSessionBindResponse>(
        handler,
        METIS_WORK_ROUTES.bind,
        postJson({ action: 'bind', sessionId: 'sess_main_1', workId: wA.id }),
      )
      assert.equal(boundRes.status, 200)
      assert.equal(boundRes.body.bound, true)
      assert.equal(boundRes.body.sessionBindings.sess_main_1, wA.id)

      // Bind & immediately unbind a temporary session
      await fetchJson<WorkSessionBindResponse>(
        handler,
        METIS_WORK_ROUTES.bind,
        postJson({ action: 'bind', sessionId: 'sess_temp', workId: wReview.id }),
      )
      const unbindRes = await fetchJson<WorkSessionBindResponse>(
        handler,
        METIS_WORK_ROUTES.bind,
        postJson({ action: 'unbind', sessionId: 'sess_temp' }),
      )
      assert.equal(unbindRes.status, 200)
      assert.equal(unbindRes.body.bound, false)
      assert.equal(unbindRes.body.sessionBindings.sess_temp, undefined)

      // 4. Test POST & GET /api/metis/work/coordinator (and confirm it NEVER pollutes digest.activeRuns!)
      const coordGlobal = await fetchJson<WorkCoordinatorResponse>(
        handler,
        METIS_WORK_ROUTES.coordinator,
        postJson({ scopeKey: 'global', sessionId: 'sess_copilot_global_1' }),
      )
      assert.equal(coordGlobal.status, 200)
      assert.equal(coordGlobal.body.sessionId, 'sess_copilot_global_1')
      assert.equal(coordGlobal.body.rotated, false)

      advanceMs(1_000)
      const coordGlobalRotated = await fetchJson<WorkCoordinatorResponse>(
        handler,
        METIS_WORK_ROUTES.coordinator,
        postJson({ scopeKey: 'global', sessionId: 'sess_copilot_global_2', rotate: true }),
      )
      assert.equal(coordGlobalRotated.status, 200)
      assert.equal(coordGlobalRotated.body.rotated, true)
      assert.equal(coordGlobalRotated.body.previousSessionId, 'sess_copilot_global_1')

      await fetchJson<WorkCoordinatorResponse>(
        handler,
        METIS_WORK_ROUTES.coordinator,
        postJson({ scopeKey: 'workspace:metis', sessionId: 'sess_copilot_metis_1' }),
      )

      const coordGet = await fetchJson<WorkCoordinatorResponse>(
        handler,
        `${METIS_WORK_ROUTES.coordinator}?scopeKey=global`,
      )
      assert.equal(coordGet.status, 200)
      assert.equal(coordGet.body.sessionId, 'sess_copilot_global_2')
      assert.deepEqual(coordGet.body.coordinatorSessions, {
        global: 'sess_copilot_global_2',
        'workspace:metis': 'sess_copilot_metis_1',
      })

      const digestCheck = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestCheck.status, 200)
      assert.equal(
        digestCheck.body.activeRuns.length,
        0,
        'coordinator router runs must never pollute worker activeRuns',
      )

      // 5. Test GET & POST /api/metis/work/packs (retired: GET returns [], POST returns 410 Gone)
      const packsInitial = await fetchJson<WorkPacksResponse>(handler, METIS_WORK_ROUTES.packs)
      assert.equal(packsInitial.status, 200)
      assert.deepEqual(packsInitial.body.installedPacks, [])

      const packInstall = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.packs,
        postJson({ action: 'install', packId: 'spaced_review' }),
      )
      assert.equal(packInstall.status, 410)
      assert.equal(packInstall.body.code, 'ERR_CAPABILITY_PACKS_RETIRED')

      const badPack = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.packs,
        postJson({ action: 'install', packId: 'nonexistent_pack' }),
      )
      assert.equal(badPack.status, 410)
      assert.equal(badPack.body.code, 'ERR_CAPABILITY_PACKS_RETIRED')

      // 6. Test GET /api/metis/work/bridge unified snapshot
      const bridgeRes = await fetchJson<WorkBridgeResponse>(handler, METIS_WORK_ROUTES.bridge)
      assert.equal(bridgeRes.status, 200)
      const bridge = bridgeRes.body
      assert.equal(bridge.ok, true)
      assert.equal(bridge.schemaVersion, SCHEMA_VERSION)

      // Telemetry counts
      assert.equal(bridge.telemetry.runningSessions, 1)
      assert.equal(bridge.telemetry.runningSubagents, 1)
      assert.equal(bridge.telemetry.pendingBlockingCount, 4) // 1 work_conflict + 1 approval + 1 form + 1 choice
      assert.equal(bridge.telemetry.pendingAsyncCount, 1) // 1 work_review
      assert.equal(bridge.telemetry.autoCompletedRecentCount, 1) // 1 done subtask
      assert.ok(bridge.telemetry.activeWorkspacesCount >= 3)

      // 6-slot unified pendingInteractions (blocking first, async last)
      assert.equal(bridge.pendingInteractions.length, 5)
      assert.equal(bridge.pendingInteractions[0]?.blocking, true)
      assert.equal(bridge.pendingInteractions[4]?.blocking, false)
      assert.equal(bridge.pendingInteractions[4]?.kind, 'work_review')
      assert.equal(bridge.pendingInteractions[4]?.payload.kind, 'review')

      const approvalItem = bridge.pendingInteractions.find((p) => p.kind === 'session_approval')
      assert.ok(approvalItem)
      assert.equal(approvalItem.source.workId, wA.id)
      assert.equal(approvalItem.source.sessionId, 'sess_main_1')
      assert.equal(approvalItem.payload.kind, 'approval')
      if (approvalItem.payload.kind === 'approval') {
        assert.equal(approvalItem.payload.riskLevel, 'destructive')
      }

      const subFormItem = bridge.pendingInteractions.find((p) => p.kind === 'session_elicitation')
      assert.ok(subFormItem)
      assert.equal(subFormItem.source.workId, wA.id) // inherited from parent session binding!
      assert.equal(subFormItem.source.subagentId, 'sess_sub_1')
      assert.equal(subFormItem.source.subagentTitle, '接口审计子代理')
      assert.equal(subFormItem.payload.kind, 'form')

      const conflictItem = bridge.pendingInteractions.find((p) => p.kind === 'work_conflict')
      assert.ok(conflictItem)
      assert.equal(conflictItem.payload.kind, 'compare')
      assert.equal(conflictItem.actions.every((a) => a.requiresConfirmation === true), true)

      // Connected clusters (strictly blocks | supersedes | contradicts) vs standaloneWorks
      assert.equal(bridge.connectedClusters.length, 2)
      const authCluster = bridge.connectedClusters.find((c) =>
        c.nodes.some((n) => n.work.id === wA.id),
      )
      assert.ok(authCluster)
      assert.equal(authCluster.nodes.length, 2)
      assert.equal(authCluster.edges.length, 1)
      assert.equal(authCluster.edges[0]?.kind, 'blocks')
      assert.ok(authCluster.workspaces.includes('metis'))
      assert.ok(authCluster.workspaces.includes('hub'))
      assert.deepEqual(authCluster.subtaskProgress, { done: 1, total: 2 })
      assert.equal(authCluster.boundSessions.length, 1)
      assert.equal(authCluster.boundSessions[0]?.sessionId, 'sess_main_1')
      assert.equal(authCluster.activeSubagents.length, 1)
      assert.equal(authCluster.activeSubagents[0]?.sessionId, 'sess_sub_1')

      // Standalone works exclude subtasks already rolled into wA and include unconnected wReview
      assert.equal(bridge.standaloneWorks.length, 1)
      assert.equal(bridge.standaloneWorks[0]?.work.id, wReview.id)

      // Bindings, coordinators, packs, and Chinese feed
      assert.deepEqual(bridge.sessionBindings, { sess_main_1: wA.id })
      assert.deepEqual(bridge.coordinatorSessions, {
        global: 'sess_copilot_global_2',
        'workspace:metis': 'sess_copilot_metis_1',
      })
      assert.deepEqual(bridge.installedPacks, [])
      assert.ok(bridge.recentAutonomousFeed.length > 0)
      assert.ok(bridge.recentAutonomousFeed.length <= 20)
      for (const item of bridge.recentAutonomousFeed) {
        assert.ok(item.summary.length > 0)
        assert.equal(/compost|andon|outbox|watermark|fsrs/i.test(item.summary), false)
      }
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P1-5 regression: 65 newer coordinator scopes never evict real active execute runs from getDigest().activeRuns or MCP work_query(status)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p1-5-'))
    const metisHome = join(tempDir, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const { clock, advanceMs } = createManualClock('2026-12-21T16:00:00.000Z')

    // Seed 1 active execute run BEFORE 65 newer coordinator scopes
    const seedKernel = createWorkKernel({ dataDir, clock })
    let realRunId = ''
    try {
      const work = (
        await seedKernel.createWork({
          title: 'Active migration worker',
          projectKey: 'metis',
          status: 'active',
          skipDedup: true,
        })
      ).work
      const realRun = seedKernel.startRun({
        workId: work.id,
        kind: 'execute',
        executorId: 'dsh',
        status: 'running',
        summary: 'Running schema verification',
      })
      realRunId = realRun.id

      for (let i = 1; i <= 65; i += 1) {
        advanceMs(1_000)
        seedKernel.setCoordinatorSession(
          `workspace:repo-${String(i).padStart(2, '0')}`,
          `sess_coord_${i}`,
        )
      }

      // Assert MCP work_query(status) includes realRun and 0 coordinator runs
      const mcp = createWorkMcpServer(seedKernel, { role: 'worker' })
      const mcpStatus = (await mcp.callTool('work_query', { op: 'status' })) as {
        readonly activeRuns: readonly {
          readonly id: string
          readonly kind: string
          readonly workId: string | null
          readonly executorId: string
        }[]
      }
      assert.equal(mcpStatus.activeRuns.length, 1)
      assert.equal(mcpStatus.activeRuns[0]?.id, realRunId)
      assert.equal(
        mcpStatus.activeRuns.some((r) => r.kind === 'router' && r.workId === null),
        false,
      )
    } finally {
      seedKernel.close()
    }

    const service = new MetisWorkService({ metisHome, clock })
    const handler = createWorkFetchHandler(service)
    try {
      const digestRes = await fetchJson<WorkDigestResponse>(handler, METIS_WORK_ROUTES.digest)
      assert.equal(digestRes.status, 200)
      assert.equal(digestRes.body.activeRuns.length, 1)
      assert.equal(digestRes.body.activeRuns[0]?.id, realRunId)
      assert.equal(
        digestRes.body.activeRuns.some((r) => isCoordinatorRun(r)),
        false,
      )

      const coordRes = await fetchJson<WorkCoordinatorResponse>(
        handler,
        METIS_WORK_ROUTES.coordinator,
      )
      assert.equal(coordRes.status, 200)
      assert.equal(Object.keys(coordRes.body.coordinatorSessions).length, 65)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('P1-7 regression: high-risk irreversible review & conflict checklists are crisp Chinese with zero L2/English jargon and pass POST /api/metis/work/action cleanly', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-p1-7-'))
    const metisHome = join(tempDir, 'metis-home')
    const { clock } = createManualClock('2026-12-21T17:00:00.000Z')

    const intakeClassifier: IntakeClassifier = (candidate, matches) => {
      if (candidate.title.includes('CONFLICT') && matches[0]) {
        return {
          decision: 'contradicts',
          targetWorkId: matches[0].id,
          confidence: 0.95,
          conflictSummary: '方案存在互斥冲突',
          proposedOptions: ['采用新方案', '放弃新方案'],
        }
      }
      return { decision: 'distinct', reason: 'distinct' }
    }

    const service = new MetisWorkService({ metisHome, clock, intakeClassifier })
    const handler = createWorkFetchHandler(service)

    const assertCleanChineseChecklist = (items: readonly string[] | undefined, label: string) => {
      assert.ok(items && items.length > 0, `${label}: expected non-empty checklist`)
      for (const item of items) {
        assert.equal(
          /\bL2\b/i.test(item),
          false,
          `${label}: banned jargon "L2" leaked in "${item}"`,
        )
        const withoutIds = item.replace(/\bwrk_[A-Za-z0-9_-]+\b/gu, '')
        assert.equal(
          /[A-Za-z]{3,}/.test(withoutIds),
          false,
          `${label}: untranslated English leaked in "${item}"`,
        )
      }
    }

    try {
      // 1. High-risk irreversible review work
      const highRiskReview = (
        await fetchJson<WorkCreateResponse>(
          handler,
          METIS_WORK_ROUTES.items,
          postJson({
            title: '生产库分片迁移切换',
            summary: '执行不可逆的主库切换',
            projectKey: 'infra',
            status: 'review',
            traits: { risk: 'high', reversible: false },
            skipDedup: true,
          }),
        )
      ).body.work

      // 2. Contradiction-frozen conflict pair (tests BOTH intake Confirm wrk_... replaces wrk_... AND bridge conflict card)
      await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: '保留旧版存储引擎协议',
          projectKey: 'infra',
          status: 'active',
        }),
      )
      const conflictCreated = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'CONFLICT 保留旧版存储引擎协议 直接下线',
          summary: '保留旧版存储引擎协议 方案替换为直接下线',
          projectKey: 'infra',
        }),
      )
      assert.equal(conflictCreated.status, 201)
      assert.equal(conflictCreated.body.outcome, 'contradiction_frozen')
      const intakeChecklist = conflictCreated.body.card.l1.actions.find(
        (a) => a.primary,
      )?.requiresChecklist
      assertCleanChineseChecklist(intakeChecklist, 'intake contradiction_frozen card')

      // 3. Fetch GET /api/metis/work/bridge and inspect BOTH high-risk work_review and work_conflict pending items
      const bridgeRes = await fetchJson<WorkBridgeResponse>(handler, METIS_WORK_ROUTES.bridge)
      assert.equal(bridgeRes.status, 200)

      const reviewPending = bridgeRes.body.pendingInteractions.find(
        (p) => p.kind === 'work_review' && p.source.workId === highRiskReview.id,
      )
      assert.ok(reviewPending, 'expected high-risk work_review pending interaction')
      const approveAction = reviewPending.actions.find((a) => a.id === 'approve')
      assert.ok(approveAction, 'expected approve action on work_review')
      assert.equal(approveAction.requiresConfirmation, true)
      assertCleanChineseChecklist(approveAction.requiredChecklist, 'bridge work_review action')
      if (reviewPending.payload.kind === 'review') {
        assertCleanChineseChecklist(
          reviewPending.payload.card.l1.actions.find((a) => a.primary)?.requiresChecklist,
          'bridge work_review card',
        )
      }

      const conflictPending = bridgeRes.body.pendingInteractions.find(
        (p) => p.kind === 'work_conflict' && p.source.workId === conflictCreated.body.work.id,
      )
      assert.ok(conflictPending, 'expected work_conflict pending interaction')
      for (const act of conflictPending.actions) {
        assert.equal(act.requiresConfirmation, true)
        assertCleanChineseChecklist(act.requiredChecklist, `bridge work_conflict action ${act.id}`)
      }

      // 4. Unconfirmed approve on high-risk review MUST fail with 400 and return the exact same localized checklist
      const unconfirmedReview = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: highRiskReview.id,
          action: 'approve',
        }),
      )
      assert.equal(unconfirmedReview.status, 400)
      assert.equal(unconfirmedReview.body.code, 'INTENTIONAL_FRICTION_REQUIRED')
      assert.deepEqual(unconfirmedReview.body.requiredChecklist, approveAction.requiredChecklist)

      // Old untranslated English/L2 checklist items MUST NOT satisfy the localized checklist
      const staleEnglishReview = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: highRiskReview.id,
          action: 'approve',
          frictionAck: {
            confirmed: true,
            checkedItems: [
              'Verified impact and irreversible blast radius',
              'Reviewed L2 rationale and proofs',
            ],
          },
        }),
      )
      assert.equal(staleEnglishReview.status, 400)
      assert.equal(staleEnglishReview.body.code, 'INTENTIONAL_FRICTION_REQUIRED')

      // 5. Confirming with the localized Chinese checklist passes POST /api/metis/work/action cleanly -> 200 done!
      const confirmedReview = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: highRiskReview.id,
          action: 'approve',
          frictionAck: {
            confirmed: true,
            checkedItems: approveAction.requiredChecklist,
            reason: '已完成切换前演练与备份校验',
          },
        }),
      )
      assert.equal(confirmedReview.status, 200)
      assert.equal(confirmedReview.body.work.status, 'done')

      // 6. Confirming the conflict item with its localized checklist passes cleanly -> 200!
      const confirmedConflict = await fetchJson<WorkActionResponse>(
        handler,
        METIS_WORK_ROUTES.action,
        postJson({
          workId: conflictCreated.body.work.id,
          action: 'resolve_conflict',
          resolution: 'supersede_peer',
          frictionAck: {
            confirmed: true,
            checkedItems: conflictPending.actions[0]?.requiredChecklist,
            reason: '确认采用新方案替代旧方案',
          },
        }),
      )
      assert.equal(confirmedConflict.status, 200)
      assert.equal(confirmedConflict.body.work.status, 'ready')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('delayed mount/unmount syncs projectKey bidirectionally, normalizes git worktree roots, broadcasts work_upserted, blocks session.cwd leakage, and backfills dispatch projectKey', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-http-mount-sync-'))
    const metisHome = join(tempDir, 'metis-home')
    const mainRepoDir = join(tempDir, 'repos', 'metis-core')
    const worktreeSubDir = join(tempDir, 'worktrees', 'metis-wt-1')
    const scratchDir = join(metisHome, 'work', 'scratch')
    mkdirSync(join(mainRepoDir, '.git', 'refs', 'heads'), { recursive: true })
    writeFileSync(join(mainRepoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(
      join(mainRepoDir, '.git', 'refs', 'heads', 'main'),
      '1111111111111111111111111111111111111111\n',
      'utf8',
    )
    mkdirSync(worktreeSubDir, { recursive: true })
    mkdirSync(scratchDir, { recursive: true })

    const canonicalMainRepo = canonicalizePathWithAncestors(mainRepoDir)
    const canonicalWorktree = canonicalizePathWithAncestors(worktreeSubDir)

    const liveSessions: HostSessionSummary[] = [
      {
        sessionId: 'sess-scratch-1',
        title: '立项讨论会话',
        cwd: scratchDir,
        state: 'idle',
        lastActivityMs: Date.now(),
        engineId: 'dsh',
        model: 'test-model',
        roleId: 'planner',
      },
    ]

    const hostRuntime: MetisWorkHostRuntimeLike = {
      async listSessions() {
        return liveSessions
      },
      async listPendingPermissions() {
        return []
      },
      async listPendingQuestions() {
        return []
      },
      async listPendingElicitations() {
        return []
      },
      async createSession(req) {
        const createdId = `sess-dispatched-${liveSessions.length + 1}`
        liveSessions.push({
          sessionId: createdId,
          title: req.title ?? 'Dispatched session',
          cwd: req.cwd,
          state: 'running',
          lastActivityMs: Date.now(),
          engineId: 'dsh',
          roleId: req.roleId,
        })
        return { sessionId: createdId }
      },
      async sendPrompt() {
        return { ok: true }
      },
    }

    const mockGitService: MetisWorkWorkspaceGitServiceLike = {
      async getWorkspaceGit(cwd) {
        const norm = canonicalizePathWithAncestors(cwd)
        if (norm === canonicalMainRepo || norm === canonicalWorktree) {
          return {
            isGitRepo: true,
            repoRoot: norm,
            mainRepoRoot: canonicalMainRepo,
          }
        }
        return { isGitRepo: false }
      },
      async createWorktree(req) {
        return {
          ok: true,
          worktreePath: canonicalWorktree,
          branch: req.branch ?? 'metis/test',
          mainRepoRoot: canonicalMainRepo,
        }
      },
      async removeWorktree() {
        return { ok: true }
      },
    }

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const sessionPolicyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime,
      workspaceGitService: mockGitService,
      roleRegistry,
      sessionPolicyRegistry,
      listRegisteredWorkspaces: () => [canonicalMainRepo],
    })
    const handler = createWorkFetchHandler(service)

    try {
      // 1. Create unbound work and bind a scratch session to it
      const created = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Unbound shaping item',
          status: 'shaping',
          projectKey: null,
        }),
      )
      assert.equal(created.status, 201)
      const workId = created.body.work.id
      assert.equal(created.body.work.projectKey, null)
      assert.equal(created.body.work.workspaceMountId, null)

      const bindRes = await fetchJson<WorkSessionBindResponse>(
        handler,
        METIS_WORK_ROUTES.bind,
        postJson({ op: 'bind', sessionId: 'sess-scratch-1', workId }),
      )
      assert.equal(bindRes.status, 200)

      // Bridge snapshot MUST NOT leak 'scratch' from bound session.cwd into unbound work!
      const bridgeBefore = await fetchJson<WorkBridgeResponse>(
        handler,
        METIS_WORK_ROUTES.bridge,
      )
      assert.equal(bridgeBefore.status, 200)
      const nodeBefore = bridgeBefore.body.standaloneWorks.find((n) => n.work.id === workId)
      assert.ok(nodeBefore)
      assert.deepEqual(nodeBefore.workspaces, [])
      assert.equal(nodeBefore.workspaceLabel, null)

      // Capture stream cursor before mounting
      const streamBefore = await fetchJson<WorkStreamResponse>(
        handler,
        `${METIS_WORK_ROUTES.stream}?afterSeq=0&waitMs=0`,
      )
      assert.equal(streamBefore.status, 200)
      const seqBeforeMount = streamBefore.body.latestStreamSeq

      // 2. Mount work via Git worktree subpath with explicit custom projectKey
      const mountRes = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({
          op: 'mount',
          workId,
          driver: 'git',
          rootPath: worktreeSubDir,
          projectKey: 'Metis Studio',
        }),
      )
      assert.equal(mountRes.status, 200)
      assert.equal(mountRes.body.mount?.driver, 'git')
      assert.equal(
        mountRes.body.mount?.rootPath,
        canonicalMainRepo,
        'git worktree mount must normalize to logical main repo root',
      )
      assert.equal(mountRes.body.work.projectKey, 'Metis Studio')
      assert.equal(mountRes.body.work.workspaceMountId, mountRes.body.mount?.id)

      // Stream must have broadcast work_upserted with mount payload
      const streamAfterMount = await fetchJson<WorkStreamResponse>(
        handler,
        `${METIS_WORK_ROUTES.stream}?afterSeq=${seqBeforeMount}&waitMs=0`,
      )
      const mountUpsert = streamAfterMount.body.events.find(
        (ev) =>
          ev.kind === 'work_upserted' &&
          ev.workId === workId &&
          ev.payload?.op === 'mount',
      )
      assert.ok(mountUpsert, 'expected work_upserted event on mount')
      assert.equal(mountUpsert.projectKey, 'Metis Studio')
      assert.equal(mountUpsert.work?.projectKey, 'Metis Studio')
      assert.equal(mountUpsert.payload?.rootPath, canonicalMainRepo)

      // Default basename derivation when projectKey is omitted
      const remountDefault = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({
          op: 'mount',
          workId,
          rootPath: worktreeSubDir,
        }),
      )
      assert.equal(remountDefault.status, 200)
      assert.equal(remountDefault.body.work.projectKey, basename(canonicalMainRepo))
      assert.equal(remountDefault.body.mount?.rootPath, canonicalMainRepo)

      // 3. Active read_write lease blocks unmount with 409 ERR_CONFLICT
      const rwLease = service.getKernel().createLease({
        mountId: remountDefault.body.mount!.id,
        workId,
        checkoutPath: canonicalMainRepo,
        isolationKind: 'none',
        access: 'read_write',
      })
      const blockedUnmount = await fetchJson<WorkErrorResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'unmount', workId }),
      )
      assert.equal(blockedUnmount.status, 409)
      assert.equal(blockedUnmount.body.code, 'ERR_CONFLICT')
      service.getKernel().releaseLease(rwLease.id)

      // 4. Unmount clears workspaceMountId + projectKey, publishes work_upserted, and stays immune to bound scratch session
      const seqBeforeUnmount = (
        await fetchJson<WorkStreamResponse>(
          handler,
          `${METIS_WORK_ROUTES.stream}?afterSeq=0&waitMs=0`,
        )
      ).body.latestStreamSeq
      const unmountRes = await fetchJson<WorkMountResponse>(
        handler,
        METIS_WORK_ROUTES.mount,
        postJson({ op: 'unmount', workId }),
      )
      assert.equal(unmountRes.status, 200)
      assert.equal(unmountRes.body.work.workspaceMountId, null)
      assert.equal(unmountRes.body.work.projectKey, null)
      assert.equal(unmountRes.body.mount, null)

      const streamAfterUnmount = await fetchJson<WorkStreamResponse>(
        handler,
        `${METIS_WORK_ROUTES.stream}?afterSeq=${seqBeforeUnmount}&waitMs=0`,
      )
      const unmountUpsert = streamAfterUnmount.body.events.find(
        (ev) =>
          ev.kind === 'work_upserted' &&
          ev.workId === workId &&
          ev.payload?.op === 'unmount',
      )
      assert.ok(unmountUpsert, 'expected work_upserted event on unmount')
      assert.equal(unmountUpsert.projectKey, null)
      assert.equal(unmountUpsert.work?.projectKey, null)

      const bridgeAfterUnmount = await fetchJson<WorkBridgeResponse>(
        handler,
        METIS_WORK_ROUTES.bridge,
      )
      const nodeAfterUnmount = bridgeAfterUnmount.body.standaloneWorks.find(
        (n) => n.work.id === workId,
      )
      assert.ok(nodeAfterUnmount)
      assert.deepEqual(nodeAfterUnmount.workspaces, [])
      assert.equal(nodeAfterUnmount.workspaceLabel, null)

      // 5. Unbound work dispatched via POST /api/metis/work/dispatch with projectKey: null auto-backfills projectKey!
      const unboundForDispatch = await fetchJson<WorkCreateResponse>(
        handler,
        METIS_WORK_ROUTES.items,
        postJson({
          title: 'Unbound work dispatched later',
          status: 'ready',
          projectKey: null,
        }),
      )
      assert.equal(unboundForDispatch.status, 201)
      const dispatchRes = await fetchJson<WorkDispatchResponse>(
        handler,
        METIS_WORK_ROUTES.dispatch,
        postJson({
          workId: unboundForDispatch.body.work.id,
          title: unboundForDispatch.body.work.title,
          projectKey: null,
          cwd: canonicalMainRepo,
          roleId: 'orchestrator',
          isolation: 'in_place',
        }),
      )
      assert.equal(dispatchRes.status, 201)
      assert.equal(
        dispatchRes.body.work.projectKey,
        basename(canonicalMainRepo),
        'dispatching an unbound work with projectKey: null must auto-backfill projectKey',
      )
      assert.ok(dispatchRes.body.work.workspaceMountId)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('resolveAskTargetProvider honors defaultModelStore across ACP, DSH (with/without onDshSessionPolicy), and unavailable-engine fallback', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-default-model-'))
    const defaultModelStore = new DefaultModelStore({ metisHome: tempDir })
    let availableEngines: Array<{
      readonly engineId: string
      readonly displayName: string
      readonly protocol: 'acp' | 'dsh'
      readonly available: boolean
      readonly capabilities: typeof DEFAULT_HOST_RUNTIME_CAPABILITIES
    }> = [
      {
        engineId: 'acp:agy',
        displayName: 'Agy',
        protocol: 'acp',
        available: true,
        capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
      },
      {
        engineId: 'dsh',
        displayName: 'DSH',
        protocol: 'dsh',
        available: true,
        capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
      },
    ]

    const makeStubRuntime = (): MetisWorkHostRuntimeLike => ({
      listEngines: async () => ({ engines: availableEngines }),
      createSession: async (req) => ({
        sessionId: `ses-${req.provider ?? 'dsh'}`,
      }),
      sendPrompt: async () => ({ ok: true as const }),
      cancelSession: async () => ({ ok: true as const }),
      archiveSession: async () => ({ ok: true as const }),
      getSessionEvents: async (query) => ({
        sessionId: query.sessionId,
        events: [],
        lastSeq: 0,
        hasMore: false,
        truncated: false,
      }),
      getDefaultModelConfig: () => defaultModelStore.getConfigResponse(),
    })

    const serviceWithDshPolicy = new MetisWorkService({
      metisHome: join(tempDir, 'with-policy'),
      hostRuntime: makeStubRuntime(),
      defaultModelStore,
      onDshSessionPolicy: () => {},
    })
    const serviceWithoutDshPolicy = new MetisWorkService({
      metisHome: join(tempDir, 'without-policy'),
      hostRuntime: makeStubRuntime(),
      defaultModelStore,
    })

    const resolveProvider = (svc: MetisWorkService): Promise<string | null> =>
      (
        svc as unknown as {
          resolveAskTargetProvider(): Promise<string | null>
        }
      ).resolveAskTargetProvider()

    try {
      // 1. ACP host default (available) -> selects acp:agy
      defaultModelStore.saveDefaultModel({
        provider: 'acp:agy',
        model: 'gemini-4-carbon',
        effort: 'high',
      })
      assert.equal(await resolveProvider(serviceWithDshPolicy), 'acp:agy')
      assert.equal(await resolveProvider(serviceWithoutDshPolicy), 'acp:agy')

      // 2. DSH host default -> selects 'dsh' when onDshSessionPolicy is wired, falls back to available ACP without policy
      defaultModelStore.saveDefaultModel({
        provider: 'openai',
        model: 'gpt-5',
      })
      assert.equal(await resolveProvider(serviceWithDshPolicy), 'dsh')
      assert.equal(await resolveProvider(serviceWithoutDshPolicy), 'acp:agy')

      // 3. Unavailable ACP host default (acp:codex) -> falls back to available ACP (acp:agy)
      defaultModelStore.saveDefaultModel({
        provider: 'acp:codex',
        model: 'gpt-5-codex',
      })
      assert.equal(await resolveProvider(serviceWithDshPolicy), 'acp:agy')

      // 4. When no ACP engine is available: falls back to 'dsh' with policy, or fails closed (null) without policy
      availableEngines = availableEngines.map((e) =>
        e.protocol === 'acp' ? { ...e, available: false } : e,
      )
      assert.equal(await resolveProvider(serviceWithDshPolicy), 'dsh')
      assert.equal(await resolveProvider(serviceWithoutDshPolicy), null)
    } finally {
      await serviceWithDshPolicy.dispose()
      await serviceWithoutDshPolicy.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
