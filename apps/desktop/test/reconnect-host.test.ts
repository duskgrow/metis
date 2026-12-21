import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  SessionItem,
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

const { createElectronExtraActions } =
  await import("../renderer/bridge/electron-actions.ts");
const { buildInitialLiveSnapshot } =
  await import("../renderer/bridge/electron-hydrate.ts");

function makeState(hostStatus: "degraded" | "offline"): DesktopSnapshot {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local-private",
      name: "Local",
      isLocal: true,
      status: hostStatus,
      endpoint: "127.0.0.1",
      projects: [],
      pendingCount: 0,
      runningCount: 0,
      kind: "local-private",
      lifecycle: "active",
    },
  ];
  state.sessions = [
    {
      id: "s-1",
      title: "Session",
      hostId: "local-private",
      hostName: "Local",
      isRemote: false,
      project: "metis",
      cwd: "/repo/metis",
      branch: "main",
      status: "idle",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "now",
      telemetry: {
        hostName: "Local",
        branch: "main",
        mcpConnected: 0,
        backgroundJobs: 0,
        tokPerSec: 0,
        cacheHitPct: 0,
        cacheReadTokens: 0,
        contextPct: 0,
        contextTokens: "0",
        contextUsedTokens: 0,
        contextWindow: 128000,
      },
    } as SessionItem,
  ];
  state.activeSessionId = "s-1";
  return state;
}

test("reconnectHost asks the main process to reset the node connection, rehydrates, and re-follows the active session", async () => {
  const state = makeState("degraded");
  const reconnectIds: string[] = [];
  const hydrated: string[] = [];
  const followed: Array<[string, string]> = [];
  const coordinators: unknown[] = [];
  const errors: unknown[] = [];
  const api = {
    nodes: {
      refresh: async () => ({ ok: true, data: null }),
      reconnect: async (nodeId: string) => {
        reconnectIds.push(nodeId);
        return {
          ok: true,
          data: {
            deviceId: "dev-1",
            publicKeyPem: "pk",
            hubConnected: false,
            nodes: [
              {
                id: "local-private",
                name: "Local",
                kind: "local-private",
                status: "online",
              },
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
    recordError: (res, fallback) => errors.push(res ?? fallback),
    applyCoordinator: (coord) => {
      coordinators.push(coord);
      state.hosts = state.hosts.map((host) =>
        host.id === "local-private" ? { ...host, status: "online" } : host,
      );
    },
    hydrateAndSync: async (nodeId) => {
      hydrated.push(nodeId);
    },
    refreshLiveState: async () => {},
    followActive: async (nodeId, sessionId) => {
      followed.push([nodeId, sessionId]);
    },
  });

  await actions.reconnectHost("local-private");

  assert.deepEqual(reconnectIds, ["local-private"]);
  assert.equal(coordinators.length, 1);
  assert.deepEqual(hydrated, ["local-private"]);
  assert.deepEqual(followed, [["local-private", "s-1"]]);
  assert.deepEqual(errors, []);
  assert.equal(state.hosts[0]?.status, "online");
});

test("reconnectHost surfaces reconnect failures instead of silently doing nothing", async () => {
  const state = makeState("offline");
  const hydrated: string[] = [];
  const errors: unknown[] = [];
  const api = {
    nodes: {
      refresh: async () => ({ ok: true, data: null }),
      reconnect: async () => ({
        ok: false,
        error: "Node local-private is offline",
        code: "NODE_OFFLINE",
      }),
    },
  } as unknown as ElectronDesktopApi;
  const actions = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: (res, fallback) => errors.push({ res, fallback }),
    applyCoordinator: () => {},
    hydrateAndSync: async (nodeId) => {
      hydrated.push(nodeId);
    },
    refreshLiveState: async () => {},
    followActive: async () => {},
  });

  await actions.reconnectHost("local-private");

  assert.deepEqual(hydrated, []);
  assert.equal(errors.length, 1);
  assert.match(JSON.stringify(errors[0]), /Node local-private is offline/);
});

test("reconnectHost resets offline workByNode entry to idle once the host comes back online (P0-5)", async () => {
  const state = makeState("offline");
  state.workByNode = {
    "local-private": {
      status: "offline",
      error: null,
      updatedAtMs: 1234,
    },
  };
  let emitCount = 0;
  const api = {
    nodes: {
      refresh: async () => ({ ok: true, data: null }),
      reconnect: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            {
              id: "local-private",
              name: "Local",
              kind: "local-private",
              status: "online",
            },
          ],
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronExtraActions({
    api,
    state,
    emit: () => {
      emitCount += 1;
    },
    recordError: () => {
      assert.fail("reconnectHost should not record an error on success");
    },
    applyCoordinator: () => {
      state.hosts = state.hosts.map((host) =>
        host.id === "local-private" ? { ...host, status: "online" } : host,
      );
    },
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
    followActive: async () => {},
  });

  await actions.reconnectHost("local-private");

  assert.equal(state.hosts[0]?.status, "online");
  assert.equal(state.workByNode["local-private"]?.status, "idle");
  assert.equal(state.workByNode["local-private"]?.error, null);
  assert.ok(emitCount >= 2);
});
