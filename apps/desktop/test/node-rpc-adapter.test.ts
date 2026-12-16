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
  createNodeRpcAdapter,
  parseLocalServerReadinessLine,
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
    await adapter.call("hub:sleeping", "sessions:list", {
      nodeId: "hub:sleeping",
    }),
    { ok: false, error: "Node hub:sleeping is offline", code: "NODE_OFFLINE" },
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

test("dispatches acp:* RPCs to /api/metis/acp/* endpoints on the target node", async () => {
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

    const r3 = await adapter.call("local-private", "acp:quota", {
      nodeId: "local-private",
      driverId: "agy",
    });
    assert.equal(r3.ok, true);
    assert.equal(calls[2]?.path, "/api/metis/acp/quota?driverId=agy");

    const r4 = await adapter.call("local-private", "acp:sessionCreate", {
      nodeId: "local-private",
      driverId: "agy",
      cwd: "/srv/repo",
    });
    assert.equal(r4.ok, true);
    assert.equal(calls[3]?.path, "/api/metis/acp/sessions");
    assert.deepEqual(JSON.parse(calls[3]?.body ?? "{}"), {
      driverId: "agy",
      cwd: "/srv/repo",
    });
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
