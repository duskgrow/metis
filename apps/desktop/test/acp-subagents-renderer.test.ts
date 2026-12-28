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

test("createAcpSessionPoller keeps polling parent session while child subagent is active, holds 5s wakeup grace window after child settles, and stops once grace expires", async () => {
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

  let clockNow = 20_000;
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
        if (step === 2) {
          // Child finishes -> enters 5s wakeup grace window (server coalesces 1.5s before waking parent)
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
        }
        if (step === 3) {
          // At +1,500ms (inside grace window), server delivers parent wakeup turn + reply!
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 6,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 4,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 22_500,
                  kind: "user_message",
                  text: "<METIS_CHILD_NOTIFICATION>worker done</METIS_CHILD_NOTIFICATION>",
                },
                {
                  seq: 5,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 22_600,
                  kind: "assistant_delta",
                  text: "Child completed — here is the synthesized final reply.",
                },
                {
                  seq: 6,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: 22_700,
                  kind: "turn_complete",
                  stopReason: "end_turn",
                },
              ],
            },
          };
        }
        // Subsequent poll after grace expires with no more activity
        return {
          ok: true,
          data: {
            sessionId: parentId,
            protocol: "acp",
            lastSeq: 6,
            hasMore: false,
            state: "idle",
            events: [],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    now: () => clockNow,
    childWakeupGraceMs: 5_000,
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

    // Poll 2 settles child at t = 21_000 -> MUST stay alive inside 5_000ms wakeup grace window!
    clockNow = 21_000;
    await poller.pollOnce("local", parentId);
    assert.equal(state.sessions.find((s) => s.id === childId)?.status, "idle");
    assert.equal(
      poller.isPolling?.(parentId),
      true,
      "non-focused parent must stay polling inside 5s child wakeup grace window",
    );

    // At t = 22_500 (+1,500ms, inside grace window): parent receives <METIS_CHILD_NOTIFICATION> reply!
    clockNow = 22_500;
    await poller.pollOnce("local", parentId);
    const parentMsgs = state.messagesBySession[parentId] ?? [];
    assert.ok(
      parentMsgs.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Child completed — here is the synthesized final reply."),
      ),
      "parent must receive and render synthesized reply triggered after 1.5s server coalescing window",
    );

    // Advance past 5,000ms grace window with no further active children -> non-focused poller converges to false
    clockNow = 28_000;
    await poller.pollOnce("local", parentId);
    assert.equal(
      poller.isPolling?.(parentId),
      false,
      "non-focused parent polling must stop cleanly once wakeup grace expires without activity",
    );
  } finally {
    poller.dispose();
  }
});

test("createAcpSessionPoller keeps focused parent ACP session continuously subscribed across long async subagent wait (>60s) and streams wakeup reply without switching sessions", async () => {
  const parentId = "acp-agy-focused-parent";
  const childDriverId = "long-worker";
  const childId = `acp-agy-sub-${childDriverId}`;
  const state = makeSnapshot({
    activeSessionId: parentId,
    sessions: [
      makeSession(parentId, {
        provider: "acp:agy",
        status: "idle",
        subagentChildren: [{ id: childId, mode: "one-shot", label: "Long Worker" }],
      }),
      makeSession(childId, {
        provider: "acp:agy",
        parentSessionId: parentId,
        origin: "subagent",
        status: "running",
      }),
    ],
  });

  let clockNow = 100_000;
  let phase: "waiting_child" | "child_done_idle" | "parent_wakeup" | "settled" = "waiting_child";
  const observedWaitMs: Array<number | undefined> = [];
  let resolveHangingPoll: (() => void) | null = null;

  const api = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async (req: { waitMs?: number; sinceSeq?: number }) => {
        observedWaitMs.push(req.waitMs);
        if (phase === "waiting_child") {
          phase = "child_done_idle";
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 1,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 1,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow,
                  kind: "state_change",
                  state: "idle",
                },
              ],
            },
          };
        }
        if (phase === "child_done_idle") {
          // Simulate >60s elapsed before subagent finishes and enters 1.5s coalescing window
          clockNow += 65_000;
          phase = "parent_wakeup";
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
                  seq: 2,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow,
                  kind: "subagent",
                  childSessionId: childDriverId,
                  title: "Long Worker",
                  state: "idle",
                  payload: {},
                },
              ],
            },
          };
        }
        if (phase === "parent_wakeup") {
          // Hang long-poll until server wakes parent 1.5s later
          await new Promise<void>((resolve) => {
            resolveHangingPoll = resolve;
          });
          clockNow += 1_500;
          phase = "settled";
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 5,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 3,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow,
                  kind: "state_change",
                  state: "running",
                },
                {
                  seq: 4,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow + 20,
                  kind: "assistant_delta",
                  text: "All background tasks finished after 65s.",
                },
                {
                  seq: 5,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow + 40,
                  kind: "turn_complete",
                  stopReason: "end_turn",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId: parentId,
            protocol: "acp",
            lastSeq: 5,
            hasMore: false,
            state: "idle",
            events: [],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    now: () => clockNow,
    longPollWaitMs: 20_000,
    childWaitPollIntervalMs: 10,
    idleWatchFollowupDelayMs: 5,
    idleWatchMinIntervalMs: 10,
    isDocumentHidden: () => false,
  });

  try {
    poller.startPolling("local", parentId);
    // Wait for poll 1 (waitMs=0), poll 2 (child finishes after 65s), and poll 3 (long-poll hanging at waitMs=20_000)
    const deadline = Date.now() + 500;
    while (!resolveHangingPoll && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(resolveHangingPoll, "focused parent must keep hanging on waitMs=20_000 long-poll");
    assert.equal(poller.isPolling?.(parentId), true);
    assert.equal(observedWaitMs[0], 0);
    assert.equal(observedWaitMs[1], 20_000);
    assert.equal(observedWaitMs[2], 20_000);

    // Server wakes parent 1.5s after subagent settled — NO session switch needed!
    resolveHangingPoll();
    await new Promise((r) => setTimeout(r, 25));

    const msgs = state.messagesBySession[parentId] ?? [];
    assert.ok(
      msgs.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("All background tasks finished after 65s."),
      ),
      "focused parent must render post-wakeup reply in-place without switching sessions",
    );
    // Focused session stays continuously subscribed even after returning to idle
    assert.equal(poller.isPolling?.(parentId), true);

    // Switching focus away releases pure-idle resident subscription immediately
    state.activeSessionId = "other-session";
    poller.releaseFocus?.(parentId);
    assert.equal(poller.isPolling?.(parentId), false);
  } finally {
    poller.dispose();
  }
});

test("createAcpSessionPoller arms 5s grace when subagent settles during parent Turn 1 (catching 2s busy-retry wakeup) and stops on true 5s clock expiry without wakeup", async () => {
  // Part A: Child completes while unfocused parent is still running Turn 1 -> Turn 1 settles ->
  // MUST arm 5s wakeup grace window -> receives 2,000ms busy-retry wakeup turn -> stops cleanly.
  const parentId = "acp-agy-parent-busy-retry";
  const childDriverId = "worker-turn1";
  const childId = `acp-agy-sub-${childDriverId}`;
  const state = makeSnapshot({
    activeSessionId: "other-session",
    sessions: [
      makeSession(parentId, {
        provider: "acp:agy",
        status: "running",
        subagentChildren: [{ id: childId, mode: "one-shot", label: "Worker" }],
      }),
      makeSession(childId, {
        provider: "acp:agy",
        origin: "subagent",
        parentSessionId: parentId,
        status: "running",
      }),
    ],
  });

  let clockNow = 50_000;
  let pollIndex = 0;
  const api = {
    runtime: {
      sessionEvents: async () => {
        pollIndex += 1;
        if (pollIndex === 1) {
          // Poll 1: parent running Turn 1 with active child
          return {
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
                  timestampMs: clockNow,
                  kind: "subagent",
                  childSessionId: childDriverId,
                  title: "Worker",
                  state: "running",
                  payload: {},
                },
              ],
            },
          };
        }
        if (pollIndex === 2) {
          // Poll 2: child completes WHILE parent Turn 1 is still selfActive=true
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 2,
              hasMore: false,
              state: "running",
              events: [
                {
                  seq: 2,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow,
                  kind: "subagent",
                  childSessionId: childDriverId,
                  title: "Worker",
                  state: "idle",
                  payload: {},
                },
              ],
            },
          };
        }
        if (pollIndex === 3) {
          // Poll 3: Turn 1 completes -> parent becomes idle (server 2,000ms busy-retry not fired yet!)
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 4,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 3,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow,
                  kind: "assistant_delta",
                  text: "Turn 1 finished; waiting for worker notification.",
                },
                {
                  seq: 4,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow + 5,
                  kind: "turn_complete",
                  stopReason: "end_turn",
                },
              ],
            },
          };
        }
        if (pollIndex === 4) {
          // Poll 4 (+2,000ms, inside 5s grace window): server busy-retry delivers child wakeup turn!
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 7,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 5,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow,
                  kind: "user_message",
                  text: "<METIS_CHILD_NOTIFICATION>worker-turn1 completed</METIS_CHILD_NOTIFICATION>",
                },
                {
                  seq: 6,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow + 10,
                  kind: "assistant_delta",
                  text: "Busy-retry wakeup reply received!",
                },
                {
                  seq: 7,
                  sessionId: parentId,
                  protocol: "acp",
                  timestampMs: clockNow + 20,
                  kind: "turn_complete",
                  stopReason: "end_turn",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId: parentId,
            protocol: "acp",
            lastSeq: 7,
            hasMore: false,
            state: "idle",
            events: [],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    now: () => clockNow,
    childWakeupGraceMs: 5_000,
    activePollIntervalMs: 60_000,
    childWaitPollIntervalMs: 60_000,
  });

  try {
    poller.startPolling("local", parentId);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(poller.isPolling?.(parentId), true);

    // Poll 2: child finishes while parent Turn 1 is still running
    clockNow = 51_000;
    await poller.pollOnce("local", parentId);
    assert.equal(state.sessions.find((s) => s.id === parentId)?.status, "running");
    assert.equal(state.sessions.find((s) => s.id === childId)?.status, "idle");
    assert.equal(poller.isPolling?.(parentId), true);

    // Poll 3: Turn 1 settles -> MUST enter 5s wakeup grace window (not stopPolling!)
    clockNow = 52_000;
    await poller.pollOnce("local", parentId);
    assert.equal(state.sessions.find((s) => s.id === parentId)?.status, "idle");
    assert.equal(
      poller.isPolling?.(parentId),
      true,
      "unfocused parent must arm 5s grace after Turn 1 finishes when child settled during Turn 1",
    );

    // Poll 4 (+2,000ms): server busy-retry wakeup reply arrives & settles -> unfocused poller stops cleanly
    clockNow = 54_000;
    await poller.pollOnce("local", parentId);
    const msgs = state.messagesBySession[parentId] ?? [];
    assert.ok(
      msgs.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Busy-retry wakeup reply received!"),
      ),
    );
    assert.equal(
      poller.isPolling?.(parentId),
      false,
      "unfocused parent stops cleanly once wakeup turn settles",
    );
  } finally {
    poller.dispose();
  }

  // Part B: True clock-based 5s grace expiry when NO wakeup arrives (e.g. notify_on_complete=false)
  const quietParentId = "acp-agy-parent-no-wakeup";
  const quietChildDriverId = "silent-worker";
  const quietChildId = `acp-agy-sub-${quietChildDriverId}`;
  const quietState = makeSnapshot({
    activeSessionId: "other-session",
    sessions: [
      makeSession(quietParentId, {
        provider: "acp:agy",
        status: "idle",
        subagentChildren: [{ id: quietChildId, mode: "one-shot", label: "Silent" }],
      }),
      makeSession(quietChildId, {
        provider: "acp:agy",
        origin: "subagent",
        parentSessionId: quietParentId,
        status: "running",
      }),
    ],
  });

  let quietClock = 100_000;
  let quietPoll = 0;
  const quietApi = {
    runtime: {
      sessionEvents: async () => {
        quietPoll += 1;
        if (quietPoll === 1) {
          return {
            ok: true,
            data: {
              sessionId: quietParentId,
              protocol: "acp",
              lastSeq: 1,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 1,
                  sessionId: quietParentId,
                  protocol: "acp",
                  timestampMs: quietClock,
                  kind: "subagent",
                  childSessionId: quietChildDriverId,
                  title: "Silent",
                  state: "running",
                  payload: {},
                },
              ],
            },
          };
        }
        if (quietPoll === 2) {
          return {
            ok: true,
            data: {
              sessionId: quietParentId,
              protocol: "acp",
              lastSeq: 2,
              hasMore: false,
              state: "idle",
              events: [
                {
                  seq: 2,
                  sessionId: quietParentId,
                  protocol: "acp",
                  timestampMs: quietClock,
                  kind: "subagent",
                  childSessionId: quietChildDriverId,
                  title: "Silent",
                  state: "idle",
                  payload: {},
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId: quietParentId,
            protocol: "acp",
            lastSeq: 2,
            hasMore: false,
            state: "idle",
            events: [],
          },
        };
      },
    },
  } as unknown as ElectronDesktopApi;

  const quietPoller = createAcpSessionPoller({
    api: quietApi,
    state: quietState,
    emit: () => {},
    now: () => quietClock,
    childWakeupGraceMs: 5_000,
    activePollIntervalMs: 60_000,
    childWaitPollIntervalMs: 60_000,
  });

  try {
    quietPoller.startPolling("local", quietParentId);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(quietPoller.isPolling?.(quietParentId), true);

    // t = 101_000: child settles -> grace armed until 106_000
    quietClock = 101_000;
    await quietPoller.pollOnce("local", quietParentId);
    assert.equal(quietPoller.isPolling?.(quietParentId), true);

    // t = 104_500 (< 106_000, 0 events): MUST still be polling inside grace window
    quietClock = 104_500;
    await quietPoller.pollOnce("local", quietParentId);
    assert.equal(
      quietPoller.isPolling?.(quietParentId),
      true,
      "must stay polling before 5s grace deadline expires",
    );

    // t = 106_001 (> 106_000, 0 events): grace expires -> MUST stop polling cleanly
    quietClock = 106_001;
    await quietPoller.pollOnce("local", quietParentId);
    assert.equal(
      quietPoller.isPolling?.(quietParentId),
      false,
      "must stop polling once 5s grace deadline expires without any wakeup",
    );
  } finally {
    quietPoller.dispose();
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

test("metis-agents delegation tools render as subagent drilldowns while agent_status/agent_cancel stay mcp and never hijack matching", async () => {
  const { resolveToolRenderIntent, shouldAutoExpandStreamingTool } =
    await import("../renderer/components/ToolCallCards.tsx");
  const { applyToolResultToMessages } = await import(
    "../renderer/bridge/dsh-event-normalizers.ts"
  );

  // Delegation tools recognized across eager, hashed, and lazy forms
  for (const name of [
    "agent_spawn",
    "agent_send",
    "mcp_metis-agents_agent_spawn",
    "mcp_metis-agents_agent_send",
    "mcp_metis-agents_f40692af_agent_spawn",
    "mcp_metis-agents_f40692af_agent_send",
  ]) {
    assert.equal(isSubagentToolName(name), true, `expected ${name} to be subagent tool`);
    assert.equal(
      resolveToolRenderIntent({
        id: `tc-${name}`,
        name,
        summary: "spawn",
        status: "running",
        durationMs: 0,
        toolKind: "mcp",
        mcpServer: "metis-agents",
        mcpTool: name.endsWith("agent_send") ? "agent_send" : "agent_spawn",
        mcpSemanticKind: "subagent",
      }),
      "subagent",
    );
  }

  // Lazy call_mcp_tool(metis-agents, agent_spawn) routes to subagent
  assert.equal(
    resolveToolRenderIntent({
      id: "tc-lazy-spawn",
      name: "call_mcp_tool",
      summary: "spawn",
      status: "running",
      durationMs: 0,
      toolKind: "mcp",
      mcpServer: "metis-agents",
      mcpTool: "agent_spawn",
      mcpSemanticKind: "subagent",
    }),
    "subagent",
  );

  const parentSession = makeSession("acp-agy-parent-1", {
    provider: "acp:agy",
    status: "running",
  });

  // Management/status tools stay non-drilldown MCP cards
  for (const name of [
    "agent_status",
    "agent_cancel",
    "mcp_metis-agents_agent_status",
    "mcp_metis-agents_agent_cancel",
    "mcp_metis-agents_f40692af_agent_status",
    "mcp_metis-agents_f40692af_agent_cancel",
  ]) {
    assert.equal(isSubagentToolName(name), false, `expected ${name} NOT to be subagent tool`);
    const mgmtTool: ToolCallItem = {
      id: `tc-${name}`,
      name,
      summary: "check",
      status: "done",
      durationMs: 12,
      toolKind: "mcp",
      mcpServer: "metis-agents",
      mcpTool: name.endsWith("agent_cancel") ? "agent_cancel" : "agent_status",
      mcpSemanticKind: "subagent",
      inputPreview: JSON.stringify({ child_session_id: "acp-agy-child-1" }),
    };
    assert.equal(resolveToolRenderIntent(mgmtTool), "mcp");
    assert.equal(
      matchSubagentChildForTool(mgmtTool, parentSession, [
        makeSession("acp-agy-child-1", {
          origin: "subagent",
          parentSessionId: "acp-agy-parent-1",
          subagentLabel: "Scout",
        }),
      ]),
      null,
    );
  }

  // snake_case child_session_id and lowercase role match child session cleanly
  const child = makeSession("acp-agy-child-1", {
    origin: "subagent",
    parentSessionId: "acp-agy-parent-1",
    subagentLabel: "explorer",
    subagentName: "explorer",
    status: "running",
  });
  const spawnTool: ToolCallItem = {
    id: "tc-spawn-match",
    name: "mcp_metis-agents_agent_spawn",
    summary: "spawn",
    status: "running",
    durationMs: 0,
    inputPreview: JSON.stringify({ role: "explorer", prompt: "Inspect project" }),
  };
  assert.equal(matchSubagentChildForTool(spawnTool, parentSession, [child])?.id, child.id);

  const sendTool: ToolCallItem = {
    id: "tc-send-match",
    name: "mcp_metis-agents_agent_send",
    summary: "send",
    status: "running",
    durationMs: 0,
    inputPreview: JSON.stringify({ child_session_id: child.id, prompt: "Follow up" }),
  };
  assert.equal(matchSubagentChildForTool(sendTool, parentSession, [child])?.id, child.id);

  // Active subagent tool auto-expands when linked to a child session
  assert.equal(
    shouldAutoExpandStreamingTool(
      { ...spawnTool, delegatedChildSessionId: child.id, subagentSessionId: child.id },
      "subagent",
    ),
    true,
  );

  // DSH live tool/result extracts child_session_id from mcp_metis-agents_agent_spawn JSON output
  const dshMessages: DesktopSnapshot["messagesBySession"][string] = [
    {
      id: "a-1",
      seq: 1,
      role: "assistant",
      content: "",
      timestamp: "10:00",
      toolCalls: [
        {
          id: "dsh-spawn-1",
          name: "mcp_metis-agents_agent_spawn",
          summary: "spawn",
          status: "running",
          durationMs: 0,
          toolKind: "mcp",
          mcpServer: "metis-agents",
          mcpTool: "agent_spawn",
          mcpSemanticKind: "subagent",
        },
      ],
    },
  ];
  const patched = applyToolResultToMessages(dshMessages, {
    type: "tool/result",
    data: {
      callId: "dsh-spawn-1",
      content: JSON.stringify({ child_session_id: "acp-agy-child-dsh-1", status: "running" }),
    },
  });
  assert.equal(patched, true);
  assert.equal(dshMessages[0]?.toolCalls?.[0]?.delegatedChildSessionId, "acp-agy-child-dsh-1");
  assert.equal(dshMessages[0]?.toolCalls?.[0]?.subagentSessionId, "acp-agy-child-dsh-1");
});

test("metis-delegation subagent event populates Sidebar forest, preserves cross-engine DSH IDs, and links to running agent_spawn before completion", async () => {
  const { applyMetisSessionEventsToDesktopState } = await import(
    "../renderer/bridge/runtime-events.ts"
  );
  const { buildSubagentForest, selectVisibleSubagentChildren } = await import(
    "../renderer/components/sidebar-subagent-utils.ts"
  );

  const parentId = "acp-agy-parent-live-1";
  const crossEngineChildId = "ses-dsh-child-live-9";
  const state = makeSnapshot({
    hosts: [makeHost()],
    sessions: [
      makeSession(parentId, {
        provider: "acp:agy",
        status: "running",
      }),
    ],
    activeSessionId: parentId,
  });

  // 1. Live agent_spawn tool starts (still in_progress while wait_ms blocks), followed immediately by metis-delegation subagent event
  const applied = applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: parentId,
      protocol: "acp",
      lastSeq: 2,
      hasMore: false,
      state: "running",
      events: [
        {
          seq: 1,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 50_000,
          kind: "tool_call",
          callId: "tc-spawn-live",
          name: "mcp_metis-agents_agent_spawn",
          summary: "Spawn explorer",
          status: "running",
          toolKind: "subagent",
          isSubagent: true,
          mcpServer: "metis-agents",
          mcpTool: "agent_spawn",
          inputPreview: JSON.stringify({ role: "explorer", title: "Repo Structure" }),
        },
        {
          seq: 2,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 50_100,
          kind: "subagent",
          childSessionId: crossEngineChildId,
          source: "metis-delegation",
          title: "Repo Structure",
          description: "explorer",
          state: "running",
          subagentMode: "one-shot",
          canCancel: true,
          payload: {
            childMetisSessionId: crossEngineChildId,
            engine: "dsh",
            model: "deepseek-chat",
          },
        },
      ],
    },
    { now: () => 50_200 },
  );

  assert.equal(applied.changed, true);

  // Child exists in state.sessions with exact cross-engine ID (not acp-agy-sub-...)
  const child = state.sessions.find((s) => s.id === crossEngineChildId);
  assert.ok(child, "expected metis-delegation subagent event to upsert child in state.sessions");
  assert.equal(child.origin, "subagent");
  assert.equal(child.parentSessionId, parentId);
  assert.equal(child.status, "running");
  assert.equal(child.provider, "dsh");
  assert.equal(child.subagentTiming?.active?.since, 50_100);

  // Running agent_spawn tool was automatically linked to the child before agent_spawn returned
  const parentTool = state.messagesBySession[parentId]
    ?.flatMap((m) => m.toolCalls ?? [])
    .find((t) => t.id === "tc-spawn-live");
  assert.equal(parentTool?.delegatedChildSessionId, crossEngineChildId);
  assert.equal(parentTool?.subagentSessionId, crossEngineChildId);

  // Sidebar forest immediately contains the child and Active Peek surfaces it even when collapsed
  const forest = buildSubagentForest(state.sessions);
  const directChildren = forest.childrenByParent.get(parentId) ?? [];
  assert.equal(directChildren.length, 1);
  assert.equal(directChildren[0]?.id, crossEngineChildId);
  const visible = selectVisibleSubagentChildren(parentId, forest, {
    activeSessionId: parentId,
  });
  assert.equal(visible.visibleChildren.length, 1);
  assert.equal(visible.visibleChildren[0]?.id, crossEngineChildId);

  // P0 #1: Completing tool_call with cross-engine DSH delegatedChildSessionId must NOT mangle it to acp-agy-sub-...
  applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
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
          timestampMs: 51_000,
          kind: "tool_call",
          callId: "tc-spawn-live",
          name: "tool",
          status: "done",
          isSubagent: true,
          delegatedChildSessionId: crossEngineChildId,
          outputPreview: JSON.stringify({ child_session_id: crossEngineChildId, status: "completed" }),
        },
      ],
    },
    { now: () => 51_100 },
  );
  const completedTool = state.messagesBySession[parentId]
    ?.flatMap((m) => m.toolCalls ?? [])
    .find((t) => t.id === "tc-spawn-live");
  assert.equal(
    completedTool?.delegatedChildSessionId,
    crossEngineChildId,
    "ACP parent tool_call completion must preserve cross-engine DSH delegatedChildSessionId verbatim",
  );
  assert.equal(completedTool?.subagentSessionId, crossEngineChildId);

  // P1 #3 Desktop half: DSH incremental poll with same-seq synthetic metis-delegation subagent event is NOT dropped
  const dshParentId = "ses-dsh-parent-1";
  state.sessions.push(makeSession(dshParentId, { provider: "dsh", status: "running" }));
  applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: dshParentId,
      protocol: "dsh",
      lastSeq: 10,
      hasMore: false,
      state: "running",
      events: [
        {
          seq: 10,
          sessionId: dshParentId,
          protocol: "dsh",
          timestampMs: 60_000,
          kind: "user_message",
          text: "Spawn child",
        },
      ],
    },
    { now: () => 60_100 },
  );
  const dshSubApplied = applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: dshParentId,
      protocol: "dsh",
      lastSeq: 10,
      hasMore: false,
      state: "running",
      events: [
        {
          seq: 10,
          sessionId: dshParentId,
          protocol: "dsh",
          timestampMs: 60_200,
          kind: "subagent",
          childSessionId: "acp-agy-from-dsh-1",
          source: "metis-delegation",
          title: "Cross Engine ACP Child",
          description: "explorer",
          state: "running",
          subagentMode: "one-shot",
          canCancel: true,
          payload: { childMetisSessionId: "acp-agy-from-dsh-1", engine: "acp:agy" },
        },
      ],
    },
    { now: () => 60_300 },
  );
  assert.equal(dshSubApplied.changed, true);
  assert.ok(
    state.sessions.some(
      (s) => s.id === "acp-agy-from-dsh-1" && s.parentSessionId === dshParentId,
    ),
    "expected same-seq metis-delegation subagent event on DSH incremental poll not to be dropped",
  );
});

test("createElectronBridge auto-polls active descendant subagents for live progress and stops cleanly on settle or session switch", async () => {
  const { createElectronBridge } = await import(
    "../renderer/bridge/electron-bridge.ts"
  );

  const parentId = "acp-agy-parent-stream-1";
  const childId = "acp-agy-child-stream-1";
  const otherId = "acp-agy-other-1";
  let childPollCount = 0;
  let childSettled = false;

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          nodes: [
            {
              id: "local",
              name: "本机",
              local: true,
              status: "online",
              endpoint: "http://127.0.0.1:43123",
            },
          ],
          hubConnected: false,
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: [{ id: "ws-metis", name: "metis", path: "/work/metis" }],
      }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionsList: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: parentId,
              engineId: "acp:agy",
              provider: "acp:agy",
              protocol: "acp",
              cwd: "/work/metis",
              title: "Parent",
              state: "running",
              archived: false,
              lastSeq: 1,
            },
            {
              sessionId: otherId,
              engineId: "acp:agy",
              provider: "acp:agy",
              protocol: "acp",
              cwd: "/work/metis",
              title: "Other",
              state: "idle",
              archived: false,
              lastSeq: 0,
            },
          ],
        },
      }),
      sessionEvents: async (req: { sessionId: string; sinceSeq?: number }) => {
        if (req.sessionId === parentId) {
          return {
            ok: true,
            data: {
              sessionId: parentId,
              protocol: "acp",
              lastSeq: 2,
              hasMore: false,
              state: childSettled ? "idle" : "running",
              events:
                (req.sinceSeq ?? 0) === 0
                  ? [
                      {
                        seq: 1,
                        sessionId: parentId,
                        protocol: "acp",
                        timestampMs: 100_000,
                        kind: "tool_call",
                        callId: "tc-spawn-stream",
                        name: "mcp_metis-agents_agent_spawn",
                        summary: "Spawn scout",
                        status: "running",
                        toolKind: "subagent",
                        isSubagent: true,
                      },
                      {
                        seq: 2,
                        sessionId: parentId,
                        protocol: "acp",
                        timestampMs: 100_100,
                        kind: "subagent",
                        childSessionId: childId,
                        source: "metis-delegation",
                        title: "Scout",
                        description: "explorer",
                        state: childSettled ? "idle" : "running",
                        subagentMode: "one-shot",
                        canCancel: true,
                        payload: { childMetisSessionId: childId },
                      },
                    ]
                  : [],
            },
          };
        }
        if (req.sessionId === childId) {
          childPollCount += 1;
          return {
            ok: true,
            data: {
              sessionId: childId,
              protocol: "acp",
              lastSeq: childSettled ? 2 : 1,
              hasMore: false,
              state: childSettled ? "idle" : "running",
              events:
                (req.sinceSeq ?? 0) === 0
                  ? [
                      {
                        seq: 1,
                        sessionId: childId,
                        protocol: "acp",
                        timestampMs: 100_200,
                        kind: "tool_call",
                        callId: "child-tc-1",
                        name: "search_files",
                        summary: "List workspace files",
                        status: "done",
                        toolKind: "search",
                      },
                    ]
                  : childSettled && (req.sinceSeq ?? 0) < 2
                    ? [
                        {
                          seq: 2,
                          sessionId: childId,
                          protocol: "acp",
                          timestampMs: 100_500,
                          kind: "assistant_message",
                          text: "Workspace structure summary",
                        },
                      ]
                    : [],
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
            state: "idle",
            events: [],
          },
        };
      },
    },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    activePollIntervalMs: 25,
    longPollWaitMs: 0,
    prefetch: { enabled: false },
  });

  await bridge.refreshLiveState();
  await bridge.selectSession(parentId);

  // Wait for parent event to materialize child and auto-poll child's live tool step
  for (let i = 0; i < 40; i += 1) {
    const snap = await bridge.getSnapshot();
    const childMsgs = snap.messagesBySession[childId] ?? [];
    if (childMsgs.some((m) => (m.toolCalls ?? []).some((t) => t.id === "child-tc-1"))) {
      break;
    }
    await new Promise((r) => setTimeout(r, 15));
  }

  const snapLive = await bridge.getSnapshot();
  assert.ok(
    snapLive.sessions.some((s) => s.id === childId && s.parentSessionId === parentId),
    "expected child session in snapshot sessions for sidebar",
  );
  assert.ok(
    (snapLive.messagesBySession[childId] ?? []).some((m) =>
      (m.toolCalls ?? []).some((t) => t.id === "child-tc-1"),
    ),
    "expected live child tool step to stream into messagesBySession[childId]",
  );
  assert.ok(childPollCount >= 1);

  // Switching to an unrelated session must stop auto-polling the child
  await bridge.selectSession(otherId);
  const countAtSwitch = childPollCount;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    childPollCount,
    countAtSwitch,
    "expected child auto-polling to stop after switching active session away",
  );

  // P1 #6: Switching to a new draft session ("+ New Chat") must also stop auto-polling the child
  await bridge.selectSession(parentId);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(childPollCount > countAtSwitch);
  await bridge.createSession("local", "ws-metis");
  const countAtDraft = childPollCount;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    childPollCount,
    countAtDraft,
    "expected child auto-polling to stop cleanly when opening a new draft session",
  );

  // P1 #6: Calling ensureSessionMessagesLoaded on an unfocused child while switched away must NOT leak polling
  await bridge.selectSession(otherId);
  const countBeforeUnfocusedEnsure = childPollCount;
  await bridge.ensureSessionMessagesLoaded(childId);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    childPollCount,
    countBeforeUnfocusedEnsure,
    "expected ensureSessionMessagesLoaded not to start polling a child that is no longer under activeSessionId",
  );

  // Switching back and settling child stops polling after final reply arrives
  childSettled = true;
  await bridge.selectSession(parentId);
  await bridge.ensureSessionMessagesLoaded(childId);
  for (let i = 0; i < 40; i += 1) {
    const snap = await bridge.getSnapshot();
    if (
      snap.sessions.find((s) => s.id === childId)?.status === "idle" &&
      (snap.messagesBySession[childId] ?? []).some((m) =>
        m.content.includes("Workspace structure summary"),
      )
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  const snapFinal = await bridge.getSnapshot();
  assert.equal(snapFinal.sessions.find((s) => s.id === childId)?.status, "idle");
  assert.ok(
    (snapFinal.messagesBySession[childId] ?? []).some((m) =>
      m.content.includes("Workspace structure summary"),
    ),
  );
  const countAtSettle = childPollCount;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    childPollCount,
    countAtSettle,
    "expected child polling to stop cleanly once child settles to idle",
  );
});

test("metis-agents tool calls render semantic views (SubagentDelegationBlock & SubagentManagementCard) without raw JSON or KV dumps", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
  const { ToolTimeline } = await import("../renderer/components/ToolTimeline.tsx");

  const parentId = "acp-agy-parent-render";
  const child1Id = "acp-agy-child-render-1";
  const child2Id = "acp-agy-child-render-2";
  const snap = makeSnapshot({
    hosts: [makeHost()],
    sessions: [
      makeSession(parentId, { provider: "acp:agy", status: "running" }),
      makeSession(child1Id, {
        origin: "subagent",
        parentSessionId: parentId,
        provider: "acp:agy",
        status: "idle",
        hostState: "idle",
        subagentLabel: "渲染链路排查",
        subagentName: "explorer",
        subagentMode: "continuable",
      }),
      makeSession(child2Id, {
        origin: "subagent",
        parentSessionId: parentId,
        provider: "acp:agy",
        status: "running",
        hostState: "running",
        subagentLabel: "异步被动唤醒验证",
        subagentName: "explorer",
        subagentMode: "one-shot",
      }),
    ],
    activeSessionId: parentId,
  });

  const wrap = (node: React.ReactElement) =>
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: {
            selectSession: async () => {},
            ensureSessionMessagesLoaded: async () => {},
          } as unknown as import("../renderer/bridge/types.ts").MetisBridge,
          snapshot: snap,
          theme: {
            mode: "dark" as const,
            resolved: "dark" as const,
            setTheme: () => {},
          },
        },
      },
      node,
    );

  // 1. agent_spawn async with truncated 500-char inputPreview & raw JSON running output
  const spawnTool: ToolCallItem = {
    id: "tc-render-spawn",
    name: "mcp_metis-agents_agent_spawn",
    summary: "explorer",
    status: "done",
    durationMs: 45_001,
    toolKind: "subagent",
    mcpServer: "metis-agents",
    mcpTool: "agent_spawn",
    delegatedChildSessionId: child2Id,
    subagentSessionId: child2Id,
    inputPreview:
      '{"mode":"one_shot","notify_on_complete":true,"role":"explorer","title":"异步被动唤醒验证","wait_ms":45000,"prompt":"Goal:\\nVerify reactive wakeup delivery…',
    outputPreview: JSON.stringify({
      child_session_id: child2Id,
      role: "explorer",
      engine: "acp:agy",
      status: "running",
      mode: "one_shot",
      elapsed_ms: 45_001,
    }),
  };

  // 2. agent_send continuable with Markdown reply, artifacts, copied_to_path, and warnings
  const sendTool: ToolCallItem = {
    id: "tc-render-send",
    name: "mcp_metis-agents_agent_send",
    summary: "explorer",
    status: "done",
    durationMs: 1_850,
    toolKind: "subagent",
    mcpServer: "metis-agents",
    mcpTool: "agent_send",
    delegatedChildSessionId: child1Id,
    subagentSessionId: child1Id,
    viewPayload: {
      kind: "subagent",
      operation: "send",
      childSessionId: child1Id,
      role: "explorer",
      mode: "continuable",
      engine: "acp:agy",
      prompt: "复述默认防抖时间与唤醒来源标记",
      childStatus: "completed",
      reply: "默认防抖为 **1_500 ms**，来源标记为 `delegation_wakeup`。",
      artifacts: [
        {
          path: "reports/audit.md",
          name: "audit.md",
          kind: "markdown",
          bytes: 2048,
        },
      ],
      copiedToPath: "docs/audit-copy.md",
      warnings: ["output truncated slightly"],
    },
  };

  // 3. agent_status list mode (roster of 2 children)
  const statusListTool: ToolCallItem = {
    id: "tc-render-status-list",
    name: "mcp_metis-agents_agent_status",
    summary: "List children",
    status: "done",
    durationMs: 18,
    toolKind: "mcp",
    mcpServer: "metis-agents",
    mcpTool: "agent_status",
    mcpSemanticKind: "subagent",
    inputPreview: JSON.stringify({ include_completed: true }),
    outputPreview: JSON.stringify({
      children: [
        {
          child_session_id: child1Id,
          role: "explorer",
          engine: "acp:agy",
          state: "idle",
          status: "completed",
          mode: "continuable",
          title: "渲染链路排查",
          unconsumed: true,
        },
        {
          child_session_id: child2Id,
          role: "explorer",
          engine: "acp:agy",
          state: "running",
          status: "running",
          mode: "one_shot",
          title: "异步被动唤醒验证",
          elapsed_ms: 12_300,
        },
      ],
      total: 2,
      truncated: false,
    }),
  };

  // 4. agent_status single-child paginated Markdown reply
  const statusSingleTool: ToolCallItem = {
    id: "tc-render-status-single",
    name: "mcp_metis-agents_f40692af_agent_status",
    summary: "Inspect child",
    status: "done",
    durationMs: 24,
    toolKind: "mcp",
    mcpServer: "metis-agents",
    mcpTool: "agent_status",
    mcpSemanticKind: "subagent",
    viewPayload: {
      kind: "subagent",
      operation: "status",
      childSessionId: child1Id,
      role: "explorer",
      title: "渲染链路排查",
      engine: "acp:agy",
      mode: "continuable",
      childStatus: "completed",
      childState: "idle",
      reply: "- **发现**：[ToolCallCards.tsx](file:///home/duskgrow/project/metis/apps/desktop/renderer/components/ToolCallCards.tsx#L1)",
      offset: 0,
      nextOffset: 240,
      totalReplyBytes: 6701,
      hasMore: true,
      truncated: true,
    },
  };

  // 5. agent_cancel resolved via sessions lookup
  const cancelTool: ToolCallItem = {
    id: "tc-render-cancel",
    name: "mcp_metis-agents_agent_cancel",
    summary: "Cancel child",
    status: "done",
    durationMs: 11,
    toolKind: "mcp",
    mcpServer: "metis-agents",
    mcpTool: "agent_cancel",
    mcpSemanticKind: "subagent",
    inputPreview: JSON.stringify({ child_session_id: child2Id }),
    outputPreview: JSON.stringify({
      child_session_id: child2Id,
      status: "cancelled",
    }),
  };

  const html = renderToStaticMarkup(
    wrap(
      React.createElement(ToolTimeline, {
        tools: [spawnTool, sendTool, statusListTool, statusSingleTool, cancelTool],
        density: "detailed",
        onSelectSession: () => {},
        onOpenFile: () => {},
      }),
    ),
  );

  // Semantic cards rendered instead of generic McpToolCard / raw JSON dumps
  assert.ok(html.includes('data-testid="tool-card-subagent"'));
  assert.ok(html.includes('data-testid="tool-card-subagent-mgmt"'));
  assert.equal(html.includes('data-testid="tool-card-mcp"'), false);
  assert.equal(html.includes('data-testid="tool-kv-table"'), false);
  assert.equal(html.includes('data-testid="tool-smart-json"'), false);
  assert.equal(html.includes('"child_session_id"'), false);
  assert.equal(html.includes('"total_reply_bytes"'), false);

  // agent_spawn recovered truncated prompt & shows clean dispatch status instead of raw JSON
  assert.ok(html.includes("Verify reactive wakeup delivery"));
  assert.ok(html.includes("软等待 45s 后仍在后台运行"));
  assert.ok(html.includes('data-testid="tool-subagent-meta"'));

  // agent_send shows 续聊 cue, 追问消息, Markdown reply, artifacts, copiedToPath, warnings
  assert.ok(html.includes("续聊"));
  assert.ok(html.includes("追问消息"));
  assert.ok(html.includes("<strong>1_500 ms</strong>"));
  assert.ok(html.includes(">delegation_wakeup</code>"));
  assert.ok(html.includes('data-testid="tool-subagent-artifacts"'));
  assert.ok(html.includes("audit.md"));
  assert.ok(html.includes("docs/audit-copy.md"));
  assert.ok(html.includes('data-testid="tool-subagent-warnings"'));

  // agent_status list renders human roster with unconsumed indicator & drilldown buttons
  assert.ok(html.includes("查询子代理"));
  assert.ok(html.includes("共 2 个 · 1 运行中 · 1 已完成"));
  assert.ok(html.includes('data-testid="tool-subagent-roster"'));
  assert.ok(html.includes('data-child-id="acp-agy-child-render-1"'));
  assert.ok(html.includes('data-child-id="acp-agy-child-render-2"'));
  assert.ok(html.includes("未读"));
  assert.ok(html.includes('data-testid="tool-subagent-roster-open"'));

  // agent_status single renders byte range, Markdown reply with clickable file ref, and suppresses built-in MCP origin noise
  assert.ok(html.includes("查看子代理"));
  assert.ok(html.includes("0–240 / 6.5 KB"));
  assert.ok(html.includes("还有后续"));
  assert.ok(html.includes("<strong>发现</strong>"));
  assert.equal(html.includes('data-testid="tool-mcp-origin-badge"'), false);

  // agent_cancel resolves session title from sessions & renders clean confirmation
  assert.ok(html.includes("取消子代理"));
  assert.ok(html.includes("已取消子代理「explorer · 异步被动唤醒验证」"));

  // Regression (Major #2, #3, #4 & Minor #9a): real delegation statuses, plain-text error on cancel,
  // foreign MCP server isolation, and zero-byte empty reply suppression
  const edgeHtml = renderToStaticMarkup(
    wrap(
      React.createElement(ToolTimeline, {
        tools: [
          {
            id: "tc-real-statuses",
            name: "mcp_metis-agents_agent_status",
            summary: "Roster with real states",
            status: "done",
            durationMs: 15,
            toolKind: "mcp",
            mcpServer: "metis-agents",
            mcpTool: "agent_status",
            mcpSemanticKind: "subagent",
            outputPreview: JSON.stringify({
              children: [
                { child_session_id: "c-perm", role: "worker", status: "waiting_permission", state: "approval" },
                { child_session_id: "c-ask", role: "planner", status: "waiting_question", state: "question" },
                { child_session_id: "c-to", role: "explorer", status: "timed_out", state: "error" },
                { child_session_id: "c-can", role: "reviewer", status: "cancelled", state: "idle" },
              ],
              total: 4,
              truncated: false,
            }),
          },
          {
            id: "tc-cancel-plain-err",
            name: "mcp_metis-agents_agent_cancel",
            summary: "Cancel denied",
            status: "error",
            durationMs: 8,
            toolKind: "mcp",
            mcpServer: "metis-agents",
            mcpTool: "agent_cancel",
            mcpSemanticKind: "subagent",
            inputPreview: JSON.stringify({ child_session_id: "acp-agy-missing-1" }),
            outputPreview: "Permission denied by policy",
          },
          {
            id: "tc-empty-bytes",
            name: "mcp_metis-agents_agent_status",
            summary: "Running child 0 bytes",
            status: "done",
            durationMs: 10,
            toolKind: "mcp",
            mcpServer: "metis-agents",
            mcpTool: "agent_status",
            mcpSemanticKind: "subagent",
            viewPayload: {
              kind: "subagent",
              operation: "status",
              childSessionId: child2Id,
              childStatus: "running",
              offset: 0,
              nextOffset: 0,
              totalReplyBytes: 0,
            },
          },
          {
            id: "tc-foreign-mcp",
            name: "mcp__my-crm__agent_status",
            summary: "CRM status",
            status: "done",
            durationMs: 19,
            toolKind: "mcp",
            mcpServer: "my-crm",
            mcpTool: "agent_status",
            inputPreview: JSON.stringify({ ticket: "CRM-42" }),
            outputPreview: JSON.stringify({ queue: "open" }),
          },
        ],
        density: "detailed",
        onSelectSession: () => {},
        onOpenFile: () => {},
      }),
    ),
  );
  // Real MetisDelegationService statuses map cleanly & are never counted as 全部已完成
  assert.ok(edgeHtml.includes("等待授权"));
  assert.ok(edgeHtml.includes("等待回复"));
  assert.ok(edgeHtml.includes("已超时"));
  assert.ok(edgeHtml.includes("已取消"));
  assert.ok(edgeHtml.includes("2 待处理 · 1 异常 · 1 已停止"));
  assert.equal(edgeHtml.includes("全部已完成"), false);
  // Plain-text error surfaces cleanly and NEVER falsely prints 已取消子代理
  assert.ok(edgeHtml.includes("Permission denied by policy"));
  assert.equal(edgeHtml.includes("已取消子代理"), false);
  // Zero-byte empty running child does NOT show spurious "0 B"
  assert.equal(edgeHtml.includes("0 B"), false);
  // Foreign MCP server stays on McpToolCard with its raw KV args intact
  assert.ok(edgeHtml.includes('data-testid="tool-card-mcp"'));
  assert.ok(edgeHtml.includes("my-crm / "));
  assert.ok(edgeHtml.includes("CRM-42"));
});

test("createElectronBridge omits DSH subagent address for metis-delegation DSH children while preserving it for dsh-native subagents", async () => {
  const { createElectronBridge } = await import(
    "../renderer/bridge/electron-bridge.ts"
  );

  const followCalls: Array<{
    readonly nodeId: string;
    readonly sessionId: string;
    readonly subagent?: { readonly parentSessionId: string; readonly mode?: string };
  }> = [];
  const historyCalls: Array<{
    readonly nodeId: string;
    readonly sessionId: string;
    readonly subagent?: { readonly parentSessionId: string; readonly mode?: string };
  }> = [];

  const parentId = "session-parent-1";
  const delegatedDshChildId = "session-delegated-child-1";
  const nativeDshChildId = "session-native-child-1";

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          nodes: [
            {
              id: "local",
              name: "本机",
              local: true,
              status: "online",
              endpoint: "http://127.0.0.1:4100",
            },
          ],
          hubConnected: false,
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: [{ id: "ws-metis", name: "metis", path: "/repo/metis" }],
      }),
    },
    runtime: {
      engines: async () => ({
        ok: true,
        data: {
          engines: [
            {
              engineId: "dsh",
              displayName: "Metis 内置运行时",
              protocol: "dsh",
              available: true,
              enabled: true,
              capabilities: {},
            },
          ],
        },
      }),
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: parentId,
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/repo/metis",
              title: "Parent DSH",
              state: "idle",
              archived: false,
              lastActivityMs: 20_000,
              origin: "user",
              capabilities: {},
            },
            {
              sessionId: delegatedDshChildId,
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/repo/metis",
              title: "Delegated DSH Child",
              state: "idle",
              archived: false,
              lastActivityMs: 19_000,
              origin: "subagent",
              parentSessionId: parentId,
              subagentMode: "one-shot",
              subagentSource: "metis-delegation",
              subagentLabel: "Delegated DSH Child",
              capabilities: {},
            },
            {
              sessionId: nativeDshChildId,
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/repo/metis",
              title: "Native DSH Child",
              state: "idle",
              archived: false,
              lastActivityMs: 18_000,
              origin: "subagent",
              parentSessionId: parentId,
              subagentMode: "continuable",
              subagentSource: "dsh-native",
              subagentLabel: "Native DSH Child",
              capabilities: {},
            },
          ],
        },
      }),
    },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      follow: async (req: {
        nodeId: string;
        sessionId: string;
        subagent?: { parentSessionId: string; mode?: string };
      }) => {
        followCalls.push(req);
        return { ok: true, data: { following: true, sessionId: req.sessionId } };
      },
      unfollow: async () => ({ ok: true, data: { unfollowed: true } }),
    },
    chat: {
      history: async (req: {
        nodeId: string;
        sessionId: string;
        subagent?: { parentSessionId: string; mode?: string };
      }) => {
        historyCalls.push(req);
        return { ok: true, data: { records: [], cursor: 0, hasMore: false } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, {
    followSnapshotGraceMs: 0,
    prefetch: { enabled: false },
  });

  try {
    await bridge.refreshLiveState();
    const snap = await bridge.getSnapshot();
    const delegatedItem = snap.sessions.find((s) => s.id === delegatedDshChildId);
    const nativeItem = snap.sessions.find((s) => s.id === nativeDshChildId);
    assert.equal(delegatedItem?.subagentSource, "metis-delegation");
    assert.equal(nativeItem?.subagentSource, "dsh-native");

    await bridge.selectSession(delegatedDshChildId);
    await new Promise((r) => setTimeout(r, 20));
    const delegatedFollow = followCalls.find((c) => c.sessionId === delegatedDshChildId);
    const delegatedHist = historyCalls.find((c) => c.sessionId === delegatedDshChildId);
    assert.ok(delegatedFollow, "expected follow call for delegated DSH child");
    assert.equal(
      delegatedFollow.subagent,
      undefined,
      "metis-delegation DSH child must NOT pass DSH-native subagent address to sessions.follow",
    );
    assert.ok(delegatedHist, "expected history fallback call for delegated DSH child");
    assert.equal(
      delegatedHist.subagent,
      undefined,
      "metis-delegation DSH child must NOT pass DSH-native subagent address to chat.history",
    );

    await bridge.selectSession(nativeDshChildId);
    await new Promise((r) => setTimeout(r, 20));
    const nativeFollow = followCalls.find((c) => c.sessionId === nativeDshChildId);
    assert.ok(nativeFollow, "expected follow call for dsh-native subagent");
    assert.deepEqual(nativeFollow.subagent, {
      parentSessionId: parentId,
      mode: "continuable",
    });
  } finally {
    bridge.destroy?.();
  }
});
