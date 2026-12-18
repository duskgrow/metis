import assert from "node:assert/strict";
import test from "node:test";
import type { SessionItem } from "../renderer/bridge/types.ts";
import {
  buildStatusGroupsWithSubagents,
  buildSubagentForest,
  computeSubtreeUrgentStatus,
  formatSubagentDuration,
  getEffectiveUpdatedAtMs,
  getSessionPriorityTier,
  hasUnseenCompletion,
  sortSessionsByPriority,
} from "../renderer/components/sidebar-subagent-utils.ts";

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/work/metis",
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

test("hasUnseenCompletion detects idle unread roots and non-archived unread subagents while excluding busy/draft/archived", () => {
  const idleUnread = makeSession("idle-unread", { status: "idle", unread: true });
  const idleRead = makeSession("idle-read", { status: "idle", unread: false });
  const runningUnread = makeSession("run-unread", {
    status: "running",
    unread: true,
  });
  const approvalUnread = makeSession("app-unread", {
    status: "approval",
    unread: true,
  });
  const draftUnread = makeSession("draft", {
    isDraft: true,
    status: "idle",
    unread: true,
  });

  // Direct array API
  assert.equal(hasUnseenCompletion(idleUnread, []), true);
  assert.equal(hasUnseenCompletion(idleRead, []), false);
  assert.equal(hasUnseenCompletion(runningUnread, []), false);
  assert.equal(hasUnseenCompletion(approvalUnread, []), false);
  assert.equal(hasUnseenCompletion(draftUnread, []), false);

  const unreadChild = makeSession("sub-unread", {
    origin: "subagent",
    parentSessionId: "idle-read",
    status: "idle",
    unread: true,
  });
  const archivedUnreadChild = makeSession("sub-archived-unread", {
    origin: "subagent",
    parentSessionId: "idle-read",
    status: "archived",
    archived: true,
    unread: true,
  });
  const runningChild = makeSession("sub-running", {
    origin: "subagent",
    parentSessionId: "idle-read",
    status: "running",
    unread: false,
  });

  assert.equal(hasUnseenCompletion(idleRead, [unreadChild]), true);
  assert.equal(hasUnseenCompletion(idleRead, [archivedUnreadChild]), false);
  assert.equal(
    hasUnseenCompletion(idleRead, [runningChild, unreadChild]),
    false,
    "root with running subagent belongs in running, not unread",
  );

  // Forest API (including multi-level nested unread subagent)
  const rootWithGrandchild = makeSession("root-g", { status: "idle", unread: false });
  const midChild = makeSession("mid-g", {
    origin: "subagent",
    parentSessionId: "root-g",
    status: "idle",
    unread: false,
  });
  const unreadGrandchild = makeSession("leaf-g", {
    origin: "subagent",
    parentSessionId: "mid-g",
    status: "idle",
    unread: true,
    updatedAtMs: 5_000,
  });
  const forest = buildSubagentForest([
    idleUnread,
    rootWithGrandchild,
    midChild,
    unreadGrandchild,
  ]);
  assert.equal(hasUnseenCompletion(idleUnread, forest), true);
  assert.equal(hasUnseenCompletion(rootWithGrandchild, forest), true);
  assert.equal(getEffectiveUpdatedAtMs(rootWithGrandchild, forest), 5_000);
});

test("buildStatusGroupsWithSubagents builds 4 ordered buckets (待处理 / 运行中 / 待查看 / 近期活跃) sorted by updatedAtMs desc without pin promotion", () => {
  const sAppOld = makeSession("app-old", {
    status: "approval",
    updatedAtMs: 1_000,
  });
  const sAppNew = makeSession("app-new", {
    status: "question",
    updatedAtMs: 2_000,
  });
  const sRunOld = makeSession("run-old", {
    status: "running",
    updatedAtMs: 1_500,
  });
  const sRunNew = makeSession("run-new", {
    status: "running",
    updatedAtMs: 3_500,
  });
  const sUnreadOld = makeSession("unread-old", {
    status: "idle",
    unread: true,
    updatedAtMs: 4_000,
  });
  const sUnreadParent = makeSession("unread-parent", {
    status: "idle",
    unread: false,
    updatedAtMs: 2_000,
  });
  const sUnreadSub = makeSession("unread-sub", {
    origin: "subagent",
    parentSessionId: "unread-parent",
    status: "idle",
    unread: true,
    updatedAtMs: 6_000,
  });
  const sRecentPinnedOld = makeSession("recent-pinned-old", {
    status: "idle",
    pinned: true,
    unread: false,
    updatedAtMs: 500,
  });
  const sRecentNew = makeSession("recent-new", {
    status: "idle",
    pinned: false,
    unread: false,
    updatedAtMs: 5_000,
  });
  const draft = makeSession("draft-1", {
    isDraft: true,
    status: "idle",
    updatedAtMs: 100,
  });

  const forest = buildSubagentForest([
    sRecentPinnedOld,
    sUnreadOld,
    sAppOld,
    sRunOld,
    sRecentNew,
    sUnreadParent,
    sUnreadSub,
    sRunNew,
    sAppNew,
  ]);

  const groups = buildStatusGroupsWithSubagents(forest, draft);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, label: g.label })),
    [
      { key: "attention", label: "待处理" },
      { key: "running", label: "运行中" },
      { key: "unread", label: "待查看" },
      { key: "recent", label: "近期活跃" },
    ],
  );

  assert.deepEqual(
    groups[0]?.items.map((s) => s.id),
    ["app-new", "app-old"],
  );
  assert.deepEqual(
    groups[1]?.items.map((s) => s.id),
    ["run-new", "run-old"],
  );
  // unread-parent's effective updatedAtMs is 6000 (from unread-sub) > unread-old (4000)
  assert.deepEqual(
    groups[2]?.items.map((s) => s.id),
    ["unread-parent", "unread-old"],
  );
  // Draft stays first in recent; pinned=true no longer promotes old session above recent-new
  assert.deepEqual(
    groups[3]?.items.map((s) => s.id),
    ["draft-1", "recent-new", "recent-pinned-old"],
  );
});

test("sortSessionsByPriority orders project buckets by 待处理 > 运行中 > 待查看 > 近期活跃 and updatedAtMs desc", () => {
  const draft = makeSession("draft", { isDraft: true, updatedAtMs: 1 });
  const recentOld = makeSession("r-old", { status: "idle", updatedAtMs: 100, pinned: true });
  const recentNew = makeSession("r-new", { status: "idle", updatedAtMs: 900 });
  const unreadOld = makeSession("u-old", { status: "idle", unread: true, updatedAtMs: 200 });
  const unreadNew = makeSession("u-new", { status: "idle", unread: true, updatedAtMs: 800 });
  const runOld = makeSession("run-old", { status: "running", updatedAtMs: 300 });
  const runNew = makeSession("run-new", { status: "running", updatedAtMs: 700 });
  const appOld = makeSession("app-old", { status: "approval", updatedAtMs: 400 });
  const qNew = makeSession("q-new", { status: "question", updatedAtMs: 600 });

  const sessions = [
    recentOld,
    unreadOld,
    runOld,
    appOld,
    recentNew,
    unreadNew,
    runNew,
    qNew,
    draft,
  ];
  const forest = buildSubagentForest(sessions);

  assert.equal(getSessionPriorityTier(qNew, forest), "attention");
  assert.equal(getSessionPriorityTier(runNew, forest), "running");
  assert.equal(getSessionPriorityTier(unreadNew, forest), "unread");
  assert.equal(getSessionPriorityTier(recentNew, forest), "recent");

  const sorted = sortSessionsByPriority(sessions, forest);
  assert.deepEqual(
    sorted.map((s) => s.id),
    [
      "draft",
      "q-new",
      "app-old",
      "run-new",
      "run-old",
      "u-new",
      "u-old",
      "r-new",
      "r-old",
    ],
  );
});

test("computeSubtreeUrgentStatus prioritizes approval > running > unread > null", () => {
  const idle = makeSession("s-idle", { status: "idle", unread: false });
  const unread = makeSession("s-unread", { status: "idle", unread: true });
  const running = makeSession("s-running", { status: "running" });
  const approval = makeSession("s-approval", { status: "approval" });
  const forest = buildSubagentForest([idle, unread, running, approval]);

  assert.equal(computeSubtreeUrgentStatus([idle], forest), null);
  assert.equal(computeSubtreeUrgentStatus([idle, unread], forest), "unread");
  assert.equal(
    computeSubtreeUrgentStatus([idle, unread, running], forest),
    "running",
  );
  assert.equal(
    computeSubtreeUrgentStatus([idle, unread, running, approval], forest),
    "approval",
  );
});

test("formatSubagentDuration advances calmly in whole seconds with ticking nowMs and never regresses", () => {
  const sub = makeSession("sub-tick", {
    origin: "subagent",
    status: "running",
    subagentTiming: {
      settledMs: 1_000,
      active: { since: 10_000, through: 14_000 },
    },
  });

  // Never regresses when client clock is behind server `through`
  assert.equal(formatSubagentDuration(sub, 12_000), "5s");
  assert.equal(formatSubagentDuration(sub, 14_000), "5s");
  // Whole-second calm ticks
  assert.equal(formatSubagentDuration(sub, 14_900), "5s");
  assert.equal(formatSubagentDuration(sub, 15_000), "6s");
  assert.equal(formatSubagentDuration(sub, 16_000), "7s");
  assert.equal(formatSubagentDuration(sub, 70_000), "1m 1s");
});
