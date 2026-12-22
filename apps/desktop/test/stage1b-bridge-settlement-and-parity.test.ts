import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deriveSubagentPresentation } from "@metis/client-core";
import type { HostSessionEventsResponse } from "@metis/protocol/runtime";
import type {
  DesktopSnapshot,
  HostNode,
  MessageItem,
  SessionItem,
  ToolCallItem,
} from "../renderer/bridge/types.ts";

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
      specifier.startsWith(".") &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return {
              url: pathToFileURL(fileURLToPath(candidate)).href,
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through.
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  applyToolResultToMessages,
  normalizeChatHistory,
  settleRunningTools,
} = await import("../renderer/bridge/dsh-event-normalizers.ts");
const { normalizeAcpSessionSummary } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { mergeNodeSessions, normalizeHostSessionSummaries } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyElectronStreamBatch, applySessionEvent } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { buildStreamingToolViewPayload } = await import(
  "../renderer/bridge/partial-json-tool-extractor.ts"
);
const { applyMetisSessionEventsToDesktopState } = await import(
  "../renderer/bridge/runtime-events.ts"
);
const {
  mergeSyntheticSubagentCardIntoRealTool,
  settleDelegatedSubagentTool,
  settlePriorNonSubagentTools,
  settleRunningToolTree,
} = await import("../renderer/bridge/tool-settlement.ts");

const noopStreamHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onScheduleSessionsRefresh: () => {},
  onLoadHistory: () => {},
  onReconnect: () => {},
  onSessionRunning: () => {},
  onSessionSettled: () => {},
};

function makeHost(id = "local"): HostNode {
  return {
    id,
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:4100",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: "Session",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/work/metis",
    branch: "main",
    status: "running",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 1,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
    ...overrides,
  };
}

function makeSnapshot(
  sessionId: string,
  provider = "acp:agy",
  overrides: Partial<SessionItem> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: true,
    zoomFactor: 1,
    themePreference: "light",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [makeHost("local")],
    sessions: [makeSession(sessionId, { provider, ...overrides })],
    draftSession: null,
    activeSessionId: sessionId,
    activeWorkspace: { hostId: "local", project: "metis", cwd: "/work/metis" },
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "fp",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
  };
}

test("agy parent UUID-prefixed tool calls stay normal parent tool calls without synthetic subagent swallowing", () => {
  const parentId = "acp-agy-s1";
  const parentDriverUuid = "702cdbd1-3135-40f7-97c4-f6ea2eebd8d1";
  const state = makeSnapshot(parentId, "acp:agy");

  applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: parentId,
      protocol: "acp",
      lastSeq: 3,
      hasMore: false,
      events: [
        {
          seq: 1,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 1_000,
          kind: "tool_call",
          callId: `${parentDriverUuid}:call_cmd_1`,
          name: "run_command",
          toolKind: "execute",
          status: "running",
          startedAtMs: 950,
          brief: "Inspect git status",
          command: "git status --short",
          summary: "git status --short",
        },
        {
          seq: 2,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 1_450,
          kind: "tool_call",
          callId: `${parentDriverUuid}:call_cmd_1`,
          name: "run_command",
          toolKind: "execute",
          status: "done",
          startedAtMs: 1_200, // Later timestamp must NOT overwrite earlier startedAtMs
          outputPreview: "M README.md",
        },
        {
          seq: 3,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 1_500,
          kind: "tool_call",
          callId: `${parentDriverUuid}:call_read_1`,
          name: "read_file",
          toolKind: "read",
          status: "done",
          summary: "README.md",
          durationMs: 25,
        },
      ],
    },
    { now: () => 2_000 },
  );

  const msgs = state.messagesBySession[parentId] ?? [];
  assert.equal(msgs.length, 1);
  const tools = msgs[0]?.toolCalls ?? [];
  assert.equal(tools.length, 2);
  assert.equal(tools[0]?.id, `${parentDriverUuid}:call_cmd_1`);
  assert.equal(tools[0]?.toolKind, "execute");
  assert.equal(tools[0]?.brief, "Inspect git status");
  assert.equal(tools[0]?.startedAtMs, 950);
  assert.equal(tools[0]?.durationMs, 500); // 1450 - 950
  assert.equal(
    tools[0]?.viewPayload?.kind === "execute"
      ? tools[0].viewPayload.brief
      : undefined,
    "Inspect git status",
  );
  assert.equal(tools[1]?.id, `${parentDriverUuid}:call_read_1`);
  assert.equal(tools[1]?.toolKind, "read");
  assert.equal(
    tools.some((t) => t.id.startsWith("subagent:")),
    false,
    "must not fabricate synthetic subagent cards for parent UUID-prefixed calls",
  );
});

test("ACP split-card elimination: unlinked delegation + child leaked steps + applySubagentEvent merges into 1 card and settles immediately", () => {
  const parentId = "acp-agy-parent-merge";
  const childRawId = "child-uuid-42";
  const childId = `acp-agy-sub-${childRawId}`;
  const state = makeSnapshot(parentId, "acp:agy");

  // Step 1: real delegation arrives without delegatedChildSessionId, then a child tool call arrives with originChildSessionId
  applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: parentId,
      protocol: "acp",
      lastSeq: 2,
      hasMore: false,
      events: [
        {
          seq: 1,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 10_000,
          kind: "tool_call",
          callId: "tc-delegate-1",
          name: "invoke_subagent",
          toolKind: "subagent",
          status: "running",
          startedAtMs: 9_900,
          rawInput: { Role: "Security Reviewer", TypeName: "research" },
          summary: "Security Reviewer (research)",
        },
        {
          seq: 2,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 10_200,
          kind: "tool_call",
          callId: "tc-child-step-1",
          originChildSessionId: childId,
          name: "run_command",
          toolKind: "execute",
          status: "running",
          brief: "Run audit check",
          command: "pnpm audit",
          summary: "pnpm audit",
        },
      ],
    },
    { now: () => 10_500 },
  );

  // Before applySubagentEvent links childId, synthetic placeholder exists alongside unlinked real call
  assert.equal(state.messagesBySession[parentId]?.[0]?.toolCalls?.length, 2);

  // Step 2: applySubagentEvent arrives with running -> backfills delegatedChildSessionId and eliminates synthetic split card!
  applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: parentId,
      protocol: "acp",
      lastSeq: 3,
      hasMore: false,
      events: [
        {
          seq: 3,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 10_600,
          kind: "subagent",
          childSessionId: childRawId,
          title: "Security Reviewer",
          description: "research",
          state: "running",
        },
      ],
    },
    { now: () => 10_600 },
  );

  const afterMergeTools =
    state.messagesBySession[parentId]?.[0]?.toolCalls ?? [];
  assert.equal(afterMergeTools.length, 1, "synthetic card must be merged into real delegation card");
  assert.equal(afterMergeTools[0]?.id, "tc-delegate-1");
  assert.equal(afterMergeTools[0]?.delegatedChildSessionId, childId);
  assert.equal(afterMergeTools[0]?.subagentSessionId, childId);
  assert.equal(afterMergeTools[0]?.startedAtMs, 9_900);
  assert.equal(afterMergeTools[0]?.subagentProgress?.totalSteps, 1);
  assert.equal(afterMergeTools[0]?.subagentProgress?.runningSteps, 1);
  assert.equal(afterMergeTools[0]?.nestedToolCalls?.length, 1);
  assert.equal(afterMergeTools[0]?.nestedToolCalls?.[0]?.brief, "Run audit check");

  // Step 3: applySubagentEvent transitions child to terminal "error" -> parent card & nested steps settle immediately!
  applyMetisSessionEventsToDesktopState(
    state,
    "local",
    {
      sessionId: parentId,
      protocol: "acp",
      lastSeq: 4,
      hasMore: false,
      events: [
        {
          seq: 4,
          sessionId: parentId,
          protocol: "acp",
          timestampMs: 12_900,
          kind: "subagent",
          childSessionId: childRawId,
          title: "Security Reviewer",
          state: "error",
          errorMessage: "Audit command crashed",
        },
      ],
    },
    { now: () => 12_900 },
  );

  const settledTool = state.messagesBySession[parentId]?.[0]?.toolCalls?.[0]!;
  assert.equal(settledTool.status, "error");
  assert.equal(settledTool.durationMs, 3_000); // 12900 - 9900
  assert.equal(settledTool.subagentProgress?.runningSteps, 0);
  assert.equal(settledTool.subagentProgress?.failedSteps, 1);
  assert.equal(settledTool.subagentProgress?.activeAction, undefined);
  assert.equal(settledTool.subagentProgress?.recentSteps[0]?.status, "error");
  assert.equal(settledTool.nestedToolCalls?.[0]?.status, "error");

  // Child SessionItem preserves lossless hostState="error" & lastTurnError for deriveSubagentPresentation
  const childSession = state.sessions.find((s) => s.id === childId)!;
  assert.equal(childSession.status, "idle");
  assert.equal(childSession.hostState, "error");
  assert.equal(childSession.lastTurnError, "Audit command crashed");
  const pres = deriveSubagentPresentation({
    state: childSession.hostState ?? childSession.status,
    errorMessage: childSession.lastTurnError,
  });
  assert.equal(pres.tone, "error");
  assert.equal(pres.label, "出错");
});

test("DSH Scenario 2b split-card elimination in both electron-stream and applyToolResultToMessages", () => {
  // Part A: electron-stream Scenario 2b (real delegation exists without childId -> child tool creates synthetic -> real delegation binds childId)
  const state = makeSnapshot("s-dsh-2b", "deepseek");
  applySessionEvent(
    state,
    "s-dsh-2b",
    {
      type: "tool/call",
      time: 5_000,
      data: {
        id: "call_real_sub_1",
        name: "subagent",
        input: { role: "Coder" },
      },
    },
    1,
  );
  applySessionEvent(
    state,
    "s-dsh-2b",
    {
      type: "tool/call",
      time: 5_200,
      data: {
        id: "call_child_edit_1",
        name: "edit_file",
        originChildSessionId: "s-child-2b",
        input: { path: "src/app.ts" },
      },
    },
    2,
  );
  // Real delegation receives update binding delegatedChildSessionId
  applySessionEvent(
    state,
    "s-dsh-2b",
    {
      type: "tool/call",
      time: 5_400,
      data: {
        id: "call_real_sub_1",
        name: "subagent",
        delegatedChildSessionId: "s-child-2b",
        input: { role: "Coder" },
      },
    },
    3,
  );

  const msgA = state.messagesBySession["s-dsh-2b"]?.[0]!;
  assert.equal(msgA.toolCalls?.length, 1);
  assert.equal(msgA.tools?.length, 1);
  assert.equal(
    msgA.blocks?.flatMap((b) => (b.kind === "tools" ? b.tools : [])).length,
    1,
  );
  const mergedA = msgA.toolCalls?.[0]!;
  assert.equal(mergedA.id, "call_real_sub_1");
  assert.equal(mergedA.delegatedChildSessionId, "s-child-2b");
  assert.equal(mergedA.startedAtMs, 5_000);
  assert.equal(mergedA.subagentProgress?.totalSteps, 1);
  assert.equal(mergedA.nestedToolCalls?.length, 1);
  assert.equal(mergedA.nestedToolCalls?.[0]?.id, "call_child_edit_1");

  // Part B: applyToolResultToMessages binds delegatedChildSessionId on tool/result and eliminates synthetic card
  const realTool: ToolCallItem = {
    id: "call_real_sub_2",
    name: "subagent",
    toolKind: "subagent",
    summary: "Reviewer",
    status: "running",
    durationMs: 0,
    startedAtMs: 8_000,
  };
  const syntheticTool: ToolCallItem = {
    id: "subagent:s-child-res",
    name: "subagent",
    toolKind: "subagent",
    delegatedChildSessionId: "s-child-res",
    subagentSessionId: "s-child-res",
    summary: "子代理执行中",
    status: "running",
    durationMs: 0,
    startedAtMs: 8_100,
    subagentProgress: {
      activeAction: "Read file",
      completedSteps: 1,
      runningSteps: 1,
      failedSteps: 0,
      totalSteps: 2,
      recentSteps: [
        {
          id: "st-1",
          name: "grep",
          toolKind: "search",
          summary: "grep",
          status: "done",
        },
        {
          id: "st-2",
          name: "read_file",
          toolKind: "read",
          summary: "Read file",
          status: "running",
        },
      ],
    },
    nestedToolCalls: [
      {
        id: "st-2",
        name: "read_file",
        toolKind: "read",
        summary: "Read file",
        status: "running",
        durationMs: 0,
      },
    ],
  };
  const messages: MessageItem[] = [
    {
      id: "m-1",
      seq: 1,
      role: "assistant",
      content: "",
      timestamp: "10:00",
      toolCalls: [{ ...realTool }, { ...syntheticTool }],
      tools: [{ ...realTool }, { ...syntheticTool }],
      blocks: [{ kind: "tools", tools: [{ ...realTool }, { ...syntheticTool }] }],
      committedBlocks: [
        { kind: "tools", tools: [{ ...realTool }, { ...syntheticTool }] },
      ],
    },
  ];

  const applied = applyToolResultToMessages(messages, {
    type: "tool/result",
    time: 9_500,
    data: {
      toolCallId: "call_real_sub_2",
      delegatedChildSessionId: "s-child-res",
      content: "Review complete",
      durationMs: 1_500,
    },
  });
  assert.equal(applied, true);
  assert.equal(messages[0]?.toolCalls?.length, 1);
  assert.equal(messages[0]?.tools?.length, 1);
  assert.equal(
    messages[0]?.blocks?.flatMap((b) => (b.kind === "tools" ? b.tools : []))
      .length,
    1,
  );
  assert.equal(
    messages[0]?.committedBlocks?.flatMap((b) =>
      b.kind === "tools" ? b.tools : [],
    ).length,
    1,
  );
  const finalTool = messages[0]?.toolCalls?.[0]!;
  assert.equal(finalTool.id, "call_real_sub_2");
  assert.equal(finalTool.status, "done");
  assert.equal(finalTool.delegatedChildSessionId, "s-child-res");
  assert.equal(finalTool.subagentProgress?.totalSteps, 2);
  assert.equal(finalTool.nestedToolCalls?.length, 1);
});

test("recursive settlement of nestedToolCalls and subagentProgress across ACP turn_complete, state_change, and DSH settleRunningTools", () => {
  // 1. Direct unit test of tool-settlement helpers
  const nestedChild: ToolCallItem = {
    id: "child-bash-1",
    name: "run_command",
    toolKind: "execute",
    summary: "pnpm test",
    status: "running",
    streaming: true,
    durationMs: 0,
    startedAtMs: 1_000,
  };
  const parentSub: ToolCallItem = {
    id: "parent-sub-1",
    name: "invoke_subagent",
    toolKind: "subagent",
    delegatedChildSessionId: "c-1",
    subagentSessionId: "c-1",
    summary: "Worker",
    status: "running",
    streaming: true,
    durationMs: 0,
    startedAtMs: 900,
    nestedToolCalls: [{ ...nestedChild }],
    subagentProgress: {
      activeAction: "pnpm test",
      completedSteps: 1,
      runningSteps: 1,
      failedSteps: 0,
      totalSteps: 2,
      recentSteps: [
        {
          id: "child-read-1",
          name: "read_file",
          toolKind: "read",
          summary: "a.ts",
          status: "done",
        },
        {
          id: "child-bash-1",
          name: "run_command",
          toolKind: "execute",
          summary: "pnpm test",
          status: "running",
        },
      ],
    },
  };
  const dshMsgs: MessageItem[] = [
    {
      id: "m1",
      seq: 1,
      role: "assistant",
      content: "",
      timestamp: "10:00",
      toolCalls: [{ ...parentSub }],
      tools: [{ ...parentSub }],
      blocks: [{ kind: "tools", tools: [{ ...parentSub }] }],
      committedBlocks: [{ kind: "tools", tools: [{ ...parentSub }] }],
    },
  ];

  settleRunningTools(dshMsgs, { terminalStatus: "done", nowMs: 2_500 });
  for (const container of [
    dshMsgs[0]!.toolCalls!,
    dshMsgs[0]!.tools!,
    dshMsgs[0]!.blocks![0]!.kind === "tools" ? dshMsgs[0]!.blocks![0]!.tools : [],
    dshMsgs[0]!.committedBlocks![0]!.kind === "tools"
      ? dshMsgs[0]!.committedBlocks![0]!.tools
      : [],
  ]) {
    const t = container[0]!;
    assert.equal(t.status, "done");
    assert.equal(t.streaming, undefined);
    assert.equal(t.durationMs, 1_600); // 2500 - 900
    assert.equal(t.nestedToolCalls?.[0]?.status, "done");
    assert.equal(t.nestedToolCalls?.[0]?.streaming, undefined);
    assert.equal(t.nestedToolCalls?.[0]?.durationMs, 1_500); // 2500 - 1000
    assert.equal(t.subagentProgress?.runningSteps, 0);
    assert.equal(t.subagentProgress?.completedSteps, 2);
    assert.equal(t.subagentProgress?.activeAction, undefined);
    assert.equal(t.subagentProgress?.recentSteps[1]?.status, "done");
  }

  // 2. ACP state_change: error settles nestedToolCalls + subagentProgress to "error" and preserves hostState="error"
  const acpState = makeSnapshot("acp-claude-err", "acp:claude");
  applyMetisSessionEventsToDesktopState(
    acpState,
    "local",
    {
      sessionId: "acp-claude-err",
      protocol: "acp",
      lastSeq: 3,
      hasMore: false,
      events: [
        {
          seq: 1,
          sessionId: "acp-claude-err",
          protocol: "acp",
          timestampMs: 4_000,
          kind: "tool_call",
          callId: "toolu_agent",
          name: "Agent",
          toolKind: "subagent",
          status: "running",
          isSubagent: true,
        },
        {
          seq: 2,
          sessionId: "acp-claude-err",
          protocol: "acp",
          timestampMs: 4_100,
          kind: "tool_call",
          callId: "toolu_child_bash",
          parentToolCallId: "toolu_agent",
          name: "Bash",
          toolKind: "execute",
          status: "running",
          command: "sleep 10",
        },
        {
          seq: 3,
          sessionId: "acp-claude-err",
          protocol: "acp",
          timestampMs: 5_000,
          kind: "state_change",
          state: "error",
        },
      ],
    },
    { now: () => 5_000 },
  );

  const acpTool =
    acpState.messagesBySession["acp-claude-err"]?.[0]?.toolCalls?.[0]!;
  assert.equal(acpTool.status, "error");
  assert.equal(acpTool.durationMs, 1_000);
  assert.equal(acpTool.nestedToolCalls?.[0]?.status, "error");
  assert.equal(acpTool.nestedToolCalls?.[0]?.durationMs, 900);
  assert.equal(acpTool.subagentProgress?.runningSteps, 0);
  assert.equal(acpTool.subagentProgress?.failedSteps, 1);
  assert.equal(acpTool.subagentProgress?.activeAction, undefined);
  assert.equal(acpState.sessions[0]?.status, "idle");
  assert.equal(acpState.sessions[0]?.hostState, "error");

  // 3. Pure helpers smoke: settlePriorNonSubagentTools, settleDelegatedSubagentTool, mergeSyntheticSubagentCardIntoRealTool, settleRunningToolTree
  assert.equal(typeof settlePriorNonSubagentTools, "function");
  assert.equal(typeof settleDelegatedSubagentTool, "function");
  assert.equal(typeof mergeSyntheticSubagentCardIntoRealTool, "function");
  assert.equal(typeof settleRunningToolTree, "function");
});

test("subsequent model prose settles earlier non-subagent running tools while preserving active subagents (ACP & DSH history)", () => {
  // ACP path
  const acpState = makeSnapshot("acp-prose-1", "acp:agy");
  applyMetisSessionEventsToDesktopState(
    acpState,
    "local",
    {
      sessionId: "acp-prose-1",
      protocol: "acp",
      lastSeq: 3,
      hasMore: false,
      state: "running",
      events: [
        {
          seq: 1,
          sessionId: "acp-prose-1",
          protocol: "acp",
          timestampMs: 1_000,
          kind: "tool_call",
          callId: "tc-read-1",
          name: "read_file",
          toolKind: "read",
          status: "running",
          summary: "src/index.ts",
        },
        {
          seq: 2,
          sessionId: "acp-prose-1",
          protocol: "acp",
          timestampMs: 1_100,
          kind: "tool_call",
          callId: "tc-sub-bg",
          name: "invoke_subagent",
          toolKind: "subagent",
          delegatedChildSessionId: "acp-agy-sub-bg1",
          status: "running",
          isSubagent: true,
          summary: "Background Analyzer",
        },
        {
          seq: 3,
          sessionId: "acp-prose-1",
          protocol: "acp",
          timestampMs: 1_600,
          kind: "assistant_delta",
          text: "I read the file while the background subagent continues.",
        },
      ],
    },
    { now: () => 1_600 },
  );

  const acpTools = acpState.messagesBySession["acp-prose-1"]?.[0]?.toolCalls ?? [];
  assert.equal(acpTools[0]?.id, "tc-read-1");
  assert.equal(acpTools[0]?.status, "done");
  assert.equal(acpTools[0]?.durationMs, 600);
  assert.equal(acpTools[1]?.id, "tc-sub-bg");
  assert.equal(
    acpTools[1]?.status,
    "running",
    "background subagent must remain running when prose follows",
  );

  // DSH normalizeChatHistory path (isRunning: true)
  const dshHistory = normalizeChatHistory(
    [
      {
        seq: 1,
        type: "assistant/message",
        time: 2_000,
        data: {
          message: {
            id: "a1",
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: "dsh-read-1",
                name: "read_file",
                input: { path: "package.json" },
              },
              {
                type: "tool-call",
                id: "dsh-sub-1",
                name: "subagent",
                delegatedChildSessionId: "child-dsh-bg",
                input: { role: "Tester" },
              },
            ],
          },
        },
      },
      {
        seq: 2,
        type: "assistant/message",
        time: 2_800,
        data: {
          message: {
            id: "a2",
            role: "assistant",
            content: [{ type: "text", text: "Continuing while Tester runs." }],
          },
        },
      },
    ],
    undefined,
    { isRunning: true },
  );

  assert.equal(dshHistory.length, 1);
  const dshTools = dshHistory[0]?.toolCalls ?? [];
  assert.equal(dshTools[0]?.id, "dsh-read-1");
  assert.equal(dshTools[0]?.status, "done");
  assert.equal(dshTools[0]?.durationMs, 800);
  assert.equal(dshTools[1]?.id, "dsh-sub-1");
  assert.equal(dshTools[1]?.status, "running");
});

test("brief and startedAtMs propagation across DSH streaming/history and ACP live-vs-replay equivalence", () => {
  // 1. partial-json-tool-extractor extracts brief on streaming execute tool
  const streamingPayload = buildStreamingToolViewPayload(
    "run_command",
    '{"CommandLine":"pnpm run typecheck","toolSummary":"Typecheck workspace","Cwd":"/work/metis"',
    "execute",
  );
  assert.equal(streamingPayload?.kind, "execute");
  if (streamingPayload?.kind === "execute") {
    assert.equal(streamingPayload.command, "pnpm run typecheck");
    assert.equal(streamingPayload.brief, "Typecheck workspace");
  }

  // 2. DSH live tool-call-delta -> tool/call -> tool/result preserves brief & earliest startedAtMs
  const dshState = makeSnapshot("s-dsh-brief", "deepseek");
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 10_000,
      events: [
        {
          type: "conversation.delta",
          nodeId: "local",
          sessionId: "s-dsh-brief",
          timestamp: 10_000,
          payload: {
            deltaKind: "tool-call",
            tool: {
              type: "tool-call-delta",
              index: 0,
              id: "call_exec_1",
              name: "run_command",
              argumentsDelta:
                '{"command":"git diff --stat","description":"Check modified files"}',
            },
          },
        },
      ],
    },
    dshState,
    noopStreamHooks,
  );
  applySessionEvent(
    dshState,
    "s-dsh-brief",
    {
      type: "tool/call",
      time: 10_200,
      data: {
        id: "call_exec_1",
        name: "run_command",
        input: {
          command: "git diff --stat",
          description: "Check modified files",
        },
      },
    },
    2,
  );
  applySessionEvent(
    dshState,
    "s-dsh-brief",
    {
      type: "tool/result",
      time: 10_900,
      data: {
        toolCallId: "call_exec_1",
        content: "1 file changed",
      },
    },
    3,
  );
  const dshLiveTool = dshState.messagesBySession["s-dsh-brief"]?.[0]?.toolCalls?.[0]!;
  assert.equal(dshLiveTool.brief, "Check modified files");
  assert.equal(dshLiveTool.startedAtMs, 10_000);
  assert.equal(
    dshLiveTool.viewPayload?.kind === "execute"
      ? dshLiveTool.viewPayload.brief
      : undefined,
    "Check modified files",
  );

  // 3. ACP live incremental batches vs ACP replay produce equivalent tool state
  const events: HostSessionEventsResponse["events"] = [
    {
      seq: 1,
      sessionId: "acp-parity",
      protocol: "acp",
      timestampMs: 20_000,
      kind: "tool_call",
      callId: "c-exec-1",
      name: "bash",
      toolKind: "execute",
      status: "running",
      startedAtMs: 19_950,
      brief: "Run unit tests",
      command: "pnpm test",
      summary: "pnpm test",
    },
    {
      seq: 2,
      sessionId: "acp-parity",
      protocol: "acp",
      timestampMs: 21_200,
      kind: "tool_call",
      callId: "c-exec-1",
      name: "bash",
      toolKind: "execute",
      status: "done",
      outputPreview: "ok",
    },
    {
      seq: 3,
      sessionId: "acp-parity",
      protocol: "acp",
      timestampMs: 21_250,
      kind: "assistant_delta",
      text: "All tests pass.",
    },
    {
      seq: 4,
      sessionId: "acp-parity",
      protocol: "acp",
      timestampMs: 21_300,
      kind: "turn_complete",
      stopReason: "end_turn",
    },
  ];

  const liveState = makeSnapshot("acp-parity", "acp:codex");
  for (const ev of events) {
    applyMetisSessionEventsToDesktopState(
      liveState,
      "local",
      {
        sessionId: "acp-parity",
        protocol: "acp",
        lastSeq: ev.seq,
        hasMore: false,
        state: ev.kind === "turn_complete" ? "idle" : "running",
        events: [ev],
      },
      { now: () => ev.timestampMs },
    );
  }

  const replayState = makeSnapshot("acp-parity", "acp:codex");
  applyMetisSessionEventsToDesktopState(
    replayState,
    "local",
    {
      sessionId: "acp-parity",
      protocol: "acp",
      lastSeq: 4,
      hasMore: false,
      state: "idle",
      events,
    },
    { now: () => 25_000, isReplay: true, forceCleanRebuild: true },
  );

  const liveTool = liveState.messagesBySession["acp-parity"]?.[0]?.toolCalls?.[0]!;
  const replayTool =
    replayState.messagesBySession["acp-parity"]?.[0]?.toolCalls?.[0]!;
  assert.deepEqual(replayTool, liveTool);
  assert.equal(liveTool.brief, "Run unit tests");
  assert.equal(liveTool.startedAtMs, 19_950);
  assert.equal(liveTool.durationMs, 1_250); // 21200 - 19950
});

test("session error hostState is preserved across normalizeHostSessionSummaries, normalizeAcpSessionSummary, and mergeNodeSessions", () => {
  const host = makeHost("local");
  const ws = {
    entries: [],
    byPath: new Map(),
    bySessionId: new Map(),
    archivedIds: new Set<string>(),
    pinnedIds: new Set<string>(),
  };
  const state = makeSnapshot("s-err-1", "acp:agy");

  const unified = normalizeHostSessionSummaries(
    [
      {
        sessionId: "s-err-1",
        engineId: "acp:agy",
        protocol: "acp",
        cwd: "/work/metis",
        state: "error",
        archived: false,
        origin: "subagent",
        parentSessionId: "s-parent",
        subagentMode: "one-shot",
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
      },
    ],
    host,
    ws,
    state,
    30_000,
  );
  assert.equal(unified[0]?.status, "idle");
  assert.equal(unified[0]?.hostState, "error");

  const merged = mergeNodeSessions(state.sessions, "local", unified, state, {
    now: () => 30_000,
  });
  assert.equal(merged[0]?.status, "idle");
  assert.equal(merged[0]?.hostState, "error");

  const legacyAcp = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-sub-err",
      driverId: "agy",
      cwd: "/work/metis",
      state: "error",
      errorMessage: "Quota exhausted",
    },
    host,
  );
  assert.equal(legacyAcp?.status, "idle");
  assert.equal(legacyAcp?.hostState, "error");
  assert.equal(legacyAcp?.lastTurnError, "Quota exhausted");
});

test("cross-stream subagent settlement synchronizes parent delegation tool and cached child messages in both directions", () => {
  // Direction 1: parent receives subagent idle event -> settles cached running tools in messagesBySession[childId]
  const state1 = makeSnapshot("acp-agy-parent-cross", "acp:agy");
  const childId1 = "acp-agy-sub-child-cross-1";
  state1.messagesBySession[childId1] = [
    {
      id: "cm-1",
      seq: 1,
      role: "assistant",
      content: "",
      streaming: true,
      timestamp: "10:00",
      toolCalls: [
        {
          id: "child-step-1",
          name: "run_command",
          toolKind: "execute",
          summary: "pnpm test",
          status: "running",
          durationMs: 0,
          startedAtMs: 1_000,
        },
      ],
      tools: [
        {
          id: "child-step-1",
          name: "run_command",
          toolKind: "execute",
          summary: "pnpm test",
          status: "running",
          durationMs: 0,
          startedAtMs: 1_000,
        },
      ],
      blocks: [
        {
          kind: "tools",
          tools: [
            {
              id: "child-step-1",
              name: "run_command",
              toolKind: "execute",
              summary: "pnpm test",
              status: "running",
              durationMs: 0,
              startedAtMs: 1_000,
            },
          ],
        },
      ],
    },
  ];
  applyMetisSessionEventsToDesktopState(
    state1,
    "local",
    {
      sessionId: "acp-agy-parent-cross",
      protocol: "acp",
      lastSeq: 1,
      hasMore: false,
      events: [
        {
          seq: 1,
          sessionId: "acp-agy-parent-cross",
          protocol: "acp",
          timestampMs: 2_500,
          kind: "subagent",
          childSessionId: childId1,
          title: "Reviewer",
          state: "idle",
        },
      ],
    },
    { now: () => 2_500 },
  );
  assert.equal(state1.messagesBySession[childId1]?.[0]?.streaming, false);
  assert.equal(state1.messagesBySession[childId1]?.[0]?.toolCalls?.[0]?.status, "done");
  assert.equal(state1.messagesBySession[childId1]?.[0]?.toolCalls?.[0]?.durationMs, 1_500);

  // Direction 2: child session settles via turn_complete on its own stream -> settles parent delegation tool immediately
  const state2 = makeSnapshot("acp-agy-parent-cross-2", "acp:agy");
  const childId2 = "acp-agy-sub-child-cross-2";
  state2.sessions.push({
    ...state2.sessions[0]!,
    id: childId2,
    origin: "subagent",
    parentSessionId: "acp-agy-parent-cross-2",
    status: "running",
    hostState: "running",
  });
  state2.messagesBySession["acp-agy-parent-cross-2"] = [
    {
      id: "pm-1",
      seq: 1,
      role: "assistant",
      content: "",
      timestamp: "10:00",
      toolCalls: [
        {
          id: "call_del_cross",
          name: "invoke_subagent",
          toolKind: "subagent",
          delegatedChildSessionId: childId2,
          subagentSessionId: childId2,
          summary: "Worker",
          status: "running",
          durationMs: 0,
          startedAtMs: 3_000,
        },
      ],
      tools: [
        {
          id: "call_del_cross",
          name: "invoke_subagent",
          toolKind: "subagent",
          delegatedChildSessionId: childId2,
          subagentSessionId: childId2,
          summary: "Worker",
          status: "running",
          durationMs: 0,
          startedAtMs: 3_000,
        },
      ],
      blocks: [
        {
          kind: "tools",
          tools: [
            {
              id: "call_del_cross",
              name: "invoke_subagent",
              toolKind: "subagent",
              delegatedChildSessionId: childId2,
              subagentSessionId: childId2,
              summary: "Worker",
              status: "running",
              durationMs: 0,
              startedAtMs: 3_000,
            },
          ],
        },
      ],
    },
  ];
  applyMetisSessionEventsToDesktopState(
    state2,
    "local",
    {
      sessionId: childId2,
      protocol: "acp",
      lastSeq: 1,
      hasMore: false,
      events: [
        {
          seq: 1,
          sessionId: childId2,
          protocol: "acp",
          timestampMs: 4_200,
          kind: "turn_complete",
          stopReason: "end_turn",
        },
      ],
    },
    { now: () => 4_200 },
  );
  const settledParentTool =
    state2.messagesBySession["acp-agy-parent-cross-2"]?.[0]?.toolCalls?.[0];
  assert.equal(settledParentTool?.status, "done");
  assert.equal(settledParentTool?.durationMs, 1_200);
});
