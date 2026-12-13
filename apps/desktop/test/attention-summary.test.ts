import assert from 'node:assert/strict'
import test from 'node:test'
import type { DesktopSnapshot, SessionItem } from '../renderer/bridge/types.ts'
import { buildAttentionSummary } from '../renderer/components/attention-summary.ts'

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: 's1',
    title: 'Fix auth flow',
    hostId: 'h1',
    hostName: '本机',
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
      hostName: '本机',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: '0',
    },
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<DesktopSnapshot> = {}): DesktopSnapshot {
  return {
    fixture: 'normal',
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: 'dark',
    defaultDensity: 'standard',
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    hosts: [],
    sessions: [],
    activeSessionId: null,
    messagesBySession: {},
    pendingApproval: null,
    pendingQuestion: null,
    workItems: [],
    identityFingerprint: 'test',
    hubUrl: '',
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    ...overrides,
  }
}

test('buildAttentionSummary returns empty summary when no sessions need attention or run', () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      sessions: [
        makeSession({ id: 's1', status: 'idle' }),
        makeSession({ id: 's2', status: 'running', archived: true }),
        makeSession({ id: 's3', status: 'approval', archived: true }),
      ],
    }),
  )

  assert.equal(summary.pendingCount, 0)
  assert.equal(summary.runningCount, 0)
  assert.equal(summary.hasActivity, false)
  assert.deepEqual(summary.pending, [])
  assert.deepEqual(summary.running, [])
})

test('buildAttentionSummary deduplicates pendingApproval/pendingQuestion with session status and includes extra pending sessions', () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      activeSessionId: 's-app',
      pendingApproval: {
        id: 'ap-1',
        sessionId: 's-app',
        hostName: '本机',
        cwd: '/repo/metis',
        toolName: 'bash',
        command: 'rm -rf dist',
        riskLevel: 'destructive',
        reason: 'Clean build output',
      },
      pendingQuestion: {
        id: 'q-1',
        sessionId: 's-app',
        prompt: '是否继续部署到 staging？',
        options: [],
      },
      sessions: [
        makeSession({ id: 's-app', title: 'Deploy pipeline', status: 'approval', hostName: '本机', project: 'metis' }),
        makeSession({ id: 's-other-app', title: 'DB migration', status: 'approval', hostName: 'gpu-01', project: 'api' }),
        makeSession({ id: 's-other-q', title: 'Schema design', status: 'question', hostName: 'gpu-01', project: 'api' }),
        makeSession({ id: 's-run', title: 'Run test suite', status: 'running', elapsed: '1m 12s', hostName: '本机', project: 'metis' }),
        makeSession({ id: 's-arch-run', title: 'Archived run', status: 'running', archived: true, elapsed: '9m' }),
      ],
    }),
  )

  assert.equal(summary.pendingCount, 4)
  assert.equal(summary.runningCount, 1)
  assert.equal(summary.hasActivity, true)

  assert.deepEqual(
    summary.pending.map((item) => ({
      key: item.key,
      kind: item.kind,
      riskLevel: item.riskLevel,
      summary: item.summary,
      isActive: item.isActive,
    })),
    [
      {
        key: 's-app:approval',
        kind: 'approval',
        riskLevel: 'destructive',
        summary: 'bash: rm -rf dist',
        isActive: true,
      },
      {
        key: 's-app:question',
        kind: 'question',
        riskLevel: undefined,
        summary: '是否继续部署到 staging？',
        isActive: true,
      },
      {
        key: 's-other-app:approval',
        kind: 'approval',
        riskLevel: undefined,
        summary: '等待操作审批',
        isActive: false,
      },
      {
        key: 's-other-q:question',
        kind: 'question',
        riskLevel: undefined,
        summary: '等待你的回复',
        isActive: false,
      },
    ],
  )

  assert.deepEqual(summary.running, [
    {
      sessionId: 's-run',
      title: 'Run test suite',
      hostName: '本机',
      project: 'metis',
      elapsed: '1m 12s',
      isActive: false,
    },
  ])
})

test('buildAttentionSummary skips pendingApproval and pendingQuestion targeting archived sessions', () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      pendingApproval: {
        id: 'ap-arch',
        sessionId: 's-arch',
        hostName: '本机',
        cwd: '/tmp',
        toolName: 'bash',
        command: 'echo hi',
        riskLevel: 'write',
        reason: 'test',
      },
      pendingQuestion: {
        id: 'q-arch',
        sessionId: 's-arch',
        prompt: '继续？',
        options: [],
      },
      sessions: [makeSession({ id: 's-arch', status: 'approval', archived: true })],
    }),
  )

  assert.equal(summary.pendingCount, 0)
  assert.equal(summary.hasActivity, false)
})
