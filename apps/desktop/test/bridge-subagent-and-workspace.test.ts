import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/bridge/")
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return {
          url: pathToFileURL(fileURLToPath(candidate)).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});

import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
} from "../renderer/bridge/types.ts";

const {
  DEFAULT_SESSION_TITLE,
  normalizeSessions,
  normalizeWorkspaces,
} = await import("../renderer/bridge/dsh-normalizers.ts");
const { reconcileActiveSession } = await import(
  "../renderer/bridge/snapshot-utils.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyElectronStreamBatch } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { createMockBridge } = await import(
  "../renderer/bridge/mock-bridge.ts"
);

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "127.0.0.1",
    projects: ["metis", "empty-repo"],
    workspaceEntries: [
      { id: "ws-metis", project: "metis", cwd: "/work/metis", pathExists: true },
      {
        id: "ws-empty",
        project: "empty-repo",
        cwd: "/work/empty-repo",
        pathExists: true,
      },
    ],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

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
      contextTokens: "",
    },
    ...overrides,
  };
}

test("normalizeSessions parses subagent metadata, cross-references parent catalog, applies title fallback, and inherits parent workspace", () => {
  const host = makeHost();
  const ws = normalizeWorkspaces({
    items: [
      { workspaceId: "ws-metis", title: "metis", path: "/work/metis" },
      { workspaceId: "ws-other", title: "other", path: "/work/other" },
    ],
  });

  const sessions = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "parent-1",
          title: "Refactor bridge",
          cwd: "/work/metis",
          agentPreset: "default-coder",
          agentAvailable: true,
          blank: false,
          projections: {
            values: {
              subagentCatalog: {
                children: [
                  {
                    id: "sub-explicit",
                    createdAt: 1700000001000,
                    mode: "continuable",
                    label: "Catalog Explicit Label",
                    name: "explorer-1",
                  },
                  {
                    id: "sub-own-label",
                    createdAt: 1700000002000,
                    mode: "one-shot",
                    label: "Catalog Label B",
                    name: "researcher",
                  },
                  {
                    id: "sub-cat-label",
                    mode: "continuable",
                    label: "Catalog Label Only",
                    name: "reviewer",
                  },
                  {
                    id: "sub-cat-name",
                    mode: "one-shot",
                    name: "tester-bot",
                  },
                  {
                    id: "sub-default",
                    mode: "external",
                  },
                ],
              },
            },
          },
        },
        {
          sessionId: "sub-explicit",
          parentSessionId: "parent-1",
          origin: "subagent",
          title: "Explicit Title Wins",
          cwd: "/unregistered/temp",
          agentPreset: "explore",
          agentAvailable: true,
          blank: false,
          projections: {
            values: {
              subagent: { mode: "continuable", label: "Own Label" },
              subagentTiming: {
                settledMs: 4200,
                active: { since: 1000, through: 2500 },
                lastTurnCompleted: false,
              },
            },
          },
        },
        {
          sessionId: "sub-own-label",
          parentSessionId: "parent-1",
          origin: "subagent",
          cwd: "/work/other",
          agentAvailable: false,
          projections: {
            values: {
              subagent: { label: "Own Subagent Label" },
              subagentTiming: { settledMs: 9100, lastTurnCompleted: true },
            },
          },
        },
        {
          sessionId: "sub-cat-label",
          origin: "subagent",
          // parentSessionId omitted -> backfilled from parent catalog
          // cwd omitted -> inherited from parent
          projections: { values: {} },
        },
        {
          sessionId: "sub-cat-name",
          parentSessionId: "parent-1",
          origin: "subagent",
          projections: { values: {} },
        },
        {
          sessionId: "sub-default",
          parentSessionId: "parent-1",
          origin: "subagent",
          blank: true,
          projections: { values: {} },
        },
      ],
    },
    host,
    ws,
  );

  const byId = new Map(sessions.map((s) => [s.id, s]));

  const parent = byId.get("parent-1")!;
  assert.equal(parent.origin, undefined);
  assert.equal(parent.agentPreset, "default-coder");
  assert.equal(parent.agentAvailable, true);
  assert.equal(parent.blank, false);
  assert.equal(parent.subagentChildren?.length, 5);
  assert.deepEqual(parent.subagentChildren?.[0], {
    id: "sub-explicit",
    createdAt: 1700000001000,
    mode: "continuable",
    label: "Catalog Explicit Label",
    name: "explorer-1",
  });

  // 1. Explicit title wins + enriched name + inherited workspace because /unregistered/temp didn't match
  const sExplicit = byId.get("sub-explicit")!;
  assert.equal(sExplicit.origin, "subagent");
  assert.equal(sExplicit.title, "Explicit Title Wins");
  assert.equal(sExplicit.subagentMode, "continuable");
  assert.equal(sExplicit.subagentLabel, "Own Label");
  assert.equal(sExplicit.subagentName, "explorer-1");
  assert.equal(sExplicit.agentPreset, "explore");
  assert.equal(sExplicit.agentAvailable, true);
  assert.deepEqual(sExplicit.subagentTiming, {
    settledMs: 4200,
    active: { since: 1000, through: 2500 },
    lastTurnCompleted: false,
  });
  assert.equal(sExplicit.project, "metis");
  assert.equal(sExplicit.cwd, "/work/metis");
  assert.equal(sExplicit.workspaceId, "ws-metis");

  // 2. Own subagentLabel wins over catalogLabel; own matched workspace (/work/other) is preserved
  const sOwnLabel = byId.get("sub-own-label")!;
  assert.equal(sOwnLabel.title, "Own Subagent Label");
  assert.equal(sOwnLabel.subagentMode, "one-shot"); // backfilled from catalog
  assert.equal(sOwnLabel.subagentName, "researcher");
  assert.equal(sOwnLabel.agentAvailable, false);
  assert.deepEqual(sOwnLabel.subagentTiming, {
    settledMs: 9100,
    lastTurnCompleted: true,
  });
  assert.equal(sOwnLabel.project, "other");
  assert.equal(sOwnLabel.cwd, "/work/other");

  // 3. Catalog label wins over catalog name; parentSessionId & workspace inherited from catalog
  const sCatLabel = byId.get("sub-cat-label")!;
  assert.equal(sCatLabel.parentSessionId, "parent-1");
  assert.equal(sCatLabel.title, "Catalog Label Only");
  assert.equal(sCatLabel.subagentMode, "continuable");
  assert.equal(sCatLabel.subagentLabel, "Catalog Label Only");
  assert.equal(sCatLabel.subagentName, "reviewer");
  assert.equal(sCatLabel.project, "metis");
  assert.equal(sCatLabel.cwd, "/work/metis");

  // 4. Catalog name wins when no explicit title / label
  const sCatName = byId.get("sub-cat-name")!;
  assert.equal(sCatName.title, "tester-bot");
  assert.equal(sCatName.subagentMode, "one-shot");
  assert.equal(sCatName.subagentName, "tester-bot");

  // 5. Fallback to DEFAULT_SESSION_TITLE when none present; mode "external" in catalog doesn't leak into subagentMode
  const sDefault = byId.get("sub-default")!;
  assert.equal(sDefault.title, DEFAULT_SESSION_TITLE);
  assert.equal(sDefault.subagentMode, undefined);
  assert.equal(sDefault.blank, true);
});

test("reconcileActiveSession respects intentional empty activeWorkspace and only auto-selects when both activeSessionId and activeWorkspace are empty", () => {
  // 1. User intentionally clicked an empty workspace -> activeSessionId === "" & activeWorkspace !== null
  const state1 = buildInitialLiveSnapshot();
  state1.sessions = [makeSession("s-unrelated", { project: "metis", cwd: "/work/metis" })];
  state1.activeSessionId = "";
  state1.activeWorkspace = {
    hostId: "local",
    project: "empty-repo",
    cwd: "/work/empty-repo",
  };

  const res1 = reconcileActiveSession(state1);
  assert.equal(res1.changed, false);
  assert.equal(state1.activeSessionId, "");
  assert.equal(state1.activeWorkspace?.project, "empty-repo");

  // 2. Fresh hydration with BOTH activeSessionId empty AND activeWorkspace null -> auto-selects first top-level session (skipping subagents)
  const state2 = buildInitialLiveSnapshot();
  state2.sessions = [
    makeSession("sub-1", {
      origin: "subagent",
      parentSessionId: "s-top",
      project: "metis",
    }),
    makeSession("s-top", { project: "metis", cwd: "/work/metis" }),
  ];
  state2.activeSessionId = null;
  state2.activeWorkspace = null;

  const res2 = reconcileActiveSession(state2);
  assert.equal(res2.changed, true);
  assert.equal(state2.activeSessionId, "s-top");
  assert.deepEqual(state2.activeWorkspace, {
    hostId: "local",
    project: "metis",
    cwd: "/work/metis",
  });

  // 3. Draft session open with activeSessionId null -> must NOT hijack
  const state3 = buildInitialLiveSnapshot();
  state3.sessions = [makeSession("s-top")];
  state3.draftSession = makeSession("draft:local:ws-1", { isDraft: true });
  state3.activeSessionId = null;
  state3.activeWorkspace = null;

  const res3 = reconcileActiveSession(state3);
  assert.equal(res3.changed, false);
  assert.equal(state3.activeSessionId, null);
});

test("selectWorkspace, selectSession, and hydration handle empty workspaces, recent session selection, subagent ancestry, worktree paths, and selectRecentSession=false", async () => {
  const unfollowed: string[] = [];
  const followed: Array<{ sessionId: string; subagent?: unknown }> = [];
  const gitCalls: Array<{ nodeId?: string; cwd?: string }> = [];

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "本机", kind: "local-private", status: "online" },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            { workspaceId: "ws-metis", title: "metis", path: "/work/metis" },
            { workspaceId: "ws-empty", title: "empty-repo", path: "/work/empty-repo" },
          ],
        },
      }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: {} }),
      gitStatus: async (req: { nodeId?: string; cwd?: string }) => {
        gitCalls.push(req);
        return {
          ok: true,
          data: {
            cwd: req.cwd ?? "",
            pathExists: true,
            isGitRepo: true,
            isWorktree: false,
            branch: "main",
            detached: false,
            refreshedAt: Date.now(),
          },
        };
      },
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: "s-old",
              title: "Old",
              cwd: "/work/metis",
              updatedAt: 1000,
            },
            {
              sessionId: "s-new",
              title: "New",
              cwd: "/work/metis",
              updatedAt: 5000,
            },
            {
              sessionId: "sub-newer",
              parentSessionId: "s-new",
              origin: "subagent",
              cwd: "/work/metis",
              updatedAt: 9000,
              projections: {
                values: {
                  subagent: { mode: "continuable", label: "Child" },
                },
              },
            },
            {
              sessionId: "s-wt",
              title: "Worktree",
              cwd: "/work/metis/.worktrees/feat-a",
              isWorktree: true,
              mainRepoRoot: "/work/metis",
              updatedAt: 3000,
            },
          ],
        },
      }),
      create: async () => ({ ok: true, data: {} }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async (req: { sessionId: string; subagent?: unknown }) => {
        followed.push(req);
        return { ok: true, data: {} };
      },
      unfollow: async (req: { sessionId: string }) => {
        unfollowed.push(req.sessionId);
        return { ok: true, data: {} };
      },
      reorder: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async () => ({ ok: true, data: { events: [] } }),
      send: async () => ({ ok: true, data: {} }),
      steer: async () => ({ ok: true, data: {} }),
      queue: async () => ({ ok: true, data: {} }),
      abort: async () => ({ ok: true, data: {} }),
      exportMarkdown: async () => ({ ok: true, data: "" }),
    },
  };

  const bridge = createElectronBridge(api);
  await bridge.refreshLiveState();

  // Select empty workspace -> activeSessionId becomes "", previous session unfollowed, git refreshed
  await bridge.selectWorkspace({
    hostId: "local",
    project: "empty-repo",
    cwd: "/work/empty-repo",
  });
  let snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "");
  assert.deepEqual(snap.activeWorkspace, {
    hostId: "local",
    project: "empty-repo",
    cwd: "/work/empty-repo",
  });
  assert.ok(unfollowed.length >= 1);
  assert.ok(gitCalls.some((c) => c.cwd === "/work/empty-repo"));

  // Background refreshLiveState (hydration) must NOT hijack activeSessionId away from empty workspace
  await bridge.refreshLiveState();
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "");
  assert.equal(snap.activeWorkspace?.project, "empty-repo");

  // Selecting metis workspace (with trailing slash) picks most recent top-level session ("s-new", NOT subagent "sub-newer")
  await bridge.selectWorkspace({
    hostId: "local",
    project: "metis",
    cwd: "/work/metis/",
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-new");
  assert.equal(snap.activeWorkspace?.cwd, "/work/metis");

  // Selecting child subagent then clicking parent workspace keeps child subagent active!
  await bridge.selectSession("sub-newer");
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "sub-newer");
  assert.deepEqual(followed.at(-1), {
    nodeId: "local",
    sessionId: "sub-newer",
    subagent: { parentSessionId: "s-new", mode: "continuable" },
  });

  await bridge.selectWorkspace({
    hostId: "local",
    project: "metis",
    cwd: "/work/metis",
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "sub-newer");

  // Selecting worktree context picks session matching worktreePath and preserves worktreePath
  await bridge.selectWorkspace({
    hostId: "local",
    project: "metis",
    cwd: "/work/metis",
    worktreePath: "/work/metis/.worktrees/feat-a/",
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-wt");
  assert.equal(
    snap.activeWorkspace?.worktreePath,
    "/work/metis/.worktrees/feat-a/",
  );

  // selectRecentSession: false always enters workspace-only view
  await bridge.selectWorkspace(
    { hostId: "local", project: "metis", cwd: "/work/metis" },
    { selectRecentSession: false },
  );
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "");
  assert.equal(snap.draftSession, null);
  assert.equal(snap.activeWorkspace?.project, "metis");

  // Mock bridge parity check
  const mockBridge = createMockBridge("normal");
  await mockBridge.selectWorkspace(
    { hostId: "local", project: "metis", cwd: "~/project/metis" },
    { selectRecentSession: false },
  );
  const mockSnap = await mockBridge.getSnapshot();
  assert.equal(mockSnap.activeSessionId, "");
  assert.equal(mockSnap.activeWorkspace?.project, "metis");
});

test("subagent history errors, session.error, session.removed in-place lifecycle, and send/stop command routing", async () => {
  const historyCalls: unknown[] = [];
  const sendCalls: Array<{ op: string; req: unknown }> = [];
  const stopCalls: Array<{ op: string; req: unknown }> = [];
  let failHistory = true;
  let stopFails = false;

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "本机", kind: "local-private", status: "online" },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: { items: [{ workspaceId: "ws-1", title: "metis", path: "/work/metis" }] },
      }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: {} }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          sessions: [
            { sessionId: "p-1", title: "Parent", cwd: "/work/metis" },
            {
              sessionId: "sub-1",
              parentSessionId: "p-1",
              origin: "subagent",
              cwd: "/work/metis",
              running: true,
              agentAvailable: true,
              projections: {
                values: {
                  subagent: { mode: "continuable", label: "Worker" },
                },
              },
            },
          ],
        },
      }),
      create: async () => ({ ok: true, data: {} }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async (req: unknown) => {
        stopCalls.push({ op: "stop", req });
        return stopFails ? { ok: false, error: "stop failed" } : { ok: true, data: {} };
      },
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async (req: unknown) => {
        historyCalls.push(req);
        if (failHistory) {
          return { ok: false, error: "subagent history unavailable", code: "HIST_ERR" };
        }
        return { ok: true, data: { events: [] } };
      },
      send: async (req: unknown) => {
        sendCalls.push({ op: "send", req });
        return { ok: true, data: {} };
      },
      steer: async (req: unknown) => {
        sendCalls.push({ op: "steer", req });
        return { ok: true, data: {} };
      },
      queue: async (req: unknown) => {
        sendCalls.push({ op: "queue", req });
        return { ok: true, data: {} };
      },
      abort: async (req: unknown) => {
        stopCalls.push({ op: "abort", req });
        return { ok: true, data: {} };
      },
      exportMarkdown: async () => ({ ok: true, data: "" }),
    },
  };

  const bridge = createElectronBridge(api);
  await bridge.refreshLiveState();

  // 1. Selecting subagent records history error when history fails
  await bridge.selectSession("sub-1");
  let snap = await bridge.getSnapshot();
  assert.deepEqual(historyCalls.at(-1), {
    nodeId: "local",
    sessionId: "sub-1",
    limit: 2000,
    subagent: { parentSessionId: "p-1", mode: "continuable" },
  });
  assert.ok(snap.sessionErrorsBySession?.["sub-1"]);

  // 2. Subsequent successful history load clears the recorded error
  failHistory = false;
  await bridge.selectSession("sub-1");
  snap = await bridge.getSnapshot();
  assert.equal(snap.sessionErrorsBySession?.["sub-1"], undefined);

  // 3. send / steer / queue on subagent pass isSubagent, subagentMode, and clientTimeZone
  await bridge.sendMessage("sub-1", "keep going", { mode: "send" });
  await bridge.sendMessage("sub-1", "pivot", { mode: "steer" });
  await bridge.sendMessage("sub-1", "next task", { mode: "queue" });
  assert.equal(sendCalls.length, 3);
  for (const call of sendCalls) {
    const r = call.req as Record<string, unknown>;
    assert.equal(r.isSubagent, true);
    assert.equal(r.subagentMode, "continuable");
    assert.equal(typeof r.clientTimeZone, "string");
    assert.ok((r.clientTimeZone as string).length > 0);
  }

  // 4. stopSession passes isSubagent: true to sessions.stop and chat.abort fallback
  stopFails = true;
  await bridge.stopSession("sub-1");
  assert.deepEqual(stopCalls, [
    { op: "stop", req: { nodeId: "local", sessionId: "sub-1", isSubagent: true } },
    { op: "abort", req: { nodeId: "local", sessionId: "sub-1", isSubagent: true } },
  ]);

  // 5. Stream: session.removed on subagent updates in-place without deletion or activeSessionId eviction
  const state: DesktopSnapshot = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.sessions = [
    makeSession("p-1"),
    makeSession("sub-1", {
      origin: "subagent",
      parentSessionId: "p-1",
      subagentMode: "one-shot",
      status: "running",
      agentAvailable: true,
    }),
  ];
  state.activeSessionId = "sub-1";
  state.messagesBySession["sub-1"] = [
    {
      id: "m-1",
      seq: 1,
      role: "assistant",
      content: "partial",
      timestamp: "10:00",
      streaming: true,
    },
  ];
  const hydratedNodes: string[] = [];
  const removedCallbacks: string[] = [];
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "session.removed",
          nodeId: "local",
          sessionId: "sub-1",
          timestamp: 1000,
          payload: { sessionId: "sub-1" },
        },
      ],
    },
    state,
    {
      onCoordinator: () => {},
      onHydrateNode: (nodeId) => hydratedNodes.push(nodeId),
      onRefreshModelsAndSettings: () => {},
      onSessionRemoved: (sid) => removedCallbacks.push(sid),
    },
  );
  assert.equal(state.sessions.length, 2);
  const sub = state.sessions.find((s) => s.id === "sub-1")!;
  assert.equal(sub.status, "idle");
  assert.equal(sub.agentAvailable, false);
  assert.equal(state.activeSessionId, "sub-1");
  assert.equal(state.messagesBySession["sub-1"]?.length, 1);
  assert.equal(state.messagesBySession["sub-1"]?.[0]?.streaming, false);
  assert.deepEqual(hydratedNodes, ["local"]);
  assert.deepEqual(removedCallbacks, []);

  // 6. Stream: session.error with source: "session.follow" records in sessionErrorsBySession without fake assistant message
  const msgCountBefore = state.messagesBySession["sub-1"]!.length;
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "session.error",
          nodeId: "local",
          sessionId: "sub-1",
          timestamp: 2000,
          payload: {
            message: "session/agent-busy",
            code: "session/agent-busy",
            source: "session.follow",
          },
        },
      ],
    },
    state,
    {
      onCoordinator: () => {},
      onHydrateNode: () => {},
      onRefreshModelsAndSettings: () => {},
    },
  );
  assert.equal(state.sessionErrorsBySession?.["sub-1"], "session/agent-busy");
  assert.equal(state.messagesBySession["sub-1"]!.length, msgCountBefore);

  // 7. Stream: session.snapshot clears sessionErrorsBySession[sid]
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 3000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "sub-1",
          timestamp: 3000,
          payload: { events: [], running: false },
        },
      ],
    },
    state,
    {
      onCoordinator: () => {},
      onHydrateNode: () => {},
      onRefreshModelsAndSettings: () => {},
    },
  );
  assert.equal(state.sessionErrorsBySession?.["sub-1"], undefined);
});

test("getWorkspaceDiff, getWorkspaceFiles, and readWorkspaceFile backfill cwd and nodeId for ACP, draft, and empty workspaces", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.sessions = [
    makeSession("acp-codex-1", {
      hostId: "local",
      project: "metis",
      cwd: "/work/metis-acp",
      provider: "acp:codex",
    }),
  ];

  const diffReqs: Record<string, unknown>[] = [];
  const filesReqs: Record<string, unknown>[] = [];
  const readReqs: Record<string, unknown>[] = [];

  const actions = createElectronExtraActions({
    api: {
      workspace: {
        diff: async (req) => {
          diffReqs.push(req as unknown as Record<string, unknown>);
          return { ok: true, data: { scope: "working-tree", isGitRepo: true, files: [] } };
        },
        files: async (req) => {
          filesReqs.push(req as unknown as Record<string, unknown>);
          return { ok: true, data: { path: "", entries: [] } };
        },
        readFile: async (req) => {
          readReqs.push(req as unknown as Record<string, unknown>);
          return { ok: true, data: { text: "hello" } };
        },
      },
    },
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. ACP session: working-tree diff, files, and readFile backfill cwd from session
  state.activeSessionId = "acp-codex-1";
  await actions.getWorkspaceDiff("local", "metis");
  assert.deepEqual(diffReqs.at(-1), {
    nodeId: "local",
    sessionId: "acp-codex-1",
    cwd: "/work/metis-acp",
    seq: undefined,
    mode: "working-tree",
    path: undefined,
    oldPath: undefined,
    summaryOnly: undefined,
    fileIndex: undefined,
  });

  await actions.getWorkspaceFiles("local", "src");
  assert.deepEqual(filesReqs.at(-1), {
    nodeId: "local",
    sessionId: "acp-codex-1",
    cwd: "/work/metis-acp",
    dir: "src",
  });

  await actions.readWorkspaceFile("local", "src/index.ts", undefined, {
    startLine: 1,
    endLine: 20,
  });
  assert.deepEqual(readReqs.at(-1), {
    nodeId: "local",
    sessionId: "acp-codex-1",
    cwd: "/work/metis-acp",
    path: "src/index.ts",
    startLine: 1,
    endLine: 20,
  });

  // 2. Draft session: strips draft sessionId and backfills cwd from draftSession
  state.activeSessionId = null;
  state.draftSession = makeSession("draft:local:ws-metis", {
    isDraft: true,
    hostId: "local",
    cwd: "/work/metis-draft",
  });
  await actions.getWorkspaceDiff("local", "metis", {
    sessionId: "draft:local:ws-metis",
  });
  assert.equal(diffReqs.at(-1)?.sessionId, undefined);
  assert.equal(diffReqs.at(-1)?.cwd, "/work/metis-draft");

  await actions.getWorkspaceFiles("local", "", "draft:local:ws-metis");
  assert.deepEqual(filesReqs.at(-1), {
    nodeId: "local",
    cwd: "/work/metis-draft",
    dir: "",
  });

  await actions.readWorkspaceFile("local", "README.md", "draft:local:ws-metis");
  assert.deepEqual(readReqs.at(-1), {
    nodeId: "local",
    cwd: "/work/metis-draft",
    path: "README.md",
  });

  // 3. Empty workspace (activeSessionId === "", draftSession === null): resolves nodeId & cwd from activeWorkspace
  state.draftSession = null;
  state.activeSessionId = "";
  state.activeWorkspace = {
    hostId: "remote-1",
    project: "empty-repo",
    cwd: "/srv/empty-repo",
    worktreePath: "/srv/empty-repo/.worktrees/wt-1",
  };
  await actions.getWorkspaceDiff("", undefined);
  assert.equal(diffReqs.at(-1)?.nodeId, "remote-1");
  assert.equal(diffReqs.at(-1)?.sessionId, undefined);
  assert.equal(diffReqs.at(-1)?.cwd, "/srv/empty-repo/.worktrees/wt-1");

  await actions.getWorkspaceFiles("", "packages");
  assert.deepEqual(filesReqs.at(-1), {
    nodeId: "remote-1",
    cwd: "/srv/empty-repo/.worktrees/wt-1",
    dir: "packages",
  });

  await actions.readWorkspaceFile("", "package.json", undefined, {
    hostId: "override-node",
    cwd: "/srv/explicit",
  });
  assert.deepEqual(readReqs.at(-1), {
    nodeId: "override-node",
    cwd: "/srv/explicit",
    path: "package.json",
  });
});

test("ACP poller triggers onGitRefresh when session transitions from running to idle", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.sessions = [
    makeSession("acp-codex-9", {
      hostId: "local",
      cwd: "/work/metis",
      status: "running",
    }),
  ];

  const gitRefreshes: Array<{ hostId: string; cwd: string; sessionId?: string }> = [];
  let pollStep = 0;

  const poller = createAcpSessionPoller({
    api: {
      acp: {
        enginesList: async () => ({ ok: true, data: {} }),
        engineConnect: async () => ({ ok: true, data: {} }),
        engineDisconnect: async () => ({ ok: true, data: {} }),
        engineCustom: async () => ({ ok: true, data: {} }),
        quota: async () => ({ ok: true, data: {} }),
        sessionsList: async () => ({ ok: true, data: {} }),
        sessionCreate: async () => ({ ok: true, data: {} }),
        sessionEvents: async () => {
          pollStep += 1;
          if (pollStep === 1) {
            return {
              ok: true,
              data: {
                events: [
                  {
                    seq: 1,
                    event: { kind: "message_chunk", role: "assistant", text: "Done." },
                  },
                  {
                    seq: 2,
                    event: { kind: "state_update", state: "idle", stopReason: "end_turn" },
                  },
                ],
                session: { state: "idle" },
              },
            };
          }
          // Second test: session transitions to idle via raw session.state without state_update event
          return {
            ok: true,
            data: {
              events: [],
              session: { state: "idle" },
            },
          };
        },
        sessionPrompt: async () => ({ ok: true, data: {} }),
        sessionConfig: async () => ({ ok: true, data: {} }),
        sessionCancel: async () => ({ ok: true, data: {} }),
        sessionPermission: async () => ({ ok: true, data: {} }),
        sessionClose: async () => ({ ok: true, data: {} }),
      },
    },
    state,
    emit: () => {},
    onGitRefresh: (hostId, cwd, sessionId) => {
      gitRefreshes.push({ hostId, cwd, sessionId });
    },
  });

  // Case 1: transition via state_update("idle") triggers onGitRefresh exactly once (not duplicated by session.state === "idle")
  await poller.pollOnce("local", "acp-codex-9");
  assert.equal(state.sessions[0]?.status, "idle");
  assert.deepEqual(gitRefreshes, [
    { hostId: "local", cwd: "/work/metis", sessionId: "acp-codex-9" },
  ]);

  // Case 2: transition via session.state === "idle" without state_update event
  state.sessions[0]!.status = "running";
  await poller.pollOnce("local", "acp-codex-9");
  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(gitRefreshes.length, 2);

  poller.dispose();
});

test("createElectronSessionActions createSession updates activeWorkspace", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());

  const actions = createElectronSessionActions({
    api: {},
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-metis",
    resolveWorkspaceInfo: () => ({
      id: "ws-metis",
      title: "metis",
      path: "/work/metis",
    }),
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const draft = await actions.createSession("local", "ws-metis", {
    mode: "existing-worktree",
    worktreePath: "/work/metis/.worktrees/wt-2",
    worktreeBranch: "feat/wt-2",
  });
  assert.ok(draft);
  assert.deepEqual(state.activeWorkspace, {
    hostId: "local",
    project: "metis",
    cwd: "/work/metis",
    worktreePath: "/work/metis/.worktrees/wt-2",
  });
});
