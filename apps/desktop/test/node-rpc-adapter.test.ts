import assert from "node:assert/strict";
import test from "node:test";
import {
  MetisRemoteInvokeError,
  type MetisNodeHandle,
  type MetisRemoteStream,
  type MetisWaterfallHandler,
  type MetisWaterfallMeta,
  type NodeConnectionConfig,
  type NodeConnectionState,
} from "@metis/dsh-adapter";
import {
  NodeStreamManager,
  buildSessionAddress,
  createNodeRpcAdapter,
  parseLocalServerReadinessLine,
  readFirstStreamFrame,
  resolveWorkspaceCwd,
  type DesktopConfig,
  type DesktopNodeItem,
  type NodeConnectionPoolLike,
  type StreamEvent,
} from "../dist/main.js";

interface FakeStreamCtrl<TOut = unknown, TIn = unknown> {
  readonly stream: MetisRemoteStream<TOut, TIn>;
  readonly sent: TIn[];
  readonly isDisposed: () => boolean;
  push(frame: TOut): void;
}

function createFakeStream<TOut = unknown, TIn = unknown>(
  initial: TOut[] = [],
): FakeStreamCtrl<TOut, TIn> {
  const queue: TOut[] = [...initial];
  const sent: TIn[] = [];
  let waiter: (() => void) | undefined;
  let done = false;
  let disposed = false;
  const wake = () => {
    waiter?.();
    waiter = undefined;
  };
  const stream: MetisRemoteStream<TOut, TIn> = {
    send(item: TIn) {
      sent.push(item);
    },
    end() {
      done = true;
      wake();
    },
    dispose() {
      disposed = true;
      done = true;
      wake();
    },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          while (queue.length === 0 && !done)
            await new Promise<void>((r) => {
              waiter = r;
            });
          return queue.length > 0
            ? { done: false, value: queue.shift()! }
            : { done: true, value: undefined };
        },
        async return() {
          disposed = true;
          done = true;
          wake();
          return { done: true, value: undefined };
        },
      };
    },
  };
  return {
    stream,
    sent,
    isDisposed: () => disposed,
    push(frame: TOut) {
      if (!done) {
        queue.push(frame);
        wake();
      }
    },
  };
}

function createFakeHandle(
  nodeId: string,
  opts: {
    invoke?: (
      service: string,
      method: string,
      args: readonly unknown[],
    ) => unknown;
    openStream?: (
      service: string,
      method: string,
      args: readonly unknown[],
    ) => MetisRemoteStream<unknown, unknown>;
    fetchJson?: (path: string, init?: RequestInit) => unknown;
    fetchText?: (path: string) => string;
    initialState?: NodeConnectionState;
  } = {},
) {
  const stateListeners = new Set<(state: NodeConnectionState) => void>();
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const waterfalls = new Map<string, MetisWaterfallHandler<unknown, unknown>>();
  let state: NodeConnectionState = opts.initialState ?? "connected";
  let disposed = false;
  const handle: MetisNodeHandle = {
    nodeId,
    getState: () => state,
    onStateChange: (cb) => {
      stateListeners.add(cb);
      return () => {
        stateListeners.delete(cb);
      };
    },
    async invoke<T = unknown>(
      s: string,
      m: string,
      a: readonly unknown[] = [],
    ): Promise<T> {
      return (await (opts.invoke
        ? opts.invoke(s, m, a)
        : { service: s, method: m, args: a })) as T;
    },
    openStream<TOut = unknown, TIn = unknown>(
      s: string,
      m: string,
      a: readonly unknown[] = [],
    ) {
      return (
        opts.openStream ? opts.openStream(s, m, a) : createFakeStream().stream
      ) as MetisRemoteStream<TOut, TIn>;
    },
    onEvent(name, cb) {
      const b = eventListeners.get(name) ?? new Set();
      eventListeners.set(name, b);
      b.add(cb);
      return () => {
        b.delete(cb);
      };
    },
    onWaterfall(name, handler) {
      waterfalls.set(name, handler as MetisWaterfallHandler<unknown, unknown>);
      return () => {
        waterfalls.delete(name);
      };
    },
    async fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
      return (opts.fetchJson ? await opts.fetchJson(path, init) : {}) as T;
    },
    async fetchText(path: string): Promise<string> {
      return opts.fetchText ? opts.fetchText(path) : "";
    },
    async dispose() {
      disposed = true;
      state = "disconnected";
      stateListeners.clear();
      eventListeners.clear();
      waterfalls.clear();
    },
  };
  return {
    handle,
    isDisposed: () => disposed,
    setState: (next: NodeConnectionState) => {
      state = next;
      for (const listener of [...stateListeners]) listener(next);
    },
    subscribedEvents: () => [...eventListeners.keys()],
    emitEvent: (name: string, ...args: unknown[]) => {
      for (const fn of eventListeners.get(name) ?? []) fn(...args);
    },
    triggerWaterfall: (
      name: string,
      payload: unknown,
      meta: MetisWaterfallMeta = {},
    ) => {
      const fn = waterfalls.get(name);
      assert.ok(fn, `missing waterfall handler for ${name}`);
      return fn(payload, meta);
    },
  };
}

function createFakePool(
  factory: (cfg: NodeConnectionConfig) => ReturnType<typeof createFakeHandle>,
) {
  const handles = new Map<string, ReturnType<typeof createFakeHandle>>();
  let poolDisposed = false;
  const pool: NodeConnectionPoolLike = {
    async connectNode(config) {
      const c = factory(config);
      handles.set(config.nodeId, c);
      return c.handle;
    },
    getNode: (nodeId) => handles.get(nodeId)?.handle,
    listNodeIds: () => [...handles.keys()],
    async disconnectNode(nodeId) {
      const e = handles.get(nodeId);
      handles.delete(nodeId);
      await e?.handle.dispose();
    },
    async dispose() {
      poolDisposed = true;
      const all = [...handles.values()];
      handles.clear();
      await Promise.all(all.map((e) => e.handle.dispose()));
    },
  };
  return { pool, handles, isDisposed: () => poolDisposed };
}

const SAMPLE_CONFIG: DesktopConfig = {
  version: 1,
  deviceId: "desktop-test",
  deviceLabel: "Test Desktop",
  publicKeyPem: "PUBLIC",
  privateKeyPem: "PRIVATE",
  hubUrl: "https://hub.example.com",
  directNodes: [],
  enableLocalPrivate: true,
};

const SAMPLE_NODES: readonly DesktopNodeItem[] = [
  {
    id: "local-private",
    name: "Local",
    kind: "local-private",
    platform: "linux",
    status: "online",
    tags: ["local"],
    baseUrl: "http://127.0.0.1:4310",
  },
  {
    id: "hub:sleeping",
    name: "Offline",
    kind: "hub",
    platform: "linux",
    status: "offline",
    tags: [],
    baseUrl: "https://hub.example.com/nodes/sleeping",
  },
  {
    id: "direct:offline-box",
    name: "Offline Direct",
    kind: "direct",
    platform: "linux",
    status: "offline",
    tags: ["direct"],
    baseUrl: "http://10.0.0.99:4790",
  },
];

test("parseLocalServerReadinessLine handles API-only listening and legacy dsh web lines", () => {
  assert.deepEqual(
    parseLocalServerReadinessLine(
      "[metis-server] listening: http://127.0.0.1:4790",
    ),
    { originUrl: "http://127.0.0.1:4790" },
  );
  assert.deepEqual(
    parseLocalServerReadinessLine("dsh web: http://127.0.0.1:4790/?token=abc"),
    {
      authenticatedUrl: "http://127.0.0.1:4790/?token=abc",
      originUrl: "http://127.0.0.1:4790",
    },
  );
  assert.equal(parseLocalServerReadinessLine("unrelated"), undefined);
});

test("dispatches real DSH 0.2.2-rc.5 RPCs, streams, HTTP diff/markdown, and errors", async () => {
  const wsStream = createFakeStream([
    {
      type: "baseline",
      value: {
        items: [{ workspaceId: "w1" }],
        archivedSessionIds: ["s0"],
        pinnedSessionIds: ["s1"],
      },
    },
  ]);
  const mcpStream = createFakeStream([
    [{ name: "github", configured: true, status: { state: "ready" } }],
  ]);
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        if (
          method === "archiveSession" &&
          (args[0] as Record<string, unknown>).sessionId === "busy"
        ) {
          throw new MetisRemoteInvokeError(
            "workspace/session-active",
            "Session is active",
          );
        }
        return { service, method, args };
      },
      openStream: (s, m) =>
        s === "workspace" && m === "follow"
          ? wsStream.stream
          : s === "mcpManager" && m === "watch"
            ? mcpStream.stream
            : createFakeStream().stream,
      fetchJson: (path) => {
        if (path.startsWith("/api/changes.summary?sessionId=s1&seq=4"))
          return {
            turn: 2,
            files: [{ path: "a.ts", display: "a.ts", added: 1, deleted: 0 }],
            total: 1,
            added: 1,
            deleted: 0,
          };
        if (path.startsWith("/api/changes.diff?sessionId=s1&seq=4&index=0"))
          return {
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                lines: ["+hi"],
              },
            ],
          };
        throw new Error("HTTP 404 Not Found");
      },
      fetchText: (path) => `# Export ${path}`,
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-1",
  });

  assert.deepEqual(
    await adapter.call("local-private", "workspaces:list", {
      nodeId: "local-private",
    }),
    {
      ok: true,
      data: {
        items: [{ workspaceId: "w1" }],
        archivedSessionIds: ["s0"],
        pinnedSessionIds: ["s1"],
      },
    },
  );
  assert.equal(wsStream.isDisposed(), true);
  assert.deepEqual(
    await adapter.call("local-private", "workspaces:browseDir", {
      nodeId: "local-private",
      path: "/srv/repo",
    }),
    {
      ok: true,
      data: { service: "directoryPicker", method: "list", args: ["/srv/repo"] },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "workspaces:browseDir", {
      nodeId: "local-private",
    }),
    {
      ok: true,
      data: { service: "directoryPicker", method: "list", args: [undefined] },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "sessions:create", {
      nodeId: "local-private",
      workspaceId: "w1",
      cwd: "/ignored",
    }),
    {
      ok: true,
      data: {
        service: "session",
        method: "create",
        args: [{ workspaceId: "w1" }],
      },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "sessions:archive", {
      nodeId: "local-private",
      sessionId: "s1",
      force: true,
    }),
    {
      ok: true,
      data: {
        service: "workspace",
        method: "archiveSession",
        args: [{ sessionId: "s1", stopActivity: true }],
      },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "sessions:reorder", {
      nodeId: "local-private",
      workspaceId: "w1",
      sessionId: "s2",
      beforeSessionId: "s1",
    }),
    {
      ok: true,
      data: {
        service: "workspace",
        method: "insertSessionBefore",
        args: [{ workspaceId: "w1", sessionId: "s2", beforeSessionId: "s1" }],
      },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "chat:history", {
      nodeId: "local-private",
      sessionId: "s1",
    }),
    {
      ok: true,
      data: {
        service: "session",
        method: "events",
        args: [{ address: { kind: "session", sessionId: "s1" } }],
      },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "chat:exportMarkdown", {
      nodeId: "local-private",
      sessionId: "s1",
    }),
    { ok: true, data: "# Export /api/session.markdown?sessionId=s1" },
  );
  assert.deepEqual(
    await adapter.call("local-private", "mcp:status", {
      nodeId: "local-private",
    }),
    {
      ok: true,
      data: [{ name: "github", configured: true, status: { state: "ready" } }],
    },
  );
  assert.equal(mcpStream.isDisposed(), true);
  assert.deepEqual(
    await adapter.call("local-private", "workspace:files", {
      nodeId: "local-private",
      sessionId: "s1",
      dir: ".",
    }),
    {
      ok: true,
      data: { service: "workspaceFiles", method: "list", args: ["s1", "."] },
    },
  );
  assert.deepEqual(
    await adapter.call("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "s1",
    }),
    {
      ok: true,
      data: {
        scope: "working-tree",
        isGitRepo: false,
        total: 0,
        added: 0,
        deleted: 0,
        files: [],
      },
    },
  );
  const diffRes = await adapter.call<{
    scope: string;
    turnSeq: number;
    files: Array<{ diff?: unknown }>;
  }>("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    seq: 4,
  });
  assert.equal(diffRes.ok, true);
  if (diffRes.ok) {
    assert.equal(diffRes.data.scope, "turn");
    assert.equal(diffRes.data.turnSeq, 4);
    assert.ok(diffRes.data.files[0]?.diff);
  }
  const turnDiffRes = await adapter.call<{
    scope: string;
    turnSeq: number;
    files: Array<{ diff?: unknown }>;
  }>("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    mode: "turn",
    seq: 4,
  });
  assert.equal(turnDiffRes.ok, true);
  if (turnDiffRes.ok) {
    assert.equal(turnDiffRes.data.scope, "turn");
    assert.equal(turnDiffRes.data.turnSeq, 4);
    assert.ok(turnDiffRes.data.files[0]?.diff);
  }
  assert.deepEqual(
    await adapter.call("local-private", "sessions:archive", {
      nodeId: "local-private",
      sessionId: "busy",
    }),
    { ok: false, error: "Session is active", code: "workspace/session-active" },
  );
  assert.deepEqual(
    await adapter.call("direct:offline-box", "sessions:list", {
      nodeId: "direct:offline-box",
    }),
    { ok: false, error: "Node direct:offline-box is offline", code: "NODE_OFFLINE" },
  );
  // Hub nodes are NOT blindly blocked by stale poll snapshots when a baseUrl is available
  assert.equal(
    (await adapter.call("hub:sleeping", "sessions:list", {
      nodeId: "hub:sleeping",
    })).ok,
    true,
  );
  await adapter.dispose();
});

test("handles session follow, bidirectional terminal PTY, waterfalls, and clean teardown", async () => {
  const events: StreamEvent[] = [];
  const followStreams: FakeStreamCtrl[] = [];
  let termStream!: FakeStreamCtrl;
  const invoked: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        return service === "terminal" && method === "create"
          ? { id: "t-1", state: "running" }
          : { ok: true };
      },
      openStream: (s, m) => {
        if (s === "session" && m === "follow") {
          const st = createFakeStream();
          followStreams.push(st);
          return st.stream;
        }
        if (s === "terminal" && m === "attach") {
          termStream = createFakeStream();
          return termStream.stream;
        }
        return createFakeStream().stream;
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (e) => events.push(e),
    now: () => 1000,
    nextId: () => "gen-1",
  });

  await adapter.call("local-private", "sessions:follow", {
    nodeId: "local-private",
    sessionId: "s-1",
  });
  const fake = fakePool.handles.get("local-private")!;
  assert.equal(fake.subscribedEvents().includes("conversation.delta"), false);
  followStreams[0]!.push({ type: "snapshot", header: { id: "s-1" } });
  followStreams[0]!.push({
    type: "assistant-stream",
    frame: { type: "chunk", chunk: { text: "hello" } },
  });
  followStreams[0]!.push({
    type: "assistant-stream",
    frame: { type: "end", outcome: { kind: "committed" } },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(
    events.map((e) => e.type),
    ["session.snapshot", "conversation.delta", "assistant.stepEnd"],
  );

  await adapter.call("local-private", "sessions:follow", {
    nodeId: "local-private",
    sessionId: "s-2",
  });
  assert.equal(followStreams[0]!.isDisposed(), true);

  fake.emitEvent("api-session/error", "s-2", {
    message: "Quota exceeded",
    code: 429,
  });
  fake.emitEvent("api-session/status", "s-2", true);
  const errEv = events.find((e) => e.type === "session.error");
  assert.deepEqual(errEv, {
    type: "session.error",
    nodeId: "local-private",
    sessionId: "s-2",
    timestamp: 1000,
    payload: {
      message: "Quota exceeded",
      raw: { message: "Quota exceeded", code: 429 },
    },
  });
  assert.equal(Array.isArray(errEv?.payload), false);
  assert.deepEqual(
    events.find((e) => e.type === "session.status"),
    {
      type: "session.status",
      nodeId: "local-private",
      sessionId: "s-2",
      timestamp: 1000,
      payload: { sessionId: "s-2", running: true },
    },
  );

  const apPromise = fake.triggerWaterfall(
    "approval/request",
    { toolName: "bash", callId: "ap-1", reason: "run" },
    { agentId: "s-2" },
  );
  assert.deepEqual(
    await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "s-2",
      approvalId: "ap-1",
      decision: "allow_once",
    }),
    { ok: true, data: { resolved: true } },
  );
  assert.equal(await apPromise, "allowed-once");
  const qPromise = fake.triggerWaterfall(
    "user-questions/request",
    {
      wait: { callId: "q-1" },
      questions: [{ id: "q1", question: "Pick?", options: [{ label: "Yes" }] }],
    },
    { agentId: "s-2" },
  );
  await adapter.call("local-private", "attention:respondQuestion", {
    nodeId: "local-private",
    sessionId: "s-2",
    questionId: "q-1",
    answer: "Yes",
  });
  assert.deepEqual(await qPromise, {
    answers: [{ id: "q1", selected: ["Yes"] }],
  });
  await adapter.call("local-private", "terminal:open", {
    nodeId: "local-private",
    sessionId: "s-2",
    terminalId: "t-1",
    cols: 80,
    rows: 24,
  });
  await adapter.call("local-private", "terminal:write", {
    nodeId: "local-private",
    terminalId: "t-1",
    data: "ls\n",
  });
  await adapter.call("local-private", "terminal:resize", {
    nodeId: "local-private",
    terminalId: "t-1",
    cols: 120,
    rows: 40,
  });
  assert.deepEqual(termStream.sent, [
    { type: "write", sequence: 1, data: "ls\n", typed: true },
    { type: "resize", sequence: 2, cols: 120, rows: 40 },
  ]);
  termStream.push({ type: "output", sequence: 1, data: "file.txt\r\n" });
  termStream.push({
    type: "state",
    info: { id: "t-1", state: "exited", exitCode: 0 },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    events.some((e) => e.type === "terminal.data" && e.terminalId === "t-1"),
  );
  assert.ok(
    events.some((e) => e.type === "terminal.exit" && e.terminalId === "t-1"),
  );
  await adapter.call("local-private", "terminal:close", {
    nodeId: "local-private",
    sessionId: "s-2",
    terminalId: "t-1",
  });
  assert.equal(termStream.isDisposed(), true);
  assert.ok(
    invoked.some((c) => c.service === "terminal" && c.method === "close"),
  );
  await adapter.dispose();
  assert.equal(fakePool.isDisposed(), true);
  assert.equal(followStreams[1]!.isDisposed(), true);
});

test("restores session follow and terminal streams after reconnect and handle refresh", async () => {
  const followStreams: FakeStreamCtrl[] = [];
  const attachStreams: FakeStreamCtrl[] = [];
  const retainStreams: FakeStreamCtrl[] = [];
  const events: StreamEvent[] = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method) =>
        service === "terminal" && method === "create"
          ? { id: "t-restore" }
          : { ok: true },
      openStream: (service, method) => {
        const ctrl = createFakeStream();
        if (service === "session" && method === "follow") followStreams.push(ctrl);
        else if (service === "terminal" && method === "attach") attachStreams.push(ctrl);
        else if (service === "terminal" && method === "retain") retainStreams.push(ctrl);
        return ctrl.stream;
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (event) => events.push(event),
    reconnectTimeoutMs: 200,
  });

  try {
    await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "s-1",
    });
    await adapter.call("local-private", "terminal:open", {
      nodeId: "local-private",
      sessionId: "s-1",
      terminalId: "t-restore",
      cols: 80,
      rows: 24,
    });
    await adapter.call("local-private", "terminal:resize", {
      nodeId: "local-private",
      terminalId: "t-restore",
      cols: 120,
      rows: 40,
    });
    await adapter.call("local-private", "terminal:retain", {
      nodeId: "local-private",
      sessionId: "s-1",
      terminalId: "t-restore",
      retained: true,
    });
    assert.equal(followStreams.length, 1);
    assert.equal(attachStreams.length, 1);
    assert.equal(retainStreams.length, 1);

    const firstHandle = fakePool.handles.get("local-private")!;
    // Simulate transport loss: active streams end while the pool handle survives.
    followStreams[0]!.stream.end();
    attachStreams[0]!.stream.end();
    retainStreams[0]!.stream.end();
    await new Promise((r) => setTimeout(r, 10));
    firstHandle.setState("reconnecting");
    firstHandle.setState("connected");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(followStreams.length, 2);
    assert.equal(attachStreams.length, 2);
    assert.equal(retainStreams.length, 2);
    assert.deepEqual(attachStreams[1]!.sent, [
      { type: "resize", sequence: 1, cols: 120, rows: 40 },
    ]);
    assert.ok(
      events.some(
        (event) =>
          event.type === "node.state" &&
          (event.payload as { state?: string }).state === "reconnecting",
      ),
    );

    const pendingApproval = firstHandle.triggerWaterfall(
      "approval/request",
      { toolName: "bash", callId: "ap-reconnect", reason: "run" },
      { agentId: "s-1" },
    );
    const refreshed = await adapter.refreshNode("local-private");
    assert.deepEqual(refreshed, {
      ok: true,
      data: { nodeId: "local-private", state: "connected" },
    });
    assert.equal(await pendingApproval, "cancelled");
    assert.ok(
      events.some(
        (event) =>
          event.type === "approval.resolved" &&
          (event.payload as { callId?: string; outcome?: string })
            ?.callId === "ap-reconnect" &&
          (event.payload as { outcome?: string })?.outcome === "cancelled",
      ),
    );
    assert.equal(firstHandle.isDisposed(), true);
    assert.equal(followStreams.length, 3);
    assert.equal(attachStreams.length, 3);
    assert.equal(retainStreams.length, 3);
    assert.deepEqual(attachStreams[2]!.sent, [
      { type: "resize", sequence: 1, cols: 120, rows: 40 },
    ]);
  } finally {
    await adapter.dispose();
  }
});

test("refreshNode reports offline nodes and failed reconnects, and cookie refresh survives missing snapshot baseUrl", async () => {
  let nodes: readonly DesktopNodeItem[] = SAMPLE_NODES;
  const exchangedBaseUrls: Array<string | undefined> = [];
  let capturedConfig: NodeConnectionConfig | undefined;
  const fakePool = createFakePool((cfg) => {
    capturedConfig = cfg;
    return createFakeHandle(cfg.nodeId, {
      initialState: cfg.nodeId === "slow-node" ? "connecting" : "connected",
    });
  });
  const adapter = createNodeRpcAdapter({
    getNodes: () =>
      nodes.some((n) => n.id === "slow-node")
        ? nodes
        : [...nodes, {
            id: "slow-node",
            name: "Slow",
            kind: "local-private",
            platform: "linux",
            status: "online",
            tags: [],
            baseUrl: "http://127.0.0.1:4999",
          }],
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async (node) => {
      exchangedBaseUrls.push(node.baseUrl);
      return "dsh_sid=local";
    },
    reconnectTimeoutMs: 25,
  });

  try {
    const connected = await adapter.call("local-private", "workspaces:browseDir", {
      nodeId: "local-private",
      path: "/srv/repo",
    });
    assert.equal(connected.ok, true);
    // Snapshot temporarily loses baseUrl during a local server restart.
    nodes = [
      {
        id: "local-private",
        name: "Local",
        kind: "local-private",
        platform: "linux",
        status: "error",
        tags: [],
      },
    ];
    assert.equal(await capturedConfig?.refreshCookie?.(), "dsh_sid=local");
    assert.equal(exchangedBaseUrls[0], "http://127.0.0.1:4310");

    const offline = await adapter.refreshNode("local-private");
    assert.equal(offline.ok, false);
    assert.equal(offline.code, "NODE_OFFLINE");

    nodes = SAMPLE_NODES;
    const timedOut = await adapter.refreshNode("slow-node");
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, "RECONNECT_FAILED");
  } finally {
    await adapter.dispose();
  }
});

test("refreshNode forces a Hub node connection even when the last poll marked it offline", async () => {
  const fakePool = createFakePool((cfg) => createFakeHandle(cfg.nodeId));
  const nodes: readonly DesktopNodeItem[] = [
    {
      id: "hub:reviving",
      name: "Reviving",
      kind: "hub",
      platform: "linux",
      status: "offline",
      tags: [],
      baseUrl: "http://hub.example.com/nodes/reviving",
    },
  ];
  const adapter = createNodeRpcAdapter({
    getNodes: () => nodes,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    reconnectTimeoutMs: 100,
  });
  try {
    assert.deepEqual(
      await adapter.refreshNode("hub:reviving"),
      { ok: true, data: { nodeId: "hub:reviving", state: "connected" } },
    );
  } finally {
    await adapter.dispose();
  }
});

test("workspace:diff supports summaryOnly (1 RTT in turn mode), single-file fileIndex/path fetch, and working-tree query forwarding", async () => {
  const fetchedUrls: string[] = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method) => {
        if (service === "session" && method === "list") {
          return { items: [{ sessionId: "s1", cwd: "/srv/repo" }] };
        }
        return {};
      },
      fetchJson: (path) => {
        fetchedUrls.push(path);
        if (path.startsWith("/api/changes.summary?sessionId=s1&seq=8")) {
          return {
            turn: 3,
            total: 3,
            added: 12,
            deleted: 4,
            files: [
              { path: "src/a.ts", display: "src/a.ts", added: 5, deleted: 1 },
              { path: "src/b.ts", display: "src/b.ts", added: 4, deleted: 2 },
              { path: "src/c.ts", display: "src/c.ts", added: 3, deleted: 1 },
            ],
          };
        }
        if (path === "/api/changes.diff?sessionId=s1&seq=8&index=0") {
          return {
            kind: "text",
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                lines: ["+a"],
              },
            ],
          };
        }
        if (path === "/api/changes.diff?sessionId=s1&seq=8&index=1") {
          return {
            kind: "text",
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                lines: ["+b"],
              },
            ],
          };
        }
        if (path === "/api/changes.diff?sessionId=s1&seq=8&index=2") {
          return {
            kind: "text",
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                lines: ["+c"],
              },
            ],
          };
        }
        if (path.startsWith("/api/metis/workspace-diff?")) {
          return {
            scope: "working-tree",
            isGitRepo: true,
            total: 1,
            added: 1,
            deleted: 0,
            files: [],
          };
        }
        throw new Error(`HTTP 404 Not Found: ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-1",
  });

  // 1. Turn summaryOnly: strictly 1 RTT (/api/changes.summary only, zero /api/changes.diff)
  fetchedUrls.length = 0;
  const summaryRes = await adapter.call<{
    scope: string;
    turnSeq: number;
    files: Array<{
      path: string;
      fileIndex?: number;
      hunksLoaded?: boolean;
      diff?: unknown;
    }>;
  }>("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    mode: "turn",
    seq: 8,
    summaryOnly: true,
  });
  assert.equal(summaryRes.ok, true);
  assert.deepEqual(fetchedUrls, ["/api/changes.summary?sessionId=s1&seq=8"]);
  if (summaryRes.ok) {
    assert.equal(summaryRes.data.scope, "turn");
    assert.equal(summaryRes.data.files.length, 3);
    assert.deepEqual(
      summaryRes.data.files.map((f) => ({
        path: f.path,
        fileIndex: f.fileIndex,
        hunksLoaded: f.hunksLoaded,
        hasDiff: Boolean(f.diff),
      })),
      [
        { path: "src/a.ts", fileIndex: 0, hunksLoaded: false, hasDiff: false },
        { path: "src/b.ts", fileIndex: 1, hunksLoaded: false, hasDiff: false },
        { path: "src/c.ts", fileIndex: 2, hunksLoaded: false, hasDiff: false },
      ],
    );
  }

  // 2. Turn single-file fetch by fileIndex: only fetches index=1
  fetchedUrls.length = 0;
  const byIdxRes = await adapter.call<{
    files: Array<{
      path: string;
      fileIndex?: number;
      hunksLoaded?: boolean;
      diff?: unknown;
    }>;
  }>("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    mode: "turn",
    seq: 8,
    fileIndex: 1,
  });
  assert.equal(byIdxRes.ok, true);
  assert.deepEqual(fetchedUrls, [
    "/api/changes.summary?sessionId=s1&seq=8",
    "/api/changes.diff?sessionId=s1&seq=8&index=1",
  ]);
  if (byIdxRes.ok) {
    assert.equal(byIdxRes.data.files.length, 1);
    assert.equal(byIdxRes.data.files[0]?.path, "src/b.ts");
    assert.equal(byIdxRes.data.files[0]?.fileIndex, 1);
    assert.equal(byIdxRes.data.files[0]?.hunksLoaded, true);
    assert.ok(byIdxRes.data.files[0]?.diff);
  }

  // 3. Turn single-file fetch by path filter: only fetches index=2
  fetchedUrls.length = 0;
  const byPathRes = await adapter.call<{
    files: Array<{
      path: string;
      fileIndex?: number;
      hunksLoaded?: boolean;
      diff?: unknown;
    }>;
  }>("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    mode: "turn",
    seq: 8,
    path: "src/c.ts",
  });
  assert.equal(byPathRes.ok, true);
  assert.deepEqual(fetchedUrls, [
    "/api/changes.summary?sessionId=s1&seq=8",
    "/api/changes.diff?sessionId=s1&seq=8&index=2",
  ]);
  if (byPathRes.ok) {
    assert.equal(byPathRes.data.files.length, 1);
    assert.equal(byPathRes.data.files[0]?.path, "src/c.ts");
    assert.equal(byPathRes.data.files[0]?.fileIndex, 2);
    assert.equal(byPathRes.data.files[0]?.hunksLoaded, true);
    assert.ok(byPathRes.data.files[0]?.diff);
  }

  // 4. Working-tree mode forwards summary=1, path, and oldPath query params
  fetchedUrls.length = 0;
  await adapter.call("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    mode: "working-tree",
    summaryOnly: true,
  });
  assert.equal(
    fetchedUrls[0],
    "/api/metis/workspace-diff?cwd=%2Fsrv%2Frepo&summary=1",
  );

  fetchedUrls.length = 0;
  await adapter.call("local-private", "workspace:diff", {
    nodeId: "local-private",
    sessionId: "s1",
    mode: "working-tree",
    path: "src/new.ts",
    oldPath: "src/old.ts",
  });
  assert.equal(
    fetchedUrls[0],
    "/api/metis/workspace-diff?cwd=%2Fsrv%2Frepo&path=src%2Fnew.ts&oldPath=src%2Fold.ts",
  );

  // 5. Explicit cwd in working-tree mode takes priority (used by draft sessions without a real sessionId)
  fetchedUrls.length = 0;
  await adapter.call("local-private", "workspace:diff", {
    nodeId: "local-private",
    cwd: "/srv/draft-workspace",
    mode: "working-tree",
    summaryOnly: true,
  });
  assert.equal(
    fetchedUrls[0],
    "/api/metis/workspace-diff?cwd=%2Fsrv%2Fdraft-workspace&summary=1",
  );

  await adapter.dispose();
});

test("dispatches the 4 ACP engine-admin RPCs to /api/metis/acp/engines* and rejects the 12 retired acp:* session/quota RPCs", async () => {
  const calls: Array<{ path: string; method?: string; body?: string }> = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        calls.push({
          path,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return { ok: true, path };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-acp",
  });

  try {
    const r1 = await adapter.call("local-private", "acp:enginesList", {
      nodeId: "local-private",
      probe: true,
    });
    assert.equal(r1.ok, true);
    assert.equal(calls[0]?.path, "/api/metis/acp/engines?probe=1");

    const r2 = await adapter.call("local-private", "acp:engineConnect", {
      nodeId: "local-private",
      driverId: "agy",
    });
    assert.equal(r2.ok, true);
    assert.equal(calls[1]?.path, "/api/metis/acp/engines/connect");
    assert.equal(calls[1]?.method, "POST");
    assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), { driverId: "agy" });

    const r3 = await adapter.call("local-private", "acp:engineDisconnect", {
      nodeId: "local-private",
      driverId: "agy",
    });
    assert.equal(r3.ok, true);
    assert.equal(calls[2]?.path, "/api/metis/acp/engines/disconnect");
    assert.equal(calls[2]?.method, "POST");

    const r4 = await adapter.call("local-private", "acp:engineCustom", {
      nodeId: "local-private",
      action: "add",
      driverId: "custom-cli",
      name: "Custom CLI",
      command: "my-cli",
    });
    assert.equal(r4.ok, true);
    assert.equal(calls[3]?.path, "/api/metis/acp/engines/custom");
    assert.equal(calls[3]?.method, "POST");

    const retired = [
      "acp:quota",
      "acp:sessionsList",
      "acp:sessionCreate",
      "acp:sessionEvents",
      "acp:sessionPrompt",
      "acp:sessionConfig",
      "acp:sessionCancel",
      "acp:sessionPermission",
      "acp:sessionClose",
      "acp:sessionArchive",
      "acp:sessionRestore",
      "acp:sessionDelete",
    ];
    for (const method of retired) {
      const res = await adapter.call("local-private", method, {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
      });
      assert.equal(res.ok, false, `Expected ${method} to be retired`);
      assert.equal(res.code, "UNSUPPORTED_METHOD");
    }
  } finally {
    await adapter.dispose();
  }
});

test("sessions:stop preserves structured SUBAGENT_NOT_CANCELLABLE code from unified and legacy ACP fallback HTTP 400", async () => {
  let unifiedNotFound = false;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        if (path === "/api/metis/sessions/cancel") {
          if (unifiedNotFound) {
            throw new Error(
              'dsh-adapter: fetchJson(/api/metis/sessions/cancel) failed on node "local-private" with HTTP 404: {"error":"not_found"}',
            );
          }
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/sessions/cancel) failed on node "local-private" with HTTP 400: {"ok":false,"code":"SUBAGENT_NOT_CANCELLABLE","error":"ACP subagent session does not support cancellation"}',
          );
        }
        if (path === "/api/metis/acp/sessions/cancel") {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/acp/sessions/cancel) failed on node "local-private" with HTTP 400: {"ok":false,"code":"SUBAGENT_NOT_CANCELLABLE","error":"ACP subagent session does not support cancellation"}',
          );
        }
        return {};
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-acp-cancel",
  });
  try {
    const unifiedRes = await adapter.call("local-private", "sessions:stop", {
      nodeId: "local-private",
      sessionId: "acp-agy-sub-child-1",
    });
    assert.equal(unifiedRes.ok, false);
    assert.equal(unifiedRes.code, "SUBAGENT_NOT_CANCELLABLE");
    assert.equal(
      unifiedRes.error,
      "ACP subagent session does not support cancellation",
    );

    unifiedNotFound = true;
    const fallbackRes = await adapter.call("local-private", "sessions:stop", {
      nodeId: "local-private",
      sessionId: "acp-agy-sub-child-1",
    });
    assert.equal(fallbackRes.ok, false);
    assert.equal(fallbackRes.code, "SUBAGENT_NOT_CANCELLABLE");
    assert.equal(
      fallbackRes.error,
      "ACP subagent session does not support cancellation",
    );
  } finally {
    await adapter.dispose();
  }
});

test("dispatches sessions:updateQueue and emits approval/question resolved events on response and abort", async () => {
  const events: Array<{ type: string; sessionId?: string; payload: unknown }> =
    [];
  const invoked: Array<{ service: string; method: string; args: unknown[] }> =
    [];
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        return { accepted: true };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (ev) => events.push(ev),
    now: () => 2000,
    nextId: () => "gen-q",
  });

  try {
    // 1. sessions:updateQueue forwards exact DSH payload
    const qRes = await adapter.call("local-private", "sessions:updateQueue", {
      nodeId: "local-private",
      sessionId: "s-1",
      itemId: "item-42",
      action: { kind: "remove" },
    });
    assert.deepEqual(qRes, { ok: true, data: { accepted: true } });
    assert.deepEqual(invoked[0], {
      service: "session",
      method: "updateQueue",
      args: [
        { sessionId: "s-1", itemId: "item-42", action: { kind: "remove" } },
      ],
    });

    // Invalid sessions:updateQueue returns INVALID_REQUEST
    const badRes = await adapter.call("local-private", "sessions:updateQueue", {
      nodeId: "local-private",
      sessionId: "s-1",
      itemId: "item-42",
      action: { kind: "unknown" },
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, "INVALID_REQUEST");

    // 2. Waterfall respondApproval emits approval.resolved
    const fake = fakePool.handles.get("local-private")!;
    const ap1 = fake.triggerWaterfall(
      "approval/request",
      { toolName: "bash", callId: "ap-ok" },
      { agentId: "s-1" },
    );
    await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "s-1",
      approvalId: "ap-ok",
      decision: "allow_once",
    });
    assert.equal(await ap1, "allowed-once");
    assert.ok(
      events.some(
        (e) =>
          e.type === "approval.resolved" &&
          e.sessionId === "s-1" &&
          (e.payload as { approvalId?: string; outcome?: string })
            ?.approvalId === "ap-ok" &&
          (e.payload as { outcome?: string })?.outcome === "allowed-once",
      ),
    );

    // 3. Waterfall abort emits approval.resolved & question.resolved with outcome: cancelled
    const ac1 = new AbortController();
    const apAbort = fake.triggerWaterfall(
      "approval/request",
      { toolName: "bash", callId: "ap-abort" },
      { agentId: "s-1", signal: ac1.signal },
    );
    ac1.abort();
    assert.equal(await apAbort, "cancelled");
    assert.ok(
      events.some(
        (e) =>
          e.type === "approval.resolved" &&
          e.sessionId === "s-1" &&
          (e.payload as { approvalId?: string; outcome?: string })
            ?.approvalId === "ap-abort" &&
          (e.payload as { outcome?: string })?.outcome === "cancelled",
      ),
    );

    const ac2 = new AbortController();
    const qAbort = fake.triggerWaterfall(
      "user-questions/request",
      {
        wait: { callId: "q-abort" },
        questions: [{ id: "q1", question: "Pick?", options: [] }],
      },
      { agentId: "s-1", signal: ac2.signal },
    );
    ac2.abort();
    assert.equal(await qAbort, undefined);
    assert.ok(
      events.some(
        (e) =>
          e.type === "question.resolved" &&
          e.sessionId === "s-1" &&
          (e.payload as { questionId?: string; outcome?: string })
            ?.questionId === "q-abort" &&
          (e.payload as { outcome?: string })?.outcome === "cancelled",
      ),
    );
  } finally {
    await adapter.dispose();
  }
});

test("workspaces:delete forwards workspace.delete RPC and validates workspaceId", async () => {
  const invoked: Array<{ service: string; method: string; args: unknown[] }> =
    [];
  let upstreamReturn: unknown = undefined;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        return upstreamReturn;
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-ws-del",
  });

  try {
    const missing = await adapter.call("local-private", "workspaces:delete", {
      nodeId: "local-private",
      workspaceId: "   ",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "INVALID_REQUEST");
    assert.equal(invoked.length, 0);

    const res1 = await adapter.call("local-private", "workspaces:delete", {
      nodeId: "local-private",
      workspaceId: "ws-42",
    });
    assert.deepEqual(res1, {
      ok: true,
      data: { deleted: true, workspaceId: "ws-42" },
    });
    assert.deepEqual(invoked[0], {
      service: "workspace",
      method: "delete",
      args: [{ workspaceId: "ws-42" }],
    });

    upstreamReturn = { deleted: true, workspaceId: "ws-99", pruned: 2 };
    const res2 = await adapter.call("local-private", "workspaces:delete", {
      nodeId: "local-private",
      workspaceId: "ws-99",
    });
    assert.deepEqual(res2, {
      ok: true,
      data: { deleted: true, workspaceId: "ws-99", pruned: 2 },
    });
  } finally {
    await adapter.dispose();
  }
});

test("workspaces:checkPaths forwards POST check and gracefully degrades on HTTP 404", async () => {
  const calls: Array<{ path: string; method?: string; body?: string }> = [];
  let mode: "ok" | "404" = "ok";
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        calls.push({
          path,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (mode === "404") {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/workspace-paths/check) failed on node "local-private" with HTTP 404: Not Found',
          );
        }
        return {
          results: {
            "/srv/repo": { exists: true, isDirectory: true, isGitRepo: true },
            "/srv/missing": { exists: false },
          },
        };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-ws-check",
  });

  try {
    const bad = await adapter.call("local-private", "workspaces:checkPaths", {
      nodeId: "local-private",
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "INVALID_REQUEST");

    const empty = await adapter.call("local-private", "workspaces:checkPaths", {
      nodeId: "local-private",
      paths: ["  ", ""],
    });
    assert.deepEqual(empty, { ok: true, data: { results: {} } });
    assert.equal(calls.length, 0);

    const okRes = await adapter.call("local-private", "workspaces:checkPaths", {
      nodeId: "local-private",
      paths: [" /srv/repo ", "/srv/missing"],
    });
    assert.deepEqual(okRes, {
      ok: true,
      data: {
        results: {
          "/srv/repo": { exists: true, isDirectory: true, isGitRepo: true },
          "/srv/missing": { exists: false },
        },
      },
    });
    assert.equal(calls[0]?.path, "/api/metis/workspace-paths/check");
    assert.equal(calls[0]?.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
      paths: ["/srv/repo", "/srv/missing"],
    });

    mode = "404";
    const degraded = await adapter.call(
      "local-private",
      "workspaces:checkPaths",
      {
        nodeId: "local-private",
        paths: ["/srv/repo"],
      },
    );
    assert.deepEqual(degraded, { ok: true, data: { results: {} } });
  } finally {
    await adapter.dispose();
  }
});

test("workspace:git forwards head/full + includeBranches, resolves cwd ignoring draft ids, and degrades on 404", async () => {
  const fetchedUrls: string[] = [];
  let sessionListCalls = 0;
  let force404 = false;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method) => {
        if (service === "session" && method === "list") {
          sessionListCalls += 1;
          return {
            items: [{ sessionId: "s-real", cwd: "/srv/session-repo" }],
          };
        }
        return {};
      },
      fetchJson: (path) => {
        fetchedUrls.push(path);
        if (force404) {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/workspace-git) failed on node "local-private" with HTTP 404: Not Found',
          );
        }
        return {
          cwd: "/srv/session-repo",
          pathExists: true,
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
          detached: false,
          branches: [{ name: "main", current: true }],
          refreshedAt: 1700000000000,
        };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-ws-git",
  });

  try {
    // 1. Explicit cwd + head mode (does not invoke session.list)
    const headRes = await adapter.call("local-private", "workspace:git", {
      nodeId: "local-private",
      sessionId: "draft:local-private:ws-1",
      cwd: "/srv/draft-repo",
      mode: "head",
    });
    assert.equal(headRes.ok, true);
    assert.equal(sessionListCalls, 0);
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-git?cwd=%2Fsrv%2Fdraft-repo&mode=head",
    );

    // 2. Full mode + includeBranches resolved via real sessionId
    const fullRes = await adapter.call("local-private", "workspace:git", {
      nodeId: "local-private",
      sessionId: "s-real",
      mode: "full",
      includeBranches: true,
    });
    assert.equal(fullRes.ok, true);
    assert.equal(sessionListCalls, 1);
    assert.equal(
      fetchedUrls[1],
      "/api/metis/workspace-git?cwd=%2Fsrv%2Fsession-repo&mode=full&includeBranches=1",
    );

    // 3. Draft sessionId without explicit cwd ignores fake draft ID instead of searching for it
    const draftFallback = await adapter.call("local-private", "workspace:git", {
      nodeId: "local-private",
      sessionId: "draft:local-private:new",
      mode: "head",
    });
    assert.equal(draftFallback.ok, true);
    assert.equal(
      fetchedUrls[2],
      "/api/metis/workspace-git?cwd=%2Fsrv%2Fsession-repo&mode=head",
    );

    // 4. Legacy node HTTP 404 gracefully degrades
    force404 = true;
    const degraded = await adapter.call<{
      cwd: string;
      pathExists: boolean;
      isGitRepo: boolean;
      isWorktree: boolean;
      branch: string;
      detached: boolean;
      refreshedAt: number;
    }>("local-private", "workspace:git", {
      nodeId: "local-private",
      cwd: "/srv/legacy-repo",
      mode: "head",
    });
    assert.equal(degraded.ok, true);
    if (degraded.ok) {
      assert.equal(degraded.data.cwd, "/srv/legacy-repo");
      assert.equal(degraded.data.pathExists, true);
      assert.equal(degraded.data.isGitRepo, false);
      assert.equal(degraded.data.isWorktree, false);
      assert.equal(degraded.data.branch, "");
      assert.equal(degraded.data.detached, false);
      assert.equal(typeof degraded.data.refreshedAt, "number");
    }
  } finally {
    await adapter.dispose();
  }
});

test("workspace:gitCheckout and workspace:gitWorktreeCreate forward POST payloads and propagate structured errors", async () => {
  const calls: Array<{ path: string; method?: string; body?: string }> = [];
  let nextResponse: (() => unknown) | undefined;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        calls.push({
          path,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return nextResponse ? nextResponse() : { ok: true };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-ws-git-ops",
  });

  try {
    // 1. Validation failures
    const badCheckout = await adapter.call(
      "local-private",
      "workspace:gitCheckout",
      { nodeId: "local-private", cwd: "/srv/repo", branch: "   " },
    );
    assert.equal(badCheckout.ok, false);
    assert.equal(badCheckout.code, "INVALID_REQUEST");

    const badWorktree = await adapter.call(
      "local-private",
      "workspace:gitWorktreeCreate",
      { nodeId: "local-private", cwd: "" },
    );
    assert.equal(badWorktree.ok, false);
    assert.equal(badWorktree.code, "INVALID_REQUEST");
    assert.equal(calls.length, 0);

    // 2. Normal gitCheckout
    nextResponse = () => ({
      ok: true,
      branch: "feat/demo",
      created: true,
      git: {
        cwd: "/srv/repo",
        pathExists: true,
        isGitRepo: true,
        isWorktree: false,
        branch: "feat/demo",
        detached: false,
        refreshedAt: 1700000000001,
      },
    });
    const checkoutOk = await adapter.call(
      "local-private",
      "workspace:gitCheckout",
      {
        nodeId: "local-private",
        cwd: "/srv/repo",
        branch: "feat/demo",
        create: true,
        baseRef: "main",
      },
    );
    assert.equal(checkoutOk.ok, true);
    assert.equal(calls[0]?.path, "/api/metis/workspace-git/checkout");
    assert.equal(calls[0]?.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
      cwd: "/srv/repo",
      branch: "feat/demo",
      create: true,
      baseRef: "main",
    });

    // 3. Structured error from HTTP 409 JSON body on gitCheckout
    nextResponse = () => {
      throw new Error(
        'dsh-adapter: fetchJson(/api/metis/workspace-git/checkout) failed on node "local-private" with HTTP 409: {"ok":false,"code":"DIRTY_WORKTREE","error":"Uncommitted changes in working tree"}',
      );
    };
    const checkoutDirty = await adapter.call(
      "local-private",
      "workspace:gitCheckout",
      {
        nodeId: "local-private",
        cwd: "/srv/repo",
        branch: "main",
      },
    );
    assert.deepEqual(checkoutDirty, {
      ok: false,
      code: "DIRTY_WORKTREE",
      error: "Uncommitted changes in working tree",
    });

    // 4. Plain HTTP 404 on legacy node returns UNSUPPORTED
    nextResponse = () => {
      throw new Error(
        'dsh-adapter: fetchJson(/api/metis/workspace-git/checkout) failed on node "local-private" with HTTP 404: Not Found',
      );
    };
    const checkoutUnsupported = await adapter.call(
      "local-private",
      "workspace:gitCheckout",
      {
        nodeId: "local-private",
        cwd: "/srv/repo",
        branch: "main",
      },
    );
    assert.equal(checkoutUnsupported.ok, false);
    assert.equal(checkoutUnsupported.code, "UNSUPPORTED");

    // 5. Normal gitWorktreeCreate
    nextResponse = () => ({
      ok: true,
      worktreePath: "/srv/repo-wt-feat",
      branch: "feat/wt",
      baseRef: "main",
      repoRoot: "/srv/repo",
      git: {
        cwd: "/srv/repo-wt-feat",
        pathExists: true,
        isGitRepo: true,
        isWorktree: true,
        branch: "feat/wt",
        detached: false,
        refreshedAt: 1700000000002,
      },
    });
    const wtOk = await adapter.call(
      "local-private",
      "workspace:gitWorktreeCreate",
      {
        nodeId: "local-private",
        cwd: "/srv/repo",
        baseRef: "main",
        branchName: "feat/wt",
      },
    );
    assert.equal(wtOk.ok, true);
    if (wtOk.ok) {
      assert.equal(
        (wtOk.data as { worktreePath?: string }).worktreePath,
        "/srv/repo-wt-feat",
      );
      assert.equal((wtOk.data as { repoRoot?: string }).repoRoot, "/srv/repo");
    }
    const wtCall = calls.at(-1);
    assert.equal(wtCall?.path, "/api/metis/workspace-git/worktree");
    assert.equal(wtCall?.method, "POST");
    assert.deepEqual(JSON.parse(wtCall?.body ?? "{}"), {
      cwd: "/srv/repo",
      baseRef: "main",
      branchName: "feat/wt",
    });

    // 6. Structured error returned as ok: false payload on gitWorktreeCreate
    nextResponse = () => ({
      ok: false,
      code: "BRANCH_EXISTS",
      error: "Branch feat/wt already exists",
    });
    const wtErr = await adapter.call(
      "local-private",
      "workspace:gitWorktreeCreate",
      {
        nodeId: "local-private",
        cwd: "/srv/repo",
        branchName: "feat/wt",
      },
    );
    assert.deepEqual(wtErr, {
      ok: false,
      code: "BRANCH_EXISTS",
      error: "Branch feat/wt already exists",
    });
  } finally {
    await adapter.dispose();
  }
});

test("workspace:gitWorktrees lists worktrees, validates cwd, and gracefully degrades on HTTP 404", async () => {
  const fetchedUrls: string[] = [];
  let mode: "ok" | "404-plain" | "404-json" = "ok";
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        fetchedUrls.push(path);
        if (mode === "404-plain") {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/workspace-git/worktrees) failed on node "local-private" with HTTP 404: Not Found',
          );
        }
        if (mode === "404-json") {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/workspace-git/worktrees) failed on node "local-private" with HTTP 404: {"ok":false,"error":"not-found","code":"NOT_FOUND"}',
          );
        }
        return {
          repoRoot: "/srv/repo",
          managedRoot: "/home/u/.metis/worktrees",
          worktrees: [
            {
              path: "/srv/repo",
              branch: "main",
              headSha: "abc1234",
              detached: false,
              isMain: true,
              isManaged: false,
              pathExists: true,
            },
            {
              path: "/home/u/.metis/worktrees/repo-wt-1",
              branch: "feat/wt-1",
              headSha: "def5678",
              detached: false,
              isMain: false,
              isManaged: true,
              pathExists: true,
              dirtyCount: 2,
              prunable: false,
            },
          ],
          refreshedAt: 1700000000123,
        };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-ws-worktrees",
  });

  try {
    // 1. Missing / blank cwd rejected before RPC
    const missing = await adapter.call(
      "local-private",
      "workspace:gitWorktrees",
      { nodeId: "local-private", cwd: "   " },
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "INVALID_REQUEST");
    assert.equal(fetchedUrls.length, 0);

    // 2. Normal listing
    const okRes = await adapter.call<{
      repoRoot: string;
      managedRoot: string;
      worktrees: Array<{
        path: string;
        branch: string;
        isMain: boolean;
        isManaged: boolean;
        dirtyCount?: number;
      }>;
      refreshedAt: number;
    }>("local-private", "workspace:gitWorktrees", {
      nodeId: "local-private",
      cwd: "/srv/repo",
    });
    assert.equal(okRes.ok, true);
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-git/worktrees?cwd=%2Fsrv%2Frepo",
    );
    if (okRes.ok) {
      assert.equal(okRes.data.repoRoot, "/srv/repo");
      assert.equal(okRes.data.managedRoot, "/home/u/.metis/worktrees");
      assert.equal(okRes.data.worktrees.length, 2);
      assert.equal(okRes.data.worktrees[1]?.isManaged, true);
      assert.equal(okRes.data.worktrees[1]?.dirtyCount, 2);
      assert.equal(okRes.data.refreshedAt, 1700000000123);
    }

    // 3. Legacy node plain HTTP 404 gracefully degrades
    mode = "404-plain";
    const degradedPlain = await adapter.call<{
      repoRoot: string;
      managedRoot: string;
      worktrees: unknown[];
      refreshedAt: number;
    }>("local-private", "workspace:gitWorktrees", {
      nodeId: "local-private",
      cwd: "/srv/legacy-repo",
    });
    assert.equal(degradedPlain.ok, true);
    if (degradedPlain.ok) {
      assert.equal(degradedPlain.data.repoRoot, "");
      assert.equal(degradedPlain.data.managedRoot, "");
      assert.deepEqual(degradedPlain.data.worktrees, []);
      assert.equal(typeof degradedPlain.data.refreshedAt, "number");
    }

    // 4. Older agent-server JSON HTTP 404 also gracefully degrades
    mode = "404-json";
    const degradedJson = await adapter.call<{
      repoRoot: string;
      managedRoot: string;
      worktrees: unknown[];
      refreshedAt: number;
    }>("local-private", "workspace:gitWorktrees", {
      nodeId: "local-private",
      cwd: "/srv/legacy-repo",
    });
    assert.equal(degradedJson.ok, true);
    if (degradedJson.ok) {
      assert.equal(degradedJson.data.repoRoot, "");
      assert.equal(degradedJson.data.managedRoot, "");
      assert.deepEqual(degradedJson.data.worktrees, []);
      assert.equal(typeof degradedJson.data.refreshedAt, "number");
    }
  } finally {
    await adapter.dispose();
  }
});

test("workspace:gitWorktreeRemove validates params, forwards POST payload, and propagates DIRTY_WORKTREE/UNMANAGED_WORKTREE errors", async () => {
  const calls: Array<{ path: string; method?: string; body?: string }> = [];
  let nextResponse: (() => unknown) | undefined;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        calls.push({
          path,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return nextResponse ? nextResponse() : { ok: true };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-ws-worktree-rm",
  });

  try {
    // 1. Missing worktreePath rejected
    const bad = await adapter.call(
      "local-private",
      "workspace:gitWorktreeRemove",
      { nodeId: "local-private", worktreePath: "   " },
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "INVALID_REQUEST");
    assert.equal(calls.length, 0);

    // 2. Normal remove
    nextResponse = () => ({
      ok: true,
      removedPath: "/home/u/.metis/worktrees/repo-wt-1",
      repoRoot: "/srv/repo",
      branch: "feat/wt-1",
      branchDeleted: true,
    });
    const okRes = await adapter.call<{
      ok: boolean;
      removedPath: string;
      repoRoot?: string;
      branch?: string;
      branchDeleted?: boolean;
    }>("local-private", "workspace:gitWorktreeRemove", {
      nodeId: "local-private",
      cwd: "/srv/repo",
      worktreePath: "/home/u/.metis/worktrees/repo-wt-1",
      force: true,
      deleteBranch: true,
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(
        okRes.data.removedPath,
        "/home/u/.metis/worktrees/repo-wt-1",
      );
      assert.equal(okRes.data.branchDeleted, true);
    }
    assert.equal(calls[0]?.path, "/api/metis/workspace-git/worktree/remove");
    assert.equal(calls[0]?.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
      cwd: "/srv/repo",
      worktreePath: "/home/u/.metis/worktrees/repo-wt-1",
      force: true,
      deleteBranch: true,
    });

    // 3. DIRTY_WORKTREE via HTTP 409 JSON body preserves code, error, and dirtyCount
    nextResponse = () => {
      throw new Error(
        'dsh-adapter: fetchJson(/api/metis/workspace-git/worktree/remove) failed on node "local-private" with HTTP 409: {"ok":false,"code":"DIRTY_WORKTREE","error":"Worktree has uncommitted changes","dirtyCount":3}',
      );
    };
    const dirtyHttp = await adapter.call(
      "local-private",
      "workspace:gitWorktreeRemove",
      {
        nodeId: "local-private",
        worktreePath: "/home/u/.metis/worktrees/repo-wt-1",
      },
    );
    assert.deepEqual(dirtyHttp, {
      ok: false,
      code: "DIRTY_WORKTREE",
      error: "Worktree has uncommitted changes",
      dirtyCount: 3,
    });

    // 4. DIRTY_WORKTREE via HTTP 200 ok: false body also preserves dirtyCount
    nextResponse = () => ({
      ok: false,
      code: "DIRTY_WORKTREE",
      error: "Worktree has 5 uncommitted changes",
      dirtyCount: 5,
    });
    const dirtyBody = await adapter.call(
      "local-private",
      "workspace:gitWorktreeRemove",
      {
        nodeId: "local-private",
        worktreePath: "/home/u/.metis/worktrees/repo-wt-1",
      },
    );
    assert.deepEqual(dirtyBody, {
      ok: false,
      code: "DIRTY_WORKTREE",
      error: "Worktree has 5 uncommitted changes",
      dirtyCount: 5,
    });

    // 5. UNMANAGED_WORKTREE via HTTP 403 JSON body
    nextResponse = () => {
      throw new Error(
        'dsh-adapter: fetchJson(/api/metis/workspace-git/worktree/remove) failed on node "local-private" with HTTP 403: {"ok":false,"code":"UNMANAGED_WORKTREE","error":"Refusing to remove worktree outside METIS_HOME/worktrees"}',
      );
    };
    const unmanaged = await adapter.call(
      "local-private",
      "workspace:gitWorktreeRemove",
      {
        nodeId: "local-private",
        worktreePath: "/srv/external-wt",
      },
    );
    assert.deepEqual(unmanaged, {
      ok: false,
      code: "UNMANAGED_WORKTREE",
      error: "Refusing to remove worktree outside METIS_HOME/worktrees",
    });

    // 6. Plain HTTP 404 on legacy node returns UNSUPPORTED
    nextResponse = () => {
      throw new Error(
        'dsh-adapter: fetchJson(/api/metis/workspace-git/worktree/remove) failed on node "local-private" with HTTP 404: Not Found',
      );
    };
    const unsupported = await adapter.call(
      "local-private",
      "workspace:gitWorktreeRemove",
      {
        nodeId: "local-private",
        worktreePath: "/home/u/.metis/worktrees/repo-wt-1",
      },
    );
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.code, "UNSUPPORTED");
  } finally {
    await adapter.dispose();
  }
});

test("buildSessionAddress and subagent follow/reconnect/history/prompt/interruptByUser routing", async () => {
  assert.deepEqual(buildSessionAddress("s-1"), {
    kind: "session",
    sessionId: "s-1",
  });
  assert.deepEqual(
    buildSessionAddress("child-1", { parentSessionId: "parent-1" }),
    {
      kind: "subagent",
      parentSessionId: "parent-1",
      childSessionId: "child-1",
      mode: "unknown",
    },
  );
  assert.deepEqual(
    buildSessionAddress("child-1", {
      parentSessionId: "parent-1",
      mode: "continuable",
    }),
    {
      kind: "subagent",
      parentSessionId: "parent-1",
      childSessionId: "child-1",
      mode: "continuable",
    },
  );

  const invoked: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];
  const followOpenCalls: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        if (service === "subagents" && method === "prompt") {
          return { messageId: "msg-sub-1" };
        }
        if (service === "subagents" && method === "interruptByUser") {
          return { accepted: true };
        }
        return { service, method, args };
      },
      openStream: (service, method, args) => {
        if (service === "session" && method === "follow") {
          followOpenCalls.push({ service, method, args });
        }
        return createFakeStream().stream;
      },
      fetchJson: () => {
        throw new Error("HTTP 404 Not Found");
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "req-sub-1",
  });

  try {
    // 1. Subagent follow uses subagent address with activate: false
    const followRes = await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "child-1",
      subagent: { parentSessionId: "parent-1", mode: "continuable" },
    });
    assert.deepEqual(followRes, {
      ok: true,
      data: { following: true, sessionId: "child-1" },
    });
    assert.deepEqual(followOpenCalls[0], {
      service: "session",
      method: "follow",
      args: [
        {
          address: {
            kind: "subagent",
            parentSessionId: "parent-1",
            childSessionId: "child-1",
            mode: "continuable",
          },
          activate: false,
          assistantStream: true,
          maxMessages: 2000,
        },
      ],
    });

    // 2. Connection restored reconnects with the exact same subagent address
    const fakeHandle = fakePool.handles.get("local-private")!;
    fakeHandle.setState("reconnecting");
    fakeHandle.setState("connected");
    assert.equal(followOpenCalls.length, 2);
    assert.deepEqual(followOpenCalls[1], followOpenCalls[0]);

    // 3. chat:history uses subagent SessionAddress
    const histRes = await adapter.call("local-private", "chat:history", {
      nodeId: "local-private",
      sessionId: "child-1",
      subagent: { parentSessionId: "parent-1", mode: "one-shot" },
      limit: 50,
    });
    assert.equal(histRes.ok, true);
    assert.deepEqual(invoked.at(-1), {
      service: "session",
      method: "events",
      args: [
        {
          address: {
            kind: "subagent",
            parentSessionId: "parent-1",
            childSessionId: "child-1",
            mode: "one-shot",
          },
          maxMessages: 50,
        },
      ],
    });

    // 4. chat:send / chat:steer on continuable subagent route to subagents/prompt
    const sendRes = await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "child-1",
      text: "continue task",
      isSubagent: true,
      subagentMode: "continuable",
      clientTimeZone: "Asia/Shanghai",
    });
    assert.deepEqual(sendRes, { ok: true, data: { messageId: "msg-sub-1" } });
    assert.deepEqual(invoked.at(-1), {
      service: "subagents",
      method: "prompt",
      args: [
        {
          requestId: "req-sub-1",
          childSessionId: "child-1",
          delivery: "queue",
          content: [{ type: "text", text: "continue task" }],
          clientTimeZone: "Asia/Shanghai",
        },
      ],
    });

    const steerRes = await adapter.call("local-private", "chat:steer", {
      nodeId: "local-private",
      sessionId: "child-1",
      text: "pivot now",
      isSubagent: true,
    });
    assert.deepEqual(steerRes, { ok: true, data: { messageId: "msg-sub-1" } });
    assert.deepEqual(invoked.at(-1), {
      service: "subagents",
      method: "prompt",
      args: [
        {
          requestId: "req-sub-1",
          childSessionId: "child-1",
          delivery: "steer",
          content: [{ type: "text", text: "pivot now" }],
        },
      ],
    });

    // 5. one-shot subagent prompt is rejected cleanly without invoking DSH
    const invokeCountBeforeOneShot = invoked.length;
    const oneShotRes = await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "child-1",
      text: "should fail",
      isSubagent: true,
      subagentMode: "one-shot",
    });
    assert.equal(oneShotRes.ok, false);
    assert.equal(oneShotRes.code, "SUBAGENT_NOT_RESUMABLE");
    assert.equal(invoked.length, invokeCountBeforeOneShot);

    // 6. sessions:stop and chat:abort route to subagents/interruptByUser
    const stopRes = await adapter.call("local-private", "sessions:stop", {
      nodeId: "local-private",
      sessionId: "child-1",
      isSubagent: true,
    });
    assert.deepEqual(stopRes, { ok: true, data: { accepted: true } });
    assert.deepEqual(invoked.at(-1), {
      service: "subagents",
      method: "interruptByUser",
      args: ["child-1"],
    });

    const abortRes = await adapter.call("local-private", "chat:abort", {
      nodeId: "local-private",
      sessionId: "child-1",
      isSubagent: true,
    });
    assert.deepEqual(abortRes, { ok: true, data: { accepted: true } });
    assert.deepEqual(invoked.at(-1), {
      service: "subagents",
      method: "interruptByUser",
      args: ["child-1"],
    });
  } finally {
    await adapter.dispose();
  }
});

test("pumpSessionFollow emits session.error on active stream failure but suppresses error after unfollow", async () => {
  const events: StreamEvent[] = [];
  let rejectNext: ((err: Error) => void) | undefined;

  const makeFailingStream = (): MetisRemoteStream<unknown, unknown> => {
    let closed = false;
    return {
      send() {},
      end() {
        closed = true;
      },
      dispose() {
        closed = true;
      },
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (closed) return Promise.resolve({ done: true, value: undefined });
            return new Promise<IteratorResult<unknown>>((_resolve, reject) => {
              rejectNext = reject;
            });
          },
          return() {
            closed = true;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
  };

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      openStream: (service, method) => {
        if (service === "session" && method === "follow") {
          return makeFailingStream();
        }
        return createFakeStream().stream;
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (e) => events.push(e),
    now: () => 2000,
  });

  try {
    // 1. Active stream rejects -> emits session.error
    await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "child-err",
      subagent: { parentSessionId: "p1", mode: "unknown" },
    });
    const activeReject = rejectNext!;
    const err = Object.assign(new Error("session/agent-busy"), {
      code: "session/agent-busy",
    });
    activeReject(err);
    await new Promise((r) => setTimeout(r, 15));

    const errEvents = events.filter((e) => e.type === "session.error");
    assert.equal(errEvents.length, 1);
    assert.deepEqual(errEvents[0], {
      type: "session.error",
      nodeId: "local-private",
      sessionId: "child-err",
      timestamp: 2000,
      payload: {
        message: "session/agent-busy",
        code: "session/agent-busy",
        source: "session.follow",
      },
    });

    // 2. Stream rejects AFTER unfollow -> suppressed (no spurious session.error)
    events.length = 0;
    await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "child-unfollow",
    });
    const staleReject = rejectNext!;
    await adapter.call("local-private", "sessions:unfollow", {
      nodeId: "local-private",
      sessionId: "child-unfollow",
    });
    staleReject(new Error("stream closed"));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.filter((e) => e.type === "session.error").length, 0);
  } finally {
    await adapter.dispose();
  }
});

test("pumpSessionFollow suppresses transient carrier errors from the remote stream WebSocket", async () => {
  const events: StreamEvent[] = [];
  let rejectNext: ((err: Error) => void) | undefined;

  const makeFailingStream = (): MetisRemoteStream<unknown, unknown> => {
    let closed = false;
    return {
      send() {},
      end() {
        closed = true;
      },
      dispose() {
        closed = true;
      },
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (closed) return Promise.resolve({ done: true, value: undefined });
            return new Promise<IteratorResult<unknown>>((_resolve, reject) => {
              rejectNext = reject;
            });
          },
          return() {
            closed = true;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
  };

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      openStream: (service, method) => {
        if (service === "session" && method === "follow") {
          return makeFailingStream();
        }
        return createFakeStream().stream;
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (e) => events.push(e),
    now: () => 3000,
  });

  try {
    // 1. Named transport carrier error is swallowed; reconnect will reopen the follow stream.
    await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "child-carrier",
    });
    const carrierReject = rejectNext!;
    carrierReject(
      Object.assign(new Error("api gateway: Remote stream WebSocket failed"), {
        name: "RemoteStreamCarrierError",
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.filter((e) => e.type === "session.error").length, 0);

    // 2. Message-shaped carrier error from a reconstructed cross-realm value is also swallowed.
    await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "child-carrier-message",
    });
    const messageReject = rejectNext!;
    messageReject(new Error("api gateway: Remote stream WebSocket closed"));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.filter((e) => e.type === "session.error").length, 0);
  } finally {
    await adapter.dispose();
  }
});

test("resolveWorkspaceCwd resolves acp-* sessions via unified /api/metis/sessions (with 404 fallback to /api/metis/acp/sessions) so workspace:diff and workspace:git work for ACP", async () => {
  const fetchedUrls: string[] = [];
  let sessionListCalls = 0;
  let unifiedSessions404 = false;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method) => {
        if (service === "session" && method === "list") {
          sessionListCalls += 1;
          return { items: [{ sessionId: "dsh-1", cwd: "/srv/dsh-repo" }] };
        }
        return {};
      },
      fetchJson: (path) => {
        fetchedUrls.push(path);
        if (path === "/api/metis/sessions") {
          if (unifiedSessions404) {
            throw new Error(
              'dsh-adapter: fetchJson(/api/metis/sessions) failed with HTTP 404: {"ok":false,"code":"NOT_FOUND"}',
            );
          }
          return {
            sessions: [
              { sessionId: "acp-claude-123", cwd: "/srv/acp-repo" },
              { sessionId: "acp-other", cwd: "/srv/other-repo" },
            ],
          };
        }
        if (path === "/api/metis/acp/sessions") {
          return {
            sessions: [
              { sessionId: "acp-claude-123", cwd: "/srv/acp-repo" },
              { sessionId: "acp-other", cwd: "/srv/other-repo" },
            ],
          };
        }
        if (path.startsWith("/api/metis/workspace-diff?")) {
          return {
            scope: "working-tree",
            isGitRepo: true,
            total: 1,
            added: 4,
            deleted: 1,
            files: [{ path: "src/app.ts", status: "M", added: 4, deleted: 1 }],
          };
        }
        if (path.startsWith("/api/metis/workspace-git?")) {
          return {
            cwd: "/srv/acp-repo",
            pathExists: true,
            isGitRepo: true,
            isWorktree: false,
            branch: "main",
            detached: false,
            refreshedAt: 1234,
          };
        }
        return {};
      },
    }),
  );

  // Direct unit check on resolveWorkspaceCwd (unified /api/metis/sessions first, 404 fallback to /api/metis/acp/sessions)
  let directUnified404 = false;
  const directHandle = createFakeHandle("local-private", {
    invoke: () => {
      throw new Error("should not call DSH session/list for acp-* fast path");
    },
    fetchJson: (path) => {
      if (path === "/api/metis/sessions") {
        if (directUnified404) {
          throw new Error("GET /api/metis/sessions failed: HTTP 404 Not Found");
        }
        return {
          sessions: [{ sessionId: "acp-42", cwd: "/srv/acp-direct" }],
        };
      }
      if (path === "/api/metis/acp/sessions") {
        return {
          sessions: [{ sessionId: "acp-42", cwd: "/srv/acp-direct-legacy" }],
        };
      }
      return {};
    },
  });
  assert.equal(
    await resolveWorkspaceCwd(directHandle.handle, "acp-42"),
    "/srv/acp-direct",
  );
  directUnified404 = true;
  assert.equal(
    await resolveWorkspaceCwd(directHandle.handle, "acp-42"),
    "/srv/acp-direct-legacy",
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    const diffRes = await adapter.call<{
      isGitRepo: boolean;
      total: number;
      files: Array<{ path: string }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "acp-claude-123",
    });
    assert.equal(diffRes.ok, true);
    if (diffRes.ok) {
      assert.equal(diffRes.data.isGitRepo, true);
      assert.equal(diffRes.data.total, 1);
      assert.equal(diffRes.data.files[0]?.path, "src/app.ts");
    }
    assert.equal(sessionListCalls, 0);
    assert.deepEqual(fetchedUrls, [
      "/api/metis/sessions",
      "/api/metis/workspace-diff?cwd=%2Fsrv%2Facp-repo",
    ]);

    // Legacy 404 fallback for workspace:git
    unifiedSessions404 = true;
    fetchedUrls.length = 0;
    const gitRes = await adapter.call<{ isGitRepo: boolean; branch: string }>(
      "local-private",
      "workspace:git",
      {
        nodeId: "local-private",
        sessionId: "acp-claude-123",
        mode: "head",
      },
    );
    assert.equal(gitRes.ok, true);
    if (gitRes.ok) {
      assert.equal(gitRes.data.isGitRepo, true);
      assert.equal(gitRes.data.branch, "main");
    }
    assert.deepEqual(fetchedUrls, [
      "/api/metis/sessions",
      "/api/metis/acp/sessions",
      "/api/metis/workspace-git?cwd=%2Fsrv%2Facp-repo&mode=head",
    ]);
  } finally {
    await adapter.dispose();
  }
});

test("workspace:files and workspace:readFile support explicit cwd, draft, ACP, and DSH-to-HTTP fallback", async () => {
  const fetchedUrls: string[] = [];
  const dshCalls: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];
  let failDshWorkspaceFiles = false;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        dshCalls.push({ service, method, args });
        if (service === "workspaceFiles" && failDshWorkspaceFiles) {
          throw new Error("session cold / unavailable");
        }
        if (service === "session" && method === "list") {
          return { items: [{ sessionId: "s-cold", cwd: "/srv/cold-repo" }] };
        }
        return { service, method, args };
      },
      fetchJson: (path) => {
        fetchedUrls.push(path);
        if (path === "/api/metis/sessions") {
          return {
            sessions: [{ sessionId: "acp-99", cwd: "/srv/acp-files-repo" }],
          };
        }
        if (path === "/api/metis/acp/sessions") {
          return {
            sessions: [{ sessionId: "acp-99", cwd: "/srv/acp-files-repo" }],
          };
        }
        if (path.startsWith("/api/metis/workspace-files?")) {
          return {
            path: "src",
            entries: [{ name: "index.ts", type: "file", size: 42 }],
            truncated: false,
          };
        }
        if (path.startsWith("/api/metis/workspace-file?")) {
          return {
            text: "export const ok = true;\n",
            lines: 1,
            eof: true,
          };
        }
        return {};
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // 1. Explicit cwd (empty workspace, no sessionId) routes directly to HTTP
    const emptyWsFiles = await adapter.call("local-private", "workspace:files", {
      nodeId: "local-private",
      cwd: "/srv/empty-ws",
      dir: "src",
    });
    assert.equal(emptyWsFiles.ok, true);
    assert.equal(dshCalls.length, 0);
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-files?cwd=%2Fsrv%2Fempty-ws&dir=src",
    );

    fetchedUrls.length = 0;
    const emptyWsRead = await adapter.call(
      "local-private",
      "workspace:readFile",
      {
        nodeId: "local-private",
        cwd: "/srv/empty-ws",
        path: "src/index.ts",
        startLine: 10,
        endLine: 40,
      },
    );
    assert.equal(emptyWsRead.ok, true);
    assert.equal(dshCalls.length, 0);
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-file?cwd=%2Fsrv%2Fempty-ws&path=src%2Findex.ts&startLine=10&endLine=40",
    );

    // 2. Draft session with explicit cwd routes directly to HTTP (with offset/limit -> startLine/endLine)
    fetchedUrls.length = 0;
    const draftRead = await adapter.call(
      "local-private",
      "workspace:readFile",
      {
        nodeId: "local-private",
        sessionId: "draft:local-private:new",
        cwd: "/srv/draft-ws",
        path: "README.md",
        offset: 1,
        limit: 200,
      },
    );
    assert.equal(draftRead.ok, true);
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-file?cwd=%2Fsrv%2Fdraft-ws&path=README.md&startLine=1&endLine=200",
    );

    // 3. ACP session without explicit cwd resolves via unified /api/metis/sessions then HTTP
    fetchedUrls.length = 0;
    const acpFiles = await adapter.call("local-private", "workspace:files", {
      nodeId: "local-private",
      sessionId: "acp-99",
      dir: ".",
    });
    assert.equal(acpFiles.ok, true);
    assert.deepEqual(fetchedUrls, [
      "/api/metis/sessions",
      "/api/metis/workspace-files?cwd=%2Fsrv%2Facp-files-repo",
    ]);

    fetchedUrls.length = 0;
    const acpRead = await adapter.call("local-private", "workspace:readFile", {
      nodeId: "local-private",
      sessionId: "acp-99",
      path: "src/index.ts",
    });
    assert.equal(acpRead.ok, true);
    assert.deepEqual(fetchedUrls, [
      "/api/metis/sessions",
      "/api/metis/workspace-file?cwd=%2Fsrv%2Facp-files-repo&path=src%2Findex.ts",
    ]);

    // 4. Cold DSH session fails workspaceFiles.list/read -> falls back to resolveWorkspaceCwd + HTTP
    failDshWorkspaceFiles = true;
    fetchedUrls.length = 0;
    dshCalls.length = 0;
    const coldFiles = await adapter.call("local-private", "workspace:files", {
      nodeId: "local-private",
      sessionId: "s-cold",
      dir: "src",
    });
    assert.equal(coldFiles.ok, true);
    assert.equal(dshCalls[0]?.service, "workspaceFiles");
    assert.equal(dshCalls[0]?.method, "list");
    assert.equal(dshCalls[1]?.service, "session");
    assert.equal(dshCalls[1]?.method, "list");
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-files?cwd=%2Fsrv%2Fcold-repo&dir=src",
    );

    fetchedUrls.length = 0;
    dshCalls.length = 0;
    const coldRead = await adapter.call("local-private", "workspace:readFile", {
      nodeId: "local-private",
      sessionId: "s-cold",
      path: "src/index.ts",
    });
    assert.equal(coldRead.ok, true);
    assert.equal(dshCalls[0]?.service, "workspaceFiles");
    assert.equal(dshCalls[0]?.method, "read");
    assert.equal(
      fetchedUrls[0],
      "/api/metis/workspace-file?cwd=%2Fsrv%2Fcold-repo&path=src%2Findex.ts",
    );
  } finally {
    await adapter.dispose();
  }
});

test("workspace:files and workspace:readFile fall back to DSH RPC on legacy node HTTP 404 when live sessionId is provided with cwd", async () => {
  const dshCalls: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        dshCalls.push({ service, method, args });
        return { service, method, args };
      },
      fetchJson: (path) => {
        throw new Error(
          `dsh-adapter: fetchJson(${path}) failed on node "local-private" with HTTP 404: Not Found`,
        );
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    const listRes = await adapter.call("local-private", "workspace:files", {
      nodeId: "local-private",
      sessionId: "s-live-1",
      cwd: "/srv/legacy-repo",
      dir: "src",
    });
    assert.equal(listRes.ok, true);
    assert.deepEqual(dshCalls[0], {
      service: "workspaceFiles",
      method: "list",
      args: ["s-live-1", "src"],
    });

    const readRes = await adapter.call("local-private", "workspace:readFile", {
      nodeId: "local-private",
      sessionId: "s-live-1",
      cwd: "/srv/legacy-repo",
      path: "src/app.ts",
      startLine: 5,
      endLine: 20,
    });
    assert.equal(readRes.ok, true);
    assert.deepEqual(dshCalls[1], {
      service: "workspaceFiles",
      method: "read",
      args: ["s-live-1", "src/app.ts", { offset: 5, limit: 16 }],
    });

    // Empty workspace (no live DSH session) still surfaces UNSUPPORTED on legacy 404
    const noSessionRes = await adapter.call("local-private", "workspace:files", {
      nodeId: "local-private",
      cwd: "/srv/legacy-repo",
      dir: ".",
    });
    assert.equal(noSessionRes.ok, false);
    assert.equal(noSessionRes.code, "UNSUPPORTED");
  } finally {
    await adapter.dispose();
  }
});

test("root sessions:follow uses passive activate: false initially and after reconnect while streaming live events", async () => {
  const followOpenCalls: Array<{
    readonly service: string;
    readonly method: string;
    readonly args: readonly unknown[];
  }> = [];
  const followStreams: Array<ReturnType<typeof createFakeStream>> = [];
  const events: StreamEvent[] = [];

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      openStream: (service, method, args) => {
        const ctrl = createFakeStream();
        if (service === "session" && method === "follow") {
          followOpenCalls.push({ service, method, args });
          followStreams.push(ctrl);
        }
        return ctrl.stream;
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (ev) => events.push(ev),
  });

  try {
    const res = await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "root-cold-1",
    });
    assert.deepEqual(res, {
      ok: true,
      data: { following: true, sessionId: "root-cold-1" },
    });
    assert.deepEqual(followOpenCalls[0], {
      service: "session",
      method: "follow",
      args: [
        {
          address: { kind: "session", sessionId: "root-cold-1" },
          activate: false,
          assistantStream: true,
          maxMessages: 2000,
        },
      ],
    });

    // Live assistantStream chunks still stream when passive follow is active
    followStreams[0]?.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        chunk: { type: "text-delta", text: "hello live" },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      events.some(
        (ev) =>
          ev.type === "conversation.delta" &&
          ev.sessionId === "root-cold-1" &&
          (ev.payload as { delta?: string })?.delta === "hello live",
      ),
    );

    // Connection restore also re-opens follow with activate: false
    const fakeHandle = fakePool.handles.get("local-private")!;
    fakeHandle.setState("reconnecting");
    fakeHandle.setState("connected");
    assert.equal(followOpenCalls.length, 2);
    assert.deepEqual(followOpenCalls[1], followOpenCalls[0]);
  } finally {
    await adapter.dispose();
  }
});

test("sessions:setPermission prefers unified /api/metis/sessions/permission-mode and falls back on legacy HTTP 404 for DSH", async () => {
  const unifiedCalls: Array<Record<string, unknown>> = [];
  const invoked: Array<{ service: string; method: string; args: readonly unknown[] }> = [];
  let unified404 = false;
  let unknownDefaultOnce = false;
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      fetchJson: (path, init) => {
        if (path === "/api/metis/sessions/permission-mode") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          unifiedCalls.push(body);
          if (unified404) {
            throw new Error("POST /api/metis/sessions/permission-mode failed: HTTP 404 Not Found");
          }
          return { ok: true, sessionId: body.sessionId, mode: body.mode };
        }
        throw new Error(`unexpected fetch ${path}`);
      },
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        if (
          service === "commands" &&
          method === "execute" &&
          args[1] === "/permission default" &&
          !unknownDefaultOnce
        ) {
          unknownDefaultOnce = true;
          return {
            commandId: "cmd-1",
            result: {
              kind: "error",
              text: 'unknown preset "default" (available: read-only, workspace-write, danger-full-access)',
            },
          };
        }
        return { commandId: "cmd-2", result: { kind: "success", text: "preset" } };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });
  try {
    // 1. Primary unified path succeeds without touching legacy DSH invoke
    const unifiedRes = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "s-1",
      mode: "plan",
    });
    assert.deepEqual(unifiedRes, {
      ok: true,
      data: { ok: true, sessionId: "s-1", mode: "plan" },
    });
    assert.deepEqual(unifiedCalls, [{ sessionId: "s-1", mode: "plan" }]);
    assert.equal(invoked.length, 0);

    // 2. Legacy node returning HTTP 404 falls back to DSH /permission presets
    unified404 = true;
    const res = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "s-1",
      mode: "default",
    });
    assert.deepEqual(res, {
      ok: true,
      data: { mode: "default", preset: "workspace-write" },
    });
    assert.deepEqual(
      invoked.map((call) => [call.service, call.method, call.args]),
      [
        ["commands", "execute", ["s-1", "/permission default", []]],
        ["commands", "execute", ["s-1", "/permission workspace-write", []]],
      ],
    );

    invoked.length = 0;
    unknownDefaultOnce = true;
    const autoEdit = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "s-1",
      mode: "auto-edit",
    });
    assert.deepEqual(autoEdit, {
      ok: true,
      data: { mode: "auto-edit", preset: "auto-edit" },
    });

    const invalid = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "s-1",
      mode: "bogus",
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, "INVALID_REQUEST");
  } finally {
    await adapter.dispose();
  }
});

test("approval waterfall honors session allow grants", async () => {
  const events: StreamEvent[] = [];
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      invoke: () => ({ accepted: true }),
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (ev) => events.push(ev),
    now: () => 3000,
  });
  try {
    await adapter.call("local-private", "sessions:list", {
      nodeId: "local-private",
    });
    const fake = fakePool.handles.get("local-private")!;
    const first = fake.triggerWaterfall(
      "approval/request",
      { toolName: "zsh", callId: "ap-grant-1", reason: "run" },
      { agentId: "s-grant" },
    );
    await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "s-grant",
      approvalId: "ap-grant-1",
      decision: "always",
    });
    assert.equal(await first, "allowed-once");

    const beforeCount = events.filter((e) => e.type === "approval.requested").length;
    const second = fake.triggerWaterfall(
      "approval/request",
      { toolName: "zsh", callId: "ap-grant-2", reason: "run again" },
      { agentId: "s-grant" },
    );
    assert.equal(await second, "allowed-once");
    assert.equal(
      events.filter((e) => e.type === "approval.requested").length,
      beforeCount,
    );
  } finally {
    await adapter.dispose();
  }
});

test("attention:respondApproval forwards rememberSession to unified route and legacy ACP fallback on 404", async () => {
  const unifiedBodies: Array<Record<string, unknown>> = [];
  const legacyBodies: Array<Record<string, unknown>> = [];
  let unifiedNotFound = false;
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      fetchJson: (path, init) => {
        if (path === "/api/metis/sessions/permission") {
          if (unifiedNotFound) {
            throw new Error(
              'dsh-adapter: fetchJson(/api/metis/sessions/permission) failed on node "local-private" with HTTP 404: {"error":"not_found"}',
            );
          }
          unifiedBodies.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
          return { ok: true };
        }
        if (path === "/api/metis/acp/sessions/permission") {
          legacyBodies.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
          return { ok: true };
        }
        throw new Error(`unexpected fetch ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });
  try {
    const res = await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      requestId: "req-1",
      decision: "approve",
      optionId: "allow_once",
      rememberSession: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(unifiedBodies, [
      {
        sessionId: "acp-agy-1",
        requestId: "req-1",
        decision: "allow_session",
        optionId: "allow_once",
        rememberSession: true,
      },
    ]);

    unifiedNotFound = true;
    const fallbackRes = await adapter.call(
      "local-private",
      "attention:respondApproval",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        requestId: "req-2",
        decision: "approve",
        optionId: "allow_once",
        rememberSession: true,
      },
    );
    assert.equal(fallbackRes.ok, true);
    assert.deepEqual(legacyBodies, [
      {
        sessionId: "acp-agy-1",
        requestId: "req-2",
        optionId: "allow_once",
        rememberSession: true,
      },
    ]);
  } finally {
    await adapter.dispose();
  }
});

test("sessions:setPermission sends canonical mode via unified route first and falls back to ACP route only on route 404", async () => {
  const unifiedBodies: Array<Record<string, unknown>> = [];
  const legacyAcpBodies: Array<Record<string, unknown>> = [];
  let unifiedMode: "ok" | "route-404" | "session-404" = "ok";
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      fetchJson: (path, init) => {
        if (path === "/api/metis/sessions/permission-mode") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          unifiedBodies.push(body);
          if (unifiedMode === "route-404") {
            throw new Error("POST /api/metis/sessions/permission-mode failed: HTTP 404 Not Found");
          }
          if (unifiedMode === "session-404") {
            throw new Error(
              'POST /api/metis/sessions/permission-mode failed: HTTP 404 {"ok":false,"error":"session not found","code":"SESSION_NOT_FOUND"}',
            );
          }
          return { ok: true, sessionId: body.sessionId, mode: body.mode };
        }
        if (path === "/api/metis/acp/sessions/permission-mode") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          legacyAcpBodies.push(body);
          return { session: { sessionId: body.sessionId, permissionMode: body.mode } };
        }
        throw new Error(`unexpected fetch ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });
  try {
    for (const mode of ["plan", "default", "auto-edit", "full-access"] as const) {
      const res = await adapter.call("local-private", "sessions:setPermission", {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        mode,
      });
      assert.equal(res.ok, true, `mode ${mode} should succeed`);
    }
    assert.deepEqual(unifiedBodies, [
      { sessionId: "acp-agy-1", mode: "plan" },
      { sessionId: "acp-agy-1", mode: "default" },
      { sessionId: "acp-agy-1", mode: "auto-edit" },
      { sessionId: "acp-agy-1", mode: "full-access" },
    ]);
    assert.equal(legacyAcpBodies.length, 0);

    // Route 404 falls back to legacy ACP route
    unifiedMode = "route-404";
    const fallbackRes = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      mode: "plan",
    });
    assert.equal(fallbackRes.ok, true);
    assert.deepEqual(legacyAcpBodies, [{ sessionId: "acp-agy-1", mode: "plan" }]);

    // Domain 404 (SESSION_NOT_FOUND) does NOT fall back to legacy ACP route
    unifiedMode = "session-404";
    const missingRes = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "acp-agy-missing",
      mode: "plan",
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, "SESSION_NOT_FOUND");
    assert.equal(legacyAcpBodies.length, 1);
  } finally {
    await adapter.dispose();
  }
});

test("commands:list and commands:execute forward cleanly through MetisRuntimeClient", async () => {
  const requests: Array<{ path: string; method?: string; body?: unknown }> = [];
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      fetchJson: (path, init) => {
        requests.push({
          path,
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (path.startsWith("/api/metis/commands?")) {
          return {
            commands: [
              {
                name: "plan",
                description: "计划模式",
                source: "metis",
                aliases: ["计划"],
                inputHint: "[off | 提示词]",
                executionKind: "action",
              },
              {
                name: "review:pr",
                description: "审查 PR",
                source: "skill",
                executionKind: "prompt",
              },
            ],
          };
        }
        if (path === "/api/metis/commands/execute") {
          return {
            outcome: "executed",
            commandName: "plan",
            message: "已切入计划模式（plan）",
            statePatch: { permissionMode: "plan" },
          };
        }
        throw new Error(`unexpected fetch ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });
  try {
    const listRes = await adapter.call("local-private", "commands:list", {
      nodeId: "local-private",
      provider: "acp:agy",
      cwd: "/repo/metis",
    });
    assert.equal(listRes.ok, true);
    assert.equal(
      requests[0]?.path,
      "/api/metis/commands?provider=acp%3Aagy&cwd=%2Frepo%2Fmetis",
    );
    assert.deepEqual((listRes.data as { commands: unknown[] }).commands.length, 2);

    const execRes = await adapter.call("local-private", "commands:execute", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      line: "/plan",
    });
    assert.deepEqual(execRes, {
      ok: true,
      data: {
        outcome: "executed",
        commandName: "plan",
        message: "已切入计划模式（plan）",
        statePatch: { permissionMode: "plan" },
      },
    });
    assert.deepEqual(requests[1], {
      path: "/api/metis/commands/execute",
      method: "POST",
      body: { sessionId: "acp-agy-1", line: "/plan" },
    });

    const draftErr = await adapter.call("local-private", "commands:execute", {
      nodeId: "local-private",
      sessionId: "draft:local:ws",
      line: "/plan",
    });
    assert.equal(draftErr.ok, false);
    assert.equal(draftErr.code, "INVALID_REQUEST");

    const missingErr = await adapter.call("local-private", "commands:execute", {
      nodeId: "local-private",
      sessionId: "s-1",
      line: "   ",
    });
    assert.equal(missingErr.ok, false);
    assert.equal(missingErr.code, "INVALID_REQUEST");
  } finally {
    await adapter.dispose();
  }
});

test("runtime:engines and runtime:sessionEvents forward cleanly through MetisRuntimeClient", async () => {
  const requests: Array<{ path: string; method?: string }> = [];
  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      fetchJson: (path, init) => {
        requests.push({ path, method: init?.method });
        if (path === "/api/metis/runtime/engines") {
          return {
            engines: [
              {
                engineId: "dsh",
                displayName: "Metis Native",
                protocol: "dsh",
                available: true,
                capabilities: {
                  supportsQueue: true,
                  supportsSteer: true,
                  supportsFork: true,
                  supportsDelete: false,
                  supportsResume: true,
                  supportsQuestions: true,
                  supportsPermissionModes: true,
                  supportsTurnDiff: true,
                  supportsSubagentCancel: true,
                  supportsCompact: true,
                },
              },
              {
                engineId: "agy",
                displayName: "AGY",
                protocol: "acp",
                available: true,
                capabilities: {
                  supportsQueue: false,
                  supportsSteer: false,
                  supportsFork: false,
                  supportsDelete: true,
                  supportsResume: true,
                  supportsQuestions: false,
                  supportsPermissionModes: true,
                  supportsTurnDiff: false,
                  supportsSubagentCancel: true,
                  supportsCompact: false,
                },
              },
            ],
          };
        }
        if (path.startsWith("/api/metis/sessions/events?")) {
          return {
            sessionId: "acp-agy-1",
            protocol: "acp",
            events: [
              {
                seq: 11,
                sessionId: "acp-agy-1",
                protocol: "acp",
                timestampMs: 1_700_000_000_000,
                kind: "assistant_delta",
                text: "hello",
              },
            ],
            lastSeq: 11,
            hasMore: false,
            state: "running",
            permissionMode: "plan",
          };
        }
        throw new Error(`unexpected fetch ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });
  try {
    const enginesRes = await adapter.call("local-private", "runtime:engines", {
      nodeId: "local-private",
    });
    assert.equal(enginesRes.ok, true);
    assert.equal(requests[0]?.path, "/api/metis/runtime/engines");
    assert.equal(
      (enginesRes.data as { engines: Array<{ engineId: string }> }).engines
        .length,
      2,
    );

    const eventsRes = await adapter.call(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        sinceSeq: 10,
        limit: 50,
      },
    );
    assert.equal(eventsRes.ok, true);
    assert.equal(
      requests[1]?.path,
      "/api/metis/sessions/events?sessionId=acp-agy-1&sinceSeq=10&limit=50",
    );
    assert.equal((eventsRes.data as { lastSeq: number }).lastSeq, 11);

    const missingSessionRes = await adapter.call(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
      },
    );
    assert.equal(missingSessionRes.ok, false);
    assert.equal(missingSessionRes.code, "INVALID_REQUEST");
  } finally {
    await adapter.dispose();
  }
});

test("sessions lifecycle & models:select prefer unified runtime routes, fall back on legacy 404, and do not mis-fallback on domain 404", async () => {
  const unifiedCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const legacyAcpCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const legacyDshInvokes: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];
  let mode: "unified" | "route-404" | "domain-404" = "unified";

  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      fetchJson: (path, init) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (path.startsWith("/api/metis/sessions/")) {
          unifiedCalls.push({ path, body });
          if (mode === "route-404") {
            throw new Error(`POST ${path} failed: HTTP 404 Not Found`);
          }
          if (mode === "domain-404") {
            throw new Error(
              `POST ${path} failed: HTTP 404 {"ok":false,"error":"session not found","code":"SESSION_NOT_FOUND"}`,
            );
          }
          if (path === "/api/metis/sessions/cancel") {
            return { ok: true, sessionId: body.sessionId, cancelled: true };
          }
          if (path === "/api/metis/sessions/config") {
            return {
              ok: true,
              sessionId: body.sessionId,
              provider: body.provider,
              model: body.model,
              reasoningEffort: body.reasoningEffort,
            };
          }
          return { ok: true, sessionId: body.sessionId };
        }
        if (path.startsWith("/api/metis/acp/sessions/")) {
          legacyAcpCalls.push({ path, body });
          return { ok: true };
        }
        throw new Error(`unexpected fetch ${path}`);
      },
      invoke: (service, method, args) => {
        legacyDshInvokes.push({ service, method, args });
        return { service, method, args };
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // 1. Unified mode routes all lifecycle + session config RPCs through /api/metis/sessions/*
    assert.deepEqual(
      await adapter.call("local-private", "sessions:stop", {
        nodeId: "local-private",
        sessionId: "s-1",
        isSubagent: true,
      }),
      { ok: true, data: { ok: true, sessionId: "s-1", cancelled: true } },
    );
    assert.deepEqual(
      await adapter.call("local-private", "chat:abort", {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
      }),
      { ok: true, data: { ok: true, sessionId: "acp-agy-1", cancelled: true } },
    );
    assert.deepEqual(
      await adapter.call("local-private", "sessions:archive", {
        nodeId: "local-private",
        sessionId: "s-1",
        stopActivity: true,
      }),
      { ok: true, data: { ok: true, sessionId: "s-1" } },
    );
    assert.deepEqual(
      await adapter.call("local-private", "sessions:restore", {
        nodeId: "local-private",
        sessionId: "s-1",
      }),
      { ok: true, data: { ok: true, sessionId: "s-1" } },
    );
    assert.deepEqual(
      await adapter.call("local-private", "sessions:delete", {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        force: true,
      }),
      { ok: true, data: { ok: true, sessionId: "acp-agy-1" } },
    );
    assert.deepEqual(
      await adapter.call("local-private", "models:select", {
        nodeId: "local-private",
        sessionId: "s-1",
        provider: "deepseek",
        model: "deepseek-reasoner",
        reasoningEffort: "high",
      }),
      {
        ok: true,
        data: {
          ok: true,
          sessionId: "s-1",
          provider: "deepseek",
          model: "deepseek-reasoner",
          reasoningEffort: "high",
        },
      },
    );
    assert.deepEqual(
      unifiedCalls.map((c) => [c.path, c.body]),
      [
        ["/api/metis/sessions/cancel", { sessionId: "s-1", isSubagent: true }],
        ["/api/metis/sessions/cancel", { sessionId: "acp-agy-1" }],
        ["/api/metis/sessions/archive", { sessionId: "s-1", stopActivity: true }],
        ["/api/metis/sessions/restore", { sessionId: "s-1" }],
        ["/api/metis/sessions/delete", { sessionId: "acp-agy-1", force: true }],
        [
          "/api/metis/sessions/config",
          {
            sessionId: "s-1",
            provider: "deepseek",
            model: "deepseek-reasoner",
            reasoningEffort: "high",
          },
        ],
      ],
    );
    assert.equal(legacyDshInvokes.length, 0);
    assert.equal(legacyAcpCalls.length, 0);

    // 2. Legacy node HTTP 404 falls back cleanly to legacy DSH invoke & legacy ACP routes
    mode = "route-404";
    assert.equal(
      (
        await adapter.call("local-private", "sessions:stop", {
          nodeId: "local-private",
          sessionId: "s-1",
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "sessions:stop", {
          nodeId: "local-private",
          sessionId: "child-1",
          isSubagent: true,
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "sessions:archive", {
          nodeId: "local-private",
          sessionId: "s-1",
          force: true,
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "sessions:restore", {
          nodeId: "local-private",
          sessionId: "s-1",
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "models:select", {
          nodeId: "local-private",
          sessionId: "s-1",
          provider: "deepseek",
          model: "deepseek-chat",
        })
      ).ok,
      true,
    );
    assert.deepEqual(
      legacyDshInvokes.map((c) => [c.service, c.method, c.args]),
      [
        ["session", "cancel", [{ sessionId: "s-1" }]],
        ["subagents", "interruptByUser", ["child-1"]],
        ["workspace", "archiveSession", [{ sessionId: "s-1", stopActivity: true }]],
        ["workspace", "unarchiveSession", [{ sessionId: "s-1" }]],
        [
          "session",
          "selectModel",
          [{ sessionId: "s-1", provider: "deepseek", model: "deepseek-chat" }],
        ],
      ],
    );

    // Legacy ACP fallbacks on route 404
    assert.equal(
      (
        await adapter.call("local-private", "sessions:delete", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
          force: true,
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "sessions:archive", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
          stopActivity: true,
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "sessions:restore", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "sessions:stop", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "models:select", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
          provider: "acp:agy",
          model: "gemini-3-pro",
          reasoningEffort: "high",
        })
      ).ok,
      true,
    );
    assert.deepEqual(
      legacyAcpCalls.map((c) => [c.path, c.body]),
      [
        ["/api/metis/acp/sessions/delete", { sessionId: "acp-agy-1", force: true }],
        ["/api/metis/acp/sessions/archive", { sessionId: "acp-agy-1", force: true }],
        ["/api/metis/acp/sessions/restore", { sessionId: "acp-agy-1" }],
        ["/api/metis/acp/sessions/cancel", { sessionId: "acp-agy-1" }],
        [
          "/api/metis/acp/sessions/config",
          { sessionId: "acp-agy-1", configId: "model", value: "gemini-3-pro" },
        ],
        [
          "/api/metis/acp/sessions/config",
          { sessionId: "acp-agy-1", configId: "thought_level", value: "high" },
        ],
      ],
    );

    // 3. Domain 404 (SESSION_NOT_FOUND) MUST NOT fall back to legacy DSH or ACP routes
    mode = "domain-404";
    const dshCountBefore = legacyDshInvokes.length;
    const acpCountBefore = legacyAcpCalls.length;
    for (const [method, payload] of [
      ["sessions:stop", { nodeId: "local-private", sessionId: "s-missing" }],
      ["sessions:archive", { nodeId: "local-private", sessionId: "s-missing" }],
      ["sessions:restore", { nodeId: "local-private", sessionId: "s-missing" }],
      ["sessions:delete", { nodeId: "local-private", sessionId: "acp-missing" }],
      [
        "models:select",
        {
          nodeId: "local-private",
          sessionId: "s-missing",
          provider: "deepseek",
          model: "deepseek-chat",
        },
      ],
    ] as const) {
      const res = await adapter.call("local-private", method, payload);
      assert.equal(res.ok, false, `${method} should surface SESSION_NOT_FOUND`);
      assert.equal(res.code, "SESSION_NOT_FOUND");
    }
    assert.equal(legacyDshInvokes.length, dshCountBefore);
    assert.equal(legacyAcpCalls.length, acpCountBefore);
  } finally {
    await adapter.dispose();
  }
});

test("workspace:diff forwards fingerprintOnly=1 in working-tree mode and returns fingerprint", async () => {
  const fetchedUrls: string[] = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        fetchedUrls.push(path);
        if (path.startsWith("/api/metis/workspace-diff?")) {
          return {
            scope: "working-tree",
            isGitRepo: true,
            baseSha: "abc1234",
            fingerprint: "v1:deadbeef0123456789abcdef",
            fingerprintOnly: path.includes("fingerprintOnly=1"),
            total: 2,
            added: 0,
            deleted: 0,
            files: [],
          };
        }
        throw new Error(`HTTP 404 Not Found: ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-fp",
  });

  try {
    const res = await adapter.call<{
      scope: string;
      fingerprint?: string;
      fingerprintOnly?: boolean;
      total: number;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      cwd: "/srv/repo",
      mode: "working-tree",
      fingerprintOnly: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(fetchedUrls, [
      "/api/metis/workspace-diff?cwd=%2Fsrv%2Frepo&fingerprintOnly=1",
    ]);
    if (res.ok) {
      assert.equal(res.data.fingerprint, "v1:deadbeef0123456789abcdef");
      assert.equal(res.data.fingerprintOnly, true);
      assert.equal(res.data.total, 2);
    }
  } finally {
    await adapter.dispose();
  }
});

test("workspace:diff turn mode aggregates DSH subagent turns with same-cwd dedup, isolated worktree disambiguation, 404 resilience, and single-file routing", async () => {
  const fetchedUrls: string[] = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        fetchedUrls.push(path);
        // Parent turn summary
        if (path === "/api/changes.summary?sessionId=parent-1&seq=10") {
          return {
            turn: 2,
            total: 2,
            added: 8,
            deleted: 2,
            files: [
              { path: "src/shared.ts", display: "src/shared.ts", added: 5, deleted: 1 },
              { path: "src/parent.ts", display: "src/parent.ts", added: 3, deleted: 1 },
            ],
          };
        }
        if (path === "/api/changes.diff?sessionId=parent-1&seq=10&index=0") {
          return { kind: "text", hunks: [{ lines: ["+parent-shared"] }] };
        }
        // Same-cwd subagent turn summary: overlaps src/shared.ts + adds unique src/child-only.ts
        if (path === "/api/changes.summary?sessionId=sub-same&seq=2") {
          return {
            turn: 1,
            total: 2,
            added: 9,
            deleted: 1,
            files: [
              { path: "src/shared.ts", display: "src/shared.ts", added: 5, deleted: 1 },
              { path: "src/child-only.ts", display: "src/child-only.ts", added: 4, deleted: 0 },
            ],
          };
        }
        if (path === "/api/changes.diff?sessionId=sub-same&seq=2&index=1") {
          return { kind: "text", hunks: [{ lines: ["+child-only"] }] };
        }
        // Isolated worktree subagent turn summary: also touches src/shared.ts in different cwd
        if (path === "/api/changes.summary?sessionId=sub-wt&seq=3") {
          return {
            turn: 1,
            total: 1,
            added: 6,
            deleted: 2,
            files: [
              { path: "src/shared.ts", display: "src/shared.ts", added: 6, deleted: 2 },
            ],
          };
        }
        if (path === "/api/changes.diff?sessionId=sub-wt&seq=3&index=0") {
          return { kind: "text", hunks: [{ lines: ["+worktree-shared"] }] };
        }
        // Expired subagent turn -> 404
        if (path === "/api/changes.summary?sessionId=sub-expired&seq=1") {
          throw new Error("HTTP 404 Not Found");
        }
        // Negative seq is rejected with HTTP 400 by upstream DSH
        if (path.includes("seq=-")) {
          throw new Error(`HTTP 400 Bad Request: negative seq (${path})`);
        }
        // Expired parent turn -> 404
        if (path === "/api/changes.summary?sessionId=parent-expired&seq=9") {
          throw new Error("HTTP 404 Not Found");
        }
        throw new Error(`HTTP 404 Not Found: ${path}`);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-sub-diff",
  });

  const subagentTurns = [
    { sessionId: "sub-same", seq: 2, label: "Same-CWD Worker", cwd: "/srv/repo" },
    { sessionId: "sub-wt", seq: 3, label: "Worktree Worker", cwd: "/srv/repo/.worktrees/wt-1" },
    { sessionId: "sub-expired", seq: 1, label: "Expired Worker", cwd: "/srv/repo" },
  ] as const;

  try {
    // 1. Summary aggregation: deduplicates same-cwd src/shared.ts, keeps unique same-cwd file,
    //    keeps isolated worktree src/shared.ts with disambiguated entryKey + isolatedCwd, ignores 404 child.
    fetchedUrls.length = 0;
    const summaryRes = await adapter.call<{
      scope: string;
      turnSeq: number;
      total: number;
      added: number;
      deleted: number;
      files: Array<{
        path: string;
        fileIndex: number;
        hunksLoaded: boolean;
        sourceSessionId?: string;
        sourceLabel?: string;
        sourceCwd?: string;
        sourceTurnSeq?: number;
        sourceFileIndex?: number;
        entryKey?: string;
        isolatedCwd?: boolean;
      }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-1",
      cwd: "/srv/repo",
      mode: "turn",
      seq: 10,
      summaryOnly: true,
      subagentTurns,
    });
    assert.equal(summaryRes.ok, true);
    if (summaryRes.ok) {
      assert.equal(summaryRes.data.scope, "turn");
      assert.equal(summaryRes.data.total, 4);
      assert.equal(summaryRes.data.added, 5 + 3 + 4 + 6);
      assert.equal(summaryRes.data.deleted, 1 + 1 + 0 + 2);
      assert.equal(summaryRes.data.files.length, 4);

      const [f0, f1, f2, f3] = summaryRes.data.files;
      assert.equal(f0?.path, "src/shared.ts");
      assert.equal(f0?.fileIndex, 0);
      assert.equal(f0?.sourceSessionId, undefined);
      assert.equal(f1?.path, "src/parent.ts");
      assert.equal(f1?.fileIndex, 1);
      assert.equal(f1?.sourceSessionId, undefined);

      assert.equal(f2?.path, "src/child-only.ts");
      assert.equal(f2?.fileIndex, 2);
      assert.equal(f2?.sourceSessionId, "sub-same");
      assert.equal(f2?.sourceLabel, "Same-CWD Worker");
      assert.equal(f2?.sourceCwd, "/srv/repo");
      assert.equal(f2?.sourceTurnSeq, 2);
      assert.equal(f2?.sourceFileIndex, 1);
      assert.equal(f2?.isolatedCwd, undefined);
      assert.ok(f2?.entryKey);

      assert.equal(f3?.path, "src/shared.ts");
      assert.equal(f3?.fileIndex, 3);
      assert.equal(f3?.sourceSessionId, "sub-wt");
      assert.equal(f3?.sourceLabel, "Worktree Worker");
      assert.equal(f3?.sourceCwd, "/srv/repo/.worktrees/wt-1");
      assert.equal(f3?.sourceTurnSeq, 3);
      assert.equal(f3?.sourceFileIndex, 0);
      assert.equal(f3?.isolatedCwd, true);
      assert.ok(f3?.entryKey && f3.entryKey !== f2?.entryKey);
    }

    // 2. Direct single-file detail routing via sourceSessionId + sourceTurnSeq + sourceFileIndex
    fetchedUrls.length = 0;
    const directRes = await adapter.call<{
      files: Array<{
        path: string;
        fileIndex: number;
        sourceSessionId?: string;
        sourceTurnSeq?: number;
        sourceFileIndex?: number;
        isolatedCwd?: boolean;
        diff?: { hunks?: Array<{ lines: string[] }> };
      }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-1",
      cwd: "/srv/repo",
      mode: "turn",
      seq: 10,
      fileIndex: 3,
      path: "src/shared.ts",
      sourceSessionId: "sub-wt",
      sourceTurnSeq: 3,
      sourceFileIndex: 0,
      subagentTurns,
    });
    assert.equal(directRes.ok, true);
    assert.deepEqual(fetchedUrls, [
      "/api/changes.summary?sessionId=sub-wt&seq=3",
      "/api/changes.diff?sessionId=sub-wt&seq=3&index=0",
    ]);
    if (directRes.ok) {
      assert.equal(directRes.data.files.length, 1);
      assert.equal(directRes.data.files[0]?.path, "src/shared.ts");
      assert.equal(directRes.data.files[0]?.fileIndex, 3);
      assert.equal(directRes.data.files[0]?.sourceSessionId, "sub-wt");
      assert.equal(directRes.data.files[0]?.isolatedCwd, true);
      assert.deepEqual(directRes.data.files[0]?.diff?.hunks?.[0]?.lines, [
        "+worktree-shared",
      ]);
    }

    // 3. Merged-index single-file routing without explicit source* params routes to child session
    fetchedUrls.length = 0;
    const mergedIdxRes = await adapter.call<{
      files: Array<{
        path: string;
        fileIndex: number;
        sourceSessionId?: string;
        diff?: { hunks?: Array<{ lines: string[] }> };
      }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-1",
      cwd: "/srv/repo",
      mode: "turn",
      seq: 10,
      fileIndex: 2,
      subagentTurns,
    });
    assert.equal(mergedIdxRes.ok, true);
    assert.ok(
      fetchedUrls.includes("/api/changes.diff?sessionId=sub-same&seq=2&index=1"),
    );
    if (mergedIdxRes.ok) {
      assert.equal(mergedIdxRes.data.files.length, 1);
      assert.equal(mergedIdxRes.data.files[0]?.path, "src/child-only.ts");
      assert.equal(mergedIdxRes.data.files[0]?.fileIndex, 2);
      assert.equal(mergedIdxRes.data.files[0]?.sourceSessionId, "sub-same");
      assert.deepEqual(mergedIdxRes.data.files[0]?.diff?.hunks?.[0]?.lines, [
        "+child-only",
      ]);
    }

    // 4. Parent 404 with a live child turn still returns child files (not expired)
    const parentExpiredRes = await adapter.call<{
      expired?: boolean;
      total: number;
      files: Array<{ path: string; sourceSessionId?: string }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-expired",
      cwd: "/srv/repo",
      mode: "turn",
      seq: 9,
      summaryOnly: true,
      subagentTurns: [
        { sessionId: "sub-wt", seq: 3, label: "Worktree Worker", cwd: "/srv/repo/.worktrees/wt-1" },
      ],
    });
    assert.equal(parentExpiredRes.ok, true);
    if (parentExpiredRes.ok) {
      assert.equal(parentExpiredRes.data.expired, undefined);
      assert.equal(parentExpiredRes.data.total, 1);
      assert.equal(parentExpiredRes.data.files[0]?.sourceSessionId, "sub-wt");
    }

    // 5. Parent 404 + all children 404 returns expired: true
    const allExpiredRes = await adapter.call<{
      expired?: boolean;
      files: unknown[];
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-expired",
      cwd: "/srv/repo",
      mode: "turn",
      seq: 9,
      summaryOnly: true,
      subagentTurns: [{ sessionId: "sub-expired", seq: 1 }],
    });
    assert.equal(allExpiredRes.ok, true);
    if (allExpiredRes.ok) {
      assert.equal(allExpiredRes.data.expired, true);
      assert.deepEqual(allExpiredRes.data.files, []);
    }

    // 6. Synthetic negative parent seq (-turn) with live subagent turns skips parent fetch
    //    (so HTTP 400 on negative seq never breaks subagent-only turns) and supports both
    //    summaryOnly and single-file detail queries.
    fetchedUrls.length = 0;
    const syntheticSummaryRes = await adapter.call<{
      expired?: boolean;
      turnSeq?: number;
      total: number;
      files: Array<{
        path: string;
        fileIndex?: number;
        sourceSessionId?: string;
        sourceTurnSeq?: number;
        sourceFileIndex?: number;
      }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-subagent-only",
      cwd: "/srv/repo",
      mode: "turn",
      seq: -1,
      summaryOnly: true,
      subagentTurns: [
        {
          sessionId: "sub-wt",
          seq: 3,
          label: "Worktree Worker",
          cwd: "/srv/repo/.worktrees/wt-1",
        },
      ],
    });
    assert.equal(syntheticSummaryRes.ok, true);
    assert.equal(
      fetchedUrls.some((url) => url.includes("seq=-1")),
      false,
      "must not issue HTTP request for synthetic negative parent seq",
    );
    if (syntheticSummaryRes.ok) {
      assert.equal(syntheticSummaryRes.data.expired, undefined);
      assert.equal(syntheticSummaryRes.data.turnSeq, -1);
      assert.equal(syntheticSummaryRes.data.total, 1);
      assert.equal(syntheticSummaryRes.data.files[0]?.path, "src/shared.ts");
      assert.equal(syntheticSummaryRes.data.files[0]?.sourceSessionId, "sub-wt");
    }

    fetchedUrls.length = 0;
    const syntheticDetailRes = await adapter.call<{
      files: Array<{
        path: string;
        sourceSessionId?: string;
        diff?: { hunks?: Array<{ lines?: string[] }> };
      }>;
    }>("local-private", "workspace:diff", {
      nodeId: "local-private",
      sessionId: "parent-subagent-only",
      cwd: "/srv/repo",
      mode: "turn",
      seq: -1,
      path: "src/shared.ts",
      fileIndex: 0,
      sourceSessionId: "sub-wt",
      sourceTurnSeq: 3,
      sourceFileIndex: 0,
      subagentTurns: [
        {
          sessionId: "sub-wt",
          seq: 3,
          label: "Worktree Worker",
          cwd: "/srv/repo/.worktrees/wt-1",
        },
      ],
    });
    assert.equal(syntheticDetailRes.ok, true);
    assert.equal(
      fetchedUrls.some((url) => url.includes("seq=-1")),
      false,
    );
    if (syntheticDetailRes.ok) {
      assert.equal(syntheticDetailRes.data.files.length, 1);
      assert.equal(syntheticDetailRes.data.files[0]?.sourceSessionId, "sub-wt");
      assert.deepEqual(
        syntheticDetailRes.data.files[0]?.diff?.hunks?.[0]?.lines,
        ["+worktree-shared"],
      );
    }
  } finally {
    await adapter.dispose();
  }
});

test("runtime:quotas and runtime:quotaRefresh mode dispatch against modern runtime routes", async () => {
  const calls: Array<{ path: string; method?: string; body?: string }> = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        calls.push({
          path,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (path === "/api/metis/runtime/quotas" && !init?.method) {
          return {
            revision: 7,
            quotas: [
              {
                sourceKey: "acp:agy",
                engineId: "agy",
                displayName: "Antigravity",
                source: "cli_probe",
                status: "ok",
                fetchedAt: 1_700_000_000_000,
                capturedAtMs: 1_700_000_000_000,
                pools: [
                  {
                    poolId: "gemini-pro",
                    label: "Gemini Pro",
                    state: "available",
                    meters: [
                      {
                        meterId: "5h",
                        window: "PT5H",
                        remainingPercent: 80,
                        status: "ok",
                      },
                    ],
                  },
                ],
              },
            ],
          };
        }
        if (path === "/api/metis/runtime/quotas" && init?.method === "POST") {
          return {
            revision: 8,
            quotas: [
              {
                sourceKey: "acp:agy",
                engineId: "agy",
                displayName: "Antigravity",
                source: "cli_probe",
                status: "ok",
                fetchedAt: 1_700_000_005_000,
                capturedAtMs: 1_700_000_005_000,
                pools: [
                  {
                    poolId: "gemini-pro",
                    label: "Gemini Pro",
                    state: "available",
                    meters: [
                      {
                        meterId: "5h",
                        window: "PT5H",
                        remainingPercent: 72,
                        status: "ok",
                      },
                    ],
                  },
                ],
              },
            ],
          };
        }
        if (path.startsWith("/api/metis/acp/quota")) {
          return { quotas: {}, engines: [] };
        }
        return {};
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-runtime-quotas",
  });

  try {
    const getRes = await adapter.call<{
      quotas: Array<{ sourceKey: string; pools: unknown[] }>;
      revision: number;
    }>("local-private", "runtime:quotas", { nodeId: "local-private" });
    assert.equal(getRes.ok, true);
    if (getRes.ok) {
      assert.equal(getRes.data.revision, 7);
      assert.equal(getRes.data.quotas.length, 1);
      assert.equal(getRes.data.quotas[0]?.sourceKey, "acp:agy");
    }
    assert.equal(calls[0]?.path, "/api/metis/runtime/quotas");
    assert.equal(calls[0]?.method, undefined);

    const postRes = await adapter.call<{
      quotas: Array<{ sourceKey: string; fetchedAt: number }>;
      revision: number;
    }>("local-private", "runtime:quotaRefresh", {
      nodeId: "local-private",
      sourceKey: "acp:agy",
      mode: "manual",
    });
    assert.equal(postRes.ok, true);
    if (postRes.ok) {
      assert.equal(postRes.data.revision, 8);
      assert.equal(postRes.data.quotas[0]?.fetchedAt, 1_700_000_005_000);
    }
    assert.equal(calls[1]?.path, "/api/metis/runtime/quotas");
    assert.equal(calls[1]?.method, "POST");
    assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), {
      sourceKey: "acp:agy",
      mode: "manual",
    });
  } finally {
    await adapter.dispose();
  }
});

test("runtime:quotas and runtime:quotaRefresh gracefully fall back on 404 from older remote nodes", async () => {
  const calls: Array<{ path: string; method?: string }> = [];
  let acpNotFound = false;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        calls.push({ path, method: init?.method });
        if (path === "/api/metis/runtime/quotas") {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/runtime/quotas) failed on node "local-private" with HTTP 404: {"ok":false,"code":"NOT_FOUND","error":"not_found"}',
          );
        }
        if (acpNotFound) {
          throw new Error(
            `dsh-adapter: fetchJson(${path}) failed on node "local-private" with HTTP 404: {"error":"not_found"}`,
          );
        }
        if (path === "/api/metis/acp/engines") {
          return {
            engines: [
              {
                id: "agy",
                displayName: "Antigravity",
                enabled: true,
                status: "ready",
                tier: { id: "pro", name: "Pro" },
                quota: {
                  source: "cli_probe",
                  capturedAtMs: 1_700_000_100_000,
                  pools: [
                    {
                      poolId: "gemini-pro",
                      label: "Gemini Pro",
                      state: "available",
                      meters: [
                        {
                          meterId: "5h",
                          window: "PT5H",
                          usedPercent: 25,
                          status: "ok",
                        },
                      ],
                    },
                  ],
                },
              },
              {
                id: "custom-no-quota",
                displayName: "Custom",
                enabled: true,
                status: "ready",
              },
            ],
          };
        }
        if (path === "/api/metis/acp/quota?driverId=agy&mode=manual") {
          return {
            quotaRevision: 3,
            quotas: {
              agy: {
                source: "cli_probe",
                capturedAtMs: 1_700_000_200_000,
                pools: [
                  {
                    poolId: "gemini-pro",
                    label: "Gemini Pro",
                    state: "available",
                    meters: [
                      {
                        meterId: "5h",
                        window: "PT5H",
                        usedPercent: 85,
                        status: "warning",
                      },
                    ],
                  },
                ],
              },
            },
            engines: [
              {
                id: "agy",
                displayName: "Antigravity",
                enabled: true,
                status: "ready",
              },
            ],
          };
        }
        return {};
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-runtime-quotas-fallback",
  });

  try {
    // 1. GET fallback to /api/metis/acp/engines (no ?probe=1!)
    const getRes = await adapter.call<{
      quotas: Array<{
        sourceKey: string;
        displayName?: string;
        tier?: { id: string; name: string };
        pools: Array<{
          poolId: string;
          meters: Array<{ remainingPercent?: number }>;
        }>;
      }>;
      revision: number;
    }>("local-private", "runtime:quotas", { nodeId: "local-private" });
    assert.equal(getRes.ok, true);
    if (getRes.ok) {
      assert.equal(getRes.data.quotas.length, 1);
      assert.equal(getRes.data.quotas[0]?.sourceKey, "acp:agy");
      assert.equal(getRes.data.quotas[0]?.displayName, "Antigravity");
      assert.equal(getRes.data.quotas[0]?.tier?.name, "Pro");
      assert.equal(
        getRes.data.quotas[0]?.pools[0]?.meters[0]?.remainingPercent,
        75,
      );
    }
    assert.equal(calls[1]?.path, "/api/metis/acp/engines");

    // 2. POST fallback strips acp: prefix and calls GET /api/metis/acp/quota
    const refreshRes = await adapter.call<{
      quotas: Array<{
        sourceKey: string;
        pools: Array<{
          meters: Array<{ remainingPercent?: number }>;
        }>;
      }>;
      revision: number;
    }>("local-private", "runtime:quotaRefresh", {
      nodeId: "local-private",
      sourceKey: "acp:agy",
      mode: "manual",
    });
    assert.equal(refreshRes.ok, true);
    if (refreshRes.ok) {
      assert.equal(refreshRes.data.revision, 3);
      assert.equal(refreshRes.data.quotas.length, 1);
      assert.equal(refreshRes.data.quotas[0]?.sourceKey, "acp:agy");
      assert.equal(
        refreshRes.data.quotas[0]?.pools[0]?.meters[0]?.remainingPercent,
        15,
      );
    }
    assert.equal(
      calls[3]?.path,
      "/api/metis/acp/quota?driverId=agy&mode=manual",
    );

    // 3. When ACP routes also return 404, both return empty quotas cleanly
    acpNotFound = true;
    const emptyGet = await adapter.call<{ quotas: unknown[]; revision: number }>(
      "local-private",
      "runtime:quotas",
      { nodeId: "local-private" },
    );
    assert.equal(emptyGet.ok, true);
    if (emptyGet.ok) {
      assert.deepEqual(emptyGet.data, { quotas: [], revision: 0 });
    }

    const emptyPost = await adapter.call<{
      quotas: unknown[];
      revision: number;
    }>("local-private", "runtime:quotaRefresh", {
      nodeId: "local-private",
      sourceKey: "acp:agy",
      mode: "manual",
    });
    assert.equal(emptyPost.ok, true);
    if (emptyPost.ok) {
      assert.deepEqual(emptyPost.data, { quotas: [], revision: 0 });
    }
  } finally {
    await adapter.dispose();
  }
});

test("runtime:quotas legacy fallback preserves auth_required/ineligible engines without quota payload and strips non-https URLs", async () => {
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: async (path) => {
        if (path === "/api/metis/runtime/quotas") {
          throw new Error(
            'dsh-adapter: fetchJson(/api/metis/runtime/quotas) failed on node "local-private" with HTTP 404: {"ok":false,"code":"NOT_FOUND"}',
          );
        }
        if (path === "/api/metis/acp/engines") {
          return {
            engines: [
              {
                id: "agy",
                displayName: "Antigravity",
                enabled: true,
                status: "ineligible",
                reason: "Account verification required",
                verificationUrl: "http://insecure.example.com/verify",
              },
              {
                id: "claude",
                displayName: "Claude",
                enabled: true,
                status: "auth_required",
                reason: "Login required",
                verificationUrl: "https://accounts.example.com/login",
              },
            ],
          };
        }
        return {};
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "gen-legacy-auth",
  });

  try {
    const res = await adapter.call<{
      quotas: Array<{
        sourceKey: string;
        status: string;
        errorCode?: string;
        verificationUrl?: string;
      }>;
      revision: number;
    }>("local-private", "runtime:quotas", { nodeId: "local-private" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.quotas.length, 2);
      const agy = res.data.quotas.find((q) => q.sourceKey === "acp:agy");
      const claude = res.data.quotas.find((q) => q.sourceKey === "acp:claude");
      assert.equal(agy?.status, "ineligible");
      assert.equal(agy?.errorCode, "INELIGIBLE");
      assert.equal(agy?.verificationUrl, undefined);
      assert.equal(claude?.status, "auth_required");
      assert.equal(claude?.errorCode, "AUTH_REQUIRED");
      assert.equal(
        claude?.verificationUrl,
        "https://accounts.example.com/login",
      );
    }
  } finally {
    await adapter.dispose();
  }
});
test("runtime:sessionQuestion dispatches to modern route and falls back on 404 to /api/metis/acp/sessions/elicitation", async () => {
  const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
  let runtimeRouteMissing = false;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, method: init?.method, body });
        if (path === "/api/metis/sessions/question") {
          if (runtimeRouteMissing) {
            throw new Error(
              'dsh-adapter: fetchJson(/api/metis/sessions/question) failed on node "local-private" with HTTP 404: {"ok":false,"code":"NOT_FOUND","error":"not_found"}',
            );
          }
          return {
            ok: true,
            sessionId: "acp-agy-1",
            requestId: "req-1",
            action: "accept",
          };
        }
        if (path === "/api/metis/acp/sessions/elicitation") {
          return {
            ok: true,
            sessionId: "acp-agy-1",
            requestId:
              typeof body?.requestId === "string" ? body.requestId : "req-2",
            action: typeof body?.action === "string" ? body.action : "decline",
          };
        }
        return {};
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-m2-question",
  });

  try {
    // 1. Modern unified route success
    const modernRes = await adapter.call<{
      ok: boolean;
      sessionId: string;
      requestId: string;
      action?: string;
    }>("local-private", "runtime:sessionQuestion", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      requestId: "req-1",
      action: "accept",
      content: { apiKey: "secret-val", region: "us-east" },
    });
    assert.equal(modernRes.ok, true);
    if (modernRes.ok) {
      assert.equal(modernRes.data.sessionId, "acp-agy-1");
      assert.equal(modernRes.data.requestId, "req-1");
      assert.equal(modernRes.data.action, "accept");
    }
    assert.equal(calls[0]?.path, "/api/metis/sessions/question");
    assert.deepEqual(calls[0]?.body, {
      sessionId: "acp-agy-1",
      requestId: "req-1",
      action: "accept",
      content: { apiKey: "secret-val", region: "us-east" },
    });

    // 2. Older remote node 404 -> falls back transparently to /api/metis/acp/sessions/elicitation
    runtimeRouteMissing = true;
    const fallbackRes = await adapter.call<{
      ok: boolean;
      requestId: string;
      action: string;
    }>("local-private", "runtime:sessionQuestion", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      requestId: "req-2",
      action: "decline",
    });
    assert.equal(fallbackRes.ok, true);
    if (fallbackRes.ok) {
      assert.equal(fallbackRes.data.requestId, "req-2");
      assert.equal(fallbackRes.data.action, "decline");
    }
    assert.equal(calls[1]?.path, "/api/metis/sessions/question");
    assert.equal(calls[2]?.path, "/api/metis/acp/sessions/elicitation");
    assert.deepEqual(calls[2]?.body, {
      sessionId: "acp-agy-1",
      requestId: "req-2",
      action: "decline",
    });

    // 3. Cancel action also falls back cleanly and legacy acp:sessionElicitation IPC is retired
    const cancelRes = await adapter.call<{
      ok: boolean;
      requestId: string;
      action: string;
    }>("local-private", "runtime:sessionQuestion", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      requestId: "req-3",
      action: "cancel",
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(calls[4]?.path, "/api/metis/acp/sessions/elicitation");
    assert.deepEqual(calls[4]?.body, {
      sessionId: "acp-agy-1",
      requestId: "req-3",
      action: "cancel",
    });

    const retiredRes = await adapter.call("local-private", "acp:sessionElicitation", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      requestId: "req-4",
      action: "cancel",
    });
    assert.equal(retiredRes.ok, false);
    if (!retiredRes.ok) {
      assert.equal(retiredRes.code, "UNSUPPORTED_METHOD");
    }
  } finally {
    await adapter.dispose();
  }
});

test("runtime:sessionConfig accepts boolean values and falls back cleanly on 404", async () => {
  const calls: Array<{ path: string; body?: unknown }> = [];
  let runtimeConfig404 = false;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, body });
        if (path === "/api/metis/sessions/config") {
          if (runtimeConfig404) {
            throw new Error(
              'dsh-adapter: fetchJson(/api/metis/sessions/config) failed on node "local-private" with HTTP 404: {"ok":false,"code":"NOT_FOUND"}',
            );
          }
          return {
            ok: true,
            sessionId: "acp-agy-1",
            configOptions: [
              {
                id: "web_search",
                name: "Web Search",
                type: "boolean",
                currentValue: false,
                defaultValue: true,
              },
            ],
          };
        }
        if (path === "/api/metis/acp/sessions/config") {
          return {
            ok: true,
            sessionId: "acp-agy-1",
            configOptions: [
              {
                id: "web_search",
                name: "Web Search",
                type: "boolean",
                currentValue: true,
                defaultValue: true,
              },
            ],
          };
        }
        return {};
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-m2-config",
  });

  try {
    // 1. Boolean false via runtime:sessionConfig (must not fail falsy validation!)
    const res1 = await adapter.call<{
      ok: boolean;
      configOptions?: Array<{ id: string; currentValue: boolean }>;
    }>("local-private", "runtime:sessionConfig", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      configId: "web_search",
      value: false,
    });
    assert.equal(res1.ok, true);
    if (res1.ok) {
      assert.equal(res1.data.configOptions?.[0]?.id, "web_search");
      assert.equal(res1.data.configOptions?.[0]?.currentValue, false);
    }
    assert.equal(calls[0]?.path, "/api/metis/sessions/config");
    assert.deepEqual(calls[0]?.body, {
      sessionId: "acp-agy-1",
      configId: "web_search",
      value: false,
    });

    // 2. Fallback to /api/metis/acp/sessions/config on 404 with boolean true
    runtimeConfig404 = true;
    const res2 = await adapter.call<{
      ok: boolean;
      configOptions?: Array<{ id: string; currentValue: boolean }>;
    }>("local-private", "runtime:sessionConfig", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      configId: "web_search",
      value: true,
    });
    assert.equal(res2.ok, true);
    if (res2.ok) {
      assert.equal(res2.data.configOptions?.[0]?.currentValue, true);
    }
    assert.equal(calls[2]?.path, "/api/metis/acp/sessions/config");
    assert.deepEqual(calls[2]?.body, {
      sessionId: "acp-agy-1",
      configId: "web_search",
      value: true,
    });
  } finally {
    await adapter.dispose();
  }
});

test("ensureEntry reconnects dead cached handles and does not false-block Hub nodes on stale offline polls", async () => {
  let connectCount = 0;
  const createdHandles: Array<ReturnType<typeof createFakeHandle>> = [];
  const fakePool = createFakePool((cfg) => {
    connectCount += 1;
    const h = createFakeHandle(cfg.nodeId, {
      invoke: (_s, _m) => ({ generation: connectCount }),
    });
    createdHandles.push(h);
    return h;
  });

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=live",
  });

  try {
    // 1. Hub node with stale 'offline' snapshot still connects cleanly
    const hubRes = await adapter.call<{ generation: number }>(
      "hub:sleeping",
      "sessions:list",
      { nodeId: "hub:sleeping" },
    );
    assert.equal(hubRes.ok, true);
    if (hubRes.ok) assert.equal(hubRes.data.generation, 1);

    // 2. If cached handle transitions to 'disconnected' or 'error', next call triggers clean reconnect
    createdHandles[0]!.setState("disconnected");
    const afterDisconnect = await adapter.call<{ generation: number }>(
      "hub:sleeping",
      "sessions:list",
      { nodeId: "hub:sleeping" },
    );
    assert.equal(afterDisconnect.ok, true);
    if (afterDisconnect.ok) assert.equal(afterDisconnect.data.generation, 2);
    assert.equal(createdHandles[0]!.isDisposed(), true);

    createdHandles[1]!.setState("error");
    const afterError = await adapter.call<{ generation: number }>(
      "hub:sleeping",
      "sessions:list",
      { nodeId: "hub:sleeping" },
    );
    assert.equal(afterError.ok, true);
    if (afterError.ok) assert.equal(afterError.data.generation, 3);
    assert.equal(createdHandles[1]!.isDisposed(), true);
  } finally {
    await adapter.dispose();
  }
});

test("readFirstStreamFrame times out cleanly on a wedged stream and disposes it", async () => {
  let disposed = false;
  const wedgedStream: MetisRemoteStream<unknown, unknown> = {
    send() {},
    end() {},
    dispose() {
      disposed = true;
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => {}),
        // Even a wedged return() must not hang timeout cleanup
        return: () => new Promise(() => {}),
      };
    },
  };

  await assert.rejects(
    () => readFirstStreamFrame(wedgedStream, { timeoutMs: 25 }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, "TimeoutError");
      assert.match(err.message, /timed out waiting for first frame/u);
      return true;
    },
  );
  assert.equal(disposed, true);
});

test("NodeStreamManager.handleConnectionRestored retries failed session follow and cancels on unfollow", async () => {
  const events: StreamEvent[] = [];
  const scheduled: Array<{ delayMs: number; fn: () => void; cancelled: boolean }> = [];
  let followAttempts = 0;
  let succeedAfter = 2;
  const openedStreams: FakeStreamCtrl[] = [];

  const fake = createFakeHandle("hub:gpu", {
    openStream: (service, method) => {
      if (service === "session" && method === "follow") {
        followAttempts += 1;
        if (followAttempts > 1 && followAttempts <= succeedAfter) {
          throw new Error("socket not ready yet");
        }
        const ctrl = createFakeStream();
        openedStreams.push(ctrl);
        return ctrl.stream;
      }
      return createFakeStream().stream;
    },
  });

  const manager = new NodeStreamManager("hub:gpu", (e) => events.push(e), () => 1000, {
    maxRestoreRetries: 3,
    restoreRetryDelaysMs: [500, 1500, 3000],
    random: () => 0.5, // factor 1.0 -> exact delays
    schedule: (fn, delayMs) => {
      const entry = { delayMs, fn, cancelled: false };
      scheduled.push(entry);
      return entry;
    },
    cancel: (handle) => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
  });

  try {
    // Initial follow succeeds (attempt #1)
    manager.followSession(fake.handle, "sess-1");
    assert.equal(followAttempts, 1);
    assert.equal(openedStreams.length, 1);

    // Connection restored -> attempt #2 throws synchronously -> retry scheduled at 500ms
    manager.handleConnectionRestored(fake.handle);
    assert.equal(followAttempts, 2);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]?.delayMs, 500);

    // Run retry -> attempt #3 succeeds and re-opens session follow stream!
    scheduled[0]!.fn();
    assert.equal(followAttempts, 3);
    assert.equal(openedStreams.length, 2);
    openedStreams[1]!.push({ type: "snapshot", header: { id: "sess-1" } });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(events.some((e) => e.type === "session.snapshot" && e.sessionId === "sess-1"));

    // If a subsequent restore fails and user unfollows before retry fires, retry is cancelled
    succeedAfter = 10;
    manager.handleConnectionRestored(fake.handle);
    assert.equal(scheduled.length, 2);
    manager.unfollowSession("sess-1");
    assert.equal(scheduled[1]?.cancelled, true);
    const beforeFire = followAttempts;
    scheduled[1]!.fn();
    assert.equal(followAttempts, beforeFire);
  } finally {
    manager.dispose();
  }
});

test("dispatches unified runtime auth & auth-terminal RPCs, handles older remote 404 fallback, and surfaces 409 ENGINE_BUSY", async () => {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  let mode: "ok" | "legacy404" | "busyLogout" | "disabledLogout" = "ok";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, method, body });

        if (mode === "legacy404") {
          throw new Error("HTTP 404 Not Found");
        }

        if (path.startsWith("/api/metis/runtime/auth/status")) {
          return {
            status: {
              engineId: "agy",
              supported: true,
              state: "authenticated",
              accounts: [
                {
                  id: "acc-1",
                  label: "Alice",
                  email: "alice@example.com",
                  plan: "Pro",
                  active: true,
                },
              ],
              authMethods: [
                {
                  id: "google-terminal",
                  name: "Google CLI 登录",
                  type: "terminal",
                  args: ["acp", "--login"],
                },
              ],
              checkedAtMs: 1_700_000_000_000,
            },
          };
        }

        if (path === "/api/metis/runtime/auth/login" && method === "POST") {
          return {
            ok: true,
            supported: true,
            mode: "terminal",
            terminalSession: {
              loginSessionId: "login-1",
              engineId: "agy",
              methodId: "google-terminal",
              state: "running",
              output: "Open https://accounts.google.com/o/oauth2\n",
              outputSeq: 1,
              startedAtMs: 1_700_000_000_000,
              updatedAtMs: 1_700_000_000_100,
            },
          };
        }

        if (path === "/api/metis/runtime/auth/logout" && method === "POST") {
          if (mode === "busyLogout") {
            throw new Error(
              'HTTP 409 Conflict: {"ok":false,"code":"ENGINE_BUSY","error":"Active sessions running"}',
            );
          }
          if (mode === "disabledLogout") {
            throw new Error(
              'HTTP 409 Conflict: {"ok":false,"code":"ENGINE_DISABLED","error":"ACP engine agy is disabled"}',
            );
          }
          return {
            ok: true,
            supported: true,
            status: {
              engineId: "agy",
              supported: true,
              state: "unauthenticated",
              accounts: [],
              authMethods: [],
              checkedAtMs: 1_700_000_000_500,
            },
          };
        }

        if (
          path.startsWith("/api/metis/runtime/auth/terminal") &&
          method === "GET"
        ) {
          return {
            terminalSession: {
              loginSessionId: "login-1",
              engineId: "agy",
              methodId: "google-terminal",
              state: "exited",
              output: "Login complete!\n",
              outputSeq: 2,
              exitCode: 0,
              startedAtMs: 1_700_000_000_000,
              updatedAtMs: 1_700_000_000_300,
            },
            authStatus: {
              engineId: "agy",
              supported: true,
              state: "authenticated",
              accounts: [{ label: "alice@example.com", active: true }],
              authMethods: [],
              checkedAtMs: 1_700_000_000_300,
            },
          };
        }

        if (path === "/api/metis/runtime/auth/terminal" && method === "POST") {
          return {
            terminalSession: {
              loginSessionId: "login-1",
              engineId: "agy",
              methodId: "google-terminal",
              state: "running",
              output: "",
              outputSeq: 2,
              startedAtMs: 1_700_000_000_000,
              updatedAtMs: 1_700_000_000_200,
            },
          };
        }

        if (
          path.startsWith("/api/metis/runtime/auth/terminal") &&
          method === "DELETE"
        ) {
          return {
            terminalSession: {
              loginSessionId: "login-1",
              engineId: "agy",
              methodId: "google-terminal",
              state: "cancelled",
              output: "",
              outputSeq: 2,
              startedAtMs: 1_700_000_000_000,
              updatedAtMs: 1_700_000_000_400,
            },
          };
        }

        throw new Error(`Unexpected path: ${method} ${path}`);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-auth-1",
  });

  try {
    // 1. Happy path across all 6 routes
    const statusRes = await adapter.call<{
      status: { engineId: string; state: string; supported: boolean };
    }>("local-private", "runtime:engineAuthStatus", {
      nodeId: "local-private",
      engineId: "agy",
      refresh: true,
    });
    assert.equal(statusRes.ok, true);
    if (statusRes.ok) {
      assert.equal(statusRes.data.status.state, "authenticated");
      assert.equal(statusRes.data.status.supported, true);
    }

    const authRes = await adapter.call<{
      ok: boolean;
      mode: string;
      terminalSession?: { loginSessionId: string; outputSeq: number };
    }>("local-private", "runtime:engineAuthenticate", {
      nodeId: "local-private",
      engineId: "agy",
      methodId: "google-terminal",
    });
    assert.equal(authRes.ok, true);
    if (authRes.ok) {
      assert.equal(authRes.data.mode, "terminal");
      assert.equal(authRes.data.terminalSession?.loginSessionId, "login-1");
    }

    const pollRes = await adapter.call<{
      terminalSession: { state: string; exitCode?: number | null };
      authStatus?: { state: string };
    }>("local-private", "runtime:authTerminalPoll", {
      nodeId: "local-private",
      loginSessionId: "login-1",
      afterSeq: 1,
    });
    assert.equal(pollRes.ok, true);
    if (pollRes.ok) {
      assert.equal(pollRes.data.terminalSession.state, "exited");
      assert.equal(pollRes.data.terminalSession.exitCode, 0);
      assert.equal(pollRes.data.authStatus?.state, "authenticated");
    }

    const writeRes = await adapter.call<{
      terminalSession: { loginSessionId: string };
    }>("local-private", "runtime:authTerminalWrite", {
      nodeId: "local-private",
      loginSessionId: "login-1",
      input: "code-123\n",
    });
    assert.equal(writeRes.ok, true);

    const cancelRes = await adapter.call<{
      terminalSession: { state: string };
    }>("local-private", "runtime:authTerminalCancel", {
      nodeId: "local-private",
      loginSessionId: "login-1",
    });
    assert.equal(cancelRes.ok, true);
    if (cancelRes.ok) {
      assert.equal(cancelRes.data.terminalSession.state, "cancelled");
    }

    const logoutRes = await adapter.call<{
      ok: boolean;
      supported: boolean;
      status?: { state: string };
    }>("local-private", "runtime:engineLogout", {
      nodeId: "local-private",
      engineId: "agy",
    });
    assert.equal(logoutRes.ok, true);
    if (logoutRes.ok) {
      assert.equal(logoutRes.data.ok, true);
      assert.equal(logoutRes.data.status?.state, "unauthenticated");
    }

    // 2. 409 ENGINE_BUSY surfaces clear Chinese error message, while 409 ENGINE_DISABLED keeps its own code
    mode = "busyLogout";
    const busyRes = await adapter.call("local-private", "runtime:engineLogout", {
      nodeId: "local-private",
      engineId: "agy",
    });
    assert.deepEqual(busyRes, {
      ok: false,
      code: "ENGINE_BUSY",
      error: "该引擎有正在运行的会话，请先停止会话后再退出登录",
    });

    mode = "disabledLogout";
    const disabledRes = await adapter.call(
      "local-private",
      "runtime:engineLogout",
      {
        nodeId: "local-private",
        engineId: "agy",
      },
    );
    assert.equal(disabledRes.ok, false);
    if (!disabledRes.ok) {
      assert.equal(disabledRes.code, "ENGINE_DISABLED");
      assert.match(disabledRes.error, /disabled/i);
    }

    // 3. Older remote agent-server 404 returns graceful { supported: false, ... } without throwing
    mode = "legacy404";
    const legacyStatus = await adapter.call<{
      supported?: boolean;
      status: { supported: boolean; state: string };
    }>("local-private", "runtime:engineAuthStatus", {
      nodeId: "local-private",
      engineId: "agy",
    });
    assert.equal(legacyStatus.ok, true);
    if (legacyStatus.ok) {
      assert.equal(legacyStatus.data.supported, false);
      assert.equal(legacyStatus.data.status.supported, false);
      assert.equal(legacyStatus.data.status.state, "unknown");
    }

    const legacyAuth = await adapter.call<{ ok: boolean; supported: boolean }>(
      "local-private",
      "runtime:engineAuthenticate",
      { nodeId: "local-private", engineId: "agy", methodId: "google-terminal" },
    );
    assert.equal(legacyAuth.ok, true);
    if (legacyAuth.ok) {
      assert.equal(legacyAuth.data.ok, false);
      assert.equal(legacyAuth.data.supported, false);
    }

    const legacyLogout = await adapter.call<{
      ok: boolean;
      supported: boolean;
    }>("local-private", "runtime:engineLogout", {
      nodeId: "local-private",
      engineId: "agy",
    });
    assert.equal(legacyLogout.ok, true);
    if (legacyLogout.ok) {
      assert.equal(legacyLogout.data.ok, false);
      assert.equal(legacyLogout.data.supported, false);
    }

    const legacyPoll = await adapter.call<{
      supported?: boolean;
      terminalSession: { state: string };
    }>("local-private", "runtime:authTerminalPoll", {
      nodeId: "local-private",
      loginSessionId: "login-1",
    });
    assert.equal(legacyPoll.ok, true);
    if (legacyPoll.ok) {
      assert.equal(legacyPoll.data.supported, false);
      assert.equal(legacyPoll.data.terminalSession.state, "failed");
    }

    const legacyWrite = await adapter.call<{
      supported?: boolean;
      terminalSession: { state: string };
    }>("local-private", "runtime:authTerminalWrite", {
      nodeId: "local-private",
      loginSessionId: "login-1",
      input: "\n",
    });
    assert.equal(legacyWrite.ok, true);
    if (legacyWrite.ok) {
      assert.equal(legacyWrite.data.supported, false);
    }

    const legacyCancel = await adapter.call<{
      supported?: boolean;
      terminalSession: { state: string };
    }>("local-private", "runtime:authTerminalCancel", {
      nodeId: "local-private",
      loginSessionId: "login-1",
    });
    assert.equal(legacyCancel.ok, true);
    if (legacyCancel.ok) {
      assert.equal(legacyCancel.data.supported, false);
      assert.equal(legacyCancel.data.terminalSession.state, "cancelled");
    }

    assert.ok(calls.some((c) => c.path.includes("refresh=1")));
    assert.ok(calls.some((c) => c.path.includes("afterSeq=1")));
  } finally {
    await adapter.dispose();
  }
});

test("NodeRpcAdapter dispatches runtime:sessionFork, runtime:sessionRewind, ACP sessions:fork delegation, older-node 404 fallbacks, and legacy cursor_update", async () => {
  const fetchCalls: Array<{ path: string; body?: unknown }> = [];
  const invokeCalls: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];
  let mode: "unified" | "legacy404" | "busyRewind" = "unified";

  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      invoke: (service, method, args) => {
        invokeCalls.push({ service, method, args });
        if (service === "session" && method === "fork") {
          return { sessionId: "dsh-fork-legacy-1" };
        }
        return {};
      },
      fetchJson: (path, init) => {
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : undefined;
        fetchCalls.push({ path, body });

        if (mode === "legacy404") {
          if (path.startsWith("/api/metis/acp/sessions/events")) {
            return {
              session: {
                sessionId: "acp-claude-1",
                driverId: "claude-code",
                cwd: "/repo/metis",
                state: "idle",
                forkedFromSessionId: "acp-claude-parent",
                forkedAtCursorId: "cur-0",
                latestCursorId: "cur-2",
              },
              events: [
                {
                  seq: 1,
                  kind: "user_message",
                  id: "u1",
                  text: "hello",
                  timestampMs: 1_700_000_001_000,
                },
                {
                  seq: 2,
                  kind: "cursor_update",
                  cursorId: "cur-2",
                  messageId: "u1",
                  turnIndex: 1,
                  timestampMs: 1_700_000_002_000,
                },
              ],
              lastSeq: 2,
            };
          }
          throw new Error(
            'HTTP 404: {"ok":false,"code":"NOT_FOUND","error":"route not found"}',
          );
        }

        if (path === "/api/metis/sessions/fork") {
          const req = body as Record<string, unknown>;
          return {
            ok: true,
            supported: true,
            sessionId: `${String(req.sessionId)}-forked`,
            forkedFromSessionId: req.sessionId,
            ...(req.cursorId ? { forkedAtCursorId: req.cursorId } : {}),
            ...(req.atSeq !== undefined ? { forkedAtSeq: req.atSeq } : {}),
          };
        }

        if (path === "/api/metis/sessions/rewind") {
          if (mode === "busyRewind") {
            throw new Error(
              'HTTP 409: {"ok":false,"code":"SESSION_BUSY","error":"session is busy"}',
            );
          }
          const req = body as Record<string, unknown>;
          return {
            ok: true,
            supported: true,
            sessionId: req.sessionId,
            cursorId: req.cursorId,
            rewindsFiles: true,
            truncatedFromSeq: 5,
          };
        }

        throw new Error(`unexpected path: ${path}`);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-m5-1",
  });

  try {
    // 1. Unified runtime:sessionFork for ACP
    const acpFork = await adapter.call<{
      ok: boolean;
      supported: boolean;
      sessionId?: string;
      forkedFromSessionId?: string;
      forkedAtCursorId?: string;
    }>("local-private", "runtime:sessionFork", {
      nodeId: "local-private",
      sessionId: "acp-claude-1",
      cursorId: "cur-1",
    });
    assert.equal(acpFork.ok, true);
    if (acpFork.ok) {
      assert.equal(acpFork.data.ok, true);
      assert.equal(acpFork.data.sessionId, "acp-claude-1-forked");
      assert.equal(acpFork.data.forkedFromSessionId, "acp-claude-1");
      assert.equal(acpFork.data.forkedAtCursorId, "cur-1");
    }

    // 2. Existing sessions:fork with acp: prefix delegates to /api/metis/sessions/fork
    const delegatedFork = await adapter.call<{
      ok: boolean;
      sessionId?: string;
    }>("local-private", "sessions:fork", {
      nodeId: "local-private",
      sessionId: "acp:claude-1",
      cursorId: "cur-2",
    });
    assert.equal(delegatedFork.ok, true);
    if (delegatedFork.ok) {
      assert.equal(delegatedFork.data.sessionId, "acp:claude-1-forked");
    }
    assert.equal(invokeCalls.length, 0);

    // 3. Unified runtime:sessionRewind happy path
    const rewindOk = await adapter.call<{
      ok: boolean;
      supported: boolean;
      sessionId: string;
      cursorId?: string;
      rewindsFiles?: boolean;
    }>("local-private", "runtime:sessionRewind", {
      nodeId: "local-private",
      sessionId: "acp-claude-1",
      cursorId: "cur-1",
      messageId: "m-1",
    });
    assert.equal(rewindOk.ok, true);
    if (rewindOk.ok) {
      assert.equal(rewindOk.data.ok, true);
      assert.equal(rewindOk.data.rewindsFiles, true);
      assert.equal(rewindOk.data.cursorId, "cur-1");
    }

    // 4. 409 SESSION_BUSY propagates cleanly
    mode = "busyRewind";
    const rewindBusy = await adapter.call(
      "local-private",
      "runtime:sessionRewind",
      {
        nodeId: "local-private",
        sessionId: "acp-claude-1",
        cursorId: "cur-1",
      },
    );
    assert.equal(rewindBusy.ok, false);
    if (!rewindBusy.ok) {
      assert.equal(rewindBusy.code, "SESSION_BUSY");
    }

    // 5. Older remote node 404 fallbacks
    mode = "legacy404";
    const legacyAcpFork = await adapter.call<{
      ok: boolean;
      supported: boolean;
      message?: string;
    }>("local-private", "runtime:sessionFork", {
      nodeId: "local-private",
      sessionId: "acp-claude-1",
    });
    assert.equal(legacyAcpFork.ok, true);
    if (legacyAcpFork.ok) {
      assert.equal(legacyAcpFork.data.ok, false);
      assert.equal(legacyAcpFork.data.supported, false);
      assert.equal(
        legacyAcpFork.data.message,
        "远端节点版本过旧，暂不支持 ACP 会话分叉",
      );
    }

    const legacyDshFork = await adapter.call<{
      ok: boolean;
      supported: boolean;
      sessionId?: string;
      forkedFromSessionId?: string;
      forkedAtSeq?: number;
    }>("local-private", "runtime:sessionFork", {
      nodeId: "local-private",
      sessionId: "dsh-sess-1",
      atSeq: 7,
    });
    assert.equal(legacyDshFork.ok, true);
    if (legacyDshFork.ok) {
      assert.equal(legacyDshFork.data.ok, true);
      assert.equal(legacyDshFork.data.sessionId, "dsh-fork-legacy-1");
      assert.equal(legacyDshFork.data.forkedFromSessionId, "dsh-sess-1");
      assert.equal(legacyDshFork.data.forkedAtSeq, 7);
    }
    assert.equal(invokeCalls.length, 1);
    assert.equal(invokeCalls[0]?.service, "session");
    assert.equal(invokeCalls[0]?.method, "fork");

    const legacyRewind = await adapter.call<{
      ok: boolean;
      supported: boolean;
      sessionId: string;
      message?: string;
    }>("local-private", "runtime:sessionRewind", {
      nodeId: "local-private",
      sessionId: "acp-claude-1",
      cursorId: "cur-1",
    });
    assert.equal(legacyRewind.ok, true);
    if (legacyRewind.ok) {
      assert.equal(legacyRewind.data.ok, false);
      assert.equal(legacyRewind.data.supported, false);
      assert.equal(legacyRewind.data.sessionId, "acp-claude-1");
      assert.equal(
        legacyRewind.data.message,
        "远端节点版本过旧，暂不支持会话回退",
      );
    }

    // 6. Legacy ACP events fallback preserves cursor_update and lineage fields
    const legacyEvents = await adapter.call<{
      events: ReadonlyArray<{ kind: string; cursorId?: string; messageId?: string }>;
      session?: {
        forkedFromSessionId?: string;
        forkedAtCursorId?: string;
        latestCursorId?: string;
      };
    }>("local-private", "runtime:sessionEvents", {
      nodeId: "local-private",
      sessionId: "acp-claude-1",
      sinceSeq: 0,
    });
    assert.equal(legacyEvents.ok, true);
    if (legacyEvents.ok) {
      const cursorEv = legacyEvents.data.events.find(
        (ev) => ev.kind === "cursor_update",
      );
      assert.ok(cursorEv);
      assert.equal(cursorEv.cursorId, "cur-2");
      assert.equal(cursorEv.messageId, "u1");
      assert.equal(legacyEvents.data.session?.forkedFromSessionId, "acp-claude-parent");
      assert.equal(legacyEvents.data.session?.forkedAtCursorId, "cur-0");
      assert.equal(legacyEvents.data.session?.latestCursorId, "cur-2");
    }

    assert.ok(fetchCalls.some((c) => c.path === "/api/metis/sessions/fork"));
    assert.ok(fetchCalls.some((c) => c.path === "/api/metis/sessions/rewind"));
  } finally {
    await adapter.dispose();
  }
});

test("node-rpc-adapter: M6 runtime:mcpCatalog, runtime:setEngineMcpDefaults, 404 fallbacks, and sessions:create pass-through", async () => {
  let mode: "unified" | "legacy404" = "unified";
  const fetchCalls: Array<{
    path: string;
    method: string;
    body?: Record<string, unknown>;
  }> = [];

  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      async fetchJson(path, init) {
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        fetchCalls.push({ path, method, body });

        if (mode === "legacy404") {
          if (path === "/api/metis/runtime/mcp") {
            throw new Error("HTTP 404: not found");
          }
          if (path === "/api/metis/sessions" && method === "POST") {
            throw new Error("HTTP 404: not found");
          }
          if (path === "/api/metis/acp/sessions" && method === "POST") {
            return {
              ok: true,
              sessionId: "acp-agy-legacy-m6",
              session: {
                sessionId: "acp-agy-legacy-m6",
                driverId: "agy",
                cwd: "/repo/main",
                state: "idle",
                additionalDirectories: ["/repo/shared"],
                mcpServerNames: ["filesystem"],
              },
            };
          }
        }

        if (path === "/api/metis/runtime/mcp" && method === "GET") {
          return {
            servers: [
              {
                name: "filesystem",
                transport: "stdio",
                enabled: true,
                status: "connected",
                toolsCount: 4,
                estimatedSchemaBytes: 4096,
              },
              {
                name: "remote-docs",
                transport: "http",
                enabled: true,
              },
            ],
            engines: {
              "acp:agy": {
                maxMcpSchemaBytes: 12288,
                defaultServerNames: ["filesystem"],
              },
            },
          };
        }

        if (path === "/api/metis/runtime/mcp" && method === "POST") {
          const names = Array.isArray(body?.serverNames) ? body.serverNames : [];
          if (names.includes("huge-server")) {
            return {
              ok: false,
              engineId: String(body?.engineId ?? "acp:agy"),
              serverNames: names,
              totalEstimatedBytes: 14000,
              maxMcpSchemaBytes: 12288,
              message: "所选 MCP 工具估算体积超出引擎预算上限，请取消部分服务",
            };
          }
          return {
            ok: true,
            engineId: String(body?.engineId ?? "acp:agy"),
            serverNames: names,
            totalEstimatedBytes: 4096,
            maxMcpSchemaBytes: 12288,
          };
        }

        if (path === "/api/metis/sessions" && method === "POST") {
          return {
            ok: true,
            sessionId: "acp-agy-m6-1",
            session: {
              sessionId: "acp-agy-m6-1",
              engineId: "acp:agy",
              protocol: "acp",
              cwd: String(body?.cwd ?? "/repo/main"),
              state: "idle",
              archived: false,
              additionalDirectories: body?.additionalDirectories,
              mcpServerNames: body?.mcpServerNames ?? ["filesystem"],
              capabilities: {
                supportsQueue: false,
                supportsSteer: false,
                supportsFork: false,
                supportsDelete: true,
                supportsResume: true,
                supportsQuestions: false,
                supportsPermissionModes: true,
                supportsTurnDiff: false,
                supportsSubagentCancel: true,
                supportsCompact: false,
                supportsAdditionalDirectories: true,
                supportsStdioMcp: true,
                supportsHttpMcp: false,
              },
            },
          };
        }

        throw new Error(`unexpected fetchJson: ${method} ${path}`);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-m6-1",
  });

  try {
    // 1. GET /api/metis/runtime/mcp
    const catRes = await adapter.call<{
      servers: ReadonlyArray<{
        name: string;
        transport: string;
        estimatedSchemaBytes?: number;
      }>;
      engines: Record<
        string,
        { maxMcpSchemaBytes?: number; defaultServerNames: readonly string[] }
      >;
    }>("local-private", "runtime:mcpCatalog", { nodeId: "local-private" });
    assert.equal(catRes.ok, true);
    if (catRes.ok) {
      assert.equal(catRes.data.servers.length, 2);
      assert.equal(catRes.data.servers[0]?.name, "filesystem");
      assert.equal(catRes.data.servers[0]?.estimatedSchemaBytes, 4096);
      assert.equal(catRes.data.servers[1]?.estimatedSchemaBytes, undefined);
      assert.equal(catRes.data.engines["acp:agy"]?.maxMcpSchemaBytes, 12288);
      assert.deepEqual(catRes.data.engines["acp:agy"]?.defaultServerNames, [
        "filesystem",
      ]);
    }

    // 2. POST /api/metis/runtime/mcp (success & budget rejection)
    const setOk = await adapter.call<{
      ok: boolean;
      engineId: string;
      serverNames: readonly string[];
      totalEstimatedBytes?: number;
      maxMcpSchemaBytes?: number;
    }>("local-private", "runtime:setEngineMcpDefaults", {
      nodeId: "local-private",
      engineId: "acp:agy",
      serverNames: ["filesystem"],
    });
    assert.equal(setOk.ok, true);
    if (setOk.ok) {
      assert.equal(setOk.data.ok, true);
      assert.deepEqual(setOk.data.serverNames, ["filesystem"]);
      assert.equal(setOk.data.maxMcpSchemaBytes, 12288);
    }

    const setOver = await adapter.call<{
      ok: boolean;
      message?: string;
    }>("local-private", "runtime:setEngineMcpDefaults", {
      nodeId: "local-private",
      engineId: "acp:agy",
      serverNames: ["huge-server"],
    });
    assert.equal(setOver.ok, true);
    if (setOver.ok) {
      assert.equal(setOver.data.ok, false);
      assert.match(setOver.data.message ?? "", /超出/);
    }

    // Validation error when fields missing
    const setInvalid = await adapter.call(
      "local-private",
      "runtime:setEngineMcpDefaults",
      { nodeId: "local-private", engineId: "" },
    );
    assert.equal(setInvalid.ok, false);

    // 3. sessions:create forwards additionalDirectories & mcpServerNames
    const createRes = await adapter.call<{
      ok: true;
      sessionId: string;
      session?: {
        additionalDirectories?: readonly string[];
        mcpServerNames?: readonly string[];
      };
    }>("local-private", "sessions:create", {
      nodeId: "local-private",
      provider: "acp:agy",
      cwd: "/repo/main",
      additionalDirectories: [" /repo/docs ", "", "/repo/shared"],
      mcpServerNames: ["filesystem", " "],
    });
    assert.equal(createRes.ok, true);
    const createCall = fetchCalls.find(
      (c) => c.path === "/api/metis/sessions" && c.method === "POST",
    );
    assert.ok(createCall);
    assert.deepEqual(createCall.body?.additionalDirectories, [
      "/repo/docs",
      "/repo/shared",
    ]);
    assert.deepEqual(createCall.body?.mcpServerNames, ["filesystem"]);

    // 4. 404 fallbacks for older remote nodes
    mode = "legacy404";
    const legacyCatalog = await adapter.call<{
      servers: readonly unknown[];
      engines: Record<string, unknown>;
    }>("local-private", "runtime:mcpCatalog", { nodeId: "local-private" });
    assert.equal(legacyCatalog.ok, true);
    if (legacyCatalog.ok) {
      assert.deepEqual(legacyCatalog.data, { servers: [], engines: {} });
    }

    const legacySet = await adapter.call<{
      ok: boolean;
      engineId: string;
      serverNames: readonly string[];
      message?: string;
    }>("local-private", "runtime:setEngineMcpDefaults", {
      nodeId: "local-private",
      engineId: "acp:agy",
      serverNames: ["filesystem"],
    });
    assert.equal(legacySet.ok, true);
    if (legacySet.ok) {
      assert.equal(legacySet.data.ok, false);
      assert.equal(legacySet.data.engineId, "acp:agy");
      assert.deepEqual(legacySet.data.serverNames, ["filesystem"]);
      assert.equal(
        legacySet.data.message,
        "远端节点版本过旧，暂不支持引擎默认 MCP 配置",
      );
    }

    // Legacy ACP session creation fallback preserves additionalDirectories & mcpServerNames
    const legacyCreate = await adapter.call<{
      ok: true;
      sessionId: string;
      session?: {
        additionalDirectories?: readonly string[];
        mcpServerNames?: readonly string[];
      };
    }>("local-private", "sessions:create", {
      nodeId: "local-private",
      provider: "acp:agy",
      cwd: "/repo/main",
      additionalDirectories: ["/repo/shared"],
    });
    assert.equal(legacyCreate.ok, true);
    if (legacyCreate.ok) {
      assert.deepEqual(legacyCreate.data.session?.additionalDirectories, [
        "/repo/shared",
      ]);
      assert.deepEqual(legacyCreate.data.session?.mcpServerNames, [
        "filesystem",
      ]);
    }
  } finally {
    await adapter.dispose();
  }
});

test("M7 runtime:sessionArtifactsList and runtime:sessionArtifactRead route to /api/metis/sessions/artifacts, fallback cleanly on 404, and preserve 413 oversized error", async () => {
  const fetchCalls: string[] = [];
  let mode: "ok" | "404" | "413" = "ok";
  const sampleArtifact = {
    id: "art-plan",
    sessionId: "acp-agy-7",
    name: "implementation_plan.md",
    relativePath: "implementation_plan.md",
    kind: "markdown",
    title: "Implementation Plan",
    bytes: 512,
    updatedAtMs: 1_700_000_050_000,
    revision: "rev-2",
    mimeType: "text/markdown",
    source: "agy-brain",
  };
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        fetchCalls.push(path);
        if (mode === "404") {
          throw new Error(
            `dsh-adapter: fetchJson(${path}) failed on node "local-private" with HTTP 404: {"error":"not_found"}`,
          );
        }
        if (mode === "413") {
          throw new Error(
            `dsh-adapter: fetchJson(${path}) failed on node "local-private" with HTTP 413: {"ok":false,"code":"ARTIFACT_TOO_LARGE","error":"产物文件过大（超过 5MB 上限），暂不支持直接预览"}`,
          );
        }
        if (path === "/api/metis/sessions/artifacts?sessionId=acp-agy-7") {
          return {
            sessionId: "acp-agy-7",
            artifacts: [sampleArtifact],
          };
        }
        if (
          path ===
            "/api/metis/sessions/artifacts?sessionId=acp-agy-7&artifactId=art-plan" ||
          path ===
            "/api/metis/sessions/artifacts?sessionId=acp-agy-7&relativePath=implementation_plan.md"
        ) {
          return {
            content: {
              artifact: sampleArtifact,
              encoding: "utf8",
              content: "# Implementation Plan\n\nStep 1",
              truncated: false,
            },
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-m7",
  });

  try {
    // 1. List artifacts
    const listRes = await adapter.call<{
      sessionId: string;
      artifacts: readonly { id: string; relativePath: string }[];
    }>("local-private", "runtime:sessionArtifactsList", {
      nodeId: "local-private",
      sessionId: "acp-agy-7",
    });
    assert.equal(listRes.ok, true);
    if (listRes.ok) {
      assert.equal(listRes.data.sessionId, "acp-agy-7");
      assert.equal(listRes.data.artifacts.length, 1);
      assert.equal(listRes.data.artifacts[0]?.id, "art-plan");
    }
    assert.equal(
      fetchCalls[0],
      "/api/metis/sessions/artifacts?sessionId=acp-agy-7",
    );

    // 2. Read artifact by artifactId & relativePath
    const readById = await adapter.call<{
      content: { encoding: string; content: string } | null;
    }>("local-private", "runtime:sessionArtifactRead", {
      nodeId: "local-private",
      sessionId: "acp-agy-7",
      artifactId: "art-plan",
    });
    assert.equal(readById.ok, true);
    if (readById.ok) {
      assert.equal(readById.data.content?.encoding, "utf8");
      assert.match(readById.data.content?.content ?? "", /Implementation Plan/);
    }

    const readByPath = await adapter.call<{
      content: { encoding: string; content: string } | null;
    }>("local-private", "runtime:sessionArtifactRead", {
      nodeId: "local-private",
      sessionId: "acp-agy-7",
      relativePath: "implementation_plan.md",
    });
    assert.equal(readByPath.ok, true);
    if (readByPath.ok) {
      assert.equal(readByPath.data.content?.encoding, "utf8");
    }

    // 3. Invalid request validation
    const invalidList = await adapter.call(
      "local-private",
      "runtime:sessionArtifactsList",
      { nodeId: "local-private", sessionId: "  " },
    );
    assert.equal(invalidList.ok, false);
    assert.equal(invalidList.code, "INVALID_REQUEST");

    const invalidRead = await adapter.call(
      "local-private",
      "runtime:sessionArtifactRead",
      { nodeId: "local-private", sessionId: "acp-agy-7" },
    );
    assert.equal(invalidRead.ok, false);
    assert.equal(invalidRead.code, "INVALID_REQUEST");

    // 4. 404 route fallback on older remote hosts
    mode = "404";
    const list404 = await adapter.call<{
      sessionId: string;
      artifacts: readonly unknown[];
    }>("local-private", "runtime:sessionArtifactsList", {
      nodeId: "local-private",
      sessionId: "acp-agy-7",
    });
    assert.deepEqual(list404, {
      ok: true,
      data: { sessionId: "acp-agy-7", artifacts: [] },
    });

    const read404 = await adapter.call<{ content: null }>(
      "local-private",
      "runtime:sessionArtifactRead",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-7",
        artifactId: "art-plan",
      },
    );
    assert.deepEqual(read404, { ok: true, data: { content: null } });

    // 5. 413 oversized payload preserves clear human message & structured code
    mode = "413";
    const read413 = await adapter.call(
      "local-private",
      "runtime:sessionArtifactRead",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-7",
        artifactId: "art-huge",
      },
    );
    assert.equal(read413.ok, false);
    assert.equal(read413.code, "ARTIFACT_TOO_LARGE");
    assert.match(read413.error ?? "", /过大|上限/);
  } finally {
    await adapter.dispose();
  }
});

test("terminal RPCs recover transparently when given a subagent, ACP, or empty sessionId", async () => {
  const SUBAGENT_ID = "9c5b8f4c-76cd-4db6-b0ae-3065a563caf9";
  const PARENT_ID = "dsh-parent-metis";
  const invoked: Array<{ service: string; method: string; args: readonly unknown[] }> = [];
  const attachedArgs: Array<readonly unknown[]> = [];
  const retainedArgs: Array<readonly unknown[]> = [];
  let unifiedSessionsAvailable = true;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        if (path === "/api/metis/sessions") {
          if (!unifiedSessionsAvailable) {
            throw new Error("HTTP 404 {\"code\":\"NOT_FOUND\"}");
          }
          return {
            sessions: [
              {
                sessionId: SUBAGENT_ID,
                protocol: "dsh",
                origin: "subagent",
                parentSessionId: PARENT_ID,
                cwd: "/home/duskgrow/project/metis",
                archived: false,
              },
              {
                sessionId: "acp-codex-1",
                protocol: "acp",
                cwd: "/home/duskgrow/project/metis",
                archived: false,
              },
              {
                sessionId: PARENT_ID,
                protocol: "dsh",
                origin: "user",
                cwd: "/home/duskgrow/project/metis",
                archived: false,
              },
            ],
          };
        }
        return {};
      },
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        if (service === "session" && method === "list") {
          return {
            items: [
              {
                sessionId: SUBAGENT_ID,
                origin: "subagent",
                parentSessionId: PARENT_ID,
                cwd: "/home/duskgrow/project/metis",
              },
              {
                sessionId: PARENT_ID,
                cwd: "/home/duskgrow/project/metis",
              },
            ],
          };
        }
        if (service === "terminal" && args[0] === SUBAGENT_ID) {
          throw new MetisRemoteInvokeError(
            "session/agent-busy",
            `session "${SUBAGENT_ID}" is owned by subagent routing`,
          );
        }
        if (service === "terminal" && method === "create") {
          return { id: "term-recovered", cwd: "/home/duskgrow/project/metis" };
        }
        if (service === "terminal" && method === "shells") {
          return [{ path: "/bin/zsh", name: "zsh" }];
        }
        return { ok: true };
      },
      openStream: (service, method, args) => {
        if (service === "terminal" && method === "attach") attachedArgs.push(args);
        if (service === "terminal" && method === "retain") retainedArgs.push(args);
        return createFakeStream().stream;
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: () => {},
  });

  try {
    // 1. Opening a terminal with a DSH subagent ID recovers via its non-subagent parent.
    const opened = await adapter.call<{ terminalId: string; sessionId: string }>(
      "local-private",
      "terminal:open",
      {
        nodeId: "local-private",
        sessionId: SUBAGENT_ID,
        cwd: "/home/duskgrow/project/metis",
        terminalId: "term-recovered",
        cols: 100,
        rows: 30,
        title: "shell 3",
      },
    );
    assert.equal(opened.ok, true);
    assert.equal(opened.data?.terminalId, "term-recovered");
    assert.equal(opened.data?.sessionId, PARENT_ID);
    assert.deepEqual(attachedArgs[0], [PARENT_ID, "term-recovered"]);

    // 2. Subsequent retain, rename, and close passing the original subagent ID still route to PARENT_ID.
    const retained = await adapter.call("local-private", "terminal:retain", {
      nodeId: "local-private",
      sessionId: SUBAGENT_ID,
      terminalId: "term-recovered",
      retained: true,
    });
    assert.equal(retained.ok, true);
    assert.deepEqual(retainedArgs[0], [PARENT_ID, "term-recovered"]);

    const renamed = await adapter.call("local-private", "terminal:rename", {
      nodeId: "local-private",
      sessionId: SUBAGENT_ID,
      terminalId: "term-recovered",
      title: "build-shell",
    });
    assert.equal(renamed.ok, true);
    assert.ok(
      invoked.some(
        (c) =>
          c.service === "terminal" &&
          c.method === "rename" &&
          c.args[0] === PARENT_ID &&
          c.args[1] === "term-recovered" &&
          c.args[2] === "build-shell",
      ),
    );

    const closed = await adapter.call("local-private", "terminal:close", {
      nodeId: "local-private",
      sessionId: SUBAGENT_ID,
      terminalId: "term-recovered",
    });
    assert.equal(closed.ok, true);
    assert.ok(
      invoked.some(
        (c) =>
          c.service === "terminal" &&
          c.method === "close" &&
          c.args[0] === PARENT_ID &&
          c.args[1] === "term-recovered",
      ),
    );

    // 3. Shells discovery recovers via legacy session.list fallback when /api/metis/sessions is 404.
    unifiedSessionsAvailable = false;
    const shellsRes = await adapter.call<Array<{ path: string; name: string }>>(
      "local-private",
      "terminal:shells",
      {
        nodeId: "local-private",
        sessionId: SUBAGENT_ID,
      },
    );
    assert.equal(shellsRes.ok, true);
    assert.deepEqual(shellsRes.data, [{ path: "/bin/zsh", name: "zsh" }]);

    // 4. Opening a terminal from an ACP or empty sessionId resolves the workspace DSH owner (skipping subagents).
    const acpOpened = await adapter.call<{ terminalId: string; sessionId: string }>(
      "local-private",
      "terminal:open",
      {
        nodeId: "local-private",
        sessionId: "acp-codex-1",
        cwd: "/home/duskgrow/project/metis",
        terminalId: "term-from-acp",
        cols: 80,
        rows: 24,
      },
    );
    assert.equal(acpOpened.ok, true);
    assert.equal(acpOpened.data?.sessionId, PARENT_ID);

    // 5. Missing workspace DSH session returns structured TERMINAL_SESSION_UNAVAILABLE instead of calling DSH with "".
    const unavailable = await adapter.call("local-private", "terminal:open", {
      nodeId: "local-private",
      sessionId: "acp-codex-1",
      cwd: "/home/duskgrow/project/no-dsh-session-here",
      terminalId: "term-none",
      cols: 80,
      rows: 24,
    });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, "TERMINAL_SESSION_UNAVAILABLE");
  } finally {
    await adapter.dispose();
  }
});

test("attention:respondQuestion handles multi-question batches, multi-select, JSON-encoded answers, missing q.id fill, and post-reconnect fallback", async () => {
  const invoked: Array<{ service: string; method: string; args: unknown[] }> =
    [];
  const events: StreamEvent[] = [];
  let fakeHandle!: ReturnType<typeof createFakeHandle>;
  const fakePool = createFakePool((cfg) => {
    fakeHandle = createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        return { ok: true };
      },
    });
    return fakeHandle;
  });
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    onStreamEvent: (e) => events.push(e),
    nextId: () => "id-q-batch",
  });

  try {
    // Warm up connection handle so waterfall listeners are registered
    await adapter.call("local-private", "workspaces:browseDir", {
      nodeId: "local-private",
      path: "/srv/repo",
    });

    // 1. Multi-question batch with multiSelect submitted as JSON string (matching BottomDock bridge wire)
    const batchPromise = fakeHandle.triggerWaterfall(
      "user-questions/request",
      {
        wait: { callId: "call-batch-1" },
        questions: [
          {
            id: "db",
            header: "Database",
            question: "Which database?",
            options: [
              { label: "PostgreSQL", description: "ACID relational" },
              { label: "SQLite", description: "Embedded file" },
            ],
            multiSelect: false,
          },
          {
            id: "features",
            header: "Features",
            question: "Which features?",
            options: [
              { label: "Auth", description: "OAuth2" },
              { label: "Metrics", description: "Prometheus" },
            ],
            multiSelect: true,
          },
        ],
      },
      { agentId: "s-q1" },
    );

    const emittedReq = events.find(
      (e) =>
        e.type === "question.requested" &&
        (e.payload as { callId?: string })?.callId === "call-batch-1",
    );
    assert.ok(emittedReq, "expected question.requested stream event");

    // Submit out-of-order via JSON string with both selected and custom note
    const batchRes = await adapter.call(
      "local-private",
      "attention:respondQuestion",
      {
        nodeId: "local-private",
        sessionId: "s-q1",
        questionId: "call-batch-1",
        answer: JSON.stringify({
          answers: [
            {
              id: "features",
              selected: ["Auth", "Metrics"],
              custom: "Enable PKCE",
            },
            { id: "db", selected: ["PostgreSQL"] },
          ],
        }),
      },
    );
    assert.deepEqual(batchRes, { ok: true, data: { resolved: true } });
    assert.deepEqual(await batchPromise, {
      answers: [
        { id: "db", selected: ["PostgreSQL"] },
        { id: "features", selected: ["Auth", "Metrics"], custom: "Enable PKCE" },
      ],
    });

    // 2. Partial answers object fills every missing q.id exactly once so DSH never rejects BAD_ANSWER
    const partialPromise = fakeHandle.triggerWaterfall(
      "user-questions/request",
      {
        wait: { callId: "call-batch-2" },
        questions: [
          { id: "qA", question: "First?", options: ["Alpha", "Beta"] },
          { id: "qB", question: "Second?", options: ["One", "Two"] },
        ],
      },
      { agentId: "s-q1" },
    );
    await adapter.call("local-private", "attention:respondQuestion", {
      nodeId: "local-private",
      sessionId: "s-q1",
      questionId: "call-batch-2",
      answer: { answers: [{ id: "qB", selected: ["Two"] }] },
    });
    assert.deepEqual(await partialPromise, {
      answers: [
        { id: "qA", selected: [] },
        { id: "qB", selected: ["Two"] },
      ],
    });

    // 3. Post-reconnect fallback (no local pendingQuestions entry) preserves structured q.id + selected
    const reconnectRes = await adapter.call(
      "local-private",
      "attention:respondQuestion",
      {
        nodeId: "local-private",
        sessionId: "s-q1",
        questionId: "call-reconnected-9",
        answer: JSON.stringify({
          answers: [{ id: "q-orig", selected: ["PostgreSQL"] }],
        }),
      },
    );
    assert.equal(reconnectRes.ok, true);
    const rpcCall = invoked.find(
      (c) =>
        c.service === "userQuestions" &&
        c.method === "answer" &&
        c.args[1] === "call-reconnected-9",
    );
    assert.ok(rpcCall, "expected userQuestions.answer RPC invoke on reconnect");
    assert.deepEqual(rpcCall.args[2], {
      answers: [{ id: "q-orig", selected: ["PostgreSQL"] }],
    });
  } finally {
    await adapter.dispose();
  }
});

test("sessions:updateQueue routes ACP sessions to POST /api/metis/sessions/queue and keeps DSH RPC intact", async () => {
  const fetched: Array<{ path: string; method?: string; body?: string }> = [];
  const invoked: Array<{ service: string; method: string; args: unknown[] }> = [];
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        fetched.push({
          path,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return { ok: true, sessionId: "acp-agy-q1", queuedMessages: [] };
      },
      invoke: (service, method, args) => {
        invoked.push({ service, method, args });
        return { ok: true };
      },
    }),
  );
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-queue-route",
  });

  try {
    const acpRes = await adapter.call("local-private", "sessions:updateQueue", {
      nodeId: "local-private",
      sessionId: "acp-agy-q1",
      action: { kind: "remove" },
      itemId: "acp-q-42",
    });
    assert.equal(acpRes.ok, true);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0]?.path, "/api/metis/sessions/queue");
    assert.equal(fetched[0]?.method, "POST");
    assert.deepEqual(JSON.parse(fetched[0]?.body ?? "{}"), {
      sessionId: "acp-agy-q1",
      action: { kind: "remove" },
      itemId: "acp-q-42",
    });
    assert.equal(invoked.length, 0, "ACP sessions:updateQueue must NOT call DSH session.updateQueue RPC");

    const dshRes = await adapter.call("local-private", "sessions:updateQueue", {
      nodeId: "local-private",
      sessionId: "dsh-ses-9",
      action: { kind: "remove" },
      itemId: "dsh-q-7",
    });
    assert.equal(dshRes.ok, true);
    assert.equal(invoked.length, 1);
    assert.equal(invoked[0]?.service, "session");
    assert.equal(invoked[0]?.method, "updateQueue");
  } finally {
    await adapter.dispose();
  }
});

test("sessions:follow and chat:history fall back once to plain session address on DSH subagent/unauthorized while preserving native mismatch errors", async () => {
  const emitted: StreamEvent[] = [];
  const followAddresses: unknown[] = [];
  const historyAddresses: unknown[] = [];
  let plainRetryMode: "succeed" | "require-parent" = "succeed";

  const makeErroredStream = (err: Error): MetisRemoteStream<unknown, unknown> => ({
    send() {},
    end() {},
    dispose() {},
    [Symbol.asyncIterator]() {
      let thrown = false;
      return {
        next() {
          if (!thrown) {
            thrown = true;
            return Promise.reject(err);
          }
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  });

  const makeLiveStream = () => createFakeStream();
  let lastPlainStream: ReturnType<typeof createFakeStream> | undefined;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        if (service === "session" && method === "events") {
          const req = args[0] as { address?: { kind?: string; sessionId?: string; childSessionId?: string } };
          historyAddresses.push(req.address);
          if (req.address?.kind === "subagent") {
            const err = new Error("subagent does not belong to the supplied parent") as Error & {
              code?: string;
            };
            err.code = "subagent/unauthorized";
            throw err;
          }
          if (plainRetryMode === "require-parent") {
            const err = new Error("subagent Sessions require their durable parent address") as Error & {
              code?: string;
            };
            err.code = "session/agent-busy";
            throw err;
          }
          return { records: [{ seq: 1, type: "user/message" }], cursor: 1, hasMore: false };
        }
        return {};
      },
      openStream: (service, method, args) => {
        if (service === "session" && method === "follow") {
          const req = args[0] as { address?: { kind?: string } };
          followAddresses.push(req.address);
          if (req.address?.kind === "subagent") {
            const err = new Error("subagent does not belong to the supplied parent") as Error & {
              code?: string;
            };
            err.code = "subagent/unauthorized";
            return makeErroredStream(err);
          }
          if (plainRetryMode === "require-parent") {
            const err = new Error("subagent Sessions require their durable parent address") as Error & {
              code?: string;
            };
            err.code = "session/agent-busy";
            return makeErroredStream(err);
          }
          lastPlainStream = makeLiveStream();
          return lastPlainStream.stream;
        }
        return createFakeStream().stream;
      },
      fetchJson: () => {
        throw new Error("HTTP 404 Not Found");
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-subagent-fallback",
    onStreamEvent: (ev) => emitted.push(ev),
  });

  try {
    // 1. Metis-delegated DSH child: subagent follow fails with subagent/unauthorized -> retries once as plain session & succeeds
    const followRes = await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "dsh-delegated-1",
      subagent: { parentSessionId: "dsh-parent", mode: "one-shot" },
    });
    assert.equal(followRes.ok, true);
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(followAddresses, [
      {
        kind: "subagent",
        parentSessionId: "dsh-parent",
        childSessionId: "dsh-delegated-1",
        mode: "one-shot",
      },
      { kind: "session", sessionId: "dsh-delegated-1" },
    ]);
    assert.equal(
      emitted.some((e) => e.type === "session.error"),
      false,
      "successful plain-session fallback must not emit spurious session.error",
    );

    // Reconnect reuses the downgraded plain session address directly
    const fakeHandle = fakePool.handles.get("local-private")!;
    fakeHandle.setState("reconnecting");
    fakeHandle.setState("connected");
    assert.deepEqual(followAddresses.at(-1), {
      kind: "session",
      sessionId: "dsh-delegated-1",
    });

    // 2. chat:history retries once with plain session address and succeeds
    const histOk = await adapter.call("local-private", "chat:history", {
      nodeId: "local-private",
      sessionId: "dsh-delegated-1",
      subagent: { parentSessionId: "dsh-parent", mode: "one-shot" },
    });
    assert.equal(histOk.ok, true);
    assert.deepEqual(historyAddresses, [
      {
        kind: "subagent",
        parentSessionId: "dsh-parent",
        childSessionId: "dsh-delegated-1",
        mode: "one-shot",
      },
      { kind: "session", sessionId: "dsh-delegated-1" },
    ]);

    // 3. Genuine DSH-native subagent belonging to another parent: plain retry rejects with require-parent -> original subagent/unauthorized surfaces
    plainRetryMode = "require-parent";
    emitted.length = 0;
    followAddresses.length = 0;
    historyAddresses.length = 0;

    await adapter.call("local-private", "sessions:follow", {
      nodeId: "local-private",
      sessionId: "dsh-other-native-sub",
      subagent: { parentSessionId: "wrong-parent", mode: "one-shot" },
    });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(followAddresses.length, 2, "must not loop beyond one fallback attempt");
    const errEv = emitted.find((e) => e.type === "session.error");
    assert.ok(errEv, "expected session.error when plain-session retry is rejected as native subagent");
    assert.equal(
      (errEv.payload as { message?: string }).message,
      "subagent does not belong to the supplied parent",
    );
    assert.equal((errEv.payload as { code?: string }).code, "subagent/unauthorized");

    const histFail = await adapter.call("local-private", "chat:history", {
      nodeId: "local-private",
      sessionId: "dsh-other-native-sub",
      subagent: { parentSessionId: "wrong-parent", mode: "one-shot" },
    });
    assert.equal(histFail.ok, false);
    assert.match(histFail.error ?? "", /subagent does not belong to the supplied parent/);

    // 4. Plain-object errors (non-Error instances) are still recognized by fallback error classifiers
    const { isDshSubagentParentMismatchError, isDshSubagentRequiresParentAddressError } =
      await import("../src/node-rpc-streams.ts");
    assert.equal(
      isDshSubagentParentMismatchError({
        message: "subagent does not belong to the supplied parent",
      }),
      true,
    );
    assert.equal(
      isDshSubagentRequiresParentAddressError({
        message: "subagent Sessions require their durable parent address",
      }),
      true,
    );
  } finally {
    lastPlainStream?.stream.end();
    await adapter.dispose();
  }
});

test("Stream C: work:get forwards includeContextPreview & previewRoleId and work:dispatch supports optional cwd + handoff fields", async () => {
  const fetchCalls: Array<{
    path: string;
    method: string;
    body?: Record<string, unknown>;
  }> = [];

  const fakePool = createFakePool((nodeId) =>
    createFakeHandle(nodeId, {
      async fetchJson(path, init) {
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        fetchCalls.push({ path, method, body });

        if (path.startsWith("/api/metis/work/item") && method === "GET") {
          return {
            ok: true,
            work: { id: "wrk_ctx_1", title: "Context Preview", status: "shaping" },
            card: {},
            children: [],
            parents: [],
            parentProgress: {
              parentId: "wrk_ctx_1",
              total: 0,
              done: 0,
              active: 0,
              review: 0,
              ready: 0,
              blocked: 0,
              shaping: 0,
              superseded: 0,
              composted: 0,
              completionRatio: 0,
              allChildrenTerminal: true,
            },
            edges: [],
            artifacts: [],
            runs: [],
            events: [],
            heritagePreview: {
              sourceWorkId: "wrk_ctx_1",
              sourceTitle: "Context Preview",
              sourceStatus: "shaping",
              sourceProjectKey: null,
              extractedAt: "2026-12-27T00:00:00Z",
              livingSpec: "",
              acceptance: [],
              items: [],
            },
            mount: null,
            linkedCwd: null,
            contextPreview: {
              workId: "wrk_ctx_1",
              revision: 2,
              stage: "shaping",
              roleId: "planner",
              text: "[WORK_HEADER]\nwork_id=wrk_ctx_1",
              byteLength: 32,
              maxBytes: 3600,
              hash: "h1",
              sections: ["WORK_HEADER"],
              artifactCount: 0,
              blockerCount: 0,
            },
          };
        }

        if (path === "/api/metis/work/dispatch" && method === "POST") {
          return {
            ok: true,
            work: { id: body?.workId ?? "wrk_ctx_1", status: "active" },
            run: { id: "run_1" },
            sessionId: "ses-handoff-1",
            cwd: "/repo/mounted",
          };
        }

        throw new Error(`unexpected fetchJson: ${method} ${path}`);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-stream-c",
  });

  try {
    const getRes = await adapter.call<{
      contextPreview?: { roleId?: string; text: string };
    }>("local-private", "work:get", {
      nodeId: "local-private",
      workId: "wrk_ctx_1",
      includeContextPreview: true,
      previewRoleId: "planner",
    });
    assert.equal(getRes.ok, true);
    if (getRes.ok) {
      assert.equal(getRes.data.contextPreview?.roleId, "planner");
    }
    const getCall = fetchCalls.find((c) => c.path.startsWith("/api/metis/work/item"));
    assert.ok(getCall);
    assert.ok(getCall.path.includes("includeContextPreview=1"));
    assert.ok(getCall.path.includes("previewRoleId=planner"));

    // Existing workId allows omitting cwd and forwards handoffFromSessionId + handoffSummary
    const dispatchRes = await adapter.call<{ sessionId: string }>(
      "local-private",
      "work:dispatch",
      {
        nodeId: "local-private",
        title: "Handoff existing work",
        workId: "wrk_ctx_1",
        roleId: "orchestrator",
        handoffFromSessionId: "ses-planner-1",
        handoffSummary: "方案已定稿，请开始实施",
      },
    );
    assert.equal(dispatchRes.ok, true);
    const dispatchCall = fetchCalls.find((c) => c.path === "/api/metis/work/dispatch");
    assert.ok(dispatchCall);
    assert.equal(dispatchCall.body?.cwd, undefined);
    assert.equal(dispatchCall.body?.workId, "wrk_ctx_1");
    assert.equal(dispatchCall.body?.handoffFromSessionId, "ses-planner-1");
    assert.equal(dispatchCall.body?.handoffSummary, "方案已定稿，请开始实施");

    // New work without workId and without cwd is still rejected
    const invalidRes = await adapter.call("local-private", "work:dispatch", {
      nodeId: "local-private",
      title: "Missing both cwd and workId",
    });
    assert.equal(invalidRes.ok, false);
  } finally {
    await adapter.dispose();
  }
});

test("runtime:getDefaultModel and runtime:saveDefaultModel round-trip and degrade gracefully on legacy 404 hosts", async () => {
  const fetchCalls: Array<{
    path: string;
    method: string;
    body?: Record<string, unknown>;
  }> = [];
  let savedDefaultModel: {
    provider: string;
    model: string;
    effort?: string;
  } | null = {
    provider: "acp:agy",
    model: "gemini-4-carbon",
    effort: "high",
  };
  let simulateLegacy404 = false;

  const fakePool = createFakePool(() =>
    createFakeHandle("local-private", {
      fetchJson: (path, init) => {
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        fetchCalls.push({ path, method, body });
        if (path === "/api/metis/runtime/default-model") {
          if (simulateLegacy404) {
            throw new Error("HTTP 404 Not Found");
          }
          if (method === "GET") {
            return {
              ok: true,
              schemaVersion: 1,
              defaultModel: savedDefaultModel,
              updatedAtMs: 1_700_000_000_000,
            };
          }
          if (method === "PUT") {
            savedDefaultModel =
              (body?.defaultModel as typeof savedDefaultModel) ?? null;
            return {
              ok: true,
              schemaVersion: 1,
              defaultModel: savedDefaultModel,
              updatedAtMs: 1_700_000_000_123,
            };
          }
        }
        throw new Error(`unexpected fetchJson: ${method} ${path}`);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => "id-default-model",
  });

  try {
    const getRes = await adapter.call<{
      ok: true;
      supported?: boolean;
      defaultModel: { provider: string; model: string; effort?: string } | null;
    }>("local-private", "runtime:getDefaultModel", { nodeId: "local-private" });
    assert.equal(getRes.ok, true);
    if (getRes.ok) {
      assert.equal(getRes.data.supported, true);
      assert.deepEqual(getRes.data.defaultModel, {
        provider: "acp:agy",
        model: "gemini-4-carbon",
        effort: "high",
      });
    }

    const saveRes = await adapter.call<{
      ok: true;
      defaultModel: { provider: string; model: string; effort?: string } | null;
    }>("local-private", "runtime:saveDefaultModel", {
      nodeId: "local-private",
      defaultModel: {
        provider: "deepseek",
        model: "deepseek-chat",
      },
    });
    assert.equal(saveRes.ok, true);
    if (saveRes.ok) {
      assert.deepEqual(saveRes.data.defaultModel, {
        provider: "deepseek",
        model: "deepseek-chat",
      });
    }

    const missingFieldRes = await adapter.call(
      "local-private",
      "runtime:saveDefaultModel",
      { nodeId: "local-private" },
    );
    assert.equal(missingFieldRes.ok, false);

    // Legacy host returning 404 degrades GET to supported: false and fails PUT with UNSUPPORTED_OPERATION
    simulateLegacy404 = true;
    const legacyGet = await adapter.call<{
      ok: true;
      supported?: boolean;
      defaultModel: unknown;
    }>("local-private", "runtime:getDefaultModel", { nodeId: "local-private" });
    assert.equal(legacyGet.ok, true);
    if (legacyGet.ok) {
      assert.equal(legacyGet.data.supported, false);
      assert.equal(legacyGet.data.defaultModel, null);
    }

    const legacySave = await adapter.call(
      "local-private",
      "runtime:saveDefaultModel",
      {
        nodeId: "local-private",
        defaultModel: { provider: "acp:agy", model: "gemini-4-carbon" },
      },
    );
    assert.equal(legacySave.ok, false);
    if (!legacySave.ok) {
      assert.equal(legacySave.code, "UNSUPPORTED_OPERATION");
    }
    assert.equal(
      fetchCalls.filter((c) => c.path === "/api/metis/runtime/default-model")
        .length,
      4,
    );
  } finally {
    await adapter.dispose();
  }
});
