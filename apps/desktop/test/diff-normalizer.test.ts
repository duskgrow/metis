import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SessionItem } from '../renderer/bridge/types.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes('/renderer/bridge/')
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) {
        return { url: pathToFileURL(fileURLToPath(candidate)).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { normalizeWorkspaceDiff } = await import('../renderer/bridge/dsh-normalizers.ts')
const { extractTurnChanges, normalizeChatHistory } = await import('../renderer/bridge/dsh-event-normalizers.ts')
const { applyElectronStreamBatch, applySessionEvent } = await import('../renderer/bridge/electron-stream.ts')
const { createElectronExtraActions } = await import('../renderer/bridge/electron-actions.ts')
const { buildInitialLiveSnapshot } = await import('../renderer/bridge/electron-hydrate.ts')
const { createMockExtraActions } = await import('../renderer/bridge/mock-helpers.ts')

const noopHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onRefreshModelsAndSettings: () => {},
}

function makeSession(id = 's-1'): SessionItem {
  return {
    id,
    title: 'Diff test',
    hostId: 'n-1',
    hostName: 'local',
    isRemote: false,
    project: 'metis',
    cwd: '/tmp/metis',
    branch: 'main',
    status: 'idle',
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: '刚刚',
    telemetry: {
      hostName: 'local',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: '0',
    },
  }
}

test('normalizeWorkspaceDiff normalizes dsh /api/changes.* turn responses with status inference, line math, and binary/oversized/expired', () => {
  const rawTurn = {
    scope: 'turn',
    turnSeq: 24,
    turn: 2,
    files: [
      {
        path: 'src/app.ts',
        display: 'src/app.ts',
        added: 2,
        deleted: 1,
        diff: {
          kind: 'text',
          before: 'const a = 1\nconst b = 2\n',
          after: 'const a = 1\nconst b = 3\nconst c = 4\n',
          hunks: [
            {
              oldStart: 10,
              oldLines: 3,
              newStart: 10,
              newLines: 4,
              lines: [' const a = 1', '-const b = 2', '+const b = 3', '+const c = 4', '\\ No newline at end of file', ' return a'],
            },
          ],
        },
      },
      {
        path: 'src/new-file.ts',
        added: 2,
        deleted: 0,
        diff: {
          kind: 'text',
          before: null,
          after: 'export const x = 1\nexport const y = 2\n',
          hunks: [
            {
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 2,
              lines: ['+export const x = 1', '+export const y = 2'],
            },
          ],
        },
      },
      {
        path: 'src/removed.ts',
        added: 0,
        deleted: 1,
        diff: {
          kind: 'text',
          before: 'old()',
          after: null,
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 0,
              newLines: 0,
              lines: ['-old()'],
            },
          ],
        },
      },
      {
        path: 'assets/logo.png',
        added: 0,
        deleted: 0,
        diff: { kind: 'binary' },
      },
      {
        path: 'dist/bundle.js',
        added: 5000,
        deleted: 4000,
        diff: { kind: 'oversized', coarse: true },
      },
    ],
  }

  const res = normalizeWorkspaceDiff(rawTurn)
  assert.equal(res.scope, 'turn')
  assert.equal(res.turnSeq, 24)
  assert.equal(res.turn, 2)
  assert.equal(res.files.length, 5)

  const [modified, added, deleted, binary, oversized] = res.files
  assert.equal(modified?.status, 'modified')
  assert.equal(modified?.added, 2)
  assert.equal(modified?.removed, 1)
  assert.equal(modified?.kind, 'text')
  assert.equal(modified?.hunks[0]?.header, '@@ -10,3 +10,4 @@')
  assert.deepEqual(modified?.hunks[0]?.lines, [
    { type: 'context', oldLine: 10, newLine: 10, content: 'const a = 1' },
    { type: 'del', oldLine: 11, content: 'const b = 2' },
    { type: 'add', newLine: 11, content: 'const b = 3' },
    { type: 'add', newLine: 12, content: 'const c = 4' },
    { type: 'context', oldLine: 12, newLine: 13, content: 'return a' },
  ])

  assert.equal(added?.status, 'added')
  assert.equal(added?.hunks[0]?.header, '@@ -0,0 +1,2 @@')
  assert.deepEqual(added?.hunks[0]?.lines, [
    { type: 'add', newLine: 1, content: 'export const x = 1' },
    { type: 'add', newLine: 2, content: 'export const y = 2' },
  ])

  assert.equal(deleted?.status, 'deleted')
  assert.equal(deleted?.removed, 1)
  assert.deepEqual(deleted?.hunks[0]?.lines, [{ type: 'del', oldLine: 1, content: 'old()' }])

  assert.equal(binary?.kind, 'binary')
  assert.equal(binary?.status, 'modified')
  assert.deepEqual(binary?.hunks, [])

  assert.equal(oversized?.kind, 'oversized')
  assert.equal(oversized?.coarse, true)
  assert.equal(oversized?.removed, 4000)

  const expired = normalizeWorkspaceDiff({ scope: 'turn', turnSeq: 9, turn: 1, expired: true, files: [] })
  assert.equal(expired.scope, 'turn')
  assert.equal(expired.expired, true)
  assert.equal(expired.turnSeq, 9)
  assert.deepEqual(expired.files, [])
})

test('normalizeWorkspaceDiff normalizes @metis/agent-server working-tree responses and legacy array fallbacks', () => {
  const workingTree = normalizeWorkspaceDiff({
    scope: 'working-tree',
    baseSha: 'abc1234',
    isGitRepo: true,
    truncated: true,
    files: [
      {
        path: 'packages/core/src/new-name.ts',
        oldPath: 'packages/core/src/old-name.ts',
        status: 'renamed',
        added: 1,
        deleted: 1,
        kind: 'text',
        hunks: [
          {
            header: '@@ -5,3 +5,3 @@ export function run()',
            oldStart: 5,
            oldLines: 3,
            newStart: 5,
            newLines: 3,
            lines: [' const x = 1', '-return x', '+return x + 1'],
          },
        ],
      },
    ],
  })

  assert.equal(workingTree.scope, 'working-tree')
  assert.equal(workingTree.baseSha, 'abc1234')
  assert.equal(workingTree.isGitRepo, true)
  assert.equal(workingTree.truncated, true)
  assert.equal(workingTree.files.length, 1)
  assert.equal(workingTree.files[0]?.oldPath, 'packages/core/src/old-name.ts')
  assert.equal(workingTree.files[0]?.status, 'renamed')
  assert.equal(workingTree.files[0]?.removed, 1)
  assert.equal(workingTree.files[0]?.hunks[0]?.header, '@@ -5,3 +5,3 @@ export function run()')
  assert.deepEqual(workingTree.files[0]?.hunks[0]?.lines, [
    { type: 'context', oldLine: 5, newLine: 5, content: 'const x = 1' },
    { type: 'del', oldLine: 6, content: 'return x' },
    { type: 'add', newLine: 6, content: 'return x + 1' },
  ])

  const legacy = normalizeWorkspaceDiff([
    {
      path: 'README.md',
      status: 'modified',
      added: 1,
      removed: 0,
      hunks: [
        {
          header: '@@ -1,1 +1,2 @@',
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: [
            { type: 'context', oldLine: 1, newLine: 1, content: '# Metis' },
            { type: 'add', newLine: 2, content: 'Updated' },
          ],
        },
      ],
    },
  ])
  assert.equal(legacy.scope, 'working-tree')
  assert.equal(legacy.isGitRepo, true)
  assert.equal(legacy.files[0]?.path, 'README.md')
  assert.equal(legacy.files[0]?.hunks[0]?.lines[1]?.newLine, 2)
})

test('workspace/changes capture works in normalizeChatHistory, extractTurnChanges, applySessionEvent, and session.snapshot', () => {
  const rawEvents = [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'refactor foo' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done step 1' }] } } },
    { seq: 3, type: 'workspace/changes', data: { turn: 1 } },
    { seq: 5, type: 'workspace/changes', data: { turn: 1 } },
    { seq: 6, type: 'user/message', data: { content: [{ type: 'text', text: 'add tests' }] } },
    { seq: 7, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'added tests' }] } } },
    { type: 'event', event: { seq: 9, type: 'workspace/changes', data: { turn: 2 } } },
  ]

  assert.deepEqual(extractTurnChanges(rawEvents), [
    { seq: 5, turn: 1 },
    { seq: 9, turn: 2 },
  ])

  const messages = normalizeChatHistory({ events: rawEvents })
  assert.equal(messages.length, 4)
  assert.equal(messages[1]?.turnChangesSeq, 5)
  assert.equal(messages[1]?.turnNumber, 1)
  assert.equal(messages[3]?.turnChangesSeq, 9)
  assert.equal(messages[3]?.turnNumber, 2)

  const state = buildInitialLiveSnapshot()
  state.sessions.push(makeSession('s-1'))
  state.messagesBySession['s-1'] = [
    { id: 'u-1', seq: 1, role: 'user', content: 'hi', timestamp: '10:00' },
    { id: 'a-1', seq: 2, role: 'assistant', content: 'working', timestamp: '10:01' },
  ]

  const changed1 = applySessionEvent(
    state,
    's-1',
    { event: { seq: 11, type: 'workspace/changes', data: { turn: 2 } } },
    100,
  )
  assert.equal(changed1, true)
  assert.deepEqual(state.sessions[0]?.turnChanges, [{ seq: 11, turn: 2 }])
  assert.equal(state.messagesBySession['s-1']?.[1]?.turnChangesSeq, 11)
  assert.equal(state.messagesBySession['s-1']?.[1]?.turnNumber, 2)

  const changed2 = applySessionEvent(
    state,
    's-1',
    { event: { seq: 14, type: 'workspace/changes', data: { turn: 2 } } },
    101,
  )
  assert.equal(changed2, true)
  assert.deepEqual(state.sessions[0]?.turnChanges, [{ seq: 14, turn: 2 }])
  assert.equal(state.messagesBySession['s-1']?.[1]?.turnChangesSeq, 14)

  const changed3 = applySessionEvent(
    state,
    's-1',
    { event: { seq: 4, type: 'workspace/changes', data: { turn: 1 } } },
    102,
  )
  assert.equal(changed3, true)
  assert.deepEqual(state.sessions[0]?.turnChanges, [
    { seq: 4, turn: 1 },
    { seq: 14, turn: 2 },
  ])

  const snapshotChanged = applyElectronStreamBatch(
    {
      seq: 200,
      flushedAt: Date.now(),
      events: [
        {
          type: 'session.snapshot',
          nodeId: 'n-1',
          sessionId: 's-1',
          timestamp: Date.now(),
          payload: { records: rawEvents },
        },
      ],
    },
    state,
    noopHooks,
  )
  assert.equal(snapshotChanged, true)
  assert.deepEqual(state.sessions[0]?.turnChanges, [
    { seq: 5, turn: 1 },
    { seq: 9, turn: 2 },
  ])
})

test('electron getWorkspaceDiff sends mode/seq/sessionId without leaking workspaceId as path and throws on error', async () => {
  const state = buildInitialLiveSnapshot()
  state.activeSessionId = 's-active'

  let capturedReq: Record<string, unknown> | undefined
  let shouldFail = false
  const actions = createElectronExtraActions({
    api: {
      workspace: {
        diff: async (req) => {
          capturedReq = req as Record<string, unknown>
          if (shouldFail) return { ok: false, error: 'git diff failed' }
          return {
            ok: true,
            data: {
              scope: 'working-tree',
              baseSha: 'deadbeef',
              isGitRepo: true,
              files: [{ path: 'src/a.ts', status: 'modified', added: 1, deleted: 0, hunks: [] }],
            },
          }
        },
        files: async () => ({ ok: true, data: [] }),
        readFile: async () => ({ ok: true, data: '' }),
      },
    },
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  })

  const res = await actions.getWorkspaceDiff('n-1', 'metis-display-name')
  assert.equal(capturedReq?.nodeId, 'n-1')
  assert.equal(capturedReq?.sessionId, 's-active')
  assert.equal(capturedReq?.mode, 'working-tree')
  assert.equal(capturedReq?.path, undefined)
  assert.equal(res.scope, 'working-tree')
  assert.equal(res.baseSha, 'deadbeef')
  assert.equal(res.files[0]?.path, 'src/a.ts')

  await actions.getWorkspaceDiff('n-1', 'metis-display-name', {
    sessionId: 's-2',
    seq: 15,
    path: 'src/a.ts',
    oldPath: 'src/a-old.ts',
    summaryOnly: true,
    fileIndex: 2,
  })
  assert.equal(capturedReq?.sessionId, 's-2')
  assert.equal(capturedReq?.seq, 15)
  assert.equal(capturedReq?.mode, 'turn')
  assert.equal(capturedReq?.path, 'src/a.ts')
  assert.equal(capturedReq?.oldPath, 'src/a-old.ts')
  assert.equal(capturedReq?.summaryOnly, true)
  assert.equal(capturedReq?.fileIndex, 2)

  shouldFail = true
  await assert.rejects(() => actions.getWorkspaceDiff('n-1', 'metis'), /git diff failed/)
})

test('normalizeWorkspaceDiff preserves fileIndex/hunksLoaded for summary-only turn entries and mock getWorkspaceDiff supports summaryOnly & path', async () => {
  const summaryTurn = normalizeWorkspaceDiff({
    scope: 'turn',
    turnSeq: 30,
    turn: 4,
    files: [
      { path: 'src/existing.ts', display: 'src/existing.ts', added: 8, deleted: 3, fileIndex: 0, hunksLoaded: false },
      { path: 'src/created.ts', added: 12, deleted: 0, isNew: true, fileIndex: 1 },
      { path: 'assets/icon.png', added: 0, deleted: 0, kind: 'binary', fileIndex: 2 },
    ],
  })

  assert.equal(summaryTurn.scope, 'turn')
  assert.equal(summaryTurn.files.length, 3)

  assert.equal(summaryTurn.files[0]?.fileIndex, 0)
  assert.equal(summaryTurn.files[0]?.status, 'modified')
  assert.equal(summaryTurn.files[0]?.added, 8)
  assert.equal(summaryTurn.files[0]?.removed, 3)
  assert.equal(summaryTurn.files[0]?.hunksLoaded, false)
  assert.deepEqual(summaryTurn.files[0]?.hunks, [])

  assert.equal(summaryTurn.files[1]?.fileIndex, 1)
  assert.equal(summaryTurn.files[1]?.status, 'added')
  assert.equal(summaryTurn.files[1]?.hunksLoaded, false)
  assert.deepEqual(summaryTurn.files[1]?.hunks, [])

  assert.equal(summaryTurn.files[2]?.fileIndex, 2)
  assert.equal(summaryTurn.files[2]?.kind, 'binary')
  assert.equal(summaryTurn.files[2]?.hunksLoaded, true)

  // Mock actions support summaryOnly and single-file path fetch
  const state = buildInitialLiveSnapshot()
  const mockActions = createMockExtraActions(state, () => {})
  const mockSummary = await mockActions.getWorkspaceDiff('n-1', 'metis', { summaryOnly: true })
  assert.ok(mockSummary.files.length > 0)
  for (const file of mockSummary.files) {
    assert.deepEqual(file.hunks, [])
    assert.equal(file.hunksLoaded, false)
  }

  const targetPath = mockSummary.files[0]!.path
  const mockSingle = await mockActions.getWorkspaceDiff('n-1', 'metis', { path: targetPath })
  assert.equal(mockSingle.files.length, 1)
  assert.equal(mockSingle.files[0]?.path, targetPath)
  assert.equal(mockSingle.files[0]?.hunksLoaded, true)
  assert.ok((mockSingle.files[0]?.hunks.length ?? 0) > 0)
})
