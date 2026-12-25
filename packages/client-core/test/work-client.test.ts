import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  METIS_WORKSPACE_FILE_ROUTE,
  METIS_WORK_ROUTES,
  MetisWorkClientError,
  SIDECAR_EVENT_KINDS,
  SIDECAR_MESSAGE_ROLES,
  WORK_ACTION_TYPES,
  WORK_CADENCES,
  WORK_CAPABILITY_PACK_IDS,
  WORK_DISPATCH_ROLE_IDS,
  WORK_EDGE_KINDS,
  WORK_INTAKE_MODES,
  WORK_LENS_KINDS,
  WORK_LIFE_CHECKIN_OUTCOMES,
  WORK_STATUSES,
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
  parseWorkDispatchRoleId,
  parseWorkEdgeKind,
  parseWorkIntakeMode,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkStatus,
  parseWorkStreamEventKind,
  parseWorkTriageAction,
  writeWorkspaceFile,
  type RuntimeJsonTransport,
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
  it('exposes all 31 exact static work routes with zero dynamic :param segments', () => {
    const entries = Object.entries(METIS_WORK_ROUTES)
    assert.equal(entries.length, 31)
    for (const [, path] of entries) {
      assert.ok(path.startsWith('/api/metis/work/'), `unexpected route prefix: ${path}`)
      assert.equal(path.includes(':'), false, `route must be static exact path: ${path}`)
    }
    assert.equal(METIS_WORKSPACE_FILE_ROUTE, '/api/metis/workspace-file')
    assert.equal(parseWorkStatus('READY'), 'ready')
    assert.equal(parseWorkCadence('DECAYING'), 'decaying')
    assert.equal(parseWorkEdgeKind('CONTRADICTS'), 'contradicts')
    assert.equal(parseWorkActionType('RESOLVE_CONFLICT'), 'resolve_conflict')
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
    assert.ok(WORK_ACTION_TYPES.includes('review_rating'))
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
  it('dispatches typed requests across all 31 work routes and workspace file write with exact paths and JSON payloads', async () => {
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
      createWorktree: true,
      reasoningEffort: 'high',
      clientRequestId: 'req-dispatch-1',
    })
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

    assert.equal(calls.length, 36)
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
      createWorktree: true,
      reasoningEffort: 'high',
      clientRequestId: 'req-dispatch-1',
    })
    assert.equal(calls[27]?.path, METIS_WORK_ROUTES.triage)
    assert.equal(calls[27]?.init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[27]?.init?.body)), {
      workId: 'wrk_1',
      action: 'accept_conflict',
      targetWorkId: 'wrk_2',
      expectedRevision: 3,
    })
    assert.equal(calls[28]?.path, '/api/metis/work/sidecar/threads?limit=30')
    assert.equal(calls[29]?.path, '/api/metis/work/sidecar/thread?id=sct_1')
    assert.equal(calls[29]?.init, undefined)
    assert.equal(calls[30]?.path, '/api/metis/work/sidecar/thread?id=sct_1')
    assert.equal(calls[30]?.init?.method, 'DELETE')
    assert.equal(calls[31]?.path, METIS_WORK_ROUTES.sidecarAsk)
    assert.equal(calls[31]?.init?.method, 'POST')
    assert.equal(calls[32]?.path, METIS_WORK_ROUTES.sidecarCancel)
    assert.equal(calls[32]?.init?.method, 'POST')
    assert.equal(
      calls[33]?.path,
      '/api/metis/work/sidecar/events?threadId=sct_1&afterSeq=1&waitMs=10000',
    )
    assert.equal(calls[33]?.init?.signal, sidecarEventsController.signal)
    assert.equal(calls[34]?.path, METIS_WORK_ROUTES.sidecarPromote)
    assert.equal(calls[34]?.init?.method, 'POST')
    assert.equal(calls[35]?.path, METIS_WORKSPACE_FILE_ROUTE)
    assert.equal(calls[35]?.init?.method, 'PUT')
    assert.deepEqual(JSON.parse(String(calls[35]?.init?.body)), {
      cwd: '/tmp/ws',
      path: 'README.md',
      content: '# Hello\n',
      expectedSha256: 'abc',
    })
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
})
