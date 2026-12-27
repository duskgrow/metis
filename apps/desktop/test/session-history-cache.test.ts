import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  SessionHistoryCacheStore,
  buildDesktopNodeList,
  registerNativeIpc,
  sessionHistoryCacheKeyHash,
  type DesktopSnapshot as MainDesktopSnapshot,
  type NativeIpcMain,
  type SessionHistoryCacheEntry as MainCacheEntry,
} from "../dist/main.js";
import type {
  ElectronDesktopApi,
  ElectronSessionCacheApi,
  ElectronSessionCacheEntry,
  ElectronStreamBatch,
} from "../renderer/bridge/electron-ipc-types.ts";
import type { MessageItem, SessionItem } from "../renderer/bridge/types.ts";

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

const {
  SESSION_HISTORY_CACHE_SCHEMA_VERSION,
  buildSessionHistoryCacheEntry,
  createElectronSessionHistoryCache,
  createNoopSessionHistoryCache,
  extractCommittedMessagesForCache,
  isCacheWatermarkFresh,
  shouldInvalidateCachedHistory,
} = await import("../renderer/bridge/session-history-cache.ts");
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

function makeMessage(
  id: string,
  seq: number,
  role: "user" | "assistant",
  content: string,
  patch: Partial<MessageItem> = {},
): MessageItem {
  return {
    id,
    seq,
    role,
    content,
    timestamp: "10:00",
    createdAt: 1_000 + seq * 100,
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
    updatedAtMs: 5_000,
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

function createFakeIpcMain() {
  const handlers = new Map<
    string,
    (_event: unknown, ...args: unknown[]) => unknown
  >();
  const ipcMain: NativeIpcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const invoke = async <T = unknown>(
    channel: string,
    payload?: unknown,
  ): Promise<T> => {
    const fn = handlers.get(channel);
    assert.ok(fn, `expected IPC handler for ${channel}`);
    return (await fn({}, payload)) as T;
  };
  return { ipcMain, invoke };
}

function createStoreBackedCacheApi(
  store: SessionHistoryCacheStore,
): {
  readonly cacheApi: ElectronSessionCacheApi;
  readonly counts: { read: number; write: number; delete: number; clearHost: number };
  readonly deletedKeys: string[];
  readonly clearedHosts: string[];
  readonly flushDiskOps: () => Promise<void>;
} {
  const counts = { read: 0, write: 0, delete: 0, clearHost: 0 };
  const deletedKeys: string[] = [];
  const clearedHosts: string[] = [];
  const pending = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    pending.add(p);
    void p.finally(() => {
      pending.delete(p);
    });
    return p;
  };
  const cacheApi: ElectronSessionCacheApi = {
    async readSession(req) {
      counts.read += 1;
      const entry = await track(store.readSession(req.hostId, req.sessionId));
      return { ok: true, data: entry as ElectronSessionCacheEntry | null };
    },
    async writeSession(entry) {
      counts.write += 1;
      const written = await track(store.writeSession(entry as MainCacheEntry));
      return { ok: true, data: { written } };
    },
    async deleteSession(req) {
      counts.delete += 1;
      deletedKeys.push(`${req.hostId}:${req.sessionId}`);
      const deleted = await track(store.deleteSession(req.hostId, req.sessionId));
      return { ok: true, data: { deleted } };
    },
    async clearHost(req) {
      counts.clearHost += 1;
      clearedHosts.push(req.hostId);
      const cleared = await track(store.clearHost(req.hostId));
      return { ok: true, data: { cleared } };
    },
  };
  const flushDiskOps = async (): Promise<void> => {
    while (pending.size > 0) {
      await Promise.all(Array.from(pending));
    }
  };
  return { cacheApi, counts, deletedKeys, clearedHosts, flushDiskOps };
}

test("1. SessionHistoryCacheStore: atomic write/read, traversal-proof hashed path under METIS_HOME, fail-closed corrupt/schemaVersion handling, and bounded LRU count + byte eviction", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-session-cache-"));
  try {
    let clock = 10_000;
    const store = new SessionHistoryCacheStore({
      metisHome,
      maxSessionsPerHost: 3,
      maxTotalBytes: 2_000,
      now: () => clock,
    });

    // ADR 0006: strictly under <METIS_HOME>/cache/sessions
    assert.equal(store.rootDir, join(metisHome, "cache", "sessions"));

    // Traversal-proof hashed path
    const maliciousHost = "../../etc/passwd";
    const maliciousSession = "../../../root\\secret:id";
    const hashedPath = store.filePathFor(maliciousHost, maliciousSession);
    assert.ok(
      resolve(hashedPath).startsWith(resolve(store.rootDir) + "/"),
      "hashed cache file must stay strictly inside cache root",
    );
    assert.match(
      hashedPath,
      new RegExp(`${sessionHistoryCacheKeyHash(maliciousHost, maliciousSession)}\\.json$`),
    );

    // Atomic write & read roundtrip with no leftover .tmp files
    const entry1: MainCacheEntry = {
      schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
      hostId: maliciousHost,
      sessionId: maliciousSession,
      protocol: "acp",
      watermark: { lastSeq: 7, updatedAtMs: 9_000 },
      tailMsgId: "m-7",
      messages: [makeMessage("m-7", 7, "assistant", "hello")],
      cachedAtMs: 1_000,
    };
    assert.equal(await store.writeSession(entry1), true);
    const filesAfterWrite = readdirSync(store.rootDir);
    assert.equal(
      filesAfterWrite.some((f) => f.includes(".tmp.")),
      false,
      "no temp files should remain after atomic rename",
    );
    const roundtrip = await store.readSession(maliciousHost, maliciousSession);
    assert.deepEqual(roundtrip, entry1);
    assert.equal(await store.deleteSession(maliciousHost, maliciousSession), true);
    assert.equal(await store.readSession(maliciousHost, maliciousSession), null);

    // Fail-closed: corrupt JSON is deleted and returns null
    const corruptPath = store.filePathFor("host-a", "s-corrupt");
    mkdirSync(store.rootDir, { recursive: true });
    writeFileSync(corruptPath, "{ not-valid-json", "utf8");
    assert.equal(await store.readSession("host-a", "s-corrupt"), null);
    assert.equal(existsSync(corruptPath), false, "corrupt cache file must be deleted fail-closed");

    // Fail-closed: wrong schemaVersion is deleted and returns null
    const badSchemaPath = store.filePathFor("host-a", "s-v99");
    writeFileSync(
      badSchemaPath,
      JSON.stringify({
        schemaVersion: 99,
        hostId: "host-a",
        sessionId: "s-v99",
        protocol: "dsh",
        watermark: { asOfSeq: 1 },
        messages: [],
        cachedAtMs: 1_000,
      }),
      "utf8",
    );
    assert.equal(await store.readSession("host-a", "s-v99"), null);
    assert.equal(existsSync(badSchemaPath), false, "unsupported schemaVersion file must be deleted");

    // Fail-closed: hostId/sessionId mismatch is deleted and returns null
    const mismatchPath = store.filePathFor("host-a", "s-expected");
    writeFileSync(
      mismatchPath,
      JSON.stringify({
        schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
        hostId: "host-a",
        sessionId: "s-other",
        protocol: "dsh",
        watermark: {},
        messages: [],
        cachedAtMs: 1_000,
      }),
      "utf8",
    );
    assert.equal(await store.readSession("host-a", "s-expected"), null);
    assert.equal(existsSync(mismatchPath), false, "mismatched sessionId file must be deleted");

    // Per-host LRU count eviction (maxSessionsPerHost = 3)
    for (let i = 1; i <= 5; i += 1) {
      assert.equal(
        await store.writeSession({
          schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
          hostId: "host-a",
          sessionId: `s-${i}`,
          protocol: "dsh",
          watermark: { asOfSeq: i },
          messages: [makeMessage(`m-${i}`, i, "user", `msg ${i}`)],
          cachedAtMs: i * 100,
        }),
        true,
      );
    }
    assert.equal(
      await store.writeSession({
        schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
        hostId: "host-b",
        sessionId: "b-1",
        protocol: "acp",
        watermark: { lastSeq: 1 },
        messages: [makeMessage("mb-1", 1, "user", "b1")],
        cachedAtMs: 50,
      }),
      true,
    );
    assert.equal(await store.readSession("host-a", "s-1"), null, "oldest host-a entry evicted");
    assert.equal(await store.readSession("host-a", "s-2"), null, "second oldest host-a entry evicted");
    assert.ok(await store.readSession("host-a", "s-3"));
    assert.ok(await store.readSession("host-a", "s-4"));
    assert.ok(await store.readSession("host-a", "s-5"));
    assert.ok(await store.readSession("host-b", "b-1"), "host-b entry unaffected by host-a count cap");

    // Total byte-size eviction (maxTotalBytes = 900)
    const byteStore = new SessionHistoryCacheStore({
      metisHome: join(metisHome, "byte-budget"),
      maxSessionsPerHost: 10,
      maxTotalBytes: 900,
      now: () => (clock += 10),
    });
    const bigText = "x".repeat(180);
    for (let i = 1; i <= 4; i += 1) {
      await byteStore.writeSession({
        schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
        hostId: i <= 2 ? "h1" : "h2",
        sessionId: `big-${i}`,
        protocol: "dsh",
        watermark: { asOfSeq: i },
        messages: [makeMessage(`mb-${i}`, i, "assistant", bigText)],
        cachedAtMs: i * 1_000,
      });
    }
    // Each entry is ~390 bytes -> budget 900 bytes keeps only the 2 newest entries
    assert.equal(await byteStore.readSession("h1", "big-1"), null, "oldest global entry evicted by byte cap");
    assert.equal(await byteStore.readSession("h1", "big-2"), null, "second oldest evicted by byte cap");
    assert.ok(await byteStore.readSession("h2", "big-3"));
    assert.ok(await byteStore.readSession("h2", "big-4"));

    // Oversized single entry refused cleanly
    assert.equal(
      await byteStore.writeSession({
        schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
        hostId: "h2",
        sessionId: "huge",
        protocol: "dsh",
        watermark: { asOfSeq: 1 },
        messages: [makeMessage("huge-1", 1, "assistant", "z".repeat(2_000))],
        cachedAtMs: 9_999,
      }),
      false,
    );

    // clearHost deletes only target host
    assert.equal(await store.clearHost("host-a"), 3);
    assert.equal(await store.readSession("host-a", "s-5"), null);
    assert.ok(await store.readSession("host-b", "b-1"));
  } finally {
    rmSync(metisHome, { recursive: true, force: true });
  }
});

test("2. Native IPC cache channels route to SessionHistoryCacheStore and hostsRemove clears host cache", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-ipc-cache-"));
  try {
    const configStore = new DesktopConfigStore(join(metisHome, "desktop-config.json"));
    configStore.update({
      directNodes: [{ id: "lab", name: "Lab", url: "http://127.0.0.1:4781" }],
    });
    const cacheStore = new SessionHistoryCacheStore({ metisHome });
    const fakeIpc = createFakeIpcMain();
    const getSnapshot = (): MainDesktopSnapshot => {
      const cfg = configStore.loadOrInit();
      return {
        deviceId: cfg.deviceId,
        deviceLabel: cfg.deviceLabel,
        publicKeyPem: cfg.publicKeyPem,
        hubUrl: cfg.hubUrl,
        hubConnected: false,
        nodes: buildDesktopNodeList({
          config: cfg,
          localState: { phase: "stopped" },
          hubNodes: [],
        }),
      };
    };

    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      sessionHistoryCacheStore: cacheStore,
      getSnapshot,
      refreshNodes: async () => undefined,
    });
    try {
      const entry: MainCacheEntry = {
        schemaVersion: SESSION_HISTORY_CACHE_SCHEMA_VERSION,
        hostId: "direct:lab",
        sessionId: "s-ipc-1",
        protocol: "dsh",
        watermark: { asOfSeq: 2, updatedAtMs: 5_000 },
        tailMsgId: "m-2",
        messages: [makeMessage("m-2", 2, "assistant", "ok")],
        cachedAtMs: 5_000,
      };
      const writeRes = await fakeIpc.invoke<{ ok: boolean; data?: { written: boolean } }>(
        METIS_IPC_CHANNELS.cacheWriteSession,
        entry,
      );
      assert.equal(writeRes.ok, true);
      assert.equal(writeRes.data?.written, true);

      const readRes = await fakeIpc.invoke<{ ok: boolean; data?: MainCacheEntry | null }>(
        METIS_IPC_CHANNELS.cacheReadSession,
        { hostId: "direct:lab", sessionId: "s-ipc-1" },
      );
      assert.equal(readRes.ok, true);
      assert.deepEqual(readRes.data, entry);

      // Invalid payload rejected cleanly
      const badRead = await fakeIpc.invoke<{ ok: boolean; code?: string }>(
        METIS_IPC_CHANNELS.cacheReadSession,
        { hostId: "direct:lab" },
      );
      assert.equal(badRead.ok, false);
      assert.equal(badRead.code, "INVALID_REQUEST");

      // Removing host clears cached sessions for that host
      const rmRes = await fakeIpc.invoke<{ ok: boolean }>(
        METIS_IPC_CHANNELS.hostsRemove,
        { nodeId: "direct:lab" },
      );
      assert.equal(rmRes.ok, true);
      await flushMicrotasks();
      assert.equal(await cacheStore.readSession("direct:lab", "s-ipc-1"), null);
    } finally {
      handle.dispose();
    }
  } finally {
    rmSync(metisHome, { recursive: true, force: true });
  }
});

test("3. 4 Consistency Invariants: committed prefix only, watermark freshness (ACP & DSH), fail-closed invalidation sentinel, and adapter race safety", async () => {
  // Invariant 1: strip streaming, running-tool assistant, optimistic user/command messages
  const rawMessages: MessageItem[] = [
    makeMessage("m-1", 1, "user", "committed prompt"),
    makeMessage("m-2", 2, "assistant", "committed reply"),
    makeMessage("optimistic-99", 3, "user", "optimistic explicit"),
    makeMessage("u-17000001", 4, "user", "optimistic u-prefix"),
    makeMessage("m-opt-flag", 5, "user", "optimistic flag", {
      _optimistic: true,
    } as Partial<MessageItem>),
    makeMessage("cmd-opt-1", 6, "assistant", "optimistic cmd", {
      receipt: { kind: "command", decision: "run", hostLabel: "local" },
    }),
    makeMessage("stream-1-7", 7, "assistant", "partial streaming...", {
      streaming: true,
    }),
    makeMessage("m-8", 8, "assistant", "after streaming should be truncated"),
  ];
  const committed = extractCommittedMessagesForCache(rawMessages);
  assert.deepEqual(
    committed.map((m) => m.id),
    ["m-1", "m-2"],
  );
  assert.equal("streaming" in committed[1]!, false);

  // Assistant with a running tool call is also stripped as in-flight
  const withRunningTool = extractCommittedMessagesForCache([
    makeMessage("m-1", 1, "user", "run tests"),
    makeMessage("m-2", 2, "assistant", "", {
      toolCalls: [
        { id: "tc-1", name: "bash", summary: "bash", status: "running", durationMs: 0 },
      ],
    }),
  ]);
  assert.deepEqual(
    withRunningTool.map((m) => m.id),
    ["m-1"],
  );

  // Watermark & tailMsgId strictly computed from committed prefix (does NOT advance to 7!)
  const strippedAcpEntry = buildSessionHistoryCacheEntry({
    hostId: "local",
    sessionId: "acp-1",
    protocol: "acp",
    messages: rawMessages,
    lastSeq: 99,
    updatedAtMs: 99_999,
    now: () => 5_000,
  });
  assert.equal(strippedAcpEntry.schemaVersion, SESSION_HISTORY_CACHE_SCHEMA_VERSION);
  assert.equal(strippedAcpEntry.watermark.lastSeq, 2);
  assert.equal(strippedAcpEntry.tailMsgId, "m-2");
  assert.equal("pendingApprovals" in strippedAcpEntry, false);
  assert.equal("pendingQuestions" in strippedAcpEntry, false);

  // Invariant 2: Watermark Freshness
  const acpEntry = buildSessionHistoryCacheEntry({
    hostId: "local",
    sessionId: "acp-1",
    protocol: "acp",
    messages: [makeMessage("a-1", 1, "user", "hi"), makeMessage("a-2", 10, "assistant", "yo")],
    lastSeq: 10,
    now: () => 5_000,
  });
  assert.equal(
    isCacheWatermarkFresh(acpEntry, makeSession("acp-1", { status: "idle", lastSeq: 10 })),
    true,
  );
  assert.equal(
    isCacheWatermarkFresh(acpEntry, makeSession("acp-1", { status: "running", lastSeq: 10 })),
    false,
  );
  assert.equal(
    isCacheWatermarkFresh(acpEntry, makeSession("acp-1", { status: "idle", lastSeq: 11 })),
    false,
  );
  assert.equal(
    isCacheWatermarkFresh(acpEntry, makeSession("acp-1", { status: "idle" })),
    false,
  );

  const dshEntry = buildSessionHistoryCacheEntry({
    hostId: "local",
    sessionId: "dsh-1",
    protocol: "dsh",
    messages: [makeMessage("d-1", 1, "user", "hi"), makeMessage("d-2", 4, "assistant", "ok")],
    asOfSeq: 4,
    updatedAtMs: 12_000,
    now: () => 5_000,
  });
  assert.equal(
    isCacheWatermarkFresh(
      dshEntry,
      makeSession("dsh-1", { status: "idle", asOfSeq: 4, updatedAtMs: 12_000 }),
    ),
    true,
  );
  assert.equal(
    isCacheWatermarkFresh(
      dshEntry,
      makeSession("dsh-1", { status: "idle", asOfSeq: 5, updatedAtMs: 12_000 }),
    ),
    false,
  );
  assert.equal(
    isCacheWatermarkFresh(
      dshEntry,
      makeSession("dsh-1", { status: "idle", asOfSeq: 4, updatedAtMs: 13_000 }),
    ),
    false,
  );
  assert.equal(
    isCacheWatermarkFresh(
      dshEntry,
      makeSession("dsh-1", { status: "running", asOfSeq: 4, updatedAtMs: 12_000 }),
    ),
    false,
  );

  // Invariant 3: Fail-Closed Invalidation Sentinel
  assert.equal(
    shouldInvalidateCachedHistory({ protocol: "acp", cached: acpEntry, truncated: true }),
    true,
  );
  assert.equal(
    shouldInvalidateCachedHistory({ protocol: "acp", cached: acpEntry, resetRequired: true }),
    true,
  );
  assert.equal(
    shouldInvalidateCachedHistory({ protocol: "acp", cached: acpEntry, serverLastSeq: 9 }),
    true,
  );
  assert.equal(
    shouldInvalidateCachedHistory({ protocol: "acp", cached: acpEntry, serverLastSeq: 10 }),
    false,
  );
  assert.equal(
    shouldInvalidateCachedHistory({
      protocol: "dsh",
      cached: dshEntry,
      incomingMessages: [makeMessage("d-1", 1, "user", "hi")],
    }),
    true,
    "DSH tail seq regression must invalidate",
  );
  assert.equal(
    shouldInvalidateCachedHistory({
      protocol: "dsh",
      cached: dshEntry,
      incomingMessages: [
        makeMessage("d-1", 1, "user", "hi"),
        makeMessage("d-conflict", 4, "assistant", "rewritten"),
      ],
    }),
    true,
    "DSH conflicting tailMsgId at same seq must invalidate",
  );
  assert.equal(
    shouldInvalidateCachedHistory({
      protocol: "dsh",
      cached: dshEntry,
      incomingMessages: [
        makeMessage("d-1", 1, "user", "hi"),
        makeMessage("d-2", 4, "assistant", "ok"),
        makeMessage("d-3", 5, "user", "next"),
      ],
    }),
    false,
  );

  // Noop cache is safe and zero-friction
  const noop = createNoopSessionHistoryCache();
  assert.equal(noop.isNoop, true);
  assert.equal(noop.getSync("local", "s-1"), null);
  assert.equal(await noop.get("local", "s-1"), null);

  // Delete-during-async-read race must NEVER resurrect deleted entry
  const slowRead = deferred<{ ok: boolean; data?: ElectronSessionCacheEntry | null }>();
  const raceCache = createElectronSessionHistoryCache({
    readSession: () => slowRead.promise,
    writeSession: async () => ({ ok: true, data: { written: true } }),
    deleteSession: async () => ({ ok: true, data: { deleted: true } }),
    clearHost: async () => ({ ok: true, data: { cleared: 0 } }),
  });
  const pendingGet = raceCache.get("local", "s-race");
  await raceCache.delete("local", "s-race");
  slowRead.resolve({ ok: true, data: dshEntry });
  assert.equal(await pendingGet, null);
  assert.equal(raceCache.getSync("local", "s-race"), null);
});

test("4. Bridge Integration: cached ACP session opens in 0ms and polls ONLY sinceSeq=cached.lastSeq; fail-closed replays on seq regression; deleteSession & removeHost clear cache", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-bridge-acp-cache-"));
  try {
    const store = new SessionHistoryCacheStore({ metisHome });
    const { cacheApi, deletedKeys, clearedHosts, flushDiskOps } = createStoreBackedCacheApi(store);
    const cacheAdapter = createElectronSessionHistoryCache(cacheApi, { now: () => 50_000 });

    // Pre-populate cached ACP sessions in memory + disk
    const cachedFreshEntry = buildSessionHistoryCacheEntry({
      hostId: "local",
      sessionId: "acp-agy-cached",
      protocol: "acp",
      messages: [
        makeMessage("acp-u-1", 1, "user", "hello cached"),
        makeMessage("acp-a-10", 10, "assistant", "cached answer"),
      ],
      lastSeq: 10,
      updatedAtMs: 40_000,
      now: () => 40_000,
    });
    const cachedRegressEntry = buildSessionHistoryCacheEntry({
      hostId: "local",
      sessionId: "acp-agy-regress",
      protocol: "acp",
      messages: [
        makeMessage("stale-1", 1, "user", "stale"),
        makeMessage("stale-10", 10, "assistant", "stale reply"),
      ],
      lastSeq: 10,
      updatedAtMs: 40_000,
      now: () => 40_000,
    });
    await cacheAdapter.set(cachedFreshEntry);
    await cacheAdapter.set(cachedRegressEntry);

    const pollCalls: Array<{ sessionId: string; sinceSeq?: number; waitMs?: number }> = [];
    const deferredPoll = deferred<{ ok: boolean; data?: unknown }>();
    let holdCachedPoll = true;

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
              {
                sessionId: "acp-agy-cached",
                protocol: "acp",
                engineId: "acp:agy",
                title: "Cached ACP",
                cwd: "/repo/metis",
                state: "idle",
                archived: false,
                lastSeq: 10,
                lastActivityMs: 40_000,
                capabilities: {
                  canSend: true,
                  canStop: true,
                  canArchive: true,
                  canDelete: true,
                },
              },
              {
                sessionId: "acp-agy-regress",
                protocol: "acp",
                engineId: "acp:agy",
                title: "Regress ACP",
                cwd: "/repo/metis",
                state: "idle",
                archived: false,
                lastSeq: 12,
                lastActivityMs: 42_000,
                capabilities: {
                  canSend: true,
                  canStop: true,
                  canArchive: true,
                  canDelete: true,
                },
              },
              {
                sessionId: "acp-agy-child",
                protocol: "acp",
                engineId: "acp:agy",
                title: "Child ACP",
                cwd: "/repo/metis",
                state: "idle",
                archived: false,
                origin: "subagent",
                parentSessionId: "acp-agy-cached",
                capabilities: {
                  canSend: true,
                  canStop: true,
                  canArchive: true,
                  canDelete: true,
                },
              },
            ],
          },
        }),
        sessionEvents: async (req: { sessionId: string; sinceSeq?: number; waitMs?: number }) => {
          pollCalls.push({ sessionId: req.sessionId, sinceSeq: req.sinceSeq, waitMs: req.waitMs });
          if (req.sessionId === "acp-agy-cached" && holdCachedPoll) {
            return await deferredPoll.promise;
          }
          if (req.sessionId === "acp-agy-regress") {
            if ((req.sinceSeq ?? 0) > 0) {
              // Server reports lower lastSeq than cached (regression!)
              return {
                ok: true,
                data: {
                  sessionId: "acp-agy-regress",
                  protocol: "acp",
                  events: [],
                  lastSeq: 3,
                  hasMore: false,
                  state: "idle",
                },
              };
            }
            // Full replay from sinceSeq=0 returns authoritative events
            return {
              ok: true,
              data: {
                sessionId: "acp-agy-regress",
                protocol: "acp",
                events: [
                  {
                    seq: 1,
                    kind: "user_message",
                    timestampMs: 45_000,
                    text: "fresh authoritative prompt",
                  },
                  {
                    seq: 2,
                    kind: "assistant_delta",
                    timestampMs: 45_100,
                    text: "fresh authoritative reply",
                  },
                  {
                    seq: 3,
                    kind: "turn_complete",
                    timestampMs: 45_200,
                    stopReason: "end_turn",
                  },
                ],
                lastSeq: 3,
                hasMore: false,
                state: "idle",
              },
            };
          }
          return {
            ok: true,
            data: {
              sessionId: req.sessionId,
              protocol: "acp",
              events: [],
              lastSeq: req.sinceSeq ?? 0,
              hasMore: false,
              state: "idle",
            },
          };
        },
      },
      sessions: {
        delete: async () => ({
          ok: true,
          data: { ok: true, affectedSessionIds: ["acp-agy-cached", "acp-agy-child"] },
        }),
      },
      hosts: {
        remove: async () => ({
          ok: true,
          data: {
            config: {},
            snapshot: { deviceId: "dev-1", publicKeyPem: "pk", hubConnected: false, nodes: [] },
          },
        }),
      },
      models: { list: async () => ({ ok: true, data: { groups: [] } }) },
      cache: cacheApi,
    } as unknown as ElectronDesktopApi;

    const observedStatuses: string[] = [];
    const bridge = createElectronBridge(api, {
      sessionHistoryCache: cacheAdapter,
      prefetch: { enabled: false },
      now: () => 50_000,
    });
    bridge.subscribe((snap) => {
      const st = snap.historyStatusBySession?.["acp-agy-cached"];
      if (st && observedStatuses[observedStatuses.length - 1] !== st) {
        observedStatuses.push(st);
      }
    });
    await flushMicrotasks();

    // Opening cached ACP session renders immediately (0ms) with ZERO loading skeleton
    // and returns without blocking on fresh watermark!
    await bridge.selectSession("acp-agy-cached");
    let snap = await bridge.getSnapshot();
    assert.deepEqual(observedStatuses, ["ready"], "cached ACP session must NEVER show loading state");
    assert.equal(snap.messagesBySession["acp-agy-cached"]?.length, 2);
    assert.equal(snap.messagesBySession["acp-agy-cached"]?.[1]?.content, "cached answer");

    // Background sync poll asked ONLY for sinceSeq = 10 (incremental delta!)
    const cachedPolls = pollCalls.filter((c) => c.sessionId === "acp-agy-cached");
    assert.equal(cachedPolls.length, 1);
    assert.equal(cachedPolls[0]?.sinceSeq, 10);

    // Resolve background delta poll with new event at seq 11
    holdCachedPoll = false;
    deferredPoll.resolve({
      ok: true,
      data: {
        sessionId: "acp-agy-cached",
        protocol: "acp",
        events: [
          {
            seq: 11,
            kind: "user_message",
            timestampMs: 49_000,
            text: "delta msg",
          },
        ],
        lastSeq: 11,
        hasMore: false,
        state: "idle",
      },
    });
    await flushMicrotasks();
    await flushDiskOps();
    snap = await bridge.getSnapshot();
    assert.equal(snap.messagesBySession["acp-agy-cached"]?.length, 3);
    const updatedDiskEntry = await store.readSession("local", "acp-agy-cached");
    assert.equal(updatedDiskEntry?.watermark.lastSeq, 11);

    // Fail-closed invalidation on ACP seq regression: deletes stale cache, replays from 0, overwrites cache
    await bridge.selectSession("acp-agy-regress");
    await flushMicrotasks();
    await flushDiskOps();
    const regressPolls = pollCalls.filter((c) => c.sessionId === "acp-agy-regress");
    assert.deepEqual(
      regressPolls.map((p) => p.sinceSeq),
      [10, 0],
      "ACP must first ask sinceSeq=10, detect serverLastSeq=3 regression, and replay cleanly from sinceSeq=0",
    );
    snap = await bridge.getSnapshot();
    assert.deepEqual(
      snap.messagesBySession["acp-agy-regress"]?.map((m) => m.content),
      ["fresh authoritative prompt", "fresh authoritative reply"],
    );
    assert.ok(deletedKeys.includes("local:acp-agy-regress"));
    const replayedCache = await store.readSession("local", "acp-agy-regress");
    assert.equal(replayedCache?.watermark.lastSeq, 3);

    // Invariant 4: deleteSession cleans up session + affectedSessionIds
    await cacheAdapter.set(
      buildSessionHistoryCacheEntry({
        hostId: "local",
        sessionId: "acp-agy-child",
        protocol: "acp",
        messages: [makeMessage("ch-1", 1, "user", "child")],
        lastSeq: 1,
        now: () => 50_000,
      }),
    );
    const delRes = await bridge.deleteSession?.("acp-agy-cached", { immediate: true });
    assert.equal(delRes?.ok, true);
    await flushMicrotasks();
    await flushDiskOps();
    assert.equal(await store.readSession("local", "acp-agy-cached"), null);
    assert.equal(await store.readSession("local", "acp-agy-child"), null);

    // Invariant 4: removeHost clears host cache
    await bridge.removeHost("local");
    await flushMicrotasks();
    await flushDiskOps();
    assert.ok(clearedHosts.includes("local"));
    assert.equal(await store.readSession("local", "acp-agy-regress"), null);
  } finally {
    rmSync(metisHome, { recursive: true, force: true });
  }
});

test("5. Bridge Integration: cached DSH session opens in 0ms, reconciles on session.snapshot, and fails closed on conflicting tailMsgId", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-bridge-dsh-cache-"));
  try {
    const store = new SessionHistoryCacheStore({ metisHome });
    const { cacheApi, deletedKeys, flushDiskOps } = createStoreBackedCacheApi(store);
    const cacheAdapter = createElectronSessionHistoryCache(cacheApi, { now: () => 60_000 });

    // Seed cache for two DSH sessions: normal reconcile + conflicting tailMsgId
    await cacheAdapter.set(
      buildSessionHistoryCacheEntry({
        hostId: "local",
        sessionId: "dsh-ok",
        protocol: "dsh",
        messages: [
          makeMessage("m-1", 1, "user", "cached q1"),
          makeMessage("m-2", 2, "assistant", "cached a1"),
        ],
        asOfSeq: 2,
        updatedAtMs: 55_000,
        now: () => 55_000,
      }),
    );
    await cacheAdapter.set(
      buildSessionHistoryCacheEntry({
        hostId: "local",
        sessionId: "dsh-conflict",
        protocol: "dsh",
        messages: [
          makeMessage("stale-1", 1, "user", "stale q1"),
          makeMessage("stale-2", 2, "assistant", "stale a1"),
        ],
        asOfSeq: 2,
        updatedAtMs: 55_000,
        now: () => 55_000,
      }),
    );

    let streamListener: ((batch: ElectronStreamBatch) => void) | null = null;
    const followCalls: string[] = [];
    const followDeferred = deferred<{ ok: boolean; data?: unknown }>();
    let holdFollow = true;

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
              {
                sessionId: "dsh-ok",
                protocol: "dsh",
                engineId: "dsh",
                title: "DSH OK",
                cwd: "/repo/metis",
                state: "idle",
                archived: false,
                asOfSeq: 2,
                lastActivityMs: 55_000,
              },
              {
                sessionId: "dsh-conflict",
                protocol: "dsh",
                engineId: "dsh",
                title: "DSH Conflict",
                cwd: "/repo/metis",
                state: "idle",
                archived: false,
                asOfSeq: 2,
                lastActivityMs: 55_000,
              },
            ],
          },
        }),
      },
      sessions: {
        follow: async (req: { sessionId: string }) => {
          followCalls.push(req.sessionId);
          if (req.sessionId === "dsh-ok" && holdFollow) {
            return await followDeferred.promise;
          }
          return { ok: true, data: {} };
        },
        unfollow: async () => ({ ok: true, data: {} }),
      },
      models: { list: async () => ({ ok: true, data: { groups: [] } }) },
      stream: {
        onBatch: (listener: (batch: ElectronStreamBatch) => void) => {
          streamListener = listener;
          return () => {};
        },
      },
      cache: cacheApi,
    } as unknown as ElectronDesktopApi;

    const observedOkStatuses: string[] = [];
    const bridge = createElectronBridge(api, {
      sessionHistoryCache: cacheAdapter,
      prefetch: { enabled: false },
      followSnapshotGraceMs: 500,
      now: () => 60_000,
    });
    bridge.subscribe((snap) => {
      const st = snap.historyStatusBySession?.["dsh-ok"];
      if (st && observedOkStatuses[observedOkStatuses.length - 1] !== st) {
        observedOkStatuses.push(st);
      }
    });
    await flushMicrotasks();

    // Start selecting dsh-ok while sessions:follow is STILL in flight
    const selectPromise = bridge.selectSession("dsh-ok");
    // Immediately painted at 0ms from cache (zero loading skeleton!)
    let snap = await bridge.getSnapshot();
    assert.deepEqual(observedOkStatuses, ["ready"]);
    assert.deepEqual(
      snap.messagesBySession["dsh-ok"]?.map((m) => m.id),
      ["m-1", "m-2"],
    );
    assert.ok(followCalls.includes("dsh-ok"), "DSH must still open sessions:follow");

    // Authoritative session.snapshot arrives with newer seq 3 -> reconciles & updates cache
    streamListener?.({
      seq: 1,
      flushedAt: 60_000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "dsh-ok",
          timestamp: 60_000,
          payload: {
            asOfSeq: 3,
            running: false,
            records: [
              { seq: 1, time: 1100, event: { type: "user/message", data: { id: "m-1", content: "cached q1" } } },
              { seq: 2, time: 1200, event: { type: "assistant/message", data: { id: "m-2", content: "cached a1" } } },
              { seq: 3, time: 1300, event: { type: "user/message", data: { id: "m-3", content: "new q2" } } },
            ],
          },
        },
      ],
    });
    holdFollow = false;
    followDeferred.resolve({ ok: true, data: {} });
    await selectPromise;
    await flushMicrotasks();
    await flushDiskOps();

    snap = await bridge.getSnapshot();
    assert.equal(snap.messagesBySession["dsh-ok"]?.length, 3);
    const updatedOkCache = await store.readSession("local", "dsh-ok");
    assert.equal(updatedOkCache?.watermark.asOfSeq, 3);
    assert.equal(updatedOkCache?.messages.length, 3);

    // Select dsh-conflict -> renders cached immediately, then snapshot arrives with conflicting tailMsgId at seq 2
    await bridge.selectSession("dsh-conflict");
    streamListener?.({
      seq: 2,
      flushedAt: 61_000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "dsh-conflict",
          timestamp: 61_000,
          payload: {
            asOfSeq: 2,
            running: false,
            records: [
              { seq: 2, time: 2000, event: { type: "assistant/message", data: { id: "auth-2", content: "authoritative rewrite" } } },
            ],
          },
        },
      ],
    });
    await flushMicrotasks();
    await flushDiskOps();

    snap = await bridge.getSnapshot();
    assert.ok(deletedKeys.includes("local:dsh-conflict"), "stale DSH cache must be deleted on tailMsgId conflict");
    assert.deepEqual(
      snap.messagesBySession["dsh-conflict"]?.map((m) => m.content),
      ["authoritative rewrite"],
      "stale cached earlierPrefix must NOT survive fail-closed invalidation",
    );
    const rewrittenCache = await store.readSession("local", "dsh-conflict");
    assert.equal(rewrittenCache?.messages.length, 1);
    assert.equal((rewrittenCache?.messages[0] as MessageItem | undefined)?.content, "authoritative rewrite");
  } finally {
    rmSync(metisHome, { recursive: true, force: true });
  }
});

test("6. SessionHistoryCache round-trips M3 compaction and structured SystemContextNote fields intact", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-cache-m3-"));
  try {
    const store = new SessionHistoryCacheStore({ metisHome });
    const messages: MessageItem[] = [
      makeMessage("compact-acp-1-c1", 1, "user", "Compacted context", {
        compaction: {
          compactionId: "c1",
          beforeTokens: 84_000,
          afterTokens: 16_000,
          summary: "Compacted context",
        },
      }),
      makeMessage("sys-acp-1-2", 2, "user", "Rate limit warning", {
        systemContext: {
          label: "上下文压缩失败",
          detail: "Rate limit warning",
          severity: "warning",
          title: "上下文压缩失败",
          code: "COMPACTION_FAILED",
          actionUrl: "https://example.com/status",
          retryCommand: "/compact",
        },
      }),
    ];

    const entry = buildSessionHistoryCacheEntry({
      hostId: "local",
      sessionId: "acp-m3-cache",
      protocol: "acp",
      messages,
      lastSeq: 2,
      updatedAtMs: 12_000,
    });
    assert.equal(entry.messages.length, 2);
    assert.equal(await store.writeSession(entry), true);

    const restored = await store.readSession("local", "acp-m3-cache");
    assert.ok(restored);
    const [m1, m2] = restored.messages as MessageItem[];
    assert.deepEqual(m1?.compaction, {
      compactionId: "c1",
      beforeTokens: 84_000,
      afterTokens: 16_000,
      summary: "Compacted context",
    });
    assert.deepEqual(m2?.systemContext, {
      label: "上下文压缩失败",
      detail: "Rate limit warning",
      severity: "warning",
      title: "上下文压缩失败",
      code: "COMPACTION_FAILED",
      actionUrl: "https://example.com/status",
      retryCommand: "/compact",
    });
  } finally {
    rmSync(metisHome, { recursive: true, force: true });
  }
});
