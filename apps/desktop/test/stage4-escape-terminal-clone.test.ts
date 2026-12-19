import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  HostNode,
  MessageItem,
  RendererBridge,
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

const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
);
const {
  cloneDesktopSnapshotShallow,
  createSnapshotCloneCache,
  markSnapshotMessagesDirty,
} = await import("../renderer/bridge/snapshot-clone.ts");
const { GlobalStatusBar } = await import(
  "../renderer/components/GlobalStatusBar.tsx"
);
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);
const { resolveTerminalConnectOutcome, TerminalErrorOverlay } = await import(
  "../renderer/components/terminal-status-utils.tsx"
);

function makeHost(patch: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "local-mac",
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
    hostId: "local",
    hostName: "local-mac",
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
      hostName: "local-mac",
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

test("GlobalStatusBar host popover exposes resync and reconnect even for online hosts, and immediate reconnect for non-online hosts", () => {
  const onlineHost = makeHost({ id: "local", name: "local-mac", status: "online" });
  const reconnectingHost = makeHost({
    id: "remote-1",
    name: "gpu-box",
    isLocal: false,
    status: "reconnecting",
  });
  const offlineHost = makeHost({
    id: "remote-2",
    name: "lab-box",
    isLocal: false,
    status: "offline",
  });

  const html = renderToStaticMarkup(
    React.createElement(GlobalStatusBar, {
      hosts: [onlineHost, reconnectingHost, offlineHost],
      activeHost: onlineHost,
      activeSession: null,
      zoomFactor: 1,
      theme: "dark",
      themePreference: "dark",
      pendingChord: null,
      escStopHint: false,
      initialOpenSlot: "host",
      onSelectHost: () => {},
      onReconnectHost: () => {},
      onResyncHost: () => {},
      onOpenSettings: () => {},
      onResetZoom: () => {},
      onToggleTheme: () => {},
      onSelectThemePreference: () => {},
      onOpenShortcuts: () => {},
    }),
  );

  // Online host shows subtle 重新同步 and 重连 controls inside the popover.
  assert.match(html, /data-testid="sb-host-resync-local"/);
  assert.match(html, /重新同步/);
  assert.match(html, /data-testid="sb-host-reconnect-local"/);
  // Non-online hosts (including reconnecting) expose 立即重连 to bypass backoff immediately.
  assert.match(html, /data-testid="sb-host-reconnect-remote-1"/);
  assert.match(html, /data-testid="sb-host-reconnect-remote-2"/);
  assert.match(html, /立即重连/);
});

test("CommandRegistry registers workbench.refresh and node.reconnect and dispatches bridge actions", () => {
  let refreshCount = 0;
  const reconnected: string[] = [];
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost({ id: "gpu-1", name: "GPU 1" })];

  const bridge = {
    refreshWorkbench: async () => {
      refreshCount += 1;
    },
    reconnectHost: async (hostId: string) => {
      reconnected.push(hostId);
    },
  } as unknown as RendererBridge;

  const commands = createDesktopCommands(
    {
      current: {
        bridge,
        snapshot: snap,
        activeSession: null,
        activeNodeId: "gpu-1",
        activeWorkspaceId: "metis",
        primaryTab: "sessions",
        sidebarOpen: true,
        diffPanelOpen: false,
        terminalOpen: false,
        composerTextareaRef: { current: null },
        setPrimaryTab: () => {},
        setSidebarOpen: () => {},
        setDiffPanelOpen: () => {},
        setInspectorFullWidth: () => {},
        setTerminalOpen: () => {},
        toggleCommandPalette: () => {},
        openSettings: () => {},
        toggleSettings: () => {},
        toggleShortcutSheet: () => {},
        focusNextAttention: () => {},
        kb: {} as never,
      },
    },
    {
      hasActiveSession: false,
      hasActiveGitSession: false,
      isActiveWorktreeSession: false,
      hasThemeToggle: true,
    },
  );

  const refreshCmd = commands.find((c) => c.id === "workbench.refresh");
  const reconnectCmd = commands.find((c) => c.id === "node.reconnect");

  assert.ok(refreshCmd);
  assert.equal(refreshCmd.title, "刷新工作台 / 同步全部节点");
  assert.equal(refreshCmd.category, "连接与同步");

  assert.ok(reconnectCmd);
  assert.equal(reconnectCmd.title, "立即重连当前节点");
  assert.equal(reconnectCmd.category, "连接与同步");

  refreshCmd.run();
  reconnectCmd.run();

  assert.equal(refreshCount, 1);
  assert.deepEqual(reconnected, ["gpu-1"]);
});

test("resyncHost re-hydrates Tier 1 + Tier 2 on online host and delegates offline host to reconnectHost; refreshWorkbench syncs all", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    makeHost({ id: "h-online", name: "Online", status: "online" }),
    makeHost({ id: "h-offline", name: "Offline", status: "offline" }),
  ];
  state.sessions = [makeSession({ id: "s-1", hostId: "h-online" })];
  state.activeSessionId = "s-1";

  const hydrated: Array<{ nodeId: string; awaitTier2?: boolean }> = [];
  const followed: Array<[string, string]> = [];
  const reconnected: string[] = [];
  let refreshLiveCalls = 0;

  const api = {
    nodes: {
      reconnect: async (nodeId: string) => {
        reconnected.push(nodeId);
        return {
          ok: true,
          data: {
            deviceId: "dev",
            publicKeyPem: "pk",
            hubConnected: false,
            nodes: [
              { id: "h-online", name: "Online", kind: "local-private", status: "online" },
              { id: "h-offline", name: "Offline", kind: "direct", status: "online" },
            ],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {
      state.hosts = state.hosts.map((h) => ({ ...h, status: "online" }));
    },
    hydrateAndSync: async (nodeId, opts) => {
      hydrated.push({ nodeId, awaitTier2: opts?.awaitTier2 });
    },
    refreshLiveState: async () => {
      refreshLiveCalls += 1;
    },
    followActive: async (nodeId, sid) => {
      followed.push([nodeId, sid]);
    },
  });

  await actions.resyncHost("h-online");
  assert.deepEqual(hydrated, [{ nodeId: "h-online", awaitTier2: true }]);
  assert.deepEqual(followed, [["h-online", "s-1"]]);
  assert.deepEqual(reconnected, []);

  await actions.resyncHost("h-offline");
  assert.deepEqual(reconnected, ["h-offline"]);

  hydrated.length = 0;
  followed.length = 0;
  await actions.refreshWorkbench();
  assert.equal(refreshLiveCalls, 1);
  assert.deepEqual(
    hydrated.map((h) => h.nodeId),
    ["h-online", "h-offline"],
  );
  assert.ok(hydrated.every((h) => h.awaitTier2 === true));
  assert.deepEqual(followed, [["h-online", "s-1"]]);
});

test("TerminalDock enforces honest error state in live runtime instead of falling back to mock preview shell", () => {
  // Mock / preview runtime uses mock shell.
  assert.deepEqual(
    resolveTerminalConnectOutcome({
      isLiveRuntime: false,
      operation: "open",
      ok: false,
    }),
    { kind: "mock" },
  );

  // Live Electron runtime NEVER falls back to mock shell when open/attach fails.
  const openFail = resolveTerminalConnectOutcome({
    isLiveRuntime: true,
    operation: "open",
    ok: false,
    error: "NODE_OFFLINE",
  });
  assert.equal(openFail.kind, "error");
  if (openFail.kind === "error") {
    assert.match(openFail.errorMessage, /未连接/);
  }

  const attachFail = resolveTerminalConnectOutcome({
    isLiveRuntime: true,
    operation: "attach",
    ok: false,
    error: new Error("PTY exited"),
  });
  assert.equal(attachFail.kind, "error");
  if (attachFail.kind === "error") {
    assert.match(attachFail.errorMessage, /PTY exited/);
  }

  const openSuccess = resolveTerminalConnectOutcome({
    isLiveRuntime: true,
    operation: "open",
    ok: true,
    remoteId: "term-remote-9",
  });
  assert.deepEqual(openSuccess, { kind: "open", remoteId: "term-remote-9" });

  // TerminalErrorOverlay renders honest error UI with Retry CTA and no fake [preview:...] shell.
  const html = renderToStaticMarkup(
    React.createElement(TerminalErrorOverlay, {
      hostName: "gpu-box",
      errorMessage: "当前主机未连接，请检查主机状态后重试。",
      onRetry: () => {},
    }),
  );
  assert.match(html, /data-testid="terminal-error-state"/);
  assert.match(html, /终端连接失败/);
  assert.match(html, /data-testid="terminal-retry-btn"/);
  assert.match(html, /重试连接/);
  assert.doesNotMatch(html, /\[preview:/);
});

test("cloneDesktopSnapshotShallow preserves immutability while sharing untouched 2000-message inactive histories across consecutive emits", () => {
  const state: DesktopSnapshot = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.sessions = [
    makeSession({ id: "s-active", status: "running" }),
    makeSession({ id: "s-inactive", status: "idle" }),
  ];
  state.activeSessionId = "s-active";

  const inactiveHistory: MessageItem[] = Array.from({ length: 2000 }, (_, i) => ({
    id: `m-in-${i}`,
    seq: i + 1,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `Inactive message ${i}`,
    timestamp: "10:00",
  }));
  const activeHistory: MessageItem[] = [
    {
      id: "m-act-1",
      seq: 1,
      role: "user",
      content: "stream me",
      timestamp: "10:01",
    },
    {
      id: "stream-1",
      seq: 2,
      role: "assistant",
      content: "hello",
      blocks: [{ kind: "text", text: "hello" }],
      streaming: true,
      timestamp: "10:01",
    },
  ];
  state.messagesBySession = {
    "s-inactive": inactiveHistory,
    "s-active": activeHistory,
  };

  const cache = createSnapshotCloneCache();
  const snap1 = cloneDesktopSnapshotShallow(state, { cache });

  // Mutate active session in place (simulating 60Hz streaming delta) + host/session metadata.
  const tail = state.messagesBySession["s-active"]![1]!;
  tail.content += " world";
  tail.blocks![0] = { kind: "text", text: "hello world" };
  state.sessions[0]!.title = "Updated Title";
  state.hosts[0]!.runningCount = 1;
  markSnapshotMessagesDirty(cache, "s-active");

  const snap2 = cloneDesktopSnapshotShallow(state, { cache });

  // 1. Immutability: snap1 was NEVER mutated by mutations to internal state after emit #1!
  assert.equal(snap1.messagesBySession["s-active"]?.[1]?.content, "hello");
  assert.equal(snap1.sessions[0]?.title, "Session 1");
  assert.equal(snap1.hosts[0]?.runningCount, 0);

  // 2. Updated values appear cleanly in snap2.
  assert.equal(snap2.messagesBySession["s-active"]?.[1]?.content, "hello world");
  assert.equal(snap2.sessions[0]?.title, "Updated Title");
  assert.equal(snap2.hosts[0]?.runningCount, 1);

  // 3. Untouched 2000-message inactive session shares the EXACT same detached immutable array reference!
  assert.equal(
    snap1.messagesBySession["s-inactive"],
    snap2.messagesBySession["s-inactive"],
  );
  assert.notEqual(
    snap1.messagesBySession["s-inactive"],
    state.messagesBySession["s-inactive"],
  );
  // 4. Streaming fast-path on active session reuses untouched prefix message item reference!
  assert.equal(
    snap1.messagesBySession["s-active"]?.[0],
    snap2.messagesBySession["s-active"]?.[0],
  );
  assert.notEqual(
    snap1.messagesBySession["s-active"]?.[1],
    snap2.messagesBySession["s-active"]?.[1],
  );

  // 5. Mutating internal inactive array after emit does not affect snap1/snap2 either.
  state.messagesBySession["s-inactive"]![0]!.content = "mutated internally";
  assert.equal(
    snap1.messagesBySession["s-inactive"]?.[0]?.content,
    "Inactive message 0",
  );
  assert.equal(
    snap2.messagesBySession["s-inactive"]?.[0]?.content,
    "Inactive message 0",
  );

  // 6. Non-tail in-place mutation during streaming fast-path (e.g. turnChangesSeq / earlier tool status)
  //    must NEVER be dropped, and tail running-tool/turnChangesSeq mutations must be detected!
  state.messagesBySession["s-active"]![0]!.turnChangesSeq = 42;
  markSnapshotMessagesDirty(cache, "s-active");
  const snap3 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(snap3.messagesBySession["s-active"]?.[0]?.turnChangesSeq, 42);
  assert.equal(snap2.messagesBySession["s-active"]?.[0]?.turnChangesSeq, undefined);

  // Tail running tool transitioning to "done" when streaming is already false must be detected
  // even without explicit markSnapshotMessagesDirty.
  const settledTail = state.messagesBySession["s-active"]![1]!;
  settledTail.streaming = false;
  settledTail.toolCalls = [
    { id: "tc-1", name: "bash", summary: "bash", status: "running", durationMs: 0 },
  ];
  const snap4 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(snap4.messagesBySession["s-active"]?.[1]?.toolCalls?.[0]?.status, "running");
  settledTail.toolCalls[0]!.status = "done";
  const snap5 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(snap5.messagesBySession["s-active"]?.[1]?.toolCalls?.[0]?.status, "done");
});

test("cloneDesktopSnapshotShallow detaches M2/M3 quota, externalEngines, pendingQuestions schema, plan, configOptions, activeCompaction, and message compaction", () => {
  const state: DesktopSnapshot = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.sessions = [
    makeSession({
      id: "s-m3",
      plan: {
        planId: "p-1",
        title: "Plan A",
        entries: [{ id: "e-1", content: "Task 1", status: "pending" }],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "m-1",
          options: [{ value: "m-1", name: "Model 1" }],
        },
      ],
      activeCompaction: { compactionId: "c-1", beforeTokens: 50_000, startedAtMs: 1000 },
    }),
  ];
  state.quotaByNodeSource = {
    "local::acp:agy": {
      sourceKey: "acp:agy",
      engineId: "agy",
      source: "acp_protocol",
      status: "ok",
      fetchedAt: 1000,
      pools: [
        {
          poolId: "main",
          state: "available",
          meters: [{ meterId: "m1", remainingPercent: 90 }],
        },
      ],
    },
  };
  state.externalEnginesByNode = {
    local: [
      {
        id: "agy",
        displayName: "Antigravity",
        command: "agy",
        args: ["--acp"],
        enabled: true,
        status: "ready",
        tier: { id: "pro", name: "Pro" },
      },
    ],
  };
  state.pendingQuestionsBySession = {
    "s-m3": {
      id: "q-1",
      sessionId: "s-m3",
      prompt: "Choose",
      options: [{ key: "a", label: "A", detail: "" }],
      mode: "form",
      schema: {
        type: "object",
        properties: { env: { type: "string", enum: ["dev", "prod"] } },
        required: ["env"],
      },
    },
  };
  state.messagesBySession = {
    "s-m3": [
      {
        id: "compact-1",
        seq: 1,
        role: "user",
        content: "Done",
        compaction: {
          compactionId: "c-1",
          beforeTokens: 50_000,
          afterTokens: 10_000,
          summary: "Summary",
        },
        timestamp: "10:00",
      },
    ],
  };

  const cache = createSnapshotCloneCache();
  const snap1 = cloneDesktopSnapshotShallow(state, { cache });

  // Mutate every nested M2/M3 structure on internal state in place
  state.sessions[0]!.plan = {
    ...state.sessions[0]!.plan!,
    entries: [{ id: "e-1", content: "Task 1", status: "completed" }],
  };
  (state.sessions[0]!.configOptions![0] as { currentValue: string }).currentValue = "m-2";
  (state.sessions[0]!.activeCompaction as { beforeTokens?: number }).beforeTokens = 99_999;
  (state.quotaByNodeSource["local::acp:agy"]!.pools[0]!.meters[0] as { remainingPercent?: number }).remainingPercent = 10;
  state.externalEnginesByNode["local"]![0]!.displayName = "Mutated";
  state.pendingQuestionsBySession["s-m3"]!.schema!.properties.env!.enum = ["changed"];
  (state.messagesBySession["s-m3"]![0]!.compaction as { afterTokens?: number }).afterTokens = 5_000;

  // snap1 must stay completely immune to in-place mutations
  assert.equal(snap1.sessions[0]?.plan?.entries[0]?.status, "pending");
  assert.equal(snap1.sessions[0]?.configOptions?.[0]?.currentValue, "m-1");
  assert.equal(snap1.sessions[0]?.activeCompaction?.beforeTokens, 50_000);
  assert.equal(snap1.quotaByNodeSource["local::acp:agy"]?.pools[0]?.meters[0]?.remainingPercent, 90);
  assert.equal(snap1.externalEnginesByNode["local"]?.[0]?.displayName, "Antigravity");
  assert.deepEqual(snap1.pendingQuestionsBySession["s-m3"]?.schema?.properties.env?.enum, ["dev", "prod"]);
  assert.equal(snap1.messagesBySession["s-m3"]?.[0]?.compaction?.afterTokens, 10_000);

  // snap2 must detect in-place compaction change even without explicit dirty mark
  const snap2 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(snap2.messagesBySession["s-m3"]?.[0]?.compaction?.afterTokens, 5_000);
});
