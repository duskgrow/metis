import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  ElectronDesktopApi,
  ElectronStreamBatch,
} from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
} from "../renderer/bridge/types.ts";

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

const { createScopedErrorStore } = await import(
  "../renderer/bridge/scoped-error-store.ts"
);
const {
  buildInitialLiveSnapshot,
  hydrateNodeTier1,
  mergeNodeSessions,
  normalizeHostSessionSummaries,
} = await import("../renderer/bridge/electron-hydrate.ts");
const { applyElectronStreamBatch } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { MetisBridgeProvider } = await import(
  "../renderer/bridge/context.tsx"
);
const { KeyboardProvider } = await import(
  "../renderer/keyboard/context.tsx"
);
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeHost(patch: Partial<HostNode> = {}): HostNode {
  return {
    id: "host-a",
    name: "Host A",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...patch,
  };
}

function makeSession(patch: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "s-1",
    title: "Session 1",
    hostId: "host-a",
    hostName: "Host A",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "Host A",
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

test("ScopedErrorStore enforces host and session scope isolation and dismiss operations", () => {
  let clock = 1_000;
  const store = createScopedErrorStore({ now: () => ++clock });

  const eHostA = store.recordError({
    scope: "host",
    hostId: "host-a",
    message: "Host A error",
    transient: false,
  });
  const eSessA = store.recordError({
    scope: "session",
    hostId: "host-a",
    sessionId: "s-a",
    message: "Session A error",
    transient: false,
  });
  store.recordError({
    scope: "session",
    hostId: "host-b",
    sessionId: "s-b",
    message: "Session B error",
    transient: false,
  });
  store.recordError({
    scope: "global",
    message: "Global hub error",
    transient: false,
  });

  const viewHostASessA = store.getVisibleErrorsForView({
    activeHostId: "host-a",
    activeSessionId: "s-a",
    hostStatusById: { "host-a": "online", "host-b": "online" },
  });
  assert.deepEqual(
    viewHostASessA.map((e) => e.message),
    ["Host A error", "Session A error", "Global hub error"],
  );

  // Viewing Host B / Session B NEVER shows Host A's or Session A's errors.
  const viewHostBSessB = store.getVisibleErrorsForView({
    activeHostId: "host-b",
    activeSessionId: "s-b",
    hostStatusById: { "host-a": "online", "host-b": "online" },
  });
  assert.deepEqual(
    viewHostBSessB.map((e) => e.message),
    ["Session B error", "Global hub error"],
  );

  // Dismiss by id and by scope.
  assert.equal(store.dismissError(eHostA.id), true);
  assert.equal(store.dismissError(eSessA.id), true);
  assert.deepEqual(
    store
      .getVisibleErrorsForView({
        activeHostId: "host-a",
        activeSessionId: "s-a",
        hostStatusById: { "host-a": "online" },
      })
      .map((e) => e.message),
    ["Global hub error"],
  );

  assert.equal(store.dismissError("global"), true);
  assert.equal(
    store.getVisibleErrorsForView({
      activeHostId: "host-a",
      activeSessionId: "s-a",
    }).length,
    0,
  );
});

test("ScopedErrorStore suppresses transient transport errors during grace states and surfaces non-transient/action/settled errors", () => {
  const store = createScopedErrorStore({ now: () => 5_000 });

  store.recordError({
    scope: "host",
    hostId: "remote-1",
    message: "Network timeout",
    code: "ETIMEDOUT",
  });
  store.recordError({
    scope: "session",
    hostId: "remote-1",
    sessionId: "s-1",
    message: "加载会话失败",
    rawError: "fetch failed: ECONNRESET",
  });
  store.recordError({
    scope: "session",
    hostId: "remote-1",
    sessionId: "s-1",
    message: "API key invalid",
    code: "PROVIDER_API_KEY",
  });
  store.recordError({
    scope: "action",
    hostId: "remote-1",
    sessionId: "s-1",
    message: "发送消息失败",
    code: "ETIMEDOUT",
  });

  // While host is starting/connecting/reconnecting: transient host/session errors are suppressed,
  // but non-transient and user-action errors surface immediately.
  for (const graceStatus of ["starting", "connecting", "reconnecting"] as const) {
    const visible = store.getVisibleErrorsForView({
      activeHostId: "remote-1",
      activeSessionId: "s-1",
      hostStatusById: { "remote-1": graceStatus },
    });
    assert.deepEqual(
      visible.map((e) => e.message),
      ["API key invalid", "发送消息失败"],
      `expected transient suppression during ${graceStatus}`,
    );
  }

  // Once host settles to offline / degraded / error, transient errors surface honestly.
  for (const settledStatus of ["offline", "degraded", "error"] as const) {
    const visible = store.getVisibleErrorsForView({
      activeHostId: "remote-1",
      activeSessionId: "s-1",
      hostStatusById: { "remote-1": settledStatus },
    });
    assert.deepEqual(
      visible.map((e) => e.message),
      ["Network timeout", "加载会话失败", "API key invalid", "发送消息失败"],
      `expected transient errors to surface when host is ${settledStatus}`,
    );
  }
});

test("createElectronBridge automatically clears global, host, session, and action errors on recovery and isolates views", async () => {
  let streamHandler: ((batch: ElectronStreamBatch) => void) | undefined;
  let failBootstrap = true;
  let failHistory = false;
  let failFollow = false;
  let failSend = true;
  let failRuntimeSessions = false;

  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () =>
        failBootstrap
          ? { ok: false, error: "Bootstrap RPC failed", code: "BOOT_FAIL" }
          : {
              ok: true,
              data: {
                deviceId: "dev-1",
                publicKeyPem: "pk",
                hubUrl: "wss://hub.example",
                hubConnected: false,
                hubError: "Hub offline (503 Service Unavailable)",
                nodes: [
                  {
                    id: "host-a",
                    name: "Host A",
                    kind: "local-private",
                    status: "online",
                  },
                  {
                    id: "host-b",
                    name: "Host B",
                    kind: "direct",
                    status: "online",
                  },
                ],
              },
            },
    },
    config: {
      get: async () => ({ ok: true, data: { zoomFactor: 1 } }),
      update: async () => ({ ok: true, data: {} }),
    },
    view: {
      getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
      setZoom: async ({ zoomFactor }) => ({ ok: true, data: { zoomFactor } }),
    },
    workspaces: {
      list: async () => ({
        ok: true,
        data: { items: [{ workspaceId: "ws-1", path: "/repo/metis" }] },
      }),
      create: async () => ({ ok: true }),
      pickDir: async () => ({ ok: true }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessions: async ({ nodeId }) => {
        if (failRuntimeSessions) {
          return { ok: false, error: "List failed", code: "ERR_LIST" };
        }
        if (nodeId === "host-a") {
          return {
            ok: true,
            data: {
              sessions: [
                {
                  sessionId: "s-a",
                  engineId: "dsh",
                  protocol: "dsh",
                  cwd: "/repo/metis",
                  title: "Session A",
                  state: "idle",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            sessions: [
              {
                sessionId: "s-b",
                engineId: "dsh",
                protocol: "dsh",
                cwd: "/repo/metis",
                title: "Session B",
                state: "idle",
              },
            ],
          },
        };
      },
      sessionEvents: async () => ({
        ok: true,
        data: { sessionId: "", protocol: "acp", events: [], lastSeq: 0, hasMore: false },
      }),
    },
    models: {
      list: async () => ({
        ok: true,
        data: {
          routableProviders: ["anthropic"],
          groups: [
            {
              id: "anthropic",
              name: "Anthropic",
              models: [
                {
                  id: "claude-sonnet-4-6",
                  name: "Claude Sonnet 4.6",
                },
              ],
            },
          ],
        },
      }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: { models: [] } }),
      select: async () => ({ ok: true }),
    },
    sessions: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: { sessionId: "s-new" } }),
      rename: async () => ({ ok: true }),
      archive: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      pin: async () => ({ ok: true }),
      fork: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
      follow: async () =>
        failFollow
          ? { ok: false, error: "Follow failed", code: "FOLLOW_ERR" }
          : { ok: true },
      unfollow: async () => ({ ok: true }),
      reorder: async () => ({ ok: true }),
    },
    chat: {
      history: async () =>
        failHistory
          ? { ok: false, error: "History load failed", code: "HIST_ERR" }
          : { ok: true, data: { records: [] } },
      send: async () =>
        failSend
          ? { ok: false, error: "Send rejected by server", code: "SEND_ERR" }
          : { ok: true },
      steer: async () => ({ ok: true }),
      queue: async () => ({ ok: true }),
      abort: async () => ({ ok: true }),
      exportMarkdown: async () => ({ ok: true }),
    },
    stream: {
      onBatch: (fn) => {
        streamHandler = fn;
        return () => {};
      },
    },
  };

  const bridge = createElectronBridge(api, { followSnapshotGraceMs: 0 });
  await flushMicrotasks();

  // 1. Initial bootstrap failure sets bootStatus='error' and global lastError.
  let snap = await bridge.getSnapshot();
  assert.equal(snap.bootStatus, "error");
  assert.match(snap.lastError ?? "", /Bootstrap RPC failed/);

  // 2. refreshLiveState() success clears bootstrap error and propagates hubError cleanly.
  failBootstrap = false;
  await bridge.refreshLiveState();
  await flushMicrotasks();
  snap = await bridge.getSnapshot();
  assert.equal(snap.bootStatus, "ready");
  assert.match(snap.hubError ?? "", /Hub offline/);
  assert.match(snap.lastError ?? "", /Hub offline/);

  // 3. Coordinator update with hubConnected=true clears hubError immediately.
  streamHandler?.({
    seq: 1,
    flushedAt: 1000,
    events: [
      {
        type: "workbench:snapshot",
        timestamp: 1000,
        payload: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubUrl: "wss://hub.example",
          hubConnected: true,
          nodes: [
            { id: "host-a", name: "Host A", kind: "local-private", status: "online" },
            { id: "host-b", name: "Host B", kind: "direct", status: "online" },
          ],
        },
      },
    ],
  });
  await flushMicrotasks();
  snap = await bridge.getSnapshot();
  assert.equal(snap.hubError, null);
  assert.equal(snap.lastError, null);

  // 4. Session A follow/history error is isolated to Session A and clears on session.snapshot.
  failFollow = true;
  failHistory = true;
  await bridge.selectSession("s-a");
  await flushMicrotasks();
  snap = await bridge.getSnapshot();
  assert.ok(snap.sessionErrorsBySession?.["s-a"]);
  assert.ok(snap.lastError);

  // Switching to Session B hides Session A's error from lastError!
  failFollow = false;
  failHistory = false;
  await bridge.selectSession("s-b");
  await flushMicrotasks();
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);

  // Switching back to Session A and receiving session.snapshot clears Session A's error.
  await bridge.selectSession("s-a");
  streamHandler?.({
    seq: 2,
    flushedAt: 1010,
    events: [
      {
        type: "session.snapshot",
        nodeId: "host-a",
        sessionId: "s-a",
        timestamp: 1010,
        payload: { running: false, records: [] },
      },
    ],
  });
  await flushMicrotasks();
  snap = await bridge.getSnapshot();
  assert.equal(snap.sessionErrorsBySession?.["s-a"], undefined);
  assert.equal(snap.lastError, null);

  // 5. sendMessage action error clears when switching sessions OR on turn/start / conversation.delta / turn/end / new sendMessage.
  await bridge.sendMessage("s-a", "hello");
  snap = await bridge.getSnapshot();
  assert.match(snap.lastError ?? "", /Send rejected/);

  // Incoming turn/start clears action & session errors on s-a.
  streamHandler?.({
    seq: 3,
    flushedAt: 1020,
    events: [
      {
        type: "session.event",
        nodeId: "host-a",
        sessionId: "s-a",
        timestamp: 1020,
        payload: { type: "turn/start", time: 1020 },
      },
    ],
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);

  // Incoming session.error followed by conversation.delta clears error.
  streamHandler?.({
    seq: 4,
    flushedAt: 1030,
    events: [
      {
        type: "session.error",
        nodeId: "host-a",
        sessionId: "s-a",
        timestamp: 1030,
        payload: { message: "Stream blip" },
      },
    ],
  });
  snap = await bridge.getSnapshot();
  assert.match(snap.lastError ?? "", /Stream blip/);

  streamHandler?.({
    seq: 5,
    flushedAt: 1040,
    events: [
      {
        type: "conversation.delta",
        nodeId: "host-a",
        sessionId: "s-a",
        timestamp: 1040,
        payload: { delta: "recovered" },
      },
    ],
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);

  // Incoming session.error followed by successful turn/end clears error.
  streamHandler?.({
    seq: 6,
    flushedAt: 1050,
    events: [
      {
        type: "session.error",
        nodeId: "host-a",
        sessionId: "s-a",
        timestamp: 1050,
        payload: { message: "Another error" },
      },
    ],
  });
  snap = await bridge.getSnapshot();
  assert.match(snap.lastError ?? "", /Another error/);

  streamHandler?.({
    seq: 7,
    flushedAt: 1060,
    events: [
      {
        type: "session.event",
        nodeId: "host-a",
        sessionId: "s-a",
        timestamp: 1060,
        payload: { type: "turn/end", time: 1060 },
      },
    ],
  });
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);

  // Action error cleared on subsequent successful sendMessage.
  failSend = true;
  await bridge.sendMessage("s-a", "fail once");
  snap = await bridge.getSnapshot();
  assert.match(snap.lastError ?? "", /Send rejected/);

  failSend = false;
  await bridge.sendMessage("s-a", "succeed now");
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);

  // 6. Host error clears when node.state transitions to connected.
  failRuntimeSessions = true;
  await bridge.resyncHost("host-a");
  snap = await bridge.getSnapshot();
  assert.match(snap.lastError ?? "", /List failed/);

  failRuntimeSessions = false;
  streamHandler?.({
    seq: 8,
    flushedAt: 1070,
    events: [
      {
        type: "node.state",
        nodeId: "host-a",
        timestamp: 1070,
        payload: { state: "offline" },
      },
    ],
  });
  streamHandler?.({
    seq: 9,
    flushedAt: 1080,
    events: [
      {
        type: "node.state",
        nodeId: "host-a",
        timestamp: 1080,
        payload: { state: "connected" },
      },
    ],
  });
  await flushMicrotasks();
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);

  // 7. Action error on Session A cleared upon switching to Session B.
  failSend = true;
  await bridge.sendMessage("s-a", "action err");
  snap = await bridge.getSnapshot();
  assert.match(snap.lastError ?? "", /Send rejected/);
  await bridge.selectSession("s-b");
  await bridge.selectSession("s-a");
  snap = await bridge.getSnapshot();
  assert.equal(snap.lastError, null);
});

test("mergeNodeSessions & normalizeHostSessionSummaries prune ghost approvals/questions when server reports idle, while preserving real active approvals", () => {
  const state = buildInitialLiveSnapshot();
  const host = makeHost({ id: "local", name: "Local" });
  state.hosts = [host];
  state.sessions = [
    makeSession({ id: "s-ghost-ap", hostId: "local", status: "approval" }),
    makeSession({ id: "s-ghost-q", hostId: "local", status: "question" }),
    makeSession({ id: "s-live-ap", hostId: "local", status: "approval" }),
  ];
  state.pendingApprovalsBySession["s-ghost-ap"] = {
    id: "ap-ghost",
    sessionId: "s-ghost-ap",
    hostName: "Local",
    cwd: "/repo/metis",
    toolName: "bash",
    command: "echo hi",
    riskLevel: "write",
    reason: "stale",
  };
  state.pendingQuestionsBySession["s-ghost-q"] = {
    id: "q-ghost",
    sessionId: "s-ghost-q",
    prompt: "stale question",
    options: [],
  };
  state.pendingApprovalsBySession["s-live-ap"] = {
    id: "ap-live",
    sessionId: "s-live-ap",
    hostName: "Local",
    cwd: "/repo/metis",
    toolName: "bash",
    command: "rm -rf dist",
    riskLevel: "destructive",
    reason: "active approval",
  };

  const normalized = normalizeHostSessionSummaries(
    [
      {
        sessionId: "s-ghost-ap",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/repo/metis",
        state: "idle",
        pendingPermissions: [],
      },
      {
        sessionId: "s-ghost-q",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/repo/metis",
        state: "idle",
      },
      {
        sessionId: "s-live-ap",
        engineId: "acp:agy",
        protocol: "acp",
        cwd: "/repo/metis",
        state: "approval",
        pendingPermissions: [
          {
            requestId: "ap-live",
            toolName: "bash",
            command: "rm -rf dist",
          },
        ],
      },
    ],
    host,
    {
      entries: [],
      projects: ["metis"],
      bySessionId: new Map(),
      byPath: new Map(),
      archivedIds: new Set(),
      pinnedIds: new Set(),
    },
    state,
  );

  const merged = mergeNodeSessions(state.sessions, "local", normalized, state);
  const byId = new Map(merged.map((s) => [s.id, s]));

  // Ghost approval and ghost question are pruned and return cleanly to idle!
  assert.equal(byId.get("s-ghost-ap")?.status, "idle");
  assert.equal(state.pendingApprovalsBySession["s-ghost-ap"], undefined);
  assert.equal(byId.get("s-ghost-q")?.status, "idle");
  assert.equal(state.pendingQuestionsBySession["s-ghost-q"], undefined);

  // Live active approval is preserved!
  assert.equal(byId.get("s-live-ap")?.status, "approval");
  assert.equal(state.pendingApprovalsBySession["s-live-ap"]?.id, "ap-live");

  // Also test session.snapshot with running: false prunes ghost approval when key is omitted.
  state.sessions = merged;
  state.pendingApprovalsBySession["s-ghost-ap"] = {
    id: "ap-ghost-2",
    sessionId: "s-ghost-ap",
    hostName: "Local",
    cwd: "/repo/metis",
    toolName: "bash",
    command: "ls",
    riskLevel: "write",
    reason: "stale",
  };
  applyElectronStreamBatch(
    {
      seq: 10,
      flushedAt: 2000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-ghost-ap",
          timestamp: 2000,
          payload: { running: false, records: [] },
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
  assert.equal(state.pendingApprovalsBySession["s-ghost-ap"], undefined);
});

test("ConversationPane surfaces global/bootstrap errors when session is null and renders dismiss button on session-inline-error-bar", () => {
  const renderInNode = (el: React.ReactElement): string => {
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
          React.createElement(
            KeyboardProvider,
            {
              hasOverlay: false,
              hasPendingApproval: false,
              approvalRisk: "none",
              hasPendingQuestion: false,
              isStreaming: false,
              onCloseOverlay: () => {},
              onStopRun: () => {},
              onFocusRegion: () => {},
            },
            el,
          ),
        ),
      );
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  };

  // 1. session === null with bootStatus === 'error' renders workbench-error-banner with retry & dismiss.
  const bootErrSnap = buildInitialLiveSnapshot();
  bootErrSnap.bootStatus = "error";
  bootErrSnap.lastError = "本地服务启动失败";

  const bootHtml = renderInNode(
    React.createElement(ConversationPane, {
      snapshot: bootErrSnap,
      session: null,
      sidebarOpen: true,
      onRenameSession: () => {},
      onArchiveToggle: () => {},
      onCreateSession: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onResolveApproval: () => {},
      onAnswerQuestion: () => {},
      onReconnectHost: () => {},
    }),
  );
  assert.match(bootHtml, /data-testid="workbench-error-banner"/);
  assert.match(bootHtml, /本地服务启动失败/);
  assert.match(bootHtml, /data-testid="workbench-error-retry-btn"/);
  assert.match(bootHtml, /data-testid="workbench-error-dismiss-btn"/);

  // 2. session !== null with messages.length > 0 and sessionError renders session-inline-error-bar with dismiss (×) button and no duplicate composer-error-bar.
  const sessErrSnap: DesktopSnapshot = buildInitialLiveSnapshot();
  sessErrSnap.bootStatus = "ready";
  sessErrSnap.hosts = [makeHost()];
  const activeSess = makeSession({ id: "s-inline", hostId: "host-a" });
  sessErrSnap.sessions = [activeSess];
  sessErrSnap.activeSessionId = "s-inline";
  sessErrSnap.messagesBySession = {
    "s-inline": [
      {
        id: "m-1",
        seq: 1,
        role: "user",
        content: "hi",
        timestamp: "10:00",
      },
    ],
  };
  sessErrSnap.sessionErrorsBySession = { "s-inline": "同步会话流失败" };
  sessErrSnap.lastError = "同步会话流失败";

  const inlineHtml = renderInNode(
    React.createElement(ConversationPane, {
      snapshot: sessErrSnap,
      session: activeSess,
      sidebarOpen: true,
      onRenameSession: () => {},
      onArchiveToggle: () => {},
      onCreateSession: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onResolveApproval: () => {},
      onAnswerQuestion: () => {},
      onReconnectHost: () => {},
    }),
  );
  assert.match(inlineHtml, /data-testid="session-inline-error-bar"/);
  assert.match(inlineHtml, /data-testid="session-inline-error-dismiss-btn"/);
  assert.match(inlineHtml, /同步会话流失败/);
  assert.doesNotMatch(inlineHtml, /data-testid="composer-error-bar"/);
});

test("hydrateNodeTier1 clears prior host error on success", async () => {
  const state = buildInitialLiveSnapshot();
  const host = makeHost({ id: "node-1", name: "Node 1", status: "online" });
  state.hosts = [host];

  const apiFail = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true }),
      pickDir: async () => ({ ok: true }),
    },
    runtime: {
      sessions: async () => ({ ok: false, error: "RPC timeout", code: "TIMEOUT" }),
    },
    models: {
      list: async () => ({ ok: true, data: { models: [] } }),
    },
  } as unknown as ElectronDesktopApi;

  const { attachScopedErrorStore } = await import(
    "../renderer/bridge/scoped-error-store.ts"
  );
  const store = createScopedErrorStore();
  attachScopedErrorStore(state, store);

  await hydrateNodeTier1(apiFail, state, "node-1");
  assert.match(state.lastError ?? "", /RPC timeout/);

  const apiOk = {
    ...apiFail,
    runtime: {
      sessions: async () => ({ ok: true, data: { sessions: [] } }),
    },
  } as unknown as ElectronDesktopApi;

  await hydrateNodeTier1(apiOk, state, "node-1");
  assert.equal(state.lastError, null);
});
