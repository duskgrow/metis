import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes("/renderer/bridge/")
    ) {
      const candidate = `${specifier}.ts`;
      try {
        return {
          url: new URL(candidate, context.parentURL).href,
          shortCircuit: true,
        };
      } catch {
        // Fall through to default resolution.
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  isLikelyManagedWorktreePath,
  normalizeWorkspacePath,
  openLocalDirectory,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
  workspaceGitKey,
  workspacePathKey,
} = await import("../renderer/bridge/path-utils.ts");
const { applyWorkspaceGitStatus, createElectronExtraActions } =
  await import("../renderer/bridge/electron-actions.ts");
const { buildInitialLiveSnapshot, hydrateNodeData } =
  await import("../renderer/bridge/electron-hydrate.ts");
const { createElectronBridge } =
  await import("../renderer/bridge/electron-bridge.ts");
const { createElectronSessionActions } =
  await import("../renderer/bridge/electron-session-actions.ts");
const { applyElectronStreamBatch } =
  await import("../renderer/bridge/electron-stream.ts");
const { createAcpSessionPoller, normalizeAcpSessionSummary } =
  await import("../renderer/bridge/electron-acp.ts");
const { normalizeSessions, normalizeWorkspaces } =
  await import("../renderer/bridge/dsh-normalizers.ts");
const { createMockBridge } =
  await import("../renderer/bridge/mock-bridge.ts");
const { reconcileActiveSession } =
  await import("../renderer/bridge/snapshot-utils.ts");

import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
  WorkspaceGitStatus,
} from "../renderer/bridge/types.ts";

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-metis",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
        isGitRepo: true,
        isWorktree: false,
        branch: "main",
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

test("path-utils normalizes POSIX/Windows paths, builds normalized git keys, and wraps openLocalDirectory", async () => {
  assert.equal(normalizeWorkspacePath("  /work/metis///  "), "/work/metis");
  assert.equal(normalizeWorkspacePath("/"), "/");
  assert.equal(normalizeWorkspacePath("///"), "/");
  assert.equal(normalizeWorkspacePath("C:\\Work\\Metis\\"), "c:/Work/Metis");
  assert.equal(normalizeWorkspacePath("D:\\"), "d:/");
  assert.equal(normalizeWorkspacePath("D:"), "d:/");
  assert.equal(normalizeWorkspacePath(null), "");
  assert.equal(normalizeWorkspacePath("   "), "");

  assert.equal(
    sameWorkspacePath("C:\\Users\\Dev\\metis\\", "c:/Users/Dev/metis"),
    true,
  );
  assert.equal(
    sameWorkspacePath("C:\\Users\\Dev\\Repo", "c:/users/dev/repo"),
    true,
  );
  assert.equal(
    sameWorkspacePath("\\\\Server\\Share\\Repo", "//server/share/repo"),
    true,
  );
  assert.equal(workspacePathKey("\\\\Server\\Share\\Repo"), "//server/share/repo");
  assert.equal(sameWorkspacePath("/work/a", "/work/b"), false);
  assert.equal(sameWorkspacePath("", ""), false);

  assert.equal(pathBaseName("/work/metis/"), "metis");
  assert.equal(pathBaseName("C:\\Users\\Dev\\metis\\"), "metis");
  assert.equal(pathBaseName("/"), "/");
  assert.equal(pathBaseName("C:\\"), "c:/");
  assert.equal(pathBaseName(""), "");

  assert.equal(
    workspaceGitKey("local", "C:\\Work\\Metis\\"),
    workspaceGitKey("local", "c:/work/metis"),
  );
  assert.equal(workspaceGitKey("local", "C:\\Work\\Metis\\"), "local::c:/work/metis");
  assert.equal(
    workspaceGitKey("local", "\\\\Server\\Share\\Repo"),
    "local:://server/share/repo",
  );

  assert.equal(
    isLikelyManagedWorktreePath("/home/u/.metis/worktrees/metis/feat-auth"),
    true,
  );
  assert.equal(
    isLikelyManagedWorktreePath("/work/metis/.worktrees/wt-1"),
    true,
  );
  assert.equal(isLikelyManagedWorktreePath("/work/metis"), false);

  assert.equal(
    resolveMainRepoRootFromGit({
      cwd: "/home/u/.metis/worktrees/metis/feat-auth",
      isWorktree: true,
      repoRoot: "/home/u/.metis/worktrees/metis/feat-auth",
      mainRepoRoot: "/work/metis",
    }),
    "/work/metis",
  );
  assert.equal(
    resolveMainRepoRootFromGit({
      cwd: "/home/u/.metis/worktrees/metis/feat-auth",
      isWorktree: true,
      repoRoot: "/home/u/.metis/worktrees/metis/feat-auth",
      commonDir: "/work/metis/.git",
    }),
    "/work/metis",
  );

  // openLocalDirectory gracefully reports error when empty or outside Electron
  assert.deepEqual(await openLocalDirectory("   "), {
    ok: false,
    error: "目录路径不能为空",
  });
  const g = globalThis as unknown as { window?: unknown };
  const prevWindow = g.window;
  try {
    g.window = undefined;
    const noEnv = await openLocalDirectory("/work/metis");
    assert.equal(noEnv.ok, false);

    // Prefers workspaces.openPath when present (current preload surface)
    const opened: string[] = [];
    g.window = {
      metisDesktop: {
        workspaces: {
          openPath: async (p: string) => {
            opened.push(`ws:${p}`);
            return { ok: true, data: { path: p } };
          },
        },
      },
    };
    assert.deepEqual(await openLocalDirectory("  /work/metis  "), { ok: true });
    assert.deepEqual(opened, ["ws:/work/metis"]);

    // Supports shell.openPath fallback
    g.window = {
      metisDesktop: {
        shell: {
          openPath: async (p: string) => {
            opened.push(`shell:${p}`);
            return "";
          },
        },
      },
    };
    assert.deepEqual(await openLocalDirectory("/work/other"), { ok: true });
    assert.deepEqual(opened, ["ws:/work/metis", "shell:/work/other"]);

    // Surfaces IPC error cleanly
    g.window = {
      metisDesktop: {
        workspaces: {
          openPath: async () => ({ ok: false, error: "ENOENT" }),
        },
      },
    };
    assert.deepEqual(await openLocalDirectory("/missing"), {
      ok: false,
      error: "ENOENT",
    });
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

test("worktree belongs to main repo across applyWorkspaceGitStatus, normalizeSessions, ACP, and hydrateNodeData", async () => {
  const state = buildInitialLiveSnapshot();
  const wtCwd = "/home/user/.metis/worktrees/metis/feat-clean-wt";
  const host = makeHost({
    projects: ["Metis Core", "feat-clean-wt"],
    workspaceEntries: [
      {
        id: "ws-main",
        project: "Metis Core",
        cwd: "/work/metis",
        pathExists: true,
        isGitRepo: true,
        isWorktree: false,
        branch: "main",
      },
      {
        id: "ws-auto-wt",
        project: "feat-clean-wt",
        cwd: wtCwd,
        pathExists: true,
      },
    ],
  });
  state.hosts.push(host);
  state.sessions = [
    makeSession("s-wt", {
      project: "feat-clean-wt",
      cwd: wtCwd,
      branch: "",
    }),
  ];

  // 1. applyWorkspaceGitStatus with linked worktree whose git.repoRoot == wtCwd and mainRepoRoot == /work/metis
  const incomingGit: WorkspaceGitStatus = {
    cwd: wtCwd,
    pathExists: true,
    isGitRepo: true,
    repoRoot: wtCwd,
    mainRepoRoot: "/work/metis",
    commonDir: "/work/metis/.git",
    isWorktree: true,
    branch: "feat/clean-wt",
    detached: false,
    refreshedAt: 1000,
  };
  applyWorkspaceGitStatus(state, "local", `${wtCwd}/`, incomingGit, {
    mode: "head",
  });

  const sessionAfterGit = state.sessions[0]!;
  assert.equal(sessionAfterGit.isWorktree, true);
  assert.equal(sessionAfterGit.repoRoot, "/work/metis");
  assert.equal(sessionAfterGit.mainRepoRoot, "/work/metis");
  assert.equal(sessionAfterGit.isManagedWorktree, true);
  assert.equal(sessionAfterGit.project, "Metis Core");
  assert.equal(sessionAfterGit.branch, "feat/clean-wt");

  // Cached git entry is keyed by normalized path
  assert.equal(
    state.gitStatusByCwd[workspaceGitKey("local", wtCwd)]?.mainRepoRoot,
    "/work/metis",
  );

  // Matching workspace entry is tagged as managed worktree of main repo
  const taggedWs = state.hosts[0]!.workspaceEntries?.find(
    (e) => e.id === "ws-auto-wt",
  );
  assert.equal(taggedWs?.isWorktree, true);
  assert.equal(taggedWs?.mainRepoRoot, "/work/metis");
  assert.equal(taggedWs?.isManagedWorktree, true);

  // 2. normalizeSessions and normalizeAcpSessionSummary derive project from main repo, not basename(wtCwd)
  const wsData = normalizeWorkspaces({
    items: [
      { id: "ws-main", title: "Metis Core", path: "/work/metis" },
      {
        id: "ws-auto-wt",
        title: "feat-clean-wt",
        path: wtCwd,
        sessionIds: ["s-wt"],
      },
    ],
  });
  const normSessions = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "s-wt",
          title: "Worktree Task",
          cwd: wtCwd,
          // Deliberately omit isWorktree/repoRoot to verify host workspaceEntries metadata fallback
        },
      ],
    },
    state.hosts[0]!,
    wsData,
  );
  assert.equal(normSessions[0]?.project, "Metis Core");
  assert.equal(normSessions[0]?.isWorktree, true);
  assert.equal(normSessions[0]?.repoRoot, "/work/metis");
  assert.equal(normSessions[0]?.mainRepoRoot, "/work/metis");

  const acpWt = normalizeAcpSessionSummary(
    {
      sessionId: "acp-wt-1",
      driverId: "codex",
      cwd: wtCwd,
      state: "idle",
    },
    state.hosts[0]!,
  );
  assert.equal(acpWt?.project, "Metis Core");
  assert.equal(acpWt?.isWorktree, true);
  assert.equal(acpWt?.repoRoot, "/work/metis");
  assert.equal(acpWt?.mainRepoRoot, "/work/metis");

  // 3. hydrateNodeData preserves worktree identity and main-repo project even if DSH omits git metadata
  const api = {
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            { id: "ws-main", title: "Metis Core", path: "/work/metis" },
            {
              id: "ws-auto-wt",
              title: "feat-clean-wt",
              path: wtCwd,
              sessionIds: ["s-wt"],
            },
          ],
        },
      }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: "s-wt",
              title: "Worktree Task",
              cwd: wtCwd,
            },
          ],
        },
      }),
    },
    acp: {
      enginesList: async () => ({ ok: true, data: { engines: [] } }),
      sessionsList: async () => ({ ok: true, data: { sessions: [] } }),
    },
    models: {
      list: async () => ({ ok: true, data: {} }),
      listConfigurable: async () => ({ ok: true, data: {} }),
    },
    settings: {
      describe: async () => ({ ok: true, data: {} }),
    },
    mcp: {
      status: async () => ({ ok: true, data: [] }),
    },
  } as unknown as ElectronDesktopApi;

  await hydrateNodeData(api, state, "local");
  const hydrated = state.sessions.find((s) => s.id === "s-wt");
  assert.equal(hydrated?.project, "Metis Core");
  assert.equal(hydrated?.isWorktree, true);
  assert.equal(hydrated?.repoRoot, "/work/metis");
  assert.equal(hydrated?.mainRepoRoot, "/work/metis");
  assert.equal(hydrated?.isManagedWorktree, true);
});

test("removeWorkspaceWorktree cleans up auto-registered stale DSH workspace entry and reconciles activeSessionId", async () => {
  const state = buildInitialLiveSnapshot();
  const wtCwd = "/home/user/.metis/worktrees/metis/feat-cleanup";
  const deletedWorkspaces: string[] = [];
  let hydratedCount = 0;

  state.hosts.push(
    makeHost({
      projects: ["metis", "feat-cleanup"],
      workspaceEntries: [
        {
          id: "ws-metis",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
        {
          id: "ws-stale-wt",
          project: "feat-cleanup",
          cwd: wtCwd,
          pathExists: true,
          isGitRepo: true,
          isWorktree: true,
          mainRepoRoot: "/work/metis",
          isManagedWorktree: true,
          branch: "feat/cleanup",
        },
      ],
    }),
  );
  state.sessions = [
    makeSession("s-wt", {
      project: "metis",
      cwd: wtCwd,
      branch: "feat/cleanup",
      isWorktree: true,
      repoRoot: "/work/metis",
      mainRepoRoot: "/work/metis",
    }),
    makeSession("s-main", {
      project: "metis",
      cwd: "/work/metis",
      branch: "main",
    }),
  ];
  state.activeSessionId = "s-wt";

  const transitions: Array<{ prev: string | null; next: string | null }> = [];

  const api = {
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [{ id: "ws-metis", title: "metis", path: "/work/metis" }],
        },
      }),
      delete: async (req: { workspaceId: string }) => {
        deletedWorkspaces.push(req.workspaceId);
        return { ok: true, data: { deleted: true, workspaceId: req.workspaceId } };
      },
      gitWorktreeRemove: async () => ({
        ok: true,
        data: {
          ok: true,
          removedPath: wtCwd,
          repoRoot: "/work/metis",
          branch: "feat/cleanup",
        },
      }),
      gitStatus: async () => ({
        ok: true,
        data: {
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          repoRoot: "/work/metis",
          mainRepoRoot: "/work/metis",
          isWorktree: false,
          branch: "main",
          detached: false,
          refreshedAt: Date.now(),
        },
      }),
    },
    sessions: {
      archive: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {
      hydratedCount += 1;
    },
    refreshLiveState: async () => {},
    onActiveSessionTransition: (tr) => {
      transitions.push({
        prev: tr.previousActiveId,
        next: tr.nextActiveSession?.id ?? null,
      });
    },
  });

  const res = await extra.removeWorkspaceWorktree("local", wtCwd, {
    cwd: "/work/metis",
    archiveSessions: true,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(deletedWorkspaces, ["ws-stale-wt"]);
  assert.equal(hydratedCount, 1);
  assert.equal(
    state.hosts[0]!.workspaceEntries?.some((e) => e.id === "ws-stale-wt"),
    false,
  );
  assert.equal(state.activeSessionId, "s-main");
  assert.deepEqual(transitions, [{ prev: "s-wt", next: "s-main" }]);
});

test("reconcileActiveSession chooses same-host/project sibling (next then prev), then global adjacent, then null", () => {
  const state = buildInitialLiveSnapshot();
  state.sessions = [
    makeSession("s-p1-a", { hostId: "local", project: "p1" }),
    makeSession("s-p1-b", { hostId: "local", project: "p1" }),
    makeSession("s-p2-a", { hostId: "local", project: "p2" }),
    makeSession("s-r1-a", { hostId: "remote", project: "p1", isRemote: true }),
  ];

  // Archiving s-p1-a picks next sibling s-p1-b in same host & project
  state.activeSessionId = "s-p1-a";
  state.sessions[0]!.archived = true;
  const r1 = reconcileActiveSession(state, {
    affectedSessionIds: new Set(["s-p1-a"]),
  });
  assert.equal(r1.changed, true);
  assert.equal(state.activeSessionId, "s-p1-b");

  // Archiving last session in p1 (s-p1-b) falls back to global adjacent s-p2-a
  state.sessions[1]!.archived = true;
  const r2 = reconcileActiveSession(state, {
    affectedSessionIds: new Set(["s-p1-b"]),
  });
  assert.equal(r2.changed, true);
  assert.equal(state.activeSessionId, "s-p2-a");

  // Archiving s-p2-a picks remaining global active s-r1-a
  state.sessions[2]!.archived = true;
  const r3 = reconcileActiveSession(state, {
    affectedSessionIds: new Set(["s-p2-a"]),
  });
  assert.equal(r3.changed, true);
  assert.equal(state.activeSessionId, "s-r1-a");

  // Archiving last remaining active session transitions cleanly to null
  state.sessions[3]!.archived = true;
  const r4 = reconcileActiveSession(state, {
    affectedSessionIds: new Set(["s-r1-a"]),
  });
  assert.equal(r4.changed, true);
  assert.equal(state.activeSessionId, null);

  // Explicitly viewing an archived session is NOT overwritten when not in affectedSessionIds
  state.activeSessionId = "s-p1-a";
  const r5 = reconcileActiveSession(state);
  assert.equal(r5.changed, false);
  assert.equal(state.activeSessionId, "s-p1-a");
});

test("Electron archiveSession, undoArchiveSession, sendMessage read-only guard, stream removal, and hydrateAndSync reconciliation", async () => {
  const followedCalls: Array<{ nodeId: string; sessionId: string }> = [];
  const unfollowedCalls: Array<{ nodeId: string; sessionId: string }> = [];
  const chatSendCalls: unknown[] = [];
  let serverSessions = [
    { sessionId: "s-1", title: "Alpha", cwd: "/work/metis" },
    { sessionId: "s-2", title: "Beta", cwd: "/work/metis" },
    { sessionId: "s-3", title: "Gamma", cwd: "/work/other" },
  ];
  const archivedSet = new Set<string>();
  let streamHandler: ((batch: { seq: number; flushedAt: number; events: unknown[] }) => void) | undefined;

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [{ id: "local", name: "本机", kind: "local-private", status: "online" }],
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
            { id: "ws-metis", title: "metis", path: "/work/metis", sessionIds: ["s-1", "s-2"] },
            { id: "ws-other", title: "other", path: "/work/other", sessionIds: ["s-3"] },
          ],
          archivedSessionIds: Array.from(archivedSet),
        },
      }),
      gitStatus: async (req: { cwd?: string }) => ({
        ok: true,
        data: {
          cwd: req.cwd ?? "/work/metis",
          pathExists: true,
          isGitRepo: true,
          repoRoot: req.cwd ?? "/work/metis",
          mainRepoRoot: req.cwd ?? "/work/metis",
          isWorktree: false,
          branch: "main",
          detached: false,
          refreshedAt: Date.now(),
        },
      }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          sessions: serverSessions.map((s) => ({
            ...s,
            archived: archivedSet.has(s.sessionId),
          })),
        },
      }),
      archive: async (req: { sessionId: string }) => {
        archivedSet.add(req.sessionId);
        return { ok: true, data: {} };
      },
      restore: async (req: { sessionId: string }) => {
        archivedSet.delete(req.sessionId);
        return { ok: true, data: {} };
      },
      follow: async (req: { nodeId: string; sessionId: string }) => {
        followedCalls.push(req);
        return { ok: true, data: {} };
      },
      unfollow: async (req: { nodeId: string; sessionId: string }) => {
        unfollowedCalls.push(req);
        return { ok: true, data: {} };
      },
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async (req: unknown) => {
        chatSendCalls.push(req);
        return { ok: true, data: {} };
      },
    },
    models: {
      list: async () => ({
        ok: true,
        data: {
          models: [
            {
              provider: "anthropic",
              id: "claude-sonnet-4-6",
              configured: true,
            },
          ],
        },
      }),
      listConfigurable: async () => ({ ok: true, data: {} }),
    },
    settings: { describe: async () => ({ ok: true, data: {} }) },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    acp: {
      enginesList: async () => ({ ok: true, data: { engines: [] } }),
      sessionsList: async () => ({ ok: true, data: { sessions: [] } }),
    },
    stream: {
      onBatch: (fn: (batch: { seq: number; flushedAt: number; events: unknown[] }) => void) => {
        streamHandler = fn;
        return () => {};
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api);
  await bridge.refreshLiveState();

  let snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-1");

  // 1. Archiving active s-1 transitions to same-project sibling s-2, records wasActive, unfollows s-1 and follows s-2
  followedCalls.length = 0;
  unfollowedCalls.length = 0;
  const ar = await bridge.archiveSession("s-1");
  assert.equal(ar.ok, true);
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-2");
  assert.equal(snap.lastUndoArchive?.sessionId, "s-1");
  assert.equal(snap.lastUndoArchive?.wasActive, true);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(unfollowedCalls.some((c) => c.sessionId === "s-1"));
  assert.ok(followedCalls.some((c) => c.sessionId === "s-2"));

  // 2. Read-only guard rejects sendMessage on archived session s-1 without calling backend chat.send
  const sendRes = await bridge.sendMessage("s-1", "should be blocked");
  assert.deepEqual(sendRes, {
    ok: false,
    error: "该会话已归档，请先恢复后再发送消息",
  });
  assert.equal(chatSendCalls.length, 0);

  // 3. Explicitly selecting archived session s-1 is preserved across hydrateAndSync (refreshLiveState)
  await bridge.selectSession("s-1");
  await bridge.refreshLiveState();
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-1");

  // 4. undoArchiveSession restores s-1 and re-activates it since wasActive was true
  await bridge.selectSession("s-2");
  followedCalls.length = 0;
  await bridge.undoArchiveSession?.();
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-1");
  assert.equal(snap.sessions.find((s) => s.id === "s-1")?.archived, false);
  assert.ok(followedCalls.some((c) => c.sessionId === "s-1"));

  // 5. session.removed stream event immediately removes s-1, cleans messages, unfollows, and transitions to s-2
  serverSessions = serverSessions.filter((s) => s.sessionId !== "s-1");
  unfollowedCalls.length = 0;
  followedCalls.length = 0;
  streamHandler?.({
    seq: 1,
    flushedAt: Date.now(),
    events: [
      {
        type: "session.removed",
        nodeId: "local",
        sessionId: "s-1",
        timestamp: Date.now(),
        payload: { sessionId: "s-1" },
      },
    ],
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.sessions.some((s) => s.id === "s-1"), false);
  assert.equal(snap.messagesBySession["s-1"], undefined);
  assert.equal(snap.activeSessionId, "s-2");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(unfollowedCalls.some((c) => c.sessionId === "s-1"));
  assert.ok(followedCalls.some((c) => c.sessionId === "s-2"));

  // 6. Remote deletion discovered only during hydrateAndSync reconciles activeSessionId to remaining s-3, then null
  serverSessions = serverSessions.filter((s) => s.sessionId !== "s-2");
  await bridge.refreshLiveState();
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-3");

  serverSessions = [];
  await bridge.refreshLiveState();
  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, null);
});

test("applyElectronStreamBatch handles session.deleted even without nodeId and cleans state", () => {
  const state = buildInitialLiveSnapshot();
  state.sessions = [
    makeSession("s-1", { project: "metis" }),
    makeSession("s-2", { project: "metis" }),
  ];
  state.activeSessionId = "s-1";
  state.messagesBySession["s-1"] = [];
  state.lastUndoArchive = { undoId: "u-1", sessionId: "s-1", title: "Session s-1", wasActive: true };

  const removedIds: string[] = [];
  const transitioned: Array<string | null> = [];
  const changed = applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: Date.now(),
      events: [
        {
          type: "session.deleted",
          sessionId: "s-1",
          timestamp: Date.now(),
          payload: {},
        },
      ],
    },
    state,
    {
      onCoordinator: () => {},
      onHydrateNode: () => {},
      onRefreshModelsAndSettings: () => {},
      onSessionRemoved: (sid) => removedIds.push(sid),
      onActiveSessionTransition: (tr) =>
        transitioned.push(tr.nextActiveSession?.id ?? null),
    },
  );
  assert.equal(changed, true);
  assert.deepEqual(removedIds, ["s-1"]);
  assert.deepEqual(transitioned, ["s-2"]);
  assert.equal(state.activeSessionId, "s-2");
  assert.equal(state.messagesBySession["s-1"], undefined);
  assert.equal(state.lastUndoArchive, null);
});

test("Mock bridge supports clean worktree slug/project, archive/undo transition, workspace/worktree cleanup, and read-only sendMessage guard", async () => {
  const mock = createMockBridge("normal");
  const initial = await mock.getSnapshot();
  const initialActiveId = initial.activeSessionId!;
  assert.ok(initialActiveId);

  // 1. Mock worktree creation uses clean branch slug (no random hex suffix) and preserves main repo identity
  const draft = await mock.createSession("local", "metis");
  assert.ok(draft);
  mock.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/clean-slug",
  });
  await mock.sendMessage(draft!.id, "implement feature");
  const afterWt = await mock.getSnapshot();
  const wtSession = afterWt.sessions.find(
    (s) => s.id === afterWt.activeSessionId,
  )!;
  assert.equal(wtSession.isWorktree, true);
  assert.equal(wtSession.isManagedWorktree, true);
  assert.equal(wtSession.project, "metis");
  assert.equal(wtSession.repoRoot, "~/project/metis");
  assert.equal(wtSession.mainRepoRoot, "~/project/metis");
  assert.equal(wtSession.cwd, "~/project/metis/.worktrees/feat-clean-slug");

  // 2. Archiving active session transitions away and records wasActive
  const ar = await mock.archiveSession(wtSession.id, { force: true });
  assert.equal(ar.ok, true);
  const afterArchive = await mock.getSnapshot();
  assert.notEqual(afterArchive.activeSessionId, wtSession.id);
  assert.equal(afterArchive.lastUndoArchive?.sessionId, wtSession.id);
  assert.equal(afterArchive.lastUndoArchive?.wasActive, true);

  // 3. sendMessage on archived session rejects cleanly with read-only error
  const blocked = await mock.sendMessage(wtSession.id, "hello archived");
  assert.deepEqual(blocked, {
    ok: false,
    error: "该会话已归档，请先恢复后再发送消息",
  });

  // 4. undoArchiveSession restores and re-activates the archived session
  await mock.undoArchiveSession?.();
  const afterUndo = await mock.getSnapshot();
  assert.equal(afterUndo.activeSessionId, wtSession.id);
  assert.equal(
    afterUndo.sessions.find((s) => s.id === wtSession.id)?.archived,
    false,
  );

  // 5. removeWorkspaceWorktree archives idle worktree session and transitions activeSessionId away
  const rmRes = await mock.removeWorkspaceWorktree("local", wtSession.cwd, {
    cwd: "~/project/metis",
    archiveSessions: true,
  });
  assert.equal(rmRes.ok, true);
  const afterRm = await mock.getSnapshot();
  assert.notEqual(afterRm.activeSessionId, wtSession.id);
  assert.equal(
    afterRm.sessions.find((s) => s.id === wtSession.id)?.archived,
    true,
  );

  // 6. deleteWorkspace with archiveActiveSessions transitions activeSessionId away
  const activeBeforeDelete = afterRm.sessions.find(
    (s) => s.id === afterRm.activeSessionId && s.status === "idle",
  );
  if (activeBeforeDelete?.workspaceId) {
    const delRes = await mock.deleteWorkspace(
      activeBeforeDelete.hostId,
      activeBeforeDelete.workspaceId,
      { archiveActiveSessions: true },
    );
    if (delRes.ok) {
      const afterDel = await mock.getSnapshot();
      assert.notEqual(afterDel.activeSessionId, activeBeforeDelete.id);
    }
  }
});

test("createElectronSessionActions fallback unfollow/follow works without onActiveSessionTransition", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.sessions = [
    makeSession("s-1", { project: "metis" }),
    makeSession("s-2", { project: "metis" }),
  ];
  state.activeSessionId = "s-1";

  const unfollowed: string[] = [];
  const followed: string[] = [];
  const gitRefreshed: string[] = [];

  const api = {
    sessions: {
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      unfollow: async (req: { sessionId: string }) => {
        unfollowed.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-metis",
    followActive: async (_nodeId, sid) => {
      followed.push(sid);
    },
    hydrateAndSync: async () => {},
    onGitRefresh: (_hostId, _cwd, sid) => {
      if (sid) gitRefreshed.push(sid);
    },
  });

  await actions.archiveSession("s-1");
  assert.equal(state.activeSessionId, "s-2");
  assert.deepEqual(unfollowed, ["s-1"]);
  assert.deepEqual(followed, ["s-2"]);
  assert.deepEqual(gitRefreshed, ["s-2"]);

  // Send message to archived s-1 is blocked
  const blocked = await actions.sendMessage("s-1", "test");
  assert.deepEqual(blocked, {
    ok: false,
    error: "该会话已归档，请先恢复后再发送消息",
  });
});

test("Electron deleteWorkspace matches and archives idle linked worktree sessions and blocks on busy worktree sessions", async () => {
  const state = buildInitialLiveSnapshot();
  const mainCwd = "/Users/dev/project/metis";
  const wtCwd = "/Users/dev/.metis/worktrees/metis/feat-linked";
  const otherWtCwd = "/Users/dev/.metis/worktrees/other/feat-unrelated";

  state.hosts.push(
    makeHost({
      projects: ["metis", "other"],
      workspaceEntries: [
        {
          id: "ws-metis",
          project: "metis",
          cwd: mainCwd,
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
        {
          id: "ws-other",
          project: "other",
          cwd: "/Users/dev/project/other",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
      ],
    }),
  );

  state.sessions = [
    makeSession("s-wt-busy", {
      project: "metis",
      cwd: wtCwd,
      branch: "feat/linked",
      isWorktree: true,
      isManagedWorktree: true,
      repoRoot: mainCwd,
      mainRepoRoot: mainCwd,
      status: "running",
    }),
    makeSession("s-other-wt", {
      project: "other",
      cwd: otherWtCwd,
      branch: "feat/unrelated",
      isWorktree: true,
      isManagedWorktree: true,
      repoRoot: "/Users/dev/project/other",
      mainRepoRoot: "/Users/dev/project/other",
      status: "idle",
    }),
  ];
  state.activeSessionId = "s-wt-busy";

  const archivedCalls: string[] = [];
  const deletedWorkspaces: string[] = [];
  const api = {
    sessions: {
      archive: async (req: { sessionId: string }) => {
        archivedCalls.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
    workspaces: {
      delete: async (req: { workspaceId: string }) => {
        deletedWorkspaces.push(req.workspaceId);
        return { ok: true, data: { deleted: true, workspaceId: req.workspaceId } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. Busy linked worktree session blocks main workspace deletion
  const blockedRes = await extra.deleteWorkspace("local", "ws-metis", {
    archiveActiveSessions: true,
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(archivedCalls.length, 0);
  assert.equal(deletedWorkspaces.length, 0);

  // 2. Once idle, linked worktree session is matched and archived while unrelated repo worktree stays active
  state.sessions[0]!.status = "idle";
  const delRes = await extra.deleteWorkspace("local", "ws-metis", {
    archiveActiveSessions: true,
  });
  assert.equal(delRes.ok, true);
  assert.deepEqual(delRes.archivedSessionIds, ["s-wt-busy"]);
  assert.deepEqual(archivedCalls, ["s-wt-busy"]);
  assert.deepEqual(deletedWorkspaces, ["ws-metis"]);
  assert.equal(state.sessions[0]!.archived, true);
  assert.equal(state.sessions[1]!.archived, false);
  assert.equal(state.activeSessionId, "s-other-wt");
});

test("Mock deleteWorkspace matches and archives idle linked worktree sessions", async () => {
  const mock = createMockBridge("normal");
  const created = await mock.createWorkspace("local", "~/project/wt-del-repo");
  assert.equal(created.ok, true);
  assert.ok(created.workspaceId);

  const draft = await mock.createSession("local", created.workspaceId!);
  assert.ok(draft);
  mock.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/delete-main-ws",
  });
  await mock.sendMessage(draft!.id, "worktree task");

  const beforeDel = await mock.getSnapshot();
  const wtSession = beforeDel.sessions.find(
    (s) => s.id === beforeDel.activeSessionId,
  )!;
  assert.equal(wtSession.isWorktree, true);
  assert.equal(wtSession.mainRepoRoot, "~/project/wt-del-repo");
  assert.equal(wtSession.workspaceId, undefined);

  const delRes = await mock.deleteWorkspace("local", created.workspaceId!, {
    archiveActiveSessions: true,
  });
  assert.equal(delRes.ok, true);
  assert.ok(delRes.archivedSessionIds?.includes(wtSession.id));

  const afterDel = await mock.getSnapshot();
  assert.equal(
    afterDel.sessions.find((s) => s.id === wtSession.id)?.archived,
    true,
  );
  assert.notEqual(afterDel.activeSessionId, wtSession.id);
});

test("Electron selectModel rejects archived sessions without backend calls or state mutation", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeProvider = "deepseek";
  state.hosts.push(makeHost());
  state.sessions = [
    makeSession("s-archived", {
      provider: "deepseek",
      model: "deepseek-chat",
      effort: "low",
      archived: true,
      status: "archived",
    }),
    makeSession("acp:s-archived-acp", {
      provider: "acp:claude",
      model: "claude-sonnet",
      effort: "low",
      archived: true,
      status: "archived",
    }),
    makeSession("s-live", {
      provider: "deepseek",
      model: "deepseek-chat",
      effort: "low",
      archived: false,
      status: "idle",
    }),
  ];
  state.activeSessionId = "s-archived";

  let modelSelectCalls = 0;
  let acpConfigCalls = 0;
  let configUpdateCalls = 0;
  const api = {
    models: {
      select: async () => {
        modelSelectCalls += 1;
        return { ok: true, data: {} };
      },
    },
    acp: {
      sessionConfig: async () => {
        acpConfigCalls += 1;
        return { ok: true, data: {} };
      },
    },
    config: {
      update: async () => {
        configUpdateCalls += 1;
        return { ok: true, data: {} };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // Implicit active archived session
  const r1 = await extra.selectModel("local", "openai", "gpt-5", "high");
  assert.equal(r1, false);

  // Explicit archived session
  const r2 = await extra.selectModel(
    "local",
    "openai",
    "gpt-5",
    "high",
    "s-archived",
  );
  assert.equal(r2, false);

  // Explicit archived ACP session
  const r3 = await extra.selectModel(
    "local",
    "acp:claude",
    "claude-opus",
    "high",
    "acp:s-archived-acp",
  );
  assert.equal(r3, false);

  assert.equal(modelSelectCalls, 0);
  assert.equal(acpConfigCalls, 0);
  assert.equal(configUpdateCalls, 0);
  assert.equal(state.activeProvider, "deepseek");
  assert.equal(state.sessions[0]!.model, "deepseek-chat");
  assert.equal(state.sessions[0]!.effort, "low");
  assert.equal(state.sessions[1]!.model, "claude-sonnet");
  assert.equal(state.effortByModel["openai/gpt-5"], undefined);

  // Non-archived session still works
  const r4 = await extra.selectModel(
    "local",
    "openai",
    "gpt-5",
    "high",
    "s-live",
  );
  assert.equal(r4, true);
  assert.equal(modelSelectCalls, 1);
  assert.equal(state.sessions[2]!.model, "gpt-5");
  assert.equal(state.sessions[2]!.effort, "high");
});

test("Mock selectModel rejects archived sessions without mutating state", async () => {
  const mock = createMockBridge("normal");
  const initial = await mock.getSnapshot();
  const target = initial.sessions.find((s) => !s.archived && s.status === "idle")!;
  assert.ok(target);

  const ar = await mock.archiveSession(target.id, { force: true });
  assert.equal(ar.ok, true);

  await mock.selectSession(target.id);
  const before = await mock.getSnapshot();
  const prevProvider = before.activeProvider;
  const archivedBefore = before.sessions.find((s) => s.id === target.id)!;

  // Implicit active archived session
  const r1 = await mock.selectModel(target.hostId, "openai", "gpt-5", "high");
  assert.equal(r1, false);

  // Explicit archived session
  const r2 = await mock.selectModel(
    target.hostId,
    "openai",
    "gpt-5",
    "high",
    target.id,
  );
  assert.equal(r2, false);

  const after = await mock.getSnapshot();
  const archivedAfter = after.sessions.find((s) => s.id === target.id)!;
  assert.equal(after.activeProvider, prevProvider);
  assert.equal(archivedAfter.provider, archivedBefore.provider);
  assert.equal(archivedAfter.model, archivedBefore.model);
  assert.equal(archivedAfter.effort, archivedBefore.effort);
  assert.equal(after.effortByModel["openai/gpt-5"], before.effortByModel["openai/gpt-5"]);
});

test("sendMessage with draftGit existing-worktree reuses worktree without gitWorktreeCreate, preserves main-repo project/mainRepoRoot, omits main workspaceId, and validates worktreePath (Electron DSH/ACP & Mock)", async () => {
  // 1. Electron DSH + ACP
  const state = buildInitialLiveSnapshot();
  const wtPath = "/work/.metis/worktrees/metis/wt-auth";
  const externalWtPath = "/tmp/external-metis-wt";
  state.hosts.push(
    makeHost("local", {
      projects: ["metis"],
      workspaceEntries: [
        {
          id: "ws-metis",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
      ],
    }),
  );
  state.modelCatalogByNode.local = [
    {
      provider: "deepseek",
      id: "deepseek-chat",
      name: "DeepSeek",
      configured: true,
      reasoning: { kind: "none" },
    },
    {
      provider: "acp:claude-code",
      id: "default",
      name: "Claude Code",
      configured: true,
      reasoning: { kind: "none" },
    },
  ];
  state.gitStatusByCwd[workspaceGitKey("local", "/work/metis")] = {
    cwd: "/work/metis",
    pathExists: true,
    isGitRepo: true,
    repoRoot: "/work/metis",
    mainRepoRoot: "/work/metis",
    isWorktree: false,
    branch: "main",
    detached: false,
    refreshedAt: 1000,
  };

  let wtCreateCalls = 0;
  const sessionCreateReqs: Array<Record<string, unknown>> = [];
  const gitRefreshes: Array<{ hostId: string; cwd: string; sessionId?: string }> = [];

  const api = {
    workspaces: {
      gitWorktreeCreate: async () => {
        wtCreateCalls += 1;
        return { ok: true, data: { ok: true, worktreePath: "/unexpected", branch: "x", repoRoot: "/work/metis" } };
      },
    },
    sessions: {
      create: async (req: Record<string, unknown>) => {
        sessionCreateReqs.push(req);
        if (typeof req.provider === "string" && req.provider.startsWith("acp:")) {
          return { ok: true, data: { sessionId: "acp-reused-1" } };
        }
        return { ok: true, data: { sessionId: "s-reused-dsh" } };
      },
    },
    models: {
      select: async () => ({ ok: true, data: {} }),
    },
    chat: {
      send: async () => ({ ok: true, data: {} }),
    },
  };

  const sessionActions = createElectronSessionActions({
    api: api as never,
    state,
    emit: () => {},
    recordError: (_r, fallback) => {
      state.lastError = fallback;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: (_n, ref) => (ref === "metis" || ref === "ws-metis" ? "ws-metis" : undefined),
    resolveWorkspaceInfo: (_n, ref) =>
      ref === "metis" || ref === "ws-metis"
        ? { id: "ws-metis", title: "metis", path: "/work/metis" }
        : undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
    onGitRefresh: (hostId, cwd, sessionId) => {
      gitRefreshes.push({ hostId, cwd, ...(sessionId ? { sessionId } : {}) });
    },
  });

  // Missing worktreePath returns validation error and rolls back draft
  const draft1 = await sessionActions.createSession("local", "metis");
  assert.ok(draft1);
  sessionActions.setDraftGitConfig({
    mode: "existing-worktree",
    worktreePath: "   ",
  });
  const invalidRes = await sessionActions.sendMessage(draft1!.id, "hello");
  assert.deepEqual(invalidRes, { ok: false, error: "请选择有效的 Worktree" });
  assert.equal(wtCreateCalls, 0);
  assert.equal(sessionCreateReqs.length, 0);
  assert.equal(state.draftSession?.id, draft1!.id);
  assert.equal(state.draftSession?.status, "idle");
  assert.equal(state.draftSession?.draftPrefill, "hello");

  // Valid existing-worktree (DSH)
  gitRefreshes.length = 0;
  sessionActions.setDraftGitConfig({
    mode: "existing-worktree",
    worktreePath: wtPath,
    worktreeBranch: "feat/auth",
    isManagedWorktree: true,
  });
  await sessionActions.sendMessage(draft1!.id, "continue auth refactor");
  assert.equal(wtCreateCalls, 0);
  assert.deepEqual(sessionCreateReqs, [
    {
      nodeId: "local",
      cwd: wtPath,
      provider: "deepseek",
      model: "deepseek-chat",
    },
  ]);
  const dshSession = state.sessions.find((s) => s.id === "s-reused-dsh");
  assert.ok(dshSession);
  assert.equal(dshSession?.cwd, wtPath);
  assert.equal(dshSession?.project, "metis");
  assert.equal(dshSession?.branch, "feat/auth");
  assert.equal(dshSession?.isWorktree, true);
  assert.equal(dshSession?.isManagedWorktree, true);
  assert.equal(dshSession?.repoRoot, "/work/metis");
  assert.equal(dshSession?.mainRepoRoot, "/work/metis");
  assert.equal(dshSession?.workspaceId, undefined);
  assert.ok(
    gitRefreshes.some(
      (r) => r.hostId === "local" && r.cwd === wtPath && r.sessionId === "s-reused-dsh",
    ),
  );

  // Valid existing-worktree (ACP, unmanaged external worktree)
  gitRefreshes.length = 0;
  const draftAcp = await sessionActions.createSession("local", "metis", {
    mode: "existing-worktree",
    worktreePath: externalWtPath,
    worktreeBranch: "fix/external",
    isManagedWorktree: false,
  });
  assert.ok(draftAcp);
  state.draftSession!.provider = "acp:claude-code";
  state.draftSession!.model = "default";
  await sessionActions.sendMessage(draftAcp!.id, "inspect external worktree");
  assert.equal(wtCreateCalls, 0);
  assert.deepEqual(sessionCreateReqs.slice(1), [
    {
      nodeId: "local",
      provider: "acp:claude-code",
      cwd: externalWtPath,
      isWorktree: true,
      mainRepoRoot: "/work/metis",
      branch: "fix/external",
    },
  ]);
  const acpSession = state.sessions.find((s) => s.id === "acp-reused-1");
  assert.ok(acpSession);
  assert.equal(acpSession?.cwd, externalWtPath);
  assert.equal(acpSession?.project, "metis");
  assert.equal(acpSession?.branch, "fix/external");
  assert.equal(acpSession?.isWorktree, true);
  assert.equal(acpSession?.isManagedWorktree, false);
  assert.equal(acpSession?.repoRoot, "/work/metis");
  assert.equal(acpSession?.mainRepoRoot, "/work/metis");
  assert.equal(acpSession?.workspaceId, undefined);
  assert.ok(
    gitRefreshes.some(
      (r) =>
        r.hostId === "local" &&
        r.cwd === externalWtPath &&
        r.sessionId === "acp-reused-1",
    ),
  );

  // 2. Mock bridge
  const mock = createMockBridge("normal");
  const beforeMock = await mock.getSnapshot();
  const repoKey = workspaceGitKey("local", "~/project/metis");
  const wtCountBefore = beforeMock.worktreesByRepo[repoKey]?.worktrees.length ?? 0;
  assert.ok(wtCountBefore >= 2);

  const mockDraft = await mock.createSession("local", "metis");
  assert.ok(mockDraft);
  mock.setDraftGitConfig({ mode: "existing-worktree", worktreePath: "" });
  const mockInvalid = await mock.sendMessage(mockDraft!.id, "bad wt");
  assert.deepEqual(mockInvalid, { ok: false, error: "请选择有效的 Worktree" });

  const mockWtPath = "~/project/metis/.worktrees/wt-auth-refactor";
  mock.setDraftGitConfig({
    mode: "existing-worktree",
    worktreePath: mockWtPath,
    worktreeBranch: "metis/wt-auth-refactor",
    isManagedWorktree: true,
  });
  await mock.sendMessage(mockDraft!.id, "reuse existing mock worktree");
  const afterMock = await mock.getSnapshot();
  assert.equal(
    afterMock.worktreesByRepo[repoKey]?.worktrees.length,
    wtCountBefore,
  );
  const reusedMock = afterMock.sessions.find(
    (s) => s.id === afterMock.activeSessionId,
  );
  assert.ok(reusedMock);
  assert.equal(reusedMock?.cwd, mockWtPath);
  assert.equal(reusedMock?.project, "metis");
  assert.equal(reusedMock?.branch, "metis/wt-auth-refactor");
  assert.equal(reusedMock?.isWorktree, true);
  assert.equal(reusedMock?.isManagedWorktree, true);
  assert.equal(reusedMock?.repoRoot, "~/project/metis");
  assert.equal(reusedMock?.mainRepoRoot, "~/project/metis");
  assert.equal(reusedMock?.workspaceId, undefined);
});

test("worktreesByRepo cache updates immediately on worktree create, caches listWorkspaceWorktrees by canonical repoRoot, prunes on removeWorkspaceWorktree, and purges on removeHost (Electron & Mock)", async () => {
  // 1. Electron bridge
  const newWtPath = "/work/.metis/worktrees/metis/feat-cache";
  let worktreesListCalls = 0;
  let serverWorktrees = [
    {
      path: "/work/metis",
      branch: "main",
      headSha: "1111111",
      detached: false,
      isMain: true,
      isManaged: false,
      pathExists: true,
      dirtyCount: 0,
      prunable: false,
    },
  ];
  const nodes = [
    { id: "local", name: "本机", kind: "local-private" as const, status: "connected" },
    { id: "remote-1", name: "远端节点", kind: "direct" as const, status: "connected" },
  ];
  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes,
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    hosts: {
      remove: async ({ nodeId }: { nodeId: string }) => ({
        ok: true,
        data: {
          config: {},
          snapshot: {
            deviceId: "dev-1",
            publicKeyPem: "pk",
            hubConnected: false,
            nodes: nodes.filter((n) => n.id !== nodeId),
          },
        },
      }),
    },
    workspaces: {
      list: async ({ nodeId }: { nodeId: string }) => ({
        ok: true,
        data: {
          items:
            nodeId === "local"
              ? [{ id: "ws-metis", title: "metis", path: "/work/metis", sessionIds: [] }]
              : [{ id: "ws-rem", title: "rem", path: "/srv/rem", sessionIds: [] }],
        },
      }),
      gitStatus: async ({ cwd }: { cwd?: string }) => ({
        ok: true,
        data: {
          cwd: cwd ?? "/work/metis",
          pathExists: true,
          isGitRepo: true,
          repoRoot: "/work/metis",
          mainRepoRoot: "/work/metis",
          isWorktree: cwd === newWtPath,
          branch: cwd === newWtPath ? "feat/cache" : "main",
          detached: false,
          refreshedAt: 1000,
        },
      }),
      gitWorktrees: async ({ nodeId, cwd }: { nodeId?: string; cwd: string }) => {
        worktreesListCalls += 1;
        if (nodeId === "remote-1") {
          return {
            ok: true,
            data: {
              repoRoot: "/srv/rem",
              managedRoot: "/srv/.metis/worktrees/rem",
              worktrees: [
                {
                  path: "/srv/rem",
                  branch: "main",
                  detached: false,
                  isMain: true,
                  isManaged: false,
                  pathExists: true,
                },
              ],
              refreshedAt: 1500,
            },
          };
        }
        assert.ok(cwd.startsWith("/work/metis"));
        return {
          ok: true,
          data: {
            repoRoot: "/work/metis",
            managedRoot: "/work/.metis/worktrees/metis",
            worktrees: serverWorktrees,
            refreshedAt: 2000,
          },
        };
      },
      gitWorktreeCreate: async () => {
        const createdEntry = {
          path: newWtPath,
          branch: "feat/cache",
          headSha: "2222222",
          detached: false,
          isMain: false,
          isManaged: true,
          pathExists: true,
          dirtyCount: 0,
          prunable: false,
        };
        serverWorktrees = [...serverWorktrees, createdEntry];
        return {
          ok: true,
          data: {
            ok: true,
            worktreePath: newWtPath,
            branch: "feat/cache",
            repoRoot: "/work/metis",
            git: {
              cwd: newWtPath,
              pathExists: true,
              isGitRepo: true,
              repoRoot: "/work/metis",
              mainRepoRoot: "/work/metis",
              isWorktree: true,
              branch: "feat/cache",
              detached: false,
              headSha: "2222222",
              dirtyCount: 0,
              refreshedAt: 2100,
            },
          },
        };
      },
      gitWorktreeRemove: async () => {
        serverWorktrees = serverWorktrees.filter((w) => w.path !== newWtPath);
        return {
          ok: true,
          data: {
            ok: true,
            removedPath: newWtPath,
            repoRoot: "/work/metis",
            branch: "feat/cache",
          },
        };
      },
    },
    sessions: {
      list: async () => ({ ok: true, data: { sessions: [] } }),
      create: async () => ({ ok: true, data: { sessionId: "s-wt-cache-1" } }),
      archive: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async () => ({ ok: true, data: { records: [] } }),
      send: async () => ({ ok: true, data: {} }),
    },
    models: {
      list: async () => ({
        ok: true,
        data: {
          routableProviders: ["deepseek"],
          groups: [
            {
              id: "deepseek",
              name: "DeepSeek",
              models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
            },
          ],
        },
      }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    settings: { describe: async () => ({ ok: true, data: [] }) },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    acp: {
      enginesList: async () => ({ ok: true, data: { engines: [] } }),
      sessionsList: async () => ({ ok: true, data: { sessions: [] } }),
    },
    stream: { onBatch: () => () => {} },
  };

  const bridge = createElectronBridge(api as never);
  await bridge.refreshLiveState();

  const emittedSnapshots: DesktopSnapshot[] = [];
  const unsub = bridge.subscribe((s) => emittedSnapshots.push(s));

  // listWorkspaceWorktrees canonicalizes trailing slash to repoRoot key and emits
  const listed = await bridge.listWorkspaceWorktrees("local", "/work/metis/");
  assert.ok(listed);
  const localRepoKey = workspaceGitKey("local", "/work/metis");
  const snapAfterList = await bridge.getSnapshot();
  assert.equal(snapAfterList.worktreesByRepo[localRepoKey]?.repoRoot, "/work/metis");
  assert.equal(snapAfterList.worktreesByRepo[localRepoKey]?.worktrees.length, 1);
  assert.ok(emittedSnapshots.length >= 1);

  // Also cache remote-1 worktrees so we can test removeHost cleanup
  await bridge.listWorkspaceWorktrees("remote-1", "/srv/rem");
  const remoteRepoKey = workspaceGitKey("remote-1", "/srv/rem");
  assert.ok((await bridge.getSnapshot()).worktreesByRepo[remoteRepoKey]);

  // sendMessage in mode === "worktree" immediately populates snapshot.worktreesByRepo
  const draft = await bridge.createSession("local", "metis");
  assert.ok(draft);
  bridge.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/cache",
  });
  const listCallsBeforeSend = worktreesListCalls;
  await bridge.sendMessage(draft!.id, "create cached worktree");
  const snapAfterCreate = await bridge.getSnapshot();
  assert.ok(
    snapAfterCreate.worktreesByRepo[localRepoKey]?.worktrees.some(
      (w) => w.path === newWtPath && w.branch === "feat/cache" && w.isManaged,
    ),
  );
  assert.ok(worktreesListCalls > listCallsBeforeSend);

  // If a draft references the soon-to-be-removed worktree in existing-worktree mode,
  // removeWorkspaceWorktree prunes worktreesByRepo AND resets draftGit back to local
  await bridge.createSession("local", "metis", {
    mode: "existing-worktree",
    worktreePath: newWtPath,
    worktreeBranch: "feat/cache",
    isManagedWorktree: true,
  });
  // Make the created session idle so removeWorkspaceWorktree isn't blocked by SESSION_ACTIVE
  await bridge.stopSession("s-wt-cache-1");
  const rmRes = await bridge.removeWorkspaceWorktree("local", newWtPath, {
    cwd: "/work/metis",
    archiveSessions: true,
  });
  assert.equal(rmRes.ok, true);
  const snapAfterRemove = await bridge.getSnapshot();
  assert.equal(
    snapAfterRemove.worktreesByRepo[localRepoKey]?.worktrees.some(
      (w) => w.path === newWtPath,
    ),
    false,
  );
  assert.deepEqual(snapAfterRemove.draftSession?.draftGit, { mode: "local" });

  // removeHost purges entries for removed host only
  await bridge.removeHost("remote-1");
  const snapAfterHostRemove = await bridge.getSnapshot();
  assert.equal(snapAfterHostRemove.worktreesByRepo[remoteRepoKey], undefined);
  assert.ok(snapAfterHostRemove.worktreesByRepo[localRepoKey]);
  unsub();

  // 2. Mock bridge: create -> cached immediately, remove -> pruned, removeHost -> purged
  const mock = createMockBridge("normal");
  const mockRepoKey = workspaceGitKey("local", "~/project/metis");
  const mockRemoteKey = workspaceGitKey("nix-home", "/srv/metis");
  const mockInit = await mock.getSnapshot();
  assert.ok(
    mockInit.worktreesByRepo[mockRepoKey]?.worktrees.some(
      (w) => !w.isMain && w.isManaged,
    ),
  );
  assert.ok(mockInit.worktreesByRepo[mockRemoteKey]);

  const mockDraft = await mock.createSession("local", "metis");
  assert.ok(mockDraft);
  mock.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/mock-cache",
  });
  await mock.sendMessage(mockDraft!.id, "mock cache worktree");
  const mockAfterCreate = await mock.getSnapshot();
  const createdMockWt = mockAfterCreate.sessions.find(
    (s) => s.id === mockAfterCreate.activeSessionId,
  )!;
  assert.ok(
    mockAfterCreate.worktreesByRepo[mockRepoKey]?.worktrees.some(
      (w) => w.path === createdMockWt.cwd && w.branch === "feat/mock-cache",
    ),
  );

  const mockRm = await mock.removeWorkspaceWorktree("local", createdMockWt.cwd, {
    cwd: "~/project/metis",
    archiveSessions: true,
  });
  assert.equal(mockRm.ok, true);
  const mockAfterRm = await mock.getSnapshot();
  assert.equal(
    mockAfterRm.worktreesByRepo[mockRepoKey]?.worktrees.some(
      (w) => w.path === createdMockWt.cwd,
    ),
    false,
  );

  await mock.removeHost("nix-home");
  const mockAfterRemoveHost = await mock.getSnapshot();
  assert.equal(mockAfterRemoveHost.worktreesByRepo[mockRemoteKey], undefined);
  assert.ok(mockAfterRemoveHost.worktreesByRepo[mockRepoKey]);
});

test("createSession(hostId, project, initialDraftGit) initializes draft in existing-worktree mode with dual L1 git refresh, and switching draft workspace resets draftGit back to local (Electron & Mock)", async () => {
  // 1. Electron
  const state = buildInitialLiveSnapshot();
  state.hosts.push(
    makeHost("local", {
      projects: ["metis", "other"],
      workspaceEntries: [
        {
          id: "ws-metis",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
        {
          id: "ws-other",
          project: "other",
          cwd: "/work/other",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "dev",
        },
      ],
    }),
  );
  const gitRefreshes: Array<{ hostId: string; cwd: string }> = [];
  const sessionActions = createElectronSessionActions({
    api: {} as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: (_n, ref) => (ref === "other" ? "ws-other" : "ws-metis"),
    resolveWorkspaceInfo: (_n, ref) =>
      ref === "other" || ref === "ws-other"
        ? { id: "ws-other", title: "other", path: "/work/other" }
        : { id: "ws-metis", title: "metis", path: "/work/metis" },
    followActive: async () => {},
    hydrateAndSync: async () => {},
    onGitRefresh: (hostId, cwd) => {
      gitRefreshes.push({ hostId, cwd });
    },
  });

  const wtPath = "/work/.metis/worktrees/metis/wt-a";
  const draft = await sessionActions.createSession("local", "metis", {
    mode: "existing-worktree",
    worktreePath: `  ${wtPath}  `,
    worktreeBranch: "  feat/a  ",
    isManagedWorktree: true,
  });
  assert.ok(draft);
  assert.equal(draft?.cwd, "/work/metis");
  assert.equal(draft?.project, "metis");
  assert.deepEqual(draft?.draftGit, {
    mode: "existing-worktree",
    worktreePath: wtPath,
    worktreeBranch: "feat/a",
    isManagedWorktree: true,
  });
  assert.deepEqual(gitRefreshes, [
    { hostId: "local", cwd: "/work/metis" },
    { hostId: "local", cwd: wtPath },
  ]);

  // Switching draft workspace resets draftGit back to { mode: "local" }
  const switched = await sessionActions.createSession("local", "other");
  assert.ok(switched);
  assert.equal(switched?.cwd, "/work/other");
  assert.equal(switched?.project, "other");
  assert.deepEqual(switched?.draftGit, { mode: "local" });
  assert.deepEqual(state.draftSession?.draftGit, { mode: "local" });

  // 2. Mock bridge
  const mock = createMockBridge("normal");
  const mockWtPath = "~/project/metis/.worktrees/wt-clean-docs";
  const mockDraft = await mock.createSession("local", "metis", {
    mode: "existing-worktree",
    worktreePath: mockWtPath,
    worktreeBranch: "metis/wt-clean-docs",
    isManagedWorktree: true,
  });
  assert.ok(mockDraft);
  assert.equal(mockDraft?.cwd, "~/project/metis");
  assert.equal(mockDraft?.mainRepoRoot, "~/project/metis");
  assert.deepEqual(mockDraft?.draftGit, {
    mode: "existing-worktree",
    worktreePath: mockWtPath,
    worktreeBranch: "metis/wt-clean-docs",
    isManagedWorktree: true,
  });

  const mockSwitched = await mock.createSession("local", "metis-mobile");
  assert.ok(mockSwitched);
  assert.equal(mockSwitched?.cwd, "~/project/metis-mobile");
  assert.deepEqual(mockSwitched?.draftGit, { mode: "local" });
});

test("standalone createWorkspaceWorktree supports new branch, existingBranch, error codes, and immediate worktreesByRepo update (Electron & Mock)", async () => {
  // 1. Electron bridge
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    makeHost({
      id: "local",
      status: "online",
      projects: ["metis"],
      workspaceEntries: [
        {
          id: "ws-main",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
      ],
    }),
    makeHost({ id: "offline-host", status: "offline" }),
  ];

  const createReqs: Array<Record<string, unknown>> = [];
  const listReqs: Array<Record<string, unknown>> = [];
  const gitReqs: Array<Record<string, unknown>> = [];
  let emitCount = 0;

  const api = {
    workspaces: {
      gitWorktreeCreate: async (req: {
        nodeId?: string;
        cwd: string;
        baseRef?: string;
        branchName?: string;
        existingBranch?: string;
      }) => {
        createReqs.push(req);
        if (req.existingBranch === "main") {
          return {
            ok: false,
            code: "BRANCH_IN_USE",
            error: '分支 "main" 已在另一个 Worktree 中检出',
          };
        }
        if (req.existingBranch === "missing-branch") {
          return {
            ok: false,
            code: "BRANCH_NOT_FOUND",
            error: '本地分支 "missing-branch" 不存在',
          };
        }
        const branch = req.existingBranch ?? req.branchName ?? "metis/wt-auto";
        const slug = branch.replace(/[^A-Za-z0-9._-]+/g, "-");
        const wtPath = `/work/.metis/worktrees/metis/${slug}`;
        return {
          ok: true,
          data: {
            ok: true,
            worktreePath: wtPath,
            branch,
            baseRef: req.existingBranch ?? req.baseRef ?? "main",
            repoRoot: "/work/metis",
            git: {
              cwd: wtPath,
              pathExists: true,
              isGitRepo: true,
              repoRoot: "/work/metis",
              mainRepoRoot: "/work/metis",
              isWorktree: true,
              branch,
              detached: false,
              headSha: "abc1234",
              dirtyCount: 0,
              refreshedAt: 1000,
            },
          },
        };
      },
      gitWorktrees: async (req: {
        nodeId?: string;
        cwd: string;
        includeStatus?: boolean;
        refresh?: boolean;
      }) => {
        listReqs.push(req);
        return {
          ok: true,
          data: {
            repoRoot: "/work/metis",
            managedRoot: "/work/.metis/worktrees/metis",
            worktrees: [
              {
                path: "/work/metis",
                branch: "main",
                detached: false,
                isMain: true,
                isManaged: false,
                pathExists: true,
                dirtyCount: 0,
              },
            ],
            refreshedAt: 1001,
          },
        };
      },
      gitStatus: async (req: Record<string, unknown>) => {
        gitReqs.push(req);
        return {
          ok: true,
          data: {
            cwd: "/work/metis",
            pathExists: true,
            isGitRepo: true,
            repoRoot: "/work/metis",
            mainRepoRoot: "/work/metis",
            isWorktree: false,
            branch: "main",
            detached: false,
            branches: [
              { name: "main", current: true, headSha: "1111111" },
              { name: "feat/standalone", current: false, headSha: "abc1234" },
            ],
            refreshedAt: 1002,
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {
      emitCount += 1;
    },
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
    now: () => 2000,
  });

  // Validation guards: offline host, empty cwd, invalid branch name, both branchName & existingBranch
  const offlineRes = await extra.createWorkspaceWorktree("offline-host", "/work/metis", {
    branchName: "feat/x",
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.code, "NODE_OFFLINE");

  const emptyCwdRes = await extra.createWorkspaceWorktree("local", "   ");
  assert.equal(emptyCwdRes.ok, false);
  assert.equal(emptyCwdRes.code, "INVALID_REQUEST");

  const badBranchRes = await extra.createWorkspaceWorktree("local", "/work/metis", {
    branchName: "bad..branch",
  });
  assert.equal(badBranchRes.ok, false);
  assert.equal(badBranchRes.code, "INVALID_BRANCH_NAME");
  assert.equal(createReqs.length, 0);

  // Create with new branch -> immediate cache update + emit + background list/git refresh
  const createdNew = await extra.createWorkspaceWorktree("local", "/work/metis", {
    baseRef: "main",
    branchName: "feat/standalone",
  });
  assert.equal(createdNew.ok, true);
  assert.equal(createdNew.worktreePath, "/work/.metis/worktrees/metis/feat-standalone");
  assert.equal(createdNew.branch, "feat/standalone");
  assert.equal(createdNew.baseRef, "main");
  assert.equal(createdNew.repoRoot, "/work/metis");
  assert.ok(emitCount >= 1);

  const repoKey = workspaceGitKey("local", "/work/metis");
  assert.ok(
    state.worktreesByRepo[repoKey]?.worktrees.some(
      (w) =>
        w.path === "/work/.metis/worktrees/metis/feat-standalone" &&
        w.branch === "feat/standalone" &&
        w.isManaged === true,
    ),
  );
  assert.equal(
    state.gitStatusByCwd[
      workspaceGitKey("local", "/work/.metis/worktrees/metis/feat-standalone")
    ]?.branch,
    "feat/standalone",
  );

  // Allow background listWorkspaceWorktrees + refreshWorkspaceGit to flush
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(
    listReqs.some(
      (r) =>
        r.cwd === "/work/metis" &&
        r.includeStatus === true &&
        r.refresh === true,
    ),
  );
  assert.ok(
    gitReqs.some(
      (r) =>
        r.cwd === "/work/metis" &&
        r.mode === "full" &&
        r.includeBranches === true,
    ),
  );

  // Create with existingBranch: BRANCH_IN_USE & BRANCH_NOT_FOUND mapped cleanly
  const inUseRes = await extra.createWorkspaceWorktree("local", "/work/metis", {
    existingBranch: "main",
  });
  assert.equal(inUseRes.ok, false);
  assert.equal(inUseRes.code, "BRANCH_IN_USE");
  assert.ok(inUseRes.error?.includes("main"));

  const notFoundRes = await extra.createWorkspaceWorktree("local", "/work/metis", {
    existingBranch: "missing-branch",
  });
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.code, "BRANCH_NOT_FOUND");

  // Create with valid existingBranch succeeds
  const createdExisting = await extra.createWorkspaceWorktree("local", "/work/metis", {
    existingBranch: "fix/existing-ok",
  });
  assert.equal(createdExisting.ok, true);
  assert.equal(createdExisting.branch, "fix/existing-ok");
  assert.equal(
    createReqs[createReqs.length - 1]?.existingBranch,
    "fix/existing-ok",
  );

  // 2. Mock bridge
  const mock = createMockBridge("normal");
  assert.ok(mock.createWorkspaceWorktree);
  const mockRepoKey = workspaceGitKey("local", "~/project/metis");

  // New branch succeeds with clean slug & updates snapshot.worktreesByRepo and main branches
  const mockNew = await mock.createWorkspaceWorktree!("local", "~/project/metis", {
    baseRef: "main",
    branchName: "feat/wave2-bridge",
  });
  assert.equal(mockNew.ok, true);
  assert.equal(mockNew.worktreePath, "~/project/metis/.worktrees/feat-wave2-bridge");
  assert.equal(mockNew.branch, "feat/wave2-bridge");
  assert.equal(mockNew.repoRoot, "~/project/metis");

  const snapAfterMockNew = await mock.getSnapshot();
  assert.ok(
    snapAfterMockNew.worktreesByRepo[mockRepoKey]?.worktrees.some(
      (w) => w.path === mockNew.worktreePath && w.branch === "feat/wave2-bridge" && w.isManaged,
    ),
  );
  assert.ok(
    snapAfterMockNew.gitStatusByCwd[mockRepoKey]?.branches?.some(
      (b) => b.name === "feat/wave2-bridge",
    ),
  );

  // Existing branch already checked out by main -> BRANCH_IN_USE
  const mockInUseMain = await mock.createWorkspaceWorktree!("local", "~/project/metis", {
    existingBranch: "feat/desktop-native-v2",
  });
  assert.equal(mockInUseMain.ok, false);
  assert.equal(mockInUseMain.code, "BRANCH_IN_USE");

  // Existing branch already checked out by external worktree -> BRANCH_IN_USE
  const mockInUseExt = await mock.createWorkspaceWorktree!("local", "~/project/metis", {
    existingBranch: "hotfix/ext-nav",
  });
  assert.equal(mockInUseExt.ok, false);
  assert.equal(mockInUseExt.code, "BRANCH_IN_USE");

  // Non-existent local branch -> BRANCH_NOT_FOUND
  const mockMissing = await mock.createWorkspaceWorktree!("local", "~/project/metis", {
    existingBranch: "does/not-exist",
  });
  assert.equal(mockMissing.ok, false);
  assert.equal(mockMissing.code, "BRANCH_NOT_FOUND");

  // Unchecked-out existing local branch ("fix/sidebar-scroll") -> succeeds
  const mockExistingOk = await mock.createWorkspaceWorktree!("local", "~/project/metis", {
    existingBranch: "fix/sidebar-scroll",
  });
  assert.equal(mockExistingOk.ok, true);
  assert.equal(mockExistingOk.branch, "fix/sidebar-scroll");
  assert.equal(mockExistingOk.worktreePath, "~/project/metis/.worktrees/fix-sidebar-scroll");

  // Calling again on the same existingBranch -> now BRANCH_IN_USE
  const mockExistingAgain = await mock.createWorkspaceWorktree!("local", "~/project/metis", {
    existingBranch: "fix/sidebar-scroll",
  });
  assert.equal(mockExistingAgain.ok, false);
  assert.equal(mockExistingAgain.code, "BRANCH_IN_USE");
});

test("listWorkspaceWorktrees with includeStatus: false preserves cached dirtyCount while updating structure and tagging external worktrees (Electron & Mock)", async () => {
  // 1. Electron bridge
  const state = buildInitialLiveSnapshot();
  const extPath = "/work/metis-ext-hotfix";
  state.hosts = [
    makeHost({
      id: "local",
      status: "online",
      projects: ["metis", "metis-ext-hotfix"],
      workspaceEntries: [
        {
          id: "ws-main",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
        {
          id: "ws-ext",
          project: "metis-ext-hotfix",
          cwd: extPath,
          pathExists: true,
          isGitRepo: true,
        },
      ],
    }),
  ];
  state.sessions = [
    makeSession("s-ext", {
      hostId: "local",
      project: "metis-ext-hotfix",
      cwd: extPath,
      branch: "hotfix/old",
    }),
  ];

  const listReqs: Array<{
    nodeId?: string;
    cwd: string;
    includeStatus?: boolean;
    refresh?: boolean;
  }> = [];

  let extBranch = "hotfix/old";
  const api = {
    workspaces: {
      gitWorktrees: async (req: {
        nodeId?: string;
        cwd: string;
        includeStatus?: boolean;
        refresh?: boolean;
      }) => {
        listReqs.push(req);
        const includeStatus = req.includeStatus !== false;
        return {
          ok: true,
          data: {
            repoRoot: "/work/metis",
            managedRoot: "/work/.metis/worktrees/metis",
            worktrees: [
              {
                path: "/work/metis",
                branch: "main",
                detached: false,
                isMain: true,
                isManaged: false,
                pathExists: true,
                ...(includeStatus ? { dirtyCount: 1 } : {}),
              },
              {
                path: "/work/.metis/worktrees/metis/wt-a",
                branch: "feat/a",
                detached: false,
                isMain: false,
                isManaged: true,
                pathExists: true,
                ...(includeStatus ? { dirtyCount: 4 } : {}),
              },
              {
                path: extPath,
                branch: extBranch,
                detached: false,
                isMain: false,
                isManaged: false,
                pathExists: true,
                ...(includeStatus ? { dirtyCount: 2 } : {}),
              },
            ],
            refreshedAt: includeStatus ? 1000 : 2000,
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // Full fetch populates dirtyCount for managed + external worktrees
  const full = await extra.listWorkspaceWorktrees("local", "/work/metis", {
    includeStatus: true,
    refresh: true,
  });
  assert.ok(full);
  assert.deepEqual(listReqs[0], {
    nodeId: "local",
    cwd: "/work/metis",
    includeStatus: true,
    refresh: true,
  });
  assert.equal(full?.worktrees.find((w) => w.path === extPath)?.dirtyCount, 2);

  // External workspace entry and session are reconciled to mainRepoRoot with isManagedWorktree: false
  const extWs = state.hosts[0]!.workspaceEntries?.find((e) => e.id === "ws-ext");
  assert.equal(extWs?.isWorktree, true);
  assert.equal(extWs?.mainRepoRoot, "/work/metis");
  assert.equal(extWs?.isManagedWorktree, false);
  assert.equal(state.sessions[0]!.isWorktree, true);
  assert.equal(state.sessions[0]!.mainRepoRoot, "/work/metis");
  assert.equal(state.sessions[0]!.isManagedWorktree, false);
  assert.equal(state.sessions[0]!.project, "metis");

  // Subsequent fast fetch (includeStatus: false) omits dirtyCount on wire, updates branch,
  // and preserves cached numeric dirtyCount from state.worktreesByRepo!
  extBranch = "hotfix/renamed";
  const fast = await extra.listWorkspaceWorktrees("local", "/work/metis", {
    includeStatus: false,
  });
  assert.ok(fast);
  assert.deepEqual(listReqs[1], {
    nodeId: "local",
    cwd: "/work/metis",
    includeStatus: false,
  });
  const repoKey = workspaceGitKey("local", "/work/metis");
  const cachedExt = state.worktreesByRepo[repoKey]?.worktrees.find(
    (w) => w.path === extPath,
  );
  const cachedManaged = state.worktreesByRepo[repoKey]?.worktrees.find(
    (w) => w.path === "/work/.metis/worktrees/metis/wt-a",
  );
  assert.equal(cachedExt?.branch, "hotfix/renamed");
  assert.equal(cachedExt?.dirtyCount, 2);
  assert.equal(cachedManaged?.dirtyCount, 4);

  // 2. Mock bridge: fast mode preserves cached dirtyCount from initial snapshot
  const mock = createMockBridge("normal");
  const mockFast = await mock.listWorkspaceWorktrees("local", "~/project/metis", {
    includeStatus: false,
  });
  assert.ok(mockFast);
  const mockExt = mockFast?.worktrees.find((w) => w.path === "~/project/metis-hotfix");
  assert.equal(mockExt?.isManaged, false);
  assert.equal(mockExt?.dirtyCount, 1);
  const mockManaged = mockFast?.worktrees.find(
    (w) => w.path === "~/project/metis/.worktrees/wt-auth-refactor",
  );
  assert.equal(mockManaged?.dirtyCount, 2);
});

test("removeWorkspaceWorktree guards external worktrees unless allowExternal: true, cleans stale workspace/session, and always rejects main repo (Electron & Mock)", async () => {
  // 1. Electron bridge
  const state = buildInitialLiveSnapshot();
  const extPath = "/work/metis-ext-hotfix";
  state.hosts = [
    makeHost({
      id: "local",
      status: "online",
      projects: ["metis", "metis-ext-hotfix"],
      workspaceEntries: [
        {
          id: "ws-main",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
        {
          id: "ws-ext",
          project: "metis-ext-hotfix",
          cwd: extPath,
          pathExists: true,
          isGitRepo: true,
          isWorktree: true,
          mainRepoRoot: "/work/metis",
          isManagedWorktree: false,
          branch: "hotfix/ext",
        },
      ],
    }),
  ];
  state.sessions = [
    makeSession("s-ext-idle", {
      hostId: "local",
      project: "metis",
      cwd: extPath,
      branch: "hotfix/ext",
      isWorktree: true,
      isManagedWorktree: false,
      mainRepoRoot: "/work/metis",
      status: "idle",
    }),
    makeSession("s-main", {
      hostId: "local",
      project: "metis",
      cwd: "/work/metis",
      branch: "main",
      status: "idle",
    }),
  ];
  state.activeSessionId = "s-ext-idle";
  (state.worktreesByRepo as Record<string, unknown>)[
    workspaceGitKey("local", "/work/metis")
  ] = {
    repoRoot: "/work/metis",
    managedRoot: "/work/.metis/worktrees/metis",
    worktrees: [
      {
        path: "/work/metis",
        branch: "main",
        detached: false,
        isMain: true,
        isManaged: false,
        pathExists: true,
      },
      {
        path: extPath,
        branch: "hotfix/ext",
        detached: false,
        isMain: false,
        isManaged: false,
        pathExists: true,
        dirtyCount: 0,
      },
    ],
    refreshedAt: 1000,
  };

  const removeReqs: Array<Record<string, unknown>> = [];
  const deletedWsIds: string[] = [];
  const api = {
    workspaces: {
      gitWorktreeRemove: async (req: {
        worktreePath: string;
        allowExternal?: boolean;
      }) => {
        removeReqs.push(req);
        if (req.worktreePath === "/work/metis") {
          return {
            ok: false,
            code: "MAIN_WORKTREE_FORBIDDEN",
            error: "不允许移除主仓库目录",
          };
        }
        if (req.worktreePath === extPath && !req.allowExternal) {
          return {
            ok: false,
            code: "UNMANAGED_WORKTREE",
            error: "仅允许清理 Metis 托管目录内的 Worktree，外部 Worktree 需显式确认",
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            removedPath: req.worktreePath,
            repoRoot: "/work/metis",
            branch: "hotfix/ext",
          },
        };
      },
      delete: async (req: { workspaceId: string }) => {
        deletedWsIds.push(req.workspaceId);
        return { ok: true, data: { deleted: true, workspaceId: req.workspaceId } };
      },
      gitStatus: async () => ({
        ok: true,
        data: {
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          repoRoot: "/work/metis",
          isWorktree: false,
          branch: "main",
          detached: false,
          refreshedAt: 2000,
        },
      }),
    },
    sessions: {
      archive: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // Main repo rejected even with allowExternal: true
  const mainBlocked = await extra.removeWorkspaceWorktree("local", "/work/metis", {
    allowExternal: true,
  });
  assert.equal(mainBlocked.ok, false);
  assert.equal(mainBlocked.code, "MAIN_WORKTREE_FORBIDDEN");

  // External worktree blocked when allowExternal is omitted/false
  const extBlocked = await extra.removeWorkspaceWorktree("local", extPath, {
    cwd: "/work/metis",
  });
  assert.equal(extBlocked.ok, false);
  assert.equal(extBlocked.code, "UNMANAGED_WORKTREE");
  assert.equal(removeReqs[1]?.allowExternal, false);

  // External worktree succeeds with allowExternal: true -> prunes cache, deletes stale workspace, reconciles activeSessionId
  const extOk = await extra.removeWorkspaceWorktree("local", extPath, {
    cwd: "/work/metis",
    allowExternal: true,
    archiveSessions: true,
  });
  assert.equal(extOk.ok, true);
  assert.equal(removeReqs[2]?.allowExternal, true);
  assert.deepEqual(extOk.archivedSessionIds, ["s-ext-idle"]);
  assert.equal(state.activeSessionId, "s-main");
  assert.deepEqual(deletedWsIds, ["ws-ext"]);
  assert.equal(
    state.worktreesByRepo[workspaceGitKey("local", "/work/metis")]?.worktrees.some(
      (w) => w.path === extPath,
    ),
    false,
  );

  // 2. Mock bridge
  const mock = createMockBridge("normal");
  const mockExtPath = "~/project/metis-hotfix";
  const mockRepoKey = workspaceGitKey("local", "~/project/metis");

  // Main repo always rejected with MAIN_WORKTREE_FORBIDDEN even with allowExternal: true
  const mockMain = await mock.removeWorkspaceWorktree("local", "~/project/metis", {
    allowExternal: true,
    force: true,
  });
  assert.equal(mockMain.ok, false);
  assert.equal(mockMain.code, "MAIN_WORKTREE_FORBIDDEN");

  // External worktree blocked without allowExternal
  const mockExtBlocked = await mock.removeWorkspaceWorktree("local", mockExtPath, {
    cwd: "~/project/metis",
    force: true,
  });
  assert.equal(mockExtBlocked.ok, false);
  assert.equal(mockExtBlocked.code, "UNMANAGED_WORKTREE");

  // External worktree with dirtyCount: 1 requires force even when allowExternal: true
  const mockExtDirty = await mock.removeWorkspaceWorktree("local", mockExtPath, {
    cwd: "~/project/metis",
    allowExternal: true,
  });
  assert.equal(mockExtDirty.ok, false);
  assert.equal(mockExtDirty.code, "DIRTY_WORKTREE");
  assert.equal(mockExtDirty.dirtyCount, 1);

  // External worktree succeeds with allowExternal: true + force: true
  const mockExtOk = await mock.removeWorkspaceWorktree("local", mockExtPath, {
    cwd: "~/project/metis",
    allowExternal: true,
    force: true,
  });
  assert.equal(mockExtOk.ok, true);
  assert.equal(mockExtOk.removedPath, mockExtPath);
  const snapAfterMockRm = await mock.getSnapshot();
  assert.equal(
    snapAfterMockRm.worktreesByRepo[mockRepoKey]?.worktrees.some(
      (w) => w.path === mockExtPath,
    ),
    false,
  );
});

test("createWorkspace auto-consolidates linked external worktree paths to mainRepoRoot and triggers listWorkspaceWorktrees (Electron & Mock)", async () => {
  // 1. Electron bridge
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    makeHost({
      id: "local",
      status: "online",
      projects: ["metis"],
      workspaceEntries: [
        {
          id: "ws-main",
          project: "metis",
          cwd: "/work/metis",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
      ],
    }),
  ];

  const createCalls: Array<{ nodeId: string; path?: string }> = [];
  const listCalls: Array<{
    nodeId?: string;
    cwd: string;
    includeStatus?: boolean;
  }> = [];

  const api = {
    workspaces: {
      gitStatus: async (req: { cwd?: string }) => {
        if (req.cwd === "/work/metis-ext") {
          return {
            ok: true,
            data: {
              cwd: "/work/metis-ext",
              pathExists: true,
              isGitRepo: true,
              repoRoot: "/work/metis-ext",
              mainRepoRoot: "/work/metis",
              isWorktree: true,
              branch: "hotfix/ext",
              detached: false,
              refreshedAt: 1000,
            },
          };
        }
        if (req.cwd === "/work/unregistered-ext") {
          return {
            ok: true,
            data: {
              cwd: "/work/unregistered-ext",
              pathExists: true,
              isGitRepo: true,
              repoRoot: "/work/unregistered-ext",
              mainRepoRoot: "/work/other-repo",
              isWorktree: true,
              branch: "feat/other",
              detached: false,
              refreshedAt: 1000,
            },
          };
        }
        // Plain folder
        return {
          ok: true,
          data: {
            cwd: req.cwd ?? "",
            pathExists: true,
            isGitRepo: false,
            isWorktree: false,
            branch: "",
            detached: false,
            refreshedAt: 1000,
          },
        };
      },
      create: async (req: { nodeId: string; path?: string }) => {
        createCalls.push(req);
        const name = pathBaseName(req.path);
        return {
          ok: true,
          data: {
            created: true,
            workspace: {
              workspaceId: `ws-${name}`,
              title: name,
              path: req.path,
            },
          },
        };
      },
      gitWorktrees: async (req: {
        nodeId?: string;
        cwd: string;
        includeStatus?: boolean;
      }) => {
        listCalls.push(req);
        return {
          ok: true,
          data: {
            repoRoot: req.cwd,
            managedRoot: `${req.cwd}/.worktrees`,
            worktrees: [
              {
                path: req.cwd,
                branch: "main",
                detached: false,
                isMain: true,
                isManaged: false,
                pathExists: true,
              },
            ],
            refreshedAt: 1001,
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // Case A: external worktree whose mainRepoRoot is ALREADY registered -> reuses existing workspace without workspaces.create
  const reused = await extra.createWorkspace("local", "/work/metis-ext");
  assert.equal(reused.ok, true);
  assert.equal(reused.workspaceId, "ws-main");
  assert.equal(reused.cwd, "/work/metis");
  assert.equal(reused.project, "metis");
  assert.equal(reused.created, false);
  assert.equal(createCalls.length, 0);

  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(listCalls[0], {
    nodeId: "local",
    cwd: "/work/metis",
    includeStatus: false,
  });

  // Case B: external worktree whose mainRepoRoot is NOT yet registered -> registers mainRepoRoot + triggers listWorkspaceWorktrees
  const registered = await extra.createWorkspace("local", "/work/unregistered-ext");
  assert.equal(registered.ok, true);
  assert.equal(registered.cwd, "/work/other-repo");
  assert.equal(registered.project, "other-repo");
  assert.deepEqual(createCalls[0], { nodeId: "local", path: "/work/other-repo" });

  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(listCalls[1], {
    nodeId: "local",
    cwd: "/work/other-repo",
    includeStatus: false,
  });

  // Case C: plain folder registers as-is without triggering listWorkspaceWorktrees
  const plain = await extra.createWorkspace("local", "/work/notes-folder");
  assert.equal(plain.ok, true);
  assert.equal(plain.cwd, "/work/notes-folder");
  assert.deepEqual(createCalls[1], { nodeId: "local", path: "/work/notes-folder" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(listCalls.length, 2);

  // 2. Mock bridge: adding external worktree path ~/project/metis-hotfix consolidates to existing ~/project/metis
  const mock = createMockBridge("normal");
  const mockReused = await mock.createWorkspace("local", "~/project/metis-hotfix");
  assert.equal(mockReused.ok, true);
  assert.equal(mockReused.cwd, "~/project/metis");
  assert.equal(mockReused.project, "metis");
  assert.equal(mockReused.created, false);
  const mockSnap = await mock.getSnapshot();
  assert.equal(
    mockSnap.hosts
      .find((h) => h.id === "local")
      ?.workspaceEntries?.some((e) => e.cwd === "~/project/metis-hotfix"),
    false,
  );
});

test("discoverHostWorktrees checks unknown paths, populates worktreesByRepo for Git repos, skips plain folders, and deduplicates concurrent calls (Electron & Mock)", async () => {
  // 1. Electron bridge
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    makeHost({
      id: "local",
      status: "online",
      projects: ["metis", "notes", "missing", "ext-wt"],
      workspaceEntries: [
        {
          id: "ws-git",
          project: "metis",
          cwd: "/work/metis",
          // isGitRepo intentionally undefined to trigger checkWorkspacePaths once
        },
        {
          id: "ws-plain",
          project: "notes",
          cwd: "/work/notes",
        },
        {
          id: "ws-missing",
          project: "missing",
          cwd: "/work/missing",
        },
        {
          id: "ws-linked",
          project: "ext-wt",
          cwd: "/work/metis-ext",
          pathExists: true,
          isGitRepo: true,
          isWorktree: true,
          mainRepoRoot: "/work/metis",
        },
      ],
    }),
    makeHost({
      id: "offline-node",
      status: "offline",
      projects: ["off-proj"],
      workspaceEntries: [
        {
          id: "ws-off",
          project: "off-proj",
          cwd: "/srv/off",
          isGitRepo: true,
          pathExists: true,
        },
      ],
    }),
  ];

  let checkPathsCalls = 0;
  const listCalls: Array<{
    nodeId?: string;
    cwd: string;
    includeStatus?: boolean;
  }> = [];

  const api = {
    workspaces: {
      checkPaths: async () => {
        checkPathsCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return {
          ok: true,
          data: {
            results: {
              "/work/metis": {
                exists: true,
                isDirectory: true,
                isGitRepo: true,
                isWorktree: false,
                branch: "main",
              },
              "/work/notes": {
                exists: true,
                isDirectory: true,
                isGitRepo: false,
                isWorktree: false,
                branch: "",
              },
              "/work/missing": {
                exists: false,
                isDirectory: false,
                isGitRepo: false,
                isWorktree: false,
                branch: "",
              },
              "/work/metis-ext": {
                exists: true,
                isDirectory: true,
                isGitRepo: true,
                isWorktree: true,
                branch: "hotfix/1",
              },
            },
          },
        };
      },
      gitWorktrees: async (req: {
        nodeId?: string;
        cwd: string;
        includeStatus?: boolean;
      }) => {
        listCalls.push(req);
        await new Promise((r) => setTimeout(r, 10));
        return {
          ok: true,
          data: {
            repoRoot: req.cwd,
            managedRoot: `${req.cwd}/.worktrees`,
            worktrees: [
              {
                path: req.cwd,
                branch: "main",
                detached: false,
                isMain: true,
                isManaged: false,
                pathExists: true,
              },
              {
                path: "/work/metis-ext",
                branch: "hotfix/1",
                detached: false,
                isMain: false,
                isManaged: false,
                pathExists: true,
              },
            ],
            refreshedAt: 3000,
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // Fire two concurrent discoverHostWorktrees calls -> both checkPaths & gitWorktrees deduplicated
  await Promise.all([
    extra.discoverHostWorktrees(),
    extra.discoverHostWorktrees(["local"]),
  ]);

  assert.equal(checkPathsCalls, 1);
  assert.deepEqual(listCalls, [
    { nodeId: "local", cwd: "/work/metis", includeStatus: false },
  ]);
  const repoKey = workspaceGitKey("local", "/work/metis");
  assert.equal(state.worktreesByRepo[repoKey]?.worktrees.length, 2);
  assert.equal(
    state.worktreesByRepo[workspaceGitKey("local", "/work/notes")],
    undefined,
  );
  assert.equal(
    state.worktreesByRepo[workspaceGitKey("offline-node", "/srv/off")],
    undefined,
  );

  // Calling again now that all isGitRepo flags are known does NOT re-call checkPaths
  await extra.discoverHostWorktrees(["local"]);
  assert.equal(checkPathsCalls, 1);
  assert.equal(listCalls.length, 2);

  // 2. Mock bridge discoverHostWorktrees
  const mock = createMockBridge("normal");
  assert.ok(mock.discoverHostWorktrees);
  await mock.discoverHostWorktrees!(["local"]);
  const mockSnap = await mock.getSnapshot();
  assert.ok(
    mockSnap.worktreesByRepo[workspaceGitKey("local", "~/project/metis")]
      ?.worktrees.length,
  );
  assert.ok(
    mockSnap.worktreesByRepo[workspaceGitKey("local", "~/project/metis-mobile")]
      ?.worktrees.length,
  );
});

test("removeWorkspaceWorktree archives idle ACP (acp-agy-*) session via unified api.sessions.archive before removal, preserves history with cwdExists: false, reconciles activeSessionId, prunes worktreesByRepo, and retries WORKTREE_REMOVE_FAILED", async () => {
  const state = buildInitialLiveSnapshot();
  const wtCwd = "/home/user/.metis/worktrees/metis/feat-agy";
  const wtCwdRetry = "/home/user/.metis/worktrees/metis/feat-agy-lock";
  const repoRoot = "/work/metis";
  const repoKey = workspaceGitKey("local", repoRoot);

  state.hosts.push(
    makeHost({
      projects: ["metis"],
      workspaceEntries: [
        {
          id: "ws-main",
          project: "metis",
          cwd: repoRoot,
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
      ],
    }),
  );

  const acpId = "acp-agy-111";
  const acpRetryId = "acp-agy-222";
  state.sessions.push(
    makeSession(acpId, {
      project: "metis",
      cwd: wtCwd,
      branch: "feat/agy",
      isWorktree: true,
      isManagedWorktree: true,
      repoRoot,
      mainRepoRoot: repoRoot,
      provider: "acp:agy",
      cwdExists: true,
      status: "idle",
    }),
    makeSession(acpRetryId, {
      project: "metis",
      cwd: wtCwdRetry,
      branch: "feat/agy-lock",
      isWorktree: true,
      isManagedWorktree: true,
      repoRoot,
      mainRepoRoot: repoRoot,
      provider: "acp:agy",
      cwdExists: true,
      status: "idle",
    }),
    makeSession("s-main", {
      project: "metis",
      cwd: repoRoot,
      branch: "main",
      status: "idle",
    }),
  );
  state.activeSessionId = acpId;
  state.messagesBySession[acpId] = [
    {
      id: "acp-u-1",
      seq: 1,
      role: "user",
      content: "Keep my transcript",
      timestamp: "10:00",
    },
  ];
  state.pendingApprovalsBySession[acpId] = {
    id: "ap-1",
    sessionId: acpId,
    hostName: "Local",
    cwd: wtCwd,
    toolName: "shell",
    command: "echo hi",
    riskLevel: "write",
    reason: "test",
  };
  state.worktreesByRepo[repoKey] = {
    repoRoot,
    managedRoot: "/home/user/.metis/worktrees/metis",
    worktrees: [
      {
        path: repoRoot,
        branch: "main",
        detached: false,
        isMain: true,
        isManaged: false,
        pathExists: true,
        dirtyCount: 0,
      },
      {
        path: wtCwd,
        branch: "feat/agy",
        detached: false,
        isMain: false,
        isManaged: true,
        pathExists: true,
        dirtyCount: 0,
      },
      {
        path: wtCwdRetry,
        branch: "feat/agy-lock",
        detached: false,
        isMain: false,
        isManaged: true,
        pathExists: true,
      },
    ],
    refreshedAt: 1000,
  };

  const events: string[] = [];
  const stoppedPolls: string[] = [];
  const transitions: Array<{ prev: string | null; next: string | null }> = [];
  let retryAttempts = 0;

  const api = {
    workspaces: {
      gitWorktreeRemove: async (req: { worktreePath: string }) => {
        events.push(`gitWorktreeRemove:${req.worktreePath}`);
        if (req.worktreePath === wtCwdRetry) {
          retryAttempts += 1;
          if (retryAttempts === 1) {
            return {
              ok: false,
              code: "WORKTREE_REMOVE_FAILED",
              error: "Permission denied",
            };
          }
          return {
            ok: true,
            data: {
              ok: true,
              removedPath: wtCwdRetry,
              repoRoot,
              branch: "feat/agy-lock",
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            removedPath: wtCwd,
            repoRoot,
            branch: "feat/agy",
          },
        };
      },
      gitStatus: async () => ({
        ok: true,
        data: {
          cwd: repoRoot,
          pathExists: true,
          isGitRepo: true,
          repoRoot,
          mainRepoRoot: repoRoot,
          isWorktree: false,
          branch: "main",
          detached: false,
          refreshedAt: 2000,
        },
      }),
    },
    sessions: {
      archive: async (req: {
        nodeId?: string;
        sessionId: string;
        force?: boolean;
      }) => {
        events.push(`sessions:archive:${req.nodeId}:${req.sessionId}`);
        return {
          ok: true,
          data: {
            ok: true,
            session: {
              sessionId: req.sessionId,
              archived: true,
              archivedAtMs: 1_700_000_001_000,
            },
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
    acpPoller: {
      startPolling: () => {},
      stopPolling: (sid: string) => {
        stoppedPolls.push(sid);
      },
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
    onActiveSessionTransition: (res) => {
      transitions.push({
        prev: res.previousActiveId,
        next: res.nextActiveSession?.id ?? null,
      });
    },
  });

  // 1. Known clean worktree: ACP session is archived BEFORE gitWorktreeRemove, keeping history with cwdExists: false
  const res1 = await extra.removeWorkspaceWorktree("local", wtCwd, {
    cwd: repoRoot,
    archiveSessions: true,
  });
  assert.equal(res1.ok, true);
  assert.deepEqual(events.slice(0, 2), [
    `sessions:archive:local:${acpId}`,
    `gitWorktreeRemove:${wtCwd}`,
  ]);
  assert.deepEqual(stoppedPolls, [acpId]);
  const archivedAcp1 = state.sessions.find((s) => s.id === acpId);
  assert.ok(archivedAcp1, "ACP session must remain in sessions as archived");
  assert.equal(archivedAcp1.archived, true);
  assert.equal(archivedAcp1.status, "archived");
  assert.equal(archivedAcp1.archivedAtMs, 1_700_000_001_000);
  assert.equal(archivedAcp1.cwdExists, false);
  assert.equal(state.messagesBySession[acpId]?.length, 1);
  assert.equal(state.pendingApprovalsBySession[acpId], undefined);
  assert.equal(state.activeSessionId, acpRetryId);
  assert.deepEqual(transitions, [{ prev: acpId, next: acpRetryId }]);
  assert.equal(
    state.worktreesByRepo[repoKey]?.worktrees.some((w) => w.path === wtCwd),
    false,
  );

  // 2. Unknown dirtyCount + first WORKTREE_REMOVE_FAILED (e.g. Windows directory lock):
  // bridge archives idle ACP session, retries gitWorktreeRemove, marks cwdExists: false, and succeeds cleanly.
  const eventsBeforeRetry = events.length;
  const res2 = await extra.removeWorkspaceWorktree("local", wtCwdRetry, {
    cwd: repoRoot,
    archiveSessions: true,
  });
  assert.equal(res2.ok, true);
  assert.deepEqual(events.slice(eventsBeforeRetry), [
    `gitWorktreeRemove:${wtCwdRetry}`,
    `sessions:archive:local:${acpRetryId}`,
    `gitWorktreeRemove:${wtCwdRetry}`,
  ]);
  const archivedAcp2 = state.sessions.find((s) => s.id === acpRetryId);
  assert.ok(archivedAcp2);
  assert.equal(archivedAcp2.archived, true);
  assert.equal(archivedAcp2.status, "archived");
  assert.equal(archivedAcp2.cwdExists, false);
  assert.equal(state.activeSessionId, "s-main");
  assert.equal(
    state.worktreesByRepo[repoKey]?.worktrees.some(
      (w) => w.path === wtCwdRetry,
    ),
    false,
  );
});

test("archiveSession on an ACP (acp-agy-*) session routes to unified api.sessions.archive, keeps archived session & messages, records lastUndoArchive, and reconciles activeSessionId", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  const acpId = "acp-agy-arch-1";
  state.sessions.push(
    makeSession(acpId, {
      project: "metis",
      cwd: "/work/metis",
      provider: "acp:agy",
      status: "running",
    }),
    makeSession("s-sibling", {
      project: "metis",
      cwd: "/work/metis",
      status: "idle",
    }),
  );
  state.activeSessionId = acpId;
  state.messagesBySession[acpId] = [
    {
      id: "acp-u-arch-1",
      seq: 1,
      role: "user",
      content: "Analyze archive flow",
      timestamp: "11:00",
    },
  ];

  const archiveCalls: Array<{
    nodeId?: string;
    sessionId: string;
    force?: boolean;
  }> = [];
  const stoppedPolls: string[] = [];
  const followed: string[] = [];

  const api = {
    sessions: {
      archive: async (req: {
        nodeId?: string;
        sessionId: string;
        force?: boolean;
      }) => {
        archiveCalls.push(req);
        return {
          ok: true,
          data: {
            ok: true,
            session: {
              sessionId: req.sessionId,
              archived: true,
              archivedAtMs: 1_700_000_005_000,
            },
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async (_nodeId, sid) => {
      followed.push(sid);
    },
    hydrateAndSync: async () => {},
    acpPoller: {
      startPolling: () => {},
      stopPolling: (sid: string) => {
        stoppedPolls.push(sid);
      },
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
  });

  // Busy ACP session without force requires confirmation
  const needConfirm = await actions.archiveSession(acpId);
  assert.deepEqual(needConfirm, { ok: false, requiresConfirm: true });
  assert.equal(archiveCalls.length, 0);

  // Forced archive routes to unified api.sessions.archive, keeps session as archived with messages & undo, reconciles activeSessionId
  const archivedRes = await actions.archiveSession(acpId, { force: true });
  assert.equal(archivedRes.ok, true);
  assert.ok(archivedRes.undoId);
  assert.deepEqual(archiveCalls, [
    { nodeId: "local", sessionId: acpId, force: true, stopActivity: true },
  ]);
  assert.deepEqual(stoppedPolls, [acpId]);
  const archivedSess = state.sessions.find((s) => s.id === acpId);
  assert.ok(archivedSess);
  assert.equal(archivedSess.archived, true);
  assert.equal(archivedSess.status, "archived");
  assert.equal(archivedSess.archivedAtMs, 1_700_000_005_000);
  assert.equal(state.messagesBySession[acpId]?.length, 1);
  assert.equal(state.lastUndoArchive?.sessionId, acpId);
  assert.equal(state.lastUndoArchive?.wasActive, true);
  assert.equal(state.activeSessionId, "s-sibling");
  assert.deepEqual(followed, ["s-sibling"]);
});

test("deleteWorkspace with an idle ACP (acp-agy-*) session archives it cleanly via unified api.sessions.archive, preserves messages, and reconciles activeSessionId", async () => {
  const state = buildInitialLiveSnapshot();
  const mainCwd = "/work/metis";
  state.hosts.push(
    makeHost({
      projects: ["metis", "other"],
      workspaceEntries: [
        {
          id: "ws-metis",
          project: "metis",
          cwd: mainCwd,
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
        {
          id: "ws-other",
          project: "other",
          cwd: "/work/other",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        },
      ],
    }),
  );

  const acpId = "acp-agy-ws-1";
  state.sessions.push(
    makeSession(acpId, {
      workspaceId: "ws-metis",
      project: "metis",
      cwd: mainCwd,
      provider: "acp:agy",
      status: "idle",
    }),
    makeSession("s-dsh-ws-1", {
      workspaceId: "ws-metis",
      project: "metis",
      cwd: mainCwd,
      status: "idle",
    }),
    makeSession("s-other", {
      workspaceId: "ws-other",
      project: "other",
      cwd: "/work/other",
      status: "idle",
    }),
  );
  state.activeSessionId = acpId;
  state.messagesBySession[acpId] = [
    {
      id: "acp-u-ws-1",
      seq: 1,
      role: "user",
      content: "Workspace session message",
      timestamp: "09:15",
    },
  ];

  const archiveCalls: Array<{ nodeId?: string; sessionId: string }> = [];
  const deletedWorkspaces: string[] = [];
  const stoppedPolls: string[] = [];

  const api = {
    sessions: {
      archive: async (req: { nodeId?: string; sessionId: string }) => {
        archiveCalls.push({ nodeId: req.nodeId, sessionId: req.sessionId });
        return {
          ok: true,
          data: {
            ok: true,
            session: {
              sessionId: req.sessionId,
              archived: true,
              archivedAtMs: 1_700_000_009_000,
            },
          },
        };
      },
    },
    workspaces: {
      delete: async (req: { workspaceId: string }) => {
        deletedWorkspaces.push(req.workspaceId);
        return { ok: true, data: { deleted: true, workspaceId: req.workspaceId } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
    acpPoller: {
      startPolling: () => {},
      stopPolling: (sid: string) => {
        stoppedPolls.push(sid);
      },
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
  });

  const delRes = await extra.deleteWorkspace("local", "ws-metis", {
    archiveActiveSessions: true,
  });
  assert.equal(delRes.ok, true);
  assert.deepEqual(archiveCalls, [
    { nodeId: "local", sessionId: acpId },
    { nodeId: "local", sessionId: "s-dsh-ws-1" },
  ]);
  assert.deepEqual(stoppedPolls, [acpId]);
  assert.deepEqual(deletedWorkspaces, ["ws-metis"]);
  const archivedAcp = state.sessions.find((s) => s.id === acpId);
  assert.ok(archivedAcp);
  assert.equal(archivedAcp.archived, true);
  assert.equal(archivedAcp.status, "archived");
  assert.equal(state.messagesBySession[acpId]?.length, 1);
  assert.equal(
    state.sessions.find((s) => s.id === "s-dsh-ws-1")?.archived,
    true,
  );
  assert.equal(state.activeSessionId, "s-other");
});

test("restoreSession on an ACP session handles CWD_MISSING cleanly and restores when cwd exists (Electron & Mock)", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  const missingId = "acp-agy-missing";
  const okId = "acp-agy-ok";
  state.sessions.push(
    makeSession(missingId, {
      project: "metis",
      cwd: "/work/metis/.worktrees/gone",
      provider: "acp:agy",
      archived: true,
      status: "archived",
      archivedAtMs: 1_700_000_000_000,
      cwdExists: true,
    }),
    makeSession(okId, {
      project: "metis",
      cwd: "/work/metis",
      provider: "acp:agy",
      archived: true,
      status: "archived",
      archivedAtMs: 1_700_000_000_000,
      cwdExists: true,
    }),
  );
  state.activeSessionId = null;

  const restoreCalls: Array<{ nodeId?: string; sessionId: string }> = [];
  const followed: string[] = [];
  let emitCount = 0;

  const api = {
    sessions: {
      restore: async (req: { nodeId?: string; sessionId: string }) => {
        restoreCalls.push(req);
        if (req.sessionId === missingId) {
          return {
            ok: false,
            code: "CWD_MISSING",
            error: "该会话所在目录或 Worktree 已不存在，无法恢复",
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            session: {
              sessionId: req.sessionId,
              archived: false,
              cwdExists: true,
            },
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {
      emitCount += 1;
    },
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async (_nodeId, sid) => {
      followed.push(sid);
    },
    hydrateAndSync: async () => {},
  });

  // 1. Missing worktree: returns CWD_MISSING, sets cwdExists: false, keeps archived: true
  const missingRes = await actions.restoreSession(missingId);
  assert.equal(missingRes?.ok, false);
  assert.equal(missingRes?.code, "CWD_MISSING");
  assert.ok(missingRes?.error);
  const stillArchived = state.sessions.find((s) => s.id === missingId);
  assert.equal(stillArchived?.archived, true);
  assert.equal(stillArchived?.status, "archived");
  assert.equal(stillArchived?.cwdExists, false);
  assert.ok(emitCount >= 1);

  // 2. Existing cwd: restores to idle, clears archivedAtMs, activates since activeSessionId was null
  const okRes = await actions.restoreSession(okId);
  assert.deepEqual(okRes, { ok: true });
  const restored = state.sessions.find((s) => s.id === okId);
  assert.equal(restored?.archived, false);
  assert.equal(restored?.status, "idle");
  assert.equal(restored?.archivedAtMs, undefined);
  assert.equal(restored?.cwdExists, true);
  assert.equal(state.activeSessionId, okId);
  assert.deepEqual(followed, [okId]);
  assert.deepEqual(restoreCalls, [
    { nodeId: "local", sessionId: missingId },
    { nodeId: "local", sessionId: okId },
  ]);

  // 3. Mock bridge: rejects CWD_MISSING ACP fixture session, restores valid DSH fixture session
  const mock = createMockBridge("normal");
  const mockMissing = await mock.restoreSession("acp-agy-arch-1");
  assert.equal(mockMissing?.ok, false);
  assert.equal(mockMissing?.code, "CWD_MISSING");
  const mockSnapAfterMissing = await mock.getSnapshot();
  assert.equal(
    mockSnapAfterMissing.sessions.find((s) => s.id === "acp-agy-arch-1")
      ?.archived,
    true,
  );
  const mockRestored = await mock.restoreSession("s-arch-1");
  assert.deepEqual(mockRestored, { ok: true });
  const mockSnapAfterRestore = await mock.getSnapshot();
  assert.equal(
    mockSnapAfterRestore.sessions.find((s) => s.id === "s-arch-1")?.archived,
    false,
  );
});

test("deleteSession supports unified dual-engine 5s undoable soft-delete, undo restoration, flush commit, and immediate delete (Electron & Mock)", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  const acpId = "acp-agy-del-1";
  const dshId = "s-dsh-1";
  state.sessions.push(
    makeSession(acpId, {
      project: "metis",
      cwd: "/work/metis",
      provider: "acp:agy",
      archived: true,
      status: "archived",
    }),
    makeSession(dshId, {
      project: "metis",
      cwd: "/work/metis",
      status: "idle",
    }),
  );
  state.activeSessionId = acpId;
  state.messagesBySession[acpId] = [
    {
      id: "acp-u-del-1",
      seq: 1,
      role: "user",
      content: "Bye",
      timestamp: "12:00",
    },
  ];
  state.lastUndoArchive = {
    undoId: "undo-1",
    sessionId: acpId,
    title: "ACP",
    wasActive: true,
  };

  const deleteCalls: Array<{
    nodeId?: string;
    sessionId: string;
    force?: boolean;
  }> = [];
  const stoppedPolls: string[] = [];

  const api = {
    sessions: {
      delete: async (req: {
        nodeId?: string;
        sessionId: string;
        force?: boolean;
      }) => {
        deleteCalls.push(req);
        return { ok: true, data: { ok: true } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
    deleteUndoWindowMs: 5_000,
    acpPoller: {
      startPolling: () => {},
      stopPolling: (sid: string) => {
        stoppedPolls.push(sid);
      },
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
  });

  // 1. DSH session enters 5s undoable soft-delete (0 backend calls until undo window expires or flushed)
  const dshRes = await actions.deleteSession!(dshId);
  assert.equal(dshRes.ok, true);
  assert.ok(dshRes.undoId);
  assert.equal(deleteCalls.length, 0);
  assert.equal(state.sessions.some((s) => s.id === dshId), false);
  assert.deepEqual(state.pendingDeleteSessionIds, [dshId]);
  assert.equal(state.lastPendingDelete?.sessionId, dshId);

  // Undo restores DSH session cleanly without touching disk
  const undone = await actions.undoDeleteSession(dshRes.undoId);
  assert.equal(undone, true);
  assert.equal(deleteCalls.length, 0);
  assert.equal(state.sessions.some((s) => s.id === dshId), true);
  assert.deepEqual(state.pendingDeleteSessionIds, []);
  assert.equal(state.lastPendingDelete, null);

  // 2. ACP session deleted & flushed commits to backend, cleans state, reconciles activeSessionId
  const acpRes = await actions.deleteSession!(acpId);
  assert.equal(acpRes.ok, true);
  assert.ok(acpRes.undoId);
  assert.equal(state.sessions.some((s) => s.id === acpId), false);
  assert.equal(state.activeSessionId, dshId);
  await actions.flushPendingDeletes();
  assert.deepEqual(deleteCalls, [{ nodeId: "local", sessionId: acpId }]);
  assert.deepEqual(stoppedPolls, [acpId]);
  assert.equal(state.messagesBySession[acpId], undefined);
  assert.equal(state.lastUndoArchive, null);

  // 3. Mock bridge deleteSession supports BOTH DSH and ACP with undo + flush
  const mock = createMockBridge("normal");
  const mockDsh = await mock.deleteSession!("s-arch-1");
  assert.equal(mockDsh.ok, true);
  assert.ok(mockDsh.undoId);
  assert.equal(await mock.undoDeleteSession!(mockDsh.undoId), true);
  const mockAcp = await mock.deleteSession!("acp-agy-arch-1", { immediate: true });
  assert.deepEqual(mockAcp, { ok: true });
  const mockSnap = await mock.getSnapshot();
  assert.equal(
    mockSnap.sessions.some((s) => s.id === "acp-agy-arch-1"),
    false,
  );
  assert.equal(mockSnap.messagesBySession["acp-agy-arch-1"], undefined);
  mock.dispose?.();
});

test("createAcpSessionPoller materializes persisted user message_chunk events, deduplicates against optimistic user bubbles, and keeps archived ACP sessions read-only", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());

  const liveId = "acp-agy-live-1";
  const archivedId = "acp-agy-archived-replay";
  state.sessions.push(
    makeSession(liveId, {
      project: "metis",
      cwd: "/work/metis",
      provider: "acp:agy",
      status: "running",
    }),
    makeSession(archivedId, {
      project: "metis",
      cwd: "/work/metis",
      provider: "acp:agy",
      archived: true,
      status: "archived",
      archivedAtMs: 1_700_000_000_000,
    }),
  );

  // Optimistic local user bubble appended by sendMessage before ACP echo arrives
  state.messagesBySession[liveId] = [
    {
      id: "u-1700000000001",
      seq: 1,
      role: "user",
      content: "  Explain ACP archive flow  ",
      timestamp: "10:00",
      createdAt: 1_700_000_000_001,
    },
  ];

  const api = {
    runtime: {
      sessionEvents: async (req: {
        nodeId: string;
        sessionId: string;
        sinceSeq?: number;
      }) => {
        if (req.sessionId === liveId) {
          return {
            ok: true,
            data: {
              sessionId: liveId,
              engineId: "agy",
              lastSeq: 3,
              truncated: false,
              session: {
                sessionId: liveId,
                state: "idle",
                archived: false,
                pendingPermissions: [],
              },
              events: [
                {
                  seq: 1,
                  timestampMs: 1_700_000_000_050,
                  sessionId: liveId,
                  kind: "user_message",
                  text: "Explain ACP archive flow",
                },
                {
                  seq: 2,
                  timestampMs: 1_700_000_000_100,
                  sessionId: liveId,
                  kind: "assistant_delta",
                  text: "ACP sessions now persist history cleanly.",
                },
                {
                  seq: 3,
                  timestampMs: 1_700_000_000_200,
                  sessionId: liveId,
                  kind: "status",
                  status: "idle",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId: archivedId,
            engineId: "agy",
            lastSeq: 4,
            truncated: false,
            session: {
              sessionId: archivedId,
              state: "closed",
              archived: true,
              pendingPermissions: [],
            },
            events: [
              {
                seq: 1,
                timestampMs: 1_700_000_001_000,
                sessionId: archivedId,
                kind: "user_message",
                text: "First archived prompt",
              },
              {
                seq: 2,
                timestampMs: 1_700_000_001_500,
                sessionId: archivedId,
                kind: "assistant_delta",
                text: "First archived reply",
              },
              {
                seq: 3,
                timestampMs: 1_700_000_002_000,
                sessionId: archivedId,
                kind: "user_message",
                text: "Second archived prompt",
              },
              {
                seq: 4,
                timestampMs: 1_700_000_002_500,
                sessionId: archivedId,
                kind: "assistant_delta",
                text: "Second archived reply",
              },
            ],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
  });

  // 1. Live session: optimistic user bubble is upgraded in-place (deduped), not duplicated
  await poller.pollOnce("local", liveId);
  const liveMsgs = state.messagesBySession[liveId] ?? [];
  assert.equal(liveMsgs.length, 2);
  assert.equal(liveMsgs[0]?.role, "user");
  assert.equal(liveMsgs[0]?.id, `metis-u-${liveId}-1`);
  assert.equal(liveMsgs[0]?.renderKey, "u-1700000000001");
  assert.equal(liveMsgs[1]?.role, "assistant");
  assert.equal(
    liveMsgs[1]?.content,
    "ACP sessions now persist history cleanly.",
  );
  assert.equal(liveMsgs[1]?.streaming, false);

  // 2. Archived session: hydrates both user & assistant turns, finalizes streaming, keeps status: "archived"
  await poller.pollOnce("local", archivedId);
  const archMsgs = state.messagesBySession[archivedId] ?? [];
  assert.equal(archMsgs.length, 4);
  assert.equal(archMsgs[0]?.role, "user");
  assert.equal(archMsgs[0]?.id, `metis-u-${archivedId}-1`);
  assert.equal(archMsgs[0]?.content, "First archived prompt");
  assert.equal(archMsgs[1]?.role, "assistant");
  assert.equal(archMsgs[1]?.content, "First archived reply");
  assert.equal(archMsgs[1]?.streaming, false);
  assert.equal(archMsgs[2]?.role, "user");
  assert.equal(archMsgs[2]?.id, `metis-u-${archivedId}-3`);
  assert.equal(archMsgs[2]?.content, "Second archived prompt");
  assert.equal(archMsgs[3]?.role, "assistant");
  assert.equal(archMsgs[3]?.content, "Second archived reply");
  assert.equal(archMsgs[3]?.streaming, false);
  const archSession = state.sessions.find((s) => s.id === archivedId);
  assert.equal(archSession?.status, "archived");
  assert.equal(archSession?.archived, true);

  poller.dispose();
});

test("normalizeSessions, normalizeAcpSessionSummary, and mock fixtures preserve numeric timestamps, archivedAtMs, cwdExists, and engineLabel", async () => {
  const host = makeHost();
  const wsData = normalizeWorkspaces({
    items: [{ id: "ws-1", title: "metis", path: "/work/metis", sessionIds: ["s-ts-1"] }],
  });
  const dshSessions = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "s-ts-1",
          title: "Numeric TS",
          cwd: "/work/metis",
          updatedAt: 1_700_000_123_456,
        },
      ],
    },
    host,
    wsData,
  );
  assert.equal(dshSessions[0]?.updatedAtMs, 1_700_000_123_456);
  assert.ok(dshSessions[0]?.updatedLabel);

  const acpArchived = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-norm-1",
      driverId: "agy",
      driverName: "Antigravity",
      cwd: "/work/metis/.worktrees/wt-1",
      title: "Archived ACP",
      state: "closed",
      createdAtMs: 1_700_000_000_000,
      lastActivityMs: 1_700_000_200_000,
      archived: true,
      archivedAtMs: 1_700_000_300_000,
      cwdExists: false,
      model: "gemini-2.5-pro",
      thoughtLevel: "high",
      isWorktree: true,
      mainRepoRoot: "/work/metis",
      branch: "feat/acp-norm",
      configOptions: [],
      pendingPermissions: [],
    },
    host,
  );
  assert.ok(acpArchived);
  assert.equal(acpArchived.archived, true);
  assert.equal(acpArchived.status, "archived");
  assert.equal(acpArchived.updatedAtMs, 1_700_000_200_000);
  assert.equal(acpArchived.archivedAtMs, 1_700_000_300_000);
  assert.equal(acpArchived.cwdExists, false);
  assert.equal(acpArchived.engineLabel, "Antigravity");
  assert.equal(acpArchived.model, "gemini-2.5-pro");
  assert.equal(acpArchived.effort, "high");
  assert.equal(acpArchived.branch, "feat/acp-norm");

  // Mock fixture snapshot includes numeric timestamps and both DSH & ACP archived sessions
  const mock = createMockBridge("normal");
  const snap = await mock.getSnapshot();
  assert.ok(snap.sessions.every((s) => typeof s.updatedAtMs === "number"));
  const archivedMock = snap.sessions.filter((s) => s.archived);
  assert.ok(archivedMock.length >= 2);
  assert.ok(archivedMock.some((s) => !s.id.startsWith("acp-") && s.cwdExists !== false));
  assert.ok(archivedMock.some((s) => s.id.startsWith("acp-") && s.cwdExists === false));
});

test("cold DSH session is not hijacked into ACP by global activeProvider in sendMessage or selectModel", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.activeProvider = "acp:agy";
  state.modelCatalogByNode["local"] = [
    {
      id: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
      provider: "acp:agy",
      configured: true,
      reasoning: { kind: "none" },
    },
    {
      id: "deepseek-chat",
      label: "DeepSeek Chat",
      provider: "deepseek",
      configured: true,
      reasoning: { kind: "none" },
    },
  ];
  const dshSession = makeSession("s-cold-dsh", {
    provider: undefined,
    model: undefined,
    status: "idle",
  });
  state.sessions.push(dshSession);
  state.activeSessionId = "s-cold-dsh";

  const dshSendCalls: string[] = [];
  const sessionsCreateCalls: Array<Record<string, unknown>> = [];
  const followCalls: string[] = [];
  const api = {
    chat: {
      send: async (req: { sessionId: string }) => {
        dshSendCalls.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
    sessions: {
      create: async (req: Record<string, unknown>) => {
        sessionsCreateCalls.push(req);
        return { ok: true, data: { sessionId: "acp-agy-hijack" } };
      },
    },
    models: {
      select: async () => ({ ok: true, data: {} }),
    },
    runtime: {
      saveDefaultModel: async (req: {
        defaultModel: { provider: string; model: string } | null;
      }) => ({
        ok: true,
        data: {
          schemaVersion: 1,
          defaultModel: req.defaultModel,
          updatedAtMs: 1_700_000_000_000,
        },
      }),
    },
    config: {
      update: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1a. Saving an ACP global default model in settings updates defaultModelByNode without mutating the cold DSH session
  const defaultOk = await extra.setDefaultModel("local", {
    provider: "acp:agy",
    model: "gemini-2.5-pro",
  });
  assert.equal(defaultOk, true);
  assert.deepEqual(state.defaultModelByNode?.["local"], {
    provider: "acp:agy",
    model: "gemini-2.5-pro",
  });
  assert.equal(dshSession.provider, undefined);

  // 1b. Calling selectModel without an explicit sessionId targets activeSessionId ("s-cold-dsh") and refuses cross-engine hijack
  const implicitMismatch = await extra.selectModel(
    "local",
    "acp:agy",
    "gemini-2.5-pro",
  );
  assert.equal(implicitMismatch, false);
  assert.equal(dshSession.provider, undefined);

  // 2. Explicitly attempting to switch an existing DSH session to ACP is refused cleanly
  const explicitMismatch = await extra.selectModel(
    "local",
    "acp:agy",
    "gemini-2.5-pro",
    undefined,
    "s-cold-dsh",
  );
  assert.equal(explicitMismatch, false);
  assert.equal(dshSession.provider, undefined);

  // 3. Sending a message on the cold DSH session routes to api.chat.send (NOT spawning a new ACP session) and triggers followActive
  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async (_nodeId, sid) => {
      followCalls.push(sid);
    },
    hydrateAndSync: async () => {},
  });

  await sessionActions.sendMessage("s-cold-dsh", "Continue DSH conversation");
  assert.deepEqual(dshSendCalls, ["s-cold-dsh"]);
  assert.deepEqual(sessionsCreateCalls, []);
  assert.equal(dshSession.id, "s-cold-dsh");
  assert.deepEqual(followCalls, ["s-cold-dsh"]);
});

test("archiveSession, restoreSession, and deleteSession cascade across DSH and ACP subagent trees and reconcile active child selection", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  const dshParent = makeSession("s-parent", {
    status: "idle",
    subagentChildren: [{ id: "s-sub-1", name: "research" }],
  });
  const dshChild = makeSession("s-sub-1", {
    origin: "subagent",
    parentSessionId: "s-parent",
    status: "running",
  });
  const dshSibling = makeSession("s-sibling", { status: "idle" });
  const acpParent = makeSession("acp-agy-p1", {
    provider: "acp:agy",
    status: "idle",
    subagentChildren: [{ id: "acp-agy-sub-c1", name: "inspector" }],
  });
  const acpChild = makeSession("acp-agy-sub-c1", {
    origin: "subagent",
    parentSessionId: "acp-agy-p1",
    provider: "acp:agy",
    status: "idle",
  });
  state.sessions.push(dshParent, dshChild, dshSibling, acpParent, acpChild);
  state.activeSessionId = "s-sub-1";

  const dshArchiveCalls: Array<{ sessionId: string; stopActivity?: boolean }> = [];
  const dshRestoreCalls: string[] = [];
  const acpArchiveCalls: string[] = [];
  const acpDeleteCalls: string[] = [];
  const api = {
    sessions: {
      archive: async (req: { sessionId: string; stopActivity?: boolean }) => {
        if (req.sessionId.startsWith("acp-")) {
          acpArchiveCalls.push(req.sessionId);
          return {
            ok: true,
            data: {
              ok: true,
              session: { sessionId: req.sessionId, archived: true, archivedAtMs: 1_700_000_010_000 },
              affectedSessionIds: [req.sessionId, "acp-agy-sub-c1"],
            },
          };
        }
        dshArchiveCalls.push(req);
        return { ok: true, data: {} };
      },
      restore: async (req: { sessionId: string }) => {
        if (req.sessionId.startsWith("acp-")) {
          return {
            ok: true,
            data: {
              ok: true,
              session: { sessionId: req.sessionId, archived: false },
              affectedSessionIds: [req.sessionId, "acp-agy-sub-c1"],
            },
          };
        }
        dshRestoreCalls.push(req.sessionId);
        return { ok: true, data: {} };
      },
      delete: async (req: { sessionId: string }) => {
        acpDeleteCalls.push(req.sessionId);
        return { ok: true, data: { ok: true } };
      },
      unfollow: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  // 1. Archiving idle DSH parent while child subagent is running requires confirmation
  const needConfirm = await actions.archiveSession("s-parent");
  assert.deepEqual(needConfirm, { ok: false, requiresConfirm: true });
  assert.equal(dshArchiveCalls.length, 0);

  // 2. Force-archiving DSH parent archives both parent and child, clears child active selection to sibling, and records wasActive
  const dshArch = await actions.archiveSession("s-parent", { force: true });
  assert.equal(dshArch.ok, true);
  assert.deepEqual(
    dshArchiveCalls.map((c) => [c.sessionId, c.stopActivity]),
    [
      ["s-parent", true],
      ["s-sub-1", true],
    ],
  );
  assert.equal(dshParent.archived, true);
  assert.equal(dshChild.archived, true);
  assert.equal(dshChild.status, "archived");
  assert.equal(state.activeSessionId, "s-sibling");
  assert.equal(state.lastUndoArchive?.wasActive, true);

  // 3. Restoring via child ID restores the highest archived ancestor and all descendants together
  const restored = await actions.restoreSession("s-sub-1");
  assert.equal(restored.ok, true);
  assert.deepEqual(dshRestoreCalls, ["s-parent", "s-sub-1"]);
  assert.equal(dshParent.archived, false);
  assert.equal(dshChild.archived, false);

  // 4. Archiving ACP parent cascades archived=true to child in renderer state; deleting ACP parent removes both
  const acpArch = await actions.archiveSession("acp-agy-p1");
  assert.equal(acpArch.ok, true);
  assert.deepEqual(acpArchiveCalls, ["acp-agy-p1"]);
  assert.equal(acpParent.archived, true);
  assert.equal(acpChild.archived, true);

  const acpDel = await actions.deleteSession("acp-agy-p1", { immediate: true });
  assert.equal(acpDel.ok, true);
  assert.deepEqual(acpDeleteCalls, ["acp-agy-p1"]);
  assert.equal(state.sessions.some((s) => s.id === "acp-agy-p1"), false);
  assert.equal(state.sessions.some((s) => s.id === "acp-agy-sub-c1"), false);
});

test("DSH archive/restore only applies confirmed descendant results and ignores not-found cleanup", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  const parent = makeSession("s-parent", {
    status: "idle",
    subagentChildren: [{ id: "s-sub-ok", name: "ok" }],
  });
  const okChild = makeSession("s-sub-ok", {
    origin: "subagent",
    parentSessionId: "s-parent",
    status: "idle",
  });
  const missingChild = makeSession("s-sub-missing", {
    origin: "subagent",
    parentSessionId: "s-parent",
    status: "idle",
  });
  const failingChild = makeSession("s-sub-fail", {
    origin: "subagent",
    parentSessionId: "s-parent",
    status: "idle",
  });
  state.sessions.push(parent, okChild, missingChild, failingChild);

  const archiveCalls: string[] = [];
  const restoreCalls: string[] = [];
  const api = {
    sessions: {
      archive: async (req: { sessionId: string }) => {
        archiveCalls.push(req.sessionId);
        if (req.sessionId === "s-sub-missing") {
          return { ok: false, code: "SESSION_NOT_FOUND", error: "gone" };
        }
        if (req.sessionId === "s-sub-fail") {
          return { ok: false, code: "IPC_ERROR", error: "boom" };
        }
        return { ok: true, data: {} };
      },
      restore: async (req: { sessionId: string }) => {
        restoreCalls.push(req.sessionId);
        if (req.sessionId === "s-sub-fail") {
          return { ok: false, code: "IPC_ERROR", error: "boom" };
        }
        return { ok: true, data: {} };
      },
      unfollow: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const archived = await actions.archiveSession("s-parent");
  assert.equal(archived.ok, true);
  assert.deepEqual(archiveCalls, [
    "s-parent",
    "s-sub-ok",
    "s-sub-missing",
    "s-sub-fail",
  ]);
  assert.equal(parent.archived, true);
  assert.equal(okChild.archived, true);
  assert.equal(missingChild.archived, true);
  assert.equal(failingChild.archived, false);

  // Simulate the failed child archived separately, then verify a partial restore
  // failure does not mark that child as active in renderer state.
  failingChild.archived = true;
  failingChild.status = "archived";
  const restored = await actions.restoreSession("s-parent");
  assert.equal(restored.ok, true);
  assert.deepEqual(restoreCalls, [
    "s-parent",
    "s-sub-ok",
    "s-sub-missing",
    "s-sub-fail",
  ]);
  assert.equal(parent.archived, false);
  assert.equal(okChild.archived, false);
  assert.equal(missingChild.archived, false);
  assert.equal(failingChild.archived, true);
});
