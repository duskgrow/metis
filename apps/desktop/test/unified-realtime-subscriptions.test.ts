import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type { MetisNodeHandle, MetisRemoteStream } from "@metis/dsh-adapter";
import type {
  HostSessionSummary,
  WorkId,
  WorkRecordDto,
  WorkStreamEventDto,
  WorkStreamResponse,
} from "@metis/protocol";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type { DesktopSnapshot } from "../renderer/bridge/types.ts";
import { NodeStreamManager } from "../dist/node-rpc-streams.js";
import {
  abortSessionCatalogPoll,
  dispatchNodeRpc,
} from "../dist/node-rpc-dispatch.js";
import { NodeWaterfallRegistry } from "../dist/node-rpc-waterfall.js";
import type { StreamEvent } from "../dist/ipc-contract.js";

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
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 1_500,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate()) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.equal(
    await predicate(),
    true,
    "condition did not become true within timeout",
  );
}

function makeWorkRecord(
  id: string,
  status: WorkRecordDto["status"],
  revision: number,
  title = "Unified realtime subscription work",
): WorkRecordDto {
  return {
    id: id as WorkId,
    title,
    summary: `status=${status}`,
    livingSpec: "spec",
    status,
    cadence: "once",
    autonomy: "observe",
    projectKey: "metis",
    acceptance: ["verify"],
    expectedOutputs: [],
    sizingTier: "atomic",
    priorityScore: 50,
    revision,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:01:00.000Z",
  };
}

function makeHostSessionSummary(
  sessionId: string,
  patch: Partial<HostSessionSummary> = {},
): HostSessionSummary {
  return {
    sessionId,
    engineId: "acp:agy",
    protocol: "acp",
    cwd: "/repo/metis",
    title: `Session ${sessionId}`,
    state: "idle",
    archived: false,
    capabilities: {
      supportsQueue: false,
      supportsSteer: false,
      supportsFork: false,
      supportsDelete: false,
      supportsResume: false,
      supportsQuestions: false,
      supportsPermissionModes: false,
      supportsTurnDiff: false,
      supportsSubagentCancel: false,
      supportsCompact: false,
    },
    ...patch,
  };
}

function createFakeClosableStream<T>() {
  const queue: T[] = [];
  let waiting: ((result: IteratorResult<T>) => void) | null = null;
  let closed = false;
  let disposed = false;

  const stream: MetisRemoteStream<unknown, T> = {
    send() {},
    close() {
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w({ value: undefined as unknown as T, done: true });
      }
    },
    dispose() {
      disposed = true;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w({ value: undefined as unknown as T, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<T>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (closed) {
            return Promise.resolve({
              value: undefined as unknown as T,
              done: true,
            });
          }
          return new Promise<IteratorResult<T>>((resolve) => {
            waiting = resolve;
          });
        },
      };
    },
  };

  return {
    stream,
    push(frame: T) {
      if (closed) return;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w({ value: frame, done: false });
      } else {
        queue.push(frame);
      }
    },
    endCleanly() {
      stream.close();
    },
    isDisposed: () => disposed,
  };
}

test("1. Focused idle ACP session receives asynchronous external/system wakeup in-place and releases polling on switch", async () => {
  const sidA = "acp-agy-idle-focus";
  const sidB = "acp-agy-other";
  const waitMsLog: Array<{ sessionId: string; waitMs?: number; sinceSeq?: number }> = [];
  let hangGate = createDeferred<void>();
  let holdResidentPoll = false;
  let wakeupDelivered = false;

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
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            makeHostSessionSummary(sidA, { state: "idle" }),
            makeHostSessionSummary(sidB, { state: "idle" }),
          ],
        },
      }),
      sessionEvents: async (req: {
        sessionId: string;
        sinceSeq?: number;
        waitMs?: number;
      }) => {
        waitMsLog.push({
          sessionId: req.sessionId,
          waitMs: req.waitMs,
          sinceSeq: req.sinceSeq,
        });
        if (req.sessionId === sidA && (req.waitMs ?? 0) > 0) {
          if (!wakeupDelivered) {
            holdResidentPoll = true;
            await hangGate.promise;
            wakeupDelivered = true;
            return {
              ok: true,
              data: {
                sessionId: sidA,
                protocol: "acp",
                lastSeq: 3,
                hasMore: false,
                state: "idle",
                events: [
                  {
                    seq: 2,
                    sessionId: sidA,
                    protocol: "acp",
                    timestampMs: 2_000,
                    kind: "assistant_delta",
                    text: "External reactor wakeup reply!",
                  },
                  {
                    seq: 3,
                    sessionId: sidA,
                    protocol: "acp",
                    timestampMs: 2_010,
                    kind: "turn_complete",
                    stopReason: "end_turn",
                  },
                ],
              },
            };
          }
          // Subsequent idle long-poll hangs until released
          await new Promise<void>(() => {});
        }
        return {
          ok: true,
          data: {
            sessionId: req.sessionId,
            protocol: "acp",
            lastSeq: req.sessionId === sidA ? 1 : 0,
            hasMore: false,
            state: "idle",
            events:
              req.sessionId === sidA && (req.sinceSeq ?? 0) === 0
                ? [
                    {
                      seq: 1,
                      sessionId: sidA,
                      protocol: "acp",
                      timestampMs: 1_000,
                      kind: "user_message",
                      text: "Initial user message",
                    },
                  ]
                : [],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    longPollWaitMs: 20_000,
    idleWatchFollowupDelayMs: 5,
    idleWatchMinIntervalMs: 10,
    isDocumentHidden: () => false,
    prefetch: { enabled: false },
  });

  try {
    await bridge.refreshLiveState();
    await bridge.selectSession(sidA);

    // Wait for resident waitMs=20_000 long-poll to attach automatically on idle focused session
    await waitUntil(() => holdResidentPoll);
    assert.ok(
      waitMsLog.some((e) => e.sessionId === sidA && e.waitMs === 20_000),
      "idle focused ACP session must automatically enter waitMs=20_000 resident long-polling",
    );

    // Trigger asynchronous server wakeup without switching sessions
    hangGate.resolve();
    await waitUntil(async () => {
      const snap = await bridge.getSnapshot();
      return Boolean(
        snap.messagesBySession[sidA]?.some(
          (m) =>
            m.role === "assistant" &&
            m.content.includes("External reactor wakeup reply!"),
        ),
      );
    });

    // Switch to sidB -> sidA immediately releases focus and stops polling
    const countBeforeSwitch = waitMsLog.filter((e) => e.sessionId === sidA).length;
    await bridge.selectSession(sidB);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      waitMsLog.filter((e) => e.sessionId === sidA).length,
      countBeforeSwitch,
      "switching away from idle focused ACP session must stop its resident polling",
    );
  } finally {
    bridge.dispose?.();
  }
});

test("2. Resident Bridge Work stream hot-patches workByNode at 0ms while in session canvas (WorkLedgerView unmounted) and triggers authoritative sync", async () => {
  const workId = "wrk_live_session_1";
  let currentWork = makeWorkRecord(workId, "shaping", 1);
  let digestCalls = 0;
  let bridgeCalls = 0;
  let streamCallCount = 0;
  const pushWorkBatch = createDeferred<WorkStreamResponse>();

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
    workspaces: { list: async () => ({ ok: true, data: { items: [] } }) },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async () => ({ ok: true, data: { sessions: [] } }),
    },
    work: {
      digest: async () => {
        digestCalls += 1;
        return {
          ok: true,
          data: {
            conflictCards: [],
            pendingReviewCards: [],
            readyFrontier: [],
          },
        };
      },
      list: async () => ({
        ok: true,
        data: { works: [currentWork], cardsByWorkId: {}, total: 1 },
      }),
      bridge: async () => {
        bridgeCalls += 1;
        return {
          ok: true,
          data: {
            connectedClusters: [],
            standaloneWorks: [],
            pendingInteractions: [],
            sessionBindings: {},
            coordinatorSessions: {},
            installedPacks: [],
            feed: [],
          },
        };
      },
      stream: async () => {
        streamCallCount += 1;
        if (streamCallCount === 1) {
          return { ok: true, data: await pushWorkBatch.promise };
        }
        // Subsequent long-poll hangs until bridge disposes
        await new Promise<void>(() => {});
        return {
          ok: true,
          data: { ok: true, events: [], latestStreamSeq: 2 },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const observedSnapshots: DesktopSnapshot[] = [];
  const bridge = createElectronBridge(api, {
    workStreamCoalesceMs: 0,
    workStreamWaitMs: 25_000,
    isDocumentHidden: () => false,
    prefetch: { enabled: false },
  });
  bridge.subscribe((snap) => observedSnapshots.push(snap));

  try {
    await bridge.refreshLiveState();
    await waitUntil(() => streamCallCount >= 1);

    // Cold-ledger invariant: before any Work stream event arrives, digest must NOT be eagerly fetched!
    assert.equal(digestCalls, 0, "cold ledger must not eagerly fetch digest before any Work event");
    assert.equal(bridgeCalls, 0);

    // Agent emits work_signal pushing work shaping -> review while user stays on session canvas
    currentWork = makeWorkRecord(workId, "review", 4);
    const ev: WorkStreamEventDto = {
      streamSeq: 2,
      kind: "work_upserted",
      ts: "2026-12-28T00:05:00.000Z",
      workId: workId as WorkId,
      work: currentWork,
    };
    pushWorkBatch.resolve({
      ok: true,
      events: [ev],
      latestStreamSeq: 2,
    });

    await waitUntil(() => {
      const latest = observedSnapshots.at(-1);
      return (
        (latest?.workByNode?.["local"]?.streamRevision ?? 0) >= 1 &&
        latest?.workByNode?.["local"]?.works?.some(
          (w) => w.id === workId && w.status === "review" && w.revision === 4,
        ) === true
      );
    });

    const snap = await bridge.getSnapshot();
    assert.equal(snap.workByNode?.["local"]?.streamRevision, 1);
    assert.equal(snap.workByNode?.["local"]?.lastStreamSeq, 2);
    assert.deepEqual(snap.workByNode?.["local"]?.lastTouchedWorkIds, [workId]);
    // Authoritative digest + bridge refresh also triggered automatically
    await waitUntil(() => digestCalls >= 1 && bridgeCalls >= 1);
  } finally {
    bridge.dispose?.();
  }
});

test("3. Background ACP session catalog stream updates sidebar statuses/unread badges without switching sessions and skips legacy hosts without catalogSeq", async () => {
  const bgSessionId = "acp-agy-bg-task";
  const newSessionId = "acp-agy-remote-spawned";
  let catalogPollGate = createDeferred<{
    sessions: HostSessionSummary[];
    catalogSeq: number;
    changed: boolean;
  }>();
  const catalogReqs: Array<{ afterCatalogSeq?: number; waitMs?: number }> = [];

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
            { id: "legacy", name: "旧节点", kind: "direct", status: "online" },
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
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async (req: {
        nodeId: string;
        afterCatalogSeq?: number;
        waitMs?: number;
      }) => {
        if (req.nodeId === "legacy") {
          catalogReqs.push({ afterCatalogSeq: req.afterCatalogSeq, waitMs: req.waitMs });
          // Legacy host omits catalogSeq -> MUST make ZERO catalog long-poll requests!
          return {
            ok: true,
            data: {
              sessions: [makeHostSessionSummary("legacy-s1")],
            },
          };
        }
        if (req.afterCatalogSeq === undefined) {
          return {
            ok: true,
            data: {
              sessions: [
                makeHostSessionSummary("acp-agy-focused", { state: "idle" }),
                makeHostSessionSummary(bgSessionId, { state: "running" }),
              ],
              catalogSeq: 10,
            },
          };
        }
        catalogReqs.push({ afterCatalogSeq: req.afterCatalogSeq, waitMs: req.waitMs });
        if (req.afterCatalogSeq === 10) {
          return { ok: true, data: await catalogPollGate.promise };
        }
        // Hang subsequent catalog long-poll
        await new Promise<void>(() => {});
        return { ok: true, data: { sessions: [], catalogSeq: req.afterCatalogSeq } };
      },
      sessionEvents: async (req: { sessionId: string }) => ({
        ok: true,
        data: {
          sessionId: req.sessionId,
          protocol: "acp",
          events: [],
          lastSeq: 0,
          hasMore: false,
          state: "idle",
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    catalogStreamWaitMs: 25_000,
    idleWatchFollowupDelayMs: 500,
    isDocumentHidden: () => false,
    prefetch: { enabled: false },
  });

  try {
    await bridge.refreshLiveState();
    await bridge.selectSession("acp-agy-focused");

    await waitUntil(() =>
      catalogReqs.some((r) => r.afterCatalogSeq === 10 && r.waitMs === 25_000),
    );
    // Legacy node had 1 Tier-1 listSessions call (no afterCatalogSeq) and 0 catalog long-polls
    assert.equal(
      catalogReqs.filter((r) => r.afterCatalogSeq === undefined).length,
      1,
    );

    // Background ACP session settles running -> idle and a new remote session spawns
    catalogPollGate.resolve({
      sessions: [
        makeHostSessionSummary("acp-agy-focused", { state: "idle" }),
        makeHostSessionSummary(bgSessionId, { state: "idle" }),
        makeHostSessionSummary(newSessionId, { state: "approval" }),
      ],
      catalogSeq: 11,
      changed: true,
    });

    await waitUntil(async () => {
      const s = await bridge.getSnapshot();
      const bg = s.sessions.find((x) => x.id === bgSessionId);
      const spawned = s.sessions.find((x) => x.id === newSessionId);
      return Boolean(
        bg?.status === "idle" &&
          bg.unread === true &&
          spawned?.status === "approval",
      );
    });

    const snap = await bridge.getSnapshot();
    const bg = snap.sessions.find((s) => s.id === bgSessionId);
    const spawned = snap.sessions.find((s) => s.id === newSessionId);
    assert.equal(bg?.status, "idle");
    assert.equal(bg?.unread, true, "background ACP running -> idle transition must set unread badge");
    assert.equal(spawned?.status, "approval");
  } finally {
    bridge.dispose?.();
  }
});

test("4. DSH NodeStreamManager.pumpSessionFollow auto-recovers on unexpected clean EOF while connected", async () => {
  const streams: Array<ReturnType<typeof createFakeClosableStream<Record<string, unknown>>>> = [];
  const emitted: StreamEvent[] = [];
  let scheduledCallbacks: Array<() => void> = [];

  const mockHandle = {
    nodeId: "local",
    getState: () => "connected",
    openStream(service: string, method: string) {
      if (service === "session" && method === "follow") {
        const created = createFakeClosableStream<Record<string, unknown>>();
        streams.push(created);
        return created.stream;
      }
      if (service === "session" && method === "followProjections") {
        return createFakeClosableStream<Record<string, unknown>>().stream;
      }
      throw new Error(`unexpected stream ${service}.${method}`);
    },
  } as unknown as MetisNodeHandle;

  const manager = new NodeStreamManager(
    "local",
    (ev) => emitted.push(ev),
    () => 1_000,
    {
      restoreRetryDelaysMs: [100],
      schedule(cb) {
        scheduledCallbacks.push(cb);
        return scheduledCallbacks.length;
      },
      cancel() {},
      random: () => 0.5,
    },
  );

  try {
    manager.followSession(mockHandle, "dsh-sess-1");
    assert.equal(streams.length, 1);

    // Push initial event then abruptly close passive stream cleanly (EOF, no error thrown)
    streams[0]!.push({ type: "event", event: { seq: 1, type: "turn/start" } });
    streams[0]!.endCleanly();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(
      scheduledCallbacks.length,
      1,
      "clean EOF while still following and connected must schedule restore retry",
    );

    // Run scheduled restore callback -> opens fresh stream #2 and forwards subsequent events
    const retryFn = scheduledCallbacks.shift()!;
    retryFn();
    assert.equal(streams.length, 2);

    streams[1]!.push({ type: "event", event: { seq: 2, type: "assistant/message" } });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(
      emitted.filter((e) => e.type === "session.event").length,
      2,
      "restored follow stream must continue delivering live frames",
    );

    // Explicit unfollow + EOF must NOT schedule any retry
    manager.unfollowSession("dsh-sess-1");
    streams[1]!.endCleanly();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(scheduledCallbacks.length, 0);
  } finally {
    manager.dispose();
  }
});

test("5. Document visibility hidden pauses pure-idle long-polls and visible resumes immediately with catch-up", async () => {
  const listeners = new Map<string, Set<() => void>>();
  let visibilityState: "visible" | "hidden" = "visible";
  const prevDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };

  const emitVisibility = (next: "visible" | "hidden") => {
    visibilityState = next;
    for (const fn of listeners.get("visibilitychange") ?? []) fn();
  };

  let workStreamCalls = 0;
  let workStreamGates: Array<ReturnType<typeof createDeferred<WorkStreamResponse>>> = [];
  let acpEventCalls = 0;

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
    workspaces: { list: async () => ({ ok: true, data: { items: [] } }) },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [makeHostSessionSummary("acp-agy-vis", { state: "idle" })],
        },
      }),
      sessionEvents: async () => {
        acpEventCalls += 1;
        return {
          ok: true,
          data: {
            sessionId: "acp-agy-vis",
            protocol: "acp",
            events: [],
            lastSeq: 0,
            hasMore: false,
            state: "idle",
          },
        };
      },
    },
    work: {
      stream: async () => {
        workStreamCalls += 1;
        const gate = createDeferred<WorkStreamResponse>();
        workStreamGates.push(gate);
        return { ok: true, data: await gate.promise };
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    longPollWaitMs: 20_000,
    idleWatchFollowupDelayMs: 10,
    idleWatchMinIntervalMs: 20,
    workStreamCoalesceMs: 0,
    prefetch: { enabled: false },
  });

  try {
    await bridge.refreshLiveState();
    await bridge.selectSession("acp-agy-vis");
    await waitUntil(() => workStreamCalls === 1 && acpEventCalls >= 2);

    // Hide window -> pure-idle ACP watch + Work stream pause (no new polls while hidden)
    emitVisibility("hidden");
    const acpCountWhileHidden = acpEventCalls;
    const workCountWhileHidden = workStreamCalls;
    // Resolve stale in-flight work stream while hidden -> must NOT trigger a new poll
    workStreamGates[0]?.resolve({ ok: true, events: [], latestStreamSeq: 0 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      acpEventCalls,
      acpCountWhileHidden,
      "pure-idle ACP session watch must pause while window is hidden",
    );
    assert.equal(
      workStreamCalls,
      workCountWhileHidden,
      "Work stream must pause while window is hidden",
    );

    // Return window to visible -> immediate 0ms catch-up polls resume for BOTH!
    emitVisibility("visible");
    await waitUntil(
      () => acpEventCalls > acpCountWhileHidden && workStreamCalls > workCountWhileHidden,
    );
  } finally {
    bridge.dispose?.();
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }
});

test("6. Main-process runtime:sessions forwards afterCatalogSeq/waitMs, aborts only catalog long-polls on disconnect, and never cancels regular Tier-1 fetches", async () => {
  const fetchCalls: Array<{ path: string; signal?: AbortSignal | null }> = [];
  let longPollAborted = false;
  const longPollStarted = createDeferred<void>();

  const mockHandle = {
    nodeId: "node-cat-1",
    getState: () => "connected",
    async fetchJson(path: string, init?: RequestInit) {
      fetchCalls.push({ path, signal: init?.signal });
      if (path.includes("waitMs=")) {
        longPollStarted.resolve();
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              longPollAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      return {
        sessions: [makeHostSessionSummary("s-tier1")],
        catalogSeq: 7,
      };
    },
  } as unknown as MetisNodeHandle;

  const streams = new NodeStreamManager("node-cat-1", () => {}, () => 1_000);
  const waterfalls = new NodeWaterfallRegistry("node-cat-1", () => {}, () => 1_000);
  let seq = 0;
  const ctx = {
    handle: mockHandle,
    streams,
    waterfalls,
    nextId: () => `id-${++seq}`,
  };

  try {
    // Start a hanging catalog long-poll
    const longPollPromise = dispatchNodeRpc(ctx, "runtime:sessions", {
      nodeId: "node-cat-1",
      afterCatalogSeq: 7,
      waitMs: 25_000,
    });
    await longPollStarted.promise;

    // Concurrent regular Tier-1 runtime:sessions (no waitMs) MUST NOT abort the hanging long-poll
    const tier1Res = await dispatchNodeRpc(ctx, "runtime:sessions", {
      nodeId: "node-cat-1",
    });
    assert.equal(tier1Res.ok, true);
    assert.equal(longPollAborted, false);
    assert.equal(
      (tier1Res.data as { catalogSeq?: number } | undefined)?.catalogSeq,
      7,
    );

    // Explicit abortSessionCatalogPoll (called by detachEntry on disconnect) cleanly aborts with graceful empty response
    abortSessionCatalogPoll("node-cat-1");
    const abortedRes = await longPollPromise;
    assert.equal(longPollAborted, true);
    assert.equal(abortedRes.ok, true);
    assert.deepEqual(abortedRes.data, {
      sessions: [],
      catalogSeq: 7,
      changed: false,
    });
    assert.equal(
      fetchCalls[0]?.path,
      "/api/metis/sessions?afterCatalogSeq=7&waitMs=25000",
    );
    assert.equal(fetchCalls[1]?.path, "/api/metis/sessions");
    assert.equal(fetchCalls[1]?.signal, undefined);
  } finally {
    streams.dispose();
    waterfalls.dispose();
  }
});

test("7. Catalog long-poll started before an overlapping Tier-1 refresh still applies strictly newer catalogSeq pushes", async () => {
  const catalogPollGate = createDeferred<{
    sessions: HostSessionSummary[];
    catalogSeq: number;
    changed: boolean;
  }>();
  let tier1Calls = 0;
  let longPollCalls = 0;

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
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async (req: {
        nodeId: string;
        afterCatalogSeq?: number;
        waitMs?: number;
      }) => {
        if (req.afterCatalogSeq === undefined) {
          tier1Calls += 1;
          return {
            ok: true,
            data: {
              sessions: [makeHostSessionSummary("acp-agy-s1", { state: "running" })],
              catalogSeq: 10,
            },
          };
        }
        longPollCalls += 1;
        if (longPollCalls === 1) {
          return { ok: true, data: await catalogPollGate.promise };
        }
        await new Promise<void>(() => {});
        return { ok: true, data: { sessions: [], catalogSeq: req.afterCatalogSeq } };
      },
      sessionEvents: async (req: { sessionId: string }) => ({
        ok: true,
        data: {
          sessionId: req.sessionId,
          protocol: "acp",
          events: [],
          lastSeq: 0,
          hasMore: false,
          state: "idle",
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    catalogStreamWaitMs: 25_000,
    isDocumentHidden: () => false,
    prefetch: { enabled: false },
  });

  try {
    await bridge.refreshLiveState();
    await waitUntil(() => longPollCalls === 1);

    // Overlapping Tier-1 refresh completes with same catalogSeq=10 while long-poll #1 is still hanging
    await bridge.refreshLiveState();
    assert.ok(tier1Calls >= 2);

    // Hanging long-poll #1 wakes up AFTER Tier-1 #2 with strictly newer catalogSeq=11
    catalogPollGate.resolve({
      sessions: [
        makeHostSessionSummary("acp-agy-s1", { state: "idle", title: "Completed via push" }),
      ],
      catalogSeq: 11,
      changed: true,
    });

    await waitUntil(async () => {
      const snap = await bridge.getSnapshot();
      const s1 = snap.sessions.find((s) => s.id === "acp-agy-s1");
      return s1?.status === "idle" && s1.title === "Completed via push";
    });
  } finally {
    bridge.dispose?.();
  }
});

test("8. Cold hydration (sinceSeq=0) of a historical idle ACP session with completed subagents does not falsely arm child wakeup grace polling", async () => {
  const sessionId = "acp-agy-hist-idle";
  let clock = 10_000;
  let eventCalls = 0;

  const state: DesktopSnapshot = {
    hosts: [
      {
        id: "local",
        name: "本机",
        kind: "local-private",
        status: "online",
        projects: [],
      },
    ],
    sessions: [
      {
        id: sessionId,
        hostId: "local",
        projectId: "p1",
        projectName: "metis",
        cwd: "/repo/metis",
        title: "Yesterday session",
        status: "idle",
        engine: "acp:agy",
        updatedAt: "1d",
        telemetry: { contextUsed: 0, contextTotal: 200_000, mcpConnected: 0 },
      },
    ],
    activeSessionId: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    mcpServersByNode: {},
    modelsByNode: {},
  } as unknown as DesktopSnapshot;

  const api = {
    runtime: {
      sessionEvents: async () => {
        eventCalls += 1;
        return {
          ok: true,
          data: {
            sessionId,
            protocol: "acp",
            events: [
              {
                seq: 1,
                ts: 1_000,
                kind: "subagent",
                subagentId: "old-child-1",
                state: "completed",
                title: "Historical worker",
              },
              {
                seq: 2,
                ts: 2_000,
                kind: "assistant_message",
                text: "All done yesterday.",
              },
              {
                seq: 3,
                ts: 2_001,
                kind: "turn_complete",
              },
            ],
            lastSeq: 3,
            hasMore: false,
            state: "idle",
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    now: () => clock,
    isDocumentHidden: () => false,
    childWakeupGraceMs: 5_000,
  });

  try {
    await poller.pollOnce("local", sessionId);
    assert.equal(eventCalls, 1);
    assert.equal(
      poller.isPolling(sessionId),
      false,
      "cold history load of completed session with old subagent must not enter grace polling",
    );
  } finally {
    poller.dispose();
  }
});

test("9. Stale hydrateNodeTier1 (delayed models:list) never overwrites newer catalog push or regresses catalogSeq, while post-restart Tier-1 still re-anchors", async () => {
  const catalogPoll1Gate = createDeferred<{
    sessions: HostSessionSummary[];
    catalogSeq: number;
    changed: boolean;
  }>();
  let slowModelsGate: ReturnType<typeof createDeferred<void>> | null = null;
  let tier1SessionsCount = 0;
  const catalogAfterSeqs: number[] = [];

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
    models: {
      list: async () => {
        if (slowModelsGate) {
          await slowModelsGate.promise;
        }
        return { ok: true, data: { groups: [] } };
      },
    },
    runtime: {
      sessions: async (req: {
        nodeId: string;
        afterCatalogSeq?: number;
        waitMs?: number;
      }) => {
        if (req.afterCatalogSeq === undefined) {
          tier1SessionsCount += 1;
          if (tier1SessionsCount <= 2) {
            return {
              ok: true,
              data: {
                sessions: [
                  makeHostSessionSummary("acp-agy-s1", {
                    state: "running",
                    title: "Stale Tier-1 v10",
                  }),
                ],
                catalogSeq: 10,
              },
            };
          }
          // Tier-1 #3 simulates server process restart resetting catalogSeq from 11 -> 1
          return {
            ok: true,
            data: {
              sessions: [
                makeHostSessionSummary("acp-agy-s1", {
                  state: "idle",
                  title: "Post-Restart v1",
                }),
              ],
              catalogSeq: 1,
            },
          };
        }
        catalogAfterSeqs.push(req.afterCatalogSeq);
        if (catalogAfterSeqs.length === 1) {
          return { ok: true, data: await catalogPoll1Gate.promise };
        }
        await new Promise<void>(() => {});
        return { ok: true, data: { sessions: [], catalogSeq: req.afterCatalogSeq, changed: false } };
      },
      sessionEvents: async (req: { sessionId: string }) => ({
        ok: true,
        data: {
          sessionId: req.sessionId,
          protocol: "acp",
          events: [],
          lastSeq: 0,
          hasMore: false,
          state: "idle",
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    catalogStreamWaitMs: 25_000,
    isDocumentHidden: () => false,
    prefetch: { enabled: false },
  });

  try {
    // Boot Tier-1 #1 establishes catalogSeq=10 and launches hanging catalog long-poll #1 (afterCatalogSeq=10)
    await bridge.refreshLiveState();
    await waitUntil(() => catalogAfterSeqs.length === 1 && catalogAfterSeqs[0] === 10);

    // Start overlapping Tier-1 #2 whose runtime:sessions returns stale seq=10, but models:list stays pending
    slowModelsGate = createDeferred<void>();
    const overlappingTier1Promise = bridge.refreshLiveState();
    await waitUntil(() => tier1SessionsCount === 2);

    // While Tier-1 #2 is still waiting on models:list, hanging catalog poll #1 wakes with NEWER seq=11!
    catalogPoll1Gate.resolve({
      sessions: [
        makeHostSessionSummary("acp-agy-s1", {
          state: "idle",
          title: "Fresh Push v11",
        }),
      ],
      catalogSeq: 11,
      changed: true,
    });
    await waitUntil(async () => {
      const snap = await bridge.getSnapshot();
      return snap.sessions.find((s) => s.id === "acp-agy-s1")?.title === "Fresh Push v11";
    });
    await waitUntil(() => catalogAfterSeqs.length === 2 && catalogAfterSeqs[1] === 11);

    // Now release Tier-1 #2's slow models:list -> stale seq=10 MUST NOT overwrite Fresh Push v11 or regress cursor!
    slowModelsGate.resolve();
    slowModelsGate = null;
    await overlappingTier1Promise;

    const afterOverlap = await bridge.getSnapshot();
    const s1 = afterOverlap.sessions.find((s) => s.id === "acp-agy-s1");
    assert.equal(s1?.title, "Fresh Push v11");
    assert.equal(s1?.status, "idle");

    // Fresh Tier-1 #3 started AFTER seq=11 applied (simulating server restart seq 11 -> 1) MUST re-anchor!
    await bridge.refreshLiveState();
    const afterRestart = await bridge.getSnapshot();
    assert.equal(
      afterRestart.sessions.find((s) => s.id === "acp-agy-s1")?.title,
      "Post-Restart v1",
    );
  } finally {
    bridge.dispose?.();
  }
});

test("10. Bridge reports isWorkStreamSupervised synchronously before first Work snapshot write and stops retrying unsupported Work hosts", async () => {
  const workStreamCallsByNode = new Map<string, number>();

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
            { id: "remote-2", name: "副机", kind: "direct", status: "online" },
            { id: "legacy-work", name: "旧宿主", kind: "direct", status: "online" },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: { list: async () => ({ ok: true, data: { items: [] } }) },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async () => ({ ok: true, data: { sessions: [] } }),
    },
    work: {
      stream: async (req: { nodeId: string }) => {
        workStreamCallsByNode.set(
          req.nodeId,
          (workStreamCallsByNode.get(req.nodeId) ?? 0) + 1,
        );
        if (req.nodeId === "legacy-work") {
          return { ok: true, data: { supported: false } };
        }
        await new Promise<void>(() => {});
        return { ok: true, data: { ok: true, events: [], latestStreamSeq: 0 } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    workStreamWaitMs: 25_000,
    isDocumentHidden: () => false,
    prefetch: { enabled: false },
  });

  // Also verify synchronously inside the very first subscribe emission (cold start frame)
  let supervisedOnFirstOnlineEmit = false;
  bridge.subscribe((snap) => {
    if (snap.hosts.some((h) => h.id === "remote-2" && h.status === "online")) {
      supervisedOnFirstOnlineEmit =
        bridge.isWorkStreamSupervised?.("local") === true &&
        bridge.isWorkStreamSupervised?.("remote-2") === true;
    }
  });

  try {
    await bridge.refreshLiveState();

    // Even BEFORE any loadWorkBridge/loadWorkDigest writes workByNode[hostId], Bridge reports supervised=true
    const snap = await bridge.getSnapshot();
    assert.equal(snap.workByNode?.["local"], undefined);
    assert.equal(snap.workByNode?.["remote-2"], undefined);
    assert.equal(supervisedOnFirstOnlineEmit, true);
    assert.equal(bridge.isWorkStreamSupervised?.("local"), true);
    assert.equal(bridge.isWorkStreamSupervised?.("remote-2"), true);

    // Unsupported legacy Work host transitions to isWorkStreamSupervised=false with zero retries on subsequent syncs
    await waitUntil(() => bridge.isWorkStreamSupervised?.("legacy-work") === false);
    assert.equal(workStreamCallsByNode.get("legacy-work"), 1);

    await bridge.refreshLiveState();
    assert.equal(workStreamCallsByNode.get("legacy-work"), 1);
    assert.equal(bridge.isWorkStreamSupervised?.("legacy-work"), false);
  } finally {
    bridge.dispose?.();
  }
});
