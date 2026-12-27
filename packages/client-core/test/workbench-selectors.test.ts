import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_WORKBENCH_NAV_STACK,
  comparePinnedOrderUpdated,
  computeReorderedWorkspaceSessions,
  createDefaultGraphViewportMemory,
  createWorkbenchStore,
  findLatestOverviewViewport,
  isActiveSessionStatus,
  popWorkbenchNavStop,
  pushWorkbenchNavStop,
  selectActiveSession,
  selectArchivedSessions,
  selectAttentionSummary,
  selectLiveActivityStrip,
  selectUnifiedDecisionQueue,
  selectVisibleSessions,
  truncateWorkbenchNavStackTo,
  type AttentionItem,
  type BridgePendingInteractionDto,
  type GraphViewportMemory,
  type UnifiedDecisionQueueInput,
  type WorkGlassBoxCardDto,
  type WorkId,
  type WorkRecordDto,
  type WorkbenchNavStop,
  type WorkbenchSession,
} from '../dist/index.js'

function makeSession(
  overrides: Partial<WorkbenchSession> & { id: string },
): WorkbenchSession {
  return {
    nodeId: 'local',
    workspaceId: 'ws-metis',
    workspaceName: 'metis',
    workspacePath: '/work/metis',
    branch: 'main',
    title: `Session ${overrides.id}`,
    status: 'idle',
    archived: false,
    pinned: false,
    updatedAt: 1_000,
    hasCompletedTurn: true,
    ...overrides,
  }
}

function makeWorkRecord(
  id: WorkId,
  overrides: Partial<WorkRecordDto> = {},
): WorkRecordDto {
  return {
    id,
    title: `Work ${id}`,
    summary: '',
    livingSpec: '',
    status: 'active',
    cadence: 'once',
    cadenceState: {},
    autonomy: 'observe',
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: 'metis',
    acceptance: [],
    anchors: [],
    traits: {},
    priorityScore: 50,
    ttlAt: null,
    revision: 1,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T01:00:00.000Z',
    ...overrides,
  }
}

function makeCard(
  workId: WorkId,
  kind: 'review' | 'conflict',
  overrides: Partial<WorkGlassBoxCardDto['l1']> = {},
  createdAt = '2026-12-26T01:00:00.000Z',
): WorkGlassBoxCardDto {
  return {
    cardId: `crd_${workId}_${kind}`,
    workId,
    kind,
    attentionLevel: 'L1',
    createdAt,
    l1: {
      badge: kind,
      title: `Card ${workId}`,
      deltaLine: `${kind} delta`,
      risk: kind === 'conflict' ? 'high' : 'low',
      reversible: true,
      intentionalFriction: false,
      confidence: 0.9,
      actions: [],
      ...overrides,
    },
    l2: {
      rationale: '',
      rejectedOptions: [],
      semanticDiffChunks: [],
      testProofs: [],
      seamfulBlindspots: [],
    },
    l3: {
      artifactRefs: [],
      runIds: [],
      eventSeqRange: [0, 0],
    },
  }
}

describe('workbench-selectors · preserved exports', () => {
  it('preserves all existing selector exports and behavior', () => {
    const store = createWorkbenchStore({
      nodes: [
        {
          id: 'local',
          label: 'Laptop',
          kind: 'local',
          status: 'online',
          runningCount: 1,
          attentionCount: 0,
        },
      ],
      sessions: [
        makeSession({ id: 's1', status: 'running', updatedAt: 200 }),
        makeSession({ id: 's2', status: 'idle', archived: true, updatedAt: 300 }),
      ],
      activeSessionId: 's1',
    })
    const state = store.getSnapshot()
    assert.equal(isActiveSessionStatus('running'), true)
    assert.equal(isActiveSessionStatus('idle'), false)
    assert.equal(selectActiveSession(state)?.id, 's1')
    assert.deepEqual(
      selectVisibleSessions(state).map((s) => s.id),
      ['s1'],
    )
    assert.deepEqual(
      selectArchivedSessions(state).map((s) => s.id),
      ['s2'],
    )
    assert.equal(selectAttentionSummary(state).runningCount, 1)
    assert.equal(
      comparePinnedOrderUpdated(state.sessions[0]!, state.sessions[1]!) > 0,
      true,
    )
    assert.equal(computeReorderedWorkspaceSessions(state.sessions, 's1', 's1'), null)
  })
})

describe('selectUnifiedDecisionQueue', () => {
  it('consumes WorkbenchState directly and filters by hostScope and projectFilter', () => {
    const attentionItems: readonly AttentionItem[] = [
      {
        id: 'att-q',
        nodeId: 'local',
        sessionId: 's-q',
        kind: 'question',
        title: 'Pick port',
        summary: 'Use 8080 or 9090?',
        hostLabel: 'Laptop',
        cwd: '/work/metis',
        createdAt: 200,
      },
      {
        id: 'att-safe',
        nodeId: 'local',
        sessionId: 's-write',
        kind: 'approval',
        title: 'Run pnpm test',
        summary: 'pnpm test',
        riskTier: 'medium',
        hostLabel: 'Laptop',
        cwd: '/work/metis',
        createdAt: 300,
      },
      {
        id: 'att-dest',
        nodeId: 'gpu-1',
        sessionId: 's-dest',
        kind: 'approval',
        title: 'Clean checkpoints',
        summary: 'rm -rf checkpoints',
        riskTier: 'destructive',
        hostLabel: 'Lab GPU',
        cwd: '/srv/trainer',
        createdAt: 400,
      },
    ]

    const store = createWorkbenchStore({
      nodes: [
        { id: 'local', label: 'Laptop', kind: 'local', status: 'online', runningCount: 0, attentionCount: 2 },
        { id: 'gpu-1', label: 'Lab GPU', kind: 'remote', status: 'online', runningCount: 0, attentionCount: 1 },
      ],
      sessions: [
        makeSession({ id: 's-q', nodeId: 'local', workspaceName: 'metis', status: 'needs_input' }),
        makeSession({ id: 's-write', nodeId: 'local', workspaceName: 'metis', status: 'needs_approval' }),
        makeSession({ id: 's-dest', nodeId: 'gpu-1', workspaceName: 'trainer', status: 'needs_approval' }),
      ],
      attentionItems,
      activeSessionId: 's-write',
    })

    const state = store.getSnapshot()
    const allQueue = selectUnifiedDecisionQueue(state, 'all')

    // Destructive approval > normal approval > question, with zero duplicate status-fallback rows.
    assert.deepEqual(
      allQueue.items.map((item) => item.sessionId),
      ['s-dest', 's-write', 's-q'],
    )
    assert.equal(allQueue.totalCount, 3)
    assert.equal(allQueue.blockingCount, 3)
    assert.equal(allQueue.approvalCount, 2)
    assert.equal(allQueue.questionCount, 1)
    assert.equal(allQueue.items[1]?.isActive, true)

    const localOnly = selectUnifiedDecisionQueue(state, 'local')
    assert.deepEqual(
      localOnly.items.map((item) => item.sessionId),
      ['s-write', 's-q'],
    )

    const trainerOnly = selectUnifiedDecisionQueue(state, 'all', 'TRAINER')
    assert.deepEqual(
      trainerOnly.items.map((item) => item.sessionId),
      ['s-dest'],
    )
  })

  it('consumes Desktop-shaped snapshots with approvals, questions, reviews, conflicts, and shaping triage', () => {
    const bridgePending: readonly BridgePendingInteractionDto[] = [
      {
        id: 'bp-approval',
        kind: 'session_approval',
        source: {
          sessionId: 'sess-1',
          sessionTitle: 'Refactor layout',
          workspaceLabel: 'metis',
          workId: 'wrk_layout',
        },
        blocking: true,
        prompt: 'git clean -fd',
        impact: 'Deletes untracked files',
        payload: {
          kind: 'approval',
          requestId: 'req-1',
          toolName: 'bash',
          riskLevel: 'destructive',
        },
        actions: [],
        createdAt: '2026-12-26T02:00:00.000Z',
      },
      {
        id: 'bp-review',
        kind: 'work_review',
        source: {
          workId: 'wrk_rev1',
          workTitle: 'Schema v3 migration',
          workspaceLabel: 'metis',
        },
        blocking: false,
        prompt: 'Ready for review',
        impact: 'Low',
        payload: { kind: 'work_review', workId: 'wrk_rev1', risk: 'low' },
        actions: [],
        createdAt: '2026-12-26T01:30:00.000Z',
      },
    ]

    const desktopLike: UnifiedDecisionQueueInput = {
      hosts: [
        { id: 'local', name: 'My Laptop', lifecycle: 'active' },
        { id: 'hidden-host', name: 'Hidden Box', lifecycle: 'hidden' },
      ],
      hiddenHostIds: ['hidden-host'],
      activeSessionId: 'sess-2',
      sessions: [
        {
          id: 'sess-1',
          hostId: 'local',
          hostName: 'My Laptop',
          project: 'metis',
          title: 'Refactor layout',
          status: 'approval',
          archived: false,
          updatedAtMs: 5_000,
        },
        {
          id: 'sess-2',
          hostId: 'local',
          hostName: 'My Laptop',
          project: 'metis',
          title: 'Design API',
          status: 'question',
          archived: false,
          updatedAtMs: 4_000,
        },
        {
          id: 'sess-hidden',
          hostId: 'hidden-host',
          hostName: 'Hidden Box',
          project: 'metis',
          title: 'Hidden approval',
          status: 'approval',
          archived: false,
          updatedAtMs: 9_000,
        },
      ],
      // Duplicate approval for sess-1 must be deduped against bridgePending.
      pendingApprovalsBySession: {
        'sess-1': {
          id: 'dup-app-1',
          sessionId: 'sess-1',
          hostName: 'My Laptop',
          toolName: 'bash',
          command: 'git clean -fd',
          riskLevel: 'destructive',
          receivedAtMs: 1_000,
        },
      },
      pendingQuestionsBySession: {
        'sess-2': {
          id: 'q-2',
          sessionId: 'sess-2',
          prompt: 'Should we expose TD layout?',
          mode: 'form',
          receivedAtMs: 1_700_000_000_000,
        },
      },
      workByNode: {
        local: {
          status: 'ready',
          bridge: {
            pendingInteractions: bridgePending,
            sessionBindings: { 'sess-1': 'wrk_layout' },
          },
          digest: {
            conflictCards: [
              makeCard('wrk_conf1', 'conflict', { title: 'Conflicting spec' }, '2026-12-26T01:00:00.000Z'),
            ],
            // Duplicate review card for wrk_rev1 must be deduped against bridgePending.
            pendingReviewCards: [
              makeCard('wrk_rev1', 'review', { title: 'Schema v3 migration' }),
            ],
          },
          works: [
            makeWorkRecord('wrk_conf1', { projectKey: 'metis', status: 'blocked' }),
            makeWorkRecord('wrk_rev1', { projectKey: 'metis', status: 'review' }),
            makeWorkRecord('wrk_triage1', {
              projectKey: 'metis',
              status: 'shaping',
              title: 'Quick capture merge candidate',
              traits: {
                intakeTriage: {
                  state: 'suggested_merge',
                  summary: 'Similar to wrk_layout',
                },
              },
            }),
            makeWorkRecord('wrk_triage_conf', {
              projectKey: 'notes',
              status: 'shaping',
              title: 'Non-blocking conflict proposal',
              traits: {
                intakeTriage: {
                  state: 'suggested_conflict',
                  summary: 'Conflicts with existing ADR',
                },
              },
            }),
          ],
        },
      },
    }

    const queue = selectUnifiedDecisionQueue(desktopLike, 'all')

    // Expected strict order:
    // Blocking: 1. destructive approval (sess-1), 2. elicitation (sess-2), 3. blocking work_conflict (wrk_conf1)
    // Non-blocking: 4. non-blocking work_conflict (wrk_triage_conf), 5. work_review (wrk_rev1), 6. work_triage (wrk_triage1)
    assert.deepEqual(
      queue.items.map((item) => ({
        kind: item.kind,
        blocking: item.blocking,
        ref: item.sessionId ?? item.workId,
      })),
      [
        { kind: 'approval', blocking: true, ref: 'sess-1' },
        { kind: 'elicitation', blocking: true, ref: 'sess-2' },
        { kind: 'work_conflict', blocking: true, ref: 'wrk_conf1' },
        { kind: 'work_conflict', blocking: false, ref: 'wrk_triage_conf' },
        { kind: 'work_review', blocking: false, ref: 'wrk_rev1' },
        { kind: 'work_triage', blocking: false, ref: 'wrk_triage1' },
      ],
    )
    assert.equal(queue.totalCount, 6)
    assert.equal(queue.blockingCount, 3)
    assert.equal(queue.approvalCount, 1)
    assert.equal(queue.questionCount, 1)
    assert.equal(queue.conflictCount, 2)
    assert.equal(queue.reviewCount, 1)
    assert.equal(queue.triageCount, 1)

    const metisOnly = selectUnifiedDecisionQueue(desktopLike, 'local', 'metis')
    assert.equal(metisOnly.totalCount, 5)
    assert.equal(
      metisOnly.items.some((item) => item.workId === 'wrk_triage_conf'),
      false,
    )
  })

  it('does not let hidden or out-of-scope hosts suppress in-scope items sharing the same workId', () => {
    const sharedConflictWorkId: WorkId = 'wrk_shared_conflict'
    const sharedReviewWorkId: WorkId = 'wrk_shared_review'
    const sharedTriageWorkId: WorkId = 'wrk_shared_triage'

    const makeTriageWork = (title: string): WorkRecordDto =>
      makeWorkRecord(sharedTriageWorkId, {
        title,
        projectKey: 'metis',
        status: 'shaping',
        traits: {
          intakeTriage: {
            state: 'suggested_merge',
            summary: `Merge ${title}`,
          },
        },
      })

    const input: UnifiedDecisionQueueInput = {
      hosts: [
        // Alphabetically BEFORE `local` so it is visited first in `workByNode`.
        { id: 'a-hidden', name: 'Hidden Host', lifecycle: 'hidden' },
        { id: 'b-remote', name: 'Remote Host', lifecycle: 'active' },
        { id: 'local', name: 'Local Laptop', lifecycle: 'active' },
      ],
      hiddenHostIds: ['a-hidden'],
      workByNode: {
        'a-hidden': {
          status: 'ready',
          bridge: {
            pendingInteractions: [
              {
                id: 'bp-hidden-review',
                kind: 'work_review',
                source: {
                  workId: sharedReviewWorkId,
                  workTitle: 'Hidden review',
                  workspaceLabel: 'metis',
                },
                blocking: false,
                prompt: 'Hidden review prompt',
                impact: 'Low',
                payload: { kind: 'work_review', workId: sharedReviewWorkId, risk: 'low' },
                actions: [],
                createdAt: '2026-12-26T01:00:00.000Z',
              },
            ],
          },
          digest: {
            conflictCards: [makeCard(sharedConflictWorkId, 'conflict', { title: 'Hidden conflict' })],
            pendingReviewCards: [makeCard(sharedReviewWorkId, 'review', { title: 'Hidden review card' })],
          },
          works: [
            makeWorkRecord(sharedConflictWorkId, { projectKey: 'metis', status: 'blocked' }),
            makeWorkRecord(sharedReviewWorkId, { projectKey: 'metis', status: 'review' }),
            makeTriageWork('Hidden triage'),
          ],
        },
        'b-remote': {
          status: 'ready',
          digest: {
            conflictCards: [makeCard(sharedConflictWorkId, 'conflict', { title: 'Remote conflict' })],
            pendingReviewCards: [makeCard(sharedReviewWorkId, 'review', { title: 'Remote review' })],
          },
          works: [
            makeWorkRecord(sharedConflictWorkId, { projectKey: 'metis', status: 'blocked' }),
            makeWorkRecord(sharedReviewWorkId, { projectKey: 'metis', status: 'review' }),
            makeTriageWork('Remote triage'),
          ],
        },
        local: {
          status: 'ready',
          digest: {
            conflictCards: [makeCard(sharedConflictWorkId, 'conflict', { title: 'Local conflict' })],
            pendingReviewCards: [makeCard(sharedReviewWorkId, 'review', { title: 'Local review' })],
          },
          works: [
            makeWorkRecord(sharedConflictWorkId, { projectKey: 'metis', status: 'blocked' }),
            makeWorkRecord(sharedReviewWorkId, { projectKey: 'metis', status: 'review' }),
            makeTriageWork('Local triage'),
          ],
        },
      },
    }

    // Scoped to `local`: neither `a-hidden` (hidden) nor `b-remote` (out-of-scope) may suppress `local`.
    const localQueue = selectUnifiedDecisionQueue(input, 'local')
    assert.deepEqual(
      localQueue.items.map((item) => ({
        hostId: item.hostId,
        kind: item.kind,
        workId: item.workId,
        title: item.title,
      })),
      [
        { hostId: 'local', kind: 'work_conflict', workId: sharedConflictWorkId, title: 'Local conflict' },
        { hostId: 'local', kind: 'work_review', workId: sharedReviewWorkId, title: 'Local review' },
        { hostId: 'local', kind: 'work_triage', workId: sharedTriageWorkId, title: 'Local triage' },
      ],
    )

    // Across `all` visible hosts: both `b-remote` and `local` retain their per-host items, while `a-hidden` is excluded.
    const allQueue = selectUnifiedDecisionQueue(input, 'all')
    assert.equal(allQueue.items.some((item) => item.hostId === 'a-hidden'), false)
    assert.equal(allQueue.items.filter((item) => item.hostId === 'b-remote').length, 3)
    assert.equal(allQueue.items.filter((item) => item.hostId === 'local').length, 3)
    assert.equal(allQueue.totalCount, 6)
  })

  it('does not let a bridge entry failing projectFilter suppress a matching session approval with populated session.project', () => {
    const input: UnifiedDecisionQueueInput = {
      hosts: [{ id: 'local', name: 'My Laptop', lifecycle: 'active' }],
      sessions: [
        {
          id: 'sess-proj',
          hostId: 'local',
          hostName: 'My Laptop',
          project: 'metis',
          title: 'Build feature',
          status: 'approval',
          archived: false,
          updatedAtMs: 5_000,
        },
      ],
      workByNode: {
        local: {
          status: 'ready',
          bridge: {
            pendingInteractions: [
              {
                id: 'bp-empty-proj',
                kind: 'session_approval',
                source: {
                  sessionId: 'sess-proj',
                  sessionTitle: 'Build feature',
                  // Empty workspaceLabel yields empty project on bridge entry, failing `projectFilter: 'metis'`.
                  workspaceLabel: '',
                },
                blocking: true,
                prompt: 'pnpm run build',
                impact: 'Runs workspace build',
                payload: {
                  kind: 'approval',
                  requestId: 'req-empty-proj',
                  toolName: 'bash',
                  riskLevel: 'medium',
                },
                actions: [],
                createdAt: '2026-12-26T02:00:00.000Z',
              },
            ],
          },
          works: [],
        },
      },
      pendingApprovalsBySession: {
        'sess-proj': {
          id: 'app-resolved-proj',
          sessionId: 'sess-proj',
          hostId: 'local',
          hostName: 'My Laptop',
          toolName: 'bash',
          command: 'pnpm run build',
          riskLevel: 'medium',
          receivedAtMs: 2_000,
        },
      },
    }

    const filtered = selectUnifiedDecisionQueue(input, 'local', 'metis')
    assert.equal(filtered.totalCount, 1)
    assert.equal(filtered.approvalCount, 1)
    assert.equal(filtered.items[0]?.sessionId, 'sess-proj')
    assert.equal(filtered.items[0]?.project, 'metis')
    assert.equal(filtered.items[0]?.id, 'local:approval:sess-proj:app-resolved-proj')
  })
})

describe('selectLiveActivityStrip', () => {
  it('returns visible=false when idle and sorts approval > question > running capped at top-5 with overflowCount', () => {
    const emptyStrip = selectLiveActivityStrip(
      {
        sessions: [
          makeSession({ id: 'idle-1', status: 'idle' }),
          makeSession({ id: 'arch-run', status: 'running', archived: true }),
          {
            id: 'sidecar-1',
            hostId: 'local',
            title: 'Sidecar ask',
            status: 'running',
            origin: 'sidecar',
            updatedAtMs: 9_999,
          },
        ],
      },
      'all',
    )
    assert.equal(emptyStrip.visible, false)
    assert.equal(emptyStrip.totalActiveCount, 0)
    assert.equal(emptyStrip.overflowCount, 0)
    assert.deepEqual(emptyStrip.items, [])

    const busyInput = {
      hosts: [
        { id: 'local', name: 'Laptop' },
        { id: 'gpu-1', name: 'GPU' },
        { id: 'hidden-1', name: 'Hidden', lifecycle: 'hidden' },
      ],
      activeSessionId: 'run-2',
      sessions: [
        { id: 'run-1', hostId: 'local', project: 'metis', title: 'Run 1', status: 'running', updatedAtMs: 100 },
        { id: 'run-2', hostId: 'local', project: 'metis', title: 'Run 2', status: 'running', updatedAtMs: 500 },
        { id: 'run-3', hostId: 'gpu-1', project: 'ml', title: 'Run 3', status: 'running', updatedAtMs: 400 },
        { id: 'run-4', hostId: 'gpu-1', project: 'ml', title: 'Run 4', status: 'running', updatedAtMs: 300 },
        { id: 'q-1', hostId: 'local', project: 'metis', title: 'Question 1', status: 'question', updatedAtMs: 200 },
        { id: 'app-1', hostId: 'gpu-1', project: 'ml', title: 'Approval 1', status: 'needs_approval', updatedAtMs: 50 },
        { id: 'app-2', hostId: 'local', project: 'metis', title: 'Approval 2', status: 'approval', updatedAtMs: 250 },
        { id: 'hidden-run', hostId: 'hidden-1', project: 'secret', title: 'Hidden', status: 'running', updatedAtMs: 999 },
        { id: 'draft-run', hostId: 'local', project: 'metis', title: 'Draft', status: 'running', isDraft: true, updatedAtMs: 999 },
      ],
    }

    const top5 = selectLiveActivityStrip(busyInput, 'all')
    assert.equal(top5.visible, true)
    assert.equal(top5.totalActiveCount, 7)
    assert.equal(top5.overflowCount, 2)
    assert.deepEqual(
      top5.items.map((item) => ({ id: item.sessionId, status: item.status })),
      [
        { id: 'app-2', status: 'approval' },
        { id: 'app-1', status: 'approval' },
        { id: 'q-1', status: 'question' },
        { id: 'run-2', status: 'running' },
        { id: 'run-3', status: 'running' },
      ],
    )
    assert.equal(top5.items[3]?.isActive, true)

    // Scoped to a single host narrows items & overflow accurately.
    const localTop2 = selectLiveActivityStrip(busyInput, 'local', 2)
    assert.equal(localTop2.totalActiveCount, 4)
    assert.equal(localTop2.overflowCount, 2)
    assert.deepEqual(
      localTop2.items.map((item) => item.sessionId),
      ['app-2', 'q-1'],
    )
  })
})

describe('workbenchNavStack viewport-memory helpers', () => {
  it('enforces the 32-frame cap by evicting oldest stops', () => {
    assert.equal(MAX_WORKBENCH_NAV_STACK, 32)
    let stack: readonly WorkbenchNavStop[] = []
    for (let i = 0; i < 40; i += 1) {
      stack = pushWorkbenchNavStop(stack, {
        layer: 'L2_work',
        hostId: 'local',
        workId: `wrk_${i}`,
      })
    }
    assert.equal(stack.length, 32)
    assert.deepEqual(stack[0], {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_8',
    })
    assert.deepEqual(stack[31], {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_39',
    })
  })

  it('coalesces consecutive duplicate stops idempotently while updating latest L0 viewport', () => {
    const initialViewport: GraphViewportMemory = {
      panX: -120.5,
      panY: 84,
      zoom: 1.25,
      projectFilter: 'metis',
      includeTerminal: false,
      direction: 'LR',
      selectedNodeId: 'wrk_focus',
      highlightedNodeIds: ['wrk_focus', 'wrk_down'],
    }

    const l0Stop: WorkbenchNavStop = {
      layer: 'L0_overview',
      hostId: 'local',
      ledgerTab: 'graph',
      viewport: initialViewport,
    }

    const s1 = pushWorkbenchNavStop([], l0Stop)
    const s2 = pushWorkbenchNavStop(s1, l0Stop)
    assert.equal(s2, s1) // referential stability on exact no-op repeat
    assert.equal(s2.length, 1)

    // Consecutive L0 push with panned viewport replaces top frame without increasing depth.
    const updatedViewport: GraphViewportMemory = {
      ...initialViewport,
      panX: -240,
      panY: 160,
      zoom: 0.85,
      selectedNodeId: 'wrk_next',
    }
    const s3 = pushWorkbenchNavStop(s2, {
      layer: 'L0_overview',
      hostId: 'local',
      ledgerTab: 'graph',
      viewport: updatedViewport,
    })
    assert.equal(s3.length, 1)
    assert.deepEqual(findLatestOverviewViewport(s3), updatedViewport)

    // Consecutive L2 push to the same workId coalesces.
    const s4 = pushWorkbenchNavStop(s3, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_next',
    })
    const s5 = pushWorkbenchNavStop(s4, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_next',
    })
    assert.equal(s5, s4)
    assert.equal(s5.length, 2)
  })

  it('restores exact GraphViewportMemory on pop, breadcrumb truncation, and latest-overview lookup', () => {
    const savedViewport = createDefaultGraphViewportMemory({
      panX: 312,
      panY: -94,
      zoom: 1.4,
      projectFilter: 'metis',
      includeTerminal: true,
      direction: 'TD',
      selectedNodeId: 'wrk_a',
      highlightedNodeIds: ['wrk_a', 'wrk_b'],
    })

    let stack: readonly WorkbenchNavStop[] = []
    stack = pushWorkbenchNavStop(stack, {
      layer: 'L0_overview',
      hostId: 'local',
      ledgerTab: 'graph',
      viewport: savedViewport,
    })
    stack = pushWorkbenchNavStop(stack, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_a',
    })
    stack = pushWorkbenchNavStop(stack, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_b',
    })
    stack = pushWorkbenchNavStop(stack, {
      layer: 'L3_session',
      hostId: 'local',
      sessionId: 'sess-9',
      workId: 'wrk_b',
    })

    // Latest overview lookup finds L0 even when buried below L2/L3 frames.
    assert.deepEqual(findLatestOverviewViewport(stack, 'local'), savedViewport)
    assert.equal(findLatestOverviewViewport(stack, 'other-host'), null)

    // Breadcrumb click to `wrk_a` truncates stack back to preceding frames ([L0]).
    const truncatedToWork = truncateWorkbenchNavStackTo(stack, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_a',
    })
    assert.equal(truncatedToWork.matchedIndex, 1)
    assert.deepEqual(truncatedToWork.stop, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_a',
    })
    assert.equal(truncatedToWork.stack.length, 1)

    // Popping from `[L0]` restores exact `{ panX, panY, zoom, projectFilter, selectedNodeId }`.
    const popped = popWorkbenchNavStop(truncatedToWork.stack)
    assert.equal(popped.stack.length, 0)
    assert.equal(popped.stop?.layer, 'L0_overview')
    if (popped.stop?.layer === 'L0_overview') {
      assert.deepEqual(popped.stop.viewport, savedViewport)
    }

    // Popping empty stack is a safe no-op.
    const emptyPop = popWorkbenchNavStop(popped.stack)
    assert.equal(emptyPop.stop, null)
    assert.equal(emptyPop.stack.length, 0)

    // Out-of-bounds index truncation is a safe no-op.
    const invalidTruncate = truncateWorkbenchNavStackTo(stack, 99)
    assert.equal(invalidTruncate.stop, null)
    assert.equal(invalidTruncate.matchedIndex, -1)
    assert.equal(invalidTruncate.stack, stack)
  })

  it("preserves 'board' ledgerTab across L0 -> L2 -> back pop and breadcrumb truncation", () => {
    const boardViewport = createDefaultGraphViewportMemory({
      projectFilter: 'metis',
      selectedNodeId: 'wrk_board_1',
    })

    let stack: readonly WorkbenchNavStop[] = []
    stack = pushWorkbenchNavStop(stack, {
      layer: 'L0_overview',
      hostId: 'local',
      ledgerTab: 'board',
      viewport: boardViewport,
    })
    stack = pushWorkbenchNavStop(stack, {
      layer: 'L2_work',
      hostId: 'local',
      workId: 'wrk_board_1',
    })

    const poppedWork = popWorkbenchNavStop(stack)
    assert.equal(poppedWork.stop?.layer, 'L2_work')

    const poppedBoard = popWorkbenchNavStop(poppedWork.stack)
    assert.equal(poppedBoard.stop?.layer, 'L0_overview')
    if (poppedBoard.stop?.layer === 'L0_overview') {
      assert.equal(poppedBoard.stop.ledgerTab, 'board')
      assert.deepEqual(poppedBoard.stop.viewport, boardViewport)
    }

    const truncatedBoard = truncateWorkbenchNavStackTo(stack, {
      layer: 'L0_overview',
      ledgerTab: 'board',
    })
    assert.equal(truncatedBoard.matchedIndex, 0)
    assert.equal(truncatedBoard.stop?.layer, 'L0_overview')
    if (truncatedBoard.stop?.layer === 'L0_overview') {
      assert.equal(truncatedBoard.stop.ledgerTab, 'board')
    }
  })
})
