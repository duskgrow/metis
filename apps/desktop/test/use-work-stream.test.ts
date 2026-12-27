import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import type {
  MetisNodeHandle,
  MetisRemoteStream,
  NodeConnectionConfig,
  NodeConnectionState,
} from "@metis/dsh-adapter";
import {
  createNodeRpcAdapter,
  type DesktopConfig,
  type DesktopNodeItem,
  type NodeConnectionPoolLike,
} from "../dist/main.js";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  HostStatus,
  RendererBridge,
  WorkId,
  WorkStreamEventDto,
  WorkStreamQuery,
  WorkStreamResponse,
} from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[cm]?[jt]sx?$/i.test(specifier) &&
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
});

const {
  WORK_STREAM_BACKOFF_MS,
  startWorkStreamLoop,
  useWorkStream,
} = await import("../renderer/hooks/use-work-stream.ts");
const { createElectronWorkActions } = await import(
  "../renderer/bridge/electron-work-actions.ts"
);
const { createMockWorkActions } = await import(
  "../renderer/bridge/mock-work.ts"
);
const { buildFixtureSnapshot } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);

// ---------------------------------------------------------------------------
// Deterministic fake clock / timers & deferred helpers
// ---------------------------------------------------------------------------

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeTimerEntry {
  readonly id: number;
  readonly fireAt: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeClock() {
  let currentMs = 1_000;
  let nextId = 1;
  const entries = new Map<number, FakeTimerEntry>();

  const timers = {
    setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
      const id = nextId++;
      entries.set(id, {
        id,
        fireAt: currentMs + Math.max(0, ms),
        fn,
        cancelled: false,
      });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id: ReturnType<typeof setTimeout>): void {
      const numId = id as unknown as number;
      const entry = entries.get(numId);
      if (entry) {
        entry.cancelled = true;
        entries.delete(numId);
      }
    },
  };

  const advance = (ms: number): void => {
    const target = currentMs + Math.max(0, ms);
    while (true) {
      let earliest: FakeTimerEntry | undefined;
      for (const entry of entries.values()) {
        if (entry.cancelled) continue;
        if (entry.fireAt <= target) {
          if (!earliest || entry.fireAt < earliest.fireAt) {
            earliest = entry;
          }
        }
      }
      if (!earliest) break;
      entries.delete(earliest.id);
      currentMs = earliest.fireAt;
      earliest.fn();
    }
    currentMs = target;
  };

  const pendingCount = (): number => entries.size;
  const now = (): number => currentMs;

  return { timers, advance, pendingCount, now };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeEvent(
  streamSeq: number,
  workId = "wrk_1" as WorkId,
): WorkStreamEventDto {
  return {
    streamSeq,
    kind: "work_upserted",
    ts: `2026-12-27T00:00:${String(streamSeq).padStart(2, "0")}.000Z`,
    workId,
  };
}

type StreamResult = Awaited<ReturnType<NonNullable<RendererBridge["getWorkStream"]>>>;

// ---------------------------------------------------------------------------
// Minimal DOM stub for React hook lifecycle testing (restored cleanly)
// ---------------------------------------------------------------------------

class MiniNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  textContent = "";
  nodeValue: string | null = null;
  ownerDocument: MiniDoc | null = null;
  constructor(nodeType: number, name: string, doc: MiniDoc | null) {
    this.nodeType = nodeType;
    this.nodeName = name;
    this.tagName = name;
    this.ownerDocument = doc;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  appendChild(child: MiniNode): MiniNode {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class MiniDoc extends MiniNode {
  defaultView: unknown = null;
  activeElement: MiniNode | null = null;
  body: MiniNode;
  documentElement: MiniNode;
  constructor() {
    super(9, "#document", null);
    this.ownerDocument = this;
    this.documentElement = new MiniNode(1, "HTML", this);
    this.body = new MiniNode(1, "BODY", this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createTextNode(text: string): MiniNode {
    const n = new MiniNode(3, "#text", this);
    n.textContent = text;
    return n;
  }
}

class MiniIFrameElement extends MiniNode {}

function installMinimalDom() {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Node: g.Node,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new MiniDoc();
  const win = {
    document: doc,
    Element: MiniNode,
    HTMLElement: MiniNode,
    HTMLIFrameElement: MiniIFrameElement,
    Node: MiniNode,
  };
  doc.defaultView = win;
  g.window = win;
  g.document = doc;
  g.Element = MiniNode;
  g.HTMLElement = MiniNode;
  g.HTMLIFrameElement = MiniIFrameElement;
  g.Node = MiniNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  return {
    container,
    restore() {
      g.window = saved.window;
      g.document = saved.document;
      g.Element = saved.Element;
      g.HTMLElement = saved.HTMLElement;
      g.HTMLIFrameElement = saved.HTMLIFrameElement;
      g.Node = saved.Node;
      g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. useWorkStream / startWorkStreamLoop deterministic unit tests
// ---------------------------------------------------------------------------

test("useWorkStream advances afterSeq incrementally and coalesces rapid bursts over 150ms", async () => {
  const clock = createFakeClock();
  const seenQueries: Array<{ hostId: string; query?: WorkStreamQuery }> = [];
  const receivedBatches: Array<{
    events: readonly WorkStreamEventDto[];
    latestStreamSeq: number;
    hostId: string;
  }> = [];

  const p1 = createDeferred<StreamResult>();
  const p2 = createDeferred<StreamResult>();
  const p3 = createDeferred<StreamResult>();
  const queue = [p1, p2, p3];

  const loop = startWorkStreamLoop({
    hostId: "host-a",
    hostStatus: "online",
    enabled: true,
    coalesceMs: 150,
    waitMs: 25_000,
    timers: clock.timers,
    now: clock.now,
    bridge: {
      getWorkStream(hostId, query) {
        seenQueries.push({ hostId, query });
        const next = queue.shift();
        if (next) return next.promise;
        return createDeferred<StreamResult>().promise;
      },
    },
    onEvents(batch, meta) {
      receivedBatches.push({
        events: batch,
        latestStreamSeq: meta.latestStreamSeq,
        hostId: meta.hostId,
      });
    },
  });

  await flushMicrotasks();
  assert.equal(seenQueries.length, 1);
  assert.equal(seenQueries[0]?.hostId, "host-a");
  assert.equal(seenQueries[0]?.query?.afterSeq, 0);
  assert.equal(seenQueries[0]?.query?.waitMs, 25_000);

  // Poll 1 resolves with seq 1, 2 at t=1000
  p1.resolve({
    ok: true,
    supported: true,
    data: { ok: true, events: [makeEvent(1), makeEvent(2)], latestStreamSeq: 2 },
  });
  await flushMicrotasks();

  // Immediately starts poll 2 with afterSeq: 2, but batch has NOT flushed yet (< 150ms)
  assert.equal(seenQueries.length, 2);
  assert.equal(seenQueries[1]?.query?.afterSeq, 2);
  assert.equal(receivedBatches.length, 0);

  // Advance 50ms -> still within 150ms coalescing window
  clock.advance(50);
  assert.equal(receivedBatches.length, 0);

  // Poll 2 resolves with seq 3, 4, 5 at t=1050 (inside the same 150ms window)
  p2.resolve({
    ok: true,
    supported: true,
    data: {
      ok: true,
      events: [makeEvent(3), makeEvent(4), makeEvent(5)],
      latestStreamSeq: 5,
    },
  });
  await flushMicrotasks();

  // Poll 3 starts with afterSeq: 5; still 0 flushed batches before t=1150
  assert.equal(seenQueries.length, 3);
  assert.equal(seenQueries[2]?.query?.afterSeq, 5);
  assert.equal(receivedBatches.length, 0);

  // Advance remaining 100ms (total 150ms from first burst) -> single coalesced batch!
  clock.advance(100);
  assert.equal(receivedBatches.length, 1);
  assert.equal(receivedBatches[0]?.hostId, "host-a");
  assert.equal(receivedBatches[0]?.latestStreamSeq, 5);
  assert.deepEqual(
    receivedBatches[0]?.events.map((e) => e.streamSeq),
    [1, 2, 3, 4, 5],
  );

  loop.stop();
  p3.resolve({
    ok: true,
    supported: true,
    data: { ok: true, events: [], latestStreamSeq: 5 },
  });
  await loop.done;
  assert.equal(clock.pendingCount(), 0);
});

test("useWorkStream stops immediately with ZERO retries when server returns { supported: false }", async () => {
  const clock = createFakeClock();
  const sleeps: number[] = [];
  let calls = 0;

  const loop = startWorkStreamLoop({
    hostId: "legacy-node",
    hostStatus: "online",
    enabled: true,
    timers: clock.timers,
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    bridge: {
      async getWorkStream() {
        calls += 1;
        return { ok: true, supported: false };
      },
    },
    onEvents() {
      assert.fail("legacy node must never emit events");
    },
  });

  await loop.done;
  assert.equal(calls, 1, "must stop after single unsupported response");
  assert.deepEqual(sleeps, [], "must not sleep or retry on legacy node");
  assert.equal(clock.pendingCount(), 0);
});

test("useWorkStream pauses when offline or disabled and emits zero requests", async () => {
  let calls = 0;
  const bridge = {
    async getWorkStream(): Promise<StreamResult> {
      calls += 1;
      return {
        ok: true,
        supported: true,
        data: { ok: true, events: [], latestStreamSeq: 0 },
      };
    },
  };

  const offlineLoop = startWorkStreamLoop({
    hostId: "host-a",
    hostStatus: "offline",
    enabled: true,
    bridge,
    onEvents() {},
  });
  await offlineLoop.done;

  const disabledLoop = startWorkStreamLoop({
    hostId: "host-a",
    hostStatus: "online",
    enabled: false,
    bridge,
    onEvents() {},
  });
  await disabledLoop.done;

  const emptyHostLoop = startWorkStreamLoop({
    hostId: "",
    hostStatus: "online",
    enabled: true,
    bridge,
    onEvents() {},
  });
  await emptyHostLoop.done;

  assert.equal(calls, 0);
});

test("useWorkStream applies exponential backoff (500 -> 1s -> 2s -> 5s -> 15s cap) and resets on recovery", async () => {
  const clock = createFakeClock();
  const sleepDelays: number[] = [];
  const batches: number[][] = [];
  let callIdx = 0;
  let loopHandle!: ReturnType<typeof startWorkStreamLoop>;

  loopHandle = startWorkStreamLoop({
    hostId: "flaky-host",
    hostStatus: "online",
    enabled: true,
    coalesceMs: 0,
    timers: clock.timers,
    now: clock.now,
    sleep: async (ms, signal) => {
      if (signal.aborted) return;
      sleepDelays.push(ms);
    },
    bridge: {
      async getWorkStream(_hostId, query) {
        callIdx += 1;
        // 6 consecutive failures -> should produce [500, 1000, 2000, 5000, 15000, 15000]
        if (callIdx <= 6) {
          if (callIdx === 3) {
            throw new Error("ECONNRESET");
          }
          return { ok: false, code: "NETWORK_ERROR", error: "transient" };
        }
        // 7th call succeeds -> resets backoff
        if (callIdx === 7) {
          assert.equal(query?.afterSeq, 0);
          return {
            ok: true,
            supported: true,
            data: { ok: true, events: [makeEvent(9)], latestStreamSeq: 9 },
          };
        }
        // 8th call fails -> backoff must start back at 500ms!
        if (callIdx === 8) {
          assert.equal(query?.afterSeq, 9);
          return { ok: false, code: "NETWORK_ERROR", error: "transient-2" };
        }
        // 9th call stops the loop cleanly
        loopHandle.stop();
        return {
          ok: true,
          supported: true,
          data: { ok: true, events: [], latestStreamSeq: 9 },
        };
      },
    },
    onEvents(batch) {
      batches.push(batch.map((e) => e.streamSeq));
    },
  });

  await loopHandle.done;

  assert.deepEqual(sleepDelays, [
    ...WORK_STREAM_BACKOFF_MS,
    15_000,
    500,
  ]);
  assert.deepEqual(batches, [[9]]);
  assert.equal(clock.pendingCount(), 0);
});

test("useWorkStream React hook cancels stale host without race leak and resets cursor on host switch & reconnect", async () => {
  const dom = installMinimalDom();
  const { createRoot } = await import("react-dom/client");
  const clock = createFakeClock();
  const delivered: Array<{ hostId: string; seqs: number[] }> = [];
  const calls: Array<{ hostId: string; afterSeq?: number }> = [];

  const hostAPoll1 = createDeferred<StreamResult>();
  const hostAPoll2 = createDeferred<StreamResult>();
  const hostBPoll1 = createDeferred<StreamResult>();
  const hostBReconnectPoll1 = createDeferred<StreamResult>();

  const pendingByKey: Record<string, Deferred<StreamResult>[]> = {
    "host-a": [hostAPoll1, hostAPoll2],
    "host-b": [hostBPoll1, hostBReconnectPoll1],
  };

  const bridge: Pick<RendererBridge, "getWorkStream"> = {
    getWorkStream(hostId, query) {
      calls.push({ hostId, afterSeq: query?.afterSeq });
      const d = pendingByKey[hostId]?.shift();
      return d ? d.promise : createDeferred<StreamResult>().promise;
    },
  };

  interface HarnessProps {
    readonly hostId: string;
    readonly hostStatus: HostStatus;
    readonly enabled?: boolean;
  }

  function Harness({ hostId, hostStatus, enabled = true }: HarnessProps) {
    useWorkStream({
      hostId,
      hostStatus,
      bridge,
      enabled,
      coalesceMs: 150,
      timers: clock.timers,
      now: clock.now,
      onEvents(batch, meta) {
        delivered.push({
          hostId: meta.hostId,
          seqs: batch.map((e) => e.streamSeq),
        });
      },
    });
    return React.createElement("div", null, `${hostId}:${hostStatus}`);
  }

  const root = createRoot(dom.container as unknown as Element);
  try {
    await act(async () => {
      root.render(
        React.createElement(Harness, { hostId: "host-a", hostStatus: "online" }),
      );
    });
    await flushMicrotasks();

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { hostId: "host-a", afterSeq: 0 });

    // Host A receives event 1 (buffered in 150ms coalescing timer) and starts poll 2
    hostAPoll1.resolve({
      ok: true,
      supported: true,
      data: { ok: true, events: [makeEvent(1)], latestStreamSeq: 1 },
    });
    await flushMicrotasks();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { hostId: "host-a", afterSeq: 1 });
    assert.equal(clock.pendingCount(), 1); // Host A coalescing timer armed

    // Switch to Host B BEFORE Host A's 150ms timer fires and WHILE Host A poll 2 is in-flight!
    await act(async () => {
      root.render(
        React.createElement(Harness, { hostId: "host-b", hostStatus: "online" }),
      );
    });
    await flushMicrotasks();

    // Host A's coalescing timer MUST be cancelled immediately on switch!
    assert.equal(clock.pendingCount(), 0);
    // Host B starts fresh at afterSeq: 0
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], { hostId: "host-b", afterSeq: 0 });

    // Late resolution of Host A's in-flight poll 2 must NOT leak into onEvents!
    hostAPoll2.resolve({
      ok: true,
      supported: true,
      data: { ok: true, events: [makeEvent(2)], latestStreamSeq: 2 },
    });
    await flushMicrotasks();
    clock.advance(200);
    assert.deepEqual(delivered, [], "late host-a events must never leak after switch");

    // Host B delivers event 10
    hostBPoll1.resolve({
      ok: true,
      supported: true,
      data: { ok: true, events: [makeEvent(10)], latestStreamSeq: 10 },
    });
    await flushMicrotasks();
    clock.advance(150);
    assert.deepEqual(delivered, [{ hostId: "host-b", seqs: [10] }]);

    // Host B goes offline -> pauses cleanly
    const callsBeforeOffline = calls.length;
    await act(async () => {
      root.render(
        React.createElement(Harness, { hostId: "host-b", hostStatus: "offline" }),
      );
    });
    await flushMicrotasks();
    assert.equal(calls.length, callsBeforeOffline);

    // Host B reconnects -> resets cursor back to afterSeq: 0 cleanly
    await act(async () => {
      root.render(
        React.createElement(Harness, { hostId: "host-b", hostStatus: "online" }),
      );
    });
    await flushMicrotasks();
    assert.equal(calls.length, callsBeforeOffline + 1);
    assert.deepEqual(calls[calls.length - 1], { hostId: "host-b", afterSeq: 0 });

    await act(async () => {
      root.unmount();
    });
    assert.equal(clock.pendingCount(), 0);
  } finally {
    dom.restore();
  }
});

// ---------------------------------------------------------------------------
// 2. M4-Desktop-Bridge v2 RPC forwarding, Electron actions & Mock Work tests
// ---------------------------------------------------------------------------

function createTestRpc(
  nodeId: string,
  fetchJsonImpl: (path: string, init?: RequestInit) => Promise<unknown> | unknown,
) {
  const handle: MetisNodeHandle = {
    nodeId,
    getState: (): NodeConnectionState => "connected",
    onStateChange: () => () => {},
    async invoke() {
      throw new Error("unexpected invoke");
    },
    openStream(): MetisRemoteStream<unknown, unknown> {
      throw new Error("unexpected stream");
    },
    onEvent() {
      return () => {};
    },
    onWaterfall() {
      return () => {};
    },
    async fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
      return (await fetchJsonImpl(path, init)) as T;
    },
    async fetchText() {
      return "";
    },
    async dispose() {},
  };

  const pool: NodeConnectionPoolLike = {
    async connectNode(_cfg: NodeConnectionConfig) {
      return handle;
    },
    getNode(id: string) {
      return id === nodeId ? handle : undefined;
    },
    async disconnectNode() {},
    async disposeAll() {},
  };

  const nodes: DesktopNodeItem[] = [
    {
      id: nodeId,
      name: nodeId,
      kind: "local-private",
      status: "online",
      tags: [],
      baseUrl: "http://127.0.0.1:4790",
      authenticatedUrl: "http://127.0.0.1:4790/?token=test",
    },
  ];

  const config: DesktopConfig = {
    version: 1,
    deviceId: "dev_test",
    deviceLabel: "Test",
    publicKeyPem: "PUB",
    privateKeyPem: "PRIV",
    directNodes: [],
    enableLocalPrivate: true,
  };

  return createNodeRpcAdapter({
    getNodes: () => nodes,
    getConfig: () => config,
    pool,
    exchangeCookie: async () => "dsh_sid=test",
  });
}

test("node-rpc-dispatch wires work:autopilotGet/Update, legacy 404 separation, and v2 fields on dispatch/action/edge/create/update", async () => {
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const rpc = createTestRpc("v2-node", (path, init) => {
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" && init.body
          ? (JSON.parse(init.body) as unknown)
          : undefined;
      requests.push({ method, path, body });

      if (path === "/api/metis/work/autopilot" && method === "GET") {
        return {
          ok: true,
          autopilot: {
            enabled: true,
            paused: false,
            pausedReason: null,
            pausedAt: null,
            activeAutoRuns: 1,
            maxAutoConcurrency: 2,
          },
        };
      }
      if (path === "/api/metis/work/autopilot" && method === "POST") {
        const b = body as { paused: boolean; reason?: string };
        return {
          ok: true,
          autopilot: {
            enabled: true,
            paused: b.paused,
            pausedReason: b.reason ?? null,
            pausedAt: b.paused ? "2026-12-27T01:00:00.000Z" : null,
            activeAutoRuns: 0,
            maxAutoConcurrency: 2,
          },
        };
      }
      if (path === "/api/metis/work/dispatch" && method === "POST") {
        return {
          ok: true,
          work: { id: "wrk_1", title: "T", status: "shaping" },
          run: { id: "run_1", workId: "wrk_1", status: "running", leaseId: "lse_1" },
          sessionId: "s-1",
          cwd: "/repo/.worktrees/wrk_1",
          lease: {
            id: "lse_1",
            mountId: "mnt_1",
            workId: "wrk_1",
            runId: "run_1",
            checkoutPath: "/repo/.worktrees/wrk_1",
            isolationKind: "git_worktree",
            access: "read_only",
            status: "active",
            baseRef: "main",
            refName: "work/wrk_1",
            metadata: {},
            createdAt: "2026-12-27T01:00:00.000Z",
            releasedAt: null,
          },
        };
      }
      if (path === "/api/metis/work/action" && method === "POST") {
        return {
          ok: true,
          action: (body as { action: string }).action,
          work: { id: "wrk_1", status: "ready" },
          card: { cardId: "crd_1", workId: "wrk_1" },
          unlockedWorks: [],
          eventSeq: 7,
        };
      }
      if (path === "/api/metis/work/edges" && method === "POST") {
        const b = body as { fromId: string; toId: string; kind: string; source?: string };
        return {
          ok: true,
          op: "add",
          edge: {
            fromId: b.fromId,
            toId: b.toId,
            kind: b.kind,
            reason: "",
            source: b.source,
            createdAt: "2026-12-27T01:00:00.000Z",
          },
        };
      }
      if (path === "/api/metis/work/items" && method === "POST") {
        return { ok: true, outcome: "created", work: { id: "wrk_new" } };
      }
      if (path === "/api/metis/work/item/update" && method === "POST") {
        return { ok: true, work: { id: "wrk_new" }, card: { cardId: "crd_new" } };
      }
      if (path.startsWith("/api/metis/work/artifact")) {
        return {
          ok: true,
          layer: "l3",
          artifact: { id: "art_media", kind: "media", mimeType: "image/png", encoding: "base64" },
          cas: {
            content: "AAAA",
            truncated: false,
            totalBytes: 3,
            contentHash: "h1",
            encoding: "base64",
            mimeType: "image/png",
          },
        };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

  // 1. Autopilot get & update
  const apGet = await rpc.call<{ supported?: boolean; autopilot: { paused: boolean } }>(
    "v2-node",
    "work:autopilotGet",
    {},
  );
  assert.equal(apGet.ok, true);
  if (apGet.ok) {
    assert.equal(apGet.data.supported, true);
    assert.equal(apGet.data.autopilot.paused, false);
  }

  const apUpdate = await rpc.call<{ autopilot: { paused: boolean; pausedReason: string } }>(
    "v2-node",
    "work:autopilotUpdate",
    { paused: true, reason: "manual review", actor: "human" },
  );
  assert.equal(apUpdate.ok, true);
  if (apUpdate.ok) {
    assert.equal(apUpdate.data.autopilot.paused, true);
    assert.equal(apUpdate.data.autopilot.pausedReason, "manual review");
  }

  // 2. Dispatch forwards isolation & planFirst and returns lease
  const disp = await rpc.call<{ lease?: { isolationKind: string } }>(
    "v2-node",
    "work:dispatch",
    {
      title: "Plan task",
      cwd: "/repo",
      isolation: "isolated",
      planFirst: true,
    },
  );
  assert.equal(disp.ok, true);
  if (disp.ok) assert.equal(disp.data.lease?.isolationKind, "git_worktree");
  const dispReq = requests.find((r) => r.path === "/api/metis/work/dispatch");
  assert.equal((dispReq?.body as { isolation?: string })?.isolation, "isolated");
  assert.equal((dispReq?.body as { planFirst?: boolean })?.planFirst, true);

  // 3. Action forwards blockerWorkId (override_block) and proposal (materialize_split)
  const actOverride = await rpc.call("v2-node", "work:action", {
    workId: "wrk_2",
    action: "override_block",
    blockerWorkId: "wrk_1",
  });
  assert.equal(actOverride.ok, true);
  const actSplit = await rpc.call("v2-node", "work:action", {
    workId: "wrk_2",
    action: "materialize_split",
    proposal: {
      parentId: "wrk_2",
      children: [{ tempId: "c1", title: "Subtask 1" }],
    },
  });
  assert.equal(actSplit.ok, true);
  const actionReqs = requests.filter((r) => r.path === "/api/metis/work/action");
  assert.equal((actionReqs[0]?.body as { blockerWorkId?: string })?.blockerWorkId, "wrk_1");
  assert.equal(
    (actionReqs[1]?.body as { proposal?: { parentId: string } })?.proposal?.parentId,
    "wrk_2",
  );

  // 4. Edge forwards source
  const edgeRes = await rpc.call<{ edge?: { source?: string } }>("v2-node", "work:edge", {
    op: "add",
    fromId: "wrk_1",
    toId: "wrk_2",
    kind: "blocks",
    source: "hotspot",
  });
  assert.equal(edgeRes.ok, true);
  if (edgeRes.ok) assert.equal(edgeRes.data.edge?.source, "hotspot");

  // 5. Create & update forward expectedOutputs & sizingTier
  await rpc.call("v2-node", "work:create", {
    title: "Epic",
    sizingTier: "milestone",
    expectedOutputs: [{ title: "ADR 0016", path: "docs/adr/0016.md" }],
  });
  await rpc.call("v2-node", "work:update", {
    workId: "wrk_new",
    sizingTier: "atomic",
    expectedOutputs: [{ title: "Unit tests" }],
  });
  const createReq = requests.find((r) => r.path === "/api/metis/work/items");
  const updateReq = requests.find((r) => r.path === "/api/metis/work/item/update");
  assert.equal((createReq?.body as { sizingTier?: string })?.sizingTier, "milestone");
  assert.equal((updateReq?.body as { sizingTier?: string })?.sizingTier, "atomic");

  // 6. Artifact read preserves base64 encoding & mimeType
  const artRes = await rpc.call<{ cas?: { encoding?: string; mimeType?: string } }>(
    "v2-node",
    "work:artifactRead",
    { artifactId: "art_media", layer: "l3" },
  );
  assert.equal(artRes.ok, true);
  if (artRes.ok) {
    assert.equal(artRes.data.cas?.encoding, "base64");
    assert.equal(artRes.data.cas?.mimeType, "image/png");
  }

  // 7. Legacy 404 (no ERR_NOT_FOUND) returns buildUnsupportedWorkAutopilot()
  const legacyRpc = createTestRpc("legacy-node", () => {
    throw new Error("HTTP 404: Not Found");
  });
  const legacyGet = await legacyRpc.call<{ supported?: boolean; autopilot: { enabled: boolean } }>(
    "legacy-node",
    "work:autopilotGet",
    {},
  );
  assert.equal(legacyGet.ok, true);
  if (legacyGet.ok) {
    assert.equal(legacyGet.data.supported, false);
    assert.equal(legacyGet.data.autopilot.enabled, false);
  }
  const legacyUpdate = await legacyRpc.call("legacy-node", "work:autopilotUpdate", {
    paused: true,
  });
  assert.equal(legacyUpdate.ok, false);
  if (!legacyUpdate.ok) assert.equal(legacyUpdate.code, "WORK_UNSUPPORTED");

  // Structured 404 ERR_NOT_FOUND must NOT be misclassified as unsupported
  const errNotFoundRpc = createTestRpc("err-node", () => {
    throw new Error('HTTP 404: {"ok":false,"code":"ERR_NOT_FOUND","error":"missing"}');
  });
  const errGet = await errNotFoundRpc.call("err-node", "work:autopilotGet", {});
  assert.equal(errGet.ok, false);
  if (!errGet.ok) assert.equal(errGet.code, "ERR_NOT_FOUND");
});

test("createElectronWorkActions exposes getWorkAutopilot & updateWorkAutopilot with legacy fallback", async () => {
  const state = buildFixtureSnapshot("normal");
  let emitCount = 0;
  const fakeApi: ElectronDesktopApi = {
    work: {
      async digest() {
        return { ok: false, error: "unused" };
      },
      async list() {
        return { ok: false, error: "unused" };
      },
      async get() {
        return { ok: false, error: "unused" };
      },
      async create() {
        return { ok: false, error: "unused" };
      },
      async update() {
        return { ok: false, error: "unused" };
      },
      async action() {
        return { ok: false, error: "unused" };
      },
      async graph() {
        return { ok: false, error: "unused" };
      },
      async edge() {
        return { ok: false, error: "unused" };
      },
      async artifactRead() {
        return { ok: false, error: "unused" };
      },
      async events() {
        return { ok: false, error: "unused" };
      },
      async ask() {
        return { ok: false, error: "unused" };
      },
      async askStatus() {
        return { ok: false, error: "unused" };
      },
      async askPromote() {
        return { ok: false, error: "unused" };
      },
      async hygiene() {
        return { ok: false, error: "unused" };
      },
      async mount() {
        return { ok: false, error: "unused" };
      },
      async recall() {
        return { ok: false, error: "unused" };
      },
      async autopilotGet(req) {
        if (req.nodeId === "nix-home") {
          return {
            ok: true,
            data: {
              ok: true,
              supported: false,
              reason: "NODE_WORK_UNSUPPORTED",
              autopilot: {
                enabled: false,
                paused: false,
                activeAutoRuns: 0,
                maxAutoConcurrency: 0,
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            supported: true,
            autopilot: {
              enabled: true,
              paused: false,
              activeAutoRuns: 2,
              maxAutoConcurrency: 3,
            },
          },
        };
      },
      async autopilotUpdate(req) {
        return {
          ok: true,
          data: {
            ok: true,
            autopilot: {
              enabled: true,
              paused: req.paused,
              pausedReason: req.reason ?? null,
              activeAutoRuns: 0,
              maxAutoConcurrency: 3,
            },
          },
        };
      },
    },
  };

  const actions = createElectronWorkActions(fakeApi, state, () => {
    emitCount += 1;
  });

  const legacyRes = await actions.getWorkAutopilot!("nix-home");
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.supported, false);

  const liveRes = await actions.getWorkAutopilot!("local");
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.supported, true);
  assert.equal(liveRes.data?.autopilot.activeAutoRuns, 2);

  const pauseRes = await actions.updateWorkAutopilot!("local", {
    paused: true,
    reason: "human pause",
  });
  assert.equal(pauseRes.ok, true);
  assert.equal(pauseRes.data?.autopilot.paused, true);
  assert.equal(state.workByNode?.local?.autopilot?.paused, true);
  assert.ok(emitCount >= 2);
});

test("mock-work v2 supports autopilot, VCS-agnostic dispatch lease preserving workspaceMountId, override_block/reawaken/materialize_split, and binary media artifacts", async () => {
  const state = buildFixtureSnapshot("normal");
  const mockWork = createMockWorkActions("normal", state, () => {});

  // 1. Autopilot get & update
  const ap0 = await mockWork.getWorkAutopilot!("local");
  assert.equal(ap0.ok, true);
  assert.equal(ap0.supported, true);
  assert.equal(ap0.data?.autopilot.paused, false);

  const ap1 = await mockWork.updateWorkAutopilot!("local", {
    paused: true,
    reason: "focus",
  });
  assert.equal(ap1.ok, true);
  assert.equal(ap1.data?.autopilot.paused, true);
  assert.equal(ap1.data?.autopilot.pausedReason, "focus");

  // 2. Detail includes leases, workspaceCapabilities, liveExecution, edge.source, artifactRefs.title & review/media artifacts
  const detail = await mockWork.getWorkDetail!("local", "wrk_review_ipc");
  assert.equal(detail.ok, true);
  assert.equal(detail.detail?.workspaceCapabilities?.driver, "git");
  assert.equal(detail.detail?.workspaceCapabilities?.supportsIsolatedCheckout, true);
  assert.equal(detail.detail?.work.liveExecution?.state, "awaiting_human");
  assert.ok(detail.detail?.edges.every((e) => typeof e.source === "string"));
  assert.ok(detail.detail?.card.l3.artifactRefs.every((r) => Boolean(r.title)));
  assert.ok(
    detail.detail?.artifacts.some(
      (a) => a.kind === "review" && a.originRoleId === "reviewer" && a.stage === "review",
    ),
  );
  const mediaArt = detail.detail?.artifacts.find((a) => a.kind === "media");
  assert.ok(mediaArt);
  const mediaRead = await mockWork.readWorkArtifact!("local", {
    artifactId: mediaArt.id,
    layer: "l3",
  });
  assert.equal(mediaRead.ok, true);
  assert.equal(mediaRead.data?.cas?.encoding, "base64");
  assert.equal(mediaRead.data?.cas?.mimeType, "image/png");

  // 3. dispatchWork with existing workId creates lease WITHOUT overwriting logical workspaceMountId
  const beforeMountId = detail.detail!.work.workspaceMountId;
  const disp = await mockWork.dispatchWork!("local", {
    workId: "wrk_review_ipc",
    title: detail.detail!.work.title,
    cwd: "/some/other/checkout",
    isolation: "isolated",
    planFirst: true,
  });
  assert.equal(disp.ok, true);
  assert.equal(disp.data?.work.workspaceMountId, beforeMountId);
  // Read-only planner NEVER spawns redundant isolated git worktrees
  assert.equal(disp.data?.lease?.isolationKind, "none");
  assert.equal(disp.data?.lease?.access, "read_only");
  assert.equal(disp.data?.work.status, "shaping");

  // Explicit orchestrator handoff with isolation='isolated' creates git_worktree lease without overwriting workspaceMountId
  const dispHandoff = await mockWork.dispatchWork!("local", {
    workId: "wrk_review_ipc",
    title: detail.detail!.work.title,
    roleId: "orchestrator",
    isolation: "isolated",
  });
  assert.equal(dispHandoff.ok, true);
  assert.equal(dispHandoff.data?.work.workspaceMountId, beforeMountId);
  assert.equal(dispHandoff.data?.lease?.isolationKind, "git_worktree");
  assert.equal(dispHandoff.data?.lease?.access, "read_write");
  assert.equal(dispHandoff.data?.work.status, "active");

  // 4. reawaken (done -> ready)
  const reawaken = await mockWork.performWorkAction!("local", {
    workId: "wrk_bridge_core",
    action: "reawaken",
  });
  assert.equal(reawaken.ok, true);
  assert.equal(reawaken.result?.work.status, "ready");

  // 5. materialize_split + override_block unlocking blocked -> ready
  const split = await mockWork.performWorkAction!("local", {
    workId: "wrk_bridge_desktop",
    action: "materialize_split",
    proposal: {
      parentId: "wrk_bridge_desktop",
      children: [
        { tempId: "a", title: "Step A", skipShaping: true },
        { tempId: "b", title: "Step B", dependsOn: ["a"], skipShaping: true },
      ],
    },
  });
  assert.equal(split.ok, true);
  assert.equal(split.result?.work.sizingTier, "milestone");

  const listed = await mockWork.listWorks!("local");
  const stepA = listed.works?.find((w) => w.title === "Step A");
  const stepB = listed.works?.find((w) => w.title === "Step B");
  assert.equal(stepA?.status, "ready");
  assert.equal(stepB?.status, "blocked");

  const override = await mockWork.performWorkAction!("local", {
    workId: stepB!.id,
    action: "override_block",
    blockerWorkId: stepA!.id,
  });
  assert.equal(override.ok, true);
  assert.equal(override.result?.work.status, "ready");
  assert.ok(override.result?.unlockedWorks.some((w) => w.id === stepB!.id));

  // 6. P2-12: mock triageWork supports accept_merge, accept_conflict & dismiss and clears intakeTriage
  const createdForTriage = await mockWork.createWork!("local", {
    title: "重复分拣测试项",
    projectKey: "metis",
    skipDedup: true,
  });
  assert.equal(createdForTriage.ok, true);
  const triageWorkId = createdForTriage.result!.work.id;
  await mockWork.updateWork!("local", {
    workId: triageWorkId,
    traits: {
      intakeTriage: {
        state: "suggested_merge",
        candidateWorkId: "wrk_review_ipc",
        summary: "测试合并",
      },
    },
  });
  const dismissed = await mockWork.triageWork!("local", {
    workId: triageWorkId,
    action: "dismiss",
  });
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.data?.work.traits.intakeTriage, undefined);

  const conflictRes = await mockWork.triageWork!("local", {
    workId: triageWorkId,
    action: "accept_conflict",
    targetWorkId: "wrk_review_ipc",
  });
  assert.equal(conflictRes.ok, true);
  assert.equal(conflictRes.data?.edge?.kind, "contradicts");

  const mergedRes = await mockWork.triageWork!("local", {
    workId: triageWorkId,
    action: "accept_merge",
    targetWorkId: "wrk_review_ipc",
  });
  assert.equal(mergedRes.ok, true);
  assert.equal(mergedRes.data?.work.status, "superseded");
  assert.equal(mergedRes.data?.edge?.kind, "supersedes");
});

test("P1-6: node-rpc-dispatch deduplicates in-flight work:stream long-poll per nodeId by aborting superseded request", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const poll1Deferred = createDeferred<unknown>();
  let callCount = 0;

  const rpc = createTestRpc("dedup-node", (path, init) => {
    if (path.startsWith("/api/metis/work/stream")) {
      callCount += 1;
      const sig = init?.signal ?? undefined;
      signals.push(sig);
      if (callCount === 1) {
        return new Promise((resolve, reject) => {
          sig?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
          void poll1Deferred.promise.then(resolve, reject);
        });
      }
      return {
        ok: true,
        events: [makeEvent(7)],
        latestStreamSeq: 7,
      };
    }
    throw new Error(`unexpected path: ${path}`);
  });

  const p1 = rpc.call("dedup-node", "work:stream", { afterSeq: 0, waitMs: 25_000 });
  await flushMicrotasks();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, false);

  // Starting a second work:stream poll on the same nodeId MUST abort the first one!
  const p2 = rpc.call("dedup-node", "work:stream", { afterSeq: 0, waitMs: 25_000 });
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(signals.length, 2);
  assert.equal(signals[0]?.aborted, true, "superseded long-poll must be aborted");
  assert.equal(signals[1]?.aborted, false);
  assert.equal(res1.ok, true, "aborted superseded poll resolves cleanly without noisy error");
  assert.equal(res2.ok, true);
  assert.equal(
    (res2.data as WorkStreamResponse | undefined)?.latestStreamSeq,
    7,
  );
});
