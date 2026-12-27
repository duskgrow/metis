import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  METIS_WORKSPACE_FILE_ROUTE,
  METIS_WORK_ROUTES,
  MetisWorkClientError,
  SIDECAR_EVENT_KINDS,
  SIDECAR_MESSAGE_ROLES,
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_ENCODINGS,
  WORK_CADENCES,
  WORK_CAPABILITY_PACK_IDS,
  WORK_DECOMPOSITION_BOUNDARY_REASONS,
  WORK_DISPATCH_ISOLATION_MODES,
  WORK_DISPATCH_ROLE_IDS,
  WORK_EDGE_KINDS,
  WORK_EDGE_SOURCES,
  WORK_INTAKE_MODES,
  WORK_ISOLATION_KINDS,
  WORK_LEASE_ACCESS_MODES,
  WORK_LEASE_STATUSES,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  WORK_LIVE_EXECUTION_STATES,
  WORK_SIZING_TIERS,
  WORK_STATUSES,
  WORK_STOP_REASONS,
  WORK_STREAM_EVENT_KINDS,
  WORK_TRIAGE_ACTIONS,
  buildSidecarEventsPath,
  buildSidecarThreadPath,
  buildSidecarThreadsPath,
  buildWorkArtifactPath,
  buildWorkAskStatusPath,
  buildWorkBridgePath,
  buildWorkCoordinatorPath,
  buildWorkDigestPath,
  buildWorkEventsPath,
  buildWorkGraphPath,
  buildWorkItemPath,
  buildWorkItemsPath,
  buildWorkLensPath,
  buildWorkRecallPath,
  buildWorkStreamPath,
  createMetisWorkClient,
  parseCapabilityPackId,
  parseSidecarEventKind,
  parseSidecarMessageRole,
  parseWorkActionType,
  parseWorkCadence,
  parseWorkDecompositionBoundaryReason,
  parseWorkDispatchIsolationMode,
  parseWorkDispatchRoleId,
  parseWorkEdgeKind,
  parseWorkEdgeSource,
  parseWorkIntakeMode,
  parseWorkIsolationKind,
  parseWorkLeaseAccess,
  parseWorkLeaseStatus,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkLiveExecutionState,
  parseWorkSizingTier,
  parseWorkStatus,
  parseWorkStopReason,
  parseWorkStreamEventKind,
  parseWorkTriageAction,
  writeWorkspaceFile,
  type RuntimeJsonTransport,
  type WorkArtifactReadResponse,
  type WorkAutopilotResponse,
  type WorkDetailResponse,
  type WorkDispatchResponse,
} from '../dist/index.js'

interface RecordedCall {
  readonly path: string
  readonly init?: RequestInit
}

function makeMockTransport(
  handler: (path: string, init?: RequestInit) => unknown | Promise<unknown>,
): { transport: RuntimeJsonTransport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const transport: RuntimeJsonTransport = {
    async fetchJson(path: string, init?: RequestInit): Promise<unknown> {
      calls.push({ path, init })
      return await handler(path, init)
    },
  }
  return { transport, calls }
}

describe('client-core work protocol re-exports & route invariants', () => {
  it('exposes all 32 exact static work routes with zero dynamic :param segments', () => {
    const entries = Object.entries(METIS_WORK_ROUTES)
    assert.equal(entries.length, 32)
    for (const [, path] of entries) {
      assert.ok(path.startsWith('/api/metis/work/'), `unexpected route prefix: ${path}`)
      assert.equal(path.includes(':'), false, `route must be static exact path: ${path}`)
    }
    assert.equal(METIS_WORK_ROUTES.autopilot, '/api/metis/work/autopilot')
    assert.equal(METIS_WORKSPACE_FILE_ROUTE, '/api/metis/workspace-file')
    assert.equal(parseWorkStatus('READY'), 'ready')
    assert.equal(parseWorkCadence('DECAYING'), 'decaying')
    assert.equal(parseWorkEdgeKind('CONTRADICTS'), 'contradicts')
    assert.equal(parseWorkEdgeSource('HOTSPOT'), 'hotspot')
    assert.equal(parseWorkEdgeSource('invalid'), undefined)
    assert.equal(parseWorkSizingTier('MILESTONE'), 'milestone')
    assert.equal(parseWorkDecompositionBoundaryReason('CROSS_WORKSPACE'), 'cross_workspace')
    assert.equal(parseWorkIsolationKind('GIT_WORKTREE'), 'git_worktree')
    assert.equal(parseWorkLeaseAccess('READ_WRITE'), 'read_write')
    assert.equal(parseWorkLeaseStatus('ORPHANED'), 'orphaned')
    assert.equal(parseWorkLiveExecutionState('AUDITING'), 'auditing')
    assert.equal(parseWorkStopReason('READY_FOR_REVIEW'), 'ready_for_review')
    assert.equal(parseWorkDispatchIsolationMode('IN_PLACE'), 'in_place')
    assert.equal(parseWorkDispatchIsolationMode('unknown'), undefined)
    assert.equal(parseWorkActionType('RESOLVE_CONFLICT'), 'resolve_conflict')
    assert.equal(parseWorkActionType('OVERRIDE_BLOCK'), 'override_block')
    assert.equal(parseWorkActionType('MATERIALIZE_SPLIT'), 'materialize_split')
    assert.equal(parseWorkActionType('REAWAKEN'), 'reawaken')
    assert.equal(parseWorkLensKind('EVOLUTION'), 'evolution')
    assert.equal(parseWorkLensKind('unknown'), undefined)
    assert.equal(parseWorkLifeCheckInOutcome('SKIPPED'), 'skipped')
    assert.equal(parseWorkLifeCheckInOutcome('missed'), undefined)
    assert.equal(parseCapabilityPackId('CODE_WORKSPACE'), 'code_workspace')
    assert.equal(parseCapabilityPackId('unknown_pack'), undefined)
    assert.equal(parseWorkIntakeMode('FAST_CAPTURE'), 'fast_capture')
    assert.equal(parseWorkDispatchRoleId('PLANNER'), 'planner')
    assert.equal(parseWorkStreamEventKind('WORK_UPSERTED'), 'work_upserted')
    assert.equal(parseWorkTriageAction('ACCEPT_MERGE'), 'accept_merge')
    assert.equal(parseSidecarMessageRole('USER'), 'user')
    assert.equal(parseSidecarEventKind('DELTA'), 'delta')
    assert.ok(WORK_STATUSES.includes('composted'))
    assert.ok(WORK_CADENCES.includes('decaying'))
    assert.ok(WORK_EDGE_KINDS.includes('discovered_from'))
    assert.deepEqual([...WORK_EDGE_SOURCES], [
      'human',
      'planner',
      'intake',
      'hotspot',
      'runtime',
      'supersede',
      'system',
    ])
    assert.deepEqual([...WORK_SIZING_TIERS], ['atomic', 'milestone', 'epic'])
    assert.ok(WORK_DECOMPOSITION_BOUNDARY_REASONS.includes('independent_deliverable'))
    assert.deepEqual([...WORK_ISOLATION_KINDS], [
      'none',
      'git_worktree',
      'vcs_checkout',
      'copy_on_write',
    ])
    assert.deepEqual([...WORK_LEASE_ACCESS_MODES], ['read_only', 'read_write'])
    assert.deepEqual([...WORK_LEASE_STATUSES], ['active', 'released', 'orphaned'])
    assert.ok(WORK_LIVE_EXECUTION_STATES.includes('awaiting_human'))
    assert.ok(WORK_STOP_REASONS.includes('quota_exceeded'))
    assert.deepEqual([...WORK_DISPATCH_ISOLATION_MODES], ['auto', 'isolated', 'in_place'])
    assert.deepEqual([...WORK_ARTIFACT_ENCODINGS], ['utf8', 'base64', 'binary'])
    assert.ok(WORK_ACTION_TYPES.includes('review_rating'))
    assert.ok(WORK_ACTION_TYPES.includes('override_block'))
    assert.ok(WORK_ACTION_TYPES.includes('materialize_split'))
    assert.ok(WORK_ACTION_TYPES.includes('reawaken'))
    assert.deepEqual([...WORK_INTAKE_MODES], ['standard', 'fast_capture'])
    assert.deepEqual([...WORK_DISPATCH_ROLE_IDS], ['orchestrator', 'planner', 'explorer'])
    assert.ok(WORK_STREAM_EVENT_KINDS.includes('decision_queue_updated'))
    assert.ok(WORK_TRIAGE_ACTIONS.includes('accept_conflict'))
    assert.deepEqual([...SIDECAR_MESSAGE_ROLES], ['user', 'assistant'])
    assert.deepEqual([...SIDECAR_EVENT_KINDS], ['delta', 'completed', 'cancelled', 'error'])
    assert.deepEqual([...WORK_LENS_KINDS], ['learning', 'life', 'evolution'])
    assert.deepEqual([...WORK_LIFE_CHECKIN_OUTCOMES], ['completed', 'skipped'])
    assert.deepEqual([...WORK_CAPABILITY_PACK_IDS], [
      'code_workspace',
      'spaced_review',
      'recurring_habits',
    ])
  })
})

describe('work client query path builders', () => {
  it('serializes digest, items, item, graph, artifact, events, askStatus, and recall queries cleanly', () => {
    assert.equal(buildWorkDigestPath(), '/api/metis/work/digest')
    assert.equal(
      buildWorkDigestPath({ projectKey: 'alpha', limit: 5 }),
      '/api/metis/work/digest?project=alpha&limit=5',
    )

    const itemsUrl = new URL(
      `http://metis.local${buildWorkItemsPath({
        status: ['ready', 'review'],
        projectKey: 'proj-a',
        cadence: 'decaying',
        lens: 'learning',
        stale: true,
        q: '学习',
        limit: 25,
        includeCards: false,
      })}`,
    )
    assert.equal(itemsUrl.pathname, '/api/metis/work/items')
    assert.equal(itemsUrl.searchParams.get('status'), 'ready,review')
    assert.equal(itemsUrl.searchParams.get('projectKey'), 'proj-a')
    assert.equal(itemsUrl.searchParams.get('cadence'), 'decaying')
    assert.equal(itemsUrl.searchParams.get('lens'), 'learning')
    assert.equal(itemsUrl.searchParams.get('stale'), '1')
    assert.equal(itemsUrl.searchParams.get('q'), '学习')
    assert.equal(itemsUrl.searchParams.get('limit'), '25')
    assert.equal(itemsUrl.searchParams.get('includeCards'), '0')

    assert.equal(buildWorkItemPath('wrk_abc'), '/api/metis/work/item?id=wrk_abc')
    assert.equal(buildWorkItemPath({ workId: 'wrk_xyz' }), '/api/metis/work/item?id=wrk_xyz')

    const graphUrl = new URL(
      `http://metis.local${buildWorkGraphPath({
        workId: 'wrk_1',
        projectKey: 'core',
        includeTerminal: true,
        direction: 'TD',
        limit: 50,
      })}`,
    )
    assert.equal(graphUrl.pathname, '/api/metis/work/graph')
    assert.equal(graphUrl.searchParams.get('workId'), 'wrk_1')
    assert.equal(graphUrl.searchParams.get('project'), 'core')
    assert.equal(graphUrl.searchParams.get('includeTerminal'), '1')
    assert.equal(graphUrl.searchParams.get('direction'), 'TD')
    assert.equal(graphUrl.searchParams.get('limit'), '50')

    assert.equal(
      buildWorkArtifactPath({ id: 'art_1', layer: 'l3', maxBytes: 4096 }),
      '/api/metis/work/artifact?id=art_1&layer=l3&maxBytes=4096',
    )

    const eventsUrl = new URL(
      `http://metis.local${buildWorkEventsPath({
        workId: 'wrk_1',
        runId: 'run_2',
        type: 'work.created',
        afterSeq: 12,
        order: 'desc',
        limit: 40,
      })}`,
    )
    assert.equal(eventsUrl.pathname, '/api/metis/work/events')
    assert.equal(eventsUrl.searchParams.get('workId'), 'wrk_1')
    assert.equal(eventsUrl.searchParams.get('runId'), 'run_2')
    assert.equal(eventsUrl.searchParams.get('type'), 'work.created')
    assert.equal(eventsUrl.searchParams.get('afterSeq'), '12')
    assert.equal(eventsUrl.searchParams.get('order'), 'desc')
    assert.equal(eventsUrl.searchParams.get('limit'), '40')

    assert.equal(buildWorkAskStatusPath('run_qa1'), '/api/metis/work/ask/status?runId=run_qa1')

    const recallUrl = new URL(
      `http://metis.local${buildWorkRecallPath({
        q: '学习',
        workId: 'wrk_1',
        projectKey: 'edu',
        kinds: ['decision', 'lesson'],
        onlyFresh: false,
        includeWorks: true,
        limit: 12,
      })}`,
    )
    assert.equal(recallUrl.pathname, '/api/metis/work/recall')
    assert.equal(recallUrl.searchParams.get('q'), '学习')
    assert.equal(recallUrl.searchParams.get('workId'), 'wrk_1')
    assert.equal(recallUrl.searchParams.get('project'), 'edu')
    assert.equal(recallUrl.searchParams.get('kinds'), 'decision,lesson')
    assert.equal(recallUrl.searchParams.get('onlyFresh'), '0')
    assert.equal(recallUrl.searchParams.get('includeWorks'), '1')
    assert.equal(recallUrl.searchParams.get('limit'), '12')

    assert.equal(buildWorkLensPath('learning'), '/api/metis/work/lens?kind=learning')
    assert.equal(buildWorkLensPath({ kind: 'life' }), '/api/metis/work/lens?kind=life')
    assert.equal(
      buildWorkLensPath({ kind: 'evolution', windowDays: 14, minOccurrences: 3 }),
      '/api/metis/work/lens?kind=evolution&windowDays=14&minOccurrences=3',
    )
    assert.equal(buildWorkBridgePath(), '/api/metis/work/bridge')
    assert.equal(
      buildWorkBridgePath({ projectKey: 'metis', includeTerminal: true }),
      '/api/metis/work/bridge?project=metis&includeTerminal=1',
    )
    assert.equal(buildWorkCoordinatorPath(), '/api/metis/work/coordinator')
    assert.equal(
      buildWorkCoordinatorPath({ scopeKey: 'workspace:metis' }),
      '/api/metis/work/coordinator?scopeKey=workspace%3Ametis',
    )
    assert.equal(buildWorkStreamPath(), '/api/metis/work/stream')
    assert.equal(
      buildWorkStreamPath({ afterSeq: 7, waitMs: 25_000, limit: 50, projectKey: 'metis' }),
      '/api/metis/work/stream?afterSeq=7&waitMs=25000&limit=50&projectKey=metis',
    )
    assert.equal(buildSidecarThreadsPath(), '/api/metis/work/sidecar/threads')
    assert.equal(
      buildSidecarThreadsPath({ limit: 30, includePromoted: false }),
      '/api/metis/work/sidecar/threads?limit=30&includePromoted=0',
    )
    assert.equal(buildSidecarThreadPath('sct_1'), '/api/metis/work/sidecar/thread?id=sct_1')
    assert.equal(
      buildSidecarThreadPath({ threadId: 'sct_2', limit: 60 }),
      '/api/metis/work/sidecar/thread?id=sct_2&limit=60',
    )
    assert.equal(buildSidecarEventsPath(), '/api/metis/work/sidecar/events')
    assert.equal(
      buildSidecarEventsPath({ threadId: 'sct_1', turnId: 'turn_1', afterSeq: 3, waitMs: 15_000 }),
      '/api/metis/work/sidecar/events?threadId=sct_1&turnId=turn_1&afterSeq=3&waitMs=15000',
    )
  })

  it('rejects empty or invalid required identifiers before touching transport', async () => {
    const { transport, calls } = makeMockTransport(() => ({ ok: true }))
    const client = createMetisWorkClient(transport)

    await assert.rejects(() => client.getItem('   ' as never), /requires a non-empty id/)
    await assert.rejects(() => client.createItem({ title: '  ' }), /requires a non-empty title/)
    await assert.rejects(
      () => client.askWork({ workId: 'wrk_1', question: '' }),
      /requires a non-empty question/,
    )
    await assert.rejects(() => client.recall({ q: '  ' }), /requires a non-empty q/)
    await assert.rejects(() => client.getLens('  ' as never), /requires a non-empty kind/)
    await assert.rejects(() => client.getLens('invalid' as never), /requires kind to be one of/)
    await assert.rejects(
      () => client.recordLifeCheckIn({ workId: '  ' as never, outcome: 'completed' }),
      /requires a non-empty workId/,
    )
    await assert.rejects(
      () => client.recordLifeCheckIn({ workId: 'wrk_1', outcome: 'invalid' as never }),
      /requires outcome to be one of/,
    )
    await assert.rejects(
      () => client.bindSession({ action: 'bind', sessionId: 'sess_1' }),
      /requires a non-empty workId/,
    )
    await assert.rejects(
      () => client.setCoordinator({ scopeKey: 'global', sessionId: '  ' }),
      /requires a non-empty sessionId/,
    )
    await assert.rejects(
      () => client.mutatePack({ action: 'install', packId: 'bogus' as never }),
      /requires packId to be one of/,
    )
    await assert.rejects(
      () => client.dispatch({ title: '  ', cwd: '/tmp/ws' }),
      /requires a non-empty title/,
    )
    await assert.rejects(
      () => client.dispatch({ title: 'Task', cwd: '  ' }),
      /requires a non-empty cwd/,
    )
    await assert.rejects(
      () => client.dispatch({ title: 'Task', cwd: '/tmp/ws', roleId: 'chief' as never }),
      /requires roleId to be one of/,
    )
    await assert.rejects(
      () => client.dispatch({ title: 'Task', cwd: '/tmp/ws', isolation: 'svn' as never }),
      /requires isolation to be one of/,
    )
    await assert.rejects(
      () => client.performAction({ workId: 'wrk_1', action: 'unknown_action' as never }),
      /requires action to be one of/,
    )
    await assert.rejects(
      () =>
        client.mutateEdge({
          op: 'add',
          fromId: 'wrk_1',
          toId: 'wrk_2',
          kind: 'blocks',
          source: 'unknown_source' as never,
        }),
      /requires source to be one of/,
    )
    await assert.rejects(
      () => client.updateAutopilot({ paused: 'yes' as never }),
      /requires boolean paused/,
    )
    await assert.rejects(
      () => client.triage({ workId: 'wrk_1', action: 'invalid' as never }),
      /requires action to be one of/,
    )
    await assert.rejects(() => client.getSidecarThread('   '), /requires a non-empty id/)
    await assert.rejects(() => client.deleteSidecarThread({ id: '' }), /requires a non-empty id/)
    await assert.rejects(() => client.askSidecar({ question: '  ' }), /requires a non-empty question/)
    await assert.rejects(
      () => client.cancelSidecar({ threadId: '' }),
      /requires a non-empty threadId/,
    )
    await assert.rejects(
      () => client.promoteSidecar({ threadId: '   ' }),
      /requires a non-empty threadId/,
    )
    await assert.rejects(
      () => writeWorkspaceFile(transport, { cwd: '', path: 'a.txt', content: 'hi' }),
      /requires a non-empty cwd/,
    )
    assert.equal(calls.length, 0)
  })
})

describe('createMetisWorkClient round-trips & error handling', () => {
  it('dispatches typed requests across all 32 work routes and workspace file write with exact paths and JSON payloads', async () => {
    const { transport, calls } = makeMockTransport((path) => {
      if (path.startsWith(METIS_WORK_ROUTES.digest)) {
        return { ok: true, generatedAt: '2026-12-21T00:00:00.000Z', schemaVersion: 1 }
      }
      if (path.startsWith(METIS_WORK_ROUTES.lens)) {
        return {
          ok: true,
          kind: 'evolution',
          view: {
            lens: 'evolution',
            generatedAt: '2026-12-21T00:00:00.000Z',
            windowDays: 14,
            minOccurrences: 3,
            clusters: [],
            openMetaWorks: [],
            unaddressedClusters: [],
            stats: {
              clusterCount: 0,
              openMetaWorkCount: 0,
              unaddressedClusterCount: 0,
              totalFrictionEvents: 0,
            },
          },
        }
      }
      return { ok: true, path }
    })
    const client = createMetisWorkClient(transport)

    const digest = await client.getDigest({ projectKey: 'core', limit: 3 })
    assert.equal(digest.ok, true)
    assert.equal(digest.schemaVersion, 1)

    await client.listItems({ status: 'ready', limit: 10 })
    await client.getItem('wrk_1')
    await client.createItem({
      title: 'New Work',
      projectKey: 'core',
      intakeMode: 'fast_capture',
      clientRequestId: 'req-capture-1',
    })
    await client.updateItem({ workId: 'wrk_1', livingSpec: 'Updated spec' })
    await client.performAction({
      workId: 'wrk_1',
      action: 'compost',
      frictionAck: { confirmed: true, reason: 'obsolete' },
      skipFrictionWithinUndoGrace: true,
    })
    await client.getGraph({ projectKey: 'core' })
    await client.mutateEdge({ op: 'add', fromId: 'wrk_1', toId: 'wrk_2', kind: 'blocks' })
    await client.readArtifact({ id: 'art_1', layer: 'l3' })
    await client.listEvents({ workId: 'wrk_1' })
    await client.askWork({ workId: 'wrk_1', question: 'Why is this blocked?' })
    await client.getAskStatus('run_1')
    await client.promoteAsk({ workId: 'wrk_1', runId: 'run_1', mode: 'spawn_work', title: 'Follow-up' })
    await client.runHygiene({ actor: 'human' })
    await client.mutateMount({ op: 'mount', workId: 'wrk_1', driver: 'folder', rootPath: '/tmp/ws' })
    await client.recall({ q: '学习' })
    const evoLens = await client.getLens({ kind: 'evolution', windowDays: 14, minOccurrences: 3 })
    assert.equal(evoLens.ok, true)
    assert.equal(evoLens.kind, 'evolution')
    assert.equal(evoLens.view.windowDays, 14)
    await client.recordLifeCheckIn({ workId: 'wrk_habit', outcome: 'skipped', note: 'Rest day' })
    await client.evolve({ propose: true, windowDays: 30, minOccurrences: 2 })
    await client.getBridge({ projectKey: 'core' })
    await client.bindSession({ action: 'bind', sessionId: 'sess_1', workId: 'wrk_1' })
    await client.getCoordinator({ scopeKey: 'global' })
    await client.setCoordinator({ scopeKey: 'global', sessionId: 'sess_coord', rotate: true })
    await client.listPacks()
    await client.mutatePack({ action: 'install', packId: 'spaced_review' })
    const streamController = new AbortController()
    await client.getStream({ afterSeq: 2, waitMs: 5000 }, { signal: streamController.signal })
    await client.dispatch({
      title: 'Fix SSE reconnect',
      cwd: '/tmp/ws',
      roleId: 'orchestrator',
      isolation: 'isolated',
      planFirst: true,
      createWorktree: true,
      reasoningEffort: 'high',
      clientRequestId: 'req-dispatch-1',
    })
    const autopilotController = new AbortController()
    await client.getAutopilot()
    await client.updateAutopilot(
      { paused: true, reason: 'human pause', actor: 'human' },
      { signal: autopilotController.signal },
    )
    await client.triage({
      workId: 'wrk_1',
      action: 'accept_conflict',
      targetWorkId: 'wrk_2',
      expectedRevision: 3,
    })
    await client.listSidecarThreads({ limit: 30 })
    await client.getSidecarThread('sct_1')
    await client.deleteSidecarThread('sct_1')
    await client.askSidecar({
      threadId: 'sct_1',
      question: 'Explain this diff',
      viewportHint: { activeFile: 'src/index.ts', snippet: 'const x = 1' },
      includeViewport: true,
    })
    await client.cancelSidecar({ threadId: 'sct_1', turnId: 'turn_1' })
    const sidecarEventsController = new AbortController()
    await client.getSidecarEvents(
      { threadId: 'sct_1', afterSeq: 1, waitMs: 10_000 },
      { signal: sidecarEventsController.signal },
    )
    await client.promoteSidecar({ threadId: 'sct_1', title: 'Promoted Note', projectKey: 'core' })
    await client.writeWorkspaceFile({
      cwd: '/tmp/ws',
      path: 'README.md',
      content: '# Hello\n',
      expectedSha256: 'abc',
    })

    assert.equal(calls.length, 38)
    assert.equal(calls[0]?.path, '/api/metis/work/digest?project=core&limit=3')
    assert.equal(calls[0]?.init, undefined)

    assert.equal(calls[3]?.path, METIS_WORK_ROUTES.items)
    assert.equal(calls[3]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), {
      title: 'New Work',
      projectKey: 'core',
      intakeMode: 'fast_capture',
      clientRequestId: 'req-capture-1',
    })

    assert.equal(calls[5]?.path, METIS_WORK_ROUTES.action)
    assert.deepEqual(JSON.parse(String(calls[5]?.init?.body)), {
      workId: 'wrk_1',
      action: 'compost',
      frictionAck: { confirmed: true, reason: 'obsolete' },
      skipFrictionWithinUndoGrace: true,
    })

    assert.equal(calls[12]?.path, METIS_WORK_ROUTES.askPromote)
    assert.equal(calls[13]?.path, METIS_WORK_ROUTES.hygiene)
    assert.equal(calls[14]?.path, METIS_WORK_ROUTES.mount)
    assert.equal(calls[15]?.path, '/api/metis/work/recall?q=%E5%AD%A6%E4%B9%A0')
    assert.equal(
      calls[16]?.path,
      '/api/metis/work/lens?kind=evolution&windowDays=14&minOccurrences=3',
    )
    assert.equal(calls[16]?.init, undefined)
    assert.equal(calls[17]?.path, METIS_WORK_ROUTES.checkin)
    assert.equal(calls[17]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[17]?.init?.body)), {
      workId: 'wrk_habit',
      outcome: 'skipped',
      note: 'Rest day',
    })
    assert.equal(calls[18]?.path, METIS_WORK_ROUTES.evolve)
    assert.equal(calls[18]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[18]?.init?.body)), {
      propose: true,
      windowDays: 30,
      minOccurrences: 2,
    })
    assert.equal(calls[19]?.path, '/api/metis/work/bridge?project=core')
    assert.equal(calls[19]?.init, undefined)
    assert.equal(calls[20]?.path, METIS_WORK_ROUTES.bind)
    assert.equal(calls[20]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[20]?.init?.body)), {
      action: 'bind',
      sessionId: 'sess_1',
      workId: 'wrk_1',
    })
    assert.equal(calls[21]?.path, '/api/metis/work/coordinator?scopeKey=global')
    assert.equal(calls[21]?.init, undefined)
    assert.equal(calls[22]?.path, METIS_WORK_ROUTES.coordinator)
    assert.equal(calls[22]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[22]?.init?.body)), {
      scopeKey: 'global',
      sessionId: 'sess_coord',
      rotate: true,
    })
    assert.equal(calls[23]?.path, METIS_WORK_ROUTES.packs)
    assert.equal(calls[23]?.init, undefined)
    assert.equal(calls[24]?.path, METIS_WORK_ROUTES.packs)
    assert.equal(calls[24]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[24]?.init?.body)), {
      action: 'install',
      packId: 'spaced_review',
    })
    assert.equal(calls[25]?.path, '/api/metis/work/stream?afterSeq=2&waitMs=5000')
    assert.equal(calls[25]?.init?.signal, streamController.signal)
    assert.equal(calls[26]?.path, METIS_WORK_ROUTES.dispatch)
    assert.equal(calls[26]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[26]?.init?.body)), {
      title: 'Fix SSE reconnect',
      cwd: '/tmp/ws',
      roleId: 'orchestrator',
      isolation: 'isolated',
      planFirst: true,
      createWorktree: true,
      reasoningEffort: 'high',
      clientRequestId: 'req-dispatch-1',
    })
    assert.equal(calls[27]?.path, METIS_WORK_ROUTES.autopilot)
    assert.equal(calls[27]?.init, undefined)
    assert.equal(calls[28]?.path, METIS_WORK_ROUTES.autopilot)
    assert.equal(calls[28]?.init?.method, 'POST')
    assert.equal(calls[28]?.init?.signal, autopilotController.signal)
    assert.deepEqual(JSON.parse(String(calls[28]?.init?.body)), {
      paused: true,
      reason: 'human pause',
      actor: 'human',
    })
    assert.equal(calls[29]?.path, METIS_WORK_ROUTES.triage)
    assert.equal(calls[29]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[29]?.init?.body)), {
      workId: 'wrk_1',
      action: 'accept_conflict',
      targetWorkId: 'wrk_2',
      expectedRevision: 3,
    })
    assert.equal(calls[30]?.path, '/api/metis/work/sidecar/threads?limit=30')
    assert.equal(calls[31]?.path, '/api/metis/work/sidecar/thread?id=sct_1')
    assert.equal(calls[31]?.init, undefined)
    assert.equal(calls[32]?.path, '/api/metis/work/sidecar/thread?id=sct_1')
    assert.equal(calls[32]?.init?.method, 'DELETE')
    assert.equal(calls[33]?.path, METIS_WORK_ROUTES.sidecarAsk)
    assert.equal(calls[33]?.init?.method, 'POST')
    assert.equal(calls[34]?.path, METIS_WORK_ROUTES.sidecarCancel)
    assert.equal(calls[34]?.init?.method, 'POST')
    assert.equal(
      calls[35]?.path,
      '/api/metis/work/sidecar/events?threadId=sct_1&afterSeq=1&waitMs=10000',
    )
    assert.equal(calls[35]?.init?.signal, sidecarEventsController.signal)
    assert.equal(calls[36]?.path, METIS_WORK_ROUTES.sidecarPromote)
    assert.equal(calls[36]?.init?.method, 'POST')
    assert.equal(calls[37]?.path, METIS_WORKSPACE_FILE_ROUTE)
    assert.equal(calls[37]?.init?.method, 'PUT')
    assert.deepEqual(JSON.parse(String(calls[37]?.init?.body)), {
      cwd: '/tmp/ws',
      path: 'README.md',
      content: '# Hello\n',
      expectedSha256: 'abc',
    })
  })

  it('supports Work OS v2 autopilot, VCS-agnostic dispatch isolation, v2 actions, binary/base64 artifacts, and lease/capability DTOs', async () => {
    const sampleLease = {
      id: 'lse_1' as const,
      mountId: 'mnt_1' as const,
      workId: 'wrk_1' as const,
      runId: 'run_1' as const,
      checkoutPath: '/tmp/ws/.worktrees/wrk_1',
      isolationKind: 'git_worktree' as const,
      access: 'read_write' as const,
      status: 'active' as const,
      baseRef: 'main',
      refName: 'metis/wrk_1',
      metadata: { branch: 'metis/wrk_1' },
      createdAt: '2026-12-27T00:00:00.000Z',
      releasedAt: null,
    }
    const sampleCapabilities = {
      driver: 'git' as const,
      supportsIsolatedCheckout: true,
      isolationKind: 'git_worktree' as const,
      supportsBranchRef: true,
      supportsDiff: true,
      supportsPublishReview: false,
      supportsConcurrentWriteLeases: true,
    }
    const { transport, calls } = makeMockTransport((path, init) => {
      if (path === METIS_WORK_ROUTES.autopilot) {
        const paused = init?.method === 'POST' ? Boolean(JSON.parse(String(init.body)).paused) : false
        const response: WorkAutopilotResponse = {
          ok: true,
          autopilot: {
            enabled: true,
            paused,
            pausedReason: paused ? 'manual hold' : null,
            pausedAt: paused ? '2026-12-27T00:01:00.000Z' : null,
            activeAutoRuns: 1,
            maxAutoConcurrency: 2,
            lastHygieneAt: '2026-12-27T00:00:30.000Z',
            lastSchedulerTickAt: '2026-12-27T00:00:45.000Z',
          },
        }
        return response
      }
      if (path === METIS_WORK_ROUTES.dispatch) {
        return {
          ok: true,
          work: {
            id: 'wrk_1',
            title: 'Plan + isolate',
            summary: '',
            livingSpec: '',
            status: 'active',
            cadence: 'once',
            cadenceState: {},
            autonomy: 'auto',
            prototypeMode: false,
            workspaceMountId: 'mnt_1',
            projectKey: 'metis',
            acceptance: [],
            anchors: [],
            traits: {},
            expectedOutputs: [{ kind: 'doc', title: 'ADR 0016', path: 'docs/adr/0016.md' }],
            sizingTier: 'milestone',
            liveExecution: {
              state: 'running',
              runId: 'run_1',
              sessionId: 'sess_1',
              roleId: 'planner',
              stage: 'shaping',
              stopReason: null,
              summary: 'Drafting plan',
              updatedAt: '2026-12-27T00:00:00.000Z',
            },
            activeLeases: [sampleLease],
            priorityScore: 50,
            ttlAt: null,
            revision: 1,
            createdAt: '2026-12-27T00:00:00.000Z',
            updatedAt: '2026-12-27T00:00:00.000Z',
          },
          run: {
            id: 'run_1',
            workId: 'wrk_1',
            kind: 'execute',
            executorId: 'exec_1',
            status: 'running',
            inputsDelivered: 1,
            inputsRead: 1,
            spawnsUsed: 0,
            contextWatermark: 0.1,
            summary: 'started',
            leaseId: 'lse_1',
            stopReason: null,
            stage: 'shaping',
            startedAt: '2026-12-27T00:00:00.000Z',
            endedAt: null,
          },
          sessionId: 'sess_1',
          cwd: '/tmp/ws/.worktrees/wrk_1',
          lease: sampleLease,
        } satisfies WorkDispatchResponse
      }
      if (path.startsWith(METIS_WORK_ROUTES.artifact)) {
        return {
          ok: true,
          layer: 'l3',
          artifact: {
            id: 'art_img1',
            workId: 'wrk_1',
            runId: 'run_1',
            kind: 'media',
            title: 'Desktop dark screenshot',
            contentHash: 'sha256:abc',
            depAnchors: [],
            freshness: 'fresh',
            l1Summary: 'UI verification screenshot',
            l2Detail: { width: 1440, height: 900 },
            stage: 'review',
            originRoleId: 'qa',
            mimeType: 'image/png',
            byteLength: 4,
            encoding: 'base64',
            sourceRef: 'verify-ui/dark.png',
            createdAt: '2026-12-27T00:02:00.000Z',
          },
          cas: {
            content: 'iVBORw==',
            truncated: false,
            totalBytes: 4,
            contentHash: 'sha256:abc',
            encoding: 'base64',
            mimeType: 'image/png',
          },
        } satisfies WorkArtifactReadResponse
      }
      if (path.startsWith(METIS_WORK_ROUTES.item)) {
        return {
          ok: true,
          work: {
            id: 'wrk_1',
            title: 'Plan + isolate',
            summary: '',
            livingSpec: '',
            status: 'active',
            cadence: 'once',
            cadenceState: {},
            autonomy: 'auto',
            prototypeMode: false,
            workspaceMountId: 'mnt_1',
            projectKey: 'metis',
            acceptance: [],
            anchors: [],
            traits: {},
            expectedOutputs: [{ title: 'ADR 0016' }],
            sizingTier: 'milestone',
            liveExecution: {
              state: 'auditing',
              runId: 'run_1',
              sessionId: 'sess_1',
              roleId: 'reviewer',
              stage: 'review',
              stopReason: 'ready_for_review',
              summary: 'Auditing changes',
              updatedAt: '2026-12-27T00:03:00.000Z',
            },
            activeLeases: [sampleLease],
            priorityScore: 50,
            ttlAt: null,
            revision: 2,
            createdAt: '2026-12-27T00:00:00.000Z',
            updatedAt: '2026-12-27T00:03:00.000Z',
          },
          card: {} as WorkDetailResponse['card'],
          children: [],
          parents: [],
          parentProgress: {
            parentId: 'wrk_1',
            total: 0,
            done: 0,
            active: 0,
            review: 0,
            ready: 0,
            blocked: 0,
            shaping: 0,
            superseded: 0,
            composted: 0,
            completionRatio: 0,
            allChildrenTerminal: true,
          },
          edges: [
            {
              fromId: 'wrk_0',
              toId: 'wrk_1',
              kind: 'blocks',
              reason: 'Shared hotspot src/work-http.ts',
              source: 'hotspot',
              createdAt: '2026-12-27T00:00:00.000Z',
            },
          ],
          artifacts: [],
          runs: [],
          events: [],
          heritagePreview: {
            sourceWorkId: 'wrk_1',
            sourceTitle: 'Plan + isolate',
            sourceStatus: 'active',
            sourceProjectKey: 'metis',
            extractedAt: '2026-12-27T00:03:00.000Z',
            livingSpec: '',
            acceptance: [],
            items: [],
          },
          mount: {
            id: 'mnt_1',
            driver: 'git',
            rootPath: '/tmp/ws',
            config: {},
            createdAt: '2026-12-27T00:00:00.000Z',
          },
          linkedCwd: '/tmp/ws',
          leases: [sampleLease],
          workspaceCapabilities: sampleCapabilities,
        } satisfies WorkDetailResponse
      }
      return { ok: true }
    })

    const client = createMetisWorkClient(transport)

    const getSignal = new AbortController().signal
    const initialAutopilot = await client.getAutopilot({ signal: getSignal })
    assert.equal(initialAutopilot.autopilot.paused, false)
    assert.equal(initialAutopilot.autopilot.activeAutoRuns, 1)
    assert.equal(calls[0]?.path, METIS_WORK_ROUTES.autopilot)
    assert.equal(calls[0]?.init?.signal, getSignal)

    const pausedAutopilot = await client.updateAutopilot({
      paused: true,
      reason: 'manual hold',
      actor: 'human',
    })
    assert.equal(pausedAutopilot.autopilot.paused, true)
    assert.equal(pausedAutopilot.autopilot.pausedReason, 'manual hold')

    const dispatched = await client.dispatch({
      title: 'Plan + isolate',
      cwd: '/tmp/ws',
      roleId: 'planner',
      isolation: 'auto',
      planFirst: true,
    })
    assert.equal(dispatched.lease?.id, 'lse_1')
    assert.equal(dispatched.lease?.isolationKind, 'git_worktree')
    assert.equal(dispatched.work.sizingTier, 'milestone')
    assert.equal(dispatched.work.liveExecution?.state, 'running')
    assert.equal(dispatched.work.expectedOutputs?.[0]?.title, 'ADR 0016')
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), {
      title: 'Plan + isolate',
      cwd: '/tmp/ws',
      roleId: 'planner',
      isolation: 'auto',
      planFirst: true,
    })

    await client.performAction({
      workId: 'wrk_1',
      action: 'override_block',
      blockerWorkId: 'wrk_0',
      reason: 'False hotspot serialization',
    })
    assert.deepEqual(JSON.parse(String(calls[3]?.init?.body)), {
      workId: 'wrk_1',
      action: 'override_block',
      blockerWorkId: 'wrk_0',
      reason: 'False hotspot serialization',
    })

    await client.performAction({
      workId: 'wrk_1',
      action: 'materialize_split',
      proposal: {
        parentId: 'wrk_1',
        summary: 'Split by package boundary',
        children: [
          {
            tempId: 'c1',
            title: 'Client core',
            boundaryReason: 'independent_deliverable',
            expectedOutputs: [{ title: 'work-client.ts' }],
          },
          {
            tempId: 'c2',
            title: 'Desktop UI',
            dependsOn: ['c1'],
            boundaryReason: 'cross_workspace',
          },
        ],
      },
    })
    assert.equal(JSON.parse(String(calls[4]?.init?.body)).action, 'materialize_split')
    assert.equal(JSON.parse(String(calls[4]?.init?.body)).proposal.children.length, 2)

    await client.performAction({
      workId: 'wrk_1',
      action: 'reawaken',
      note: 'Quota recovered',
    })
    assert.deepEqual(JSON.parse(String(calls[5]?.init?.body)), {
      workId: 'wrk_1',
      action: 'reawaken',
      note: 'Quota recovered',
    })

    await client.mutateEdge({
      op: 'add',
      fromId: 'wrk_0',
      toId: 'wrk_1',
      kind: 'blocks',
      source: 'hotspot',
      reason: 'Same file',
    })
    assert.deepEqual(JSON.parse(String(calls[6]?.init?.body)), {
      op: 'add',
      fromId: 'wrk_0',
      toId: 'wrk_1',
      kind: 'blocks',
      source: 'hotspot',
      reason: 'Same file',
    })

    const artifactRes = await client.readArtifact({ id: 'art_img1', layer: 'l3' })
    assert.equal(artifactRes.artifact.kind, 'media')
    assert.equal(artifactRes.artifact.stage, 'review')
    assert.equal(artifactRes.artifact.originRoleId, 'qa')
    assert.equal(artifactRes.artifact.mimeType, 'image/png')
    assert.equal(artifactRes.artifact.encoding, 'base64')
    assert.equal(artifactRes.cas?.encoding, 'base64')
    assert.equal(artifactRes.cas?.mimeType, 'image/png')
    assert.equal(artifactRes.cas?.content, 'iVBORw==')

    const detail = await client.getItem('wrk_1')
    assert.equal(detail.leases?.length, 1)
    assert.equal(detail.workspaceCapabilities?.supportsIsolatedCheckout, true)
    assert.equal(detail.edges[0]?.source, 'hotspot')
    assert.equal(detail.work.liveExecution?.state, 'auditing')
  })

  it('surfaces FILE_CONFLICT metadata through MetisWorkClientError on writeWorkspaceFile', async () => {
    const { transport } = makeMockTransport(() => ({
      ok: false,
      code: 'FILE_CONFLICT',
      currentMtimeMs: 1700000001234,
      currentSha256: 'deadbeef',
      error: 'file-modified-on-disk',
    }))

    await assert.rejects(
      () =>
        writeWorkspaceFile(transport, {
          cwd: '/tmp/ws',
          path: 'README.md',
          content: 'updated',
          expectedSha256: 'oldhash',
        }),
      (err: unknown) =>
        err instanceof MetisWorkClientError &&
        err.code === 'FILE_CONFLICT' &&
        err.payload.currentMtimeMs === 1700000001234 &&
        err.payload.currentSha256 === 'deadbeef',
    )
  })

  it('throws MetisWorkClientError preserving code and extra payload on ok: false responses', async () => {
    const { transport } = makeMockTransport(() => ({
      ok: false,
      code: 'INTENTIONAL_FRICTION_REQUIRED',
      error: 'Destructive action requires confirmation',
      requiresConfirmation: true,
      requiredChecklist: ['Confirm irreversible compost'],
    }))
    const client = createMetisWorkClient(transport)

    await assert.rejects(
      () => client.performAction({ workId: 'wrk_1', action: 'compost' }),
      (err: unknown) => {
        assert.ok(err instanceof MetisWorkClientError)
        assert.equal(err.code, 'INTENTIONAL_FRICTION_REQUIRED')
        assert.equal(err.payload.requiresConfirmation, true)
        assert.deepEqual(err.payload.requiredChecklist, ['Confirm irreversible compost'])
        return true
      },
    )
  })

  it('forwards v2.1 redirect criterion & dispatchFollowup fields and preserves delivery metadata', async () => {
    const { transport, calls } = makeMockTransport(() => ({
      ok: true,
      action: 'redirect',
      work: {
        id: 'wrk_1',
        title: 'Demo',
        summary: '',
        livingSpec: '',
        status: 'shaping',
        cadence: 'once',
        cadenceState: {},
        autonomy: 'auto',
        prototypeMode: false,
        workspaceMountId: null,
        projectKey: 'metis',
        acceptance: ['窄窗无重叠'],
        anchors: [],
        traits: { discussing: true, redirectNote: '重议布局', redirectCriterion: '窄窗无重叠' },
        priorityScore: 0,
        ttlAt: null,
        revision: 3,
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:01:00.000Z',
      },
      card: {
        cardId: 'crd_1',
        workId: 'wrk_1',
        kind: 'decision',
        attentionLevel: 'L2',
        createdAt: '2026-12-27T00:01:00.000Z',
        l1: {
          badge: 'metis · 待澄清',
          title: 'Demo',
          deltaLine: 'Demo',
          risk: 'medium',
          reversible: true,
          intentionalFriction: false,
          confidence: 0.7,
          actions: [],
        },
        l2: {
          rationale: '',
          rejectedOptions: [],
          semanticDiffChunks: [],
          testProofs: [],
          seamfulBlindspots: [],
          acceptanceChecks: [{ text: '窄窗无重叠', verdict: 'pending' }],
        },
        l3: {
          artifactRefs: [],
          runIds: [],
          eventSeqRange: [0, 0],
        },
      },
      unlockedWorks: [],
      eventSeq: 9,
      deliveredToSessionId: 'sess_orch_1',
      followupError: null,
    }))
    const client = createMetisWorkClient(transport)

    const res = await client.performAction({
      workId: 'wrk_1',
      action: 'redirect',
      toStatus: 'shaping',
      note: '重议布局',
      criterion: '  窄窗无重叠  ',
      dispatchFollowup: true,
    })
    assert.equal(res.deliveredToSessionId, 'sess_orch_1')
    assert.equal(res.followupError, null)
    assert.equal(res.card.l2.acceptanceChecks?.[0]?.verdict, 'pending')

    assert.equal(calls.length, 1)
    const sent = JSON.parse(String(calls[0]?.init?.body ?? '{}')) as Record<string, unknown>
    assert.equal(sent.action, 'redirect')
    assert.equal(sent.toStatus, 'shaping')
    assert.equal(sent.criterion, '窄窗无重叠')
    assert.equal(sent.dispatchFollowup, true)

    await client.performAction({
      workId: 'wrk_1',
      action: 'redirect',
      toStatus: 'active',
      note: '微调样式',
      criterion: '   ',
      dispatchFollowup: false,
    })
    const sent2 = JSON.parse(String(calls[1]?.init?.body ?? '{}')) as Record<string, unknown>
    assert.equal('criterion' in sent2, false)
    assert.equal(sent2.dispatchFollowup, false)
  })

  it('supports includeContextPreview/previewRoleId on getItem and optional cwd + handoff metadata on existing-work dispatch', async () => {
    assert.equal(
      buildWorkItemPath({
        id: 'wrk_preview_1',
        includeContextPreview: true,
        previewRoleId: 'planner',
      }),
      '/api/metis/work/item?id=wrk_preview_1&includeContextPreview=1&previewRoleId=planner',
    )

    const { transport, calls } = makeMockTransport((path) => {
      if (path.startsWith(METIS_WORK_ROUTES.dispatch)) {
        return {
          ok: true,
          work: { id: 'wrk_handoff_1', title: 'Handoff', status: 'active' },
          run: { id: 'run_1', workId: 'wrk_handoff_1', kind: 'execute', status: 'running' },
          sessionId: 'sess_orch_2',
          cwd: '/repo/metis',
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    const client = createMetisWorkClient(transport)

    // Existing mounted workId handoff can omit cwd and forward handoffFromSessionId / handoffSummary
    const res = await client.dispatch({
      workId: 'wrk_handoff_1',
      title: 'Handoff to execution',
      roleId: 'orchestrator',
      handoffFromSessionId: 'sess_planner_1',
      handoffSummary: 'Plan finalized with 2 acceptance checks',
    })
    assert.equal(res.sessionId, 'sess_orch_2')
    const sent = JSON.parse(String(calls[0]?.init?.body ?? '{}')) as Record<string, unknown>
    assert.equal(sent.workId, 'wrk_handoff_1')
    assert.equal('cwd' in sent, false)
    assert.equal(sent.handoffFromSessionId, 'sess_planner_1')
    assert.equal(sent.handoffSummary, 'Plan finalized with 2 acceptance checks')

    // New work dispatch without workId still requires non-empty cwd
    await assert.rejects(
      () =>
        client.dispatch({
          title: 'New work missing cwd',
          roleId: 'planner',
        }),
      /requires a non-empty cwd/,
    )
  })
})
