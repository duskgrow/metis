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
const { findBorrowableSessionId, resolveHostTerminalSessionId } =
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

test("findBorrowableSessionId matches real non-archived non-ACP non-subagent session by cwd then project", () => {
  const sessions = [
    makeSession("s-arch", { cwd: "/repo/metis", archived: true }),
    makeSession("9c5b8f4c-76cd-4db6-b0ae-3065a563caf9", {
      cwd: "/repo/metis",
      project: "metis",
      origin: "subagent",
      parentSessionId: "s-real",
    }),
    makeSession("acp-1", { cwd: "/repo/metis", provider: "acp:codex" }),
    makeSession("acp:2", { cwd: "/repo/metis", provider: "acp:claude-code" }),
    makeSession("s-real", { cwd: "/repo/metis", project: "metis" }),
    makeSession("s-sub-other", {
      cwd: "/repo/other",
      project: "other",
      origin: "subagent",
      parentSessionId: "s-other",
    }),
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

test("resolveHostTerminalSessionId never returns a subagent session ID and resolves ancestor or workspace DSH owner", () => {
  const rootParent = makeSession("dsh-root", {
    cwd: "/repo/metis",
    project: "metis",
  });
  const directChild = makeSession("9c5b8f4c-76cd-4db6-b0ae-3065a563caf9", {
    cwd: "/repo/metis",
    project: "metis",
    origin: "subagent",
    parentSessionId: "dsh-root",
  });
  const nestedGrandchild = makeSession("dsh-grandchild", {
    cwd: "/repo/metis",
    project: "metis",
    origin: "subagent",
    parentSessionId: directChild.id,
  });
  const orphanSubagent = makeSession("dsh-orphan-sub", {
    cwd: "/repo/metis",
    project: "metis",
    origin: "subagent",
    parentSessionId: "missing-parent",
  });
  const forkedOrdinary = makeSession("dsh-fork", {
    cwd: "/repo/metis",
    project: "metis",
    parentSessionId: "dsh-root",
  });
  const acpSession = makeSession("acp-codex-1", {
    cwd: "/repo/metis",
    project: "metis",
    provider: "acp:codex",
  });
  const acpSubagent = makeSession("acp-codex-sub-1", {
    cwd: "/repo/metis",
    project: "metis",
    provider: "acp:codex",
    origin: "subagent",
    parentSessionId: "acp-codex-1",
  });
  const archivedParent = makeSession("dsh-archived-parent", {
    cwd: "/repo/archived-only",
    project: "archived-only",
    archived: true,
  });
  const archivedParentChild = makeSession("dsh-archived-child", {
    cwd: "/repo/archived-only",
    project: "archived-only",
    origin: "subagent",
    parentSessionId: archivedParent.id,
  });

  // Put subagents FIRST (simulating higher recency sort order) to prove they are never borrowed.
  const sessions = [
    directChild,
    nestedGrandchild,
    orphanSubagent,
    acpSubagent,
    acpSession,
    rootParent,
    forkedOrdinary,
    archivedParent,
    archivedParentChild,
  ];

  // 1. Direct & nested DSH subagents walk up to their non-subagent DSH root parent.
  assert.equal(
    resolveHostTerminalSessionId(sessions, directChild, null),
    "dsh-root",
  );
  assert.equal(
    resolveHostTerminalSessionId(sessions, nestedGrandchild, null),
    "dsh-root",
  );

  // 2. Orphan DSH subagent borrows an ordinary non-subagent DSH session in the same workspace.
  assert.equal(
    resolveHostTerminalSessionId(sessions, orphanSubagent, null),
    "dsh-root",
  );

  // 3. ACP session and ACP subagent borrow the ordinary DSH session, never the DSH subagent.
  assert.equal(
    resolveHostTerminalSessionId(sessions, acpSession, null),
    "dsh-root",
  );
  assert.equal(
    resolveHostTerminalSessionId(sessions, acpSubagent, null),
    "dsh-root",
  );

  // 4. Bare workspace context borrows the ordinary DSH session, never the DSH subagent.
  assert.equal(
    resolveHostTerminalSessionId(sessions, null, {
      hostId: "local",
      cwd: "/repo/metis",
      project: "metis",
    }),
    "dsh-root",
  );

  // 5. Ordinary forked DSH session (parentSessionId set, origin !== 'subagent') keeps its own ID.
  assert.equal(
    resolveHostTerminalSessionId(sessions, forkedOrdinary, null),
    "dsh-fork",
  );

  // 6. Subagent under an archived ordinary DSH parent falls back to the ordinary ancestor if no active sibling exists.
  assert.equal(
    resolveHostTerminalSessionId(sessions, archivedParentChild, null),
    "dsh-archived-parent",
  );
});

test("ACP draft materializes via unified sessions.create + models.select + chat.send and guards rapid double-send", async () => {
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
  const createReqs: Array<Record<string, unknown>> = [];
  const selectReqs: Array<Record<string, unknown>> = [];
  let releaseCreate: (() => void) | null = null;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const polled: string[] = [];

  const api = {
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async (req: Record<string, unknown>) => {
        calls.push("sessions.create");
        createReqs.push(req);
        await createGate;
        return { ok: true, data: { sessionId: "acp-99" } };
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
      select: async (req: Record<string, unknown>) => {
        calls.push("models.select");
        selectReqs.push(req);
        return { ok: true, data: {} };
      },
    },
    chat: {
      send: async () => {
        calls.push("chat.send");
        return { ok: true, data: {} };
      },
    },
  } as unknown as ElectronDesktopApi;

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

  assert.equal(calls.filter((c) => c === "sessions.create").length, 1);
  assert.equal(createReqs[0]?.provider, "acp:claude-code");
  assert.equal(calls.filter((c) => c === "models.select").length, 1);
  assert.equal(selectReqs[0]?.model, "claude-code-sonnet");
  assert.equal(selectReqs[0]?.reasoningEffort, "high");
  assert.equal(calls.filter((c) => c === "chat.send").length, 1);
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
      runtime: {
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
      sessionId: "acp-1",
      engineId: "codex",
      lastSeq: 1,
      truncated: false,
      events: [
        {
          seq: 1,
          timestampMs: 1_700_000_000_000,
          sessionId: "acp-1",
          kind: "assistant_delta",
          text: "stale",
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

test("deleteWorkspace blocks busy sessions, archives idle sessions on demand, and cleans or switches draftSession", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["repo-a", "repo-b"],
    workspaceEntries: [
      {
        id: "ws-a",
        project: "repo-a",
        cwd: "/work/repo-a",
        pathExists: true,
        isGitRepo: true,
        branch: "main",
      },
      {
        id: "ws-b",
        project: "repo-b",
        cwd: "/work/repo-b",
        pathExists: true,
        isGitRepo: true,
        branch: "dev",
      },
    ],
    pendingCount: 0,
    runningCount: 0,
  });

  state.sessions = [
    makeSession("s-busy", {
      workspaceId: "ws-a",
      project: "repo-a",
      cwd: "/work/repo-a",
      status: "running",
    }),
    makeSession("s-idle", {
      workspaceId: "ws-a",
      project: "repo-a",
      cwd: "/work/repo-a",
      status: "idle",
    }),
    makeSession("acp-1", {
      workspaceId: "ws-a",
      project: "repo-a",
      cwd: "/work/repo-a",
      status: "idle",
      provider: "acp:codex",
    }),
  ];
  state.draftSession = {
    ...makeSession("draft:local:ws-a", {
      isDraft: true,
      workspaceId: "ws-a",
      project: "repo-a",
      cwd: "/work/repo-a",
      draftGit: { mode: "worktree", baseBranch: "main" },
    }),
  };
  state.messagesBySession["draft:local:ws-a"] = [];

  let wsItems = [
    { workspaceId: "ws-a", title: "repo-a", path: "/work/repo-a" },
    { workspaceId: "ws-b", title: "repo-b", path: "/work/repo-b" },
  ];
  const deletedWsIds: string[] = [];
  const archivedSids: string[] = [];
  const acpArchivedSids: string[] = [];

  const api = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: wsItems } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: null }),
      delete: async (req: { workspaceId: string }) => {
        deletedWsIds.push(req.workspaceId);
        wsItems = wsItems.filter((w) => w.workspaceId !== req.workspaceId);
        return {
          ok: true,
          data: { deleted: true, workspaceId: req.workspaceId },
        };
      },
      checkPaths: async (req: { paths: readonly string[] }) => ({
        ok: true,
        data: {
          results: Object.fromEntries(
            req.paths.map((p) => [
              p,
              {
                exists: false,
                isDirectory: false,
                isGitRepo: false,
                isWorktree: false,
                branch: "",
              },
            ]),
          ),
        },
      }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          items: state.sessions.map((s) => ({
            sessionId: s.id,
            cwd: s.cwd,
            running: s.status === "running",
            archived: s.archived,
            title: s.title,
          })),
        },
      }),
      archive: async (req: { sessionId: string }) => {
        if (req.sessionId.startsWith("acp-")) {
          acpArchivedSids.push(req.sessionId);
          return { ok: true, data: { ok: true } };
        }
        archivedSids.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: (_res, fb) => {
      state.lastError = fb;
    },
    applyCoordinator: () => {},
    hydrateAndSync: async (nodeId) => {
      await hydrateNodeData(api, state, nodeId);
    },
    refreshLiveState: async () => {},
  });

  // 1. Busy session in ws-a blocks deleteWorkspace
  const blocked = await extra.deleteWorkspace("local", "ws-a", {
    archiveActiveSessions: true,
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /正在运行|待处理/);
  assert.deepEqual(deletedWsIds, []);
  assert.deepEqual(archivedSids, []);

  // 2. Once busy session is idle, archiveActiveSessions archives idle DSH & ACP sessions and removes ws-a
  state.sessions[0]!.status = "idle";
  const removed = await extra.deleteWorkspace("local", "ws-a", {
    archiveActiveSessions: true,
  });
  assert.equal(removed.ok, true);
  assert.deepEqual(archivedSids, ["s-busy", "s-idle"]);
  assert.deepEqual(acpArchivedSids, ["acp-1"]);
  assert.deepEqual(removed.archivedSessionIds, ["acp-1", "s-busy", "s-idle"]);
  assert.deepEqual(deletedWsIds, ["ws-a"]);
  assert.deepEqual(
    state.hosts[0]!.workspaceEntries?.map((e) => e.id),
    ["ws-b"],
  );
  // Draft targeting removed ws-a switches to next available ws-b and resets draftGit
  assert.equal(state.draftSession?.workspaceId, "ws-b");
  assert.equal(state.draftSession?.cwd, "/work/repo-b");
  assert.deepEqual(state.draftSession?.draftGit, { mode: "local" });

  // 3. Deleting the last remaining workspace clears draftSession to null
  const removedLast = await extra.deleteWorkspace("local", "ws-b");
  assert.equal(removedLast.ok, true);
  assert.equal(state.draftSession, null);
  assert.deepEqual(state.hosts[0]!.workspaceEntries, []);

  // 4. Offline host never gets pathExists=false from checkWorkspacePaths
  state.hosts[0]!.status = "offline";
  (
    state.hosts[0]! as {
      workspaceEntries?: readonly {
        id: string;
        project: string;
        cwd: string;
        pathExists?: boolean;
      }[];
    }
  ).workspaceEntries = [{ id: "ws-x", project: "x", cwd: "/work/x" }];
  await extra.checkWorkspacePaths("local");
  assert.equal(state.hosts[0]!.workspaceEntries?.[0]?.pathExists, undefined);
});

test("L1/L2 git refresh detects branch drift, preserves/invalidates L2 branches, and clears drift via acknowledge/checkout", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-1",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
        isGitRepo: true,
        branch: "main",
      },
    ],
    pendingCount: 0,
    runningCount: 0,
  });
  state.sessions = [
    makeSession("s-main", {
      cwd: "/work/metis",
      branch: "main",
      status: "idle",
    }),
    makeSession("s-wt", {
      cwd: "/work/metis-wt",
      branch: "wt/a",
      isWorktree: true,
      baselineBranch: "wt/a",
      status: "idle",
    }),
  ];

  let currentBranch = "main";
  let currentDirty = 2;
  let nowMs = 10_000;

  const api = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: null }),
      gitStatus: async (req: {
        cwd?: string;
        mode?: "head" | "full";
        includeBranches?: boolean;
      }) => {
        const isWt = req.cwd === "/work/metis-wt";
        const base = {
          cwd: req.cwd ?? "/work/metis",
          pathExists: true,
          isGitRepo: true,
          repoRoot: "/work/metis",
          isWorktree: isWt,
          branch: isWt ? "wt/changed" : currentBranch,
          detached: false,
          headSha: "abc1234",
          refreshedAt: nowMs,
        };
        if (req.mode === "full" || req.includeBranches) {
          return {
            ok: true,
            data: {
              ...base,
              dirtyCount: currentDirty,
              branches: [
                { name: "main", current: currentBranch === "main" },
                { name: "feat/drift", current: currentBranch === "feat/drift" },
                { name: "feat/new", current: currentBranch === "feat/new" },
              ],
            },
          };
        }
        return { ok: true, data: base };
      },
      gitCheckout: async (req: { cwd: string; branch: string }) => {
        currentBranch = req.branch;
        return {
          ok: true,
          data: {
            cwd: req.cwd,
            pathExists: true,
            isGitRepo: true,
            repoRoot: "/work/metis",
            isWorktree: false,
            branch: req.branch,
            detached: false,
            headSha: "def5678",
            dirtyCount: 0,
            branches: [
              { name: "main", current: req.branch === "main" },
              { name: "feat/drift", current: req.branch === "feat/drift" },
              { name: "feat/new", current: req.branch === "feat/new" },
            ],
            refreshedAt: nowMs,
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: (_res, fb) => {
      state.lastError = fb;
    },
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
    now: () => nowMs,
  });

  // 1. L2 full refresh caches branches & sets baselineBranch=main
  await extra.refreshWorkspaceGit("local", "/work/metis", {
    mode: "full",
    includeBranches: true,
  });
  const key = "local::/work/metis";
  assert.equal(state.gitStatusByCwd[key]?.branches?.length, 3);
  assert.equal(state.sessions[0]!.baselineBranch, "main");
  assert.equal(state.sessions[0]!.branchDrift, null);

  // 2. L1 head refresh on same branch preserves cached L2 branches
  nowMs += 1000;
  await extra.refreshWorkspaceGit("local", "/work/metis", { mode: "head" });
  assert.equal(state.gitStatusByCwd[key]?.branches?.length, 3);

  // 3. External branch switch A -> B while running triggers drift & clears stale L2 fields
  state.sessions[0]!.status = "running";
  currentBranch = "feat/drift";
  nowMs += 1000;
  await extra.refreshWorkspaceGit("local", "/work/metis", { mode: "head" });
  assert.equal(state.gitStatusByCwd[key]?.branches, undefined);
  assert.equal(state.gitStatusByCwd[key]?.dirtyCount, undefined);
  assert.equal(state.sessions[0]!.branch, "feat/drift");
  assert.deepEqual(state.sessions[0]!.branchDrift, {
    from: "main",
    to: "feat/drift",
    duringRun: true,
    detectedAt: nowMs,
  });

  // 4. Checkout blocked while session is running
  const busyCheckout = await extra.checkoutWorkspaceBranch(
    "local",
    "/work/metis",
    { branch: "feat/new", sessionId: "s-main" },
  );
  assert.equal(busyCheckout.ok, false);
  assert.equal(busyCheckout.code, "SESSION_BUSY");

  // 5. acknowledgeBranchDrift updates baselineBranch to current branch and clears branchDrift
  extra.acknowledgeBranchDrift("s-main");
  assert.equal(state.sessions[0]!.baselineBranch, "feat/drift");
  assert.equal(state.sessions[0]!.branchDrift, null);

  // 6. Another external drift feat/drift -> main, then idle checkoutWorkspaceBranch clears drift and updates baseline
  state.sessions[0]!.status = "idle";
  currentBranch = "main";
  nowMs += 1000;
  await extra.refreshWorkspaceGit("local", "/work/metis", { mode: "head" });
  assert.equal(state.sessions[0]!.branchDrift?.from, "feat/drift");
  assert.equal(state.sessions[0]!.branchDrift?.to, "main");
  assert.equal(state.sessions[0]!.branchDrift?.duringRun, false);

  const checkoutOk = await extra.checkoutWorkspaceBranch(
    "local",
    "/work/metis",
    { branch: "feat/new", sessionId: "s-main" },
  );
  assert.equal(checkoutOk.ok, true);
  assert.equal(state.sessions[0]!.branch, "feat/new");
  assert.equal(state.sessions[0]!.baselineBranch, "feat/new");
  assert.equal(state.sessions[0]!.branchDrift, null);

  // 7. Worktree sessions do not raise branchDrift warnings
  await extra.refreshWorkspaceGit("local", "/work/metis-wt", { mode: "head" });
  assert.equal(state.sessions[1]!.branch, "wt/changed");
  assert.equal(state.sessions[1]!.branchDrift, undefined);

  // 8. Stream events trigger onGitRefresh with >=1500ms throttling for shell tool/result
  const refreshes: Array<{ hostId: string; cwd: string; reason: string }> = [];
  let streamNow = 50_000;
  const streamHooks = {
    ...noopHooks,
    now: () => streamNow,
    onGitRefresh: (hostId: string, cwd: string, reason: string) => {
      refreshes.push({ hostId, cwd, reason });
    },
  };
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: streamNow,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-main",
          timestamp: streamNow,
          payload: { type: "turn/start" },
        },
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-main",
          timestamp: streamNow,
          payload: {
            type: "tool/result",
            data: { toolName: "bash", toolCallId: "tc-1", output: "ok" },
          },
        },
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-main",
          timestamp: streamNow + 500,
          payload: {
            type: "tool/result",
            data: { toolName: "bash", toolCallId: "tc-2", output: "ok" },
          },
        },
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-main",
          timestamp: streamNow + 600,
          payload: {
            type: "tool/result",
            data: { toolName: "read_file", toolCallId: "tc-3", output: "ok" },
          },
        },
      ],
    },
    state,
    streamHooks,
  );
  // Expect turn/start + 1 throttled bash tool/result (2nd bash within 1500ms skipped; read_file ignored)
  assert.deepEqual(
    refreshes.map((r) => r.reason),
    ["turn/start", "shell/tool_result"],
  );

  // After 1500ms, another shell tool/result fires again, plus turn/end
  streamNow += 1600;
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: streamNow,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-main",
          timestamp: streamNow,
          payload: {
            type: "tool/result",
            data: { toolName: "shell_exec", toolCallId: "tc-4", output: "ok" },
          },
        },
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-main",
          timestamp: streamNow,
          payload: { type: "turn/end" },
        },
      ],
    },
    state,
    streamHooks,
  );
  assert.deepEqual(
    refreshes.map((r) => r.reason),
    ["turn/start", "shell/tool_result", "shell/tool_result", "turn/end"],
  );
});

test("draft worktree mode calls gitWorktreeCreate before session creation and never falls back to main repo on failure", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["metis", "other"],
    workspaceEntries: [
      {
        id: "ws-1",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
        isGitRepo: true,
        branch: "main",
      },
      {
        id: "ws-2",
        project: "other",
        cwd: "/work/other",
        pathExists: true,
        isGitRepo: true,
        branch: "dev",
      },
    ],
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

  const callOrder: Array<{ method: string; req: unknown }> = [];
  let failWorktree = true;

  const api = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: null }),
      gitWorktreeCreate: async (req: unknown) => {
        callOrder.push({ method: "workspaces.gitWorktreeCreate", req });
        if (failWorktree) {
          return { ok: false, error: "worktree path already exists" };
        }
        return {
          ok: true,
          data: {
            ok: true,
            worktreePath: "/work/.worktrees/metis-wt-1",
            branch: "wt/main-01",
            baseRef: "main",
            repoRoot: "/work/metis",
          },
        };
      },
    },
    sessions: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async (req: unknown) => {
        callOrder.push({ method: "sessions.create", req });
        return { ok: true, data: { sessionId: "real-wt-s1" } };
      },
    },
    models: {
      list: async () => ({ ok: true, data: {} }),
      listConfigurable: async () => ({ ok: true, data: {} }),
      discover: async () => ({ ok: true, data: { models: [] } }),
      select: async (req: unknown) => {
        callOrder.push({ method: "models.select", req });
        return { ok: true, data: {} };
      },
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async (req: unknown) => {
        callOrder.push({ method: "chat.send", req });
        return { ok: true, data: {} };
      },
      steer: async () => ({ ok: true, data: {} }),
      queue: async () => ({ ok: true, data: {} }),
      abort: async () => ({ ok: true, data: {} }),
      exportMarkdown: async () => ({ ok: true, data: "" }),
    },
  } as unknown as ElectronDesktopApi;

  const gitRefreshCalls: Array<{ hostId: string; cwd: string }> = [];
  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: (res, fb) => {
      state.lastError = res?.error || fb;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: (_n, ref) => (ref === "metis" ? "ws-1" : "ws-2"),
    resolveWorkspaceInfo: (_n, ref) =>
      ref === "metis" || ref === "ws-1"
        ? { id: "ws-1", title: "metis", path: "/work/metis" }
        : { id: "ws-2", title: "other", path: "/work/other" },
    followActive: async () => {},
    hydrateAndSync: async () => {},
    onGitRefresh: (hostId, cwd) => {
      gitRefreshCalls.push({ hostId, cwd });
    },
  });

  // 1. Draft defaults to local mode and triggers L1 refresh
  const draft1 = await sessionActions.createSession("local", "metis");
  assert.ok(draft1);
  assert.deepEqual(draft1?.draftGit, { mode: "local" });
  assert.deepEqual(gitRefreshCalls, [{ hostId: "local", cwd: "/work/metis" }]);

  // 2. Switching project resets draftGit back to local (clears baseBranch)
  sessionActions.setDraftGitConfig({ mode: "worktree", baseBranch: "main" });
  assert.deepEqual(state.draftSession?.draftGit, {
    mode: "worktree",
    baseBranch: "main",
  });
  await sessionActions.createSession("local", "other");
  assert.deepEqual(state.draftSession?.draftGit, { mode: "local" });

  // Switch back to metis and configure worktree mode
  const draft = await sessionActions.createSession("local", "metis");
  assert.ok(draft);
  sessionActions.setDraftGitConfig({ mode: "worktree", baseBranch: "main" });

  // 3. Failure in gitWorktreeCreate rolls back draft & NEVER falls back to main repo
  await sessionActions.sendMessage(draft!.id, "在独立 worktree 中重构认证模块");
  assert.deepEqual(
    callOrder.map((c) => c.method),
    ["workspaces.gitWorktreeCreate"],
  );
  assert.equal(state.draftSession?.id, draft!.id);
  assert.equal(state.draftSession?.status, "idle");
  assert.equal(
    state.draftSession?.draftPrefill,
    "在独立 worktree 中重构认证模块",
  );
  assert.equal(state.messagesBySession[draft!.id]?.length, 0);
  assert.equal(state.sessions.length, 0);
  assert.ok(state.lastError);

  // 4. Succeeding gitWorktreeCreate passes cwd=worktreePath (NO main workspaceId) and tags session as worktree
  callOrder.length = 0;
  failWorktree = false;
  await sessionActions.sendMessage(draft!.id, "在独立 worktree 中重构认证模块");
  assert.deepEqual(
    callOrder.map((c) => c.method),
    [
      "workspaces.gitWorktreeCreate",
      "sessions.create",
      "models.select",
      "chat.send",
    ],
  );
  assert.deepEqual(callOrder[0]!.req, {
    nodeId: "local",
    cwd: "/work/metis",
    baseRef: "main",
  });
  assert.deepEqual(callOrder[1]!.req, {
    nodeId: "local",
    cwd: "/work/.worktrees/metis-wt-1",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
  });
  assert.equal(state.draftSession, null);
  assert.equal(state.activeSessionId, "real-wt-s1");
  const created = state.sessions.find((s) => s.id === "real-wt-s1");
  assert.ok(created);
  assert.equal(created?.cwd, "/work/.worktrees/metis-wt-1");
  assert.equal(created?.workspaceId, undefined);
  assert.equal(created?.isWorktree, true);
  assert.equal(created?.branch, "wt/main-01");
  assert.equal(created?.baselineBranch, "wt/main-01");
  assert.equal(created?.repoRoot, "/work/metis");
  assert.equal(created?.draftGit, undefined);

  // 5. Mock bridge also supports draft worktree materialization, checkout, and workspace deletion
  const mockBridge = createMockBridge("normal");
  const mockDraft = await mockBridge.createSession("local", "metis");
  assert.ok(mockDraft);
  mockBridge.setDraftGitConfig({ mode: "worktree", baseBranch: "main" });
  await mockBridge.sendMessage(mockDraft!.id, "mock worktree test");
  const mockSnap = await mockBridge.getSnapshot();
  const mockMat = mockSnap.sessions.find(
    (s) => s.id === mockSnap.activeSessionId,
  );
  assert.equal(mockMat?.isWorktree, true);
  assert.equal(mockMat?.repoRoot, "~/project/metis");
  assert.ok(mockMat?.cwd.includes("/.worktrees/"));
  const coRes = await mockBridge.checkoutWorkspaceBranch(
    "local",
    "~/project/metis",
    { branch: "main", sessionId: "s-1" },
  );
  assert.equal(coRes.ok, true);
});

test("draft worktree mode validates and forwards custom branchName to gitWorktreeCreate (Electron & Mock)", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-1",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
        isGitRepo: true,
        branch: "main",
      },
    ],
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

  const wtCreateCalls: unknown[] = [];
  const sessionCreateCalls: unknown[] = [];

  const api = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: null }),
      gitWorktreeCreate: async (req: {
        nodeId?: string;
        cwd: string;
        baseRef?: string;
        branchName?: string;
      }) => {
        wtCreateCalls.push(req);
        return {
          ok: true,
          data: {
            ok: true,
            worktreePath: "/work/.worktrees/metis-custom",
            branch: req.branchName || "metis/wt-auto",
            baseRef: req.baseRef || "main",
            repoRoot: "/work/metis",
          },
        };
      },
    },
    sessions: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async (req: unknown) => {
        sessionCreateCalls.push(req);
        return { ok: true, data: { sessionId: "real-custom-wt" } };
      },
    },
    models: {
      list: async () => ({ ok: true, data: {} }),
      listConfigurable: async () => ({ ok: true, data: {} }),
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
    recordError: (res, fb) => {
      state.lastError = res?.error || fb;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    resolveWorkspaceInfo: () => ({
      id: "ws-1",
      title: "metis",
      path: "/work/metis",
    }),
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const draft = await sessionActions.createSession("local", "metis");
  assert.ok(draft);

  // 1. Invalid custom branchName is rejected before calling gitWorktreeCreate or sessions.create
  sessionActions.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/invalid..branch",
  });
  await sessionActions.sendMessage(draft!.id, "校验非法分支名");
  assert.equal(wtCreateCalls.length, 0);
  assert.equal(sessionCreateCalls.length, 0);
  assert.equal(state.draftSession?.id, draft!.id);
  assert.equal(state.draftSession?.draftPrefill, "校验非法分支名");
  assert.match(state.lastError ?? "", /无效的 Git 分支名/);

  // 2. Valid trimmed custom branchName is forwarded to gitWorktreeCreate
  state.lastError = null;
  sessionActions.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "  main  ",
    branchName: "  feat/custom-wt-01  ",
  });
  assert.deepEqual(state.draftSession?.draftGit, {
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/custom-wt-01",
  });

  await sessionActions.sendMessage(draft!.id, "使用自定义分支创建 worktree");
  assert.deepEqual(wtCreateCalls, [
    {
      nodeId: "local",
      cwd: "/work/metis",
      baseRef: "main",
      branchName: "feat/custom-wt-01",
    },
  ]);
  assert.equal(sessionCreateCalls.length, 1);
  const created = state.sessions.find((s) => s.id === "real-custom-wt");
  assert.equal(created?.branch, "feat/custom-wt-01");
  assert.equal(created?.baselineBranch, "feat/custom-wt-01");
  assert.equal(created?.isWorktree, true);

  // 3. Mock bridge validates custom branchName, uses custom name or metis/wt-* default, and registers worktree
  const mockBridge = createMockBridge("normal");
  const mockDraft1 = await mockBridge.createSession("local", "metis");
  assert.ok(mockDraft1);
  mockBridge.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "-bad-flag",
  });
  await mockBridge.sendMessage(mockDraft1!.id, "invalid mock branch");
  const snapAfterInvalid = await mockBridge.getSnapshot();
  assert.equal(snapAfterInvalid.draftSession?.id, mockDraft1!.id);
  assert.match(snapAfterInvalid.lastError ?? "", /无效的 Git 分支名/);

  mockBridge.setDraftGitConfig({
    mode: "worktree",
    baseBranch: "main",
    branchName: "feat/mock-custom-wt",
  });
  await mockBridge.sendMessage(mockDraft1!.id, "valid mock branch");
  const snapCustom = await mockBridge.getSnapshot();
  const customMat = snapCustom.sessions.find(
    (s) => s.id === snapCustom.activeSessionId,
  );
  assert.equal(customMat?.branch, "feat/mock-custom-wt");
  assert.equal(customMat?.isWorktree, true);
  const mockWtList = await mockBridge.listWorkspaceWorktrees(
    "local",
    "~/project/metis",
  );
  assert.ok(
    mockWtList?.worktrees.some(
      (w) => w.path === customMat?.cwd && w.branch === "feat/mock-custom-wt",
    ),
  );

  // Default branch name when branchName omitted uses metis/wt-*
  const mockDraft2 = await mockBridge.createSession("local", "metis");
  assert.ok(mockDraft2);
  mockBridge.setDraftGitConfig({ mode: "worktree", baseBranch: "main" });
  await mockBridge.sendMessage(mockDraft2!.id, "default mock wt branch");
  const snapDefault = await mockBridge.getSnapshot();
  const defaultMat = snapDefault.sessions.find(
    (s) => s.id === snapDefault.activeSessionId,
  );
  assert.match(defaultMat?.branch ?? "", /^metis\/wt-/);
});

test("listWorkspaceWorktrees and removeWorkspaceWorktree guard active sessions, propagate DIRTY_WORKTREE without archiving, clear cache, archive on demand, and refresh main repo", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push({
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "local",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-main",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
        isGitRepo: true,
        branch: "main",
      },
    ],
    pendingCount: 0,
    runningCount: 0,
  });

  const wtPath1 = "/work/.worktrees/wt-1";
  const wtPath2 = "/work/.worktrees/wt-2";
  state.gitStatusByCwd[`local::${wtPath1}`] = {
    cwd: wtPath1,
    pathExists: true,
    isGitRepo: true,
    repoRoot: "/work/metis",
    isWorktree: true,
    branch: "feat/wt-1",
    detached: false,
    dirtyCount: 3,
    refreshedAt: 1000,
  };
  state.gitStatusByCwd[`local::${wtPath2}`] = {
    cwd: wtPath2,
    pathExists: true,
    isGitRepo: true,
    repoRoot: "/work/metis",
    isWorktree: true,
    branch: "feat/wt-2",
    detached: false,
    dirtyCount: 0,
    refreshedAt: 1000,
  };

  state.sessions = [
    makeSession("s-wt1-busy", {
      cwd: wtPath1,
      branch: "feat/wt-1",
      isWorktree: true,
      repoRoot: "/work/metis",
      status: "running",
    }),
    makeSession("s-wt1-idle", {
      cwd: wtPath1,
      branch: "feat/wt-1",
      isWorktree: true,
      repoRoot: "/work/metis",
      status: "idle",
    }),
    makeSession("acp-wt1", {
      cwd: wtPath1,
      branch: "feat/wt-1",
      isWorktree: true,
      repoRoot: "/work/metis",
      status: "idle",
      provider: "acp:codex",
    }),
    makeSession("s-wt2-idle", {
      cwd: wtPath2,
      branch: "feat/wt-2",
      isWorktree: true,
      repoRoot: "/work/metis",
      status: "idle",
    }),
  ];
  state.draftSession = {
    ...makeSession("draft:local:wt-1", {
      isDraft: true,
      cwd: wtPath1,
      branch: "feat/wt-1",
      isWorktree: true,
      repoRoot: "/work/metis",
    }),
  };
  state.messagesBySession["draft:local:wt-1"] = [];

  const removeCalls: unknown[] = [];
  const archivedSids: string[] = [];
  const acpClosedSids: string[] = [];
  const gitStatusCalls: unknown[] = [];

  const api = {
    workspaces: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: {} }),
      pickDir: async () => ({ ok: true, data: null }),
      gitStatus: async (req: unknown) => {
        gitStatusCalls.push(req);
        return {
          ok: true,
          data: {
            cwd: "/work/metis",
            pathExists: true,
            isGitRepo: true,
            repoRoot: "/work/metis",
            isWorktree: false,
            branch: "main",
            detached: false,
            dirtyCount: 0,
            branches: [{ name: "main", current: true }],
            refreshedAt: 2000,
          },
        };
      },
      gitWorktrees: async () => ({
        ok: true,
        data: {
          repoRoot: "/work/metis",
          managedRoot: "/work/.worktrees",
          worktrees: [
            {
              path: "/work/metis",
              branch: "main",
              detached: false,
              isMain: true,
              isManaged: false,
              pathExists: true,
              dirtyCount: 0,
            },
            {
              path: wtPath1,
              branch: "feat/wt-1",
              detached: false,
              isMain: false,
              isManaged: true,
              pathExists: true,
              dirtyCount: 3,
            },
          ],
          refreshedAt: 1500,
        },
      }),
      gitWorktreeRemove: async (req: {
        worktreePath: string;
        force?: boolean;
        deleteBranch?: boolean;
      }) => {
        removeCalls.push(req);
        if (req.worktreePath.replace(/\/+$/, "") === wtPath1 && !req.force) {
          return {
            ok: false,
            code: "DIRTY_WORKTREE",
            error: "worktree has uncommitted changes",
            data: {
              ok: false,
              removedPath: "",
              dirtyCount: 3,
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            removedPath: req.worktreePath.replace(/\/+$/, ""),
            repoRoot: "/work/metis",
            branch:
              req.worktreePath.replace(/\/+$/, "") === wtPath1
                ? "feat/wt-1"
                : "feat/wt-2",
            branchDeleted: Boolean(req.deleteBranch),
          },
        };
      },
    },
    sessions: {
      list: async () => ({ ok: true, data: { items: [] } }),
      archive: async (req: { sessionId: string }) => {
        if (req.sessionId.startsWith("acp-")) {
          acpClosedSids.push(req.sessionId);
          return { ok: true, data: { ok: true } };
        }
        archivedSids.push(req.sessionId);
        return { ok: true, data: {} };
      },
    },
  } as unknown as ElectronDesktopApi;

  const extra = createElectronExtraActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. listWorkspaceWorktrees returns normalized worktree list
  const listed = await extra.listWorkspaceWorktrees("local", "/work/metis");
  assert.ok(listed);
  assert.equal(listed?.repoRoot, "/work/metis");
  assert.equal(listed?.managedRoot, "/work/.worktrees");
  assert.equal(listed?.worktrees.length, 2);

  // 2. Active running session blocks removal (with trailing slash path normalization)
  const blocked = await extra.removeWorkspaceWorktree("local", `${wtPath1}/`, {
    cwd: "/work/metis",
    archiveSessions: true,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "SESSION_ACTIVE");
  assert.equal(removeCalls.length, 0);
  assert.equal(archivedSids.length, 0);

  // 3. DIRTY_WORKTREE from backend is passed through with dirtyCount and NEVER archives sessions or clears cache
  state.sessions[0]!.status = "idle";
  const dirtyRes = await extra.removeWorkspaceWorktree("local", wtPath1, {
    cwd: "/work/metis",
    archiveSessions: true,
  });
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.code, "DIRTY_WORKTREE");
  assert.equal(dirtyRes.dirtyCount, 3);
  assert.equal(archivedSids.length, 0);
  assert.equal(acpClosedSids.length, 0);
  assert.ok(state.gitStatusByCwd[`local::${wtPath1}`]);
  assert.equal(state.sessions[0]!.archived, false);
  assert.equal(state.sessions[1]!.archived, false);

  // 4. Removing wtPath2 with archiveSessions: false cleans cache without archiving idle session
  const skipArchiveRes = await extra.removeWorkspaceWorktree("local", wtPath2, {
    archiveSessions: false,
  });
  assert.equal(skipArchiveRes.ok, true);
  assert.deepEqual(skipArchiveRes.archivedSessionIds, []);
  assert.equal(state.gitStatusByCwd[`local::${wtPath2}`], undefined);
  assert.equal(
    state.sessions.find((s) => s.id === "s-wt2-idle")?.archived,
    false,
  );

  // 5. Force removing wtPath1 with archiveSessions: true archives idle DSH & ACP sessions, marks cwdExists: false, cleans cache, switches draftSession, and refreshes main repo git
  const forceRes = await extra.removeWorkspaceWorktree("local", `${wtPath1}/`, {
    cwd: "/work/metis",
    force: true,
    deleteBranch: true,
    archiveSessions: true,
  });
  assert.equal(forceRes.ok, true);
  assert.equal(forceRes.removedPath, wtPath1);
  assert.equal(forceRes.branch, "feat/wt-1");
  assert.equal(forceRes.branchDeleted, true);
  assert.deepEqual(forceRes.archivedSessionIds, [
    "acp-wt1",
    "s-wt1-busy",
    "s-wt1-idle",
  ]);
  assert.deepEqual(archivedSids, ["s-wt1-busy", "s-wt1-idle"]);
  assert.deepEqual(acpClosedSids, ["acp-wt1"]);
  const archivedAcpWt1 = state.sessions.find((s) => s.id === "acp-wt1");
  assert.ok(archivedAcpWt1);
  assert.equal(archivedAcpWt1.archived, true);
  assert.equal(archivedAcpWt1.status, "archived");
  assert.equal(archivedAcpWt1.cwdExists, false);
  assert.equal(state.gitStatusByCwd[`local::${wtPath1}`], undefined);
  assert.equal(state.draftSession?.cwd, "/work/metis");
  assert.equal(state.draftSession?.workspaceId, "ws-main");

  // Wait a microtask tick for async main repo git refresh
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gitStatusCalls.length, 1);
  assert.deepEqual(gitStatusCalls[0], {
    nodeId: "local",
    cwd: "/work/metis",
    mode: "full",
    includeBranches: true,
  });

  // 6. Mock bridge full dirty -> force remove flow
  const mockBridge = createMockBridge("normal");
  const mockList = await mockBridge.listWorkspaceWorktrees(
    "local",
    "~/project/metis",
  );
  assert.ok(mockList);
  const dirtyMockWt = mockList!.worktrees.find(
    (w) => w.isManaged && (w.dirtyCount ?? 0) > 0,
  );
  assert.ok(dirtyMockWt);

  // Main worktree is rejected as MAIN_WORKTREE_FORBIDDEN
  const mainRemove = await mockBridge.removeWorkspaceWorktree(
    "local",
    "~/project/metis",
  );
  assert.equal(mainRemove.ok, false);
  assert.equal(mainRemove.code, "MAIN_WORKTREE_FORBIDDEN");

  // Dirty managed worktree returns DIRTY_WORKTREE without force
  const mockDirtyErr = await mockBridge.removeWorkspaceWorktree(
    "local",
    dirtyMockWt!.path,
    { cwd: "~/project/metis" },
  );
  assert.equal(mockDirtyErr.ok, false);
  assert.equal(mockDirtyErr.code, "DIRTY_WORKTREE");
  assert.equal(mockDirtyErr.dirtyCount, dirtyMockWt!.dirtyCount);

  // Dirty managed worktree succeeds with force: true and deleteBranch: true
  const mockForceOk = await mockBridge.removeWorkspaceWorktree(
    "local",
    dirtyMockWt!.path,
    { cwd: "~/project/metis", force: true, deleteBranch: true },
  );
  assert.equal(mockForceOk.ok, true);
  assert.equal(mockForceOk.removedPath, dirtyMockWt!.path);
  assert.equal(mockForceOk.branchDeleted, true);

  const mockSnapAfter = await mockBridge.getSnapshot();
  assert.equal(
    mockSnapAfter.gitStatusByCwd[`local::${dirtyMockWt!.path}`],
    undefined,
  );
  const mainBranchesAfter =
    mockSnapAfter.gitStatusByCwd["local::~/project/metis"]?.branches ?? [];
  assert.equal(
    mainBranchesAfter.some((b) => b.name === dirtyMockWt!.branch),
    false,
  );
  const mockListAfter = await mockBridge.listWorkspaceWorktrees(
    "local",
    "~/project/metis",
  );
  assert.equal(
    mockListAfter?.worktrees.some((w) => w.path === dirtyMockWt!.path),
    false,
  );
});

test("electron-session-actions: New Session applies role default model and sends it on first message (DSH & ACP)", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "local-dev",
      isLocal: true,
      status: "online",
      projects: ["metis"],
      workspaceEntries: [
        {
          id: "ws-metis",
          project: "metis",
          cwd: "/repo/metis",
          branch: "main",
        },
      ],
      sessionCount: 0,
      unreadCount: 0,
    },
  ];
  state.activeProvider = "anthropic";
  state.modelCatalogByNode.local = [
    {
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      providerName: "Anthropic",
      displayName: "Claude Sonnet 4.6",
      supportsTools: true,
      supportsVision: true,
      reasoning: {
        kind: "levels",
        levels: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        defaultLevel: "high",
      },
      configured: true,
    },
    {
      id: "gpt-5.4-codex",
      provider: "openai",
      providerName: "OpenAI",
      displayName: "GPT-5.4 Codex",
      supportsTools: true,
      supportsVision: true,
      reasoning: {
        kind: "levels",
        levels: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        defaultLevel: "high",
      },
      configured: true,
    },
    {
      id: "gemini-4-neon",
      provider: "acp:agy",
      providerName: "AGY",
      displayName: "Gemini 4 Neon",
      supportsTools: true,
      supportsVision: true,
      reasoning: {
        kind: "levels",
        levels: [
          { id: "high", label: "High" },
          { id: "xhigh", label: "XHigh" },
        ],
        defaultLevel: "high",
      },
      configured: true,
    },
  ];
  state.rolesByNode = {
    local: [
      {
        schemaVersion: 1,
        id: "orchestrator",
        name: "任务编排",
        description: "Default role",
        source: "user",
        isDefault: true,
        capabilities: ["fs.read", "fs.write"],
        permissions: { sandbox: "workspace-write", onAsk: "prompt", rules: [] },
        runtime: { preferredModel: "gpt-5.4-codex", effort: "low" },
        prompt: "You are orchestrator.",
      },
      {
        schemaVersion: 1,
        id: "planner",
        name: "架构规划",
        description: "Planner role",
        source: "user",
        capabilities: ["fs.read"],
        permissions: { sandbox: "read-only", onAsk: "prompt", rules: [] },
        runtime: {
          engineAffinity: "acp:agy",
          preferredModel: "gemini-4-neon",
          effort: "xhigh",
        },
        prompt: "You are planner.",
      },
    ],
  };

  const createCalls: Array<Record<string, unknown>> = [];
  const selectModelCalls: Array<Record<string, unknown>> = [];
  let seq = 0;

  const fakeApi = {
    sessions: {
      create: async (req: Record<string, unknown>) => {
        createCalls.push(req);
        const sid =
          typeof req.provider === "string" && req.provider.startsWith("acp:")
            ? `acp-agy-ses-${++seq}`
            : `dsh-ses-${++seq}`;
        return { ok: true, data: { sessionId: sid } };
      },
    },
    models: {
      select: async (req: Record<string, unknown>) => {
        selectModelCalls.push(req);
        return { ok: true, data: {} };
      },
    },
    chat: {
      send: async () => ({ ok: true, data: { accepted: true } }),
    },
    acp: {
      prompt: async () => ({ ok: true, data: { accepted: true } }),
    },
  };

  const actions = createElectronSessionActions({
    api: fakeApi as never,
    state,
    emit: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-metis",
    followActive: () => {},
    unfollowNode: () => {},
    recordError: () => {},
    setLastError: () => {},
    scheduleRefresh: () => {},
    hydrateAndSync: async () => {},
  });

  // Case 1: Default role (`orchestrator`) uses DSH openai/gpt-5.4-codex + low instead of activeProvider anthropic
  const dshDraft = await actions.createSession("local", "ws-metis");
  assert.equal(dshDraft.roleId, "orchestrator");
  assert.equal(dshDraft.provider, "openai");
  assert.equal(dshDraft.model, "gpt-5.4-codex");
  assert.equal(dshDraft.effort, "low");

  const dshSend = await actions.sendMessage(dshDraft.id, "hello dsh");
  assert.equal(dshSend.ok, true);
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0]?.roleId, "orchestrator");
  assert.equal(selectModelCalls[0]?.provider, "openai");
  assert.equal(selectModelCalls[0]?.model, "gpt-5.4-codex");
  assert.equal(selectModelCalls[0]?.reasoningEffort, "low");

  // Case 2: Explicit `planner` role with ACP model (`acp:agy` / `gemini-4-neon` / `xhigh`)
  const acpDraft = await actions.createSession("local", "ws-metis", undefined, {
    roleId: "planner",
  });
  assert.equal(acpDraft.roleId, "planner");
  assert.equal(acpDraft.provider, "acp:agy");
  assert.equal(acpDraft.model, "gemini-4-neon");
  assert.equal(acpDraft.effort, "xhigh");

  const acpSend = await actions.sendMessage(acpDraft.id, "hello planner");
  assert.equal(acpSend.ok, true);
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1]?.roleId, "planner");
  assert.equal(createCalls[1]?.provider, "acp:agy");
  assert.equal(createCalls[1]?.model, "gemini-4-neon");
  assert.equal(createCalls[1]?.reasoningEffort, "xhigh");
  assert.equal(selectModelCalls[1]?.provider, "acp:agy");
  assert.equal(selectModelCalls[1]?.model, "gemini-4-neon");
  assert.equal(selectModelCalls[1]?.reasoningEffort, "xhigh");
});

test("ACP sendMessage forwards mode='queue', rejects unsupported 'steer', reconciles queuedMessagesBySession, and rollbackAcpOptimistic preserves active status", async () => {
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
    makeSession("acp-agy-busy", {
      provider: "acp:agy",
      model: "gemini-4-hydrogen",
      status: "running",
      capabilities: {
        supportsQueue: true,
        supportsSteer: false,
      },
    }),
  ];
  state.messagesBySession["acp-agy-busy"] = [
    {
      id: "m-1",
      role: "user",
      content: "Turn 1",
      timestamp: "刚刚",
      blocks: [],
    },
  ];

  const sentPayloads: Array<Record<string, unknown>> = [];
  const queueUpdatePayloads: Array<Record<string, unknown>> = [];
  let failNextSend = false;

  const fakeApi = {
    chat: {
      send: async (req: Record<string, unknown>) => {
        sentPayloads.push(req);
        if (failNextSend) {
          failNextSend = false;
          return { ok: false, error: "network timeout" };
        }
        return {
          ok: true,
          data: {
            accepted: true,
            queued: true,
            queueItemId: "srv-acp-q-1",
          },
        };
      },
    },
    sessions: {
      updateQueue: async (req: Record<string, unknown>) => {
        queueUpdatePayloads.push(req);
        return { ok: true, data: { ok: true, queuedMessages: [] } };
      },
    },
  };

  const actions = createElectronSessionActions({
    api: fakeApi as never,
    state,
    emit: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
    recordError: () => {},
    acpPoller: {
      startPolling: () => {},
      stopPolling: () => {},
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
  });

  // 1. ACP rejects mode="steer" up front without dispatching to host
  const steerRes = await actions.sendMessage("acp-agy-busy", "try steer", { mode: "steer" });
  assert.equal(steerRes?.ok, false);
  assert.equal(sentPayloads.length, 0);

  // 2. Busy ACP session sends mode="queue" (NOT hardcoded "send"), enqueues visibly, and does NOT pollute messagesBySession
  const qRes = await actions.sendMessage("acp-agy-busy", "follow-up queued", { mode: "queue" });
  assert.equal(qRes?.ok, true);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0]?.mode, "queue");
  assert.equal(state.messagesBySession["acp-agy-busy"]?.length, 1, "queued send must not inject optimistic message into timeline");
  assert.deepEqual(
    state.queuedMessagesBySession["acp-agy-busy"]?.map((q) => ({ id: q.id, text: q.text })),
    [{ id: "srv-acp-q-1", text: "follow-up queued" }],
  );
  assert.equal(state.sessions[0]?.status, "running");

  // 3. Failed concurrent send on running ACP session rolls back ONLY its queued entry and MUST NOT force status="idle"
  failNextSend = true;
  const failedRes = await actions.sendMessage("acp-agy-busy", "will fail", { mode: "queue" });
  assert.equal(failedRes?.ok, false);
  assert.equal(
    state.sessions[0]?.status,
    "running",
    "rollbackAcpOptimistic must NOT clobber active running session to idle",
  );
  assert.deepEqual(
    state.queuedMessagesBySession["acp-agy-busy"]?.map((q) => q.id),
    ["srv-acp-q-1"],
  );

  // 4. Removing queued item calls sessions.updateQueue and clears local state
  await actions.removeQueuedMessage("acp-agy-busy", "srv-acp-q-1");
  assert.equal(queueUpdatePayloads.length, 1);
  assert.equal(queueUpdatePayloads[0]?.sessionId, "acp-agy-busy");
  assert.deepEqual(queueUpdatePayloads[0]?.action, { kind: "remove" });
  assert.equal(queueUpdatePayloads[0]?.itemId, "srv-acp-q-1");
  assert.deepEqual(state.queuedMessagesBySession["acp-agy-busy"], []);

  // 5. P1 #5 regression (a): queued send fails AFTER Turn 1 settled to idle -> rollback MUST NOT overwrite idle back to running
  state.sessions[0]!.status = "running";
  let onSendInvoke: (() => void) | null = null;
  const origSend = fakeApi.chat.send;
  fakeApi.chat.send = async (req: Record<string, unknown>) => {
    onSendInvoke?.();
    return origSend(req);
  };
  failNextSend = true;
  onSendInvoke = () => {
    state.sessions[0]!.status = "idle";
  };
  const settledBeforeFailRes = await actions.sendMessage("acp-agy-busy", "late fail", {
    mode: "queue",
  });
  assert.equal(settledBeforeFailRes?.ok, false);
  assert.equal(
    state.sessions[0]?.status,
    "idle",
    "rollbackAcpOptimistic must NOT overwrite settled idle back to stale running",
  );

  // 6. P1 #5 regression (b): idle send fails AFTER approval arrives mid-flight -> rollback MUST NOT overwrite approval back to idle
  failNextSend = true;
  onSendInvoke = () => {
    state.sessions[0]!.status = "approval";
  };
  const approvalMidFlightRes = await actions.sendMessage("acp-agy-busy", "idle send", {
    mode: "send",
  });
  assert.equal(approvalMidFlightRes?.ok, false);
  assert.equal(
    state.sessions[0]?.status,
    "approval",
    "rollbackAcpOptimistic must NOT overwrite live approval state back to idle",
  );
  onSendInvoke = null;
});
