import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ElectronDesktopApi,
  ElectronSessionCacheEntry,
  ElectronStreamBatch,
} from "../renderer/bridge/electron-ipc-types.ts";
import type { HostNode, MessageItem, SessionItem } from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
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
});

const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const {
  buildSessionHistoryCacheEntry,
  createElectronSessionHistoryCache,
} = await import("../renderer/bridge/session-history-cache.ts");
const {
  collectPrefetchCandidates,
  createSessionPrefetchScheduler,
  isHostEligibleForPrefetch,
} = await import("../renderer/bridge/session-prefetch-scheduler.ts");
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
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

function createFakeClockAndTimers(initialMs = 1_000) {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { fireAt: number; delayMs: number; fn: () => void }>();
  const cancelled: number[] = [];

  return {
    now: () => nowMs,
    schedule(fn: () => void, delayMs: number): number {
      const id = nextId++;
      timers.set(id, { fireAt: nowMs + Math.max(0, delayMs), delayMs, fn });
      return id;
    },
    cancel(handle: unknown): void {
      if (timers.delete(handle as number)) {
        cancelled.push(handle as number);
      }
    },
    get pendingCount(): number {
      return timers.size;
    },
    get cancelledCount(): number {
      return cancelled.length;
    },
    pendingDelays(): number[] {
      return Array.from(timers.values()).map((t) => t.delayMs);
    },
    async advanceBy(ms: number): Promise<void> {
      const target = nowMs + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestFireAt = Number.POSITIVE_INFINITY;
        for (const [id, entry] of timers.entries()) {
          if (entry.fireAt <= target && entry.fireAt < earliestFireAt) {
            earliestFireAt = entry.fireAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        nowMs = entry.fireAt;
        entry.fn();
        await flushMicrotasks();
      }
      nowMs = target;
      await flushMicrotasks();
    },
  };
}

function createInMemoryCacheAdapter(now: () => number) {
  const backing = new Map<string, ElectronSessionCacheEntry>();
  return createElectronSessionHistoryCache(
    {
      async readSession(req) {
        return { ok: true, data: backing.get(`${req.hostId}\0${req.sessionId}`) ?? null };
      },
      async writeSession(entry) {
        backing.set(`${entry.hostId}\0${entry.sessionId}`, entry);
        return { ok: true, data: { written: true } };
      },
      async deleteSession(req) {
        return { ok: true, data: { deleted: backing.delete(`${req.hostId}\0${req.sessionId}`) } };
      },
      async clearHost(req) {
        let cleared = 0;
        for (const k of Array.from(backing.keys())) {
          if (k.startsWith(`${req.hostId}\0`)) {
            backing.delete(k);
            cleared += 1;
          }
        }
        return { ok: true, data: { cleared } };
      },
    },
    { now },
  );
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
    updatedAtMs: 1_000,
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

function makeMsg(id: string, seq: number, content: string): MessageItem {
  return {
    id,
    seq,
    role: "assistant",
    content,
    timestamp: "10:00",
    createdAt: 1_000 + seq,
  };
}

test("1. Activation Gate: waits for host online + tier1 ready + active session not loading/running", async () => {
  const clock = createFakeClockAndTimers();
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost({ id: "local", status: "offline" }));
  state.hostHydrationByNode = {
    local: {
      tier1: "loading",
      tier2: "idle",
      workspacesLoaded: false,
      sessionsLoaded: false,
      modelsLoaded: false,
    },
  };
  state.sessions.push(
    makeSession("s-active", { updatedAtMs: 5_000, status: "running" }),
    makeSession("s-bg", { updatedAtMs: 4_000, status: "idle" }),
  );
  state.activeSessionId = "s-active";
  state.historyStatusBySession = { "s-active": "loading" };

  const cache = createInMemoryCacheAdapter(clock.now);
  const historyCalls: string[] = [];
  const api = {
    chat: {
      history: async (req: { sessionId: string }) => {
        historyCalls.push(req.sessionId);
        return { ok: true, data: { records: [] } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const scheduler = createSessionPrefetchScheduler({
    api,
    state,
    cache,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  // Gate 1: host offline -> blocked
  assert.equal(isHostEligibleForPrefetch(state, "local"), false);
  scheduler.scheduleHost("local");
  await clock.advanceBy(500);
  assert.deepEqual(historyCalls, []);

  // Gate 2: host online, but tier1 still loading -> blocked
  state.hosts[0]!.status = "online";
  assert.equal(isHostEligibleForPrefetch(state, "local"), false);
  scheduler.scheduleHost("local");
  await clock.advanceBy(500);
  assert.deepEqual(historyCalls, []);

  // Gate 3: tier1 ready, but active session historyStatus is loading -> blocked
  state.hostHydrationByNode.local!.tier1 = "ready";
  assert.equal(isHostEligibleForPrefetch(state, "local"), false);
  scheduler.scheduleHost("local");
  await clock.advanceBy(500);
  assert.deepEqual(historyCalls, []);

  // Gate 4: active history ready, but active session still running -> blocked
  state.historyStatusBySession["s-active"] = "ready";
  assert.equal(isHostEligibleForPrefetch(state, "local"), false);
  scheduler.scheduleHost("local");
  await clock.advanceBy(500);
  assert.deepEqual(historyCalls, []);

  // Gate opens once active session is idle & ready -> prefetches s-bg
  state.sessions[0]!.status = "idle";
  assert.equal(isHostEligibleForPrefetch(state, "local"), true);
  scheduler.scheduleHost("local");
  await clock.advanceBy(10);
  assert.deepEqual(historyCalls, ["s-bg"]);
  scheduler.dispose();
});

test("2. Priority Candidate Queue: active workspace MRU first, max 6, skips active/archived/subagent/loaded/fresh-cached", async () => {
  const clock = createFakeClockAndTimers();
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost({ id: "local", status: "online" }));
  state.activeSessionId = "s-active";
  state.activeWorkspace = { hostId: "local", project: "metis", cwd: "/repo/metis" };

  const cache = createInMemoryCacheAdapter(clock.now);
  await cache.set(
    buildSessionHistoryCacheEntry({
      hostId: "local",
      sessionId: "s-fresh-cached",
      protocol: "dsh",
      messages: [makeMsg("m1", 1, "already fresh")],
      asOfSeq: 5,
      updatedAtMs: 9_500,
      now: clock.now,
    }),
  );

  state.sessions.push(
    makeSession("s-active", { cwd: "/repo/metis", project: "metis", updatedAtMs: 10_000 }),
    makeSession("s-archived", { cwd: "/repo/metis", project: "metis", archived: true, status: "archived", updatedAtMs: 9_900 }),
    makeSession("s-subagent", { cwd: "/repo/metis", project: "metis", origin: "subagent", parentSessionId: "s-active", updatedAtMs: 9_800 }),
    makeSession("s-loaded", { cwd: "/repo/metis", project: "metis", updatedAtMs: 9_700 }),
    makeSession("s-fresh-cached", { cwd: "/repo/metis", project: "metis", asOfSeq: 5, updatedAtMs: 9_500 }),
    // Active workspace candidates (3)
    makeSession("s-ws-old", { cwd: "/repo/metis", project: "metis", updatedAtMs: 2_000 }),
    makeSession("s-ws-newest", { cwd: "/repo/metis", project: "metis", updatedAtMs: 8_000 }),
    makeSession("s-ws-mid", { cwd: "/repo/metis", project: "metis", updatedAtMs: 5_000 }),
    // Other workspace candidates (5) - should follow active workspace, capped at total 6
    makeSession("s-other-1", { cwd: "/repo/other", project: "other", updatedAtMs: 9_000 }),
    makeSession("s-other-2", { cwd: "/repo/other", project: "other", updatedAtMs: 7_000 }),
    makeSession("s-other-3", { cwd: "/repo/other", project: "other", updatedAtMs: 6_000 }),
    makeSession("s-other-4", { cwd: "/repo/other", project: "other", updatedAtMs: 4_000 }),
    makeSession("s-other-5", { cwd: "/repo/other", project: "other", updatedAtMs: 3_000 }),
  );
  state.messagesBySession["s-loaded"] = [makeMsg("m-loaded", 1, "in memory")];

  const candidates = collectPrefetchCandidates(state, "local", cache);
  assert.deepEqual(
    candidates.map((s) => s.id),
    ["s-ws-newest", "s-ws-mid", "s-ws-old", "s-other-1", "s-other-2", "s-other-3"],
  );
});

test("3. Polite Execution: concurrency = 1 with spacingMs, DSH uses read-only chat:history (NEVER sessions:follow), ACP uses waitMs=0 + incremental sinceSeq without mutating active state", async () => {
  const clock = createFakeClockAndTimers();
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost({ id: "local", status: "online" }));
  state.hostHydrationByNode = {
    local: {
      tier1: "ready",
      tier2: "ready",
      workspacesLoaded: true,
      sessionsLoaded: true,
      modelsLoaded: true,
    },
  };
  state.activeSessionId = "s-active";
  state.historyStatusBySession = { "s-active": "ready" };
  state.sessions.push(
    makeSession("s-active", { updatedAtMs: 9_000 }),
    makeSession("dsh-bg-1", { updatedAtMs: 8_000, asOfSeq: 2 }),
    makeSession("acp-agy-bg-2", {
      provider: "acp:agy",
      updatedAtMs: 7_000,
      lastSeq: 6,
    }),
  );

  const cache = createInMemoryCacheAdapter(clock.now);
  // Seed stale ACP cache at lastSeq=4 so prefetch asks ONLY sinceSeq=4
  await cache.set(
    buildSessionHistoryCacheEntry({
      hostId: "local",
      sessionId: "acp-agy-bg-2",
      protocol: "acp",
      messages: [makeMsg("acp-prev", 4, "earlier acp")],
      lastSeq: 4,
      updatedAtMs: 6_000,
      now: clock.now,
    }),
  );

  let activeInFlight = 0;
  let maxConcurrency = 0;
  const followCalls: string[] = [];
  const historyReqs: Array<{ sessionId: string; limit?: number; maxMessages?: number }> = [];
  const acpReqs: Array<{ sessionId: string; sinceSeq?: number; waitMs?: number }> = [];
  const dshDeferred = deferred<{ ok: boolean; data?: unknown }>();

  const api = {
    sessions: {
      follow: async (req: { sessionId: string }) => {
        followCalls.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
    chat: {
      history: async (req: { sessionId: string; limit?: number; maxMessages?: number }) => {
        activeInFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, activeInFlight);
        historyReqs.push(req);
        try {
          return await dshDeferred.promise;
        } finally {
          activeInFlight -= 1;
        }
      },
    },
    runtime: {
      sessionEvents: async (req: { sessionId: string; sinceSeq?: number; waitMs?: number }) => {
        activeInFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, activeInFlight);
        acpReqs.push(req);
        try {
          return {
            ok: true,
            data: {
              sessionId: req.sessionId,
              protocol: "acp",
              events: [
                {
                  seq: 5,
                  kind: "user_message",
                  timestampMs: 7_000,
                  text: "acp delta prompt",
                },
                {
                  seq: 6,
                  kind: "turn_complete",
                  timestampMs: 7_100,
                  stopReason: "end_turn",
                },
              ],
              lastSeq: 6,
              hasMore: false,
              state: "idle",
            },
          };
        } finally {
          activeInFlight -= 1;
        }
      },
    },
  } as unknown as ElectronDesktopApi;

  const scheduler = createSessionPrefetchScheduler({
    api,
    state,
    cache,
    spacingMs: 200,
    cooldownMs: 1_500,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.scheduleHost("local");
  await clock.advanceBy(0);

  // Candidate #1 (dsh-bg-1) is in flight; candidate #2 MUST NOT start yet (concurrency = 1)
  assert.equal(historyReqs.length, 1);
  assert.equal(historyReqs[0]?.sessionId, "dsh-bg-1");
  assert.equal(historyReqs[0]?.maxMessages, 2000);
  assert.equal(acpReqs.length, 0);
  assert.equal(followCalls.length, 0, "DSH prefetch must NEVER call sessions:follow");

  // Complete candidate #1 -> spacingMs (200ms) must elapse before candidate #2 starts
  dshDeferred.resolve({
    ok: true,
    data: {
      asOfSeq: 2,
      records: [
        { seq: 1, time: 1_000, event: { type: "user/message", data: { id: "d1", content: "prefetched q" } } },
        { seq: 2, time: 1_100, event: { type: "assistant/message", data: { id: "d2", content: "prefetched a" } } },
      ],
    },
  });
  await flushMicrotasks();
  assert.equal(acpReqs.length, 0, "candidate #2 must wait for spacingMs");
  await clock.advanceBy(199);
  assert.equal(acpReqs.length, 0);

  // At 200ms spacing, candidate #2 (ACP) executes with waitMs=0 and sinceSeq=4
  await clock.advanceBy(1);
  assert.equal(acpReqs.length, 1);
  assert.deepEqual(acpReqs[0], {
    nodeId: "local",
    sessionId: "acp-agy-bg-2",
    sinceSeq: 4,
    waitMs: 0,
  });
  assert.equal(maxConcurrency, 1);
  assert.equal(followCalls.length, 0);

  // Live UI state was NEVER mutated by prefetch
  assert.equal(state.activeSessionId, "s-active");
  assert.equal(state.messagesBySession["dsh-bg-1"], undefined);
  assert.equal(state.messagesBySession["acp-agy-bg-2"], undefined);

  // Cache now contains both prefetched committed histories!
  const cachedDsh = cache.getSync("local", "dsh-bg-1");
  assert.equal(cachedDsh?.messages.length, 2);
  assert.equal(cachedDsh?.watermark.asOfSeq, 2);

  const cachedAcp = cache.getSync("local", "acp-agy-bg-2");
  assert.equal(cachedAcp?.watermark.lastSeq, 6);
  assert.equal(cachedAcp?.messages.length, 2);
  assert.equal(cachedAcp?.messages[0]?.content, "earlier acp");
  assert.equal(cachedAcp?.messages[1]?.content, "acp delta prompt");

  scheduler.dispose();
});

test("4. Immediate Preemption & Cooldown Resume: aborts in-flight completion, cancels timers, and resumes after cooldownMs", async () => {
  const clock = createFakeClockAndTimers();
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost({ id: "local", status: "online" }));
  state.hostHydrationByNode = {
    local: {
      tier1: "ready",
      tier2: "ready",
      workspacesLoaded: true,
      sessionsLoaded: true,
      modelsLoaded: true,
    },
  };
  state.activeSessionId = "s-active";
  state.historyStatusBySession = { "s-active": "ready" };
  state.sessions.push(
    makeSession("s-active", { updatedAtMs: 9_000 }),
    makeSession("s-bg-1", { updatedAtMs: 8_000, asOfSeq: 1 }),
    makeSession("s-bg-2", { updatedAtMs: 7_000, asOfSeq: 1 }),
  );

  const cache = createInMemoryCacheAdapter(clock.now);
  const calls: string[] = [];
  const firstInFlight = deferred<{ ok: boolean; data?: unknown }>();
  let attempt = 0;

  const api = {
    chat: {
      history: async (req: { sessionId: string }) => {
        calls.push(req.sessionId);
        attempt += 1;
        if (attempt === 1) {
          return await firstInFlight.promise;
        }
        return {
          ok: true,
          data: {
            asOfSeq: 1,
            records: [
              { seq: 1, time: 1_000, event: { type: "user/message", data: { id: `m-${req.sessionId}`, content: `ok ${req.sessionId}` } } },
            ],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const scheduler = createSessionPrefetchScheduler({
    api,
    state,
    cache,
    spacingMs: 200,
    cooldownMs: 1_500,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.scheduleHost("local");
  await clock.advanceBy(0);
  assert.deepEqual(calls, ["s-bg-1"]);
  assert.equal(scheduler.getStats().running, true);

  // User triggers preemption while s-bg-1 is in flight!
  scheduler.preempt("selectSession");
  assert.equal(scheduler.getStats().running, false);
  assert.equal(scheduler.getStats().preemptCount, 1);

  // Stale completion of aborted s-bg-1 arrives -> MUST be ignored (no cache write!)
  firstInFlight.resolve({
    ok: true,
    data: {
      asOfSeq: 1,
      records: [
        { seq: 1, time: 1_000, event: { type: "user/message", data: { id: "stale", content: "should be ignored" } } },
      ],
    },
  });
  await flushMicrotasks();
  assert.equal(cache.getSync("local", "s-bg-1"), null, "aborted prefetch completion must NOT write to cache");

  // During 1500ms cooldown, NO prefetch runs
  await clock.advanceBy(1_499);
  assert.deepEqual(calls, ["s-bg-1"]);

  // After 1500ms quiet cooldown, prefetch cleanly resumes and finishes s-bg-1 then s-bg-2
  await clock.advanceBy(1);
  assert.deepEqual(calls, ["s-bg-1", "s-bg-1"]);
  assert.equal(cache.getSync("local", "s-bg-1")?.messages[0]?.content, "ok s-bg-1");

  await clock.advanceBy(200);
  assert.deepEqual(calls, ["s-bg-1", "s-bg-1", "s-bg-2"]);
  assert.equal(cache.getSync("local", "s-bg-2")?.messages[0]?.content, "ok s-bg-2");

  // Pause prevents execution; resume re-enables cleanly
  scheduler.pause();
  assert.equal(scheduler.getStats().paused, true);
  state.sessions.push(makeSession("s-bg-3", { updatedAtMs: 6_000, asOfSeq: 1 }));
  scheduler.scheduleHost("local");
  await clock.advanceBy(5_000);
  assert.equal(calls.includes("s-bg-3"), false);

  scheduler.resume();
  await clock.advanceBy(0);
  assert.equal(calls.includes("s-bg-3"), true);

  scheduler.dispose();
});

test("5. Bridge Preemption Hooks: selectSession, sendMessage, streaming status, and host offline preempt cooperative prefetch", async () => {
  const clock = createFakeClockAndTimers();
  const cache = createInMemoryCacheAdapter(clock.now);
  let streamListener: ((batch: ElectronStreamBatch) => void) | null = null;
  const historyCalls: string[] = [];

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
        data: { items: [{ workspaceId: "ws-1", title: "metis", path: "/repo/metis" }] },
      }),
    },
    runtime: {
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            { sessionId: "s-1", protocol: "dsh", engineId: "dsh", title: "S1", cwd: "/repo/metis", state: "idle", archived: false, lastActivityMs: 9_000, asOfSeq: 1 },
            { sessionId: "s-2", protocol: "dsh", engineId: "dsh", title: "S2", cwd: "/repo/metis", state: "idle", archived: false, lastActivityMs: 8_000, asOfSeq: 1 },
            { sessionId: "s-3", protocol: "dsh", engineId: "dsh", title: "S3", cwd: "/repo/metis", state: "idle", archived: false, lastActivityMs: 7_000, asOfSeq: 1 },
          ],
        },
      }),
    },
    sessions: {
      follow: async (req: { sessionId: string }) => {
        streamListener?.({
          seq: 1,
          flushedAt: clock.now(),
          events: [
            {
              type: "session.snapshot",
              nodeId: "local",
              sessionId: req.sessionId,
              timestamp: clock.now(),
              payload: {
                asOfSeq: 1,
                running: false,
                records: [
                  { seq: 1, time: 1_000, event: { type: "user/message", data: { id: `m-${req.sessionId}`, content: "hi" } } },
                ],
              },
            },
          ],
        });
        return { ok: true, data: {} };
      },
      unfollow: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async (req: { sessionId: string }) => {
        historyCalls.push(req.sessionId);
        return {
          ok: true,
          data: {
            asOfSeq: 1,
            records: [
              { seq: 1, time: 1_000, event: { type: "user/message", data: { id: `h-${req.sessionId}`, content: "bg" } } },
            ],
          },
        };
      },
      send: async () => ({ ok: true, data: {} }),
    },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    stream: {
      onBatch: (listener: (batch: ElectronStreamBatch) => void) => {
        streamListener = listener;
        return () => {};
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    sessionHistoryCache: cache,
    prefetch: {
      enabled: true,
      spacingMs: 200,
      cooldownMs: 1_500,
      schedule: clock.schedule,
      cancel: clock.cancel,
    },
    now: clock.now,
  });
  await flushMicrotasks();

  // Select s-1 -> preempts prefetch for 1500ms cooldown
  await bridge.selectSession("s-1");
  await clock.advanceBy(1_000);
  assert.deepEqual(historyCalls, [], "selectSession must preempt prefetch during cooldown");

  // sendMessage resets cooldown again
  await bridge.sendMessage("s-1", "hello");
  // Settle s-1 back to idle via stream
  streamListener?.({
    seq: 2,
    flushedAt: clock.now(),
    events: [
      {
        type: "session.status",
        nodeId: "local",
        sessionId: "s-1",
        timestamp: clock.now(),
        payload: { running: false },
      },
    ],
  });
  await clock.advanceBy(1_000);
  assert.deepEqual(historyCalls, [], "sendMessage must reset prefetch cooldown");

  // Host goes offline -> preempts and clears pending prefetch
  streamListener?.({
    seq: 3,
    flushedAt: clock.now(),
    events: [
      {
        type: "node.status",
        nodeId: "local",
        timestamp: clock.now(),
        payload: { status: "offline" },
      },
    ],
  });
  await clock.advanceBy(2_000);
  assert.deepEqual(historyCalls, [], "offline host must NOT run prefetch");
});
