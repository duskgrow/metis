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
  SessionHistoryCacheAdapter,
  SessionHistoryCacheEntry,
} from "../renderer/bridge/session-history-cache.ts";
import type {
  BridgePendingInteractionDto,
  DesktopSnapshot,
  WorkBridgeNodeDto,
  WorkBridgeResponse,
  WorkDispatchResponse,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
} from "../renderer/bridge/types.ts";
import type { ConversationPaneProps } from "../renderer/components/ConversationPane.tsx";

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

const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { findSessionHostInWorkByNode } = await import(
  "../renderer/bridge/snapshot-utils.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import(
  "../renderer/bridge/mock-bridge.ts"
);
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface FakeSessionRecord {
  readonly sessionId: string;
  readonly protocol?: "acp" | "dsh";
  readonly engineId?: string;
  readonly title: string;
  readonly cwd: string;
  readonly state: "idle" | "running";
  readonly text: string;
}

function makeWorkRecord(id: WorkId, title: string): WorkRecordDto {
  return {
    id,
    title,
    summary: "",
    livingSpec: title,
    status: "active",
    cadence: "once",
    cadenceState: {},
    autonomy: "observe",
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: "metis",
    acceptance: [],
    anchors: [],
    traits: {},
    priorityScore: 50,
    ttlAt: null,
    revision: 1,
    createdAt: "2026-12-26T14:35:30.000Z",
    updatedAt: "2026-12-26T14:35:30.000Z",
  };
}

function makeWorkCard(id: WorkId, title: string): WorkGlassBoxCardDto {
  return {
    cardId: `crd_${id}` as WorkGlassBoxCardDto["cardId"],
    workId: id,
    kind: "digest",
    attentionLevel: "L1",
    createdAt: "2026-12-26T14:35:30.000Z",
    l1: {
      badge: "进行中",
      title,
      deltaLine: "",
      risk: "low",
      reversible: true,
      intentionalFriction: false,
      confidence: 1,
      actions: [],
    },
    l2: {
      rationale: title,
      rejectedOptions: [],
      semanticDiffChunks: [],
      testProofs: [],
      seamfulBlindspots: [],
    },
    l3: {
      artifactRefs: [],
      runIds: [],
      eventSeqRange: [0, 0],
    },
  };
}

function makeWorkBridgeNode(
  id: WorkId,
  title: string,
  boundSessionIds: readonly string[],
  subagents: ReadonlyArray<{
    readonly sessionId: string;
    readonly parentSessionId: string;
    readonly label: string;
  }> = [],
): WorkBridgeNodeDto {
  return {
    work: makeWorkRecord(id, title),
    card: makeWorkCard(id, title),
    mount: null,
    workspaceLabel: "metis",
    workspaces: ["metis"],
    subtaskProgress: { done: 0, total: 0 },
    boundSessions: boundSessionIds.map((sessionId) => ({
      sessionId,
      title,
      state: "idle",
    })),
    activeSubagents: subagents.map((sub) => ({
      sessionId: sub.sessionId,
      parentSessionId: sub.parentSessionId,
      label: sub.label,
      state: "running",
    })),
  };
}

function makeWorkBridgePayload(
  overrides?: Partial<WorkBridgeResponse>,
): WorkBridgeResponse {
  return {
    ok: true,
    supported: true,
    schemaVersion: 1,
    telemetry: {
      runningSessions: 1,
      runningSubagents: 0,
      pendingBlockingCount: 0,
      pendingAsyncCount: 0,
      autoCompletedRecentCount: 0,
      activeWorkspacesCount: 1,
      generatedAt: "2026-12-26T14:35:30.000Z",
    },
    pendingInteractions: [],
    connectedClusters: [],
    standaloneWorks: [],
    recentAutonomousFeed: [],
    sessionBindings: {},
    coordinatorSessions: {},
    installedPacks: [],
    ...overrides,
  };
}

function createMultiHostHarness(opts?: {
  readonly localStatus?: "online" | "offline" | "error";
  readonly remoteStatus?: "online" | "offline" | "error";
  readonly remoteSessions?: FakeSessionRecord[];
  readonly localSessions?: FakeSessionRecord[];
  readonly remoteWorkBridge?: WorkBridgeResponse;
  readonly delayRemoteSessionsOnce?: {
    readonly promise: Promise<void>;
    readonly onStarted?: () => void;
    readonly beforeDispatch?: boolean;
  };
  readonly onRemoteSessionsListed?: (count: number) => void;
  readonly onFollowSession?: (req: {
    readonly nodeId: string;
    readonly sessionId: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  readonly onWorkBridgeFetch?: (
    nodeId: string,
    callIndex: number,
  ) => Promise<WorkBridgeResponse> | WorkBridgeResponse;
}) {
  let localStatus = opts?.localStatus ?? "online";
  let remoteStatus = opts?.remoteStatus ?? "online";
  const sessionsByNode = new Map<string, FakeSessionRecord[]>([
    ["local-private", [...(opts?.localSessions ?? [])]],
    ["hub:remote", [...(opts?.remoteSessions ?? [])]],
  ]);
  let remoteBridgePayload =
    opts?.remoteWorkBridge ?? makeWorkBridgePayload();
  const sessionListCalls: string[] = [];
  const sessionEventsCalls: Array<{
    readonly nodeId: string;
    readonly sessionId: string;
  }> = [];
  const followCalls: Array<{
    readonly nodeId: string;
    readonly sessionId: string;
  }> = [];
  const unfollowCalls: Array<{
    readonly nodeId: string;
    readonly sessionId: string;
  }> = [];
  const chatHistoryCalls: Array<{
    readonly nodeId: string;
    readonly sessionId: string;
  }> = [];
  let delayedOnceUsed = false;
  let remoteSessionsCallCount = 0;
  let workBridgeCallCount = 0;
  let streamListener: ((batch: ElectronStreamBatch) => void) | undefined;

  const makeSummary = (rec: FakeSessionRecord) => ({
    sessionId: rec.sessionId,
    engineId: rec.engineId ?? (rec.protocol === "dsh" ? "dsh" : "acp:agy"),
    protocol: rec.protocol ?? ("acp" as const),
    provider: rec.protocol === "dsh" ? "deepseek" : "acp:agy",
    title: rec.title,
    cwd: rec.cwd,
    state: rec.state,
    createdAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_005_000,
    archived: false,
    origin: "user" as const,
  });

  const emitCoordinator = (
    nextLocal: "online" | "offline" | "error",
    nextRemote: "online" | "offline" | "error",
  ) => {
    localStatus = nextLocal;
    remoteStatus = nextRemote;
    streamListener?.({
      seq: Date.now(),
      flushedAt: Date.now(),
      events: [
        {
          type: "workbench:snapshot",
          timestamp: Date.now(),
          payload: {
            deviceId: "dev-test",
            publicKeyPem: "pk-test",
            hubConnected: true,
            nodes: [
              {
                id: "local-private",
                name: "This Machine (Local)",
                kind: "local-private",
                status: localStatus,
              },
              {
                id: "hub:remote",
                name: "Remote Linux",
                kind: "hub",
                status: remoteStatus,
              },
            ],
          },
        },
      ],
    });
  };

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-test",
          publicKeyPem: "pk-test",
          hubConnected: true,
          nodes: [
            {
              id: "local-private",
              name: "This Machine (Local)",
              kind: "local-private",
              status: localStatus,
            },
            {
              id: "hub:remote",
              name: "Remote Linux",
              kind: "hub",
              status: remoteStatus,
            },
          ],
        },
      }),
    },
    stream: {
      onBatch: (cb: (batch: ElectronStreamBatch) => void) => {
        streamListener = cb;
        return () => {
          streamListener = undefined;
        };
      },
    },
    workspaces: {
      list: async ({ nodeId }: { nodeId: string }) => ({
        ok: true,
        data: {
          items: [
            {
              path:
                nodeId === "hub:remote"
                  ? "/home/remote/project/metis"
                  : "/Users/local/project/other",
              name: nodeId === "hub:remote" ? "metis" : "other",
            },
          ],
        },
      }),
    },
    models: {
      list: async () => ({ ok: true, data: { models: [] } }),
    },
    sessions: {
      follow: async (req: { nodeId: string; sessionId: string }) => {
        followCalls.push(req);
        if (opts?.onFollowSession) {
          return await opts.onFollowSession(req);
        }
        return { ok: true };
      },
      unfollow: async (req: { nodeId: string; sessionId: string }) => {
        unfollowCalls.push(req);
        return { ok: true };
      },
    },
    chat: {
      history: async (req: { nodeId: string; sessionId: string }) => {
        chatHistoryCalls.push(req);
        return { ok: true, data: { messages: [] } };
      },
    },
    runtime: {
      sessions: async ({ nodeId }: { nodeId: string }) => {
        sessionListCalls.push(nodeId);
        if (nodeId === "hub:remote") {
          remoteSessionsCallCount += 1;
          opts?.onRemoteSessionsListed?.(remoteSessionsCallCount);
        }
        if (
          nodeId === "hub:remote" &&
          opts?.delayRemoteSessionsOnce &&
          !delayedOnceUsed
        ) {
          delayedOnceUsed = true;
          const snapshotBeforeDelay = [
            ...(sessionsByNode.get(nodeId) ?? []),
          ];
          opts.delayRemoteSessionsOnce.onStarted?.();
          await opts.delayRemoteSessionsOnce.promise;
          if (opts.delayRemoteSessionsOnce.beforeDispatch) {
            return {
              ok: true,
              data: { sessions: snapshotBeforeDelay.map(makeSummary) },
            };
          }
        }
        return {
          ok: true,
          data: {
            sessions: (sessionsByNode.get(nodeId) ?? []).map(makeSummary),
          },
        };
      },
      sessionEvents: async ({
        nodeId,
        sessionId,
      }: {
        nodeId: string;
        sessionId: string;
      }) => {
        sessionEventsCalls.push({ nodeId, sessionId });
        const found = (sessionsByNode.get(nodeId) ?? []).find(
          (s) => s.sessionId === sessionId,
        );
        if (!found) {
          return {
            ok: false,
            code: "SESSION_NOT_FOUND",
            error: `Unknown ACP session: ${sessionId}`,
          };
        }
        return {
          ok: true,
          data: {
            sessionId: found.sessionId,
            session: makeSummary(found),
            state: found.state,
            lastSeq: 1,
            events: [
              {
                seq: 1,
                timestamp: 1_700_000_005_000,
                kind: "user_message",
                text: found.text,
              },
            ],
          },
        };
      },
    },
    work: {
      bridge: async ({ nodeId }: { nodeId: string }) => {
        workBridgeCallCount += 1;
        if (opts?.onWorkBridgeFetch) {
          return {
            ok: true,
            data: await opts.onWorkBridgeFetch(nodeId, workBridgeCallCount),
          };
        }
        return {
          ok: true,
          data:
            nodeId === "hub:remote"
              ? remoteBridgePayload
              : makeWorkBridgePayload(),
        };
      },
      bind: async ({
        nodeId,
        action,
        sessionId,
        workId,
      }: {
        nodeId: string;
        action: "bind" | "unbind";
        sessionId: string;
        workId?: WorkId;
      }) => {
        if (nodeId === "hub:remote") {
          const next = { ...remoteBridgePayload.sessionBindings };
          if (action === "unbind") {
            delete next[sessionId];
          } else if (workId) {
            next[sessionId] = workId;
          }
          remoteBridgePayload = {
            ...remoteBridgePayload,
            sessionBindings: next,
          };
        }
        return {
          ok: true,
          data: {
            ok: true as const,
            action,
            sessionId,
            workId: action === "bind" ? (workId ?? null) : null,
            bound: action === "bind",
            sessionBindings: remoteBridgePayload.sessionBindings,
          },
        };
      },
      dispatch: async ({
        nodeId,
        title,
        cwd,
      }: {
        nodeId: string;
        title: string;
        cwd: string;
      }) => {
        const sid = "acp-agy-dispatched-remote-1";
        const workId = "wrk_dispatched_remote_1" as WorkId;
        const rec: FakeSessionRecord = {
          sessionId: sid,
          title,
          cwd,
          state: "idle",
          text: `Prompt for ${title}`,
        };
        sessionsByNode.set(nodeId, [...(sessionsByNode.get(nodeId) ?? []), rec]);
        if (nodeId === "hub:remote") {
          remoteBridgePayload = makeWorkBridgePayload({
            sessionBindings: {
              ...remoteBridgePayload.sessionBindings,
              [sid]: workId,
            },
          });
        }
        const response: WorkDispatchResponse = {
          ok: true,
          sessionId: sid,
          cwd,
          work: makeWorkRecord(workId, title),
          run: {
            id: "run_dispatched_remote_1",
            workId,
            kind: "execute",
            executorId: `session:${sid}`,
            status: "running",
            inputsDelivered: 0,
            inputsRead: 0,
            spawnsUsed: 0,
            contextWatermark: 0,
            summary: "dispatched:orchestrator",
            startedAt: "2026-12-26T14:35:30.000Z",
            endedAt: null,
          },
        };
        return { ok: true, data: response };
      },
    },
  } as unknown as ElectronDesktopApi;

  const dispose = () => {
    emitCoordinator("offline", "offline");
  };

  return {
    api,
    sessionsByNode,
    sessionListCalls,
    sessionEventsCalls,
    followCalls,
    unfollowCalls,
    chatHistoryCalls,
    emitCoordinator,
    setRemoteBridgePayload: (next: WorkBridgeResponse) => {
      remoteBridgePayload = next;
    },
    dispose,
  };
}

function renderPendingConversationPane(
  mockBridge: ReturnType<typeof createMockBridge>,
  snapshot: DesktopSnapshot,
): string {
  const props: ConversationPaneProps = {
    snapshot,
    session: null,
    activeWorkspace: snapshot.activeWorkspace,
    sidebarOpen: true,
    onRenameSession: () => {},
    onArchiveToggle: () => {},
    onCreateSession: () => {},
    onPickProjectFolder: () => {},
    onCompactContext: () => {},
    onSendPrompt: () => {},
    onStopRun: () => {},
    onRemoveQueued: () => {},
    onResolveApproval: () => {},
    onAnswerQuestion: () => {},
    onReconnectHost: () => {},
  };
  return renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: mockBridge,
          snapshot,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(ConversationPane, props),
      ),
    ),
  );
}

test("dispatchWork on non-first host hydrates target host and opening the bound session never hits local-private", async () => {
  const staleHydrateStarted = createDeferred();
  const staleHydrateGate = createDeferred();
  const harness = createMultiHostHarness({
    delayRemoteSessionsOnce: {
      promise: staleHydrateGate.promise,
      onStarted: () => staleHydrateStarted.resolve(),
      beforeDispatch: true,
    },
  });
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await staleHydrateStarted.promise;

    const dispatched = await bridge.dispatchWork!("hub:remote", {
      title: "Fix background work session open",
      cwd: "/home/remote/project/metis",
      prompt: "Fix background work session open",
    });
    assert.equal(dispatched.ok, true);
    const sid = dispatched.data!.sessionId;

    // Release the pre-dispatch stale hydrate right as the user clicks the bound session from the Work card.
    const selectPromise = bridge.selectSession(sid);
    staleHydrateGate.resolve();
    await selectPromise;

    const snap = await bridge.getSnapshot();
    const session = snap.sessions.find((s) => s.id === sid);
    assert.ok(session, "dispatched session must be present in snapshot.sessions");
    assert.equal(session.hostId, "hub:remote");
    assert.equal(snap.pendingSessionHostId, null);
    assert.equal(snap.sessionErrorsBySession?.[sid], undefined);
    assert.equal(snap.historyStatusBySession?.[sid], "ready");
    assert.equal(snap.messagesBySession[sid]?.length, 1);
    assert.equal(
      snap.messagesBySession[sid]?.[0]?.content,
      "Prompt for Fix background work session open",
    );
    assert.deepEqual(
      harness.sessionEventsCalls,
      [{ nodeId: "hub:remote", sessionId: sid }],
      "must poll sessionEvents ONLY on hub:remote, never local-private",
    );
  } finally {
    staleHydrateGate.resolve();
    harness.dispose();
  }
});

test("dispatchWork alone chains a follow-up hydrate when a stale pre-dispatch hydrate is already in flight", async () => {
  const staleHydrateStarted = createDeferred();
  const staleHydrateGate = createDeferred();
  const secondRemoteHydrate = createDeferred();
  const harness = createMultiHostHarness({
    delayRemoteSessionsOnce: {
      promise: staleHydrateGate.promise,
      onStarted: () => staleHydrateStarted.resolve(),
      beforeDispatch: true,
    },
    onRemoteSessionsListed: (count) => {
      if (count >= 2) secondRemoteHydrate.resolve();
    },
  });
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await staleHydrateStarted.promise;

    const dispatched = await bridge.dispatchWork!("hub:remote", {
      title: "Background hydrate follow-up",
      cwd: "/home/remote/project/metis",
      prompt: "Background hydrate follow-up",
    });
    assert.equal(dispatched.ok, true);
    const sid = dispatched.data!.sessionId;

    const sessionPresent = createDeferred();
    const unsub = bridge.subscribe((snap) => {
      if (snap.sessions.some((s) => s.id === sid)) {
        sessionPresent.resolve();
      }
    });
    try {
      staleHydrateGate.resolve();
      await secondRemoteHydrate.promise;
      await sessionPresent.promise;
    } finally {
      unsub();
    }

    const snap = await bridge.getSnapshot();
    const session = snap.sessions.find((s) => s.id === sid);
    assert.ok(
      session,
      "post-dispatch follow-up hydrate must add dispatched session to snapshot.sessions",
    );
    assert.equal(session.hostId, "hub:remote");
  } finally {
    staleHydrateGate.resolve();
    harness.dispose();
  }
});

test("selectSession resolves owning host from workByNode when work was dispatched externally and state.sessions is stale", async () => {
  const externalSid = "acp-agy-external-remote-1";
  const harness = createMultiHostHarness({
    remoteWorkBridge: makeWorkBridgePayload({
      sessionBindings: { [externalSid]: "wrk_ext_1" as WorkId },
    }),
  });
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await bridge.refreshLiveState();
    harness.sessionsByNode.set("hub:remote", [
      {
        sessionId: externalSid,
        title: "Externally dispatched task",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Hello from external work",
      },
    ]);
    await bridge.loadWorkBridge!("hub:remote");

    const beforeSelect = await bridge.getSnapshot();
    assert.equal(
      beforeSelect.sessions.some((s) => s.id === externalSid),
      false,
      "session is not yet hydrated in state.sessions",
    );

    await bridge.selectSession(externalSid);

    const afterSelect = await bridge.getSnapshot();
    const found = afterSelect.sessions.find((s) => s.id === externalSid);
    assert.ok(found);
    assert.equal(found.hostId, "hub:remote");
    assert.equal(afterSelect.sessionErrorsBySession?.[externalSid], undefined);
    assert.equal(afterSelect.historyStatusBySession?.[externalSid], "ready");
    assert.deepEqual(harness.sessionEventsCalls, [
      { nodeId: "hub:remote", sessionId: externalSid },
    ]);
  } finally {
    harness.dispose();
  }
});

test("selectSession with explicit hostId targets that host directly without probing local-private", async () => {
  const sid = "acp-agy-explicit-host-1";
  const harness = createMultiHostHarness();
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await bridge.refreshLiveState();
    harness.sessionListCalls.length = 0;

    harness.sessionsByNode.set("hub:remote", [
      {
        sessionId: sid,
        title: "Explicit host target",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Loaded via explicit hostId",
      },
    ]);

    await bridge.selectSession(sid, { hostId: "hub:remote" });

    const snap = await bridge.getSnapshot();
    assert.equal(snap.sessions.find((s) => s.id === sid)?.hostId, "hub:remote");
    assert.equal(snap.sessionErrorsBySession?.[sid], undefined);
    assert.deepEqual(harness.sessionListCalls, ["hub:remote"]);
    assert.deepEqual(harness.sessionEventsCalls, [
      { nodeId: "hub:remote", sessionId: sid },
    ]);
  } finally {
    harness.dispose();
  }
});

test("selectSession falls back to hydrating other online hosts when initial guessed host misses an unhydrated session", async () => {
  const sid = "acp-agy-unhinted-remote-1";
  const harness = createMultiHostHarness();
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await bridge.refreshLiveState();
    harness.sessionListCalls.length = 0;

    harness.sessionsByNode.set("hub:remote", [
      {
        sessionId: sid,
        title: "Unhinted remote session",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Recovered via multi-host fallback",
      },
    ]);

    await bridge.selectSession(sid);

    const snap = await bridge.getSnapshot();
    assert.equal(snap.sessions.find((s) => s.id === sid)?.hostId, "hub:remote");
    assert.equal(snap.sessionErrorsBySession?.[sid], undefined);
    assert.equal(snap.historyStatusBySession?.[sid], "ready");
    assert.deepEqual(
      harness.sessionEventsCalls,
      [{ nodeId: "hub:remote", sessionId: sid }],
      "must discover hub:remote via hydrate fallback BEFORE polling sessionEvents",
    );
  } finally {
    harness.dispose();
  }
});

test("M1: offline or degraded pending host exposes pendingSessionHostId and ConversationPane renders unreachable banner instead of infinite spinner", async () => {
  const sid = "acp-agy-offline-remote-1";
  const harness = createMultiHostHarness({
    remoteStatus: "offline",
  });
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await bridge.refreshLiveState();
    harness.sessionEventsCalls.length = 0;

    await bridge.selectSession(sid, { hostId: "hub:remote" });

    const snap = await bridge.getSnapshot();
    assert.equal(snap.activeSessionId, sid);
    assert.equal(snap.pendingSessionHostId, "hub:remote");
    assert.equal(snap.sessionErrorsBySession?.[sid], undefined);
    assert.deepEqual(
      harness.sessionEventsCalls,
      [],
      "offline owning host must not trigger wrong-host sessionEvents poll on local-private",
    );

    // Even without workByNode populated and with activeWorkspace pointing to online local-private,
    // ConversationPane must render "节点暂不可达" (not an infinite loading spinner).
    const mockBridge = createMockBridge("normal");
    const offlineRenderSnap: DesktopSnapshot = {
      ...snap,
      activeWorkspace: {
        hostId: "local-private",
        project: "other",
        cwd: "/Users/local/project/other",
      },
      workByNode: {},
    };
    const offlineHtml = renderPendingConversationPane(
      mockBridge,
      offlineRenderSnap,
    );
    assert.match(offlineHtml, /节点暂不可达/);
    assert.match(offlineHtml, /Remote Linux/);
    assert.doesNotMatch(offlineHtml, /正在加载对话内容/);

    // Degraded host status must also show unreachable banner instead of infinite loading spinner.
    const degradedRenderSnap: DesktopSnapshot = {
      ...offlineRenderSnap,
      hosts: offlineRenderSnap.hosts.map((h) =>
        h.id === "hub:remote" ? { ...h, status: "degraded" as const } : h,
      ),
    };
    const degradedHtml = renderPendingConversationPane(
      mockBridge,
      degradedRenderSnap,
    );
    assert.match(degradedHtml, /节点暂不可达/);
    assert.match(degradedHtml, /连接异常/);
    assert.doesNotMatch(degradedHtml, /正在加载对话内容/);

    // Minor #5: an unrelated offline activeWorkspace must NOT mask a real error from an online host.
    const onlineErrorSnap: DesktopSnapshot = {
      ...snap,
      activeSessionId: "acp-agy-deleted-on-online",
      pendingSessionHostId: null,
      activeWorkspace: {
        hostId: "local-private",
        project: "other",
        cwd: "/Users/local/project/other",
      },
      hosts: snap.hosts.map((h) =>
        h.id === "local-private"
          ? { ...h, status: "offline" as const }
          : { ...h, status: "online" as const },
      ),
      historyStatusBySession: {
        "acp-agy-deleted-on-online": "error",
      },
      sessionErrorsBySession: {
        "acp-agy-deleted-on-online":
          "Unknown ACP session: acp-agy-deleted-on-online",
      },
      workByNode: {},
    };
    const onlineErrorHtml = renderPendingConversationPane(
      mockBridge,
      onlineErrorSnap,
    );
    assert.match(onlineErrorHtml, /加载会话内容失败/);
    assert.match(onlineErrorHtml, /Unknown ACP session: acp-agy-deleted-on-online/);
    assert.doesNotMatch(onlineErrorHtml, /节点暂不可达/);
  } finally {
    harness.dispose();
  }
});

test("M2: rapid switch from DSH session A to unhydrated remote session B cancels A's follow, unfollows A, and cancels A's grace fallback before remote hydration", async () => {
  const localDshId = "dsh-local-a";
  const remoteAcpId = "acp-agy-remote-b";
  let followMode: "fail_slow" | "succeed_grace" = "fail_slow";
  const followAGate = createDeferred<{ ok: boolean; error?: string }>();
  const harness = createMultiHostHarness({
    localSessions: [
      {
        sessionId: localDshId,
        protocol: "dsh",
        engineId: "dsh",
        title: "Local DSH A",
        cwd: "/Users/local/project/other",
        state: "idle",
        text: "Local DSH",
      },
    ],
    onFollowSession: async (req) => {
      if (req.sessionId === localDshId) {
        if (followMode === "fail_slow") {
          return await followAGate.promise;
        }
        return { ok: true };
      }
      return { ok: true };
    },
  });
  const bridge = createElectronBridge(harness.api, {
    longPollWaitMs: 50,
    followSnapshotGraceMs: 15,
  });

  const baseSessions = harness.api.runtime!.sessions!;
  let activeRemoteGate: Deferred | null = null;
  let activeRemoteStarted: Deferred | null = null;
  harness.api.runtime!.sessions = async (req) => {
    if (req.nodeId === "hub:remote" && activeRemoteGate) {
      activeRemoteStarted?.resolve();
      await activeRemoteGate.promise;
    }
    return await baseSessions(req);
  };

  try {
    await bridge.refreshLiveState();

    harness.sessionsByNode.set("hub:remote", [
      {
        sessionId: remoteAcpId,
        title: "Remote B",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Hello B",
      },
    ]);

    // Sub-case 1: A is mid-follow (will fail) while B is actively suspended on remote hydration.
    activeRemoteGate = createDeferred();
    activeRemoteStarted = createDeferred();
    const selectA = bridge.selectSession(localDshId);
    const selectB = bridge.selectSession(remoteAcpId, { hostId: "hub:remote" });
    await activeRemoteStarted.promise;

    // Prior to releasing B's hydrate gate, A must ALREADY have been unfollowed and failing A must be ignored.
    assert.deepEqual(harness.unfollowCalls, [
      { nodeId: "local-private", sessionId: localDshId },
    ]);
    followAGate.resolve({ ok: false, error: "stale follow error" });
    await selectA;

    const midSnap = await bridge.getSnapshot();
    assert.equal(midSnap.activeSessionId, remoteAcpId);
    assert.equal(
      midSnap.sessionErrorsBySession?.[localDshId],
      undefined,
      "cancelled follow for A must not record stale session error while B is hydrating",
    );
    assert.deepEqual(
      harness.chatHistoryCalls,
      [],
      "cancelled follow for A must not trigger chat:history fallback while B is hydrating",
    );

    activeRemoteGate.resolve();
    await selectB;
    activeRemoteGate = null;
    activeRemoteStarted = null;

    // Sub-case 2: A's follow succeeds and arms snapshotGraceTimers, then user switches to a NEW
    // unhydrated remote session C whose hydrate stays blocked past followSnapshotGraceMs.
    const remoteAcpIdC = "acp-agy-remote-c";
    harness.sessionsByNode.set("hub:remote", [
      ...(harness.sessionsByNode.get("hub:remote") ?? []),
      {
        sessionId: remoteAcpIdC,
        title: "Remote C",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Hello C",
      },
    ]);
    followMode = "succeed_grace";
    harness.unfollowCalls.length = 0;
    await bridge.selectSession(localDshId);

    activeRemoteGate = createDeferred();
    activeRemoteStarted = createDeferred();
    const selectC = bridge.selectSession(remoteAcpIdC, { hostId: "hub:remote" });
    await activeRemoteStarted.promise;
    assert.deepEqual(harness.unfollowCalls, [
      { nodeId: "local-private", sessionId: localDshId },
    ]);

    // Wait past followSnapshotGraceMs (15ms) while C is STILL hydrating -> grace timer must have been cleared.
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(
      harness.chatHistoryCalls,
      [],
      "cleared snapshotGraceTimers must not fire stale chat:history fallback for A",
    );

    activeRemoteGate.resolve();
    await selectC;
    const finalSnap = await bridge.getSnapshot();
    assert.equal(finalSnap.activeSessionId, remoteAcpIdC);
    assert.equal(finalSnap.historyStatusBySession?.[remoteAcpIdC], "ready");
  } finally {
    followAGate.resolve({ ok: true });
    activeRemoteGate?.resolve();
    harness.dispose();
  }
});

test("M3a: when local-private reconnects before hub:remote for a pending unhinted remote session, local-private does not poison historyStatus and hub:remote recovers cleanly", async () => {
  const remoteSid = "acp-agy-reconnect-unhinted-1";
  const harness = createMultiHostHarness({
    localStatus: "offline",
    remoteStatus: "offline",
    remoteSessions: [
      {
        sessionId: remoteSid,
        title: "Unhinted Reconnect Remote Session",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Recovered unhinted after reconnect",
      },
    ],
  });
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  try {
    await bridge.refreshLiveState();

    // User selects UNHINTED remote session (no hostId) while both hosts are offline.
    await bridge.selectSession(remoteSid);

    // 1. local-private comes online FIRST -> must NOT guess local-private via nodeIdFor.
    const localHydrateDone = createDeferred();
    const unsubLocal = bridge.subscribe((snap) => {
      if (snap.hostHydrationByNode?.["local-private"]?.sessionsLoaded) {
        localHydrateDone.resolve();
      }
    });
    try {
      harness.emitCoordinator("online", "offline");
      await localHydrateDone.promise;
    } finally {
      unsubLocal();
    }

    const snapAfterLocal = await bridge.getSnapshot();
    assert.equal(snapAfterLocal.activeSessionId, remoteSid);
    assert.equal(snapAfterLocal.historyStatusBySession?.[remoteSid], undefined);
    assert.equal(snapAfterLocal.sessionErrorsBySession?.[remoteSid], undefined);
    assert.deepEqual(harness.sessionEventsCalls, []);

    // 2. hub:remote comes online -> hydrates remoteSid and auto-follows cleanly.
    const remoteReady = createDeferred();
    const unsubRemote = bridge.subscribe((snap) => {
      if (
        snap.sessions.some((s) => s.id === remoteSid) &&
        snap.historyStatusBySession?.[remoteSid] === "ready"
      ) {
        remoteReady.resolve();
      }
    });
    try {
      harness.emitCoordinator("online", "online");
      await remoteReady.promise;
    } finally {
      unsubRemote();
    }

    const snapAfterRemote = await bridge.getSnapshot();
    assert.equal(snapAfterRemote.pendingSessionHostId, null);
    assert.equal(snapAfterRemote.activeWorkspace?.hostId, "hub:remote");
    assert.equal(snapAfterRemote.historyStatusBySession?.[remoteSid], "ready");
    assert.deepEqual(harness.sessionEventsCalls, [
      { nodeId: "hub:remote", sessionId: remoteSid },
    ]);
  } finally {
    harness.dispose();
  }
});

test("M3b: when hub:remote reconnects for a pending session with offline cached messages, hydrateAndSync still auto-follows to reach ready", async () => {
  const remoteSid = "acp-agy-reconnect-remote-1";
  const cachedEntry: SessionHistoryCacheEntry = {
    schemaVersion: 2,
    hostId: "hub:remote",
    sessionId: remoteSid,
    protocol: "acp",
    watermark: { lastSeq: 1, updatedAtMs: 1_700_000_005_000 },
    messages: [
      {
        id: "cached-msg-1",
        seq: 1,
        role: "user",
        timestamp: "14:35",
        content: "Stale offline cached message",
      },
    ],
    cachedAtMs: 1_700_000_005_000,
  };
  const cacheMap = new Map<string, SessionHistoryCacheEntry>([
    [`hub:remote::${remoteSid}`, cachedEntry],
  ]);
  const memoryCache: SessionHistoryCacheAdapter = {
    getSync: (hostId, sessionId) =>
      cacheMap.get(`${hostId}::${sessionId}`) ?? null,
    get: async (hostId, sessionId) =>
      cacheMap.get(`${hostId}::${sessionId}`) ?? null,
    set: async (entry) => {
      cacheMap.set(`${entry.hostId}::${entry.sessionId}`, entry);
    },
    delete: async (hostId, sessionId) => {
      cacheMap.delete(`${hostId}::${sessionId}`);
    },
    clearHost: async (hostId) => {
      for (const key of [...cacheMap.keys()]) {
        if (key.startsWith(`${hostId}::`)) cacheMap.delete(key);
      }
    },
  };

  const harness = createMultiHostHarness({
    localStatus: "offline",
    remoteStatus: "offline",
    remoteSessions: [
      {
        sessionId: remoteSid,
        title: "Reconnect Remote Session",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Recovered after reconnect",
      },
    ],
  });
  const bridge = createElectronBridge(harness.api, {
    longPollWaitMs: 50,
    sessionHistoryCache: memoryCache,
  });

  try {
    await bridge.refreshLiveState();

    // User selects remote session with explicit hostId while both hosts are offline.
    // Offline cache populates messagesBySession[remoteSid] with markReady: false.
    await bridge.selectSession(remoteSid, { hostId: "hub:remote" });
    const snapOffline = await bridge.getSnapshot();
    assert.equal(snapOffline.messagesBySession[remoteSid]?.length, 1);
    assert.notEqual(snapOffline.historyStatusBySession?.[remoteSid], "ready");

    // 1. local-private comes online FIRST (does NOT own remoteSid).
    const localHydrateDone = createDeferred();
    const unsubLocal = bridge.subscribe((snap) => {
      if (snap.hostHydrationByNode?.["local-private"]?.sessionsLoaded) {
        localHydrateDone.resolve();
      }
    });
    try {
      harness.emitCoordinator("online", "offline");
      await localHydrateDone.promise;
    } finally {
      unsubLocal();
    }

    const snapAfterLocal = await bridge.getSnapshot();
    assert.equal(snapAfterLocal.activeSessionId, remoteSid);
    assert.notEqual(snapAfterLocal.historyStatusBySession?.[remoteSid], "error");
    assert.equal(snapAfterLocal.sessionErrorsBySession?.[remoteSid], undefined);
    assert.deepEqual(harness.sessionEventsCalls, []);

    // 2. hub:remote now comes online and hydrates remoteSid -> must auto-follow even though
    // offline cache already populated messagesBySession[remoteSid]!
    const remoteReady = createDeferred();
    const unsubRemote = bridge.subscribe((snap) => {
      if (
        snap.sessions.some((s) => s.id === remoteSid) &&
        snap.historyStatusBySession?.[remoteSid] === "ready"
      ) {
        remoteReady.resolve();
      }
    });
    try {
      harness.emitCoordinator("online", "online");
      await remoteReady.promise;
    } finally {
      unsubRemote();
    }

    const snapAfterRemote = await bridge.getSnapshot();
    assert.equal(snapAfterRemote.pendingSessionHostId, null);
    assert.equal(snapAfterRemote.activeWorkspace?.hostId, "hub:remote");
    assert.equal(snapAfterRemote.historyStatusBySession?.[remoteSid], "ready");
    assert.deepEqual(harness.sessionEventsCalls, [
      { nodeId: "hub:remote", sessionId: remoteSid },
    ]);
  } finally {
    harness.dispose();
  }
});

test("M4: optimistic work bindings survive stale rebind/dispatch bridges, prune on same-ms server confirmation, and clear on unbind", async () => {
  let currentNow = 1_700_000_100_000;
  let pendingFetchGate: Deferred | null = null;
  let pendingFetchStarted: Deferred | null = null;
  let nextBridgeResponse: WorkBridgeResponse = makeWorkBridgePayload();
  const harness = createMultiHostHarness({
    onWorkBridgeFetch: async (nodeId) => {
      if (nodeId === "hub:remote" && pendingFetchGate) {
        pendingFetchStarted?.resolve();
        await pendingFetchGate.promise;
      }
      return nextBridgeResponse;
    },
  });
  const bridge = createElectronBridge(harness.api, {
    longPollWaitMs: 50,
    now: () => currentNow,
  });

  try {
    await bridge.refreshLiveState();

    // Sub-case A: dispatchWork records optimistic binding; stale pre-dispatch fetch preserves it,
    // and same-ms server confirmation prunes it WITHOUT calling unbind.
    const staleDispatchGate = createDeferred();
    const staleDispatchStarted = createDeferred();
    pendingFetchGate = staleDispatchGate;
    pendingFetchStarted = staleDispatchStarted;
    nextBridgeResponse = makeWorkBridgePayload({ sessionBindings: {} });
    const staleBridgeLoad = bridge.loadWorkBridge!("hub:remote");
    await staleDispatchStarted.promise;

    currentNow += 10;
    const dispatched = await bridge.dispatchWork!("hub:remote", {
      title: "Same-ms binding prune",
      cwd: "/home/remote/project/metis",
      prompt: "Same-ms binding prune",
    });
    assert.equal(dispatched.ok, true);
    const sid = dispatched.data!.sessionId;
    const workId = dispatched.data!.work.id;

    // Release the pre-dispatch stale load -> must preserve the newer dispatched binding.
    staleDispatchGate.resolve();
    await staleBridgeLoad;
    pendingFetchGate = null;
    pendingFetchStarted = null;
    let snap = await bridge.getSnapshot();
    assert.equal(
      snap.workByNode?.["hub:remote"]?.bridge?.sessionBindings?.[sid],
      workId,
      "stale pre-dispatch loadWorkBridge must preserve newly dispatched optimistic binding",
    );

    // Server confirms exact workId within the SAME millisecond (currentNow unchanged).
    nextBridgeResponse = makeWorkBridgePayload({
      sessionBindings: { [sid]: workId },
    });
    await bridge.loadWorkBridge!("hub:remote");

    // Immediately load an empty payload in the SAME millisecond (NO unbind call!):
    // because the previous confirmation already pruned the hint, it must NOT resurrect sid.
    nextBridgeResponse = makeWorkBridgePayload({ sessionBindings: {} });
    await bridge.loadWorkBridge!("hub:remote");
    snap = await bridge.getSnapshot();
    assert.equal(
      snap.workByNode?.["hub:remote"]?.bridge?.sessionBindings?.[sid],
      undefined,
      "same-ms server confirmation must prune optimistic hint without needing unbind",
    );

    // Sub-case B: stale loadWorkBridge carrying wrk_old must NOT clobber a newer rebind to wrk_new.
    const wrkOld = "wrk_old" as WorkId;
    const wrkNew = "wrk_new" as WorkId;
    const staleRebindGate = createDeferred();
    const staleRebindStarted = createDeferred();
    pendingFetchGate = staleRebindGate;
    pendingFetchStarted = staleRebindStarted;
    nextBridgeResponse = makeWorkBridgePayload({
      sessionBindings: { [sid]: wrkOld },
    });
    const staleRebindLoad = bridge.loadWorkBridge!("hub:remote");
    await staleRebindStarted.promise;

    currentNow += 10;
    const rebound = await bridge.bindSessionToWork!("hub:remote", {
      action: "bind",
      sessionId: sid,
      workId: wrkNew,
    });
    assert.equal(rebound.ok, true);

    staleRebindGate.resolve();
    await staleRebindLoad;
    pendingFetchGate = null;
    pendingFetchStarted = null;
    snap = await bridge.getSnapshot();
    assert.equal(
      snap.workByNode?.["hub:remote"]?.bridge?.sessionBindings?.[sid],
      wrkNew,
      "stale loadWorkBridge with wrk_old must NOT overwrite newer rebind to wrk_new",
    );

    // Sub-case C: explicit unbind prunes an unconfirmed optimistic hint directly.
    const unbound = await bridge.bindSessionToWork!("hub:remote", {
      action: "unbind",
      sessionId: sid,
    });
    assert.equal(unbound.ok, true);
    nextBridgeResponse = makeWorkBridgePayload({ sessionBindings: {} });
    await bridge.loadWorkBridge!("hub:remote");
    snap = await bridge.getSnapshot();
    assert.equal(
      snap.workByNode?.["hub:remote"]?.bridge?.sessionBindings?.[sid],
      undefined,
      "unbind must directly clear optimistic hint",
    );
  } finally {
    pendingFetchGate?.resolve();
    harness.dispose();
  }
});

test("m1 & deleted session: gated rapid double-click on unhydrated session keeps hydration guard intact and truly deleted session surfaces error cleanly", async () => {
  const sid = "acp-agy-double-click-1";
  const deletedSid = "acp-agy-deleted-forever";
  const harness = createMultiHostHarness();
  const bridge = createElectronBridge(harness.api, { longPollWaitMs: 50 });

  const baseSessions = harness.api.runtime!.sessions!;
  let activeGate: Deferred | null = null;
  let activeGateStarted: Deferred | null = null;
  let returnEmptyOnce = false;
  harness.api.runtime!.sessions = async (req) => {
    if (req.nodeId === "hub:remote" && activeGate) {
      const gate = activeGate;
      activeGate = null;
      activeGateStarted?.resolve();
      await gate.promise;
      if (returnEmptyOnce) {
        returnEmptyOnce = false;
        return { ok: true, data: { sessions: [] } };
      }
    }
    return await baseSessions(req);
  };

  try {
    await bridge.refreshLiveState();

    harness.sessionsByNode.set("hub:remote", [
      {
        sessionId: sid,
        title: "Double click target",
        cwd: "/home/remote/project/metis",
        state: "idle",
        text: "Double click loaded",
      },
    ]);

    // Gate the first remote hydrate (which returns stale empty list) so `first` exits `finally`
    // before `second` completes its retry pass; only ONE sessionEvents poll should occur.
    const firstHydrateGate = createDeferred();
    const firstHydrateStarted = createDeferred();
    activeGate = firstHydrateGate;
    activeGateStarted = firstHydrateStarted;
    returnEmptyOnce = true;

    const first = bridge.selectSession(sid, { hostId: "hub:remote" });
    await firstHydrateStarted.promise;
    const second = bridge.selectSession(sid, { hostId: "hub:remote" });
    firstHydrateGate.resolve();
    await Promise.all([first, second]);

    const snapAfterDouble = await bridge.getSnapshot();
    assert.equal(snapAfterDouble.activeSessionId, sid);
    assert.equal(snapAfterDouble.historyStatusBySession?.[sid], "ready");
    assert.equal(snapAfterDouble.sessionErrorsBySession?.[sid], undefined);
    assert.deepEqual(
      harness.sessionEventsCalls,
      [{ nodeId: "hub:remote", sessionId: sid }],
      "rapid double-click must only follow/poll the session once",
    );

    // Selecting a truly nonexistent/deleted session surfaces SESSION_NOT_FOUND cleanly.
    await bridge.selectSession(deletedSid, { hostId: "hub:remote" });
    const snapAfterDeleted = await bridge.getSnapshot();
    assert.equal(snapAfterDeleted.historyStatusBySession?.[deletedSid], "error");
    assert.match(
      snapAfterDeleted.sessionErrorsBySession?.[deletedSid] ?? "",
      /Unknown ACP session: acp-agy-deleted-forever/,
    );
  } finally {
    activeGate?.resolve();
    harness.dispose();
  }
});

test("findSessionHostInWorkByNode covers all WorkBridge fields with null safety", () => {
  const pendingItem: BridgePendingInteractionDto = {
    id: "pi_1",
    kind: "session_approval",
    blocking: true,
    prompt: "Approve tool call",
    impact: "Runs local command",
    source: {
      sessionId: "acp-agy-pending",
      subagentId: "acp-agy-pending-sub",
    },
    payload: {
      kind: "approval",
      requestId: "req_1",
      toolName: "run_command",
      command: "pnpm test",
      reason: "Run tests",
      riskLevel: "write",
    },
    actions: [],
    createdAt: "2026-12-26T00:00:00.000Z",
  };

  const standaloneNode = makeWorkBridgeNode(
    "wrk_standalone" as WorkId,
    "Standalone Work",
    ["acp-agy-standalone"],
    [
      {
        sessionId: "acp-agy-standalone-sub",
        parentSessionId: "acp-agy-standalone-parent",
        label: "Explorer",
      },
    ],
  );
  const clusterNode = makeWorkBridgeNode(
    "wrk_cluster_node" as WorkId,
    "Cluster Node Work",
    ["acp-agy-cluster-node"],
    [
      {
        sessionId: "acp-agy-cluster-node-sub",
        parentSessionId: "acp-agy-cluster-node-parent",
        label: "Reviewer",
      },
    ],
  );

  const workByNode: NonNullable<DesktopSnapshot["workByNode"]> = {
    "local-private": {
      status: "ready",
      // Simulate partial legacy payload with missing nested fields (m3 null safety).
      bridge: {
        ...makeWorkBridgePayload(),
        pendingInteractions: [
          {} as unknown as BridgePendingInteractionDto,
        ],
        standaloneWorks: [
          {} as unknown as WorkBridgeNodeDto,
        ],
        connectedClusters: [
          { id: "c_partial", title: "Partial" } as unknown as WorkBridgeResponse["connectedClusters"][number],
        ],
      },
    },
    "hub:remote": {
      status: "ready",
      bridge: makeWorkBridgePayload({
        sessionBindings: { "acp-agy-bound": "wrk_1" as WorkId },
        coordinatorSessions: { metis: "acp-agy-coord" },
        pendingInteractions: [pendingItem],
        standaloneWorks: [standaloneNode],
        connectedClusters: [
          {
            id: "cluster_1",
            title: "Cluster 1",
            nodes: [clusterNode],
            edges: [],
            workspaces: ["metis"],
            subtaskProgress: { done: 0, total: 1 },
            boundSessions: [
              {
                sessionId: "acp-agy-cluster-top",
                title: "Cluster Top",
                state: "running",
              },
            ],
            activeSubagents: [
              {
                sessionId: "acp-agy-cluster-sub",
                parentSessionId: "acp-agy-cluster-parent",
                label: "Worker",
                state: "running",
              },
            ],
          },
        ],
        recentAutonomousFeed: [
          {
            id: "feed_1",
            ts: "2026-12-26T00:00:00.000Z",
            kind: "session",
            summary: "Started",
            sessionId: "acp-agy-feed",
          },
        ],
      }),
    },
  };

  for (const sid of [
    "acp-agy-bound",
    "acp-agy-coord",
    "acp-agy-pending",
    "acp-agy-pending-sub",
    "acp-agy-standalone",
    "acp-agy-standalone-sub",
    "acp-agy-standalone-parent",
    "acp-agy-cluster-top",
    "acp-agy-cluster-sub",
    "acp-agy-cluster-parent",
    "acp-agy-cluster-node",
    "acp-agy-cluster-node-sub",
    "acp-agy-cluster-node-parent",
    "acp-agy-feed",
  ]) {
    assert.equal(
      findSessionHostInWorkByNode(workByNode, sid),
      "hub:remote",
      `expected hub:remote for ${sid}`,
    );
  }
  assert.equal(
    findSessionHostInWorkByNode(workByNode, "acp-agy-unknown"),
    undefined,
  );
});
