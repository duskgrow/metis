import assert from "node:assert/strict";
import test from "node:test";
import type { SessionItem } from "../renderer/bridge/types.ts";
import {
  buildStatusGroupsWithSubagents,
  buildSubagentForest,
  computeSubtreeUrgentStatus,
  countSubtreeBusySessions,
  filterForestByQuery,
  flattenVisibleSubagents,
  formatSubagentDuration,
  getSubagentDisplayTitle,
  getSubagentModeHint,
  isSubagentParentExpanded,
  isSubagentSession,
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

test("buildSubagentForest groups strictly via origin === 'subagent', preserves forks at root, and supports multi-level nesting", () => {
  const root = makeSession("root", { title: "Refactor auth" });
  const fork = makeSession("fork-1", {
    title: "Forked branch",
    parentSessionId: "root",
    forkedAtSeq: 3,
  });
  const sub1 = makeSession("sub-1", {
    title: "Inspect middleware",
    origin: "subagent",
    parentSessionId: "root",
    status: "idle",
  });
  const sub2 = makeSession("sub-2", {
    title: "Write tests",
    origin: "subagent",
    parentSessionId: "root",
    status: "running",
  });
  const grandSub = makeSession("sub-2a", {
    title: "Verify edge cases",
    origin: "subagent",
    parentSessionId: "sub-2",
    status: "approval",
  });

  const forest = buildSubagentForest([root, fork, sub1, sub2, grandSub]);

  assert.equal(isSubagentSession(fork), false);
  assert.equal(isSubagentSession(sub1), true);
  assert.deepEqual(
    forest.rootSessions.map((s) => s.id),
    ["root", "fork-1"],
  );
  assert.deepEqual(
    (forest.childrenByParent.get("root") ?? []).map((s) => s.id),
    ["sub-1", "sub-2"],
  );
  assert.deepEqual(
    (forest.childrenByParent.get("sub-2") ?? []).map((s) => s.id),
    ["sub-2a"],
  );

  const rootSummary = forest.summaryByParent.get("root");
  assert.ok(rootSummary);
  assert.equal(rootSummary.total, 3);
  assert.equal(rootSummary.runningCount, 1);
  assert.equal(rootSummary.attentionCount, 1);
  assert.equal(rootSummary.busyCount, 2);
  assert.equal(rootSummary.hasActiveDescendant("sub-2a"), true);
  assert.equal(rootSummary.hasActiveDescendant("fork-1"), false);
});

test("buildSubagentForest degrades orphan subagents to root and breaks self/mutual cycles safely", () => {
  const orphan = makeSession("orphan", {
    origin: "subagent",
    parentSessionId: "non-existent",
  });
  const selfLoop = makeSession("self", {
    origin: "subagent",
    parentSessionId: "self",
  });
  const cycA = makeSession("cyc-a", {
    origin: "subagent",
    parentSessionId: "cyc-b",
  });
  const cycB = makeSession("cyc-b", {
    origin: "subagent",
    parentSessionId: "cyc-a",
  });
  const cycChild = makeSession("cyc-c", {
    origin: "subagent",
    parentSessionId: "cyc-a",
  });

  const forest = buildSubagentForest([orphan, selfLoop, cycA, cycB, cycChild]);

  // Every session is preserved and reachable without infinite loops
  assert.equal(forest.sessionById.size, 5);
  assert.ok(forest.rootSessions.some((s) => s.id === "orphan"));
  assert.ok(forest.rootSessions.some((s) => s.id === "self"));
  assert.ok(forest.rootSessions.some((s) => s.id === "cyc-b"));

  // Flattening every root terminates and yields all attached descendants cleanly
  const visited = new Set<string>();
  for (const r of forest.rootSessions) {
    visited.add(r.id);
    const flat = flattenVisibleSubagents(r.id, forest, {
      manualOverrides: { "cyc-b": true, "cyc-a": true },
    });
    for (const row of flat) visited.add(row.session.id);
  }
  assert.equal(visited.size, 5);
});

test("isSubagentParentExpanded applies smart auto-expand rules and lets manual overrides win", () => {
  const parent = makeSession("p1");
  const idleChild = makeSession("c1", {
    origin: "subagent",
    parentSessionId: "p1",
    status: "idle",
  });
  const idleGrandchild = makeSession("c1a", {
    origin: "subagent",
    parentSessionId: "c1",
    status: "idle",
  });

  const settledForest = buildSubagentForest([parent, idleChild, idleGrandchild]);
  const settledSummary = settledForest.summaryByParent.get("p1");

  // All settled and none active -> auto-collapsed
  assert.equal(
    isSubagentParentExpanded("p1", settledSummary, { activeSessionId: "p1" }),
    false,
  );

  // Active descendant (even grandchild) -> auto-expanded
  assert.equal(
    isSubagentParentExpanded("p1", settledSummary, { activeSessionId: "c1a" }),
    true,
  );

  // Manual override true expands settled subtree
  assert.equal(
    isSubagentParentExpanded("p1", settledSummary, {
      activeSessionId: "p1",
      manualOverrides: { p1: true },
    }),
    true,
  );

  // Running or attention descendant -> auto-expanded
  const runningChild = makeSession("c1", {
    origin: "subagent",
    parentSessionId: "p1",
    status: "running",
  });
  const runningForest = buildSubagentForest([parent, runningChild]);
  const runningSummary = runningForest.summaryByParent.get("p1");

  assert.equal(
    isSubagentParentExpanded("p1", runningSummary, { activeSessionId: "other" }),
    true,
  );

  // Manual override false collapses even when running
  assert.equal(
    isSubagentParentExpanded("p1", runningSummary, {
      activeSessionId: "c1",
      manualOverrides: { p1: false },
    }),
    false,
  );

  // Question / approval descendant -> auto-expanded
  const questionChild = makeSession("c1", {
    origin: "subagent",
    parentSessionId: "p1",
    status: "question",
  });
  const questionForest = buildSubagentForest([parent, questionChild]);
  assert.equal(
    isSubagentParentExpanded("p1", questionForest.summaryByParent.get("p1")),
    true,
  );
});

test("buildStatusGroupsWithSubagents promotes parents by subtree urgency and keeps attached subagents nested", () => {
  const idleParentWithApprovalChild = makeSession("p-approval", {
    status: "idle",
  });
  const approvalGrandchild = makeSession("sub-approval", {
    origin: "subagent",
    parentSessionId: "sub-mid",
    status: "approval",
  });
  const midRunningChild = makeSession("sub-mid", {
    origin: "subagent",
    parentSessionId: "p-approval",
    status: "running",
  });

  const idleParentWithRunningChild = makeSession("p-running", {
    status: "idle",
  });
  const runningChild = makeSession("sub-run", {
    origin: "subagent",
    parentSessionId: "p-running",
    status: "running",
  });

  const idleParentSettled = makeSession("p-idle", {
    status: "idle",
    pinned: true,
  });
  const idleChild = makeSession("sub-idle", {
    origin: "subagent",
    parentSessionId: "p-idle",
    status: "idle",
  });

  const orphanRunning = makeSession("orphan-run", {
    origin: "subagent",
    parentSessionId: "missing-parent",
    status: "running",
  });

  const draft = makeSession("draft-1", { isDraft: true, status: "idle" });

  const forest = buildSubagentForest([
    idleParentWithApprovalChild,
    midRunningChild,
    approvalGrandchild,
    idleParentWithRunningChild,
    runningChild,
    idleParentSettled,
    idleChild,
    orphanRunning,
  ]);

  const groups = buildStatusGroupsWithSubagents(forest, draft);

  assert.deepEqual(
    groups.map((g) => g.key),
    ["attention", "running", "recent"],
  );
  assert.deepEqual(
    groups[0]?.items.map((s) => s.id),
    ["p-approval"],
  );
  assert.deepEqual(
    groups[1]?.items.map((s) => s.id),
    ["p-running", "orphan-run"],
  );
  assert.deepEqual(
    groups[2]?.items.map((s) => s.id),
    ["draft-1", "p-idle"],
  );

  // Verify subtree urgency & busy count helpers for workspace/worktree badges
  assert.equal(
    computeSubtreeUrgentStatus([idleParentWithApprovalChild], forest),
    "approval",
  );
  assert.equal(
    computeSubtreeUrgentStatus([idleParentWithRunningChild], forest),
    "running",
  );
  assert.equal(
    computeSubtreeUrgentStatus([idleParentSettled], forest),
    null,
  );
  assert.equal(
    countSubtreeBusySessions([idleParentWithApprovalChild], forest),
    2,
  );
});

test("filterForestByQuery reveals ancestor chain and auto-expands path when a subagent matches", () => {
  const root = makeSession("root", { title: "Main orchestrator" });
  const mid = makeSession("mid", {
    title: "Backend worker",
    origin: "subagent",
    parentSessionId: "root",
    subagentLabel: "API audit",
  });
  const leaf = makeSession("leaf", {
    title: "Worker task",
    origin: "subagent",
    parentSessionId: "mid",
    subagentLabel: "Verify JWT signature",
    subagentName: "jwt-checker",
  });
  const sibling = makeSession("sib", {
    title: "CSS cleanup",
    origin: "subagent",
    parentSessionId: "root",
  });
  const unrelated = makeSession("other", { title: "Unrelated work" });

  const forest = buildSubagentForest([root, mid, leaf, sibling, unrelated]);

  // Search matches deep leaf via subagentLabel
  const filtered = filterForestByQuery(forest, "jwt");
  assert.deepEqual(
    filtered.forest.rootSessions.map((s) => s.id),
    ["root"],
  );
  assert.deepEqual(
    filtered.keptSessions.map((s) => s.id),
    ["root", "mid", "leaf"],
  );
  assert.equal(filtered.filterMatchedParents.has("root"), true);
  assert.equal(filtered.filterMatchedParents.has("mid"), true);

  // Auto-expand expands both root and mid to reveal leaf
  const flat = flattenVisibleSubagents("root", filtered.forest, {
    filterMatchedParents: filtered.filterMatchedParents,
  });
  assert.deepEqual(
    flat.map((r) => ({ id: r.session.id, depth: r.depth })),
    [
      { id: "mid", depth: 1 },
      { id: "leaf", depth: 2 },
    ],
  );

  // Search matching parent directly keeps children available without forcing filterMatchedParents
  const parentMatch = filterForestByQuery(forest, "orchestrator");
  assert.deepEqual(
    parentMatch.forest.rootSessions.map((s) => s.id),
    ["root"],
  );
  assert.equal(parentMatch.forest.summaryByParent.get("root")?.total, 3);
  assert.equal(parentMatch.filterMatchedParents.has("root"), false);
});

test("subagent display title, mode hint, and timing formatting cover running and settled cases", () => {
  const labeled = makeSession("s1", {
    origin: "subagent",
    title: "Fallback title",
    subagentLabel: "Scan imports",
    subagentName: "scanner",
    subagentMode: "one-shot",
    status: "idle",
    subagentTiming: { settledMs: 74_000 },
  });
  assert.equal(getSubagentDisplayTitle(labeled), "Scan imports");
  assert.equal(getSubagentModeHint(labeled), "只读");
  assert.equal(formatSubagentDuration(labeled), "1m 14s");

  const running = makeSession("s2", {
    origin: "subagent",
    title: "",
    subagentName: "code-reviewer",
    subagentMode: "continuable",
    status: "running",
    subagentTiming: {
      settledMs: 5_000,
      active: { since: 10_000, through: 17_000 },
    },
  });
  assert.equal(getSubagentDisplayTitle(running), "code-reviewer");
  assert.equal(getSubagentModeHint(running), "可续聊");
  assert.equal(formatSubagentDuration(running), "12s");

  const withElapsed = makeSession("s3", {
    origin: "subagent",
    status: "running",
    elapsed: "42s",
  });
  assert.equal(formatSubagentDuration(withElapsed), "42s");
});

test("session-tree helpers cascade descendants, detect subtree busy, self-heal archived descendants, and fold ArchiveView counts", async () => {
  const {
    collectSubagentDescendantIds,
    computeRootWorkspaceSessionStats,
    filterTopLevelArchivedSessions,
    findHighestArchivedAncestor,
    isSubtreeBusy,
    propagateArchivedToDescendants,
  } = await import("../renderer/bridge/session-tree.ts");

  const root = makeSession("root-1", {
    status: "idle",
    subagentChildren: [{ id: "child-1", name: "research" }],
  });
  const child = makeSession("child-1", {
    origin: "subagent",
    parentSessionId: "root-1",
    status: "idle",
  });
  const grandChild = makeSession("grand-1", {
    origin: "subagent",
    parentSessionId: "child-1",
    status: "running",
  });
  const fork = makeSession("fork-1", {
    origin: "fork",
    parentSessionId: "root-1",
    status: "running",
  });
  const sessions = [root, child, grandChild, fork];

  // Collects nested subagents only (never forked sessions)
  assert.deepEqual(
    collectSubagentDescendantIds(sessions, "root-1"),
    ["child-1", "grand-1"],
  );
  // Idle root with running grandchild is classified as busy
  assert.equal(isSubtreeBusy(sessions, "root-1"), true);

  // Workspace stats do not double-count attached subagents while reflecting busy descendant on root
  const stats = computeRootWorkspaceSessionStats(sessions, () => true);
  assert.deepEqual(
    stats.busySessions.map((s) => s.id),
    ["root-1", "fork-1"],
  );
  assert.equal(stats.activeIdleSessions.length, 0);

  // Self-healing pass propagates archived state down to stale active descendants
  const archivedRoot = makeSession("arch-root", {
    archived: true,
    status: "archived",
    archivedAtMs: 1_700_000_000_000,
  });
  const leakedChild = makeSession("leaked-child", {
    origin: "subagent",
    parentSessionId: "arch-root",
    archived: false,
    status: "running",
  });
  const orphanArchived = makeSession("orphan-sub", {
    origin: "subagent",
    parentSessionId: "missing-parent",
    archived: true,
    status: "archived",
  });
  const healList = [archivedRoot, leakedChild, orphanArchived];
  assert.equal(propagateArchivedToDescendants(healList), true);
  assert.equal(leakedChild.archived, true);
  assert.equal(leakedChild.status, "archived");
  assert.equal(leakedChild.archivedAtMs, 1_700_000_000_000);
  assert.equal(
    findHighestArchivedAncestor(healList, "leaked-child")?.id,
    "arch-root",
  );

  // ArchiveView folds attached archived subagents into parent count while preserving true orphans
  const topLevel = filterTopLevelArchivedSessions(healList);
  assert.deepEqual(
    topLevel.entries.map((s) => s.id),
    ["arch-root", "orphan-sub"],
  );
  assert.equal(topLevel.subagentCountByRootId.get("arch-root"), 1);
});
