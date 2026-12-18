import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes("/renderer/bridge/")
    ) {
      const candidate = `${specifier}.ts`;
      try {
        return {
          url: new URL(candidate, context.parentURL).href,
          shortCircuit: true,
        };
      } catch {
        // Fall through to default resolution.
      }
    }
    return nextResolve(specifier, context);
  },
});

const { normalizeWorkspaces } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);
const { normalizeSessions } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);
const { normalizeAcpSessionSummary } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { applyElectronStreamBatch } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const {
  mapAcpConfigOptionsToMode,
  mapAcpModeValue,
  mapDshPermissionPreset,
} = await import("../renderer/bridge/permission-modes.ts");

const noopHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onRefreshModelsAndSettings: () => {},
};

function makeHost() {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online" as const,
    endpoint: "local",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  };
}

function makeSession(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle" as const,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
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
    ...overrides,
  };
}

test("permission mode mappings cover Metis, legacy DSH presets, and ACP mode values", () => {
  assert.equal(mapDshPermissionPreset("default"), "default");
  assert.equal(mapDshPermissionPreset("workspace-write"), "default");
  assert.equal(mapDshPermissionPreset("auto-edit"), "auto-edit");
  assert.equal(mapDshPermissionPreset("read-only"), "plan");
  assert.equal(mapDshPermissionPreset("danger-full-access"), "full-access");
  assert.equal(mapDshPermissionPreset("custom"), undefined);

  assert.equal(mapAcpModeValue("plan"), "plan");
  assert.equal(mapAcpModeValue("default"), "default");
  assert.equal(mapAcpModeValue("accept-edits"), "auto-edit");
  assert.equal(mapAcpModeValue("auto"), "full-access");
  assert.equal(
    mapAcpConfigOptionsToMode([
      { id: "model", category: "model", currentValue: "x" },
      { id: "mode", category: "mode", currentValue: "accept-edits" },
    ]),
    "auto-edit",
  );
});

test("normalizes DSH sessions from the permissions projection and stays in sync with stream frames", () => {
  const host = makeHost();
  const ws = normalizeWorkspaces({
    items: [
      {
        workspaceId: "ws-1",
        title: "metis",
        path: "/repo/metis",
        sessionIds: ["s-1", "s-2"],
      },
    ],
  });
  const sessions = normalizeSessions(
    {
      items: [
        {
          sessionId: "s-1",
          cwd: "/repo/metis",
          title: "s1",
          projections: {
            values: { permissions: { currentValue: "auto-edit" } },
          },
        },
        {
          sessionId: "s-2",
          cwd: "/repo/metis",
          title: "s2",
          projections: {
            values: { permissions: { currentValue: "workspace-write" } },
          },
        },
      ],
    },
    host,
    ws,
  );
  assert.equal(sessions[0]?.permissionPreset, "auto-edit");
  assert.equal(sessions[1]?.permissionPreset, "default");

  const state = buildInitialLiveSnapshot();
  state.sessions = [makeSession("s-1", { permissionPreset: "default" })];
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "session.projections",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: 1000,
          payload: {
            type: "projection",
            sessionId: "s-1",
            seq: 5,
            changes: [{ key: "permissions", val: { currentValue: "auto-edit" } }],
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.permissionPreset, "auto-edit");

  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 1001,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: 1001,
          payload: {
            snapshot: {
              records: [],
              projections: {
                values: { permissions: { currentValue: "plan" } },
              },
            },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.permissionPreset, "plan");
});

test("normalizes ACP session summaries with their advertised mode config option", () => {
  const host = makeHost();
  const session = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-1",
      driverId: "agy",
      cwd: "/repo/metis",
      state: "idle",
      configOptions: [
        { id: "model", category: "model", currentValue: "gemini-4-neon" },
        {
          id: "mode",
          category: "mode",
          currentValue: "accept-edits",
          options: [
            { value: "default", name: "Default" },
            { value: "accept-edits", name: "Accept edits" },
          ],
        },
      ],
    },
    host,
  );
  assert.equal(session?.permissionPreset, "auto-edit");
  const fallback = normalizeAcpSessionSummary(
    { sessionId: "acp-agy-2", driverId: "agy", cwd: "/repo/metis", mode: "auto" },
    host,
  );
  assert.equal(fallback?.permissionPreset, "full-access");

  const ownedMode = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-3",
      driverId: "agy",
      cwd: "/repo/metis",
      permissionMode: "plan",
      configOptions: [
        { id: "mode", category: "mode", currentValue: "default" },
      ],
    },
    host,
  );
  assert.equal(ownedMode?.permissionPreset, "plan");
});

test("session actions apply permission mode immediately, persist through RPC, and roll back on failure", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      ...makeHost(),
      lifecycle: "active",
      workspaceEntries: [
        {
          id: "ws-1",
          project: "metis",
          cwd: "/repo/metis",
          pathExists: true,
        },
      ],
    },
  ] as never;
  state.sessions = [makeSession("s-1", { permissionPreset: "default" })];
  state.modelCatalogByNode["local"] = [
    {
      id: "deepseek-flash",
      provider: "deepseek-official",
      providerName: "DeepSeek",
      displayName: "DeepSeek Flash",
      supportsTools: true,
      supportsVision: false,
      reasoning: { kind: "none" },
      configured: true,
    },
  ];
  const calls: Array<{ method: string; req: unknown }> = [];
  let failPermission = false;
  const api = {
    sessions: {
      create: async (req: unknown) => {
        calls.push({ method: "sessions.create", req });
        return { ok: true, data: { sessionId: "real-s1" } };
      },
      setPermission: async (req: unknown) => {
        calls.push({ method: "sessions.setPermission", req });
        if (failPermission) return { ok: false, error: "permission failed" };
        return { ok: true, data: {} };
      },
    },
    models: {
      select: async (req: unknown) => {
        calls.push({ method: "models.select", req });
        return { ok: true, data: {} };
      },
    },
    chat: {
      send: async (req: unknown) => {
        calls.push({ method: "chat.send", req });
        return { ok: true, data: {} };
      },
    },
  };
  const actions = createElectronSessionActions({
    api: api as never,
    state,
    emit: () => {},
    recordError: (res, fallback) => {
      state.lastError = res?.error ?? fallback;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: (_nodeId, ref) => (ref === "metis" ? "ws-1" : undefined),
    resolveWorkspaceInfo: (_nodeId, ref) =>
      ref === "metis"
        ? { id: "ws-1", title: "metis", path: "/repo/metis" }
        : undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  assert.deepEqual(await actions.setPermissionMode("s-1", "auto-edit"), {
    ok: true,
  });
  assert.equal(state.sessions[0]?.permissionPreset, "auto-edit");
  assert.deepEqual(calls.at(-1), {
    method: "sessions.setPermission",
    req: { nodeId: "local", sessionId: "s-1", mode: "auto-edit" },
  });

  failPermission = true;
  assert.equal((await actions.setPermissionMode("s-1", "full-access"))?.ok, false);
  assert.equal(state.sessions[0]?.permissionPreset, "auto-edit");
  assert.match(state.lastError ?? "", /permission failed/);

  failPermission = false;
  calls.length = 0;
  const draft = await actions.createSession("local", "metis");
  assert.ok(draft);
  assert.deepEqual(await actions.setPermissionMode(draft!.id, "plan"), {
    ok: true,
  });
  assert.equal(state.draftSession?.permissionPreset, "plan");
  assert.equal(calls.some((c) => c.method === "sessions.setPermission"), false);

  await actions.sendMessage(draft!.id, "hello");
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sessions.create", "models.select", "sessions.setPermission", "chat.send"],
  );
  assert.deepEqual(calls[2]?.req, {
    nodeId: "local",
    sessionId: "real-s1",
    mode: "plan",
  });
});

test("mock bridge setPermissionMode updates drafts and existing sessions", async () => {
  const bridge = createMockBridge("normal");
  const draft = await bridge.createSession("local", "metis");
  assert.ok(draft);
  await bridge.setPermissionMode(draft!.id, "auto-edit");
  const duringDraft = await bridge.getSnapshot();
  assert.equal(duringDraft.draftSession?.permissionPreset, "auto-edit");

  const snap = duringDraft;
  const existing = snap.sessions.find((s) => !s.archived && s.origin !== "subagent");
  assert.ok(existing);
  await bridge.setPermissionMode(existing!.id, "full-access");
  const after = await bridge.getSnapshot();
  assert.equal(
    after.sessions.find((s) => s.id === existing!.id)?.permissionPreset,
    "full-access",
  );
});

test("slash command statePatch.permissionMode synchronizes session permissionPreset immediately", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      ...makeHost(),
      lifecycle: "active",
    },
  ] as never;
  state.sessions = [makeSession("s-perm-1", { permissionPreset: "default" })];
  const actions = createElectronSessionActions({
    api: {
      commands: {
        execute: async () => ({
          ok: true,
          data: {
            outcome: "executed",
            commandName: "permission",
            message: "权限模式已切换为 plan",
            statePatch: { permissionMode: "plan" },
          },
        }),
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const res = await actions.sendMessage("s-perm-1", "/permission plan");
  assert.deepEqual(res, { ok: true });
  assert.equal(state.sessions[0]?.permissionPreset, "plan");
  assert.equal(state.sessions[0]?.status, "idle");
});
