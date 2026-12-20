import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
  ToolCallItem,
} from "../renderer/bridge/types.ts";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css") && context.parentURL?.includes("/renderer/")) {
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

const { createAcpSessionPoller, normalizeAcpSessionSummary } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { hydrateNodeData } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { isSubagentToolName, matchSubagentChildForTool } = await import(
  "../renderer/components/ToolTimeline.tsx"
);

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:43123",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-metis",
        project: "metis",
        cwd: "/work/metis",
        pathExists: true,
      },
    ],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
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
      contextTokens: "0",
    },
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: true,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    hosts: [makeHost()],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "test",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
    ...overrides,
  };
}

test("normalizeAcpSessionSummary hydrates ACP subagent metadata, title fallbacks, and status mapping", () => {
  const host = makeHost();

  const parent = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-parent-1",
      driverId: "agy",
      driverName: "Antigravity",
      cwd: "/work/metis",
      title: "Integrate ACP subagents",
      state: "idle",
      createdAtMs: 1_700_000_000_000,
      lastActivityMs: 1_700_000_050_000,
      subagentChildren: [
        {
          id: "acp-agy-sub-child-1",
          createdAt: 1_700_000_010_000,
          mode: "one-shot",
          label: "AGY Integration Researcher",
          name: "research",
        },
      ],
    },
    host,
  );
  assert.ok(parent);
  assert.equal(parent.origin, undefined);
  assert.equal(parent.parentSessionId, undefined);
  assert.deepEqual(parent.subagentChildren, [
    {
      id: "acp-agy-sub-child-1",
      createdAt: 1_700_000_010_000,
      mode: "one-shot",
      label: "AGY Integration Researcher",
      name: "research",
    },
  ]);

  const childWithDefaultMode = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-sub-child-1",
      driverId: "agy",
      driverName: "Antigravity",
      cwd: "/work/metis",
      state: "running",
      origin: "subagent",
      parentSessionId: "acp-agy-parent-1",
      subagentLabel: "AGY Integration Researcher",
      subagentName: "research",
      subagentTiming: {
        settledMs: 4200,
        active: { since: 1_700_000_010_000, through: 1_700_000_014_200 },
        lastTurnCompleted: false,
      },
    },
    host,
  );
  assert.ok(childWithDefaultMode);
  assert.equal(childWithDefaultMode.origin, "subagent");
  assert.equal(childWithDefaultMode.parentSessionId, "acp-agy-parent-1");
  assert.equal(childWithDefaultMode.subagentMode, "one-shot");
  assert.equal(childWithDefaultMode.subagentLabel, "AGY Integration Researcher");
  assert.equal(childWithDefaultMode.subagentName, "research");
  assert.equal(childWithDefaultMode.title, "AGY Integration Researcher");
  assert.equal(childWithDefaultMode.status, "running");
  assert.deepEqual(childWithDefaultMode.subagentTiming, {
    settledMs: 4200,
    active: { since: 1_700_000_010_000, through: 1_700_000_014_200 },
    lastTurnCompleted: false,
  });

  const childWaitingPerm = normalizeAcpSessionSummary(
    {
      sessionId: "acp-codex-sub-child-2",
      driverId: "codex",
      cwd: "/work/metis",
      state: "waiting_permission",
      origin: "subagent",
      parentSessionId: "acp-codex-parent-1",
      subagentMode: "continuable",
      subagentName: "code-reviewer",
    },
    host,
  );
  assert.ok(childWaitingPerm);
  assert.equal(childWaitingPerm.status, "approval");
  assert.equal(childWaitingPerm.subagentMode, "continuable");
  assert.equal(childWaitingPerm.title, "code-reviewer");

  const childErrorFallbackTitle = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-sub-child-3",
      driverId: "agy",
      cwd: "/work/metis",
      state: "error",
      origin: "subagent",
      parentSessionId: "acp-agy-parent-1",
    },
    host,
  );
  assert.ok(childErrorFallbackTitle);
  assert.equal(childErrorFallbackTitle.status, "idle");
  assert.equal(childErrorFallbackTitle.title, "Subagent");
});

test("createAcpSessionPoller handles live subagent upserts, session_message streaming, and upsertToolCall fixes", async () => {
  const parentId = "acp-agy-parent-1";
  const childId = "acp-agy-sub-11111111-2222-3333-4444-555555555555";
  const state = makeSnapshot({
    sessions: [
      makeSession(parentId, {
        title: "Parent ACP",
        provider: "acp:agy",
        engineLabel: "Antigravity",
        status: "running",
      }),
    ],
  });

  let emitCount = 0;
  const longPrompt = "P".repeat(350);
  const seenSinceSeqBySession: Record<string, number[]> = {};

  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async (req: {
        nodeId: string;
        sessionId: string;
        sinceSeq?: number;
      }) => {
        (seenSinceSeqBySession[req.sessionId] ??= []).push(req.sinceSeq ?? 0);
        if (req.sessionId === parentId) {
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 5,
              hasMore: false,
              state: "running",
              events: [
                {
                  seq: 1,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 10_000,
                  kind: "subagent",
                  childSessionId: "11111111-2222-3333-4444-555555555555",
                  title: "AGY Integration Researcher",
                  description: "research",
                  state: "running",
                  payload: {},
                },
                {
                  seq: 2,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 10_500,
                  kind: "tool_call",
                  callId: "tc-sub-1",
                  name: "invoke_subagent",
                  summary: "Run invoke_subagent",
                  status: "running",
                  rawInput: {
                    Prompt: longPrompt,
                    Role: "AGY Integration Researcher",
                    TypeName: "research",
                  },
                  isSubagent: true,
                },
                {
                  seq: 3,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 12_250,
                  kind: "tool_call",
                  callId: "tc-sub-1",
                  // Intentionally uses generic name & omits summary/rawInput to test preservation + outputPreview
                  name: "tool",
                  status: "done",
                  outputPreview: "Research findings ready.",
                  childSessionId: "11111111-2222-3333-4444-555555555555",
                },
                {
                  seq: 4,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 12_500,
                  kind: "tool_call",
                  callId:
                    "11111111-2222-3333-4444-555555555555:call_perm_9",
                  name: "run_command",
                  summary: "git status",
                  status: "done",
                  outputPreview: "On branch main",
                  childSessionId: "11111111-2222-3333-4444-555555555555",
                },
                {
                  seq: 5,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 13_000,
                  kind: "subagent",
                  childSessionId: childId,
                  title: "AGY Integration Researcher",
                  description: "research",
                  state: "idle",
                  payload: {},
                },
              ],
            },
          };
        }

        if (req.sessionId === childId) {
          return {
            ok: true,
            data: {
              sessionId: childId,
              protocol: "acp",
              lastSeq: 5,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 1,
                  sessionId: childId,
                  protocol: "acp",
                  timestampMs: 10_100,
                  kind: "user_message",
                  id: "task-1",
                  subagentRole: "delegated_task",
                  isChunk: true,
                  text: "Audit ACP ",
                },
                {
                  seq: 2,
                  sessionId: childId,
                  protocol: "acp",
                  timestampMs: 10_150,
                  kind: "user_message",
                  id: "task-1",
                  subagentRole: "delegated_task",
                  isChunk: true,
                  text: "subagent events.",
                },
                {
                  seq: 3,
                  sessionId: childId,
                  protocol: "acp",
                  timestampMs: 10_800,
                  kind: "thinking_delta",
                  text: "Checking normalizer...",
                },
                {
                  seq: 4,
                  sessionId: childId,
                  protocol: "acp",
                  timestampMs: 11_000,
                  kind: "assistant_delta",
                  messageId: "reply-1",
                  subagentRole: "child_reply",
                  text: "Verified ",
                },
                {
                  seq: 5,
                  sessionId: childId,
                  protocol: "acp",
                  timestampMs: 11_200,
                  kind: "assistant_delta",
                  messageId: "reply-1",
                  subagentRole: "child_reply",
                  text: "all subagent contracts.",
                },
              ],
            },
          };
        }

        return {
          ok: true,
          data: {
            sessionId: req.sessionId,
            protocol: "acp",
            lastSeq: 0,
            hasMore: false,
            events: [],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {
      emitCount += 1;
    },
  });

  try {
    await poller.pollOnce("local", parentId);
    assert.equal(emitCount, 1);

    // 1. Child session was upserted into state.sessions and parent.subagentChildren (deduplicated)
    const child = state.sessions.find((s) => s.id === childId);
    assert.ok(child);
    assert.equal(child.origin, "subagent");
    assert.equal(child.parentSessionId, parentId);
    assert.equal(child.subagentMode, "one-shot");
    assert.equal(child.subagentLabel, "AGY Integration Researcher");
    assert.equal(child.subagentName, "research");
    assert.equal(child.provider, "acp:agy");
    assert.equal(child.engineLabel, "Antigravity");
    assert.equal(child.hostId, "local");
    assert.equal(child.project, "metis");
    assert.equal(child.cwd, "/work/metis");
    assert.equal(child.status, "idle");

    const parent = state.sessions.find((s) => s.id === parentId)!;
    assert.equal(parent.subagentChildren?.length, 1);
    assert.equal(parent.subagentChildren?.[0]?.id, childId);
    assert.equal(
      parent.subagentChildren?.[0]?.label,
      "AGY Integration Researcher",
    );

    // 2. upsertToolCall preserved name/summary, formatted Role (TypeName), kept >200-char input, tracked durationMs, linked delegatedChildSessionId/subagentSessionId, and routed bubbled child tool into subagentProgress without flat leakage
    const parentMsgs = state.messagesBySession[parentId] ?? [];
    assert.equal(parentMsgs.length, 1);
    const toolBlock = parentMsgs[0]?.blocks?.find((b) => b.kind === "tools");
    assert.ok(toolBlock && toolBlock.kind === "tools");
    assert.equal(toolBlock.tools.length, 1);

    const invokeTool = toolBlock.tools[0]!;
    assert.equal(invokeTool.id, "tc-sub-1");
    assert.equal(invokeTool.name, "invoke_subagent");
    assert.equal(invokeTool.toolKind, "subagent");
    assert.equal(invokeTool.summary, "AGY Integration Researcher (research)");
    assert.equal(invokeTool.status, "done");
    assert.equal(invokeTool.durationMs, 1750);
    assert.ok(invokeTool.inputPreview && invokeTool.inputPreview.length > 350);
    assert.ok(invokeTool.inputPreview.includes('"Role":"AGY Integration Researcher"'));
    assert.equal(invokeTool.outputPreview, "Research findings ready.");
    assert.equal(invokeTool.delegatedChildSessionId, childId);
    assert.equal(invokeTool.subagentSessionId, childId);
    assert.equal(invokeTool.subagentProgress?.totalSteps, 1);
    assert.equal(invokeTool.subagentProgress?.completedSteps, 1);
    assert.equal(invokeTool.subagentProgress?.runningSteps, 0);
    assert.equal(invokeTool.subagentProgress?.recentSteps[0]?.name, "run_command");
    assert.equal(invokeTool.subagentProgress?.recentSteps[0]?.toolKind, "execute");
    assert.equal(invokeTool.subagentProgress?.recentSteps[0]?.summary, "git status");
    assert.equal(invokeTool.subagentProgress?.recentSteps[0]?.status, "done");

    // 3. Clicking the settled child subagent fetches from sinceSeq = 0 and materializes delegated_task + chunked child_reply
    await poller.pollOnce("local", childId);
    assert.deepEqual(seenSinceSeqBySession[childId], [0]);
    const childMsgs = state.messagesBySession[childId] ?? [];
    assert.equal(childMsgs.length, 2);
    assert.equal(childMsgs[0]?.role, "user");
    assert.equal(childMsgs[0]?.content, "Audit ACP subagent events.");
    assert.equal(childMsgs[1]?.role, "assistant");
    assert.equal(childMsgs[1]?.thinking, "Checking normalizer...");
    assert.equal(childMsgs[1]?.content, "Verified all subagent contracts.");
    assert.equal(childMsgs[1]?.streaming, false);
    assert.equal(poller.isPolling?.(childId), false);
  } finally {
    poller.dispose();
  }
});

test("createAcpSessionPoller keeps polling parent session while child subagent is active and stops once settled", async () => {
  const parentId = "acp-agy-parent-keepalive";
  const childDriverId = "child-bg-1";
  const childId = `acp-agy-sub-${childDriverId}`;
  const state = makeSnapshot({
    sessions: [
      makeSession(parentId, {
        provider: "acp:agy",
        status: "running",
      }),
    ],
  });

  let step = 0;
  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async () => {
        step += 1;
        if (step === 1) {
          // Parent hits idle while child subagent is still running
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 2,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 1,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 20_000,
                  kind: "subagent",
                  childSessionId: childDriverId,
                  title: "Background Worker",
                  state: "running",
                  payload: {},
                },
                {
                  seq: 2,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 20_100,
                  kind: "state_change",
                  state: "idle",
                },
              ],
            },
          };
        }
        // Subsequent poll: child finishes
        return {
          ok: true,
          data: {
            sessionId: parentId,
            protocol: "acp",
            lastSeq: 3,
            hasMore: false,
            state: "idle",
            events: [
              {
                seq: 3,
                sessionId: parentId,
                protocol: "acp",
                timestampMs: 21_000,
                kind: "subagent",
                childSessionId: childDriverId,
                title: "Background Worker",
                state: "idle",
                payload: {},
              },
            ],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    activePollIntervalMs: 60_000,
    childWaitPollIntervalMs: 60_000,
  });

  try {
    poller.startPolling("local", parentId);
    // Allow immediate pollOnce kicked off by startPolling to complete
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(state.sessions.find((s) => s.id === parentId)?.status, "idle");
    assert.equal(state.sessions.find((s) => s.id === childId)?.status, "running");
    assert.equal(
      poller.isPolling?.(parentId),
      true,
      "polling must stay alive while child subagent is running",
    );

    // Next poll settles child -> poller must stop automatically
    await poller.pollOnce("local", parentId);
    assert.equal(state.sessions.find((s) => s.id === childId)?.status, "idle");
    assert.equal(
      poller.isPolling?.(parentId),
      false,
      "polling must stop once both parent and all child subagents are settled",
    );
  } finally {
    poller.dispose();
  }
});

test("ToolTimeline matches explicit subagentSessionId, multiple agy invoke_subagent cards by PascalCase Role/summary, and rejects manage_subagents", () => {
  assert.equal(isSubagentToolName("spawnAgent"), true);
  assert.equal(isSubagentToolName("spawnagent"), true);
  assert.equal(isSubagentToolName("invoke_subagent"), true);
  assert.equal(isSubagentToolName("manage_subagents"), false);

  const parent = makeSession("acp-agy-parent", {
    title: "ACP Architecture Audit",
    provider: "acp:agy",
    subagentChildren: [
      {
        id: "acp-agy-sub-1",
        mode: "one-shot",
        label: "AGY Integration Researcher",
        name: "research",
      },
      {
        id: "acp-agy-sub-2",
        mode: "one-shot",
        label: "UI Component Auditor",
        name: "research",
      },
    ],
  });
  const child1 = makeSession("acp-agy-sub-1", {
    title: "AGY Integration Researcher",
    parentSessionId: parent.id,
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "AGY Integration Researcher",
    subagentName: "research",
  });
  const child2 = makeSession("acp-agy-sub-2", {
    title: "UI Component Auditor",
    parentSessionId: parent.id,
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "UI Component Auditor",
    subagentName: "research",
  });
  const allSessions = [parent, child1, child2];

  // 1. Explicit tool.subagentSessionId wins immediately (even for non-subagent bubbled tool calls)
  const bubbledPermTool: ToolCallItem = {
    id: "tc-bubbled",
    name: "run_command",
    summary: "pnpm test",
    status: "done",
    durationMs: 420,
    subagentSessionId: "acp-agy-sub-2",
  };
  assert.equal(
    matchSubagentChildForTool(bubbledPermTool, parent, allSessions)?.id,
    "acp-agy-sub-2",
  );

  // 2. Multiple agy invoke_subagent calls sharing TypeName="research" disambiguate cleanly by PascalCase Role
  const invokeCard1: ToolCallItem = {
    id: "tc-inv-1",
    name: "invoke_subagent",
    summary: "Run invoke_subagent",
    status: "done",
    durationMs: 1200,
    inputPreview: JSON.stringify({
      Role: "AGY Integration Researcher",
      TypeName: "research",
      Prompt: "Inspect acp-runtime",
    }),
  };
  const invokeCard2: ToolCallItem = {
    id: "tc-inv-2",
    name: "invoke_subagent",
    summary: "Run invoke_subagent",
    status: "done",
    durationMs: 1500,
    inputPreview: JSON.stringify({
      Role: "UI Component Auditor",
      TypeName: "research",
      Prompt: "Inspect ToolTimeline",
    }),
  };
  assert.equal(
    matchSubagentChildForTool(invokeCard1, parent, allSessions)?.id,
    "acp-agy-sub-1",
  );
  assert.equal(
    matchSubagentChildForTool(invokeCard2, parent, allSessions)?.id,
    "acp-agy-sub-2",
  );

  // 3. Matching by formatted "Role (TypeName)" summary alone (e.g. without rawInput)
  const summaryOnlyCard2: ToolCallItem = {
    id: "tc-inv-2-summary",
    name: "invoke_subagent",
    summary: "UI Component Auditor (research)",
    status: "running",
    durationMs: 0,
  };
  assert.equal(
    matchSubagentChildForTool(summaryOnlyCard2, parent, allSessions)?.id,
    "acp-agy-sub-2",
  );

  // 4. manage_subagents must NEVER attach as a single-child drill-down card (even with 1 child or ID in output)
  const soloParent = makeSession("acp-agy-solo", { provider: "acp:agy" });
  const soloChild = makeSession("acp-agy-sub-solo", {
    parentSessionId: soloParent.id,
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "Solo Worker",
  });
  const manageCall: ToolCallItem = {
    id: "tc-manage",
    name: "manage_subagents",
    summary: "Check subagent status",
    status: "done",
    durationMs: 30,
    inputPreview: JSON.stringify({ Action: "list" }),
    outputPreview: "Active: acp-agy-sub-solo",
  };
  assert.equal(
    matchSubagentChildForTool(manageCall, soloParent, [soloParent, soloChild]),
    null,
  );
});

test("hydrateNodeData / mergeNodeSessions preserves ACP subagent metadata across partial refreshes and prunes deleted children", async () => {
  const host = makeHost();
  const parentId = "acp-agy-parent-refresh";
  const child1Id = "acp-agy-sub-c1";
  const child2Id = "acp-agy-sub-c2";

  const prevParent = makeSession(parentId, {
    provider: "acp:agy",
    subagentChildren: [
      {
        id: child1Id,
        mode: "one-shot",
        createdAt: 1000,
        label: "Researcher",
        name: "research",
      },
      {
        id: child2Id,
        mode: "one-shot",
        createdAt: 2000,
        label: "Deleted Child",
        name: "self",
      },
    ],
  });
  const prevChild1 = makeSession(child1Id, {
    provider: "acp:agy",
    origin: "subagent",
    parentSessionId: parentId,
    subagentMode: "one-shot",
    subagentLabel: "Researcher",
    subagentName: "research",
    subagentTiming: { settledMs: 4200, lastTurnCompleted: true },
  });

  const state = makeSnapshot({
    hosts: [host],
    sessions: [prevParent, prevChild1],
  });

  // Incoming partial refresh omits optional subagent fields and no longer includes child2Id
  const api = {
    workspaces: { list: async () => ({ ok: true, data: { items: [] } }) },
    mcp: { status: async () => ({ ok: true, data: { servers: [] } }) },
    models: { list: async () => ({ ok: true, data: { providers: [] } }) },
    providers: {
      listConfigured: async () => ({ ok: true, data: { providers: [] } }),
    },
    settings: { get: async () => ({ ok: true, data: {} }) },
    acp: {
      enginesList: async () => ({ ok: true, data: { engines: [] } }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: parentId,
              engineId: "acp:agy",
              engineDisplayName: "Antigravity",
              protocol: "acp",
              cwd: "/work/metis",
              state: "idle",
              createdAtMs: 1000,
              lastActivityMs: 2000,
              archived: false,
              capabilities: {},
            },
            {
              sessionId: child1Id,
              engineId: "acp:agy",
              engineDisplayName: "Antigravity",
              protocol: "acp",
              cwd: "/work/metis",
              state: "idle",
              createdAtMs: 1000,
              lastActivityMs: 2000,
              archived: false,
              capabilities: {},
            },
          ],
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  await hydrateNodeData(api, state, "local");

  const mergedParent = state.sessions.find((s) => s.id === parentId);
  const mergedChild1 = state.sessions.find((s) => s.id === child1Id);
  assert.ok(mergedParent);
  assert.ok(mergedChild1);

  assert.equal(mergedChild1.origin, "subagent");
  assert.equal(mergedChild1.parentSessionId, parentId);
  assert.equal(mergedChild1.subagentMode, "one-shot");
  assert.equal(mergedChild1.subagentLabel, "Researcher");
  assert.equal(mergedChild1.subagentName, "research");
  assert.deepEqual(mergedChild1.subagentTiming, {
    settledMs: 4200,
    lastTurnCompleted: true,
  });
  // Live child1Id is preserved, deleted child2Id is not resurrected
  assert.deepEqual(
    mergedParent.subagentChildren?.map((c) => c.id),
    [child1Id],
  );
});

test("stopSession restores running status and resumes polling when ACP subagent returns SUBAGENT_NOT_CANCELLABLE", async () => {
  const childId = "acp-agy-sub-running-1";
  const host = makeHost();
  const state = makeSnapshot({
    hosts: [host],
    sessions: [
      makeSession(childId, {
        provider: "acp:agy",
        origin: "subagent",
        parentSessionId: "acp-agy-parent-1",
        subagentMode: "one-shot",
        status: "running",
      }),
    ],
  });

  const abortingSessions = new Map<string, number>();
  const startedPolls: string[] = [];
  const stoppedPolls: string[] = [];

  const api = {
    sessions: {
      stop: async () => ({
        ok: false,
        code: "SUBAGENT_NOT_CANCELLABLE",
        error: "ACP subagent session does not support cancellation",
      }),
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: (res, fallback) => {
      state.lastError = res?.error ?? fallback;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    resolveWorkspaceInfo: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
    acpPoller: {
      pollOnce: async () => {},
      startPolling: (_nodeId, sid) => startedPolls.push(sid),
      stopPolling: (sid) => stoppedPolls.push(sid),
      resolvePermissionOptionId: () => undefined,
      clearPermissionOptions: () => {},
      dispose: () => {},
    },
    abortingSessions,
  });

  await actions.stopSession(childId);

  assert.equal(state.sessions[0]?.status, "running");
  assert.equal(abortingSessions.has(childId), false);
  assert.deepEqual(stoppedPolls, [childId]);
  assert.deepEqual(startedPolls, [childId]);
  assert.ok(state.lastError?.includes("cancellation"));
});

test("stopSession resumes ACP polling after successful cancel to consume terminal events", async () => {
  const sessionId = "acp-agy-running-cancel-1";
  const host = makeHost();
  const state = makeSnapshot({
    hosts: [host],
    sessions: [
      makeSession(sessionId, {
        provider: "acp:agy",
        status: "running",
      }),
    ],
  });

  const startedPolls: string[] = [];
  const stoppedPolls: string[] = [];
  const api = {
    sessions: {
      stop: async () => ({ ok: true, data: {} }),
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    resolveWorkspaceInfo: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
    acpPoller: {
      pollOnce: async () => {},
      startPolling: (_nodeId, sid) => startedPolls.push(sid),
      stopPolling: (sid) => stoppedPolls.push(sid),
      resolvePermissionOptionId: () => undefined,
      clearPermissionOptions: () => {},
      dispose: () => {},
    },
    abortingSessions: new Map<string, number>(),
  });

  await actions.stopSession(sessionId);

  assert.equal(state.sessions[0]?.status, "idle");
  assert.deepEqual(stoppedPolls, [sessionId]);
  assert.deepEqual(startedPolls, [sessionId]);
});

test("createAcpSessionPoller resolves hyphenated driverId child IDs even without session.provider", async () => {
  const parentId =
    "acp-claude-agent-acp-550e8400-e29b-41d4-a716-446655440000";
  const childDriverId = "drv-child-77";
  const expectedChildId = `acp-claude-agent-acp-sub-${childDriverId}`;

  const state = makeSnapshot({
    hosts: [makeHost()],
    sessions: [
      makeSession(parentId, {
        provider: undefined,
        status: "running",
      }),
    ],
  });

  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async () => ({
        ok: true,
        data: {
          sessionId: parentId,
          protocol: "acp",
          lastSeq: 1,
          hasMore: false,
          state: "running",
          events: [
            {
              seq: 1,
              sessionId: parentId,
              protocol: "acp",
              timestampMs: 30_000,
              kind: "subagent",
              childSessionId: childDriverId,
              title: "Claude Subagent",
              state: "running",
            },
          ],
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
  });

  try {
    await poller.pollOnce("local", parentId);
    const child = state.sessions.find((s) => s.id === expectedChildId);
    assert.ok(child, `expected child session ${expectedChildId} to be upserted`);
    assert.equal(child.parentSessionId, parentId);
    assert.equal(child.origin, "subagent");
  } finally {
    poller.dispose();
  }
});

test("createAcpSessionPoller handles resetRequired full replay without losing trailing optimistic user message", async () => {
  const sid = "acp-agy-reset-1";
  const state = makeSnapshot({
    hosts: [makeHost()],
    sessions: [makeSession(sid, { provider: "acp:agy", status: "running" })],
    messagesBySession: {
      [sid]: [
        {
          id: "u-1700000001234",
          seq: 1,
          role: "user",
          content: "Just sent turn 2",
          timestamp: "10:05",
        },
      ],
    },
  });

  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async () => ({
        ok: true,
        data: {
          sessionId: sid,
          protocol: "acp",
          lastSeq: 2,
          hasMore: false,
          truncated: true,
          state: "running",
          events: [
            {
              seq: 1,
              sessionId: sid,
              protocol: "acp",
              timestampMs: 10_000,
              kind: "user_message",
              text: "Turn 1 prompt",
            },
            {
              seq: 2,
              sessionId: sid,
              protocol: "acp",
              timestampMs: 10_500,
              kind: "assistant_delta",
              text: "Turn 1 answer",
            },
          ],
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({ api, state, emit: () => {} });
  try {
    await poller.pollOnce("local", sid);
    const msgs = state.messagesBySession[sid] ?? [];
    assert.deepEqual(
      msgs.map((m) => [m.role, m.content]),
      [
        ["user", "Turn 1 prompt"],
        ["assistant", "Turn 1 answer"],
        ["user", "Just sent turn 2"],
      ],
    );
  } finally {
    poller.dispose();
  }
});

test("createAcpSessionPoller resetRequired replay deduplicates attachment-only optimistic user prompts", async () => {
  const { serializePromptWithAttachments } = await import(
    "../renderer/bridge/context-serialization.ts"
  );
  const sid = "acp-agy-reset-attachment-1";
  const attachment = {
    id: "att-1",
    kind: "file" as const,
    label: "main.ts",
    filePath: "src/main.ts",
  };
  const state = makeSnapshot({
    hosts: [makeHost()],
    sessions: [makeSession(sid, { provider: "acp:agy", status: "running" })],
    messagesBySession: {
      [sid]: [
        {
          id: "u-attachment",
          seq: 1,
          role: "user",
          content: "",
          attachments: [attachment],
          timestamp: "10:05",
        },
      ],
    },
  });

  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async () => ({
        ok: true,
        data: {
          sessionId: sid,
          protocol: "acp",
          lastSeq: 1,
          hasMore: false,
          truncated: true,
          state: "running",
          events: [
            {
              seq: 1,
              sessionId: sid,
              protocol: "acp",
              timestampMs: 10_000,
              kind: "user_message",
              text: serializePromptWithAttachments("", [attachment]),
            },
          ],
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({ api, state, emit: () => {} });
  try {
    await poller.pollOnce("local", sid);
    const msgs = state.messagesBySession[sid] ?? [];
    assert.deepEqual(
      msgs.map((m) => [m.role, m.content]),
      [["user", serializePromptWithAttachments("", [attachment])]],
    );
  } finally {
    poller.dispose();
  }
});

test("SessionRuntimeRegistry dispatches DSH, ACP, and newly registered custom RPC engines cleanly", async () => {
  const { createDefaultSessionRuntimeRegistry } = await import(
    "../renderer/bridge/session-runtime.ts"
  );
  const registry = createDefaultSessionRuntimeRegistry({
    api: {} as ElectronDesktopApi,
  });

  // Built-in adapters
  assert.equal(registry.adapterForSession("s-dsh-1").id, "dsh");
  assert.equal(registry.adapterForSession("acp-agy-1").id, "acp");
  assert.equal(registry.adapterForProvider("openai").id, "dsh");
  assert.equal(registry.adapterForProvider("acp:agy").id, "acp");

  // Registering a future external engine (e.g. pi RPC) intercepts its owned sessions/providers
  const stopped: string[] = [];
  registry.register({
    id: "pi-rpc",
    capabilities: {
      canFork: false,
      canDelete: true,
      canQueue: false,
      canSteer: true,
      canRename: false,
      canPin: false,
      supportsTurnDiff: false,
    },
    ownsSession: (sid, s) => sid.startsWith("pi-") || s?.provider === "rpc:pi",
    ownsProvider: (p) => p === "rpc:pi",
    archiveTree: async () => ({
      result: { ok: true, data: {} },
      archivedDescendantIds: [],
    }),
    restoreTree: async () => ({
      result: { ok: true, data: {} },
      restoredDescendantIds: [],
    }),
    stopSession: async (_nodeId, sid) => {
      stopped.push(sid);
      return { ok: true, data: {} };
    },
    selectModel: async () => ({ ok: true, data: {} }),
  });

  const piAdapter = registry.adapterForSession("pi-session-42");
  assert.equal(piAdapter.id, "pi-rpc");
  assert.equal(registry.adapterForProvider("rpc:pi").id, "pi-rpc");
  await piAdapter.stopSession("local", "pi-session-42");
  assert.deepEqual(stopped, ["pi-session-42"]);
});
