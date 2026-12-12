import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createExternalStore,
  createWorkbenchStore,
  selectActiveSession,
  selectArchivedSessions,
  selectAttentionSummary,
  selectVisibleSessions,
  type AttentionItem,
  type WorkbenchNode,
  type WorkbenchSession,
} from '../dist/index.js'

const NODES: readonly WorkbenchNode[] = [
  { id: 'local', label: 'MacBook Pro', kind: 'local', status: 'online', runningCount: 1, attentionCount: 1 },
  { id: 'gpu-1', label: 'Lab GPU', kind: 'remote', status: 'online', runningCount: 2, attentionCount: 2 },
]

function makeSession(overrides: Partial<WorkbenchSession> & { id: string }): WorkbenchSession {
  return {
    nodeId: 'local', workspaceId: 'ws-metis', workspaceName: 'metis', workspacePath: '/work/metis',
    branch: 'main', title: `Session ${overrides.id}`, status: 'idle',
    archived: false, pinned: false, updatedAt: 1_000, hasCompletedTurn: true,
    ...overrides,
  }
}

describe('createExternalStore', () => {
  it('preserves snapshot referential stability on no-op updates and honors unsubscribe', () => {
    const store = createExternalStore({ count: 1 })
    const initialSnap = store.getSnapshot()
    let calls = 0
    const unsub = store.subscribe(() => { calls += 1 })

    store.setState(initialSnap)
    store.update((prev) => prev)
    assert.equal(calls, 0)
    assert.equal(store.getSnapshot(), initialSnap)

    store.update((prev) => ({ count: prev.count + 1 }))
    const nextSnap = store.getSnapshot()
    assert.equal(calls, 1)
    assert.equal(nextSnap.count, 2)
    assert.equal(store.getSnapshot(), nextSnap)

    unsub()
    store.setState({ count: 3 })
    assert.equal(calls, 1)
    assert.equal(store.getSnapshot().count, 3)
  })
})

describe('createWorkbenchStore', () => {
  it('filters by host scope and quick filter query', () => {
    const store = createWorkbenchStore({
      nodes: NODES,
      sessions: [
        makeSession({ id: 's1', nodeId: 'local', title: 'Fix sidebar', branch: 'feat/nav', updatedAt: 100 }),
        makeSession({ id: 's2', nodeId: 'gpu-1', title: 'Train LoRA', workspaceName: 'trainer', updatedAt: 200 }),
        makeSession({ id: 's3', nodeId: 'gpu-1', title: 'Audit logs', previewText: 'token rotated', updatedAt: 300 }),
      ],
    })

    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['s3', 's2', 's1'])

    store.setActiveNodeScope('gpu-1')
    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['s3', 's2'])

    store.setFilterQuery('LORA')
    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['s2'])

    store.setActiveNodeScope('all')
    store.setFilterQuery('feat/nav')
    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['s1'])

    store.setFilterQuery('lab gpu')
    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['s3', 's2'])
  })

  it('keeps archived sessions orthogonal to both status and project group modes', () => {
    const store = createWorkbenchStore({
      nodes: NODES,
      sessions: [
        makeSession({ id: 'idle-1', status: 'idle', updatedAt: 400 }),
        makeSession({ id: 'run-1', status: 'running', updatedAt: 100 }),
        makeSession({ id: 'app-1', status: 'needs_approval', updatedAt: 50 }),
        makeSession({ id: 'arch-1', status: 'idle', archived: true, updatedAt: 500 }),
        makeSession({ id: 'arch-2', status: 'needs_approval', archived: true, updatedAt: 600 }),
      ],
    })

    store.setGroupMode('status')
    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['app-1', 'run-1', 'idle-1'])
    assert.deepEqual(selectArchivedSessions(store.getSnapshot()).map((s) => s.id), ['arch-2', 'arch-1'])

    store.setGroupMode('project')
    assert.deepEqual(selectVisibleSessions(store.getSnapshot()).map((s) => s.id), ['idle-1', 'run-1', 'app-1'])
    assert.deepEqual(selectArchivedSessions(store.getSnapshot()).map((s) => s.id), ['arch-2', 'arch-1'])
  })

  it('guards active sessions on archive and supports idle archive + undo restore', () => {
    const store = createWorkbenchStore({
      sessions: [
        makeSession({ id: 'idle-s', status: 'idle' }),
        makeSession({ id: 'run-s', status: 'running' }),
        makeSession({ id: 'appr-s', status: 'needs_approval' }),
      ],
      activeSessionId: 'idle-s',
    })

    const snapBefore = store.getSnapshot()
    const blockedRun = store.archiveSession('run-s')
    assert.deepEqual(blockedRun, { ok: false, reason: 'active_session', sessionId: 'run-s' })
    assert.equal(store.getSnapshot(), snapBefore)

    const blockedApproval = store.archiveSession('appr-s')
    assert.deepEqual(blockedApproval, { ok: false, reason: 'active_session', sessionId: 'appr-s' })

    const archivedIdle = store.archiveSession('idle-s')
    assert.equal(archivedIdle.ok, true)
    assert.equal(store.getSnapshot().lastArchivedSessionId, 'idle-s')
    assert.equal(selectActiveSession(store.getSnapshot()), null)
    assert.deepEqual(selectArchivedSessions(store.getSnapshot()).map((s) => s.id), ['idle-s'])

    if (archivedIdle.ok) assert.equal(store.restoreSession(archivedIdle.undo), true)
    assert.equal(store.getSnapshot().lastArchivedSessionId, null)
    assert.equal(selectActiveSession(store.getSnapshot())?.id, 'idle-s')
    assert.deepEqual(selectArchivedSessions(store.getSnapshot()), [])

    assert.equal(store.archiveSession('run-s', { force: true }).ok, true)
    assert.equal(store.restoreSession(), true)
    assert.equal(store.getSnapshot().sessions.find((s) => s.id === 'run-s')?.archived, false)
  })

  it('reorders sessions within the same workspace and rejects cross-workspace drags', () => {
    const store = createWorkbenchStore({
      groupMode: 'project',
      sessions: [
        makeSession({ id: 'a1', workspaceId: 'ws-a', updatedAt: 300 }),
        makeSession({ id: 'a2', workspaceId: 'ws-a', updatedAt: 200 }),
        makeSession({ id: 'a3', workspaceId: 'ws-a', updatedAt: 100 }),
        makeSession({ id: 'b1', workspaceId: 'ws-b', updatedAt: 50 }),
      ],
    })

    const snapBeforeCross = store.getSnapshot()
    assert.equal(store.reorderSessionInWorkspace('a1', 'b1'), false)
    assert.equal(store.getSnapshot(), snapBeforeCross)

    assert.equal(store.reorderSessionInWorkspace('a3', 'a1'), true)
    const wsAOrder = selectVisibleSessions(store.getSnapshot())
      .filter((s) => s.workspaceId === 'ws-a')
      .map((s) => s.id)
    assert.deepEqual(wsAOrder, ['a3', 'a1', 'a2'])

    store.togglePinSession('a2')
    assert.equal(selectVisibleSessions(store.getSnapshot())[0]?.id, 'a2')
  })

  it('aggregates attention and running counts across multiple hosts', () => {
    const items: readonly AttentionItem[] = [
      {
        id: 'att-1', nodeId: 'local', sessionId: 's1', kind: 'approval',
        title: 'Run migration', summary: 'prisma migrate', riskTier: 'medium',
        hostLabel: 'MacBook Pro', cwd: '/work/metis', createdAt: 10,
      },
      {
        id: 'att-2', nodeId: 'gpu-1', sessionId: 's2', kind: 'approval',
        title: 'Delete checkpoint', summary: 'rm old ckpt', riskTier: 'destructive',
        hostLabel: 'Lab GPU', cwd: '/srv/train', createdAt: 20,
      },
      {
        id: 'att-3', nodeId: 'gpu-1', sessionId: 's3', kind: 'question',
        title: 'Choose branch', summary: 'main or release?',
        hostLabel: 'Lab GPU', cwd: '/srv/train', createdAt: 30, options: ['main', 'release'],
      },
    ]
    const store = createWorkbenchStore({
      nodes: [
        ...NODES,
        { id: 'edge-2', label: 'Edge Box', kind: 'remote', status: 'online', runningCount: 2, attentionCount: 0 },
      ],
      sessions: [
        makeSession({ id: 's1', nodeId: 'local', status: 'running' }),
        makeSession({ id: 's2', nodeId: 'gpu-1', status: 'running' }),
        makeSession({ id: 's3', nodeId: 'gpu-1', status: 'needs_input' }),
        makeSession({ id: 's4', nodeId: 'gpu-1', status: 'running', archived: true }),
      ],
      attentionItems: items,
    })

    assert.deepEqual(selectAttentionSummary(store.getSnapshot()), {
      approvalCount: 2,
      questionCount: 1,
      runningCount: 4,
      totalAttention: 3,
    })

    store.renameSession('s1', 'Renamed turn')
    store.toggleInspector()
    store.toggleTerminal(true)
    store.setDensity('compact')
    store.setActiveSurface('work')
    const snap = store.getSnapshot()
    assert.equal(snap.sessions.find((s) => s.id === 's1')?.title, 'Renamed turn')
    assert.equal(snap.inspectorOpen, true)
    assert.equal(snap.terminalOpen, true)
    assert.equal(snap.density, 'compact')
    assert.equal(snap.activeSurface, 'work')
  })
})
