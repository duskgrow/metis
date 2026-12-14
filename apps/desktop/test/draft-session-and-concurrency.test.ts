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

const { buildInitialLiveSnapshot, hydrateNodeData } =
  await import("../renderer/bridge/electron-hydrate.ts");
const { applyElectronStreamBatch, extractQueuedMessagesFromProjections } =
  await import("../renderer/bridge/electron-stream.ts");
const { createElectronBridge } =
  await import("../renderer/bridge/electron-bridge.ts");
const { createAcpSessionPoller } =
  await import("../renderer/bridge/electron-acp.ts");
const { createElectronExtraActions } =
  await import("../renderer/bridge/electron-actions.ts");
const { createElectronSessionActions } =
  await import("../renderer/bridge/electron-session-actions.ts");
const { findBorrowableSessionId } =
  await import("../renderer/bridge/snapshot-utils.ts");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");

const noopHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onRefreshModelsAndSettings: () => {},
};

function makeSession(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "local-mac",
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
      hostName: "local-mac",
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

test("concurrent approval/question stream events across sessions do not overwrite each other", () => {
  const state = buildInitialLiveSnapshot();
  state.sessions = [makeSession("s1"), makeSession("s2")];

  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "approval.requested",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 1000,
          payload: {
            approvalId: "ap-1",
            toolName: "bash",
            command: "echo 1",
            riskLevel: "write",
          },
        },
        {
          type: "approval.requested",
          nodeId: "local",
          sessionId: "s2",
          timestamp: 1001,
          payload: {
            approvalId: "ap-2",
            toolName: "bash",
            command: "rm -rf tmp",
            riskLevel: "destructive",
          },
        },
        {
          type: "question.requested",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 1002,
          payload: {
            questionId: "q-1",
            prompt: "Continue s1?",
            options: ["Yes", "No"],
          },
        },
      ],
    },
    state,
    noopHooks,
  );

  assert.equal(state.pendingApprovalsBySession["s1"]?.id, "ap-1");
  assert.equal(state.pendingApprovalsBySession["s2"]?.id, "ap-2");
  assert.equal(state.pendingQuestionsBySession["s1"]?.id, "q-1");

  // Snapshot refresh for s1 with null pendingApproval clears only s1, keeping s2 untouched
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 2000,
          payload: { running: false, pendingApproval: null, records: [] },
        },
      ],
    },
    state,
    noopHooks,
  );

  assert.equal(state.pendingApprovalsBySession["s1"], undefined);
  assert.equal(state.pendingApprovalsBySession["s2"]?.id, "ap-2");
  assert.equal(state.pendingQuestionsBySession["s1"]?.id, "q-1");

  // Resolving s2 leaves s1 question intact
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 3000,
      events: [
        {
          type: "approval.resolved",
          nodeId: "local",
          sessionId: "s2",
          timestamp: 3000,
          payload: {},
        },
      ],
    },
    state,
    noopHooks,
  );

  assert.equal(state.pendingApprovalsBySession["s2"], undefined);
  assert.equal(state.pendingQuestionsBySession["s1"]?.id, "q-1");
  assert.equal(state.sessions.find((s) => s.id === "s2")?.status, "running");

  // Subsequent session.status running:false accurately settles s2 back to idle
  applyElectronStreamBatch(
    {
      seq: 4,
      flushedAt: 4000,
      events: [
        {
          type: "session.status",
          nodeId: "local",
          sessionId: "s2",
          timestamp: 4000,
          payload: { running: false },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions.find((s) => s.id === "s2")?.status, "idle");
});

test("draft session enters draft without backend call, supports local model switch, and materializes atomically on first send", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "local-mac",
      isLocal: true,
      status: "online",
      endpoint: "127.0.0.1",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 0,
    },
  ];
  state.modelCatalogByNode["local"] = [
    {
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      providerName: "Anthropic",
      displayName: "Claude Sonnet 4.6",
      supportsTools: true,
      supportsVision: true,
      reasoning: {
        kind: "levels",
        levels: [{ id: "high", label: "high" }],
        defaultLevel: "high",
      },
      configured: true,
    },
  ];

  const calls: Array<{ method: string; req: unknown }> = [];
  const followed: string[] = [];
  const hydrated: string[] = [];
  let failCreate = false;
  let failSend = false;

  const api = {
    config: {
      get: async () => ({ ok: true, data: {} }),
      update: async (req: Record<string, unknown>) => {
        calls.push({ method: "config.update", req });
        return { ok: true, data: {} };
      },
    },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async (req: unknown) => {
        calls.push({ method: "sessions.create", req });
        if (failCreate) return { ok: false, error: "disk full" };
        return { ok: true, data: { sessionId: "real-s1" } };
      },
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
    },
    models: {
      list: async () => ({ ok: true, data: [] }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async (req: unknown) => {
        calls.push({ method: "models.select", req });
        return { ok: true, data: {} };
      },
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async (req: unknown) => {
        calls.push({ method: "chat.send", req });
        if (failSend) return { ok: false, error: "rate limited" };
        return { ok: true, data: {} };
      },
      steer: async () => ({ ok: true, data: {} }),
      queue: async () => ({ ok: true, data: {} }),
      abort: async () => ({ ok: true, data: {} }),
      exportMarkdown: async () => ({ ok: true, data: "" }),
    },
  };

  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: (res, fallback) => {
      state.lastError = res?.error ?? fallback;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: (_n, ref) => (ref === "metis" ? "ws-metis" : undefined),
    resolveWorkspaceInfo: (_n, ref) =>
      ref === "metis"
        ? { id: "ws-metis", title: "metis", path: "/repo/metis" }
        : undefined,
    followActive: async (_n, sid) => {
      followed.push(sid);
    },
    hydrateAndSync: async (nid) => {
      hydrated.push(nid);
    },
  });
  const extraActions = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. createSession enters draft without backend call or polluting state.sessions
  const draft = await sessionActions.createSession("local", "metis");
  assert.ok(draft?.isDraft);
  assert.equal(state.sessions.length, 0);
  assert.equal(state.activeSessionId, null);
  assert.equal(state.draftSession?.id, draft?.id);
  assert.equal(calls.length, 0);

  // 2. selectModel updates draft locally without calling models.select
  const selected = await extraActions.selectModel(
    "local",
    "anthropic",
    "claude-sonnet-4-6",
    "high",
    draft!.id,
  );
  assert.equal(selected, true);
  assert.equal(
    calls.some((c) => c.method === "models.select"),
    false,
  );
  assert.equal(state.draftSession?.model, "claude-sonnet-4-6");

  // 3. When sessions.create fails, stay in draft, rollback optimistic msg, preserve user input
  failCreate = true;
  await sessionActions.sendMessage(draft!.id, "Hello world");
  assert.ok(state.draftSession);
  assert.equal(state.sessions.length, 0);
  assert.equal(state.draftSession?.status, "idle");
  assert.equal(state.draftSession?.draftPrefill, "Hello world");
  assert.equal((state.messagesBySession[draft!.id] ?? []).length, 0);
  assert.ok(state.lastError);

  // 4. When sessions.create succeeds but chat.send fails, promote to real session so retry won't duplicate
  failCreate = false;
  failSend = true;
  calls.length = 0;
  await sessionActions.sendMessage(draft!.id, "Retry message");
  assert.equal(state.draftSession, null);
  assert.equal(state.activeSessionId, "real-s1");
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0]?.id, "real-s1");
  assert.equal(state.sessions[0]?.isDraft, undefined);
  assert.equal(state.sessions[0]?.draftPrefill, "Retry message");
  assert.ok(state.lastError);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sessions.create", "models.select", "chat.send"],
  );
  assert.deepEqual(followed, ["real-s1"]);
  assert.deepEqual(hydrated, ["local"]);
});

test("mock bridge supports draft session creation and materialization on first send", async () => {
  const bridge = createMockBridge("normal");
  const before = await bridge.getSnapshot();
  const initialCount = before.sessions.length;

  const draft = await bridge.createSession("local", "metis");
  assert.ok(draft?.isDraft);

  const duringDraft = await bridge.getSnapshot();
  assert.equal(duringDraft.sessions.length, initialCount);
  assert.equal(duringDraft.activeSessionId, null);
  assert.equal(duringDraft.draftSession?.id, draft?.id);

  await bridge.sendMessage(draft!.id, "First draft message");
  const afterSend = await bridge.getSnapshot();
  assert.equal(afterSend.draftSession, null);
  assert.equal(afterSend.sessions.length, initialCount + 1);
  assert.ok(
    afterSend.activeSessionId &&
      !afterSend.activeSessionId.startsWith("draft:"),
  );
  assert.equal(
    afterSend.messagesBySession[afterSend.activeSessionId!]?.length,
    1,
  );
});

test("findBorrowableSessionId matches real non-archived non-ACP session by cwd then project", () => {
  const sessions = [
    makeSession("s-arch", { cwd: "/repo/metis", archived: true }),
    makeSession("acp-1", { cwd: "/repo/metis" }),
    makeSession("s-real", { cwd: "/repo/metis", project: "metis" }),
    makeSession("s-other", { cwd: "/repo/other", project: "other" }),
  ];

  assert.equal(
    findBorrowableSessionId(sessions, {
      hostId: "local",
      cwd: "/repo/metis/",
      project: "metis",
    }),
    "s-real",
  );
  assert.equal(
    findBorrowableSessionId(sessions, {
      hostId: "local",
      cwd: "",
      project: "other",
    }),
    "s-other",
  );
  assert.equal(
    findBorrowableSessionId(sessions, {
      hostId: "local",
      cwd: "/repo/brand-new",
      project: "brand-new",
    }),
    undefined,
  );
});

test("ACP draft materializes directly via acp.sessionCreate without sessions.create and guards rapid double-send", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "local-mac",
      isLocal: true,
      status: "online",
      endpoint: "127.0.0.1",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 0,
    },
  ];
  state.modelCatalogByNode["local"] = [
    {
      id: "claude-code-sonnet",
      provider: "acp:claude-code",
      providerName: "Claude Code",
      displayName: "Claude Code Sonnet",
      supportsTools: true,
      supportsVision: true,
      reasoning: {
        kind: "levels",
        levels: [{ id: "high", label: "high" }],
        defaultLevel: "high",
      },
      configured: true,
    },
  ];

  const calls: string[] = [];
  let releaseCreate: (() => void) | null = null;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const polled: string[] = [];

  const api = {
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async () => {
        calls.push("sessions.create");
        return { ok: true, data: { sessionId: "should-not-happen" } };
      },
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
    },
    acp: {
      enginesList: async () => ({ ok: true, data: {} }),
      engineConnect: async () => ({ ok: true, data: {} }),
      engineDisconnect: async () => ({ ok: true, data: {} }),
      engineCustom: async () => ({ ok: true, data: {} }),
      quota: async () => ({ ok: true, data: {} }),
      sessionsList: async () => ({ ok: true, data: [] }),
      sessionCreate: async () => {
        calls.push("acp.sessionCreate");
        await createGate;
        return { ok: true, data: { session: { sessionId: "acp-99" } } };
      },
      sessionEvents: async () => ({ ok: true, data: {} }),
      sessionPrompt: async () => {
        calls.push("acp.sessionPrompt");
        return { ok: true, data: {} };
      },
      sessionConfig: async (req: { configId: string }) => {
        calls.push(`acp.sessionConfig:${req.configId}`);
        return { ok: true, data: {} };
      },
      sessionCancel: async () => ({ ok: true, data: {} }),
      sessionPermission: async () => ({ ok: true, data: {} }),
      sessionClose: async () => ({ ok: true, data: {} }),
    },
  };

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    resolveWorkspaceInfo: () => ({
      id: "ws-1",
      title: "metis",
      path: "/repo/metis",
    }),
    followActive: async () => {},
    hydrateAndSync: async () => {},
    acpPoller: {
      startPolling: (_n, sid) => {
        polled.push(sid);
      },
      stopPolling: () => {},
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
  });

  const draft = await actions.createSession("local", "metis");
  assert.ok(draft?.isDraft);

  const first = actions.sendMessage(draft!.id, "Hello ACP");
  const second = actions.sendMessage(draft!.id, "Duplicate click");
  releaseCreate!();
  await Promise.all([first, second]);

  assert.equal(calls.includes("sessions.create"), false);
  assert.equal(calls.filter((c) => c === "acp.sessionCreate").length, 1);
  assert.ok(calls.includes("acp.sessionConfig:model"));
  assert.ok(calls.includes("acp.sessionConfig:thought_level"));
  assert.equal(calls.filter((c) => c === "acp.sessionPrompt").length, 1);
  assert.equal(state.draftSession, null);
  assert.equal(state.activeSessionId, "acp-99");
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0]?.id, "acp-99");
  assert.deepEqual(polled, ["acp-99"]);
});

test("switching away mid-draft-materialization does not hijack activeSessionId or followActive, and files/readFile strip draft IDs", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "本机",
      endpoint: "http://127.0.0.1:4100",
      status: "online",
      isLocal: true,
      lifecycle: "active",
      runningCount: 0,
      pendingCount: 0,
      projects: ["metis"],
    },
  ];
  state.modelCatalogByNode.local = [
    {
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      displayName: "Claude Sonnet 4.6",
      configured: true,
      supportsTools: true,
      supportsVision: true,
      reasoning: { kind: "none" },
    },
  ];

  let releaseCreate: (() => void) | undefined;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const followedIds: string[] = [];
  const fileReqs: Array<Record<string, unknown>> = [];
  const readReqs: Array<Record<string, unknown>> = [];

  const api: ElectronDesktopApi = {
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async () => {
        await createGate;
        return { ok: true, data: { sessionId: "s-late" } };
      },
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
    },
    models: {
      list: async () => ({ ok: true, data: [] }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      discover: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async () => ({ ok: true, data: {} }),
      steer: async () => ({ ok: true, data: {} }),
      queue: async () => ({ ok: true, data: {} }),
      abort: async () => ({ ok: true, data: {} }),
    },
    workspace: {
      diff: async () => ({
        ok: true,
        data: { scope: "working-tree", files: [] },
      }),
      files: async (req) => {
        fileReqs.push(req as unknown as Record<string, unknown>);
        return { ok: true, data: { path: "", entries: [] } };
      },
      readFile: async (req) => {
        readReqs.push(req as unknown as Record<string, unknown>);
        return { ok: true, data: { path: "a.ts", content: "ok" } };
      },
    },
  };

  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-metis",
    resolveWorkspaceInfo: () => ({
      id: "ws-metis",
      title: "metis",
      path: "/repo/metis",
    }),
    followActive: async (_n, sid) => {
      followedIds.push(sid);
    },
    hydrateAndSync: async () => {},
  });
  const extraActions = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  const draft = await sessionActions.createSession("local", "metis");
  assert.ok(draft?.isDraft);

  // Verify draft IDs are stripped from workspace:files and workspace:readFile
  await extraActions.getWorkspaceFiles("local", "", draft!.id);
  await extraActions.readWorkspaceFile("local", "a.ts", draft!.id);
  assert.equal(fileReqs[0]?.sessionId, undefined);
  assert.equal(readReqs[0]?.sessionId, undefined);

  // Start sending on draft, then switch to an existing session before backend responds
  const inFlight = sessionActions.sendMessage(draft!.id, "In-flight prompt");
  state.draftSession = null;
  state.activeSessionId = "s-existing";

  releaseCreate!();
  await inFlight;

  assert.equal(state.activeSessionId, "s-existing");
  assert.deepEqual(followedIds, []);
  assert.ok(state.sessions.some((s) => s.id === "s-late"));
  assert.equal(state.messagesBySession["s-late"]?.length, 1);
});

test("approval and question responses optimistically clear card and enter running, rolling back on RPC failure", async () => {
  let streamListener:
    | ((batch: { seq: number; flushedAt: number; events: unknown[] }) => void)
    | null = null;
  let resolveApprovalRpc:
    ((res: { ok: boolean; error?: string }) => void) | null = null;
  let resolveQuestionRpc:
    ((res: { ok: boolean; error?: string }) => void) | null = null;

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            {
              id: "local",
              name: "local-mac",
              kind: "local-private",
              status: "online",
            },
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
      setZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
    },
    workspaces: {
      list: async () => ({
        ok: true,
        data: { items: [{ workspaceId: "ws-1", path: "/repo/metis" }] },
      }),
      create: async () => ({ ok: true }),
      pickDir: async () => ({ ok: true }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            { sessionId: "s1", cwd: "/repo/metis", running: true, title: "S1" },
          ],
        },
      }),
      create: async () => ({ ok: true }),
      rename: async () => ({ ok: true }),
      archive: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      pin: async () => ({ ok: true }),
      fork: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
      follow: async () => ({ ok: true }),
      unfollow: async () => ({ ok: true }),
      reorder: async () => ({ ok: true }),
      updateQueue: async () => ({ ok: true }),
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async () => ({ ok: true }),
      steer: async () => ({ ok: true }),
      queue: async () => ({ ok: true }),
      abort: async () => ({ ok: true }),
      exportMarkdown: async () => ({ ok: true }),
    },
    attention: {
      respondApproval: () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          resolveApprovalRpc = resolve;
        }),
      respondQuestion: () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          resolveQuestionRpc = resolve;
        }),
    },
    stream: {
      onBatch: (
        listener: (batch: {
          seq: number;
          flushedAt: number;
          events: unknown[];
        }) => void,
      ) => {
        streamListener = listener;
        return () => {
          streamListener = null;
        };
      },
    },
  };

  const bridge = createElectronBridge(api as never);
  await bridge.refreshLiveState();

  // Push pending approval
  streamListener!({
    seq: 1,
    flushedAt: 1000,
    events: [
      {
        type: "approval.requested",
        nodeId: "local",
        sessionId: "s1",
        timestamp: 1000,
        payload: {
          approvalId: "ap-1",
          toolName: "bash",
          command: "npm test",
          riskLevel: "write",
        },
      },
    ],
  });
  let snap = await bridge.getSnapshot();
  assert.equal(snap.pendingApprovalsBySession["s1"]?.id, "ap-1");
  assert.equal(snap.sessions.find((s) => s.id === "s1")?.status, "approval");

  // Click approve: immediately dismisses card and switches to running (NOT idle) before RPC resolves
  const firstAttempt = bridge.respondApproval("ap-1", "allow_once");
  snap = await bridge.getSnapshot();
  assert.equal(snap.pendingApprovalsBySession["s1"], undefined);
  assert.equal(snap.sessions.find((s) => s.id === "s1")?.status, "running");

  // RPC fails -> rolls back card and status
  resolveApprovalRpc!({ ok: false, error: "network_timeout" });
  const firstOk = await firstAttempt;
  assert.equal(firstOk, false);
  snap = await bridge.getSnapshot();
  assert.equal(snap.pendingApprovalsBySession["s1"]?.id, "ap-1");
  assert.equal(snap.sessions.find((s) => s.id === "s1")?.status, "approval");
  assert.ok(snap.lastError);

  // Retry succeeds -> stays dismissed & running
  const secondAttempt = bridge.respondApproval("ap-1", "allow_once");
  resolveApprovalRpc!({ ok: true });
  assert.equal(await secondAttempt, true);
  snap = await bridge.getSnapshot();
  assert.equal(snap.pendingApprovalsBySession["s1"], undefined);
  assert.equal(snap.sessions.find((s) => s.id === "s1")?.status, "running");

  // Question optimistic transition + rollback
  streamListener!({
    seq: 2,
    flushedAt: 2000,
    events: [
      {
        type: "question.requested",
        nodeId: "local",
        sessionId: "s1",
        timestamp: 2000,
        payload: {
          questionId: "q-1",
          prompt: "Proceed?",
          options: ["Yes", "No"],
        },
      },
    ],
  });
  const qFail = bridge.respondQuestion("q-1", "Yes");
  snap = await bridge.getSnapshot();
  assert.equal(snap.pendingQuestionsBySession["s1"], undefined);
  assert.equal(snap.sessions.find((s) => s.id === "s1")?.status, "running");

  resolveQuestionRpc!({ ok: false, error: "backend_down" });
  assert.equal(await qFail, false);
  snap = await bridge.getSnapshot();
  assert.equal(snap.pendingQuestionsBySession["s1"]?.id, "q-1");
  assert.equal(snap.sessions.find((s) => s.id === "s1")?.status, "question");
});

test("stopSession removes backend queue items, clears pending approval, and blocks delta/hydrate/ACP bounce", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "local-mac",
      isLocal: true,
      status: "online",
      lifecycle: "active",
      endpoint: "127.0.0.1",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 0,
    },
  ];
  state.sessions = [makeSession("s1", { status: "approval", queuedCount: 3 })];
  state.pendingApprovalsBySession["s1"] = {
    id: "ap-9",
    sessionId: "s1",
    hostName: "local-mac",
    cwd: "/repo/metis",
    toolName: "bash",
    command: "rm -rf build",
    riskLevel: "destructive",
    reason: "clean",
  };
  state.queuedMessagesBySession["s1"] = [
    { id: "msg-q1", queue: "next-turn", text: "queued one" },
    { id: "msg-q2", queue: "next-step", text: "steer two" },
    { id: "opt-123", queue: "next-turn", text: "optimistic only" },
  ];
  state.messagesBySession["s1"] = [
    {
      id: "a-1",
      seq: 1,
      role: "assistant",
      content: "working...",
      timestamp: "10:00",
      streaming: true,
    },
  ];

  const callOrder: string[] = [];
  const abortingSessions = new Map<string, number>();
  const optimisticRunningUntil = new Map<string, number>();
  let serverRunning = true;

  const api = {
    workspaces: {
      list: async () => ({
        ok: true,
        data: { items: [{ workspaceId: "ws-1", path: "/repo/metis" }] },
      }),
      create: async () => ({ ok: true }),
      pickDir: async () => ({ ok: true }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            {
              sessionId: "s1",
              cwd: "/repo/metis",
              running: serverRunning,
              title: "S1",
            },
          ],
        },
      }),
      create: async () => ({ ok: true }),
      rename: async () => ({ ok: true }),
      archive: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      pin: async () => ({ ok: true }),
      fork: async () => ({ ok: true }),
      updateQueue: async (req: {
        itemId: string;
        action: { kind: string };
      }) => {
        callOrder.push(`updateQueue:${req.itemId}:${req.action.kind}`);
        return { ok: true, data: { accepted: true } };
      },
      stop: async () => {
        callOrder.push("sessions:stop");
        return { ok: true, data: { cancelled: true } };
      },
      follow: async () => ({ ok: true }),
      unfollow: async () => ({ ok: true }),
      reorder: async () => ({ ok: true }),
    },
  };

  const sessionActions = createElectronSessionActions({
    api: api as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
    abortingSessions,
    optimisticRunningUntil,
  });

  await sessionActions.stopSession("s1");

  // Persisted inbox items removed BEFORE sessions:stop; optimistic opt- ID skipped
  assert.deepEqual(callOrder, [
    "updateQueue:msg-q1:remove",
    "updateQueue:msg-q2:remove",
    "sessions:stop",
  ]);
  assert.equal(state.sessions.find((s) => s.id === "s1")?.status, "idle");
  assert.equal(state.pendingApprovalsBySession["s1"], undefined);
  assert.deepEqual(state.queuedMessagesBySession["s1"], []);
  assert.equal(state.messagesBySession["s1"]?.[0]?.streaming, false);
  assert.ok(abortingSessions.has("s1"));

  // In-flight delta, stale session.status(running:true), and stale snapshot(running:true) must NOT bounce back to running
  const hooks = { ...noopHooks, abortingSessions, optimisticRunningUntil };
  applyElectronStreamBatch(
    {
      seq: 10,
      flushedAt: 5000,
      events: [
        {
          type: "conversation.delta",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 5000,
          payload: { delta: "late chunk" },
        },
        {
          type: "session.status",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 5001,
          payload: { running: true },
        },
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 5002,
          payload: { running: true, records: [] },
        },
      ],
    },
    state,
    hooks,
  );
  assert.equal(state.sessions.find((s) => s.id === "s1")?.status, "idle");

  // Lagged hydrate returning running:true must NOT bounce idle back to running
  await hydrateNodeData(api as never, state, "local", {
    abortingSessions,
    optimisticRunningUntil,
  });
  assert.equal(state.sessions.find((s) => s.id === "s1")?.status, "idle");

  // turn/end clears aborting window
  applyElectronStreamBatch(
    {
      seq: 11,
      flushedAt: 6000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 6000,
          payload: { type: "turn/end" },
        },
      ],
    },
    state,
    hooks,
  );
  assert.equal(abortingSessions.has("s1"), false);

  // Also verify non-aborting hydrate properly downgrades running -> idle when server says running:false (no sticky running)
  state.sessions[0]!.status = "running";
  serverRunning = false;
  await hydrateNodeData(api as never, state, "local", {
    abortingSessions,
    optimisticRunningUntil,
  });
  assert.equal(state.sessions.find((s) => s.id === "s1")?.status, "idle");

  // Verify ACP pollGeneration discards in-flight pollOnce response after stopPolling
  let resolveAcpPoll: ((v: unknown) => void) | null = null;
  const acpState = buildInitialLiveSnapshot();
  acpState.sessions = [
    makeSession("acp-1", { status: "running", provider: "acp:codex" }),
  ];
  const acpPoller = createAcpSessionPoller({
    api: {
      acp: {
        sessionEvents: () =>
          new Promise((resolve) => {
            resolveAcpPoll = resolve;
          }),
      },
    } as never,
    state: acpState,
    emit: () => {},
  });
  const inFlightPoll = acpPoller.pollOnce("local", "acp-1");
  acpState.sessions[0]!.status = "idle";
  acpPoller.stopPolling("acp-1");
  resolveAcpPoll!({
    ok: true,
    data: {
      events: [
        {
          seq: 1,
          event: { kind: "message_chunk", role: "assistant", text: "stale" },
        },
      ],
      session: { state: "running" },
    },
  });
  await inFlightPoll;
  assert.equal(acpState.sessions[0]!.status, "idle");
  assert.equal(acpState.messagesBySession["acp-1"], undefined);
});

test("projections.values.inbox syncs queuedMessagesBySession and busy sendMessage does not pollute messagesBySession", async () => {
  const parsed = extractQueuedMessagesFromProjections({
    values: {
      inbox: {
        "next-turn": [
          {
            id: "m-1",
            role: "user",
            content: [{ type: "text", text: "Follow up" }],
            source: { kind: "user" },
          },
        ],
        "next-step": [
          {
            id: "m-2",
            role: "user",
            content: [{ type: "text", text: "Steer now" }],
            source: { kind: "user" },
          },
          {
            id: "sys-1",
            role: "user",
            content: [{ type: "text", text: "Internal context" }],
            source: { kind: "tool-context" },
          },
        ],
      },
    },
  });
  assert.deepEqual(parsed, [
    { id: "m-1", queue: "next-turn", text: "Follow up" },
    { id: "m-2", queue: "next-step", text: "Steer now" },
  ]);

  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "local-mac",
      isLocal: true,
      status: "online",
      endpoint: "127.0.0.1",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 1,
    },
  ];
  state.sessions = [
    makeSession("s1", {
      status: "running",
      provider: "anthropic",
      model: "claude",
    }),
  ];
  state.messagesBySession["s1"] = [
    {
      id: "u-init",
      seq: 1,
      role: "user",
      content: "First prompt",
      timestamp: "10:00",
    },
    {
      id: "a-init",
      seq: 2,
      role: "assistant",
      content: "Working",
      timestamp: "10:00",
      streaming: true,
    },
  ];

  const removedCalls: unknown[] = [];
  const api = {
    sessions: {
      list: async () => ({ ok: true }),
      create: async () => ({ ok: true }),
      rename: async () => ({ ok: true }),
      archive: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      pin: async () => ({ ok: true }),
      fork: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
      follow: async () => ({ ok: true }),
      unfollow: async () => ({ ok: true }),
      reorder: async () => ({ ok: true }),
      updateQueue: async (req: unknown) => {
        removedCalls.push(req);
        return { ok: true, data: { accepted: true } };
      },
    },
    chat: {
      history: async () => ({ ok: true }),
      send: async () => ({ ok: true }),
      steer: async () => ({ ok: true }),
      queue: async () => ({ ok: true }),
      abort: async () => ({ ok: true }),
      exportMarkdown: async () => ({ ok: true }),
    },
  };

  const sessionActions = createElectronSessionActions({
    api: api as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  // Sending while running must enqueue into queuedMessagesBySession, NOT messagesBySession
  await sessionActions.sendMessage("s1", "Run tests after", { mode: "queue" });
  assert.equal(state.messagesBySession["s1"]?.length, 2);
  assert.equal(state.queuedMessagesBySession["s1"]?.length, 1);
  assert.equal(
    state.queuedMessagesBySession["s1"]?.[0]?.text,
    "Run tests after",
  );
  assert.equal(state.sessions[0]?.queuedCount, 1);

  // Backend session.projections replaces optimistic opt- item with real itemId
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "session.projections",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 1000,
          payload: {
            type: "projection",
            changes: [
              {
                key: "inbox",
                val: {
                  "next-turn": [
                    {
                      id: "inbox-real-1",
                      role: "user",
                      content: [{ type: "text", text: "Run tests after" }],
                      source: { kind: "user" },
                    },
                  ],
                  "next-step": [],
                },
              },
            ],
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.queuedMessagesBySession["s1"]?.length, 1);
  assert.equal(state.queuedMessagesBySession["s1"]?.[0]?.id, "inbox-real-1");

  // Re-subscribing / session.snapshot with projections.values.inbox preserves queued list stably
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s1",
          timestamp: 2000,
          payload: {
            running: true,
            records: [],
            projections: {
              values: {
                inbox: {
                  "next-turn": [
                    {
                      id: "inbox-real-1",
                      role: "user",
                      content: [{ type: "text", text: "Run tests after" }],
                      source: { kind: "user" },
                    },
                  ],
                  "next-step": [],
                },
              },
            },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.queuedMessagesBySession["s1"]?.[0]?.id, "inbox-real-1");
  assert.equal(state.sessions[0]?.queuedCount, 1);

  // Removing queued item calls sessions.updateQueue({ kind: "remove" })
  await sessionActions.removeQueuedMessage("s1", "inbox-real-1");
  assert.deepEqual(state.queuedMessagesBySession["s1"], []);
  assert.equal(state.sessions[0]?.queuedCount, 0);
  assert.deepEqual(removedCalls, [
    {
      nodeId: "local",
      sessionId: "s1",
      itemId: "inbox-real-1",
      action: { kind: "remove" },
    },
  ]);
});

test("createWorkspace returns exact created workspace project/cwd instead of oldest workspace, and handles cancel", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["oldest-proj"],
    pendingCount: 0,
    runningCount: 0,
  });

  let workspacesListPayload: Array<{
    workspaceId: string;
    title: string;
    path: string;
  }> = [
    { workspaceId: "ws-old", title: "oldest-proj", path: "/work/oldest-proj" },
  ];

  const api = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: workspacesListPayload } }),
      create: async (req: { nodeId: string; path?: string }) => {
        const ws = {
          workspaceId: "ws-new",
          title: "fresh-app",
          path: req.path ?? "/work/fresh-app",
        };
        // Upstream sorts newest workspace first, oldest last
        workspacesListPayload = [ws, ...workspacesListPayload];
        return { ok: true, data: { workspace: ws, created: true } };
      },
      pickDir: async () => ({ ok: true, data: null }),
    },
    sessions: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async (nodeId) => {
      await hydrateNodeData(api, state, nodeId);
    },
    refreshLiveState: async () => {},
  });

  // 1. User cancels directory picker -> { ok: false }
  const cancelled = await extra.createWorkspace("local");
  assert.deepEqual(cancelled, { ok: false });

  // 2. Creating a new workspace returns the exact new project, NOT oldest-proj at array tail
  const res = await extra.createWorkspace("local", "/work/fresh-app");
  assert.deepEqual(res, {
    ok: true,
    project: "fresh-app",
    workspaceId: "ws-new",
    cwd: "/work/fresh-app",
    created: true,
  });
  assert.deepEqual(state.hosts[0]?.projects, ["fresh-app", "oldest-proj"]);

  // 3. Mock bridge createWorkspace also returns CreateWorkspaceResult
  const mockBridge = createMockBridge("normal");
  const mockRes = await mockBridge.createWorkspace("local", "/tmp/demo-ws");
  assert.equal(mockRes.ok, true);
  assert.equal(mockRes.project, "demo-ws");
  assert.equal(mockRes.cwd, "/tmp/demo-ws");
  assert.equal(mockRes.created, true);
});

test("draft materialization sets optimistic title and hydrateNodeData does not regress it back to 新会话", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  });
  state.modelCatalogByNode["local"] = [
    {
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      providerName: "Anthropic",
      displayName: "Claude Sonnet 4.6",
      supportsTools: true,
      supportsVision: true,
      reasoning: { kind: "none" },
      configured: true,
    },
  ];

  let serverTitle: string | null = null;
  const api = {
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [{ workspaceId: "ws-1", title: "metis", path: "/work/metis" }],
        },
      }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: {} }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            {
              sessionId: "real-s9",
              cwd: "/work/metis",
              running: true,
              title: serverTitle,
            },
          ],
        },
      }),
      create: async () => ({ ok: true, data: { sessionId: "real-s9" } }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
    },
    models: {
      list: async () => ({ ok: true, data: undefined }),
      listConfigurable: async () => ({ ok: true, data: undefined }),
      discover: async () => ({ ok: true, data: { models: [] } }),
      select: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async () => ({ ok: true, data: {} }),
      steer: async () => ({ ok: true, data: {} }),
      queue: async () => ({ ok: true, data: {} }),
      abort: async () => ({ ok: true, data: {} }),
      exportMarkdown: async () => ({ ok: true, data: "" }),
    },
  } as unknown as ElectronDesktopApi;

  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    resolveWorkspaceInfo: () => ({
      id: "ws-1",
      title: "metis",
      path: "/work/metis",
    }),
    followActive: async () => {},
    hydrateAndSync: async (nodeId) => {
      await hydrateNodeData(api, state, nodeId);
    },
  });

  const draft = await sessionActions.createSession("local", "metis");
  assert.ok(draft);
  await sessionActions.sendMessage(
    draft!.id,
    "  帮我排查   Tool Call 只有输入没有输出的根因，以及为什么自动标题没有同步到侧边栏  ",
  );

  // Optimistic title is trimmed, collapsed to single line, and truncated to 28 chars + ellipsis
  const createdSession = state.sessions.find((s) => s.id === "real-s9");
  assert.ok(createdSession);
  assert.notEqual(createdSession?.title, "新会话");
  assert.notEqual(createdSession?.title, "metis");
  assert.ok(createdSession!.title.endsWith("…"));
  assert.equal(Array.from(createdSession!.title).length, 29);

  // Hydrating when backend title is still null (normalizes to 新会话) must NOT regress optimistic title
  await hydrateNodeData(api, state, "local");
  assert.equal(
    state.sessions.find((s) => s.id === "real-s9")?.title,
    createdSession?.title,
  );

  // Once backend generates a real title, hydrate updates it cleanly
  serverTitle = "排查 Tool Call 与标题同步";
  await hydrateNodeData(api, state, "local");
  assert.equal(
    state.sessions.find((s) => s.id === "real-s9")?.title,
    "排查 Tool Call 与标题同步",
  );
});
