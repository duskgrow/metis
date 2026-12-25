import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MetisNodeHandle } from "@metis/dsh-adapter";
import { METIS_CHIEF_ROUTES } from "@metis/protocol";
import type {
  HostSessionEventsResponse,
  HostSessionSummary,
} from "@metis/protocol/runtime";
import type {
  ChiefEventDto,
  ChiefEventsResponse,
  ChiefMemorySnapshot,
  ChiefMessageDto,
  ChiefRolloverDto,
  ChiefStateResponse,
  ChiefThreadDto,
  ChiefTimelineResponse,
} from "@metis/protocol/work";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  createNodeRpcAdapter,
  registerNativeIpc,
  type DesktopNodeItem,
  type NativeIpcMain,
  type NodeConnectionPoolLike,
} from "../dist/main.js";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  HostNode,
} from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/bridge/")
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return {
          url: pathToFileURL(fileURLToPath(candidate)).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { createElectronChiefActions, mergeChiefMessages } = await import(
  "../renderer/bridge/electron-chief-actions.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const {
  buildInitialLiveSnapshot,
  mergeNodeSessions,
  normalizeHostSessionSummaries,
} = await import("../renderer/bridge/electron-hydrate.ts");
const { normalizeSessions, normalizeWorkspaces } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);
const { normalizeAcpSessionSummary } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { cloneDesktopSnapshotShallow } = await import(
  "../renderer/bridge/snapshot-clone.ts"
);
const { createMockBridge } = await import(
  "../renderer/bridge/mock-bridge.ts"
);

function makeMemorySnapshot(overrides?: Partial<ChiefMemorySnapshot>): ChiefMemorySnapshot {
  return {
    schemaVersion: 1,
    userPreferences: ["保持回复简洁"],
    activeDecisions: [],
    openThreads: [],
    recentRolloverDigest: "上一轮摘要",
    ...overrides,
  };
}

function makeThread(overrides?: Partial<ChiefThreadDto>): ChiefThreadDto {
  return {
    id: "chief-local",
    activeSessionId: "ses-chief-1",
    activeEngine: "dsh",
    activeProvider: "anthropic",
    activeModel: "claude-sonnet-4-5",
    activeEffort: "medium",
    memorySnapshot: makeMemorySnapshot(),
    memoryUpdatedAt: "2026-12-25T01:00:00.000Z",
    memoryCoveredSeq: 2,
    contextWatermark: 0.25,
    rolloverCount: 0,
    lastWorkEventSeq: 3,
    lastWsCatalogHash: "ws-v1",
    revision: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T01:00:00.000Z",
    ...overrides,
  };
}

function makeMessage(seq: number, overrides?: Partial<ChiefMessageDto>): ChiefMessageDto {
  return {
    seq,
    id: `msg-${seq}`,
    threadId: "chief-local",
    kind: seq % 2 === 1 ? "user" : "assistant",
    role: seq % 2 === 1 ? "user" : "assistant",
    backingSessionId: "ses-chief-1",
    backingEventSeq: seq,
    turnId: `turn-${Math.ceil(seq / 2)}`,
    contentMd: `message ${seq}`,
    blocks: [],
    meta: {},
    createdAt: `2026-12-25T01:${String(seq).padStart(2, "0")}:00.000Z`,
    ...overrides,
  };
}

function makeOnlineSnapshot(nodeId = "local"): DesktopSnapshot {
  const snap = buildInitialLiveSnapshot();
  const host: HostNode = {
    id: nodeId,
    name: "Local",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:4781",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  };
  snap.hosts = [host];
  return snap;
}

function createFakeIpcMain() {
  const handlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
  const ipcMain: NativeIpcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const invoke = async <T = unknown>(channel: string, payload?: unknown): Promise<T> => {
    const fn = handlers.get(channel);
    assert.ok(fn, `expected handler for ${channel}`);
    return (await fn({}, payload)) as T;
  };
  return { ipcMain, handlers, invoke };
}

function createFakeRpcAdapter(
  fetchJson: (path: string, init?: RequestInit) => Promise<unknown>,
) {
  const node: DesktopNodeItem = {
    id: "remote-1",
    name: "Remote 1",
    kind: "direct",
    status: "online",
    baseUrl: "http://127.0.0.1:4999",
    authenticatedUrl: "http://127.0.0.1:4999/?token=test",
  };
  const handle = {
    nodeId: node.id,
    getState: () => "connected",
    onStateChange: () => () => {},
    onEvent: () => () => {},
    onDisconnect: () => () => {},
    invoke: async () => {
      throw new Error("unexpected rpc invoke");
    },
    openStream: () => {
      throw new Error("unexpected stream");
    },
    fetchJson,
    fetchText: async () => "",
    dispose: async () => {},
  } as unknown as MetisNodeHandle;

  const pool: NodeConnectionPoolLike = {
    connectNode: async () => handle,
    getNode: () => handle,
    listNodeIds: () => [node.id],
    disconnectNode: async () => {},
    dispose: async () => {},
  };

  const dir = mkdtempSync(join(tmpdir(), "metis-chief-rpc-"));
  const cfgStore = new DesktopConfigStore(join(dir, "desktop-config.json"));
  const adapter = createNodeRpcAdapter({
    getNodes: () => [node],
    getConfig: () => cfgStore.loadOrInit(),
    pool,
  });

  return {
    node,
    adapter,
    cleanup: async () => {
      await adapter.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

test("METIS_IPC_CHANNELS defines all 9 chief channels and registerNativeIpc forwards them", async () => {
  const expected: ReadonlyArray<readonly [string, string]> = [
    [METIS_IPC_CHANNELS.chiefState, "chief:state"],
    [METIS_IPC_CHANNELS.chiefTimeline, "chief:timeline"],
    [METIS_IPC_CHANNELS.chiefSend, "chief:send"],
    [METIS_IPC_CHANNELS.chiefConfig, "chief:config"],
    [METIS_IPC_CHANNELS.chiefCancel, "chief:cancel"],
    [METIS_IPC_CHANNELS.chiefEvents, "chief:events"],
    [METIS_IPC_CHANNELS.chiefMemoryGet, "chief:memoryGet"],
    [METIS_IPC_CHANNELS.chiefMemoryUpdate, "chief:memoryUpdate"],
    [METIS_IPC_CHANNELS.chiefRollover, "chief:rollover"],
  ];

  const chiefValues = Object.values(METIS_IPC_CHANNELS).filter((ch) =>
    ch.startsWith("metis:chief:"),
  );
  assert.equal(chiefValues.length, 9);
  assert.equal(new Set(chiefValues).size, 9);

  const dir = mkdtempSync(join(tmpdir(), "metis-chief-ipc-"));
  try {
    const configStore = new DesktopConfigStore(join(dir, "desktop-config.json"));
    const cfg = configStore.loadOrInit();
    const fakeIpc = createFakeIpcMain();
    const calls: Array<{ nodeId: string; method: string; params: unknown }> = [];
    const ipc = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      getSnapshot: () => ({
        deviceId: cfg.deviceId,
        deviceLabel: cfg.deviceLabel,
        publicKeyPem: cfg.publicKeyPem,
        hubUrl: cfg.hubUrl,
        hubConnected: false,
        activeNodeId: "local-private",
        nodes: [],
      }),
      refreshNodes: async () => {},
      nodeRpc: {
        call: async <T>(nodeId: string, method: string, params: unknown) => {
          calls.push({ nodeId, method, params });
          return { ok: true, data: { method } as T };
        },
      },
    });

    for (const [channel, expectedMethod] of expected) {
      assert.ok(fakeIpc.handlers.has(channel), `missing IPC handler ${channel}`);
      const missingNode = await fakeIpc.invoke<{ ok: boolean; code?: string }>(
        channel,
        {},
      );
      assert.equal(missingNode.ok, false);
      assert.equal(missingNode.code, "INVALID_REQUEST");

      const res = await fakeIpc.invoke<{ ok: boolean; data: { method: string } }>(
        channel,
        { nodeId: "node-a", marker: expectedMethod },
      );
      assert.equal(res.ok, true);
      assert.equal(res.data.method, expectedMethod);
    }

    assert.equal(calls.length, expected.length);
    assert.deepEqual(
      calls.map((c) => [c.nodeId, c.method]),
      expected.map(([, method]) => ["node-a", method]),
    );
    ipc.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node-rpc-dispatch routes all chief:* methods through createMetisChiefClient and rejects cwd/workspaceId on send", async () => {
  const requests: Array<{ path: string; method: string; body?: unknown }> = [];
  const thread = makeThread();
  const sampleMsg = makeMessage(1, { contentMd: "hello" });
  const rollover: ChiefRolloverDto = {
    id: "ro-1",
    threadId: thread.id,
    fromSessionId: "ses-chief-1",
    toSessionId: "ses-chief-2",
    fromEngine: "dsh",
    toEngine: "dsh",
    fromModel: "claude-sonnet-4-5",
    toModel: "claude-sonnet-4-5",
    reason: "manual",
    watermarkAtRollover: 0.25,
    summaryArtifactId: null,
    memorySnapshot: makeMemorySnapshot(),
    tailMessageSeq: 1,
    createdAt: "2026-12-25T01:10:00.000Z",
  };

  const rpc = await createFakeRpcAdapter(async (path, init) => {
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ path, method, body });

    if (path === METIS_CHIEF_ROUTES.state) {
      return {
        ok: true,
        supported: true,
        thread,
        status: "idle",
        activeDelegations: [],
        pendingAttentionCount: 0,
        latestSeq: 1,
      } satisfies ChiefStateResponse;
    }
    if (path.startsWith(METIS_CHIEF_ROUTES.timeline)) {
      return {
        ok: true,
        threadId: thread.id,
        messages: [sampleMsg],
        hasMoreBefore: true,
        latestSeq: 1,
        status: "idle",
      } satisfies ChiefTimelineResponse;
    }
    if (path === METIS_CHIEF_ROUTES.send) {
      return { ok: true, message: sampleMsg, turnId: "turn-1" };
    }
    if (path === METIS_CHIEF_ROUTES.config) {
      return { ok: true, thread, rolledOver: false, pendingRollover: false };
    }
    if (path === METIS_CHIEF_ROUTES.cancel) {
      return { ok: true, cancelled: true, target: "chief" };
    }
    if (path.startsWith(METIS_CHIEF_ROUTES.events)) {
      return {
        ok: true,
        events: [],
        latestEventSeq: 7,
        latestMessageSeq: 1,
        status: "idle",
      } satisfies ChiefEventsResponse;
    }
    if (path === METIS_CHIEF_ROUTES.memory && method === "GET") {
      return {
        ok: true,
        memorySnapshot: makeMemorySnapshot(),
        memoryUpdatedAt: thread.memoryUpdatedAt,
        memoryCoveredSeq: 2,
      };
    }
    if (path === METIS_CHIEF_ROUTES.memory && method === "POST") {
      return {
        ok: true,
        memorySnapshot: makeMemorySnapshot({ userPreferences: ["简洁", "先给结论"] }),
        memoryUpdatedAt: "2026-12-25T01:20:00.000Z",
      };
    }
    if (path === METIS_CHIEF_ROUTES.rollover) {
      return { ok: true, rollover, thread };
    }
    throw new Error(`unexpected path: ${method} ${path}`);
  });

  try {
    assert.equal((await rpc.adapter.call(rpc.node.id, "chief:state", {})).ok, true);
    assert.equal(
      (
        await rpc.adapter.call(rpc.node.id, "chief:timeline", {
          beforeSeq: 10,
          limit: 30,
        })
      ).ok,
      true,
    );
    const badSend = await rpc.adapter.call(rpc.node.id, "chief:send", {
      text: "hi",
      cwd: "/tmp/repo",
    });
    assert.equal(badSend.ok, false);
    assert.equal(badSend.code, "ERR_INVALID_INPUT");

    const badSendWs = await rpc.adapter.call(rpc.node.id, "chief:send", {
      text: "hi",
      workspaceId: "ws-1",
    });
    assert.equal(badSendWs.ok, false);
    assert.equal(badSendWs.code, "ERR_INVALID_INPUT");

    assert.equal(
      (
        await rpc.adapter.call(rpc.node.id, "chief:send", {
          text: "hello",
          idempotencyKey: "idk-1",
          viewportHint: { workspace: "metis", workTitle: "Phase 3A" },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rpc.adapter.call(rpc.node.id, "chief:config", {
          provider: "acp:codex",
          model: "gpt-5",
          effort: "high",
        })
      ).ok,
      true,
    );
    assert.equal(
      (await rpc.adapter.call(rpc.node.id, "chief:cancel", { childSessionId: "s-child" })).ok,
      true,
    );
    assert.equal(
      (
        await rpc.adapter.call(rpc.node.id, "chief:events", {
          afterSeq: 5,
          waitMs: 25000,
        })
      ).ok,
      true,
    );
    assert.equal((await rpc.adapter.call(rpc.node.id, "chief:memoryGet", {})).ok, true);
    assert.equal(
      (
        await rpc.adapter.call(rpc.node.id, "chief:memoryUpdate", {
          action: "add_preference",
          preference: "先给结论",
        })
      ).ok,
      true,
    );
    assert.equal(
      (await rpc.adapter.call(rpc.node.id, "chief:rollover", { reason: "manual" })).ok,
      true,
    );

    assert.deepEqual(
      requests.map((r) => [r.method, r.path]),
      [
        ["GET", "/api/metis/chief/state"],
        ["GET", "/api/metis/chief/timeline?beforeSeq=10&limit=30"],
        ["POST", "/api/metis/chief/send"],
        ["POST", "/api/metis/chief/config"],
        ["POST", "/api/metis/chief/cancel"],
        ["GET", "/api/metis/chief/events?afterSeq=5&waitMs=25000"],
        ["GET", "/api/metis/chief/memory"],
        ["POST", "/api/metis/chief/memory"],
        ["POST", "/api/metis/chief/rollover"],
      ],
    );
    assert.deepEqual(requests[2]?.body, {
      text: "hello",
      idempotencyKey: "idk-1",
      viewportHint: { workspace: "metis", workTitle: "Phase 3A" },
    });
  } finally {
    await rpc.cleanup();
  }
});

test("node-rpc-dispatch distinguishes legacy uncoded HTTP 404 from structured ERR_NOT_FOUND, 400, 409, and 503", async () => {
  let nextError: unknown = new Error("HTTP 404 Not Found");
  const rpc = await createFakeRpcAdapter(async () => {
    throw nextError;
  });

  try {
    // 1. Uncoded HTTP 404 -> read routes degrade to { ok: true, data: { supported: false } }
    for (const method of [
      "chief:state",
      "chief:timeline",
      "chief:events",
      "chief:memoryGet",
    ]) {
      const res = await rpc.adapter.call(rpc.node.id, method, {});
      assert.deepEqual(res, { ok: true, data: { supported: false } });
    }

    // 2. Router-level NOT_FOUND 404 also degrades read routes cleanly
    nextError = new Error(
      'HTTP 404 {"ok":false,"code":"NOT_FOUND","error":"Not found"}',
    );
    assert.deepEqual(await rpc.adapter.call(rpc.node.id, "chief:state", {}), {
      ok: true,
      data: { supported: false },
    });

    // 3. Uncoded 404 on write routes -> ok: false, CHIEF_UNSUPPORTED
    nextError = new Error("HTTP 404 Not Found");
    const writeRes = await rpc.adapter.call(rpc.node.id, "chief:send", {
      text: "hello",
    });
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.code, "CHIEF_UNSUPPORTED");

    // 4. Structured ERR_NOT_FOUND (HTTP 404) MUST NOT be misclassified as supported: false!
    nextError = new Error(
      'HTTP 404 {"ok":false,"code":"ERR_NOT_FOUND","error":"child session missing"}',
    );
    const structured404 = await rpc.adapter.call(rpc.node.id, "chief:state", {});
    assert.equal(structured404.ok, false);
    assert.equal(structured404.code, "ERR_NOT_FOUND");
    assert.equal(structured404.error, "child session missing");

    // 5. HTTP 400 / 409 / 503 MUST stay errors with exact codes.
    nextError = new Error(
      'HTTP 400 {"ok":false,"code":"ERR_INVALID_INPUT","error":"bad limit"}',
    );
    const err400 = await rpc.adapter.call(rpc.node.id, "chief:timeline", {});
    assert.equal(err400.ok, false);
    assert.equal(err400.code, "ERR_INVALID_INPUT");

    nextError = new Error(
      'HTTP 409 {"ok":false,"code":"ERR_CONFLICT","error":"rollover in progress"}',
    );
    const err409 = await rpc.adapter.call(rpc.node.id, "chief:rollover", {});
    assert.equal(err409.ok, false);
    assert.equal(err409.code, "ERR_CONFLICT");

    nextError = new Error(
      'HTTP 503 {"ok":false,"code":"UNAVAILABLE","error":"backing engine down"}',
    );
    const err503 = await rpc.adapter.call(rpc.node.id, "chief:state", {});
    assert.equal(err503.ok, false);
    assert.equal(err503.code, "UNAVAILABLE");
  } finally {
    await rpc.cleanup();
  }
});

test("delegatedByChief maps through unified, legacy DSH, ACP normalizers, and mergeNodeSessions", () => {
  const host: HostNode = {
    id: "local",
    name: "Local",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:4781",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  };
  const ws = normalizeWorkspaces({
    items: [{ id: "ws-1", title: "metis", path: "/repo/metis", sessionIds: ["u-1", "d-1"] }],
  });
  const snap = makeOnlineSnapshot("local");

  const unified = normalizeHostSessionSummaries(
    [
      {
        sessionId: "u-1",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/repo/metis",
        state: "running",
        archived: false,
        delegatedByChief: true,
      },
      {
        sessionId: "u-2",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/repo/metis",
        state: "idle",
        archived: false,
      },
    ],
    host,
    ws,
    snap,
  );
  assert.equal(unified.find((s) => s.id === "u-1")?.delegatedByChief, true);
  assert.equal(unified.find((s) => s.id === "u-2")?.delegatedByChief, undefined);

  const merged = mergeNodeSessions(
    unified,
    "local",
    [
      {
        ...unified[0]!,
        delegatedByChief: undefined,
      },
    ],
    snap,
  );
  assert.equal(merged.find((s) => s.id === "u-1")?.delegatedByChief, true);

  const legacyDsh = normalizeSessions(
    {
      sessions: [
        {
          id: "d-1",
          cwd: "/repo/metis",
          delegatedByChief: true,
        },
      ],
    },
    host,
    ws,
  );
  assert.equal(legacyDsh[0]?.delegatedByChief, true);

  const acpItem = normalizeAcpSessionSummary(
    {
      sessionId: "acp-codex-1",
      driverId: "codex",
      cwd: "/repo/metis",
      state: "running",
      delegatedByChief: true,
    },
    host,
  );
  assert.equal(acpItem?.delegatedByChief, true);
});

test("createElectronChiefActions handles hydration, optimistic send dedupe (event-before-response & response-before-event), beforeSeq pagination, all 8 event kinds, config switch, rollback, and dispose", async () => {
  const state = makeOnlineSnapshot("local");
  let emitCount = 0;
  const emit = () => {
    emitCount += 1;
  };
  let clockMs = Date.parse("2026-12-25T02:00:00.000Z");

  const thread = makeThread();
  const initialMsgs = [makeMessage(4), makeMessage(5)];
  let timelineCalls: Array<{ beforeSeq?: number; limit?: number }> = [];
  const eventsQueue: ChiefEventsResponse[] = [];
  const pollWaiters: Array<(res: ChiefEventsResponse) => void> = [];
  let sendDeferred:
    | {
        resolve: (value: { ok: true; data: { ok: true; message: ChiefMessageDto; turnId: string } }) => void;
      }
    | undefined;
  let sendMode: "deferred" | "ok" | "fail" = "deferred";
  let lastEventsQuery: { afterSeq?: number; waitMs?: number } | undefined;

  const api: ElectronDesktopApi = {
    chief: {
      state: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          thread,
          status: "idle",
          activeDelegations: [],
          pendingAttentionCount: 0,
          latestSeq: 5,
        },
      }),
      timeline: async (req) => {
        timelineCalls.push({ beforeSeq: req.beforeSeq, limit: req.limit });
        if (req.beforeSeq === 4) {
          return {
            ok: true,
            data: {
              ok: true,
              threadId: thread.id,
              messages: [makeMessage(2), makeMessage(3)],
              hasMoreBefore: false,
              latestSeq: 5,
              liveTurn: null,
              status: "idle",
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            threadId: thread.id,
            messages: initialMsgs,
            hasMoreBefore: true,
            latestSeq: 5,
            liveTurn: null,
            status: "idle",
          },
        };
      },
      send: async (req) => {
        if (sendMode === "fail") {
          return { ok: false, code: "ENGINE_ERROR", error: "network down" };
        }
        const confirmed = makeMessage(req.idempotencyKey === "k-before" ? 6 : 8, {
          kind: "user",
          role: "user",
          contentMd: req.text,
          meta: req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {},
        });
        if (sendMode === "deferred") {
          return await new Promise((resolve) => {
            sendDeferred = { resolve };
          });
        }
        return {
          ok: true,
          data: { ok: true, message: confirmed, turnId: "turn-ok" },
        };
      },
      config: async (req) => ({
        ok: true,
        data: {
          ok: true,
          thread: makeThread({
            activeEngine: req.provider?.startsWith("acp:") ? req.provider : "dsh",
            activeProvider: req.provider ?? "anthropic",
            activeModel: req.model ?? "claude-sonnet-4-5",
            activeEffort: req.effort ?? "high",
            rolloverCount: 1,
          }),
          rolledOver: true,
          pendingRollover: false,
        },
      }),
      cancel: async () => ({
        ok: true,
        data: { ok: true, cancelled: true, target: "chief" },
      }),
      events: async (req) => {
        lastEventsQuery = { afterSeq: req.afterSeq, waitMs: req.waitMs };
        if (eventsQueue.length > 0) {
          return { ok: true, data: eventsQueue.shift()! };
        }
        return await new Promise((resolve) => {
          pollWaiters.push((data) => resolve({ ok: true, data }));
        });
      },
      memoryGet: async () => ({
        ok: true,
        data: {
          ok: true,
          memorySnapshot: makeMemorySnapshot(),
          memoryUpdatedAt: thread.memoryUpdatedAt,
          memoryCoveredSeq: 5,
        },
      }),
      memoryUpdate: async (req) => ({
        ok: true,
        data: {
          ok: true,
          memorySnapshot: makeMemorySnapshot({
            userPreferences: req.preference ? ["保持回复简洁", req.preference] : [],
          }),
          memoryUpdatedAt: "2026-12-25T02:05:00.000Z",
        },
      }),
      rollover: async () => ({
        ok: true,
        data: {
          ok: true,
          rollover: {
            id: "ro-manual",
            threadId: thread.id,
            fromSessionId: "ses-chief-1",
            toSessionId: "ses-chief-2",
            fromEngine: "dsh",
            toEngine: "dsh",
            fromModel: "claude-sonnet-4-5",
            toModel: "claude-sonnet-4-5",
            reason: "manual",
            watermarkAtRollover: 0.4,
            summaryArtifactId: null,
            memorySnapshot: makeMemorySnapshot(),
            tailMessageSeq: 5,
            createdAt: "2026-12-25T02:06:00.000Z",
          },
          thread: makeThread({ activeSessionId: "ses-chief-2", rolloverCount: 2 }),
        },
      }),
    },
  };

  const controller = createElectronChiefActions(api, state, emit, {
    now: () => clockMs,
    pollIntervalMs: 0,
  });

  try {
    // 1. Pre-hydrate state & timeline
    await Promise.all([
      controller.loadChiefState("local"),
      controller.loadChiefTimeline("local", { limit: 60 }),
    ]);
    assert.equal(state.chiefByNode?.local?.supported, true);
    assert.equal(state.chiefByNode?.local?.hydration, "ready");
    assert.equal(state.chiefByNode?.local?.hasMoreBefore, true);
    assert.deepEqual(
      state.chiefByNode?.local?.messages.map((m) => m.seq),
      [4, 5],
    );
    assert.deepEqual(timelineCalls[0], { beforeSeq: undefined, limit: 60 });

    // 2. Start long-poll watcher (verifies default waitMs: 25000)
    controller.startChiefEvents("local");
    await waitForCondition(() => pollWaiters.length > 0);
    assert.equal(lastEventsQuery?.waitMs, 25_000);
    assert.equal(lastEventsQuery?.afterSeq, 0);

    // 3. Optimistic send where message_appended event arrives BEFORE send response
    const sendPromise = controller.sendChiefMessage("local", {
      text: "帮我检查进度",
      idempotencyKey: "k-before",
    });
    assert.equal(state.chiefByNode?.local?.messages.length, 3);
    assert.equal(state.chiefByNode?.local?.messages[2]?.meta.optimistic, true);

    const confirmedMsg = makeMessage(6, {
      kind: "user",
      role: "user",
      contentMd: "帮我检查进度",
      meta: { idempotencyKey: "k-before" },
    });
    const liveDeltaEvent: ChiefEventDto = {
      eventSeq: 2,
      kind: "live_turn_delta",
      timestamp: "2026-12-25T02:00:02.000Z",
      liveTurn: {
        turnId: "turn-3",
        status: "running",
        contentMd: "正在汇总",
        blocks: [],
        startedAt: "2026-12-25T02:00:02.000Z",
        updatedAt: "2026-12-25T02:00:02.000Z",
      },
    };
    const batch1: ChiefEventsResponse = {
      ok: true,
      events: [
        {
          eventSeq: 1,
          kind: "message_appended",
          timestamp: "2026-12-25T02:00:01.000Z",
          message: confirmedMsg,
        },
        liveDeltaEvent,
        // Duplicate eventSeq 1 MUST be ignored monotonically!
        {
          eventSeq: 1,
          kind: "message_appended",
          timestamp: "2026-12-25T02:00:01.000Z",
          message: makeMessage(99, { contentMd: "duplicate-must-ignore" }),
        },
      ],
      latestEventSeq: 2,
      latestMessageSeq: 6,
      status: "running",
    };
    pollWaiters.shift()!(batch1);
    await flushMicrotasks();

    // Still strictly 1 confirmed user msg #6 (zero dupes!) and liveTurn is streaming
    assert.deepEqual(
      state.chiefByNode?.local?.messages.map((m) => m.id),
      ["msg-4", "msg-5", "msg-6"],
    );
    assert.equal(state.chiefByNode?.local?.liveTurn?.contentMd, "正在汇总");
    assert.equal(state.chiefByNode?.local?.status, "running");

    // Now deferred send resolves -> still strictly 1 msg-6!
    sendDeferred!.resolve({
      ok: true,
      data: { ok: true, message: confirmedMsg, turnId: "turn-3" },
    });
    const sendRes = await sendPromise;
    assert.equal(sendRes.ok, true);
    assert.deepEqual(
      state.chiefByNode?.local?.messages.map((m) => m.id),
      ["msg-4", "msg-5", "msg-6"],
    );

    // 4. Upward beforeSeq pagination preserves liveTurn & status while prepending older messages!
    await controller.loadChiefTimeline("local", { beforeSeq: 4, limit: 2 });
    assert.deepEqual(
      state.chiefByNode?.local?.messages.map((m) => m.seq),
      [2, 3, 4, 5, 6],
    );
    assert.equal(state.chiefByNode?.local?.hasMoreBefore, false);
    assert.equal(state.chiefByNode?.local?.liveTurn?.contentMd, "正在汇总");
    assert.equal(state.chiefByNode?.local?.status, "running");

    // 5. Remaining event kinds: message_updated, live_turn_cleared, delegation_updated, state_changed, rollover_started, rollover_completed
    const updatedMsg = makeMessage(6, {
      kind: "user",
      role: "user",
      contentMd: "帮我检查进度（已补充）",
      meta: { idempotencyKey: "k-before" },
    });
    const roCompleted: ChiefRolloverDto = {
      id: "ro-ev-1",
      threadId: thread.id,
      fromSessionId: "ses-chief-1",
      toSessionId: "ses-chief-sw",
      fromEngine: "dsh",
      toEngine: "acp:codex",
      fromModel: "claude-sonnet-4-5",
      toModel: "gpt-5",
      reason: "engine_switch",
      watermarkAtRollover: 0.35,
      summaryArtifactId: null,
      memorySnapshot: makeMemorySnapshot(),
      tailMessageSeq: 6,
      createdAt: "2026-12-25T02:02:00.000Z",
    };
    await waitForCondition(() => pollWaiters.length > 0);
    const nextWaiter = pollWaiters.shift()!;
    nextWaiter({
      ok: true,
      events: [
        {
          eventSeq: 3,
          kind: "message_updated",
          timestamp: "2026-12-25T02:01:00.000Z",
          message: updatedMsg,
        },
        {
          eventSeq: 4,
          kind: "live_turn_cleared",
          timestamp: "2026-12-25T02:01:05.000Z",
          liveTurn: null,
        },
        {
          eventSeq: 5,
          kind: "delegation_updated",
          timestamp: "2026-12-25T02:01:10.000Z",
          activeDelegations: [
            {
              childSessionId: "child-1",
              roleId: "worker",
              workspace: "metis",
              status: "running",
            },
          ],
        },
        {
          eventSeq: 6,
          kind: "rollover_started",
          timestamp: "2026-12-25T02:01:20.000Z",
          status: "rolling_over",
        },
        {
          eventSeq: 7,
          kind: "message_appended",
          timestamp: "2026-12-25T02:01:59.000Z",
          message: makeMessage(7, {
            kind: "rollover_marker",
            role: "system",
            contentMd: "已平滑切换引擎",
          }),
        },
        {
          eventSeq: 8,
          kind: "rollover_completed",
          timestamp: "2026-12-25T02:02:00.000Z",
          rollover: roCompleted,
          thread: makeThread({ activeEngine: "acp:codex", activeSessionId: "ses-chief-sw" }),
          status: "idle",
        },
        {
          eventSeq: 9,
          kind: "state_changed",
          timestamp: "2026-12-25T02:02:01.000Z",
          pendingAttentionCount: 2,
          status: "idle",
        },
      ],
      latestEventSeq: 9,
      latestMessageSeq: 7,
      status: "idle",
    });
    await flushMicrotasks();

    assert.equal(state.chiefByNode?.local?.messages.find((m) => m.seq === 6)?.contentMd, "帮我检查进度（已补充）");
    assert.equal(state.chiefByNode?.local?.liveTurn, null);
    assert.equal(state.chiefByNode?.local?.activeDelegations.length, 1);
    assert.equal(state.chiefByNode?.local?.messages.some((m) => m.kind === "rollover_marker"), true);
    assert.equal(state.chiefByNode?.local?.recentRollovers?.[0]?.id, "ro-ev-1");
    assert.equal(state.chiefByNode?.local?.pendingAttentionCount, 2);
    assert.equal(state.chiefByNode?.local?.error, null);

    // 6. Response-before-event optimistic send dedupe (zero duplicate user messages)
    sendMode = "ok";
    const respFirstMsg = makeMessage(8, {
      kind: "user",
      role: "user",
      contentMd: "先响应后推事件",
      meta: { idempotencyKey: "k-after" },
    });
    const respFirst = await controller.sendChiefMessage!("local", {
      text: "先响应后推事件",
      idempotencyKey: "k-after",
    });
    assert.equal(respFirst.ok, true);
    await waitForCondition(() => pollWaiters.length > 0);
    pollWaiters.shift()!({
      ok: true,
      events: [
        {
          eventSeq: 10,
          kind: "message_appended",
          timestamp: "2026-12-25T02:02:05.000Z",
          message: respFirstMsg,
        },
        {
          eventSeq: 11,
          kind: "state_changed",
          timestamp: "2026-12-25T02:02:06.000Z",
          status: "idle",
        },
      ],
      latestEventSeq: 11,
      latestMessageSeq: 8,
      status: "idle",
    });
    await flushMicrotasks();
    assert.equal(
      state.chiefByNode?.local?.messages.filter((m) => m.id === "msg-8").length,
      1,
    );
    assert.equal(
      state.chiefByNode?.local?.messages.filter(
        (m) => m.meta.idempotencyKey === "k-after",
      ).length,
      1,
    );
    assert.equal(
      state.chiefByNode?.local?.messages.some((m) => m.meta.optimistic === true),
      false,
    );

    // 7. Config switch updates thread with zero error banner
    const cfgRes = await controller.updateChiefConfig!("local", {
      provider: "acp:codex",
      model: "gpt-5",
      effort: "high",
    });
    assert.equal(cfgRes.ok, true);
    assert.equal(state.chiefByNode?.local?.thread?.activeEngine, "acp:codex");
    assert.equal(state.chiefByNode?.local?.error, null);

    // 7. Send failure rolls back optimistic message cleanly
    sendMode = "fail";
    const beforeCount = state.chiefByNode?.local?.messages.length ?? 0;
    const failRes = await controller.sendChiefMessage!("local", {
      text: "should fail",
      idempotencyKey: "k-fail",
    });
    assert.equal(failRes.ok, false);
    assert.equal(state.chiefByNode?.local?.messages.length, beforeCount);
    assert.ok(state.chiefByNode?.local?.error);

    // 8. Memory get/update, cancel, manual rollover
    assert.equal((await controller.getChiefMemory!("local")).ok, true);
    const memUp = await controller.updateChiefMemory!("local", {
      action: "add_preference",
      preference: "先说结论",
    });
    assert.equal(memUp.ok, true);
    assert.deepEqual(
      state.chiefByNode?.local?.thread?.memorySnapshot.userPreferences,
      ["保持回复简洁", "先说结论"],
    );
    assert.equal((await controller.cancelChief!("local")).ok, true);
    assert.equal((await controller.rolloverChief!("local", { reason: "manual" })).ok, true);
    assert.equal(state.chiefByNode?.local?.recentRollovers?.[0]?.id, "ro-manual");

    // 9. snapshot-clone isolates chiefByNode
    const cloned = cloneDesktopSnapshotShallow(state);
    assert.notEqual(cloned.chiefByNode?.local, state.chiefByNode?.local);
    assert.notEqual(
      cloned.chiefByNode?.local?.messages,
      state.chiefByNode?.local?.messages,
    );
    assert.equal(cloned.chiefByNode?.local?.messages.length, state.chiefByNode?.local?.messages.length);

    // 10. Dispose stops watcher and discards late in-flight poll response
    controller.dispose();
    assert.equal(controller.isWatching("local"), false);
    const emitsBeforeLate = emitCount;
    const lateWaiter = pollWaiters.shift();
    if (lateWaiter) {
      lateWaiter({
        ok: true,
        events: [
          {
            eventSeq: 99,
            kind: "message_appended",
            timestamp: "2026-12-25T02:10:00.000Z",
            message: makeMessage(99, { contentMd: "late-after-dispose" }),
          },
        ],
        latestEventSeq: 99,
        latestMessageSeq: 99,
        status: "idle",
      });
    }
    await flushMicrotasks();
    assert.equal(emitCount, emitsBeforeLate);
    assert.equal(state.chiefByNode?.local?.latestEventSeq, 11);
    assert.ok(mergeChiefMessages([], [makeMessage(1)]).maxRealSeq === 1);
  } finally {
    controller.dispose();
  }
});

test("createElectronBridge auto pre-hydrates Chief state/timeline, starts events watcher, and stops watcher on offline", async () => {
  const seenCalls: string[] = [];
  let streamListener: ((batch: { seq: number; flushedAt: number; events: Array<{ type: string; timestamp: number; payload: unknown }> }) => void) | undefined;
  let resolveEventPoll: ((res: { ok: true; data: ChiefEventsResponse }) => void) | undefined;
  let eventsCallCount = 0;

  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "Local", kind: "local-private", status: "online" },
          ],
        },
      }),
    },
    config: {
      get: async () => ({ ok: true, data: {} }),
      update: async () => ({ ok: true, data: {} }),
    },
    view: {
      getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
      setZoom: async (req) => ({ ok: true, data: req }),
    },
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: { path: null } }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessions: async () => ({ ok: true, data: { sessions: [] } }),
      sessionEvents: async () => ({
        ok: true,
        data: { sessionId: "s", protocol: "dsh", events: [], lastSeq: 0, hasMore: false },
      }),
    },
    models: {
      list: async () => ({ ok: true, data: { providers: [] } }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    settings: {
      describe: async () => ({ ok: true, data: {} }),
      update: async () => ({ ok: true, data: {} }),
      mutate: async () => ({ ok: true, data: {} }),
    },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    chief: {
      state: async () => {
        seenCalls.push("state");
        return {
          ok: true,
          data: {
            ok: true,
            supported: true,
            thread: makeThread(),
            status: "idle",
            activeDelegations: [],
            pendingAttentionCount: 0,
            latestSeq: 1,
          },
        };
      },
      timeline: async (req) => {
        seenCalls.push(`timeline:${String(req.limit ?? "")}`);
        return {
          ok: true,
          data: {
            ok: true,
            threadId: "chief-local",
            messages: [makeMessage(1)],
            hasMoreBefore: false,
            latestSeq: 1,
            liveTurn: null,
            status: "idle",
          },
        };
      },
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => {
        eventsCallCount += 1;
        seenCalls.push("events");
        return await new Promise((resolve) => {
          resolveEventPoll = resolve;
        });
      },
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
    stream: {
      onBatch: (listener) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
    },
  };

  const bridge = createElectronBridge(api, { longPollWaitMs: 100 });
  await flushMicrotasks(12);

  const snap = await bridge.getSnapshot();
  assert.equal(snap.chiefByNode?.local?.hydration, "ready");
  assert.equal(snap.chiefByNode?.local?.messages.length, 1);
  assert.ok(seenCalls.includes("state"));
  assert.ok(seenCalls.includes("timeline:60"));
  assert.equal(eventsCallCount, 1);

  // Transition host offline -> watcher must stop and ignore late poll responses!
  streamListener?.({
    seq: 1,
    flushedAt: Date.now(),
    events: [
      {
        type: "workbench:snapshot",
        timestamp: Date.now(),
        payload: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "Local", kind: "local-private", status: "offline" },
          ],
        },
      },
    ],
  });
  resolveEventPoll?.({
    ok: true,
    data: {
      ok: true,
      events: [
        {
          eventSeq: 5,
          kind: "message_appended",
          timestamp: "2026-12-25T02:20:00.000Z",
          message: makeMessage(2),
        },
      ],
      latestEventSeq: 5,
      latestMessageSeq: 2,
      status: "idle",
    },
  });
  await flushMicrotasks(8);
  assert.equal(eventsCallCount, 1);
  const offlineSnap = await bridge.getSnapshot();
  // Cached history preserved and late post-offline poll event dropped.
  assert.equal(offlineSnap.chiefByNode?.local?.messages.length, 1);
  assert.equal(offlineSnap.chiefByNode?.local?.latestEventSeq, 0);
});

test("createElectronChiefActions degrades cleanly to supported: false when legacy node responds unsupported", async () => {
  const state = makeOnlineSnapshot("legacy-node");
  const api: ElectronDesktopApi = {
    chief: {
      state: async () => ({ ok: true, data: { supported: false } }),
      timeline: async () => ({ ok: true, data: { supported: false } }),
      send: async () => ({ ok: false, code: "CHIEF_UNSUPPORTED", error: "unsupported" }),
      config: async () => ({ ok: false, code: "CHIEF_UNSUPPORTED", error: "unsupported" }),
      cancel: async () => ({ ok: false, code: "CHIEF_UNSUPPORTED", error: "unsupported" }),
      events: async () => ({ ok: true, data: { supported: false } }),
      memoryGet: async () => ({ ok: true, data: { supported: false } }),
      memoryUpdate: async () => ({ ok: false, code: "CHIEF_UNSUPPORTED", error: "unsupported" }),
      rollover: async () => ({ ok: false, code: "CHIEF_UNSUPPORTED", error: "unsupported" }),
    },
  };
  const controller = createElectronChiefActions(api, state, () => {});
  await controller.loadChiefState("legacy-node");
  assert.equal(state.chiefByNode?.["legacy-node"]?.supported, false);
  assert.equal(state.chiefByNode?.["legacy-node"]?.hydration, "ready");
  assert.equal(state.chiefByNode?.["legacy-node"]?.error, null);
  controller.startChiefEvents("legacy-node");
  assert.equal(controller.isWatching("legacy-node"), false);
  controller.dispose();
});

test("createMockBridge chief actions cover normal, empty, hydrating, and offline fixtures", async () => {
  // normal fixture
  const normal = createMockBridge("normal");
  const normalSnap = await normal.getSnapshot();
  const localChief = normalSnap.chiefByNode?.local;
  assert.ok(localChief);
  assert.equal(localChief.supported, true);
  assert.equal(localChief.hydration, "ready");
  assert.ok(localChief.messages.some((m) => m.kind === "delegation_card"));
  assert.ok(localChief.messages.some((m) => m.kind === "work_card"));
  assert.ok((localChief.thread?.memorySnapshot.userPreferences.length ?? 0) > 0);

  const sendRes = await normal.sendChiefMessage!("local", {
    text: "帮我看看当前进度",
    viewportHint: { workspace: "metis" },
  });
  assert.equal(sendRes.ok, true);
  const afterSend = (await normal.getSnapshot()).chiefByNode!.local!;
  const lastAssistant = [...afterSend.messages].reverse().find((m) => m.role === "assistant");
  assert.ok(lastAssistant?.contentMd.includes("metis"));

  // cross-engine config switch records quiet rollover_marker with zero error banner
  const cfgRes = await normal.updateChiefConfig!("local", {
    provider: "acp:codex",
    model: "gpt-5",
  });
  assert.equal(cfgRes.ok, true);
  const afterSwitch = (await normal.getSnapshot()).chiefByNode!.local!;
  assert.equal(afterSwitch.error, null);
  assert.equal(afterSwitch.thread?.activeEngine, "acp:codex");
  assert.ok(afterSwitch.messages.some((m) => m.kind === "rollover_marker"));
  assert.equal((afterSwitch.recentRollovers?.length ?? 0) >= 1, true);

  // memory update mutates memorySnapshot cleanly
  const addPref = await normal.updateChiefMemory!("local", {
    action: "add_preference",
    preference: "优先使用 TypeScript 严格模式",
  });
  assert.equal(addPref.ok, true);
  assert.ok(addPref.data?.memorySnapshot.userPreferences.includes("优先使用 TypeScript 严格模式"));
  const cleared = await normal.updateChiefMemory!("local", { action: "clear_digest" });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.data?.memorySnapshot.recentRolloverDigest, "");

  // empty fixture
  const empty = createMockBridge("empty");
  const emptyChief = (await empty.getSnapshot()).chiefByNode?.local;
  assert.equal(emptyChief?.hydration, "ready");
  assert.equal(emptyChief?.messages.length, 0);

  // hydrating fixture starts loading and transitions cleanly to ready
  const hydrating = createMockBridge("hydrating");
  const hydratingInitial = (await hydrating.getSnapshot()).chiefByNode?.local;
  assert.equal(hydratingInitial?.hydration, "loading");
  let hydratedSnap: DesktopSnapshot | undefined;
  const unsub = hydrating.subscribe((s) => {
    hydratedSnap = s;
  });
  await new Promise((resolve) => setTimeout(resolve, 220));
  unsub();
  assert.equal(hydratedSnap?.chiefByNode?.local?.hydration, "ready");
  assert.ok((hydratedSnap?.chiefByNode?.local?.messages.length ?? 0) > 0);

  // offline fixture preserves cached read-only history and rejects writes cleanly
  const offline = createMockBridge("offline");
  const offlineChief = (await offline.getSnapshot()).chiefByNode?.["nix-home"];
  assert.ok(offlineChief);
  assert.equal(offlineChief.hydration, "ready");
  assert.ok(offlineChief.messages.length > 0);
  const offlineSend = await offline.sendChiefMessage!("nix-home", { text: "ping" });
  assert.equal(offlineSend.ok, false);
  assert.equal(
    (await offline.getSnapshot()).chiefByNode?.["nix-home"]?.messages.length,
    offlineChief.messages.length,
  );
});

test("Regression (#2): server restart cursor reset and ring-buffer message gap recovery", async () => {
  const state = makeOnlineSnapshot("local");
  const timelineQueries: Array<{ beforeSeq?: number; afterSeq?: number; limit?: number }> = [];
  const eventsAfterSeqs: number[] = [];
  let stateCallCount = 0;

  const eventsQueue: ChiefEventsResponse[] = [
    // Poll 1: normal event bringing latestEventSeq=10, latestMessageSeq=5
    {
      ok: true,
      events: [
        {
          eventSeq: 10,
          kind: "message_appended",
          timestamp: "2026-12-25T02:00:00.000Z",
          message: makeMessage(5),
        },
      ],
      latestEventSeq: 10,
      latestMessageSeq: 5,
      status: "idle",
    },
    // Poll 2: server restart resets eventSeq to 2 (< 10)
    {
      ok: true,
      events: [],
      latestEventSeq: 2,
      latestMessageSeq: 5,
      status: "idle",
    },
    // Poll 3: ring-buffer / offline message gap (latestMessageSeq=8 > latestSeq=5, events empty)
    {
      ok: true,
      events: [],
      latestEventSeq: 6,
      latestMessageSeq: 8,
      status: "idle",
    },
  ];

  const api: ElectronDesktopApi = {
    chief: {
      state: async () => {
        stateCallCount += 1;
        return {
          ok: true,
          data: {
            ok: true,
            supported: true,
            thread: makeThread(),
            status: "idle",
            activeDelegations: [],
            pendingAttentionCount: 0,
            latestSeq: state.chiefByNode?.local?.latestSeq ?? 5,
          },
        };
      },
      timeline: async (req) => {
        timelineQueries.push({
          beforeSeq: req.beforeSeq,
          afterSeq: req.afterSeq,
          limit: req.limit,
        });
        if (req.afterSeq === 5 && stateCallCount >= 1 && eventsAfterSeqs.length >= 3) {
          // Gap recovery response returning missing persisted messages 6, 7, 8
          return {
            ok: true,
            data: {
              ok: true,
              threadId: "chief-local",
              messages: [makeMessage(6), makeMessage(7), makeMessage(8)],
              hasMoreBefore: false,
              latestSeq: 8,
              status: "idle",
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            threadId: "chief-local",
            messages: [],
            hasMoreBefore: false,
            latestSeq: 5,
            status: "idle",
          },
        };
      },
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async (req) => {
        eventsAfterSeqs.push(req.afterSeq ?? 0);
        const next = eventsQueue.shift();
        if (next) return { ok: true, data: next };
        return await new Promise(() => {});
      },
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
  };

  const controller = createElectronChiefActions(api, state, () => {}, {
    pollIntervalMs: 1,
    eventsWaitMs: 100,
  });
  try {
    controller.startChiefEvents("local");
    await waitForCondition(() => eventsAfterSeqs.length >= 4, 1_500);
    await flushMicrotasks(8);

    // Cursor reset triggered poll with reset cursor 2 (not stalled at 10!)
    assert.deepEqual(eventsAfterSeqs.slice(0, 4), [0, 10, 2, 6]);
    // Server restart triggered loadChiefState + loadChiefTimeline({ afterSeq: 5 })
    assert.ok(stateCallCount >= 1, "cursor reset must call loadChiefState");
    assert.ok(
      timelineQueries.filter((q) => q.afterSeq === 5).length >= 2,
      "both restart reset and message gap must fetch timeline afterSeq=5",
    );
    // Missing messages 6, 7, 8 were fetched and merged (never silently skipped!)
    assert.deepEqual(
      state.chiefByNode?.local?.messages.map((m) => m.seq),
      [5, 6, 7, 8],
    );
    assert.equal(state.chiefByNode?.local?.latestSeq, 8);
  } finally {
    controller.dispose();
  }
});

test("Regression (#4, #5, Minor #2, Minor #3): loadChiefState loading guard, monotonic beforeSeq/hasMoreBefore, clearNode guard, and fast-settled send", async () => {
  const state = makeOnlineSnapshot("local");
  let resolveState!: (v: { ok: true; data: ChiefStateResponse }) => void;
  let resolveBefore1!: (v: { ok: true; data: ChiefTimelineResponse }) => void;
  let resolveBefore2!: (v: { ok: true; data: ChiefTimelineResponse }) => void;
  let resolveTailRefresh!: (v: { ok: true; data: ChiefTimelineResponse }) => void;
  let resolveSend!: (v: { ok: true; data: { ok: true; message: ChiefMessageDto; turnId: string } }) => void;
  let stateLatestSeq = 5;
  let timelineMode: "initial" | "before1" | "before2" | "tail" | "deferred-empty" = "initial";

  const api: ElectronDesktopApi = {
    chief: {
      state: async () => {
        if (stateLatestSeq === -1) {
          return await new Promise((resolve) => {
            resolveState = resolve;
          });
        }
        return {
          ok: true,
          data: {
            ok: true,
            supported: true,
            thread: makeThread(),
            status: "idle",
            activeDelegations: [],
            pendingAttentionCount: 0,
            latestSeq: stateLatestSeq,
          },
        };
      },
      timeline: async (req) => {
        if (timelineMode === "before1") {
          timelineMode = "before2";
          return await new Promise((resolve) => {
            resolveBefore1 = resolve;
          });
        }
        if (timelineMode === "before2") {
          return await new Promise((resolve) => {
            resolveBefore2 = resolve;
          });
        }
        if (timelineMode === "tail") {
          return await new Promise((resolve) => {
            resolveTailRefresh = resolve;
          });
        }
        if (timelineMode === "deferred-empty") {
          return await new Promise((resolve) => {
            resolveTailRefresh = resolve;
          });
        }
        void req;
        return {
          ok: true,
          data: {
            ok: true,
            threadId: "chief-local",
            messages: [makeMessage(4), makeMessage(5)],
            hasMoreBefore: true,
            latestSeq: 5,
            status: "idle",
          },
        };
      },
      send: async () =>
        await new Promise((resolve) => {
          resolveSend = resolve;
        }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => await new Promise(() => {}),
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
  };

  const controller = createElectronChiefActions(api, state, () => {});
  try {
    // 1. (#4) loadChiefState finishing before timeline with latestSeq > 0 stays "loading"
    await controller.loadChiefState("local");
    assert.equal(state.chiefByNode?.local?.hydration, "loading");
    assert.equal(state.chiefByNode?.local?.latestSeq, 5);

    // Genuinely empty host (latestSeq === 0) transitions cleanly to "ready"
    state.hosts.push({
      id: "empty-host",
      name: "Empty",
      isLocal: false,
      status: "online",
      endpoint: "http://127.0.0.1:4782",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
    });
    stateLatestSeq = 0;
    await controller.loadChiefState("empty-host");
    assert.equal(state.chiefByNode?.["empty-host"]?.hydration, "ready");

    // 2. (#5) Initial timeline + out-of-order beforeSeq + monotonic hasMoreBefore
    await controller.loadChiefTimeline("local", { limit: 60 });
    assert.equal(state.chiefByNode?.local?.hydration, "ready");
    assert.equal(state.chiefByNode?.local?.hasMoreBefore, true);

    timelineMode = "before1";
    const pBefore1 = controller.loadChiefTimeline("local", { beforeSeq: 4, limit: 2 });
    const pBefore2 = controller.loadChiefTimeline("local", { beforeSeq: 3, limit: 2 });
    // Newer beforeSeq resolves first: reaches seq 2 with hasMoreBefore: false
    resolveBefore2({
      ok: true,
      data: {
        ok: true,
        threadId: "chief-local",
        messages: [makeMessage(2), makeMessage(3)],
        hasMoreBefore: false,
        latestSeq: 5,
        status: "idle",
      },
    });
    await pBefore2;
    assert.equal(state.chiefByNode?.local?.hasMoreBefore, false);

    // Stale before1 resolves late claiming hasMoreBefore: true -> MUST be ignored
    resolveBefore1({
      ok: true,
      data: {
        ok: true,
        threadId: "chief-local",
        messages: [makeMessage(2)],
        hasMoreBefore: true,
        latestSeq: 5,
        status: "idle",
      },
    });
    await pBefore1;
    assert.equal(state.chiefByNode?.local?.hasMoreBefore, false);

    // Tail refresh resolves claiming hasMoreBefore: true while earlier msgs are loaded -> MUST stay false!
    timelineMode = "tail";
    const pTail = controller.loadChiefTimeline("local", { limit: 2 });
    resolveTailRefresh({
      ok: true,
      data: {
        ok: true,
        threadId: "chief-local",
        messages: [makeMessage(4), makeMessage(5)],
        hasMoreBefore: true,
        latestSeq: 5,
        status: "idle",
      },
    });
    await pTail;
    assert.equal(state.chiefByNode?.local?.hasMoreBefore, false);

    // 3. (Minor #3) sendChiefMessage does not force running when latestEventSeq advanced during send
    const sendPromise = controller.sendChiefMessage("local", {
      text: "fast fail turn",
      idempotencyKey: "k-fast-fail",
    });
    // Simulate fast-settled event advancing latestEventSeq while keeping status idle
    state.chiefByNode!.local = {
      ...state.chiefByNode!.local!,
      latestEventSeq: 9,
      status: "idle",
    };
    resolveSend({
      ok: true,
      data: {
        ok: true,
        turnId: "t-fast",
        message: makeMessage(6, {
          kind: "user",
          role: "user",
          contentMd: "fast fail turn",
          meta: { idempotencyKey: "k-fast-fail" },
        }),
      },
    });
    await sendPromise;
    assert.equal(state.chiefByNode?.local?.status, "idle");

    // 4. (Minor #2) in-flight loadChiefState resolving after clearNode does NOT resurrect entry
    state.hosts.push({
      id: "temp-host",
      name: "Temp",
      isLocal: false,
      status: "online",
      endpoint: "http://127.0.0.1:4783",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
    });
    stateLatestSeq = -1;
    const pTempState = controller.loadChiefState("temp-host");
    controller.clearNode("temp-host");
    assert.equal("temp-host" in (state.chiefByNode ?? {}), false);
    resolveState({
      ok: true,
      data: {
        ok: true,
        supported: true,
        thread: makeThread({ id: "chief-temp" }),
        status: "idle",
        activeDelegations: [],
        pendingAttentionCount: 0,
        latestSeq: 0,
      },
    });
    await pTempState;
    assert.equal("temp-host" in (state.chiefByNode ?? {}), false);
  } finally {
    controller.dispose();
  }
});

test("Regression (Minor #2): applyCoordinator stops Chief long-poll when host becomes hidden", async () => {
  let streamListener: ((batch: { seq: number; flushedAt: number; events: Array<{ type: string; timestamp: number; payload?: unknown }> }) => void) | undefined;
  let eventsCallCount = 0;
  let resolvePoll: ((v: unknown) => void) | undefined;

  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "Local", kind: "local-private", lifecycle: "primary", status: "online" },
          ],
        },
      }),
    },
    config: {
      get: async () => ({ ok: true, data: {} }),
      update: async () => ({ ok: true, data: {} }),
    },
    view: {
      getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
      setZoom: async (req) => ({ ok: true, data: req }),
    },
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: { path: null } }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessions: async () => ({ ok: true, data: { sessions: [] } }),
      sessionEvents: async () => ({
        ok: true,
        data: { sessionId: "s", protocol: "dsh", events: [], lastSeq: 0, hasMore: false },
      }),
    },
    models: {
      list: async () => ({ ok: true, data: { providers: [] } }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    settings: {
      describe: async () => ({ ok: true, data: {} }),
      update: async () => ({ ok: true, data: {} }),
      mutate: async () => ({ ok: true, data: {} }),
    },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    hosts: {
      add: async () => ({ ok: false, error: "unused" }),
      remove: async () => ({ ok: false, error: "unused" }),
      hide: async () => ({
        ok: true,
        data: {
          config: { hiddenNodeIds: ["local"] },
          snapshot: {
            deviceId: "dev-1",
            publicKeyPem: "pk",
            hubConnected: false,
            nodes: [
              { id: "local", name: "Local", kind: "local-private", status: "online" },
            ],
          },
        },
      }),
      unhide: async () => ({ ok: false, error: "unused" }),
      reconnect: async () => ({ ok: false, error: "unused" }),
      resync: async () => ({ ok: false, error: "unused" }),
    },
    chief: {
      state: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          thread: makeThread(),
          status: "idle",
          activeDelegations: [],
          pendingAttentionCount: 0,
          latestSeq: 1,
        },
      }),
      timeline: async () => ({
        ok: true,
        data: {
          ok: true,
          threadId: "chief-local",
          messages: [makeMessage(1)],
          hasMoreBefore: false,
          latestSeq: 1,
          status: "idle",
        },
      }),
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => {
        eventsCallCount += 1;
        return await new Promise((resolve) => {
          resolvePoll = resolve;
        });
      },
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
    stream: {
      onBatch: (listener) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
    },
  };

  const bridge = createElectronBridge(api, { longPollWaitMs: 100 });
  await flushMicrotasks(12);
  assert.equal(eventsCallCount, 1);

  // Host remains online but transitions lifecycle -> hidden via hideHost
  void streamListener;
  await bridge.hideHost("local");
  resolvePoll?.({
    ok: true,
    data: {
      ok: true,
      events: [],
      latestEventSeq: 1,
      latestMessageSeq: 1,
      status: "idle",
    },
  });
  await flushMicrotasks(10);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(eventsCallCount, 1, "Chief long-poll must stop when host becomes hidden");
});

test("Regression (Major #2 & #3): ring-buffer eviction recovers missing seq despite bumped latestSeq, deduplicates catch-up, and timeline failure exits loading", async () => {
  const state = makeOnlineSnapshot("local");
  const timelineAfterSeqs: number[] = [];
  let resolveCatchUp: ((v: { ok: true; data: ChiefTimelineResponse }) => void) | undefined;
  let timelineShouldFail: "none" | "error" | "not_connected" = "none";
  let eventsPollCount = 0;

  const api: ElectronDesktopApi = {
    chief: {
      state: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          thread: makeThread(),
          status: "idle",
          activeDelegations: [],
          pendingAttentionCount: 0,
          latestSeq: 12,
        },
      }),
      timeline: async (req) => {
        if (timelineShouldFail === "error") {
          return { ok: false, code: "NETWORK_ERROR", error: "timeline failed" };
        }
        if (timelineShouldFail === "not_connected") {
          return { ok: false, code: "NOT_CONNECTED", error: "not connected" };
        }
        if (req.afterSeq !== undefined) {
          timelineAfterSeqs.push(req.afterSeq);
          return await new Promise((resolve) => {
            resolveCatchUp = resolve;
          });
        }
        return {
          ok: true,
          data: {
            ok: true,
            threadId: "chief-local",
            messages: [makeMessage(10)],
            hasMoreBefore: false,
            latestSeq: 10,
            status: "idle",
          },
        };
      },
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => {
        eventsPollCount += 1;
        if (eventsPollCount === 1) {
          // Event 11 (seq=11) was evicted from ring buffer; event 601 (seq=12) arrives
          return {
            ok: true,
            data: {
              ok: true,
              events: [
                {
                  eventSeq: 601,
                  kind: "message_appended",
                  timestamp: "2026-12-25T02:30:00.000Z",
                  message: makeMessage(12),
                },
              ],
              latestEventSeq: 601,
              latestMessageSeq: 12,
              status: "idle",
            },
          };
        }
        if (eventsPollCount === 2) {
          // Rapid second poll with another ring gap while first catch-up is still in flight
          return {
            ok: true,
            data: {
              ok: true,
              events: [],
              latestEventSeq: 605,
              latestMessageSeq: 12,
              status: "idle",
            },
          };
        }
        return await new Promise(() => {});
      },
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
  };

  const controller = createElectronChiefActions(api, state, () => {}, {
    pollIntervalMs: 1,
    eventsWaitMs: 100,
  });
  try {
    // Seed initial loaded message seq=10 with latestEventSeq=10
    await controller.loadChiefTimeline("local", { limit: 60 });
    state.chiefByNode!.local = {
      ...state.chiefByNode!.local!,
      latestEventSeq: 10,
      latestSeq: 12, // bumped earlier by loadChiefState without fetching 11 or 12
    };

    controller.startChiefEvents("local");
    await waitForCondition(() => eventsPollCount >= 2 && timelineAfterSeqs.length >= 1, 1_500);
    await flushMicrotasks(8);

    // Must recover from prevLoadedMaxSeq=10 (NOT masked by after.latestSeq=12) and dedupe stampede
    assert.deepEqual(timelineAfterSeqs, [10]);

    resolveCatchUp?.({
      ok: true,
      data: {
        ok: true,
        threadId: "chief-local",
        messages: [makeMessage(11), makeMessage(12)],
        hasMoreBefore: false,
        latestSeq: 12,
        status: "idle",
      },
    });
    await flushMicrotasks(8);
    assert.deepEqual(
      state.chiefByNode?.local?.messages.map((m) => m.seq),
      [10, 11, 12],
    );

    // Major #3: loadChiefState returns latestSeq: 12, then loadChiefTimeline fails -> MUST become "error"
    state.hosts.push({
      id: "err-host",
      name: "ErrHost",
      isLocal: false,
      status: "online",
      endpoint: "http://127.0.0.1:4790",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
    });
    await controller.loadChiefState("err-host");
    assert.equal(state.chiefByNode?.["err-host"]?.hydration, "loading");
    assert.equal(state.chiefByNode?.["err-host"]?.latestSeq, 12);

    timelineShouldFail = "error";
    await controller.loadChiefTimeline("err-host", { limit: 60 });
    assert.equal(state.chiefByNode?.["err-host"]?.hydration, "error");
    assert.ok(state.chiefByNode?.["err-host"]?.error);

    // And NOT_CONNECTED with thread present + latestSeq > 0 + 0 messages -> "idle" (NOT "ready")
    state.hosts.push({
      id: "disc-host",
      name: "DiscHost",
      isLocal: false,
      status: "online",
      endpoint: "http://127.0.0.1:4791",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
    });
    await controller.loadChiefState("disc-host");
    timelineShouldFail = "not_connected";
    await controller.loadChiefTimeline("disc-host", { limit: 60 });
    assert.equal(state.chiefByNode?.["disc-host"]?.hydration, "idle");
  } finally {
    controller.dispose();
  }
});

test("Regression (Final Major): concurrent loadChiefState preserves timeline error, and loadChiefState failure with thread+latestSeq>0 sets error", async () => {
  const state = makeOnlineSnapshot("race-host");
  let resolveState!: (v: { ok: true; data: ChiefStateResponse }) => void;
  let stateMode: "deferred" | "error" | "not_connected" = "deferred";

  const api: ElectronDesktopApi = {
    chief: {
      state: async () => {
        if (stateMode === "error") {
          return { ok: false, code: "SERVER_ERROR", error: "state failed" };
        }
        if (stateMode === "not_connected") {
          return { ok: false, code: "NOT_CONNECTED", error: "not connected" };
        }
        return await new Promise((resolve) => {
          resolveState = resolve;
        });
      },
      timeline: async () => ({
        ok: false,
        code: "NETWORK_ERROR",
        error: "timeline down",
      }),
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => await new Promise(() => {}),
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
  };

  const controller = createElectronChiefActions(api, state, () => {});
  try {
    // 1. Concurrent loadChiefTimeline fails BEFORE loadChiefState resolves with latestSeq > 0
    const pState = controller.loadChiefState("race-host");
    await controller.loadChiefTimeline("race-host", { limit: 60 });
    assert.equal(state.chiefByNode?.["race-host"]?.hydration, "error");
    const savedError = state.chiefByNode?.["race-host"]?.error;
    assert.ok(savedError);

    resolveState({
      ok: true,
      data: {
        ok: true,
        supported: true,
        thread: makeThread(),
        status: "idle",
        activeDelegations: [],
        pendingAttentionCount: 0,
        latestSeq: 9,
      },
    });
    await pState;
    assert.equal(state.chiefByNode?.["race-host"]?.hydration, "error");
    assert.equal(state.chiefByNode?.["race-host"]?.error, savedError);
    assert.equal(state.chiefByNode?.["race-host"]?.latestSeq, 9);

    // 2. loadChiefState fails on a thread with thread present, latestSeq > 0, messages: [] -> MUST set "error"
    state.hosts.push({
      id: "fail-with-thread",
      name: "FailWithThread",
      isLocal: false,
      status: "online",
      endpoint: "http://127.0.0.1:4792",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
    });
    state.chiefByNode!["fail-with-thread"] = {
      supported: true,
      hydration: "loading",
      error: null,
      thread: makeThread({ id: "chief-fwt" }),
      status: "idle",
      messages: [],
      hasMoreBefore: false,
      latestSeq: 7,
      latestEventSeq: 0,
      liveTurn: null,
      activeDelegations: [],
      pendingAttentionCount: 0,
    };
    stateMode = "error";
    await controller.loadChiefState("fail-with-thread");
    assert.equal(state.chiefByNode?.["fail-with-thread"]?.hydration, "error");
    assert.ok(state.chiefByNode?.["fail-with-thread"]?.error);

    // NOT_CONNECTED on the same shape -> "idle" (NOT "ready")
    stateMode = "not_connected";
    await controller.loadChiefState("fail-with-thread");
    assert.equal(state.chiefByNode?.["fail-with-thread"]?.hydration, "idle");
  } finally {
    controller.dispose();
  }
});

test("Chief delegation discovery hydrates child sessions on delegation_card / delegation_updated, and selectSession proactively hydrates & continuously polls active unhydrated acp-agy-* children", async () => {
  let streamListener: ((batch: unknown) => void) | undefined;
  let resolveChiefPoll: ((value: { ok: true; data: ChiefEventsResponse }) => void) | undefined;
  let chiefPollCount = 0;
  let runtimeSessionsCalls = 0;

  const makeAcpSummary = (
    sessionId: string,
    state: HostSessionSummary["state"],
    title: string,
  ): HostSessionSummary => ({
    sessionId,
    protocol: "acp",
    engineId: "acp:agy",
    engineDisplayName: "Agy",
    cwd: "/home/dev/metis",
    title,
    state,
    origin: "subagent",
    parentSessionId: "ses-chief-1",
    delegatedByChief: true,
    subagentMode: "continuable",
    roleId: "worker",
    roleName: "执行子代理",
    createdAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_001_000,
  });

  const baseOtherSession: HostSessionSummary = {
    sessionId: "ses-other-top",
    protocol: "dsh",
    engineId: "dsh",
    cwd: "/home/dev/metis",
    title: "其他会话",
    state: "idle",
    createdAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_000_500,
  };

  let visibleSessions: HostSessionSummary[] = [baseOtherSession];
  const eventPollCountsBySession = new Map<string, number>();

  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-w3",
          publicKeyPem: "pk-w3",
          hubConnected: false,
          nodes: [
            {
              id: "local",
              name: "Local",
              kind: "local-private",
              status: "online",
            },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          workspaces: [{ id: "ws-1", title: "metis", path: "/home/dev/metis" }],
        },
      }),
    },
    runtime: {
      sessions: async () => {
        runtimeSessionsCalls += 1;
        return {
          ok: true,
          data: { sessions: visibleSessions.map((s) => ({ ...s })) },
        };
      },
      sessionEvents: async (req) => {
        const sid = req.sessionId;
        const count = (eventPollCountsBySession.get(sid) ?? 0) + 1;
        eventPollCountsBySession.set(sid, count);

        if (sid === "acp-agy-child-2") {
          if (count === 1) {
            return {
              ok: true,
              data: {
                sessionId: sid,
                protocol: "acp",
                state: "running",
                lastSeq: 1,
                hasMore: false,
                events: [
                  {
                    seq: 1,
                    sessionId: sid,
                    protocol: "acp",
                    kind: "assistant_delta",
                    timestampMs: 1_700_000_002_000,
                    messageId: "m-c2-1",
                    text: "步骤一：检查路由状态",
                  },
                ],
                session: makeAcpSummary(sid, "running", "子任务二"),
              } satisfies HostSessionEventsResponse,
            };
          }
          return {
            ok: true,
            data: {
              sessionId: sid,
              protocol: "acp",
              state: "idle",
              lastSeq: 2,
              hasMore: false,
              events: [
                {
                  seq: 2,
                  sessionId: sid,
                  protocol: "acp",
                  kind: "assistant_delta",
                  timestampMs: 1_700_000_003_000,
                  messageId: "m-c2-1",
                  text: "\n步骤二：验证完成",
                },
              ],
              session: makeAcpSummary(sid, "idle", "子任务二"),
            } satisfies HostSessionEventsResponse,
          };
        }

        if (sid === "acp-agy-child-3") {
          if (count === 1) {
            return {
              ok: true,
              data: {
                sessionId: sid,
                protocol: "acp",
                state: "running",
                lastSeq: 1,
                hasMore: false,
                events: [
                  {
                    seq: 1,
                    sessionId: sid,
                    protocol: "acp",
                    kind: "assistant_delta",
                    timestampMs: 1_700_000_004_000,
                    messageId: "m-c3-1",
                    text: "通过 sessionEvents 发现并流式同步",
                  },
                ],
                session: makeAcpSummary(sid, "running", "子任务三（仅事件流）"),
              } satisfies HostSessionEventsResponse,
            };
          }
          return {
            ok: true,
            data: {
              sessionId: sid,
              protocol: "acp",
              state: "idle",
              lastSeq: 2,
              hasMore: false,
              events: [
                {
                  seq: 2,
                  sessionId: sid,
                  protocol: "acp",
                  kind: "assistant_delta",
                  timestampMs: 1_700_000_005_000,
                  messageId: "m-c3-1",
                  text: " · 已结束",
                },
              ],
              session: makeAcpSummary(sid, "idle", "子任务三（仅事件流）"),
            } satisfies HostSessionEventsResponse,
          };
        }

        if (sid === "acp-agy-child-err") {
          return {
            ok: false,
            code: "SESSION_NOT_FOUND",
            error: "子会话不存在或已清理",
          };
        }

        return {
          ok: true,
          data: {
            sessionId: sid,
            protocol: "acp",
            state: "idle",
            lastSeq: 0,
            hasMore: false,
            events: [],
          } satisfies HostSessionEventsResponse,
        };
      },
    },
    models: {
      list: async () => ({ ok: true, data: [] }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    settings: {
      describe: async () => ({ ok: true, data: {} }),
      update: async () => ({ ok: true, data: {} }),
      mutate: async () => ({ ok: true, data: {} }),
    },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    chief: {
      state: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          thread: makeThread(),
          status: "idle",
          activeDelegations: [],
          pendingAttentionCount: 0,
          latestSeq: 1,
        },
      }),
      timeline: async () => ({
        ok: true,
        data: {
          ok: true,
          threadId: "chief-local",
          messages: [makeMessage(1)],
          hasMoreBefore: false,
          latestSeq: 1,
          liveTurn: null,
          status: "idle",
        },
      }),
      send: async () => ({ ok: false, error: "unused" }),
      config: async () => ({ ok: false, error: "unused" }),
      cancel: async () => ({ ok: false, error: "unused" }),
      events: async () => {
        chiefPollCount += 1;
        return await new Promise((resolve) => {
          resolveChiefPoll = resolve;
        });
      },
      memoryGet: async () => ({ ok: false, error: "unused" }),
      memoryUpdate: async () => ({ ok: false, error: "unused" }),
      rollover: async () => ({ ok: false, error: "unused" }),
    },
    stream: {
      onBatch: (listener) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
    },
  };

  let fakeNow = 1_700_000_000_000;
  const bridge = createElectronBridge(api, {
    now: () => fakeNow,
    activePollIntervalMs: 5,
    longPollWaitMs: 5,
    errorBackoffScheduleMs: [5, 10],
  });

  try {
    await waitForCondition(() => chiefPollCount >= 1 && runtimeSessionsCalls >= 1, 1_000);
    const sessionsCallsBeforeCard = runtimeSessionsCalls;

    // 1a. Chief event delivers ONLY delegation_card -> triggers automatic child discovery!
    visibleSessions = [
      baseOtherSession,
      makeAcpSummary("acp-agy-child-1", "running", "子任务一"),
    ];
    fakeNow += 5_000;
    const resolveFirst = resolveChiefPoll;
    resolveChiefPoll = undefined;
    resolveFirst?.({
      ok: true,
      data: {
        ok: true,
        events: [
          {
            eventSeq: 10,
            kind: "message_appended",
            timestamp: "2026-12-25T02:40:00.000Z",
            message: makeMessage(2, {
              kind: "delegation_card",
              role: "system",
              contentMd: "执行子任务一",
              meta: {
                childSessionId: "acp-agy-child-1",
                roleName: "执行子代理",
                title: "子任务一",
                status: "running",
              },
            }),
          },
        ],
        latestEventSeq: 10,
        latestMessageSeq: 2,
        status: "idle",
      },
    });

    await waitForCondition(
      () => runtimeSessionsCalls > sessionsCallsBeforeCard,
      1_000,
    );
    await flushMicrotasks(12);
    const snapAfterCard = await bridge.getSnapshot();
    const discoveredChild1 = snapAfterCard.sessions.find(
      (s) => s.id === "acp-agy-child-1",
    );
    assert.ok(
      discoveredChild1,
      "applyChiefEvent(delegation_card) must independently discover and hydrate child session",
    );
    assert.equal(discoveredChild1.origin, "subagent");
    assert.equal(discoveredChild1.delegatedByChief, true);

    // 1b. Separate Chief poll delivers ONLY delegation_updated for a new child -> independently triggers discovery!
    await waitForCondition(() => Boolean(resolveChiefPoll), 1_000);
    const sessionsCallsBeforeUpdated = runtimeSessionsCalls;
    visibleSessions = [
      baseOtherSession,
      makeAcpSummary("acp-agy-child-1", "idle", "子任务一"),
      makeAcpSummary("acp-agy-child-1b", "running", "子任务一 B"),
    ];
    fakeNow += 5_000;
    const resolveSecond = resolveChiefPoll;
    resolveChiefPoll = undefined;
    resolveSecond?.({
      ok: true,
      data: {
        ok: true,
        events: [
          {
            eventSeq: 11,
            kind: "delegation_updated",
            timestamp: "2026-12-25T02:40:01.000Z",
            activeDelegations: [
              {
                childSessionId: "acp-agy-child-1b",
                roleId: "worker",
                roleName: "执行子代理",
                title: "子任务一 B",
                status: "running",
              },
              {
                childSessionId: "acp-agy-child-err",
                roleId: "worker",
                roleName: "执行子代理",
                title: "已失效子任务",
                status: "running",
              },
            ],
          },
        ],
        latestEventSeq: 11,
        latestMessageSeq: 2,
        status: "idle",
      },
    });
    await waitForCondition(
      () => runtimeSessionsCalls > sessionsCallsBeforeUpdated,
      1_000,
    );
    await flushMicrotasks(12);
    const snapAfterUpdated = await bridge.getSnapshot();
    assert.ok(
      snapAfterUpdated.sessions.some((s) => s.id === "acp-agy-child-1b"),
      "applyChiefEvent(delegation_updated) must independently discover and hydrate missing child",
    );

    // 2. selectSession on an unhydrated acp-agy-* child proactively hydrates via runtime:sessions AND continuously polls while running
    visibleSessions = [
      baseOtherSession,
      makeAcpSummary("acp-agy-child-1", "idle", "子任务一"),
      makeAcpSummary("acp-agy-child-1b", "idle", "子任务一 B"),
      makeAcpSummary("acp-agy-child-2", "running", "子任务二"),
    ];
    await bridge.selectSession("acp-agy-child-2");
    await waitForCondition(
      () => (eventPollCountsBySession.get("acp-agy-child-2") ?? 0) >= 2,
      1_000,
    );
    await flushMicrotasks(12);
    const snapChild2 = await bridge.getSnapshot();
    assert.equal(snapChild2.activeSessionId, "acp-agy-child-2");
    assert.ok(
      snapChild2.sessions.some((s) => s.id === "acp-agy-child-2"),
      "selectSession must hydrate missing child into state.sessions",
    );
    const child2Msgs = snapChild2.messagesBySession["acp-agy-child-2"] ?? [];
    assert.ok(
      child2Msgs.some(
        (m) =>
          m.content.includes("步骤一：检查路由状态") &&
          m.content.includes("步骤二：验证完成"),
      ),
      "continuous polling must stream both initial and follow-up turns for active child",
    );

    // 3. selectSession when runtime:sessions omits child yet runtime:sessionEvents returns response.session (state: running)
    //    -> MUST NOT hijack activeSessionId, MUST upsert session summary, MUST survive subsequent hydrateAndSync, and MUST continue polling until idle!
    await bridge.selectSession("acp-agy-child-3");
    await waitForCondition(
      () => (eventPollCountsBySession.get("acp-agy-child-3") ?? 0) >= 2,
      1_000,
    );
    await flushMicrotasks(12);
    await bridge.refreshLiveState();
    await flushMicrotasks(8);
    const snapChild3 = await bridge.getSnapshot();
    assert.equal(snapChild3.activeSessionId, "acp-agy-child-3");
    const child3Sess = snapChild3.sessions.find((s) => s.id === "acp-agy-child-3");
    assert.ok(
      child3Sess,
      "missing child hydrated from response.session must survive subsequent hydrateAndSync while active",
    );
    assert.equal(child3Sess.origin, "subagent");
    assert.ok(
      (snapChild3.messagesBySession["acp-agy-child-3"] ?? []).some((m) =>
        m.content.includes("已结束"),
      ),
      "active child hydrated via pollOnce must promote to continuous polling",
    );

    // 4. selectSession on missing child STILL listed in activeDelegations when runtime:sessionEvents returns SESSION_NOT_FOUND
    //    -> keeps activeSessionId, surfaces error honestly, AND stops polling immediately (zero infinite 404 retry loop!)
    await bridge.selectSession("acp-agy-child-err");
    await flushMicrotasks(12);
    const snapErr = await bridge.getSnapshot();
    assert.equal(
      snapErr.activeSessionId,
      "acp-agy-child-err",
      "failed child selectSession must NOT silently redirect to another session",
    );
    assert.equal(snapErr.historyStatusBySession?.["acp-agy-child-err"], "error");
    assert.ok(
      snapErr.sessionErrorsBySession?.["acp-agy-child-err"]?.includes(
        "子会话不存在或已清理",
      ),
      "sessionErrorsBySession must surface the child load error",
    );
    assert.equal(
      eventPollCountsBySession.get("acp-agy-child-err"),
      1,
      "permanent SESSION_NOT_FOUND must not spin in backoff retries",
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      eventPollCountsBySession.get("acp-agy-child-err"),
      1,
      "SESSION_NOT_FOUND must stay stopped with zero leaked retry polls",
    );

    // 5. Offline host selectSession on a session mapped to the offline host (enters followActive!)
    //    must skip network sessionEvents IPC and must NOT leave historyStatus stuck in "loading"
    streamListener?.({
      seq: 50,
      flushedAt: Date.now(),
      events: [
        {
          type: "workbench:snapshot",
          timestamp: Date.now(),
          payload: {
            deviceId: "dev-w3",
            publicKeyPem: "pk-w3",
            hubConnected: false,
            nodes: [
              {
                id: "local",
                name: "Local",
                kind: "local-private",
                status: "offline",
              },
            ],
          },
        },
      ],
    });
    await flushMicrotasks(6);
    const errPollsBeforeOffline =
      eventPollCountsBySession.get("acp-agy-child-err") ?? 0;
    await bridge.selectSession("acp-agy-child-err");
    await flushMicrotasks(8);
    assert.equal(
      eventPollCountsBySession.get("acp-agy-child-err") ?? 0,
      errPollsBeforeOffline,
      "offline host selectSession (with nid='local') must skip network sessionEvents IPC",
    );
    const snapOffline = await bridge.getSnapshot();
    assert.equal(snapOffline.activeSessionId, "acp-agy-child-err");
    assert.notEqual(
      snapOffline.historyStatusBySession?.["acp-agy-child-err"],
      "loading",
      "offline host selectSession must not leave historyStatus stuck in loading",
    );
    assert.equal(
      snapOffline.sessionErrorsBySession?.["acp-agy-child-err"],
      undefined,
      "offline host selectSession must not overwrite offline UI with NOT_CONNECTED error",
    );
  } finally {
    // Stop all watchers and pollers cleanly by marking host offline
    streamListener?.({
      seq: 99,
      flushedAt: Date.now(),
      events: [
        {
          type: "workbench:snapshot",
          timestamp: Date.now(),
          payload: {
            deviceId: "dev-w3",
            publicKeyPem: "pk-w3",
            hubConnected: false,
            nodes: [
              {
                id: "local",
                name: "Local",
                kind: "local-private",
                status: "offline",
              },
            ],
          },
        },
      ],
    });
    resolveChiefPoll?.({
      ok: true,
      data: {
        ok: true,
        events: [],
        latestEventSeq: 11,
        latestMessageSeq: 2,
        status: "idle",
      },
    });
    await flushMicrotasks(6);
  }
});
