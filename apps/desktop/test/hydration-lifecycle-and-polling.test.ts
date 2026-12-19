import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  HostStatus,
  SessionItem,
} from "../renderer/bridge/types.ts";
import type {
  ElectronDesktopApi,
  ElectronStreamBatch,
} from "../renderer/bridge/electron-ipc-types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".css") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export default {};",
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(`${specifier}${ext}`, context.parentURL);
        if (existsSync(fileURLToPath(candidate))) {
          return {
            url: pathToFileURL(fileURLToPath(candidate)).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: compiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { mapHostStatus } = await import(
  "../renderer/bridge/electron-ipc-types.ts"
);
const { buildInitialLiveSnapshot, hydrateNodeTier1 } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyElectronStreamBatch } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { MetisBridgeProvider } = await import(
  "../renderer/bridge/context.tsx"
);
const { KeyboardProvider } = await import(
  "../renderer/keyboard/context.tsx"
);
const { GlobalStatusBar } = await import(
  "../renderer/components/GlobalStatusBar.tsx"
);
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { Sidebar } = await import("../renderer/components/Sidebar.tsx");
const { ModelSettingsTab } = await import(
  "../renderer/components/ModelSettingsTab.tsx"
);

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHost(patch: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    kind: "local-private",
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...patch,
  };
}

function makeSession(id: string, patch: Partial<SessionItem> = {}): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    updatedAtMs: 1000,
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
    ...patch,
  };
}

function renderWithProviders(
  _snapshot: DesktopSnapshot,
  element: React.ReactElement,
): string {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { search: "" },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  try {
    return renderToStaticMarkup(
      React.createElement(
        MetisBridgeProvider,
        null,
        React.createElement(KeyboardProvider, null, element),
      ),
    );
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

test("1. HostStatus preserves starting/connecting/reconnecting across mapHostStatus and node.state stream events", () => {
  assert.equal(mapHostStatus("starting"), "starting");
  assert.equal(mapHostStatus("connecting"), "connecting");
  assert.equal(mapHostStatus("reconnecting"), "reconnecting");
  assert.equal(mapHostStatus("online"), "online");
  assert.equal(mapHostStatus("connected"), "online");
  assert.equal(mapHostStatus("degraded"), "degraded");
  assert.equal(mapHostStatus("offline"), "offline");
  assert.equal(mapHostStatus("error"), "offline");

  const state = buildInitialLiveSnapshot();
  assert.equal(state.bootStatus, "booting");
  state.hosts.push(makeHost({ id: "remote-1", name: "nix-home", isLocal: false, status: "offline" }));

  const transitions: Array<{ nodeId: string; status: HostStatus }> = [];
  const hydrated: string[] = [];

  for (const nextRaw of ["starting", "connecting", "reconnecting", "online"] as const) {
    applyElectronStreamBatch(
      {
        seq: 1,
        flushedAt: Date.now(),
        events: [
          {
            type: "node.state",
            nodeId: "remote-1",
            timestamp: Date.now(),
            payload: { state: nextRaw },
          },
        ],
      },
      state,
      {
        onCoordinator: () => {},
        onHydrateNode: (nodeId) => hydrated.push(nodeId),
        onRefreshModelsAndSettings: () => {},
        onHostStatusChange: (nodeId, status) =>
          transitions.push({ nodeId, status }),
      },
    );
  }

  assert.deepEqual(
    transitions.map((t) => t.status),
    ["starting", "connecting", "reconnecting", "online"],
  );
  assert.deepEqual(hydrated, ["remote-1"]);
  assert.equal(state.hosts[0]?.status, "online");
});

test("2. Hydration Tier 1 emits before slow Tier 2 finishes, deduplicates concurrent node hydrations, and eliminates duplicate engines/quotas/commands/git calls", async () => {
  const tier2AcpGate = deferred<{ ok: true; data: { engines: unknown[] } }>();
  const tier2CredGate = deferred<{ ok: true; data: Record<string, unknown> }>();
  const wsListGate = deferred<{ ok: true; data: { items: unknown[] } }>();
  const gitHeadGate = deferred<{ ok: true; data: Record<string, unknown> }>();

  let wsListCalls = 0;
  let runtimeSessionsCalls = 0;
  let modelsListCalls = 0;
  let acpEnginesCalls = 0;
  let runtimeEnginesCalls = 0;
  let runtimeQuotasCalls = 0;
  let commandsListCalls = 0;
  let gitHeadCalls = 0;
  let streamListener: ((batch: ElectronStreamBatch) => void) | null = null;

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
      list: async () => {
        wsListCalls += 1;
        return await wsListGate.promise;
      },
      gitStatus: async () => {
        gitHeadCalls += 1;
        return await gitHeadGate.promise;
      },
    },
    runtime: {
      sessions: async () => {
        runtimeSessionsCalls += 1;
        return {
          ok: true,
          data: {
            sessions: [
              {
                sessionId: "s-1",
                protocol: "dsh",
                engineId: "dsh",
                title: "Tier1 Session",
                cwd: "/repo/metis",
                state: "idle",
              },
            ],
          },
        };
      },
      engines: async () => {
        runtimeEnginesCalls += 1;
        return { ok: true, data: { engines: [] } };
      },
      quotas: async () => {
        runtimeQuotasCalls += 1;
        return { ok: true, data: { revision: 1, quotas: [] } };
      },
      sessionEvents: async () => ({
        ok: true,
        data: { sessionId: "x", protocol: "acp", events: [], lastSeq: 0, hasMore: false },
      }),
    },
    sessions: {
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
    },
    models: {
      list: async () => {
        modelsListCalls += 1;
        return {
          ok: true,
          data: {
            routableProviders: ["openai"],
            groups: [
              {
                id: "openai",
                name: "OpenAI",
                models: [{ id: "gpt-4o", name: "GPT-4o" }],
              },
            ],
          },
        };
      },
      listConfigurable: async () => ({
        ok: true,
        data: [{ provider: "openai", apiKeyRef: "cred:openai" }],
      }),
    },
    credentials: {
      describe: async () => await tier2CredGate.promise,
    },
    settings: {
      describe: async () => ({ ok: true, data: [] }),
    },
    mcp: {
      status: async () => ({ ok: true, data: [] }),
    },
    acp: {
      enginesList: async () => {
        acpEnginesCalls += 1;
        return await tier2AcpGate.promise;
      },
    },
    commands: {
      list: async () => {
        commandsListCalls += 1;
        return { ok: true, data: { commands: [] } };
      },
    },
    stream: {
      onBatch: (listener: (batch: ElectronStreamBatch) => void) => {
        streamListener = listener;
        return () => {};
      },
    },
  } as unknown as ElectronDesktopApi;

  const emitted: DesktopSnapshot[] = [];
  const bridge = createElectronBridge(api, { followSnapshotGraceMs: 5_000 });
  bridge.subscribe((snap) => emitted.push(snap));

  await flushMicrotasks();

  // While Tier 1 is still in-flight, fire overlapping stream hydration triggers (node.state + session.added)
  streamListener?.({
    seq: 1,
    flushedAt: Date.now(),
    events: [
      { type: "session.added", nodeId: "local", timestamp: Date.now(), payload: {} },
      { type: "session.removed", nodeId: "local", timestamp: Date.now(), payload: {} },
    ],
  });
  void bridge.refreshLiveState();
  await flushMicrotasks();

  // Deduplication: all overlapping hydration requests coalesced into 1 Tier 1 flight
  assert.equal(wsListCalls, 1);
  assert.equal(runtimeSessionsCalls, 1);
  assert.equal(modelsListCalls, 1);

  // Resolve Tier 1 while Tier 2 (acp:enginesList & credentials:describe) stays pending!
  wsListGate.resolve({
    ok: true,
    data: {
      items: [{ workspaceId: "ws-1", title: "metis", path: "/repo/metis" }],
    },
  });
  await flushMicrotasks();

  const snapAfterTier1 = await bridge.getSnapshot();
  assert.equal(snapAfterTier1.bootStatus, "ready");
  assert.equal(snapAfterTier1.hostHydrationByNode?.["local"]?.tier1, "ready");
  assert.equal(snapAfterTier1.hostHydrationByNode?.["local"]?.workspacesLoaded, true);
  assert.equal(snapAfterTier1.hostHydrationByNode?.["local"]?.sessionsLoaded, true);
  assert.equal(snapAfterTier1.hostHydrationByNode?.["local"]?.modelsLoaded, true);
  // Tier 2 is still running in the background while Tier 1 already emitted workspaces, sessions & models!
  assert.equal(snapAfterTier1.hostHydrationByNode?.["local"]?.tier2, "loading");
  assert.equal(snapAfterTier1.sessions.length, 1);
  assert.equal(snapAfterTier1.modelCatalogByNode["local"]?.length, 1);
  assert.equal(snapAfterTier1.activeSessionId, "s-1");

  // Duplicate #3 eliminated: transitionActiveSession fetched commands once; hydrateAndSync did NOT call refreshActiveCommands a second time
  assert.equal(commandsListCalls, 1);

  // Duplicate #4 eliminated: transitionActiveSession already started git head fetch; a simultaneous refreshWorkspaceGit coalesces!
  const concurrentGit = bridge.refreshWorkspaceGit("local", "/repo/metis", {
    mode: "head",
    sessionId: "s-1",
  });
  assert.equal(gitHeadCalls, 1, "simultaneous mode=head git calls must share one in-flight IPC");
  gitHeadGate.resolve({
    ok: true,
    data: {
      cwd: "/repo/metis",
      pathExists: true,
      isGitRepo: true,
      isWorktree: false,
      branch: "main",
      detached: false,
    },
  });
  const gitResult = await concurrentGit;
  assert.equal(gitResult?.branch, "main");

  // Resolve Tier 2 with fresh ACP engine quota embedded -> must NOT call runtime:engines OR redundant runtime:quotas
  tier2AcpGate.resolve({
    ok: true,
    data: {
      engines: [
        {
          id: "agy",
          displayName: "Antigravity",
          builtin: true,
          enabled: true,
          command: "agy",
          args: ["acp"],
          status: "ready",
          quota: {
            status: "ok",
            fetchedAt: Date.now(),
            pools: [
              {
                poolId: "pro",
                label: "Pro",
                state: "available",
                meters: [{ meterId: "5h", remainingPercent: 88, status: "ok" }],
              },
            ],
          },
        },
      ],
    },
  });
  tier2CredGate.resolve({ ok: true, data: {} });
  await flushMicrotasks();

  const snapAfterTier2 = await bridge.getSnapshot();
  assert.equal(snapAfterTier2.hostHydrationByNode?.["local"]?.tier2, "ready");
  assert.equal(acpEnginesCalls, 1);
  assert.equal(runtimeEnginesCalls, 0, "must NOT call runtime:engines alongside acp:enginesList");
  assert.equal(
    runtimeQuotasCalls,
    0,
    "must skip redundant runtime:quotas when acp:enginesList already hydrated fresh quotas",
  );
  assert.equal(
    snapAfterTier2.quotaByNodeSource["local::acp:agy"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    88,
  );
  // Cancel grace timer cleanly by sending snapshot
  streamListener?.({
    seq: 2,
    flushedAt: Date.now(),
    events: [
      {
        type: "session.snapshot",
        nodeId: "local",
        sessionId: "s-1",
        timestamp: Date.now(),
        payload: { records: [] },
      },
    ],
  });
});

test("3. followActive(): DSH single-fetch via session.snapshot, bounded chat:history fallback, DSH->ACP unfollow, followSeq race guard, forward catch-up, and historyStatusBySession", async () => {
  let streamListener: ((batch: ElectronStreamBatch) => void) | null = null;
  const followCalls: string[] = [];
  const unfollowCalls: string[] = [];
  const historyCalls: string[] = [];
  const acpEventCalls: string[] = [];
  const slowFollowA = deferred<{ ok: boolean; data?: unknown; error?: string }>();
  let holdFollowA = false;
  let historyPayloadBySession: Record<string, { ok: boolean; data?: unknown; error?: string }> = {
    "s-fallback": {
      ok: true,
      data: {
        records: [
          { seq: 1, time: 1000, event: { type: "user/message", data: { content: "older" } } },
          { seq: 2, time: 2000, event: { type: "assistant/message", data: { content: "existing" } } },
          { seq: 3, time: 3000, event: { type: "user/message", data: { content: "newer-gap" } } },
        ],
      },
    },
    "s-err": {
      ok: false,
      error: "history boom",
    },
  };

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
        data: { items: [{ workspaceId: "ws-1", title: "metis", path: "/repo/metis" }] },
      }),
    },
    runtime: {
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            { sessionId: "s-snap", protocol: "dsh", engineId: "dsh", title: "Snap", cwd: "/repo/metis", state: "idle" },
            { sessionId: "s-fallback", protocol: "dsh", engineId: "dsh", title: "Fallback", cwd: "/repo/metis", state: "idle" },
            { sessionId: "s-err", protocol: "dsh", engineId: "dsh", title: "Err", cwd: "/repo/metis", state: "idle" },
            { sessionId: "s-race-a", protocol: "dsh", engineId: "dsh", title: "RaceA", cwd: "/repo/metis", state: "idle" },
            { sessionId: "s-race-b", protocol: "dsh", engineId: "dsh", title: "RaceB", cwd: "/repo/metis", state: "idle" },
            { sessionId: "acp-agy-1", protocol: "acp", engineId: "acp:agy", title: "ACP", cwd: "/repo/metis", state: "idle" },
          ],
        },
      }),
      sessionEvents: async (req: { sessionId: string }) => {
        acpEventCalls.push(req.sessionId);
        return {
          ok: true,
          data: {
            sessionId: req.sessionId,
            protocol: "acp",
            events: [],
            lastSeq: 0,
            hasMore: false,
            state: "idle",
          },
        };
      },
    },
    sessions: {
      follow: async (req: { sessionId: string }) => {
        followCalls.push(req.sessionId);
        if (req.sessionId === "s-race-a" && holdFollowA) {
          return await slowFollowA.promise;
        }
        if (req.sessionId === "s-snap") {
          // Push snapshot immediately over stream (real DSH follow behavior)
          streamListener?.({
            seq: 10,
            flushedAt: Date.now(),
            events: [
              {
                type: "session.snapshot",
                nodeId: "local",
                sessionId: "s-snap",
                timestamp: Date.now(),
                payload: {
                  records: [
                    { seq: 1, time: 1000, event: { type: "user/message", data: { content: "hello snap" } } },
                  ],
                },
              },
            ],
          });
        }
        return { ok: true, data: {} };
      },
      unfollow: async (req: { sessionId: string }) => {
        unfollowCalls.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
    chat: {
      history: async (req: { sessionId: string }) => {
        historyCalls.push(req.sessionId);
        return historyPayloadBySession[req.sessionId] ?? { ok: true, data: { records: [] } };
      },
    },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    stream: {
      onBatch: (listener: (batch: ElectronStreamBatch) => void) => {
        streamListener = listener;
        return () => {};
      },
    },
  } as unknown as ElectronDesktopApi;

  const observedHistoryLoading: Record<string, string[]> = {};
  const bridge = createElectronBridge(api, { followSnapshotGraceMs: 25 });
  bridge.subscribe((snap) => {
    for (const [sid, status] of Object.entries(snap.historyStatusBySession ?? {})) {
      const list = (observedHistoryLoading[sid] ??= []);
      if (list[list.length - 1] !== status) list.push(status);
    }
  });
  await flushMicrotasks();

  // 3A. DSH single-fetch: s-snap received session.snapshot -> ZERO chat:history call!
  await bridge.selectSession("s-snap");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(historyCalls.includes("s-snap"), false, "must NOT call chat:history when session.snapshot arrives");
  let snap = await bridge.getSnapshot();
  assert.equal(snap.historyStatusBySession?.["s-snap"], "ready");
  assert.equal(snap.messagesBySession["s-snap"]?.length, 1);

  // 3B. DSH -> ACP switch MUST unfollow previous DSH session ("s-snap")
  await bridge.selectSession("acp-agy-1");
  assert.ok(unfollowCalls.includes("s-snap"), "switching DSH -> ACP must unfollow previous DSH session");
  assert.ok(acpEventCalls.includes("acp-agy-1"));
  snap = await bridge.getSnapshot();
  assert.equal(snap.historyStatusBySession?.["acp-agy-1"], "ready");

  // 3C. Bounded fallback + forward & backward gap catch-up:
  // Seed s-fallback with seq 2 only, then select -> no snapshot arrives -> grace timer triggers chat:history
  streamListener?.({
    seq: 11,
    flushedAt: Date.now(),
    events: [
      {
        type: "session.event",
        nodeId: "local",
        sessionId: "s-fallback",
        timestamp: 2000,
        payload: { seq: 2, time: 2000, event: { type: "assistant/message", data: { content: "existing" } } },
      },
    ],
  });
  await bridge.selectSession("s-fallback");
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(historyCalls.includes("s-fallback"), "fallback must fire when snapshot does not arrive within grace window");
  snap = await bridge.getSnapshot();
  assert.deepEqual(
    snap.messagesBySession["s-fallback"]?.map((m) => m.seq),
    [1, 2, 3],
    "chat:history fallback must catch up BOTH earlier (seq 1) and newer (seq 3) gaps",
  );
  assert.equal(snap.historyStatusBySession?.["s-fallback"], "ready");

  // 3D. Error status when fallback fails without cached messages, then clears to ready on recovery
  await bridge.selectSession("s-err");
  await new Promise((r) => setTimeout(r, 50));
  snap = await bridge.getSnapshot();
  assert.deepEqual(observedHistoryLoading["s-err"], ["loading", "error"]);
  assert.equal(snap.historyStatusBySession?.["s-err"], "error");
  assert.ok(snap.sessionErrorsBySession?.["s-err"]);

  // Recover s-err
  historyPayloadBySession["s-err"] = { ok: true, data: { records: [] } };
  await bridge.selectSession("s-err");
  await new Promise((r) => setTimeout(r, 50));
  snap = await bridge.getSnapshot();
  assert.equal(snap.historyStatusBySession?.["s-err"], "ready");
  assert.equal(snap.sessionErrorsBySession?.["s-err"], undefined);

  // 3E. Monotonic followSeq guard: fast A -> B switch ignores stale follow failure/completion from A
  holdFollowA = true;
  const selectAPromise = bridge.selectSession("s-race-a");
  await flushMicrotasks();
  const selectBPromise = bridge.selectSession("s-race-b");
  // Resolve B's snapshot
  streamListener?.({
    seq: 12,
    flushedAt: Date.now(),
    events: [
      {
        type: "session.snapshot",
        nodeId: "local",
        sessionId: "s-race-b",
        timestamp: Date.now(),
        payload: { records: [] },
      },
    ],
  });
  await selectBPromise;
  // Now resolve stale A with an error -> must be completely ignored!
  slowFollowA.resolve({ ok: false, error: "stale A failure" });
  await selectAPromise;
  await new Promise((r) => setTimeout(r, 40));

  snap = await bridge.getSnapshot();
  assert.equal(snap.activeSessionId, "s-race-b");
  assert.equal(snap.historyStatusBySession?.["s-race-b"], "ready");
  assert.equal(snap.sessionErrorsBySession?.["s-race-a"], undefined, "stale A error must be ignored by followSeq guard");
  assert.equal(historyCalls.includes("s-race-a"), false, "stale A must NOT trigger chat:history fallback");
});

test("4. createAcpSessionPoller uses long-polling (waitMs + includeMeta:false + metaVersion), pauses offline & resumes online, backs off exponentially, and surfaces initial idle errors", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost({ id: "local", status: "online" }));
  state.sessions.push(
    makeSession("acp-agy-stream", { provider: "acp:agy", status: "running" }),
    makeSession("acp-agy-idle-err", { provider: "acp:agy", status: "idle" }),
  );

  const recordedReqs: Array<{
    sessionId: string;
    sinceSeq?: number;
    waitMs?: number;
    includeMeta?: boolean;
    metaVersion?: string;
  }> = [];
  let streamPollCount = 0;
  let failStreamPolls = 0;
  let emitTruncatedNext = false;
  let currentMetaVersion: string | undefined = "v1";

  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async (req: {
        sessionId: string;
        sinceSeq?: number;
        waitMs?: number;
        includeMeta?: boolean;
        metaVersion?: string;
      }) => {
        recordedReqs.push({ ...req });
        if (req.sessionId === "acp-agy-idle-err") {
          return { ok: false, error: "ACP engine crashed", code: "ENGINE_DOWN" };
        }
        streamPollCount += 1;
        if (failStreamPolls > 0) {
          failStreamPolls -= 1;
          return { ok: false, error: "transient 502" };
        }
        if (emitTruncatedNext) {
          emitTruncatedNext = false;
          currentMetaVersion = undefined;
          return {
            ok: true,
            data: {
              sessionId: req.sessionId,
              protocol: "acp",
              events: [],
              lastSeq: 5,
              hasMore: false,
              truncated: true,
              state: "running",
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId: req.sessionId,
            protocol: "acp",
            events:
              streamPollCount === 1
                ? [
                    {
                      seq: 1,
                      sessionId: req.sessionId,
                      protocol: "acp",
                      timestampMs: 1000,
                      kind: "state_change",
                      state: "running",
                    },
                  ]
                : [],
            lastSeq: Math.max(1, req.sinceSeq ?? 0),
            hasMore: false,
            state: "running",
            ...(currentMetaVersion ? { metaVersion: currentMetaVersion } : {}),
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  let emitCount = 0;
  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {
      emitCount += 1;
    },
    activePollIntervalMs: 5,
    longPollWaitMs: 20_000,
    errorBackoffScheduleMs: [15, 45, 90],
  });

  try {
    // 4A. Initial one-shot idle hydration failure MUST surface honest error instead of silent return
    await poller.pollOnce("local", "acp-agy-idle-err");
    assert.equal(state.historyStatusBySession?.["acp-agy-idle-err"], "error");
    assert.ok(state.sessionErrorsBySession?.["acp-agy-idle-err"]);
    assert.ok(emitCount >= 1);

    // 4B. Active long-polling passes waitMs=0 on initial hydrate, then waitMs=20_000 + includeMeta:false + metaVersion:"v1"
    poller.startPolling("local", "acp-agy-stream");
    await new Promise((r) => setTimeout(r, 30));

    const streamReqs = recordedReqs.filter((r) => r.sessionId === "acp-agy-stream");
    assert.ok(streamReqs.length >= 2, `expected >= 2 polls, got ${streamReqs.length}`);
    assert.equal(streamReqs[0]?.waitMs, 0, "initial poll must use waitMs=0 for fast first paint");
    assert.equal(streamReqs[0]?.includeMeta, undefined);
    assert.equal(streamReqs[1]?.waitMs, 20_000, "incremental active poll must use longPollWaitMs");
    assert.equal(streamReqs[1]?.includeMeta, false);
    assert.equal(streamReqs[1]?.metaVersion, "v1");
    assert.equal(state.historyStatusBySession?.["acp-agy-stream"], "ready");

    // 4C. Truncated response without metaVersion resets stored metaVersion to undefined on subsequent poll
    emitTruncatedNext = true;
    await new Promise((r) => setTimeout(r, 25));
    const latestAfterTrunc = recordedReqs
      .filter((r) => r.sessionId === "acp-agy-stream")
      .at(-1);
    assert.equal(latestAfterTrunc?.metaVersion, undefined);

    // 4D. Offline pause: transitioning host to offline stops polling cleanly; online resumes automatically
    state.hosts[0]!.status = "offline";
    poller.onHostStatusChanged?.("local", "offline");
    assert.equal(poller.isPolling?.("acp-agy-stream"), false);
    const countWhenPaused = recordedReqs.filter((r) => r.sessionId === "acp-agy-stream").length;
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(
      recordedReqs.filter((r) => r.sessionId === "acp-agy-stream").length,
      countWhenPaused,
      "no polls may fire while host is offline",
    );

    // Resume on online
    state.hosts[0]!.status = "online";
    poller.onHostStatusChanged?.("local", "online");
    assert.equal(poller.isPolling?.("acp-agy-stream"), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      recordedReqs.filter((r) => r.sessionId === "acp-agy-stream").length > countWhenPaused,
      "polling must automatically resume when host comes back online",
    );

    // 4E. Exponential error backoff slows down retries instead of hammering at activePollIntervalMs (5ms)
    poller.stopPolling("acp-agy-stream");
    failStreamPolls = 2;
    const beforeBackoff = recordedReqs.filter((r) => r.sessionId === "acp-agy-stream").length;
    poller.startPolling("local", "acp-agy-stream");
    // After 10ms: first failure fired immediately (backoff 15ms), so 2nd failure has NOT fired yet
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      recordedReqs.filter((r) => r.sessionId === "acp-agy-stream").length,
      beforeBackoff + 1,
      "backoff must delay retry beyond 10ms (15ms > 5ms activePollIntervalMs)",
    );
    // After another 25ms (total 35ms): 2nd failure fired (next backoff 45ms), still < 3 polls
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      recordedReqs.filter((r) => r.sessionId === "acp-agy-stream").length,
      beforeBackoff + 2,
      "second consecutive error must back off further (45ms)",
    );
  } finally {
    poller.dispose();
  }
});

test("5. Honest Loading UI: GlobalStatusBar, ConversationPane, Sidebar, FloatingComposer & ModelSettingsTab suppress false empty/warning flashes while booting or loading", () => {
  // 5A. GlobalStatusBar shows calm connecting cue instead of offline/degraded warning for starting/connecting/reconnecting
  for (const [status, expectedLabel] of [
    ["starting", "正在启动…"],
    ["connecting", "正在连接…"],
    ["reconnecting", "正在重连…"],
  ] as const) {
    const connectingHost = makeHost({ id: "local", name: "local-dev", status });
    const html = renderWithProviders(
      { ...buildInitialLiveSnapshot(), hosts: [connectingHost] },
      React.createElement(GlobalStatusBar, {
        hosts: [connectingHost],
        activeHost: connectingHost,
        activeSession: null,
        zoomFactor: 1,
        themePreference: "dark",
        effectiveTheme: "dark",
        onSelectHost: () => {},
        onReconnectHost: () => {},
        onOpenSettings: () => {},
        onResetZoom: () => {},
        onToggleTheme: () => {},
        onOpenShortcuts: () => {},
      }),
    );
    assert.ok(html.includes(expectedLabel), `expected ${expectedLabel} in statusbar`);
    assert.ok(html.includes("sb-dot connecting"));
    assert.equal(html.includes("sb-host-offline"), false);
    assert.equal(html.includes("sb-host-degraded"), false);
  }

  // Truly offline host stays visibly surfaced
  const offlineHost = makeHost({ id: "remote-1", name: "gpu-box", isLocal: false, status: "offline" });
  const offlineHtml = renderWithProviders(
    { ...buildInitialLiveSnapshot(), hosts: [offlineHost] },
    React.createElement(GlobalStatusBar, {
      hosts: [offlineHost],
      activeHost: offlineHost,
      activeSession: null,
      zoomFactor: 1,
      themePreference: "dark",
      effectiveTheme: "dark",
      onSelectHost: () => {},
      onReconnectHost: () => {},
      onOpenSettings: () => {},
      onResetZoom: () => {},
      onToggleTheme: () => {},
      onOpenShortcuts: () => {},
    }),
  );
  assert.ok(offlineHtml.includes("sb-host-offline"));
  assert.ok(offlineHtml.includes("gpu-box · 离线"));

  // 5B. ConversationPane when booting / tier1 loading: shows workspace loading state, NEVER "选择项目文件夹"
  const bootingSnap = buildInitialLiveSnapshot();
  bootingSnap.hosts = [makeHost({ id: "local", status: "connecting", projects: [] })];
  const bootingPaneHtml = renderWithProviders(
    bootingSnap,
    React.createElement(ConversationPane, {
      snapshot: bootingSnap,
      session: null,
      density: "standard",
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRespondApproval: () => {},
      onRespondQuestion: () => {},
      onCreateSession: () => {},
      onRenameSession: () => {},
    }),
  );
  assert.ok(bootingPaneHtml.includes("workspace-loading-state"));
  assert.ok(bootingPaneHtml.includes("正在连接并同步工作区…"));
  assert.equal(bootingPaneHtml.includes("选择项目文件夹"), false);

  // 5C. ConversationPane with active session whose history is loading + modelsLoaded=false:
  // Shows "正在加载对话内容…", NEVER flashes "开始对话" or "请先配置至少一个模型或 API Key"
  const loadingSession = makeSession("s-load");
  const loadingSessSnap: DesktopSnapshot = {
    ...buildInitialLiveSnapshot(),
    bootStatus: "ready",
    hosts: [makeHost({ id: "local", status: "online" })],
    sessions: [loadingSession],
    activeSessionId: loadingSession.id,
    hostHydrationByNode: {
      local: {
        tier1: "loading",
        tier2: "idle",
        workspacesLoaded: true,
        sessionsLoaded: true,
        modelsLoaded: false,
      },
    },
    historyStatusBySession: { "s-load": "loading" },
  };
  const loadingSessHtml = renderWithProviders(
    loadingSessSnap,
    React.createElement(ConversationPane, {
      snapshot: loadingSessSnap,
      session: loadingSession,
      density: "standard",
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRespondApproval: () => {},
      onRespondQuestion: () => {},
      onCreateSession: () => {},
      onRenameSession: () => {},
    }),
  );
  assert.ok(loadingSessHtml.includes("session-loading-canvas"));
  assert.ok(loadingSessHtml.includes("正在加载对话内容…"));
  assert.equal(loadingSessHtml.includes("开始对话"), false);
  assert.equal(loadingSessHtml.includes("请先配置至少一个模型或 API Key"), false);

  // Once historyStatus="ready" AND modelsLoaded=true with 0 configured models, BOTH appear honestly
  const readyEmptySnap: DesktopSnapshot = {
    ...loadingSessSnap,
    hostHydrationByNode: {
      local: {
        tier1: "ready",
        tier2: "ready",
        workspacesLoaded: true,
        sessionsLoaded: true,
        modelsLoaded: true,
      },
    },
    historyStatusBySession: { "s-load": "ready" },
  };
  const readyEmptyHtml = renderWithProviders(
    readyEmptySnap,
    React.createElement(ConversationPane, {
      snapshot: readyEmptySnap,
      session: loadingSession,
      density: "standard",
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRespondApproval: () => {},
      onRespondQuestion: () => {},
      onCreateSession: () => {},
      onRenameSession: () => {},
    }),
  );
  assert.ok(readyEmptyHtml.includes("开始对话"));
  assert.ok(readyEmptyHtml.includes("请先配置至少一个模型或 API Key"));

  // 5D. Sidebar while booting/hydrating shows skeleton rows instead of flashing "暂无会话"
  const sidebarBootHtml = renderWithProviders(
    bootingSnap,
    React.createElement(Sidebar, {
      snapshot: bootingSnap,
      primaryTab: "sessions",
      groupBy: "project",
      hostScope: "all",
      onSelectTab: () => {},
      onChangeGroupBy: () => {},
      onChangeHostScope: () => {},
      onSelectSession: () => {},
      onCreateSession: () => {},
      onRenameSession: () => {},
      onTogglePin: () => {},
      onToggleArchive: () => {},
      onStopRun: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.ok(sidebarBootHtml.includes("sidebar-loading-skeleton"));
  assert.equal(sidebarBootHtml.includes("暂无会话"), false);
  assert.equal(sidebarBootHtml.includes("当前条件未匹配到会话"), false);

  // 5E. ModelSettingsTab while modelsLoaded=false shows loading banner instead of "尚未配置可用模型"
  const modelsLoadingHtml = renderWithProviders(
    loadingSessSnap,
    React.createElement(ModelSettingsTab, {
      snapshot: loadingSessSnap,
      nodeId: "local",
      onChangeNodeId: () => {},
    }),
  );
  assert.ok(modelsLoadingHtml.includes("models-loading-banner"));
  assert.equal(modelsLoadingHtml.includes("尚未配置可用模型"), false);
});

test("6. hydrateNodeTier1 handles mid-flight host replacement and protects live WS approvals/questions from stale HTTP pruning", async () => {
  const state = buildInitialLiveSnapshot();
  let clock = 10_000;
  state.hosts = [
    {
      id: "local",
      name: "本机",
      isLocal: true,
      kind: "local-private",
      status: "online",
      lifecycle: "active",
      endpoint: "http://127.0.0.1:4790",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
    },
  ];
  // Stale ghost approval captured BEFORE fetch started (receivedAtMs: 5_000 < 10_000)
  state.pendingApprovalsBySession["s-ghost"] = {
    id: "ap-ghost",
    sessionId: "s-ghost",
    hostName: "本机",
    cwd: "/repo/metis",
    toolName: "bash",
    command: "ls",
    riskLevel: "write",
    reason: "stale",
    receivedAtMs: 5_000,
  };

  const gate = deferred<void>();
  const api = {
    workspaces: {
      list: async () => {
        await gate.promise;
        return {
          ok: true,
          data: { items: [{ workspaceId: "ws-1", title: "metis", path: "/repo/metis" }] },
        };
      },
    },
    runtime: {
      sessions: async () => {
        await gate.promise;
        return {
          ok: true,
          data: {
            sessions: [
              { sessionId: "s-ghost", protocol: "dsh", engineId: "dsh", title: "Ghost", cwd: "/repo/metis", state: "idle" },
              { sessionId: "s-live-ap", protocol: "dsh", engineId: "dsh", title: "LiveAp", cwd: "/repo/metis", state: "idle" },
              { sessionId: "s-live-q", protocol: "dsh", engineId: "dsh", title: "LiveQ", cwd: "/repo/metis", state: "idle" },
            ],
          },
        };
      },
    },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
  } as unknown as ElectronDesktopApi;

  const hydratePromise = hydrateNodeTier1(api, state, "local", {
    now: () => clock,
  });

  // Mid-flight: coordinator replaces state.hosts with fresh objects AND live WS approval + question arrive!
  clock = 10_500;
  state.hosts = [{ ...state.hosts[0]!, projects: [] }];
  state.pendingApprovalsBySession["s-live-ap"] = {
    id: "ap-live",
    sessionId: "s-live-ap",
    hostName: "本机",
    cwd: "/repo/metis",
    toolName: "bash",
    command: "git status",
    riskLevel: "write",
    reason: "fresh ws approval",
    receivedAtMs: 10_500,
  };
  state.pendingQuestionsBySession["s-live-q"] = {
    id: "q-live",
    sessionId: "s-live-q",
    prompt: "Proceed?",
    options: [{ key: "1", label: "Yes", detail: "" }],
    receivedAtMs: 10_500,
  };
  gate.resolve();
  await hydratePromise;

  // Live host object received workspaces (not mutated on detached stale host)
  assert.deepEqual(state.hosts[0]?.projects, ["metis"]);
  assert.equal(state.hosts[0]?.workspaceEntries?.length, 1);

  // Stale ghost approval (receivedAtMs < fetchStartedAtMs) WAS pruned
  assert.equal(state.pendingApprovalsBySession["s-ghost"], undefined);

  // Fresh mid-flight WS approval (receivedAtMs >= fetchStartedAtMs) was NOT wiped!
  assert.equal(state.pendingApprovalsBySession["s-live-ap"]?.id, "ap-live");

  // Live question was NOT wiped by idle HostSessionSummary!
  assert.equal(state.pendingQuestionsBySession["s-live-q"]?.id, "q-live");
});
