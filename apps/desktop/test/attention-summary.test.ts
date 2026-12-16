import assert from "node:assert/strict";
import test from "node:test";
import type { DesktopSnapshot, SessionItem } from "../renderer/bridge/types.ts";
import {
  buildAttentionSummary,
  findNextPendingAttention,
} from "../renderer/components/attention-summary.ts";

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "s1",
    title: "Fix auth flow",
    hostId: "h1",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/tmp/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    hosts: [],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    workItems: [],
    identityFingerprint: "test",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    ...overrides,
  };
}

test("buildAttentionSummary returns empty summary when no sessions need attention or run", () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      sessions: [
        makeSession({ id: "s1", status: "idle" }),
        makeSession({ id: "s2", status: "running", archived: true }),
        makeSession({ id: "s3", status: "approval", archived: true }),
      ],
    }),
  );

  assert.equal(summary.pendingCount, 0);
  assert.equal(summary.runningCount, 0);
  assert.equal(summary.hasActivity, false);
  assert.deepEqual(summary.pending, []);
  assert.deepEqual(summary.running, []);
});

test("buildAttentionSummary deduplicates pendingApprovalsBySession/pendingQuestionsBySession with session status and includes extra pending sessions", () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      activeSessionId: "s-app",
      pendingApprovalsBySession: {
        "s-app": {
          id: "ap-1",
          sessionId: "s-app",
          hostName: "本机",
          cwd: "/repo/metis",
          toolName: "bash",
          command: "rm -rf dist",
          riskLevel: "destructive",
          reason: "Clean build output",
        },
      },
      pendingQuestionsBySession: {
        "s-app": {
          id: "q-1",
          sessionId: "s-app",
          prompt: "是否继续部署到 staging？",
          options: [],
        },
      },
      sessions: [
        makeSession({
          id: "s-app",
          title: "Deploy pipeline",
          status: "approval",
          hostName: "本机",
          project: "metis",
        }),
        makeSession({
          id: "s-other-app",
          title: "DB migration",
          status: "approval",
          hostName: "gpu-01",
          project: "api",
        }),
        makeSession({
          id: "s-other-q",
          title: "Schema design",
          status: "question",
          hostName: "gpu-01",
          project: "api",
        }),
        makeSession({
          id: "s-run",
          title: "Run test suite",
          status: "running",
          elapsed: "1m 12s",
          hostName: "本机",
          project: "metis",
        }),
        makeSession({
          id: "s-arch-run",
          title: "Archived run",
          status: "running",
          archived: true,
          elapsed: "9m",
        }),
      ],
    }),
  );

  assert.equal(summary.pendingCount, 4);
  assert.equal(summary.runningCount, 1);
  assert.equal(summary.hasActivity, true);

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
        key: "s-app:approval",
        kind: "approval",
        riskLevel: "destructive",
        summary: "bash: rm -rf dist",
        isActive: true,
      },
      {
        key: "s-app:question",
        kind: "question",
        riskLevel: undefined,
        summary: "是否继续部署到 staging？",
        isActive: true,
      },
      {
        key: "s-other-app:approval",
        kind: "approval",
        riskLevel: undefined,
        summary: "等待操作审批",
        isActive: false,
      },
      {
        key: "s-other-q:question",
        kind: "question",
        riskLevel: undefined,
        summary: "等待你的回复",
        isActive: false,
      },
    ],
  );

  assert.deepEqual(summary.running, [
    {
      sessionId: "s-run",
      title: "Run test suite",
      hostName: "本机",
      project: "metis",
      elapsed: "1m 12s",
      isActive: false,
    },
  ]);
});

test("buildAttentionSummary skips pendingApprovalsBySession and pendingQuestionsBySession targeting archived sessions", () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      pendingApprovalsBySession: {
        "s-arch": {
          id: "ap-arch",
          sessionId: "s-arch",
          hostName: "本机",
          cwd: "/tmp",
          toolName: "bash",
          command: "echo hi",
          riskLevel: "write",
          reason: "test",
        },
      },
      pendingQuestionsBySession: {
        "s-arch": {
          id: "q-arch",
          sessionId: "s-arch",
          prompt: "继续？",
          options: [],
        },
      },
      sessions: [
        makeSession({ id: "s-arch", status: "approval", archived: true }),
      ],
    }),
  );

  assert.equal(summary.pendingCount, 0);
  assert.equal(summary.hasActivity, false);
});

test("buildAttentionSummary aggregates concurrent approvals and questions across multiple sessions without overwriting", () => {
  const summary = buildAttentionSummary(
    makeSnapshot({
      activeSessionId: "s-1",
      pendingApprovalsBySession: {
        "s-1": {
          id: "ap-1",
          sessionId: "s-1",
          hostName: "local-mac",
          cwd: "/repo/a",
          toolName: "bash",
          command: "pnpm test",
          riskLevel: "write",
          reason: "Run tests",
        },
        "s-2": {
          id: "ap-2",
          sessionId: "s-2",
          hostName: "gpu-01",
          cwd: "/repo/b",
          toolName: "bash",
          command: "rm -rf build",
          riskLevel: "destructive",
          reason: "Clean build",
        },
      },
      pendingQuestionsBySession: {
        "s-3": {
          id: "q-3",
          sessionId: "s-3",
          prompt: "选择目标环境？",
          options: [],
        },
      },
      sessions: [
        makeSession({
          id: "s-1",
          title: "Session A",
          status: "approval",
          hostName: "local-mac",
          project: "a",
        }),
        makeSession({
          id: "s-2",
          title: "Session B",
          status: "approval",
          hostName: "gpu-01",
          project: "b",
        }),
        makeSession({
          id: "s-3",
          title: "Session C",
          status: "question",
          hostName: "gpu-01",
          project: "c",
        }),
      ],
    }),
  );

  assert.equal(summary.pendingCount, 3);
  assert.deepEqual(
    summary.pending.map((item) => ({
      key: item.key,
      summary: item.summary,
      riskLevel: item.riskLevel,
      isActive: item.isActive,
    })),
    [
      {
        key: "s-1:approval",
        summary: "bash: pnpm test",
        riskLevel: "write",
        isActive: true,
      },
      {
        key: "s-2:approval",
        summary: "bash: rm -rf build",
        riskLevel: "destructive",
        isActive: false,
      },
      {
        key: "s-3:question",
        summary: "选择目标环境？",
        riskLevel: undefined,
        isActive: false,
      },
    ],
  );
});

test("findNextPendingAttention prioritizes destructive approval > normal approval > question across hosts", () => {
  const sessions = [
    makeSession({
      id: "s-question",
      title: "Clarify API shape",
      hostName: "local-mac",
      status: "question",
    }),
    makeSession({
      id: "s-write",
      title: "Patch config",
      hostName: "build-01",
      status: "approval",
    }),
    makeSession({
      id: "s-destructive",
      title: "Drop temp tables",
      hostName: "gpu-01",
      status: "approval",
    }),
  ];
  const approvals = {
    "s-write": {
      id: "ap-write",
      sessionId: "s-write",
      hostName: "build-01",
      cwd: "/repo/a",
      toolName: "edit",
      command: "apply_patch",
      riskLevel: "write" as const,
      reason: "Update config",
    },
    "s-destructive": {
      id: "ap-dest",
      sessionId: "s-destructive",
      hostName: "gpu-01",
      cwd: "/repo/b",
      toolName: "bash",
      command: "rm -rf /tmp/cache",
      riskLevel: "destructive" as const,
      reason: "Clean cache",
    },
  };
  const questions = {
    "s-question": {
      id: "q-1",
      sessionId: "s-question",
      prompt: "使用 REST 还是 gRPC？",
      options: [],
    },
  };

  // Without exclusion: destructive approval wins, remainingCount = 3
  assert.deepEqual(findNextPendingAttention(sessions, approvals, questions), {
    sessionId: "s-destructive",
    title: "Drop temp tables",
    hostName: "gpu-01",
    kind: "approval",
    riskLevel: "destructive",
    remainingCount: 3,
  });

  // Excluding destructive session: normal approval wins, remainingCount = 2
  assert.deepEqual(
    findNextPendingAttention(sessions, approvals, questions, "s-destructive"),
    {
      sessionId: "s-write",
      title: "Patch config",
      hostName: "build-01",
      kind: "approval",
      riskLevel: "write",
      remainingCount: 2,
    },
  );

  // Removing approvals: question wins, remainingCount = 1
  const onlyQuestionSessions = [
    makeSession({
      id: "s-question",
      title: "Clarify API shape",
      hostName: "local-mac",
      status: "question",
    }),
    makeSession({
      id: "s-idle",
      title: "Done task",
      hostName: "local-mac",
      status: "idle",
    }),
  ];
  assert.deepEqual(
    findNextPendingAttention(onlyQuestionSessions, {}, questions, "s-idle"),
    {
      sessionId: "s-question",
      title: "Clarify API shape",
      hostName: "local-mac",
      kind: "question",
      remainingCount: 1,
    },
  );
});

test("findNextPendingAttention excludes current session, skips archived sessions, deduplicates per session, and returns null when none remain", () => {
  const sessions = [
    makeSession({
      id: "s-cur",
      title: "Current session",
      hostName: "本机",
      status: "approval",
    }),
    makeSession({
      id: "s-arch",
      title: "Archived approval",
      hostName: "gpu-02",
      status: "approval",
      archived: true,
    }),
    makeSession({
      id: "s-both",
      title: "Both approval and question",
      hostName: "gpu-01",
      status: "question",
    }),
  ];
  const approvals = {
    "s-cur": {
      id: "ap-cur",
      sessionId: "s-cur",
      hostName: "本机",
      cwd: "/repo",
      toolName: "bash",
      command: "rm -rf dist",
      riskLevel: "destructive" as const,
      reason: "Clean",
    },
    "s-arch": {
      id: "ap-arch",
      sessionId: "s-arch",
      hostName: "gpu-02",
      cwd: "/repo",
      toolName: "bash",
      command: "rm -rf old",
      riskLevel: "destructive" as const,
      reason: "Clean",
    },
    "s-both": {
      id: "ap-both",
      sessionId: "s-both",
      hostName: "gpu-01",
      cwd: "/repo",
      toolName: "bash",
      command: "pnpm build",
      riskLevel: "write" as const,
      reason: "Build",
    },
  };
  const questions = {
    "s-both": {
      id: "q-both",
      sessionId: "s-both",
      prompt: "是否发布？",
      options: [],
    },
  };

  // s-cur excluded, s-arch skipped, s-both deduplicated to 1 session with approval priority
  assert.deepEqual(
    findNextPendingAttention(sessions, approvals, questions, "s-cur"),
    {
      sessionId: "s-both",
      title: "Both approval and question",
      hostName: "gpu-01",
      kind: "approval",
      riskLevel: "write",
      remainingCount: 1,
    },
  );

  // When only current session has pending attention, excluding it returns null
  assert.equal(
    findNextPendingAttention(
      [sessions[0], sessions[1]],
      { "s-cur": approvals["s-cur"], "s-arch": approvals["s-arch"] },
      {},
      "s-cur",
    ),
    null,
  );
});
